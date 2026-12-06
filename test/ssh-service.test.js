import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { readSshPassword, targetPasswordFile } from '../dsh/infrastructure/ssh/ssh-credentials.js'
import { createSshService } from '../dsh/infrastructure/ssh/ssh-service.js'
import { createSsh2Backend } from '../dsh/infrastructure/ssh/ssh2-backend.js'
import { openSshWorkbenchStore, workbenchTargetId } from '../dsh/infrastructure/ssh/ssh-workbench-store.js'
import { sshConnectionsResource, sshLoginHandler } from '../dsh/infrastructure/http/ssh-connections-resource.js'
import { ownerResource } from '../dsh/infrastructure/http/workbench-access.js'
import { createSshLoginRequests } from '../dsh/service/ssh-login.js'
import { registerSshLoginTool } from '../dsh/tools/ssh-login-tool.js'
import { metricsResource } from '../dsh/infrastructure/http/metrics-resource.js'
import { createMetricsSampler } from '../dsh/service/metrics-sampler.js'
import { probeMachine } from '../dsh/service/machine-probe.js'
import { createScriptRuns } from '../dsh/service/script-runs.js'
import { validateSources } from '../dsh/service/log-watch.js'
import { registerMachineConnectionsTool } from '../dsh/tools/machine-info.js'
import { registerScriptRunTool } from '../dsh/tools/script-run-tool.js'
import { matchingSshConnections } from '../dsh/domain/ssh-target.js'

const key = Buffer.concat([Buffer.from('\0\0\0\x0bssh-ed25519\0\0\0\x20'), Buffer.alloc(32, 1)])
const pin = `SHA256:${createHash('sha256').update(key).digest('base64url').replace(/-/g, '+').replace(/_/g, '/')}`
const trust = JSON.stringify({ 'node.test': { port: 2222, fingerprints: [pin] } })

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
  ready(hostKey = key) {
    if (!this.options.hostVerifier || this.options.hostVerifier(hostKey)) this.emit('ready')
    else this.emit('error', new Error('host verifier rejected key'))
  }
}

async function fixture(t, { getTargetPassword = () => null, ...options } = {}) {
  const clients = []
  const service = await createSshService({
    trust, configPath: null, knownHostsPath: null, available: async () => true, ...options,
    createBackend: () => createSsh2Backend({
      password: 'test-only',
      getTargetPassword,
      createClient: () => { const client = new Client(); clients.push(client); return client },
    }),
  })
  t.after(() => service.dispose())
  return { service, clients }
}

test('SSH2 operations reject missing or malformed trust without starting a connection', async (t) => {
  const { service, clients } = await fixture(t)
  await assert.rejects(service.run('unconfigured', ['hostname']), /可信指纹/)
  assert.throws(() => service.stream('unconfigured', 'hostname'), /可信指纹/)
  await assert.rejects(service.upload('unconfigured', {}), /可信指纹/)
  await assert.rejects(service.resolveTarget('unconfigured'), /可信指纹/)
  assert.equal(clients.length, 0)
  await assert.rejects(createSshService({ trust: '{', configPath: null }), /DSH_DEPLOY_SSH_TRUST/)
  await assert.rejects(createSshService({ trust: '{"node.test":{"allowUnverified":"true"}}', configPath: null }), /allowUnverified/)
  const empty = await createSshService({ trust: '{}', configPath: null, knownHostsPath: null })
  await assert.rejects(empty.run('unconfigured', ['hostname']), /可信指纹/)
  const missing = await createSshService({ trust, configPath: null, knownHostsPath: null, available: async () => false })
  await assert.rejects(missing.run('user@node.test', ['hostname']), /ssh2 不可用/)
})

const connectionUrl = 'http://localhost:7331/model-deployment/ssh-connections'
const workbenchInput = { hostname: '192.0.2.50', port: 51022, username: 'ops', password: 'fixture-unique-password' }
const pause = () => new Promise((resolve) => setImmediate(resolve))

