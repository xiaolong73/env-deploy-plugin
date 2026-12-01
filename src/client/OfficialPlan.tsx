import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ArrowUpRight, Clipboard, FileCode2 } from 'lucide-react'
import { DeploymentPreparation } from './DeploymentPreparation'
import type { DeploymentSnippet } from './deployment-preparation'
import type { ResourceCandidates } from './deployment-preparation'
import { officialVersions, validAscendVersion } from '../../dsh/ascend-versions.js'
import { copyText } from './ui'

interface Source {
  title: string
  url: string
}

interface Snippet {
  kind: 'code'
  language: string
  text: string
}

interface Section extends Source {
  blocks: (Snippet | { kind: 'note'; text: string })[]
  references: Source[]
}

export interface OfficialOption extends Source {
  id: string
  snippets: number
  topology: string | null
}

export type LookupResult = {
  model: string
  version: string
} & (
  | { status: 'options'; title: string; url: string; options: OfficialOption[]; topologyMatched: boolean }
  | { status: 'not-found'; index: string; suggestions: Source[] }
  | { status: 'section-not-found'; title: string; url: string }
  | { status: 'selected'; title: string; url: string; selected: OfficialOption; sections: Section[]; setup: Section[]; resources: ResourceCandidates }
)

export async function fetchOfficial(model: string, options: { version: string; topology?: string; section?: string; signal?: AbortSignal }) {
  const query = new URLSearchParams({ model, version: options.version })
  if (options.topology) query.set('topology', options.topology)
  if (options.section) query.set('section', options.section)
  const response = await fetch(`./official?${query}`, { signal: options.signal })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? '暂时无法读取 vLLM Ascend 官方文档。请检查网络后重试。')
  return data as LookupResult
}

function SourceLink({ title, url }: Source) {
  return <a href={url} target="_blank" rel="noreferrer">{title} <ArrowUpRight size={13} /></a>
}

function CodeSnippet({ snippet }: { snippet: Snippet }) {
  const [copyStatus, setCopyStatus] = useState('复制')
  return <div className="official-snippet">
    <div><span className="mono">{snippet.language}</span>
      <button type="button" className="text-button" onClick={async () => {
        try {
          await copyText(snippet.text)
          setCopyStatus('已复制')
        } catch {
          setCopyStatus('复制失败')
        }
      }}><Clipboard size={14} />{copyStatus}</button>
    </div>
    <pre tabIndex={0}><code>{snippet.text}</code></pre>
  </div>
}

function DocumentSection({ section, expanded }: { section: Section; expanded?: boolean }) {
  const count = section.blocks.filter(({ kind }) => kind === 'code').length
  return <details className="surface official-doc-section" open={expanded}>
    <summary>{section.title}<small>{count ? `${count} 段代码` : '说明'}</small></summary>
    <div>
      <SourceLink title="打开原文章节" url={section.url} />
      {section.blocks.map((block, index) => block.kind === 'note'
        ? <p key={index}>{block.text}</p>
        : <CodeSnippet key={index} snippet={block} />)}
      {section.references.length > 0 && <div className="official-references">
        <strong>文档引用</strong>
        {section.references.map((reference) => <SourceLink key={reference.url} {...reference} />)}
      </div>}
    </div>
  </details>
}

function deploymentSnippets(sections: Section[]): DeploymentSnippet[] {
  return sections.flatMap((section) => {
    let reference = ''
    let number = 0
    const count = section.blocks.filter(({ kind }) => kind === 'code').length
    return section.blocks.flatMap((block, index) => {
      if (block.kind === 'note') {
        reference = block.text
        return []
      }
      number++
      const title = count > 1 ? `${section.title} · 片段 ${number}` : section.title
      return [{ ...block, title, id: `${section.url}:${index}`, url: section.url, reference }]
    })
  })
}

