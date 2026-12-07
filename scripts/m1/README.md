# M1 本地采用与验收

在 Shiko 多仓工作区中构建 `vortex-of-ai`、`as-ai-has-written`、`path-of-ai`、
`gate-of-ai`、`hand-of-ai` 和 `library-of-ai`。Agora 本身无需安装 npm 依赖。

```sh
node scripts/validate.mjs --all
node --test scripts/*.test.mjs
node --test scripts/m1/*.test.mjs
node scripts/m1/verify-catalog.mjs HEAD
```

集成测试创建隔离 `SHIKO_HOME` 和私有目录，经实际桌面模块的 RPC 保存并打开资源。
网关测试让原生 HTTP 客户端和服务端在进程内交换数据。环境允许绑定本地端口时，可以加
`SHIKO_M1_HTTP=loopback` 跑同一组测试。Claude 会话使用桩与本地响应，与上游准备情况独立。

## 从本地目录采用

将工作区已有的 Shiko 宿主指向所需的 `SHIKO_HOME`。向 `node scripts/m1/adopt.mjs`
传入 JSON 文件，`home` 指向宿主所在的数据目录，`operations` 按依赖顺序列出操作。
每项填写 `kind` 和市场 `id`。可采用 `identity`、`group`、`secretary`、
`mcp`、`skill` 或 `providerPreset`（别名 `modelPreset`）。用 `local` 设置实际安装 ID。
依赖解析优先读取 `aliases` 显式映射，其次读取本次进程已安装映射，再回查宿主已登记的同名本地资源，支持分批增装与中断重试。
存在多个同目标 Harness 时，为身份操作填写 `harnessId`。工作区文件 MCP 的操作需提供
`workspace`。组模板的创建和复用需要 `as-ai-has-written` 0.3.3 或更新版本。脚本会先查询已安装插件的版本。
代码中使用 `createAdopter(desktop.invoke)` 可直接沿用这项检查。自行提供 RPC 函数时，通过
`createAdopter(invoke, root, { pluginVersion })` 提供获取已安装插件版本的函数。组模板通过主应用建组页实例化。

五种供应商预设（`anthropic`、`openai`、`generic-openai`、`openrouter`、`ollama`）既可在网关创建表单套用，也可经 `providerPreset`（或 `modelPreset`）直接落盘；其中无默认地址的 `generic-openai` 需提供 `upstreamUrl`，可选传 `protocol`、`authMode`、`subscriptionTarget`（`authMode: "subscription"` 时必填）、`defaultModel`、`apiKey`。
为已有网关补填或重复提交 API key 需要支持 `gateways.ensureApiKey` 的 Gate（0.2.10 起）。同一密钥可重复采用。不同密钥或读取后已变更的配置会返回冲突。主动更换密钥可在 Gate 表单中完成。
DeepSeek Flash 配置使用兼容 `anthropic-messages` 的 `deepseek-messages`，若本机网关使用其他 ID，采用身份时填入 `gatewayId`。

## 本机模板修复

只读列出需修复或补齐的身份和组模板。

```sh
node scripts/m1/repair-home.mjs --home /absolute/path/to/shiko-home
```

加 `--apply --backup-parent /absolute/existing/backup-directory` 写入，并在备份目录
记录受影响的原文件。已有 DeepSeek Flash 身份的网关绑定保持原样。指定
`--deepseek-gateway` 时，目标必须已登记为使用 `anthropic-messages` 的供应商网关。
修复程序只读写模板和身份配置。

## 主应用巡检安装验收

在 `as-ai-has-written` 构建 0.3.3 后，从 Agora 目录执行以下命令。可传入附有签名声明
的旧版 0.3.0 归档。默认使用 `dist-release/local-dev/plugins` 中的归档。

```sh
node scripts/m1/patrol-install.mjs
```

脚本以临时测试密钥签名，通过隔离宿主验证安装并热替换 0.3.0。在 0.3.3 用
`templates.list`、`templates.save` 与 `groups.create` 确认两个组仍有 17/28 席，
且由 `flash` 每两分钟巡检。正式宿主使用项目签名密钥经现有流程出包。安装后对照
活跃成员会话，并从模板建组复验 120 秒静默投递。

## 发布

仓库规则与资源内容应分开审阅，根索引由现有发布工作流生成。
本地待发布目录可用 `verify-catalog.mjs` 从 Git 重算包文件和传递锁。
新收编的模板以 `upstream` 记录来源提交、版本、维护者和许可状态。源目录未声明许可，
对应条目标为 `NOASSERTION`。候选包的 Apache-2.0 许可需在发布审批中确认。
