/** @param {string} text */
export function deploymentModel(text) {
  if (/(?:不要|取消|停止)部署/.test(text)) return null
  const match = text.match(/(?:部署\s*(?:(?:一下|一个)\s*)?(?:模型\s*)?|\bdeploy\s+)([A-Za-z0-9][A-Za-z0-9._/+\-]{0,95})/i)
  const model = match?.[1] ?? text.trim().match(/^(?=[A-Za-z0-9._/+\-]*\d)[A-Za-z0-9][A-Za-z0-9._/+\-]{0,95}$/)?.[0]
  return model?.replace(/\.+$/, '') ?? null
}

/** @param {string} model */
export function deploymentReply(model) {
  return `已创建「${model}」的模拟部署任务。请在右侧「模型部署」审阅 2P1D 方案和社区资料，先确认资源准备，再确认下发脚本并启动服务。`
}

/** @param {string} text */
export function simulationRequested(text) {
  return /(?:模拟|演示)(?:一下)?\s*部署|\bmock\s+deploy\b/i.test(text)
}
