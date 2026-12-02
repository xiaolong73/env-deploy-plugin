const machineFields = ['target', 'address', 'username', 'port', 'networkInterface', 'role', 'npuModel', 'npuCount']

export function registerMachineInfoTool(ctx) {
  const hostname = { type: 'string', minLength: 1, maxLength: 253, pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.:%-]*$' }
  const address = { ...hostname, pattern: '^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]*|[a-fA-F0-9]*:[a-fA-F0-9:.]+(?:%[a-zA-Z0-9_.-]+)?)$' }
  return ctx.tools.register({
    name: 'record_ascend_machines',
    description: '将当前会话里已明确的目标机器信息同步到部署工作台。提交当前机器清单，包含已知字段即可。仅记录用户提供的信息，不连接机器。',
    parameters: {
      type: 'object', required: ['machines'], additionalProperties: false,
      properties: {
        machines: {
          type: 'array', minItems: 1, items: {
            type: 'object', required: ['target'], additionalProperties: false,
            properties: {
              target: { ...address, description: '用户提供的 SSH 别名、主机名或 IP。' },
              address: { ...address, description: '使用 SSH 别名时，可补充用户明确给出的主机名或 IP。' },
              username: { type: 'string', pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$', maxLength: 64 },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
              networkInterface: { ...hostname, maxLength: 64 },
              role: { type: 'string', enum: ['prefill', 'decode', 'colocated', 'support'] },
              npuModel: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$', maxLength: 64 },
              npuCount: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta: (_args, result) => ({ modelDeploymentMachines: result }),
    },
    execute({ machines }, { agent }) {
      if (!agent?.session.id) throw new Error('请在 DSH 会话中登记目标机器。')
      if (new Set(machines.map(({ target }) => target.toLowerCase())).size !== machines.length) {
        throw new Error('请为每台机器提供唯一的 SSH 别名、主机名或 IP。')
      }
      const records = machines.map((machine) => Object.fromEntries(
        machineFields.filter((field) => machine[field] !== undefined).map((field) => [field, machine[field]]),
      ))
      return { source: 'user', machines: records }
    },
  })
}
