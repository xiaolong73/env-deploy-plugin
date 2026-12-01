window.__ModuleLoader__.load({
  id: 'dsh-plugin-model-deployment',
  factory(require) {
    const { createElement, useEffect, useRef, useSyncExternalStore } = require('react')
    const namespace = 'modelDeployment'
    const kind = 'model-deployment'
    const id = 'dsh-plugin-model-deployment'
    const labels = {
      zh: { title: '模型部署', description: '查看部署拓扑、脚本、NPU 监控和日志' },
      en: { title: 'Model deployment', description: 'View deployment topology, scripts, NPU metrics, and logs' },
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

    return {
      inject: ['locale', 'slots', 'sidebarRightTabs', 'sidebarRight', 'sessions', 'uiSession'],
      apply(ctx) {
        const jobs = new Map()
        const listeners = new Set()
        const subscribe = (notify) => {
          listeners.add(notify)
          return () => listeners.delete(notify)
        }

        function Panel({ t, sessionId }) {
          const job = useSyncExternalStore(subscribe, () => jobs.get(sessionId))
          const frame = useRef(null)
          const task = job?.task
          useEffect(() => {
            if (!task) return
            const origin = window.location.origin
            const send = () => frame.current?.contentWindow?.postMessage({ type: 'model-deployment:task', task }, origin)
            const onReady = (event) => {
              if (event.origin === origin && event.source === frame.current?.contentWindow
                && event.data?.type === 'model-deployment:ready') send()
            }
            window.addEventListener('message', onReady)
            send()
            return () => window.removeEventListener('message', onReady)
          }, [task])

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
              if (!initial && change?.kind === 'prepend') return
              const replacing = initial || !change || change.kind === 'replace'
              const candidates = replacing ? entries
                : change.kind === 'append' ? change.entries
                : change.kind === 'settle-assistant' && change.entry ? [change.entry] : []
              const job = latestDeployment(candidates)
              const previous = jobs.get(sessionId)
              if (job) {
                if (!replacing && (previous?.seq ?? -1) >= job.seq) return
                jobs.set(sessionId, job)
              } else {
                if (!replacing || !previous) return
                // A paginated window can omit the event that created the cached task.
                if (hasMore && !entries.some(({ event }) => event && event.seq <= previous.seq)) return
                jobs.delete(sessionId)
              }
              for (const listener of listeners) listener()
              if (job && (previous?.seq ?? -1) < job.seq && Date.now() - job.startedAt < 15000
                && (!job.task || previous?.task?.jobId !== job.task.jobId)) {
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
