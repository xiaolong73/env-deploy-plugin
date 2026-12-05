import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'

const docs = await build({
  entryPoints: ['src/host/ascend-docs.js'],
  outfile: 'dist/host/ascend-docs.js',
  bundle: true,
  // Cheerio's browser entry uses the same selector and HTML parsers without its own HTTP client.
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
  minify: true,
  metafile: true,
})

const ssh = await build({
  entryPoints: ['src/infrastructure/ssh/register-ssh.ts'],
  outfile: 'dist/host/ssh.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  // ssh2 provides portable fallbacks for both optional native dependencies.
  external: ['cpu-features', '*.node'],
  metafile: true,
})

const modules = new Set()
for (const { metafile } of [docs, ssh]) {
  for (const input of Object.keys(metafile.inputs)) {
    const directory = input.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0]
    if (directory) modules.add(directory)
  }
}

const notices = await Promise.all([...modules].sort().map(async (directory) => {
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  const files = (await readdir(directory)).filter((file) => /^(?:licen[cs]e|copying|notice)(?:[.-]|$)/i.test(file))
  const texts = await Promise.all(files.sort().map((file) => readFile(join(directory, file), 'utf8')))
  const license = manifest.license ?? manifest.licenses?.map(({ type }) => type).join(' OR ')
  return [`${manifest.name}@${manifest.version} (${license})`, ...texts.map((text) => text.trim())].join('\n\n')
}))
await writeFile('dist/host/THIRD_PARTY_NOTICES.txt', `${notices.join('\n\n---\n\n')}\n`)
