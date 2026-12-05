export const ascendFramework = 'vLLM Ascend'

// The docs parser represents P/D counts as "P:D" internally. Titles can also
// identify a mode without counts; an unclassified heading is not a single instance.
export function officialDeploymentMode({ topology, title = '' } = {}) {
  const counts = typeof topology === 'string' && topology.match(/^(\d+):(\d+)$/)
  if (counts) return `${counts[1]}P${counts[2]}D`
  const explicit = title.match(/\b(\d+)\s*p\s*(\d+)\s*d\b/i)
  if (explicit) return `${explicit[1]}P${explicit[2]}D`
  if (/PD\s*分离|P\s*\/\s*D\s*分离|(?:P\/?D|prefill.decode)\s+disaggregation/i.test(title)) return 'PD 分离'
  if (/单实例|single[- ]instance/i.test(title)) return '单实例'
  if (/共置|colocated/i.test(title)) return '共置部署'
  return ''
}
