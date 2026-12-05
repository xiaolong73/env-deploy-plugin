import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { registerSshService } from '../../src/infrastructure/ssh/register-ssh.ts'
import { sshServiceKey, SshError } from '../../src/infrastructure/ssh/index.ts'
import { fixture, host } from './mock-ssh.js'

const id = host.hostId

function setup(t) {
  const mock = fixture()
  t.after(() => mock.service.disconnectAll())
  return mock
}

async function connected(t) {
  const mock = setup(t)
  await mock.service.connect(host)
  return mock
}

async function localDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

const failsWith = (code) => (error) => {
  assert.ok(error instanceof SshError)
  assert.equal(error.code, code)
  assert.equal(error.cause, undefined)
  assert.doesNotMatch(error.stack, /mock-only|secret detail|mock rejected/)
  return true
}

test('connections share concurrent handshakes and reject configuration changes until disconnected', async (t) => {
  const { service, controls, clients } = setup(t)
  controls.manualConnect = true
  assert.equal(service.getConnectionStatus(id), 'disconnected')
  const first = service.connect(host)
  const second = service.connect({ ...host, port: 22 })
  assert.equal(service.getConnectionStatus(id), 'connecting')
  assert.equal(clients.length, 1)
  clients[0].handshake()
  await Promise.all([first, second])
  await service.connect(host)
  assert.equal(service.getConnectionStatus(id), 'connected')
  assert.equal(clients.length, 1)
  assert.equal(clients[0].config.password, 'mock-only-password')
  assert.equal(clients[0].config.keepaliveInterval, 15_000)
  assert.equal(clients[0].config.keepaliveCountMax, 3)
  await assert.rejects(service.connect({ ...host, port: 2222 }), failsWith('CONNECTION_CONFLICT'))
  await assert.rejects(service.connect({ ...host, authentication: { type: 'password', password: 'changed' } }), failsWith('CONNECTION_CONFLICT'))

  service.disconnect(id)
  assert.equal(service.getConnectionStatus(id), 'disconnected')
  assert.equal(clients[0].destroyed, true)
  controls.manualConnect = false
  await service.connect({ ...host, port: 2222 })
  assert.equal(clients[1].config.port, 2222)
})

test('probes use a fresh connection and forward key, passphrase, and keepalive options', async (t) => {
  const { service, clients } = await connected(t)
  const authentication = { type: 'privateKey', privateKey: Buffer.from('mock-only-key'), passphrase: 'mock-only-passphrase' }
  await service.testConnection({ ...host, authentication, keepaliveIntervalMs: 0, keepaliveCountMax: 4 })
  const [shared, probe] = clients
  assert.equal(shared.destroyed, false)
  assert.equal(probe.destroyed, true)
  assert.equal(service.getConnectionStatus(id), 'connected')
  assert.equal(probe.config.privateKey, authentication.privateKey)
  assert.equal(probe.config.passphrase, authentication.passphrase)
  assert.equal(probe.config.password, undefined)
  assert.equal(probe.config.keepaliveInterval, 0)
  assert.equal(probe.config.keepaliveCountMax, 4)
})

test('hosts have independent connections and disconnectAll allows fresh connections', async (t) => {
  const { service, clients } = await connected(t)
  const secondHost = { ...host, hostId: 'host-2', host: '192.0.2.20' }
  await service.connect(secondHost)
  service.disconnect(id)
  assert.equal(clients[0].destroyed, true)
  assert.equal(clients[1].destroyed, false)
  assert.equal((await service.exec(secondHost.hostId, 'check')).exitCode, 0)
  service.disconnectAll()
  assert.equal(service.getConnectionStatus(secondHost.hostId), 'disconnected')
  await service.connect(secondHost)
  assert.equal(clients.length, 3)
})

test('host verification fails closed before authentication and supports a trusted rotation list', async (t) => {
  const { service, clients } = setup(t)
  const other = 'SHA256:' + 'A'.repeat(43)
  await assert.rejects(service.connect({ ...host, hostKeyFingerprints: [] }), failsWith('INVALID_ARGUMENT'))
  await assert.rejects(service.connect({ ...host, hostKeyFingerprints: ['MD5:abc'] }), failsWith('INVALID_ARGUMENT'))
  assert.equal(clients.length, 0)
  await assert.rejects(service.connect({ ...host, hostKeyFingerprints: [other] }), failsWith('HOST_KEY_MISMATCH'))
  assert.equal(clients[0].authAttempted, false)
  assert.equal(clients[0].destroyed, true)
  await service.connect({ ...host, hostKeyFingerprints: [other, ...host.hostKeyFingerprints] })
  assert.equal(clients[1].authAttempted, true)
})

