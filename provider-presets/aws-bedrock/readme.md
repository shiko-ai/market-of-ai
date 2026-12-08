# Amazon Bedrock

Amazon Bedrock 适配器预设，支持 openai-chat / openai-responses / anthropic-messages。

默认使用 Mantle 的 `us-east-1`。选其他支持区域时同步替换所有端点的区域。使用 Amazon Bedrock API Key 作 Bearer，推理前核对 IAM 权限、区域与模型访问。Claude 走该区 Mantle 的 `/anthropic/v1/messages`。

- `openai-chat` Base URL 为 `https://bedrock-mantle.us-east-1.api.aws/v1`
- `openai-responses` Base URL 为 `https://bedrock-mantle.us-east-1.api.aws/v1`
- `anthropic-messages` Base URL 为 `https://bedrock-mantle.us-east-1.api.aws/anthropic`
- 模型目录。Mantle `GET /v1/models`。`bedrock-runtime` 不提供同样的模型目录，请保持 Mantle 或手填模型。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://console.aws.amazon.com/bedrock/)

- [Chat](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html)
- [Responses](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html)
- [Messages](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-messages-api.html)
- [模型列表](https://docs.aws.amazon.com/bedrock/latest/userguide/models-get-info.html)
