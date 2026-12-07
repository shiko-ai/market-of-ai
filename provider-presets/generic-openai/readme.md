# OpenAI 兼容（通用）

OpenAI 兼容（通用） 官方适配器预设，支持 OpenAI Chat / OpenAI Responses 协议，支持自动拉取模型列表与响应头实时限流监测。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`openai-responses`（OpenAI Responses）
- **默认端点**：由用户填写自定义兼容网关地址
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：响应头实时限流监测

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
