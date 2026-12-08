# LiteLLM Proxy

LiteLLM Proxy 适配器预设，支持 openai-chat / openai-responses / anthropic-messages。

填写部署的 Base URL，以 `/v1` 结尾。使用 LiteLLM Virtual Key，并为该 Key 授权模型。协议能力取决于当前代理版本和路由配置。

- 模型目录。同源 `GET /v1/models`，以 OpenAI `data` 解析。
- 额度。同源 `GET /key/info`，使用现有 Bearer Key 自查询，不传 Key 查询参数。取当前 Key 的 `info.max_budget - info.spend`（USD），只有有有限预算的配置才有可计算的余额。

- [支持端点](https://docs.litellm.ai/docs/supported_endpoints)
- [虚拟密钥](https://docs.litellm.ai/docs/proxy/virtual_keys)
- [额度字段与自查询](https://github.com/BerriAI/litellm/blob/main/litellm/proxy/management_endpoints/key_management_endpoints.py)
