import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isWorkbenchTarget, validateSshCredential, validateSshEndpoint } from '../../domain/ssh-target.js'
import { readSshPassword, saveSshFile } from './ssh-credentials.js'

function hash(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

export function workbenchTargetId({ hostname, port, username }) {
  return `ssh-${hash([hostname, port, username]).slice(0, 32)}`
}

function readRecord(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw new Error('无法读取本机的 SSH 连接配置。', { cause: error })
  }
}

export function openSshWorkbenchStore(directory, { warn = console.warn } = {}) {
  const targets = join(directory, 'targets')
  const credentials = join(directory, 'credentials')
  const legacyPasswords = join(directory, 'passwords')
  const targetPath = (id) => join(targets, `${id}.json`)
  const credentialPath = (id) => join(credentials, `${id}.json`)
  function read(id) {
    if (!isWorkbenchTarget(id)) return undefined
    const record = readRecord(targetPath(id))
    if (record === undefined) return undefined
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('本机的 SSH 连接配置无效。')
    const { address, port, username } = record
    const endpoint = validateSshEndpoint({ hostname: address, port, username })
    if (workbenchTargetId(endpoint) !== id) {
      throw new Error('本机的 SSH 连接配置无效。')
    }
    return { id, target: id, address: endpoint.hostname, port, username }
  }

  return {
    read,
    readCredential(id) {
      if (!isWorkbenchTarget(id)) return null
      const credential = readRecord(credentialPath(id))
      if (credential !== undefined) return validateSshCredential(credential)
      const password = readSshPassword(join(legacyPasswords, id))
      return password ? { password } : null
    },
    list() {
      let entries
      try {
        entries = readdirSync(targets)
      } catch (error) {
        if (error.code === 'ENOENT') return []
        throw new Error('无法读取本机的 SSH 连接列表。', { cause: error })
      }
      const records = []
      for (const name of entries) {
        if (!name.endsWith('.json')) continue
        const id = name.slice(0, -5)
        if (!isWorkbenchTarget(id)) continue
        try {
          const record = read(id)
          if (record) records.push(record)
        } catch {
          warn(`已跳过无法读取或格式无效的 SSH 连接记录 ${id}。`)
        }
      }
      return records
    },
    save(endpoint, credential) {
      const { hostname, port, username } = endpoint
      const target = workbenchTargetId(endpoint)
      for (const folder of [targets, credentials]) mkdirSync(folder, { recursive: true, mode: 0o700 })
      const previous = read(target)
      if (previous && (previous.address !== hostname || previous.port !== port || previous.username !== username)) {
        throw new Error('SSH 机器标识冲突。')
      }
      const record = previous ?? { id: target, target, address: hostname, port, username }
      saveSshFile(credentialPath(target), JSON.stringify(credential), { secret: true })
      if (!previous) saveSshFile(targetPath(target), JSON.stringify(record))
      return record
    },
  }
}
