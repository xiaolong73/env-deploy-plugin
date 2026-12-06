# 基于 DSH 插件的模型自动化部署系统

**版本：V1.0**

从当前演练到真实部署的实施顺序、数据要求和验收标准见[实施计划](implementation-plan.md)。

## 1. 项目背景

当前大模型在昇腾裸机环境中的部署过程较为复杂，通常需要人工完成以下工作：

- 查找模型对应的官方部署文档。
- 检查目标机器的软硬件环境。
- 下载模型权重及容器镜像。
- 根据实际环境编写和修改部署脚本。
- 将部署脚本分发至目标机器。
- 执行部署脚本并监控运行日志。
- 排查部署过程中出现的异常。
- 验证模型推理服务是否正常。

本项目计划基于 DeepSeek Harness（以下简称 DSH）的插件机制，开发一个面向大模型部署场景的 Agent 插件。

用户通过自然语言描述部署需求，由 Agent 完成资料检索、环境分析、部署规划、脚本开发、远程部署及异常诊断。

同时，通过 DSH 客户端的可视化扩展能力，为用户提供一个轻量级的模型部署工作台。

## 2. 项目目标

### 2.1 核心目标

实现从自然语言部署需求到模型推理服务成功运行的完整闭环。

例如，用户输入：

> 帮我在 node-01 和 node-02 上部署 DeepSeek-V4.1-Flash，使用 vLLM Ascend，采用 1P1D + Mooncake 的部署方式。

系统能够完成：

1. 理解用户的部署需求。
2. 检索相关官方部署文档。
3. 检查目标机器环境。
4. 生成结构化部署方案。
5. 下载模型权重和镜像。
6. 开发部署脚本。
7. 将脚本分发到目标机器并执行。
8. 持续监控机器资源及部署日志。
9. 分析部署异常并提供修复建议。
10. 验证模型服务。

### 2.2 产品定位

本项目是一个 Model Deployment Agent，而不是传统的模型部署管理平台。

采用以下设计原则：

- 对话为主要交互入口。
- 可视化界面为辅助信息展示入口。
- Agent 负责理解、规划、脚本生成和异常分析。
- 确定性程序负责远程执行、状态管理和数据采集。
- 用户对高风险操作保留最终控制权。
- 尽量减少固定表单和复杂管理页面。

## 3. 第一版支持范围

| 类别 | 支持范围 |
|---|---|
| 部署环境 | Linux 裸机 |
| AI 硬件 | Ascend NPU |
| 推理框架 | vLLM Ascend |
| 部署方式 | 单实例部署、PD 分离部署 |
| PD 架构 | 重点验证 1P1D，数据结构兼容 XPYD |
| KV Cache 方案 | 优先验证 Mooncake，预留 Memcache 等扩展能力 |
| 容器运行环境 | Docker |
| 远程执行 | SSH |
| 文件分发 | SCP 或 SFTP |
| 交互方式 | DSH Agent 对话 |
| 可视化方式 | DSH 客户端插件面板 |

系统不应针对某个具体模型硬编码部署流程，而应根据模型对应的部署文档动态生成部署方案。

第一版暂不考虑 Kubernetes、跨集群调度、复杂的资源编排和多租户管理。

## 4. 系统整体架构

系统划分为以下核心模块：

| 模块 | 职责 |
|---|---|
| Deployment Agent | 需求理解、文档检索、部署规划、脚本开发、异常诊断 |
| Deployment Service | 部署任务管理、业务状态管理、数据持久化 |
| Machine Service | 机器管理、SSH 连接、环境探测 |
| Artifact Service | 权重下载、镜像拉取、资源检查 |
| Script Executor | 脚本分发、远程执行、执行结果管理 |
| Monitor Service | NPU、CPU、内存、磁盘、容器及服务状态采集 |
| Log Service | 日志采集、存储、查询、异常检测 |
| Deployment UI | 部署总览、脚本、机器监控、实时日志 |

Agent 和前端界面均通过 Deployment Service 操作业务数据。

Deployment Service 是部署任务业务状态的统一管理入口。

禁止前端、Agent 和执行器分别维护独立且相互不一致的任务状态。

## 5. 完整部署流程

### 5.1 用户需求理解

用户通过自然语言描述部署需求。

