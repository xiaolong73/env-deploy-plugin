import { createHash } from 'node:crypto'
import { validateTarget, validateSshPort } from './ssh-target.js'
import { uploadDirectory } from './upload-path.js'

const hash = text => createHash('sha256').update(text).digest('hex')
export const planFields = ['target', 'port', 'model', 'image', 'imageId', 'weightsPath', 'devices', 'servicePort', 'containerName', 'scriptDirectory', 'tp', 'maxModelLen', 'quantization', 'dtype', 'reasoningParser', 'preset']
function text(value, pattern, limit, label) {
  if (typeof value !== 'string' || value.length > limit || /\s/.test(value) || !pattern.test(value)) throw Error(`无效的 ${label}`)
  return value
}
function integer(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) throw Error(`无效的 ${label}`)
  return value
}
function path(value) {
  text(value, /^\/[A-Za-z0-9_./-]+$/, 500, 'Linux 路径')
  if (uploadDirectory(value) !== value) throw Error('路径必须规范化')
  return value
}
export function buildSingleNodePlan(args, id) {
  for (const key of Object.keys(args)) if (!planFields.includes(key)) throw Error(`不支持的部署参数 ${key}`)
  text(id, /^[a-f0-9-]+$/, 64, '任务标识')
  const target = validateTarget(args.target), port = args.port === undefined ? undefined : validateSshPort(args.port)
  const model = text(args.model, /^[a-zA-Z0-9][a-zA-Z0-9._/+\-]*$/, 96, 'model')
  const image = text(args.image, /^(?:[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/)*(?:[a-z0-9][a-z0-9_.-]*)(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?(?:@sha256:[a-f0-9]{64})?$/, 240, '本地镜像')
  const imageId = text(args.imageId, /^sha256:[a-f0-9]{64}$/, 71, '本地镜像 .Id')
  const weightsPath = path(args.weightsPath), scriptDirectory = path(args.scriptDirectory)
  if (!weightsPath.startsWith('/data/')) throw Error('权重必须在 /data 下的独立目录')
  if (!Array.isArray(args.devices) || !args.devices.length || args.devices.length > 16 || new Set(args.devices).size !== args.devices.length) throw Error('设备必须为 1–16 张不重复的物理 NPU')
  const devices = args.devices.map(n => integer(n, 0, 511, 'NPU'))
  const tp = integer(args.tp ?? devices.length, 1, 16, 'tp')
  if (tp !== devices.length) throw Error('tp 必须与所选卡数相同')
  const preset = args.preset
  if (preset !== undefined && preset !== 'qwen-w8a8-tp2') throw Error('不支持的 preset')
  if (preset && (tp !== 2 || (args.maxModelLen !== undefined && args.maxModelLen !== 133120) || (args.dtype !== undefined && args.dtype !== 'bfloat16') || (args.reasoningParser !== undefined && args.reasoningParser !== 'qwen3'))) throw Error('参数与固定 Qwen W8A8 TP2 教程不一致')
  const maxModelLen = integer(args.maxModelLen ?? (preset ? 133120 : 4096), 128, 262144, 'maxModelLen')
  const quantization = args.quantization ?? (preset ? 'ascend' : undefined)
  if (quantization !== undefined && quantization !== 'ascend') throw Error('只支持 Ascend W8A8 权重')
  const dtype = args.dtype ?? (preset ? 'bfloat16' : undefined)
  const reasoningParser = args.reasoningParser ?? (preset ? 'qwen3' : undefined)
  const presetArgs = preset ? ['--data-parallel-size 1 --max-num-seqs 32 --max-num-batched-tokens 16384', '--mm-processor-cache-gb 0 --mm-encoder-tp-mode data --mm-processor-cache-type shm --enable-prefix-caching --gpu-memory-utilization 0.85', `--speculative-config '{"method":"qwen3_5_mtp","num_speculative_tokens":3}'`, `--compilation-config '{"cudagraph_capture_sizes":[1,4,8,12,16,20,24,28,32,36,40,44,48,52,56,60,64,68,72,76,80,84,88,92,96,100,104,108,112,116,120,124,128],"cudagraph_mode":"FULL_DECODE_ONLY"}'`, `--additional-config '{"enable_cpu_binding":true}'`] : []
  if (dtype !== undefined && !['auto','bfloat16','float16'].includes(dtype)) throw Error('不支持的 dtype')
  if (reasoningParser !== undefined && !['deepseek_r1','qwen3'].includes(reasoningParser)) throw Error('不支持的 reasoningParser')
  const servicePort = integer(args.servicePort, 1024, 65535, 'servicePort')
  const containerName = text(args.containerName, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, 63, 'containerName')
  const mounts = ['/data', '/usr/local/Ascend/driver', '/usr/local/dcmi', '/etc/ascend_install.info']
  const nodes = [...devices.map(n => `/dev/davinci${n}`), '/dev/davinci_manager', '/dev/devmm_svm', '/dev/hisi_hdc']
  const launch = ['docker run --detach --pull=never', `--name ${containerName}`, `--publish 127.0.0.1:${servicePort}:8000`, '--shm-size 1g', ...mounts.map(m => `--mount type=bind,source=${m},target=${m},readonly`), '--mount "type=bind,source=$smi,target=/usr/local/bin/npu-smi,readonly"', ...nodes.map(d => `--device ${d}:${d}:rw`), `--env ASCEND_RT_VISIBLE_DEVICES=${devices.join(',')}`, '--env HF_HUB_OFFLINE=1 --env TRANSFORMERS_OFFLINE=1', ...(preset ? ['--env HCCL_BUFFSIZE=512 --env PYTORCH_NPU_ALLOC_CONF=expandable_segments:True'] : []), '--entrypoint vllm "$image_id"', `serve ${weightsPath} --served-model-name ${model} --host 0.0.0.0 --port 8000 --tensor-parallel-size ${tp} --max-model-len ${maxModelLen}`, ...(quantization ? ['--quantization ascend'] : []), ...(dtype ? [`--dtype ${dtype}`] : []), ...(reasoningParser ? [`--reasoning-parser ${reasoningParser}`] : []), ...presetArgs].join(' ')
  const body = [
    '#!/bin/bash', 'set -euo pipefail',
    `test "$(realpath -e -- ${weightsPath})" = ${weightsPath} || exit 23`,
    `test -f ${weightsPath}/config.json || exit 23`,
    `compgen -G '${weightsPath}/*.safetensors' >/dev/null || exit 23`,
    ...mounts.map(m => `test "$(realpath -e -- ${m})" = ${m} || exit 23`),
    `smi=$(realpath -e /usr/local/bin/npu-smi) || exit 23`,
    `[[ $smi =~ ^/usr/local/([a-zA-Z0-9._/-]+/)?npu-smi$ && -f $smi && -x $smi ]] || exit 23`,
    ...nodes.map(d => `test -c ${d} || exit 24`),
    `image_id=$(docker image inspect --format '{{.Id}}' ${image}) || exit 25`,
    `[[ $image_id = ${imageId} ]] || exit 25`,
    'if [[ ${1:-launch} == prepare ]]; then exit 0; fi',
    `names=$(docker container ls -a --format '{{.Names}}')`,
    `if grep -Fxq '${containerName}' <<<"$names"; then exit 21; fi`,
    `ids=$(docker ps -q)`, `for cid in $ids; do`,
    `  assigned=$(docker inspect --format '{{if .HostConfig.Privileged}}ALL{{end}}{{range .HostConfig.Devices}}{{println .PathOnHost}}{{end}}' "$cid")`,
    `  if grep -Exq 'ALL.*|/dev|${devices.map(n=>`/dev/davinci${n}`).join('|')}' <<<"$assigned"; then exit 22; fi`,
    `done`, `python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",${servicePort})); s.close()' || exit 26`, launch, '',
  ].join('\n')
  const name = `ascend-${id}.sh`, scriptPath = `${scriptDirectory}/${name}`, sha256 = hash(body)
  return Object.freeze({id,target,port,model,image,weightsPath,devices:Object.freeze(devices),servicePort,containerName,scriptDirectory,tp,maxModelLen,quantization,preset,name,scriptPath,sha256,body})
}

// Read once, hash and execute the very same bytes (not the path). Never invoke a changed file.
export function checkedLaunch(plan, prepareOnly = false) {
  const mode = prepareOnly ? 'prepare' : 'launch'
  return `python3 - '${plan.scriptPath}' '${plan.sha256}' '${mode}' <<'DSH_EXEC'\nimport os, sys, hashlib, stat\np,expected,mode=sys.argv[1:]\nif os.path.realpath(p)!=p: sys.exit(30)\nfd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)\nif not stat.S_ISREG(os.fstat(fd).st_mode): sys.exit(31)\nwith os.fdopen(fd,'rb') as f: b=f.read(65537)\nif len(b)>65536 or hashlib.sha256(b).hexdigest()!=expected: sys.exit(32)\nos.execv('/bin/bash',['bash','-c',b,p,mode])\nDSH_EXEC`
}
export function approvalText(p, endpoint, deadlineMs) {
  return `开始部署 ${p.model}\n目标：${endpoint.user}@${endpoint.hostname}:${endpoint.port} · 容器 ${p.containerName}\n复用：${p.image}；权重 ${p.weightsPath}（/data 只读）\n设备：${p.devices.join('、')}；TP=${p.tp}；上下文 ${p.maxModelLen}\n访问：http://127.0.0.1:${p.servicePort}/v1（仅宿主机回环）；不停止已有服务。\n验证：模型列表匹配且真实推理生成非空文本才算成功。\n\n${p.preset ? '使用 Qwen W8A8 TP2 预设，依据 v0.30.0 §5.1 示例 3：https://docs.vllm.ai/projects/ascend/zh-cn/v0.30.0/tutorials/models/Qwen3.8-27B.html#51。保留下列固定 MTP、编译和 CPU 绑定参数。' : '无教程预设，不启用 MTP/推测解码或额外编译配置。'} 不启用 trust-remote-code、全文件系统媒体读取或宿主 sysctl 调整。若所选方案要求这些选项，请拒绝。一次审批：${p.target} → ${endpoint.user}@${endpoint.hostname}:${endpoint.port}。只用本地镜像 ${p.image}，不拉取/下载，不停止、替换或清理容器。新建所需目录并排他写入 ${p.scriptPath}，回读 SHA-256 ${p.sha256}，核验后仅执行这些字节：\n${p.body}\n最多 ${Math.ceil(deadlineMs/1000)} 秒检查容器身份和运行状态、读取该新容器 docker logs --tail 5（最多 8192 字节，仅报告固定启动/错误类别，不展示原文）、GET http://127.0.0.1:${p.servicePort}/v1/models；模型 ID 匹配后仅一次 POST /v1/completions (model=${p.model},prompt=Hello,max_tokens=8,temperature=0)，响应须匹配模型且文本非空。取消或超时仅停止跟踪，不代表服务已停止；不自动重试写入。`
}
