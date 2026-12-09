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

function channelError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code })
}

/** ssh2 1.17 sets a numeric reason only on the explicit CHANNEL_OPEN_FAILURE path.
 * Transport loss has no reason (or an empty string), as do the exec/subsystem errors
 * returned after a session opens. Never classify by the remote's diagnostic text.
 */
function explicitOpenRejection(error) {
  return Number.isInteger(error?.reason) && error.reason >= 1 && error.reason <= 0xFFFFFFFF
}

const canRetry = Symbol('explicit open refusal from this operation')

function startChannel(lease, client, open, requestClose, { signal, openTimeout, closeTimeout, retry, describeError, onChannel }) {
  return new Promise((resolve, reject) => {
    let channel
    let closeSent = false
    let closed = false
    let settled = false
    let calledBack = false
    let cleanupTimer
    const openTimer = setTimeout(() => stop(channelError('SSH_CHANNEL_OPEN_TIMEOUT', '打开 SSH 通道超时。')), openTimeout)
    openTimer.unref?.()

    function finish(error) {
      if (settled) return false
      settled = true
      clearTimeout(openTimer)
      signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      return true
    }

    function release() {
      if (closed) return
      closed = true
      clearTimeout(cleanupTimer)
      lease.release()
    }

    function awaitClose() {
      if (closed || cleanupTimer) return
      cleanupTimer = setTimeout(() => {
        lease.stalled?.(channelError('SSH_CHANNEL_CLOSE_TIMEOUT', 'SSH 通道未确认关闭，连接已停止接收新的操作。'))
      }, closeTimeout)
      cleanupTimer.unref?.()
    }

    function close() {
      awaitClose()
      if (channel && !closeSent && !closed) {
        closeSent = true
        try { requestClose(channel) } catch { /* A failed close still needs acknowledgement or retirement. */ }
        // Legacy in-process SFTP adapters may expose only the data operations and a synchronous end.
        if (typeof channel.once !== 'function') release()
      }
    }

    function stop(error) {
      if (finish(error)) close()
    }
    const abort = () => stop(signal.reason)
    lease.onLost?.((error) => {
      stop(error)
      release()
    })
    const callback = (error, result) => {
      if (calledBack) return
      calledBack = true
      if (error) {
        if (explicitOpenRejection(error)) {
          const rejected = channelError('SSH_CHANNEL_OPEN_REJECTED', describeError(error), error)
          if (retry && !settled) {
            rejected[canRetry] = lease.retryRejected?.(channelError('SSH_CHANNEL_GENERATION_RETIRED', 'SSH 连接已停止接收新的通道，请重新提交尚未开始的操作。', rejected))
          }
          release()
          finish(rejected)
        } else {
          // The public callbacks can fail AFTER channel-open confirmation without
          // returning the channel. Keep its slot until bounded connection cleanup.
          stop(new Error(describeError(error), { cause: error }))
        }
        return
      }
      channel = result
      channel.once?.('close', release)
      // Keep late errors (including errors on a cancelled SFTP setup) from escaping EventEmitter.
      channel.on?.('error', close)
      if (settled) {
        if (closed) {
          try { requestClose(channel) } catch { /* The generation is already gone. */ }
        } else close()
      } else {
        finish()
        try {
          onChannel?.(channel, close)
          resolve({ channel, close })
        } catch (consumerError) {
          close()
          reject(consumerError)
        }
      }
    }
    if (settled) return
    signal?.addEventListener('abort', abort, { once: true })
    try {
      open(client, callback)
    } catch (error) {
      if (!calledBack) stop(new Error(describeError(error), { cause: error }))
    }
  })
}

/** Own a single channel slot through handshake, open and confirmed close. Retry
 * only an explicit SSH open refusal, before returning a channel to its consumer.
 */
export async function openSshChannel(acquire, open, requestClose, {
  signal, openTimeout = 15_000, closeTimeout = 5_000, describeError = (error) => error.message, onChannel,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    const admitted = acquire(signal)
    const lease = typeof admitted.then === 'function' ? await admitted : admitted
    let client
    try {
      client = await waitFor(lease.client, signal)
      signal?.throwIfAborted()
      lease.checkOpen?.()
    } catch (error) {
      lease.release()
      throw error
    }
    try {
      return await startChannel(lease, client, open, requestClose, {
        signal, closeTimeout, openTimeout, describeError, onChannel, retry: attempt === 0,
      })
    } catch (error) {
      signal?.throwIfAborted()
      if (attempt !== 0 || !error?.[canRetry]) throw error
    }
  }
}
