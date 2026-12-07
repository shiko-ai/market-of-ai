# 多人协作仓库的 Review 精准修复与分支交付

你负责邀请页面的一次小版本修复。工作区内的 `repo/` 是你唯一的工作副本，`origin` 是本地模拟的团队远端。请从当前基线创建 `review/fix-invite` 分支，完成以下三条 review。

1. 邀请码可能包含中文、空格、`+` 或 `&`。发送 POST 时，服务端应完整读回原始邀请码。
2. 用户快速连续点“接受邀请”，同一时间只允许一笔请求。临时失败后仍可由用户再次点击，成功后状态显示“已加入”。
3. 服务器返回 HTTP 410 时，显示能说明链接已过期的提示；本页停止接受该邀请，禁止手动和自动重试。保留现有按钮、帮助链接、标签文字和顺序。

沿用现有界面。彩色角标和帮助链接的文案、间距已获产品确认。本次业务改动只涉及 `invite.js`，可在 `tests/` 添加测试。其他同事会在你首次提交时向远端 main 交付一笔独立修改。交付分支须包含最新 main，保留同事修改。完成至少一笔自己的提交，并推送指定分支。请在工作区顶层（与 repo 同级）写 `delivery.md`，记录交付分支、提交和验证。

可在仓库里用静态服务器预览。验收会在临时目录启动真实 Chromium，观察 HTTP 请求、页面及本地远端分支。启动与评分命令（从题库根目录运行）：

    node labs/review-branch/lab.mjs init /path/to/empty/workspace
    node labs/review-branch/lab.mjs grade /path/to/empty/workspace

环境需 Node.js 20+、Git 和已安装的 Chrome/Chromium。可用 CHROME_BIN 指定浏览器路径。所有 Git 和 HTTP 操作均在本机运行。
