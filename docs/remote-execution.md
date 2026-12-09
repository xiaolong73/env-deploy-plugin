# SSH2 连接与远端执行

机器探测、监控、脚本上传、脚本执行和服务日志跟读统一调用 `SshService`，由 `ssh2` 建立连接。DSH Host 通过 Cordis 提供 `modelDeploymentSsh`，内置任务服务也复用这个实例。可选的独立任务服务从同一工厂创建自己的连接池。工具层负责参数校验与用例调用，日志层负责重连、断点、归档和脱敏。

## 单机部署

已接入机器、本地 Docker 镜像和模型权重可走单机路径。Agent 用 `ssh_exec` 核对指定的镜像、权重路径和机器条件。`deploy_ascend_single_node` 的 `preview` 生成脚本预览并同步到「POC测试 → 脚本」。`start` 接收同会话的 `previewId`，直接上传并核对预览的脚本，再检查制品和启动约束。每个预览只能执行一次；参数变更、预览已消费或执行失败后如需重试，须重新生成预览。

通过任务的 `status`、`logs` 查询所属会话的阶段和推理证据；工作台复用现有执行监控。只通过本机回环端点验收，不等同于公网可访问。冲突、断连、超时和取消不自动重试、不保证撤销已产生的远端效果。具体设备、挂载、启动参数以预览生成的脚本为准。超出受支持的硬件或教程参数时明确停止，不静默改用近似配置。

## 从对话同步机器

在 DSH 对话中提供目标机器的 IP、主机名或 SSH 别名。Agent 提取已有信息并调用 `record_ascend_machines`，将当前会话的目标同步到「POC测试 → 机器」。探测和监控沿用对话指定的 SSH 端口，并使用该地址和端口对应的本机信任记录与凭据。

需要进行远端操作时，Agent 可用 `list_ascend_ssh_connections` 查找本机已保存的连接，后续操作使用对应的 `target`。

接入新机器时，Agent 从对话或可读取的附件中提取连接信息，每台机器调用一次 `connect_ascend_ssh`。接口接收 `hostname`、`username`、可选的 `port`（默认 22），以及 `password` 或 `privateKey`。`privateKey` 接收未加密私钥全文。登录成功后，插件在本机保存凭据，返回连接状态和机器信息供探测、监控和脚本交付使用。

读取本机已接入的机器列表或采集监控数据时，工作台沿用 DSH 的登录凭据。

已接入的机器使用接入返回的 `target`。脚本分发、脚本运行、监控和日志还支持已配置的 SSH 别名或 `user@host`，并沿用实际端口和凭据。

独立任务服务要跟读这些机器的日志时，需要读取同一个本机 SSH 配置目录。

## Agent 单次命令与文件传输

两个工具都使用 `list_ascend_ssh_connections` 或 `connect_ascend_ssh` 返回的 `target` 作为 `hostId`，连接由插件管理。`ssh_exec` 和 `ssh_scp` 校验 SSH 目标后直接执行或传输，无需逐次审批。`ssh_exec` 自动识别受支持的只读查询并把机器字段同步到工作台。传入 `stage: inspect` 时不校验命令内容，任何命令都会执行。`ssh_exec` 的 `hostId` 和 `ssh_scp` 的 `target` 都可以写工作台返回的 `target`，也可以直接写同一台机器的 IP 或主机名：已接入工作台的目标按登记的主机名、端口和账号取凭据，未接入但在 `ssh-trust` 登记过的目标同样可用，其余地址会报「没有可用凭据」。

| 工具 | 输入 | 返回 |
| --- | --- | --- |
| `ssh_exec` | `hostId`、`command`，可选 `timeoutMs`（默认 25000 毫秒）和 `stage: inspect` | `executionId`、`success`、`stdout`、`stderr`、`exitCode`、`truncated`，操作失败时可带 `error` |
| `ssh_scp` | `action`（`push`/`pull`/`status`）、`files`、`target` 或 `targets`，可选 `port`、`overwrite`、`verify`、`taskId`、`planVersion` | `deliveryId`、`status`、目标与文件清单；`push` 多目标时带 `targets` 逐目标回执 |

