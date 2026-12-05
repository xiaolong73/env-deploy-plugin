const targetPattern = /^(?:[a-zA-Z0-9_][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/

export function validateTarget(target) {
  if (typeof target !== 'string' || target.length > 253 || !targetPattern.test(target)) {
    throw new Error('请提供有效的 SSH 别名或 user@host。')
  }
  return target
}
