import { useState } from 'react'
import { ClipboardCheck, Cpu, Gauge, Target } from 'lucide-react'
import { Badge } from './ui'
import { WorkbenchTabs } from './WorkbenchTabs'

const testTabs = [
  { id: 'accuracy', label: '精度测试', Icon: Target, metrics: ['评测数据集', '评测样本数', '评测得分'] },
  { id: 'performance', label: '性能测试', Icon: Gauge, metrics: ['首 Token 延迟', '输出吞吐量', 'P95 请求延迟'] },
  { id: 'hardware', label: '硬件测试', Icon: Cpu, metrics: ['NPU 设备健康', 'HBM 显存检测', 'NPU 间互联'] },
] as const

type TestTab = (typeof testTabs)[number]['id']

export function TestingPanel() {
  const [active, setActive] = useState<TestTab>('accuracy')
  const selected = testTabs.find(({ id }) => id === active) ?? testTabs[0]
  return <main className="deployment-panel" aria-labelledby="testing-workbench-link">
    <div className="panel-header">
      <WorkbenchTabs label="测试工作台页面" idPrefix="test-tab" panelId="testing-tab-panel"
        tabs={testTabs} active={active} select={setActive} />
    </div>
    <div className="panel-scroll" role="tabpanel" id="testing-tab-panel" aria-labelledby={`test-tab-${active}`}>
      <div className="panel-container">
        <section className="surface" aria-labelledby="test-results-title">
          <header className="card-header">
            <div className="card-title"><ClipboardCheck size={18} aria-hidden="true" /><h2 id="test-results-title">测试结果</h2></div>
            <Badge status="pending">暂无结果</Badge>
          </header>
          <dl className="test-metrics">
            {selected.metrics.map((metric) => <div key={metric}><dt>{metric}</dt><dd><span aria-hidden="true">—</span><span className="sr-only">暂无结果</span></dd></div>)}
          </dl>
        </section>
      </div>
    </div>
  </main>
}
