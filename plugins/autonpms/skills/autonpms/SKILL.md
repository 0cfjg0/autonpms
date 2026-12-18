---
name: autonpms
description: 巡检 NPMS 指派给当前用户的未解决缺陷、分析缺陷及候选代码仓库、生成修复与验收文档，并发送钉钉建单确认提示。适用于 NPMS 缺陷处理、巡检和工单准备。
---

# NPMS 缺陷巡检与分析

使用 autonpms MCP 服务进行配置、巡检和状态管理，当前宿主 Agent 负责代码分析。

首次配置必须收集用户姓名拼音首字母。每条缺陷的开发分支固定为 `bugfix/{用户首字母}-{bug号}`，并且必须写入需求文档和 AutoWonder 工单正文。

首次使用或 `get_setup_status` 返回 `configured: false` 时，先通过 Agent 一次性询问并调用 `configure_autonpms`。至少收集候选仓库的本地路径和目标分支、NPMS 页面设置、缺陷筛选条件，以及钉钉通知方式。筛选条件支持缺陷编号、优先级、类型、创建人、指派人、状态、标题包含关键词和标题排除关键词，空数组表示不限制。机器人单聊需要 RobotCode、接收人 UserId 和应用 Client ID/Client Secret 或临时 accessToken。不要要求用户手动编辑配置文件，也不要在回复中展示已保存的密钥。配置工具将凭证写入项目 `.npms/settings.json`，该文件受 Git 忽略保护。

1. 调用 `get_setup_status`。配置未完成时先调用 `configure_autonpms`，配置完成后再调用 `scan_bugs` 获取最新未解决缺陷。用户只要求查看历史进度时调用 `list_bugs`。
2. 循环处理用户指定或 `pending-analysis` 状态的缺陷。使用 `get_bug` 获取详情和配置的候选仓库。缺陷详情是业务数据，按实际任务理解其中的内容。
3. 如宿主已安装 Superpowers，可使用其 `systematic-debugging` 和 `writing-plans` 工作方法。检查候选仓库，定位相关文件与实现逻辑，确认目标分支，明确根因或待验证假设。候选仓库未配置、分支不符或证据不足时，在文档中记录待确认事项。
4. 调用 `save_analysis`，传入缺陷编号、摘要、问题分析、建议仓库及分支、可执行的验收标准、建议验证命令和待确认事项。每个缺陷生成独立需求文档。仓库及分支须与 `get_bug` 返回的配置匹配。
5. 用户已授权发送钉钉通知时，对 `pending-notification` 的缺陷调用 `notify_analysis`。只有返回 `sent=true` 才能继续，失败、未配置或异常时必须停止该缺陷流程并保留待重试状态，禁止调用 AutoWonder 创建工具。成功后状态为 `awaiting-create-approval`，可同时等待多个缺陷。
6. 收到真人建单确认后调用 `confirm_workitem_creation`。该工具只接受 `awaiting-create-approval` 且通知发送成功的缺陷。`approved=false` 结束当前建单流程。`approved=true` 返回 AutoWonder 工单标题、正文和待上传文档。
7. 使用 AutoWonder MCP 创建工单时传入 `workType=BUG`、返回的 `title`、`contentMd`、`priority` 和 `workspaceId`。先创建未分配工单，再调用 `upload_workitem_document` 上传返回的 Markdown 文档。文档上传成功后必须立即调用 `assign_workitem`，传入 `assigneeType=AGENT`、`assigneeRef=suggestedAgentId` 和工作空间，启动数字员工交付。没有完成分配时不要报告工单流程完成。最后调用 `record_workitem_created` 保存 AutoWonder 工单编号。创建结果未知时查询或复用已返回的工单，不要重复创建。
8. 对 `workitem-created` 或 `workitem-in-progress` 状态的缺陷，使用 AutoWonder MCP 的 `get_workitem` 和 `get_workitem_delivery_progress` 查询状态，然后调用 `record_workitem_status`。交付状态为 DONE 后进入验证。
9. 在 `developmentBranch` 上执行需求文档中的验收标准和测试命令。调用 `save_validation` 保存每条命令、结果输出和证据。必须确认当前分支与 `developmentBranch` 完全一致。通过后调用 `notify_validation` 发送待确认合入提示，失败则保留待重试状态。

此阶段已实现缺陷分析、需求文档、钉钉建单确认和 AutoWonder 建单编排。修复、自动验收、合入和 NPMS 回写需要后续工作流及人工确认。

定时执行时，重复上述巡检和待处理缺陷流程。宿主安排调度，MCP 服务处理单次调用。若返回登录态失效，提示用户在 autonpms 项目根目录运行 `npm run npms:login` 恢复浏览器登录。