Agent 需要识别以下信息：

- 模型名称及版本。
- 推理框架。
- 部署方式，例如 1P1D、2P4D。
- KV Cache 传输或缓存方案。
- 目标机器。
- 模型权重路径。
- 镜像版本。
- 用户指定的特殊启动参数。

如果存在必要信息缺失，Agent 应根据文档和机器环境补充，无法确定时再向用户询问。

### 5.2 部署文档检索

先由用户选择 vLLM Ascend 中文文档的发布版本，再按模型 ID 查询该版本目录，在对话中列出有启动示例的章节。用户选定后，工作台收集机器清单，并分别确认镜像和权重。用户可查看命令、配置、前提条件和原文链接。指定的 P/D 拓扑缺失时，选择卡片会明确提示并列出官方备选。

优先从以下来源获取资料：

- vLLM Ascend 官方文档。
- vLLM Ascend GitHub 仓库。
- 模型官方权重仓库。
- 用户提供的部署教程。
- 本地或企业内部部署文档。

Agent 需要提取：

| 信息类别 | 内容 |
|---|---|
| 硬件要求 | NPU 型号、数量、显存要求 |
| 软件要求 | 驱动、CANN、vLLM 及相关组件版本 |
| 模型权重 | 下载地址、版本、量化方式 |
| 容器镜像 | 镜像地址、Tag 或 Digest |
| 部署组件 | Proxy、Prefill、Decode、缓存服务等 |
| 网络配置 | IP、网卡、通信端口 |
| 启动配置 | 环境变量、TP、DP、EP 等参数 |
| 部署脚本 | Docker 命令、模型启动命令 |
| 依赖关系 | 各组件的启动顺序及就绪条件 |
| 验证方式 | 健康检查、推理请求 |

需要保存文档来源、对应章节及版本信息，保证部署方案可追溯。

### 5.3 机器环境探测

通过 SSH 连接目标机器，采集真实环境信息。

探测内容包括：

- 主机名、IP 地址、操作系统及 CPU 架构。
- SSH 连通性。
- NPU 型号、数量、设备 ID 和健康状态。
- NPU 当前占用情况。
- 驱动及 CANN 版本。
- CPU、内存和磁盘剩余空间。
- Docker 安装情况及已有镜像。
- 已有模型权重。
- 网络接口及 IP 地址。
- 目标端口占用情况。

探测结果必须以结构化数据返回。

Agent 不得通过猜测获取机器硬件信息。

### 5.4 生成部署方案

Agent 综合以下信息生成 DeploymentPlan：

- 用户需求。
- 官方部署文档。
- 机器实际环境。
- 用户指定的参数。

DeploymentPlan 应包含：

- 模型信息。
- 推理框架及版本。
- 部署模式。
- 目标机器。
- 部署组件。
- 组件之间的连接关系。
- NPU 资源分配。
- 模型权重及镜像。
- 启动参数。
- 部署脚本。
- 执行步骤及依赖关系。
- 参考资料。
- 服务验证方式。

生成部署方案后，前端立即展示预期部署拓扑。

此时尚未执行实际部署，所有组件应标记为待部署状态。

### 5.5 资源准备

根据 DeploymentPlan 准备部署所需资源。

包括：

- 下载模型权重。
- 拉取 Docker 镜像。
- 检查已有模型权重及镜像。
- 检查磁盘剩余空间。
- 校验资源完整性。
- 准备部署目录及配置文件。

如果目标机器已经具备符合版本和完整性要求的资源，则应避免重复下载。

资源准备过程需要记录下载状态、进度、目标机器及失败原因。

无法获取准确下载进度时，应展示下载中，而不是生成虚假的进度百分比。

### 5.6 部署脚本开发

Agent 根据部署方案及官方文档生成部署脚本。

脚本可以包括：

- prepare.sh
- prefill.sh
- decode.sh
- proxy.sh
- verify.sh
- 其他组件启动脚本及配置文件

以上文件仅为示例，实际生成的脚本由部署方案决定。

脚本需要关联：

- 部署任务 ID。
- 目标机器。
- 对应部署组件。
- 脚本版本。
- 脚本内容。
- 执行顺序。
- 所需配置参数。
- 执行超时时间。

