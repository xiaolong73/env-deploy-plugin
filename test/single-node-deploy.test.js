import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { registerSingleNodeDeployTool } from '../dsh/tools/single-node-deploy.js'
import { createSingleNodeDeploymentService } from '../dsh/service/single-node-deployment.js'
import { buildSingleNodePlan, checkedLaunch } from '../dsh/domain/single-node-plan.js'

const cfg={target:'registered',model:'org/Qwen',image:'registry.example:5000/ascend:v1',imageId:`sha256:${'b'.repeat(64)}`,weightsPath:'/data/qwen',scriptDirectory:'/opt/ascend/jobs',devices:[2,3],servicePort:9000,containerName:'qwen',preset:'qwen-w8a8-tp2'}
const cid='a'.repeat(64), owner={agent:{session:{id:'one'}}}
function fixture(opts={}) {
  const calls=[],approvals=[]
  const ssh={listConnections:()=>[{target:cfg.target,address:'node',port:22,username:'user'}],resolveTarget:async()=>({hostname:'node',port:22,user:'user'}),
    async upload(target,req,{signal}){calls.push(['upload',req]);assert.equal(req.verify,true);assert.ok(signal);return {destination:req.directory,files:req.files.map(f=>({name:f.name,sha256:createHash('sha256').update(f.body).digest('hex')})),...opts.upload}},
    async run(target,cmd,{port,signal}){calls.push(['run',cmd]);assert.equal(port,22);assert.ok(signal);if(cmd.startsWith('python3')){if(cmd.includes("'prepare' <<")){if(opts.prepareError)throw Error(opts.prepareError);return ''}if(opts.launchError)throw Error(opts.launchError);return cid}if(cmd.startsWith('docker inspect'))return `${cid} true /qwen`;if(cmd.startsWith('docker logs'))return 'Loading weights with private-output';if(cmd.includes('/models')) return opts.notReady?'DSH_NOT_READY':JSON.stringify({data:[{id:opts.listId??cfg.model}]});if(cmd.includes('/completions'))return JSON.stringify({model:opts.model??cfg.model,choices:[{text:opts.text??'Hello!'}]});throw Error('unexpected command')},...opts.ssh}
  const jobs=createSingleNodeDeploymentService({ssh,pollMs:5,deadlineMs:opts.deadlineMs??2000})
  const tool=registerSingleNodeDeployTool({tools:{register:t=>t},approval:{request:async req=>{approvals.push(req.reason);return opts.approval??'allowed-once'}}},{jobs,ssh})
  const preview=()=>tool.execute({action:'preview',...cfg},owner)
  const startPreview=(previewId,caller=owner)=>tool.execute({action:'start',previewId},caller)
  return {tool,jobs,calls,approvals,preview,startPreview,start:async()=>startPreview((await preview()).previewId),end:async id=>{for(let i=0;i<100;i++){const r=jobs.status('one',id);if(r.status!=='running')return r;await delay(5)}throw Error('stalled job')}}
}
test('fixed TP2 preset binds artifacts, mounts, ports and exact foreground arguments',()=>{
 const p=buildSingleNodePlan(cfg,'abc'), b=p.body
 for(const s of ['--entrypoint vllm "$image_id" serve /data/qwen','--pull=never','127.0.0.1:9000:8000',cfg.imageId,'--device /dev/davinci2:/dev/davinci2:rw','type=bind,source=/data,target=/data,readonly','--max-model-len 133120','--speculative-config','qwen3_5_mtp','FULL_DECODE_ONLY','enable_cpu_binding','--dtype bfloat16','--reasoning-parser qwen3','--tensor-parallel-size 2','--quantization ascend','exit 21','exit 26'])assert.ok(b.includes(s),s)
 assert.doesNotMatch(b,/--privileged|docker (stop|rm|pull)|--network host|--trust-remote-code|--allowed-local-media-path|--sysctl/)
 assert.equal(p.sha256,createHash('sha256').update(b).digest('hex'));assert.ok(checkedLaunch(p).includes(p.sha256));assert.match(checkedLaunch(p),/os.execv\('\/bin\/bash',\['bash','-c',b,p,mode\]\)/)
 for(const invalid of [{args:['x']},{scriptDirectory:'/tmp/../opt'},{devices:[1,1]},{tp:1},{quantization:'custom'},{image:'foo;evil'},{imageId:'latest'},{weightsPath:'/data'},{weightsPath:'/etc'},{model:"x'"},{maxModelLen:1024},{dtype:'float16'},{servicePort:1}])assert.throws(()=>buildSingleNodePlan({...cfg,...invalid},'abc'))
})
test('one informed approval then one exclusive upload/launch/inference; scoped job view',async t=>{
 const f=fixture();t.after(()=>f.jobs.dispose());const result=await f.start();const done=await f.end(result.jobId)
 assert.equal(done.status,'succeeded');assert.match(done.evidence,/6 字符/);assert.equal(f.approvals.length,1);assert.ok(f.approvals[0].includes(f.calls[0][1].files[0].body));assert.match(f.approvals[0],/user@node:22/);assert.match(f.approvals[0],/max_tokens=8/)
 assert.equal(f.calls.filter(([k])=>k==='upload').length,1);assert.equal(f.calls.filter(([,c])=>typeof c==='string'&&c.includes('/completions')).length,1)
 assert.equal(f.calls[0][0], 'upload');assert.match(f.calls[1][1], /'prepare' <</);assert.match(f.calls[2][1], /'launch' <</)
 assert.deepEqual(done.events.slice(0, 4).map(({ stage }) => stage), ['approved', 'upload', 'prepare', 'launch'])
 assert.equal(f.jobs.viewStatus(result.jobId),null);assert.equal(f.jobs.viewStatus(result.viewId).status,'succeeded');assert.throws(()=>f.jobs.logs('other',result.jobId));assert.throws(()=>f.jobs.cancel('other',result.jobId));assert.doesNotMatch(f.tool.output.render({},result)[0].text,new RegExp(result.viewId));assert.equal(f.tool.output.presentationMeta({},result).modelDeploymentRunView.viewId,`single:${result.viewId}`)
})
test('denied, malformed or unenrolled target cannot cause remote operations',async t=>{
 const f=fixture({approval:'denied'});t.after(()=>f.jobs.dispose());await assert.rejects(f.start());await assert.rejects(f.tool.execute({action:'start',...cfg,target:'other'},owner));await assert.rejects(f.tool.execute({action:'start',...cfg,password:'nope'},owner));assert.equal(f.approvals.length,1);assert.deepEqual(f.calls,[])
})
for(const [label,overrides,count] of [['wrong path',{upload:{destination:'/etc'}},0],['wrong file',{upload:{files:[{name:'other'}]}},0],['wrong bytes',{upload:{files:[]}},0],['missing image',{prepareError:'远端命令失败（退出码 25）：private-output'},1],['name conflict',{launchError:'远端命令失败（退出码 21）：private-output'},2],['wrong served model',{listId:'other'},5],['wrong inference model',{model:'other'},6],['empty inference',{text:' \n'},6]])test(`fails closed: ${label}`,async t=>{
 const f=fixture(overrides);t.after(()=>f.jobs.dispose());const r=await f.start();const end=await f.end(r.jobId);assert.equal(end.status,'failed');assert.equal(f.calls.filter(([kind])=>kind==='run').length,count);assert.doesNotMatch(JSON.stringify(end),/private-output/);if(label==='name conflict')assert.match(end.evidence,/容器名已被占用/)
 if(label==='missing image'){assert.equal(end.stage,'prepare');assert.match(end.evidence,/本地镜像缺失/)}
})
test('deadline and explicit cancellation abort tracking without cleanup or retry',async t=>{
 for(const cancel of [false,true]){const f=fixture({notReady:true,deadlineMs:35});t.after(()=>f.jobs.dispose());const r=await f.start();await delay(10);if(cancel)f.jobs.cancel('one',r.jobId);const done=await f.end(r.jobId);assert.equal(done.status,cancel?'cancelled':'timed-out');assert.match(done.evidence,/未停止/);assert.equal(f.calls.filter(([k])=>k==='upload').length,1);assert.equal(f.calls.filter(([,c])=>typeof c==='string'&&c.includes("'launch' <<")).length,1);assert.equal(f.calls.some(([,c])=>typeof c==='string'&&c.includes('/completions')),false)}
})

