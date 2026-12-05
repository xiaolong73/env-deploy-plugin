import type { Log } from './model'

export type LogStream = NonNullable<Log['stream']>

export function terminalRows(logs: readonly Log[], machineId: string, executionId: string, stream?: LogStream): Log[] {
  if (!machineId || !executionId) return []
  // The runs feed is already in capture order. Internal events have no stream.
  return logs.filter((log) => log.machineId === machineId && log.componentId === executionId
    && (log.stream === 'stdout' || log.stream === 'stderr') && (!stream || log.stream === stream))
}

export function terminalText(rows: readonly Log[], visual = false): string {
  return rows.map((row, index) => {
    // Older rows had no delimiter metadata; separate those records as in the table.
    const ending = row.lineEnding ?? (index < rows.length - 1 ? '\n' : '')
    return row.message + (visual && (ending === '\r' || ending === '\r\n') ? '\n' : ending)
  }).join('')
}
