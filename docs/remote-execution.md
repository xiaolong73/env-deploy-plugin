# SSH2 连接与远端执行

机器探测、监控、脚本上传、脚本执行和服务日志跟读统一调用 `SshService`，由 `ssh2` 建立连接。DSH Host 通过 Cordis 提供 `modelDeploymentSsh`。独立任务服务从同一工厂创建自己的实例。两个进程各自管理连接池并在退出时释放连接；工具层负责审批，日志层负责重连、断点、归档和脱敏。

## 从工作台接入机器

在 DSH 的「模型部署 → 机器」中填写 IP 或主机名、端口、账号和密码，点击「测试并保存」。连接成功后立即可用。Agent 通过 `list_ascend_ssh_connections` 按地址和端口找到机器标识，探测、监控、上传和执行都复用已保存的地址、端口和账号。

Host 接收密码并把它单独保存在运行 DSH 的系统用户配置目录。连接列表和工具结果只包含机器信息。表单通过本机 DSH 或 HTTPS 提交。多个会话使用同一个 DSH Host 配置时共用这份连接列表。独立任务服务要跟读这些机器的日志时，需要读取同一个配置目录。

已有主机指纹时按记录校验。第一次遇到未知主机时，工作台采用首次使用信任（TOFU）。试连成功后记住所见指纹，后续校验不匹配会拒绝连接。TOFU 无法独立确认第一次连接时的服务器身份。生产环境可先从可信渠道核对并配置指纹。

## 使用本机配置文件

已知机器的 IP 和登录账号时，可在运行 DSH 的机器上配置 SSH2。将密码保存在仅当前用户可读的本机文件，命令里只传文件路径。端口默认是 22。

```sh
node scripts/setup-ssh-access.mjs --host 192.0.2.10 --user ops --password-file /path/to/password-file
```

也可通过 `--info PATH` 从本机机器信息文件读取，每行填写一个字段，例如 `IP`、`用户名`、`端口`、`密码`，用冒号跟字段值。命令先通过 SSH2 登录并执行 `hostname`，成功后才保存目标。重启 DSH Host 后，在对话里提供 `ops@192.0.2.10` 即可探测。若使用独立任务服务采集日志，也需让它读取对应的配置并重启。

省略 `--fingerprint` 且没有可信记录时，该目标允许直接连接，SSH2 无法确认服务器身份。已经有可信记录的目标仍会校验。`SshService` 会读取运行进程用户的 `~/.ssh/known_hosts`（Windows 为 `%USERPROFILE%\.ssh\known_hosts`），支持普通和散列主机名、按端口记录的公钥及撤销标记。

将目标配置写入运行进程用户的 `~/.dsh-deploy/ssh-trust.json`（Windows 为 `%USERPROFILE%\.dsh-deploy\ssh-trust.json`）。`DSH_DEPLOY_SSH_CONFIG_DIR` 可指定本机配置目录。也可在进程启动环境中设置 `DSH_DEPLOY_SSH_TRUST`，值为相同结构的 JSON。环境中的同名目标覆盖本机文件条目。修改后重启读取配置的进程。

```json
{
  "node-01": {
    "hostname": "192.0.2.10",
    "username": "ops",
    "port": 2222,
    "fingerprints": ["SHA256:<从可信渠道核实的主机指纹>"]
  }
}
```

- 键可以是常用别名、实际主机名或 IPv4。省略 `hostname` 时，用键作为直连地址。省略 `port` 时使用 22。可传 `node-01` 或 `admin@node-01`，后者显式选择登录账号。
- `fingerprints` 优先用于验证主机身份。省略时，按实际 `hostname` 和 `port` 在 `known_hosts` 中查找可信公钥。只有目标配置了 `"allowUnverified": true` 且没有适用的可信记录时，才可以跳过校验。指纹不匹配或 `known_hosts` 只有已撤销记录时，连接会被拒绝。
- 配置工具按实际地址、端口和账号分别保存密码。SSH2 也支持 SSH agent 和默认私钥（`id_ed25519` 或 `id_rsa`），已加密的私钥通过 SSH agent 解锁。旧的共用口令文件 `~/.dsh-deploy/ssh-password` 仅用于有可信记录的目标。

从 OpenSSH 迁移时，将 `HostName`、`User` 和 `Port` 写进别名对应的目标条目。插件使用可直连的管理地址或环境提供的网络通路。原来的 `DSH_DEPLOY_SSH_BACKEND` 开关可以移除。

需要核验指定指纹时，可以给同一命令传入 `--fingerprint`。以下示例用别名和自定义端口。

```sh
node scripts/setup-ssh-access.mjs --alias node-01 --host 192.0.2.10 --user ops --port 2222 --fingerprint 'SHA256:<可信主机指纹>'
```

更新已有目标的密码时，省略 `--fingerprint` 会沿用同一地址和端口原有的指纹。用 `--remove --host HOST --user USER [--port PORT]` 清除该登录在本机保存的密码。仅传 `--remove` 会清除旧的共用口令。

## 接口与连接生命周期

- `run` 执行短命令并返回 stdout；`stream` 分别提供 stdout、stderr 和退出事件；`upload` 用 SFTP 写入校验过的绝对目录；`resolveTarget` 读取目标元数据，无需建立连接。
- Cordis 调用方可通过 `ctx.inject(['modelDeploymentSsh'], …)` 获取接口，例如注入后调用 `modelDeploymentSsh.run(target, ['hostname'], { timeout: 5000, signal })`。
- SSH2 按登录账号、实际地址、端口和主机校验策略复用连接并合并并发握手。进行中的命令、日志流或 SFTP 传输会持有连接，空闲后由池回收。
- 命令取消会停止本地等待并关闭通道。SSH 中断后的远端脚本状态须重新核实，服务不会自动重跑脚本。
- 脚本交付仍经独立审批，约束写入目录并拒绝覆盖同名文件。需要回读 SHA-256 时显式请求。
