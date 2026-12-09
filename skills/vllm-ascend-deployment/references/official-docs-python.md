# 官网教程 Python 快照流程

从 DSH 工作区运行。将下文的 `<脚本>` 换成 Skill 资源目录下 `scripts/official_docs.py` 的绝对路径。需要 Python 3.9+、PATH 中可用的 Node.js 22+ 和插件自带的 `dist/host/ascend-docs.js`（在源码仓库开发时先运行 `npm run build:host`）。Python 负责下载、缓存、验证快照并写文件；本地解析和精确替换复用插件已有实现，不需要安装 Python 第三方包。运行环境不可用时用 Skill 的手工流程，不跳过完整 HTML 落盘。

## 下载和选章

```text
python "<脚本>" snapshot --model Qwen3-32B --version v0.30.0 --snapshot .ascend-docs/qwen3-32b
```

不知道 URL 时按版本缓存官网模型索引；已知确切模型页时加 `--url "<官网模型页 URL>"`，跳过索引。若用户已提供完整 HTML，传 `--html "<本地完整 HTML 文件>" --url "<已确认的官网模型页 URL>"`，全程不联网。`resolve` 是可选的仅定位入口（与 `snapshot` 使用同样的 `--model`、`--version`、`--snapshot` 参数）。模型没有匹配上且已确认版本和模型 ID 时，可显式传 `--refresh-index` 刷新索引一次；不自动重试或猜页面。更换版本、模型或 URL 时用新快照目录。

展示 `options`，让用户确认后复用同一快照并追加 `--section "<已选章节 ID>"`。有已确认拓扑时可用 `--topology 2P1D` 缩小候选。快照内 `tutorial.html` 是完整响应，`snapshot.json` 保存来源和 SHA-256，`guide.json` 保存解析出来的章节、资源和代码正文。终端只回传候选和块 ID 等摘要；按需阅读 `guide.json` 对应片段，并核查原文的硬件标签页、依赖与分支。脚本不会替你选择角色或硬件变体。

## 按块读取与任务登记

```text
python "<脚本>" block --snapshot .ascend-docs/qwen3-32b --section "<已选章节 ID>" --block-id "<块 ID>"
```

只返回所选块原文及来源，默认至多 6000 字符；如果 `nextOffset` 不为空，用 `--offset` 继续读取，不把截断内容当成完整脚本。核对原始 HTML 中对应硬件标签和邻近说明，而不是读取整份解析索引。

真正需要登记部署任务时，把选章返回的 `snapshotRef` 对象原样交给 `record_ascend_deployment_task` 的 `create.snapshot`，同时传入同一 `model`、`version`、`section`。插件从当前会话工作区读取快照、重新校验 SHA-256 和章节，登记不会再次请求官网。不传 `snapshot` 则保留旧的在线校验；提供了快照但验证失败时直接报错，不自动回退。校验的是选章和本地快照的一致性，摘要本身不是官方签名。

## 离线渲染

将确认的 `blockId`、输出路径和替换保存成工作区 JSON 文件，例如（仅示意 ID 和参数）：

```json
{
  "files": [{
    "path": "deploy/serve.sh",
    "blockId": "serve:1",
    "replacements": [{"from": "/example/weights", "to": "/data/weights", "line": 3}]
  }]
}
```

```text
python "<脚本>" render --snapshot .ascend-docs/qwen3-32b --section "<已选章节 ID>" --spec deploy-spec.json
```

替换区分大小写，只对选定章节或前提条件中的代码块生效；同一个原文有多处时用块内从 1 开始的行号或更长的唯一原文定位。`render` 校验 HTML 摘要，使用同一份 HTML 离线渲染，拒绝覆盖已有文件；需重出时选新输出路径。完成后在 `render.json` 审阅源章节、源正文和成品 SHA-256、替换差异和完整成品正文。用 `record_ascend_scripts` 同步保存后的正文；不再调用 `prepare_ascend_official_scripts` 取在线原文。报告与脚本不包含凭据，避免把本地快照与部署细节提交到仓库。流程不运行、不分发生成的脚本。
