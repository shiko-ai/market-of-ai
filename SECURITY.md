# Security & Takedown Policy · 安全披露与下架流程

## 1. 安全漏洞与密钥泄露（私密报告）

如果发现市场资源、官方插件或校验流程存在安全漏洞、恶意指令或明文凭据泄露，请**不要**在公开 Issue 中披露细节，而是通过以下私密渠道联系维护者：

1. **GitHub Security Advisories（推荐）**：
   `https://github.com/shiko-ai/market-of-ai/security/advisories/new`
2. **安全邮箱**：`security@hikoohq.com`

我们将在 **2 个工作日（48 小时）** 内确认收到，并优先处置高危安全问题与凭据泄露。

## 2. 版权投诉与违规资源下架流程

如果某个已收录的资源侵犯你的知识产权、违反所声明的开源许可证、包含未脱敏隐私或恶意内容，你可以通过以下任一渠道提交下架请求：

- 邮件发送至 `security@hikoohq.com`（标题注明 `[Takedown] <category>/<slug>`）；
- 或通过平台支持页 `https://asaiwrite.com/support` 提交工单（问题类型选「市场投稿 / 社区插件问题」）。

请在请求中附上：
- 涉及的资源 ID（如 `skills/<slug>`）与具体文件/版本；
- 简要说明下架原因（如版权归属证明、许可冲突或具体风险文件）；
- 你的联系方式，便于我们在处理完成后回执。

### 维护者处理方式

1. **声明式市场资源**（身份/秘书/项目组模板、Skill、MCP、评测题、裁判等）：
   - 核实后，由两名独立审核管理员通过整包移除 PR 将对应 `<category>/<slug>/` 目录从主分支下架，并由 CI 自动重建 `manifest.json` 与 `owners.json`；
   - 如涉及明文密钥泄露，将同时通知原作者立即吊销凭据，并在必要时清理历史引用。
2. **社区可执行插件**（`channels/`、`harness-adapters/`）：
   - 除下架目录外，将同步更新带 Ed25519 签名的 `revocations.json`（标记 `yank` / `advisory` / `critical`），客户端在下次同步目录时即刻停止安装或阻断受影响版本。
3. **误更新回退**：
   - 如属于合法资源的版本回归问题，由维护者与管理员按 `rollbacks.json` 流程回退至上一个已封存版本。
