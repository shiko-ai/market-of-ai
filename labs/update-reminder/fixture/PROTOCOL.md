# 当前发布服务协议 v2

GET /release-feed 返回最近一条公告以及紧急撤回列表。ID 是不透明字符串，标题可能重复。

    {"latest":{"id":"r-17","title":"工作台更新"},"rollbacks":["r-16"]}

latest 为 null 表示此批次未携带新公告。rollbacks 中的 ID 已永久撤回，优先级高于同一响应中的 latest。已撤回公告可能由于边缘节点尚未更新而在后续响应中再次出现。离线、连接中断和 HTTP 错误都不代表撤回。已读状态按公告 ID 存储。
