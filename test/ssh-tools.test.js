import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectLocalUpload } from '../dsh/infrastructure/ssh/local-upload-source.js'
import { uploadLocalFile } from '../dsh/infrastructure/ssh/ssh2-sftp.js'
import { registerSshExecTool, registerSshUploadTool } from '../dsh/tools/ssh-tools.js'

const hostId = 'ssh-1234567890abcdef1234567890abcdef'
const caller = { agent: { session: { id: 'chat-1' } }, callId: 'call-1' }

function setup(overrides = {}) {
  const endpoint = { target: hostId, address: 'node.test', username: 'ops', port: 2222 }
  const approvals = []
  const ctx = {
    tools: { register: (spec) => spec },
    approval: { request: async (approval) => {
      approvals.push(approval)
      return overrides.approve ? overrides.approve(endpoint) : 'allowed-once'
    } },
  }
  const ssh = {
    listConnections: () => [endpoint],
    resolveTarget: async () => ({ hostname: endpoint.address, user: endpoint.username, port: endpoint.port }),
    ...overrides.ssh,
  }
  return { exec: registerSshExecTool(ctx, ssh), upload: registerSshUploadTool(ctx, ssh, inspectLocalUpload), approvals }
}

async function localFile(t, data) {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-tool-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'local file.bin')
  await writeFile(path, data)
  return path
}

