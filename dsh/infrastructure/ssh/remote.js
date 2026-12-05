import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { uploadDirectory, uploadFileName } from '../../domain/upload-path.js'

/** OpenSSH CLI 后端及 SSH 目标、凭据路径辅助函数。后端选择由进程持有的 SSH 服务负责。 */

import { validateTarget } from '../../domain/ssh-target.js'
export { validateTarget }
const MAX_OUTPUT = 512 * 1024

// 本机凭据目录：口令文件与环境无关，助手脚本只读同目录内的口令文件。
export const credentialsDir = () => {
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return home ? join(home, '.dsh-deploy') : null
}
export const passwordFile = () => {
  const dir = credentialsDir()
  return dir ? join(dir, 'ssh-password') : null
}
export const askpassHelper = () => {
  const dir = credentialsDir()
  if (!dir) return null
  return join(dir, process.platform === 'win32' ? 'askpass.cmd' : 'askpass.sh')
}
/** 口令登录只在「口令文件与助手脚本都存在」时启用；否则退回密钥登录。 */
export function detectAskpass() {
  const password = passwordFile()
  const helper = askpassHelper()
  if (!password || !helper || !existsSync(password) || !existsSync(helper)) return null
  return { helper }
}

/** 构造 ssh 参数；口令模式下必须放开 BatchMode，但口令本身永远不出现在参数里。 */
export function sshArgs(target, command, askpass) {
  const base = ['-T', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=8', '-oServerAliveInterval=5',
    '-oServerAliveCountMax=2', '-oForwardAgent=no', '-oClearAllForwardings=yes']
  const auth = askpass
    ? ['-oBatchMode=no', '-oPubkeyAuthentication=no', '-oPreferredAuthentications=password,keyboard-interactive',
      '-oNumberOfPasswordPrompts=1']
    : ['-oBatchMode=yes']
  return [...base, ...auth, '--', target, ...command]
}

export function sshEnv(askpass) {
  if (!askpass) return process.env
  return { ...process.env, SSH_ASKPASS: askpass.helper, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'none' }
}

function sshError(code, stderr) {
  const detail = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 300)
  if (/host key verification failed/i.test(stderr)) {
    return new Error('SSH 主机密钥未被信任；请先在 DSH 运行账号的 known_hosts 中登记该主机。')
  }
  if (/permission denied/i.test(stderr)) {
    return new Error(`SSH 登录失败（退出码 ${code}）：该连接不接受口令，需为该账号配置密钥或 SSH agent。${detail ? ` ${detail}` : ''}`)
  }
  if (/could not resolve|name or service not known/i.test(stderr)) {
    return new Error('SSH 目标无法解析，请检查别名或主机名。')
  }
  if (/command not found|No such file/i.test(stderr)) {
    return new Error('远端找不到 npu-smi，请确认 Ascend 驱动与工具已安装。')
  }
  return new Error(`SSH 采集失败（退出码 ${code}）${detail ? `：${detail}` : ''}`)
}

