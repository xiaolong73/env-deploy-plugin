---
name: vllm-ascend-deployment
description: 为昇腾 NPU 上的 vLLM Ascend 模型查询官方部署方案，登记用户给出的目标机器，生成并审阅部署计划和脚本。在 DSH 中演练部署，或用普通 Linux 服务器真实验收脚本分发与校验。
---

# vLLM Ascend 部署

## 同步目标机器到工作台

- 当用户在对话中提供或更正目标机器时，先调用 `record_ascend_machines`，传入当前清单 `machines`，每项至少有 `target`（用户给出的 SSH 别名、主机名或 IP）。只登记已有的信息。用户名、SSH 端口、网卡、节点角色、NPU 型号和数量分别填入 `username`、`port`、`networkInterface`、`role`、`npuModel`、`npuCount`。用户同时提供别名和实际主机名或 IP 时，将地址填入 `address`。用户提供的是 `user@host` 时，将其拆成 `username` 和 `target`。
- 更新时提交当前会话的完整目标清单，保留尚未更改的机器与字段。已知信息可直接登记，无需用户补齐。不要传密码、私钥、令牌或原始对话。把模拟探测结果留在演练任务中，勿写入对话提供的清单。
- 用户只要求登记时，在工具成功后告知可以在右侧查看。登记本身不会登录服务器。

## 普通 Linux 脚本交付验收

用户想在普通服务器上先试生成和分发脚本时，从这里开始。复用已有 SSH 配置，先只收 `target`（SSH 别名或 `user@host`）。服务器需要启用 SFTP，连接使用 DSH 运行账号已有的 SSH 密钥或 SSH agent，以及受信任的 SSH 主机记录。

1. 生成一个只打印验收标记的 Bash 脚本作为首轮样例。用户提供已审阅的脚本或只想分发模型部署脚本时，沿用指定内容。用 `ascend_script_delivery` 的 `prepare` 传入 `target` 和 `files`（每项为 `name`、`body`），在本地做 Bash 语法检查并固定交付内容。
2. 展示脚本、目标、SFTP 起始目录下的交付子目录和 SHA-256。用户要求分发时，以 `deliveryId` 调用 `transfer`。工具通过 DSH 审批卡片取得本次确认后才上传，随后回读逐个校验。这个流程的验收范围是脚本交付，服务器上的脚本仅作为文件保存。
3. 只有工具返回 `verified` 时才报告分发和校验通过，附目标、远端目录和各脚本的 SHA-256。连接或校验失败时报告工具证据。需要重试时生成新的交付记录，保留原目录供核对。

## 查询官方方案

1. 提取完整模型 ID，保留仓库名、版本、规模和变体。沿用用户给出的 vLLM Ascend 中文文档版本。缺少版本时，用 `ask_user_question` 提供常用选项 v0.30.0、v0.23.0、v0.18.0，并允许用户填写其他已发布版本。缺少提问工具时直接在对话里询问。
2. 调用 `lookup_ascend_deployment`，传入 `model`、`version` 和用户指定的 `topology`（如 `2P1D`）。展示工具返回的方案标题、适用硬件和链接，使用用户明确选定的方案。`topologyMatched: false` 时，告知用户该版本中未找到对应拓扑，请其从官方备选中选择。模型未匹配时展示相关建议，查询失败时说明失败原因，等待用户补充准确的 ID、文档版本或官方章节原文。
3. 携带同一模型和版本再查一次，将所选方案的 `id` 作为 `section`。从 `selected`、`sections`、`setup` 和 `resources` 读取方案、启动片段、前置要求、镜像与权重候选。用户只问文档时，给出对应章节和适用条件即可。

## 获取机器信息

