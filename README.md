# DSH 模型部署插件

在 DeepSeek Harness 的会话右侧打开部署工作台，可以切换「总览」「机器」「脚本」「监控」和「日志」。工作台读取当前会话的机器、部署方案及执行数据，支持审阅方案和复制日志证据到 DSH 对话中。

在部署对话中提供目标模型、SSH 机器信息和教程链接、附件或正文。右侧「总览 → 部署准备」显示教程来源、探测状态和脚本入口。Agent 按需通过 `ssh_exec` 运行检查命令，并将已核实的字段同步到「机器」页。单机和 P/D 分离默认使用所选官方章节的代码块，按实际环境替换已确认的参数。脚本预览保留原文章节和参数改动位置。

Agent 使用 `prepare_ascend_official_scripts` 生成官方脚本预览，保存完整正文，并用同一 SHA-256 交付。用户也可以选择插件的单机快速模式，在「脚本」审阅插件生成的正文、目标、写入路径和 SHA-256。自定义脚本和配置保存到工作区后，通过 `record_ascend_scripts` 同步到同一页。

总览显示任务摘要、部署进度、机器探测状态、脚本入口和部署拓扑。脚本分发属于第 2 阶段「部署方案」，第 3 阶段「资源准备」检查或获取镜像和权重。「机器」分别显示公网 IP 和内网 IP，P/D 分离方案使用确认的内网地址互联。查看脚本文件、分发结果或执行输出时，可进入「脚本」「日志」页。顶部可以在「部署工作台」和「测试工作台」之间切换。测试工作台包含精度测试、性能测试和硬件测试，当前提供结果展示界面。

页面顺序、固定字段和数据更新规则见[右侧工作台结构](docs/workbench-layout.md)。

运行日志保留实际输出的进程前缀和多行堆栈，并显示宿主、组件、来源及 stdout 或 stderr。

## 在 DSH 对话中查询官方部署方案

在已安装插件的 DSH Desktop 中，从会话底部选择一个支持工具调用的模型。也可以在项目目录运行 `npm run demo:dsh` 启动隔离的 DSH Web 环境，按提示选择工作区并配置支持工具调用的模型。

1. 在对话框发送「帮我部署 DeepSeek-V4.1-Flash 模型」。Agent 先登记待部署模型，右侧「总览」立即显示模型名与「待制定方案」；登记不会创建或启动部署任务。接着选择 vLLM Ascend 中文文档版本，再从该版本的教程中选择部署方案。快捷版本为 v0.30.0、v0.23.0、v0.18.0，也可输入其他已发布的版本。
2. 在右侧「脚本 → 从文档配置脚本」填写目标机器的 IPv4、角色、网卡和可用 NPU 型号及数量。工作台使用 IPv4 作为机器名称。
3. 分别确认镜像和权重。选择镜像拉取或复用，核对具体 Tag 或 Digest。选择权重下载或复用，填入权重的来源或已有版本、格式及目标路径。官方候选附带原文章节链接。
4. 选择部署片段，把识别到的节点和网卡参数绑定到已确认的机器。确认权重的路径会带入模型权重占位符。
5. 点「预览脚本与配置」，已配置的脚本和配置会显示在同页的文件列表。核对固定示例值后，可下载片段或导出 Markdown 部署清单。清单记录所选文档版本、机器和资源。

可以在请求中指定拓扑，例如 `2P1D`。如果该模型教程没有这一拓扑，会在选择卡片里提示并列出官方备选。

运行 DSH 的机器需要能访问官方文档站。安装插件后，其他 DSH Agent 也可以调用 `vllm-ascend-deployment` Skill 和 `lookup_ascend_deployment` 工具。官方方案的命令用于审阅与复制，机器探测及部署执行另行处理。

## Skill 驱动的部署演练

在已安装插件的 DSH 会话中，选一个支持工具调用的模型，发送：

> 使用 vllm-ascend-deployment skill 演练部署 DeepSeek-V4.1-Flash。参考 vLLM Ascend v0.30.0 的 1P1D A3 官方方案，机器和资源参数可以用演示值。

Agent 会查询官方文档，在对话中生成演练方案和脚本，并直接执行模拟的资源准备和下发启动。模拟结果可用返回的任务 ID 在同一 DSH 进程中查询。

可以在对话中逐个指定脚本的执行位置。方案用 `hosts` 指定目标机器，用 `runIn: host` 或 `runIn: container` 指定执行位置，容器脚本还需填写 `container` 名称。

真实探测通过 `ssh_exec` 使用已接入的连接。纯演练可以对用户同意的示例机器进行模拟，模拟结果留在对话里。官方部署方案页面仍支持手工填入机器配置并导出脚本。

裸机 Docker 方案在对话里核对设备、制品、网络和验收条件。[部署审阅参考](skills/vllm-ascend-deployment/references/bare-metal-review.md)

