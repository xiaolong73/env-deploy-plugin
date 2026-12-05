// Validate the same destination at the tool boundary and in both upload backends.
export function uploadDirectory(destination) {
  if (typeof destination !== 'string' || destination.length > 1024 || !destination.startsWith('/')
    || /[\u0000-\u001f\u007f\\]/.test(destination)) {
    throw new Error('请指定远端已存在的 Linux 绝对目录，例如 /opt/deploy/scripts。')
  }
  const directory = destination.replace(/\/+$/, '')
  if (!directory || directory.slice(1).split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('目标目录不能是根目录，也不能包含空路径段、. 或 ..。')
  }
  return directory
}

export const uploadFileName = /^[a-z\d][a-z\d_.-]*\.sh$/i
