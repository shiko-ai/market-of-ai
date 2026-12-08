# Cloudflare Workers AI

Cloudflare Workers AI 适配器预设，支持 openai-chat。

填写 `https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1`，使用该账号的 Workers AI API Token。模型搜索权限需覆盖 Workers AI 读取或元数据读取。

- 模型目录。`GET /client/v4/accounts/{ACCOUNT_ID}/ai/models/search`，使用 `page` / `per_page`，读取 `result[].name` 并按分页信息继续。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://dash.cloudflare.com/)

- [OpenAI 兼容](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/)
- [模型搜索](https://developers.cloudflare.com/api/typescript/resources/ai/subresources/models/methods/list/)
- [Workers AI 限制](https://developers.cloudflare.com/workers-ai/platform/limits/)
