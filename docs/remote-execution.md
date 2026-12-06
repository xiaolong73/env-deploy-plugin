# SSH2 连接与远端执行

机器探测、监控、脚本上传、脚本执行和服务日志跟读统一调用 `SshService`，由 `ssh2` 建立连接。DSH Host 通过 Cordis 提供 `modelDeploymentSsh`，内置任务服务也复用这个实例。可选的独立任务服务从同一工厂创建自己的连接池。工具层负责审批，日志层负责重连、断点、归档和脱敏。

## 单机部署：检查不弹窗，执行确认一次

已接入机器、本地 Docker 镜像和模型权重可走单机路径。`probe_ascend_machines` 的可选部署检查直接返回有界的结构化结果，不上传、执行用户提供的脚本或写远端报告。`deploy_ascend_single_node` 的 `preview` 先生成脚本并同步到右侧「模型部署 → 脚本」，不会上传或执行。`start` 只接受同会话的 `previewId`；经一次 DSH 审批后，上传并核对同一份脚本字节再执行。参数变更、预览失效或审批拒绝后如需重提，必须重新生成预览。原有独立上传、脚本运行和日志跟读仍按各自审批规则处理。

通过任务的 `status`、`logs` 查询所属会话的阶段和推理证据；工作台复用现有执行监控。只通过本机回环端点验收，不等同于公网可访问。冲突、断连、超时和取消不自动重试、不保证撤销已产生的远端效果。具体设备、挂载、启动参数以审批卡为准。超出受支持的硬件或教程参数时明确停止，不静默改用近似配置。

## 从对话同步机器

在 DSH 对话中提供目标机器的 IP、主机名或 SSH 别名。Agent 提取已有信息并调用 `record_ascend_machines`，将当前会话的目标同步到「模型部署 → 机器」。探测和监控沿用对话指定的 SSH 端口，并使用该地址和端口对应的本机信任记录与凭据。

需要进行远端操作时，Agent 可用 `list_ascend_ssh_connections` 查找本机已保存的连接，后续操作使用对应的 `target`。

接入新机器时，Agent 从对话或可读取的附件中提取连接信息，每台机器调用一次 `connect_ascend_ssh`。接口接收 `hostname`、`username`、可选的 `port`（默认 22），以及 `password` 或 `privateKey`。`privateKey` 接收未加密私钥全文。登录成功后，插件在本机保存凭据，返回连接状态和机器信息供探测、监控和脚本交付使用。

读取本机已接入的机器列表或采集监控数据时，工作台沿用 DSH 的登录凭据。

已接入的机器使用接入返回的 `target`。也可用 SSH 别名或 `user@host` 并指定实际端口直连。直连可使用该目标的密码、SSH agent 或本机默认私钥。

独立任务服务要跟读这些机器的日志时，需要读取同一个本机 SSH 配置目录。

## Agent 临时 SSH 会话

`ascend_ssh_session` 在已经接入的 Linux 机器上，通过现有 SSH2 连接打开一个持久 Bash 通道。`open` 接受登记的 `target`，经一次 DSH 审批后返回当前对话专用的 `sessionId`。同一台机器上的会话与探测、日志和脚本任务共享连接，各自持有独立通道。

`run` 接受 `sessionId`、Bash 命令和可选的 `timeoutMs`。命令串行执行，工作目录、变量和函数保留在该 Bash 中。命令应在前台运行，标准输入为空。工具分别返回 `stdout`、`stderr`、`exitCode` 及 `truncated`。`close` 释放通道。空闲 5 分钟或打开满 30 分钟时自动关闭。超时、取消或断连后，先核对远端状态。

临时会话用于探测和排查。批量探测继续由 `probe_ascend_machines` 回填工作台。拉取镜像、下载权重、修改配置和启动模型服务继续通过脚本预览、审批、分发与执行。若部署环境要求由远端权限强制区分操作，给临时会话登记专用的低权限 SSH 账号。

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
- 脚本交付仍经独立审批，约束写入目录并拒绝覆盖同名文件。需要回读 SHA-256 时显式请求。
