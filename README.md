# DSH 模型部署插件

在 DeepSeek Harness 的会话右侧打开部署工作台。默认场景为「2P1D · 部署中」，node-01 和 node-02 各运行一个 Prefill，node-03 运行 Decode。也可以切换到「单实例 · 待确认」。通过总览、脚本、NPU 监控和日志页面，可以体验演示确认和日志分析，并复制证据到 DSH 对话中。

## 构建与安装

在项目目录执行以下命令，生成 `dsh-plugin-model-deployment-0.1.1.tgz`。打包时会构建并包含前端资源。

```sh
npm ci
npm pack
```

### DSH Desktop

先退出已初始化过的 DSH Desktop，再将安装包添加到 Desktop profile。

```sh


```

macOS 默认安装位置的内置 CLI 可通过 `"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"` 调用。

重启 DSH Desktop，打开一条会话，展开右侧栏，在「开始」页点击「模型部署」。如果侧栏已在其他标签页，可以通过「+」打开「开始」页。

### DSH Web

创建一个新的 Web profile，安装插件后启动。已有 Web profile 时可以直接把包添加到该 profile。

```sh
dsh --profile model-deployment-demo --from-default-profile web --dump-config
dsh plugin --profile model-deployment-demo add ./dsh-plugin-model-deployment-0.1.1.tgz
dsh --profile model-deployment-demo
```

打开终端提供的 DSH Web 入口，用同样的步骤从会话右侧栏打开插件。

## 开发

`npm run dev` 启动独立工作台预览。`npm run build` 生成 DSH Host 加载的 `dist/`，`dsh/client.js` 注册原生右侧栏入口。

这版的部署状态、机器指标、日志、确认和分析均使用模拟数据。面板中的确认只更新本次演示状态。