部署脚本与拓扑必须使用同一份 DeploymentPlan，避免参数不一致。

脚本下发前应进行必要的语法检查、参数校验和风险检查。

### 5.7 用户确认

实际部署前，用户能够查看：

- 部署拓扑。
- 目标机器。
- NPU 分配情况。
- 模型及镜像版本。
- 部署脚本。
- 可能影响已有服务的操作。

对于资源下载、脚本执行、服务重启等有副作用的操作，应按照权限策略进行确认。

常规流程设置两次确认。第一次审阅方案后授权准备权重和容器镜像。资源就绪后暂停，第二次核对目标机器、NPU 分配和脚本，再授权分发脚本及启动服务。服务启动后，健康检查和推理探测自动执行。

修改已经确认的部署方案或脚本后，需要重新校验相关内容，必要时重新审批。

### 5.8 脚本分发及远程执行

通过 SCP 或 SFTP 将脚本及配置文件分发到对应机器。

通过 SSH 启动远程部署任务。

系统需要支持：

- 单机执行。
- 多机并行执行。
- 根据依赖关系执行。
- 实时采集标准输出和标准错误。
- 执行超时。
- 获取执行退出码。
- 失败步骤重试。
- 停止部署任务。

部署任务不应依赖单次 Agent 对话的生命周期。

SSH 连接断开后，应能够重新获取远程任务状态，并避免重复启动服务。

### 5.9 部署监控与异常分析

部署过程中持续采集：

- 部署任务状态。
- 脚本执行状态。
- 远程机器状态。
- NPU 资源使用情况。
- 容器及服务状态。
- 实时运行日志。

当检测到异常时，系统记录异常事件，并提供相关日志及机器资源快照。

Agent 根据异常证据、部署方案和参考文档分析问题，生成修复建议。

第一版默认不允许 Agent 无限制地自动修改配置或重试。

### 5.10 服务验证

部署脚本执行成功后，需要进一步验证模型服务：

- 容器及进程是否正常运行。
- 服务端口是否可访问。
- 健康检查是否通过。
- 模型接口是否正常响应。
- 实际推理请求是否成功。

只有通过必要的服务验证后，才能将部署任务标记为成功。

## 6. 前端可视化需求

### 6.1 整体布局

采用 DSH 原有对话区域与部署插件面板相结合的方式。

左侧为 Agent 对话区域，右侧为模型部署可视化面板。

不额外开发独立的传统后台管理系统。

右侧面板仅包含四个 Tab：

| Tab | 主要用途 |
|---|---|
| 总览 | 查看部署拓扑、整体进度、异常摘要 |
| 脚本 | 查看 Agent 生成的脚本及执行状态 |
| 监控 | 查看机器及 NPU 实时运行状态 |
| 日志 | 查看远程日志及异常证据 |

设计原则：

- 高频信息默认展示。
- 低频信息按需展开。
- 避免不同页面重复展示相同信息。
- 复杂操作优先通过 Agent 对话完成。
- 用户正在查看某个页面时，不强制自动切换 Tab。

### 6.2 总览页面

总览页面是默认展示页面。

#### 基本信息

- 模型名称。
- 推理框架。
- 部署方式。
- 当前任务状态。
- 部署耗时。
- 部署任务 ID。

#### 部署拓扑

展示部署组件及组件之间的逻辑关系。

节点默认展示：

- 组件角色。
- 机器名称或 IP。
- NPU 分配数量。
- 当前服务状态。

支持点击节点查看对应的机器监控或组件日志。

拓扑必须根据 DeploymentPlan 动态生成，不允许写死为 1P1D 布局。

#### 部署进度

展示以下阶段：

1. 需求解析。
2. 文档检索。
3. 环境检查。
4. 方案生成及确认。
5. 资源准备。
6. 脚本分发及执行。
7. 服务验证。

每个阶段展示待执行、执行中、成功或失败状态。

#### 资源准备摘要

仅展示模型权重、容器镜像、脚本分发的关键状态。

详细下载信息按需展开。

#### 异常摘要

出现异常时，在总览中展示：

- 异常组件。
- 异常类型。
- 简要异常说明。
- 查看日志入口。
- 交给 Agent 分析入口。

#### 折叠信息

以下内容默认折叠：

