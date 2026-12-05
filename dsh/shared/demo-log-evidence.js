/** @typedef {import('../../src/client/model').Log} Log */

/** @type {{ id: string, taskId: string, stage: string, logs: Log[] }} */
export const kvTimeoutCase = {
  id: 'kv-transfer-timeout', taskId: 'deploy-20261201-01', stage: 'verify',
  logs: [
    { id: 'log-health', time: '09:49:06.238', machineId: 'node-03', componentId: 'decode', source: '模型服务', stream: 'stdout', level: 'INFO',
      message: '(APIServer pid=2807) INFO 12-01 09:49:06 [httptools_impl.py:485] 10.0.1.11:55218 - "GET /health HTTP/1.1" 200 OK' },
    { id: 'log-probe-ok', time: '09:49:11.150', machineId: 'node-01', componentId: 'proxy', scriptId: 'verify', source: '服务验证', level: 'INFO',
      message: 'Inference probe via Prefill 1 returned HTTP 200.' },
    { id: 'log-prefill-peer', time: '09:49:12.032', machineId: 'node-02', componentId: 'prefill-2', source: '模型服务', stream: 'stdout', level: 'INFO', requestId: 'cmpl-check-02',
      message: '(Worker_TP0 pid=2751) INFO 12-01 09:49:12 [mooncake_connector.py] Produced KV blocks for request cmpl-check-02. Advertised metadata endpoint: 10.0.1.12:30300.' },
    { id: 'log-kv-error', time: '09:49:36.108', machineId: 'node-03', componentId: 'decode', source: '模型服务', stream: 'stdout', level: 'ERROR', requestId: 'cmpl-check-02',
      message: [
        '(Worker_TP0 pid=2861) ERROR 12-01 09:49:36 [mooncake_connector.py:760] Failed to transfer KV cache for request cmpl-check-02: timeout waiting for 10.0.1.12:30300',
        'Traceback (most recent call last):',
        '  File "/vllm-workspace/vllm-ascend/vllm_ascend/distributed/kv_transfer/kv_p2p/mooncake_connector.py", line 751, in _handle_request',
        '    self._transfer_kv_cache_all_groups(req_meta)',
        'TimeoutError: timed out waiting for remote KV metadata',
      ].join('\n') },
    { id: 'log-probe-error', time: '09:49:42.311', machineId: 'node-01', componentId: 'proxy', scriptId: 'verify', source: '服务验证', stream: 'stderr', level: 'ERROR', requestId: 'cmpl-check-02',
      message: 'curl: (28) Operation timed out after 30001 milliseconds with 0 bytes received' },
  ],
}

/** @type {Record<string, { taskId: string, stage: string, logs: Log[] }>} */
export const demoLogCases = {
  [kvTimeoutCase.id]: kvTimeoutCase,
  'npu-out-of-memory': {
    taskId: 'demo-npu-oom', stage: 'deploy',
    logs: [
      { id: 'oom-load', time: '10:04:01.230', machineId: 'node-01', componentId: 'prefill', source: '模型服务', stream: 'stdout', level: 'INFO',
        message: 'Model weights loaded. Initializing KV cache.' },
      { id: 'oom-allocation', time: '10:04:02.214', machineId: 'node-01', componentId: 'prefill', source: '模型服务', stream: 'stderr', level: 'ERROR',
        message: 'RuntimeError: NPU out of memory. Tried to allocate 2.00 GiB on device 0. Available memory: 780 MiB.' },
      { id: 'oom-exit', time: '10:04:02.760', machineId: 'node-01', componentId: 'prefill', scriptId: 'start-prefill', source: '脚本执行', stream: 'stderr', level: 'ERROR',
        message: 'Prefill process exited with code 1 before the health endpoint became ready.' },
    ],
  },
  'image-pull-denied': {
    taskId: 'demo-image-pull-denied', stage: 'prepare',
    logs: [
      { id: 'image-pull-start', time: '10:09:30.020', machineId: 'node-02', source: '镜像拉取', stream: 'stdout', level: 'INFO',
        message: 'Resolving image registry.example.invalid/ascend/vllm-ascend:demo-a3.' },
      { id: 'image-pull-error', time: '10:09:30.491', machineId: 'node-02', source: '镜像拉取', stream: 'stderr', level: 'ERROR',
        message: 'GET /v2/ascend/vllm-ascend/manifests/demo-a3: HTTP 403 DENIED: requested access to the resource is denied.' },
    ],
  },
}
