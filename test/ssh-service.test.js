import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { readSshPassword, targetPasswordFile } from '../dsh/infrastructure/ssh/ssh-credentials.js'
import { createSshService } from '../dsh/infrastructure/ssh/ssh-service.js'
import { createSsh2Backend } from '../dsh/infrastructure/ssh/ssh2-backend.js'
import { openSshWorkbenchStore, workbenchTargetId } from '../dsh/infrastructure/ssh/ssh-workbench-store.js'
import { sshConnectionsResource } from '../dsh/infrastructure/http/ssh-connections-resource.js'
import { ownerResource } from '../dsh/infrastructure/http/workbench-access.js'
import { registerSshLoginTool } from '../dsh/tools/ssh-login-tool.js'
import { metricsResource } from '../dsh/infrastructure/http/metrics-resource.js'
import { createMetricsSampler } from '../dsh/service/metrics-sampler.js'
import { registerSshExecTool } from '../dsh/tools/ssh-tools.js'
import { createScriptRuns } from '../dsh/service/script-runs.js'
import { validateSources } from '../dsh/service/log-watch.js'
import { registerMachineConnectionsTool } from '../dsh/tools/machine-info.js'
import { registerScriptRunTool } from '../dsh/tools/script-run-tool.js'
import { matchingSshConnections } from '../dsh/domain/ssh-target.js'

const trust = JSON.stringify({ 'node.test': { port: 2222 } })

class Client extends EventEmitter {
  connect(options) { this.options = options }
  destroy() { this.destroyed = true; this.emit('close') }
  exec(_command, callback) {
    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    channel.close = () => channel.emit('close', null)
    callback(null, channel)
    queueMicrotask(() => channel.emit('close', 0))
  }
  ready() { this.emit('ready') }
}

async function fixture(t, { getTargetPassword = () => null, ...options } = {}) {
  const clients = []
  const service = await createSshService({
    trust, configPath: null, available: async () => true, ...options,
    createBackend: () => createSsh2Backend({
      password: 'test-only',
      getTargetPassword,
      getDefaultPrivateKey: () => Buffer.from('fixture private key'),
      createClient: () => { const client = new Client(); clients.push(client); return client },
    }),
  })
  t.after(() => service.dispose())
  return { service, clients }
}

test('SSH2 operations validate endpoints and configuration before starting a connection', async (t) => {
  const { service, clients } = await fixture(t)
  await assert.rejects(service.run('node; hostname', ['hostname']), /有效的 SSH 别名/)
  assert.throws(() => service.stream('node.test', ['hostname'], { port: 0 }), /SSH 端口/)
  await assert.rejects(service.upload('invalid/host', {}), /有效的 SSH 别名/)
  await assert.rejects(service.resolveTarget('ssh-00000000000000000000000000000000'), /找不到已接入/)
  assert.equal(clients.length, 0)
  await assert.rejects(createSshService({ trust: '{', configPath: null }), /DSH_DEPLOY_SSH_TRUST/)
  await assert.rejects(createSshService({ trust: '{"node.test":{"port":0}}', configPath: null }), /hostname、username 和 port/)
  const missing = await createSshService({ trust, configPath: null, available: async () => false })
  await assert.rejects(missing.run('user@node.test', ['hostname']), /ssh2 不可用/)
})

const connectionUrl = 'http://localhost:7331/model-deployment/ssh-connections'
const workbenchInput = { hostname: '192.0.2.50', port: 51022, username: 'ops', password: 'fixture-unique-password' }
const pause = () => new Promise((resolve) => setImmediate(resolve))

const caller = { agent: { session: { id: 'session-test' } } }