test('preview publishes exact script bytes without approval or remote writes; only its owner may use it once', async t => {
  const f=fixture(); t.after(()=>f.jobs.dispose())
  const preview=await f.preview()
  assert.deepEqual(f.calls,[]); assert.deepEqual(f.approvals,[])
  const script=f.tool.output.presentationMeta({},preview).modelDeploymentSingleNodeScript
  const topology=f.tool.output.presentationMeta({},preview).modelDeploymentSingleNode.topology
  assert.deepEqual(topology.nodes,[{target:cfg.target,address:'node',port:22,role:'colocated',devices:[2,3]}])
  assert.equal(script.previewId,preview.previewId)
  assert.equal(script.endpoint,'user@node:22')
  assert.equal(script.scriptPath,`${cfg.scriptDirectory}/ascend-${preview.previewId}.sh`)
  assert.equal(script.sha256,createHash('sha256').update(script.body).digest('hex'))
  await assert.rejects(f.startPreview(preview.previewId,{agent:{session:{id:'other'}}}))
  await assert.rejects(f.tool.execute({action:'start',previewId:preview.previewId,servicePort:9999},owner))
  assert.deepEqual(f.calls,[]); assert.deepEqual(f.approvals,[])
  const start=f.startPreview(preview.previewId)
  await assert.rejects(f.startPreview(preview.previewId))
  const result=await start
  assert.equal(result.jobId,preview.previewId)
  assert.equal((await f.end(result.jobId)).status,'succeeded')
  assert.equal(f.calls[0][1].files[0].body,script.body)
  assert.match(f.approvals[0],new RegExp(script.sha256))
})

test('rejected approval cannot reuse the preview or run anything remotely', async t => {
  const f=fixture({approval:'denied'}); t.after(()=>f.jobs.dispose())
  const {previewId}=await f.preview()
  await assert.rejects(f.startPreview(previewId))
  await assert.rejects(f.startPreview(previewId))
  assert.equal(f.approvals.length,1); assert.deepEqual(f.calls,[])
  await assert.rejects(f.tool.execute({action:'preview',...cfg,target:'other'},owner))
})
