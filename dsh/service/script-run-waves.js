// Keep receipts for this host lifetime. Never evict an execution key and silently allow replay.
const MAX_WAVES = 512
const key = (...parts) => JSON.stringify(parts)

export function createScriptRunWaves({ admit, start, status }) {
  const records = new Map()
  const attempts = new Set()
  const runs = new Map()

  function replay(owner, requestId, fingerprint) {
    const record = records.get(key(owner, requestId))
    if (!record) return undefined
    if (record.fingerprint !== fingerprint) throw new Error('requestId 已绑定到另一批脚本，不能改用这一标识。')
    return queryRecord(owner, record)
  }

  return {
    replay,
    startWave(owner, { requestId, fingerprint, taskId, planVersion, stage, after, jobs }) {
      const previous = replay(owner, requestId, fingerprint)
      if (previous) return previous
      for (const id of after) {
        const prerequisite = records.get(key(owner, id))
        if (!prerequisite || prerequisite.taskId !== taskId || prerequisite.planVersion !== planVersion) {
          throw new Error(`前置批次 ${id} 不属于当前会话的这个任务版本。`)
        }
        if (prerequisite.runs.some((row) => row.status !== 'succeeded')) {
          throw new Error(`前置批次 ${id} 的脚本未全部成功退出；不会启动本批次。`)
        }
      }
      const identities = jobs.flatMap(({ path, hosts }) => hosts.map((host) => key(owner, taskId, planVersion, host, path)))
      if (identities.some((id) => attempts.has(id))) {
        throw new Error('该任务版本已提交过同一主机上的脚本；请查询原运行记录，不会自动重跑。')
      }
      if (records.size >= MAX_WAVES) throw new Error('批量运行记录已达上限，不会覆盖旧记录或重新提交。')
      admit(owner, jobs)
      const rows = jobs.map(({ target, path, kind, port }) => ({ target, path, kind, stage, taskId, planVersion,
        ...(port !== undefined && { port }), status: 'not_started' }))
      const record = { requestId, fingerprint, taskId, planVersion, runs: rows }
      // Reserve every key before launching. A failing/unknown launch never makes that key retryable.
      records.set(key(owner, requestId), record)
      for (const id of identities) attempts.add(id)
      for (const [index, { target, path, kind, port, hosts }] of jobs.entries()) {
        const row = rows[index]
        try {
          const receipt = start(owner, target, path, kind, {
            port, stage, taskId, planVersion, hosts, onFinish: (state) => Object.assign(row, state),
          })
          Object.assign(row, { runId: receipt.runId, status: receipt.status })
          runs.set(receipt.runId, { owner, row })
        } catch {
          // A tracker failure must not replay jobs that may already have been submitted.
          row.status = 'unknown'
        }
      }
      return queryRecord(owner, record)
    },
    status(owner, { requestId, runIds }) {
      if (requestId !== undefined) {
        const record = records.get(key(owner, requestId))
        if (!record) throw new Error('当前会话的批次记录不可用。')
        return queryRecord(owner, record)
      }
      return queryRuns(owner, runIds)
    },
  }

  function queryRecord(owner, record) {
    let viewId
    const rows = record.runs.map((row) => {
      const current = row.runId && status(owner, row.runId)
      if (current) viewId ??= current.viewId
      return { ...(current?.row ?? row) }
    })
    return { requestId: record.requestId, ...(viewId && { viewId }), runs: rows }
  }

  function queryRuns(owner, runIds) {
    let viewId
    const rows = runIds.map((runId) => {
      const current = status(owner, runId)
      if (current) {
        viewId ??= current.viewId
        return current.row
      }
      const saved = runs.get(runId)
      if (saved?.owner === owner) return { ...saved.row }
      return { runId, status: 'unavailable' }
    })
    return { ...(viewId && { viewId }), runs: rows }
  }
}
