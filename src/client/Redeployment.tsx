import { useEffect, useState } from 'react'
import { Clipboard, RotateCcw } from 'lucide-react'
import { copyText } from './ui'
import { realDeploymentStatus, realTerminalStatus, type RealDeploymentTask } from './real-deployment-summary'

export function Redeployment({ task, sessionId, active, onTask }: {
  task: RealDeploymentTask; sessionId: string; active: boolean; onTask: (task: RealDeploymentTask) => void
}) {
  const [message, setMessage] = useState('')
  const [fallback, setFallback] = useState('')
  const terminal = realTerminalStatus.has(task.status)
  const running = task.status === 'running'
  const canDiscard = Boolean(task.sourceTaskId) && (task.status === 'planning' || task.status === 'awaiting-approval')
  const url = `./redeployment?${new URLSearchParams({ sessionId, taskId: task.id })}`

  // Recover drafts from earlier clients, without making the Skill entry depend on this read.
  useEffect(() => {
    if (!active || !terminal) return
    const controller = new AbortController()
    void fetch(url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]), cache: 'no-store' }).then(async (response) => {
      if (!response.ok) return
      const { task: next } = await response.json()
      if (next && !controller.signal.aborted) onTask(next)
    }).catch(() => {})
    return () => controller.abort()
  }, [active, terminal, url, onTask])

  async function copyRequest(discard = false) {
    const text = [
      '使用 vllm-ascend-deployment Skill 的「重新部署」流程。',
      discard ? `放弃尚未执行的重新部署草稿 ${task.id}，只更新任务记录，不操作远端。`
        : terminal ? `以已结束的任务 ${task.id} 为来源，沿用原机器和参数。先沿用已有活动的重新部署任务；没有时新建草稿。`
        : `继续重新部署任务 ${task.id}，不要另建任务。`,
      discard ? undefined : running ? '先核对本次任务和远端状态，不要自动重跑，只汇报续办步骤。'
        : '先做只读预检；在我确认前不要启动、停服、重建或修改远端。',
    ].filter(Boolean).join('\n')
    try {
      await copyText(text)
      setFallback('')
      setMessage('已复制，请粘贴并发送到当前对话。')
    } catch {
      setFallback(text)
      setMessage('复制失败，请手动复制下方请求。')
    }
  }

  return <section className="surface redeployment-card" aria-labelledby="redeployment-title">
    <header className="card-header"><h3 id="redeployment-title"><RotateCcw size={16} aria-hidden="true" />重新部署</h3></header>
    <div className="redeployment-content">
      <p>{terminal ? '在原对话发起重新部署，沿用原机器、参数和脚本。' : '由对话里的部署 Skill 预检和续办，工作台跟踪任务状态。'}</p>
      {task.sourceTaskId && <p>来源任务：<code>{task.sourceTaskId}</code></p>}
      {!terminal && <p>本次任务：<code>{task.id}</code> · {realDeploymentStatus[task.status][1]}</p>}
      <div className="redeployment-actions">
        <button type="button" className="secondary-button" onClick={() => void copyRequest()}>
          <Clipboard size={14} aria-hidden="true" />{terminal ? '复制重新部署请求' : running ? '复制续办请求' : '复制只读预检请求'}
        </button>
        {canDiscard && <button type="button" className="text-button" onClick={() => void copyRequest(true)}>复制放弃草稿请求</button>}
      </div>
      {message && <p role="status">{message}</p>}
      {fallback && <textarea className="redeployment-request" aria-label="可手动复制的对话请求" rows={4} readOnly value={fallback} />}
    </div>
  </section>
}
