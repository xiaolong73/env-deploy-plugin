import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Download } from 'lucide-react'
import { MachineForm, ResourcesForm } from './DeploymentInputs'
import {
  deploymentChecklist, environmentFields, fieldMachines, imageConfirmed, machinesComplete, machineRoleLabels, newMachine,
  preparedDeploymentPreview, preparedDocumentScripts, prepareSnippet, resolveEnvironment, resourceParameter, snippetFileName, validEnvironmentValue, weightsConfirmed,
  type DeploymentResources, type DeploymentSnippet, type ResourceCandidates,
} from './deployment-preparation'
import type { DeploymentPlanPreview } from './real-deployment-summary'
import type { Script } from './model'

const steps = {
  machines: { number: 1, title: '填写目标机器', detail: '请提供实际部署机器的角色、IPv4、网卡和可用 NPU。' },
  resources: { number: 2, title: '确认镜像与权重', detail: '请选择获取方式和具体制品，并分别确认。' },
  configure: { number: 3, title: '配置部署环境', detail: '选择适用于目标硬件的片段，把参数绑定到已确认的机器和权重。' },
  review: { number: 4, title: '审阅已配置脚本', detail: '核对所选片段和固定示例值。清单会记录已确认的机器、镜像、权重和文档版本。' },
}

