window.__ModuleLoader__.load({
  id: 'dsh-plugin-model-deployment',
  factory(require) {
    const { createElement, useEffect, useRef, useState, useSyncExternalStore } = require('react')
    const namespace = 'modelDeployment'
    const kind = 'model-deployment'
    const id = 'dsh-plugin-model-deployment'
    const labels = {
      zh: { title: '模型部署', description: '查看目标机器、脚本交付、部署拓扑、NPU 监控和日志' },
      en: { title: 'Model deployment', description: 'View target machines, script delivery, deployment topology, NPU metrics, and logs' },
    }
    const loginTool = 'connect_ascend_ssh_password'

    function submitSshLogin(token, body, signal) {
      return fetch(new URL('model-deployment/ssh-login', document.baseURI), {
        method: 'POST', redirect: 'error', cache: 'no-store', signal,
        headers: { 'content-type': 'application/json', 'x-model-deployment-ssh-token': token },
        body: JSON.stringify(body),
      })
    }

    async function sshLoginError(response, fallback) {
      const data = await response.json().catch(() => null)
      if (typeof data?.error === 'string') return data.error
      if (response.status === 401) return 'DSH 登录已失效，请重新登录后重试。'
      if (response.status === 403) return '当前 DSH 页面无权提交这次 SSH 登录。'
      if (response.status === 410) return '这次 SSH 登录请求已结束或过期。'
      return fallback
    }

    function SshPasswordCard({ request }) {
      const [status, setStatus] = useState('checking')
      const [error, setError] = useState('')
      const [result, setResult] = useState()
      const [checkAttempt, setCheckAttempt] = useState(0)
      useEffect(() => {
        if (request.expiresAt <= Date.now()) {
          setStatus('expired')
          return
        }
        const controller = new AbortController()
        void submitSshLogin(request.token, { check: true }, controller.signal).then(async (response) => {
          if (!response.ok) {
            const message = await sshLoginError(response, '无法打开 SSH 登录。')
            if (controller.signal.aborted) return
            setStatus(response.status === 410 ? 'expired' : 'unavailable')
            setError(message)
            return
          }
          const data = await response.json()
          if (!controller.signal.aborted) {
            if (data.status === 'expired') setStatus('expired')
            else if (data.status === 'awaiting-credentials') setStatus('waiting')
            else {
              setStatus('unavailable')
              setError(data.error ?? '无法打开 SSH 登录。')
            }
          }
        }).catch(() => {
          if (!controller.signal.aborted) {
            setStatus('unavailable')
            setError('无法打开 SSH 登录。')
          }
        })
        return () => controller.abort()
      }, [request.token, request.expiresAt, checkAttempt])

      async function submit(form, cancel = false) {
        if (status !== 'waiting') return
        const fields = cancel ? null : new FormData(form)
        if (!cancel) form.elements.namedItem('password').value = ''
        setStatus('connecting')
        setError('')
        try {
          const body = cancel ? { cancel: true } : {
            username: fields.get('username') ?? request.username,
            password: fields.get('password'),
          }
          const response = await submitSshLogin(request.token, body, AbortSignal.timeout(30000))
          if (!response.ok) {
            setError(await sshLoginError(response, 'SSH 登录失败。'))
            setStatus(response.status === 410 ? 'expired' :
              [401, 403].includes(response.status) ? 'unavailable' : 'waiting')
            return
          }
          const result = await response.json()
          setResult(result)
          setStatus(result.status)
        } catch {
          setError('未收到 SSH 登录结果。')
          setStatus('checking')
          setCheckAttempt((attempt) => attempt + 1)
        }
      }

      const box = { display: 'grid', gap: 8, padding: 12, margin: '6px 0', border: '1px solid color-mix(in srgb, currentColor 25%, transparent)', borderRadius: 8 }
      const field = { display: 'grid', gap: 4 }
      const heading = status === 'ready' ? 'SSH 已连接' : status === 'partial' ? '部分机器已连接'
        : status === 'failed' ? 'SSH 登录失败' : status === 'cancelled' ? 'SSH 登录已取消'
          : status === 'expired' ? 'SSH 登录请求已结束'
            : status === 'unavailable' ? '暂时无法打开密码卡片' : 'SSH 密码登录'
      const active = status === 'waiting' || status === 'connecting'
      return createElement('section', { style: box, 'aria-label': heading },
        createElement('strong', null, heading),
        active && createElement('div', null, request.hosts.map(({ hostname, port }) => `${hostname}:${port}`).join('、')),
        status === 'checking' && createElement('span', { role: 'status' }, '正在检查登录请求…'),
        active && createElement('form', { method: 'post', autoComplete: 'off', onSubmit: (event) => {
          event.preventDefault()
          void submit(event.currentTarget)
        }, style: { display: 'grid', gap: 8 } },
          request.username ? createElement('span', null, `账号 ${request.username}`)
            : createElement('label', { style: field }, 'SSH 账号', createElement('input', {
              name: 'username', type: 'text', autoComplete: 'off', required: true, maxLength: 64,
              pattern: '[a-zA-Z0-9_][a-zA-Z0-9_.\\-]*', spellCheck: false, disabled: status === 'connecting',
            })),
          createElement('label', { style: field }, 'SSH 密码', createElement('input', {
            name: 'password', type: 'password', autoComplete: 'new-password', required: true, maxLength: 1024, disabled: status === 'connecting',
          })),
          createElement('div', { style: { display: 'flex', gap: 8 } },
            createElement('button', { type: 'submit', disabled: status === 'connecting' }, status === 'connecting' ? '连接中…' : '连接'),
            createElement('button', { type: 'button', disabled: status === 'connecting', onClick: (event) =>
              void submit(event.currentTarget.form, true) }, '取消'))),
        error && createElement('span', { role: 'alert' }, error),
        status === 'unavailable' && createElement('button', { type: 'button', onClick: () => {
          setError('')
          setStatus('checking')
          setCheckAttempt((attempt) => attempt + 1)
        } }, '重试'),
        result?.failed?.length > 0 && createElement('ul', null, result.failed.map(({ hostname, port, error }) =>
          createElement('li', { key: `${hostname}:${port}` }, `${hostname}:${port} · ${error}`))),
      )
    }

    function SshLoginToolView({ phase, block }) {
      if (phase !== 'result') {
        let label = '正在检查 SSH 连接…'
        if (phase === 'start') {
          try {
            if (JSON.parse(block.argsRaw)?.action === 'wait') label = '等待填写 SSH 登录卡片…'
          } catch {
            // The call may not have parseable arguments.
          }
        }
        return createElement('div', { role: 'status' }, label)
      }
      const result = block.meta?.modelDeploymentSshLogin
      if (result?.status === 'awaiting-credentials' && result.token) {
        return createElement(SshPasswordCard, { key: result.requestId, request: result })
      }
      const status = result?.status
      const label = status === 'ready' ? 'SSH 连接已就绪' : status === 'partial' ? '部分 SSH 连接已就绪'
        : status === 'failed' || block?.isError ? 'SSH 登录失败'
          : status === 'expired' || status === 'cancelled' ? 'SSH 登录请求已结束' : '未收到 SSH 登录状态'
      return createElement('div', { role: 'status' }, label,
        result?.failed?.length > 0 && createElement('ul', null, result.failed.map(({ hostname, port, error }) =>
          createElement('li', { key: `${hostname}:${port}` }, `${port === undefined ? hostname : `${hostname}:${port}`} · ${error}`))),
      )
    }

    function toolPayload(data, calls, toolName, metaKey) {
      const meta = data.meta?.[metaKey]
      if (meta) return meta
      const { message } = data
      if ((message.toolName ?? calls.get(message.toolCallId)?.name) !== toolName || message.content?.length !== 1
        || message.content[0].type !== 'text') return
      try {
        return JSON.parse(message.content[0].text)
      } catch {
        // Ignore incomplete or incompatible tool output.
      }
    }

    function latestOfficialSelection(entries, calls) {
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const lookup = toolPayload(event.data, calls, 'lookup_ascend_deployment', 'modelDeploymentSection')
        const section = lookup?.section ?? (lookup?.status === 'selected' && lookup.selected?.id)
        if (section && lookup.model && lookup.version) {
          return { seq: event.seq, model: lookup.model, version: lookup.version, section,
            framework: lookup.framework, deploymentMode: lookup.deploymentMode, source: lookup.source ?? lookup.selected?.url }
        }
      }
    }

    function latestRealTask(entries, calls, previous) {
      let latest = previous
      for (const { event } of entries) {
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const task = toolPayload(event.data, calls, 'record_ascend_deployment_task', 'modelDeploymentRealTask')
        if (!task?.id || !task.model || !task.createdAt || !Number.isInteger(task.revision)) continue
        // Updating an old task must not replace a newer task in the same session.
        if (latest?.task.id === task.id) {
          const seq = Math.min(event.seq, latest.seq)
          const newest = task.revision > latest.task.revision ? task : latest.task
          if (seq !== latest.seq || newest !== latest.task) latest = { seq, task: newest }
        } else if (!latest || task.createdAt > latest.task.createdAt
          || (task.createdAt === latest.task.createdAt && event.seq > latest.seq)) {
          latest = { seq: event.seq, task }
        }
      }
      return latest
    }

    function scriptPreviews(entries, calls, previous, replacing, oldestSeq) {
      let batches = previous
      if (replacing && previous) {
        const retained = new Map([...previous].filter(([seq]) => seq < oldestSeq))
        if (retained.size !== previous.size) batches = retained
      }
      for (const { event } of entries) {
        if (event?.type !== 'tool/result' || event.data.message.isError || batches?.has(event.seq)) continue
        const preview = toolPayload(event.data, calls, 'record_ascend_scripts', 'modelDeploymentScripts')
        const call = calls.get(event.data.message.toolCallId)
        let files = preview?.files
        // Historical tool results can have only the manifest, with the body in the successful call.
        if (Array.isArray(files) && files.some((file) => typeof file?.body !== 'string') && call?.name === 'record_ascend_scripts') {
          try { files = JSON.parse(call.arguments).files } catch { continue }
        }
        if (!Array.isArray(files) || !files.length
          || !files.every((file) => typeof file?.path === 'string' && typeof file.body === 'string')) continue
        if (batches === previous) batches = new Map(previous)
        batches.set(event.seq, files)
      }
      return batches?.size ? batches : undefined
    }

    function scriptFiles(batches) {
      if (!batches) return
      const scripts = new Map()
      for (const [seq, files] of [...batches].sort(([left], [right]) => left - right)) {
        for (const { path, body } of files) {
          if (!scripts.has(path)) scripts.set(path, { path, versions: [] })
          const { versions } = scripts.get(path)
          if (versions[0]?.body !== body) versions.unshift({ id: String(seq), body })
        }
      }
      return [...scripts.values()]
    }

    function latestModelRegistration(entries, calls) {
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const input = toolPayload(event.data, calls, 'record_ascend_model', 'modelDeploymentModel')
        if (typeof input?.model === 'string' && input.model.trim()) return { seq: event.seq, model: input.model }
      }
    }

    function latestPreview(entries, calls) {
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const preview = toolPayload(event.data, calls, 'record_ascend_deployment_plan', 'modelDeploymentPreview')
        if (preview?.model && preview.version && preview.section && Array.isArray(preview.plan?.nodes)) {
          const { plan, ...selection } = preview
          return { seq: event.seq, ...selection, plan }
        }
      }
    }

    function sameSelection(left, right) {
      return left.model === right.model && left.version === right.version && left.section === right.section
    }

    function latestOperations(entries, calls) {
      let machines
      let delivery
      let batchDelivery
      let probe
      let logView
      let runView
      let sshLogin
      for (let index = entries.length - 1; index >= 0 && (!machines || !delivery || !batchDelivery || !probe || !logView || !runView || !sshLogin); index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const run = event.data.meta?.modelDeploymentRunView
        const login = event.data.meta?.modelDeploymentSshLogin
        if (!sshLogin && login?.machines?.length) sshLogin = { seq: event.seq }
        if (!runView && typeof run?.viewId === 'string') runView = { seq: event.seq, viewId: run.viewId }
        const view = !logView && toolPayload(event.data, calls, 'watch_deployment_logs', 'modelDeploymentLogView')
        if (view?.taskId && view.viewKey && Array.isArray(view.sources)) logView = { seq: event.seq, view }
        const machineList = !machines && toolPayload(event.data, calls, 'record_ascend_machines', 'modelDeploymentMachines')
        if (!machines && machineList?.source === 'user' && machineList.machines?.length) {
          machines = { seq: event.seq, startedAt: event.time, items: machineList.machines }
        }
        const detected = !probe && toolPayload(event.data, calls, 'probe_ascend_machines', 'modelDeploymentProbe')
        if (detected?.mode === 'probe' && Array.isArray(detected.machines)
          && detected.machines.every((machine) => typeof machine?.target === 'string')) {
          probe = { seq: event.seq, items: detected.machines }
        }
        if (!delivery || !batchDelivery) {
          const record = toolPayload(event.data, calls, 'ascend_script_delivery', 'modelDeploymentDelivery')
          if (record?.mode === 'real' && record.deliveryId) {
            if (!batchDelivery && record.action === 'batch_upload' && Array.isArray(record.targets)) batchDelivery = { seq: event.seq, record }
            else if (!delivery && record.target && record.files?.length
              && ['awaiting-transfer', 'uploaded', 'verified', 'failed', 'cancelled'].includes(record.status)) {
              delivery = { seq: event.seq, startedAt: event.time, record }
            }
          }
        }
      }
      return { machines, delivery, batchDelivery, probe, logView, runView, sshLogin }
    }

    function deliveryProgress(entries, delivery, taskScoped = false) {
      const requests = new Map()
      const decisions = new Map()
      const completed = new Set()
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (!event) continue
        if (event.seq <= (delivery?.seq ?? -1) || event.type === 'turn/end') return
        const { type, data } = event
        if (type === 'tool/result') completed.add(data.message.toolCallId)
        if (type === 'approval/decided') decisions.set(data.id, data.outcome)
        if (type === 'approval/asked' && data.toolName === 'ascend_script_delivery') requests.set(data.callId, data.id)
        if (type !== 'tool/call' || !requests.has(data.callId) || completed.has(data.callId)) continue
        try {
          const { action, deliveryId, taskId, planVersion } = JSON.parse(data.arguments)
          const legacyTransfer = action === 'transfer' && delivery?.record.status === 'awaiting-transfer'
            && deliveryId === delivery.record.deliveryId
          if (action !== 'upload' && action !== 'batch_upload' && !legacyTransfer) continue
          if (taskScoped && (!taskId || !Number.isInteger(planVersion))) continue
          const outcome = decisions.get(requests.get(data.callId))
          const status = outcome === 'allowed-once' ? 'transferring' : outcome ? 'denied' : 'approving'
          return taskScoped ? [taskId, planVersion, status].join(':') : status
        } catch {
          // The request cannot be tied to a validated delivery record.
        }
      }
    }

    function pendingPlanApproval(entries, calls) {
      const answered = new Set()
      const completed = new Set()
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (!event) continue
        const { type, data } = event
        if (type === 'turn/end') return
        if (type === 'tool/result') completed.add(data.message.toolCallId)
        if (type === 'approval/decided') answered.add(data.id)
        if (type !== 'approval/asked' || data.toolName !== 'record_ascend_deployment_task'
          || answered.has(data.id) || completed.has(data.callId)) continue
        try {
          const args = JSON.parse(calls.get(data.callId)?.arguments)
          if (args.action === 'request_approval') return `${args.taskId}:${args.planVersion}`
        } catch { /* no verified task binding */ }
      }
    }

    return {
      inject: ['locale', 'slots', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'uiSession'],
      apply(ctx) {
        const sessions = new Map()
        const current = ctx.uiSession.adapter.current
        const currentSessionId = () => current.getSnapshot().key
        const subscribeCurrent = (notify) => current.subscribe(notify)
        const listeners = new Set()
        const subscribe = (notify) => {
          listeners.add(notify)
          return () => listeners.delete(notify)
        }

        function Panel({ t }) {
          // The sidebar body slot injects tabInfo, not a top-level sessionId.
          const sessionId = useSyncExternalStore(subscribeCurrent, currentSessionId)
          const state = useSyncExternalStore(subscribe, () => sessions.get(sessionId))
          const { official: latestOfficial, real: latestReal, preview, registration, machines, probe, delivery, batchDelivery, scripts, progress, logView, runView, sshLogin, planApproval, taskDelivery, hasMore } = state ?? {}
          const realContext = latestReal && { seq: latestReal.seq, model: latestReal.task.model }
          const context = [realContext, preview, latestOfficial, registration]
            .filter((item) => item?.model).sort((left, right) => right.seq - left.seq)[0]
          const model = latestReal?.task.status === 'running' ? latestReal.task.model : context?.model
          const selected = latestOfficial?.model === model ? latestOfficial : undefined
          const real = latestReal && latestReal.task.model === model && (latestReal.task.status === 'running' || !selected ||
            selected.seq < latestReal.seq || sameSelection(selected, latestReal.task)) ? latestReal : undefined
          const draft = preview && preview.model === model && (!selected || sameSelection(preview, selected) || preview.seq > selected.seq)
            && (!real || sameSelection(preview, real.task)) ? preview : undefined
          const official = real?.task ?? (draft && (!selected || !sameSelection(draft, selected))
            ? { model: draft.model, version: draft.version, section: draft.section } : selected)
          const frame = useRef(null)
          const sendSession = useRef(undefined)
          // 版本戳：插件重新构建后 iframe 地址变化，浏览器会加载新产物。
          const [build, setBuild] = useState('')
          const [ready, setReady] = useState(false)
          useEffect(() => {
            let cancelled = false
            // 取不到构建号也要放行，避免版本接口异常时整块空白。
            const timer = setTimeout(() => { if (!cancelled) setReady(true) }, 2000)
            fetch(new URL('model-deployment/version', document.baseURI))
              .then((response) => response.ok ? response.json() : null)
              .then((data) => { if (!cancelled && data && data.build) setBuild(data.build) })
              .catch(() => {})
              .finally(() => { clearTimeout(timer); if (!cancelled) setReady(true) })
            return () => { cancelled = true; clearTimeout(timer) }
          }, [])
          useEffect(() => {
            const origin = window.location.origin
            const send = () => {
              const target = frame.current?.contentWindow
              target?.postMessage({
                type: 'model-deployment:session',
                sessionConnected: Boolean(sessionId),
                realTask: real?.task,
                planPreview: !real?.task.plan && draft ? { seq: draft.seq, plan: draft.plan } : undefined,
                planApprovalActive: Boolean(real && planApproval === `${real.task.id}:${real.task.planVersion}`),
                planDeliveryProgress: real && taskDelivery?.startsWith([real.task.id, real.task.planVersion, ''].join(':')) ? taskDelivery.split(':').at(-1) : undefined,
                batchDelivery: batchDelivery?.record,
                logView: logView?.view,
                runView: runView?.viewId,
                official, model,
                machines: machines?.items,
                sshConnectionRevision: sshLogin?.seq,
                probe: probe?.items,
                delivery: delivery?.record,
                scripts,
                olderScripts: hasMore && typeof activeSession?.loadOlder === 'function',
                progress,
              }, origin)
            }
            const onReady = (event) => {
              if (event.origin !== origin || event.source !== frame.current?.contentWindow) return
              if (event.data?.type === 'model-deployment:ready') send()
              if (event.data?.type === 'model-deployment:older-scripts' && sessionId && currentSessionId() === sessionId) {
                const target = frame.current?.contentWindow
                const done = (error) => target?.postMessage({ type: 'model-deployment:older-scripts-result', error }, origin)
                const session = activeSession
                if (typeof session?.loadOlder !== 'function') return done('当前会话无法读取更早的历史。')
                const before = sessions.get(sessionId)?.oldestSeq
                void session.loadOlder().then(() => {
                  const next = sessions.get(sessionId)
                  done(next?.hasMore && next.oldestSeq === before ? '未能加载更早的历史，请重试。' : undefined)
                }, () => done('未能加载更早的历史，请重试。'))
              }
            }
            sendSession.current = send
            window.addEventListener('message', onReady)
            send()
            return () => {
              sendSession.current = undefined
              window.removeEventListener('message', onReady)
            }
          }, [sessionId, official, real, draft, model, machines, probe, delivery, batchDelivery, scripts, progress, logView, runView, sshLogin, planApproval, taskDelivery, hasMore])

          if (!ready) {
            return createElement('div', { style: { padding: '14px', fontSize: '12px', opacity: 0.65 } }, '正在加载部署工作台…')
          }
          return createElement('iframe', {
            key: `${sessionId}:${build}`,
            ref: frame,
            onLoad: () => sendSession.current?.(),
            title: t('title'),
            src: `./model-deployment/?embedded=1${build ? `&v=${build}` : ''}`,
            style: { display: 'block', width: '100%', height: '100%', minHeight: 0, flex: '1 1 0', border: 0, background: '#fff' },
          })
        }

        ctx.effect(() => ctx.locale.register(namespace, labels))
        const t = ctx.locale.bind(namespace)
        const title = () => t('title')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id,
          kind,
          title,
          keepMounted: true,
          guide: [{ id: kind, order: 45, title, description: () => t('description') }],
        }))
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: id,
          locale: namespace,
        }, Panel)))
        ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview', key: loginTool, locale: namespace,
        }, SshLoginToolView)))

        let activeSession
        ctx.effect(() => {
          let watchedId
          let releaseSession = () => {}
          const selectSession = () => {
            const sessionId = current.getSnapshot().key
            if (watchedId === sessionId) return
            releaseSession()
            activeSession = undefined
            watchedId = sessionId
            if (!sessionId) return
            const reference = ctx.sessions.retain(sessionId, { source: 'sidebarView' })
            activeSession = reference.binding.session
            const events = reference.binding.eventSource
            const update = (initial = false) => {
              const { entries, change, hasMore } = events.getSnapshot()
              const replacing = initial || !change || change.kind === 'replace'
              const candidates = replacing ? entries
                : change.kind === 'append' ? change.entries
                : change.kind === 'settle-assistant' && change.entry ? [change.entry] : entries
              const calls = new Map()
              for (const { event } of entries) {
                if (event?.type === 'tool/call') calls.set(event.data.callId, event.data)
              }
              const previous = sessions.get(sessionId) ?? {}
              function merge(candidate, before) {
                if (candidate) return replacing || (before?.seq ?? -1) < candidate.seq ? candidate : before
                // A paginated window can omit the event that created the cached task.
                if (!replacing || !before || (hasMore && !entries.some(({ event }) => event && event.seq <= before.seq))) return before
              }
              const operations = latestOperations(candidates, calls)
              const real = latestRealTask(candidates, calls, replacing ? merge(undefined, previous.real) : previous.real)
              const preview = merge(latestPreview(candidates, calls), previous.preview)
              const official = merge(latestOfficialSelection(candidates, calls), previous.official)
              const registration = merge(latestModelRegistration(candidates, calls), previous.registration)
              const machines = merge(operations.machines, previous.machines)
              const probe = merge(operations.probe, previous.probe)
              const delivery = merge(operations.delivery, previous.delivery)
              const batchDelivery = merge(operations.batchDelivery, previous.batchDelivery)
              const planApproval = pendingPlanApproval(entries, calls)
              const oldestSeq = entries.find(({ event }) => event)?.event.seq
              const batches = scriptPreviews(candidates, calls, previous.batches, replacing, hasMore ? oldestSeq ?? Infinity : -Infinity)
              const scripts = batches === previous.batches ? previous.scripts : scriptFiles(batches)
              const logView = merge(operations.logView, previous.logView)
              const runView = merge(operations.runView, previous.runView)
              const sshLogin = merge(operations.sshLogin, previous.sshLogin)
              const progress = deliveryProgress(entries, delivery)
              const taskDelivery = deliveryProgress(entries, undefined, true)
              if (hasMore === previous.hasMore && oldestSeq === previous.oldestSeq && probe === previous.probe && taskDelivery === previous.taskDelivery && planApproval === previous.planApproval && batchDelivery === previous.batchDelivery && real === previous.real && runView === previous.runView && sshLogin === previous.sshLogin && logView === previous.logView && official === previous.official && machines === previous.machines
                && preview === previous.preview && registration === previous.registration && delivery === previous.delivery && scripts === previous.scripts && progress === previous.progress) return
              if (hasMore || official || real || preview || registration || machines || probe || delivery || batchDelivery || scripts || logView || runView || sshLogin || progress || planApproval || taskDelivery) sessions.set(sessionId, { official, real, preview, registration, machines, probe, delivery, batchDelivery, scripts, batches, progress, logView, runView, sshLogin, planApproval, taskDelivery, hasMore, oldestSeq })
              else sessions.delete(sessionId)
              for (const listener of listeners) listener()
            }
            const unsubscribe = events.subscribe(() => update())
            releaseSession = () => { unsubscribe(); reference.release() }
            update(true)
          }
          const unsubscribe = current.subscribe(selectSession)
          selectSession()
          return () => { unsubscribe(); releaseSession(); watchedId = undefined }
        })
      },
    }
  },
})
