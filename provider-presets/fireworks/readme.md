# Fireworks AI

Fireworks AI 官方适配器预设，支持 OpenAI Chat / OpenAI Responses / Anthropic Messages 协议，支持自动拉取模型列表与响应头实时限流监测。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`openai-responses`（OpenAI Responses）、`anthropic-messages`（Anthropic Messages）
- **默认官方端点**：`https://api.fireworks.ai/inference/v1`
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：响应头实时限流监测
- **官方控制台**：https://fireworks.ai/account/billing

## 分协议官方端点

- `openai-chat`：`https://api.fireworks.ai/inference/v1`
- `openai-responses`：`https://api.fireworks.ai/inference/v1`
- `anthropic-messages`：`https://api.fireworks.ai/inference`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
