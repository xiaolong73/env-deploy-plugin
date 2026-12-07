import assert from 'node:assert/strict'
import test from 'node:test'
import { inspectedMachineFacts } from '../dsh/domain/ssh-inspection.js'
import { businessInterface } from '../dsh/shared/network-interfaces.js'

test('虚拟网卡与容器网桥不算业务网卡', () => {
  for (const name of ['lo', 'docker0', 'docker_gwbridge', 'br-3f2a1c9d8e7b', 'veth1a2b3c', 'virbr0',
    'cni0', 'flannel.1', 'cali1234abcd', 'kube-ipvs0', 'tunl0', 'vxlan.calico', 'lxdbr0', 'dummy0']) {
    assert.equal(businessInterface(name), false, name)
  }
  for (const name of ['enp23s0f3', 'bond0', 'br0', 'eth0', 'enp0s3']) {
    assert.equal(businessInterface(name), true, name)
  }
})

test('ip -br -4 addr 忽略 docker0 的 172.17.0.1', () => {
  const stdout = [
    'lo               UNKNOWN        127.0.0.1/8 ',
    'docker0          UP             172.17.0.1/16 ',
    'enp23s0f3        UP             192.168.2.217/23 ',
  ].join('\n')
  assert.deepEqual(inspectedMachineFacts('ip -br -4 addr', stdout), {
    privateIps: ['192.168.2.217'],
    networkInterfaces: ['enp23s0f3'],
  })
})

test('ip -4 route get 落在 docker0 时不返回网络字段', () => {
  assert.equal(inspectedMachineFacts('ip -4 route get 10.20.0.12',
    '10.20.0.12 dev docker0 src 172.17.0.1 uid 0\n    cache '), undefined)
})

test('ip -4 route get 命中业务网卡时仍然回填', () => {
  assert.deepEqual(inspectedMachineFacts('ip -4 route get 10.20.0.12',
    '10.20.0.12 via 192.168.2.1 dev enp23s0f3 src 192.168.2.217 uid 0\n    cache '), {
    privateIps: ['192.168.2.217'],
    networkInterfaces: ['enp23s0f3'],
  })
})