- 完整部署参数。
- 参考文档。
- 历史执行事件。
- 服务验证结果。

### 6.3 脚本页面

采用脚本列表和代码查看区域的布局。

脚本列表展示：

- 脚本名称。
- 对应组件。
- 目标机器。
- 分发状态。
- 执行状态。

代码查看区域支持：

- 语法高亮。
- 脚本内容查看。
- 复制脚本。
- 查看脚本版本。
- 查看执行退出码。
- 跳转对应执行日志。

脚本修改主要通过 Agent 对话完成。

第一版不开发复杂的在线 IDE 和脚本模板管理系统。

### 6.4 机器监控页面

支持切换不同目标机器。

默认重点展示每张 NPU 的运行状态。

#### 机器级信息

- 主机名。
- IP 地址。
- 在线状态。
- NPU 型号及数量。
- 数据最后更新时间。

#### NPU 设备信息

每张 NPU 采用独立卡片或紧凑网格展示：

- NPU ID。
- 设备健康状态。
- AI Core 利用率。
- HBM 已使用容量。
- HBM 总容量。
- HBM 占用率。
- 温度。
- 功耗。

当某张 NPU 出现异常时，应通过视觉状态进行提示。

#### 其他机器资源

以下内容默认折叠：

- CPU 使用率。
- 主机内存使用率。
- 磁盘容量。
- 网络收发速率。
- 容器运行状态。
- NPU 历史使用趋势。

监控数据必须来自实际机器采集。

当采集失败、数据过期或指标不受支持时，显示未知或数据过期，而不是显示为 0。

### 6.5 实时日志页面

支持查看以下日志：

- 模型权重下载日志。
- 镜像拉取日志。
- 脚本分发日志。
- Shell 执行日志。
- 容器日志。
- 模型服务日志。
- 服务验证日志。

提供以下能力：

- 按机器筛选。
- 按部署组件筛选。
- 按日志级别筛选。
- 关键词搜索。
- 自动滚动。
- 暂停滚动。
- 复制日志。
- 查看历史日志。
- 选中日志并交给 Agent 分析。

异常诊断不再单独设置 Tab。

诊断结果主要通过 Agent 对话展示，日志页面保留异常证据及简要诊断结果。

## 7. 核心数据模型

### 7.1 DeploymentRequest

描述用户的原始部署需求。

核心字段：

| 字段 | 说明 |
|---|---|
| model | 模型名称 |
| modelRevision | 模型版本 |
| framework | 推理框架 |
| deploymentMode | 部署模式 |
| kvConnector | KV Cache 方案 |
| targetMachineIds | 目标机器列表 |
| customParameters | 用户自定义参数 |

### 7.2 DeploymentPlan

整个系统的核心数据对象。

DeploymentPlan 是部署配置的唯一事实来源。

核心字段：

| 字段 | 说明 |
|---|---|
| deploymentId | 部署任务 ID |
| version | 方案版本 |
| model | 模型信息 |
| framework | 推理框架信息 |
| mode | 部署方式 |
| machines | 目标机器列表 |
| components | 部署组件列表 |
| connections | 组件连接关系 |
| artifacts | 权重及镜像资源 |
| scripts | 部署脚本 |
| steps | 部署执行步骤 |
| sources | 参考文档 |
| verification | 服务验证配置 |
| approvalStatus | 审批状态 |

### 7.3 Machine

描述实际物理机器。

核心字段：

- machineId
- hostname
- ip
- sshPort
- credentialRef
- architecture
- operatingSystem
- npuType
- npuDevices
- networkInterfaces
- lastInspectedAt

SSH 密码及私钥不得直接保存在 DeploymentPlan 中，应通过 credentialRef 引用安全的凭据存储。

### 7.4 DeploymentComponent

描述部署在机器上的逻辑服务组件。

核心字段：

- componentId
- name
- role
- placements
- endpoints
- image
- modelPath
- parameters
- scriptIds

placements 用于记录组件占用的机器及 NPU 设备。

一个机器可以运行多个组件，一个组件也可以跨多台机器部署。

不应简单地将组件、进程和物理机器设计成一一对应关系。

### 7.5 DeploymentConnection

描述两个组件之间的逻辑连接关系。

核心字段：

