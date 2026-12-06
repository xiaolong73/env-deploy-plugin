import { validateDeployment } from '../service/deployment-probe.js'
import { probeMachine, probeText } from '../service/machine-probe.js'

const field = { type: 'string', minLength: 1, maxLength: 253 }

export function registerMachineProbeTool(ctx, { run, runDetailed, resolveTarget, rememberProbe, probe = probeMachine }) {
  return ctx.tools.register({
    name: 'probe_ascend_machines',
    description: '直接通过 SSH 执行固定的只读命令，获取主机名、IP、NPU、Docker、系统架构和根分区空间。工具返回命令输出与退出码，并更新工作台总览的探测状态。',
    parameters: {
      type: 'object', required: ['machines'], additionalProperties: false,
      properties: {
        deployment: {
          type: 'object', minProperties: 1, additionalProperties: false, description: '只用于单机，按已选范围探测本地制品与启动条件；不拉取、启动或读取文件正文。',
          properties: {
            image: { ...field, maxLength: 240, description: '已选本地镜像名与 tag 或 digest。' },
            imagePrefix: { ...field, maxLength: 240, description: '未知精确镜像时的仓库名前缀，与 image 二选一。最多返回 8 个匹配引用。' },
            modelPath: { ...field, maxLength: 512, description: '已选模型绝对目录，检查 config、tokenizer、索引与 safetensors 文件元数据，不验证内容完整性。' },
            modelParent: { ...field, maxLength: 512, description: '与 modelPath 二选一。只在指定模型父目录的前 64 项中查找直接子目录，最多返回 8 个包含 config.json 的候选。' },
            container: { ...field, maxLength: 128, description: '精确容器名，仅核实存在与状态。' },
            servicePort: { type: 'integer', minimum: 1, maximum: 65535, description: '待核对是否监听的宿主机 TCP 端口，不是 SSH 端口。' },
            npuHbm: { type: 'boolean', description: '是否返回本次 NPU 采样的每设备已用与总 HBM（GiB）。' },
          },
        },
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
      render: (_args, { machines, ...result }) => [{ type: 'text', text: JSON.stringify({
        ...result,
        // Keep the large NPU table in the workbench. The result for the Agent already includes parsed NPU data.
        machines: machines.map(({ checks, ...machine }) => ({
          ...machine, ...(checks && { checks: checks.map(({ stdout, ...check }) =>
            check.command === 'npu-smi info' && check.exitCode === 0 ? check : { ...check, stdout }) }),
        })),
      }) }],
      presentationMeta: (_args, result) => ({ modelDeploymentProbe: result }),
    },
    async execute({ machines, deployment }, { signal } = {}) {
      signal?.throwIfAborted()
      if (deployment !== undefined) {
        if (machines.length !== 1) throw new Error('部署制品探测只支持单台已选机器。')
        validateDeployment(deployment)
      }
      const records = []
      let backend = null
      for (let index = 0; index < machines.length; index += 4) {
        records.push(...await Promise.all(machines.slice(index, index + 4).map(async (machine) => {
          try {
            const { transport, ...record } = await probe(machine, {
              run, resolveTarget, ...(runDetailed && { runDetailed }), ...(rememberProbe && { rememberProbe }),
              ...(deployment && { deployment }), ...(signal && { signal }),
            })
            backend ??= transport ?? null
            return record
          } catch (error) {
            return { target: machine.target, username: machine.username, port: machine.port, role: machine.role,
              reachable: false, error: probeText(error?.message).slice(0, 300) || 'SSH 探测失败' }
          }
        })))
        signal?.throwIfAborted()
      }
      return {
        mode: 'probe',
        backend,
        finishedAt: new Date().toISOString(),
        machines: records,
        failed: records.filter((record) => record.reachable === false).length,
      }
    },
  })
}