export function OfficialPlan({ model, section, version }: { model: string; section: string; version: string }) {
  const [result, setResult] = useState<LookupResult>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [preparation, setPreparation] = useState<'open' | 'closed'>('open')
  const configureButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    fetchOfficial(model, { version, section, signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setResult(value)
    }).catch((failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message)
    })
    return () => controller.abort()
  }, [model, version, section, attempt])

  const snippets = result?.status === 'selected' ? deploymentSnippets(result.sections) : []
  const hardwareNotes = result?.status === 'selected' ? result.setup.filter(({ title }) => /硬件|前提条件|prerequisites/i.test(title)) : []
  return <main className="deployment-panel" aria-labelledby="official-title">
    <div className="panel-header"><header className="panel-title official-title"><h1 id="official-title">官方部署方案</h1></header></div>
    <div className="panel-scroll"><div className="panel-container official-plan">
      {error ? <article className="surface official-summary" role="alert"><p>{error}</p>
        <button type="button" className="secondary-button" onClick={() => { setError(''); setAttempt(attempt + 1) }}>重新读取</button>
      </article> : !result ? <p role="status">正在读取「{model}」的官方方案…</p>
        : result.status === 'selected' ? <>
          <article className="surface official-summary">
            <div className="summary-heading">
              <span className="summary-icon"><FileCode2 size={22} /></span>
              <div><p className="eyebrow">{model} · vLLM Ascend {result.version}</p><h2>{result.selected.title}</h2></div>
            </div>
            <p>请先填写实际部署机器，再分别确认容器镜像和模型权重。</p>
            <div className="official-plan-actions">
              {snippets.length > 0 && preparation !== 'open' && <button ref={configureButton} type="button" className="primary-button"
                onClick={() => setPreparation('open')}>填写或继续部署配置 <ArrowRight size={15} /></button>}
              <SourceLink title="打开所选方案原文" url={result.selected.url} />
            </div>
          </article>
          {preparation && <div hidden={preparation !== 'open'}>
            <DeploymentPreparation snippets={snippets} model={model} version={result.version} source={result.selected.url} onClose={() => {
              setPreparation('closed')
              requestAnimationFrame(() => configureButton.current?.focus())
            }} candidates={result.resources}
              prerequisites={hardwareNotes.length > 0 && <details className="surface official-doc-section">
                <summary>核对官方硬件与前提条件</summary>
                <div>{hardwareNotes.map((entry) => <DocumentSection key={entry.url} section={entry} />)}</div>
              </details>}
              disaggregated={Boolean(result.selected.topology) || /PD\s*分离|P\s*\/\s*D\s*分离|PD\s+disaggregation/i.test(result.selected.title)} />
          </div>}
          <div className="official-source" hidden={preparation === 'open'}>
            {result.setup.length > 0 && <section className="official-section-list" aria-label="前提条件">
              <h3>前提条件与安装</h3>
              {result.setup.map((entry) => <DocumentSection key={entry.url} section={entry} />)}
            </section>}
            <section className="official-section-list" aria-label="启动命令与配置">
              <h3>启动命令与配置</h3>
              {result.sections.filter((entry) => entry.blocks.length || entry.references.length)
                .map((entry, index, entries) => <DocumentSection key={entry.url} section={entry}
                  expanded={index === entries.findIndex((candidate) => candidate.blocks.some(({ kind }) => kind === 'code'))} />)}
            </section>
          </div>
        </> : <article className="surface official-summary"><p>所选章节已不可用，请回到对话重新查询。</p>
          {'url' in result && <SourceLink title="打开模型教程" url={result.url} />}
        </article>}
    </div></div>
  </main>
}

