import { demoLogCases } from '../shared/demo-log-evidence.js'

export function registerAscendLogTool(ctx) {
  return ctx.tools.register({
    name: 'mock_ascend_log_evidence',
    description: '只读采集 vLLM Ascend 演示案例的 Mock 日志。caseId 选择案例，可选 machineIds 和 requestId 用于精确补证。',
    parameters: {
      type: 'object', required: ['caseId'], additionalProperties: false,
      properties: {
        caseId: { type: 'string', enum: Object.keys(demoLogCases) },
        machineIds: { type: 'array', items: { type: 'string' }, minItems: 1 },
        requestId: { type: 'string', minLength: 1 },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    execute({ caseId, machineIds, requestId }) {
      if (!Object.hasOwn(demoLogCases, caseId)) throw new Error('请选择已有的 Mock 日志案例。')
      const { taskId, stage, logs } = demoLogCases[caseId]
      const matches = logs.filter((log) => (!machineIds || machineIds.includes(log.machineId))
        && (!requestId || log.requestId === requestId))
      return {
        mode: 'mock', caseId, taskId, stage,
        status: matches.length ? 'found' : 'no-match',
        availableMachines: [...new Set(logs.map(({ machineId }) => machineId))],
        logs: matches,
      }
    },
  })
}
