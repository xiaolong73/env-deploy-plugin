import { createSingleNodeDeploymentService, singleNodeRun, singleNodeTopology } from '../service/single-node-deployment.js'

const toolName='deploy_ascend_single_node'
export function registerSingleNodeDeployTool(ctx, deps) {
  const jobs=deps.jobs ?? createSingleNodeDeploymentService(deps)
  const previews=new Map()
  if (!deps.jobs) ctx.effect(()=>()=>{previews.clear();jobs.dispose()})
  return ctx.tools.register({
    name:toolName,
    description:'用户明确选择时使用的本地制品单机快速部署。若用户指定官方教程或希望沿用原文脚本，使用 prepare_ascend_official_scripts。preview 展示插件生成的脚本；start 经审批执行同一预览的字节。',
    parameters:{type:'object',required:['action'],additionalProperties:false,properties:{
      action:{type:'string',enum:['preview','start','status','logs','cancel']},jobId:{type:'string'},
      previewId:{type:'string',description:'start 专用：已生成并展示的脚本预览 ID。不能与部署参数一起提交。'},
      target:{type:'string',description:'已登记的 SSH 连接标识。'},port:{type:'integer',minimum:1,maximum:65535},
      model:{type:'string',description:'期望服务实际返回的模型 ID。'},image:{type:'string',description:'已在目标机器上的镜像名称或 digest。'},
      imageId:{type:'string',pattern:'^sha256:[a-f0-9]{64}$',description:'预检得到的本地 Docker 镜像 .Id，绑定审批。'},
      scriptDirectory:{type:'string',description:'用户指定的远端脚本绝对目录。'},weightsPath:{type:'string',description:'位于 /data/ 下的本地权重目录。'},
      devices:{type:'array',minItems:1,maxItems:16,uniqueItems:true,items:{type:'integer',minimum:0,maximum:511}},
      containerName:{type:'string'},servicePort:{type:'integer',minimum:1024,maximum:65535,description:'仅发布至宿主回环接口。'},
      preset:{type:'string',enum:['qwen-w8a8-tp2'],description:'v0.30.0 §5.1 示例 3 的固定 W8A8 TP2 配置。'},
      tp:{type:'integer',minimum:1,maximum:16},maxModelLen:{type:'integer',minimum:128,maximum:262144},
      quantization:{type:'string',enum:['ascend']},dtype:{type:'string',enum:['auto','bfloat16','float16']},reasoningParser:{type:'string',enum:['deepseek_r1','qwen3']},
    }},
    output:{
      schema:{type:'object',additionalProperties:true},
      render:(_,{viewId,scriptPreview,...result})=>[{type:'text',text:JSON.stringify(result)}],
      presentationMeta:(_,{viewId,scriptPreview,...job})=>scriptPreview?{modelDeploymentSingleNodeScript:scriptPreview,
        modelDeploymentSingleNode:{id:job.previewId,model:job.model,topology:job.topology}}
        :job.createdAt?{modelDeploymentSingleNode:{id:job.jobId,model:job.model,topology:job.topology,run:singleNodeRun(job),
          sampledAt:job.events.at(-1)?.at},...(viewId&&{modelDeploymentRunView:{viewId:`single:${viewId}`}})}:{},
    },
    async execute({action,...args},{agent,callId,signal}) {
      const owner=agent?.session?.id
      if (!owner) throw Error('请在 DSH 会话中使用部署工具')
      signal?.throwIfAborted()
      if (action==='preview') {
        const prepared=await jobs.prepare(args)
        signal?.throwIfAborted()
        const {id:previewId,target,model,scriptPath,sha256,body}=prepared.plan
        const {user,hostname,port}=prepared.endpoint
        const endpoint=`${user}@${hostname.includes(':') ? `[${hostname}]` : hostname}:${port}`
        // The preview result is read-only and replayable in the workbench; execution grants are not.
        if (previews.size>=128) previews.delete(previews.keys().next().value)
        previews.set(previewId,{owner,prepared})
        return {previewId,target,model,endpoint,scriptPath,sha256,status:'preview',location:'POC测试 → 脚本',
          topology:singleNodeTopology(prepared.plan,prepared.endpoint),
          scriptPreview:{previewId,endpoint,scriptPath,sha256,body}}
      }
      if (action==='start') {
        const {previewId}=args
        if (Object.keys(args).length!==1 || typeof previewId!=='string') throw Error('先生成脚本预览；执行只接受 previewId')
        const record=previews.get(previewId)
        if (!record || record.owner!==owner) throw Error('当前会话没有可用的脚本预览，请重新生成')
        // Consume before awaiting approval: no concurrent or automatic reuse, even after denial.
        previews.delete(previewId)
        const {prepared}=record
        const answer=await ctx.approval.request({agent,callId,signal,toolName,reason:prepared.reason})
        if (answer!=='allowed-once') throw Error('部署未获一次性批准')
        signal?.throwIfAborted()
        return jobs.start(owner,prepared)
      }
      if (!['status','logs','cancel'].includes(action) || Object.keys(args).length!==1 || !args.jobId) throw Error('请指定动作及本会话的 jobId')
      return jobs[action](owner,args.jobId)
    },
  })
}
