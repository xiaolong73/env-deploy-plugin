window.__ModuleLoader__.load({
  id: 'dsh-plugin-model-deployment',
  factory(require) {
    const { createElement, useEffect, useRef, useSyncExternalStore } = require('react')
    const namespace = 'modelDeployment'
    const kind = 'model-deployment'
    const id = 'dsh-plugin-model-deployment'
    const labels = {
      zh: { title: '模型部署', description: '查看目标机器、脚本交付、部署拓扑、NPU 监控和日志' },
      en: { title: 'Model deployment', description: 'View target machines, script delivery, deployment topology, NPU metrics, and logs' },
    }

    function toolPayload(data, calls, toolName, metaKey) {
      const meta = data.meta?.[metaKey]
      if (meta) return meta
      const { message } = data
      if (calls.get(message.toolCallId)?.name !== toolName || message.content?.length !== 1
        || message.content[0].type !== 'text') return
      try {
        return JSON.parse(message.content[0].text)
      } catch {
        // Ignore incomplete or incompatible tool output.
      }
    }

    function latestDeployment(entries, calls, official = false) {
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (event?.type === 'tool/result' && !event.data.message.isError) {
          if (official) {
            const lookup = toolPayload(event.data, calls, 'lookup_ascend_deployment', 'modelDeploymentSection')
            const section = lookup?.section ?? (lookup?.status === 'selected' && lookup.selected?.id)
            if (section && lookup.model && lookup.version) {
              return { seq: event.seq, startedAt: event.time, model: lookup.model, version: lookup.version, section }
            }
          } else {
            const task = toolPayload(event.data, calls, 'mock_ascend_deployment', 'modelDeployment')
            if (task?.mode === 'mock' && task.jobId && task.model && Array.isArray(task.machines)
              && Array.isArray(task.evidence?.inspect) && task.times) {
              return { seq: event.seq, startedAt: event.time, task }
            }
          }
        }
        // Restore the workbench for historical sessions created by the retired demo model.
        const message = event?.type === 'assistant/message' && event.data.message
        if (message?.source?.provider !== 'model-deployment-demo') continue
        const text = message.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
        const match = text.match(/^已创建「([A-Za-z0-9][A-Za-z0-9._/+\-]{0,95})」的模拟部署任务。/)
        if (!official && match) return { seq: event.seq, model: match[1], startedAt: event.time }
        const section = text.match(/^已选定「([A-Za-z0-9][A-Za-z0-9._/+\-]{0,95})」的官方部署方案。\s+\[[^\n]+\]\(https:\/\/docs\.vllm\.ai\/projects\/ascend\/zh-cn\/(v\d+\.\d+\.\d+(?:rc\d+)?)\/tutorials\/models\/[\w.\-]+\.html#([\w.%\-]+)\)/)
        if (official && section) return { seq: event.seq, model: section[1], version: section[2], section: section[3], startedAt: event.time }
      }
    }

    function restorePlan(job, previous, entries, calls) {
      if (!job?.task?.evidence.save_plan || job.task.plan) return job
      const task = job.task
      let plan = previous?.task?.jobId === task.jobId ? previous.task.plan : undefined
      for (let index = entries.length - 1; !plan && index >= 0; index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError || event.seq > job.seq) continue
        const call = calls.get(event.data.message.toolCallId)
        if (call?.name !== 'mock_ascend_deployment') continue
        const result = toolPayload(event.data, calls, 'mock_ascend_deployment', 'modelDeployment')
        if (result?.jobId !== task.jobId || !result.evidence?.save_plan) continue
        try {
          const args = JSON.parse(call.arguments)
          if (args.action === 'save_plan' && args.jobId === task.jobId) plan = args.plan
        } catch {
          // Ignore malformed historical arguments.
        }
      }
      return plan ? { ...job, task: { ...task, plan } } : job
    }

    function latestOperations(entries, calls) {
      let machines
      let delivery
      let scripts
      let logView
      for (let index = entries.length - 1; index >= 0 && (!machines || !delivery || !scripts || !logView); index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const view = !logView && toolPayload(event.data, calls, 'watch_deployment_logs', 'modelDeploymentLogView')
        if (view?.taskId && view.viewKey && Array.isArray(view.sources)) logView = { seq: event.seq, view }
        const machineList = !machines && toolPayload(event.data, calls, 'record_ascend_machines', 'modelDeploymentMachines')
        if (!machines && machineList?.source === 'user' && machineList.machines?.length) {
          machines = { seq: event.seq, startedAt: event.time, items: machineList.machines }
        }
        const preview = !scripts && toolPayload(event.data, calls, 'record_ascend_scripts', 'modelDeploymentScripts')
        if (Array.isArray(preview?.files) && preview.files.length
          && preview.files.every((file) => typeof file?.path === 'string' && typeof file.body === 'string')) {
          scripts = { seq: event.seq, files: preview.files }
        }
        if (!delivery) {
          const record = toolPayload(event.data, calls, 'ascend_script_delivery', 'modelDeploymentDelivery')
          if (record?.mode === 'real' && record.deliveryId && record.target && record.files?.length
            && ['awaiting-transfer', 'verified', 'failed'].includes(record.status)) {
            delivery = { seq: event.seq, startedAt: event.time, record }
          }
        }
      }
      return { machines, delivery, scripts, logView }
    }

    function deliveryProgress(entries, delivery) {
      if (delivery?.record.status !== 'awaiting-transfer') return
      const requests = new Map()
      const decisions = new Map()
      const completed = new Set()
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (!event) continue
        if (event.seq <= delivery.seq || event.type === 'turn/end') return
        const { type, data } = event
        if (type === 'tool/result') completed.add(data.message.toolCallId)
        if (type === 'approval/decided') decisions.set(data.id, data.outcome)
        if (type === 'approval/asked' && data.toolName === 'ascend_script_delivery') requests.set(data.callId, data.id)
        if (type !== 'tool/call' || !requests.has(data.callId) || completed.has(data.callId)) continue
        try {
          const { action, deliveryId } = JSON.parse(data.arguments)
          if (action !== 'transfer' || deliveryId !== delivery.record.deliveryId) continue
          const outcome = decisions.get(requests.get(data.callId))
          return outcome === 'allowed-once' ? 'transferring' : outcome ? 'denied' : 'approving'
        } catch {
          // The request cannot be tied to a validated delivery record.
        }
      }
    }

    return {
      inject: ['locale', 'slots', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'uiSession'],
      apply(ctx) {
        const sessions = new Map()
        const listeners = new Set()
        const subscribe = (notify) => {
          listeners.add(notify)
          return () => listeners.delete(notify)
        }

        function Panel({ t, sessionId }) {
          const state = useSyncExternalStore(subscribe, () => sessions.get(sessionId))
          const { job, official, machines, delivery, scripts, progress, logView } = state ?? {}
          const frame = useRef(null)
          useEffect(() => {
            const origin = window.location.origin
            const send = () => {
              const target = frame.current?.contentWindow
              target?.postMessage({
                type: 'model-deployment:session',
                task: job?.task,
                logView: logView?.view,
                official,
                demo: job && !job.task ? { key: `${sessionId}/${job.seq}`, model: job.model, startedAt: job.startedAt } : undefined,
                machines: machines?.items,
                delivery: delivery?.record,
                scripts: scripts?.files,
                progress,
              }, origin)
            }
            const onReady = (event) => {
              if (event.origin === origin && event.source === frame.current?.contentWindow
                && event.data?.type === 'model-deployment:ready') send()
            }
            window.addEventListener('message', onReady)
            send()
            return () => window.removeEventListener('message', onReady)
          }, [sessionId, job, official, machines, delivery, scripts, progress, logView])

          return createElement('iframe', {
            key: sessionId,
            ref: frame,
            title: t('title'),
            src: './model-deployment/?embedded=1',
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

        ctx.effect(() => {
          const current = ctx.uiSession.adapter.current
          let watchedId
          let releaseSession = () => {}
          const selectSession = () => {
            const sessionId = current.getSnapshot().key
            if (watchedId === sessionId) return
            releaseSession()
            watchedId = sessionId
            if (!sessionId) return
            const reference = ctx.sessions.retain(sessionId, { source: 'sidebarView' })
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
              const latestJob = merge(latestDeployment(candidates, calls), previous.job)
              const job = restorePlan(latestJob, previous.job, entries, calls)
              const official = merge(latestDeployment(candidates, calls, true), previous.official)
              const machines = merge(operations.machines, previous.machines)
              const delivery = merge(operations.delivery, previous.delivery)
              const scripts = merge(operations.scripts, previous.scripts)
              const logView = merge(operations.logView, previous.logView)
              const progress = deliveryProgress(entries, delivery)
              if (logView === previous.logView && job === previous.job && official === previous.official && machines === previous.machines
                && delivery === previous.delivery && scripts === previous.scripts && progress === previous.progress) return
              if (job || official || machines || delivery || scripts || logView) sessions.set(sessionId, { job, official, machines, delivery, scripts, progress, logView })
              else sessions.delete(sessionId)
              for (const listener of listeners) listener()
            }
            const unsubscribe = events.subscribe(update)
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