- 沿用用户已提供的目标机器。演练只需要每台的 IPv4、主机名或 SSH 别名，缺少目标时集中询问一次。用户允许使用演示机器时，按官方拓扑生成 `192.0.2.0/24` 示例地址。按已选方案分配 `prefill`、`decode`、`colocated` 或 `support` 角色，用户指定过角色时沿用。
- 调用 `mock_ascend_deployment` 的 `inspect`，传入 `model` 和 `machines`，每项填写 `address` 与已知角色 `role`。如果官方章节明确给出对应硬件要求，可用 `npuModel` 与 `npuCount` 设置模拟环境。用返回的 `jobId`、机器主机名、IPv4、网卡、NPU 型号与数量出方案。将这些标为模拟探测值。用户已指定网卡时可通过 `nic` 覆盖；评审时集中确认待核实的参数。
- 当前机器探测为 Mock，只收目标地址。真实 SSH 探测需要可定位的目标和可用的登录方式。已有 SSH 配置可直接复用，其他情况只补缺失的用户名、端口或凭据引用。让可信的凭据入口处理密码和私钥，用户在对话里只提供引用。真实连接成功后，由只读探测返回主机名、网卡、NPU 和 Docker 等环境信息；业务网卡存在多个候选时，再按节点互联要求确认。

## 生成并审阅方案

- 裸机 Docker 方案在保存前按[部署审阅](references/bare-metal-review.md)核对硬件与并行度、镜像与权重、网卡与节点互联、启动与验收四项。沿用已确认的输入，集中确认会影响方案的差异。参数与启动顺序以所选官方章节为准。
- 选定带 Tag 或 Digest 的镜像并标明拉取或复用。确认权重仓库或复用来源、版本、格式、绝对路径及获取方式。根据原文核对软硬件兼容性、NPU 分配、启动依赖和验证路径。候选有歧义或缺失时，向用户确认。用户授权使用演示值时，在审阅中标明假设和待核实项。
- 从所选章节改写命令和配置。将 IP、网卡、模型路径和镜像绑定到具体机器和资源，保留章节链接。核对示例地址和占位符、脚本所属主机、端口、设备分配、启动顺序及就绪条件。把无法可靠绑定的参数留在预览的待确认项里，确认前停止演练推进。脚本内容供审阅，演练通过工具参数传递脚本文本。
- 每个脚本显式指定 `hosts` 和 `runIn`，沿用用户指定的执行位置。检查宿主机驱动、拉取镜像或调用 Docker 创建容器的脚本使用 `runIn: host`。在容器内执行 vLLM 启动命令或检查容器可见设备的脚本使用 `runIn: container`，并填写与创建或复用容器时一致的 `container` 名称。同一脚本在多台目标机器上使用不同容器名时，按容器名拆分步骤。核对容器内可见的设备、脚本路径和权重挂载路径。配置文件随使用它的脚本一起预览。
- 在 DSH 对话中展示部署方案和脚本预览，逐项列出目标机器、执行位置及容器名。用户只要方案时在这里结束。继续演练时，用 `save_plan` 传入 `jobId` 与 `plan`，后者包含 `docsVersion`、`section`（官方章节 URL）、`topology`（有 P/D 数量时写成 `2P1D` 等）、`image`（`ref`、`action`）、`weights`（`source`、`revision`、`format`、`path`、`action`）以及按执行顺序排列的 `scripts`（`name`、`hosts`、`runIn`、`source`、`preview`，容器脚本另需 `container`）。镜像动作使用 `pull` 或 `reuse`，权重动作使用 `download` 或 `reuse`。把每台机器实际分配的 NPU 编号写入 `allocations`（`hostname`、`devices`），并在 `connections` 中记录方案确认的跨机器连接（`source` 和 `target` 是主机名，`type` 为 `http`、`kv` 或 `control`，`protocol` 是具体用途或协议）。工作台从工具事件同步方案和执行进度。调整已保存的方案时重新建立演练任务，并确认更新后的方案。
- 保存裸机方案时，把四项审阅的关键结论和待核实事项分别写入 `plan.review.hardware`、`artifacts`、`network` 和 `acceptance`，每项用一两句。保存后，在请求资源准备确认前先用同样四项汇报，提示用户可在右侧总览展开「部署预检」。明确设备信息来自 Mock、实际链路与制品完整性待实测，复用同一次资源准备确认。

