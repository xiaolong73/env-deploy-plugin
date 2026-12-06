import { ArrowLeft, ArrowRight, ArrowUpRight, Plus, Trash2 } from 'lucide-react'
import {
  imageConfirmed, weightsConfirmed, machineRoleLabels,
  type DeploymentMachine, type DeploymentResources, type ResourceCandidates, type MachineRole,
} from './deployment-preparation'

export function MachineForm({ machines, disaggregated, onChange, onAdd, onRemove, ready, onContinue }: {
  machines: DeploymentMachine[]
  disaggregated: boolean
  onChange: (id: number, update: Partial<DeploymentMachine>) => void
  onAdd: () => void
  onRemove: (id: number) => void
  ready: boolean
  onContinue: () => void
}) {
  return <form onSubmit={(event) => { event.preventDefault(); if (ready) onContinue() }}>
    {machines.map(({ id, address, publicIp, npu, count, nic, role }, index) => <fieldset className="preparation-fields preparation-machine" key={id}>
      <legend>{address.trim() || `机器 ${index + 1}`}</legend>
      <label>{disaggregated ? '业务内网 IPv4' : '机器 IPv4'}<input value={address} required placeholder="10.0.0.11" onChange={(event) => onChange(id, { address: event.target.value })} /></label>
      {disaggregated && <label>公网 IPv4（可选）<input value={publicIp ?? ''} onChange={(event) => onChange(id, { publicIp: event.target.value })} /></label>}
      <label>部署角色<select value={role} onChange={(event) => onChange(id, { role: event.target.value as MachineRole })}>
        {Object.entries(machineRoleLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
      </select></label>
      <label>业务网卡<input value={nic} required placeholder="eth0" onChange={(event) => onChange(id, { nic: event.target.value })} /></label>
      {role !== 'support' && <>
        <label>NPU 型号<input value={npu} required placeholder="例如 Ascend 910B" onChange={(event) => onChange(id, { npu: event.target.value })} /></label>
        <label>可用 NPU 数量<input type="number" min={1} max={512} value={count} required onChange={(event) => onChange(id, { count: event.target.value })} /></label>
      </>}
      {machines.length > 1 && <button className="text-button" type="button" aria-label={`移除机器 ${index + 1}`} onClick={() => onRemove(id)}>
        <Trash2 size={14} />移除机器
      </button>}
    </fieldset>)}
    <footer>
      <button className="secondary-button" type="button" onClick={onAdd}><Plus size={15} />添加机器</button>
      <button type="submit" className="primary-button" disabled={!ready}>确认机器清单 <ArrowRight size={15} /></button>
    </footer>
    {!ready && <p className="small">请完整填写机器信息，使用有效且不重复的 IPv4，并登记方案所需角色。</p>}
  </form>
}

export function ResourcesForm({ resources, candidates, onChange, onBack, onContinue }: {
  resources: DeploymentResources
  candidates: ResourceCandidates
  onChange: (update: Partial<DeploymentResources>) => void
  onBack: () => void
  onContinue: () => void
}) {
  const image = candidates.images.find(({ value }) => value === resources.image)
  const weight = candidates.weights.find(({ value }) => value === resources.weightSource)
  const imagesReady = imageConfirmed(resources)
  const weightsReady = weightsConfirmed(resources)
  return <form onSubmit={(event) => { event.preventDefault(); if (imagesReady && weightsReady) onContinue() }}>
    <fieldset className="preparation-resource">
      <legend>容器镜像</legend>
      <label>获取方式<select value={resources.imageAction} onChange={(event) => onChange({ imageAction: event.target.value as DeploymentResources['imageAction'], imageApproved: false })} required>
        <option value="">选择获取方式</option><option value="pull">拉取指定镜像</option><option value="reuse">复用已存在的镜像</option>
      </select></label>
      {candidates.images.length > 0 && <label>文档中的镜像候选<select value={image?.value ?? ''} onChange={(event) => onChange({ image: event.target.value, imageApproved: false })}>
        <option value="">选择候选或手动填写</option>
        {candidates.images.map(({ value }) => <option key={value}>{value}</option>)}
      </select></label>}
      <label>镜像地址与 Tag 或 Digest<input value={resources.image} placeholder="仓库/镜像:tag" required autoComplete="off"
        onChange={(event) => onChange({ image: event.target.value, imageApproved: false })} /></label>
      {image && <a href={image.url} target="_blank" rel="noreferrer">查看镜像官方出处 <ArrowUpRight size={13} /></a>}
      {!candidates.images.length && <p className="small">当前教程未提取到具体镜像，请填写你核对过的镜像地址与版本。</p>}
      <label className="preparation-confirm"><input type="checkbox" checked={resources.imageApproved}
        onChange={(event) => onChange({ imageApproved: event.target.checked })} />我确认镜像版本、目标硬件和获取方式。</label>
    </fieldset>
    <fieldset className="preparation-resource">
      <legend>模型权重</legend>
      <label>获取方式<select value={resources.weightAction} onChange={(event) => onChange({ weightAction: event.target.value as DeploymentResources['weightAction'], weightApproved: false })} required>
        <option value="">选择获取方式</option><option value="download">下载指定权重</option><option value="reuse">复用机器上已有的权重</option>
      </select></label>
      {resources.weightAction === 'download' && <>
        {candidates.weights.length > 0 && <label>文档中的权重候选<select value={weight?.value ?? ''} onChange={(event) => onChange({ weightSource: event.target.value, weightApproved: false })}>
          <option value="">选择候选或手动填写</option>
          {candidates.weights.map(({ value }) => <option key={value}>{value}</option>)}
        </select></label>}
        <label>权重仓库 HTTPS 地址<input type="url" value={resources.weightSource} autoComplete="off" required placeholder="https://…"
          onChange={(event) => onChange({ weightSource: event.target.value, weightApproved: false })} /></label>
        {weight && <div className="resource-evidence">
          {weight.note && <p className="small">{weight.note}</p>}
          <a href={weight.url} target="_blank" rel="noreferrer">查看权重官方出处 <ArrowUpRight size={13} /></a>
        </div>}
        {!candidates.weights.length && <p className="small">当前教程未提取到权重仓库，请填写你核对过的 HTTPS 地址。</p>}
      </>}
      <div className="preparation-fields">
        <label>权重版本或 Revision<input value={resources.weightRevision} autoComplete="off" required
          placeholder={resources.weightAction === 'reuse' ? '现有权重版本或制品标识' : '版本标签或 commit SHA'}
          onChange={(event) => onChange({ weightRevision: event.target.value, weightApproved: false })} /></label>
        <label>权重格式 / 量化<input value={resources.weightFormat} autoComplete="off" required placeholder="例如 W8A8"
          onChange={(event) => onChange({ weightFormat: event.target.value, weightApproved: false })} /></label>
      </div>
      <label>{resources.weightAction === 'reuse' ? '现有权重绝对路径' : '权重目标绝对路径'}<input value={resources.weightPath} autoComplete="off" required placeholder="/data/models/…"
        onChange={(event) => onChange({ weightPath: event.target.value, weightApproved: false })} /></label>
      <label className="preparation-confirm"><input type="checkbox" checked={resources.weightApproved}
        onChange={(event) => onChange({ weightApproved: event.target.checked })} />我确认权重来源或现有版本、格式及目标路径。</label>
    </fieldset>
    <footer>
      <button className="secondary-button" type="button" onClick={onBack}><ArrowLeft size={15} />修改机器</button>
      <button className="primary-button" type="submit" disabled={!imagesReady || !weightsReady}>继续配置脚本 <ArrowRight size={15} /></button>
    </footer>
    {(!imagesReady || !weightsReady) && <p className="small">请填写镜像的 Tag 或 Digest、权重版本和绝对路径，分别确认两项资源。</p>}
  </form>
}
