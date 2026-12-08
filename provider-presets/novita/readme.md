# Novita AI

Novita AI 适配器预设，支持 openai-chat / anthropic-messages。

使用 Novita API Key。Claude 兼容文档要求 Bearer，并仅使用支持 Messages 的模型。

- `openai-chat` Base URL 为 `https://api.novita.ai/openai`
- `anthropic-messages` Base URL 为 `https://api.novita.ai/anthropic`
- 模型目录。`GET /openai/models`，公开 `data` 列表。
- 额度。`GET /openapi/v1/billing/balance/detail`，`availableBalance` 为万分之一 USD。
- [供应商控制台](https://novita.ai/settings/key-management)

- [LLM 接入](https://docs.novita.ai/guides/llm-api)
- [Messages](https://docs.novita.ai/guides/claude-code)
- [模型列表](https://docs.novita.ai/api-reference/model-apis-llm-list-models)
- [余额](https://docs.novita.ai/api-reference/basic-get-user-balance)
- [错误码](https://docs.novita.ai/api-reference/basic-error-code)
