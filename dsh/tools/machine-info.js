import { literalIp } from '../shared/machine-addresses.js'

const machineFields = ['target', 'address', 'publicIp', 'privateIp', 'privateIps', 'username', 'port', 'hostname', 'networkInterface', 'networkInterfaces', 'role', 'npuModel', 'npuCount', 'npuCards']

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
    description: '只读查询本机此前保存的 SSH 连接。按当前对话中已确认的地址、端口和账号匹配连接，使用匹配到的 target 进行探测、日志、上传或执行。',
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
  const ip = { type: 'string', maxLength: 45 }
  const networkInterface = { ...hostname, maxLength: 64 }
  return ctx.tools.register({
    name: 'record_ascend_machines',
    description: '用户在当前对话中给出一台或多台目标机器时，逐台提取已知字段，立即在一次调用中同步完整清单到「机器」页。更正部分机器时保留其余机器。仅 target 必填，无需部署方案、SSH 连接或凭据。可补充已核实的探测结果。',
    parameters: {
      type: 'object', required: ['machines'], additionalProperties: false,
      properties: {
        machines: {
          type: 'array', minItems: 1,
          description: '当前会话的全部目标机器。用户一次提供多台时，每台单独作为一项，按提供顺序提交。',
          items: {
            type: 'object', required: ['target'], additionalProperties: false,
            properties: {
              target: { ...address, description: '已接入机器使用 SSH 连接返回的 target，也可登记尚未接入的别名、主机名或 IP。' },
              address: { ...address, description: '已知的实际主机名或 IP。target 本身是实际地址时，也可填入此处。' },
              publicIp: { ...ip, description: '已确认的公网 IPv4 或 IPv6。未知时省略。' },
              privateIp: { ...ip, description: '已确认的内网 IPv4 或 IPv6。P/D 分离时填写业务互联地址。' },
              privateIps: { type: 'array', maxItems: 32, uniqueItems: true, items: ip, description: '检查取得的内网地址候选。' },
              username: { type: 'string', pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$', maxLength: 64 },
              port: { type: 'integer', minimum: 1, maximum: 65535 },
              hostname: { ...hostname, description: '可选的探测主机名。已知 IP 时，工作台使用 IP 作为机器名称。' },
              networkInterface,
              networkInterfaces: { type: 'array', maxItems: 32, uniqueItems: true, items: networkInterface, description: '检查取得的网卡列表。' },
              role: { type: 'string', enum: ['prefill', 'decode', 'colocated', 'support'] },
              npuModel: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$', maxLength: 64 },
              npuCount: { type: 'integer', minimum: 0 },
              npuCards: { type: 'integer', minimum: 0, description: '已核实的物理 NPU 卡数。' },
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
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中登记目标机器。')
      if (new Set(machines.map(({ target }) => target.toLowerCase())).size !== machines.length) {
        throw new Error('请为每台机器提供唯一的 SSH 别名、主机名或 IP。')
      }
      if (machines.some(({ publicIp, privateIp }) => (publicIp !== undefined && !literalIp(publicIp))
        || (privateIp !== undefined && !literalIp(privateIp)) || (publicIp !== undefined && literalIp(publicIp) === literalIp(privateIp)))) {
        throw new Error('公网 IP 和内网 IP 须分别使用有效且不同的 IPv4 或 IPv6 地址。')
      }
      if (machines.some(({ publicIp, privateIps }) => privateIps?.some((ip) => !literalIp(ip) || literalIp(ip) === literalIp(publicIp)))) {
        throw new Error('内网候选地址须使用有效且不同于公网地址的 IPv4 或 IPv6。')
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
