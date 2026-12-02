import type { ReactNode } from 'react'
import { Check, ChevronDown, Circle, CircleX, Clock3, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { DeploymentApproval, Status } from './model'

export const deploymentApprovalCopy: Record<DeploymentApproval, { title: string; detail: string; action: string }> = {
  prepare: {
    title: '部署方案待确认',
    detail: '核对部署方案后，确认准备模型权重和容器镜像。',
    action: '确认方案与资源准备',
  },
  execute: {
    title: '资源已就绪，等待执行确认',
    detail: '核对目标机器、NPU 分配和脚本，再授权下发脚本及启动服务。',
    action: '确认执行部署',
  },
}

export const statusText: Record<Status, string> = {
  pending: '待执行', running: '执行中', success: '成功', warning: '需关注', failed: '失败',
  approval: '待确认', skipped: '已跳过', cancelled: '已取消',
}

export function Badge({ status, children }: { status: Status; children?: ReactNode }) {
  return <span className={`badge tone-${status}`}><span className="status-dot" />{children ?? statusText[status]}</span>
}

export function StatusIcon({ status }: { status: Status }) {
  const Icon = {
    success: Check, running: LoaderCircle, warning: TriangleAlert, failed: CircleX,
    pending: Circle, approval: Clock3, skipped: Circle, cancelled: CircleX,
  }[status]
  return <span className={`status-icon tone-${status}`}><Icon size={13} strokeWidth={2.4} /></span>
}

export function Disclosure({ children, title, id, meta }: { children: ReactNode; title: string; id?: string; meta?: string }) {
  return <details className="disclosure" id={id}>
    <summary>{title}{meta && <span>{meta}</span>}<ChevronDown size={15} /></summary>
    <div className="disclosure-content">{children}</div>
  </details>
}

export function Meter({ value, color = 'blue', label = '占用比例' }: {
  value: number | null; color?: 'green' | 'blue' | 'amber'; label?: string
}) {
  return <div
    className={`meter meter-${color}`}
    {...(value == null ? { 'aria-hidden': true as const } : { role: 'progressbar', 'aria-label': label, 'aria-valuenow': value })}
  >
    {value != null && <span style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />}
  </div>
}

export async function copyText(text: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // Embedded hosts can disallow the clipboard API.
    }
  }
  const previousFocus = document.activeElement
  const input = document.createElement('textarea')
  input.value = text
  input.style.position = 'fixed'
  input.style.opacity = '0'
  document.body.append(input)
  input.select()
  try {
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable')
  } finally {
    input.remove()
    if (previousFocus instanceof HTMLElement) previousFocus.focus()
  }
}
