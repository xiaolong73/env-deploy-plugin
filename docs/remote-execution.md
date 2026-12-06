# SSH2 连接与远端执行

机器探测、监控、脚本上传、脚本执行和服务日志跟读统一调用 `SshService`，由 `ssh2` 建立连接。DSH Host 通过 Cordis 提供 `modelDeploymentSsh`，内置任务服务也复用这个实例。可选的独立任务服务从同一工厂创建自己的连接池。工具层负责审批，日志层负责重连、断点、归档和脱敏。

## 从对话同步机器

在 DSH 对话中提供目标机器的 IP、主机名或 SSH 别名。Agent 提取已有信息并调用 `record_ascend_machines`，将当前会话的目标同步到「模型部署 → 机器」。探测和监控沿用对话指定的 SSH 端口，并使用该地址和端口对应的本机信任记录与凭据。

需要进行远端操作时，DSH Host 优先复用本机已保存的 SSH 连接。新机器通过密码接入时，Host 从用户在对话中提供的机器信息读取地址、端口、账号和密码，并直接登录。凭据无法匹配时，工具返回具体机器和原因。登录成功后，插件保存机器信息和凭据。探测、监控和脚本交付使用本机保存的凭据，工具结果提供连接状态和机器信息。

也可以在对话中上传机器信息附件并要求连接。Host 按附件原文件名直接读取原件，每次最多连接 16 台机器，未填端口时使用 22。

- UTF-8 `.txt` 每台机器从 `IP: 192.0.2.10` 或 `主机名: node-01` 一行开始，其后逐行填写 `用户名`、`密码` 和可选的 `端口`。
- `.csv`、`.xlsx`、`.xls` 的首行填写 `IP` 或 `主机名`、`用户名`、`密码`、`端口`，后面每行一台。`端口`列可省略，同时填写 IP 和主机名时使用 IP。Excel 支持多个可见工作表，凭据列请填写实际值，并把有前导零的密码设为文本。CSV 支持 UTF-8 和 GB18030 编码。

读取本机已接入的机器列表或采集监控数据时，工作台沿用 DSH 的登录凭据。

已通过密码接入的机器使用接入返回的 `target`。也可用 SSH 别名或 `user@host` 并指定实际端口直连。直连可使用该目标的密码、SSH agent 或本机默认私钥。

独立任务服务要跟读这些机器的日志时，需要读取同一个本机 SSH 配置目录。

## 使用本机配置文件

已知机器的 IP 和登录账号时，可在运行 DSH 的机器上配置 SSH2。将密码保存在仅当前用户可读的本机文件，命令里只传文件路径。端口默认是 22。

```sh
node scripts/setup-ssh-access.mjs --host 192.0.2.10 --user ops --password-file /path/to/password-file
```

也可通过 `--info PATH` 从本机机器信息文件读取，每行填写一个字段，例如 `IP`、`用户名`、`端口`、`密码`，用冒号跟字段值。命令先通过 SSH2 登录并执行 `hostname`，成功后才保存目标。重启 DSH Host 后，在对话里提供 `ops@192.0.2.10` 即可探测。若使用独立任务服务采集日志，也需让它读取对应的配置并重启。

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
- 配置工具按实际地址、端口和账号分别保存密码。SSH agent 无法完成公钥认证时，连接可继续尝试默认私钥（`id_ed25519` 或 `id_rsa`）。已加密的私钥可通过 SSH agent 解锁。旧的共用口令文件 `~/.dsh-deploy/ssh-password` 仅用于匹配显式配置的主机、端口和账号的目标。

从 OpenSSH 迁移时，将 `HostName`、`User` 和 `Port` 写进别名对应的目标条目。插件使用可直连的管理地址或环境提供的网络通路。原来的 `DSH_DEPLOY_SSH_BACKEND` 开关可以移除。

配置别名和非默认端口时，可以用以下命令。

```sh
node scripts/setup-ssh-access.mjs --alias node-01 --host 192.0.2.10 --user ops --port 2222 --password-file /path/to/password-file
```

更新已有目标的密码时，重新运行同一配置命令并指定新密码文件。用 `--remove --host HOST --user USER [--port PORT]` 清除该登录在本机保存的密码。仅传 `--remove` 会清除旧的共用口令。

## 接口与连接生命周期

- `run` 执行短命令并返回 stdout；`stream` 分别提供 stdout、stderr 和退出事件；`upload` 用 SFTP 写入校验过的绝对目录；`resolveTarget` 读取目标元数据，无需建立连接。四个方法都可通过 `{ port }` 指定本次连接使用的端口，省略时沿用目标配置。
- Cordis 调用方可通过 `ctx.inject(['modelDeploymentSsh'], …)` 获取接口，例如注入后调用 `modelDeploymentSsh.run(target, ['hostname'], { timeout: 5000, signal })`。工作台接入的目标已绑定端口，显式指定其他端口会被拒绝。
- SSH2 按登录账号、实际地址和端口复用连接并合并并发握手。进行中的命令、日志流或 SFTP 传输会持有连接，空闲后由池回收。
- 命令取消会停止本地等待并关闭通道。SSH 中断后的远端脚本状态须重新核实，服务不会自动重跑脚本。
- 脚本交付仍经独立审批，约束写入目录并拒绝覆盖同名文件。需要回读 SHA-256 时显式请求。
