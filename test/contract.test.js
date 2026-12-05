import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertEvent, assertTaskSnapshot, assertTransition, canTransition, TASK_CONTRACT_VERSION,
  validateEvent, validateTaskSnapshot,
} from '../dsh/domain/contract.js'

function validTask(overrides = {}) {
  return {
    contractVersion: TASK_CONTRACT_VERSION,
    id: 'task-demo-01',
    mode: 'mock',
    model: 'DeepSeek-V4.1-Flash',
    status: 'planning',
    approval: null,
    planVersion: 0,
    plan: null,
    runtime: null,
    stepStatuses: { inspect: 'pending', plan: 'pending' },
    version: 1,
    createdAt: '2025-01-01T00:00:00.000Z',
    updatedAt: '2025-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('契约接受最小任务快照', () => {
  assert.deepEqual(validateTaskSnapshot(validTask()), [])
  assert.doesNotThrow(() => assertTaskSnapshot(validTask()))
})

test('契约拒绝错误版本、ID、模式与状态', () => {
  assert.match(validateTaskSnapshot(validTask({ contractVersion: 2 })).join(), /契约版本/)
  assert.match(validateTaskSnapshot(validTask({ id: 'Task Demo' })).join(), /任务 ID/)
  assert.match(validateTaskSnapshot(validTask({ mode: 'demo' })).join(), /任务模式/)
  assert.match(validateTaskSnapshot(validTask({ status: 'done' })).join(), /任务状态/)
  assert.match(validateTaskSnapshot(validTask({ approval: 'deploy' })).join(), /确认步骤/)
  assert.match(validateTaskSnapshot(validTask({ planVersion: -1 })).join(), /方案版本/)
  assert.match(validateTaskSnapshot(validTask({ createdAt: '2025-01-01' })).join(), /createdAt/)
})

test('契约校验步骤状态和自由字段类型', () => {
  assert.match(validateTaskSnapshot(validTask({ stepStatuses: { deploy: 'pending' } })).join(), /未知部署步骤/)
  assert.match(validateTaskSnapshot(validTask({ stepStatuses: { verify: 'done' } })).join(), /状态无效/)
  assert.match(validateTaskSnapshot(validTask({ stepStatuses: [] })).join(), /stepStatuses 需为对象/)
  assert.match(validateTaskSnapshot(validTask({ plan: 'x' })).join(), /plan 需为对象/)
  assert.match(validateTaskSnapshot(validTask({ runtime: 1 })).join(), /runtime 需为对象/)
})

test('契约只允许计划内的状态迁移', () => {
  assert.equal(canTransition('planning', 'running'), true)
  assert.equal(canTransition('planning', 'succeeded'), false)
  assert.equal(canTransition('running', 'awaiting-approval'), true)
  assert.equal(canTransition('running', 'succeeded'), true)
  assert.equal(canTransition('succeeded', 'running'), false)
  assert.equal(canTransition('failed', 'running'), true)
  assert.equal(canTransition('cancelled', 'planning'), false)
  assert.equal(canTransition('planning', 'planning'), true)
  assert.throws(() => assertTransition('planning', 'succeeded'), /不能从 planning 变为 succeeded/)
  assert.throws(() => assertTransition('done', 'running'), /未知任务状态/)
})

test('契约校验事件信封', () => {
  const event = {
    contractVersion: TASK_CONTRACT_VERSION,
    taskId: 'task-demo-01',
    seq: 1,
    type: 'task/created',
    at: '2025-01-01T00:00:00.000Z',
    data: { mode: 'mock' },
  }
  assert.deepEqual(validateEvent(event), [])
  assert.doesNotThrow(() => assertEvent(event))
  assert.match(validateEvent({ ...event, seq: 0 }).join(), /seq/)
  assert.match(validateEvent({ ...event, type: 'task/unknown' }).join(), /未知事件类型/)
  assert.match(validateEvent({ ...event, data: [] }).join(), /data 需为对象/)
})
