import assert from 'node:assert/strict'
import test from 'node:test'
import { registerModelInfoTool } from '../dsh/tools/model-info.js'
import { emptySnapshot, pendingModelSnapshot } from '../src/client/model.ts'

const tool = registerModelInfoTool({ tools: { register: (definition) => definition } })
const caller = { agent: { session: { id: 'test-session' } } }

test('仅提供完整模型 ID 即可登记，并产生总览同步数据', async () => {
  const model = 'Qwen/Qwen3-32B-Instruct'
  const result = await tool.execute({ model }, caller)
  assert.deepEqual(result, { model })
  assert.deepEqual(tool.output.presentationMeta(null, result), { modelDeploymentModel: { model } })
  assert.deepEqual(JSON.parse(tool.output.render(null, result)[0].text), { model })
})

test('模型登记拒绝非会话调用、空值及原始对话', async () => {
  await assert.rejects(tool.execute({ model: 'Qwen3-32B' }, {}), /DSH 会话/)
  for (const model of ['', '  ', '请帮我部署 Qwen3-32B', 'model\nnew-line', 'a'.repeat(97)]) {
    await assert.rejects(tool.execute({ model }, caller), /有效的目标模型 ID/)
  }
})

test('教程输出使用 DSH 支持的字段类型，长度及链接由执行层校验', async () => {
  const model = 'Qwen/Qwen3-32B-Instruct'
  const tutorial = { title: '部署教程', url: 'https://example.com/deploy#start' }
  const schema = tool.output.schema.properties.tutorial
  assert.deepEqual(schema.required, ['title'])
  for (const property of Object.values(schema.properties)) {
    assert.equal(property.type, 'string')
    assert.ok(Object.keys(property).every((key) => ['type', 'description'].includes(key)))
  }
  const result = await tool.execute({ model, tutorial }, caller)
  assert.deepEqual(result, { model, tutorial })
  assert.deepEqual(tool.output.presentationMeta(null, result), { modelDeploymentModel: { model, tutorial } })
  for (const title of ['', 'a'.repeat(161)]) {
    await assert.rejects(tool.execute({ model, tutorial: { title } }, caller), /教程的简短标题/)
  }
  for (const url of ['https://example.com/' + 'a'.repeat(2048), 'https://user:pass@example.com/', 'javascript:alert(1)']) {
    await assert.rejects(tool.execute({ model, tutorial: { title: tutorial.title, url } }, caller), /教程链接/)
  }
})

test('待部署模型出现在摘要中，但没有虚构方案或运行结果', () => {
  const view = pendingModelSnapshot('Qwen/Qwen3-32B-Instruct')
  assert.deepEqual(view.plan, { ...emptySnapshot.plan, model: 'Qwen/Qwen3-32B-Instruct' })
  assert.deepEqual(view.runtime, { ...emptySnapshot.runtime, statusLabel: '待制定方案' })
  assert.equal(emptySnapshot.plan.model, '')
})
