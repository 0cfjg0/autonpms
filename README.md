# autonpms

autonpms 是供 Codex 和 Claude Code 使用的本地缺陷巡检插件，包含 MCP 服务与共用 Skill。Playwright 复用 NPMS 浏览器登录态，宿主 Agent 使用自身的模型和认证配置分析缺陷、生成修复与验收文档。

## 运行环境

- Node.js 20 或更高版本
- npm
- 首次运行需要安装 Playwright 浏览器

## 安装

```powershell
npm ci
npx playwright install chromium
Copy-Item .env.example .env
```

## 安装插件

在项目根目录运行以下 PowerShell 命令，登记本地插件的运行目录，使安装到客户端缓存的插件仍然共享项目的 `.env`、浏览器登录态和巡检状态。

```powershell
$runtimeDir = Join-Path $env:USERPROFILE '.autonpms'
New-Item -ItemType Directory -Path $runtimeDir -Force | Out-Null
Set-Content -LiteralPath (Join-Path $runtimeDir 'project-root.txt') -Value (Get-Location).Path -Encoding utf8
```

也可以通过环境变量 `AUTONPMS_HOME` 指定项目根目录。

### Codex

```powershell
codex plugin marketplace add .
codex plugin add autonpms@autonpms
```

开启新会话后，调用 `$autonpms` 或说明需要巡检 NPMS 缺陷。若客户端版本仅支持 MCP，可使用 `codex mcp add autonpms -- node <项目绝对路径>/src/mcp-server.js` 注册服务。

### Claude Code

```powershell
claude plugin marketplace add .
claude plugin install autonpms@autonpms
```

开启新会话后，输入 `/autonpms:autonpms`，或者描述 NPMS 缺陷分析任务。已经启用 Superpowers 时可结合其分析工作方法。

## 首次配置

插件首次使用时会通过 Agent 工具 `get_setup_status` 检查配置。配置不完整时，Agent 会一次性收集候选仓库、目标分支、巡检参数、缺陷筛选条件和钉钉通知凭证，并调用 `configure_autonpms` 保存。用户不需要手动编辑配置文件。

配置保存在项目 `.npms/settings.json`，已被 `.gitignore` 忽略。状态查询只返回凭证是否已配置，不返回密钥。

## 配置候选仓库

Agent 会收集候选仓库的本地路径和目标分支，在这些仓库中定位相关代码，并在确认文档中列出建议范围。`.env` 仍支持已有部署的环境变量覆盖。

缺陷筛选条件也由 Agent 配置，支持 `ids`、`priorities`、`types`、`creators`、`assignees`、`statuses`、`titleKeywords` 和 `excludeTitleKeywords`。数组为空时不限制对应字段，例如 `titleKeywords: ["实验排课"]` 只处理标题包含该关键词的缺陷。

```dotenv
NPMS_REPOSITORIES='[{"path":"<repository-path>","branch":"<target-branch>"}]'
NPMS_LIMIT=0
NPMS_POLL_INTERVAL_MS=300000
```

`NPMS_LIMIT=0` 表示采集所有页面，否则表示最多读取的缺陷条数。

## 首次登录

```powershell
npm run npms:login
```

命令会打开可视化浏览器。NPMS 当前会跳转到钉钉统一身份认证页面，完成钉钉扫码或组织要求的认证后回到终端按回车，登录态会保存到 `.npms/browser-profile`。

## 只读检查

```powershell
npm run npms:check
```

检查会读取 `assignedTo` 页面的缺陷列表，并打开最多 5 条详情。诊断截图保存到 `artifacts/npms/`。该命令仅用于诊断。

也可以使用快照命令保存结构化缺陷结果：

```powershell
npm run npms:snapshot
```

快照会读取各页详情，筛选未解决缺陷，将结果写入 `artifacts/npms/last-check.json`，并以缺陷编号维护 `artifacts/npms/bug-state.json`。重复巡检会更新最近发现时间。

`npm run npms:watch` 每隔 `NPMS_POLL_INTERVAL_MS` 毫秒采集一次，适合后台更新本地缺陷快照。完整的模型分析和钉钉通知由宿主 Agent 调度 Skill 执行。

## 自动巡检和分析

完成首次配置并确认 Claude Code 已登录后，可以运行自动驾驶模式。

```powershell
npm run npms:autopilot
```

