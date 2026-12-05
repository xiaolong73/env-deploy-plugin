#!/usr/bin/env node
/**
 * 本机 SSH 凭据准备：让 DSH 里的插件能用「本机 ssh」登录目标机器。
 *
 * 做四件事，全部在运行 DSH 的这台机器上完成，不改远端配置：
 *   1. 读取机器信息文件（ip / 密码，或 --host/--user/--password-file）；
 *   2. 把目标主机的公钥登记进 known_hosts（StrictHostKeyChecking 需要）；
 *   3. 写入 ~/.dsh-deploy/ssh-password 与 askpass 助手（供 ssh 非交互取口令）；
 *   4. 用与插件相同的参数自检一次登录。
 *
 * 用法：
 *   node scripts/setup-ssh-access.mjs --info "C:\Users\me\Desktop\机器信息.txt" --user root
 *   node scripts/setup-ssh-access.mjs --host 10.0.0.5 --user root --password-file ./pw.txt
 *   node scripts/setup-ssh-access.mjs --host 10.0.0.5 --user root --password-file ./pw.txt --remove
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const option = (name) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}
const flag = (name) => args.includes(`--${name}`)

const credentialsDir = join(process.env.USERPROFILE || process.env.HOME || homedir(), '.dsh-deploy')
const passwordPath = join(credentialsDir, 'ssh-password')
const helperPath = join(credentialsDir, process.platform === 'win32' ? 'askpass.cmd' : 'askpass.sh')

function die(message) {
  console.error(`错误：${message}`)
  process.exit(1)
}

/** 机器信息文件形如 ip: 1.2.3.4 / 密码: xxxx（也接受“密码：xxx”）。 */
function readInfoFile(path) {
  const text = readFileSync(resolve(path), 'utf8')
  const pick = (pattern) => text.split(/\r?\n/).map((line) => pattern.exec(line)).find(Boolean)?.[1]?.trim()
  return {
    host: pick(/^\s*ip\s*[:：]\s*(\S+)/i),
    password: pick(/^\s*(?:密码|password)\s*[:：]\s*(\S+)/i),
  }
}

function run(command, argv, input) {
  return new Promise((resolveRun) => {
    const child = spawn(command, argv, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    if (input) child.stdin.end(input)
    const timer = setTimeout(() => child.kill(), 30000)
    child.once('error', (error) => { clearTimeout(timer); resolveRun({ code: -1, out, err: error.message }) })
    child.once('close', (code) => { clearTimeout(timer); resolveRun({ code, out, err }) })
  })
}

async function main() {
  if (flag('remove')) {
    for (const path of [passwordPath, helperPath]) {
      if (existsSync(path)) {
        const { code } = await run('cmd', ['/c', 'del', '/f', '/q', path])
        if (code !== 0) die(`删除失败：${path}`)
        console.log(`已删除 ${path}`)
      }
    }
    console.log('凭据已清除；插件会自动退回密钥登录。')
    return
  }

  const infoPath = option('info')
  const info = infoPath ? readInfoFile(infoPath) : {}
  const host = option('host') ?? info.host
  const user = option('user')
  const passwordFile = option('password-file')
  const password = passwordFile ? readFileSync(resolve(passwordFile), 'utf8').trim() : info.password

  if (!host) die('缺少目标：用 --info 读取机器信息文件，或直接给 --host。')
  if (!user) die('缺少登录用户名：请给 --user（例如 root）。不提供会退化成本机账号。')
  if (!password) die('缺少口令：用 --info 或 --password-file 提供。')

  if (!/^[a-zA-Z0-9][\w.-]*$/.test(host)) die(`目标地址不合法：${host}`)
  if (!/^[a-zA-Z0-9_][\w.-]*$/.test(user)) die(`用户名不合法：${user}`)

  // 1) 主机密钥
  const scan = await run('ssh-keyscan', ['-T', '10', '-t', 'rsa,ecdsa', host])
  const keys = scan.out.split(/\r?\n/).filter((line) => line && !line.startsWith('#'))
  if (!keys.length) die(`取不到 ${host} 的主机公钥，检查网络或端口。`)
  const knownHosts = join(process.env.USERPROFILE || process.env.HOME || homedir(), '.ssh', 'known_hosts')
  mkdirSync(join(knownHosts, '..'), { recursive: true })
  const existing = existsSync(knownHosts) ? readFileSync(knownHosts, 'utf8').split(/\r?\n/) : []
  const added = keys.filter((line) => !existing.includes(line))
  if (added.length) writeFileSync(knownHosts, `${existing.filter(Boolean).join('\n')}\n${added.join('\n')}\n`, 'utf8')
  console.log(`known_hosts：新增 ${added.length} 条（${host}）`)

  // 2) 口令文件与 askpass 助手
  mkdirSync(credentialsDir, { recursive: true })
  writeFileSync(passwordPath, password, { encoding: 'ascii', mode: 0o600 })
  if (process.platform === 'win32') {
    writeFileSync(helperPath, '@echo off\r\ntype "%~dp0ssh-password"\r\n', 'ascii')
    await run('icacls', [credentialsDir, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:(OI)(CI)F`])
    await run('icacls', [passwordPath, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:(R,W)`])
  } else {
    writeFileSync(helperPath, '#!/bin/sh\nexec cat "$(dirname "$0")/ssh-password"\n', { mode: 0o700 })
  }
  console.log(`凭据：${passwordPath}；助手：${helperPath}`)

  // 3) 自检：与插件完全相同的认证参数
  const target = `${user}@${host}`
  const env = { ...process.env, SSH_ASKPASS: helperPath, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'none' }
  const sshArgs = ['-T', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=8', '-oBatchMode=no',
    '-oPubkeyAuthentication=no', '-oPreferredAuthentications=password,keyboard-interactive',
    '-oNumberOfPasswordPrompts=1', '--', target, 'hostname']
  const check = await new Promise((resolveCheck) => {
    const child = spawn('ssh', sshArgs, { stdio: ['pipe', 'pipe', 'pipe'], env })
    child.stdin.end()
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { out += chunk })
    const timer = setTimeout(() => child.kill(), 30000)
    child.once('close', (code) => { clearTimeout(timer); resolveCheck({ code, out: out.trim() }) })
  })
  if (check.code === 0) {
    console.log(`自检通过：${target} → ${check.out.split(/\r?\n/)[0]}`)
    console.log('监控页可以直接采样；如需停用，加 --remove 清除本机凭据。')
  } else {
    console.error(`自检失败（退出码 ${check.code}）：${check.out.split(/\r?\n/).slice(-2).join(' ')}`)
    process.exit(1)
  }
}

await main()
