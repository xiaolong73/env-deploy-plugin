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
            type: 'object', required: ['target', 'username'], additionalProperties: false,
            properties: {
              target: { ...field, description: 'SSH2 使用实际主机名或 IP；OpenSSH 后端也支持已配置的别名。可直接给 user@host。' },
              username: { ...field, maxLength: 64, description: '登录账号，例如 root。' },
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
      const backends = new Set()
      for (let index = 0; index < machines.length; index += 4) {
        records.push(...await Promise.all(machines.slice(index, index + 4).map(async (machine) => {
          try {
            const { transport, ...record } = await probe(machine, { run, resolveTarget, ...(rememberProbe && { rememberProbe }) })
            if (transport) backends.add(transport)
            return record
          } catch (error) {
            return { target: machine.target, username: machine.username, role: machine.role, reachable: false, error: error.message }
          }
        })))
      }
      return {
        mode: 'probe',
        backend: backends.size > 1 ? 'mixed' : [...backends][0] ?? null,
        machines: records,
        failed: records.filter((record) => record.reachable === false).length,
      }
    },
  })
}
