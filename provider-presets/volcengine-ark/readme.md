# 火山方舟

火山方舟 官方适配器预设，支持 OpenAI Chat / OpenAI Responses / Anthropic Messages 协议，内置 3 个官方区域端点，支持自动拉取模型列表与供应商控制台查看额度。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`openai-responses`（OpenAI Responses）、`anthropic-messages`（Anthropic Messages）
- **默认官方端点**：`https://ark.cn-beijing.volces.com/api/v3`
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：供应商控制台查看额度
- **官方控制台**：https://console.volcengine.com/ark

## 分协议官方端点

- `openai-chat`：`https://ark.cn-beijing.volces.com/api/v3`
- `openai-responses`：`https://ark.cn-beijing.volces.com/api/v3`
- `anthropic-messages`：`https://ark.cn-beijing.volces.com/api/coding`

## 官方区域端点

- **国内北京**：openai-chat: `https://ark.cn-beijing.volces.com/api/v3`；openai-responses: `https://ark.cn-beijing.volces.com/api/v3`；anthropic-messages: `https://ark.cn-beijing.volces.com/api/coding`
- **BytePlus 亚太**：openai-chat: `https://ark.ap-southeast.bytepluses.com/api/v3`；openai-responses: `https://ark.ap-southeast.bytepluses.com/api/v3`；anthropic-messages: `https://ark.ap-southeast.bytepluses.com/api/coding`
- **BytePlus 欧洲**：openai-chat: `https://ark.eu-west.bytepluses.com/api/v3`；openai-responses: `https://ark.eu-west.bytepluses.com/api/v3`；anthropic-messages: `https://ark.eu-west.bytepluses.com/api/coding`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
