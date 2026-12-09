# 在插件中复用 SSH

新增机器探测、监控、文件分发等功能时，从 DSH Host 注入现有 SSH 操作。每个运行进程持有一个 `SshService`。同一登录身份、地址和端口下的操作共用连接池，命令、日志流和 SFTP 各自使用独立通道。 [Host 装配入口](../dsh/host.js#L85)

## 接入新功能

1. 在 `dsh/service/` 实现用例，通过参数接收用到的 `run`、`stream`、`upload` 或 `resolveTarget`。这样测试可以注入替身。
2. 在 `dsh/host.js` 从已有的 `ssh` 实例传入所需方法。若调用方通过 Cordis 获取服务，在 `ctx.inject()` 的回调中访问 `ctx.modelDeploymentSsh`。
3. 在工具或 HTTP 入口校验请求、权限与目标。`ssh_exec` 和 `ssh_upload` 校验已登记的 SSH 连接、命令或路径后直接执行。部署脚本分发和运行按已确认的任务版本校验后直接执行。 [SSH 命令与上传](../dsh/tools/ssh-tools.js) · [脚本分发](../dsh/tools/script-delivery.js) · [脚本执行](../dsh/tools/script-run-tool.js)

下面以读取远端主机名为例。`target`、`port` 和 `signal` 由调用方传入，服务只依赖 `run`。

```js
// dsh/service/remote-hostname.js
export function createRemoteHostname({ run }) {
  return async function readHostname({ target, port, signal }) {
    const stdout = await run(target, ['hostname'], { port, timeout: 5000, signal })
    return stdout.trim()
  }
}
```

在 Host 装配时，可用 `createRemoteHostname({ run: ssh.run })` 构造用例，再把返回的 `readHostname` 交给工具注册函数。Cordis 调用方在 `ctx.inject(['modelDeploymentSsh'], (scope) => { ... })` 中用 `scope.modelDeploymentSsh.run` 提供同一个依赖。 [监控用例的注入方式](../dsh/host.js#L93)

## 选择 SSH 操作

| 方法 | 用途和返回值 |
| --- | --- |
| `resolveTarget(target, { port })` | 校验目标配置并返回 `{ hostname, user, port, transport }`。它不建连，也不测试登录是否成功。 |
| `run(target, command, { port, timeout, signal })` | 执行短命令并返回 stdout 字符串。命令失败时抛错。`timeout` 以毫秒计，`signal` 可贯穿握手和命令等待。 |
| `stream(target, command, { port, signal, purpose })` | 返回带 `stdout`、`stderr`、`error`、`close` 和 `kill()` 的句柄。日志跟读传 `purpose: 'log'` 以使用受限的日志槽位；脚本执行不传。 |
| `targetKey(target, { port })` | 返回用于共享本地 SSH 连接和日志通道的不透明身份键，包含实际端口和凭据身份；不建连。仅用于内部比较，不要输出到日志或作为公开标识。 |
| `upload(target, { directory, files, verify }, { port, signal })` | 通过 SFTP 上传到已确认的远端绝对目录。`files` 中每项是 `{ name, body }`，`body` 支持字符串和 `Uint8Array`。已有同名文件会被拒绝。显式设 `verify: true` 可回读并返回 SHA-256。 |

`run` 和 `stream` 的数组参数会用空格拼接成远端 Shell 命令。可以直接传固定命令，例如 `['hostname']`。涉及用户提供的路径等参数时，先按业务规则校验，再复用仓库的 Shell 引用逻辑。 [SSH 方法定义](../dsh/infrastructure/ssh/ssh-service.js#L11) · [命令参数示例](../dsh/service/script-runs.js)

## 传递目标和管理生命周期

- 优先使用已接入机器返回的 `target`，例如 `ssh-…`。也可调用已配置的别名或 `user@host`。对话明确提供端口时，将 `port` 一起传入。已接入目标绑定原端口，端口冲突会被拒绝。用 `resolveTarget()` 预检或展示后，实际操作仍传原始的 `target`，这样会继续使用对应的凭据和端口。 [目标解析](../dsh/infrastructure/ssh/ssh-target-resolver.js)
- 日志和脚本执行要同时消费 `stdout`、`stderr`，并处理 `error` 和 `close(code, signal)`。调用方取消时调用 `kill()` 并结束本地跟踪。SSH 中断后，远端进程状态需要重新核实。 [执行跟踪](../dsh/service/script-runs.js) · [日志跟读](../dsh/service/log-watch.js)
- 普通功能和内置任务服务使用 Host 注入的 SSH 操作，连接池由 Host 释放。可选的独立任务服务在进程启动时创建自己的 `SshService`，退出时调用 `dispose()`。Agent 从对话或附件提取凭据，Host 的登录用例接收这些字段并登记连接。业务功能使用返回的目标标识。 [Host 入口](../dsh/host.js) · [独立任务服务入口](../dsh/task-service-cli.js)
- 前端通过 Host 路由读取采样结果或提交业务请求。监控页等已保存的目标配置解析结束后才首次采样。新增需要所有者权限的 GET 接口可参照监控路由的 `ownerResource` 接法。 [监控路由](../dsh/host.js#L117) · [前端目标解析](../src/client/DeploymentPanel.tsx)

单测可注入返回固定 stdout 的 `run` 替身，断言传入的目标、端口、命令与取消信号。流式用例可用两个 `PassThrough` 模拟 stdout 和 stderr，再分别测试正常退出、关闭和取消。 [监控测试](../test/metrics-sampler.test.js) · [脚本流测试](../test/script-runs.test.js)

对话接入步骤和已有本机配置的兼容性见 [SSH2 连接与远端执行](remote-execution.md)。