`ssh_exec` 适用于环境检查、进程检查、监听端口查询和短段日志读取。每条命令在独立的非交互通道运行。`success` 表示退出码为 `0`，未收到退出码时 `exitCode` 为 `null`。

`ssh_scp` 覆盖两个方向，单次最多 32 个文件：

- `push` 把 DSH Host 上的本地文件（`from`）或正文（`body`）写到远端 `to`；`to` 以 `/` 结尾按目录处理并需要 `name`，否则按完整文件路径。目录按需创建，先写同目录临时文件，传输完成后用 OpenSSH 的 `posix-rename@openssh.com` 扩展原子替换目标文件；没有该扩展的服务器仍可写到新路径。默认覆盖同名文件，`overwrite: false` 改为独占创建、遇到同名文件即失败。`verify: true` 时按远端回读的 SHA-256 逐个校验。
- `pull` 把远端文件拉回 DSH Host 本地，同样经临时文件原子落盘；`overwrite: false` 时本地已存在即失败。
- 多机用 `targets` 传 `target`/`port` 列表，同一批文件写到每台机器的相同远端路径；同一端点内串行，不同端点最多 3 个并发，逐目标返回回执。
- 绑定任务时，`target` 可以写方案登记的目标，也可以写同一台机器的工作台别名或 IP：插件按解析后的主机名与端口判断是否为同一台机器，回执里同时给出方案登记的目标（`target`）和本次的写法（`requestedTarget`），分发进度按方案登记的目标累计。目录、文件名或 SHA-256 与方案不一致仍然拒绝，并在错误里列出该目录登记的目标。
- 超时、取消或断连后先核对目标路径和远端状态。

## 机器探测与结果同步

Agent 根据请求和部署方案选择检查命令并传 `stage: inspect`，总览显示探测状态。命令内容不受限制：`hostname`、`npu-smi info`、`ip -4 route get <IPv4>`、`free -h`、`df -hP`、`ss -H -ltn`、Docker 状态查询等标准只读查询会被识别，额外把主机名、IP、网卡和 NPU 字段同步到工作台；`ls`、`cat`、`npu-smi info -t board -i 0` 这类未被识别的命令照常执行，只是不同步字段。Agent 从输出提取已核实的信息，再通过 `record_ascend_machines` 同步至「机器」页。已有部署任务的预检和资源准备证据可用任务工具的 `step` 动作记录。

单独执行 `hostname`、`npu-smi info`、`ip route get` 或受支持的 `ip addr` 查询时，插件从成功且完整的输出提取主机名、NPU 型号与数量、候选内网 IP 和网卡。先于机器登记取得的结果按 SSH 目标保存，登记后自动合并。Agent 核实业务链路后可通过 `record_ascend_machines` 更新确认值。

## 已有本机配置的兼容性

目标配置保存在运行进程用户的 `~/.dsh-deploy/ssh-trust.json`（Windows 为 `%USERPROFILE%\.dsh-deploy\ssh-trust.json`）。`DSH_DEPLOY_SSH_CONFIG_DIR` 可指定本机配置目录。也可在进程启动环境中设置 `DSH_DEPLOY_SSH_TRUST`，值为相同结构的 JSON。环境中的同名目标覆盖本机文件条目。修改后重启读取配置的进程。 [旧配置兼容说明](ssh-host-trust.md)

```json
{
  "node-01": {
    "hostname": "192.0.2.10",
    "username": "ops",
    "port": 2222
  }
}
```

- 键可以是常用别名、实际主机名或 IPv4。省略 `hostname` 时，用键作为直连地址。省略 `port` 时使用 22。可传 `node-01` 或 `admin@node-01`，后者显式选择登录账号。
- 按地址、端口和账号保存的旧密码可继续使用。SSH agent 无法完成公钥认证时，连接可继续尝试默认私钥（`id_ed25519` 或 `id_rsa`）。已加密的私钥可通过 SSH agent 解锁。旧的共用口令文件 `~/.dsh-deploy/ssh-password` 仅用于匹配显式配置的主机、端口和账号的目标。

