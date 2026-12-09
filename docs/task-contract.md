# 部署任务契约 v1

本文件冻结部署服务、Agent 工具和工作台共用的任务数据形状。实现位于 `dsh/domain/contract.js`、`dsh/infrastructure/storage/task-store.js` 和 `dsh/infrastructure/http/task-service.js`，测试位于 `test/`。

## 工作台会话快照

`workbench_sessions` 在任务服务的 SQLite 中按 DSH `sessionId` 保存 JSON。快照包含 `schemaVersion`、`revision`、`updatedAt`，以及按稳定 ID 索引的 `machines`、可选的 `model` 和 `draftPlan`。`lastSelection` 用于会话重开时恢复上次登记的模型或方案。

工具调用通过内部 `PATCH /workbench-sessions/:sessionId` 提交 `patch`。服务在单个事务内合并字段、校验并写入。相同内容返回原版本，携带过期 `expectedRevision` 时返回 409。工作台通过宿主的认证路由 `GET /model-deployment/workbench-session?sessionId=…` 读取 `{ snapshot }`，首次登记前返回 `null`。脚本、运行记录、日志和实时指标沿用各自的数据源。

`ssh_exec` 从受支持的单条网络、主机名和 NPU 查询获得完整结果后，通过 `machineObservation` 补充机器字段。首次登记前，结果按 SSH 目标保存在 `pendingMachineObservations`，可以补充已选方案节点。登记机器时按 SSH 身份合并到同一记录。已确认的业务 IP、接口和角色由机器登记工具或方案维护。

## 版本与兼容

- `TASK_CONTRACT_VERSION = 1`。任务快照和每个事件都带该字段。
- 新增字段向后兼容；重命名、删除或改变语义需要升版本，并在读取端拒绝未知版本。
- `plan`、`runtime`、`stepStatuses` 的**内部结构在 v1 中保持自由**，由工作台和工具演进；服务只校验类型和顶层字段。
- 存储与服务依赖 `node:sqlite`，运行环境需 Node ≥ 22.5；DSH Desktop 运行时为 Node 24.21，本机测试使用 Node 26.13。

## 任务快照

| 字段 | 类型 | 说明 |
|---|---|---|
| `contractVersion` | `1` | 契约版本 |
| `id` | string | 小写字母、数字、中划线，最长 64 字符 |
| `mode` | `mock` \| `real` | 演示任务与真实任务分开 |
| `model` | string | 模型 ID |
| `status` | 见状态机 | 任务状态 |
| `approval` | `prepare` \| `execute` \| null | 当前等待的确认 |
| `planVersion` | integer ≥ 0 | 方案版本；每次保存方案递增 |
| `plan` | object \| null | 方案快照，同时写入任务目录 `plan.json` |
| `runtime` | object \| null | 工作台运行态 |
| `stepStatuses` | object | 步骤到 `STEP_STATUSES` 的映射 |
| `version` | integer ≥ 1 | 乐观锁版本，每次写入递增 |
| `createdAt` / `updatedAt` | ISO 时间 | UTC |

步骤 ID：`inspect`、`plan`、`prepare`、`distribute`、`start`、`verify`。
步骤状态：`pending`、`running`、`approval`、`success`、`warning`、`failed`、`skipped`、`cancelled`。

## 状态机

规划 `planning` → 待确认 `awaiting-approval` → 执行中 `running` → 成功 `succeeded`。
任一未结束状态可进入 `failed` 或 `cancelled`；失败后可重新进入 `running` 或 `awaiting-approval`。

允许的迁移：

| 从 | 到 |
|---|---|
| `planning` | `awaiting-approval`、`running`、`failed`、`cancelled` |
| `awaiting-approval` | `running`、`failed`、`cancelled` |
| `running` | `awaiting-approval`、`succeeded`、`failed`、`cancelled` |
| `failed` | `awaiting-approval`、`running`、`cancelled` |
| `succeeded` / `cancelled` | 无 |

同状态写入不算迁移。迁移由存储层强制，拒绝时抛出中文错误。

> 契约与内置工具的关注点不同：内置部署工具不再要求人工确认，保存方案后 `start` 直接从 `planning` 进入 `running`，脚本分发和执行也不产生 `awaiting-approval`。上面的状态机、`approval` 事件与 `POST /tasks/:id/approvals` 接口保留给直接调用任务契约的客户端。