const userText = (text, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })

test('对话已提供目标账号密码时直接发起 SSH 登录，无需密码卡片', async () => {
  const hostname = '192.0.2.50'
  const port = 51022
  const username = 'ops'
  const password = 'test-fixture@with.punctuation!'
  const attempts = []
  const requests = createSshLoginRequests({ registerConnection: async (input, options) => {
    attempts.push(input)
    assert.equal(options.signal.aborted, false)
    return { id: 'machine', target: 'machine', address: input.hostname, port: input.port, username: input.username, trustSource: 'known_hosts' }
  } })
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, requests, () => [])
  const messages = [
    userText(`帮我连接 ssh ops@192.0.2.50，端口51022，密码${password}\n给我看一下机器状态`),
    userText('重新连接一下'),
    userText('ssh ops@192.0.2.50:51022，密码不可信来源', 'skill-catalog'),
  ]
  const caller = { agent: { session: { id: 'session', deriveMessages: () => messages } } }
  const result = await tool.execute({ action: 'request', username, targets: [{ hostname, port }] }, caller)
  assert.deepEqual(attempts, [{ hostname, port, username, password }])
  assert.equal(result.status, 'ready')
  assert.equal(result.token, undefined)
  assert.ok(!JSON.stringify(tool.output.presentationMeta(null, result)).includes(password))
  assert.ok(!JSON.stringify(tool.output.render(null, result)).includes(password))
  requests.clear()
})

test('同一条对话里的不同机器分别使用各自凭据，缺少匹配时不尝试登录', async (t) => {
  const attempts = []
  const requests = createSshLoginRequests({ registerConnection: async ({ hostname, port, username, password }) => {
    attempts.push({ hostname, port, username, password })
    if (hostname === '192.0.2.25') throw new Error(`认证失败 ${password}`)
    return { id: hostname, target: hostname, address: hostname, port, username, trustSource: 'manual' }
  } })
  t.after(() => requests.clear())
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, requests, () => [])
  const messages = [userText('IP: 192.0.2.11\n用户: ops\n端口: 51022\n密码: `test-first`\nIP: 192.0.2.25\n用户: ops\n密码: test-second')]
  const caller = { agent: { session: { id: 'session', deriveMessages: () => messages } } }
  const result = await tool.execute({ action: 'request', username: 'ops', targets: [
    { hostname: '192.0.2.11', port: 51022 },
    { hostname: '192.0.2.25', port: 22 },
    { hostname: '192.0.2.11', port: 22 },
  ] }, caller)
  assert.deepEqual(attempts, [
    { hostname: '192.0.2.11', port: 51022, username: 'ops', password: 'test-first' },
    { hostname: '192.0.2.25', port: 22, username: 'ops', password: 'test-second' },
  ])
  assert.equal(result.status, 'partial')
  assert.deepEqual(result.pendingTargets, [{ hostname: '192.0.2.11', port: 22 }])
  assert.deepEqual(result.failed, [{ hostname: '192.0.2.25', port: 22, error: '认证失败 •••' }])
})