- connectionId
- sourceComponentId
- targetComponentId
- type
- protocol
- description

连接类型可包括：

- HTTP 请求。
- KV Cache 传输。
- 缓存服务访问。
- 控制通信。
- 其他组件通信。

计划中的连接关系和实际通信状态需要分开管理。

### 7.6 DeploymentRuntime

描述部署任务的实时运行状态。

核心字段：

- deploymentId
- planVersion
- status
- currentStage
- stepStatuses
- componentStatuses
- artifactStatuses
- connectionStatuses
- startedAt
- updatedAt
- finishedAt
- errors

### 7.7 MachineMetrics

描述机器实时监控数据。

核心字段：

- machineId
- collectedAt
- collectionStatus
- cpuUsage
- memoryUsed
- memoryTotal
- diskMetrics
- networkMetrics
- npuMetrics
- containers

单张 NPU 的监控信息：

- deviceId
- healthStatus
- aiCoreUsage
- hbmUsed
- hbmTotal
- temperature
- power
- processes

不支持或未采集的指标使用 null 或明确的未知状态。

## 8. 部署拓扑数据生成机制

拓扑数据由 Agent 生成的 DeploymentPlan 和监控程序采集的实际运行状态共同构成。

### 8.1 静态拓扑数据

Agent 根据官方部署文档和真实机器信息生成：

- 需要部署哪些组件。
- 每个组件分配到哪些机器。
- 每个组件使用哪些 NPU。
- 组件之间如何连接。
- 对应的通信协议及端口。

Agent 通过 save_deployment_plan 工具提交结构化数据。

后端完成校验和持久化后，通知前端更新拓扑。

### 8.2 动态拓扑数据

实际运行状态来源于：

| 数据 | 来源 |
|---|---|
| 部署阶段 | Deployment Service |
| 脚本状态 | Script Executor |
| 容器状态 | Docker 状态采集 |
| NPU 指标 | Monitor Service |
| 服务就绪状态 | HTTP 健康检查 |
| 组件通信状态 | 通信检测、组件指标及日志 |

前端将静态拓扑和动态状态通过 componentId、machineId、deviceId 关联。

当运行状态发生变化时，只更新节点状态，不重新生成整个拓扑。

### 8.3 拓扑渲染要求

建议使用 React Flow。

系统需要支持：

- 根据 components 动态生成节点。
- 根据 connections 动态生成连线。
- 根据组件角色进行分层布局。
- 根据运行状态更新节点样式。
- 根据部署方案版本更新拓扑结构。
- 点击节点跳转对应监控或日志。

第一版采用简单的自动分层布局即可，不需要支持复杂的拖拽编排。

## 9. Agent Tool 设计

以下工具为业务层逻辑接口，实际注册方式根据 DSH SDK 版本确定。

### 机器相关工具

| 工具 | 功能 |
|---|---|
| list_machines | 获取可用机器 |
| inspect_machine | 探测机器环境 |
| get_machine_metrics | 获取实时机器指标 |

### 部署方案相关工具

| 工具 | 功能 |
|---|---|
| save_deployment_plan | 创建或保存结构化部署方案 |
| get_deployment_plan | 获取部署方案 |
| update_deployment_plan | 更新部署方案 |
| validate_deployment_plan | 校验部署方案 |

### 部署执行相关工具

| 工具 | 功能 |
|---|---|
| prepare_artifacts | 准备模型权重及镜像 |
| save_deployment_script | 保存部署脚本 |
| start_deployment | 启动部署任务 |
| get_deployment_status | 获取任务状态 |
| retry_deployment_step | 重试失败步骤 |
| stop_deployment | 停止部署任务 |
| verify_model_service | 验证模型推理服务 |

### 日志相关工具

| 工具 | 功能 |
|---|---|
| get_deployment_logs | 获取部署日志 |
| search_deployment_logs | 搜索日志 |
| get_deployment_errors | 获取异常事件 |

日志工具支持限制返回行数、时间范围及关键词，避免将完整的大体量日志直接发送至 Agent 上下文。

文档检索和本地文件操作优先复用 DSH 已有工具，不重复开发已有通用能力。

## 10. Agent Skill 设计

开发一个 model-deployment Skill，指导 Agent 按照规范完成模型部署。

Skill 应明确：