export function DocVersionChoice({ onClose, onSelect }: { onClose: () => void; onSelect: (version: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [choice, setChoice] = useState('')
  const [custom, setCustom] = useState('')
  const version = choice === 'custom' ? custom.trim() : choice
  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
  }, [])
  return <dialog className="surface approval-dialog official-choice" ref={dialog} onClose={onClose} aria-labelledby="doc-version-title">
    <form method="dialog" onSubmit={(event) => {
      const submitter = (event.nativeEvent as SubmitEvent).submitter
      if (submitter instanceof HTMLButtonElement && submitter.value === 'choose' && validAscendVersion(version)) onSelect(version)
    }}>
      <h2 id="doc-version-title">选择 vLLM Ascend 文档版本</h2>
      <p>请选择与目标环境对应的官方中文文档版本。</p>
      <div className="official-options">
        {[...officialVersions, 'custom'].map((value) => <div className="official-option" key={value}>
          <label><input type="radio" name="doc-version" checked={choice === value} onChange={() => setChoice(value)} />
            <strong>{value === 'custom' ? '其他已发布版本' : value}</strong></label>
        </div>)}
        {choice === 'custom' && <label>文档版本<input value={custom} placeholder="v0.30.0" onChange={(event) => setCustom(event.target.value)} /></label>}
      </div>
      <footer><button type="submit" className="secondary-button" value="cancel">取消</button>
        <button type="submit" className="primary-button" value="choose" disabled={!validAscendVersion(version)}>用此版本查找方案</button></footer>
    </form>
  </dialog>
}

export function OfficialRequest({ onClose, onSubmit }: {
  onClose: () => void
  onSubmit: (model: string, topology: string) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [model, setModel] = useState('')
  const [topology, setTopology] = useState('')
  const validModel = /^[A-Za-z0-9][A-Za-z0-9._/+\-]{0,95}$/.test(model.trim())
  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
  }, [])
  return <dialog className="surface approval-dialog official-choice" ref={dialog} onClose={onClose} aria-labelledby="official-request-title">
    <form method="dialog" onSubmit={(event) => {
      const submitter = (event.nativeEvent as SubmitEvent).submitter
      if (submitter instanceof HTMLButtonElement && submitter.value === 'search' && validModel) onSubmit(model.trim(), topology.trim())
    }}>
      <h2 id="official-request-title">查询官方部署方案</h2>
      <div className="official-request-fields">
        <label>模型 ID<input value={model} onChange={(event) => setModel(event.target.value)} placeholder="DeepSeek-V4.1-Flash" /></label>
        <label>P/D 拓扑（可选）<input value={topology} onChange={(event) => setTopology(event.target.value)} placeholder="例如 2P1D" /></label>
      </div>
      <footer>
        <button type="submit" className="secondary-button" value="cancel">取消</button>
        <button type="submit" className="primary-button" value="search" disabled={!validModel}>选择文档版本</button>
      </footer>
    </form>
  </dialog>
}

export function OfficialChoice({ result, onClose, onSelect }: {
  result: Extract<LookupResult, { status: 'options' }>
  onClose: () => void
  onSelect: (option: OfficialOption) => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [section, setSection] = useState('')
  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) element.showModal()
  }, [])
  return <dialog className="surface approval-dialog official-choice" ref={dialog} onClose={onClose} aria-labelledby="official-choice-title">
    <form method="dialog" onSubmit={(event) => {
      const submitter = (event.nativeEvent as SubmitEvent).submitter
      if (submitter instanceof HTMLButtonElement && submitter.value === 'choose') {
        const option = result.options.find(({ id }) => id === section)
        if (option) onSelect(option)
      }
    }}>
      <h2 id="official-choice-title">选择官方部署方案</h2>
      <p>{result.model} · vLLM Ascend {result.version}</p>
      {!result.topologyMatched && <p>当前教程里未找到指定拓扑。下列为官方备选方案。</p>}
      <div className="official-options">
        {result.options.map((option) => <div className="official-option" key={option.id}>
          <label><input type="radio" name="section" value={option.id} checked={section === option.id} onChange={() => setSection(option.id)} />
            <span><strong>{option.title}</strong><small>{option.snippets} 段命令或配置</small></span>
          </label>
          <SourceLink title="原文" url={option.url} />
        </div>)}
      </div>
      <footer><button type="submit" className="secondary-button" value="cancel">取消</button>
        <button type="submit" className="primary-button" value="choose" disabled={!section}>查看脚本与配置</button></footer>
    </form>
  </dialog>
}
