import { load } from 'cheerio'
import { ascendRoot, officialVersions, validAscendVersion } from '../../dsh/shared/ascend-versions.js'

const defaultVersion = officialVersions[0]
const articleSelector = 'article.md-content__inner, article.bd-article, div[role="main"].document'
const headings = 'h1, h2, h3, h4, h5, h6'
const cache = new Map()
const modelName = /^[A-Za-z0-9][A-Za-z0-9._/+\-]{0,95}$/

async function page(url, signal) {
  signal?.throwIfAborted()
  const cached = cache.get(url.href)
  if (cached && cached.expires > Date.now()) return cached.content
  const timeout = AbortSignal.timeout(15_000)
  const response = await fetch(url, {
    redirect: 'error',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: { accept: 'text/html' },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw Object.assign(new Error(`vLLM Ascend HTTP ${response.status}`), { status: response.status })
  }
  const content = load(await response.text())
  if (!content(articleSelector).find('h1').length) throw new Error('无法识别 vLLM Ascend 文档页面')
  if (cache.size >= 32) cache.delete(cache.keys().next().value)
  cache.set(url.href, { content, expires: Date.now() + 300_000 })
  return content
}

const clean = (text) => text.replace(/\s+/g, ' ').trim()
const normalize = (text) => text.toLowerCase().replace(/[^a-z0-9]/g, '')

function modelAliases(file, title) {
  const aliases = [file, title, ...(title.match(/[A-Za-z][A-Za-z\d.-]*(?:-[A-Za-z\d.-]+)+/g) ?? [])]
  const sizes = title.match(/[（(]([^（）()]+)[）)]/)?.[1]
  const dense = file.match(/^(.+)-Dense$/i)
  if (sizes && dense) aliases.push(...sizes.split('/').flatMap((entry) => {
    const size = entry.trim().match(/\d+(?:\.\d+)?B$/i)?.[0]
    return size ? [`${dense[1]}-${size}`] : []
  }))
  return new Set(aliases.map(normalize))
}

function tutorialEntries($, modelIndex) {
  const entries = new Map()
  for (const anchor of $('.md-nav__link[href], .toctree-l1 a.reference.internal[href], .toctree-l2 a.reference.internal[href]').toArray()) {
    const href = $(anchor).attr('href')
    const file = href?.match(/^(?:\.\/)?([A-Za-z0-9][A-Za-z0-9._-]+)\.html$/)?.[1]
    const title = clean($(anchor).text())
    if (!file || !title || file === 'index') continue
    entries.set(file, { title, url: new URL(href, modelIndex).href, aliases: modelAliases(file, title) })
  }
  if (!entries.size) throw new Error('vLLM Ascend 模型教程目录为空')
  return [...entries.values()]
}

function documentSections($, url) {
  const sections = []
  const article = $(articleSelector).first()
  article.find(headings).each((index, heading) => {
    const element = $(heading)
    const id = element.attr('id') ?? element.parent('section').attr('id')
    if (!id) return
    const title = clean(element.clone().children('.headerlink').remove().end().text())
    const level = Number(heading.tagName[1])
    const body = element.nextUntil(`${headings}, section`)
    const link = new URL(url)
    link.hash = id
    const noteSelector = 'p, ul, ol, .admonition'
    let snippetNumber = 0
    const blocks = body.find('pre').add(body.filter(`pre, ${noteSelector}`)).toArray().flatMap((node) => {
      const pre = $(node)
      if (!pre.is('pre')) {
        const text = clean(pre.text())
        return text ? [{ kind: 'note', text }] : []
      }
      if (pre.closest('.linenos').length) return []
      const wrapper = pre.closest('.highlight')
      // Pygments puts language-* on the highlight wrapper and may add a separate line-number column.
      const classNames = [wrapper.attr('class'), wrapper.parent().attr('class'), pre.attr('class')].join(' ')
      const language = classNames.match(/\b(?:language|highlight)-([\w+-]+)/)?.[1] ?? 'text'
      const code = pre.children('code')
      const text = (code.length ? code.text() : pre.text()).replace(/\r\n/g, '\n')
      return text.trim() ? [{ kind: 'code', id: `${id}:${++snippetNumber}`, language, text }] : []
    })
    const references = new Map()
    const weights = new Map()
    for (const anchor of body.find('a.reference, a[href]').toArray()) {
      const href = $(anchor).attr('href')
      const name = clean($(anchor).text())
      if (!href || !name) continue
      if (!URL.canParse(href, url)) continue
      const target = new URL(href, url)
      if (target.href.startsWith(ascendRoot) || target.href.startsWith('https://github.com/vllm-project/vllm-ascend/')) {
        references.set(target.href, { title: name, url: target.href })
      }
      const weightRepo = target.origin === 'https://huggingface.co' && /^\/[\w.-]+\/[\w.-]+\/?$/.test(target.pathname)
        || ['https://modelscope.cn', 'https://www.modelscope.cn'].includes(target.origin) && /^\/(?:models\/)?[\w.-]+\/[\w.-]+\/?$/.test(target.pathname)
      if (weightRepo && !target.username && !target.password) {
        const note = clean($(anchor).closest('p, li, td').text())
        weights.set(target.origin + target.pathname, { value: target.origin + target.pathname, url: link.href, note: note.slice(0, 220) })
      }
    }
    const imageNotes = body.find('p').add(body.filter('p')).text()
    sections.push({ index, level, title, url: link.href, blocks, references: [...references.values()], weights: [...weights.values()], imageNotes })
  })
  const ancestors = []
  for (const section of sections) {
    while (ancestors.length && ancestors.at(-1).level >= section.level) ancestors.pop()
    section.breadcrumbs = ancestors.map(({ title }) => title)
    ancestors.push(section)
  }
  return sections
}

function sectionTree(sections, root) {
  const end = sections.findIndex((entry) => entry.index > root.index && entry.level <= root.level)
  return sections.filter((entry, index) => entry.index >= root.index && (end < 0 || index < end))
}

const deploymentHeading = /\d+\s*p\s*\d+\s*d|部署|在线推理|deployment|online serving|online inference/i
const excludedHeading = /安装|排查|故障|验证|评估|生产建议|调优|扩展|离线推理|installation|troubleshoot|verification|benchmark|offline inference/i
const variantHeading = /^(?:[\d.]+\s*)?(?:A[235]|Ascend|DP\d+|Atlas)\b/i
const launchCommand = /\bvllm\s+serve\b|\b(?:vllm\.entrypoints|run_vllm|launch_vllm)\b/i
const topology = (text) => text.match(/\b(\d+)\s*p\s*(\d+)\s*d\b/i)?.slice(1).map(Number).join(':')

function deploymentSections(sections, preferredTopology) {
  const includesLaunch = ({ blocks }) => blocks.some(({ kind, text }) => kind === 'code' && launchCommand.test(text))
  const hasLaunch = (section) => sectionTree(sections, section).some(includesLaunch)
  const eligible = sections.filter(({ level, title }) => level > 1 && deploymentHeading.test(title) && !excludedHeading.test(title))
    .filter(hasLaunch)
  const specific = eligible.filter((section) => !eligible.some((entry) =>
    entry.level === section.level + 1 && sectionTree(sections, section).includes(entry)))
  const split = specific.flatMap((section) => {
    const children = sectionTree(sections, section).filter((entry) => entry.level === section.level + 1 && variantHeading.test(entry.title) && hasLaunch(entry))
    return children.length > 1 ? children : [section]
  })
  const fallback = sections.filter((section) => !excludedHeading.test(section.title) && includesLaunch(section))
  const candidates = (split.length ? split : fallback).map((section) => {
    const group = section.breadcrumbs.slice(1).find((title) => topology(title))
    const stripNumber = (title) => title.replace(/^\d+(?:\.\d+)*\s+/, '')
    const title = group && !topology(section.title) ? `${stripNumber(group)} · ${stripNumber(section.title)}` : stripNumber(section.title)
    const snippets = sectionTree(sections, section).flatMap((entry) => entry.blocks).filter(({ kind }) => kind === 'code').length
    return { id: section.url.split('#').at(-1), title, url: section.url, snippets, topology: topology(title) ?? null }
  })
  const options = candidates.map((option) => candidates.some((other) => other !== option && other.title === option.title)
    ? { ...option, title: sections.find((entry) => entry.url === option.url).title }
    : option)
  const requested = topology(preferredTopology ?? '')
  const matched = requested ? options.filter((option) => option.topology === requested) : options
  return { options: matched.length ? matched : options, topologyMatched: !requested || matched.length > 0 }
}

function deploymentResources(model, match, selected, setup, sections) {
  const images = new Map()
  for (const section of [...selected, ...setup]) {
    for (const text of [...section.blocks.map((block) => block.text), section.imageNotes]) {
      for (const [value] of text.matchAll(/\b(?:[a-z\d.-]+(?::\d+)?\/)+(?:vllm-ascend)(?::[a-z\d][\w.-]*|@sha256:[a-f\d]{64})/gi)) {
        if (!images.has(value)) images.set(value, { value, url: section.url })
      }
    }
  }
  const weights = new Map()
  const requested = normalize(model.split('/').at(-1))
  const useFamily = requested === normalize(new URL(match.url).pathname.split('/').at(-1).replace(/\.html$/, ''))
  const weightSections = sections.filter(({ title }) => /模型权重|checkpoint|model weight/i.test(title))
  for (const section of [...selected, ...weightSections]) {
    for (const candidate of section.weights) {
      const repo = normalize(new URL(candidate.value).pathname.split('/').filter(Boolean).at(-1))
      if ((useFamily || repo.startsWith(requested)) && !weights.has(candidate.value)) weights.set(candidate.value, candidate)
    }
  }
  return { images: [...images.values()], weights: [...weights.values()] }
}

function validateIdentity(model, version) {
  if (typeof model !== 'string' || !modelName.test(model)) throw new Error('请输入有效的模型名称')
  if (typeof version !== 'string' || !validAscendVersion(version)) throw new Error('请输入明确的文档版本，例如 v0.30.0')
}

function matchTutorial(model, version, modelIndex, catalog) {
  const key = normalize(model.split('/').at(-1))
  const matching = catalog.filter((entry) => entry.aliases.has(key))
  const match = matching.length === 1 ? matching[0] : undefined
  if (!match) {
    const suggestions = (matching.length ? matching : catalog.filter((entry) => [...entry.aliases].some((alias) =>
      alias.startsWith(key) || (alias.length >= 6 && key.startsWith(alias))))).slice(0, 6).map(({ title, url }) => ({ title, url }))
    return { model, version, index: modelIndex.href, status: 'not-found', suggestions }
  }
  return { model, version, status: 'resolved', title: match.title, url: match.url }
}

function parseHtml(html) {
  const $ = load(html)
  if (!$(articleSelector).find('h1').length) throw new Error('无法识别 vLLM Ascend 文档页面')
  return $
}

export function resolveTutorialHtml(model, version, html) {
  validateIdentity(model, version)
  const index = new URL(`${version}/tutorials/models/index.html`, ascendRoot)
  return matchTutorial(model, version, index, tutorialEntries(parseHtml(html), index))
}

export function parseTutorialHtml(model, { version, url, html, section, preferredTopology }) {
  validateIdentity(model, version)
  const source = tutorialUrl(version, url)
  const $ = parseHtml(html)
  const title = clean($(articleSelector).first().find('h1').first().clone().children('.headerlink').remove().end().text())
  const file = source.pathname.split('/').at(-1).slice(0, -5)
  // A versioned URL alone does not identify the returned page (wrong page, login, etc.).
  const requested = normalize(model.split('/').at(-1))
  const titleAliases = modelAliases('', title)
  const fileMatches = modelAliases(file, title).has(requested)
  const fileInTitle = normalize(title).includes(normalize(file.replace(/-Dense$/i, '')))
  if (!title || !(titleAliases.has(requested) || (fileMatches && fileInTitle))) {
    throw new Error('教程标题与目标模型不一致，请核对官方 URL、文档版本和模型。')
  }
  return inspectTutorial(model, version, { title, url: source.href }, $, { section, preferredTopology })
}

function tutorialUrl(version, raw) {
  const url = new URL(raw)
  const models = new URL(`${version}/tutorials/models/`, ascendRoot)
  const file = url.pathname.slice(models.pathname.length)
  if (url.origin !== models.origin || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(models.pathname) || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/.test(file) || file === 'index.html') {
    throw new Error('教程 URL 必须是所选版本的 vLLM Ascend 中文官网模型页。')
  }
  return url
}

export async function lookupDeployment(model, { version = defaultVersion, section, preferredTopology, signal } = {}) {
  validateIdentity(model, version)
  const modelIndex = new URL(`${version}/tutorials/models/index.html`, ascendRoot)
  const match = matchTutorial(model, version, modelIndex, tutorialEntries(await page(modelIndex, signal), modelIndex))
  if (match.status !== 'resolved') return match
  return inspectTutorial(model, version, match, await page(new URL(match.url), signal), { section, preferredTopology })
}

function inspectTutorial(model, version, match, $, { section, preferredTopology }) {
  const sections = documentSections($, match.url)
  const { options, topologyMatched } = deploymentSections(sections, preferredTopology)
  const base = { model, version, title: match.title, url: match.url }
  if (!section) return { ...base, status: 'options', options: options.slice(0, 8), topologyMatched }

  const selected = deploymentSections(sections).options.find((option) => option.id === section)
  if (!selected) return { ...base, status: 'section-not-found' }
  const root = sections.find((entry) => entry.url === selected.url)
  const selectedSections = sectionTree(sections, root)
  const setup = sections.filter((entry) => /前提条件|模型权重|Docker\s*(?:镜像|拉取|运行)|prerequisites/i.test(entry.title))
  const inheritedNotes = sections.filter((entry) => root.breadcrumbs.includes(entry.title) && entry.blocks.length && entry.level > 1)
  const context = ({ title, url, references, blocks }) => ({ title, url, references, blocks })
  return {
    ...base, status: 'selected', selected,
    sections: selectedSections.map(context),
    setup: [...new Set([...setup, ...inheritedNotes])].filter((entry) => !selectedSections.includes(entry)).map(context),
    resources: deploymentResources(model, match, selectedSections, setup, sections),
  }
}

export async function officialResponse(request) {
  const params = new URL(request.url).searchParams
  const model = params.get('model') ?? ''
  const version = params.get('version') ?? defaultVersion
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
  if (!modelName.test(model)) return Response.json({ error: '请输入有效的模型名称' }, { status: 400 })
  if (!validAscendVersion(version)) return Response.json({ error: '请输入明确的文档版本，例如 v0.30.0' }, { status: 400 })
  try {
    const result = await lookupDeployment(model, {
      version, section: params.get('section') || undefined,
      preferredTopology: params.get('topology') || undefined,
      signal: request.signal,
    })
    return Response.json(result, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    if (error?.status === 404) return Response.json({ error: `官方站点未找到 ${version} 中文文档或该模型教程。` }, { status: 404 })
    return Response.json({ error: '暂时无法读取 vLLM Ascend 官方文档，请检查网络后重试。' }, { status: 502 })
  }
}
