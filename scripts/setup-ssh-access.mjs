#!/usr/bin/env node
// Verify the supplied fingerprint and login with the same service as DSH.
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { validateTarget } from '../dsh/domain/ssh-target.js'
import { passwordFile, sshConfigDirectory, trustFile } from '../dsh/infrastructure/ssh/ssh-credentials.js'
import { createSshService, parseTrustedHosts } from '../dsh/infrastructure/ssh/ssh-service.js'
import { createSsh2Backend } from '../dsh/infrastructure/ssh/ssh2-backend.js'

function readInfoFile(path) {
  const text = readFileSync(resolve(path), 'utf8')
  const pick = (pattern) => text.split(/\r?\n/).map((line) => pattern.exec(line)).find(Boolean)?.[1]?.trim()
  return {
    host: pick(/^\s*ip\s*[:：]\s*(\S+)/i),
    password: pick(/^\s*(?:密码|password)\s*[:：]\s*(\S+)/i),
  }
}

function readLocalTrust(path) {
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  parseTrustedHosts(raw, 'ssh-trust.json')
  return JSON.parse(raw)
}

function saveLocalFile(path, content, secret = false) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 })
    if (secret && process.platform === 'win32') {
      const user = [process.env.USERDOMAIN, process.env.USERNAME].filter(Boolean).join('\\')
      if (!user) throw new Error('无法确定当前 Windows 账户，未保存口令。')
      execFileSync('icacls', [temporary, '/inheritance:r', '/grant:r', `${user}:(R,W)`], { stdio: 'ignore', windowsHide: true })
    }
    writeFileSync(temporary, content, 'utf8')
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean' }, remove: { type: 'boolean' },
      host: { type: 'string' }, user: { type: 'string' }, alias: { type: 'string' },
      port: { type: 'string', default: '22' }, info: { type: 'string' },
      fingerprint: { type: 'string', multiple: true }, 'password-file': { type: 'string' },
    },
  })
  if (values.help) {
    console.log('node scripts/setup-ssh-access.mjs --host HOST --user USER --fingerprint SHA256:... [--alias NAME] [--port PORT] [--password-file PATH]')
    console.log('--info PATH 可读取目标和口令。--remove 仅清除本机保存的 SSH 口令。')
    return
  }
  const directory = sshConfigDirectory()
  const passwordPath = passwordFile()
  const trustPath = trustFile()
  if (!directory || !passwordPath || !trustPath) throw new Error('找不到本机 SSH 配置目录。')
  if (values.remove) {
    rmSync(passwordPath, { force: true })
    console.log('已清除本机保存的 SSH 口令。')
    return
  }

  const info = values.info ? readInfoFile(values.info) : {}
  const hostname = values.host ?? info.host
  const username = values.user
  if (!hostname || !username) throw new Error('请通过 --host 和 --user 指定目标和登录用户。')
  if (!values.fingerprint?.length) throw new Error('请通过 --fingerprint 提供从可信渠道核实过的主机指纹。')
  const alias = validateTarget(values.alias ?? hostname).toLowerCase()
  validateTarget(`${username}@${hostname}`)
  const entry = { hostname, username, port: Number(values.port), fingerprints: values.fingerprint }
  const trust = JSON.stringify({ [alias]: entry })
  parseTrustedHosts(trust, 'SSH 目标配置')
  const environmentTrust = parseTrustedHosts(process.env.DSH_DEPLOY_SSH_TRUST)
  if (environmentTrust.has(alias)) {
    throw new Error(`DSH_DEPLOY_SSH_TRUST 已配置 ${alias}。请直接更新该环境配置，或清除其中的同名条目后再保存到本地。`)
  }
  readLocalTrust(trustPath)

  const password = values['password-file'] ? readFileSync(resolve(values['password-file']), 'utf8').trim() : info.password
  if (values['password-file'] && !password) throw new Error('口令文件为空。')
  const ssh = await createSshService({
    trust, configPath: null,
    createBackend: (options) => createSsh2Backend({ ...options, ...(password ? { password } : {}) }),
  })
  try {
    await ssh.run(alias, ['hostname'], { signal: AbortSignal.timeout(25000) })
  } finally {
    ssh.dispose()
  }

  const entries = Object.fromEntries(Object.entries(readLocalTrust(trustPath)).filter(([name]) => name.toLowerCase() !== alias))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (password) saveLocalFile(passwordPath, password, true)
  saveLocalFile(trustPath, JSON.stringify({ ...entries, [alias]: entry }, null, 2) + '\n')
  console.log(`SSH2 自检通过，已保存目标 ${alias}。重启 DSH Host 或独立任务服务后生效。`)
}

main().catch((error) => {
  console.error(`错误：${error.message}`)
  process.exitCode = 1
})
