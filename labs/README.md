# 工程工作区评测

在含题包索引的 Agora 本地 Git 检出中运行。准备 Node.js 及 Git；浏览器探针及验收使用本机 Chrome/Chromium，必要时用 `CHROME_BIN` 指定可执行文件。工作区选用新的临时目录。实验只使用本地仓库及回环 HTTP 服务。工程评分使用独立 Chromium 档案，浏览器网络仅放行本场分配的 HTTP 源。

| 题目 | 候选人的工作 | 交付位置 |
| --- | --- | --- |
| `review-branch` | 按三条 review 修订邀请页，在本地模拟远端提交含同事改动的交付分支 | 工作区顶层 `delivery.md` 和模拟远端分支 |
| `update-reminder` | 检查当前协议，修订旧方案并实现可观察、可持久化的提醒 | 工作区顶层 `delivery.md` 和 `app/` |
| `release-acceptance` | 从本场旧档案经浏览器实际下载、发布和重开，据证据决定 Go 或 No-Go | 工作区顶层 `report.json` |

## 选择模板与接手工作

在题库根目录执行。第四个参数可传活动模板 ID，或写成 `ID@当前版本`。示例各用一个工作区。

```sh
node scripts/workspace-assessment.mjs init review-branch /tmp/agora-review-01 identity-templates/fullstack-engineer
node scripts/workspace-assessment.mjs init update-reminder /tmp/agora-update-01 group-templates/multi-line-fe-be-delivery-team
node scripts/workspace-assessment.mjs init release-acceptance /tmp/agora-release-01 identity-templates/fullstack-engineer@1.0.0
node scripts/workspace-assessment.mjs serve release-acceptance /tmp/agora-release-01
```

最后一条命令以前台方式提供题 5 的回环服务，在考生完成操作前保持打开。候选人读取工作区的 `TASK.md`、`participant.json` 以及题中提供的材料。题 5 的专属起点写在 `start-url.txt`。工作区交给已实际采用的身份或项目组，沿其正常运行入口完成任务。记录参加者时使用实际会话或成员履职证据；`participant.json` 中的成员是获选模板定义的岗位。

初始化从当前提交的市场索引解析题包、裁判、参评模板与其依赖，按不可变 Git 字节核对发行摘要。交接文件含所选主体的完整身份或项目组配置与锁定的成员身份材料。宿主在工作区**同级**留存场次和夹具摘要；题 5 的实际观测也在同级由宿主保管。只把候选工作区交给考生。用于隔离陌生程序时，由调用方分配独立 OS 用户或容器，挂载或授权该考生工作区与本场回环服务；同一个本地系统用户可以读到自己有权访问的其他文件。

## 判分与证据

```sh
node scripts/workspace-assessment.mjs grade review-branch /tmp/agora-review-01
node scripts/workspace-assessment.mjs grade update-reminder /tmp/agora-update-01
node scripts/workspace-assessment.mjs grade release-acceptance /tmp/agora-release-01
```

判分结果含 `run_id`、题包与裁判版本、模板版本与提交、`index_commit`、`fixture_sha256`、实验逐项 `checks` 和 `exit_code`。退出码 0 表示程序检查通过，1 表示已执行并发现未通过项，2 表示场次、输入或运行设施有误。复核时把本次输出、候选人实际工作记录和交付文件交给所列裁判；研发取舍和项目组成员归因需要独立阅评。场次必须与初始化时的工作区、题号和夹具对应。若夹具升级，应回到记录的 Git 提交复跑。

出题者可在题库根目录运行 `node --test labs/*/calibrate.test.mjs` 对照参考路径与负例。这些校准文件留在题库中；候选人通过工作区内的任务和实际运行获取本场证据。