该进程会按 `NPMS_POLL_INTERVAL_MS` 定时唤起一次 Claude Code。Claude Code 会调用 autonpms MCP 完成巡检、缺陷分析、需求文档生成和钉钉建单提示。每次结果写入 `artifacts/npms/autopilot-last-run.json`。需要后台运行时可使用 Windows 任务计划程序或服务管理器启动该命令。

自动驾驶模式不会自动确认建单，也不会修改代码、提交 Git 或合入分支。收到钉钉确认后，在 Claude Code 会话中继续执行 AutoWonder 建单流程。

配置钉钉机器人后，快照命令可以通知尚未发送过发现通知的缺陷，插件则发送分析完成后的建单确认提示。

### 企业机器人单聊通知

在钉钉开发者后台创建企业内部应用机器人，开通机器人主动发送单聊消息所需的接口权限，并确认机器人及接收人在应用可用范围内。在 `.env` 中填入以下配置。

```dotenv
DINGTALK_ROBOT_CODE=机器人RobotCode
DINGTALK_USER_IDS=接收人UserId
DINGTALK_APP_KEY=应用ClientID
DINGTALK_APP_SECRET=应用ClientSecret
DINGTALK_TIMEOUT_MS=10000
```

多个接收人以逗号分隔。应用凭证用于自动获取并刷新 accessToken。已有临时 accessToken 时也可配置 `DINGTALK_ACCESS_TOKEN`。填写 RobotCode 后优先使用企业机器人单聊方式。

运行以下命令发送一条独立测试通知，无需登录 NPMS。

```powershell
npm run dingtalk:test
```

### Webhook 群机器人通知

```dotenv
DINGTALK_WEBHOOK=https://oapi.dingtalk.com/robot/send?access_token=你的token
DINGTALK_SECRET=SECxxxxxxxx
DINGTALK_TIMEOUT_MS=10000
DINGTALK_AT_MOBILES=13800000000,13900000000
```

`DINGTALK_SECRET` 用于机器人加签，未启用加签时留空。`DINGTALK_TIMEOUT_MS` 控制通知请求超时时间，设置为 `0` 可关闭超时。成功发送后记录通知时间，失败时保留待重试状态。旧版状态文件缺少通知成功记录，因此升级后的首次快照可能重新通知仍未解决的历史缺陷。

## MCP 工具和处理状态

| 工具 | 用途 |
| --- | --- |
| `scan_bugs` | 分页采集并保存未解决缺陷 |
| `list_bugs` | 查询本地缺陷及分析状态 |
| `get_bug` | 获取缺陷详情和候选仓库 |
| `save_analysis` | 保存问题分析、验收标准和验证命令 |
| `notify_analysis` | 发送钉钉建单确认提示 |
| `confirm_workitem_creation` | 记录真人建单确认并生成 AutoWonder 请求 |
| `record_workitem_created` | 回写 AutoWonder 工单编号 |
| `record_workitem_status` | 保存 AutoWonder 交付状态 |
| `save_validation` | 保存开发分支验收结果 |
| `notify_validation` | 发送待确认合入提示 |

缺陷分析保存到 `artifacts/npms/analysis/<缺陷编号>.md`。状态依次为 `pending-analysis`、`pending-notification`、`awaiting-create-approval`、`create-approved`、`workitem-created`、`workitem-in-progress`、`pending-validation` 和 `pending-merge-approval`，拒绝建单、交付取消或验收失败时分别为 `create-rejected`、`workitem-canceled` 和 `validation-failed`。多个缺陷可以同时等待人工确认。巡检或状态更新异常退出后，如果 `state.lock` 仍然存在，在确认其中记录的进程已退出后可以移除该文件。

`confirm_workitem_creation` 只有在钉钉通知返回 `sent=true` 且状态为 `awaiting-create-approval` 时才允许通过。通知发送失败时禁止创建工单，必须保留待重试状态。返回的工单请求应交给 AutoWonder MCP 执行。创建工单时先上传需求文档，再分配数字员工，最后调用 `record_workitem_created`。自动验收、Git 合入及 NPMS 回写仍待接入。

每条缺陷都必须使用开发分支 `bugfix/{用户姓名拼音首字母}-{bug号}`，姓名首字母统一使用小写。该分支名会自动写入需求文档和 AutoWonder 工单正文。AutoWonder 工单上传文档后必须分配配置的数字员工，分配成功才算启动交付。
