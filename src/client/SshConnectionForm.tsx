import { useState, type FormEvent } from 'react'
import type { SshConnection } from './SessionOperations'

export function SshConnectionForm({ onConnected }: { onConnected: (machine: SshConnection) => void }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [connected, setConnected] = useState('')

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const form = event.currentTarget
    const fields = new FormData(form)
    const body = JSON.stringify({
      hostname: String(fields.get('hostname') ?? '').trim(),
      port: Number(fields.get('port')),
      username: String(fields.get('username') ?? '').trim(),
      password: fields.get('password'),
    })
    const password = form.elements.namedItem('password')
    if (password instanceof HTMLInputElement) password.value = ''
    setPending(true)
    setError('')
    setConnected('')
    try {
      const response = await fetch('./ssh-connections', {
        method: 'POST', body, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        signal: AbortSignal.timeout(30000),
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok || !result.machine) throw new Error(result.error ?? '无法保存 SSH 连接，请检查 DSH 服务。')
      const machine = result.machine as SshConnection
      onConnected(machine)
      setConnected(`${machine.address}:${machine.port} 已接入。`)
      form.reset()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'SSH 连接测试失败。')
    } finally {
      setPending(false)
    }
  }

  return <section className="surface preparation" aria-labelledby="ssh-connection-title">
    <h3 id="ssh-connection-title">接入 SSH 机器</h3>
    <form method="post" autoComplete="off" onSubmit={submit}>
      <fieldset className="preparation-fields ssh-connection-fields" disabled={pending}>
        <label>IP 或主机名<input name="hostname" required maxLength={253} placeholder="192.0.2.10" autoCapitalize="none" spellCheck={false} /></label>
        <label>SSH 端口<input name="port" type="number" required min={1} max={65535} defaultValue={22} /></label>
        <label>账号<input name="username" required maxLength={64} autoCapitalize="none" spellCheck={false} /></label>
        <label>密码<input name="password" type="password" required maxLength={1024} autoComplete="new-password" /></label>
      </fieldset>
      <footer>
        <span>首次连接会信任并记录对端的主机密钥。</span>
        <button type="submit" className="text-button" disabled={pending}>{pending ? '正在测试连接…' : '测试并保存'}</button>
      </footer>
      {error && <p className="delivery-error" role="alert">{error}</p>}
      {connected && <p role="status">{connected}</p>}
    </form>
  </section>
}