正式部署的阶段证据绑定当前 `planVersion`。已通过的资源准备或服务启动阶段重新进入未通过状态（如 `running`、`warning`、`failed`），依赖它的阶段会在同一次任务更新中标记为 `pending`。前置阶段重新通过不会恢复旧证据；需要重新核对现有实例和验收结果，不会自动重启服务或重跑脚本。工作台不将失效时点及以前启动的脚本显示为当前阶段进度，原执行记录仍可查阅。预检记录和不改变分发结论的重复回执不会重置执行阶段。

## 事件信封

```json
{
  "contractVersion": 1,
  "taskId": "task-…",
  "seq": 12,
  "type": "plan/saved",
  "at": "2025-01-01T00:00:00.000Z",
  "data": {}
}
```

`seq` 由 SQLite 自增，按任务单调递增，作为续读游标。事件类型：

| 类型 | 触发 | `data` 关键字段 |
|---|---|---|
| `task/created` | 创建任务 | `mode`、`model`、`status` |
| `task/updated` | 确认、运行态或步骤变化 | `fields`，以及 `approval`；`stepStatuses` 变化时内联步骤 |
| `task/status` | 状态迁移 | `from`、`to` |
| `plan/saved` | 保存方案 | `planVersion`、`model` |
| `approval/requested` | 请求确认 | `step`、`planVersion` |
| `approval/granted` | 记录确认 | `step`、`planVersion`、`scriptDigest` |
| `scripts/saved` | 保存脚本 | `planVersion`、`directory`、`files`、`digest` |
| `log/appended` | 追加日志 | `name`、`bytes`，不存内容 |
| `verification/recorded` | 记录验证 | 由工具决定 |

`task/updated` 的 `fields` 取值为 `approval`、`runtime`、`stepStatuses`。运行态可能较大，事件只标记字段变化；客户端看到 `runtime` 后应重新读取任务快照。步骤状态较小，直接在事件中内联。

确认必须绑定当前 `planVersion`。`prepare` 可附带脚本摘要，一旦附带就必须与当前脚本一致；`execute` 必须附带当前脚本的 SHA-256 摘要。执行确认会读取 `task_scripts` 中该方案版本的最新发布记录，并从磁盘回读文件重新计算 SHA-256；记录与文件不一致、文件缺失或目录被改动时拒绝确认。执行确认后再保存脚本会被拒绝，需要保存新的方案版本或新建任务。方案或脚本变更后旧确认失效。

### 脚本发布与确认的并发规则

1. 保存脚本先写入 `scripts/.pending-<uuid>/`，不在已发布目录上直接写。
2. 发布事务内重新读取任务，确认 `planVersion` 未变化且尚无 `execute` 确认，才登记 `task_scripts` 和 `scripts/saved` 事件。
3. 目标目录已存在时保留原文件不覆盖；重试相同内容复用原目录。
4. 发布与确认通过 SQLite 写事务串行化：发布事务内复核确认状态，确认事务内复核脚本记录和磁盘摘要，保证用户确认的摘要就是服务认定的当前脚本。

## 存储布局

```
<DSH_DEPLOY_DATA_DIR>/
├── store.sqlite                 # 任务、事件、确认记录、脚本发布记录
└── deployments/<taskId>/
    ├── plan.json                # 方案文件快照，与 planVersion 同级
    ├── scripts/
    │   ├── .pending-<uuid>/     # 写入中的暂存目录，发布后移走
    │   └── v<planVersion>-<digest前12位>/
    │       └── <name>           # 每次脚本内容一个目录，历史不覆盖
    └── logs/<name>.log          # 按任务归档的日志
```

- SQLite 使用 WAL、外键和 5 秒 busy timeout。
- 方案先写临时文件再原子重命名，避免半份 JSON。
- 脚本目录名包含方案版本和摘要；相同内容重复保存复用同一目录，不同内容生成新目录。
- `task_scripts` 保存每次发布的方案版本、摘要、目录和文件清单；确认以该表为准并回读磁盘。
- 日志内容只落任务目录，事件里只记文件名和字节数。
- 所有写入经 `expectedVersion` 做乐观锁，并用 `UPDATE` 的受影响行数判断冲突；冲突返回「重新读取」，不覆盖他方写入。

