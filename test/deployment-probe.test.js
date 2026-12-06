import test from 'node:test'
import assert from 'node:assert/strict'
import { registerMachineProbeTool } from '../dsh/tools/machine-probe-tool.js'
import { probeDeployment, validateDeployment } from '../dsh/service/deployment-probe.js'

const register = deps => registerMachineProbeTool({ tools: { register: tool => tool } }, deps)
const machines = [{ target: 'node', port: 2222 }]

test('single-target scope validation runs before resolving or probing any host', async () => {
  let calls = 0
  const tool = register({ probe() { calls++ } })
  for (const deployment of [{}, { command: 'id' }, { modelPath: '/' }, { modelParent: '/etc/conf' }, { modelParent: '/data/../etc' }, { modelPath: '/data//models' }, { modelPath: '/data/models\n' }, { modelPath: '/data/$(id)' }, { modelPath: '/data/m', modelParent: '/data/models' }, { container: '--help' }, { image: 'x;id' }, { imagePrefix: '*' }, { image: 'vllm:1', imagePrefix: 'vllm' }, { servicePort: 65536 }, { servicePort: '8000' }, { npuHbm: 'yes' }]) {
    await assert.rejects(tool.execute({ machines, deployment }), /范围/)
  }
  await assert.rejects(tool.execute({ machines: [...machines,...machines], deployment: { npuHbm: true } }), /单台/)
  assert.equal(calls, 0)
})

test('a task-bound artifact check uses the approved prepare stage and SSH endpoint', async () => {
  const touched = []
  let delivered = false
  const tool = register({
    deploymentTasks: { async assertApproved(owner, taskId, version, _signal, stage) {
      assert.deepEqual([owner, taskId, version, stage], ['owner', 'pd-task', 2, 'prepare'])
      if (!delivered) throw Error('请先完成当前方案的全部脚本分发')
      return { plan: { nodes: [{ target: 'node', port: 2222 }, { target: 'decode' }] } }
    } },
    probe: async (machine) => { touched.push(machine); return { ...machine, reachable: true } },
  })
  const context = { agent: { session: { id: 'owner' } } }
  const request = { taskId: 'pd-task', planVersion: 2, deployment: { image: 'local/vllm:1' }, machines: [{ target: 'node' }] }
  await assert.rejects(tool.execute(request, context), /全部脚本分发/)
  delivered = true
  await assert.rejects(tool.execute({ ...request, machines: [{ target: 'other' }] }, context), /已确认方案/)
  assert.deepEqual(touched, [])
  await tool.execute(request, context)
  assert.deepEqual(touched, [{ target: 'node', port: 2222 }])
})

test('one selected target, exact metadata, socket filter and recycled NPU sample', async () => {
  const seen = []
  const id = `sha256:${'a'.repeat(64)}`
  const tool = register({
    resolveTarget: async () => ({ user: 'ops', port: 2222, transport: 'ssh2' }),
    run: async (target, cmd, opts) => {
      assert.equal(target, 'ops@node'); assert.equal(opts.port, 2222)
      seen.push(cmd)
      if (cmd[0] === 'npu-smi') return '| 0 Ascend910 | OK | 120 54 0 / 0 |\n| 0 0 | 000:00 | 0 0 / 0 1024 / 65536 |'
      if (cmd[1] === 'image') return id
      if (cmd[1] === 'container') return '/chosen running'
      if (cmd[0] === 'ss') return 'LISTEN 0 128 [::]:8000 [::]:*'
      if (cmd[0] === 'python3') return JSON.stringify({status:'present',config:true,tokenizer:false,index:true,shards:3,truncated:false,secret:'do not return'})
      return 'node'
    },
  })
  const result = await tool.execute({ machines, deployment: { image: 'local/vllm:v1', container: 'chosen', servicePort: 8000, modelPath: "/mnt/O'Brien model", npuHbm: true } })
  const d = result.machines[0].deployment
  assert.deepEqual(d.image,{status:'present',id}); assert.deepEqual(d.container,{status:'present',state:'running'})
  assert.deepEqual(d.servicePort,{status:'listening'}); assert.deepEqual(d.npuHbm.devices,[{id:0,usedGiB:1,totalGiB:64}])
  assert.deepEqual(d.modelPath,{status:'present',config:true,tokenizer:false,index:true,shards:3,truncated:false})
  assert.equal(seen.filter(c=>c[0]==='npu-smi').length,1)
  const model = seen.find(c=>c[0]==='python3'); assert.equal(model.at(-1), "'/mnt/O'\\''Brien model'")
  assert.ok(model.includes('-I') && model.includes('-B') && model.includes('-S')); assert.match(model[5],/O_NOFOLLOW/)
  assert.equal(seen.find(c=>c[0]==='ss').at(-1), "'sport = :8000'")
})

test('candidate discovery is bounded, typed and does not echo untrusted output or errors', async () => {
  const result = await probeDeployment({ modelParent:'/mnt/models',imagePrefix:'local/vllm' }, async cmd => cmd[0]==='python3'
    ? '{"status":"sampled","candidates":["model-a"],"truncated":true,"secret":"excluded"}'
    : Array.from({length:9},(_,i)=>`local/vllm:v${i}`).join('\n'))
  assert.deepEqual(result.modelParent,{status:'sampled',candidates:['model-a'],truncated:true})
  assert.equal(result.imagePrefix.candidates.length,8); assert.equal(result.imagePrefix.truncated,true)
  for (const [params, bad] of [[{modelParent:'/mnt/models'},'{"status":"sampled","candidates":["../escape"],"truncated":false}'],[{modelPath:'/mnt/m'},'raw'],[{imagePrefix:'abc'},'unrelated:v1'],[{container:'chosen'},'/other running'],[{servicePort:8000},'LISTEN 0 1 *:999 *:*']]) {
    assert.deepEqual(Object.values(await probeDeployment(params, async()=>bad)),[{status:'unknown'}])
  }
  const params = {image:'vllm:1', modelPath:'/mnt/m',container:'chosen',servicePort:8000,npuHbm:true}
  const errors = await probeDeployment(params,async()=>{throw new Error('secret denied')})
  assert.deepEqual(Object.values(errors),Object.keys(params).map(()=>({status:'unknown'})))
  const missing = await probeDeployment({image:'vllm:1',container:'chosen',servicePort:8000},async c=> {
    if(c[0]==='ss') return ''
    throw Error(`No such ${c[1]}: selected`)
  })
  assert.deepEqual(missing,{image:{status:'absent'},container:{status:'absent'},servicePort:{status:'not-listening'}})
  assert.ok(validateDeployment({modelParent:'/models'}))
})
