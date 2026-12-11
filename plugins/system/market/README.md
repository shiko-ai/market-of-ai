# 市场 · Shiko Market (`shiko.market`)

桌面端官方市场系统插件（位于 `market-of-ai/plugins/system/market`），向桌面壳及各业务插件提供 `capability: "market"` 能力，随桌面端发版内置分发。运行期对 `shiko.evaluation` **零依赖**。

## 从市场采用资源

在桌面右侧栏「市场与评测 → 市场」或各插件上下文「市场」Tab 中选中资源和发行版本，或从 Web 详情点击「在 Shiko 中预览安装」（`shiko://install` 经外壳路由至 `market` 容器的「市场」Tab）。确认后按依赖顺序写入，成功后保存安装记录。

桌面通过本机的 `git` 命令读取 [Shiko Market 官方仓库](https://github.com/shiko-ai/market-of-ai)。首次获取后，已接受的目录保存在 `SHIKO_HOME/cache/market/objects.git`（由 `shiko.market` 单进程独占读写）。离线部署或本地测试可将 `SHIKO_MARKET_REPO` 设为完整 Git 检出或 Git bundle 的绝对路径。

| 核心 RPC 前缀 | 能力 | 用途 |
| --- | --- | --- |
| `market.{list,preview,install,adopted.list}` | `market` | 目录浏览、锁版本预览、事务安装与已采用副本管理 |
| `market.{catalog.*,updates.check,base.*,merge.preview,publish.prepare}` | `market` | 统一目录读取、三方合并基线与脱敏打包 |
| `market.package.{resolve,approvedBase}` | `market` | 限官方 `evaluation` 权限的只读包闭包与封存基线解析 |
| `market.{skills,mcps,identities,templates,publish,publication,community}.*` | `market` | 资源三方合并、社区投稿（经内核 `PlatformAccountGateway` L0 命名端点）与社区可执行插件暂存 |

完整接口声明见 [src/contract.ts](./src/contract.ts) 与 [../_shared/src/market-install-contract.ts](../_shared/src/market-install-contract.ts)。