- 如何理解用户部署需求。
- 如何检索官方部署文档。
- 如何获取实际机器信息。
- 如何生成 DeploymentPlan。
- 如何生成与部署方案一致的脚本。
- 如何进行参数校验和部署审批。
- 如何启动部署任务。
- 如何查询部署状态。
- 如何分析异常日志。
- 如何生成修复方案。
- 如何验证部署结果。

Skill 需要要求 Agent 在实际部署前必须生成结构化 DeploymentPlan。

涉及高风险操作时必须经过权限校验及必要审批。

Skill 用于指导 Agent 行为，但不能替代程序层的强制校验。

## 11. 监控与日志采集

### 11.1 监控数据采集

第一版通过 SSH 定时采集目标机器指标。

| 指标 | 采集方式 | 默认周期 |
|---|---|---|
| NPU | npu-smi info | 5 秒 |
| CPU | /proc/stat 等 | 5 秒 |
| 内存 | /proc/meminfo | 5 秒 |
| 网络 | /proc/net/dev | 5 秒 |
| 容器状态 | docker inspect / docker ps | 5～10 秒 |
| 磁盘容量 | df | 30 秒 |
| 服务状态 | HTTP 健康检查 | 5～10 秒 |

采集周期可以配置。

CPU 和网络速率等指标需要通过多次采样计算。

根据 NPU 型号及驱动版本适配 npu-smi 输出格式。

不要求 Agent 定时调用监控工具。

由 Monitor Service 独立完成持续采集，Agent 仅在需要分析时读取相关数据。

### 11.2 日志采集

日志按部署任务、机器、组件及执行步骤进行分类。

采集容器或直接运行的 vLLM 进程的 stdout 和 stderr，另外记录部署脚本输出与服务验证事件。采集时间、机器、组件、来源和输出流作为元数据保存。可识别的日志级别用于筛选，缺失时保留为未知。

脱敏后保留原始正文、进程前缀、换行和堆栈缩进。按来源保留同一条多行异常的上下文。页面支持复制原文，提交给 Agent 时同时附带来源元数据。完整日志保存到本地文件系统。

日志支持：

- 增量读取。
- 读取游标。
- 实时推送。
- 断线重连。
- 分页查询。
- 日志大小限制及轮转。
- 敏感信息脱敏。

### 11.3 异常检测

第一版主要通过规则检测异常，例如：

- SSH 连接失败。
- 权重下载失败。
- 镜像拉取失败。
- SCP 分发失败。
- Shell 执行失败。
- 容器异常退出。
- NPU OOM。
- HCCL 通信异常。
- 模型初始化超时。
- KV Connector 初始化异常。
- 推理验证中的 KV Cache 传输异常。
- 服务健康检查失败。

规则检测负责发现异常，Agent 负责进一步分析异常原因。

日志中的 ERROR 或 WARN 不应直接等同于部署失败，需要结合进程状态、退出码和健康检查综合判断。

## 12. 任务状态管理

### 12.1 部署任务状态

| 状态 | 含义 |
|---|---|
| CREATED | 任务已创建 |
| PLANNING | 正在生成部署方案 |
| WAITING_APPROVAL | 等待用户确认 |
| PREPARING | 正在准备资源 |
| DEPLOYING | 正在部署 |
| VERIFYING | 正在验证模型服务 |
| SUCCEEDED | 部署成功 |
| FAILED | 部署失败 |
| CANCELLING | 正在停止任务 |
| CANCELLED | 任务已取消 |

### 12.2 执行步骤状态

- PENDING
- RUNNING
- SUCCEEDED
- FAILED
- SKIPPED
- CANCELLED

每个步骤独立记录执行状态、开始时间、结束时间、退出码及失败原因。

### 12.3 状态管理要求

- 状态转换由 Deployment Service 统一管理。
- 部署任务状态必须持久化。
- 支持查询历史部署任务。
- 支持失败步骤重试。
- 已完成且无需重新执行的步骤应避免重复执行。
- 重试时检查相关依赖及实际远程状态。
- 通过资源锁避免多个部署任务同时占用同一组 NPU。
- 任务停止后需要确认远程任务是否真正停止。
- 服务状态与部署任务状态分别管理。

第一版采用轻量级状态机及步骤依赖管理，不引入大型工作流引擎。

