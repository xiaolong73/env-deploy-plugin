import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const npm = process.env.npm_execpath
if (!npm) throw new Error('请通过 npm run build 或 npm pack 执行构建。')

const env = { ...process.env }
let temp
try {
  if (process.platform === 'win32') {
    // esbuild may fail to remove temporary files in the system temp directory.
    const cache = join(root, '.npm-cache')
    mkdirSync(cache, { recursive: true })
    temp = mkdtempSync(join(cache, 'build-temp-'))
    env.TEMP = temp
    env.TMP = temp
  }

  const result = spawnSync(process.execPath, [npm, 'run', 'build:internal'], {
    cwd: root, env, stdio: 'inherit',
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  if (temp) {
    try {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      console.warn(`构建临时目录未能清理：${error.message}`)
    }
  }
}
