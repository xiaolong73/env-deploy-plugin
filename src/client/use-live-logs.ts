import { useEffect, useRef, useState } from 'react'
import type { Log } from './model'

export interface LiveLogView {
  taskId: string
  viewKey: string
  sources: { machineId: string; componentId: string; target?: string }[]
}

interface Page {
  logs: Log[]
  active: boolean
  cursor: number
  first?: number
  hasMore: boolean
}

export function useLiveLogs(view: LiveLogView | undefined, history: boolean, machineId: string) {
  const [logs, setLogs] = useState<Log[]>([])
  const [status, setStatus] = useState('')
  const [older, setOlder] = useState<number>()
  const loadEarlier = useRef<() => void>(undefined)
  const [loading, setLoading] = useState(false)
  const taskId = view?.taskId
  const viewKey = view?.viewKey
  useEffect(() => {
    if (!taskId || !viewKey) return
    const controller = new AbortController()
    let timer: number
    let cursor: number | undefined
    let first: number | undefined
    let busy = false
    setStatus('正在读取日志')
    setLoading(true)
    setOlder(undefined)
    async function update() {
      if (busy || controller.signal.aborted) return
      busy = true
      if (history) setLoading(true)
      const query = new URLSearchParams({ taskId: taskId!, limit: '100' })
      if (machineId) query.set('machineId', machineId)
      if (history && first !== undefined) query.set('before', String(first))
      if (!history && cursor !== undefined) query.set('after', String(cursor))
      try {
        const response = await fetch(`./logs?${query}`, { headers: { 'x-log-view': viewKey! }, signal: controller.signal })
        if (!response.ok) throw new Error(`日志读取失败（HTTP ${response.status}），正在重试`)
        const page: Page = await response.json()
        if (controller.signal.aborted) return
        const incremental = cursor !== undefined
        cursor = page.cursor
        first = page.first
        if (!incremental) setLogs(page.logs)
        else if (page.logs.length) setLogs((previous) => history ? [...page.logs, ...previous] : [...previous, ...page.logs].slice(-1000))
        setStatus(history ? '历史日志' : page.active ? '实时日志' : '采集已停止')
        if (history) {
          setOlder(page.hasMore ? first : undefined)
          setLoading(false)
        } else {
          setLoading(false)
          if (page.active || (incremental && page.hasMore)) timer = window.setTimeout(update, incremental && page.hasMore ? 0 : 1000)
        }
      } catch (error) {
        if (controller.signal.aborted) return
        setStatus(error instanceof Error ? error.message : '读取失败，正在重试')
        timer = window.setTimeout(update, 3000)
      } finally { busy = false }
    }
    loadEarlier.current = () => void update()
    void update()
    return () => { controller.abort(); window.clearTimeout(timer); loadEarlier.current = undefined }
  }, [taskId, viewKey, history, machineId])
  return { logs, status, older, loading, more: () => loadEarlier.current?.() }
}
