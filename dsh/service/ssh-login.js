export async function connectSshTarget(request, registerConnection, signal) {
  signal?.throwIfAborted()
  const deadline = AbortSignal.timeout(25000)
  const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline
  const { hostname, port = 22, username, password, privateKey } = request
  try {
    const { id, target, address, port: connectedPort, username: account } = await registerConnection({
      hostname, port, username, password, privateKey,
    }, { signal: attempt })
    return { status: 'ready', machines: [{ id, target, address, port: connectedPort, username: account }], failed: [] }
  } catch (error) {
    signal?.throwIfAborted()
    let message = String(error?.message ?? 'SSH 登录失败。')
    for (const secret of [password, privateKey]) {
      if (typeof secret === 'string' && secret) message = message.replaceAll(secret, '•••')
    }
    return { status: 'failed', machines: [], failed: [{ hostname, port, error: message }] }
  }
}
