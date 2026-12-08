# 无问芯穹 · Infini-AI

无问芯穹 · Infini-AI 适配器预设，支持 openai-chat / anthropic-messages。

使用 GenStudio 通用 `sk-` API Key，Messages 仅适用于一部分模型。

- `openai-chat` Base URL 为 `https://cloud.infini-ai.com/maas/v1`
- `anthropic-messages` Base URL 为 `https://cloud.infini-ai.com/maas`
- 模型目录。`GET /maas/v1/models`，Bearer 通用 Key，列表仅代表当前可用模型。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://cloud.infini-ai.com/)

- [两协议、模型和鉴权](https://docs.infini-ai.com/shared/gen-studio/coding-tools/gs-use-claude-code.html)
- [API 参考](https://docs.infini-ai.com/gen-studio/api/reference/maas.html)
- [错误码](https://docs.infini-ai.com/gen-studio/api/usage-and-billing/error-codes-llm.html)
- [计费](https://docs.infini-ai.com/gen-studio/api/usage-and-billing/billing.html)
