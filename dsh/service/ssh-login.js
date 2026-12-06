export async function connectSshTargets(credentials, registerConnection, signal) {
  signal?.throwIfAborted()
  const deadline = AbortSignal.timeout(25000)
  const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline
  const results = await Promise.allSettled(credentials.map(async (endpoint) =>
    registerConnection(endpoint, { signal: attempt })))
  const machines = []
  const failed = []
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      const { id, target, address, port, username } = result.value
      machines.push({ id, target, address, port, username })
    } else {
      const { hostname, port, password } = credentials[index]
      const error = String(result.reason?.message ?? 'SSH 登录失败。').replaceAll(password, '•••')
      failed.push({ hostname, port, error })
    }
  })
  return { machines, failed }
}
