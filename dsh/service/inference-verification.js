const modelId = /^[A-Za-z0-9][A-Za-z0-9._/+\-]{0,95}$/

const channelErrors = new Map([
  ['SSH_CHANNEL_OPEN_REJECTED', 'SSH 服务器拒绝打开通道'],
  ['SSH_CHANNEL_QUEUE_FULL', '本地 SSH 通道队列已满'],
  ['SSH_CHANNEL_QUEUE_TIMEOUT', '等待 SSH 通道槽位超时'],
  ['SSH_CHANNEL_OPEN_TIMEOUT', '等待 SSH 通道打开超时'],
  ['SSH_CHANNEL_CLOSE_TIMEOUT', '旧 SSH 通道关闭超时'],
  ['SSH_CHANNEL_GENERATION_RETIRED', '原 SSH 连接已停止接收新的通道'],
])

export function inferenceChannelFailure(error) {
  const message = channelErrors.get(error?.code)
  return message ? `${message}；本次请求未取得 HTTP 结果，不能据此判断模型健康` : undefined
}
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`

function serviceOrigin(baseUrl) {
  let url
  try { url = new URL(baseUrl) } catch { throw new Error('请提供已确认的 HTTP(S) 服务入口。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || !['/', '/v1', '/v1/'].includes(url.pathname)) throw new Error('服务入口仅支持 HTTP(S) origin 或 /v1，不要包含凭据、查询参数或额外路径。')
  return url.origin
}

export function createInferenceVerifier({ ssh, target, port, baseUrl, model, mode = 'chat', signal }) {
  const origin = serviceOrigin(baseUrl)
  if (typeof model !== 'string' || !modelId.test(model)) throw new Error('请提供服务实际应返回的模型 ID。')
  if (!['chat', 'completion'].includes(mode)) throw new Error('不支持的推理接口类型。')
  const inferencePath = mode === 'chat' ? '/v1/chat/completions' : '/v1/completions'
  async function request(path, payload) {
    signal?.throwIfAborted()
    const seconds = payload ? 90 : 5
    const bodyArgs = payload ? ` -H 'Content-Type: application/json' --data-binary ${quote(JSON.stringify(payload))}` : ''
    const command = `curl -q --noproxy '*' --silent --show-error --globoff --max-filesize 262144 --max-time ${seconds} --write-out '\\n%{http_code}'${bodyArgs} -- ${quote(origin + path)}`
    const { stdout, exitCode, truncated } = await ssh.runDetailed(target, command, { port, signal, timeout: (seconds + 5) * 1000 })
    signal?.throwIfAborted()
    const match = /\n(\d{3})$/.exec(stdout)
    return { path, statusCode: match ? Number(match[1]) : 0, exitCode, truncated, body: match ? stdout.slice(0, match.index) : '' }
  }
  const ok = (r) => r.exitCode === 0 && !r.truncated && r.statusCode >= 200 && r.statusCode < 300
  const httpEvidence = ({ path, statusCode, exitCode, truncated }) => ({ path, statusCode, ...(exitCode !== 0 && { exitCode }), ...(truncated && { truncated }) })
  const failure = (r) => r.exitCode === 28 ? '请求超时'
    : r.truncated || r.exitCode === 63 ? '响应超过大小限制'
    : r.exitCode !== 0 ? `请求未完成（退出码 ${r.exitCode ?? '未知'}）`
    : `HTTP ${r.statusCode || '无响应'}`
  const retryable = (r) => !r.truncated && (r.exitCode === 0 ? [502, 503, 504].includes(r.statusCode) : [7, 28, 52, 56].includes(r.exitCode))
  function json(r) {
    try { return JSON.parse(r.body) } catch { return null }
  }
  return {
    async readiness() {
      const healthChecks = []
      let health = await request('/v1/health')
      healthChecks.push(httpEvidence(health))
      if (health.exitCode === 0 && !health.truncated && [404, 405].includes(health.statusCode)) {
        health = await request('/health')
        healthChecks.push(httpEvidence(health))
      }
      if (!ok(health)) return { status: 'not-ready', retryable: retryable(health), healthChecks, evidence: `${health.path} 未就绪：${failure(health)}。` }
      const models = await request('/v1/models')
      const checks = { healthChecks, models: httpEvidence(models) }
      if (!ok(models)) return { status: 'not-ready', retryable: retryable(models), ...checks, evidence: `/v1/models 未就绪：${failure(models)}。` }
      const data = json(models)?.data
      if (!Array.isArray(data) || !data.some((entry) => entry?.id === model)) {
        return { status: 'not-ready', retryable: false, ...checks, evidence: '/v1/models 未列出指定的模型 ID。' }
      }
      return { status: 'ready', ...checks, evidence: `${health.path} HTTP ${health.statusCode}；/v1/models HTTP ${models.statusCode}，已列出 ${model}。` }
    },
    async infer() {
      const prompt = 'Reply with a short greeting.'
      const input = mode === 'chat' ? { messages: [{ role: 'user', content: prompt }] } : { prompt }
      const response = await request(inferencePath, { model, ...input, stream: false, max_tokens: 32, temperature: 0 })
      const inference = httpEvidence(response)
      if (!ok(response)) return { status: 'failed', inference, evidence: `${inferencePath} 推理请求失败：${failure(response)}。` }
      const result = json(response)
      const output = Array.isArray(result?.choices) && result.choices
        .map((choice) => mode === 'chat' ? choice?.message?.content : choice?.text)
        .find((text) => typeof text === 'string' && text.trim())
      if (result?.model !== model || !output) return { status: 'failed', inference, evidence: `${inferencePath} HTTP ${response.statusCode}，但模型 ID 不匹配、响应格式错误或生成内容为空。` }
      const characters = output.trim().length
      return { status: 'verified', inference, model, characters, evidence: `${inferencePath} HTTP ${response.statusCode}，模型 ${model} 实际生成非空文本（${characters} 字符）。` }
    },
  }
}
