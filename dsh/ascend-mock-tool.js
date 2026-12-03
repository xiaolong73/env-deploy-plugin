import { randomUUID } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { isDeepStrictEqual } from 'node:util'
import { ascendRoot, validAscendVersion } from './ascend-versions.js'
import { validateBashScripts } from './bash-syntax.js'

const string = { type: 'string', minLength: 1 }
const array = (items) => ({ type: 'array', minItems: 1, items })
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const choice = (...values) => ({ type: 'string', enum: values })
const hostName = /^(?=.{1,253}$)[a-z\d](?:[a-z\d_-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d_-]*[a-z\d])?)*$/i
const containerName = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

const machineSchema = object({
  hostname: string,
  address: { ...string, description: '目标的 IPv4、主机名或 SSH 别名。主机名和别名使用模拟 IPv4。' },
  role: { ...choice('prefill', 'decode', 'colocated', 'support'), description: '来自已选拓扑的计划角色，默认 colocated。' },
  nic: { ...string, description: '可选的模拟网卡覆盖值。' },
  npuModel: { ...string, description: '可选的模拟型号，从官方章节的硬件要求选取。' },
  npuCount: { type: 'integer', minimum: 0, maximum: 512, description: '可选的模拟设备数量。' },
}, ['address'])

const planSchema = object({
  docsVersion: string,
  section: string,
  topology: string,
  image: object({ ref: string, action: choice('pull', 'reuse') }),
  weights: object({ source: string, revision: string, format: string, path: string, action: choice('download', 'reuse') }),
  allocations: array(object({ hostname: string, devices: { type: 'array', items: { type: 'integer', minimum: 0 } } })),
  connections: { type: 'array', items: object({ source: string, target: string, type: choice('http', 'kv', 'control'), protocol: string }) },
  review: object({
    hardware: { ...string, description: '选定章节对物理 NPU、可见设备和角色并行度的要求及差异。' },
    artifacts: { ...string, description: '各节点制品一致性、挂载和权重完整性中待核对的条件。' },
    network: { ...string, description: '业务网卡、节点通信、端口或容器冲突中待核对的条件。' },
    acceptance: { ...string, description: '按官方章节确认的角色启动依赖、就绪条件和验收入口。' },
  }, []),
  scripts: array(object({
    name: string,
    hosts: array(string),
    runIn: { ...choice('host', 'container'), description: '在 hosts 指定的机器上运行脚本的位置。host 是目标宿主机，container 是目标机器上的 Docker 容器。' },
    container: { ...string, pattern: containerName.source, description: 'runIn 为 container 时必填，填写该脚本在每台目标机器上使用的 Docker 容器名称。' },
    source: string,
    preview: { ...string, description: '从所选章节改写并绑定目标参数的脚本或配置原文。Bash 脚本使用 .sh 后缀。' },
  }, ['name', 'hosts', 'runIn', 'source', 'preview'])),
}, ['docsVersion', 'section', 'topology', 'image', 'weights', 'scripts'])

const previousPhase = { save_plan: 'inspected', prepare: 'planned', deploy: 'prepared', verify: 'deployed' }
const nextPhase = { save_plan: 'planned', prepare: 'prepared', deploy: 'deployed', verify: 'verified' }

