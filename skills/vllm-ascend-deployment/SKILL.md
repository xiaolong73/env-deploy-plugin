---
name: vllm-ascend-deployment
description: 为昇腾 NPU 上的 vLLM Ascend 模型查询指定版本的官方部署方案，按目标机器生成并审阅部署计划、脚本与配置，或在 DSH 中演练机器探测、资源准备、启动和推理验证。
---

# vLLM Ascend 部署

## 查询官方方案

1. 提取完整模型 ID，保留仓库名、版本、规模和变体。沿用用户给出的 vLLM Ascend 中文文档版本。缺少版本时，用 `ask_user_question` 提供常用选项 v0.30.0、v0.23.0、v0.18.0，并允许用户填写其他已发布版本。缺少提问工具时直接在对话里询问。
2. 调用 `lookup_ascend_deployment`，传入 `model`、`version` 和用户指定的 `topology`（如 `2P1D`）。展示工具返回的方案标题、适用硬件和链接，使用用户明确选定的方案。`topologyMatched: false` 时，告知用户该版本中未找到对应拓扑，请其从官方备选中选择。模型未匹配时展示相关建议，查询失败时说明失败原因，等待用户补充准确的 ID、文档版本或官方章节原文。
3. 携带同一模型和版本再查一次，将所选方案的 `id` 作为 `section`。从 `selected`、`sections`、`setup` 和 `resources` 读取方案、启动片段、前置要求、镜像与权重候选。用户只问文档时，给出对应章节和适用条件即可。

## 生成并审阅方案

- 核对目标机器的主机名、IPv4、角色、网卡、可用 NPU 型号和数量。汇总缺失项后一起询问。用户允许使用演示机器时，按所选官方章节的硬件和拓扑构造样例，使用 `demo-node-01` 等主机名与 `192.0.2.0/24` 文档示例地址，并标明这些是演示输入。需要探测时，将机器清单交给 `mock_ascend_deployment` 的 `inspect`，保留返回的 `jobId`。机器对象字段为 `hostname`、`address`、`role`（`prefill`、`decode`、`colocated` 或 `support`）、`nic`、`npuModel`、`npuCount`。
- 选定带 Tag 或 Digest 的镜像并标明拉取或复用。确认权重仓库或复用来源、版本、格式、绝对路径及获取方式。根据原文核对软硬件兼容性、NPU 分配、启动依赖和验证路径。候选有歧义或缺失时，向用户确认。用户授权使用演示值时，在审阅中标明假设和待核实项。
- 从所选章节改写命令和配置。将 IP、网卡、模型路径和镜像绑定到具体机器和资源，保留章节链接。核对示例地址和占位符、脚本所属主机、端口、设备分配、启动顺序及就绪条件。把无法可靠绑定的参数留在预览的待确认项里，确认前停止演练推进。脚本内容供审阅，演练通过工具参数传递脚本文本。
- 在 DSH 对话中展示部署方案和脚本预览。用户只要方案时在这里结束。继续演练时，用 `save_plan` 传入 `jobId` 与 `plan`，后者包含 `docsVersion`、`section`（官方章节 URL）、`topology`（有 P/D 数量时写成 `2P1D` 等）、`image`（`ref`、`action`）、`weights`（`source`、`revision`、`format`、`path`、`action`）以及按执行顺序排列的 `scripts`（`name`、`hosts`、`source`、`preview`）。镜像动作使用 `pull` 或 `reuse`，权重动作使用 `download` 或 `reuse`。把每台机器实际分配的 NPU 编号写入 `allocations`（`hostname`、`devices`），并在 `connections` 中记录方案确认的跨机器连接（`source` 和 `target` 是主机名，`type` 为 `http`、`kv` 或 `control`，`protocol` 是具体用途或协议）。工作台从工具事件同步方案和执行进度。调整已保存的方案时重新建立演练任务，并确认更新后的方案。

## 演练执行

机器探测、权重和镜像准备、脚本下发与启动、健康检查和推理请求一律调用 `mock_ascend_deployment`。部署请求进入演练前明确告知用户执行为 Mock。用户明确要求操作真实环境时，告知当前 skill 提供方案审阅和模拟执行。工具不可用时说明进度停在哪里，保留已经取得的文档和方案。

1. 展示镜像与权重的获取方式、目标机器和路径。明确取得本次资源准备的确认后，以 `jobId` 和 `confirmed: true` 调用 `prepare`。按返回结果汇报各机器的模拟准备状态。
2. `prepared` 后展示机器、角色、NPU 分配和将要下发的脚本。明确取得本次启动的确认后，以 `jobId` 和 `confirmed: true` 调用 `deploy`。用户未确认时停在当前阶段。资源准备确认只覆盖 `prepare`。
3. `deployed` 后自动调用 `verify`。只有工具返回 `verified`，并给出健康检查和推理结果，才能报告模拟验证通过。附上 `jobId`、部署章节链接和关键结果。
4. 用户查询任务进度时，对同一 `jobId` 调用 `status`。有失败时，引用当前阶段、机器、脚本、退出码或用户提供的日志，说明可能原因和下一步核查项。报告中保留 `Mock` 或「模拟」标识，结论以实际工具返回为准。
