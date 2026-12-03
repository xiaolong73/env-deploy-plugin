import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function validateBashScripts(files, signal) {
  if (!files.length) return
  const cwd = await mkdtemp(join(tmpdir(), 'ascend-bash-check-'))
  const path = join(cwd, 'script.sh')
  try {
    for (const { name, body } of files) {
      signal?.throwIfAborted()
      await writeFile(path, body, { mode: 0o600 })
      let diagnostic
      try {
        const { stderr } = await run('bash', ['--noprofile', '--norc', '-n', path], {
          cwd, signal, timeout: 10_000, env: { ...process.env, BASH_ENV: '', LC_ALL: 'C' },
        })
        // Bash may report an unterminated heredoc without a failing exit code.
        diagnostic = stderr.trim()
      } catch (error) {
        signal?.throwIfAborted()
        if (error.code === 'ENOENT') throw new Error('DSH 运行环境中需要 Bash 做语法检查。')
        diagnostic = error.stderr?.trim() || error.message
      }
      if (diagnostic) {
        throw new Error(`脚本 ${name} 语法检查失败。${diagnostic.replaceAll(path, name).slice(0, 1000)}`)
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}