test('connection errors are sanitized and evicted, including authentication and timeout', async (t) => {
  const { service, controls, clients } = setup(t)
  controls.connectError = Object.assign(new Error('mock-only-password'), { level: 'client-authentication' })
  await assert.rejects(service.connect(host), failsWith('AUTHENTICATION_FAILED'))
  controls.connectError = new Error('secret detail')
  await assert.rejects(service.connect(host), failsWith('CONNECTION_FAILED'))
  controls.manualConnect = true
  await assert.rejects(service.connect({ ...host, connectTimeoutMs: 10 }), failsWith('CONNECTION_TIMEOUT'))
  assert.equal(service.getConnectionStatus(id), 'disconnected')
  assert.ok(clients.every((client) => client.destroyed))
  controls.connectError = undefined
  controls.manualConnect = false
  await service.connect(host)
  clients.at(-1).emit('error', Object.assign(new Error('keepalive failed'), { level: 'client-timeout' }))
  assert.equal(service.getConnectionStatus(id), 'disconnected')
})

test('Cordis scope unload releases ready and pending connections and removes the provision', async (t) => {
  const { service, controls, clients } = await connected(t)
  const cleanup = []
  const services = new Map()
  const scope = {
    provide(name, value) {
      services.set(name, value)
      cleanup.push(() => services.delete(name))
    },
    effect(setup) { cleanup.push(setup()) },
  }
  registerSshService(scope, service)
  const injected = services.get(sshServiceKey)
  assert.equal(injected, service)
  controls.manualConnect = true
  const connecting = injected.connect({ ...host, hostId: 'host-2' })
  const aborted = assert.rejects(connecting, failsWith('CONNECTION_LOST'))
  const probe = assert.rejects(injected.testConnection(host), failsWith('CONNECTION_LOST'))
  for (const dispose of cleanup.reverse()) await dispose()
  await Promise.all([aborted, probe])
  assert.equal(services.has(sshServiceKey), false)
  assert.ok(clients.every((client) => client.destroyed))
  assert.equal(injected.getConnectionStatus(id), 'disconnected')
  await assert.rejects(injected.connect(host), failsWith('SERVICE_DISPOSED'))
})

test('file and content transfers, nested mkdir and stat use SFTP with separate local paths', async (t) => {
  const { service, clients, files } = await connected(t)
  const directory = await localDirectory(t)
  const source = join(directory, 'local source.bin')
  const destination = join(directory, 'local output.bin')
  const bytes = Buffer.from('跨平台传输\0'.repeat(10_000))
  await writeFile(source, bytes)
  const remoteDirectory = '/test dir/a; $b'
  const target = remoteDirectory + '/remote file.bin'
  await Promise.all([service.mkdir(id, remoteDirectory), service.mkdir(id, remoteDirectory)])
  assert.equal(await service.exists(id, remoteDirectory), true)
  assert.equal((await service.stat(id, remoteDirectory)).type, 'directory')
  assert.equal(await service.exists(id, target), false)
  await assert.rejects(service.stat(id, target), failsWith('REMOTE_NOT_FOUND'))
  await assert.rejects(service.exists(id, '/denied'), failsWith('PERMISSION_DENIED'))

  const progress = []
  await service.upload(id, source, target, { onProgress: (event) => progress.push(event) })
  assert.deepEqual(progress.at(-1), { bytesTransferred: bytes.length, totalBytes: bytes.length })
  assert.ok(progress.length > 1)
  assert.deepEqual(await service.stat(id, target), {
    type: 'file', size: bytes.length, mode: 0o100600, uid: 1000, gid: 1001, atimeMs: 123_000, mtimeMs: 456_000,
  })
  await writeFile(destination, 'existing')
  await service.download(id, target, destination)
  assert.deepEqual(await readFile(destination), bytes)
  await service.uploadContent(id, '文本', remoteDirectory + '/content')
  assert.equal(files.get(remoteDirectory + '/content').toString(), '文本')
  await service.uploadContent(id, Buffer.alloc(0), remoteDirectory + '/empty', {
    onProgress: (event) => assert.deepEqual(event, { bytesTransferred: 0, totalBytes: 0 }),
  })
  assert.equal(files.get(remoteDirectory + '/empty').length, 0)
  await assert.rejects(service.uploadContent(id, 'x', 'C:\\windows\\remote'), failsWith('INVALID_ARGUMENT'))
  assert.deepEqual((await readdir(directory)).sort(), ['local output.bin', 'local source.bin'])
  assert.ok(clients[0].sftpChannels.every((channel) => channel.closed))
})

