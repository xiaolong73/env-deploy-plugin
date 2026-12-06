import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { utils as spreadsheet, write as writeWorkbook } from 'xlsx'
import { readSshPassword, targetPasswordFile } from '../dsh/infrastructure/ssh/ssh-credentials.js'
import { createSshService } from '../dsh/infrastructure/ssh/ssh-service.js'
import { createSsh2Backend } from '../dsh/infrastructure/ssh/ssh2-backend.js'
import { openSshWorkbenchStore, workbenchTargetId } from '../dsh/infrastructure/ssh/ssh-workbench-store.js'
import { sshConnectionsResource } from '../dsh/infrastructure/http/ssh-connections-resource.js'
import { ownerResource } from '../dsh/infrastructure/http/workbench-access.js'
import { registerSshLoginTool } from '../dsh/tools/ssh-login-tool.js'
import { metricsResource } from '../dsh/infrastructure/http/metrics-resource.js'
import { createMetricsSampler } from '../dsh/service/metrics-sampler.js'
import { probeMachine } from '../dsh/service/machine-probe.js'
import { createScriptRuns } from '../dsh/service/script-runs.js'
import { validateSources } from '../dsh/service/log-watch.js'
import { registerMachineConnectionsTool } from '../dsh/tools/machine-info.js'
import { registerScriptRunTool } from '../dsh/tools/script-run-tool.js'
import { matchingSshConnections } from '../dsh/domain/ssh-target.js'
import { readSshSpreadsheet } from '../src/host/ssh-spreadsheet.js'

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

const userText = (text, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text }] })

test('直接使用用户在对话里提供的 SSH 账号和密码', async () => {
  const hostname = '192.0.2.50'
  const port = 51022
  const username = 'ops'
  const password = 'test-fixture@with.punctuation!'
  const attempts = []
  const registerConnection = async (input, options) => {
    attempts.push(input)
    assert.equal(options.signal.aborted, false)
    return { id: 'machine', target: 'machine', address: input.hostname, port: input.port, username: input.username }
  }
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, { registerConnection, listConnections: () => [] })
  const messages = [
    userText(`帮我连接 ssh ops@192.0.2.50，端口51022，密码${password}, 给我看一下机器状态`),
    userText('重新连接一下'),
    userText('ssh ops@192.0.2.50:51022，密码=ignored-fixture', 'skill-catalog'),
  ]
  const caller = { agent: { session: { id: 'session', deriveMessages: () => messages } } }
  const result = await tool.execute({ username, targets: [{ hostname, port }] }, caller)
  assert.deepEqual(attempts, [{ hostname, port, username, password }])
  assert.equal(result.status, 'ready')
  assert.ok(!JSON.stringify(tool.output.presentationMeta(null, result)).includes(password))
  assert.ok(!JSON.stringify(tool.output.render(null, result)).includes(password))
})

test('按文件名读取用户的 TXT 附件并使用每台机器的凭据直接登录', async () => {
  const contents = Buffer.from('IP：192.0.2.11\r\n用户名：ops\r\n端口：51022\r\n密码：fixture-first\r\n\r\n主机名：node-b\r\n账号：admin\r\n密码：fixture-second\r\n')
  const attachment = { attachmentId: 'fixture-file', name: '机器.txt', bytes: contents.length }
  const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'file', attachment }] }]
  const caller = { agent: { session: { id: 'session', deriveMessages: () => messages } } }
  const attempts = []
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, {
    async *readAttachment(ref) {
      assert.equal(ref, attachment)
      yield contents.subarray(0, 19)
      yield contents.subarray(19)
    },
    listConnections: () => [],
    async registerConnection(input) {
      attempts.push(input)
      return { id: input.hostname, target: input.hostname, address: input.hostname, port: input.port, username: input.username }
    },
  })
  const first = { hostname: '192.0.2.11', port: 51022, username: 'ops', password: 'fixture-first' }
  const second = { hostname: 'node-b', port: 22, username: 'admin', password: 'fixture-second' }
  const result = await tool.execute({ attachmentName: attachment.name }, caller)
  assert.equal(result.status, 'ready')
  assert.deepEqual(attempts, [first, second])
  assert.doesNotMatch(JSON.stringify(result), /fixture-first|fixture-second/)

  attempts.length = 0
  const selected = await tool.execute({ attachmentName: attachment.name, targets: [{ hostname: first.hostname }] }, caller)
  assert.equal(selected.status, 'ready')
  assert.deepEqual(attempts, [first])
  const wrongPort = await tool.execute({ attachmentName: attachment.name, targets: [{ hostname: first.hostname, port: 22 }] }, caller)
  assert.equal(wrongPort.status, 'failed')
  assert.deepEqual(attempts, [first])
})

