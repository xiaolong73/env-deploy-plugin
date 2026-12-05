# SSH 基础设施

SSH 服务运行在 DeepSeek Harness 的 Node 宿主进程。Desktop UI 和 Agent 通过应用层发起部署操作时，由应用层调用 `SshService`。宿主通过 Cordis 提供 `modelDeploymentSsh`，插件卸载时撤销服务并关闭活动连接及尚在握手的连接。

```mermaid
flowchart LR
    App["应用层（后续）"] --> API["SshService"]
    Cordis["DSH 宿主 / Cordis"] -->|注册和释放| Adapter["Ssh2Service"]
    Adapter -->|实现| API
    Adapter -->|复用连接| Manager["ConnectionManager"]
    Adapter -->|Exec / SFTP| SDK["ssh2"]
    Manager -->|SSH 连接| SDK
    SDK --> Linux["远程 Linux 主机"]
```

| 模块 | 职责 |
| --- | --- |
| `ssh-service.ts`、`ssh-types.ts`、`ssh-errors.ts` | 公共接口、输入输出类型、固定错误消息及错误码 |
| `ssh2-service.ts` | 将接口操作路由给连接池、执行通道及 SFTP |
| `connection-manager.ts` | 按 `hostId` 合并建连，校验主机身份，管理握手、KeepAlive、失效连接及资源释放 |
| `exec-channel.ts`、`sftp-operations.ts`、`operation-scope.ts` | 共享执行逻辑、流式传输、超时、取消和通道清理 |
| `register-ssh.ts`、`dsh/host.js` | 接入现有 Cordis 宿主生命周期 |

源码位于 `src/infrastructure/ssh/`，测试沿用仓库的 `test/` 布局。宿主构建将固定版本的 `ssh2` 和 TypeScript 声明打包进 `dist/host/`。安装包的 `./ssh` 子路径供其他 Node 模块复用，使用 ssh2 的可移植实现，支持 macOS 和 Windows 控制机。远端需要 SSH Exec 和 SFTP 子系统。现有 DSH Filesystem、Workspace、Shell Provider 及部署工作台继续由原入口管理。

## 调用接口

Cordis 内部使用 `ctx.inject(['modelDeploymentSsh'], (runtimeCtx) => { /* runtimeCtx.modelDeploymentSsh */ })`。TypeScript 调用方可以为 DSH 的 Cordis `Context` 添加 `modelDeploymentSsh: SshService` 类型。共享服务的管理权属于宿主，跨任务的连接释放由调用方协调。独立脚本可以创建并管理自己的实例。

```ts
import { readFile } from 'node:fs/promises'
import { createSshService, type SshHostConfig } from 'dsh-plugin-model-deployment/ssh'

// 参数由可信宿主代码从凭据存储或操作者环境提供。
async function checkHost(keyFile: string, trustedFingerprint: string, passphrase?: string) {
  const host: SshHostConfig = {
    hostId: 'node-01',
    host: '192.0.2.10',
    username: 'ops',
    authentication: {
      type: 'privateKey',
      privateKey: await readFile(keyFile),
      passphrase,
    },
    hostKeyFingerprints: [trustedFingerprint],
  }

  const ssh = createSshService()
  try {
    await ssh.connect(host)
    await ssh.mkdir(host.hostId, '/home/ops/checks')
    await ssh.uploadContent(host.hostId, 'uname -m\n', '/home/ops/checks/check.sh')
    const result = await ssh.execStream(
      host.hostId,
      { executable: '/bin/sh', args: ['/home/ops/checks/check.sh'] },
      { timeoutMs: 30_000, maxCaptureBytes: 4096, onStdout: ({ content }) => { process.stdout.write(content) } },
    )
    if (result.status === 'exited') console.log('远端退出码', result.exitCode)
    else console.log('远端执行状态', result.status, result.signal ?? result.reason)
  } finally {
    ssh.disconnectAll()
  }
}
```