test('SSH 登录工具仅接受单台机器的结构化参数并隐藏结果中的凭据', async () => {
  const { hostname, username, password } = workbenchInput
  const target = workbenchTargetId({ hostname, port: 22, username })
  const machine = { id: target, target, address: hostname, port: 22, username }
  const privateKey = 'fixture private key content'
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, async (request, { signal }) => {
    assert.equal(signal.aborted, false)
    assert.equal(request.hostname, hostname)
    assert.equal(request.port, 22)
    assert.equal(request.username, username)
    if (request.privateKey) throw new Error('SSH fixture rejected ' + request.privateKey)
    assert.equal(request.password, password)
    return { ...machine, password }
  })
  assert.equal(tool.name, 'connect_ascend_ssh')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(Object.keys(tool.parameters.properties), ['machineId', 'hostname', 'port', 'username', 'password', 'privateKey'])
  const ready = await tool.execute({ hostname, username, password }, caller)
  assert.deepEqual(ready, { status: 'ready', machines: [machine], failed: [] })
  assert.ok(!JSON.stringify(tool.output.presentationMeta(null, ready)).includes(password))
  const failed = await tool.execute({ hostname, username, privateKey }, caller)
  assert.deepEqual(failed, {
    status: 'failed', machines: [], failed: [{ hostname, port: 22, error: 'SSH fixture rejected •••' }],
  })
  assert.ok(!JSON.stringify(tool.output.render(null, failed)).includes(privateKey))
})

test('直接登录后保存凭据并复用同一条 SSH 连接', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-chat-login-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { service, clients } = await fixture(t, { trust: '{}', workbenchPath: directory })
  const { hostname, port, username, password } = workbenchInput
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, service.registerConnection)
  const connecting = tool.execute({ hostname, port, username, password }, caller)
  for (let retry = 0; !clients[0]?.options && retry < 20; retry++) await pause()
  assert.equal(clients.length, 1)
  assert.equal(clients[0].options.host, hostname)
  assert.equal(clients[0].options.username, username)
  assert.equal(clients[0].options.port, port)
  assert.equal(clients[0].options.password, password)
  clients[0].ready()
  const result = await connecting
  assert.equal(result.status, 'ready')
  assert.deepEqual(service.listConnections(), result.machines)
  assert.ok(!JSON.stringify(result).includes(password))
  await service.run(result.machines[0].target, ['hostname'], { port })
  await service.run(result.machines[0].target, ['hostname'])
  assert.equal(clients.length, 1)
})

test('注册的私钥可用于续连并能替换同一目标的旧认证方式', async (t) => {
  const workbenchPath = await mkdtemp(join(tmpdir(), 'dsh-ssh-private-key-'))
  t.after(() => rm(workbenchPath, { recursive: true, force: true }))
  const { service, clients } = await fixture(t, { trust: '{}', workbenchPath })
  const { hostname, username, password } = workbenchInput
  const endpoint = { hostname, username }
  const privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-key\n-----END OPENSSH PRIVATE KEY-----\n'
  await assert.rejects(service.registerConnection(endpoint), /密码或私钥/)
  await assert.rejects(service.registerConnection({ ...endpoint, password, privateKey }), /两者选一/)
  assert.equal(clients.length, 0)

  const initial = service.registerConnection({ ...endpoint, password })
  await pause()
  clients[0].ready()
  const machine = await initial
  assert.equal(machine.port, 22)
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, service.registerConnection)
  const renewed = tool.execute({ ...endpoint, privateKey }, caller)
  await pause()
  assert.equal(clients[1].options.privateKey, privateKey)
  assert.equal(clients[1].options.password, undefined)
  clients[1].ready()
  assert.deepEqual((await renewed).machines, [machine])
  clients[0].exec = () => assert.fail('used old password connection')
  await service.run(machine.target, ['hostname'])
  assert.equal(clients.length, 2)

  const reopened = await fixture(t, { trust: '{}', workbenchPath })
  const run = reopened.service.run(machine.target, ['hostname'])
  await pause()
  assert.equal(reopened.clients[0].options.privateKey, privateKey)
  assert.equal(reopened.clients[0].options.password, undefined)
  reopened.clients[0].ready()
  await run
})

