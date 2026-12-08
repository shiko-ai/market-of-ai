# 魔搭社区 · ModelScope

魔搭社区 · ModelScope 适配器预设，支持 openai-chat / anthropic-messages。

使用魔搭 Access Token，Messages 是 Beta，选模型前核对模型卡片的推理与协议标记。

- `openai-chat` Base URL 为 `https://api-inference.modelscope.cn/v1`
- `anthropic-messages` Base URL 为 `https://api-inference.modelscope.cn`
- 模型目录。`GET /v1/models`，公开 OpenAI `data` 列表。
- 额度。自动余额查询为 `unsupported`，用量与配额请见供应商控制台。
- [供应商控制台](https://modelscope.cn/my/myaccesstoken)

- [API-Inference 官方指南](https://www.modelscope.cn/docs/model-service/API-Inference/intro)
- [实际推理目录](https://api-inference.modelscope.cn/v1/models)
