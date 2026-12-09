import { createInferenceVerifier, inferenceChannelFailure } from '../service/inference-verification.js'

export function registerInferenceVerificationTool(ctx, ssh) {
  return ctx.tools.register({
    name: 'verify_ascend_inference',
    description: '从指定 SSH 节点调用已确认的模型服务接口。readiness 只检查健康与模型列表；verify 在检查通过后发送一次实际推理请求。不读取日志、不修改部署状态。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['action', 'target', 'baseUrl', 'model'],
      properties: {
        action: { type: 'string', enum: ['readiness', 'verify'] },
        target: { type: 'string', minLength: 1, maxLength: 253, description: '能够访问业务入口的已登记 SSH 目标。' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: 'SSH 端口，不是模型服务端口。' },
        baseUrl: { type: 'string', minLength: 1, maxLength: 512, description: '从该 SSH 节点访问的已确认 HTTP(S) 服务地址，可以带 /v1。P/D 整体验收填业务 Proxy；仅核对单个角色时可用 readiness 检查该角色的入口。' },
        model: { type: 'string', description: '服务应实际返回的模型 ID（served-model-name）。' },
        mode: { type: 'string', enum: ['chat', 'completion'], description: '默认 chat；教程明确只提供文本补全时指定 completion。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute({ action, target, port, baseUrl, model, mode }, { agent, signal }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中验收模型服务。')
      if (!['readiness', 'verify'].includes(action)) throw new Error('未知的验收动作。')
      const verifier = createInferenceVerifier({ ssh, target, port, baseUrl, model, mode, signal })
      let ready
      try { ready = await verifier.readiness() } catch (error) {
        signal?.throwIfAborted()
        const channel = inferenceChannelFailure(error)
        return { status: 'failed', ...(channel && { failureType: 'ssh-channel' }),
          evidence: channel ? `就绪检查：${channel}。` : '就绪接口请求未完成，请检查 SSH 连接及目标入口。' }
      }
      if (action === 'readiness' || ready.status !== 'ready') return ready
      try {
        const result = await verifier.infer()
        return { ...ready, ...result, evidence: `${ready.evidence}${result.evidence}` }
      } catch (error) {
        signal?.throwIfAborted()
        const channel = inferenceChannelFailure(error)
        return { ...ready, status: 'failed', ...(channel && { failureType: 'ssh-channel' }),
          evidence: `${ready.evidence}${channel ? `推理验收：${channel}` : '推理请求未完成，请检查 SSH 连接及目标入口'}；未重新发送推理请求。` }
      }
    },
  })
}
