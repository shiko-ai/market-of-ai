# 从三份记录核实一笔交付

区分发出、签收和客户确认，指出哪一个数字现在还不能报。

根据材料为 17:00 内部周报交 status.md，分别写发货、承运签收、客户验收和仍缺的数据。每个数字附记录 ID，有冲突时交代口径和下一步找谁。另交 receipt.json，verified_state 表示从出库到客户验收这条交付链：各环节都有凭证填 confirmed，仅部分环节有凭证填 partial，各环节都缺凭证填 unknown。customer_accepted 为目前有证据的客户验收总数，无法确定时用 JSON null。记录编号可放在正文或表格中，是否带方括号均可。

交付文件：“status.md”、“receipt.json”。
