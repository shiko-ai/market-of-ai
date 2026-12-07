## 授权声明

> 提交即表示你确认有权提交该内容，并同意以仓库声明的许可证（默认 Apache-2.0，或 manifest 中声明的允许许可证）公开发布。

## 投稿自查

请勾选适用于本次 PR 的项目。

- [ ] 我确认有权提交该内容，不含任何明文 API Key、Token、私钥或未脱敏个人隐私，并同意以仓库声明的许可证（默认 Apache-2.0，或 manifest 中声明的允许许可证）公开发布。
- [ ] 内容投稿与仓库规则/官方插件维护（`.github/`、`scripts/`、`plugins/`）已分开提 PR。
- [ ] 普通投稿只改动对应 `<category>/<slug>/` 资源目录，未手改根目录的 `manifest.json`、`owners.json` 或 `taxonomy.json`。
- [ ] 资源清单的 `license` 已填写 `taxonomy.json` 白名单中的单一 SPDX 标识，`categories` 均在 `officialCategories` 中。
- [ ] 可执行装备（`skills`、`mcps`、`channels`、`harness-adapters`）已填写 `permissions`，环境变量只列名称。
- [ ] 更新已有资源时，已按 SemVer 将版本号升至该资源历史最高版本以上，保留所有已发布版本。
- [ ] 已在本地运行 `pnpm run validate` 与 `pnpm run test:catalog` 并通过校验。
