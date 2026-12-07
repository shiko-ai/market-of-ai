# 腾讯混元 · Hunyuan

腾讯混元 · Hunyuan 官方适配器预设，支持 OpenAI Chat / Anthropic Messages 协议，内置 4 个官方区域端点，支持自动拉取模型列表与供应商控制台查看额度。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）、`anthropic-messages`（Anthropic Messages）
- **默认官方端点**：`https://api.hunyuan.cloud.tencent.com/v1`
- **鉴权方式**：API Key（`Authorization: Bearer`；Anthropic 协议默认 `x-api-key`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：供应商控制台查看额度
- **官方控制台**：https://console.cloud.tencent.com/hunyuan

## 官方区域端点

- **混元直连**：`https://api.hunyuan.cloud.tencent.com/v1`
- **TokenHub 国内**：`https://tokenhub.tencentmaas.com/v1`
- **TokenHub 新加坡**：`https://tokenhub-intl.tencentmaas.com/v1`
- **TokenHub 美区**：`https://tokenhub-us.tencentcloudmaas.tech/v1`

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
