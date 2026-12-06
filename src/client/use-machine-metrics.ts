import { useCallback, useEffect, useRef, useState } from 'react'
import type { MachineMetrics } from './model'

const INTERVAL = 30000
// 超过这个时长没有新样本，就把已有样本标成过期，而不是继续当"实时"。
export const STALE_AFTER = 90000

interface Entry {
  sample?: MachineMetrics
  error: string
  /** 最后一次成功采样的时刻（毫秒）。 */
  at: number
}

const EMPTY: Entry = { error: '', at: 0 }
// 模块级缓存：切走页签会卸载组件，但结果要留着，回来先显示再后台刷新。
const cache = new Map<string, Entry>()
const keyOf = (machineId: string, target: string, port?: number) => JSON.stringify([machineId, target, port])

async function sampleOnce(target: string, machineId: string, port: number | undefined, signal: AbortSignal, refresh: boolean): Promise<Entry> {
  const query = new URLSearchParams({ target, machineId })
  if (port !== undefined) query.set('port', String(port))
  if (refresh) query.set('refresh', '1')
  const response = await fetch(`./metrics?${query}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    cache: 'no-store', headers: { accept: 'application/json' },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error ?? `采集请求失败（HTTP ${response.status}）`)
  if (body.error) throw new Error(body.error)
  if (body.machineId !== machineId || !Array.isArray(body.devices)) throw new Error('采集响应格式不正确')
  return { sample: body as MachineMetrics, error: '', at: Number.isFinite(body.sampledAt) ? body.sampledAt : Date.now() }
}

/**
 * 按需采样一台机器的 NPU 状态。
 *
 * 只在「监控」页挂载时轮询：缓存新鲜就直接用，不新鲜就先显示旧值再后台刷新，
 * 失败时保留上一次的样本并同时给出原因。
 */
export function useMachineMetrics({ target, machineId, port, enabled = true }: {
  target?: string; machineId?: string; port?: number; enabled?: boolean
}) {
  const cacheKey = target && machineId ? keyOf(machineId, target, port) : ''
  const [result, setResult] = useState<{ key: string; entry: Entry }>()
  const [loadingKey, setLoadingKey] = useState('')
  const [tick, setTick] = useState(0)
  const refreshKey = useRef('')

  const reload = useCallback(() => {
    if (!enabled || !cacheKey) return
    refreshKey.current = cacheKey
    setLoadingKey(cacheKey)
    setTick((value) => value + 1)
  }, [cacheKey, enabled])

  useEffect(() => {
    if (!enabled || !target || !machineId) return
    const refresh = refreshKey.current === cacheKey
    refreshKey.current = ''
    const controller = new AbortController()
    let timer: number
    const { signal } = controller
    const publish = (entry: Entry) => {
      cache.set(cacheKey, entry)
      setResult({ key: cacheKey, entry })
    }

    async function update(first: boolean) {
      const cached = cache.get(cacheKey)
      const age = cached && Math.max(0, Date.now() - cached.at)
      if (first && !refresh && cached?.sample && !cached.error && age !== undefined && age < INTERVAL) {
        setResult({ key: cacheKey, entry: cached })
        setLoadingKey('')
        timer = window.setTimeout(() => void update(false), INTERVAL - age)
        return
      }
      setLoadingKey(cacheKey)
      try {
        const next = await sampleOnce(target!, machineId!, port, signal, first && refresh)
        if (!signal.aborted) publish(next)
      } catch (cause) {
        if (signal.aborted) return
        const message = cause instanceof Error ? cause.message : '采集失败'
        publish({ ...(cache.get(cacheKey) ?? EMPTY), error: message })
      } finally {
        if (!signal.aborted) setLoadingKey('')
      }
      if (!signal.aborted) timer = window.setTimeout(() => void update(false), INTERVAL)
    }

    void update(true)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [cacheKey, enabled, target, machineId, port, tick])

  const entry = (result?.key === cacheKey ? result.entry : cache.get(cacheKey)) ?? EMPTY
  return { sample: entry.sample, error: entry.error, at: entry.at, loading: Boolean(cacheKey && loadingKey === cacheKey), reload }
}
