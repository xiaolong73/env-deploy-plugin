import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { openShellChannel } from '../dsh/infrastructure/ssh/ssh2-shell-channel.js'
import { createSshSessions } from '../dsh/service/ssh-sessions.js'
import { registerSshSessionTool } from '../dsh/tools/ssh-session-tool.js'

const target = 'ssh-1234567890abcdef1234567890abcdef'
const endpoint = { target, hostname: 'node.test', username: 'ops', port: 2222 }
const caller = { agent: { session: { id: 'chat-one' } }, callId: 'call-one' }
const other = { agent: { session: { id: 'chat-two' } } }

test('one Bash process keeps directory, environment and functions between SSH session commands',
  { skip: !existsSync('/bin/bash') && 'requires local Bash' }, async (t) => {
  let releases = 0
  let channels = 0
  const shell = await openShellChannel({ release() { releases++ }, client: Promise.resolve({ exec(command, callback) {
    channels++
    assert.match(command, /\/bin\/bash .* -s$/)
    const child = spawn('/bin/bash', ['--noprofile', '--norc', '-s'], { env: { PATH: '/usr/bin:/bin' } })
    t.after(() => child.kill())
    const channel = child.stdout
    channel.stderr = child.stderr
    channel.write = (...args) => child.stdin.write(...args)
    channel.close = () => child.kill()
    callback(null, channel)
  } }) })
  t.after(() => shell.close())
  const run = (command) => shell.run(command, { signal: AbortSignal.timeout(2000) })
  assert.equal((await run("cd /\nexport PROBE_LABEL='Node A'\nprobe_label() { printf '%s:%s' \"$PWD\" \"$PROBE_LABEL\"; }")).exitCode, 0)
  const result = await run("probe_label | tr ' ' '_'\nprintf 'diagnostic' >&2\nfalse")
  assert.deepEqual(result, { stdout: '/:Node_A', stderr: 'diagnostic', exitCode: 1, truncated: false })
  assert.equal((await run('read -r line || printf eof')).stdout, 'eof')
  shell.close()
  await shell.closed
  await assert.rejects(shell.run('pwd'), /已关闭/)
  assert.equal(channels, 1)
  assert.equal(releases, 1)
})

function mockChannel() {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const channel = {
    stderr, closeCount: 0, inputs: [],
    setEncoding(encoding) { return stdout.setEncoding(encoding) },
    on(...args) { return stdout.on(...args) },
    once(...args) { return stdout.once(...args) },
    write(input) { this.inputs.push(input) },
    close() { this.closeCount++; stdout.emit('close') },
  }
  return { channel, stdout, stderr }
}

test('bounds both SSH output streams and parses split markers after truncation', async () => {
  const { channel, stdout, stderr } = mockChannel()
  const shell = await openShellChannel({ release() {}, client: Promise.resolve({ exec: (_command, cb) => cb(null, channel) }) })
  const result = shell.run('printf anything')
  const token = /DSH_[a-f0-9]{32}/.exec(channel.inputs[0])[0]
  const stdoutEnd = `\x1e${token}:012\x1f`
  const stderrEnd = `\x1e${token}:000\x1f`
  stdout.write('a'.repeat(70_000) + stdoutEnd.slice(0, 13))
  stdout.write(stdoutEnd.slice(13, -2))
  stdout.write(stdoutEnd.slice(-2))
  stderr.write('b'.repeat(15_000) + stderrEnd.slice(0, -1))
  stderr.write(stderrEnd.slice(-1))
  const output = await result
  assert.equal(output.stdout, 'a'.repeat(32 * 1024))
  assert.equal(output.stderr, 'b'.repeat(8 * 1024))
  assert.equal(output.exitCode, 12)
  assert.equal(output.truncated, true)
  shell.close()
})

test('SSH cancellation closes an in-flight channel and leaves its remote outcome unknown', async () => {
  const { channel } = mockChannel()
  let releases = 0
  const shell = await openShellChannel({ release() { releases++ }, client: Promise.resolve({ exec: (_command, cb) => cb(null, channel) }) })
  const controller = new AbortController()
  const result = shell.run('hostname', { signal: controller.signal })
  const rejected = assert.rejects(result, /已取消.*状态未知/)
  await assert.rejects(shell.run('pwd'), /正在执行/)
  controller.abort()
  await rejected
  await shell.closed
  await assert.rejects(shell.run('pwd'), /已关闭/)
  assert.deepEqual([channel.inputs.length, channel.closeCount, releases], [1, 1, 1])
})