test('ssh_exec uses an enrolled endpoint and preserves separate, redacted output on a nonzero exit', async () => {
  const command = 'ss -ltn | head -n 10'
  const { exec, approvals } = setup({ ssh: { async runDetailed(target, input, options) {
    assert.equal(approvals.length, 1)
    assert.equal(target, hostId)
    assert.equal(input, command)
    assert.equal(options.port, 2222)
    assert.equal(options.timeout, 5000)
    assert.equal(options.signal.aborted, false)
    return { stdout: 'LISTEN', stderr: 'token=fixture-secret', exitCode: 1, truncated: true }
  } } })
  assert.deepEqual(exec.output.schema.properties.exitCode, { oneOf: [{ type: 'integer' }, { type: 'null' }] })
  const { executionId, ...result } = await exec.execute({ hostId, command, timeoutMs: 5000, deploymentId: 'deploy-1' }, caller)
  assert.match(executionId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(result, { success: false, stdout: 'LISTEN', stderr: 'token=[REDACTED]', exitCode: 1, truncated: true })
  assert.match(approvals[0].reason, /ops@node\.test:2222.*ss -ltn.*deploy-1/)
})

test('ssh_exec rejects missing targets, denied approvals and endpoint changes before opening a channel', async () => {
  const ssh = { runDetailed() { assert.fail('must not open SSH') } }
  const denied = setup({ ssh, approve: () => 'denied' })
  const args = { hostId, command: 'hostname' }
  assert.match((await denied.exec.execute({ ...args, hostId: 'unregistered' }, caller)).error, /已登记目标/)
  assert.equal(denied.approvals.length, 0)
  assert.match((await denied.exec.execute(args, caller)).error, /未获批准/)
  const changed = setup({ ssh, approve: (endpoint) => {
    endpoint.port = 2200
    return 'allowed-once'
  } })
  assert.match((await changed.exec.execute(args, caller)).error, /审批期间发生变化/)
})

test('ssh_exec runs supported machine inspections on a registered endpoint without requesting approval', async () => {
  const calls = []
  const { exec, approvals } = setup({ ssh: { async runDetailed(target, command, options) {
    calls.push({ target, command, port: options.port })
    return { stdout: 'ready', stderr: '', exitCode: 0, truncated: false }
  } } })
  const commands = [
    'hostname && npu-smi info && free -h',
    'ip -4 route get 10.20.0.12 && ip -br -4 addr show dev bond0',
    "ss -H -ltn 'sport = :8000'",
    'ps -eo pid,ppid,comm,stat',
    "docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' local/ascend:a3",
    "docker container inspect --format '{{.State.Status}}' vllm",
    "df -hP '/data/model files' && test -r /data/model/config.json",
  ]
  for (const command of commands) assert.equal((await exec.execute({ hostId, command, stage: 'inspect' }, caller)).success, true, command)
  assert.deepEqual(calls, commands.map((command) => ({ target: hostId, command, port: 2222 })))
  assert.equal(approvals.length, 0)

  const args = { hostId, command: 'hostname', stage: 'inspect' }
  assert.match((await exec.execute({ ...args, hostId: 'unregistered' }, caller)).error, /已登记目标/)
  assert.match((await exec.execute(args, {})).error, /DSH 对话/)
  assert.equal((await exec.execute(args, { ...caller, signal: AbortSignal.abort() })).success, false)
  assert.equal(calls.length, commands.length)
  assert.equal(approvals.length, 0)
})

test('inspect stage still requires approval for shell operators and commands outside the status queries', async () => {
  const { exec, approvals } = setup({ approve: () => 'denied', ssh: { runDetailed() {
    assert.fail('unapproved command must not start')
  } } })
  const commands = [
    'hostname; hostname changed', 'hostname && hostname changed', 'hostname\nhostname changed',
    'hostname > /tmp/host', 'hostname | head -n 1', 'df -hP /tmp/$(hostname)',
    'stat "/data/$HOME"', 'cat /etc/shadow', 'ip route get 10.0.0.1 via 10.0.0.2',
    'npu-smi set -t reset', 'docker inspect vllm', 'docker restart vllm', 'docker --host tcp://node.test:2375 ps',
  ]
  for (const command of commands) {
    const result = await exec.execute({ hostId, command, stage: 'inspect' }, caller)
    assert.match(result.error, /未获批准/, command)
  }
  assert.equal(approvals.length, commands.length)
})

function sftpFixture({ existing = new Map(), onWrite, onRename } = {}) {
  const pending = new Map()
  let releases = 0
  let closes = 0
  const sftp = {
    lstat: (_path, done) => done(null, { isDirectory: () => true }),
    realpath: (path, done) => done(null, path),
    open(path, flags, mode, done) {
      assert.match(path, /^\/opt\/deploy\/\.dsh-upload-/)
      assert.deepEqual([flags, mode], ['wx', 0o600])
      pending.set(path, Buffer.alloc(0))
      done(null, Buffer.from(path))
    },
    write(handle, data, start, length, position, done) {
      const path = handle.toString()
      const alreadyWritten = pending.get(path)
      assert.equal(position, alreadyWritten.length)
      if (onWrite?.(position, done)) return
      pending.set(path, Buffer.concat([alreadyWritten, data.subarray(start, start + length)]))
      done(null, length)
    },
    close: (_handle, done) => done(),
    rename(path, destination, done) {
      onRename?.(destination)
      if (existing.has(destination)) return done(new Error('File exists'))
      existing.set(destination, pending.get(path))
      pending.delete(path)
      done()
    },
    unlink(path, done) { pending.delete(path); done() },
    end() { closes++ },
  }
  function acquire() {
    return { client: Promise.resolve({ sftp: (ready) => ready(null, sftp) }), release() { releases++ } }
  }
  return { upload: (request, options) => uploadLocalFile(acquire, request, options), existing, pending,
    stats: () => ({ releases, closes }) }
}

test('ssh_upload sends binary bytes in chunks and reports the exact completed transfer', async (t) => {
  const data = Buffer.alloc(90_000, 0xfe)
  const localPath = await localFile(t, data)
  const remotePath = '/opt/deploy/数据 with spaces.bin'
  const fake = sftpFixture()
  const { upload, approvals } = setup({ ssh: { uploadLocalFile(target, request, options) {
    assert.equal(approvals.length, 1)
    assert.equal(target, hostId)
    assert.equal(options.port, 2222)
    return fake.upload(request, options)
  } } })
  assert.equal(Object.hasOwn(upload.output.schema.properties.bytesTransferred, 'minimum'), false)
  const { executionId, ...result } = await upload.execute({ hostId, localPath, remotePath, instanceId: 'instance-1' }, caller)
  assert.match(executionId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(result, { success: true, remotePath, bytesTransferred: data.length })
  assert.match(approvals[0].reason, /local file\.bin.*90000 字节.*数据 with spaces\.bin.*instance-1/)
  assert.deepEqual(fake.existing.get(remotePath), data)
  assert.equal(fake.pending.size, 0)
  assert.deepEqual(fake.stats(), { releases: 1, closes: 1 })
})

test('ssh_upload rejects changed sources and invalid paths without a remote write', async (t) => {
  const localPath = await localFile(t, 'original')
  const fake = sftpFixture()
  const { upload, approvals } = setup({ approve: async () => {
    await writeFile(localPath, 'changed during approval')
    return 'allowed-once'
  }, ssh: { uploadLocalFile: (_target, request, options) => fake.upload(request, options) } })
  const args = { hostId, localPath, remotePath: '/opt/deploy/config' }
  assert.match((await upload.execute({ ...args, remotePath: '/opt/../config' }, caller)).error, /绝对路径/)
  assert.equal(approvals.length, 0)
  assert.match((await upload.execute(args, caller)).error, /本地源文件已变更/)
  assert.deepEqual(fake.stats(), { releases: 0, closes: 0 })
})

test('SFTP failures and cancellation clean up staged files and release the connection', async (t) => {
  const localPath = await localFile(t, Buffer.alloc(90_000, 0xfe))
  const source = await inspectLocalUpload(localPath)
  const remotePath = '/opt/deploy/config'
  const existing = new Map([[remotePath, Buffer.from('keep this')]])
  const blocked = sftpFixture({ existing })
  await assert.rejects(blocked.upload({ source, remotePath }), { message: 'File exists', bytesTransferred: 90_000 })
  assert.equal(existing.get(remotePath).toString(), 'keep this')
  assert.equal(blocked.pending.size, 0)
  assert.deepEqual(blocked.stats(), { releases: 1, closes: 1 })

  const controller = new AbortController()
  const cancelled = sftpFixture({
    onWrite(position) {
      if (position === 0) return false
      controller.abort()
      return true
    },
    onRename() { assert.fail('must not publish an incomplete file') },
  })
  await assert.rejects(cancelled.upload({ source, remotePath }, { signal: controller.signal }),
    { name: 'AbortError', bytesTransferred: 64 * 1024 })
  assert.equal(cancelled.pending.size, 0)
  assert.deepEqual(cancelled.stats(), { releases: 1, closes: 1 })
})
