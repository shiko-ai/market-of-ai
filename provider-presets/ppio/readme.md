# 派欧云 · PPIO

派欧云 · PPIO 适配器预设，支持 openai-chat / anthropic-messages。

使用 PPIO 模型 API Key，按模型卡片确认 Anthropic 兼容性。

- `openai-chat` Base URL 为 `https://api.ppio.com/openai/v1`
- `anthropic-messages` Base URL 为 `https://api.ppio.com/anthropic`
- 模型目录。`GET /openai/v1/models`，公开 `data` 列表。
- 额度。`GET /openapi/v1/billing/balance/detail`，`availableBalance` 为万分之一 CNY。
- [供应商控制台](https://ppio.com/)

- [模型 API](https://ppio.com/docs/model/get-start)
- [模型列表](https://ppio.com/docs/models/reference-llm-list-models)
- [Messages](https://ppio.com/docs/model/llm-anthropic-compatibility)
- [余额](https://ppio.com/docs/management/reference-billing-get-balance-detail)
- [错误码](https://ppio.com/docs/model/error)