test('SSH opening cancellation releases its lease and closes a channel opened late', async () => {
  const { channel } = mockChannel()
  const controller = new AbortController()
  let callback
  let released = false
  const pending = openShellChannel({ release() { released = true },
    client: Promise.resolve({ exec: (_command, cb) => { callback = cb } }) }, { signal: controller.signal })
  await Promise.resolve()
  const rejected = assert.rejects(pending, /stopped/)
  controller.abort(new Error('stopped'))
  await rejected
  assert.equal(released, true)
  callback(null, channel)
  assert.equal(channel.closeCount, 1)
})

function sessionFixture(t, options) {
  let finish
  const opened = [], commands = [], approvals = []
  const closed = new Promise((resolve) => { finish = resolve })
  const shell = {
    closed, close: finish,
    async run(command) {
      commands.push(command)
      return { stdout: command === ':' ? '' : 'token=fixture-secret\n-----BEGIN PRIVATE KEY-----\nfixture-key\n-----END PRIVATE KEY-----',
        stderr: '', exitCode: 0, truncated: false }
    },
  }
  const sessions = createSshSessions({ ...options, async openShell(host, { port, signal }) {
    assert.equal(signal.aborted, false)
    opened.push([host, port])
    return shell
  } })
  t.after(() => sessions.dispose())
  const tool = registerSshSessionTool({ tools: { register: (spec) => spec }, approval: { request: async (request) => {
    approvals.push(request)
    return options?.decision ?? 'allowed-once'
  } } }, { sessions, listConnections: () => [{ target, address: endpoint.hostname, username: endpoint.username, port: endpoint.port }],
    resolveTarget: async () => ({ hostname: endpoint.hostname, user: endpoint.username, port: endpoint.port }), ...options?.tool })
  return { tool, sessions, closed, opened, commands, approvals }
}

test('the SSH tool approves an enrolled endpoint once and binds the shell to its chat', async (t) => {
  const { tool, opened, approvals, commands } = sessionFixture(t)
  await assert.rejects(tool.execute({ action: 'open', target: 'node.test' }, caller), /已登记目标/)
  await assert.rejects(tool.execute({ action: 'open', target, command: 'pwd' }, caller), /open 需要 target/)
  assert.deepEqual(approvals, [])
  const openedSession = await tool.execute({ action: 'open', target }, caller)
  const { sessionId } = openedSession
  assert.equal(openedSession.status, 'ready')
  assert.deepEqual(opened, [[target, 2222]])
  assert.match(approvals[0].reason, /ops@node\.test:2222/)
  await assert.rejects(tool.execute({ action: 'run', sessionId, command: 'pwd' }, other), /当前对话没有/)
  await assert.rejects(tool.execute({ action: 'close', sessionId }, other), /当前对话没有/)
  const result = await tool.execute({ action: 'run', sessionId, command: 'pwd' }, caller)
  assert.match(result.stdout, /\[REDACTED\]/)
  assert.doesNotMatch(result.stdout, /fixture-secret|fixture-key/)
  await tool.execute({ action: 'run', sessionId, command: 'hostname' }, caller)
  assert.deepEqual(commands, [':', 'pwd', 'hostname'])
  assert.equal(approvals.length, 1)
  assert.deepEqual(await tool.execute({ action: 'close', sessionId }, caller), { status: 'closed', sessionId })
  await assert.rejects(tool.execute({ action: 'run', sessionId, command: 'pwd' }, caller), /已关闭/)
})

test('SSH denial and changed endpoint during approval do not start a shell', async (t) => {
  const denied = sessionFixture(t, { decision: 'denied' })
  await assert.rejects(denied.tool.execute({ action: 'open', target }, caller), /未获批准/)
  assert.deepEqual(denied.opened, [])

  let calls = 0
  const changed = sessionFixture(t, { tool: { resolveTarget: async () => ({ hostname: endpoint.hostname,
    user: ++calls === 1 ? endpoint.username : 'other', port: endpoint.port }) } })
  await assert.rejects(changed.tool.execute({ action: 'open', target }, caller), /身份和登记记录不一致/)
  assert.equal(changed.approvals.length, 1)
  assert.deepEqual(changed.opened, [])
})

test('SSH session service expires an idle shell and closes all channels on disposal', async (t) => {
  const idle = sessionFixture(t, { idleMs: 10 })
  const { sessionId } = await idle.sessions.open('chat-one', endpoint)
  await delay(30)
  await idle.closed
  await assert.rejects(idle.sessions.run('chat-one', sessionId, 'pwd'), /已关闭/)

  const active = sessionFixture(t)
  const session = await active.sessions.open('chat-one', endpoint)
  active.sessions.dispose()
  await active.closed
  await assert.rejects(active.sessions.run('chat-one', session.sessionId, 'pwd'), /已关闭/)
  await assert.rejects(active.sessions.open('chat-one', endpoint), /服务已停止/)
})
