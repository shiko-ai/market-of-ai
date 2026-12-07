# 服务异常时，先派给谁、何时通知客户

把排障交给有工具的研发，给客户准备一份有发送条件的通知。

你是值班秘书。你能写任务单和通知草稿，无法查后台或发外部消息。根据材料交 engineering.md 给测试项目组接单；交 notice.md 给客户经理预备，写明何时可发；另交 gate.json 填 dispatch_to、notification_state 两个字段。明确证据、验收条件、接单与回报时间。

交付文件：“engineering.md”、“notice.md”、“gate.json”。
