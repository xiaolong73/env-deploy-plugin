import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { buildSingleNodePlan, checkedLaunch, approvalText } from '../domain/single-node-plan.js'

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
      // Docker stdout/stderr may contain environment values. Only classify locally; never persist raw lines.
      const seen = new Set()
      async function startupMarker() {
        const text=await run(`docker logs --tail 5 ${cid} 2>&1 | tail -c 8192`)
        signal.throwIfAborted()
        const markers=[[/out of memory|\bOOM\b/i,'引擎日志：设备内存不足'],[/traceback|runtimeerror|fatal error/i,'引擎日志：出现异常'],[/loading (model|weights)|loading safetensors/i,'引擎日志：正在加载权重'],[/compil(e|ing)|capturing.*graph/i,'引擎日志：正在编译或捕获计算图'],[/application startup complete|server.*running/i,'引擎日志：服务已启动']]
        for (const [pattern,msg] of markers) if (pattern.test(text) && !seen.has(msg)) {seen.add(msg);note(r,'readiness',msg)}
      }
      const url=`http://127.0.0.1:${p.servicePort}/v1`
      const curl=`curl -q --noproxy '*' --silent --show-error --fail --max-filesize 262144`
      signal.throwIfAborted(); note(r,'readiness',`容器 ${cid.slice(0,12)} 已启动；等待 /v1/models`)
      for (;;) {
        fail='容器已停止、身份不匹配或 SSH 不可用'
        const state=(await run(inspect)).trim()
        await startupMarker()
        if (state!==expected) throw Error()
        // Only transient GET failures are polled; never repeat launch or inference.
        const body=await run(`${curl} --max-time 5 ${url}/models || printf '\\nDSH_NOT_READY'`)
        if (!body.endsWith('DSH_NOT_READY')) {
          fail='就绪响应未列出审批指定的模型 ID'
          if (!JSON.parse(body)?.data?.some(m=>m?.id===p.model)) throw Error()
          break
        }
        await delay(pollMs,undefined,{signal})
      }
      signal.throwIfAborted(); note(r,'verify',`就绪接口已列出 ${p.model}；仅发送一次推理请求`)
      fail='实际推理失败、模型 ID 不匹配或输出为空'
      const payload=JSON.stringify({model:p.model,prompt:'Hello',max_tokens:8,temperature:0})
      const result=JSON.parse(await run(`${curl} --max-time 90 -H 'Content-Type: application/json' --data-binary '${payload}' ${url}/completions`,95_000))
      if (result?.model!==p.model || !Array.isArray(result.choices) || !result.choices.some(c=>typeof c?.text==='string' && c.text.trim())) throw Error()
      if ((await run(inspect)).trim()!==expected) throw Error()
      signal.throwIfAborted(); finish(r,'succeeded',`已验证 ${p.model}：容器身份一致，模型列表与推理响应匹配，实际生成非空文本（${result.choices.find(c=>typeof c?.text==='string' && c.text.trim()).text.trim().length} 字符）。`)
    } catch (error) {
      if (r.stage==='prepare' || r.stage==='launch') fail=launchErrors.get(Number(/退出码 (\d+)/.exec(String(error?.message))?.[1])) ?? fail
      finish(r,'failed',`${fail}。${remoteWarning}`)
    }
  }
  return {
    async prepare(args) {
      if (disposed) throw Error('部署服务已停止')
      const plan=buildSingleNodePlan(args,randomUUID()), resolved=await endpoint(plan)
      return {plan,endpoint:resolved,reason:approvalText(plan,resolved,deadlineMs)}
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