test('machine list and metrics require a DSH owner before reading data or sampling', async () => {
  const peer = (kind) => ({ principal: { kind } })
  const connection = { admit(request) {
    if (request.headers.get('sec-fetch-site') === 'cross-site') return { rejection: 403 }
    return request.headers.get('cookie') === 'fixture=owner' ? { peer: peer('owner') } : { rejection: 401 }
  } }
  let reads = 0
  let samples = 0
  const list = ownerResource(connection, sshConnectionsResource(() => { reads++; return [] }))
  const metrics = ownerResource(connection, metricsResource({ sample: async () => { samples++; return { devices: [] } } }))
  const owner = { cookie: 'fixture=owner' }
  for (const [resource, url] of [[list, connectionUrl], [metrics, 'http://localhost/metrics?target=node.test']]) {
    assert.equal((await resource(new Request(url))).status, 401)
    assert.equal((await resource(new Request(url, { headers: { ...owner, 'sec-fetch-site': 'cross-site' } }))).status, 403)
    assert.equal((await resource(new Request(url, { headers: owner }), peer('delegate'))).status, 403)
  }
  assert.equal(reads + samples, 0)
  assert.equal((await list(new Request(connectionUrl, { method: 'POST', headers: owner }))).status, 405)
  assert.deepEqual(await (await list(new Request(connectionUrl, { headers: owner }))).json(), { machines: [] })
  assert.equal((await metrics(new Request('http://localhost/metrics?target=node.test'), peer('owner'))).status, 200)
  assert.equal(reads, 1)
  assert.equal(samples, 1)
})

test('workbench list skips invalid records while a direct read still rejects them', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-connection-records-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const warnings = []
  const store = openSshWorkbenchStore(directory, { warn: (message) => warnings.push(message) })
  const endpoint = { hostname: '192.0.2.50', port: 51022, username: 'ops' }
  const machine = store.save(endpoint, { password: 'fixture-only' })
  const invalid = [22, 2222].map((port) => workbenchTargetId({ ...endpoint, port }))
  await writeFile(join(directory, 'targets', `${invalid[0]}.json`), '{ "password": "invalid-raw-text"')
  await writeFile(join(directory, 'targets', `${invalid[1]}.json`), JSON.stringify(machine))
  assert.deepEqual(store.list(), [machine])
  assert.equal(warnings.length, 2)
  for (const id of invalid) {
    assert.throws(() => store.read(id), /SSH 连接配置/)
    assert.ok(warnings.some((warning) => warning.includes(id)))
  }
  assert.doesNotMatch(warnings.join('\n'), /invalid-raw-text/)
})

