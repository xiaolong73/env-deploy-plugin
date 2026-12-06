// No arbitrary command, Docker template, filename, or recursive scan is accepted.
const refPattern = /^[a-z0-9][a-z0-9._:/@-]{0,238}[a-zA-Z0-9_-]$/i
const namePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const candidateLimit = 8
const fields = ['image', 'imagePrefix', 'modelPath', 'modelParent', 'container', 'servicePort', 'npuHbm']
const unknown = () => ({ status: 'unknown' })
const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`

export function validateDeployment(params) {
  const invalid = () => { throw new Error('无效的单机部署探测范围。') }
  if (!params || typeof params !== 'object' || Array.isArray(params) || !Object.keys(params).length || Object.keys(params).some(k => !fields.includes(k))) invalid()
  if (params.image !== undefined && params.imagePrefix !== undefined || params.modelPath !== undefined && params.modelParent !== undefined) invalid()
  for (const key of ['image', 'imagePrefix']) if (key in params && (typeof params[key] !== 'string' || !/^[a-z0-9][a-z0-9._:/@-]{0,239}$/i.test(params[key]) || /\s/.test(params[key]))) invalid()
  for (const key of ['modelPath', 'modelParent']) if (key in params) {
    const p = params[key]
    if (typeof p !== 'string' || p.length > 512 || !p.startsWith('/') || /[\x00-\x1f\x7f]/.test(p)) invalid()
    const parts = p.slice(1).split('/')
    if (parts.some(s => !/^[\p{L}\p{N}][\p{L}\p{N} ._+'-]{0,127}$/u.test(s))) invalid()
    if (parts.length === 1 && !/^(models?|weights|checkpoints)$/i.test(parts[0])) invalid()
    if (/^(etc|proc|sys|dev|run|boot|bin|sbin|lib\d*|usr|root|var)$/i.test(parts[0])) invalid()
  }
  if ('container' in params && (typeof params.container !== 'string' || !namePattern.test(params.container) || /\s/.test(params.container))) invalid()
  if ('servicePort' in params && (!Number.isInteger(params.servicePort) || params.servicePort < 1 || params.servicePort > 65535)) invalid()
  if ('npuHbm' in params && typeof params.npuHbm !== 'boolean') invalid()
  return params
}

// Isolated Python, directory-fd-relative no-follow traversal. Only metadata of
// immediate entries is inspected. No file contents (even config.json) are read.
const modelMetadata = `import os, sys, stat, json, itertools, re
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
mode, path = sys.argv[1:3]
def inspect_dir(fd):
    def regular(name):
        try: return stat.S_ISREG(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode)
        except FileNotFoundError: return False
    with os.scandir(fd) as entries:
        names = [e.name for e in itertools.islice(entries, 257)]
    return dict(config=regular('config.json'), tokenizer=any(regular(n) for n in ('tokenizer.json','tokenizer.model','vocab.json')), index=regular('model.safetensors.index.json'), shards=sum(1 for n in names[:256] if n.endswith('.safetensors') and regular(n)), truncated=len(names)>256)
def collect():
    fd = os.open('/', flags)
    try:
        for part in path[1:].split('/'):
            child = os.open(part, flags, dir_fd=fd); os.close(fd); fd = child
        if mode == 'modelPath': return dict(status='present', **inspect_dir(fd))
        result = []
        with os.scandir(fd) as entries:
            for i,e in enumerate(entries):
                if i >= 64 or len(result) == 8: return dict(status='sampled', candidates=result, truncated=True)
                if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._+-]{0,127}',e.name) or not e.is_dir(follow_symlinks=False): continue
                child = os.open(e.name,flags,dir_fd=fd)
                try:
                    if stat.S_ISREG(os.stat('config.json',dir_fd=child,follow_symlinks=False).st_mode): result.append(e.name)
                except FileNotFoundError: pass
                finally: os.close(child)
        return dict(status='sampled',candidates=result,truncated=False)
    finally: os.close(fd)
