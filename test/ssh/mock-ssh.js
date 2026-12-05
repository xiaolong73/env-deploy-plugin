import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { posix } from 'node:path'
import { Ssh2Service } from '../../src/infrastructure/ssh/ssh2-service.ts'

const key = Buffer.from('mock SSH host key')
const fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').slice(0, -1)
export const host = {
  hostId: 'host-1', host: '192.0.2.10', username: 'tester',
  authentication: { type: 'password', password: 'mock-only-password' },
  hostKeyFingerprints: [fingerprint],
}

export function fixture() {
  const clients = []
  const files = new Map()
  const directories = new Set(['.', '/'])
  const controls = {
    manualConnect: false,
    connectError: undefined,
    exec: undefined,
    read: undefined,
    write: undefined,
  }
  const service = new Ssh2Service(() => {
    const client = new MockClient(controls, files, directories)
    clients.push(client)
    return client
  })
  return { service, clients, controls, files, directories }
}

class MockClient extends EventEmitter {
  constructor(controls, files, directories) {
    super()
    this.controls = controls
    this.files = files
    this.directories = directories
    this.channels = []
    this.sftpChannels = []
    this.commands = []
    this.destroyed = false
    this.authAttempted = false
  }

  connect(config) {
    this.config = config
    if (!this.controls.manualConnect) queueMicrotask(() => this.handshake())
  }

  handshake() {
    if (this.destroyed) return
    if (!this.config.hostVerifier(key)) {
      this.emit('error', new Error('mock rejected host key'))
      return
    }
    this.authAttempted = true
    if (this.controls.connectError) this.emit('error', this.controls.connectError)
    else this.emit('ready')
  }

  exec(command, callback) {
    this.commands.push(command)
    const channel = new MockExecChannel()
    this.channels.push(channel)
    if (this.controls.exec) this.controls.exec(callback, channel)
    else {
      callback(null, channel)
      queueMicrotask(() => channel.finish(0))
    }
  }

  sftp(callback) {
    const channel = new MockSftp(this.controls, this.files, this.directories)
    this.sftpChannels.push(channel)
    queueMicrotask(() => callback(null, channel))
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.emit('close')
    for (const channel of [...this.channels, ...this.sftpChannels]) channel.destroy()
  }
}

class MockExecChannel extends Readable {
  stderr = new Readable({ read() {} })
  stdinEnded = false
  closedByClient = false
  finished = false

  _read() {}

  end() {
    this.stdinEnded = true
  }

  finish(code, signal) {
    if (this.finished) return
    this.finished = true
    if (code !== undefined || signal !== undefined) this.emit('exit', code, signal)
    this.push(null)
    this.stderr.push(null)
    this.emit('close', code, signal)
  }

  destroy() {
    this.closedByClient = true
    this.finish()
    return this
  }
}

function sftpError(code = 4) {
  return Object.assign(new Error('mock secret detail'), { code })
}

class MockSftp extends EventEmitter {
  constructor(controls, files, directories) {
    super()
    this.controls = controls
    this.files = files
    this.directories = directories
    this.closed = false
  }

  stat(path, callback) {
    const isFile = this.files.has(path)
    const isDirectory = this.directories.has(path)
    if (path === '/denied') return callback(sftpError(3))
    if (!isFile && !isDirectory) return callback(sftpError(2))
    callback(null, {
      isFile: () => isFile, isDirectory: () => isDirectory, isSymbolicLink: () => false,
      size: this.files.get(path)?.length ?? 0, mode: isFile ? 0o100600 : 0o40700,
      uid: 1000, gid: 1001, atime: 123, mtime: 456,
    })
  }

  fstat(handle, callback) {
    this.stat(handle.toString(), callback)
  }

  open(path, mode, attrs, callback = attrs) {
    if (mode === 'wx') {
      if (this.files.has(path) || !this.directories.has(posix.dirname(path))) return callback(sftpError())
      this.files.set(path, Buffer.alloc(0))
    } else if (!this.files.has(path)) return callback(sftpError(2))
    callback(null, Buffer.from(path))
  }

  write(handle, chunk, offset, length, position, callback) {
    const old = this.files.get(handle.toString())
    this.files.set(handle.toString(), Buffer.concat([old.subarray(0, position), chunk.subarray(offset, offset + length)]))
    if (this.controls.write) this.controls.write(callback)
    else callback(null)
  }

  read(handle, buffer, offset, length, position, callback) {
    if (this.controls.read) return this.controls.read(callback)
    const count = this.files.get(handle.toString()).copy(buffer, offset, position, position + length)
    callback(null, count)
  }

  close(_handle, callback) {
    callback(null)
  }

  mkdir(path, callback) {
    if (this.files.has(path) || this.directories.has(path)) return callback(sftpError())
    this.directories.add(path)
    callback(null)
  }

  rename(from, to, callback) {
    if (this.files.has(to)) return callback(sftpError())
    this.ext_openssh_rename(from, to, callback)
  }

  ext_openssh_rename(from, to, callback) {
    this.files.set(to, this.files.get(from))
    this.files.delete(from)
    callback(null)
  }

  unlink(path, callback) {
    this.files.delete(path)
    callback(null)
  }

  destroy() {
    if (this.closed) return
    this.closed = true
    this.emit('close')
  }
}
