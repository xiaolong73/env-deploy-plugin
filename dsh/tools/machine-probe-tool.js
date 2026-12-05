import { probeMachine } from '../service/machine-probe.js'

const field = { type: 'string', minLength: 1, maxLength: 253 }

export function registerMachineProbeTool(ctx, { run, resolveTarget, rememberProbe, probe = probeMachine }) {
  return ctx.tools.register({
    name: 'probe_ascend_machines',
    description: '通过 SSH 只读探测目标机器：主机名、IP、NPU 型号与设备数、Docker 版本。用于把用户给出的地址变成可核对的机器清单；不写远端、不改配置。',
    parameters: {
      type: 'object', required: ['machines'], additionalProperties: false,
      properties: {
        machines: {
          type: 'array', minItems: 1, maxItems: 16, items: {
            type: 'object', required: ['target'], additionalProperties: false,
            properties: {
              target: { ...field, description: '用 list_ascend_ssh_connections 找到的机器 target，或现有 SSH 别名、主机名、IP。' },
              username: { ...field, maxLength: 64, description: '登录账号。使用已配置登录账号的目标时可省略。' },
              port: { type: 'integer', minimum: 1, maximum: 65535, description: '用户明确指定的 SSH 端口。省略时沿用目标的 SSH 配置。' },
              role: { type: 'string', enum: ['prefill', 'decode', 'colocated', 'support'] },
            },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentProbe: result }),
    },
    async execute({ machines }) {
      const records = []
      let backend = null
      for (let index = 0; index < machines.length; index += 4) {
        records.push(...await Promise.all(machines.slice(index, index + 4).map(async (machine) => {
          try {
            const { transport, ...record } = await probe(machine, { run, resolveTarget, ...(rememberProbe && { rememberProbe }) })
            backend ??= transport ?? null
            return record
          } catch (error) {
            return { target: machine.target, username: machine.username, port: machine.port, role: machine.role, reachable: false, error: error.message }
          }
        })))
      }
      return {
        mode: 'probe',
        backend,
        machines: records,
        failed: records.filter((record) => record.reachable === false).length,
      }
    },
  })
}
