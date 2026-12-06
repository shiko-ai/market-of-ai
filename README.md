# Market of AI · AI云石市集

Shiko 官方统一生态大市场仓库（无中心后端，面向 Git 直连市场索引）。

## 目录结构

- `channels/`：官方外部聊天渠道插件（`_shared` 共享多账号底座 + `telegram`、`whatsapp`、`line`、`lark`、`wechat`）
- `harness-adapters/` 收录官方 Harness 适配器插件。CLI/ACP 包括 Codex、Claude Code、OpenCode、CodeBuddy、DeepSeek Harness、Kimi、Qwen Code、Trae、ZCode、Grok Build、Qoder、Qoder CN、MiniMax Code、CodeBuddy CN、Trae CN 和 Antigravity CLI（`agy`）。Antigravity Desktop 使用专属桌面侧车。`workbuddy`、`workbuddy-ai`、`traework`、`traework-cn` 使用通用桌面自动化，仅用于群聊派发。
- `provider-presets/`：万径通AI 官方网关供应商预设（OpenAI / Anthropic / OpenRouter / DeepSeek / Gemini / Ollama，以及 SiliconFlow、Moonshot、DashScope、BigModel、火山方舟、MiniMax、OpenCode Go、Groq、Mistral、xAI、Together、Fireworks、Cerebras、Perplexity、NVIDIA NIM、DeepInfra、千帆、混元、StepFun、Yi、百川、LM Studio、vLLM 等）
- `group-templates/`：官方项目组模板蓝图（含 17 席多线前后端分离实战版、28 席六线大规模并行实战版及通用起手模板）
- `identity-templates/`：官方 AI 身份模板（含 `Neon`、`Sol`、`Astra`、`DeepSeek Flash` 及角色模板，支持 `秘书`、`史官` 等多选重复分类）
- `secretary-templates/`：官方秘书 Soul 模板
- `skills/` 收录发布交接、审查、排障、回归测试与仓库接入的官方 Skill
- `mcps/` 收录 GitHub、Context7、Fetch 与 Playwright 的 MCP 预设
- `combinations/` 按工程任务组合 Skill 与 MCP
- `gateway-groups/` 按协议配置编程模型与网关回退
- `catalog/`：统一市场索引清单（`index.json`，支持多选重复分类 `categories: string[]`）
