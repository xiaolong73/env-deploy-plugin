import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const archive = join(root, `dsh-plugin-model-deployment-${version}.tgz`)
const macCli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const cli = process.env.DSH_CLI ?? (existsSync(macCli) ? macCli : 'dsh')
const home = mkdtempSync(join(tmpdir(), 'dsh-deployment-demo-'))
const workspace = join(home, 'workspace')
mkdirSync(workspace)

const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }
const profile = 'deployment-rehearsal'
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (!existsSync(archive)) run('npm', ['pack'])
run(cli, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], { stdio: ['inherit', 'ignore', 'inherit'] })
run(cli, ['plugin', '--profile', profile, 'add', archive, '--offline'])
console.log(`模型部署插件 v${version}`)
console.log('查询官方方案：帮我部署 DeepSeek-V4.1-Flash 模型')
console.log('模拟部署流程：帮我模拟部署 DeepSeek-V4.1-Flash 模型')
run(cli, ['--profile', profile, '--patch', join(root, 'dsh/demo-profile.yml'), ...process.argv.slice(2)], { cwd: workspace })
