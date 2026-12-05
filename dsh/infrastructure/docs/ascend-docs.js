import { access } from 'node:fs/promises'

const bundle = new URL('../../../dist/host/ascend-docs.js', import.meta.url)

export async function loadAscendDocs() {
  // Check the build before importing it so a source checkout gets installation instructions.
  try {
    await access(bundle)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    throw new Error('模型部署插件缺少 dist/host/ascend-docs.js。请在源码目录运行 npm ci 和 npm pack，再用 DSH 安装生成的 .tgz。若通过本地链接加载插件，请先运行 npm ci 和 npm run build。', { cause: error })
  }
  return import(bundle.href)
}
