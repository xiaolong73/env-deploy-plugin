const machineFields = ['target', 'address', 'username', 'port', 'hostname', 'networkInterface', 'role', 'npuModel', 'npuCount']

/**
 * 稳定且可读的机器 id。
 *
 * 前端监控页用 `machines.find(B => B.id === selected) ?? machines[0]` 选机器，
 * 并把 id 同时当作采样缓存键。记录里没有 id 时，所有选项的值都是 undefined，
 * 于是无论选哪台都落回第一台——所以这个字段是必需的，不是装饰。
 * target 已被强制唯一（重复会直接报错），因此 id 天然唯一。
 * @param {{ target: string }} machine 目标机器。
 */
export function machineId(machine) {
  return `m-${String(machine.target).toLowerCase()}`
}

export function registerMachineConnectionsTool(ctx, listConnections) {
  return ctx.tools.register({
    name: 'list_ascend_ssh_connections',
    description: '列出用户在机器页接入的 SSH 机器。按用户提供的地址和端口找到准确的 target，把它用于探测、日志、上传或执行。此工具只读取本机连接列表。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        address: { type: 'string', maxLength: 253 },
        port: { type: 'integer', minimum: 1, maximum: 65535 },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    execute({ address, port }, { agent }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中查询已接入的机器。')
      return { machines: listConnections().filter((machine) => (!address || machine.address === address.toLowerCase())
        && (port === undefined || machine.port === port)) }
    },
  })
}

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
              hostname: { ...hostname, description: '探测得到的主机名；用于工作台显示真实机器名。' },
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
      const records = machines.map((machine) => ({
        id: machineId(machine),
        ...Object.fromEntries(
          machineFields.filter((field) => machine[field] !== undefined).map((field) => [field, machine[field]]),
        ),
      }))
      return { source: 'user', machines: records }
    },
  })
}