## 总览：真实部署任务

对话里逐步核对的节点、镜像、权重和启动参数，可用 `record_ascend_deployment_plan` 同步为当前会话的方案预览。从文档配置脚本时，「预览脚本与配置」同步当前表单的拓扑和脚本预览。保存真实部署任务后，总览按该任务的方案版本展示执行进度。

选择官方章节后，总览显示 vLLM Ascend 和可从章节确认的部署方式。需要追踪整次真实部署时，在当前会话确认创建任务。Agent 保存完整拓扑后可直接开始任务，并分别记录阶段证据和验收结果。多个目标可用 `ssh_scp` 的 `targets` 一次传输；「脚本」页分目标显示结果。任务记录由插件内置的任务服务保存；若长会话的早期事件未载入，可在原会话按部署任务 ID 请求查询。脚本执行、日志采集和部署任务各用自己的 ID，单独执行脚本不会改变整次部署的计时或结果。

## 重新部署已有任务

在原部署会话直接发送「用 vllm-ascend-deployment Skill 按上次配置重新部署，先做只读预检」，或从「部署工作台 → 总览 → 重新部署」复制请求到该对话。对已结束且保存了完整方案的真实任务，Agent 沿用已有活动草稿或创建带来源 ID 的独立任务。创建不覆盖旧方案、结果或日志，也不连接远端。Agent 核对旧服务状态、机器及制品，并按清单只读核验远端脚本；一致的文件复用，缺失的文件才考虑补发，不静默覆盖不同文件。

看过预检结果后，在对话中确认仅恢复服务或重建指定容器；涉及停服时需明确确认。若决定不执行，可在原对话要求放弃草稿，不会改变远端状态。通过业务入口完成实际推理后才算重新部署成功。总览入口对应当前展示的任务；其他合格任务可在原会话按 ID 发起。改机器、参数或拓扑请使用标准部署审阅流程；独立单机快速部署记录不适用。若使用独立任务服务，Host 与独立任务服务都须升级到包含重新部署接口的版本。

## 跟踪已审阅脚本的执行

在对话中明确要求运行，例如「在 `ops@node-01` 执行 `/opt/deploy/scripts/download-weights.sh`，并跟踪权重下载日志」。Agent 使用 `run_ascend_script`，直接通过 Host 的 SSH 服务执行远端已存在的 Bash 脚本，并流式采集 stdout/stderr。目标地址、端口和登录凭据由[SSH2 配置](docs/remote-execution.md)决定。只上传、只查看日志或只审阅脚本时不会启动脚本。权重下载和镜像拉取建议拆成各自脚本，工作台据此分类，不猜测百分比或子步骤。

总览显示部署进度，并可直达最近执行的日志。「脚本」页列出每次执行的机器、脚本、状态和退出码，「查看日志」可打开该机器本次执行的只读终端，也可在「日志 → 部署执行日志」切换终端与列表。终端不生成摘要，可区分 stdout/stderr，并保留已采集内容的缩进和空行；敏感数据仍会脱敏，终端控制序列不执行，过长的行可能截断。运行跟踪只保留在当前 DSH 进程内，最多每次 60 行，不是持久归档；重启 DSH 或 SSH 断线后不能据此断言远端进程已停止。手动启动的脚本不会自动标为运行中，已有远端日志仍可用下面的跟读功能。

## 多机实时日志

安装插件后，任务服务随 DSH Host 启动。使用工作台已接入的机器或已配置的 SSH 别名，在 DSH 对话中指定要跟读的日志来源。采集结果在「POC测试 → 日志」显示。 [SSH 连接配置](docs/remote-execution.md)

> 帮我实时查看 Qwen 部署日志。SSH 别名 node-01 的 prefill 组件使用容器 vllm-prefill，node-02 的 decode 组件使用容器 vllm-decode。

采集启动后，工作台会在「全部机器」中按时间交错显示两台机器的输出。选择机器、组件或搜索请求 ID 可以缩小范围。也可指定 systemd unit 或宿主机上的绝对 .log 路径。启动脚本把 stdout/stderr 重定向到文件时，指定实际文件。首次跟读最多取每个来源最近 100 条。文件断线后从文件末尾继续，缺口会显示在采集日志里。

工作台按秒刷新，近期视图最多显示 1000 条，历史视图可向前翻页。选中记录后点「交给 Agent 分析」，复制分析请求到当前对话。关闭页面后采集继续。内置采集随 DSH Host 退出而暂停，下次启动会恢复仍处于采集状态的任务。可在原会话发送「停止日志任务 TASK_ID 的采集」或「打开日志任务 TASK_ID」查看已归档记录。

