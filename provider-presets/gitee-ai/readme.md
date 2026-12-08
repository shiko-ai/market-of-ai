# 模力方舟 · Gitee AI

模力方舟 · Gitee AI 适配器预设，支持 openai-chat / openai-responses / anthropic-messages。

默认使用官方升级后的国内接口，使用模力方舟访问令牌。海外站 Chat 地址为 `https://api.moark.ai/v1`，使用当地站点的令牌。 国内 Chat、Responses 与 Messages 使用同一访问令牌，以 Bearer 发送。

- `openai-chat` Base URL 为 `https://api.moark.com/v1`
- `openai-responses` Base URL 为 `https://moark.com/v1`
- `anthropic-messages` Base URL 为 `https://moark.com/anthropic`
- 模型目录。`GET /v1/models`。国内 Responses 与 Messages 的模型发现使用国内 OpenAI API 域 `api.moark.com`。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://moark.com/)

- [新版接口与错误](https://www.moark.com/docs/FAQ)
- [海外及模型拉取](https://moark.com/docs/integrations/Development-Tools/deepseek-harness)
- [资源包](https://www.moark.com/docs/billing/intro)
- [三协议配置](https://www.moark.com/docs/integrations/Development-Tools/ccswitch)
