import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  createMetricsSampler, parseDiskUsage, parseMemInfo, parseNpuSmi,
} from '../dsh/service/metrics-sampler.js'
import { validateTarget } from '../dsh/domain/ssh-target.js'
import { parseRouteDev, probeMachine, sshTargetFor } from '../dsh/service/machine-probe.js'
import { registerMachineProbeTool } from '../dsh/tools/machine-probe-tool.js'
import { metricsResource } from '../dsh/infrastructure/http/metrics-resource.js'

// 真实采集自一台 8 卡 × 2 芯片的 Ascend910 机器（npu-smi 26.2.rc1）。
const fixture = await readFile(new URL('./fixtures/npu-smi-info-a3.txt', import.meta.url), 'utf8')

test('parses the captured npu-smi table into one device per chip', () => {
  const { devices, npuCount, chipCount, names } = parseNpuSmi(fixture)
  assert.equal(devices.length, 16)
  assert.deepEqual(devices.map(({ id }) => id), [...Array(16).keys()])
  assert.equal(npuCount, 8)
  assert.equal(chipCount, 2)
  assert.deepEqual(names, ['Ascend910'])
})

test('reads utilisation, HBM and thermal values from the captured output', () => {
  const [first] = parseNpuSmi(fixture).devices
  assert.equal(first.health, 'healthy')
  assert.equal(first.utilization, 100)
  assert.equal(first.memoryTotal, 64)
  assert.ok(first.memoryUsed > 59 && first.memoryUsed < 61, `unexpected HBM ${first.memoryUsed}`)
  assert.equal(first.temperature, 54)
  assert.ok(first.power > 100)
  assert.equal(first.npu, 0)
  assert.equal(first.chip, 0)
})

test('accepts the second chip of a card and keeps its own reading', () => {
  const device = parseNpuSmi(fixture).devices.find(({ id }) => id === 1)
  assert.ok(device)
  assert.equal(device.health, 'healthy')
  assert.equal(device.power, null) // 第二芯片行功耗为 "-"
  assert.ok(Number.isFinite(device.temperature))
  assert.equal(device.npu, 0)
  assert.equal(device.chip, 1)
})

test('never mistakes the process table for devices', () => {
  const { devices } = parseNpuSmi(fixture)
  assert.equal(devices.length, 16)
  assert.equal(new Set(devices.map(({ id }) => id)).size, 16)
  const withoutProcessTable = fixture.slice(0, fixture.indexOf('| NPU     Chip'))
  assert.equal(parseNpuSmi(withoutProcessTable).devices.length, 16)
  assert.equal(parseNpuSmi('| NPU     Chip              | Process id    |\n| 0       0                 | 1594179       |').devices.length, 0)
})

test('reports unhealthy chips and tolerates a missing power reading', () => {
  const text = [
    '| 0     Ascend910           | Warning       | -                    61                      0    / 0                |',
    '| 0     3                   | 0000:9D:00.0  | 37                   0    / 0                1024/ 65536            |',
  ].join('\n')
  const [device] = parseNpuSmi(text).devices
  assert.equal(device.health, 'warning')
  assert.equal(device.power, null)
  assert.equal(device.temperature, 61)
  assert.equal(device.utilization, 37)
  assert.equal(device.memoryUsed, 1)
  assert.equal(device.memoryTotal, 64)
})

test('rejects ssh targets that could inject options or shell input', () => {
  for (const bad of ['', ' ', 'a;rm -rf /', 'host -oProxyCommand=calc', 'user@host\nid', 'x y', '-oProxyCommand=x']) {
    assert.throws(() => validateTarget(bad), undefined, `expected rejection for ${JSON.stringify(bad)}`)
  }
  assert.equal(validateTarget('root@10.0.0.5'), 'root@10.0.0.5')
  assert.equal(validateTarget('a3-node-01'), 'a3-node-01')
  assert.equal(validateTarget('root@a3-node-01'), 'root@a3-node-01')
})

