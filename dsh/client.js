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

    function latestDeployment(entries) {
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (event?.type === 'tool/result' && !event.data.message.isError) {
          const task = event.data.meta?.modelDeployment
          if (task?.mode === 'mock' && task.jobId && task.model) {
            return { seq: event.seq, startedAt: event.time, task }
          }
        }
        const message = event?.type === 'assistant/message' && event.data.message
        if (message?.source?.provider !== 'model-deployment-demo') continue
        const text = message.content.filter((part) => part.type === 'text').map((part) => part.text).join('')
        const match = text.match(/^已创建「([A-Za-z0-9][A-Za-z0-9._/+\-]{0,95})」的模拟部署任务。/)
        if (match) return { seq: event.seq, model: match[1], startedAt: event.time }
        const official = text.match(/^已选定「([A-Za-z0-9][A-Za-z0-9._/+\-]{0,95})」的官方部署方案。\s+\[[^\n]+\]\(https:\/\/docs\.vllm\.ai\/projects\/ascend\/zh-cn\/(v\d+\.\d+\.\d+(?:rc\d+)?)\/tutorials\/models\/[\w.\-]+\.html#([\w.%\-]+)\)/)
        if (official) return { seq: event.seq, model: official[1], version: official[2], section: official[3], startedAt: event.time }
      }
    }

    function legacyDelivery(message, entries) {
      if (message?.content?.length !== 1 || message.content[0].type !== 'text'
        || !message.content[0].text.startsWith('{"mode":"real","status":')) return
      // v0.1.18 returned the record as tool output before it carried presentation metadata.
      const call = entries.find(({ event }) => event?.type === 'tool/call'
        && event.data.callId === message.toolCallId)
      if (call?.event.data.name !== 'ascend_script_delivery') return
      try {
        return JSON.parse(message.content[0].text)
      } catch {
        // Ignore incomplete or incompatible historical output.
      }
    }

    function latestOperations(entries, windowEntries) {
      let machines
      let delivery
      for (let index = entries.length - 1; index >= 0 && (!machines || !delivery); index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const { meta, message } = event.data
        const machineList = meta?.modelDeploymentMachines
        if (!machines && machineList?.source === 'user' && machineList.machines?.length) {
          machines = { seq: event.seq, startedAt: event.time, items: machineList.machines }
        }
        if (!delivery) {
          const record = meta?.modelDeploymentDelivery ?? legacyDelivery(message, windowEntries)
          if (record?.mode === 'real' && record.deliveryId && record.target && record.files?.length
            && ['awaiting-transfer', 'verified', 'failed'].includes(record.status)) {
            delivery = { seq: event.seq, startedAt: event.time, record }
          }
        }
      }
      return { machines, delivery }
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
          const { job, machines, delivery, progress } = state ?? {}
          const frame = useRef(null)
          const task = job?.task
          useEffect(() => {
            const origin = window.location.origin
            const send = () => {
              const target = frame.current?.contentWindow
              if (task) target?.postMessage({ type: 'model-deployment:task', task }, origin)
              target?.postMessage({
                type: 'model-deployment:operations',
                machines: machines?.items,
                delivery: delivery?.record,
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
          }, [sessionId, job, task, machines, delivery, progress])

          const query = new URLSearchParams({ embedded: '1' })
          if (task) {
            query.set('skill', '1')
          } else if (job) {
            query.set('model', job.model)
            if (job.section) {
              query.set('official', job.section)
              query.set('version', job.version)
              query.set('selection', String(job.seq))
            } else {
              query.set('job', `${sessionId}/${job.seq}`)
              query.set('startedAt', String(job.startedAt))
            }
          }
          return createElement('iframe', {
            key: sessionId,
            ref: frame,
            title: t('title'),
            src: `./model-deployment/?${query}`,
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
                : change.kind === 'append' || change.kind === 'prepend' ? change.entries
                : change.kind === 'settle-assistant' && change.entry ? [change.entry] : []
              const previous = sessions.get(sessionId) ?? {}
              function merge(candidate, before) {
                if (candidate) return replacing || (before?.seq ?? -1) < candidate.seq ? candidate : before
                // A paginated window can omit the event that created the cached task.
                if (!replacing || !before || (hasMore && !entries.some(({ event }) => event && event.seq <= before.seq))) return before
              }
              const operations = latestOperations(change?.kind === 'prepend' ? entries : candidates, entries)
              const job = merge(change?.kind === 'prepend' && !initial ? undefined : latestDeployment(candidates), previous.job)
              const machines = merge(operations.machines, previous.machines)
              const delivery = merge(operations.delivery, previous.delivery)
              const progress = deliveryProgress(entries, delivery)
              if (job === previous.job && machines === previous.machines && delivery === previous.delivery && progress === previous.progress) return
              if (job || machines || delivery) sessions.set(sessionId, { job, machines, delivery, progress })
              else sessions.delete(sessionId)
              for (const listener of listeners) listener()
              const newJob = job && (previous.job?.seq ?? -1) < job.seq
                && (!job.task || previous.job?.task?.jobId !== job.task.jobId) && job
              const newDelivery = delivery && (previous.delivery?.seq ?? -1) < delivery.seq
                && previous.delivery?.record.deliveryId !== delivery.record.deliveryId && delivery
              const firstMachines = machines && !previous.machines && machines
              if (change?.kind !== 'prepend' && [newJob, newDelivery, firstMachines].some((item) => item && Date.now() - item.startedAt < 15000)) {
                requestAnimationFrame(() => {
                  if (watchedId === sessionId && current.getSnapshot().key === sessionId) ctx.sidebarRight.openTab(kind)
                })
              }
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
