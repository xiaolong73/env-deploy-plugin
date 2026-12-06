# SSH 配置兼容说明

当前连接流程使用地址、端口和账号建立 SSH 会话，并通过密码或公钥完成用户认证。插件在握手时接受服务器提供的主机密钥，因而不会验证服务器身份。

- 既有的 `ssh-…` 目标、登录凭据和别名沿用原位置，包括 `ssh-trust.json` 和 `DSH_DEPLOY_SSH_TRUST`。
- 旧目标配置中的 `fingerprints` 和 `allowUnverified` 字段会被忽略。早期版本写入的 `ssh-workbench/host-keys` 和系统的 `known_hosts` 留在原处，新版插件不读取它们。
- 旧的配置脚本命令需要移除 `--fingerprint` 参数。按目标保存的密码可以继续使用。若此前只在 `known_hosts` 登记机器并依赖共用口令文件，可在 `ssh-trust.json` 补上该机的主机、端口和账号，或重新接入并保存该目标自己的密码。

连接配置和密码接入步骤见 [SSH2 连接与远端执行](remote-execution.md)。
