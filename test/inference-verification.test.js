import test from 'node:test'
import assert from 'node:assert/strict'
import { registerInferenceVerificationTool } from '../dsh/tools/inference-verification-tool.js'

const args = { action: 'verify', target: 'proxy-node', port: 2222, baseUrl: 'http://127.0.0.1:8000/v1/', model: 'org/Model' }
const context = { agent: { session: { id: 'test' } } }
const models = JSON.stringify({ data: [{ id: args.model }] })
const chat = JSON.stringify({ model: args.model, choices: [{ message: { content: 'Hello!' } }] })
const response = (status, body = '', exitCode = 0) => ({ stdout: `${body}\n${status}`, exitCode, truncated: false })
function fixture(responses) {
  const calls = []
  const tool = registerInferenceVerificationTool({ tools: { register: (t) => t } }, {
    async runDetailed(target, command, options) {
      assert.equal(target, args.target)
      assert.equal(options.port, args.port)
      const match = / -- 'http:\/\/127\.0\.0\.1:8000(\/[^']+)'$/.exec(command)
      assert.ok(match)
      calls.push({ path: match[1], command })
      if (!responses.length) throw new Error('Unexpected request')
      const reply = responses.shift()
      if (reply instanceof Error) throw reply
      return reply
    },
  })
  return { calls, run: (overrides) => tool.execute({ ...args, ...overrides }, context) }
}

test('verifies via the business endpoint, falling back on missing versioned health, then sends exactly one chat request', async () => {
  const f = fixture([response(404), response(204), response(200, models), response(200, chat)])
  const result = await f.run()
  assert.equal(result.status, 'verified')
  assert.deepEqual(f.calls.map((c) => c.path), ['/v1/health', '/health', '/v1/models', '/v1/chat/completions'])
  const payload = JSON.parse(/--data-binary '([^']+)'/.exec(f.calls.at(-1).command)[1])
  assert.equal(payload.model, args.model)
  assert.equal(payload.stream, false)
  assert.equal(payload.messages[0].role, 'user')
  assert.equal(result.characters, 6)
  assert.equal(result.inference.statusCode, 200)
  assert.doesNotMatch(JSON.stringify(result), /Hello!/)
})

test('readiness alone never submits a prompt', async () => {
  const f = fixture([response(200), response(200, models)])
  assert.equal((await f.run({ action: 'readiness' })).status, 'ready')
  assert.deepEqual(f.calls.map((c) => c.path), ['/v1/health', '/v1/models'])
})

for (const [label, replies, retryable] of [
  ['health backend unavailable', [response(503)], true],
  ['connection refused', [response('000', '', 7)], true],
  ['authentication error', [response(401)], false],
  ['wrong model list', [response(200), response(200, '{"data":[]}')], false],
]) test(`${label} blocks inference`, async () => {
  const f = fixture([...replies])
  const result = await f.run()
  assert.equal(result.status, 'not-ready')
  assert.equal(result.retryable, retryable)
  assert.equal(f.calls.length, replies.length)
})

for (const [label, reply] of [
  ['timeout', response('000', '', 28)],
  ['non-success status', response(502, chat)],
  ['wrong inference model', response(200, chat.replace(args.model, 'other'))],
  ['empty visible output', response(200, chat.replace('Hello!', '  '))],
]) test(`inference ${label} fails without retry`, async () => {
  const f = fixture([response(200), response(200, models), reply])
  assert.equal((await f.run()).status, 'failed')
  assert.deepEqual(f.calls.map((c) => c.path), ['/v1/health', '/v1/models', '/v1/chat/completions'])
})

test('SSH channel refusal before readiness is a transport failure, not a model health result', async () => {
  const f = fixture([Object.assign(new Error('raw SSH error with sensitive detail'), { code: 'SSH_CHANNEL_OPEN_REJECTED' })])
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.equal(result.failureType, 'ssh-channel')
  assert.match(result.evidence, /SSH 服务器拒绝打开通道.*不能据此判断模型健康/)
  assert.doesNotMatch(result.evidence, /sensitive/)
  assert.deepEqual(f.calls.map((c) => c.path), ['/v1/health'])
})

test('an SSH admission timeout after readiness does not resubmit inference', async () => {
  const f = fixture([response(200), response(200, models), Object.assign(new Error(), { code: 'SSH_CHANNEL_QUEUE_TIMEOUT' })])
  const result = await f.run()
  assert.equal(result.status, 'failed')
  assert.equal(result.failureType, 'ssh-channel')
  assert.equal(result.models.statusCode, 200)
  assert.match(result.evidence, /等待 SSH 通道槽位超时.*未重新发送推理请求/)
  assert.deepEqual(f.calls.map((c) => c.path), ['/v1/health', '/v1/models', '/v1/chat/completions'])
})

test('text completion is available explicitly', async () => {
  const f = fixture([response(200), response(200, models), response(200, JSON.stringify({ model: args.model, choices: [{ text: 'Hello' }] }))])
  assert.equal((await f.run({ mode: 'completion' })).status, 'verified')
  assert.equal(f.calls.at(-1).path, '/v1/completions')
})

test('unsafe or unsupported endpoints are rejected before SSH', async () => {
  const f = fixture([])
  for (const baseUrl of ['file:///etc/passwd', 'http://name:secret@127.0.0.1', 'http://127.0.0.1?a=secret', 'http://127.0.0.1/custom']) {
    await assert.rejects(f.run({ baseUrl }))
  }
  assert.equal(f.calls.length, 0)
})