test('只有缺少匹配连接和对话凭据的目标才进入密码卡片', async (t) => {
  const machine = { address: '192.0.2.50', port: 51022, username: 'ops', target: 'saved-ops' }
  const other = { ...machine, username: 'admin', target: 'saved-admin' }
  const login = createSshLoginRequests({ registerConnection: () => assert.fail('unexpected login') })
  t.after(() => login.clear())
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, login, () => [machine, other])
  const caller = { agent: { session: { id: 'session' } } }
  const saved = { hostname: machine.address }
  const missing = { hostname: '192.0.2.51' }
  // 监控页的目标可能只有地址，或同时带有已接入的 SSH 标识。
  assert.deepEqual(matchingSshConnections([machine], { address: machine.address }), [machine])
  assert.deepEqual(matchingSshConnections([machine, other], { target: machine.target, address: machine.address }), [machine])
  assert.deepEqual(matchingSshConnections([machine, other], { target: machine.target, address: machine.address, username: other.username }), [])
  const mixed = await tool.execute({ action: 'request', username: 'ops', targets: [saved, missing] }, caller)
  assert.deepEqual(mixed, { status: 'partial', machines: [machine], failed: [], pendingTargets: [missing] })

  const ambiguous = await tool.execute({ action: 'request', targets: [saved] }, caller)
  assert.equal(ambiguous.status, 'failed')
  assert.match(ambiguous.failed[0].error, /多个匹配/)
  assert.equal(ambiguous.token, undefined)

  for (const [username, target] of [['ops', { ...saved, port: 22 }], ['new-admin', saved]]) {
    const request = await tool.execute({ action: 'request', username, targets: [target] }, caller)
    assert.equal(request.status, 'awaiting-credentials')
    assert.equal(request.username, username)
    assert.deepEqual(request.hosts, [{ hostname: machine.address, port: 22 }])
  }
})

test('对话密码登录建立一条可复用的 SSH 连接，密码未进入工具结果', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-chat-login-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { service, clients } = await fixture(t, { trust: '{}', workbenchPath: directory })
  const login = createSshLoginRequests({ registerConnection: service.registerConnection })
  t.after(() => login.clear())
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, login, service.listConnections)
  const caller = { agent: { session: { id: 'session' } } }
  const request = await tool.execute({ action: 'request', username: 'ops', targets: [{ hostname: '192.0.2.50', port: 51022 }] }, caller)
  const publicResult = tool.output.render(null, request)[0].text
  assert.ok(!publicResult.includes(request.token))
  assert.equal(tool.output.presentationMeta(null, request).modelDeploymentSshLogin.token, request.token)
  const waiting = tool.execute({ action: 'wait', requestId: request.requestId }, caller)
  assert.equal((await tool.execute({ action: 'wait', requestId: request.requestId }, { agent: { session: { id: 'other' } } })).status, 'expired')

  const handler = sshLoginHandler(login)
  const submit = (body, { origin, site, remoteAddress = '127.0.0.1', token = request.token } = {}) => new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))])
    req.method = 'POST'
    req.headers = {
      origin, 'sec-fetch-site': site, host: 'localhost:7331',
      'content-type': 'application/json', 'x-model-deployment-ssh-token': token,
    }
    req.socket = { remoteAddress }
    const res = new EventEmitter()
    res.writeHead = (status) => { res.status = status }
    res.end = (text) => resolve({ status: res.status, body: JSON.parse(text) })
    void handler(req, res).catch(reject)
  })
  const check = { check: true }
  assert.equal((await submit(check, { origin: 'https://example.org' })).status, 403)
  assert.equal((await submit(check, { origin: 'null', site: 'cross-site' })).status, 403)
  assert.equal((await submit(check, { remoteAddress: '192.0.2.55' })).status, 403)
  assert.equal((await submit(check, { origin: 'null', token: 'invalid' })).status, 410)
  const malformed = await submit(`{ "password": ${workbenchInput.password} }`)
  assert.equal(malformed.status, 400)
  assert.doesNotMatch(malformed.body.error, /fixture-unique-password/)
  assert.equal((await submit(check)).body.status, 'awaiting-credentials')
  assert.equal((await submit(check, { origin: 'http://localhost:7331', remoteAddress: '::ffff:127.0.0.1' })).body.status, 'awaiting-credentials')
  const response = submit({ password: workbenchInput.password, hostname: '192.0.2.99', username: 'ignored' }, {
    origin: 'null', site: 'same-origin',
  })
  for (let retry = 0; !clients.length && retry < 20; retry++) await pause()
  assert.equal(clients.length, 1)
  assert.equal(clients[0].options.host, '192.0.2.50')
  assert.equal(clients[0].options.username, 'ops')
  assert.equal(clients[0].options.port, 51022)
  assert.equal(clients[0].options.password, workbenchInput.password)
  clients[0].ready()
  const result = await waiting
  const { body } = await response
  assert.equal(result.status, 'ready')
  assert.deepEqual(body.machines, result.machines)
  assert.ok(!JSON.stringify([result, body]).includes(workbenchInput.password))
  await service.run(result.machines[0].target, ['hostname'], { port: 51022 })
  await service.run(result.machines[0].target, ['hostname'])
  assert.equal(clients.length, 1)
  assert.equal((await submit({ password: workbenchInput.password })).status, 410)
})

