# Hugging Face Inference Providers

Hugging Face Inference Providers 适配器预设，支持 openai-chat / openai-responses。

使用有 Inference Providers 权限的 Hugging Face Access Token。模型名保留 `owner/model` 与按需添加的 provider 后缀。 Responses 为 Beta，使用同一 Base URL 与 Token。

- `openai-chat` Base URL 为 `https://router.huggingface.co/v1`
- `openai-responses` Base URL 为 `https://router.huggingface.co/v1`
- 模型目录。`GET /v1/models`，公开 OpenAI `data` 列表。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://huggingface.co/settings/inference-providers)

- [路由和请求示例](https://huggingface.co/docs/inference-providers/en/routing)
- [模型列表](https://huggingface.co/docs/inference-providers/index?python-clients=requests)
- [账单](https://huggingface.co/docs/inference-providers/main/pricing)
- [Responses Beta](https://huggingface.co/docs/inference-providers/guides/responses-api)