test('parses host memory and disk usage', () => {
  assert.deepEqual(parseMemInfo('               total        used        free\nMem:          515560       21708      458313\nSwap: 0 0 0'), { total: 503, used: 21 })
  assert.equal(parseMemInfo('garbage'), null)
  assert.deepEqual(parseDiskUsage('Filesystem     1G-blocks  Used Available Use% Mounted on\n/dev/vda1           100G   20G       75G  21% /'), { total: 100, used: 20, available: 75 })
  assert.equal(parseDiskUsage('garbage'), null)
})

test('sampler returns a readable reason instead of empty numbers when ssh fails', async () => {
  const sampler = createMetricsSampler({ run: async () => { throw new Error('SSH 登录失败（退出码 255）') } })
  const sample = await sampler.sample({ target: 'a3-node-01', machineId: 'node-1' })
  assert.equal(sample.status, 'unavailable')
  assert.equal(sample.source, 'sampled')
  assert.equal(sample.collectedAt, null)
  assert.deepEqual(sample.devices, [])
  assert.match(sample.error, /SSH 登录失败/)
})

test('sampler reports unparseable output as unavailable', async () => {
  const sampler = createMetricsSampler({ run: async () => 'bash: npu-smi: command not found' })
  const sample = await sampler.sample({ target: 'a3-node-01', machineId: 'node-1' })
  assert.equal(sample.status, 'unavailable')
  assert.match(sample.error, /npu-smi/)
})