/** POSIX 单词转义：整段单引号，内部单引号写成 '\''。 */
function shellWord(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/**
 * 后端接口（三个能力，调用方只认能力、不认传输）：
 *   run(target, command, { timeout, askpass, signal }) → 远端 stdout
 *   stream(target, command, { askpass }) → 与 child_process 同形的句柄（stdout/stderr/on/kill）
 *   upload(target, { directory, files, verify }, { askpass, signal }) → { destination, files: [{ name, sha256? }] }
 *
 * 日志跟读用 stream，脚本交付用 upload，其余一律用 run。
 */
export function sshCliBackend({ run = spawn } = {}) {
  async function runRemote(target, command, { timeout = 25000, askpass = detectAskpass() } = {}) {
    return new Promise((resolve, reject) => {
      // 口令模式必须给 stdin 一个管道并立即关闭：用 'ignore' 时 ssh 会一直等口令而挂死。
      const stdio = askpass ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe']
      const child = run('ssh', sshArgs(target, command, askpass), { stdio, env: sshEnv(askpass) })
      if (askpass) child.stdin.end()
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => {
        child.kill()
        finish(new Error(`采集超时（${Math.round(timeout / 1000)} 秒无响应）。`))
      }, timeout)
      child.stdout.on('data', (chunk) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        if (stderr.length < 4096) stderr += chunk
      })
      child.once('error', (error) => finish(new Error(`无法启动 ssh：${error.message}`)))
      child.once('close', (code) => {
        if (code === 0) finish(null, stdout)
        else finish(sshError(code, stderr))
      })
    })
  }

  return {
    kind: 'ssh-cli',
    run: runRemote,
    effective: (target) => sshEffective(target, { run }),

    /**
     * 流式执行：日志跟读这类长任务用。
     * 返回与 child_process 同形的句柄，调用方按 stdout/stderr/on/kill 使用即可。
     */
    stream(target, command, { askpass = detectAskpass() } = {}) {
      const stdio = askpass ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe']
      const child = run('ssh', sshArgs(target, command, askpass), { stdio, env: sshEnv(askpass) })
      if (askpass) child.stdin.end()
      return child
    },

    /**
     * 在指定绝对目录上传，必要时逐级建目录。命令行后端用 base64 直写；
     * 单文件上限 96 KB（部署脚本足够），超出时提示改用 ssh2 后端。
     */
    async upload(target, { directory, files, verify = false }, { askpass = detectAskpass(), signal } = {}) {
      validateTarget(target)
      const base = uploadDirectory(directory)
      if (files.some(({ name }) => !uploadFileName.test(name))) throw new Error('无效的脚本名。')
      const tooLarge = files.find((file) => Buffer.byteLength(file.body) > 96 * 1024)
      if (tooLarge) {
        throw new Error(`命令行后端单文件上限 96 KB（${tooLarge.name} 超出），请安装 ssh2 依赖后使用 SFTP 通道。`)
      }
      signal?.throwIfAborted()
      let prefix = ''
      const paths = base.slice(1).split('/').map((segment) => shellWord(prefix += `/${segment}`))
      const prepare = `for path in ${paths.join(' ')}; do
        if [ -L "$path" ]; then exit 1; fi
        if [ ! -d "$path" ]; then mkdir -- "$path" || [ -d "$path" ] || exit 1; fi
        [ ! -L "$path" ] && [ "$(cd -P -- "$path" && pwd -P)" = "$path" ] || exit 1
      done`
      try {
        await runRemote(target, ['sh', '-c', shellWord(prepare)], { askpass })
      } catch (error) {
        throw new Error(`无法准备上传目录 ${base}，请检查目录类型和权限：${error.message}`, { cause: error })
      }
      const uploaded = []
      for (const file of files) {
        signal?.throwIfAborted()
        const encoded = Buffer.from(file.body, 'utf8').toString('base64')
        const remote = shellWord(`${base}/${file.name}`)
        const write = `set -C; [ ! -e ${remote} ] && [ ! -L ${remote} ] && printf %s ${shellWord(encoded)} | base64 -d > ${remote}`
        const script = verify ? `${write} && sha256sum -- ${remote}` : write
        // OpenSSH joins its command arguments; explicitly preserve the entire sh -c script as one word.
        const output = await runRemote(target, ['sh', '-c', shellWord(script)], { askpass })
        uploaded.push({ name: file.name, ...(verify && { sha256: output.trim().split(/\s+/)[0] }) })
      }
      return { destination: base, files: uploaded }
    },
  }
}

/** 解析 `ssh -G <target>` 的生效配置（纯函数，便于测试）。 */
export function parseSshG(text) {
  const value = (key) => String(text).split('\n').map((line) => new RegExp(`^${key}\\s+(.+)$`).exec(line.trim())).find(Boolean)?.[1]?.trim()
  const port = Number(value('port'))
  return {
    hostname: value('hostname') ?? null,
    user: value('user') ?? null,
    port: Number.isInteger(port) && port > 0 ? port : 22,
  }
}

/**
 * 用本机 `ssh -G` 读出该目标实际会用的端口与身份——不建立连接，只解析配置。
 * 这样登记里显示的端口就是真正生效的那个（默认 22，可用 ~/.ssh/config 覆盖）。
 */
export function sshEffective(target, { run = spawn, resolve = parseSshG, timeout = 2000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = run('ssh', ['-G', validateTarget(target)], { stdio: ['ignore', 'pipe', 'ignore'] })
    const fallback = { port: null, hostname: null, user: null }
    const finish = (value) => { clearTimeout(timer); resolvePromise(value) }
    const timer = setTimeout(() => { finish(fallback); child.kill() }, timeout)
    let out = ''
    child.stdout?.on('data', (chunk) => { out += chunk })
    child.once('error', () => finish(fallback))
    child.once('close', (code) => finish(code === 0 && out ? resolve(out) : fallback))
  })
}

/** 从 `ip -o -4 route get ...` 输出里取出口网卡（纯函数）。 */
export function parseRouteDev(text) {
  return /(?:^|\s)dev\s+(\S+)/.exec(String(text))?.[1] ?? null
}