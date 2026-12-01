import { useMemo, useState } from 'react'
import {
  Background, Controls, Handle, MarkerType, Position, ReactFlow,
  type Edge, type Node, type NodeProps, type NodeTypes,
} from '@xyflow/react'
import { Activity, ArrowUpRight, Cpu, Network, Server, Terminal, X } from 'lucide-react'
import type { Component, Connection, DeploymentPlan, DeploymentRuntime, Destination, Machine, Status } from './model'
import { Badge } from './ui'
import '@xyflow/react/dist/style.css'

type TopologyNode = Node<{
  component: Component
  status: Status
  machines: Machine[]
  isRouter: boolean
  onSelect: (id: string) => void
}, 'component'>

const componentStatus = { success: '运行中', running: '启动中', warning: '需关注', pending: '待部署' }

function ComponentNode({ data }: NodeProps<TopologyNode>) {
  const { component, status, machines, isRouter, onSelect } = data
  const Icon = isRouter ? Network : Cpu
  const npuCount = component.placements.reduce((count, placement) => count + placement.devices.length, 0)
  const hosts = component.placements.map((placement) =>
    machines.find((machine) => machine.id === placement.machineId)?.hostname ?? placement.machineId)
  return (
    <div className={`topology-node node-${status}`}>
      <Handle type="target" position={Position.Top} id="top" />
      <Handle type="target" position={Position.Left} id="left" />
      <Handle type="target" position={Position.Right} id="right-target" />
      <Handle type="target" position={Position.Bottom} id="bottom-target" />
      <Handle type="source" position={Position.Top} id="top-source" />
      <Handle type="source" position={Position.Bottom} id="bottom" />
      <Handle type="source" position={Position.Right} id="right" />
      <Handle type="source" position={Position.Left} id="left-source" />
      <button type="button" className="node-button nopan nodrag" onClick={() => onSelect(component.id)} aria-label={`查看 ${component.name} 组件`}>
        <span className="node-title">
          <span className="node-symbol"><Icon size={17} /></span>
          <span><strong>{component.name}</strong><small>{component.role}</small></span>
          <ArrowUpRight className="node-arrow" size={14} />
        </span>
        <span className="node-meta">
          <span title={hosts.join('、')}><Server size={12} />{hosts.length > 1 ? `${hosts.length} 台机器` : hosts[0] ?? '待分配'}</span>
          <span><Cpu size={12} />{npuCount} NPU</span>
        </span>
        <Badge status={status}>{componentStatus[status as keyof typeof componentStatus]}</Badge>
      </button>
    </div>
  )
}

const nodeTypes: NodeTypes = { component: ComponentNode }
const nodeWidth = 210
const nodeHeight = 114
const connectionName = { http: 'HTTP', kv: 'KV Cache', control: '控制通信' }

function createLayout(components: Component[], connections: Connection[]) {
  const dependencies = new Map(components.map((component) => [component.id, 0]))
  const downstream = new Map<string, string[]>()
  const depths = new Map<string, number>()
  for (const { source, target, type } of connections) {
    if (type === 'kv' || !dependencies.has(source) || !dependencies.has(target) || source === target) continue
    downstream.set(source, [...(downstream.get(source) ?? []), target])
    dependencies.set(target, (dependencies.get(target) ?? 0) + 1)
  }

  const queue = components.filter((component) => dependencies.get(component.id) === 0).map((component) => component.id)
  for (let index = 0; index < queue.length; index++) {
    const source = queue[index]
    for (const target of downstream.get(source) ?? []) {
      depths.set(target, Math.max(depths.get(target) ?? 0, (depths.get(source) ?? 0) + 1))
      const remaining = (dependencies.get(target) ?? 1) - 1
      dependencies.set(target, remaining)
      if (remaining === 0) queue.push(target)
    }
  }

  const layers = new Map<number, Component[]>()
  for (const component of components) {
    const depth = depths.get(component.id) ?? 0
    const layer = layers.get(depth) ?? []
    layer.push(component)
    layers.set(depth, layer)
  }
  return new Map([...layers.keys()].sort((a, b) => a - b).flatMap((depth, row) => {
    const layer = layers.get(depth) ?? []
    return layer.map((component, column) => [
      component.id,
      { x: (column - (layer.length - 1) / 2) * 318 - nodeWidth / 2, y: row * 164 },
    ] as const)
  }))
}

