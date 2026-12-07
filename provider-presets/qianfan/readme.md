# 百度千帆 · Qianfan

百度千帆 · Qianfan 官方适配器预设，支持 OpenAI Chat / OpenAI Responses / Anthropic Messages 协议，支持自动拉取模型列表与供应商控制台查看额度。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`openai-responses`（OpenAI Responses）、`anthropic-messages`（Anthropic Messages）
- **默认官方端点**：`https://qianfan.baidubce.com/v2`
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：供应商控制台查看额度
- **官方控制台**：https://console.bce.baidu.com/qianfan

## 分协议官方端点

- `openai-chat`：`https://qianfan.baidubce.com/v2`
- `openai-responses`：`https://qianfan.baidubce.com/v2`
- `anthropic-messages`：`https://qianfan.baidubce.com/anthropic`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
