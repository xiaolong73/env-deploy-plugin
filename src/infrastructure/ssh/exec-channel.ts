import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import type { ClientChannel } from 'ssh2'
import type { ConnectionLease } from './connection-manager.ts'
import { OperationScope, releaseChannel } from './operation-scope.ts'
import { requireInteger, SshError, type SshErrorCode } from './ssh-errors.ts'
import type { SshCommand, SshExecOptions, SshExecResult } from './ssh-types.ts'

const outputBlockBytes = 32 * 1024

function quote(value: string): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new SshError('INVALID_ARGUMENT')
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export function shellCommand(command: SshCommand): string {
  if (typeof command === 'string') {
    if (!command.trim() || command.includes('\0')) throw new SshError('INVALID_ARGUMENT')
    return command
  }
  if (!command?.executable || (command.args !== undefined && !Array.isArray(command.args))) {
    throw new SshError('INVALID_ARGUMENT')
  }
  return [command.executable, ...(command.args ?? [])].map(quote).join(' ')
}

function outputStream(stream: 'stdout' | 'stderr', read: Readable, callback?: SshExecOptions['onStdout']) {
  return {
    stream, read, callback, live: new StringDecoder('utf8'), capture: new StringDecoder('utf8'),
    captured: '', clipped: false,
  }
}

function discardChannel(lease: ConnectionLease, channel: ClientChannel): void {
  channel.stderr.on('error', () => {})
  releaseChannel(lease, channel)
  // ssh2 can defer close until the corresponding readable stream reaches EOF.
  channel.resume()
  channel.stderr.resume()
}

export async function execute(
  lease: ConnectionLease, hostId: string, command: string, options: SshExecOptions,
): Promise<SshExecResult> {
  const started = performance.now()
  const executionId = randomUUID()
  let remaining = requireInteger(options.maxCaptureBytes ?? 256 * 1024, 0)
  const scope = new OperationScope(options, lease, 60_000, 'EXEC_TIMEOUT')
  const opened = Promise.withResolvers<ClientChannel>()
  let changed = Promise.withResolvers<void>()
  const wake = () => changed.resolve()
  let requested = false
  let openSettled = false
  let channel: ClientChannel | undefined
  let closed = false
  let exitCode: number | null = null
  let signal: string | null = null
  let reason: SshErrorCode | undefined
  let sequence = 0
  let streams: ReturnType<typeof outputStream>[] = []

  function observeExit(code: number | null | undefined, remoteSignal?: string) {
    if (typeof code === 'number') exitCode ??= code
    if (typeof remoteSignal === 'string' && /^SIG[A-Z0-9]+$/.test(remoteSignal)) signal ??= remoteSignal
  }
  function onClose(code?: number | null, remoteSignal?: string) {
    observeExit(code, remoteSignal)
    closed = true
    wake()
  }
  const onError = () => scope.fail('CHANNEL_FAILED')

  async function emit(stream: ReturnType<typeof outputStream>, content: string) {
    if (!content || !stream.callback) return
    scope.signal.throwIfAborted()
    try {
      await scope.wait(Promise.resolve(stream.callback({
        hostId, executionId, timestamp: new Date().toISOString(), sequence: ++sequence,
        stream: stream.stream, content,
      })))
    } catch {
      scope.signal.throwIfAborted()
      throw new SshError('OUTPUT_CALLBACK_FAILED')
    }
  }

  try {
    scope.signal.throwIfAborted()
    requested = true
    lease.client.exec(command, (error, established) => {
      openSettled = true
      if (error) {
        opened.reject(new SshError('EXEC_FAILED'))
        return
      }
      if (scope.signal.aborted) {
        discardChannel(lease, established)
        return
      }

      // Install handlers before the SDK can deliver output or an exit packet.
      channel = established
      streams = [
        outputStream('stdout', established, options.onStdout),
        outputStream('stderr', established.stderr, options.onStderr),
      ]
      established.on('exit', observeExit)
      established.once('close', onClose)
      for (const { read } of streams) {
        read.on('readable', wake)
        read.on('end', wake)
        read.on('error', onError)
      }
      opened.resolve(established)
      // This API has no stdin. EOF lets remote programs that read stdin finish.
      established.end()
    })
    await scope.wait(opened.promise)

    let next = 0
    while (true) {
      scope.signal.throwIfAborted()
      const current = streams[next]
      const other = streams[1 - next]
      const source = current.read.readableLength > 0 ? current : other
      const available = Math.min(source.read.readableLength, outputBlockBytes)
      if (available > 0) {
        next = source === streams[0] ? 1 : 0
        const chunk: Buffer = source.read.read(available)
        const keep = Math.min(chunk.length, remaining)
        remaining -= keep
        source.clipped ||= keep < chunk.length
        if (keep) source.captured += source.capture.write(chunk.subarray(0, keep))
        if (source.callback) await emit(source, source.live.write(chunk))
      } else if (closed) {
        break
      } else {
        changed = Promise.withResolvers<void>()
        // A zero-length read advertises demand without consuming buffered bytes.
        for (const { read } of streams) read.read(0)
        await scope.wait(changed.promise)
      }
    }

    for (const stream of streams) {
      if (!stream.clipped) stream.captured += stream.capture.end()
      await emit(stream, stream.live.end())
    }
    scope.signal.throwIfAborted()
  } catch (error) {
    const failure = scope.signal.aborted ? scope.signal.reason as SshError
      : error instanceof SshError ? error : new SshError('EXEC_FAILED')
    if (!requested || (!channel && !scope.signal.aborted)) throw failure
    reason = failure.code
  } finally {
    scope.dispose()
    if (channel) {
      for (const { read } of streams) {
        read.off('readable', wake)
        read.off('end', wake)
        read.off('error', onError)
      }
      channel.off('exit', observeExit)
      channel.off('close', onClose)
      if (!closed) discardChannel(lease, channel)
    } else if (requested && !openSettled && scope.signal.aborted) {
      // ssh2 cannot cancel an outstanding open/exec request independently.
      lease.invalidate()
    }
  }

  const status = exitCode !== null ? 'exited' : signal !== null ? 'signaled' : 'unknown'
  reason ??= status === 'unknown' ? 'EXIT_STATUS_MISSING' : undefined
  return {
    executionId, exitCode, signal, status, durationMs: Math.round(performance.now() - started),
    stdout: streams[0]?.captured ?? '', stderr: streams[1]?.captured ?? '',
    truncated: streams.some((stream) => stream.clipped),
    ...(reason ? { reason } : {}),
  }
}
