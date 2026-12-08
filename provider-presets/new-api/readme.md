# New API / One API

New API / One API 适配器预设，支持 openai-chat / openai-responses / anthropic-messages。

填写部署的 Base URL，以 `/v1` 结尾。当前 New API 支持三协议，实际可用性由所装版本、渠道和模型决定。旧 One API 依部署确认，仅启用已支持的协议。

- 模型目录。同源 `GET /v1/models`，以 OpenAI `data` 解析。
- 额度。当前 New API 的同源 `GET /api/usage/token/` 使用推理 Key。采用部署自己的 credits 单位，并仅在令牌无上限且返回显式授权的 `user_quota` 时显示账户余量。

- [用户和令牌](https://docs.newapi.pro/en/docs/guide/feature-guide/user/quick-start)
- [推理和模型列表路由](https://github.com/QuantumNous/new-api/blob/main/router/relay-router.go)
- [令牌额度路由](https://github.com/QuantumNous/new-api/blob/main/router/api-router.go)
- [额度字段](https://github.com/QuantumNous/new-api/blob/main/controller/token.go)
