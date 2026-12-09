// Local-only adapter: reuse the plugin's official HTML parser and literal renderer.
import { readFile } from 'node:fs/promises'
import { resolveTutorialHtml, parseTutorialHtml } from '../../../dist/host/ascend-docs.js'
import { renderOfficialScripts } from '../../../dsh/tools/official-script-tool.js'

try {
  const input = JSON.parse(await readFile(process.argv[2], 'utf8'))
  const { action, model, version, url, section, topology, html, files } = input
  const result = action === 'resolve'
    ? resolveTutorialHtml(model, version, html)
    : parseTutorialHtml(model, { version, url, html, section, preferredTopology: topology })
  if (action === 'render') {
    const { selected } = result
    process.stdout.write(JSON.stringify({ selected, ...renderOfficialScripts(result, files) }))
  } else if (action === 'block') {
    const { files: [block] } = renderOfficialScripts(result, [{ path: 'preview', blockId: input.blockId }])
    const { offset, limit } = input
    const chars = Array.from(block.body)
    const end = Math.min(offset + limit, chars.length)
    const { blockId, document, sourceSha256 } = block
    process.stdout.write(JSON.stringify({ status: 'block', blockId, document, sourceSha256,
      text: chars.slice(offset, end).join(''), offset, totalChars: chars.length, nextOffset: end < chars.length ? end : null }))
  } else {
    process.stdout.write(JSON.stringify(result))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
