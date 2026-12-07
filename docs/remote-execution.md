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

## Agent 单次命令与文件上传

两个工具都使用 `list_ascend_ssh_connections` 或 `connect_ascend_ssh` 返回的 `target` 作为 `hostId`，连接由插件管理。`ssh_exec` 和 `ssh_upload` 校验 SSH 目标后直接执行，无需逐次审批。`ssh_exec` 自动识别受支持的只读查询并把机器字段同步到工作台。传入 `stage: inspect` 时不校验命令内容，任何命令都会执行。

| 工具 | 输入 | 返回 |
| --- | --- | --- |
| `ssh_exec` | `hostId`、`command`，可选 `timeoutMs`（默认 25000 毫秒）和 `stage: inspect` | `executionId`、`success`、`stdout`、`stderr`、`exitCode`、`truncated`，操作失败时可带 `error` |
| `ssh_upload` | `hostId`、`localPath`、`remotePath` | `executionId`、`success`、`remotePath`、`bytesTransferred`，操作失败时带 `error` |

`ssh_exec` 适用于环境检查、进程检查、监听端口查询和短段日志读取。每条命令在独立的非交互通道运行。`success` 表示退出码为 `0`，未收到退出码时 `exitCode` 为 `null`。

`ssh_upload` 的 `localPath` 是 DSH Host 上本地普通文件的绝对路径，`remotePath` 是含文件名的远端 Linux 绝对路径。SFTP 按需创建缺失的目录。上传先写入同目录的临时文件，传输完成后用 OpenSSH 的 `posix-rename@openssh.com` 扩展原子替换目标文件。没有该扩展的服务器仍可上传到新路径。`bytesTransferred` 统计 SFTP 已确认写入的字节数，发布失败时也可能大于零。超时、取消或断连后先核对目标路径和远端状态。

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

- `run` 执行短命令并返回 stdout；`stream` 分别提供 stdout、stderr 和退出事件；`upload` 用 SFTP 写入校验过的绝对目录；`resolveTarget` 读取目标元数据，无需建立连接。四个方法都可通过 `{ port }` 指定本次连接使用的端口，省略时沿用目标配置。
- Cordis 调用方可通过 `ctx.inject(['modelDeploymentSsh'], …)` 获取接口，例如注入后调用 `modelDeploymentSsh.run(target, ['hostname'], { timeout: 5000, signal })`。工作台接入的目标已绑定端口，显式指定其他端口会被拒绝。
- SSH2 按登录账号、实际地址和端口复用连接并合并并发握手。进行中的命令、日志流或 SFTP 传输会持有连接，空闲后由池回收。
- 命令取消会停止本地等待并关闭通道。SSH 中断后的远端脚本状态须重新核实，服务不会自动重跑脚本。
- `ascend_script_delivery` 和 `run_ascend_script` 分别直接分发和运行脚本。绑定部署任务时校验已确认的方案版本和操作范围。分发约束写入目录并保留同名文件，需要回读 SHA-256 时显式请求。
