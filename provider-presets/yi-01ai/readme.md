# 零一万物 · Yi

零一万物 · Yi 官方适配器预设，支持 OpenAI Chat 协议，支持自动拉取模型列表与供应商控制台查看额度。

## 官方能力说明

- **支持协议**：`openai-chat`（OpenAI Chat）
- **默认官方端点**：`https://api.lingyiwanwu.com/v1`
- **鉴权方式**：API Key（`Authorization: Bearer`）
- **模型列表拉取**：支持自动调用官方 `/models` 接口拉取
- **额度与限流**：供应商控制台查看额度
- **官方控制台**：https://platform.lingyiwanwu.com/apikeys
- **服务状态提示**：零一万物公开消费端 API 已于 2026-09-03 停止对外服务，本预设保留供企业专属/兼容网关端点使用。

在网关创建表单中选定协议与区域端点后保存，API Key 与代理凭据在 Shiko 本机 Vault 中安全配置。
