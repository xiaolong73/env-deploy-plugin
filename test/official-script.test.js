import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { replaceOfficialParameters } from '../dsh/domain/official-script.js'
import { registerOfficialScriptTool } from '../dsh/tools/official-script-tool.js'
import { registerScriptDeliveryTool } from '../dsh/tools/script-delivery.js'
import { lookupDeployment } from '../src/host/ascend-docs.js'

const digest = (body) => createHash('sha256').update(body).digest('hex')
const caller = { agent: { session: { id: 'session-official' } } }

test('literal replacements preserve all other bytes and use original line positions', () => {
  const source = "#!/bin/sh\n# Preserve the published layout\nMODEL=/example/weights\nexport ADDRESS=10.0.0.1\n  vllm serve \"$MODEL\" \\\n    --host 10.0.0.1  \n\n"
  const replacements = [{ from: '10.0.0.1', to: '10.2.3.4', line: 4 }, { from: '/example/weights', to: '/data/weights' }]
  const result = replaceOfficialParameters(source, replacements)
  assert.equal(result.body, source.replace('ADDRESS=10.0.0.1', 'ADDRESS=10.2.3.4').replace('/example/weights', '/data/weights'))
  assert.deepEqual(result.changes, [{ line: 3, from: '/example/weights', to: '/data/weights' }, { line: 4, from: '10.0.0.1', to: '10.2.3.4' }])
  assert.equal(replaceOfficialParameters(source).body, source)
  assert.throws(() => replaceOfficialParameters(source, [{ from: '10.0.0.1', to: '10.2.3.4' }]), /出现多次/)
  assert.throws(() => replaceOfficialParameters(source, [{ from: 'absent', to: 'new' }]), /原文不存在/)
  assert.throws(() => replaceOfficialParameters(source, [{ from: 'MODEL', to: 'NEW', line: 3 },
    { from: 'MODEL=/example/weights', to: 'NEW=/data', line: 3 }]), /位置重叠/)
  assert.throws(() => replaceOfficialParameters(source, [{ from: 'MODEL', to: 'one\ntwo', line: 3 }]), /单行/)
})

test('Agent can prepare selected official single-node and P/D blocks, with source and delivery digest', async (t) => {
  const model = 'Fixture-Model', version = 'v0.30.0'
  const host = 'docker run image.fixture/vllm-ascend:v1\n'
  const prefill = '# Prefill\nexport HOST_IP=10.0.0.1\nvllm serve /weights --kv-transfer-config \'{"kv_role":"kv_producer"}\'\n'
  const decode = '# Decode\nexport HOST_IP=10.0.0.2\nvllm serve /weights --kv-transfer-config \'{"kv_role":"kv_consumer"}\'\n\n'
  const proxy = 'python proxy.py --prefill 10.0.0.1 --decode 10.0.0.2\n'
  const colocated = 'vllm serve /weights --tensor-parallel-size 2\n'
  const code = (text) => `<div class="highlight-bash"><div class="highlight"><pre><code>${text}</code></pre></div></div>`
  const article = (body) => `<article class="md-content__inner"><h1 id="fixture">${model}</h1>${body}</article>`
  t.mock.method(globalThis, 'fetch', async (url) => new Response(url.pathname.endsWith('/index.html')
    ? article(`<a class="md-nav__link" href="${model}.html">${model}</a>`)
    : article(`<h2 id="docker">Docker 镜像</h2>${code(host)}
      <h2 id="pd">2P1D 分离部署</h2><h3 id="prefill">Prefill</h3>${code(prefill)}
      <h3 id="decode">Decode</h3>${code(decode)}<h3 id="proxy">Proxy</h3>${code(proxy)}
      <h2 id="single">单机部署</h2>${code(colocated)}`)))
  const lookup = await lookupDeployment(model, { version, section: 'pd' })
  assert.deepEqual(lookup.sections.flatMap(({ blocks }) => blocks.map(({ id }) => id)), ['prefill:1', 'decode:1', 'proxy:1'])
  assert.equal(lookup.setup[0].blocks[0].id, 'docker:1')
  const tool = registerOfficialScriptTool({ tools: { register: (spec) => spec } }, lookupDeployment)
  const pd = await tool.execute({ model, version, section: 'pd', files: [
    { path: 'deploy/prefill.sh', blockId: 'prefill:1', replacements: [{ from: '10.0.0.1', to: '10.2.3.4' }] },
    { path: 'deploy/decode.sh', blockId: 'decode:1', replacements: [{ from: '10.0.0.2', to: '10.2.3.5' }] },
    { path: 'deploy/start-proxy.sh', blockId: 'proxy:1', replacements: [{ from: '10.0.0.1', to: '10.2.3.4' }, { from: '10.0.0.2', to: '10.2.3.5' }] },
  ] }, caller)
  const [p, d, gateway] = pd.files
  assert.equal(p.document.url.split('#')[1], 'prefill')
  assert.equal(p.sourceSha256, digest(prefill))
  assert.equal(p.sha256, digest(p.body))
  assert.equal(d.body, decode.replace('10.0.0.2', '10.2.3.5'))
  assert.equal(gateway.body, proxy.replace('10.0.0.1', '10.2.3.4').replace('10.0.0.2', '10.2.3.5'))
  assert.deepEqual(tool.output.presentationMeta({}, pd).modelDeploymentScripts, pd)

  const single = await tool.execute({ model, version, section: 'single', files: [
    { path: 'deploy/docker.sh', blockId: 'docker:1', replacements: [{ from: 'image.fixture/vllm-ascend:v1', to: 'local/vllm-ascend:v2' }] },
    { path: 'deploy/serve.sh', blockId: 'single:1', replacements: [{ from: '/weights', to: '/data/weights' }] },
  ] }, caller)
  assert.equal(single.files[0].body, host.replace('image.fixture/vllm-ascend:v1', 'local/vllm-ascend:v2'))
  assert.equal(single.files[1].body, colocated.replace('/weights', '/data/weights'))
  await assert.rejects(tool.execute({ model, version, section: 'single', files: [{ path: 'wrong.sh', blockId: 'prefill:1' }] }, caller), /所选章节/)

  const delivery = registerScriptDeliveryTool({ tools: { register: (spec) => spec }, approval: { request: async () => 'allowed-once' } }, {
    async upload(_target, { directory, files }) {
      assert.deepEqual(files, [{ name: 'decode.sh', body: d.body }])
      return { destination: directory, files: [{ name: 'decode.sh', sha256: digest(files[0].body) }] }
    },
  })
  const uploaded = await delivery.execute({ action: 'upload', target: 'decode-host', destination: '/opt/deploy',
    files: [{ name: 'decode.sh', body: d.body }], verify: true }, caller)
  assert.equal(uploaded.status, 'verified')
  assert.equal(uploaded.files[0].sha256, d.sha256)
})
