# SSH 连接与远端执行

DSH Host 持有一个 `createSshService()` 实例，注入监控、真机探测、脚本上传和执行，插件卸载时释放。独立任务进程持有自己的实例，日志跟读目前保留 OpenSSH CLI，不和 Host 共享连接池。工具层仍负责审批，日志层仍负责重连、断点和脱敏。

## 代码分层

- `dsh/infrastructure/ssh/ssh-service.js` 统一提供 `run`、`stream`、`upload`、`resolveTarget` 和 `dispose`。选路仅在服务内部完成；`resolveTarget` 返回端口等连接元数据，不建立连接。返回的传输类型仅用于诊断展示，不用于业务选路。
- `dsh/infrastructure/ssh/remote.js` 实现 OpenSSH 后端；`dsh/infrastructure/ssh/ssh2-backend.js` 负责配置 ssh2 连接、校验身份并向通道模块分派操作。
- `dsh/infrastructure/ssh/ssh-connection-pool.js` 管理握手、租用和回收；`dsh/infrastructure/ssh/ssh2-exec-channel.js` 负责命令和流式输出，`dsh/infrastructure/ssh/ssh2-sftp.js` 负责 SFTP 上传，二者不决定后端，也不审批。

## 后端选路

| 条件 | Host 后端 |
| --- | --- |
| 未配置目标的可信主机指纹 | OpenSSH CLI，沿用本机 SSH 配置、别名和严格主机密钥校验 |
| 配置了可信指纹 | ssh2 直连，使用配置端口和主机指纹；不解析 `~/.ssh/config` |
| `DSH_DEPLOY_SSH_BACKEND=cli` | 强制使用 OpenSSH，忽略指纹配置 |

已配置指纹的目标如果 ssh2 不可用，或遇到主机校验、认证或连接失败，不会自动回退到 CLI。脚本上传和执行使用相同的目标选择规则；独立任务进程的日志跟读仍须通过 OpenSSH 配置解析日志来源和端口。

## 启用 ssh2

在启动 DSH Host 的环境中设置 `DSH_DEPLOY_SSH_TRUST`，值为 JSON 对象。键是直连 DNS 主机名或 IPv4（不含用户名），`port` 默认 22，`fingerprints` 是一个或多个可信 OpenSSH `SHA256:…` 指纹。以下是结构示例，指纹占位值不能直接使用：

```text
{"192.0.2.10":{"port":2222,"fingerprints":["SHA256:<实际指纹>"]}}
```

通过服务器控制台或管理员提供的可信渠道核对握手公钥指纹。配置不包含密码和私钥；ssh2 沿用本机口令文件、SSH agent 或默认私钥；CLI 沿用 OpenSSH 配置及 askpass。配置变更需重启 Host。仅供 OpenSSH 使用的别名不要加进指纹表。

## 连接和交付约束

- ssh2 按 `user@host:port` 复用连接并合并并发握手。执行命令、流或 SFTP 操作时不做空闲回收；卸载时停止定时器并销毁已连接和握手中的客户端。
- SSH 中断不代表远端脚本已经退出，也不触发自动重跑。
- 脚本交付继续约束审批绑定的绝对目录、逐级核查路径、不覆盖，以及明确要求时才回读 SHA-256。

单元测试使用模拟 SSH 客户端，不连接真实服务器。
