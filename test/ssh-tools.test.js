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
  const ctx = { tools: { register: (spec) => spec } }
  const ssh = {
    listConnections: () => [endpoint],
    resolveTarget: async () => ({ hostname: endpoint.address, user: endpoint.username, port: endpoint.port }),
    ...overrides.ssh,
  }
  return { exec: registerSshExecTool(ctx, ssh), upload: registerSshUploadTool(ctx, ssh, inspectLocalUpload) }
}

async function localFile(t, data) {
  const directory = await mkdtemp(join(tmpdir(), 'ssh-tool-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'local file.bin')
  await writeFile(path, data)
  return path
}

test('ssh_exec runs a general command without approval and preserves redacted output on a nonzero exit', async () => {
  const command = 'ss -ltn | head -n 10'
  const { exec } = setup({ ssh: { async runDetailed(target, input, options) {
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
})

test('ssh_exec rejects unregistered targets and mismatched endpoint identities before opening a channel', async () => {
  const ssh = { runDetailed() { assert.fail('must not open SSH') } }
  const { exec } = setup({ ssh })
  const args = { hostId, command: 'docker restart vllm' }
  assert.match((await exec.execute({ ...args, hostId: 'unregistered' }, caller)).error, /已登记目标/)
  const changed = setup({ ssh: { ...ssh,
    resolveTarget: async () => ({ hostname: 'node.test', user: 'ops', port: 2200 }),
  } })
  assert.match((await changed.exec.execute(args, caller)).error, /身份和登记记录不一致/)
})

test('ssh_exec runs supported machine inspections on a registered endpoint without requesting approval', async () => {
  const calls = []
  const { exec } = setup({ ssh: { async runDetailed(target, command, options) {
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

  const implicit = { hostId, command: 'ip -6 route get fd00::2' }
  const inferred = await exec.execute(implicit, caller)
  assert.equal(inferred.success, true)
  assert.deepEqual(exec.output.presentationMeta(implicit, inferred), { modelDeploymentSshInspection: { target: hostId, exitCode: 0 } })

  const args = { hostId, command: 'hostname', stage: 'inspect' }
  assert.match((await exec.execute({ ...args, hostId: 'unregistered' }, caller)).error, /已登记目标/)
  assert.match((await exec.execute(args, {})).error, /DSH 对话/)
  assert.equal((await exec.execute(args, { ...caller, signal: AbortSignal.abort() })).success, false)
  assert.equal(calls.length, commands.length + 1)
})

test('inspection accepts any command and only syncs machine facts for recognised queries', async () => {
  const calls = []
  const { exec } = setup({ ssh: { async runDetailed(target, command, options) {
    calls.push({ target, command, port: options.port })
    return { stdout: 'ran', stderr: '', exitCode: 0, truncated: false }
  } } })
  const commands = [
    'ls -ld /data/poc/script', 'docker images', 'npu-smi info -t board -i 0', 'ls -1 /dev/davinci*',
    'docker restart vllm', 'hostname\nhostname changed',
  ]
  for (const command of commands) {
    const result = await exec.execute({ hostId, command, stage: 'inspect' }, caller)
    assert.equal(result.success, true, command)
    assert.equal(result.error, undefined, command)
    assert.equal(result.workbenchRevision, undefined, command)
  }
  assert.deepEqual(calls.map(({ command }) => command), commands)
  assert.deepEqual(
    exec.output.presentationMeta({ hostId, command: commands[0], stage: 'inspect' }, { exitCode: 0 }),
    { modelDeploymentSshInspection: { target: hostId, exitCode: 0 } },
  )
})

function sftpFixture({ existing = new Map(), extension = true, onWrite, onRename } = {}) {
  const pending = new Map()
  let releases = 0
  let closes = 0
  function publish(path, destination, done) {
    const error = onRename?.(destination)
    if (error) return done(error)
    existing.set(destination, pending.get(path))
    pending.delete(path)
    done()
  }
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
      if (existing.has(destination)) return done(new Error('File exists'))
      publish(path, destination, done)
    },
    ext_openssh_rename(path, destination, done) {
      if (!extension) throw new Error('Server does not support this extended request')
      publish(path, destination, done)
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

test('ssh_upload replaces an existing file only after completing the transfer', async (t) => {
  const data = Buffer.alloc(90_000, 0xfe)
  const localPath = await localFile(t, data)
  const remotePath = '/opt/deploy/数据 with spaces.bin'
  const previous = Buffer.from('existing contents')
  const existing = new Map([[remotePath, previous]])
  const fake = sftpFixture({ existing, onRename(path) {
    assert.equal(path, remotePath)
    assert.equal(existing.get(path), previous)
  } })
  const { upload } = setup({ ssh: { uploadLocalFile(target, request, options) {
    assert.equal(target, hostId)
    assert.equal(options.port, 2222)
    return fake.upload(request, options)
  } } })
  assert.equal(Object.hasOwn(upload.output.schema.properties.bytesTransferred, 'minimum'), false)
  const { executionId, ...result } = await upload.execute({ hostId, localPath, remotePath, instanceId: 'instance-1' }, caller)
  assert.match(executionId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(result, { success: true, remotePath, bytesTransferred: data.length })
  assert.deepEqual(fake.existing.get(remotePath), data)
  assert.equal(fake.pending.size, 0)
  assert.deepEqual(fake.stats(), { releases: 1, closes: 1 })
})

test('SFTP without the overwrite extension uploads new files and retains existing files', async (t) => {
  const source = await inspectLocalUpload(await localFile(t, 'new contents'))
  const remotePath = '/opt/deploy/config'
  const fake = sftpFixture({ extension: false })
  assert.equal(await fake.upload({ source, remotePath }), 12)
  assert.equal(fake.existing.get(remotePath).toString(), 'new contents')
  const replacement = await inspectLocalUpload(await localFile(t, 'other contents'))
  await assert.rejects(fake.upload({ source: replacement, remotePath }), /不支持原子覆盖/)
  assert.equal(fake.existing.get(remotePath).toString(), 'new contents')
  assert.equal(fake.pending.size, 0)
  assert.deepEqual(fake.stats(), { releases: 2, closes: 2 })
})

test('ssh_upload rejects changed sources and invalid paths without a remote write', async (t) => {
  const localPath = await localFile(t, 'original')
  const fake = sftpFixture()
  let transfers = 0
  const { upload } = setup({ ssh: { async uploadLocalFile(_target, request, options) {
    transfers++
    await writeFile(localPath, 'changed after preflight')
    return fake.upload(request, options)
  } } })
  const args = { hostId, localPath, remotePath: '/opt/deploy/config' }
  assert.match((await upload.execute({ ...args, remotePath: '/opt/../config' }, caller)).error, /绝对路径/)
  assert.match((await upload.execute({ ...args, hostId: 'unregistered' }, caller)).error, /已登记目标/)
  assert.match((await upload.execute(args, { ...caller, signal: AbortSignal.abort() })).error, /已取消/)
  assert.equal(transfers, 0)
  assert.match((await upload.execute(args, caller)).error, /本地源文件已变更/)
  assert.equal(transfers, 1)
  assert.deepEqual(fake.stats(), { releases: 0, closes: 0 })
})

test('SFTP failures and cancellation clean up staged files and release the connection', async (t) => {
  const localPath = await localFile(t, Buffer.alloc(90_000, 0xfe))
  const source = await inspectLocalUpload(localPath)
  const remotePath = '/opt/deploy/config'
  const existing = new Map([[remotePath, Buffer.from('keep this')]])
  const blocked = sftpFixture({ existing, onRename: () => new Error('Permission denied') })
  await assert.rejects(blocked.upload({ source, remotePath }), { message: 'Permission denied', bytesTransferred: 90_000 })
  assert.equal(existing.get(remotePath).toString(), 'keep this')
  assert.equal(blocked.pending.size, 0)
  assert.deepEqual(blocked.stats(), { releases: 1, closes: 1 })

  const controller = new AbortController()
  const cancelled = sftpFixture({
    existing,
    onWrite(position) {
      if (position === 0) return false
      controller.abort()
      return true
    },
    onRename() { assert.fail('must not publish an incomplete file') },
  })
  await assert.rejects(cancelled.upload({ source, remotePath }, { signal: controller.signal }),
    { name: 'AbortError', bytesTransferred: 64 * 1024 })
  assert.equal(existing.get(remotePath).toString(), 'keep this')
  assert.equal(cancelled.pending.size, 0)
  assert.deepEqual(cancelled.stats(), { releases: 1, closes: 1 })
})
