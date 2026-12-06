import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'

const { metafile } = await build({
  entryPoints: ['src/host/ascend-docs.js', 'src/host/ssh-spreadsheet.js'],
  outdir: 'dist/host',
  bundle: true,
  // The browser entry points keep the parsers independent of filesystem and HTTP APIs.
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  metafile: true,
})

const modules = new Set()
for (const input of Object.keys(metafile.inputs)) {
  const directory = input.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0]
  if (directory) modules.add(directory)
}

const notices = await Promise.all([...modules].sort().map(async (directory) => {
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  const files = (await readdir(directory)).filter((file) => /^(?:licen[cs]e|copying|notice)(?:[.-]|$)/i.test(file))
  const texts = await Promise.all(files.sort().map((file) => readFile(join(directory, file), 'utf8')))
  return [`${manifest.name}@${manifest.version} (${manifest.license})`, ...texts.map((text) => text.trim())].join('\n\n')
}))
await writeFile('dist/host/THIRD_PARTY_NOTICES.txt', `${notices.join('\n\n---\n\n')}\n`)
