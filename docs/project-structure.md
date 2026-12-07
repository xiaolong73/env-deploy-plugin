# 项目结构

`dsh/` 中的 Host、Client 和任务服务 CLI 入口路径保持稳定。内部模块按职责划分：

| 目录 | 职责 |
| --- | --- |
| `dsh/domain/` | 任务契约、状态规则、脚本用途及路径校验；不连接远端或访问存储。 |
| `dsh/service/` | 机器探测、监控采样、脚本运行跟踪和日志采集；不注册 DSH 工具。 |
| `dsh/infrastructure/` | SSH（`ssh/`）、SQLite 与任务文件（`storage/`）、HTTP（`http/`）和构建后的官方文档模块加载（`docs/`）。 |
| `dsh/tools/` | DSH 工具注册、输入协议、参数校验和结果展示。 |
| `dsh/shared/` | Host 和前端共用的文档版本、演练识别逻辑及示例数据。 |

[Host](../dsh/host.js) 组装 SSH、服务和工具；[任务服务 CLI](../dsh/task-service-cli.js) 组装独立的 HTTP 服务、任务存储和 SSH 实例。前端仍在 `src/client/`，官方文档解析器的构建入口仍在 `src/host/`。

新增用例时，优先在 `service/` 接收 Host 注入的能力；参数校验与结果展示放在 `tools/`，远端 I/O 放在 `infrastructure/`。避免让业务规则依赖 DSH 工具对象或具体传输实现。
