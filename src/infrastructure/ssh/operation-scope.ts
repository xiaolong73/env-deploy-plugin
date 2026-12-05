import { addAbortListener, type EventEmitter } from 'node:events'
import type { ConnectionLease } from './connection-manager.ts'
import { requireInteger, SshError, type SshErrorCode } from './ssh-errors.ts'
import type { SshOperationOptions } from './ssh-types.ts'

export class OperationScope {
  readonly #controller = new AbortController()
  readonly signal = this.#controller.signal
  readonly #cleanup: Array<() => void> = []

  constructor(options: SshOperationOptions, lease: ConnectionLease, defaultTimeout: number, timeoutCode: SshErrorCode) {
    const timeout = requireInteger(options.timeoutMs ?? defaultTimeout, 1)
    this.#follow(lease.signal, () => lease.signal.reason)
    if (options.signal) this.#follow(options.signal, () => new SshError('ABORTED'))
    const timer = setTimeout(() => this.fail(timeoutCode), timeout)
    this.#cleanup.push(() => clearTimeout(timer))
  }

  #follow(source: AbortSignal, reason: () => SshError): void {
    const abort = () => this.#controller.abort(reason())
    if (source.aborted) abort()
    else {
      const listener = addAbortListener(source, abort)
      this.#cleanup.push(() => listener[Symbol.dispose]())
    }
  }

  fail(code: SshErrorCode): void {
    this.#controller.abort(new SshError(code))
  }

  async wait<T>(pending: Promise<T>): Promise<T> {
    const interrupted = Promise.withResolvers<never>()
    const abort = () => interrupted.reject(this.signal.reason)
    const listener = addAbortListener(this.signal, abort)
    if (this.signal.aborted) abort()
    try {
      // Both branches stay observed even when an SDK callback arrives late.
      return await Promise.race([interrupted.promise, pending])
    } finally {
      listener[Symbol.dispose]()
    }
  }

  dispose(): void {
    for (const cleanup of this.#cleanup) cleanup()
  }
}

type Channel = EventEmitter & { destroy(): unknown }

function ignoreChannelError(): void {}

export function releaseChannel(lease: ConnectionLease, channel: Channel): void {
  channel.on('error', ignoreChannelError)
  if (lease.signal.aborted) return

  // If the peer never acknowledges channel close, release the transport too.
  const timer = setTimeout(() => lease.invalidate(), 2_000)
  timer.unref()
  const lost = addAbortListener(lease.signal, done)
  function done() {
    clearTimeout(timer)
    lost[Symbol.dispose]()
    channel.off('close', done)
  }
  channel.once('close', done)
  try {
    channel.destroy()
  } catch {
    lease.invalidate()
  }
}
