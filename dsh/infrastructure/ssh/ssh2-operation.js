/** Stop waiting on cancellation without interrupting other users of the shared handshake. */
export function waitFor(pending, signal) {
  if (!signal) return pending
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    const finish = (fn) => (result) => {
      signal.removeEventListener('abort', abort)
      fn(result)
    }
    pending.then(finish(resolve), finish(reject))
  })
}
