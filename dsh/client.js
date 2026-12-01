window.__ModuleLoader__.load({
  id: 'dsh-plugin-model-deployment',
  factory(require) {
    const { createElement } = require('react')
    const namespace = 'modelDeployment'
    const kind = 'model-deployment'
    const id = 'dsh-plugin-model-deployment'
    const labels = {
      zh: { title: '模型部署', description: '查看部署拓扑、脚本、NPU 监控和日志' },
      en: { title: 'Model deployment', description: 'View deployment topology, scripts, NPU metrics, and logs' },
    }

    function Panel({ t }) {
      return createElement('iframe', {
        title: t('title'),
        src: './model-deployment/?embedded=1',
        style: { display: 'block', width: '100%', height: '100%', minHeight: 0, flex: '1 1 0', border: 0, background: '#fff' },
      })
    }

    return {
      inject: ['locale', 'slots', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(namespace, labels))
        const t = ctx.locale.bind(namespace)
        const title = () => t('title')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id,
          kind,
          title,
          keepMounted: true,
          guide: [{ id: kind, order: 45, title, description: () => t('description') }],
        }))
        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: id,
          locale: namespace,
        }, Panel)))
      },
    }
  },
})
