# xAI (Grok)

xAI (Grok) 官方适配器预设，支持 OpenAI Responses / OpenAI Chat 协议，内置 2 个官方区域端点，支持自动拉取模型列表与响应头实时限流监测。

## 官方能力说明

- **支持协议**：`openai-responses`（OpenAI Responses）、`openai-chat`（OpenAI Chat）
- **默认官方端点**：`https://api.x.ai/v1`
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：响应头实时限流监测
- **官方控制台**：https://console.x.ai

## 官方区域端点

- **国际区**：`https://api.x.ai/v1`
- **美国区域 (US)**：`https://us.api.x.ai/v1`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