密码配置使用 `authentication: { type: 'password', password }`。私钥可传字符串或 `Buffer`，加密私钥可附带 `passphrase`。主机指纹使用受信渠道取得的 OpenSSH `SHA256:…` 值，每台主机可配置多个指纹以便轮换。可在服务器控制台执行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256` 查询 Ed25519 公钥指纹，并确保配置值对应 SSH 握手使用的主机密钥。凭据仅传给宿主服务。应避免让远端命令或脚本打印凭据，远端输出由调用方决定如何脱敏及传递。

## 连接与文件

- `connect` 等待握手完成。相同 `hostId` 和配置共享同一连接。修改地址、认证、指纹或连接参数前需要先断开旧连接。默认端口 22、握手超时 10 秒、KeepAlive 每 15 秒一次，最长容忍 3 次未响应。将 `keepaliveIntervalMs` 设为 0 可关闭 KeepAlive。
- `testConnection` 使用独立临时会话。 `getConnectionStatus` 返回本地的 `disconnected`、`connecting` 或 `connected`；需要验证实时连通性时使用 `testConnection`。
- `upload`、`uploadContent` 和 `download` 支持 `onProgress({ bytesTransferred, totalBytes })`。总量来自传输开始时的文件大小。SFTP 文件操作默认超时 60 秒，可通过 `timeoutMs` 和 `signal` 调整。
- 本地路径按控制机的平台解析。远端使用 POSIX 绝对路径或相对 SSH 登录目录的路径，避免在远端路径中使用 `..`。 `mkdir` 递归创建目录，`exists` 仅在服务器报告路径不存在时返回 `false`。 `stat` 跟随符号链接，并返回属性和毫秒时间戳。
- 上传通过同目录的独占临时文件提交。默认使用标准 SFTP rename，目标应尚未存在。需替换时指定 `overwrite: true`，服务器须提供 `posix-rename@openssh.com`。下载先写入目标目录内的临时文件，再按本地平台的 rename 语义提交。
- 连接中断时，远端可能保留 `.dsh-ssh-*.part`。若中断发生在提交请求已发送、响应尚未收到时，调用方应以远端文件状态确认提交结果。

## 执行结果与日志

`exec` 和 `execStream` 共用一个 Exec Channel 实现。字符串命令适用于可信脚本。动态参数使用 `{ executable, args }`，每个参数按 POSIX Shell 单独引用。传入文件名时应遵循被调用程序的选项规则，例如程序支持时在操作数前使用 `--`。

| `status` | 含义 |
| --- | --- |
| `exited` | 服务器报告退出码，包括非零退出码 |
| `signaled` | 服务器报告进程退出信号 |
| `unknown` | 无法确认结果，例如通道未提供退出状态、断线、超时或调用方取消 |

连接未就绪、请求发送前已取消或服务器拒绝 Exec Channel 时抛出 `SshError`。调用发出后发生中断时，`reason` 记录本地原因。已经观察到的退出码或退出信号仍然有效。默认命令超时 60 秒。超时或取消只结束本地等待并关闭通道，对远端进程的实际影响由服务器决定。对尚未确认打开的通道，或服务器未确认关闭的通道，服务可能释放共享连接，其他使用该连接的操作也会收到断开结果。业务重试应在确认远端状态后决定。

两个输出流独立解码 UTF-8，事件序号在一次执行中递增。回调可以返回 Promise，服务会等待回调再读取后续输出，通过 SSH 通道窗口提供背压。内存捕获两流共享 `maxCaptureBytes`，默认 256 KiB，设为 0 可以只使用回调。超额捕获设置 `truncated`，回调仍可读取后续输出。事件边界随传输和读取变化，时间戳来自控制机，调用方可按需拆行和持久化。

## 验证与后续接入

`npm run check` 运行类型检查和包含 Mock SSH Client 的单元测试。 `npm run build` 生成宿主和前端构建。测试服务器可使用 README 中的可选集成 Demo。

后续接入时，可由 HostService 管理主机配置与凭据，由 RemoteTaskRunner 根据 `status` 和 `reason` 决定复查方式，由 LogService 消费实时事件并按应用需求脱敏和归档。