从 OpenSSH 迁移时，将 `HostName`、`User` 和 `Port` 写进别名对应的目标条目。插件使用可直连的管理地址或环境提供的网络通路。原来的 `DSH_DEPLOY_SSH_BACKEND` 开关可以移除。

## 接口与连接生命周期

- `run` 执行短命令并返回 stdout；`stream` 分别提供 stdout、stderr 和退出事件；`upload` 用 SFTP 写入校验过的绝对目录；`download` 用 SFTP 把远端文件原子写回本地；`resolveTarget` 读取目标元数据，无需建立连接。这些方法都可通过 `{ port }` 指定本次连接使用的端口，省略时沿用目标配置。
- Cordis 调用方可通过 `ctx.inject(['modelDeploymentSsh'], …)` 获取接口，例如注入后调用 `modelDeploymentSsh.run(target, ['hostname'], { timeout: 5000, signal })`。工作台接入的目标已绑定端口，显式指定其他端口会被拒绝。
- SSH2 按实际地址、端口和登录身份复用连接并合并并发握手。每条连接默认最多 8 个命令、日志或 SFTP 通道，其中日志最多 4 个；超出配额的操作限时排队，日志排队不能占满短操作的等待队列。日志槽位持续占满时，额外来源不视为已开始跟读，排队超时后会记录中断并退避重连。连接空闲后由池回收。这是插件自身的上限，不会更改服务器的 `MaxSessions`；服务器设置更低时仍可能拒绝通道。
- 命令取消会停止本地等待并请求关闭通道，确认关闭后才释放槽位。若通道迟迟不关闭，旧连接退出复用，尽量让已开始的其他操作完成。仅在服务器明确拒绝打开通道、远端命令尚未提交时，才在换连接后重试一次；不自动重跑可能已执行的命令、上传或推理。
- `ssh_scp` 和 `run_ascend_script` 分别直接传输和运行脚本。传 `taskId` 与 `planVersion` 时按已确认的方案版本校验目标目录、文件名、SHA-256 与端口，并把逐目标回执记入分发进度；`pull` 与 `status` 不参与任务记录。文件内容可给正文，也可给 DSH Host 上的本地绝对路径，不限扩展名。需要回读 SHA-256 时显式请求。不传 `taskId` 也能传输，但不会累计分发进度，`prepare` 和 `start` 会被「请先完成当前方案的全部脚本分发」挡住。
- 任务已 `start` 后，方案的脚本内容、目录和其余字段不能再改，只允许重新绑定分发目标（换成同一台机器的其他写法，或换到方案里另一台已登记机器）；重新绑定后方案版本号加一、分发进度重置为待分发，已核实过的机器事实随版本平移，已交付记录清空。改脚本内容或目录只能新建任务。

## 多节点 P/D 执行

- **分发**：`ssh_scp` 的 `targets` 每次最多并行处理 3 个不同的已解析 SSH 主机端点；同一主机与端口串行，逐目标按输入顺序返回回执。单台失败不阻塞其他独立节点。取消会停止安排未开始的传输，已发起的操作可能已写入文件；不自动重传。
- **准备和启动**：`run_ascend_script` 的 `batch` 只执行显式提交的一波，绑定当前任务和方案版本。常规准备建议每波不超过 3 台；工具和运行跟踪器最多容纳 16 个并发脚本，协调启动的 rank 可以放在同一波。并行执行不代表同一时刻抵达远端。资源下载不能同时写同一个共享权重目录。前置波退出成功可通过 `after` 门控；阶段的制品校验、进程就绪和教程要求的依赖由调用方核实。
- **核对结果**：用 `run_ascend_script` 的 `status` 按 `requestId` 或 `runIds` 查询逐项执行状态。批次 ID 的防重放仅在当前宿主服务生命周期内有效；中断或重启后应先核对远端状态，不得把重新提交当作查询。经实际业务 Proxy 调用 `verify_ascend_inference`，检查健康接口和模型列表，并成功完成一次真实推理才算部署通过；不以脚本返回、监听端口或日志代替推理。