## 服务接口

`node dsh/task-service-cli.js --data <dir> [--port 4319] [--host 127.0.0.1] [--token …]`

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 无需令牌，返回契约版本 |
| POST | `/tasks` | 创建任务，可带初始 `plan`；带方案时 `planVersion` 为 1 |
| GET | `/tasks/:id?since=&limit=` | 快照 + 游标续读 |
| PATCH | `/tasks/:id` | 更新状态、确认、运行态；**必须带 `expectedVersion`** |
| POST | `/tasks/:id/plan` | 保存方案；**必须带 `expectedVersion`** |
| POST | `/tasks/:id/events` | 追加事件 |
| POST | `/tasks/:id/approvals` | 记录确认；`execute` 必须带当前脚本摘要 |
| POST | `/tasks/:id/scripts` | 保存脚本并返回摘要；发布事务内复核确认状态 |
| POST | `/tasks/:id/logs` | 追加日志 |

- 默认只监听 `127.0.0.1`；绑定非回环地址必须设置 `DSH_DEPLOY_TOKEN`。绑定后还会核对实际 socket 地址，主机名解析到非回环地址时拒绝启动。
- `PATCH /tasks/:id` 和 `POST /tasks/:id/plan` 缺少 `expectedVersion` 时返回 428。
- 请求体上限 1 MiB；任务未找到返回 404，版本冲突返回 409。

## 重连语义

1. 客户端首次读取 `GET /tasks/:id`，保存 `cursor` 与 `latestSeq`。
2. 重连时带 `since=cursor`，服务只返回之后的事件。
3. `cursor` 为最后返回事件的 `seq`；没有新事件时保持原值。
4. `cursor < latestSeq` 表示还有未读事件，继续请求；`since` 超出最新序号时服务回落到 `latestSeq`。
5. 写操作必须带读取到的 `version`，冲突后重新读取再提交。
6. `task/updated` 的 `fields` 含 `runtime` 时重新读取快照，其他字段可直接使用事件数据。

## 当前实现边界

- `dsh/infrastructure/storage/task-store.js` 与 `dsh/infrastructure/http/task-service.js` 已提供契约、持久化、乐观锁、事件游标和测试；`dsh/task-service-cli.js` 可独立启动服务。
- `mock_ascend_deployment` 仍以进程内存保存演练任务；`ascend_script_delivery` 的交付记录也仍在内存中。按实施计划，阶段 1 起把工具写入统一到服务，接线前工作台继续读取会话事件。
- 真实任务与演示任务使用同一契约，但以 `mode` 区分，不共享存储记录。

## 实时日志视图

`POST /log-watches` 接收模型名、DSH 会话标识 `owner` 和 SSH 日志来源数组，创建真实日志任务。常驻服务启动时恢复活动采集。每个来源包含 `target`、`machineId`、`componentId`、`kind` 和 `name`。采集器把正文追加到任务的 `logs/indexed/output.log`，在同一个 SQLite 写事务中登记字节范围、来源、事件序号及可用的远端续读位置。

同一任务服务进程内，解析到相同 SSH 身份、类型和名称的来源尽量复用一个远端跟读。运行中的跟读可接纳新订阅，只转发订阅后收到的完整记录（可能含远端仍在发送的尾部或补读记录），不复制其他任务的归档；需要从不同检查点补读时可暂用独立跟读。每个任务仍独立写入日志、维护续读位置并校验访问权限；停止一个任务不会关闭其他任务仍在使用的跟读。

同一会话可以通过 `POST /tasks/:id/log-view` 打开任务，使用 `POST /tasks/:id/stop-log-watch` 停止该任务的采集。工作台通过宿主的认证路由读取 `GET /tasks/:id/logs`，请求携带该任务的 `X-Log-View`。省略游标时返回最近记录，`after` 从指定序号之后顺读，`before` 向前翻页。每页按序号升序返回 `logs`、`first`、`cursor`、`hasMore` 和采集状态 `active`。可选 `machineId` 和 `requestId` 会在分页前过滤。旧版 `POST /tasks/:id/logs` 继续归档无结构的文件片段。
