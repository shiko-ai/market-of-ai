# Azure OpenAI / Microsoft Foundry

Azure OpenAI / Microsoft Foundry 适配器预设，支持 openai-chat / openai-responses / anthropic-messages。

填入实际资源或项目的 `/openai/v1` Base URL，模型名填写部署名。Responses 与 Chat 共用该地址。Foundry 的 Messages 需要支持该协议的部署，填写其 `/anthropic` Base URL。默认使用 `api-key`，也可显式配置 `Authorization: Bearer` 并使用有效的 Microsoft Entra 访问令牌。

- 模型目录。资源或项目 `/openai/v1/models`，OpenAI `data` 列表。模型目录与可请求的部署名称以本账户为准。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://ai.azure.com)

- [Azure OpenAI v1](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/api-version-lifecycle?tabs=key)
- [模型列表](https://learn.microsoft.com/en-us/rest/api/aifoundry/azureopenai/models)
- [三协议端点与鉴权](https://learn.microsoft.com/en-us/azure/foundry/openai/concepts/model-router-reference)
