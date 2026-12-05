import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { setMaxListeners } from 'node:events'
import { Client, type ConnectConfig } from 'ssh2'
import { requireInteger, SshError } from './ssh-errors.ts'
import type { SshConnectionStatus, SshHostConfig } from './ssh-types.ts'

export interface ConnectionLease {
  client: Client
  signal: AbortSignal
  invalidate(): void
}

interface ConnectionEntry {
  client: Client
  lost: AbortController
  ready: PromiseWithResolvers<void>
  state: 'connecting' | 'connected'
  timer?: ReturnType<typeof setTimeout>
  identity: string
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
}

function trustedFingerprints(fingerprints: readonly string[]): string[] {
  if (!Array.isArray(fingerprints) || !fingerprints.length || fingerprints.some((fingerprint) => {
    if (typeof fingerprint !== 'string' || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) return true
    return Buffer.from(fingerprint.slice(7), 'base64').toString('base64').slice(0, -1) !== fingerprint.slice(7)
  })) {
    throw new SshError('INVALID_ARGUMENT')
  }
  return [...new Set(fingerprints)].sort()
}

export class ConnectionManager {
  readonly #entries = new Map<string | symbol, ConnectionEntry>()
  readonly #identityKey = randomBytes(32)
  #disposed = false
  readonly #createClient: () => Client

  constructor(createClient = () => new Client()) {
    this.#createClient = createClient
  }

  async connect(config: SshHostConfig): Promise<void> {
    await this.#connect(config.hostId, config)
  }

  async testConnection(config: SshHostConfig): Promise<void> {
    const key = Symbol()
    try {
      await this.#connect(key, config)
    } finally {
      this.#remove(key, this.#entries.get(key), new SshError('CONNECTION_LOST'))
    }
  }

  getConnectionStatus(hostId: string): SshConnectionStatus {
    return this.#entries.get(hostId)?.state ?? 'disconnected'
  }

  lease(hostId: string): ConnectionLease {
    if (this.#disposed) throw new SshError('SERVICE_DISPOSED')
    const entry = this.#entries.get(hostId)
    if (entry?.state !== 'connected') throw new SshError('NOT_CONNECTED')
    return {
      client: entry.client,
      signal: entry.lost.signal,
      invalidate: () => this.#remove(hostId, entry, new SshError('CONNECTION_LOST')),
    }
  }

  disconnect(hostId: string): void {
    this.#remove(hostId, this.#entries.get(hostId), new SshError('CONNECTION_LOST'))
  }

  disconnectAll(): void {
    for (const [key, entry] of this.#entries) {
      this.#remove(key, entry, new SshError('CONNECTION_LOST'))
    }
  }

  dispose(): void {
    this.#disposed = true
    this.disconnectAll()
  }

  #connect(key: string | symbol, config: SshHostConfig): Promise<void> {
    if (this.#disposed) throw new SshError('SERVICE_DISPOSED')
    if (!isText(config.hostId) || !isText(config.host) || !isText(config.username)) {
      throw new SshError('INVALID_ARGUMENT')
    }

    const fingerprints = trustedFingerprints(config.hostKeyFingerprints)
    const expected = fingerprints.map((fingerprint) => Buffer.from(fingerprint.slice(7), 'base64'))
    const { authentication: auth } = config
    const options: ConnectConfig = {
      host: config.host,
      port: requireInteger(config.port ?? 22, 1, 65_535),
      username: config.username,
      readyTimeout: requireInteger(config.connectTimeoutMs ?? 10_000, 1),
      keepaliveInterval: requireInteger(config.keepaliveIntervalMs ?? 15_000, 0),
      keepaliveCountMax: requireInteger(config.keepaliveCountMax ?? 3, 1),
    }
    const identity = createHmac('sha256', this.#identityKey).update(JSON.stringify([
      options.host, options.port, options.username, options.readyTimeout,
      options.keepaliveInterval, options.keepaliveCountMax, fingerprints,
    ]))
    if (auth?.type === 'password' && typeof auth.password === 'string') {
      options.password = auth.password
      identity.update(JSON.stringify(['password', auth.password]))
    } else if (auth?.type === 'privateKey' && (isText(auth.privateKey) || Buffer.isBuffer(auth.privateKey))
      && (auth.passphrase === undefined || typeof auth.passphrase === 'string')) {
      options.privateKey = auth.privateKey
      options.passphrase = auth.passphrase
      identity.update(JSON.stringify(['privateKey', auth.passphrase ?? null])).update(auth.privateKey)
    } else {
      throw new SshError('INVALID_ARGUMENT')
    }
    const signature = identity.digest('base64')

    const current = this.#entries.get(key)
    if (current) {
      if (current.identity !== signature) throw new SshError('CONNECTION_CONFLICT')
      return current.ready.promise
    }

    let client: Client
    try {
      client = this.#createClient()
    } catch {
      throw new SshError('CONNECTION_FAILED')
    }
    const entry: ConnectionEntry = {
      client, identity: signature, state: 'connecting',
      ready: Promise.withResolvers<void>(), lost: new AbortController(),
    }
    // A single connection can carry many concurrent channels.
    setMaxListeners(0, entry.lost.signal)
    this.#entries.set(key, entry)

    let verified: boolean | undefined
    options.hostVerifier = (hostKey: Buffer) => {
      const actual = createHash('sha256').update(hostKey).digest()
      verified = expected.some((fingerprint) => timingSafeEqual(fingerprint, actual))
      return verified
    }

    const remove = (failure: SshError) => this.#remove(key, entry, failure)
    client.on('error', (error: Error & { level?: string }) => {
      if (verified === false) remove(new SshError('HOST_KEY_MISMATCH'))
      else if (entry.state === 'connected') remove(new SshError('CONNECTION_LOST'))
      else if (error.level === 'client-authentication') remove(new SshError('AUTHENTICATION_FAILED'))
      else if (error.level === 'client-timeout') remove(new SshError('CONNECTION_TIMEOUT'))
      else remove(new SshError('CONNECTION_FAILED'))
    })
    const transportClosed = () => remove(new SshError(
      entry.state === 'connected' ? 'CONNECTION_LOST' : verified === false ? 'HOST_KEY_MISMATCH' : 'CONNECTION_FAILED',
    ))
    client.once('end', transportClosed)
    client.once('close', transportClosed)
    client.once('timeout', () => remove(new SshError(
      entry.state === 'connected' ? 'CONNECTION_LOST' : 'CONNECTION_TIMEOUT',
    )))
    client.once('ready', () => {
      if (this.#entries.get(key) !== entry) return
      if (!verified) {
        remove(new SshError('HOST_KEY_MISMATCH'))
        return
      }
      clearTimeout(entry.timer)
      entry.state = 'connected'
      entry.ready.resolve()
    })

    entry.timer = setTimeout(() => remove(new SshError('CONNECTION_TIMEOUT')), options.readyTimeout)
    try {
      client.connect(options)
    } catch (error) {
      const invalidKey = error instanceof Error && error.message.startsWith('Cannot parse privateKey')
      remove(new SshError(invalidKey ? 'AUTHENTICATION_FAILED' : 'CONNECTION_FAILED'))
    }
    return entry.ready.promise
  }

  #remove(key: string | symbol, entry: ConnectionEntry | undefined, failure: SshError): void {
    if (!entry || this.#entries.get(key) !== entry) return
    this.#entries.delete(key)
    clearTimeout(entry.timer)
    if (entry.state === 'connecting') entry.ready.reject(failure)
    entry.lost.abort(failure)
    entry.client.destroy()
  }
}