test('password cards limit pending requests per conversation and retain results for late waiters', async (t) => {
  const login = createSshLoginRequests({ registerConnection: async ({ hostname, port, username }) => ({ address: hostname, port, username }) })
  t.after(() => login.clear())
  const targets = [{ hostname: '192.0.2.50', port: 51022 }]
  const open = (sessionId = 'first') => login.open({ sessionId, targets, username: 'ops' })
  const [cancelled, completed] = Array.from({ length: 4 }, () => open())
  assert.throws(() => open(), /4 个待处理/)
  assert.equal(open('second').status, 'awaiting-credentials')
  assert.deepEqual(await login.submit(cancelled.token, { cancel: true }), { status: 'cancelled' })
  assert.equal(open().status, 'awaiting-credentials')
  assert.throws(() => open(), /4 个待处理/)
  const result = await login.submit(completed.token, { password: 'fixture-only' })
  assert.equal(result.status, 'ready')
  assert.equal(open().status, 'awaiting-credentials')
  assert.deepEqual(await login.wait('first', cancelled.requestId), { status: 'cancelled' })
  assert.deepEqual(await login.wait('first', completed.requestId), result)
  assert.equal(login.pending(completed.token), false)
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
  const machine = store.save(endpoint, 'fixture-only', { fingerprints: [pin], source: 'manual' }, pin)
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
  await assert.rejects(service.resolveTarget(direct, { port: workbenchInput.port }), /缺少可信指纹或直连配置.*新机器请先接入 SSH/)
  assert.equal(clients.length, 0)
  const enrolled = service.registerConnection(workbenchInput)
  await pause()
  assert.equal(service.listConnections().length, 0)
  assert.equal(clients[0].options.port, 51022)
  assert.equal(clients[0].options.password, workbenchInput.password)
  clients[0].ready()
  const machine = await enrolled
  assert.ok(!JSON.stringify(machine).includes(workbenchInput.password))
  assert.equal(machine.trustSource, 'tofu')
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

  const { service: reopened, clients: newClients } = await fixture(t, { trust: '{}', workbenchPath })
  const login = createSshLoginRequests({ registerConnection: reopened.registerConnection })
  t.after(() => login.clear())
  const loginTool = registerSshLoginTool(ctx, login, reopened.listConnections)
  const saved = await loginTool.execute({ action: 'request', username: machine.username, targets: [{ hostname: machine.address }] }, {
    agent: { session: { id: 'session-test', deriveMessages: () => assert.fail('unexpected history lookup') } },
  })
  assert.deepEqual(saved, { status: 'ready', machines: [machine], failed: [] })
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
  const probe = probeMachine({ target: machine.target }, reopened)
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
  assert.equal((await probe).port, 51022)
  assert.equal((await (await sample).json()).devices.length, 16)
  const page = await tracker.response(new Request('http://localhost/runs', { headers: { 'x-run-view': run.viewId } })).json()
  assert.equal(page.runs[0].status, 'succeeded')

  newClients[0].destroy()
  const changed = assert.rejects(reopened.run(machine.target, ['hostname']), /SSH 主机密钥校验失败.*51022/)
  await pause()
  assert.equal(newClients[1].options.hostVerifier(Buffer.from('another host key')), false)
  newClients[1].emit('error', new Error('handshake failure'))
  await changed

  const rejected = assert.rejects(service.registerConnection({ ...workbenchInput, username: 'new-user' }), /SSH 主机密钥校验失败/)
  await pause()
  assert.equal(clients[1].options.hostVerifier(Buffer.from('another host key')), false)
  clients[1].emit('error', new Error('handshake failure'))
  await rejected
  assert.deepEqual(service.listConnections(), [machine])

  const otherPort = service.registerConnection({ ...workbenchInput, port: 51023 })
  await pause()
  clients[2].ready(Buffer.from('distinct port host key'))
  const second = await otherPort
  assert.notEqual(second.target, machine.target)
  assert.deepEqual(list.execute({ address: machine.address, port: 51022 }, context).machines, [machine])
  assert.deepEqual(list.execute({ address: machine.address, port: 51023 }, context).machines, [second])
})

