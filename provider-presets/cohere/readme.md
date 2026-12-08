# Cohere

Cohere 适配器预设，支持 openai-chat。

使用 Cohere API Key，试用与生产限制不同。

- 模型目录。同主机原生 `GET /v1/models`，读取 `models[].name`，用 `next_page_token` 作为下一页的 `page_token`。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://dashboard.cohere.com/)

- [OpenAI 兼容](https://docs.cohere.com/docs/compatibility-api)
- [模型目录](https://docs.cohere.com/reference/list-models)
- [速率限制](https://docs.cohere.com/docs/rate-limits)
