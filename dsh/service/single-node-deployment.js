import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { buildSingleNodePlan, checkedLaunch } from '../domain/single-node-plan.js'
import { createInferenceVerifier, inferenceChannelFailure } from './inference-verification.js'

const now = () => new Date().toISOString()
const remoteWarning = '远端可能已有脚本或容器；未停止、删除或自动重跑。'
const launchErrors = new Map([[21,'容器名已被占用'],[22,'所选 NPU 与已有容器冲突'],[23,'权重、配置文件、驱动目录或规范路径校验失败'],[24,'所选 NPU 或管理设备不存在'],[25,'本地镜像缺失或镜像 ID 已变化'],[26,'回环端口不可用'],[30,'脚本路径重定向'],[31,'脚本不是普通文件'],[32,'执行前脚本字节与审批摘要不一致'],[125,'Docker 拒绝创建容器（含端口、名称或设备冲突）'],[126,'容器入口不可执行'],[127,'容器入口不存在']])
function owned(jobs, owner, id) {
  const row = jobs.get(id)
  if (!owner || !row || row.owner !== owner) throw Error('未找到当前会话的部署作业')
  return row
}
function snapshot(r) {
  const { jobId,target,model,containerName,servicePort,status,stage,evidence,createdAt,finishedAt,topology,resourcesPrepared } = r
  return { jobId,target,model,containerName,servicePort,status,stage,evidence,createdAt,finishedAt,topology,resourcesPrepared,events:r.events.map(e=>({...e})) }
}
function note(r, stage, message) {
  r.stage=stage; r.evidence=message
  r.events.push({at:now(),stage,message})
}
function finish(r,status,message) {
  if (r.status!=='running') return
  r.status=status; r.finishedAt=now(); clearTimeout(r.timer); note(r,r.stage,message)
}
export function createSingleNodeDeploymentService({ssh,deadlineMs=20*60_000,pollMs=3000}) {
  const jobs=new Map(), views=new Map()
  let disposed=false
  async function endpoint(plan) {
    const entry=ssh.listConnections().find(c=>c.target===plan.target)
    if (!entry) throw Error('仅允许已登记的 SSH 连接标识')
    const resolved=await ssh.resolveTarget(plan.target,{port:plan.port})
    if (resolved.hostname!==entry.address || resolved.port!==entry.port || resolved.user!==entry.username) throw Error('SSH 连接身份不一致')
    return {hostname:resolved.hostname,port:resolved.port,user:resolved.user}
  }
  async function execute(r,p,approved) {
    const {signal}=r.controller
    const options={port:approved.port,signal}
    const run=(cmd,timeout=30_000)=>{ signal.throwIfAborted(); return ssh.run(p.target,cmd,{...options,timeout}) }
    let fail='SSH 目标与审批不符'
    try {
      if (JSON.stringify(await endpoint(p))!==JSON.stringify(approved)) throw Error()
      signal.throwIfAborted(); fail='上传或回读校验失败'
      note(r,'upload',`排他写入并回读 ${p.scriptPath}`)
      const upload=await ssh.upload(p.target,{directory:p.scriptDirectory,files:[{name:p.name,body:p.body}],verify:true},options)
      if (upload.destination!==p.scriptDirectory || upload.files?.length!==1 || upload.files[0].name!==p.name || upload.files[0].sha256!==p.sha256) throw Error()
      signal.throwIfAborted(); note(r,'prepare','正在检查本地镜像、权重和所选设备')
      fail='本地镜像、权重、设备或脚本校验失败'
      await run(checkedLaunch(p,true))
      signal.throwIfAborted()
      r.resourcesPrepared=true
      note(r,'launch','本地镜像和权重已核对；正在启动容器')
      fail='本地制品、冲突检查、脚本校验或容器启动失败'
      const cid=(await run(checkedLaunch(p))).trim()
      if (!/^[a-f0-9]{64}$/.test(cid)) throw Error()
      const inspect=`docker inspect --format '{{.Id}} {{.State.Running}} {{.Name}}' ${cid}`
      const expected=`${cid} true /${p.containerName}`
      const verifier=createInferenceVerifier({ssh,target:p.target,port:approved.port,signal,baseUrl:`http://127.0.0.1:${p.servicePort}`,model:p.model})
      signal.throwIfAborted(); note(r,'readiness',`容器 ${cid.slice(0,12)} 已启动；检查健康接口与 /v1/models`)
      let readiness
      for (;;) {
        fail='就绪接口请求未完成，请检查 SSH 连接'
        readiness=await verifier.readiness()
        if (readiness.status==='ready') break
        fail=readiness.evidence
        if (!readiness.retryable) throw Error()
        if (r.evidence!==readiness.evidence) note(r,'readiness',readiness.evidence)
        fail='接口尚未就绪，且容器已停止、身份不匹配或 SSH 不可用'
        if ((await run(inspect)).trim()!==expected) throw Error()
        await delay(pollMs,undefined,{signal})
      }
      fail='容器已停止、身份不匹配或 SSH 不可用'
      if ((await run(inspect)).trim()!==expected) throw Error()
      signal.throwIfAborted(); note(r,'verify',`${readiness.evidence}发送一次推理请求。`)
      fail='实际推理请求未完成，请检查 SSH 连接'
      const result=await verifier.infer()
      fail=result.evidence
      if (result.status!=='verified') throw Error()
      fail='推理返回后容器已停止、身份不匹配或 SSH 不可用'
      if ((await run(inspect)).trim()!==expected) throw Error()
      signal.throwIfAborted(); finish(r,'succeeded',`${readiness.evidence}${result.evidence}`)
    } catch (error) {
      if (r.stage==='prepare' || r.stage==='launch') fail=launchErrors.get(Number(/退出码 (\d+)/.exec(String(error?.message))?.[1])) ?? fail
      if (r.stage==='readiness' || r.stage==='verify') fail=inferenceChannelFailure(error) ?? fail
      finish(r,'failed',`${fail}。${remoteWarning}`)
    }
  }
  return {
    async prepare(args) {
      if (disposed) throw Error('部署服务已停止')
      const plan=buildSingleNodePlan(args,randomUUID()), resolved=await endpoint(plan)
      return {plan,endpoint:resolved}
    },
    start(owner,{plan:p,endpoint:approved}) {
      if (!owner || disposed || jobs.has(p.id)) throw Error('作业无效、服务已停止或已启动')
      if (jobs.size>=128) {
        const completed=[...jobs.values()].find(r=>r.status!=='running')
        if (!completed) throw Error('部署作业已达上限')
        jobs.delete(completed.jobId); views.delete(completed.viewId)
      }
      const viewId=randomBytes(32).toString('hex'), controller=new AbortController()
      const r={owner,viewId,controller,jobId:p.id,target:p.target,model:p.model,containerName:p.containerName,servicePort:p.servicePort,
        topology:singleNodeTopology(p,approved),resourcesPrepared:false,status:'running',stage:'approved',evidence:'',createdAt:now(),finishedAt:null,events:[]}
      note(r,'approved','一次审批已通过；不重跑写操作。')
      jobs.set(p.id,r); views.set(viewId,r)
      r.timer=setTimeout(()=>{finish(r,'timed-out',`部署期限已到。${remoteWarning}`);controller.abort()},deadlineMs)
      void execute(r,p,approved)
      return {...snapshot(r),viewId}
    },
    status(owner,id) { const r=owned(jobs,owner,id); return {...snapshot(r),viewId:r.viewId} },
    logs(owner,id) { const r=owned(jobs,owner,id); return {jobId:id,events:snapshot(r).events} },
    viewStatus(id) { const r=views.get(id); return r?snapshot(r):null },
    cancel(owner,id) { const r=owned(jobs,owner,id); finish(r,'cancelled',`已取消本地跟踪。${remoteWarning}`);r.controller.abort();return snapshot(r) },
    dispose() { disposed=true; for(const r of jobs.values()){finish(r,'cancelled',`服务已关闭。${remoteWarning}`);r.controller.abort()} jobs.clear();views.clear() },
  }
}

export function singleNodeTopology(plan, endpoint) {
  return { nodes: [{ target: plan.target, address: endpoint.hostname, port: endpoint.port, role: 'colocated', devices: [...plan.devices] }],
    image: plan.image, weights: plan.weightsPath }
}

export function singleNodeRun(job) {
  const status = ({ unknown: 'disconnected', interrupted: 'disconnected' })[job.status] ?? job.status
  return {
    id: job.jobId, target: job.target, model: job.model, path: `部署 ${job.model} · ${job.stage}`, kind: 'deployment',
    status, deploymentStage: job.stage, stageEvidence: job.evidence, resourcesPrepared: job.resourcesPrepared,
    startedAt: job.createdAt, finishedAt: job.finishedAt ?? undefined,
  }
}
