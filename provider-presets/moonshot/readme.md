# Moonshot（Kimi）

Moonshot（Kimi） 官方适配器预设，支持 OpenAI Chat / OpenAI Responses / Anthropic Messages 协议，内置 2 个官方区域端点，支持自动拉取模型列表与官方 API 余额查询。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`openai-responses`（OpenAI Responses）、`anthropic-messages`（Anthropic Messages）
- **默认官方端点**：`https://api.moonshot.cn/v1`
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：官方 API 余额查询
- **官方控制台**：https://platform.moonshot.cn/console/account

## 分协议官方端点

- `openai-chat`：`https://api.moonshot.cn/v1`
- `openai-responses`：`https://api.moonshot.cn/v1`
- `anthropic-messages`：`https://api.moonshot.cn/anthropic`

## 官方区域端点

- **国内区 (.cn)**：openai-chat: `https://api.moonshot.cn/v1`；openai-responses: `https://api.moonshot.cn/v1`；anthropic-messages: `https://api.moonshot.cn/anthropic`
- **国际区 (.ai)**：openai-chat: `https://api.moonshot.ai/v1`；openai-responses: `https://api.moonshot.ai/v1`；anthropic-messages: `https://api.moonshot.ai/anthropic`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