内置任务数据默认保存在 `~/.dsh/model-deployment/tasks`。设置 `DSH_HOME` 时，数据位于该目录下的 `model-deployment/tasks`，也可以用 `DSH_DEPLOY_DATA_DIR` 直接指定。从独立服务切换时，先停止原服务并清除 DSH Host 的 `DSH_DEPLOY_SERVICE_URL` 和 `DSH_DEPLOY_PORT`。需要沿用原数据时，将 `DSH_DEPLOY_DATA_DIR` 指向原服务的 `--data` 目录，再启动 DSH。

### 可选的独立任务服务

需要在 DSH 退出后持续采集时，可以在常驻控制机上运行独立任务服务。

```sh
node dsh/task-service-cli.js --data ./deployments
```

在 DSH Host 启动环境中设置 `DSH_DEPLOY_SERVICE_URL=http://127.0.0.1:4319` 即可接入本机服务，也可沿用已有的 `DSH_DEPLOY_PORT` 配置。服务设置了 `DSH_DEPLOY_TOKEN` 时，在 DSH Host 中使用相同令牌。独立服务需要能读取目标机器的 SSH 配置。

## 日志诊断演练

在 DSH 会话中选择支持工具调用的模型，可以直接发送下面这句。

> 使用 vllm-ascend-log-diagnosis Skill 演示 KV Cache 传输超时。先查 Decode，再按同一请求 ID 补查 Prefill 的日志，给出已确认的问题、待核实的原因和复验步骤。

查询工具还提供 NPU 显存不足和镜像访问被拒绝的演练案例。实际部署时，可从「日志」页选中证据并点「交给 Agent 分析」，将请求复制到对话。

## 普通 Linux 服务器的脚本交付验收

已知机器地址、账号和密码时，可以通过[SSH2 配置](docs/remote-execution.md)登记直连目标。配置后可发送「把已审阅的 Bash 脚本上传到 `ops@node-01` 的 `/opt/deploy/scripts`」。工具会创建缺失的目标目录并上传，只写指定目录、不覆盖同名文件、不执行脚本；没有目录时会询问，不会默认使用 `/root`。默认不回读，需严格验收时请明确要求 SHA-256 校验。

右侧总览显示上传状态，「脚本 → 分发文件」显示目标、目录、文件和失败详情。只有启用校验并通过的上传记录才提供新 SHA-256。

也可发送「使用 vllm-ascend-deployment Skill 登记机器 `my-linux-test`，地址 `192.0.2.10`，SSH 用户 `ops`，SSH 端口 `2222`」，再到右侧「机器」页签查看。只填已知字段即可，密码和私钥不属于机器清单。

## 构建与安装

通过 Git 分发时，先克隆仓库或下载源码，然后在源码目录使用 Node.js 22.17 或更高版本执行以下命令。Git 源码不含构建目录 `dist/`。`npm pack` 会先构建，再生成 `dsh-plugin-model-deployment-0.1.35.tgz`。

```sh
npm ci
npm pack
```

把生成的 `.tgz` 发给安装者即可。安装包包含前端、Skill、官方文档和机器信息表格解析模块，DSH 可离线安装。若已从 Git 地址或未构建的源码目录添加插件，并遇到 `ERR_MODULE_NOT_FOUND` 和 `ascend-docs.js`，请用下面的 `.tgz` 安装命令替换原安装。

### DSH Desktop

先用 ⌘Q 退出 DSH Desktop，再将安装包添加到 Desktop profile。macOS 可在项目目录运行：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add ./dsh-plugin-model-deployment-0.1.35.tgz --offline
```

重启 DSH Desktop，展开右侧栏，从「开始」页打开「POC测试」。工作台顶部会显示已加载的插件版本。在 DSH 对话中发起部署后，可在右侧跟踪进度。若 profile 通过链接加载本地工作区，执行 `npm run build` 后完整退出并重开 DSH Desktop 即可。仅关闭窗口或刷新页面会保留原来的插件进程。

若插件管理页显示「包元信息错误」及 `ENOENT … scandir`，查看报错最后的完整目录。路径指向插件的 `locale/` 时，确认当前 profile 安装的是完整的 `.tgz`，并核对重启后显示的版本。仍有错误时，保留完整路径、DSH 版本和实际安装命令，便于区分安装目录与源码链接。

### DSH Web

创建一个新的 Web profile，安装插件后启动。已有 Web profile 时可以直接把包添加到该 profile。

```sh
dsh --profile model-deployment-demo --from-default-profile web --dump-config
dsh plugin --profile model-deployment-demo add ./dsh-plugin-model-deployment-0.1.35.tgz --offline
dsh --profile model-deployment-demo
```

打开终端提供的 DSH Web 入口，用同样的步骤从会话右侧栏打开插件。

## 开发

`npm run dev` 启动独立工作台预览。`npm run build` 将前端和文档解析模块编译到 `dist/`，`dsh/client.js` 注册原生右侧栏入口。

`npm test` 运行任务契约、存储与服务的测试；`npm run check` 同时做类型检查。任务契约见 [docs/task-contract.md](docs/task-contract.md)。