test('uploads preserve existing destinations on failure and allow explicit atomic replacement', async (t) => {
  const { service, files, controls } = await connected(t)
  const target = '/target'
  files.set(target, Buffer.from('original'))
  await assert.rejects(service.uploadContent(id, 'replacement', target), failsWith('TRANSFER_FAILED'))
  assert.equal(files.get(target).toString(), 'original')
  assert.deepEqual([...files.keys()], [target])

  controls.write = (callback) => callback(new Error('secret detail'))
  await assert.rejects(service.uploadContent(id, 'replacement', target, { overwrite: true }), failsWith('TRANSFER_FAILED'))
  assert.deepEqual([...files.keys()], [target])

  controls.write = undefined
  await service.uploadContent(id, 'replacement', target, { overwrite: true })
  assert.equal(files.get(target).toString(), 'replacement')
})

test('cancelled uploads and timed-out downloads clean temporary files', async (t) => {
  const { service, clients, files, controls } = await connected(t)
  const abort = new AbortController()
  await assert.rejects(service.uploadContent(id, 'data', '/target', {
    signal: abort.signal, onProgress: () => abort.abort(new Error('secret detail')),
  }), failsWith('ABORTED'))
  assert.equal(files.size, 0)

  const directory = await localDirectory(t)
  const target = join(directory, 'destination')
  await writeFile(target, 'existing')
  files.set('/remote', Buffer.from('remote data'))
  controls.read = () => {}
  await assert.rejects(service.download(id, '/remote', target, { timeoutMs: 20 }), failsWith('TRANSFER_TIMEOUT'))
  assert.equal(await readFile(target, 'utf8'), 'existing')
  assert.deepEqual(await readdir(directory), ['destination'])
  assert.ok(clients[0].sftpChannels.every((channel) => channel.closed))
})

test('streaming output decodes split UTF-8, identifies the stream and records a nonzero exit', async (t) => {
  const { service, controls, clients } = await connected(t)
  const visible = Promise.withResolvers()
  const events = []
  let channel
  controls.exec = (callback, remote) => {
    channel = remote
    callback(null, remote)
  }
  const execution = service.execStream(id, { executable: 'printf', args: ["a'b; $(touch x)", '', '你好'] }, {
    onStdout: (event) => { events.push(event); visible.resolve() },
    onStderr: (event) => { events.push(event) },
  })
  assert.equal(clients[0].commands[0], "'printf' 'a'\\''b; $(touch x)' '' '你好'")
  const letters = Buffer.from('汉字')
  channel.push(letters.subarray(0, 2))
  await setImmediate()
  assert.deepEqual(events, [])
  channel.push(letters.subarray(2))
  await visible.promise
  assert.equal(channel.finished, false)
  channel.stderr.push(Buffer.from('stderr'))
  channel.finish(7)
  const result = await execution
  assert.equal(result.stdout, '汉字')
  assert.equal(result.stderr, 'stderr')
  assert.equal(result.exitCode, 7)
  assert.equal(result.status, 'exited')
  assert.equal(channel.stdinEnded, true)
  assert.deepEqual(events.map((event) => [event.stream, event.content, event.sequence]), [
    ['stdout', '汉字', 1], ['stderr', 'stderr', 2],
  ])
  assert.ok(events.every((event) => event.hostId === id && event.executionId === result.executionId && Date.parse(event.timestamp)))
})

test('slow output callbacks serialize delivery, capture is bounded across both streams', async (t) => {
  const { service, controls } = await connected(t)
  const slow = Promise.withResolvers()
  const callbackEntered = Promise.withResolvers()
  const events = []
  let channel
  controls.exec = (callback, remote) => {
    channel = remote
    callback(null, remote)
  }
  const run = service.exec(id, 'trusted command', {
    maxCaptureBytes: 4,
    async onStdout(event) {
      events.push(event.content)
      callbackEntered.resolve()
      await slow.promise
    },
    onStderr(event) { events.push(event.content) },
  })
  channel.push(Buffer.from('你好'))
  await callbackEntered.promise
  channel.stderr.push(Buffer.from('extra'))
  channel.finish(0)
  await setImmediate()
  assert.deepEqual(events, ['你好'])
  slow.resolve()
  const result = await run
  assert.equal(result.stdout, '你')
  assert.equal(result.stderr, '')
  assert.equal(result.truncated, true)
  assert.deepEqual(events, ['你好', 'extra'])
})

