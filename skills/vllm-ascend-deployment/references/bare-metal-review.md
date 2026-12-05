# 裸机 Docker 部署审阅

在机器探测后、保存部署方案前使用。把模型、文档版本、芯片型号、镜像与权重组合对应到同一个官方章节。参考仓库提供检查思路和故障线索，具体配置以已选官方章节为准。现有演练由 `mock_ascend_deployment` 执行，探测结果标为 Mock，缺少测量的字段标为待核实。[参考 Skill](https://github.com/xgiaogiao/npu-vllm-ascend-deploy/blob/c08de0f01da67035c56731f4692dd8cc2572976e/SKILL.md)

## 方案审阅

- **设备与并行度**。分别记录物理 NPU 与容器可见逻辑设备数量。按各角色核对 TP、DP、EP 等并行参数和设备分配，检查权重与 KV Cache 的显存预算。经验估算用于识别风险，最终使用该版本官方要求和可用设备证据。[上游硬件检查](https://github.com/xgiaogiao/npu-vllm-ascend-deploy/blob/c08de0f01da67035c56731f4692dd8cc2572976e/references/hardware-matrix.md)
- **镜像与权重**。检查各节点使用一致的镜像版本和硬件变体。计划复用权重时，记录它在各节点及容器中的路径、量化格式，以及对应分片或制品清单是否完整。记录未核实的复用条件，合并到资源确认中。[上游部署步骤](https://github.com/xgiaogiao/npu-vllm-ascend-deploy/blob/c08de0f01da67035c56731f4692dd8cc2572976e/SKILL.md)
- **角色、网卡和端口**。区分共置、多节点共置和 P/D 分离。把角色实例映射到物理主机，核对业务网卡、设备、端口占用、容器名和节点间通信。P/D 带 KV 传输时，按所选连接器核对两端角色、地址、端口及实际并行布局。[上游部署形式](https://github.com/xgiaogiao/npu-vllm-ascend-deploy/blob/c08de0f01da67035c56731f4692dd8cc2572976e/references/deployment-form-decision.md) · [上游 Mooncake 经验](https://github.com/xgiaogiao/npu-vllm-ascend-deploy/blob/c08de0f01da67035c56731f4692dd8cc2572976e/references/mooncake-pd-notes.md)

## 启动和验收

- 在脚本审阅中说明每个启动步骤的依赖、就绪条件和失败后应停在哪一层。P/D 方案按官方顺序检查后端就绪，再检查入口能否完成推理。如果部署包含 Proxy，验收请求从 Proxy 发起，并用同一请求 ID 关联 P、D 和 Proxy 的日志。[上游启动和验证](https://github.com/xgiaogiao/npu-vllm-ascend-deploy/blob/c08de0f01da67035c56731f4692dd8cc2572976e/SKILL.md)
- 向用户说明哪些结果来自当前 Mock 工具。工具仅返回通用健康检查与推理结果时，将逐节点就绪及请求链路证据列为待实测。已有失败证据交给 `vllm-ascend-log-diagnosis`，并携带任务 ID 和失败阶段。[部署 Mock 工具](../../../dsh/tools/ascend-mock-tool.js) · [日志诊断 Skill](../../vllm-ascend-log-diagnosis/SKILL.md)

## 版本差异示例

- DeepSeek-V4.1-Flash v0.30.0 的 A2 `1P1D` 需要四台服务器。它的逻辑角色数和物理主机数应分别记录。当前 Mock 用角色主机数校验拓扑，遇到该映射时可审阅并输出官方方案，说明此映射需要扩展执行工具。[官方硬件要求](https://docs.vllm.ai/projects/ascend/zh-cn/v0.30.0/tutorials/models/DeepSeek-V4.1-Flash.html#31)
- 同一教程针对 950DT 的 PD 示例使用自动生成 UB 通信资源的方式。是否需要 `hixlep` 文件或其他宿主配置，按所选章节和具体的池化方式确认。[官方 Docker 镜像安装](https://docs.vllm.ai/projects/ascend/zh-cn/v0.30.0/tutorials/models/DeepSeek-V4.1-Flash.html#41-docker)
