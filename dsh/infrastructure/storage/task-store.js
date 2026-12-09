import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  APPROVAL_STEPS, assertTransition, EVENT_TYPES, isTaskId,
  STEP_IDS, STEP_STATUSES, TASK_CONTRACT_VERSION, TASK_MODES, TASK_STATUSES,
} from '../../domain/contract.js'
import { updateWorkbenchData, validateWorkbenchSessionId, WORKBENCH_SCHEMA_VERSION } from '../../domain/workbench-session.js'
import { validateDeploymentPlan } from '../../domain/deployment-plan.js'

const scriptName = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const logName = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.log$/
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

const schema = `
CREATE TABLE IF NOT EXISTS workbench_sessions (
  session_id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  approval TEXT,
  plan_version INTEGER NOT NULL DEFAULT 0,
  plan_json TEXT,
  runtime_json TEXT,
  step_statuses_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS task_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  plan_version INTEGER NOT NULL,
  script_digest TEXT,
  approved_at TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS task_scripts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  plan_version INTEGER NOT NULL,
  digest TEXT NOT NULL,
  directory TEXT NOT NULL,
  files_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS log_watches (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id), owner TEXT NOT NULL, view_key TEXT UNIQUE NOT NULL,
  sources TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS log_records (
  seq INTEGER PRIMARY KEY REFERENCES task_events(seq), task_id TEXT NOT NULL REFERENCES tasks(id),
  metadata TEXT NOT NULL, offset INTEGER NOT NULL, bytes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS log_records_task ON log_records(task_id, seq);
CREATE TABLE IF NOT EXISTS log_positions (
  task_id TEXT NOT NULL, source TEXT NOT NULL, position TEXT NOT NULL, PRIMARY KEY(task_id, source)
);
CREATE INDEX IF NOT EXISTS task_events_task_seq ON task_events(task_id, seq);
CREATE INDEX IF NOT EXISTS task_scripts_task_plan ON task_scripts(task_id, plan_version, id);
`

function parseJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback
  try {
    return JSON.parse(value)
  } catch {
    return fallback
  }
}