export function inspectMachines(targets) {
  const addresses = targets.map(({ address }) => address.trim())
  if (addresses.some((address) => !isIPv4(address) && (!hostName.test(address) || /^\d+(?:\.\d+){3}$/.test(address)))) {
    throw new Error('请为每台机器填写有效的 IPv4、主机名或 SSH 别名。')
  }
  const occupied = new Set(addresses.map((address) => address.toLowerCase()))
  if (occupied.size !== targets.length) throw new Error('目标地址或主机名应各自唯一。')

  let demoAddress = 10
  const machines = targets.map((target, index) => {
    const connectionTarget = addresses[index]
    const explicitIp = isIPv4(connectionTarget)
    let address = connectionTarget
    if (!explicitIp) {
      while (occupied.has(`192.0.2.${demoAddress}`)) demoAddress++
      if (demoAddress > 254) throw new Error('模拟 IPv4 已用完，请为剩余目标填写 IPv4。')
      address = `192.0.2.${demoAddress++}`
    }
    const role = target.role ?? 'colocated'
    const npuCount = target.npuCount ?? (role === 'support' ? 0 : 8)
    if (role !== 'support' && npuCount < 1) throw new Error('模型节点至少需要一张模拟 NPU。')
    return {
      hostname: target.hostname ?? (explicitIp ? `demo-node-${String(index + 1).padStart(2, '0')}` : connectionTarget),
      target: connectionTarget, address, role, nic: target.nic ?? 'eth0',
      npuModel: target.npuModel ?? (npuCount ? 'Ascend A3' : '无'), npuCount,
    }
  })
  if (new Set(machines.map(({ hostname }) => hostname.toLowerCase())).size !== machines.length) {
    throw new Error('机器主机名应各自唯一。')
  }
  return machines
}

export function validatePlan(plan, machines) {
  const hosts = new Set(machines.map(({ hostname }) => hostname))
  const docsPrefix = `${ascendRoot}${plan.docsVersion}/`
  if (!validAscendVersion(plan.docsVersion) || !plan.section.startsWith(docsPrefix) || !plan.section.includes('#')) {
    throw new Error('请填写已选定的官方文档版本和章节链接。')
  }
  if (!/:(?:[\w][\w.-]*)$|@sha256:[a-f0-9]{64}$/i.test(plan.image.ref) || !plan.weights.path.startsWith('/')) {
    throw new Error('请填写带 Tag 或 Digest 的镜像，以及权重的绝对路径。')
  }
  const topology = /^(\d+)P(\d+)D$/i.exec(plan.topology)
  if (topology && (machines.filter(({ role }) => role === 'prefill').length !== Number(topology[1])
    || machines.filter(({ role }) => role === 'decode').length !== Number(topology[2]))) {
    throw new Error('模拟机器的 Prefill 和 Decode 数量与方案拓扑不一致。')
  }
  for (const script of plan.scripts) {
    if (script.hosts.some((host) => !hosts.has(host))) {
      throw new Error(`脚本 ${script.name} 的目标必须来自当前任务的机器清单。`)
    }
    if (script.runIn !== 'host' && script.runIn !== 'container') {
      throw new Error(`请为脚本 ${script.name} 指定执行位置 host 或 container。`)
    }
    if (script.runIn === 'container' && (typeof script.container !== 'string' || !containerName.test(script.container))) {
      throw new Error(`脚本 ${script.name} 需要有效的 Docker 容器名称。`)
    }
    if (script.runIn === 'host' && script.container !== undefined) {
      throw new Error(`脚本 ${script.name} 在宿主机上运行，需移除容器名称。`)
    }
  }
  if (plan.connections?.some(({ source, target }) => !hosts.has(source) || !hosts.has(target) || source === target)) {
    throw new Error('拓扑连接应指向当前任务中不同的目标机器。')
  }
  if (plan.allocations && (new Set(plan.allocations.map(({ hostname }) => hostname)).size !== machines.length
    || plan.allocations.length !== machines.length || plan.allocations.some(({ hostname, devices }) => {
      const machine = machines.find((item) => item.hostname === hostname)
      return !machine || new Set(devices).size !== devices.length || devices.some((device) => device >= machine.npuCount)
    }))) {
    throw new Error('请为每台机器填写当前方案分配的 NPU 设备编号。')
  }
}