test('workbench does not publish credentials or trust for failed and cancelled enrollments', async (t) => {
  const workbenchPath = await mkdtemp(join(tmpdir(), 'dsh-ssh2-enrollment-'))
  t.after(() => rm(workbenchPath, { recursive: true, force: true }))
  const { service, clients } = await fixture(t, { trust: '{}', workbenchPath })
  const failed = assert.rejects(service.registerConnection(workbenchInput), /SSH 认证失败/)
  await pause()
  assert.equal(clients[0].options.hostVerifier(key), true)
  clients[0].emit('error', Object.assign(new Error('authentication failed'), { level: 'client-authentication' }))
  await failed
  const abort = new AbortController()
  const cancelled = assert.rejects(service.registerConnection(workbenchInput, { signal: abort.signal }), { name: 'AbortError' })
  await pause()
  assert.equal(clients[1].options.hostVerifier(Buffer.from('different first key')), true)
  abort.abort()
  await cancelled
  assert.equal(clients[1].destroyed, true)
  assert.deepEqual(service.listConnections(), [])
})

test('configured direct targets use their own passwords and keep separate verified connections', async (t) => {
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
      '192.0.2.5': { ...target, allowUnverified: true },
      other: { ...target, username: 'admin', port: 22, allowUnverified: true },
      pinned: { ...target, fingerprints: [pin], allowUnverified: true },
    }),
    getTargetPassword: (details) => readSshPassword(passwordFor(details)),
  })
  assert.deepEqual(await service.resolveTarget('ops@192.0.2.5'), {
    hostname: '192.0.2.5', user: 'ops', port: 2222, transport: 'ssh2',
  })
  const direct = service.run('ops@192.0.2.5', ['hostname'])
  const other = service.run('other', ['hostname'])
  const pinned = assert.rejects(service.run('pinned', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.deepEqual(clients.map(({ options }) => [options.username, options.port, options.password]), [
    ['ops', 2222, 'test-one'], ['admin', 22, 'test-two'], ['ops', 2222, 'test-one'],
  ])
  for (const client of clients.slice(0, 2)) {
    assert.equal('hostVerifier' in client.options, false)
    client.ready()
  }
  assert.equal(clients[2].options.hostVerifier(Buffer.from('wrong key')), false)
  clients[2].emit('error', new Error('failure'))
  await Promise.all([direct, other, pinned])
})

