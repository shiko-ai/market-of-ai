# 阿里云百炼 · DashScope

阿里云百炼 · DashScope 官方适配器预设，支持 OpenAI Chat / OpenAI Responses / Anthropic Messages 协议，内置 4 个官方区域端点，支持自动拉取模型列表与供应商控制台查看额度。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`openai-responses`（OpenAI Responses）、`anthropic-messages`（Anthropic Messages）
- **默认官方端点**：`https://dashscope.aliyuncs.com/compatible-mode/v1`
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：供应商控制台查看额度
- **官方控制台**：https://bailian.console.aliyun.com

## 分协议官方端点

- `openai-chat`：`https://dashscope.aliyuncs.com/compatible-mode/v1`
- `openai-responses`：`https://dashscope.aliyuncs.com/compatible-mode/v1`
- `anthropic-messages`：`https://dashscope.aliyuncs.com/apps/anthropic`

## 官方区域端点

- **国内北京**：openai-chat: `https://dashscope.aliyuncs.com/compatible-mode/v1`；openai-responses: `https://dashscope.aliyuncs.com/compatible-mode/v1`；anthropic-messages: `https://dashscope.aliyuncs.com/apps/anthropic`
- **国际新加坡**：openai-chat: `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`；openai-responses: `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`；anthropic-messages: `https://dashscope-intl.aliyuncs.com/apps/anthropic`
- **美区弗吉尼亚**：openai-chat: `https://dashscope-us.aliyuncs.com/compatible-mode/v1`；openai-responses: `https://dashscope-us.aliyuncs.com/compatible-mode/v1`；anthropic-messages: `https://dashscope-us.aliyuncs.com/apps/anthropic`
- **中国香港**：`https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
