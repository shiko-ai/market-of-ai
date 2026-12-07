# Market of AI · AI 云石市集（Cloudstone Market）

Shiko 官方统一开源市集仓库（合并原 `agora-of-ai` 声明式清单/评测题库与 `market-of-ai` 官方可执行插件源码）。

## 目录结构与权限边界

### 1. 市集声明式清单与评测题库（社区开放投稿，受 `scripts/validate.mjs` 与独立双审治理）
- `manifest.json` / `taxonomy.json` / `owners.json` / `release-assets.json`：自动生成的版本锁定清单、分类词表与归属账本
- `identity-templates/`：官方与社区 AI 身份模板（10 项起手模板）
- `secretary-templates/`：官方与社区秘书模板（4 项起手模板）
- `group-templates/`：官方与社区项目组协作蓝图（8 项模板，含纯调度分权与全能负责人小队）
- `provider-presets/`：模型网关供应商预设（30 家主流与国内直连供应商）
- `skills/`：官方与社区封存 Skill（8 枚，采用 `payload/SKILL.md` v5 布局）
- `mcps/`：官方与社区 MCP 配置配方（6 枚，含工作区文件、时区、GitHub、Context7、Fetch、Playwright）
- `scenarios/` / `judges/` / `labs/`：评测标准题库与裁判标准（13 题、7 裁判）
- `channels/` / `harness-adapters/`：官方与社区可执行插件的市集清单条目

### 2. 官方可执行插件源码（仅官方维护者审批，见 `.github/CODEOWNERS`）
- `plugins/channels/`：5 个官方外部渠道插件（`_shared` + `telegram`、`whatsapp`、`line`、`lark`、`wechat`）
- `plugins/harness-adapters/`：21 个官方 Harness 适配器插件（16 家 CLI/ACP + Antigravity 桌面侧车 + 4 家 `agent-desktop` 通用桌面自动化）

## 常用校验命令

```bash
# 校验全部声明式清单与治理单测
pnpm run validate
pnpm run test:catalog

# 重建 manifest.json 与 owners.json
pnpm run build:manifest

# 构建、边界检查并验证全部可执行插件
pnpm install --frozen-lockfile && pnpm verify
```

## 许可、投稿与下架

- **仓库许可**：本仓库默认采用 [Apache-2.0](LICENSE) 许可；各个市场资源包的具体开源协议以对应目录 `manifest.json` 的 `license` 字段为准（须位于 [taxonomy.json](taxonomy.json) 的 `allowedLicenses` 白名单内）。
- **投稿声明**：向本仓库提交 PR 或通过 AI 云石市集投稿，即表示你确认有权提交该内容，并同意以仓库声明的许可证（默认 Apache-2.0，或 manifest 中声明的允许许可证）公开发布。投稿前请阅读 [.github/pull_request_template.md](.github/pull_request_template.md) 自查清单。
- **安全披露与下架**：发现恶意内容、密钥泄露或版权/许可争议，请参阅 [SECURITY.md](SECURITY.md) 走私密披露或下架申诉流程。