test('one workbench enrollment persists and shares an exact SSH target across discovery, probe, metrics and approved script runs', async (t) => {
  const workbenchPath = await mkdtemp(join(tmpdir(), 'dsh-ssh2-workbench-'))
  t.after(() => rm(workbenchPath, { recursive: true, force: true }))
  const { service, clients } = await fixture(t, { trust: '{}', workbenchPath })
  const direct = `${workbenchInput.username}@${workbenchInput.hostname}`
  assert.equal((await service.resolveTarget(direct, { port: workbenchInput.port })).port, workbenchInput.port)
  assert.equal(clients.length, 0)
  const enrolled = service.registerConnection(workbenchInput)
  await pause()
  assert.equal(service.listConnections().length, 0)
  assert.equal(clients[0].options.port, 51022)
  assert.equal(clients[0].options.password, workbenchInput.password)
  clients[0].ready()
  const machine = await enrolled
  assert.ok(!JSON.stringify(machine).includes(workbenchInput.password))
  assert.equal('hostVerifier' in clients[0].options, false)
  await assert.rejects(readFile(join(workbenchPath, 'host-keys')), { code: 'ENOENT' })

  // A target saved by the previous version keeps working with its old record.
  await writeFile(join(workbenchPath, 'targets', `${machine.target}.json`), JSON.stringify({ ...machine, trustSource: 'tofu' }))
  const identityName = createHash('sha256').update(JSON.stringify([machine.address, machine.port])).digest('hex')
  await mkdir(join(workbenchPath, 'host-keys'))
  await writeFile(join(workbenchPath, 'host-keys', `${identityName}.json`), 'obsolete record')
  await service.run(machine.target, ['hostname'])
  assert.equal(clients.length, 1)
  await assert.rejects(service.resolveTarget(`another@${machine.target}`), /绑定登录账号/)
  await assert.rejects(service.resolveTarget(machine.target, { port: 22 }), /与对话指定的端口 22 不一致/)
  assert.deepEqual(await service.resolveTarget(machine.target), { hostname: '192.0.2.50', port: 51022, user: 'ops', transport: 'ssh2' })

  const context = { agent: { session: { id: 'session-test' } } }
  const ctx = { tools: { register: (tool) => tool }, approval: { request: async () => 'allowed-once' } }
  const list = registerMachineConnectionsTool(ctx, service.listConnections)
  assert.deepEqual(list.execute({ address: '192.0.2.50', port: 22 }, context).machines, [])
  assert.deepEqual(list.execute({ address: '192.0.2.50', port: 51022 }, context).machines, [machine])

  // Recreate a pre-refactor credential on disk and verify saved targets still reconnect.
  await rm(join(workbenchPath, 'credentials', machine.target + '.json'))
  await mkdir(join(workbenchPath, 'passwords'))
  await writeFile(join(workbenchPath, 'passwords', machine.target), workbenchInput.password, { mode: 0o600 })
  const { service: reopened, clients: newClients } = await fixture(t, { trust: '{}', workbenchPath })
  assert.deepEqual(matchingSshConnections(reopened.listConnections(), { address: machine.address }), [machine])
  assert.deepEqual(matchingSshConnections(reopened.listConnections(), { target: machine.target }), [machine])
  assert.deepEqual(matchingSshConnections(reopened.listConnections(), { target: machine.target, username: 'admin' }), [])
  assert.equal(newClients.length, 0)
  const metrics = metricsResource(createMetricsSampler({ run: reopened.run }))
  const tracker = createScriptRuns({ launch: reopened.stream })
  t.after(() => tracker.dispose())
  const script = registerScriptRunTool(ctx, tracker)
  const npu = await readFile(new URL('./fixtures/npu-smi-info-a3.txt', import.meta.url), 'utf8')
  // A bound connection keeps its own port; the tool cannot override it from the conversation.
  const logs = async ({ viewId, runId }) => (await tracker.response(new Request('http://localhost/runs', { headers: { 'x-run-view': viewId } })).json())
    .logs.filter((row) => row.componentId === runId)
  const mismatched = await script.execute({ target: machine.target, path: '/opt/run.sh', kind: 'script', port: 22 }, context)
  assert.match((await logs(mismatched))[0].message, /与对话指定的端口 22 不一致/)
  const invalidPort = await assert.rejects(script.execute({ target: machine.target, path: '/opt/run.sh', kind: 'script', port: 0 }, context), /SSH 端口/)
  const run = await script.execute({ target: machine.target, path: '/opt/run.sh', kind: 'script' }, context)
  const exec = registerSshExecTool(ctx, reopened)
  const probe = exec.execute({ hostId: machine.target, command: 'hostname', stage: 'inspect' }, context)
  const sample = metrics(new Request(`http://localhost/metrics?target=${machine.target}`))
  await pause()
  assert.equal(newClients.length, 1)
  assert.equal(newClients[0].options.port, 51022)
  assert.equal(newClients[0].options.password, workbenchInput.password)
  newClients[0].exec = (command, callback) => {
    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    channel.end = () => channel
    callback(null, channel)
    queueMicrotask(() => {
      const marker = command.match(/DSH_SCRIPT_START_[0-9a-f-]+/)?.[0]
      if (marker) channel.write(`${marker}\n`)
      else if (command.includes('npu-smi')) channel.write(npu)
      else if (command === 'hostname') channel.write('fixture-node\n')
      channel.emit('close', 0)
    })
  }
  newClients[0].ready()
  const inspected = await probe
  assert.equal(inspected.stdout, 'fixture-node\n')
  assert.equal(inspected.exitCode, 0)
  assert.equal((await (await sample).json()).devices.length, 16)
  const page = await tracker.response(new Request('http://localhost/runs', { headers: { 'x-run-view': run.viewId } })).json()
  assert.equal(page.runs[0].status, 'succeeded')

  assert.equal('hostVerifier' in newClients[0].options, false)
  const otherPort = service.registerConnection({ ...workbenchInput, port: 51023 })
  await pause()
  clients[1].ready()
  const second = await otherPort
  assert.notEqual(second.target, machine.target)
  assert.deepEqual(list.execute({ address: machine.address, port: 51022 }, context).machines, [machine])
  assert.deepEqual(list.execute({ address: machine.address, port: 51023 }, context).machines, [second])
})

