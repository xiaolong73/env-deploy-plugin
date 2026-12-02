import { randomUUID } from 'node:crypto'
import { deploymentModel, deploymentReply, deploymentTopology, officialReply, simulationRequested } from './demo-intent.js'
import { lookupDeployment } from './ascend-docs.js'
import { ascendRoot, officialVersions, validAscendVersion } from './ascend-versions.js'
import { communitySources } from './community-sources.js'

const provider = 'model-deployment-demo'
const model = { provider, id: 'deployment-demo', name: '模型部署助手' }
const versionQuestion = 'ascend-doc-version'
const planQuestion = 'ascend-deployment-section'
const askTool = 'ask_user_question'

function messageText(entry) {
  return typeof entry?.content === 'string' ? entry.content
    : entry?.content?.filter((part) => part.type === 'text').map((part) => part.text).join('\n') ?? ''
}

function pickedOption(messages, questionId, custom = false) {
  const calls = messages.flatMap((entry) => Array.isArray(entry.content) ? entry.content : [])
    .filter((part) => part.type === 'tool-call' && part.name === askTool)
  for (const call of calls) {
    try {
      const question = JSON.parse(call.arguments).questions.find(({ id }) => id === questionId)
      if (!question) continue
      const result = messages.findLast((entry) => entry.role === 'tool' && entry.toolCallId === call.id)
      if (result?.isError || !result) return null
      const answer = JSON.parse(messageText(result)).answers.find(({ id }) => id === questionId)
      const selected = answer?.selected?.[0]
      if (question.options.some(({ label }) => label === selected)) return selected
      return custom ? answer?.custom?.trim() || null : null
    } catch {
      return null
    }
  }
}

function* reply(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function* question(question) {
  const argumentsText = JSON.stringify({ questions: [question] })
  const id = `ascend-${randomUUID()}`
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name: askTool, argumentsDelta: argumentsText }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: askTool, arguments: argumentsText } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

const adapter = {
  providerInfo: () => ({ id: provider, name: '部署工作台' }),
  providerRetryPolicy: () => undefined,
  imageRequestPricing: () => undefined,
  imageRequestTarget: (_provider, _model, image) => ({ width: image.width, height: image.height, maxBytes: image.bytes }),
  listModels: async () => [model],
  resolveModel: async () => model,
  async prepareCall() {
    return { model, stream: this.stream }
  },
  async *stream(options) {
    const { messages, signal } = options
    signal?.throwIfAborted()
    if (options.purpose) return yield* reply('模型部署助手')
    const turnStart = messages.findLastIndex((entry) => entry.role === 'user' && (entry.source?.kind === 'user' || entry.source === undefined))
    const text = messageText(messages[turnStart])
    if (/\bvllm-ascend-log-diagnosis\b/i.test(text)) {
      return yield* reply('请在模型选择器中切换到支持工具调用的模型，再发送同一条请求，以使用日志诊断 Skill。')
    }
    const target = deploymentModel(text)
    if (!target) {
      return yield* reply(/社区|文档|资料|issues?|releases?/i.test(text)
        ? ['可以在对话里输入模型名称，再选择要查询的官方文档版本。', ...communitySources.map(({ name, url }) => `- [${name}](${url})`)].join('\n\n')
        : '请告诉我模型名称，例如「帮我部署 DeepSeek-V4.1-Flash」。我会查询 vLLM Ascend 官方文档，并请你选择部署方案。')
    }
    if (simulationRequested(text)) return yield* reply(deploymentReply(target))

    const turn = messages.slice(turnStart + 1)
    const tools = options.tools ?? options.toolHistory?.tools
    const canAsk = !tools || tools.some(({ name }) => name === askTool)
    const version = pickedOption(turn, versionQuestion, true) ?? (canAsk ? undefined : text.match(/\bv\d+\.\d+\.\d+(?:rc\d+)?\b/i)?.[0]?.toLowerCase())
    if (version === undefined) {
      if (pickedOption(turn, versionQuestion, true) === null) return yield* reply('已结束版本选择。可以重新发送部署请求。')
      if (!canAsk) return yield* reply('请在请求中写明要参考的 vLLM Ascend 中文文档版本，例如「部署 DeepSeek-V4.1-Flash，文档 v0.30.0」。')
      return yield* question({
        id: versionQuestion, header: '文档版本',
        question: '请先选择与交付环境对应的 vLLM Ascend 中文文档版本。也可以输入其他已发布版本。',
        options: officialVersions.map((label) => ({ label, description: '在此版本中查询模型教程、镜像和权重' })),
      })
    }
    if (!validAscendVersion(version)) return yield* reply('版本格式无效。请重新发起部署请求并选择明确版本，例如 v0.30.0。')
    try {
      const selected = pickedOption(turn, planQuestion)
      if (selected === null) return yield* reply('已结束方案选择。可以重新发送部署请求以查看选项。')
      const preferredTopology = deploymentTopology(text)
      const result = await lookupDeployment(target, { version, preferredTopology, signal })
      if (result.status === 'not-found') {
        const related = result.suggestions.map(({ title, url }) => `- [${title}](${url})`).join('\n')
        return yield* reply(`在 vLLM Ascend ${version} 没有匹配「${target}」的模型教程。请核对模型 ID 或重新选择文档版本。\n\n${related || `[查看官方模型目录](${result.index})`}`)
      }
      if (!result.options.length) return yield* reply(`找到了 [${result.title}](${result.url})，该教程没有可供选择的服务启动示例。`)
      if (selected) {
        const option = result.options.find(({ title }) => title === selected)
        if (!option) return yield* reply('官方文档中的选项已更新，请重新查询并选择方案。')
        return yield* reply(officialReply(target, option))
      }

      const mismatch = !result.topologyMatched ? `未找到 ${preferredTopology} 的官方示例。以下是文档中的其他配置。` : ''
      if (!canAsk) {
        return yield* reply([`已找到「${target}」的官方部署章节。${mismatch}`,
          ...result.options.map(({ title, url }) => `- [${title}](${url})`)].join('\n\n'))
      }
      yield* question({
        id: planQuestion,
        header: '部署方案',
        question: `请选择「${target}」的 vLLM Ascend ${version} 官方方案。${mismatch}`,
        options: result.options.map(({ title, snippets }) => ({ label: title, description: `官方章节 · 含 ${snippets} 段命令或配置` })),
      })
    } catch (error) {
      signal?.throwIfAborted()
      yield* reply(error?.status === 404
        ? `官方站点未找到 ${version} 中文文档或模型教程。请重新发送部署请求并选择其他版本。`
        : `暂时无法读取 [vLLM Ascend ${version} 官方文档](${ascendRoot}${version}/)。请检查运行 DSH 的机器是否能访问文档站，再重试。`)
    }
  },
}

export function registerDemoProvider(ctx) {
  return ctx.llm.registerAdapter([provider], adapter)
}
