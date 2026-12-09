import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createOfficialSnapshotLookup } from '../dsh/infrastructure/docs/official-snapshot.js'
import { createDeploymentTaskService } from '../dsh/service/deployment-task.js'
import { registerDeploymentTaskTool } from '../dsh/tools/deployment-task-tool.js'
import { registerAscendTool } from '../dsh/tools/ascend-tool.js'
import { parseTutorialHtml } from '../src/host/ascend-docs.js'

const model = 'Fixture-Model', version = 'v0.30.0', section = 'pd'
const url = `https://docs.vllm.ai/projects/ascend/zh-cn/${version}/tutorials/models/${model}.html`
const code = `# ${'body'.repeat(25_000)}\nvllm serve /weights`
const html = `<article class="md-content__inner"><h1>${model}</h1><h2 id="pd">2P1D 部署</h2><pre>${code}</pre></article>`
const htmlSha256 = createHash('sha256').update(html).digest('hex')
const selected = parseTutorialHtml(model, { version, url, html, section })
const tools = { register: (spec) => spec }

test('official lookup returns a code index and retains workbench section metadata', async () => {
  const tool = registerAscendTool({ tools }, async () => selected)
  const result = await tool.execute({ model, version, section }, {})
  assert.deepEqual(result.sections[0].blocks, [{ id: 'pd:1', language: 'text' }])
  assert.ok(tool.output.render({}, result)[0].text.length < 1500)
  assert.equal(tool.output.presentationMeta({}, result).modelDeploymentSection.deploymentMode, '2P1D')
})

test('create verifies a workspace snapshot offline and does not fall back on invalid input', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'snapshot-task-'))
  t.after(() => rm(workspace, { force: true, recursive: true }))
  const directory = '.ascend-docs/fixture'
  const snapshotDir = join(workspace, directory)
  await mkdir(snapshotDir, { recursive: true })
  const manifest = { schema: 1, model, version, url, htmlSha256 }
  const writeManifest = (fields = {}) => writeFile(join(snapshotDir, 'snapshot.json'), JSON.stringify({ ...manifest, ...fields }))
  await writeManifest()
  await writeFile(join(snapshotDir, 'tutorial.html'), html)
  let online = 0, saved
  const service = createDeploymentTaskService({
    lookup: async () => { online++; return selected },
    lookupSnapshot: createOfficialSnapshotLookup(parseTutorialHtml),
    request: async (_path, { body }) => {
      if (!body) return { tasks: [] }
      saved = body.plan
      return { task: { id: 'task', model, status: 'planning', runtime: {}, plan: saved } }
    },
  })
  const tool = registerDeploymentTaskTool({ tools, workingDirectory: { get: () => workspace } }, service)
  const snapshot = { directory, htmlSha256 }
  const input = { action: 'create', model, version, section }
  const run = (args) => tool.execute(args, { agent: { session: { id: 'owner' } } })
  const result = await run({ ...input, snapshot })
  assert.equal(result.source, `${url}#pd`)
  assert.equal(result.deploymentMode, '2P1D')
  assert.equal(saved.docsHtmlSha256, htmlSha256)
  await assert.rejects(run({ ...input, snapshot, section: 'absent' }), /未找到所选官方方案/)
  await assert.rejects(run({ ...input, snapshot: { ...snapshot, directory: '../outside' } }), /工作区/)
  await writeManifest({ model: 'Wrong' })
  await assert.rejects(run({ ...input, snapshot }), /与请求不一致/)
  await writeManifest({ url: 'https://example.com/Fixture-Model.html' })
  await assert.rejects(run({ ...input, snapshot }), /中文官网/)
  await writeManifest()
  await writeFile(join(snapshotDir, 'tutorial.html'), `${html}modified`)
  await assert.rejects(run({ ...input, snapshot }), /SHA-256 不匹配/)
  assert.equal(online, 0)
  await run(input)
  assert.equal(online, 1)
})