export function registerAscendMockTool(ctx) {
  const jobs = new Map()
  return ctx.tools.register({
    name: 'mock_ascend_deployment',
    description: '为真实 Agent 提供 vLLM Ascend 演练动作。inspect 接收 model 和 machines，每个目标只需 address，返回模拟主机名、IPv4、网卡和 NPU。然后依次调用 save_plan、prepare、deploy、verify。save_plan 对 .sh 文件做本地 Bash 语法检查。prepare 和 deploy 各要求 jobId、confirmed。status 返回当前状态与日志。演练不接受 SSH 凭据，探测与执行结果均为 MOCK。',
    parameters: object({
      action: choice('inspect', 'save_plan', 'prepare', 'deploy', 'verify', 'status'),
      model: string,
      machines: array(machineSchema),
      plan: planSchema,
      jobId: string,
      confirmed: { type: 'boolean', description: '仅在用户明确确认当前 prepare 或 deploy 步骤后设为 true。' },
    }, ['action']),
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
      presentationMeta(_args, job) {
        const plan = jobs.get(job.jobId)?.plan
        return { modelDeployment: plan ? { ...job, plan } : job }
      },
    },
    async execute({ action, model, machines, plan, jobId, confirmed }, { signal } = {}) {
      if (action === 'inspect') {
        if (!model?.trim() || !machines?.length) throw new Error('inspect 需要模型 ID 和机器清单。')
        const inspected = inspectMachines(machines)
        const job = { mode: 'mock', jobId: `mock-${randomUUID()}`, model, machines: inspected, phase: 'inspected', evidence: {}, times: { inspect: Date.now() } }
        job.evidence.inspect = inspected.map(({ hostname, npuCount }) => ({
          hostname, ssh: 'reachable', docker: 'available', npu: npuCount > 0 ? 'healthy' : 'not-applicable',
        }))
        jobs.set(job.jobId, { job, plan: undefined })
        return job
      }

      const entry = jobs.get(jobId)
      if (!entry) throw new Error('未找到该模拟任务。请使用 inspect 返回的 jobId。')
      const { job } = entry
      if (action === 'status') return job
      if ((action === 'prepare' || action === 'deploy') && confirmed !== true) {
        throw new Error('请在对话中取得当前步骤的明确确认。')
      }
      if (action === 'save_plan' && !entry.plan) {
        if (!plan) throw new Error('save_plan 需要完整的部署方案。')
        validatePlan(plan, job.machines)
        const shellScripts = plan.scripts.filter(({ name }) => /\.sh$/i.test(name))
          .map(({ name, preview }) => ({ name, body: preview }))
        await validateBashScripts(shellScripts, signal)
      }
      if (action === 'save_plan' && entry.plan && !isDeepStrictEqual(plan, entry.plan)) {
        throw new Error('当前方案已保存。修改方案时请创建新任务并重新确认。')
      }
      if (job.evidence[action]) return job
      if (job.phase !== previousPhase[action]) throw new Error(`当前模拟阶段为 ${job.phase}，无法执行 ${action}。`)

      switch (action) {
        case 'save_plan':
          entry.plan = plan
          job.evidence.save_plan = { section: plan.section, topology: plan.topology, scripts: plan.scripts.length }
          break
        case 'prepare':
          job.evidence.prepare = job.machines.filter(({ role }) => role !== 'support').map(({ hostname }) => ({
            hostname,
            image: { ...entry.plan.image, status: 'ready' },
            weights: { ...entry.plan.weights, status: 'ready' },
          }))
          break
        case 'deploy':
          job.evidence.deploy = entry.plan.scripts.flatMap(({ name, hosts, runIn, container }, scriptIndex) => hosts.map((hostname) => ({
            hostname, script: name, scriptIndex, runIn, ...(runIn === 'container' ? { container } : {}),
            distribution: 'ok', exitCode: 0, stdout: `MOCK ${name}: step completed`,
          })))
          break
        case 'verify':
          job.evidence.verify = {
            health: { method: 'GET', path: '/health', statusCode: 200 },
            inference: { method: 'POST', path: '/v1/chat/completions', statusCode: 200, model: job.model, output: '模拟推理响应。' },
          }
          break
      }

      job.phase = nextPhase[action]
      job.times[action] = Date.now()
      return job
    },
  })
}
