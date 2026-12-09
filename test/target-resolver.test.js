import assert from 'node:assert/strict'
import test from 'node:test'
import { createSshTargetResolver } from '../dsh/infrastructure/ssh/ssh-target-resolver.js'

const record = (id, address, port = 22, username = 'root') => ({ id, target: id, address, port, username })

function workbench(records, credential = { password: 'secret' }) {
  return {
    read: (id) => records.find((row) => row.id === id) ?? undefined,
    list: () => records,
    readCredential: (id) => (records.some((row) => row.id === id) ? credential : null),
  }
}

test('已接入工作台的机器可以直接用地址指代，取同一份凭据', () => {
  const resolve = createSshTargetResolver({ configured: new Map(), workbench: workbench([record('ssh-2b1c', '192.168.2.217')]) })
  const byAddress = resolve('192.168.2.217')
  assert.equal(byAddress.hostname, '192.168.2.217')
  assert.equal(byAddress.connectionId, 'ssh-2b1c')
  assert.deepEqual(byAddress.readCredential(), { password: 'secret' })
  const byAlias = resolve('ssh-2b1c')
  assert.equal(byAlias.connectionId, 'ssh-2b1c')
  assert.equal(byAlias.hostname, '192.168.2.217')
})

test('地址指代沿用工作台登记的用户名和端口，端口不一致时拒绝', () => {
  const resolve = createSshTargetResolver({ configured: new Map(), workbench: workbench([record('ssh-2b1c', '192.168.2.217', 2201, 'ubuntu')]) })
  const endpoint = resolve('192.168.2.217', 2201)
  assert.equal(endpoint.user, 'ubuntu')
  assert.equal(endpoint.port, 2201)
  assert.throws(() => resolve('192.168.2.217', 22), /已绑定端口 2201/)
  assert.throws(() => resolve('admin@192.168.2.217'), /已绑定登录账号/)
})

test('地址对应多条工作台记录或没有记录时回退到 ssh-trust 与主机名解析', () => {
  const ambiguous = createSshTargetResolver({
    configured: new Map(),
    workbench: workbench([record('ssh-a', '192.168.2.217'), record('ssh-b', '192.168.2.217', 2201)]),
  })
  const fallback = ambiguous('192.168.2.217')
  assert.equal(fallback.connectionId, undefined)
  assert.equal(fallback.hostname, '192.168.2.217')
  const configured = createSshTargetResolver({ configured: new Map([['a3-1', { hostname: '10.0.0.5', username: 'root', port: 22 }]]) })
  assert.equal(configured('a3-1').hostname, '10.0.0.5')
  assert.throws(() => configured('ssh-ffffffffffffffffffffffffffffffff'), /找不到已接入的 SSH 机器/)
})