## 13. 前后端数据交互

前端通过 DSH 插件提供的客户端通信机制获取后端数据。

建议采用全量快照与增量事件结合的方式。

### 初始化数据

打开部署面板时获取：

- 当前 DeploymentPlan。
- 当前 DeploymentRuntime。
- 最新 MachineMetrics。
- 最近一段日志。

### 增量事件

建议定义以下业务事件：

| 事件 | 用途 |
|---|---|
| deployment.plan.updated | 部署方案发生变化 |
| deployment.status.updated | 部署任务状态变化 |
| deployment.step.updated | 执行步骤状态变化 |
| deployment.artifact.updated | 资源下载状态变化 |
| deployment.component.updated | 部署组件状态变化 |
| machine.metrics.updated | 机器监控数据更新 |
| deployment.log.appended | 新增部署日志 |
| deployment.error.detected | 检测到异常 |

事件需要包含 deploymentId、时间戳及必要的序列号或版本信息。

前端重新连接后，应重新获取状态快照，避免漏掉事件导致页面状态错误。

以上事件为自定义业务协议，不代表 DSH 已经提供同名接口。

## 14. 数据持久化

第一版采用 SQLite 和本地文件系统。

SQLite 保存：

- 机器配置。
- 部署任务。
- 部署方案版本。
- 执行步骤状态。
- 异常事件。
- 操作记录。

本地文件系统保存：

- DeploymentPlan 快照。
- 部署脚本。
- 配置文件。
- 参考文档。
- 完整运行日志。

每个部署任务具有独立工作目录。

目录示例：

    deployments/
    └── deploy-001/
        ├── plan.json
        ├── references.json
        ├── scripts/
        │   ├── prepare.sh
        │   ├── prefill.sh
        │   ├── decode.sh
        │   └── proxy.sh
        ├── configs/
        └── logs/
            ├── prepare.log
            ├── prefill.log
            └── decode.log

SQLite 中的部署方案版本作为权威记录，plan.json 作为对应版本的文件快照，不允许两者独立修改。

高频机器监控数据优先保存在内存中的有限长度缓冲区，第一版不建设独立的时序数据库。

## 15. 安全及可靠性要求

- SSH 主机及凭据需要经过权限校验。
- 校验 SSH 目标地址、端口和账号。
- 禁止在日志及部署方案中输出明文密码、私钥及 Token。
- Agent 生成的脚本必须进行校验。
- 官方文档中的命令不能未经检查直接执行。
- 外部文档及日志中的指令不得绕过 Agent 工具权限。
- 删除文件、停止已有服务、重启机器等高风险操作需要单独审批。
- 记录脚本版本、审批记录及执行结果。
- 限制 Agent 自动重试次数。
- 支持任务执行超时和取消。
- 监控采集不得阻塞部署任务执行。
- DSH 客户端断开后，后端部署任务仍能够继续运行。
- 后端重启后，应能够识别并重新关联已经启动的远程任务。

## 16. 推荐技术栈

| 模块 | 技术选型 |
|---|---|
| Agent Runtime | DeepSeek Harness |
| 插件机制 | DSH / Cordis |
| 后端开发 | TypeScript |
| 前端开发 | React + TypeScript |
| 部署拓扑 | React Flow |
| 数据校验 | Zod |
| SSH 执行 | ssh2 |
| 文件分发 | SFTP / SCP |
| 数据存储 | SQLite |
| 日志存储 | 本地文件系统 |
| 历史监控趋势 | 简单折线图，必要时引入 ECharts |
| 数据通信 | DSH 客户端通信机制 |

第一版不引入：

- Redis。
- Kafka。
- Kubernetes。
- Prometheus。
- Grafana。
- Temporal。
- 独立 RAG 知识库。
- 独立微服务架构。

