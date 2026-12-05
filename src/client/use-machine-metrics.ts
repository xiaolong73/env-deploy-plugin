import { useCallback, useEffect, useRef, useState } from 'react'
import type { MachineMetrics } from './model'

const INTERVAL = 30000
// 超过这个时长没有新样本，就把已有样本标成过期，而不是继续当"实时"。
export const STALE_AFTER = 90000

interface Entry {
  sample?: MachineMetrics
  error: string
  /** 最后一次成功采样的本地时刻（毫秒）。 */
  at: number
}

const EMPTY: Entry = { error: '', at: 0 }
// 模块级缓存：切走页签会卸载组件，但结果要留着，回来先显示再后台刷新。
const cache = new Map<string, Entry>()
const keyOf = (machineId: string, target: string) => `${machineId}\u0000${target}`

async function sampleOnce(target: string, machineId: string, signal: AbortSignal): Promise<Entry> {
  const query = new URLSearchParams({ target, machineId })
  const response = await fetch(`./metrics?${query}`, { signal, headers: { accept: 'application/json' } })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(body.error ?? `采集请求失败（HTTP ${response.status}）`)
  if (body.error) return { sample: undefined, error: body.error, at: Date.now() }
  return { sample: body as MachineMetrics, error: '', at: Date.now() }
}

/**
 * 按需采样一台机器的 NPU 状态。
 *
 * 只在「监控」页挂载时轮询：缓存新鲜就直接用，不新鲜就先显示旧值再后台刷新，
 * 失败时保留上一次的样本并同时给出原因。
 */
export function useMachineMetrics({ target, machineId }: { target?: string; machineId?: string }) {
  const cacheKey = target && machineId ? keyOf(machineId, target) : ''
  const [entry, setEntry] = useState<Entry>(() => (cacheKey ? cache.get(cacheKey) : undefined) ?? EMPTY)
  const [loading, setLoading] = useState(false)
  const [tick, setTick] = useState(0)
  const alive = useRef(true)

  const reload = useCallback(() => {
    if (cacheKey) cache.delete(cacheKey)
    setTick((value) => value + 1)
  }, [cacheKey])

  // 切换机器时先取该机器的缓存，避免闪一下空白。
  useEffect(() => {
    setEntry(cacheKey ? cache.get(cacheKey) ?? EMPTY : EMPTY)
  }, [cacheKey])

  useEffect(() => {
    if (!cacheKey) return
    alive.current = true
    const controller = new AbortController()
    let timer: number
    let cancelled = false

    async function update(first: boolean) {
      const cached = cache.get(cacheKey)
      // 有新鲜缓存就不必立刻再连一次 SSH。
      if (first && cached && Date.now() - cached.at < INTERVAL) {
        setEntry(cached)
        timer = window.setTimeout(() => void update(false), INTERVAL - (Date.now() - cached.at))
        return
      }
      if (first && !cached?.sample) setLoading(true)
      try {
        const next = await sampleOnce(target!, machineId!, controller.signal)
        if (cancelled) return
        if (next.error && cached?.sample) {
          // 失败但手上有旧样本：保留旧值，只登记错误，别把卡片清空。
          const merged = { ...cached, error: next.error }
          cache.set(cacheKey, merged)
          setEntry(merged)
        } else {
          cache.set(cacheKey, next)
          setEntry(next)
        }
      } catch (cause) {
        if (cancelled || controller.signal.aborted) return
        const message = cause instanceof Error ? cause.message : '采集失败'
        const previous = cache.get(cacheKey)
        const merged = { sample: previous?.sample, error: message, at: previous?.at ?? 0 }
        cache.set(cacheKey, merged)
        setEntry(merged)
      } finally {
        if (!cancelled) setLoading(false)
      }
      if (!cancelled) timer = window.setTimeout(() => void update(false), INTERVAL)
    }

    void update(true)
    return () => {
      cancelled = true
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [cacheKey, target, machineId, tick])

  return { sample: entry.sample, error: entry.error, at: entry.at, loading, reload }
}
