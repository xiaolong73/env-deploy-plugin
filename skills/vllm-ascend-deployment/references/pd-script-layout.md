# P/D 分离脚本结构与后台启动

结构参考：人工开发的 GLM-5.3 A5 P/D 分离案例；[GLM-5.2 / GLM-5.3 v0.30.0 §5.1](https://docs.vllm.ai/projects/ascend/zh-cn/v0.30.0/tutorials/models/GLM5.2.html#51-1m) 是相关官方教程。此处只复用脚本分层和日志方式，不提供可直接部署的 A5 模板，也不将案例参数套用到其他模型或硬件。

## 按职责拆分

| 层 | 文件命名示例 | 职责 |
| --- | --- | --- |
| 容器准备 | `start_docker.sh` | 宿主机创建容器并配置设备、权重和目录挂载；复用容器时不重复创建。 |
| 角色入口 | `start_p0_0.sh`、`start_d0_0.sh`、`start_proxy.sh` | 绑定节点、角色和实例参数；调用对应服务脚本或官方 Proxy 命令。本层保持前台，不再嵌套 `nohup`。 |
| 服务命令 | `run_p0_0.sh`、`run_d0_0.sh` | 保存选定教程的 Prefill、Decode 命令和配置。职责相同的节点可共用服务脚本，各自的入口传入不同的节点参数。 |
| 可选启动器 | `launch_online_dp.py` | 仅在所选方案需要多 DP rank 启动时随脚本交付。按原方案绑定 rank、可见设备和 API 端口，不照搬案例的并行度。 |
| 后台启动包装 | `start_background.sh` | 在实际运行服务的环境内，用 `nohup` 启动对应角色入口并把日志写入已审阅的路径。容器方案另由宿主机 wrapper 调用它。 |

角色和文件数量由本次拓扑决定，不固定为示例的节点数。保留教程代码块的内容和原文件名；如需分角色包装，另建入口，不为套用目录结构而改写官方服务命令。交付清单逐项写清 `目标节点 → 入口 → 依赖文件 → 执行位置和工作目录 → 日志路径`。核对 Proxy 后端是实际监听的 API 实例，不把无 API 的节点加进去。

## `nohup` 和日志重定向

以下是加入**待审阅的 Bash 启动包装**的示意。`WORK_DIR`、`SCRIPT_ENTRY`、`LOG_DIR` 和 `LOG_NAME` 必须来自本次方案，分别表示实际运行环境中的工作目录、相对入口路径、可写的绝对日志目录和角色实例专用的文件名（如 `vllm_p0_0.log`）。

```bash
set -euo pipefail
cd -- "$WORK_DIR"
test -r "./$SCRIPT_ENTRY"
mkdir -p -- "$LOG_DIR"
LOG_FILE="$LOG_DIR/$LOG_NAME"
: >> "$LOG_FILE"
nohup bash "./$SCRIPT_ENTRY" </dev/null >> "$LOG_FILE" 2>&1 &
printf 'Started background wrapper pid=%s log=%s\n' "$!" "$LOG_FILE"
```

- 用 Bash 调用 Bash 入口。关闭子进程的标准输入、把 stdout 和 stderr 合并到同一个日志文件；默认追加，不覆盖历史日志。不同实例使用不同文件，启动后按本次启动边界核对日志，不用旧日志证明就绪。
- 容器部署时，先核对日志目录可写且通过独立的可写挂载映射到宿主机；不要写到只读脚本目录。由已审阅的宿主机包装通过 `docker exec --workdir "$CONTAINER_WORK_DIR" "$CONTAINER_NAME" bash ./start_background.sh` 让 `nohup` 在**容器内**执行，而不是把宿主机上的 `docker exec` 本身用 `nohup` 包起来。宿主机包装只提交本次节点需要的入口，具体顺序和就绪依赖以方案为准。
- 启动包装成功返回和 `$!` 只代表已提交后台启动，不证明 vLLM/Proxy 仍在运行或已经就绪。用本次运行日志、进程及约定的就绪接口核对，再经业务入口做实际推理。需要日志采集时，向工作台提供映射后的宿主机日志绝对路径。