test('configured aliases keep host, username, port and per-target trust', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh2-trust-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'ssh-trust.json')
  await writeFile(configPath, JSON.stringify({
    'NODE-A': { hostname: 'node.test', username: 'ops', port: 2222, fingerprints: [pin] },
    'node-b': { hostname: 'old.test', username: 'old', fingerprints: [pin] },
  }))
  const otherPin = 'SHA256:' + createHash('sha256').update('different host key').digest('base64').replace(/=+$/, '')
  const { service, clients } = await fixture(t, {
    configPath, trust: JSON.stringify({ 'node-b': { hostname: 'node.test', username: 'ops', port: 2222, fingerprints: [otherPin] } }),
  })
  assert.deepEqual(await service.resolveTarget('NODE-A'), { hostname: 'node.test', user: 'ops', port: 2222, transport: 'ssh2' })
  assert.equal((await service.resolveTarget('admin@node-b')).user, 'admin')
  const first = service.run('node-a', ['hostname'])
  await Promise.resolve()
  assert.equal(clients[0].options.host, 'node.test')
  assert.equal(clients[0].options.port, 2222)
  clients[0].ready()
  await first
  const other = assert.rejects(service.run('node-b', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.equal(clients.length, 2)
  clients[1].ready()
  await other
})

test('stream and upload follow an explicit SSH port instead of the configured endpoint', async (t) => {
  const { service, clients } = await fixture(t, {
    trust: JSON.stringify({
      alias: { hostname: 'node.test', username: 'ops', port: 51022, allowUnverified: true },
      other: { hostname: 'node.test', username: 'ops', port: 51023, allowUnverified: true },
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
    writeFile: (path, _body, options, done) => { assert.equal(path, '/opt/scripts/start.sh'); assert.equal(options.flag, 'wx'); done() },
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

test('reuses known_hosts keys for direct targets and configured endpoints', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-known-hosts-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const knownHostsPath = join(directory, 'known_hosts')
  const salt = Buffer.alloc(20, 2)
  const digest = createHmac('sha1', salt).update('[hidden.test]:2222').digest('base64')
  const publicKey = `ssh-ed25519 ${key.toString('base64')}`
  const otherKey = Buffer.from(key)
  otherKey[otherKey.length - 1] = 2
  const otherPin = `SHA256:${createHash('sha256').update(otherKey).digest('base64').replace(/=$/, '')}`
  await writeFile(knownHostsPath, [
    `NODE.test,192.0.2.5 ${publicKey} comment`,
    `|1|${salt.toString('base64')}|${digest} ${publicKey}`,
    `*.private.test,!excluded.private.test ${publicKey}`,
    `revoked.test ${publicKey}`,
    `@revoked revoked.?est ${publicKey}`,
    `@cert-authority cert.test ${publicKey}`,
    `malformed.test ssh-rsa ${key.toString('base64')}`,
  ].join('\r\n'))
  const { service, clients } = await fixture(t, {
    knownHostsPath,
    trust: JSON.stringify({
      alias: { hostname: 'hidden.test', username: 'ops', port: 2222 },
      pinned: { hostname: 'node.test', username: 'ops', fingerprints: [otherPin] },
      'revoked-pin': { hostname: 'revoked.test', username: 'ops', fingerprints: [pin], allowUnverified: true },
      'remaining-pin': { hostname: 'revoked.test', username: 'ops', fingerprints: [pin, otherPin] },
      'revoked.test': { allowUnverified: true },
      'known-direct': { hostname: 'node.test', username: 'ops', allowUnverified: true },
    }),
  })
  for (const host of ['hidden.test', 'excluded.private.test', 'cert.test', 'malformed.test', 'unknown.test']) {
    await assert.rejects(service.run(`ops@${host}`, ['hostname']), /known_hosts/)
  }
  await assert.rejects(service.run('ops@revoked.test', ['hostname']), /主机密钥已撤销/)
  await assert.rejects(service.run('revoked-pin', ['hostname']), /主机密钥已撤销/)
  assert.equal(clients.length, 0)
  for (const host of ['192.0.2.5', 'worker.private.test']) {
    assert.equal((await service.resolveTarget(`ops@${host}`)).port, 22)
  }

  const direct = service.run('ops@NODE.test', ['hostname'])
  const known = service.run('known-direct', ['hostname'])
  const mapped = service.run('alias', ['hostname'])
  await Promise.resolve()
  assert.deepEqual(clients.map(({ options }) => [options.host, options.port, options.username]), [
    ['node.test', 22, 'ops'], ['hidden.test', 2222, 'ops'],
  ])
  assert.equal(typeof clients[0].options.hostVerifier, 'function')
  for (const client of clients) client.ready()
  await Promise.all([direct, known, mapped])

  const rejected = assert.rejects(service.run('pinned', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.equal(clients.length, 3)
  clients[2].ready()
  await rejected

  const remaining = service.run('remaining-pin', ['hostname'])
  await pause()
  assert.equal(clients[3].options.hostVerifier(key), false)
  clients[3].ready(otherKey)
  await remaining
})

test('SSH uses the explicit port and only trusts keys for that endpoint', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-known-hosts-port-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const knownHostsPath = join(directory, 'known_hosts')
  const otherKey = Buffer.from(key)
  otherKey[otherKey.length - 1] = 2
  await writeFile(knownHostsPath, `[node.test]:51022 ssh-ed25519 ${otherKey.toString('base64')}\n`)
  const { service, clients } = await fixture(t, {
    knownHostsPath,
    trust: JSON.stringify({ alias: { hostname: 'node.test', port: 22, username: 'ops', fingerprints: [pin], allowUnverified: true } }),
  })
  assert.equal((await service.resolveTarget('alias')).port, 22)
  assert.equal((await service.resolveTarget('alias', { port: 51022 })).port, 51022)
  await assert.rejects(service.run('alias', ['hostname'], { port: 51023 }), /别名 alias 登记的端口是 22.*指定的端口 51023.*node\.test:51023/)
  assert.equal(clients.length, 0)

  const result = service.run('alias', ['hostname'], { port: 51022 })
  await pause()
  assert.equal(clients.length, 1)
  assert.equal(clients[0].options.port, 51022)
  assert.equal(clients[0].options.host, 'node.test')
  assert.equal(clients[0].options.hostVerifier(key), false)
  clients[0].ready(otherKey)
  await result
})

test('verified SSH targets can use the local default key after agent authentication fails', async (t) => {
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
  const target = { hostname: 'node.test', port: 2222, user: 'ops', pins: [createHash('sha256').update(key).digest()] }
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

test('reuses concurrent handshakes with the configured port and never falls back on key mismatch', async (t) => {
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
  const rejected = assert.rejects(service.run('ops@node.test', ['hostname']), /主机密钥校验失败/)
  await Promise.resolve()
  assert.equal(clients[1].options.hostVerifier(Buffer.from('wrong key')), false)
  clients[1].emit('error', new Error('failure'))
  await rejected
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
  assert.equal(clients[0].options.hostVerifier(Buffer.from('wrong key')), false)
  clients[0].emit('error', new Error('failure'))
  assert.match((await failed).message, /主机密钥校验失败/)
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

test('routes script upload through SFTP with exclusive writes and opt-in readback', async (t) => {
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
    readFile: (path, done) => { calls.push(['read', path]); done(null, Buffer.from(files[0].body)) },
    end: () => calls.push(['end']),
  })
  clients[0].ready()
  const result = await pending
  const sha256 = createHash('sha256').update(files[0].body).digest('hex')
  assert.deepEqual(result, { destination: directory, files: [{ name: 'start.sh', sha256 }] })
  assert.deepEqual(calls, [['write', '/opt/scripts/start.sh', files[0].body, 'wx'], ['read', '/opt/scripts/start.sh'], ['end']])
  calls.length = 0
  await service.upload('ops@node.test', { directory, files })
  assert.deepEqual(calls, [['write', '/opt/scripts/start.sh', files[0].body, 'wx'], ['end']])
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
      assert.equal(path, '/opt/config/server.json')
      assert.deepEqual(data, Buffer.from('{}'))
      assert.equal(options.flag, 'wx')
      done()
    },
    end() { ended++ },
  })
  await service.upload(target, { directory, files })
  assert.equal(ended, 2)
  assert.equal(clients.length, 1)
})
