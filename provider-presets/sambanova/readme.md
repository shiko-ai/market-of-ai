# SambaNova Cloud

SambaNova Cloud 适配器预设，支持 openai-chat / openai-responses / anthropic-messages。

使用同一 SambaCloud API Key。Messages 使用 Anthropic SDK 的 `x-api-key`，Responses 与 Messages 仅适用于支持这些协议的模型。

- `openai-chat` Base URL 为 `https://api.sambanova.ai/v1`
- `openai-responses` Base URL 为 `https://api.sambanova.ai/v1`
- `anthropic-messages` Base URL 为 `https://api.sambanova.ai`
- 模型目录。`GET /v1/models`，公开 OpenAI `data` 列表。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://cloud.sambanova.ai/)

- [API 集成](https://docs.sambanova.ai/docs/en/integrations/vscode)
- [实时模型目录](https://api.sambanova.ai/v1/models)
- [Messages](https://sambanova.ai/blog/sambacloud-now-supports-the-anthropic-messages-api)
- [Responses](https://sambanova.ai/blog/build-faster-coding-agents-with-sambanovas-responses-api)
