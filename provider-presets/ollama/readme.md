# Ollama（本地）

Ollama（本地） 官方适配器预设，支持 OpenAI Chat / OpenAI Responses / Anthropic Messages 协议，内置 2 个官方区域端点，支持自动拉取模型列表与供应商控制台查看额度。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`openai-responses`（OpenAI Responses）、`anthropic-messages`（Anthropic Messages）
- **默认官方端点**：`http://127.0.0.1:11434/v1`
- **鉴权方式**：本地免鉴权（可选填写 API Key）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：供应商控制台查看额度

## 官方区域端点

- **本地服务**：`http://127.0.0.1:11434/v1`
- **Ollama Cloud**：`https://ollama.com/v1`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
