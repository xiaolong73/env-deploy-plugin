import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { validateSshEndpoint } from '../../domain/ssh-target.js'
import { readSshPassword, saveSshFile } from './ssh-credentials.js'

const targetPattern = /^ssh-[a-f0-9]{32}$/
export const isWorkbenchTarget = (target) => targetPattern.test(target)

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
  const identities = join(directory, 'host-keys')
  const passwords = join(directory, 'passwords')
  const targetPath = (id) => join(targets, `${id}.json`)
  const identityPath = ({ hostname, port }) => join(identities, `${hash([hostname, port])}.json`)
  function read(id) {
    if (!isWorkbenchTarget(id)) return undefined
    const record = readRecord(targetPath(id))
    if (record === undefined) return undefined
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('本机的 SSH 连接配置无效。')
    const { address, port, username, trustSource } = record
    const endpoint = validateSshEndpoint({ hostname: address, port, username })
    if (workbenchTargetId(endpoint) !== id || !['manual', 'known_hosts', 'tofu'].includes(trustSource)) {
      throw new Error('本机的 SSH 连接配置无效。')
    }
    return { id, target: id, address: endpoint.hostname, port, username, trustSource }
  }

  return {
    read,
    identity: (endpoint) => readRecord(identityPath(endpoint)),
    password: (id) => isWorkbenchTarget(id) ? readSshPassword(join(passwords, id)) : null,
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
    save(endpoint, password, identity, observed) {
      const { hostname, port, username } = endpoint
      const target = workbenchTargetId(endpoint)
      const path = identityPath(endpoint)
      for (const folder of [targets, identities, passwords]) mkdirSync(folder, { recursive: true, mode: 0o700 })
      // An enrollment in another Host process may have won the race to set the endpoint's key.
      try {
        saveSshFile(path, JSON.stringify(identity), { exclusive: true })
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      const savedIdentity = readRecord(path)
      if (!savedIdentity?.fingerprints?.includes(observed)) {
        throw new Error(`SSH 主机密钥校验失败：${hostname}:${port}。`)
      }

      const previous = read(target)
      if (previous && (previous.address !== hostname || previous.port !== port || previous.username !== username)) {
        throw new Error('SSH 机器标识冲突。')
      }
      const record = previous ?? { id: target, target, address: hostname, port, username, trustSource: savedIdentity.source }
      saveSshFile(join(passwords, target), password, { secret: true })
      if (!previous) saveSshFile(targetPath(target), JSON.stringify(record))
      return record
    },
  }
}
