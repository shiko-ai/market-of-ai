# Google Vertex AI

Google Vertex AI 适配器预设，支持 openai-chat / openai-responses。

全局填写 `https://aiplatform.googleapis.com/v1/projects/{PROJECT_ID}/locations/global/endpoints/openapi`，区域需填写 `https://{LOCATION}-aiplatform.googleapis.com/v1/projects/{PROJECT_ID}/locations/{LOCATION}/endpoints/openapi`，并核对模型支持。使用有权限的 Google OAuth 2.0 访问令牌，令牌过期后需更新。Claude 的 Vertex `rawPredict` 是另一种 API 路径和请求体。 Responses 目前为私有预览，已获访问时填 `https://aiplatform.googleapis.com/v1/projects/{PROJECT_ID}/locations/global/publishers/openai/v1`。美国多区域将主机改为 `aiplatform.us.rep.googleapis.com`、区域改为 `us`。

- 模型目录。从官方 Model Garden 或部署配置填写模型，例如 `google/gemini-3.5-flash`。此预设未发现同一 OpenAI 兼容入口的官方模型列表契约。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://console.cloud.google.com/vertex-ai)

- [Vertex OpenAI 兼容](https://docs.cloud.google.com/gemini/platform/models/start/openai)
- [Vertex Claude 原生调用](https://docs.cloud.google.com/gemini/platform/models/partner-models/claude/use-claude)
- [Responses 私有预览](https://docs.cloud.google.com/gemini/platform/models/partner-models/openai/responses)
