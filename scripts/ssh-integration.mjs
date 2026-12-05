import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import { createSshService, SshError } from '../dsh/ssh.js'

const hostId = 'ssh-integration'

class DemoError extends Error {}

async function config(env) {
  const {
    DSH_SSH_HOST: host, DSH_SSH_PORT: port, DSH_SSH_USER: username,
    DSH_SSH_HOST_FINGERPRINT: fingerprint, DSH_SSH_PASSWORD: password,
    DSH_SSH_KEY_FILE: keyFile, DSH_SSH_KEY_PASSPHRASE: passphrase,
  } = env
  const hasPassword = password !== undefined
  if (!host || !username || !fingerprint || hasPassword === Boolean(keyFile)) {
    throw new DemoError('请配置 DSH_SSH_HOST、DSH_SSH_USER、DSH_SSH_HOST_FINGERPRINT，并选择密码或私钥文件。')
  }
  const privateKey = keyFile ? await readFile(keyFile).catch(() => {
    throw new DemoError('私钥文件读取失败。')
  }) : undefined
  return {
    hostId, host, username, port: port === undefined ? undefined : Number(port),
    hostKeyFingerprints: [fingerprint],
    authentication: privateKey
      ? { type: 'privateKey', privateKey, passphrase }
      : { type: 'password', password },
  }
}

function requireExitZero(result, step) {
  if (result.status === 'exited' && result.exitCode === 0 && !result.reason) return
  throw new DemoError(step + '失败（' + (result.reason ?? result.signal ?? result.exitCode ?? result.status) + '）。')
}

function print(stream, content) {
  return new Promise((resolve, reject) => {
    stream.write(content, (error) => error ? reject(error) : resolve())
  })
}

async function run(connection) {
  const ssh = createSshService()
  let directory
  try {
    await ssh.connect(connection)
    const made = await ssh.exec(hostId, { executable: 'mktemp', args: ['-d', '/tmp/dsh-ssh-demo.XXXXXXXXXX'] })
    requireExitZero(made, '创建临时目录')
    const created = made.stdout.trim()
    if (!/^\/tmp\/dsh-ssh-demo\.[a-zA-Z0-9]{10}$/.test(created)) {
      throw new DemoError('远端 mktemp 返回了意外路径。')
    }
    directory = created
    const work = posix.join(directory, 'work')
    const script = posix.join(work, 'hello.sh')
    await ssh.mkdir(hostId, work)
    await ssh.uploadContent(hostId, "printf '%s\\n' 'SSH 实时日志'\nprintf '%s\\n' 'SSH stderr' >&2\nexit 0\n", script)
    const result = await ssh.execStream(hostId, { executable: '/bin/sh', args: [script] }, {
      onStdout: ({ content }) => print(process.stdout, content),
      onStderr: ({ content }) => print(process.stderr, content),
      maxCaptureBytes: 0,
    })
    requireExitZero(result, '执行测试脚本')
    console.log('远端退出码', result.exitCode)
  } finally {
    try {
      if (directory) {
        if (ssh.getConnectionStatus(hostId) !== 'connected') await ssh.connect(connection)
        const cleaned = await ssh.exec(hostId, { executable: 'rm', args: ['-rf', '--', directory] }, { timeoutMs: 10_000 })
        requireExitZero(cleaned, '清理临时目录')
        console.log('远端临时目录已清理')
      }
    } catch {
      console.error('清理远端临时目录失败', directory)
      process.exitCode = 1
    } finally {
      ssh.disconnectAll()
    }
  }
}

try {
  await run(await config(process.env))
} catch (error) {
  if (error instanceof SshError) console.error(error.code, error.message)
  else console.error(error instanceof DemoError ? error.message : 'SSH 集成 Demo 遇到意外错误。')
  process.exitCode = 1
}
