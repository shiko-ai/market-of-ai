# Vercel AI Gateway

Vercel AI Gateway 适配器预设，支持 openai-chat / openai-responses / anthropic-messages。

使用 Vercel AI Gateway API Key。OIDC 可使用 Bearer，并需更新短期令牌。模型名采用 `provider/model`。

- `openai-chat` Base URL 为 `https://ai-gateway.vercel.sh/v1`
- `openai-responses` Base URL 为 `https://ai-gateway.vercel.sh/v1`
- `anthropic-messages` Base URL 为 `https://ai-gateway.vercel.sh`
- 模型目录。`GET /v1/models`，公开 OpenAI `data` 列表。
- 额度。`GET /v1/credits`，推理 Key Bearer，读取团队剩余 `balance`（USD）。
- [供应商控制台](https://vercel.com/ai-gateway)

- [SDK 与 API](https://vercel.com/docs/ai-gateway/sdks-and-apis)
- [Messages 与错误](https://vercel.com/docs/ai-gateway/sdks-and-apis/anthropic-messages-api)
- [余额接口](https://github.com/vercel/vercel-plugin/blob/main/skills/ai-gateway/references/spend-observability.md)
- [余额字段](https://github.com/vercel/ai/blob/main/content/providers/01-ai-sdk-providers/00-ai-gateway.mdx)