test('workbench does not publish credentials for failed and cancelled enrollments', async (t) => {
  const workbenchPath = await mkdtemp(join(tmpdir(), 'dsh-ssh2-enrollment-'))
  t.after(() => rm(workbenchPath, { recursive: true, force: true }))
  const { service, clients } = await fixture(t, { trust: '{}', workbenchPath })
  const failed = assert.rejects(service.registerConnection(workbenchInput), /SSH 认证失败/)
  await pause()
  clients[0].emit('error', Object.assign(new Error('authentication failed'), { level: 'client-authentication' }))
  await failed
  const abort = new AbortController()
  const cancelled = assert.rejects(service.registerConnection(workbenchInput, { signal: abort.signal }), { name: 'AbortError' })
  await pause()
  abort.abort()
  await cancelled
  assert.equal(clients[1].destroyed, true)
  assert.deepEqual(service.listConnections(), [])
  await assert.rejects(readFile(join(workbenchPath, 'credentials', workbenchTargetId(workbenchInput) + '.json')), { code: 'ENOENT' })
})

test('configured direct targets use their own passwords and keep separate connections', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh2-passwords-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const target = { hostname: '192.0.2.5', username: 'ops', port: 2222 }
  const passwordFor = (details) => targetPasswordFile(details, directory)
  const firstPasswordPath = passwordFor({ ...target, user: 'ops' })
  await mkdir(dirname(firstPasswordPath), { mode: 0o700 })
  await writeFile(firstPasswordPath, 'test-one', { mode: 0o600 })
  await writeFile(passwordFor({ ...target, port: 22, user: 'admin' }), 'test-two', { mode: 0o600 })
  const { service, clients } = await fixture(t, {
    trust: JSON.stringify({
      '192.0.2.5': { ...target },
      other: { ...target, username: 'admin', port: 22 },
    }),
    getTargetPassword: (details) => readSshPassword(passwordFor(details)),
  })
  assert.deepEqual(await service.resolveTarget('ops@192.0.2.5'), {
    hostname: '192.0.2.5', user: 'ops', port: 2222, transport: 'ssh2',
  })
  const direct = service.run('ops@192.0.2.5', ['hostname'])
  const other = service.run('other', ['hostname'])
  await Promise.resolve()
  assert.deepEqual(clients.map(({ options }) => [options.username, options.port, options.password]), [
    ['ops', 2222, 'test-one'], ['admin', 22, 'test-two'],
  ])
  for (const client of clients) {
    assert.equal('hostVerifier' in client.options, false)
    client.ready()
  }
  await Promise.all([direct, other])
})

test('configured aliases preserve endpoint and ignore legacy trust fields', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh2-trust-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'ssh-trust.json')
  await writeFile(configPath, JSON.stringify({
    'NODE-A': { hostname: 'node.test', username: 'ops', port: 2222, fingerprints: ['obsolete-legacy-pin'] },
    'node-b': { hostname: 'old.test', username: 'old', fingerprints: ['obsolete-legacy-pin'] },
  }))
  const { service, clients } = await fixture(t, {
    configPath, trust: JSON.stringify({ 'node-b': { hostname: 'node.test', username: 'ops', port: 2222, allowUnverified: false } }),
  })
  assert.deepEqual(await service.resolveTarget('NODE-A'), { hostname: 'node.test', user: 'ops', port: 2222, transport: 'ssh2' })
  assert.equal((await service.resolveTarget('admin@node-b')).user, 'admin')
  const first = service.run('node-a', ['hostname'])
  await Promise.resolve()
  assert.equal(clients[0].options.host, 'node.test')
  assert.equal(clients[0].options.port, 2222)
  clients[0].ready()
  await first
  await service.run('node-b', ['hostname'])
  assert.equal(clients.length, 1)
  assert.equal('hostVerifier' in clients[0].options, false)
})

