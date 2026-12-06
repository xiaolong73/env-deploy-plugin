import { useEffect, useState } from 'react'
import type { Log } from './model'

export interface DeploymentRun {
  id: string
  target: string
  path: string
  kind: 'weights' | 'image' | 'script' | 'deployment'
  stage?: 'prepare' | 'start' | 'verify'
  taskId?: string
  planVersion?: number
  deploymentStage?: 'approved' | 'upload' | 'prepare' | 'launch' | 'readiness' | 'verify'
  resourcesPrepared?: boolean
  stageEvidence?: string
  model?: string
  status: 'connecting' | 'running' | 'succeeded' | 'failed' | 'disconnected' | 'timed-out' | 'cancelled'
  startedAt: string | number
  finishedAt?: string | number
  exitCode?: number
  lastLog?: { message: string; time: string }
}

export interface DeploymentRunPage {
  runs: DeploymentRun[]
  logs: Log[]
}

export interface DeploymentRuns extends DeploymentRunPage {
  state: 'untracked' | 'loading' | 'ready' | 'error'
  error?: string
  sampledAt?: number
}

const untracked: DeploymentRuns = { state: 'untracked', runs: [], logs: [] }
const loading: DeploymentRuns = { ...untracked, state: 'loading' }

export function useDeploymentRuns(viewId?: string): DeploymentRuns {
  const [entry, setEntry] = useState<(DeploymentRuns & { viewId: string })>()
  useEffect(() => {
    if (!viewId) { setEntry(undefined); return }
    const controller = new AbortController()
    const { signal } = controller
    const headers = { accept: 'application/json', 'x-run-view': viewId }
    let timer: number | undefined
    let previous: DeploymentRunPage | undefined
    let sampledAt: number | undefined

    async function poll() {
      let nextDelay = 1500
      try {
        const response = await fetch('./runs', {
          credentials: 'same-origin', cache: 'no-store', headers,
          signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        })
        if (!response.ok) {
          if ([401, 403, 404].includes(response.status)) { previous = undefined; sampledAt = undefined }
          throw new Error(`无法读取执行记录（HTTP ${response.status}）`)
        }
        const page: DeploymentRunPage = await response.json()
        if (!Array.isArray(page?.runs) || !Array.isArray(page?.logs)) throw new Error('执行记录响应格式不正确')
        if (signal.aborted) return
        previous = page
        sampledAt = Date.now()
        setEntry({ ...page, viewId: viewId!, state: 'ready', sampledAt })
      } catch (cause) {
        if (signal.aborted) return
        const error = cause instanceof Error && cause.name !== 'TypeError' ? cause.message : '无法连接执行监控'
        nextDelay = 3500
        setEntry({ ...(previous ?? untracked), viewId: viewId!, state: 'error', sampledAt, error })
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, nextDelay)
      }
    }

    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [viewId])
  // Ignore a previous view immediately, without waiting for effect cleanup or the first response.
  return !viewId ? untracked : entry?.viewId === viewId ? entry : loading
}
