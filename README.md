# DSH 模型部署插件

在 DeepSeek Harness 的会话右侧打开部署工作台。默认场景为「2P1D · 验证中」，node-01 和 node-02 各运行一个 Prefill，node-03 运行 Decode。也可以切换到「单实例 · 待确认」。通过总览、脚本、NPU 监控和日志页面，可以体验演示确认和日志分析，并复制证据到 DSH 对话中。

总览把部署进度放在拓扑图上方。顶部可以在「部署工作台」和「测试工作台」之间切换。测试工作台包含精度测试、性能测试和硬件测试，当前提供结果展示界面。

运行日志保留模拟 vLLM 输出的进程前缀和多行堆栈，并显示宿主、组件、来源及 stdout 或 stderr。

## 查询官方部署方案

在项目目录运行 `npm run demo:dsh`，会用隔离的 DSH Web 配置启动「模型部署助手」。在安装了插件的 DSH Desktop 中，也可在会话底部的模型选择器中选择它。

首次打开 DSH Web 时，按提示选择一个工作区。如果发送后仍停在新会话页，点左栏刚生成的「模型部署助手」会话。

1. 在对话框发送「帮我部署 DeepSeek-V4.1-Flash 模型」。先选择 vLLM Ascend 中文文档版本，再从该版本的教程中选择部署方案。快捷版本为 v0.30.0、v0.23.0、v0.18.0，也可输入其他已发布的版本。
2. 右侧自动打开「填写目标机器」。填写每台机器的主机名、IPv4、角色、网卡和可用 NPU 型号及数量。
3. 分别确认镜像和权重。选择镜像拉取或复用，核对具体 Tag 或 Digest。选择权重下载或复用，填入权重的来源或已有版本、格式及目标路径。官方候选附带原文章节链接。
4. 选择部署片段，把识别到的节点和网卡参数绑定到已确认的机器。确认权重的路径会带入模型权重占位符。
5. 预览脚本与配置，核对固定示例值后可下载片段或导出 Markdown 部署清单。清单记录所选文档版本、机器和资源。

可以在请求中指定拓扑，例如 `2P1D`。如果该模型教程没有这一拓扑，会在选择卡片里提示并列出官方备选。

运行 DSH 或 `npm run dev` 的机器需要能访问官方文档站。安装插件后，其他 DSH Agent 也可以调用 `vllm-ascend-deployment` Skill 和 `lookup_ascend_deployment` 工具。官方方案的命令用于审阅与复制，机器探测及部署执行另行处理。

## Skill 驱动的部署演练

在已安装插件的 DSH 会话中，选一个支持工具调用的模型，发送：

> 使用 vllm-ascend-deployment skill 演练部署 DeepSeek-V4.1-Flash。参考 vLLM Ascend v0.30.0 的 1P1D A3 官方方案，机器和资源参数可以用演示值。

Agent 会查询官方文档并生成部署方案和脚本。右侧「模型部署」随当前任务更新拓扑、脚本、资源状态和验证日志。准备资源和下发启动分别在对话中确认。探测、准备、执行和推理验证通过 `mock_ascend_deployment` 返回模拟结果。任务进度可用 Agent 返回的任务 ID 在同一 DSH 进程中查询。

## 工作台模拟部署演示

在对话里发送「帮我模拟部署 DeepSeek-V4.1-Flash 模型」，可以体验三台机器的 2P1D 拓扑、日志、资源准备和执行部署两次确认，以及模拟推理验证。独立预览的对话框也支持这条演示指令。

## 构建与安装

在项目目录执行以下命令，生成 `dsh-plugin-model-deployment-0.1.11.tgz`。打包时会构建并包含前端资源、Skill 和文档解析依赖。

```sh
npm ci
npm pack
```

### DSH Desktop

先用 ⌘Q 退出 DSH Desktop，再将安装包添加到 Desktop profile。macOS 可在项目目录运行：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add ./dsh-plugin-model-deployment-0.1.11.tgz --offline
```

重启 DSH Desktop，展开右侧栏，从「开始」页打开「模型部署」。工作台顶部会显示已加载的插件版本，点击「查询官方方案」即可开始。若 profile 通过链接加载本地工作区，执行 `npm run build` 后完整退出并重开 DSH Desktop 即可。仅关闭窗口或刷新页面会保留原来的插件进程。

### DSH Web

创建一个新的 Web profile，安装插件后启动。已有 Web profile 时可以直接把包添加到该 profile。

```sh
dsh --profile model-deployment-demo --from-default-profile web --dump-config
dsh plugin --profile model-deployment-demo add ./dsh-plugin-model-deployment-0.1.11.tgz
dsh --profile model-deployment-demo
```

打开终端提供的 DSH Web 入口，用同样的步骤从会话右侧栏打开插件。

## 开发

`npm run dev` 启动独立工作台预览。`npm run build` 生成 DSH Host 加载的 `dist/`，`dsh/client.js` 注册原生右侧栏入口。

演示场景的部署状态、机器指标、日志和分析使用模拟数据。