test('sampler builds machine metrics with host details from one sample', async () => {
  let calls = 0
  const run = async (_target, [shell, flag, command]) => {
    calls++
    assert.equal(shell, 'sh')
    assert.equal(flag, '-c')
    assert.match(command, /npu-smi info/)
    assert.match(command, /timeout 2s free -m/)
    assert.match(command, /timeout 2s df -BG \//)
    return [
      fixture, '__DSH_METRICS_MEMORY__', 'Mem: 515560 21708 458313',
      '__DSH_METRICS_DISK__', '/dev/vda1 100G 20G 75G 21% /',
    ].join('\n')
  }
  const sample = await createMetricsSampler({ run }).sample({ target: 'a3-node-01', machineId: 'node-1' })
  assert.equal(calls, 1)
  assert.equal(sample.status, 'current')
  assert.equal(sample.devices.length, 16)
  assert.equal(sample.machineId, 'node-1')
  assert.match(sample.collectedAt, /^\d\d:\d\d:\d\d$/)
  assert.equal(sample.details['主机内存'], '21 / 503 GiB')
  assert.match(sample.details['系统盘'], /^20 \/ 100 GB/)
  assert.equal(sample.details['NPU 拓扑'], '8 卡 × 2 芯片')
})

test('sampler shares a fresh sample across machine IDs and never runs on a bad target', async () => {
  let calls = 0
  const run = async () => { calls++; return fixture }
  const sampler = createMetricsSampler({ run, ttl: 60000 })
  await sampler.sample({ target: 'a3-node-01', machineId: 'node-1' })
  const reused = await sampler.sample({ target: 'a3-node-01', machineId: 'node-2' })
  assert.equal(reused.machineId, 'node-2')
  assert.equal(calls, 1)
  await assert.rejects(() => sampler.sample({ target: 'evil; id', machineId: 'x' }))
  assert.equal(calls, 1)
})

test('manual refresh bypasses the probe cache and shares concurrent reads', async () => {
  let time = 1000
  let calls = 0
  let finish
  const sampler = createMetricsSampler({
    now: () => time, run: async () => { calls++; return new Promise((resolve) => { finish = resolve }) },
  })
  sampler.rememberProbe('root@node', parseNpuSmi(fixture))
  const cached = await sampler.sample({ target: 'root@node', machineId: 'm1' })
  assert.equal(cached.sampledAt, 1000)
  assert.equal(calls, 0)
  const resource = metricsResource(sampler)
  const first = resource(new Request('http://127.0.0.1/model-deployment/metrics?target=root%40node&machineId=m2&refresh=1'))
  const second = sampler.sample({ target: 'root@node', machineId: 'm3' })
  assert.equal(calls, 1)
  time = 2000
  finish(fixture)
  assert.equal((await (await first).json()).sampledAt, 2000)
  assert.equal((await second).machineId, 'm3')
})

test('metrics endpoint is read-only and validates its query', async () => {
  const resource = metricsResource(createMetricsSampler({ run: async () => fixture }))
  const post = await resource(new Request('http://127.0.0.1/model-deployment/metrics', { method: 'POST' }))
  assert.equal(post.status, 405)
  const bad = await resource(new Request('http://127.0.0.1/model-deployment/metrics?target=a%3Brm'))
  assert.equal(bad.status, 400)
  const ok = await resource(new Request('http://127.0.0.1/model-deployment/metrics?target=a3-node-01&machineId=m1'))
  assert.equal(ok.status, 200)
  const body = await ok.json()
  assert.equal(body.machineId, 'm1')
  assert.equal(body.devices.length, 16)
})

test('metrics requests and cached samples distinguish SSH ports for the same target', async () => {
  const ports = []
  const sampler = createMetricsSampler({ run: async (target, _command, { port }) => {
    assert.equal(target, 'ops@node')
    ports.push(port)
    return fixture
  } })
  const resource = metricsResource(sampler)
  const request = (port) => resource(new Request(`http://localhost/metrics?target=ops@node&machineId=m1&port=${port}`))
  const invalid = await request(65536)
  assert.equal(invalid.status, 400)
  assert.match((await invalid.json()).error, /SSH 端口/)

  const samples = await Promise.all([request(22), request(2222), request(2222)])
  for (const sample of samples) assert.equal((await sample.json()).devices.length, 16)
  await request(2222)
  assert.deepEqual(ports, [22, 2222])
})

test('probe accepts an explicit login user or a configured SSH2 target', () => {
  assert.equal(sshTargetFor({ target: 'node-alias' }), 'node-alias')
  assert.equal(sshTargetFor({ target: '10.0.0.5', username: 'root' }), 'root@10.0.0.5')
  assert.equal(sshTargetFor({ target: 'root@10.0.0.5' }), 'root@10.0.0.5')
  assert.throws(() => sshTargetFor({ target: 'a;id', username: 'root' }))
})

test('probe builds a machine record from read-only commands only', async () => {
  const run = async (target, [command, ...rest], { port }) => {
    assert.equal(target, 'root@a3-alias')
    assert.equal(port, 2222)
    if (command === 'hostname' && rest.length === 0) return 'a3-node-01' + String.fromCharCode(10)
    if (command === 'hostname') return '10.0.0.5 192.168.1.9 '
    if (command === 'npu-smi') return fixture
    return '24.0.7'
  }
  const sampler = createMetricsSampler({ run: () => assert.fail('first monitor read should reuse the probe') })
  const record = await probeMachine({ target: 'a3-alias', role: 'colocated' }, {
    run, rememberProbe: sampler.rememberProbe,
    async resolveTarget(target) {
      assert.equal(target, 'a3-alias')
      return { user: 'root', port: 2222, transport: 'ssh2' }
    },
  })
  assert.equal(record.hostname, 'a3-node-01')
  assert.equal(record.address, '10.0.0.5')
  assert.equal(record.npuCount, 16)
  assert.equal(record.npuCards, 8)
  assert.equal(record.npuModel, 'Ascend910')
  assert.equal(record.docker, '24.0.7')
  assert.equal(record.port, 2222)
  assert.equal(record.ssh, 'root@a3-alias')
  assert.equal(record.username, 'root')
  assert.equal(record.reachable, true)
  const warm = await sampler.sample({ target: record.ssh })
  assert.equal(warm.devices.length, 16)
  const warmOnPort = await sampler.sample({ target: record.ssh, port: 2222 })
  assert.equal(warmOnPort.devices.length, 16)
})

test('an explicit probe port warms only that port and is passed to every SSH command', async () => {
  const sampler = createMetricsSampler({ run: async (_target, _command, { port }) => {
    assert.equal(port, undefined)
    throw new Error('默认端口没有样本')
  } })
  const record = await probeMachine({ target: 'node', username: 'ops', port: 2222 }, {
    resolveTarget: async (target, { port }) => {
      assert.equal(target, 'ops@node')
      assert.equal(port, 2222)
      return { user: 'ops', port, transport: 'ssh2' }
    },
    run: async (target, [command], { port }) => {
      assert.equal(target, 'ops@node')
      assert.equal(port, 2222)
      return command === 'npu-smi' ? fixture : 'node'
    },
    rememberProbe: sampler.rememberProbe,
  })
  assert.equal(record.port, 2222)
  assert.equal((await sampler.sample({ target: record.ssh, port: 2222 })).devices.length, 16)
  assert.match((await sampler.sample({ target: record.ssh })).error, /默认端口没有样本/)
})

test('probe reports unreachable machines instead of inventing numbers', async () => {
  const run = async () => { throw new Error('SSH 登录失败') }
  const record = await probeMachine({ target: '10.0.0.6', username: 'root' }, { run, resolveTarget: async () => ({ port: 2222, transport: 'ssh2' }) })
  assert.equal(record.reachable, false)
  assert.match(record.error, /SSH 登录失败/)
  assert.equal(record.npuCount, undefined)
})
test('takes the egress interface from ip route output', () => {
  assert.equal(parseRouteDev('1.1.1.1 via 10.0.0.1 dev eth0 src 10.0.0.5 uid 0'), 'eth0')
  assert.equal(parseRouteDev('1.1.1.1 dev bond0 src 192.168.1.9'), 'bond0')
  assert.equal(parseRouteDev('nothing here'), null)
})

test('probes NICs without an IPv4 default route and resolves npu-smi outside the SSH PATH', async () => {
  const record = await probeMachine({ target: 'node' }, {
    resolveTarget: async () => ({ hostname: '93.184.216.34', port: 22, user: 'ops' }),
    async runDetailed(_target, command) {
      if (command[0] === 'npu-smi') return { exitCode: 127, stderr: 'npu-smi: not found' }
      if (command[0] === '/usr/local/bin/npu-smi') return { exitCode: 0, stdout: fixture }
      if (command.includes('route')) return { exitCode: 2, stderr: 'Network is unreachable' }
      if (command.includes('addr')) return { exitCode: 0, stdout: '4: bond0.80@bond0 inet 10.0.0.10/24 scope global bond0.80\n4: bond0.80@bond0 inet6 2001:db8::10/64 scope global\n' }
      return { exitCode: 0, stdout: '' }
    },
  })
  assert.equal(record.connectionAddress, '93.184.216.34')
  assert.equal(record.publicIp, '93.184.216.34')
  assert.equal(record.privateIp, '10.0.0.10')
  assert.equal(record.networkInterface, 'bond0.80')
  assert.deepEqual(record.networkInterfaces, ['bond0.80'])
  assert.equal(record.npuCount, 16)
  assert.equal(record.npuCards, 8)
})
test('machine probe batches at most four targets and reports SSH2', async () => {
  let running = 0
  let peak = 0
  const run = () => assert.fail('mock probe does not execute SSH')
  const resolveTarget = () => assert.fail('mock probe does not resolve SSH targets')
  const tool = registerMachineProbeTool({ tools: { register: (definition) => definition } }, {
    run, resolveTarget,
    async probe(machine, options) {
      assert.deepEqual(options, { run, resolveTarget })
      peak = Math.max(peak, ++running)
      await Promise.resolve()
      running--
      if (machine.target === 'node-1') throw new Error('unreachable')
      return { ...machine, reachable: true, transport: 'ssh2' }
    },
  })
  const machines = Array.from({ length: 5 }, (_, index) => ({ target: `node-${index}`, username: 'root' }))
  const result = await tool.execute({ machines })
  assert.equal(result.backend, 'ssh2')
  assert.ok(result.machines.every((record) => !Object.hasOwn(record, 'transport')))
  assert.equal(peak, 4)
  assert.equal(result.failed, 1)
  assert.deepEqual(result.machines.map(({ target }) => target), machines.map(({ target }) => target))
})
