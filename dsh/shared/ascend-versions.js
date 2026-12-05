export const ascendRoot = 'https://docs.vllm.ai/projects/ascend/zh-cn/'
export const officialVersions = ['v0.30.0', 'v0.23.0', 'v0.18.0']

/** @param {string} version */
export function validAscendVersion(version) {
  return /^v\d{1,2}\.\d{1,3}\.\d{1,3}(?:rc\d{1,2})?$/.test(version)
}