export function Topology({ plan, runtime, navigate }: { plan: DeploymentPlan; runtime: DeploymentRuntime; navigate: (destination: Destination) => void }) {
  const [selectedId, setSelectedId] = useState<string>()
  const positions = useMemo(() => createLayout(plan.components, plan.connections), [plan.components, plan.connections])
  const selected = plan.components.find((component) => component.id === selectedId)
  const types = [...new Set(plan.connections.map((connection) => connection.type))]
  const nodes: TopologyNode[] = plan.components.map((component) => ({
    id: component.id,
    position: positions.get(component.id) ?? { x: 0, y: 0 },
    type: 'component',
    width: nodeWidth,
    height: nodeHeight,
    data: {
      component,
      status: runtime.componentStatuses[component.id] ?? 'pending',
      machines: plan.machines,
      isRouter: plan.connections.some((connection) => connection.source === component.id && connection.type === 'http'),
      onSelect: (id) => setSelectedId((current) => current === id ? undefined : id),
    },
  }))
  const edges: Edge[] = plan.connections.flatMap((connection) => {
    const source = positions.get(connection.source)
    const target = positions.get(connection.target)
    if (!source || !target) return []
    const horizontal = source.y === target.y
    const forwards = horizontal ? source.x <= target.x : source.y < target.y
    const status = runtime.connectionStatuses[connection.id] ?? 'pending'
    const color = connection.type === 'kv' ? '#82531d' : connection.type === 'control' ? '#6843a6' : '#2d5fca'
    return [{
      id: connection.id, source: connection.source, target: connection.target,
      sourceHandle: horizontal ? forwards ? 'right' : 'left-source' : forwards ? 'bottom' : 'top-source',
      targetHandle: horizontal ? forwards ? 'left' : 'right-target' : forwards ? 'top' : 'bottom-target',
      type: horizontal ? 'straight' : 'smoothstep',
      pathOptions: { borderRadius: 10 },
      label: connection.protocol,
      style: { stroke: color, strokeWidth: 1.55, strokeDasharray: status === 'success' ? undefined : '5 5', opacity: status === 'pending' ? 0.63 : 0.84 },
      markerEnd: { type: MarkerType.ArrowClosed, color, width: 15, height: 15 },
      labelStyle: { fill: color, fontSize: 11, fontWeight: 600 },
      labelBgStyle: { fill: 'var(--canvas)', fillOpacity: 1 },
      labelBgPadding: [7, 4],
      labelBgBorderRadius: 5,
      focusable: false,
    }]
  })

  return <section className="surface topology-card" id="topology" aria-labelledby="topology-title">
    <header className="card-header">
      <div className="card-title"><Network size={18} /><h3 id="topology-title">部署拓扑</h3></div>
      <span className="version-chip">方案 {plan.version}</span>
    </header>
    <div className="topology-canvas">
      {nodes.length > 0 ? <ReactFlow<TopologyNode, Edge>
        key={`${plan.id}-${plan.version}`}
        aria-label="部署组件拓扑"
        colorMode="light"
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        elementsSelectable={false}
        zoomOnScroll={false}
        minZoom={0.25}
        maxZoom={1.65}
        fitView
        fitViewOptions={{ padding: 0.084, minZoom: 0.25, maxZoom: 1.05 }}
        onPaneClick={() => setSelectedId(undefined)}
      >
        <Background gap={17} size={1.1} color="#cfd3d6" />
        <Controls position="top-right" showInteractive={false} aria-label="拓扑缩放" />
      </ReactFlow> : <div className="empty">部署方案中暂无组件</div>}
      {selected && <div className="topology-detail">
        <div className="topology-detail-title">
          <strong>{selected.name}</strong><small>{selected.endpoint}</small>
          <button className="icon-button" aria-label="关闭组件详情" onClick={() => setSelectedId(undefined)}><X size={15} /></button>
        </div>
        {selected.placements.map((placement) => <button key={placement.machineId} className="text-button" onClick={() => navigate({ tab: 'monitoring', machineId: placement.machineId })}><Activity size={14} />{placement.machineId} 监控</button>)}
        <button className="text-button" onClick={() => navigate({ tab: 'logs', filter: { componentId: selected.id } })}><Terminal size={14} />查看组件日志</button>
      </div>}
    </div>
    <div className="topology-footer">
      <div className="connection-legend">
        {types.map((type) => <span key={type}><i className={`legend-line line-${type}`} />{connectionName[type]}</span>)}
        <span><i className="legend-line line-pending" />未就绪</span>
      </div>
      <span className="small quiet">点击组件查看监控和日志</span>
    </div>
  </section>
}
