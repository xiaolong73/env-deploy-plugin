import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../skills/vllm-ascend-deployment/scripts/official_docs.py', import.meta.url))
const python = process.env.PYTHON || 'python'
const version = 'v0.30.0'
const model = 'Fixture-Model'
const url = `https://docs.vllm.ai/projects/ascend/zh-cn/${version}/tutorials/models/${model}.html`
const identity = ['--model', model, '--version', version, '--snapshot', 'snapshot']
const source = 'export IP=10.0.0.1\nvllm serve /example/weights --host 10.0.0.1  \n'
const html = `<article class="md-content__inner"><h1 id="fixture">${model}</h1>
<h2 id="pd">2P1D 分离部署</h2><h3 id="prefill">Prefill</h3><pre class="language-bash"><code>${source}</code></pre>
<h3 id="decode">Decode</h3><pre>vllm serve /example/weights</pre>
<h2 id="single">单机部署</h2><pre>vllm serve /other</pre></article>`
const digest = (body) => createHash('sha256').update(body).digest('hex')

test('Python Skill snapshots local HTML and renders reviewed P/D code entirely offline', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ascend-docs-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const run = (...args) => {
    const outputPath = join(cwd, 'stdout.log'), errorPath = join(cwd, 'stderr.log')
    const output = openSync(outputPath, 'w'), error = openSync(errorPath, 'w')
    let result
    try {
      result = spawnSync(python, [entry, ...args], { cwd, stdio: ['ignore', output, error],
        env: { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '', PYTHONUTF8: '1' } })
    } finally {
      closeSync(output)
      closeSync(error)
    }
    return { ...result, stdout: readFileSync(outputPath, 'utf8'), stderr: readFileSync(errorPath, 'utf8') }
  }
  const json = (...args) => {
    const result = run(...args)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  const write = (path, body) => writeFileSync(join(cwd, path), body)
  mkdirSync(join(cwd, '.ascend-docs', 'index'), { recursive: true })
  write(`.ascend-docs/index/${version}.html`, `<article class="md-content__inner"><h1>模型</h1>
    <a class="md-nav__link" href="${model}.html">${model}</a></article>`)
  assert.equal(json('resolve', ...identity).url, url)
  assert.equal(run('resolve', ...identity, '--model', 'Unknown-Model').status, 2)
  write('supplied.html', html)
  const invalid = run('snapshot', ...identity, '--html', 'supplied.html', '--url', url, '--model', 'Wrong-Model', '--snapshot', 'wrong')
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /教程标题与目标模型不一致/)
  const options = json('snapshot', ...identity, '--html', 'supplied.html', '--url', `${url}#pd`, '--topology', '2P1D')
  assert.equal(options.source, 'local-html')
  assert.deepEqual(options.options.map(({ id }) => id), ['pd'])
  assert.equal(readFileSync(join(cwd, 'snapshot/tutorial.html'), 'utf8'), html)
  assert.equal(options.htmlSha256, digest(html))
  const selected = json('snapshot', ...identity, '--section', 'pd')
  assert.equal(selected.source, 'reused')
  assert.equal(selected.sections[1].blocks[0].id, 'prefill:1')
  assert.ok(!selected.sections[1].blocks[0].text)
  assert.deepEqual(selected.snapshotRef, { directory: 'snapshot', htmlSha256: digest(html) })
  const block = (...args) => json('block', '--snapshot', 'snapshot', '--section', 'pd', '--block-id', 'prefill:1', ...args)
  const first = block('--limit', '7')
  assert.equal(first.text, source.slice(0, 7))
  assert.equal(first.nextOffset, 7)
  const rest = block('--offset', String(first.nextOffset))
  assert.equal(first.text + rest.text, source)
  assert.equal(rest.nextOffset, null)
  assert.equal(rest.sourceSha256, digest(source))
  const render = (...args) => run('render', '--snapshot', 'snapshot', '--section', 'pd', '--spec', 'spec.json', ...args)
  const spec = (file) => write('spec.json', JSON.stringify({ files: [file] }))
  spec({ path: 'deploy/start.sh', blockId: 'single:1' })
  assert.match(render().stderr, /不在所选章节/)
  spec({ path: '../start.sh', blockId: 'prefill:1' })
  assert.match(render().stderr, /工作区相对路径/)
  const file = { path: 'deploy/start.sh', blockId: 'prefill:1', replacements: [{ from: '10.0.0.1', to: '10.1.1.9' }] }
  spec(file)
  assert.match(render().stderr, /出现多次/)
  file.replacements[0].line = 1
  spec(file)
  const result = render()
  assert.equal(result.status, 0, result.stderr)
  const [{ path, sha256, sourceSha256 }] = JSON.parse(result.stdout).files
  const body = source.replace('IP=10.0.0.1', 'IP=10.1.1.9')
  assert.equal(readFileSync(join(cwd, path), 'utf8'), body)
  assert.equal(sha256, digest(body))
  assert.equal(sourceSha256, digest(source))
  assert.match(render().stderr, /已存在/)
  write('snapshot/tutorial.html', `${html}modified`)
  assert.match(render().stderr, /SHA-256 不匹配/)
})
