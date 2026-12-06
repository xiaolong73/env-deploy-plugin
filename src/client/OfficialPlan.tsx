import { useEffect, useRef, useState } from 'react'
import { ArrowRight, ArrowUpRight, Clipboard, FileCode2 } from 'lucide-react'
import { DeploymentPreparation } from './DeploymentPreparation'
import type { DeploymentSnippet } from './deployment-preparation'
import type { ResourceCandidates } from './deployment-preparation'
import type { DeploymentPlanPreview } from './real-deployment-summary'
import type { Script } from './model'
import { copyText } from './ui'
import { officialDeploymentMode } from '../../dsh/shared/official-summary.js'

interface Source {
  title: string
  url: string
}

interface Snippet {
  kind: 'code'
  id?: string
  language: string
  text: string
}

interface Section extends Source {
  blocks: (Snippet | { kind: 'note'; text: string })[]
  references: Source[]
}

type PlanResult = {
  version: string
} & (
  | { status: 'not-found' }
  | { status: 'section-not-found'; url: string }
  | { status: 'selected'; url: string; selected: Source & { topology: string | null }; sections: Section[]; setup: Section[]; resources: ResourceCandidates }
)

async function fetchOfficialSection(model: string, version: string, section: string, signal: AbortSignal) {
  const query = new URLSearchParams({ model, version, section })
  const response = await fetch(`./official?${query}`, { signal })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? '暂时无法读取 vLLM Ascend 官方文档。请检查网络后重试。')
  return data as PlanResult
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
      return [{ ...block, title, id: block.id ?? `${section.url}:${index}`, url: section.url, reference }]
    })
  })
}

export function OfficialPlan({ model, section, version, onMode, onPreview }: {
  model: string; section: string; version: string; onMode?: (mode: string, source: string) => void
  onPreview: (plan: DeploymentPlanPreview, scripts: Script[]) => void
}) {
  const [result, setResult] = useState<PlanResult>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [preparation, setPreparation] = useState<'open' | 'closed'>('open')
  const configureButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const controller = new AbortController()
    fetchOfficialSection(model, version, section, controller.signal).then((value) => {
      if (!controller.signal.aborted) setResult(value)
    }).catch((failure: Error) => {
      if (!controller.signal.aborted) setError(failure.message)
    })
    return () => controller.abort()
  }, [model, version, section, attempt])

  useEffect(() => {
    if (result?.status === 'selected') onMode?.(officialDeploymentMode(result.selected), result.selected.url)
  }, [result, onMode])

  const snippets = result?.status === 'selected' ? deploymentSnippets([
    ...result.setup.filter(({ title }) => /docker|镜像/i.test(title)), ...result.sections,
  ]) : []
  const hardwareNotes = result?.status === 'selected' ? result.setup.filter(({ title }) => /硬件|前提条件|prerequisites/i.test(title)) : []
  return <section className="official-plan" aria-labelledby="official-title">
    <header className="tab-page-heading"><h2 id="official-title">从文档配置脚本</h2></header>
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
          }} candidates={result.resources} onPreview={onPreview}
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
  </section>
}