test('TXT 登录只接收用户的附件名，拒绝来源不符或端口填写无效的内容', async () => {
  const contents = Buffer.from('IP: 192.0.2.11\n用户名: ops\n端口: custom\n密码: fixture-only')
  const attachment = { attachmentId: 'fixture-file', name: 'machine.txt', bytes: contents.length }
  const file = { type: 'file', attachment }
  let reads = 0
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, {
    async *readAttachment() { reads++; yield contents },
    listConnections: () => [],
    registerConnection: () => assert.fail('unexpected login'),
  })
  const caller = (message) => ({ agent: { session: { id: 'session', deriveMessages: () => [message] } } })
  const user = caller({ role: 'user', source: { kind: 'user' }, content: [file] })
  const injected = caller({ role: 'user', source: { kind: 'skill-catalog' }, content: [file] })
  await assert.rejects(tool.execute({ attachmentName: '../machine.txt' }, user), /上传的 TXT、CSV 或 Excel 附件原文件名/)
  await assert.rejects(tool.execute({ attachmentName: attachment.name }, injected), /找不到用户上传/)
  assert.equal(reads, 0)
  await assert.rejects(tool.execute({ attachmentName: attachment.name }, user), /端口必须填写为数字/)
  assert.equal(reads, 1)
})

test('用 CSV、XLSX 和 XLS 附件登录，保留密码文本和非默认端口', async (t) => {
  const workbook = spreadsheet.book_new()
  const sheet = spreadsheet.aoa_to_sheet([
    ['IP', '主机名', 'SSH 用户名', '密码', 'SSH 端口'],
    ['192.0.2.15', 'node-label', 'ops', 123, 51022],
  ])
  sheet.D2.z = '00000'
  spreadsheet.book_append_sheet(workbook, sheet, '机器')
  spreadsheet.book_append_sheet(workbook, spreadsheet.aoa_to_sheet([
    ['hostname', 'username', 'password'], ['node-b', 'admin', 'fixture-second!'],
  ]), '更多机器')
  spreadsheet.book_append_sheet(workbook, spreadsheet.aoa_to_sheet([
    ['hostname', 'username', 'password'], ['hidden-node', 'ops', 'fixture-hidden'],
  ]), '备份')
  spreadsheet.book_set_sheet_visibility(workbook, '备份', 1)

  const first = { hostname: '192.0.2.15', username: 'ops', password: '00123', port: 51022 }
  const second = { hostname: 'node-b', username: 'admin', password: 'fixture-second!', port: 22 }
  const fixtures = [
    ['机器.xlsx', writeWorkbook(workbook, { type: 'buffer', bookType: 'xlsx' }), [first, second]],
    ['机器.XLS', writeWorkbook(workbook, { type: 'buffer', bookType: 'biff8' }), [first, second]],
    ['机器.csv', Buffer.from('\ufeffIP,用户名,密码,端口\r\n192.0.2.15,ops,"00012,fixture",51022\r\n'), [{ ...first, password: '00012,fixture' }]],
    ['机器-GBK.csv', Buffer.from('49502cd3c3bba7c3fb2cc3dcc2eb0d0a3139322e302e322e31352c6f70732c30303132330d0a', 'hex'), [{ ...first, port: 22 }]],
  ]
  for (const [name, contents, expected] of fixtures) {
    await t.test(name, async () => {
      const attachment = { attachmentId: 'fixture-file', name, bytes: contents.length }
      const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'file', attachment }] }]
      const attempts = []
      const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, {
        async *readAttachment(ref) { assert.equal(ref, attachment); yield contents },
        readSpreadsheet: readSshSpreadsheet,
        listConnections: () => [],
        async registerConnection(input) {
          attempts.push(input)
          return { id: input.hostname, target: input.hostname, address: input.hostname, port: input.port, username: input.username }
        },
      })
      const caller = { agent: { session: { id: 'session', deriveMessages: () => messages } } }
      const result = await tool.execute({ attachmentName: name }, caller)
      assert.equal(result.status, 'ready')
      assert.deepEqual(attempts, expected)
      for (const { password } of expected) assert.ok(!JSON.stringify(result).includes(password))
    })
  }
})