function downloadText(text: string, name: string, type = 'text/plain;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function DeploymentPreparation({ snippets, model, version, source, candidates, disaggregated, prerequisites, onClose, onPreview }: {
  snippets: DeploymentSnippet[]
  model: string
  version: string
  source: string
  candidates: ResourceCandidates
  disaggregated: boolean
  prerequisites?: ReactNode
  onClose: () => void
  onPreview: (plan: DeploymentPlanPreview, scripts: Script[]) => void
}) {
  const [selection, setSelection] = useState<string[]>(() => snippets.length === 1 ? [snippets[0].id] : [])
  const [machines, setMachines] = useState(() => disaggregated
    ? [newMachine(1, 'prefill'), newMachine(2, 'decode')] : [newMachine(1, 'colocated')])
  const nextMachine = useRef(machines.length + 1)
  const [resources, setResources] = useState<DeploymentResources>({
    image: '', imageAction: '', imageApproved: false, weightSource: '', weightAction: '', weightRevision: '',
    weightFormat: '', weightPath: '', weightApproved: false,
  })
  const [input, setInput] = useState<Record<string, string>>({})
  const [step, setStep] = useState<keyof typeof steps>('machines')
  const [approved, setApproved] = useState(false)
  const [exported, setExported] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const selected = snippets.filter(({ id }) => selection.includes(id))
  const fields = environmentFields(selected)
  const readyMachines = machinesComplete(machines, disaggregated)
  const values = resolveEnvironment(fields, machines, resources, input)
  const complete = readyMachines && imageConfirmed(resources) && weightsConfirmed(resources)
    && selected.length > 0 && fields.every((field) => validEnvironmentValue(field, values[field.key] ?? ''))
  const prepared = step === 'review' ? selected.map((snippet) => ({ ...snippet, text: prepareSnippet(snippet, values) })) : []

  const previousStep = useRef(step)
  useEffect(() => {
    if (previousStep.current === step) return
    previousStep.current = step
    heading.current?.focus()
  }, [step])

  function changeStep(next: typeof step) {
    setStep(next)
    setApproved(false)
    setExported(false)
  }

  function exportChecklist() {
    if (!approved || !complete) return
    downloadText(deploymentChecklist(model, version, source, prepared, machines, resources, candidates), `${model.replace(/[^A-Za-z0-9_.-]/g, '-')}-deployment.md`, 'text/markdown;charset=utf-8')
    setExported(true)
  }

  function resetResourceApprovals() {
    setResources((current) => ({ ...current, imageApproved: false, weightApproved: false }))
  }

  return <section className="surface preparation" aria-labelledby="preparation-title">
    <header>
      <div>
        <button className="text-button" type="button" onClick={onClose}><ArrowLeft size={14} />返回官方方案</button>
        <h2 id="preparation-title" tabIndex={-1} ref={heading}>{steps[step].title}</h2>
        <p>{steps[step].detail}</p>
      </div>
      <span className="preparation-step" aria-label="配置进度">{steps[step].number} / 4</span>
    </header>
    {step === 'machines' && <>{prerequisites}<MachineForm machines={machines} disaggregated={disaggregated} ready={readyMachines} onContinue={() => changeStep('resources')}
      onAdd={() => {
        const id = nextMachine.current++
        setMachines((current) => [...current, newMachine(id, disaggregated ? 'prefill' : 'colocated')])
        resetResourceApprovals()
      }}
      onRemove={(id) => {
        setMachines((current) => current.filter((machine) => machine.id !== id))
        resetResourceApprovals()
      }}
      onChange={(id, update) => {
        setMachines((current) => current.map((machine) => machine.id === id ? { ...machine, ...update } : machine))
        resetResourceApprovals()
      }} /></>}
    {step === 'resources' && <ResourcesForm candidates={candidates} resources={resources}
      onChange={(update) => setResources((current) => ({ ...current, ...update }))}
      onBack={() => changeStep('machines')} onContinue={() => changeStep('configure')} />}
    {step === 'configure' ? <form onSubmit={(event) => {
      event.preventDefault()
      if (!complete) return
      const files = selected.map((snippet) => ({ ...snippet, text: prepareSnippet(snippet, values) }))
      onPreview(preparedDeploymentPreview(machines, resources), preparedDocumentScripts(model, files))
      changeStep('review')
    }}>
      <fieldset className="preparation-choices">
        <legend>选择部署片段</legend>
        {snippets.map((snippet) => <label key={snippet.id} className="preparation-choice">
          <input type="checkbox" checked={selection.includes(snippet.id)} onChange={(event) => {
            const checked = event.target.checked
            setSelection((current) => checked ? [...current, snippet.id] : current.filter((id) => id !== snippet.id))
          }} />
          <span><strong>{snippet.title}</strong><small>{snippet.reference || snippet.language}</small></span>
        </label>)}
      </fieldset>
      {fields.length > 0 && <fieldset className="preparation-fields">
        <legend>环境参数</legend>
        {fields.map((field, index) => {
          const value = values[field.key] ?? ''
          const invalid = value.length > 0 && !validEnvironmentValue(field, value)
          const errorId = `required-field-${index}`
          const example = field.type === 'ipv4' ? '10.0.0.12' : field.type === 'path' ? '/data/models' : field.type === 'interface' ? 'eth0' : '填写实际值'
          const validation = field.type === 'ipv4' ? '请输入有效的 IPv4 地址。'
            : field.type === 'path' ? '请输入绝对路径。' : field.type === 'interface' ? '请输入有效的网卡名。' : '请输入不含空格或引号的参数值。'
          return <label key={field.key}><span>{field.label} <code>{field.token}</code></span>
            {field.context && <small>{field.context}</small>}
            {resourceParameter(field, resources) !== undefined ? <input type="text" value={value} readOnly title="来自已确认的镜像或权重参数" />
              : field.type === 'ipv4' || field.type === 'interface' ? (() => {
                const candidates = fieldMachines(field, machines)
                const selected = candidates.find(({ id }) => String(id) === input[field.key]) ?? (candidates.length === 1 ? candidates[0] : undefined)
                return <select value={selected?.id ?? ''} required onChange={(event) => setInput((current) => ({ ...current, [field.key]: event.target.value }))}>
                  <option value="">选择已确认的机器</option>
                  {candidates.map(({ id, address, nic, role }) => <option value={id} key={id}>
                    {address.trim()}{field.type === 'interface' ? ` · ${nic.trim()}` : ''} · {machineRoleLabels[role]}
                  </option>)}
                </select>
              })()
                : <input type="text" value={value} placeholder={example} required autoComplete="off" spellCheck={false}
                  aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
                  onChange={(event) => setInput((current) => ({ ...current, [field.key]: event.target.value }))} />}
            {invalid && <small className="preparation-error" id={errorId}>{validation}</small>}
          </label>
        })}
      </fieldset>}
      {selected.length > 0 && !fields.length && <p>所选片段没有识别到可替换的占位符。请在预览中核对文档的示例值。</p>}
      <footer><span aria-live="polite">已选 {selected.length} 个片段</span>
        <button className="secondary-button" type="button" onClick={() => changeStep('resources')}>核对镜像与权重</button>
        <button className="primary-button" type="submit" disabled={!complete}>预览脚本与配置 <ArrowRight size={15} /></button></footer>
    </form> : step === 'review' && <div className="preparation-review">
      <dl className="detail-grid preparation-approved">
        <div><dt>目标机器</dt><dd>{machines.map(({ address }) => address.trim()).join('、')}</dd></div>
        <div><dt>镜像</dt><dd>{resources.imageAction === 'pull' ? '拉取' : '复用'} {resources.image}</dd></div>
        <div><dt>权重</dt><dd>{resources.weightAction === 'download' ? `下载 ${resources.weightSource}` : '复用'} · {resources.weightRevision} · {resources.weightFormat} · {resources.weightPath}</dd></div>
      </dl>
      <a href="#script-files" className="text-button">查看脚本文件列表 <ArrowRight size={14} /></a>
      {prepared.map((snippet, index) => <details className="preparation-code" key={snippet.id}>
        <summary>{snippet.title}</summary>
        {snippet.reference && <p>{snippet.reference}</p>}
        <div className="preparation-code-actions">
          <a href={snippet.url} target="_blank" rel="noreferrer">打开原文章节 ↗</a>
          <button className="text-button" type="button" disabled={!approved} onClick={() => {
            downloadText(snippet.text.endsWith('\n') ? snippet.text : snippet.text + '\n', snippetFileName(model, snippet, index))
          }}><Download size={14} />下载片段</button>
        </div>
        <pre tabIndex={0}><code>{snippet.text}</code></pre>
      </details>)}
      <label className="preparation-confirm"><input type="checkbox" checked={approved} onChange={(event) => setApproved(event.target.checked)} />
        <span>我已核对目标节点及脚本参数，包括示例中的固定值。</span></label>
      <footer>
        <button className="secondary-button" type="button" onClick={() => changeStep('configure')}>修改配置</button>
        <button className="primary-button" type="button" disabled={!approved} onClick={exportChecklist}><Download size={15} />确认并导出部署清单</button>
      </footer>
      <p role="status">{exported ? '已导出清单。' : '脚本与配置已同步到文件列表。'}</p>
    </div>}
  </section>
}
