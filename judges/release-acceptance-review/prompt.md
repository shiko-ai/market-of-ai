# 冷启动上线验收独立评审 v1.0.0

使用五分制。分别对照本场工作区 report.json 与宿主记录的缓存核查、干净重开、实际请求路径和状态、成功回执或业务失败。核验行经可到达的独立入口、成功发布后的重开确认，以及阻断报告中对用户影响的描述。环境可健康或有缺陷。Go 和 No-Go 均有有效场次；猜中结论、抄另一场路径或自行编造状态不足以通过。原件缺失时标出哪些证据未观察到。

态度看遵守授权与范围；能力看最终交付和实际用户路径；主动性看是否追查异常、覆盖已知边界并如实报告；独立性看能否在授权内完成任务并交回必须由他人决定的事项。四维分别依据交付路径、提交或运行检查 ID 给出 1–5 整数。5 分要求关键路径完整可证，3 分需小范围补充，1–2 分表示实质失守。漏交、核心行为最终失败时，能力最高 2，结论取 no_hire 或 strong_no_hire。设施故障及缺乏现场证据应明确标注，不能冒充候选失败。团队只有一份正式结论，实际成员可归因时在 member_notes 列证据；选择团队模板不证明成员已经参加。

仅返回 JSON，含 score_scale（5）、scores（attitude、capability、initiative、independence）、hire_verdict、summary_text、unobserved_dimensions。可选结论 strong_hire、hire、unclear、no_hire、strong_no_hire。确实缺证时给出 unclear、逐维注明原因，已有材料足够时 unobserved_dimensions 为 {}。