test('exit signal, no exit status and rejected channels produce distinct outcomes', async (t) => {
  const { service, controls } = await connected(t)
  controls.exec = (callback, channel) => {
    callback(null, channel)
    channel.finish(null, 'SIGTERM')
  }
  const signaled = await service.exec(id, 'trusted command')
  assert.equal(signaled.status, 'signaled')
  assert.equal(signaled.exitCode, null)
  assert.equal(signaled.signal, 'SIGTERM')

  controls.exec = (callback, channel) => {
    callback(null, channel)
    channel.finish()
  }
  const unknown = await service.exec(id, 'trusted command')
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.reason, 'EXIT_STATUS_MISSING')

  controls.exec = (callback) => callback(new Error('secret detail'))
  await assert.rejects(service.exec(id, 'trusted command'), failsWith('EXEC_FAILED'))
})

test('timeout, cancellation and connection loss interrupt waits without claiming remote termination', async (t) => {
  const { service, clients, controls } = await connected(t)
  controls.exec = (callback, channel) => callback(null, channel)
  const timedOut = await service.exec(id, 'slow', { timeoutMs: 10 })
  assert.equal(timedOut.status, 'unknown')
  assert.equal(timedOut.reason, 'EXEC_TIMEOUT')
  assert.equal(clients[0].channels[0].closedByClient, true)
  assert.equal(service.getConnectionStatus(id), 'connected')

  const abort = new AbortController()
  const pending = service.exec(id, 'cancel', { signal: abort.signal })
  abort.abort(new Error('secret detail'))
  const cancelled = await pending
  assert.equal(cancelled.status, 'unknown')
  assert.equal(cancelled.reason, 'ABORTED')
  assert.equal(cancelled.signal, null)
  await assert.rejects(service.exec(id, 'cancelled before send', { signal: abort.signal }), failsWith('ABORTED'))
  assert.equal(clients[0].commands.length, 2)

  const incomplete = service.exec(id, 'side effect only once')
  clients[0].emit('end')
  const disconnected = await incomplete
  assert.equal(disconnected.status, 'unknown')
  assert.equal(disconnected.reason, 'CONNECTION_LOST')
  assert.deepEqual(clients[0].commands, ['slow', 'cancel', 'side effect only once'])
  await assert.rejects(service.exec(id, 'connected only'), failsWith('NOT_CONNECTED'))
})

test('timeouts cover exec-channel acquisition and preserve an already observed exit', async (t) => {
  const { service, clients, controls } = await connected(t)
  controls.exec = () => {}
  const opening = await service.exec(id, 'unacknowledged', { timeoutMs: 10 })
  assert.equal(opening.reason, 'EXEC_TIMEOUT')
  assert.equal(opening.status, 'unknown')
  assert.equal(clients[0].destroyed, true)
  await service.connect(host)

  controls.exec = (callback, channel) => {
    callback(null, channel)
    channel.push(Buffer.from('output'))
    channel.emit('exit', 5)
  }
  const result = await service.execStream(id, 'exit already observed', {
    timeoutMs: 20, maxCaptureBytes: 0, onStdout: () => new Promise(() => {}),
  })
  assert.equal(result.reason, 'EXEC_TIMEOUT')
  assert.equal(result.status, 'exited')
  assert.equal(result.exitCode, 5)
  assert.equal(result.stdout, '')
  assert.equal(result.truncated, true)
  assert.equal(clients[1].channels[0].closedByClient, true)
})

test('output callback failure is sanitized and releases the active channel', async (t) => {
  const { service, controls, clients } = await connected(t)
  controls.exec = (callback, channel) => {
    callback(null, channel)
    channel.push(Buffer.from('output'))
  }
  const result = await service.execStream(id, 'trusted command', {
    async onStdout() { throw new Error('secret detail') },
  })
  assert.equal(result.reason, 'OUTPUT_CALLBACK_FAILED')
  assert.equal(result.status, 'unknown')
  assert.equal(result.stdout, 'output')
  assert.equal(clients[0].channels[0].closedByClient, true)
})
