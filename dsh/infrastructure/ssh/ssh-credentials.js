import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const sshConfigDirectory = () => {
  if (process.env.DSH_DEPLOY_SSH_CONFIG_DIR) return process.env.DSH_DEPLOY_SSH_CONFIG_DIR
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return home ? join(home, '.dsh-deploy') : null
}

export function passwordFile() {
  const base = sshConfigDirectory()
  return base ? join(base, 'ssh-password') : null
}

export function targetPasswordFile({ hostname, user, port }, base = sshConfigDirectory()) {
  if (!base) return null
  const identity = JSON.stringify([hostname.toLowerCase(), port, user])
  const key = createHash('sha256').update(identity).digest('hex')
  return join(base, 'ssh-passwords', key)
}

export function readSshPassword(file) {
  if (!file) return null
  try {
    return readFileSync(file, 'utf8') || null
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error('无法读取本机 SSH 口令文件。', { cause: error })
  }
}

export function saveSshFile(path, content, { secret = false, exclusive = false } = {}) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 })
    if (secret && process.platform === 'win32') {
      const user = [process.env.USERDOMAIN, process.env.USERNAME].filter(Boolean).join('\\')
      if (!user) throw new Error('无法确定当前 Windows 账户，未保存口令。')
      execFileSync('icacls', [temporary, '/inheritance:r', '/grant:r', `${user}:(R,W)`], { stdio: 'ignore', windowsHide: true })
    }
    writeFileSync(temporary, content, 'utf8')
    if (exclusive) linkSync(temporary, path)
    else renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function trustFile() {
  const base = sshConfigDirectory()
  return base ? join(base, 'ssh-trust.json') : null
}

export function knownHostsFile() {
  const home = process.env.USERPROFILE || process.env.HOME || homedir()
  return home ? join(home, '.ssh', 'known_hosts') : null
}