function parseTask(row) {
  if (!row) return undefined
  return {
    contractVersion: TASK_CONTRACT_VERSION,
    id: row.id,
    mode: row.mode,
    model: row.model,
    status: row.status,
    approval: row.approval ?? null,
    planVersion: row.plan_version,
    plan: parseJson(row.plan_json),
    runtime: parseJson(row.runtime_json),
    stepStatuses: parseJson(row.step_statuses_json, {}),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function parseEvent(row) {
  return {
    contractVersion: TASK_CONTRACT_VERSION,
    taskId: row.task_id,
    seq: row.seq,
    type: row.type,
    at: row.at,
    data: parseJson(row.data_json, {}),
  }
}

function assertScriptFiles(files) {
  if (!Array.isArray(files) || !files.length) throw new Error('请提供至少一个脚本文件。')
  const seen = new Set()
  for (const file of files) {
    if (!file || typeof file.name !== 'string' || !scriptName.test(file.name)) {
      throw new Error('脚本文件名仅可使用字母、数字、点、下划线或中划线。')
    }
    if (typeof file.body !== 'string' || !file.body.trim()) throw new Error(`脚本 ${file.name} 的内容不能为空。`)
    if (seen.has(file.name.toLowerCase())) throw new Error(`脚本文件名重复：${file.name}`)
    seen.add(file.name.toLowerCase())
  }
}

function parseScriptRow(row) {
  if (!row) return undefined
  return {
    planVersion: row.plan_version,
    digest: row.digest,
    directory: row.directory,
    files: parseJson(row.files_json, []),
    createdAt: row.created_at,
  }
}

function scriptDigest(files) {
  return sha256(files.map(({ name, sha256: value }) => `${name}\0${value}\n`).join(''))
}

function verifyScriptRecord(record) {
  const files = Array.isArray(record.files) ? record.files : []
  if (!files.length) throw new Error('脚本保存记录缺少文件清单。')
  const actual = files.map(({ name, sha256: expected }) => {
    let body
    try {
      body = readFileSync(join(record.directory, name))
    } catch {
      throw new Error(`脚本 ${name} 已不在保存目录中，请重新保存后再确认。`)
    }
    const digest = sha256(body)
    if (digest !== expected) throw new Error(`脚本 ${name} 的文件内容与保存记录不一致。`)
    return { name, bytes: body.length, sha256: digest }
  })
  const digest = scriptDigest(actual)
  if (digest !== record.digest) throw new Error('脚本目录摘要与保存记录不一致。')
  return { ...record, files: actual, digest }
}

function assertStepStatuses(stepStatuses) {
  if (stepStatuses === undefined) return
  if (!stepStatuses || typeof stepStatuses !== 'object' || Array.isArray(stepStatuses)) {
    throw new Error('stepStatuses 需为对象。')
  }
  for (const [step, status] of Object.entries(stepStatuses)) {
    if (!STEP_IDS.includes(step)) throw new Error(`未知部署步骤：${step}`)
    if (!STEP_STATUSES.includes(status)) throw new Error(`步骤 ${step} 的状态无效：${status}`)
  }
}

function taskIdSlug(model, max = 24) {
  const slug = String(model ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug.slice(0, max).replace(/-+$/g, '') || 'deployment'
}

function taskIdStamp(date) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

/**
 * SQLite + task-directory store for deployment tasks.
 * The service is the single writer; callers pass expectedVersion for optimistic locking.
 * @param {{ directory: string, clock?: () => Date }} options
 */
export function openTaskStore({ directory, clock = () => new Date() }) {
  if (!directory || typeof directory !== 'string') throw new Error('任务存储需要数据目录。')
  const deployments = join(directory, 'deployments')
  mkdirSync(directory, { recursive: true })
  const db = new DatabaseSync(join(directory, 'store.sqlite'))
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(schema)

  const now = () => clock().toISOString()
  let closed = false
  const statements = {
    getWorkbench: db.prepare('SELECT * FROM workbench_sessions WHERE session_id = ?'),
    putWorkbench: db.prepare(`INSERT INTO workbench_sessions (session_id, schema_version, revision, snapshot_json, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision,
      snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at`),
    insertTask: db.prepare(`INSERT INTO tasks (id, mode, model, status, approval, plan_version, plan_json, runtime_json, step_statuses_json, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`),
    getTask: db.prepare('SELECT * FROM tasks WHERE id = ?'),
    listRealTasks: db.prepare("SELECT * FROM tasks WHERE mode = 'real' ORDER BY created_at DESC, rowid DESC LIMIT ?"),
    latestRedeployment: db.prepare(`SELECT * FROM tasks WHERE mode = 'real'
      AND json_extract(runtime_json, '$.sourceTaskId') = ? AND json_extract(runtime_json, '$.deploymentOwner') = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`),
    activeRedeployment: db.prepare(`SELECT id FROM tasks WHERE mode = 'real'
      AND json_extract(runtime_json, '$.sourceTaskId') = ? AND json_extract(runtime_json, '$.deploymentOwner') = ?
      AND status IN ('planning', 'awaiting-approval', 'running') LIMIT 1`),
    updateTask: db.prepare(`UPDATE tasks SET status = ?, approval = ?, plan_version = ?, plan_json = ?, runtime_json = ?, step_statuses_json = ?, version = version + 1, updated_at = ?
      WHERE id = ? AND version = ?`),
    insertEvent: db.prepare('INSERT INTO task_events (task_id, type, at, data_json) VALUES (?, ?, ?, ?)'),
    listEvents: db.prepare('SELECT * FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'),
    latestSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM task_events WHERE task_id = ?'),
    insertApproval: db.prepare('INSERT INTO task_approvals (task_id, step, plan_version, script_digest, approved_at, detail_json) VALUES (?, ?, ?, ?, ?, ?)'),
    listApprovals: db.prepare('SELECT * FROM task_approvals WHERE task_id = ? ORDER BY id ASC'),
    insertScript: db.prepare('INSERT INTO task_scripts (task_id, plan_version, digest, directory, files_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    latestScriptForPlan: db.prepare('SELECT * FROM task_scripts WHERE task_id = ? AND plan_version = ? ORDER BY id DESC LIMIT 1'),
    latestScript: db.prepare('SELECT * FROM task_scripts WHERE task_id = ? ORDER BY id DESC LIMIT 1'),
    hasExecuteApproval: db.prepare("SELECT 1 AS found FROM task_approvals WHERE task_id = ? AND step = 'execute' AND plan_version = ? LIMIT 1"),
  }

  function transaction(run) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function requireTask(id) {
    const task = parseTask(statements.getTask.get(id))
    if (!task) throw new Error(`未找到部署任务：${id}`)
    return task
  }

  function redeploymentSource(id, owner) {
    const source = typeof owner === 'string' && owner && isTaskId(id) && parseTask(statements.getTask.get(id))
    if (source?.mode !== 'real' || source.runtime?.deploymentOwner !== owner) {
      throw Object.assign(new Error('该 ID 不是当前会话的真实部署任务。'), { statusCode: 404 })
    }
    return source
  }

  function insertEvent(id, type, at, data = {}) {
    if (!EVENT_TYPES.includes(type)) throw new Error(`未知事件类型：${type}`)
    const result = statements.insertEvent.run(id, type, at, JSON.stringify(data))
    return Number(result.lastInsertRowid)
  }

  function eventList(id, since = 0, limit = 1000) {
    if (!Number.isInteger(since) || since < 0) throw new Error('事件游标需为非负整数。')
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) throw new Error('事件分页条数需在 1–5000 之间。')
    return statements.listEvents.all(id, since, limit).map(parseEvent)
  }

  function latestSeq(id) {
    return statements.latestSeq.get(id).seq
  }

  function scriptRecord(id, planVersion) {
    const row = planVersion === undefined
      ? statements.latestScript.get(id)
      : statements.latestScriptForPlan.get(id, planVersion)
    return parseScriptRow(row)
  }

  const store = {
    directory,
    taskDirectory: (id) => join(deployments, id),

    getWorkbench(sessionId) {
      validateWorkbenchSessionId(sessionId)
      const row = statements.getWorkbench.get(sessionId)
      if (!row) return null
      if (row.schema_version !== WORKBENCH_SCHEMA_VERSION) throw new Error('工作台快照的格式版本不受支持。')
      return { ...JSON.parse(row.snapshot_json), schemaVersion: row.schema_version, sessionId,
        revision: row.revision, updatedAt: row.updated_at }
    },

    updateWorkbench(sessionId, patch, expectedRevision) {
      validateWorkbenchSessionId(sessionId)
      if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
        throw new Error('工作台快照版本须为非负整数。')
      }
      return transaction(() => {
        const row = statements.getWorkbench.get(sessionId)
        if (row && row.schema_version !== WORKBENCH_SCHEMA_VERSION) throw new Error('工作台快照的格式版本不受支持。')
        const revision = row?.revision ?? 0
        if (expectedRevision !== undefined && expectedRevision !== revision) {
          throw Object.assign(new Error('工作台已被其他写入方更新，请重新读取。'), { statusCode: 409 })
        }
        const data = updateWorkbenchData(row ? JSON.parse(row.snapshot_json) : { machines: {} }, patch)
        const serialized = JSON.stringify(data)
        if (row?.snapshot_json === serialized) return store.getWorkbench(sessionId)
        const updatedAt = now()
        statements.putWorkbench.run(sessionId, WORKBENCH_SCHEMA_VERSION, revision + 1, serialized, updatedAt)
        return { ...data, schemaVersion: WORKBENCH_SCHEMA_VERSION, sessionId, revision: revision + 1, updatedAt }
      })
    },

    createTask({ mode, model, status = 'planning', plan = null, runtime = null, stepStatuses = {}, planVersion, logWatch,
      id = `task-${taskIdSlug(model, 20)}-${taskIdStamp(clock())}-${randomUUID().slice(0, 4)}` } = {}, source) {
      if (typeof id !== 'string' || !isTaskId(id)) throw new Error('任务 ID 需为小写字母、数字或中划线，最长 64 个字符。')
      if (!TASK_MODES.includes(mode)) throw new Error(`未知任务模式：${mode}`)
      if (typeof model !== 'string' || !model.trim()) throw new Error('任务需要模型 ID。')
      if (!TASK_STATUSES.includes(status)) throw new Error(`未知任务状态：${status}`)
      if (plan !== null && (typeof plan !== 'object' || Array.isArray(plan))) throw new Error('plan 需为对象或 null。')
      if (runtime !== null && (typeof runtime !== 'object' || Array.isArray(runtime))) throw new Error('runtime 需为对象或 null。')
      assertStepStatuses(stepStatuses)
      if (planVersion !== undefined && (!Number.isInteger(planVersion) || planVersion < 0)) {
        throw new Error('方案版本需为非负整数。')
      }
      if (plan === null && planVersion !== undefined && planVersion !== 0) throw new Error('没有方案时方案版本需为 0。')
      if (plan !== null && planVersion !== undefined && planVersion < 1) throw new Error('保存初始方案时方案版本需大于 0。')
      const initialPlanVersion = plan === null ? 0 : (planVersion ?? 1)
      const at = now()
      // 建立任务即开始计时：创建时写入 startedAt，探测、方案、脚本开发都不再漏计。
      const initialRuntime = runtime === null || runtime === undefined ? null : { startedAt: at, ...runtime }
      const directory = join(deployments, id)
      const planFile = join(directory, 'plan.json')
      let wrotePlan = false
      try {
        transaction(() => {
          if (statements.getTask.get(id)) throw new Error(`任务已存在：${id}`)
          if (source) {
            const current = redeploymentSource(source.id, source.runtime.deploymentOwner)
            if (current.version !== source.version) throw new Error('来源任务已被其他写入方更新，请重新读取后再试。')
            const duplicate = statements.activeRedeployment.get(source.id, source.runtime.deploymentOwner)
            if (duplicate) throw Object.assign(new Error(`来源任务已有活动的重新部署：${duplicate.id}`), { statusCode: 409 })
          }
          if (plan !== null) {
            mkdirSync(directory, { recursive: true })
            writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 })
            wrotePlan = true
          }
          statements.insertTask.run(id, mode, model, status, null, initialPlanVersion, JSON.stringify(plan), JSON.stringify(initialRuntime), JSON.stringify(stepStatuses), at, at)
          if (logWatch) db.prepare('INSERT INTO log_watches(task_id,owner,view_key,sources) VALUES (?,?,?,?)')
            .run(id, logWatch.owner, randomUUID(), JSON.stringify(logWatch.sources))
          insertEvent(id, 'task/created', at, { mode, model, status })
          if (plan !== null) insertEvent(id, 'plan/saved', at, { planVersion: initialPlanVersion, model: plan.model ?? model })
        })
      } catch (error) {
        if (wrotePlan) rmSync(planFile, { force: true })
        throw error
      }
      return requireTask(id)
    },

    latestRedeployment(id, owner) {
      redeploymentSource(id, owner)
      return parseTask(statements.latestRedeployment.get(id, owner)) ?? null
    },

    createRedeployment(id, owner) {
      const source = redeploymentSource(id, owner)
      if (!['succeeded', 'failed', 'cancelled'].includes(source.status)) throw new Error('只能从已结束的任务重新部署。')
      try {
        validateDeploymentPlan(source.plan)
      } catch (cause) {
        throw new Error('来源任务没有完整的部署方案，不能重新部署。', { cause })
      }
      return store.createTask({ mode: 'real', model: source.model, plan: source.plan,
        runtime: { deploymentOwner: owner, sourceTaskId: id } }, source)
    },

    getTask(id) {
      return parseTask(statements.getTask.get(id))
    },

    recentRealTasks(limit = 20) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('任务分页条数需在 1–100 之间。')
      return statements.listRealTasks.all(limit).map(parseTask)
    },

    requireTask,

    updateTask(id, { expectedVersion, status, approval, runtime, stepStatuses } = {}) {
      const current = requireTask(id)
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw new Error('任务已被其他写入方更新，请重新读取后再试。')
      }
      const nextStatus = status ?? current.status
      if (nextStatus !== current.status) assertTransition(current.status, nextStatus)
      if (approval !== undefined && approval !== null && !APPROVAL_STEPS.includes(approval)) {
        throw new Error(`未知确认步骤：${approval}`)
      }
      if (runtime !== undefined && runtime !== null && (typeof runtime !== 'object' || Array.isArray(runtime))) {
        throw new Error('runtime 需为对象或 null。')
      }
      if (stepStatuses !== undefined) assertStepStatuses(stepStatuses)
      const nextApproval = approval === undefined ? current.approval : approval
      const nextRuntime = runtime === undefined ? current.runtime : runtime
      const nextSteps = stepStatuses === undefined ? current.stepStatuses : stepStatuses
      const fields = []
      if (nextApproval !== current.approval) fields.push('approval')
      if (JSON.stringify(nextRuntime) !== JSON.stringify(current.runtime)) fields.push('runtime')
      if (JSON.stringify(nextSteps) !== JSON.stringify(current.stepStatuses)) fields.push('stepStatuses')
      const at = now()
      transaction(() => {
        const result = statements.updateTask.run(nextStatus, nextApproval,
          current.planVersion, JSON.stringify(current.plan), JSON.stringify(nextRuntime),
          JSON.stringify(nextSteps), at, id, current.version)
        if (Number(result.changes) !== 1) throw new Error('任务更新冲突，请重新读取后再试。')
        if (fields.length) {
          insertEvent(id, 'task/updated', at, {
            fields,
            approval: nextApproval,
            ...(fields.includes('stepStatuses') ? { stepStatuses: nextSteps } : {}),
          })
        }
        if (nextStatus !== current.status) insertEvent(id, 'task/status', at, { from: current.status, to: nextStatus })
      })
      return requireTask(id)
    },

    async savePlan(id, plan, { expectedVersion } = {}) {
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('savePlan 需要部署方案对象。')
      const current = requireTask(id)
      if (expectedVersion !== undefined && expectedVersion !== current.version) {
        throw new Error('任务已被其他写入方更新，请重新读取后再试。')
      }
      const at = now()
      const planVersion = current.planVersion + 1
      const directory = join(deployments, id)
      const target = join(directory, 'plan.json')
      const temporary = `${target}.${randomUUID()}.tmp`
      mkdirSync(directory, { recursive: true })
      writeFileSync(temporary, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 })
      try {
        transaction(() => {
          const result = statements.updateTask.run(current.status, current.approval, planVersion, JSON.stringify(plan),
            JSON.stringify(current.runtime), JSON.stringify(current.stepStatuses), at, id, current.version)
          if (Number(result.changes) !== 1) throw new Error('任务更新冲突，请重新读取后再试。')
          insertEvent(id, 'plan/saved', at, { planVersion, model: plan.model ?? current.model })
          renameSync(temporary, target)
        })
      } catch (error) {
        rmSync(temporary, { force: true })
        throw error
      }
      return requireTask(id)
    },

    recordApproval(id, { step, planVersion, scriptDigest, detail = {} } = {}) {
      if (!APPROVAL_STEPS.includes(step)) throw new Error(`未知确认步骤：${step}`)
      if (!Number.isInteger(planVersion) || planVersion < 0) throw new Error('确认需绑定方案版本。')
      const current = requireTask(id)
      if (planVersion !== current.planVersion) throw new Error('确认的方案版本与当前方案不一致，请重新审阅。')
      if (scriptDigest !== undefined && (typeof scriptDigest !== 'string' || !/^[a-f0-9]{64}$/.test(scriptDigest))) {
        throw new Error('脚本摘要需为 SHA-256。')
      }
      const record = scriptRecord(id, current.planVersion)
      const needsScriptCheck = scriptDigest !== undefined || step === 'execute'
      const currentDigest = needsScriptCheck && record ? verifyScriptRecord(record).digest : undefined
      if (scriptDigest !== undefined) {
        if (!currentDigest) throw new Error('尚未保存本次部署脚本，无法核对确认摘要。')
        if (scriptDigest !== currentDigest) throw new Error('确认的脚本摘要与当前保存的脚本不一致，请重新审阅。')
      }
      if (step === 'execute') {
        if (!currentDigest) throw new Error('执行确认前需要先保存本次部署脚本。')
        if (scriptDigest !== currentDigest) throw new Error('执行确认需绑定当前脚本的 SHA-256 摘要。')
      }
      const at = now()
      transaction(() => {
        if (needsScriptCheck) {
          // Re-read the published record and disk inside the approval transaction so a
          // concurrent publish from another process cannot slip in between.
          const latest = scriptRecord(id, planVersion)
          if (!latest || verifyScriptRecord(latest).digest !== currentDigest) {
            throw new Error('脚本在确认期间发生变化，请重新审阅。')
          }
        }
        statements.insertApproval.run(id, step, planVersion, scriptDigest ?? null, at, JSON.stringify(detail))
        insertEvent(id, 'approval/granted', at, { step, planVersion, scriptDigest: scriptDigest ?? null })
      })
      return { id, step, planVersion, scriptDigest: scriptDigest ?? null, approvedAt: at, detail }
    },

    listApprovals(id) {
      return statements.listApprovals.all(id).map((row) => ({
        step: row.step,
        planVersion: row.plan_version,
        scriptDigest: row.script_digest,
        approvedAt: row.approved_at,
        detail: parseJson(row.detail_json, {}),
      }))
    },

    async saveScripts(id, files, { beforePublish } = {}) {
      assertScriptFiles(files)
      const current = requireTask(id)
      if (statements.hasExecuteApproval.get(id, current.planVersion)) {
        throw new Error('执行确认后不能替换本次脚本，请保存新的方案版本或新建任务后重新确认。')
      }
      const records = files.map(({ name, body }) => {
        const bytes = Buffer.from(body)
        return { name, body: bytes, bytes: bytes.length, sha256: sha256(bytes) }
      })
      const digest = scriptDigest(records)
      const saved = records.map(({ name, bytes, sha256: value }) => ({ name, bytes, sha256: value }))
      const scriptsRoot = join(deployments, id, 'scripts')
      const directory = join(scriptsRoot, `v${current.planVersion}-${digest.slice(0, 12)}`)
      const staging = join(scriptsRoot, `.pending-${randomUUID()}`)
      await mkdir(staging, { recursive: true })
      try {
        await Promise.all(records.map(({ name, body }) => writeFile(join(staging, name), body, { mode: 0o600 })))
        // Internal test hook: lets a test interleave another writer before the publish transaction.
        await beforePublish?.()
        const at = now()
        let published = false
        transaction(() => {
          const latestTask = requireTask(id)
          if (latestTask.planVersion !== current.planVersion) {
            throw new Error('方案已更新，请重新读取后再保存脚本。')
          }
          // Re-check inside the publish transaction: an execution approval may have
          // landed while this call was writing to the staging directory.
          if (statements.hasExecuteApproval.get(id, current.planVersion)) {
            throw new Error('执行确认后不能替换本次脚本，请保存新的方案版本或新建任务后重新确认。')
          }
          // Never write into an already published directory; retries with the same
          // content reuse it, different content uses a different digest directory.
          if (!existsSync(directory)) {
            renameSync(staging, directory)
            published = true
          }
          statements.insertScript.run(id, current.planVersion, digest, directory, JSON.stringify(saved), at)
          insertEvent(id, 'scripts/saved', at, { planVersion: current.planVersion, directory, files: saved, digest })
        })
        if (!published) rmSync(staging, { recursive: true, force: true })
        return { planVersion: current.planVersion, directory, files: saved, digest }
      } catch (error) {
        rmSync(staging, { recursive: true, force: true })
        throw error
      }
    },

    activeLogWatches() {
      return db.prepare('SELECT task_id, sources FROM log_watches WHERE active=1').all()
        .map((row) => ({ taskId: row.task_id, sources: JSON.parse(row.sources) }))
    },

    logView(id, owner) {
      const row = db.prepare('SELECT * FROM log_watches WHERE task_id=? AND owner=?').get(id, owner)
      if (!row) throw Object.assign(new Error('当前会话找不到该日志任务。'), { statusCode: 404 })
      return { taskId: id, viewKey: row.view_key, sources: JSON.parse(row.sources), active: Boolean(row.active) }
    },

    stopLogWatch(id, owner) {
      store.logView(id, owner)
      db.prepare('UPDATE log_watches SET active=0 WHERE task_id=?').run(id)
      return store.logView(id, owner)
    },

    logCheckpoint(id, source) {
      const row = db.prepare('SELECT position FROM log_positions WHERE task_id=? AND source=?').get(id, JSON.stringify(source))
      return row && JSON.parse(row.position)
    },

    appendLogRecord(id, { message, ...meta }, source, position) {
      const directory = join(deployments, id, 'logs', 'indexed')
      mkdirSync(directory, { recursive: true })
      const bytes = Buffer.byteLength(message)
      const at = meta.time ?? now()
      transaction(() => {
        const fd = openSync(join(directory, 'output.log'), 'a', 0o600)
        try {
          const offset = fstatSync(fd).size
          appendFileSync(fd, message + '\n')
          const seq = insertEvent(id, 'log/appended', at, { name: 'indexed/output.log', bytes: bytes + 1 })
          db.prepare('INSERT INTO log_records VALUES (?,?,?,?,?)')
            .run(seq, id, JSON.stringify({ ...meta, time: at }), offset, bytes)
          if (position) db.prepare('INSERT OR REPLACE INTO log_positions VALUES (?,?,?)')
            .run(id, JSON.stringify(source), JSON.stringify(position))
        } finally { closeSync(fd) }
      })
    },

    readLogRecords(id, key, { after, before, limit = 100, machineId, requestId } = {}) {
      const watch = db.prepare('SELECT active FROM log_watches WHERE task_id=? AND view_key=?').get(id, key)
      if (!watch) throw Object.assign(new Error('找不到该日志视图。'), { statusCode: 404 })
      if ([after, before].some((n) => n != null && (!Number.isSafeInteger(n) || n < 0))
        || (after != null && before != null) || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('日志分页参数无效。')
      const conditions = ['task_id=?']
      const args = [id]
      if (after != null) { conditions.push('seq>?'); args.push(after) }
      if (before != null) { conditions.push('seq<?'); args.push(before) }
      for (const [field, value] of Object.entries({ machineId, requestId })) {
        if (value) { conditions.push(`json_extract(metadata, '$.${field}')=?`); args.push(value) }
      }
      const rows = db.prepare(`SELECT * FROM log_records WHERE ${conditions.join(' AND ')}
        ORDER BY seq ${after != null ? 'ASC' : 'DESC'} LIMIT ?`).all(...args, limit + 1)
      const hasMore = rows.length > limit
      if (hasMore) rows.pop()
      if (after == null) rows.reverse()
      const logs = []
      if (rows.length) {
        const fd = openSync(join(deployments, id, 'logs', 'indexed', 'output.log'), 'r')
        try {
          for (const row of rows) {
            const buffer = Buffer.alloc(row.bytes)
            if (readSync(fd, buffer, 0, row.bytes, row.offset) !== row.bytes) throw new Error('日志归档不完整。')
            logs.push({ ...JSON.parse(row.metadata), id: String(row.seq), message: buffer.toString() })
          }
        } finally { closeSync(fd) }
      }
      return { logs, cursor: rows.at(-1)?.seq ?? after ?? 0, first: rows[0]?.seq, hasMore, active: Boolean(watch.active) }
    },

    async appendLog(id, name, chunk) {
      if (typeof name !== 'string' || !logName.test(name)) throw new Error('日志文件名需以 .log 结尾。')
      if (typeof chunk !== 'string' || !chunk) throw new Error('日志内容不能为空。')
      requireTask(id)
      const directory = join(deployments, id, 'logs')
      await mkdir(directory, { recursive: true })
      const file = join(directory, name)
      await appendFile(file, chunk, { mode: 0o600 })
      insertEvent(id, 'log/appended', now(), { name, bytes: Buffer.byteLength(chunk) })
      return { name, path: file, bytes: Buffer.byteLength(chunk) }
    },

    addEvent(id, { type, at = now(), data = {} } = {}) {
      requireTask(id)
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('事件 data 需为对象。')
      return { contractVersion: TASK_CONTRACT_VERSION, taskId: id, seq: insertEvent(id, type, at, data), type, at, data }
    },

    listEvents(id, { since = 0, limit = 1000 } = {}) {
      requireTask(id)
      return eventList(id, since, limit)
    },

    snapshot(id, { since = 0, limit = 1000 } = {}) {
      const task = requireTask(id)
      const events = eventList(id, since, limit)
      return {
        contractVersion: TASK_CONTRACT_VERSION,
        task,
        events,
        cursor: events.length ? events.at(-1).seq : Math.min(since, latestSeq(id)),
        latestSeq: latestSeq(id),
      }
    },

    latestSeq,

    latestScripts(id) {
      requireTask(id)
      return scriptRecord(id)
    },

    currentScripts(id) {
      const task = requireTask(id)
      return scriptRecord(id, task.planVersion)
    },

    async planFile(id) {
      requireTask(id)
      try {
        return JSON.parse(await readFile(join(deployments, id, 'plan.json'), 'utf8'))
      } catch {
        return null
      }
    },

    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }

  return store
}
