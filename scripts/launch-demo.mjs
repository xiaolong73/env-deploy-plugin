import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const archive = join(root, `dsh-plugin-model-deployment-${version}.tgz`)
const macCli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const winCli = `${process.env.LOCALAPPDATA ?? ''}\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd`
const cli = process.env.DSH_CLI ?? (existsSync(macCli) ? macCli : existsSync(winCli) ? winCli : 'dsh')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const shell = process.platform === 'win32'
const home = mkdtempSync(join(tmpdir(), 'dsh-deployment-demo-'))
const workspace = join(home, 'workspace')
mkdirSync(workspace)

const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }
const profile = 'deployment-rehearsal'
function run(command, args, options = {}) {
  const target = shell && /\s/.test(command) ? `"${command}"` : command
  const result = spawnSync(target, args, { cwd: root, env, stdio: 'inherit', shell, ...options })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run(npm, ['pack'], { shell })
run(cli, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], { stdio: ['inherit', 'ignore', 'inherit'] })
run(cli, ['plugin', '--profile', profile, 'add', archive, '--offline'])
console.log(`模型部署插件 v${version}`)
console.log('在 DSH 中选择支持工具调用的模型，即可查询官方部署方案。')
console.log('模拟部署流程：帮我模拟部署 DeepSeek-V4.1-Flash 模型')
run(cli, ['--profile', profile, ...process.argv.slice(2)], { cwd: workspace })
