# 评测 · Shiko Evaluation (`shiko.evaluation`)

桌面端官方评测系统插件（位于 `market-of-ai/plugins/system/evaluation`），向桌面壳及各业务插件提供 `capability: "evaluation"` 能力、桌面右侧栏「市场与评测」外壳双 Tab 容器中的「评测」独立页与全舞台 `evaluation-drawer` 评测抽屉，随桌面端发版内置分发。

## 职责边界与数据布局

- **单向只读依赖 `market`**：不碰 `~/.shiko/cache/market/objects.git`，全部封存包解析与已安装基线读取经 `market` capability 的 `market.package.{resolve,approvedBase}` 完成，并在本端复算 `content_sha256`。
- **平台通信通道**：
  - 全部平台 API（含私题同步、公开考题投稿、官方成绩建档与回执核验，以及 `anonymous: true` 无凭据公开只读 `eval.assessmentPackage` → `/api/eval/assessment-package`）：100% 经内核 `PlatformAccountGateway`（`platform.account.request`）调用 L0 `eval.*` 命名端点（仅持 `evaluation` 权限，禁碰 `/api/market/*`），公开原件响应按 `id + version + commit_sha + content_sha256` 强制校验；
  - 仅外部对象存储预签名上传/下载 URL 使用无凭据直传。
- **联合发布（严格单向）**：在评测侧先完成本机考题隐私扫描、一键脱敏与云端私题封存 / 公开投稿，再仅携带 L0 不透明 `ScenarioRef`（仅作步骤回执，不写入模板包关联）单向跳转至 `market` 书签完成模板本体发布。
- **独立磁盘命名空间（`SHIKO_HOME/evaluation/`）**：
  - 本地试岗记录：`SHIKO_HOME/evaluation/runs/`
  - 本机私题库：`SHIKO_HOME/evaluation/local-scenarios/`
  - 正式情景评测记录：`SHIKO_HOME/evaluation/secretary-runs/`
  - 工程评测记录：`SHIKO_HOME/evaluation/engineering-runs/`
  - 启动时对旧版 `SHIKO_HOME/market/{local-evaluation-runs,local-scenarios,evaluation-runs,engineering-evaluations}` 执行一次性幂等迁移。

完整接口声明见 [src/contract.ts](./src/contract.ts)。
