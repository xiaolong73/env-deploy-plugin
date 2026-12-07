import { machineAddressPattern, updateWorkbenchData, validateMachineUpdates } from '../domain/workbench-session.js'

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

export function registerMachineInfoTool(ctx, updateWorkbench) {
  const hostname = { type: 'string', minLength: 1, maxLength: 253, pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.:%-]*$' }
  const address = { ...hostname, pattern: machineAddressPattern.source }
  const ip = { type: 'string', maxLength: 45 }
  const networkInterface = { ...hostname, maxLength: 64 }
  return ctx.tools.register({
    name: 'record_ascend_machines',
    description: '用户给出目标机器时立即在当前会话保存已知字段并同步到「机器」页。首次使用 target 登记。更新使用返回的 id，只提交改变的字段。返回当前机器清单。',
    parameters: {
      type: 'object', required: ['machines'], additionalProperties: false,
      properties: {
        machines: {
          type: 'array', minItems: 1, maxItems: 100,
          description: '本次新增或更新的机器。未提交的机器和字段保留。',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              id: { type: 'string', maxLength: 255, description: '已有机器的稳定 ID。更新时优先提供。' },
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
      presentationMeta: (_args, result) => ({ modelDeploymentMachines: result,
        ...(result.workbenchRevision !== undefined && { modelDeploymentWorkbenchRevision: result.workbenchRevision }) }),
    },
    execute({ machines }, { agent, signal }) {
      if (!agent?.session?.id) throw new Error('请在 DSH 会话中登记目标机器。')
      const patch = { machines: validateMachineUpdates(machines) }
      const result = (snapshot) => ({ source: 'user', machines: Object.values(snapshot.machines),
        ...(snapshot.revision !== undefined && { workbenchRevision: snapshot.revision }) })
      return updateWorkbench ? updateWorkbench(agent.session.id, patch, signal).then(result)
        : result(updateWorkbenchData({}, patch))
    },
  })
}
