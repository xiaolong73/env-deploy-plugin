# SSH2 连接与远端执行

机器探测、监控、脚本上传、脚本执行和服务日志跟读统一调用 `SshService`，由 `ssh2` 建立连接。DSH Host 通过 Cordis 提供 `modelDeploymentSsh`。独立任务服务从同一工厂创建自己的实例。两个进程各自管理连接池并在退出时释放连接；工具层负责审批，日志层负责重连、断点、归档和脱敏。

## 配置目标

直接使用 `user@host` 连接已信任的主机时，`SshService` 会复用 DSH 进程用户的 `~/.ssh/known_hosts`（Windows 为 `%USERPROFILE%\.ssh\known_hosts`），默认端口为 22。支持普通和散列主机名、按端口记录的公钥以及撤销标记。首次连接且没有可信记录时，通过服务器控制台或管理员核对主机指纹，再配置目标或把核实过的公钥写入 `known_hosts`。修改后重启读取配置的进程。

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
- `fingerprints` 优先用于验证主机身份。省略时，按实际 `hostname` 和 `port` 在 `known_hosts` 中查找可信公钥。缺少可信记录或指纹不匹配时，连接会被拒绝。
- SSH2 支持本机 `~/.dsh-deploy/ssh-password` 口令文件、SSH agent 和默认私钥（`id_ed25519` 或 `id_rsa`）。需要解锁的私钥通过 SSH agent 提供。口令文件对进程配置的目标共用；多台机器使用不同认证配置时，可通过 SSH agent 提供密钥。

从 OpenSSH 迁移时，将 `HostName`、`User` 和 `Port` 写进别名对应的目标条目。插件使用可直连的管理地址或环境提供的网络通路。原来的 `DSH_DEPLOY_SSH_BACKEND` 开关可以移除。

源码目录中的本机自检工具会使用 SSH2 核验指纹和登录。以下示例中的指纹需要替换：

```sh
node scripts/setup-ssh-access.mjs --alias node-01 --host 192.0.2.10 --user ops --port 2222 --fingerprint 'SHA256:<可信主机指纹>'
```

使用口令时可加 `--password-file PATH`，自检成功后会更新本机共用的口令文件。可以用 `--remove` 清除该口令文件。

## 接口与连接生命周期

- `run` 执行短命令并返回 stdout；`stream` 分别提供 stdout、stderr 和退出事件；`upload` 用 SFTP 写入校验过的绝对目录；`resolveTarget` 读取目标元数据，无需建立连接。
- Cordis 调用方可通过 `ctx.inject(['modelDeploymentSsh'], …)` 获取接口，例如注入后调用 `modelDeploymentSsh.run(target, ['hostname'], { timeout: 5000, signal })`。
- SSH2 按登录账号、实际地址、端口和可信指纹复用连接并合并并发握手。进行中的命令、日志流或 SFTP 传输会持有连接，空闲后由池回收。
- 命令取消会停止本地等待并关闭通道。SSH 中断后的远端脚本状态须重新核实，服务不会自动重跑脚本。
- 脚本交付仍经独立审批，约束写入目录并拒绝覆盖同名文件。需要回读 SHA-256 时显式请求。