### 脚本交付与容器挂载

1. 按目标宿主机和容器列出交付文件。容器启动脚本及其依赖的 Shell 模板、Python 启动器和配置文件一起交付，保留相对目录结构。在脚本预览中写明宿主机交付绝对目录、容器内挂载目录和启动工作目录。容器内默认使用 `/opt/deploy/scripts`，方案已有路径时沿用。
2. 先向每台目标宿主机分发文件，再核对交付结果。使用 `ascend_script_delivery` 时，按「普通 Linux 脚本交付验收」执行，读取 `verified` 记录的 `destination` 和各文件校验值。确认 `destination` 对应 Docker 守护进程所在宿主机上的实际绝对路径，再将该路径用于挂载源。该工具按单台机器验收 `.sh` 文件，所需的 Python、配置文件和子目录经支持这些文件的交付方式传输，待交付项在方案中标明。
3. 在宿主机创建容器的脚本中，保留所选官方方案的设备、驱动和权重挂载，并为交付目录追加只读绑定挂载。`HOST_SCRIPT_DIR` 使用已经核对的宿主机交付目录，`CONTAINER_SCRIPT_DIR` 使用容器内挂载目录。在 `docker run` 中加入 `--mount "type=bind,source=$HOST_SCRIPT_DIR,target=$CONTAINER_SCRIPT_DIR,readonly"`。复用容器时核对已有挂载是否匹配，将需要重新创建的容器列入启动方案。 [Docker 绑定挂载](https://docs.docker.com/engine/storage/bind-mounts/)
4. 真实启动前，在容器内核对入口脚本和依赖可读，再从方案指定的工作目录执行。对使用 Bash 的入口，可以用 `docker exec --workdir "$CONTAINER_WORK_DIR" "$CONTAINER_NAME" bash "./$SCRIPT_ENTRY"`，其中 `SCRIPT_ENTRY` 是相对该工作目录的脚本路径。Mock 演练展示交付路径、挂载和执行命令，并标明待实测项。 [Docker 执行工作目录](https://docs.docker.com/reference/cli/docker/container/exec/#set-the-working-directory-for-the-exec-process---workdir--w)

## 演练执行

机器探测、权重和镜像准备、脚本下发与启动、健康检查和推理请求一律调用 `mock_ascend_deployment`。部署请求进入演练前明确告知用户执行为 Mock。用户明确要求操作真实环境时，告知当前 skill 提供方案审阅和模拟执行。工具不可用时说明进度停在哪里，保留已经取得的文档和方案。

1. 展示镜像与权重的获取方式、目标机器和路径。明确取得本次资源准备的确认后，以 `jobId` 和 `confirmed: true` 调用 `prepare`。按返回结果汇报各机器的模拟准备状态。
2. `prepared` 后展示机器、角色、NPU 分配，以及每个待下发脚本的目标机器和执行位置。容器脚本同时列出容器名、宿主机交付目录、容器内挂载目录和启动工作目录。明确取得本次启动的确认后，以 `jobId` 和 `confirmed: true` 调用 `deploy`。用户未确认时停在当前阶段。资源准备确认只覆盖 `prepare`。
3. `deployed` 后自动调用 `verify`。只有工具返回 `verified`，并给出健康检查和推理结果，才能报告模拟验证通过。附上 `jobId`、部署章节链接和关键结果。
4. 用户查询任务进度时，对同一 `jobId` 调用 `status`。遇到失败或用户要求分析日志时，使用 `vllm-ascend-log-diagnosis` Skill，沿用当前任务的 `jobId`、阶段和已有证据。报告中保留 `Mock` 或「模拟」标识，结论以实际工具返回为准。