test('stream and upload follow an explicit SSH port instead of the configured endpoint', async (t) => {
  const { service, clients } = await fixture(t, {
    trust: JSON.stringify({
      alias: { hostname: 'node.test', username: 'ops', port: 51022 },
      other: { hostname: 'node.test', username: 'ops', port: 51023 },
    }),
  })
  assert.throws(() => service.stream('alias', ['hostname'], { port: 0 }), /SSH 端口/)
  assert.throws(() => service.stream('alias', ['hostname'], { port: 70000 }), /SSH 端口/)
  assert.equal(clients.length, 0)
  assert.equal((await service.resolveTarget('alias')).port, 51022)
  assert.equal((await service.resolveTarget('alias', { port: 51022 })).port, 51022)

  const live = service.stream('alias', ['tail', '-F', '/var/log/task.log'], { port: 51022 })
  const closed = new Promise((resolve, reject) => {
    live.once('close', resolve)
    live.once('error', reject)
  })
  const directory = '/opt/scripts'
  const files = [{ name: 'start.sh', body: '#!/bin/sh\n' }]
  const uploaded = service.upload('other', { directory, files }, { port: 51023 })
  await Promise.resolve()
  assert.deepEqual(clients.map(({ options }) => [options.host, options.port, options.username]), [
    ['node.test', 51022, 'ops'], ['node.test', 51023, 'ops'],
  ])
  clients[0].ready()
  assert.equal(await closed, 0)
  clients[1].sftp = (callback) => callback(null, {
    lstat: (_path, done) => done(null, { isDirectory: () => true }),
    realpath: (path, done) => done(null, path),
    writeFile: (path, _body, options, done) => {
      assert.match(path, /^\/opt\/scripts\/\.dsh-upload-[0-9a-f-]{36}$/)
      assert.equal(options.flag, 'wx')
      done()
    },
    rename: (from, to, done) => {
      assert.match(from, /^\/opt\/scripts\/\.dsh-upload-[0-9a-f-]{36}$/)
      assert.equal(to, '/opt/scripts/start.sh')
      done()
    },
    end: () => {},
  })
  clients[1].ready()
  assert.deepEqual(await uploaded, { destination: directory, files: [{ name: 'start.sh' }] })
})

test('log sources keep an explicit SSH port and reject duplicates or invalid ports per endpoint', () => {
  const base = { target: 'ops@node.test', componentId: 'prefill', kind: 'docker', name: 'vllm-prefill' }
  assert.deepEqual(validateSources([base]), [{ ...base, machineId: base.target }])
  assert.deepEqual(validateSources([{ ...base, port: 51022 }]), [{ ...base, machineId: base.target, port: 51022 }])
  assert.equal(validateSources([base, { ...base, port: 51022 }]).length, 2)
  assert.throws(() => validateSources([{ ...base, port: 51022 }, { ...base, port: 51022 }]), /只能登记一次/)
  assert.throws(() => validateSources([{ ...base, port: 0 }]), /SSH 端口/)
})

test('direct SSH connects without saved target configuration', async (t) => {
  const { service, clients } = await fixture(t, { trust: '{}' })
  assert.deepEqual(await service.resolveTarget('ops@node.test'), { hostname: 'node.test', user: 'ops', port: 22, transport: 'ssh2' })
  const direct = service.run('ops@node.test', ['hostname'], { port: 2222 })
  await pause()
  assert.equal(clients[0].options.port, 2222)
  assert.equal('hostVerifier' in clients[0].options, false)
  assert.equal('password' in clients[0].options, false)
  clients[0].ready()
  await direct
})

test('the legacy shared password applies only to configured accounts and ports', async (t) => {
  const { service, clients } = await fixture(t, {
    trust: JSON.stringify({ alias: { hostname: 'node.test', username: 'ops', port: 2222 } }),
  })
  const configured = service.run('alias', ['hostname'])
  const differentAccount = service.run('admin@alias', ['hostname'])
  const differentPort = service.run('alias', ['hostname'], { port: 51022 })
  await pause()
  assert.deepEqual(clients.map(({ options }) => [options.username, options.port, options.password]), [
    ['ops', 2222, 'test-only'], ['admin', 2222, undefined], ['ops', 51022, undefined],
  ])
  for (const client of clients) {
    assert.equal('hostVerifier' in client.options, false)
    client.ready()
  }
  await Promise.all([configured, differentAccount, differentPort])
})