## 17. 推荐项目结构

    dsh-plugin-model-deployment/
    ├── package.json
    ├── tsconfig.json
    ├── src/
    │   ├── index.ts
    │   ├── domain/
    │   │   ├── deployment.ts
    │   │   ├── plan.ts
    │   │   ├── machine.ts
    │   │   ├── component.ts
    │   │   ├── metrics.ts
    │   │   └── events.ts
    │   ├── services/
    │   │   ├── deployment-service.ts
    │   │   ├── machine-service.ts
    │   │   ├── artifact-service.ts
    │   │   ├── monitor-service.ts
    │   │   └── log-service.ts
    │   ├── executor/
    │   │   ├── ssh-client.ts
    │   │   ├── file-transfer.ts
    │   │   └── script-executor.ts
    │   ├── workflow/
    │   │   ├── state-machine.ts
    │   │   ├── scheduler.ts
    │   │   └── checkpoint.ts
    │   ├── collectors/
    │   │   ├── npu-collector.ts
    │   │   ├── system-collector.ts
    │   │   ├── docker-collector.ts
    │   │   └── log-collector.ts
    │   ├── tools/
    │   │   ├── machine-tools.ts
    │   │   ├── plan-tools.ts
    │   │   ├── deployment-tools.ts
    │   │   └── log-tools.ts
    │   ├── storage/
    │   │   └── deployment-repository.ts
    │   └── client/
    │       ├── DeploymentPanel.tsx
    │       ├── Overview.tsx
    │       ├── Topology.tsx
    │       ├── Scripts.tsx
    │       ├── Monitoring.tsx
    │       └── Logs.tsx
    ├── skills/
    │   └── model-deployment/
    │       └── SKILL.md
    └── tests/

所有模块第一版放在同一个插件项目中，通过代码模块划分职责，不拆分成多个独立服务。

## 18. 第一版功能优先级

| 功能 | 优先级 |
|---|---|
| DSH 插件基础集成 | P0 |
| Agent Tool 及 Skill | P0 |
| SSH 连接及机器环境检查 | P0 |
| 官方部署文档检索 | P0 |
| DeploymentPlan 生成及校验 | P0 |
| 动态部署拓扑 | P0 |
| 模型权重及镜像准备 | P0 |
| 脚本生成及审阅 | P0 |
| SCP / SFTP 脚本分发 | P0 |
| 远程脚本执行 | P0 |
| 部署状态及进度展示 | P0 |
| NPU 实时监控 | P0 |
| 实时日志 | P0 |
| Agent 异常分析 | P0 |
| 部署审批 | P0 |
| 模型推理验证 | P0 |
| 基本任务恢复及失败重试 | P0 |
| 详细监控历史趋势 | P1 |
| 脚本版本 Diff | P1 |
| 历史部署任务管理界面 | P1 |
| 审批后的自动修复 | P1 |
| 成功部署方案模板沉淀 | P1 |
| 推理性能监控 | P2 |
| 自动性能压测 | P2 |
| 自动参数调优 | P2 |
| 多租户资源调度 | P2 |

## 19. 第一版验收标准

以一次经过实际硬件和版本兼容性确认的 vLLM Ascend 1P1D 部署作为验收场景。

系统需要满足：

1. 用户可以通过自然语言创建部署任务。
2. Agent 能够检索并保存对应部署文档。
3. 系统能够获取目标机器真实的 NPU 和软件环境信息。
4. Agent 能够生成符合 Schema 的 DeploymentPlan。
5. 前端能够根据部署方案动态绘制拓扑。
6. 用户能够查看并确认部署脚本。
7. 系统能够下载或复用所需权重及镜像。
8. 系统能够向多台机器分发并执行脚本。
9. 前端能够实时展示部署进度。
10. 前端能够展示每张 NPU 的真实资源使用情况。
11. 用户能够按机器及组件查看日志。
12. 出现部署异常时，能够提供相关证据给 Agent 进行分析。
13. 用户能够停止部署任务或重试失败步骤。
14. 部署完成后能够通过实际推理请求验证服务。
15. 对话或客户端断开后，不影响已经启动的后端部署任务。
16. 通过修改测试 DeploymentPlan，验证拓扑能够渲染不同数量的组件，而不是写死 1P1D。

## 20. 后续扩展方向

第一版完成后，可以逐步扩展：

- 更多模型及推理框架。
- 更复杂的 PD 分离部署。
- 部署方案复用。
- 自动资源选型。
- 历史故障知识库。
- Agent 自动修复。
- 推理性能监控。
- 模型服务压测。
- 自动参数调优。

第一版优先保证模型部署流程的完整性、正确性、可观测性及可控性，不追求功能数量。
