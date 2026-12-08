# Hyperbolic

Hyperbolic 适配器预设，支持 openai-chat。

使用新版推理域名和 Hyperbolic API Key。个人账户需 Pro 或加入组织，当前 Key 对应的账户需有余额。

- 模型目录。`GET /inference/v1/models`，OpenAI 模型列表。
- 额度。同源 `GET /v2/customer/balance` 用当前账户或组织的 Bearer Key 查询，`balanceCents` 单位为美分。
- [供应商控制台](https://app.hyperbolic.ai/models)

- [推理概览与旧地址迁移](https://docs.hyperbolic.ai/inference/overview)
- [错误码](https://docs.hyperbolic.ai/inference/errors)
- [余额](https://docs.hyperbolic.ai/api-reference/balances/get-the-current-user-or-organization-accounts-balance)