test('SSH targets can use the local default key after agent authentication fails', async (t) => {
  const savedAgent = process.env.SSH_AUTH_SOCK
  process.env.SSH_AUTH_SOCK = '/test/ssh-agent.sock'
  t.after(() => {
    if (savedAgent === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = savedAgent
  })
  let reads = 0
  const localKey = Buffer.from('fixture private key')
  const clients = []
  const ssh = createSsh2Backend({
    getTargetPassword: () => null,
    getDefaultPrivateKey: () => { reads++; return localKey },
    createClient: () => { const client = new Client(); clients.push(client); return client },
  })
  t.after(() => ssh.dispose())
  const target = { hostname: 'node.test', port: 2222, user: 'ops' }
  const result = ssh.run(target, ['hostname'])
  await pause()
  const { agent, authHandler } = clients[0].options
  assert.equal(agent, '/test/ssh-agent.sock')
  assert.equal(authHandler(null), 'none')
  assert.equal(authHandler(['publickey', 'password']), 'agent')
  assert.equal(reads, 0)
  assert.deepEqual(authHandler(['publickey', 'password']), { type: 'publickey', username: 'ops', key: localKey })
  assert.equal(authHandler(['publickey']), false)
  assert.equal(reads, 1)
  clients[0].ready()
  await result
})

test('reuses concurrent handshakes and reconnects after the old transport closes', async (t) => {
  const { service, clients } = await fixture(t)
  const first = service.run('ops@node.test', ['hostname'])
  const second = service.run('ops@NODE.test', ['hostname'])
  await Promise.resolve()
  assert.equal(clients.length, 1)
  assert.equal(clients[0].options.port, 2222)
  assert.equal(clients[0].options.username, 'ops')
  assert.deepEqual(await service.resolveTarget('ops@node.test'), { hostname: 'node.test', user: 'ops', port: 2222, transport: 'ssh2' })
  clients[0].ready()
  await Promise.all([first, second])
  clients[0].destroy()
  const reconnected = service.run('ops@node.test', ['hostname'])
  await Promise.resolve()
  assert.equal(clients.length, 2)
  assert.equal('hostVerifier' in clients[1].options, false)
  clients[1].ready()
  await reconnected
})

test('disposal releases both ready and handshaking clients and refuses new work', async (t) => {
  const { service, clients } = await fixture(t)
  const ready = service.run('ops@node.test', ['hostname'])
  await Promise.resolve()
  clients[0].ready()
  await ready
  const pending = assert.rejects(service.run('other@node.test', ['hostname']), /已停止/)
  await Promise.resolve()
  service.dispose()
  await pending
  assert.equal(clients.length, 2)
  assert.ok(clients.every((client) => client.destroyed))
  await assert.rejects(service.run('ops@node.test', ['hostname']), /已停止/)
})

test('aborting one handshake waiter does not cancel a shared connection', async (t) => {
  const { service, clients } = await fixture(t)
  const abort = new AbortController()
  const cancelled = assert.rejects(service.run('ops@node.test', ['hostname'], { signal: abort.signal }), { name: 'AbortError' })
  const ready = service.run('ops@node.test', ['hostname'])
  abort.abort()
  await cancelled
  assert.equal(clients.length, 1)
  assert.equal(clients[0].destroyed, undefined)
  clients[0].ready()
  await ready
})


test('SSH2 stream startup failure reports no remote exit code', async (t) => {
  const { service, clients } = await fixture(t)
  const stream = service.stream('ops@node.test', ['hostname'])
  const failed = new Promise((resolve) => stream.once('error', resolve))
  const closed = new Promise((resolve) => stream.once('close', resolve))
  await Promise.resolve()
  clients[0].emit('error', Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }))
  assert.match((await failed).message, /端口不通/)
  assert.equal(await closed, null)
})

test('buffered commands and live stdout/stderr streams reuse one SSH2 connection', async (t) => {
  const { service, clients } = await fixture(t)
  const target = 'ops@node.test'
  const live = service.stream(target, ['tail', '-F', '/var/log/task.log'])
  const output = { stdout: '', stderr: '' }
  for (const name of ['stdout', 'stderr']) {
    live[name].setEncoding('utf8').on('data', (text) => { output[name] += text })
  }
  const closed = new Promise((resolve, reject) => {
    live.once('close', resolve)
    live.once('error', reject)
  })
  const buffered = service.run(target, ['hostname'])
  await Promise.resolve()
  assert.equal(clients.length, 1)
  const channels = new Map()
  clients[0].exec = (command, ready) => {
    const channel = new PassThrough()
    channel.stderr = new PassThrough()
    channel.end = () => {} // stdin is separate from stdout on an SSH exec channel.
    channel.close = () => channel.emit('close', null)
    channels.set(command, channel)
    ready(null, channel)
  }
  clients[0].ready()
  await new Promise((resolve) => setImmediate(resolve))
  const tail = channels.get('tail -F /var/log/task.log')
  tail.write('output before exit')
  tail.stderr.write('warning')
  assert.deepEqual(output, { stdout: 'output before exit', stderr: 'warning' })
  tail.emit('close', 0)
  const hostname = channels.get('hostname')
  const split = Buffer.from('昇腾')
  hostname.write(split.subarray(0, 1))
  hostname.write(split.subarray(1))
  hostname.emit('close', 0)
  assert.equal(await closed, 0)
  assert.equal(await buffered, '昇腾')
})