try: print(json.dumps(collect()))
except FileNotFoundError: print('{"status":"absent"}')
except OSError: print('{"status":"unknown"}')`

function parseModel(text, mode) {
  if (text.length > 4096) return unknown()
  const r = JSON.parse(text)
  if (r.status === 'absent') return { status: 'absent' }
  if (typeof r.truncated !== 'boolean') return unknown()
  if (mode === 'modelPath' && r.status === 'present' && ['config', 'tokenizer', 'index'].every(k => typeof r[k] === 'boolean') && Number.isInteger(r.shards) && r.shards >= 0 && r.shards <= 256) return { status: 'present', config: r.config, tokenizer: r.tokenizer, index: r.index, shards: r.shards, truncated: r.truncated }
  if (mode === 'modelParent' && r.status === 'sampled' && Array.isArray(r.candidates) && r.candidates.length <= candidateLimit && r.candidates.every(n => typeof n === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(n) && !/\s/.test(n))) return { status: 'sampled', candidates: r.candidates, truncated: r.truncated }
  return unknown()
}

export async function probeDeployment(input, run, npu) {
  const params = validateDeployment(input)
  const result = {}
  for (const [key, value] of Object.entries(params)) {
    try {
      if (key === 'image') {
        const id = (await run(['docker', 'image', 'inspect', '--format', quote('{{.Id}}'), '--', quote(value)])).trim()
        result.image = /^sha256:[a-f0-9]{64}$/.test(id) ? { status: 'present', id } : unknown()
      } else if (key === 'imagePrefix') {
        // Keep the Docker exit status, including daemon/permission failures.
        const cmd = `docker image ls --filter "$1" --format '{{.Repository}}:{{.Tag}}' | awk 'NR<=9'`
        const rows = (await run(['bash','-o','pipefail','-c',quote(cmd),'--',quote(`reference=${value}*`)])).trim().split('\n').filter(Boolean)
        result.imagePrefix = rows.length <= 9 && rows.every(r => refPattern.test(r) && r.startsWith(value)) ? { status: 'sampled', candidates: rows.slice(0, candidateLimit), truncated: rows.length > candidateLimit } : unknown()
      } else if (key === 'modelPath' || key === 'modelParent') {
        result[key] = parseModel(await run(['python3', '-I', '-B', '-S', '-c', quote(modelMetadata), quote(key), quote(value)]), key)
      } else if (key === 'container') {
        const text = (await run(['docker', 'container', 'inspect', '--format', quote('{{.Name}} {{.State.Status}}'), '--', quote(value)])).trim()
        const [name, status, ...extra] = text.split(' ')
        result.container = name === `/${value}` && !extra.length && ['created','running','paused','restarting','removing','exited','dead'].includes(status) ? { status: 'present', state: status } : unknown()
      } else if (key === 'servicePort') {
        const rows = (await run(['ss', '-H', '-ltn', quote(`sport = :${value}`)])).trim()
        result.servicePort = { status: !rows ? 'not-listening' : rows.split('\n').every(row => /^LISTEN\s/.test(row) && row.trim().split(/\s+/)[3]?.endsWith(`:${value}`)) ? 'listening' : 'unknown' }
      } else if (key === 'npuHbm' && value) {
        const devices = npu?.devices ?? []
        result.npuHbm = devices.length && devices.length <= 512 ? { status: 'sampled', devices: devices.map(({ id, memoryUsed, memoryTotal }) => ({ id, usedGiB: memoryUsed, totalGiB: memoryTotal })) } : unknown()
      }
    } catch (error) {
      // Only classify Docker's explicit missing-object diagnostic, never echo stderr.
      const missing = key === 'image' ? /No such image:/i : key === 'container' ? /No such container:/i : null
      result[key] = missing?.test(error?.message ?? '') ? { status: 'absent' } : unknown()
    }
  }
  return result
}
