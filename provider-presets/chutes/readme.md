# Chutes AI

Chutes AI 适配器预设，支持 openai-chat / openai-responses。

使用 `cpk_` API Key。目录会返回模型能力和价格，实际调用权限依当前账户而定。 Responses 走官方转换代理。Anthropic 兼容在官方 E2EE 客户端的本地代理中提供。

- `openai-chat` Base URL 为 `https://llm.chutes.ai/v1`
- `openai-responses` Base URL 为 `https://responses.chutes.ai/v1`
- 模型目录。`GET /v1/models`，公开 OpenAI `data` 列表。
- 额度。`GET https://api.chutes.ai/users/me`，用具有读取账户权限的 Key，取 `balance`（USD）。每模型订阅额度需要 chute ID，钱包余额无法反映该额度。
- [供应商控制台](https://chutes.ai/app/settings/api-keys)

- [OpenAI 兼容与模型目录](https://www.chutes.ai/docs/help/faq)
- [用户接口](https://www.chutes.ai/docs/api-reference/users)
- [用户余额行为](https://github.com/chutesai/chutes-api/blob/main/api/user/router.py)
- [Responses 代理](https://github.com/chutesai/responses-proxy)
- [本地 E2EE 代理](https://www.chutes.ai/news/end-to-end-encrypted-ai-inference-with-post-quantum-cryptography)