test('routes script upload through SFTP with atomic publish and opt-in readback', async (t) => {
  const { service, clients } = await fixture(t)
  const calls = []
  const directory = '/opt/scripts'
  const files = [{ name: 'start.sh', body: '#!/bin/sh\n' }]
  const pending = service.upload('ops@node.test', { directory, files, verify: true })
  await Promise.resolve()
  clients[0].sftp = (callback) => callback(null, {
    lstat: (_path, done) => done(null, { isDirectory: () => true }),
    realpath: (path, done) => done(null, path),
    writeFile: (path, body, options, done) => { calls.push(['write', path, body, options.flag]); done() },
    rename: (from, to, done) => { calls.push(['rename', from, to]); done() },
    readFile: (path, done) => { calls.push(['read', path]); done(null, Buffer.from(files[0].body)) },
    end: () => calls.push(['end']),
  })
  clients[0].ready()
  const result = await pending
  const sha256 = createHash('sha256').update(files[0].body).digest('hex')
  assert.deepEqual(result, { destination: directory, files: [{ name: 'start.sh', sha256 }] })
  assert.equal(calls.length, 4)
  assert.equal(calls[0][0], 'write')
  assert.match(calls[0][1], /^\/opt\/scripts\/\.dsh-upload-[0-9a-f-]{36}$/)
  assert.equal(calls[0][2], files[0].body)
  assert.equal(calls[0][3], 'wx')
  assert.equal(calls[1][0], 'rename')
  assert.equal(calls[1][1], calls[0][1])
  assert.equal(calls[1][2], '/opt/scripts/start.sh')
  assert.deepEqual(calls[2], ['read', '/opt/scripts/start.sh'])
  assert.deepEqual(calls[3], ['end'])
  calls.length = 0
  await service.upload('ops@node.test', { directory, files })
  assert.equal(calls.length, 3)
  assert.equal(calls[1][0], 'rename')
  assert.equal(calls[1][2], '/opt/scripts/start.sh')
  assert.deepEqual(calls[2], ['end'])
  assert.equal(clients.length, 1)
})

test('SFTP transport accepts configuration bytes and closes channels opened after cancellation', async (t) => {
  const { service, clients } = await fixture(t)
  const target = 'ops@node.test'
  const directory = '/opt/config'
  const files = [{ name: 'server.json', body: new Uint8Array([123, 125]) }]
  const controller = new AbortController()
  const cancelled = service.upload(target, { directory, files }, { signal: controller.signal })
  await Promise.resolve()
  let callback
  clients[0].sftp = (open) => { callback = open }
  clients[0].ready()
  await new Promise((resolve) => setImmediate(resolve))
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  let ended = 0
  callback(null, { end() { ended++ } })
  assert.equal(ended, 1)
  clients[0].sftp = (open) => open(null, {
    lstat: (_path, done) => done(null, { isDirectory: () => true }),
    realpath: (path, done) => done(null, path),
    writeFile: (path, data, options, done) => {
      assert.match(path, /^\/opt\/config\/\.dsh-upload-[0-9a-f-]{36}$/)
      assert.deepEqual(data, Buffer.from('{}'))
      assert.equal(options.flag, 'wx')
      done()
    },
    rename: (from, to, done) => {
      assert.match(from, /^\/opt\/config\/\.dsh-upload-[0-9a-f-]{36}$/)
      assert.equal(to, '/opt/config/server.json')
      done()
    },
    end() { ended++ },
  })
  await service.upload(target, { directory, files })
  assert.equal(ended, 2)
  assert.equal(clients.length, 1)
})