test('机器信息表格拒绝凭据公式和缺失表头', () => {
  const workbook = spreadsheet.book_new()
  const sheet = spreadsheet.aoa_to_sheet([['IP', '用户名', '密码'], ['192.0.2.15', 'ops', 'fixture-only']])
  sheet.C2.f = '"fixture-only"'
  spreadsheet.book_append_sheet(workbook, sheet, '机器')
  const contents = writeWorkbook(workbook, { type: 'buffer', bookType: 'xlsx' })
  assert.throws(() => readSshSpreadsheet(contents, 'xlsx'), /第 2 行须填写实际值/)
  assert.throws(() => readSshSpreadsheet(Buffer.from('IP,用户名\n192.0.2.15,ops\n'), 'csv'), /首行须包含/)
})

test('同一条对话里的不同机器分别使用各自凭据，缺少匹配时不尝试登录', async () => {
  const attempts = []
  const registerConnection = async ({ hostname, port, username, password }) => {
    attempts.push({ hostname, port, username, password })
    if (hostname === '192.0.2.25') throw new Error(`认证失败 ${password}`)
    return { id: hostname, target: hostname, address: hostname, port, username }
  }
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, { registerConnection, listConnections: () => [] })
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
  assert.deepEqual(result.failed, [
    { hostname: '192.0.2.11', port: 22, error: '当前对话中的 SSH 凭据无法匹配该机器。' },
    { hostname: '192.0.2.25', port: 22, error: '认证失败 •••' },
  ])
})

test('复用已保存的连接，缺少或无法匹配凭据时直接返回原因', async () => {
  const machine = { address: '192.0.2.50', port: 51022, username: 'ops', target: 'saved-ops' }
  const other = { ...machine, username: 'admin', target: 'saved-admin' }
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, {
    registerConnection: () => assert.fail('unexpected login'), listConnections: () => [machine, other],
  })
  const caller = { agent: { session: { id: 'session' } } }
  const saved = { hostname: machine.address }
  const missing = { hostname: '192.0.2.51' }
  // 监控页的目标可能只有地址，或同时带有已接入的 SSH 标识。
  assert.deepEqual(matchingSshConnections([machine], { address: machine.address }), [machine])
  assert.deepEqual(matchingSshConnections([machine, other], { target: machine.target, address: machine.address }), [machine])
  assert.deepEqual(matchingSshConnections([machine, other], { target: machine.target, address: machine.address, username: other.username }), [])
  const mixed = await tool.execute({ action: 'request', username: 'ops', targets: [saved, missing] }, caller)
  assert.deepEqual(mixed, { status: 'partial', machines: [machine], failed: [
    { ...missing, port: 22, error: '当前对话中的 SSH 凭据无法匹配该机器。' },
  ] })

  const ambiguous = await tool.execute({ action: 'request', targets: [saved] }, caller)
  assert.equal(ambiguous.status, 'failed')
  assert.match(ambiguous.failed[0].error, /多个匹配/)

  for (const [username, target] of [['ops', { ...saved, port: 22 }], ['new-admin', saved]]) {
    const result = await tool.execute({ username, targets: [target] }, caller)
    assert.deepEqual(result, { status: 'failed', machines: [], failed: [
      { hostname: machine.address, port: 22, error: '当前对话中的 SSH 凭据无法匹配该机器。' },
    ] })
  }
})

test('直接登录后保存凭据并复用同一条 SSH 连接', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-ssh-chat-login-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { service, clients } = await fixture(t, { trust: '{}', workbenchPath: directory })
  const { hostname, port, username, password } = workbenchInput
  const tool = registerSshLoginTool({ tools: { register: (spec) => spec } }, service)
  const messages = [userText(`IP：${hostname}\n端口：${port}\n账号：${username}\n密码：${password}`)]
  const caller = { agent: { session: { id: 'session', deriveMessages: () => messages } } }
  const connecting = tool.execute({ username, targets: [{ hostname, port }] }, caller)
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
  const machine = store.save(endpoint, 'fixture-only')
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

  const { service: reopened, clients: newClients } = await fixture(t, { trust: '{}', workbenchPath })
  const loginTool = registerSshLoginTool(ctx, reopened)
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
