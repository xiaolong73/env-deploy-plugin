window.__ModuleLoader__.load({
  id: 'dsh-plugin-model-deployment',
  factory(require) {
    const { createElement, useEffect, useRef, useState, useSyncExternalStore } = require('react')
    const namespace = 'modelDeployment'
    const kind = 'model-deployment'
    const id = 'dsh-plugin-model-deployment'
    const labels = {
      zh: { title: 'POC测试', description: '查看目标机器、脚本交付、部署拓扑、NPU 监控和日志' },
      en: { title: 'POC Testing', description: 'View target machines, script delivery, deployment topology, NPU metrics, and logs' },
    }
    const loginTools = ['connect_ascend_ssh', 'connect_ascend_ssh_password']

    function SshLoginToolView({ phase, block }) {
      if (phase !== 'result') return createElement('div', { role: 'status' }, '正在检查 SSH 连接…')
      const result = block.meta?.modelDeploymentSshLogin
      const status = result?.status
      const label = status === 'ready' ? 'SSH 连接已就绪' : status === 'partial' ? '部分 SSH 连接已就绪'
        : status === 'failed' || block?.isError ? 'SSH 登录失败' : '未收到 SSH 登录状态'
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
        const single = event.data.meta?.modelDeploymentSingleNodeScript
        const preview = toolPayload(event.data, calls, 'record_ascend_scripts', 'modelDeploymentScripts')
          ?? toolPayload(event.data, calls, 'prepare_ascend_official_scripts', 'modelDeploymentScripts')
        const call = calls.get(event.data.message.toolCallId)
        let files = typeof single?.previewId === 'string' && typeof single.endpoint === 'string'
          && typeof single.scriptPath === 'string' && /^[a-f0-9]{64}$/.test(single.sha256)
          ? [{ path: single.scriptPath, body: single.body, singleNode: { previewId: single.previewId, endpoint: single.endpoint, sha256: single.sha256 } }]
          : preview?.files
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
        for (const { path, body, singleNode, document, changes } of files) {
          const key = singleNode ? `single:${singleNode.previewId}` : path
          if (!scripts.has(key)) scripts.set(key, { path, versions: [], ...(singleNode && { singleNode }) })
          const { versions } = scripts.get(key)
          const source = document && { document, changes }
          if (versions[0]?.body !== body) versions.unshift({ id: String(seq), body, ...source })
          else if (source) versions[0] = { ...versions[0], ...source }
        }
      }
      const values = [...scripts.values()]
      return [...values.filter((script) => script.singleNode).reverse(), ...values.filter((script) => !script.singleNode)]
    }

    function latestModelRegistration(entries, calls) {
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const input = toolPayload(event.data, calls, 'record_ascend_model', 'modelDeploymentModel')
        if (typeof input?.model === 'string' && input.model.trim()) {
          return { seq: event.seq, model: input.model, tutorial: input.tutorial }
        }
      }
    }

    function latestPreview(entries, calls, previous, replaying, hasMore, firstSeq) {
      let latest = previous
      if (replaying) {
        if (!hasMore) latest = undefined
        else if (previous?.seq >= firstSeq) latest = previous.topologySeq < firstSeq ? { ...previous, seq: previous.topologySeq } : undefined
      }
      for (const { event } of entries) {
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const preview = toolPayload(event.data, calls, 'record_ascend_deployment_plan', 'modelDeploymentPreview')
        if (event.seq > (latest?.seq ?? -1) && preview?.model && preview.version && preview.section && Array.isArray(preview.plan?.nodes)) {
          const { plan, retainTopology, ...selection } = preview
          const keep = retainTopology && latest && sameSelection(latest, selection)
          latest = { seq: event.seq, ...selection, topologySeq: keep ? latest.topologySeq : event.seq,
            plan: keep ? { ...plan, nodes: latest.plan.nodes, links: latest.plan.links } : plan }
        }
      }
      return latest
    }

    function sameSelection(left, right) {
      return left.model === right.model && left.version === right.version && left.section === right.section
    }

    function latestSingleDeployment(entries, calls, previous) {
      let latest = previous
      for (const { event } of entries) {
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const { data, seq } = event
        let record = toolPayload(data, calls, 'deploy_ascend_single_node', 'modelDeploymentSingleNode')
        if (!record?.id && typeof record?.target === 'string' && typeof record?.model === 'string') {
          const { previewId, jobId, target, model, createdAt, finishedAt, stage, status, evidence, events } = record
          if (previewId || (jobId && createdAt && stage)) record = { id: previewId ?? jobId, model,
            topology: { nodes: [{ target, role: 'colocated' }] },
            ...(jobId && { sampledAt: events?.at(-1)?.at ?? createdAt, run: { id: jobId, target, model, kind: 'deployment',
              path: `部署 ${model} · ${stage}`, deploymentStage: stage, stageEvidence: evidence, startedAt: createdAt,
              finishedAt: finishedAt ?? undefined, status } }),
          }
        }
        if (typeof record?.id !== 'string' || typeof record?.model !== 'string' || !record.topology?.nodes?.length) continue
        const same = latest?.id === record.id
        if ((same && latest.run && !record.run) || (same && latest.sampledAt > record.sampledAt)) continue
        if (!same && (seq < (latest?.seq ?? -1) || (latest?.run && record.run && latest.run.startedAt > record.run.startedAt))) continue
        const viewId = data.meta?.modelDeploymentRunView?.viewId ?? (same ? latest.viewId : undefined)
        latest = { ...record, seq: same && latest.run ? latest.seq : seq, viewId }
      }
      return latest
    }

    function sshInspection(data, calls) {
      const inspection = data.meta?.modelDeploymentSshInspection
      if (inspection) return inspection
      const call = calls.get(data.message.toolCallId)
      if (call?.name !== 'ssh_exec') return
      const args = callArguments(call)
      if (args?.stage !== 'inspect') return
      const result = toolPayload(data, calls, 'ssh_exec', 'modelDeploymentSshInspection')
      return { target: args.hostId, exitCode: result?.exitCode, error: result?.error }
    }

    function probeResult(data, calls) {
      const inspection = sshInspection(data, calls)
      if (typeof inspection?.target === 'string' && Number.isInteger(inspection.exitCode)) {
        return { mode: 'probe', machines: [{ target: inspection.target, reachable: true, checks: [{ exitCode: inspection.exitCode }] }] }
      }
      return toolPayload(data, calls, 'probe_ascend_machines', 'modelDeploymentProbe')
    }

    function probeInventory(entries, calls, previous, replacing, oldestSeq) {
      const inventory = new Map(previous)
      if (replacing) {
        for (const [key, { seq }] of inventory) if (seq >= oldestSeq) inventory.delete(key)
      }
      let changed = inventory.size !== previous?.size && Boolean(previous)
      for (const { event } of entries) {
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const probe = probeResult(event.data, calls)
        if (probe?.mode !== 'probe' || !Array.isArray(probe.machines)) continue
        for (const machine of probe.machines) {
          if (typeof machine?.target !== 'string') continue
          // Enrolled targets already bind the address, username and port.
          const key = /^ssh-[a-f0-9]{32}$/.test(machine.target) ? machine.target : JSON.stringify([machine.target, machine.username, machine.port])
          if ((inventory.get(key)?.seq ?? -1) >= event.seq) continue
          inventory.set(key, { seq: event.seq, machine })
          changed = true
        }
      }
      return changed ? inventory : previous
    }

    function latestOperations(entries, calls) {
      let machines
      let legacyMachines
      let workbenchRevision
      let delivery
      let batchDelivery
      let probe
      let logView
      let runView
      let sshLogin
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (event?.type !== 'tool/result' || event.data.message.isError) continue
        const run = event.data.meta?.modelDeploymentRunView
        const login = event.data.meta?.modelDeploymentSshLogin
        if (!sshLogin && login?.machines?.length) sshLogin = { seq: event.seq, items: login.machines }
        if (!runView && typeof run?.viewId === 'string') runView = { seq: event.seq, viewId: run.viewId }
        const view = !logView && toolPayload(event.data, calls, 'watch_deployment_logs', 'modelDeploymentLogView')
        if (view?.taskId && view.viewKey && Array.isArray(view.sources)) logView = { seq: event.seq, view }
        const machineList = toolPayload(event.data, calls, 'record_ascend_machines', 'modelDeploymentMachines')
        const revision = event.data.meta?.modelDeploymentWorkbenchRevision ?? machineList?.workbenchRevision
        if (Number.isInteger(revision)) workbenchRevision = Math.max(workbenchRevision ?? 0, revision)
        if (machineList?.source === 'user' && machineList.machines?.length) {
          const record = { seq: event.seq, items: machineList.machines, revision }
          if (revision === undefined) legacyMachines ??= record
          else if ((machines?.revision ?? 0) < revision) machines = record
        }
        const detected = !probe && probeResult(event.data, calls)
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
      return { machines, legacyMachines, workbenchRevision, delivery, batchDelivery, probe, logView, runView, sshLogin }
    }

    function workbenchMachines(legacy, machines, saved, sshLogin) {
      const current = saved && saved.revision >= (machines?.revision ?? 0) ? Object.values(saved.machines) : machines?.items
      if (!legacy) return current?.length ? current : sshLogin?.items
      if (!current?.length) return legacy.items
      const key = (machine) => machine.id ?? `m-${machine.target.toLowerCase()}`
      const merged = new Map(legacy.items.map((machine) => [key(machine), machine]))
      for (const machine of current) merged.set(key(machine), { ...merged.get(key(machine)), ...machine })
      return [...merged.values()]
    }

    function workbenchProbes(inventory, saved) {
      const probes = inventory && [...inventory.values()].sort((left, right) => right.seq - left.seq).map(({ machine }) => machine)
      if (!saved?.pendingMachineObservations) return probes
      const pending = new Map(Object.values(saved.pendingMachineObservations).map((machine) => [machine.target, machine]))
      const combined = (probes ?? []).map((machine) => {
        const observation = pending.get(machine.target)
        if (!observation) return machine
        pending.delete(machine.target)
        return { ...machine, ...observation }
      })
      return [...combined, ...[...pending.values()].map((machine) => ({ ...machine, reachable: true }))]
    }

    function probeStage(name, args, task) {
      if (name === 'ssh_exec') return args?.stage === 'inspect' ? 'inspect' : undefined
      if (name === 'ascend_ssh_session') return args?.action === 'run' && args.stage === 'inspect' ? 'inspect' : undefined
      if (name !== 'probe_ascend_machines') return
      if (args?.taskId === undefined && args?.planVersion === undefined) return 'inspect'
      if (task?.status === 'running' && args?.taskId === task.id && args.planVersion === task.planVersion) return 'prepare'
    }

    function callArguments(call) {
      if (call?.arguments && typeof call.arguments === 'object') return call.arguments
      try { return JSON.parse(call?.arguments) } catch { /* Historical results may omit call arguments. */ }
    }

    function latestProbeActivity(entries, calls, task) {
      let ended = false
      let probeError
      const completed = new Set()
      const recent = new Map()
      const running = new Set()
      for (let index = entries.length - 1; index >= 0; index--) {
        const event = entries[index].event
        if (!event) continue
        const { type, data } = event
        if (type === 'turn/end') ended = true
        if (type === 'tool/call' && !completed.has(data.callId)) {
          const stage = probeStage(data.name, callArguments(data), task)
          if (!stage) continue
          if (!ended) running.add(stage)
          else if (!recent.has(stage)) recent.set(stage, 'interrupted')
        }
        if (type === 'tool/result') {
          const { message, meta } = data
          completed.add(message.toolCallId)
          const call = calls.get(message.toolCallId)
          const probe = meta?.modelDeploymentProbe
          const inspection = sshInspection(data, calls)
          const inspectionTool = inspection?.target ? 'ssh_exec' : 'ascend_ssh_session'
          const name = call?.name ?? message.toolName ?? (probe ? 'probe_ascend_machines' : inspection ? inspectionTool : undefined)
          const stage = inspection ? 'inspect' : probeStage(name, callArguments(call) ?? probe, task)
          if (!stage || recent.has(stage)) continue
          const failed = message.isError || (stage === 'prepare' && probe?.failed > 0)
            || (name === 'ssh_exec' && !Number.isInteger(inspection?.exitCode))
            || (name === 'ascend_ssh_session' && inspection && inspection.exitCode !== 0)
          if (stage === 'inspect' && failed && typeof inspection?.error === 'string') probeError = inspection.error
          recent.set(stage, failed ? 'failed' : stage === 'prepare' || name === inspectionTool ? 'checked' : undefined)
        }
        if (ended && (running.has('inspect') || recent.has('inspect'))
          && (!task || running.has('prepare') || recent.has('prepare'))) break
      }
      const activity = (stage) => running.has(stage) ? 'running' : recent.get(stage)
      const probeActivity = activity('inspect')
      return { probeActivity, probeError: probeActivity === 'failed' ? probeError : undefined, prepareProbeActivity: activity('prepare') }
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
        if (type !== 'tool/call' || data.name !== 'ascend_script_delivery' || completed.has(data.callId)) continue
        const { action, deliveryId, taskId, planVersion } = callArguments(data) ?? {}
        const legacyTransfer = action === 'transfer' && delivery?.record.status === 'awaiting-transfer'
          && deliveryId === delivery.record.deliveryId
        if (action !== 'upload' && action !== 'batch_upload' && !legacyTransfer) continue
        if (taskScoped && (!taskId || !Number.isInteger(planVersion))) continue
        const request = requests.get(data.callId)
        const outcome = decisions.get(request)
        const status = !request || outcome === 'allowed-once' ? 'transferring' : outcome ? 'denied' : 'approving'
        return taskScoped ? [taskId, planVersion, status].join(':') : status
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
          const [persisted, setPersisted] = useState(undefined)
          const saved = persisted?.sessionId === sessionId ? persisted : undefined
          const { official: latestOfficial, real: latestReal, single, preview: recentPreview, registration: recentRegistration, machines, legacyMachines, probe, inventory, probeActivity, probeError, prepareProbeActivity, delivery, batchDelivery, scripts, progress, logView, runView, sshLogin, planApproval, taskDelivery, hasMore, workbenchRevision } = state ?? {}
          const preview = recentPreview ?? (saved?.draftPlan && { ...saved.draftPlan, seq: saved.lastSelection === 'draftPlan' ? 0 : -1 })
          const registration = recentRegistration ?? (saved?.model && { ...saved.model, seq: saved.lastSelection === 'draftPlan' ? -1 : 0 })
          const realContext = latestReal && { seq: latestReal.seq, model: latestReal.task.model }
          const context = [realContext, preview, latestOfficial, registration, single]
            .filter((item) => item?.model).sort((left, right) => right.seq - left.seq)[0]
          const model = latestReal?.task.status === 'running' ? latestReal.task.model : context?.model
          const selected = latestOfficial?.model === model ? latestOfficial : undefined
          const activeSingle = single && single.model === model && latestReal?.task.status !== 'running'
            && single.seq > Math.max(realContext?.seq ?? -1, preview?.model === model ? preview.seq : -1) ? single : undefined
          const real = !activeSingle && latestReal && latestReal.task.model === model && (latestReal.task.status === 'running' || !selected ||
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
            if (!sessionId) return
            const controller = new AbortController()
            const url = new URL('model-deployment/workbench-session', document.baseURI)
            url.searchParams.set('sessionId', sessionId)
            fetch(url, { signal: controller.signal, cache: 'no-store' })
              .then((response) => response.ok ? response.json() : undefined)
              .then((data) => {
                const snapshot = data?.snapshot
                if (controller.signal.aborted || !snapshot || snapshot.sessionId !== sessionId || snapshot.schemaVersion !== 1
                  || !Number.isInteger(snapshot.revision) || snapshot.revision < (workbenchRevision ?? 1) || !snapshot.machines) return
                setPersisted(snapshot)
              })
              .catch(() => {})
            return () => controller.abort()
          }, [sessionId, workbenchRevision])
          useEffect(() => {
            const origin = window.location.origin
            const send = () => {
              const target = frame.current?.contentWindow
              target?.postMessage({
                type: 'model-deployment:session',
                schemaVersion: 1,
                sessionId,
                revision: Math.max(saved?.revision ?? 0, workbenchRevision ?? 0),
                sessionConnected: Boolean(sessionId),
                realTask: real?.task,
                planPreview: !real?.task.plan && draft ? { seq: draft.seq, plan: draft.plan } : undefined,
                planApprovalActive: Boolean(real && planApproval === `${real.task.id}:${real.task.planVersion}`),
                planDeliveryProgress: real && taskDelivery?.startsWith([real.task.id, real.task.planVersion, ''].join(':')) ? taskDelivery.split(':').at(-1) : undefined,
                batchDelivery: batchDelivery?.record,
                logView: logView?.view,
                runView: runView?.viewId,
                singleDeployment: activeSingle,
                official, model, tutorial: registration?.model === model ? registration?.tutorial : undefined,
                machines: workbenchMachines(legacyMachines, machines, saved, sshLogin),
                sshConnectionRevision: sshLogin?.seq,
                probe: probe?.items,
                machineProbes: workbenchProbes(inventory, saved),
                probeActivity,
                probeError,
                prepareProbeActivity: real ? prepareProbeActivity : undefined,
                delivery: delivery?.record,
                latestDeliveryStatus: (batchDelivery && (!delivery || batchDelivery.seq > delivery.seq)
                  ? batchDelivery : delivery)?.record.status,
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
          }, [sessionId, state, saved])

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
        for (const key of loginTools) {
          ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
            name: 'tool.call.toolview', key, locale: namespace,
          }, SshLoginToolView)))
        }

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
              const single = latestSingleDeployment(candidates, calls, replacing ? merge(undefined, previous.single) : previous.single)
              const firstSeq = candidates.find(({ event }) => event)?.event.seq ?? Infinity
              const preview = latestPreview(candidates, calls, previous.preview, replacing || change?.kind === 'prepend', hasMore, firstSeq)
              const official = merge(latestOfficialSelection(candidates, calls), previous.official)
              const registration = merge(latestModelRegistration(candidates, calls), previous.registration)
              const machines = (operations.machines?.revision ?? 0) > (previous.machines?.revision ?? 0) ? operations.machines : previous.machines
              const legacyMachines = merge(operations.legacyMachines, previous.legacyMachines)
              const workbenchRevision = Math.max(operations.workbenchRevision ?? 0, previous.workbenchRevision ?? 0)
              const probe = merge(operations.probe, previous.probe)
              const { probeActivity, probeError, prepareProbeActivity } = latestProbeActivity(entries, calls, real?.task)
              const delivery = merge(operations.delivery, previous.delivery)
              const batchDelivery = merge(operations.batchDelivery, previous.batchDelivery)
              const planApproval = pendingPlanApproval(entries, calls)
              const oldestSeq = entries.find(({ event }) => event)?.event.seq
              const inventory = probeInventory(candidates, calls, previous.inventory, replacing, hasMore ? oldestSeq ?? Infinity : -Infinity)
              const batches = scriptPreviews(candidates, calls, previous.batches, replacing, hasMore ? oldestSeq ?? Infinity : -Infinity)
              const scripts = batches === previous.batches ? previous.scripts : scriptFiles(batches)
              const logView = merge(operations.logView, previous.logView)
              const runView = merge(operations.runView, previous.runView)
              const sshLogin = merge(operations.sshLogin, previous.sshLogin)
              const progress = deliveryProgress(entries, delivery)
              const taskDelivery = deliveryProgress(entries, undefined, true)
              if (hasMore === previous.hasMore && oldestSeq === previous.oldestSeq && probe === previous.probe && inventory === previous.inventory && probeActivity === previous.probeActivity && prepareProbeActivity === previous.prepareProbeActivity && taskDelivery === previous.taskDelivery && planApproval === previous.planApproval && batchDelivery === previous.batchDelivery && real === previous.real && single === previous.single && runView === previous.runView && sshLogin === previous.sshLogin && logView === previous.logView && official === previous.official && machines === previous.machines
                && preview === previous.preview && registration === previous.registration && delivery === previous.delivery && scripts === previous.scripts && progress === previous.progress
                && workbenchRevision === previous.workbenchRevision && legacyMachines === previous.legacyMachines && probeError === previous.probeError) return
              if (hasMore || official || real || single || preview || registration || machines || legacyMachines || probe || inventory || probeActivity || prepareProbeActivity || delivery || batchDelivery || scripts || logView || runView || sshLogin || progress || planApproval || taskDelivery || workbenchRevision) sessions.set(sessionId, { official, real, single, preview, registration, machines, legacyMachines, probe, inventory, probeActivity, probeError, prepareProbeActivity, delivery, batchDelivery, scripts, batches, progress, logView, runView, sshLogin, planApproval, taskDelivery, hasMore, oldestSeq, workbenchRevision })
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
