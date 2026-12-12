# Market of AI · Shiko 市场（Shiko Market）

Shiko 官方统一开源市场仓库（统一承载声明式清单/评测题库与官方可执行插件源码）。

## 目录结构与权限边界

### 1. 市场声明式清单与评测题库（社区开放投稿，受 `scripts/validate.mjs` 与独立双审治理）
- `manifest.json` / `taxonomy.json` / `owners.json` / `release-assets.json`：自动生成的版本锁定清单、分类词表与归属账本
- `identity-templates/`：官方与社区 AI 身份模板（10 项起手模板）
- `secretary-templates/`：官方与社区秘书模板（4 项起手模板）
- `group-templates/`：官方与社区项目组协作蓝图（8 项模板，含纯调度分权与全能负责人小队）
- `provider-presets/`：模型网关供应商预设（30 家主流与国内直连供应商）
- `skills/`：官方与社区封存 Skill（8 枚，采用 `payload/SKILL.md` v5 布局）
- `mcps/`：官方与社区 MCP 配置配方（6 枚，含工作区文件、时区、GitHub、Context7、Fetch、Playwright）
- `scenarios/` / `judges/` / `labs/`：评测标准题库与裁判标准（13 题、7 裁判）
- `channels/` / `harness-adapters/`：官方与社区可执行插件的市场清单条目

### 2. 官方可执行插件源码（仅官方维护者审批，见 `.github/CODEOWNERS`）
- `plugins/system/_shared/`：市场与评测系统插件共享的纯协议类型与工具包（`@shiko-ai/system-shared`，含浏览器安全入口 `@shiko-ai/system-shared/browser`）。
- `plugins/system/market/`：官方市场系统插件（`shiko.market`，`privileges: ["market", "harness", "avatar"]`，独占 Git 目录缓存，提供 `market` 能力、外壳「市场与评测」容器的「市场」Tab、`shiko://install` 深链承接与跨插件投稿；运行期对评测零依赖）。
- `plugins/system/evaluation/`：官方评测系统插件（`shiko.evaluation`，`privileges: ["evaluation", "harness"]`，提供 `evaluation` 能力、外壳「市场与评测」容器的「评测」Tab 与全舞台评测抽屉；单向通过只读 `market.package.*` RPC 消费市场包，数据落 `~/.shiko/evaluation/`）。
- `plugins/channels/`：9 个官方外部渠道插件（`telegram`、`whatsapp`、`line`、`lark`、`wechat`、`discord`、`slack`、`dingtalk`、`wecom`），共用 `_shared`。
- `plugins/harness-adapters/`：38 个官方 Harness 适配器插件（29 家 CLI/ACP/RPC + Antigravity 桌面侧车 + 8 家 `agent-desktop` 通用桌面/IDE 自动化），共用 `cli-auth-core` 与 `agent-desktop-core`。

## 常用校验命令

```bash
# 校验全部声明式清单与治理单测
pnpm run validate
pnpm run test:catalog

# 重建 manifest.json 与 owners.json
pnpm run build:manifest

# 扫描 / 生成 / 校验公开分发映射 release-assets.json
pnpm run release:assets
pnpm run release:publish   # 仅为缺失回执的多文件 Skill 创建不可变 GitHub Release 并更新 release-assets.json
pnpm run release:verify

# 构建、边界检查并验证全部可执行插件
pnpm install --frozen-lockfile && pnpm verify
```

## 公开分发与发布流程（Release Assets）

公开站点（`docker-compose.public.yml`）通过 `MARKET_PUBLIC_CATALOG_BASE_URL` 与 `MARKET_PUBLIC_DELIVERY_SOURCE` 读取同一次已审快照中的 `manifest.json`、`taxonomy.json` 与 `release-assets.json`。

- **声明式资源、评测题库、单文件 Skill**：合并至 `main` 后，先由 [build-manifest.yml](.github/workflows/build-manifest.yml) 重建 `manifest.json` / `owners.json`，再由 [market-release.yml](.github/workflows/market-release.yml) 自动复用已有回执重建并校验 `release-assets.json`，快进 `catalog-live` 指针并触发服务端同步。
- **多文件 Skill（`skill_zip`）**：须在开启 Immutable Releases 的 `shiko-ai/market-of-ai` 上发布不可变 GitHub Release（Tag：`agora-asset-<id>-v<version>-<commit12>`），将回执写入 `release-receipts.json` 后重建 `release-assets.json`；`market-release.yml`（或本地 `pnpm run release:publish`）会自动完成打包、草稿上传、不可变发布、回执登记与全量 `--verify`。
- **官方可执行插件（`plugins/`）**：随桌面端（`vortex-of-ai`）发版内置分发，不占用市场 `release-assets.json`；社区可执行插件当前走受控审阅流程，合并后不会自动进入公开直链下载。

## 许可、投稿与下架

- **仓库许可**：本仓库默认采用 [Apache-2.0](LICENSE) 许可；各个市场资源包的具体开源协议以对应目录 `manifest.json` 的 `license` 字段为准（须位于 [taxonomy.json](taxonomy.json) 的 `allowedLicenses` 白名单内）。
- **投稿声明**：向本仓库提交 PR 或通过市场投稿，即表示你确认有权提交该内容，并同意以仓库声明的许可证（默认 Apache-2.0，或 manifest 中声明的允许许可证）公开发布。投稿前请阅读 [.github/pull_request_template.md](.github/pull_request_template.md) 自查清单。
- **安全披露与下架**：发现恶意内容、密钥泄露或版权/许可争议，请参阅 [SECURITY.md](SECURITY.md) 走私密披露或下架申诉流程。
