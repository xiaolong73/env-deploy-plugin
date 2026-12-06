import * as codepages from 'xlsx/dist/cpexcel'
import { read, set_cptable, utils } from 'xlsx'
import { validateSshEndpoint } from '../../dsh/domain/ssh-target.js'

set_cptable(codepages)

const MAX_SHEET_ROWS = 1024
const fieldNames = new Map([
  ['address', ['ip', 'ip地址', '主机ip', '地址', 'ssh地址', 'address', 'ip/主机名']],
  ['hostname', ['主机', '主机名', 'host', 'hostname', 'sshhost']],
  ['username', ['用户', '用户名', '账号', '帐号', '登录用户', '登录账号', 'ssh用户名', 'ssh账号', 'user', 'username', 'sshuser', 'sshusername']],
  ['password', ['密码', '口令', '登录密码', 'ssh密码', 'password', 'passwd', 'sshpassword']],
  ['port', ['端口', 'ssh端口', 'port', 'sshport']],
].flatMap(([field, names]) => names.map((name) => [name, field])))

function csvText(bytes) {
  for (const encoding of ['utf-8', 'gb18030']) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes)
    } catch {
      // CSV files exported by Chinese Windows Excel can use GBK without a BOM.
    }
  }
  throw new Error('CSV 附件须使用 UTF-8 或 GB18030 编码。')
}

function sheetCredentials(sheet, sheetNumber) {
  const rows = sheet?.['!data'] ?? []
  const header = rows.findIndex((row) => row?.some((cell) => String(cell?.v ?? '').trim()))
  if (header === -1) return []
  const columns = new Map()
  let duplicate = false
  rows[header].forEach((cell, index) => {
    const label = String(cell?.v ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
    const field = fieldNames.get(label)
    if (!field) return
    if (columns.has(field)) duplicate = true
    columns.set(field, index)
  })
  if (!(columns.has('address') || columns.has('hostname')) || !columns.has('username') || !columns.has('password')) return []
  if (duplicate) throw new Error(`机器信息表的第 ${sheetNumber} 个工作表存在重复列。`)
  if (rows.length > MAX_SHEET_ROWS || (sheet['!fullref'] && utils.decode_range(sheet['!fullref']).e.r >= MAX_SHEET_ROWS)) {
    throw new Error(`机器信息表的第 ${sheetNumber} 个工作表超过 ${MAX_SHEET_ROWS} 行。`)
  }

  return rows.slice(header + 1).flatMap((row, index) => {
    const cell = (field) => row?.[columns.get(field)]
    const value = (field) => String(cell(field)?.v ?? '').trim()
    const fields = [...columns.keys()].map(cell)
    if (fields.every((entry) => !entry?.f && !entry?.F && (entry?.v == null || entry.v === ''))) return []
    const location = `机器信息表的第 ${sheetNumber} 个工作表第 ${header + index + 2} 行`
    if (fields.some((entry) => entry?.f || entry?.F || entry?.t === 'e')) throw new Error(`${location}须填写实际值。`)
    const passwordCell = cell('password')
    const password = String((passwordCell?.t === 'n' ? passwordCell.w ?? passwordCell.v : passwordCell?.v) ?? '')
    if (!password.length || password.length > 1024 || /^\*+$/.test(password)) throw new Error(`${location}的 SSH 密码无效。`)
    const port = value('port')
    if (port && !/^\d{1,5}$/.test(port)) throw new Error(`${location}的 SSH 端口必须填写为数字。`)
    try {
      const endpoint = validateSshEndpoint({ hostname: value('address') || value('hostname'), username: value('username'), port: port ? Number(port) : 22 })
      return [{ ...endpoint, password }]
    } catch (error) {
      throw new Error(`${location}无效。${error.message}`)
    }
  })
}

export function readSshSpreadsheet(bytes, format) {
  const input = format === 'csv' ? csvText(bytes) : bytes
  let workbook
  try {
    workbook = read(input, { type: format === 'csv' ? 'string' : 'array', raw: true, dense: true, sheetRows: MAX_SHEET_ROWS + 1 })
  } catch {
    throw new Error('无法读取机器信息表格，请检查文件格式或是否加密。')
  }
  const credentials = workbook.SheetNames.flatMap((name, index) =>
    workbook.Workbook?.Sheets?.[index]?.Hidden ? [] : sheetCredentials(workbook.Sheets[name], index + 1))
  if (!credentials.length) throw new Error('机器信息表格没有可登录的记录。首行须包含 IP 或主机名、用户名和密码，端口列可选。')
  return credentials
}
