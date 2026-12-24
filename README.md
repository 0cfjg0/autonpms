# autonpms

首次使用请看 [AutoNPMS 安装与使用手册](plugins/autonpms/USER_GUIDE.md)，包含客户端安装、首次配置、扫码登录、巡检、建单和验收示例。

autonpms 是供 Codex 和 Claude Code 使用的本地缺陷巡检插件，包含 MCP 服务与共用 Skill。Playwright 复用 NPMS 浏览器登录态，宿主 Agent 使用自身的模型和认证配置分析缺陷、生成修复与验收文档。

## 使用场景

autonpms 适合需要同时维护多个代码仓库、在 NPMS 接收缺陷并通过 AutoWonder 跟进修复的研发人员。

- **日常巡检**：上班后查看指派给自己的未解决缺陷，或开启本机后台扫描。
- **整理缺陷**：从原始反馈提取业务场景、复现步骤和预期结果，交由 AutoWonder 排查和修复。
- **跟踪交付**：在本机管理面板查看哪些缺陷待确认建单、哪些正在交付、哪些验收失败或等待合入。

## 处理流程

1. **发现缺陷**。插件复用 NPMS 登录态，按配置筛选缺陷，用缺陷编号更新本地记录。
2. **描述问题**。当前会话根据 NPMS 记录整理缺陷，缺失信息标为待确认。根因和实现方案由 AutoWonder 判断。
3. **确认建单**。经授权发送钉钉提醒。通知成功后，开发人员在会话或面板中审核修复范围，决定是否建单。
4. **分配修复**。批准后，在交互会话中继续建单。插件通过 AutoWonder 创建工单、上传需求文档并分配数字员工，后续巡检跟踪交付进度。
5. **自动验收**。工单交付状态为 `DONE` 后，插件在临时目录检出开发分支，执行本机授权的测试命令并生成报告。失败时可查看输出，修复后复验。
6. **钉钉审批合入**。MR 发起后自动通知。单聊回复 `合并 12 15`、`合并 42!12` 或 `全部合并`。下次巡检复核提交并合入，全部仓库合入后将原 NPMS 缺陷改为已解决。

例如，在课程列表页从上学期切换到本学期，列表仍显示上学期的课程。预期列表只显示本学期的课程。

后台调度由本机管理服务运行，关闭交互会话后仍可工作。建单和合入分别需要真人审批，所有目标仓库合入后自动回写 NPMS。

## 独立安装

需要 Node.js 20 或更高版本、npm 和仓库访问权限。首次启动需要访问 npm 依赖源，首次扫码或巡检需要下载 Playwright Chromium。使用 AutoWonder 交付功能还需在客户端单独配置 AutoWonder MCP。

### Claude Code

在会话中执行以下命令，完成后重新加载插件，输入 `/autonpms:autonpms`。

```text
/plugin marketplace add 0cfjg0/autonpms
/plugin install autonpms@autonpms
```

### Codex

在终端执行以下命令，然后开启新会话，输入 `$autonpms`。

```powershell
codex plugin marketplace add 0cfjg0/autonpms
codex plugin add autonpms@autonpms
```

### 自动初始化

- 启动器从已安装的插件复制运行文件，按文件内容和 Node 平台缓存依赖。首次启动如遇客户端超时，等待下载完成后重连 MCP。
- 默认数据目录为 `~/.autonpms`。可通过 `AUTONPMS_HOME` 指定。原有 `~/.autonpms/project-root.txt` 指向有效目录时沿用原数据。两个客户端使用同一目录即可共享配置和登录态。
- 配置位于数据目录的 `.npms/settings.json`，浏览器目录为 `.npms/browser-profile`，依赖缓存为 `.npms/runtime`。升级插件后重新加载客户端。已有常驻管理服务需要重新启动才能加载新版本。
- 首次配置完成后让插件调用 `open_npms_login`，或在管理面板点击扫码登录。以下 npm 命令仅适用于源码开发环境。

### 开发与打包

开发者在项目根目录执行 `npm ci`。修改源码后运行 `npm run plugin:build` 同步插件内的 runtime，运行 `npm run plugin:check` 检查一致性，运行 `node scripts/check-install.mjs` 验证独立安装。提交发布时需包含 runtime 和两个市场清单。测试本地市场时将安装命令中的仓库名替换为项目根目录的绝对路径。

## 首次配置

插件首次使用时通过 `get_setup_status` 检查配置。Agent 收集目标工作空间、数字员工、巡检参数、缺陷筛选条件和钉钉通知凭证，并调用 `configure_autonpms` 保存。

配置保存在项目 `.npms/settings.json`，已被 `.gitignore` 忽略。状态查询只返回凭证是否已配置，不返回密钥。

## 工作空间仓库与本地验收

宿主会话通过 AutoWonder 的 `list_repos` 获取目标工作空间仓库，按 ID 选择仓库，目标分支取 defaultBranch。建单前重新查询，仓库名称、分支或工作空间变化时需重新确认。旧版仅有本地路径的待审批记录需重新整理。NPMS_REPOSITORIES 仅用于本地验收，可用 repoId 指定工作空间仓库 ID。

在管理面板展开“扫描规则”，保存后下轮扫描生效。项目优先读取所属项目，缺失时使用所属产品。关键词按包含匹配，多个词用中英文逗号分隔，同组命中任一即可，排除优先。项目、标题、时间以及原有的编号、优先级、类型、创建人、指派人和状态需同时满足。留空不限。

例如，只处理最近 7 天创建的教务项目缺陷，标题包含“实验排课”或“选课”，排除已标记“重复”的标题。

```json
{
  "projectKeywords": ["教务"],
  "excludeProjectKeywords": [],
  "titleKeywords": ["实验排课", "选课"],
  "excludeTitleKeywords": ["重复"],
  "timeField": "createdAt",
  "recentDays": 7
}
```

时间字段支持创建时间 `createdAt`（默认）、指派时间 `assignedAt` 和最后修改时间 `updatedAt`。最近 N 天按北京时间计算，包含今天。可用 YYYY-MM-DD 格式的 `startDate` 和 `endDate` 限定日期，含首尾两天，同时设置时取交集。设置日期条件后，缺少所选时间的记录会跳过。MCP 工具 `set_bug_filters` 替换整个规则对象，修改前需读取 `get_setup_status` 保留其他字段。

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

也可在管理面板点击“扫码登录”。请在 5 分钟内完成认证。服务会自动关闭扫码窗口并在后台复核登录状态。巡检和回写默认无界面运行，登录失效时不会主动弹窗。退出管理服务或服务端凭证到期后可能需要重新认证。需要观察浏览器调试时才设置 `NPMS_HEADLESS=false`。

登录失效提醒默认关闭。在 .env 设置 `NPMS_LOGIN_REMINDER=true` 可使用已配置的钉钉机器人提醒，同一进程内连续失效仅成功发送一次。修改插件代码后，当前 Claude Code 会话需通过 `/mcp` 重连 autonpms 或重启客户端以加载新的 MCP 代码。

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

## 按需唤醒模型

定时巡检启动模型后，至少间隔 15 分钟，且下一轮仅本地扫描。新钉钉消息不受此限制，已生成的回复由后台直接重发。跨 MCP 连接继续巡检时传入原 `runId`；后台执行器退出后释放未完成轮次，手动巡检空闲 15 分钟回收，单轮上限 1 小时。

在面板选择“后台调度”中的 Claude Code 或 Codex，点击“应用”。默认关闭，也可配置 `AUTONPMS_AGENT=claude`、`codex` 或 `off`。所选 CLI 需已登录并安装插件、配置 MCP 和非交互权限。

默认每 5 分钟本地采集一次，空闲时不启动模型。有待分析、待通知、钉钉批准待建单或在途工单时才启动单轮巡检。启用 `DINGTALK_REPLIES=true` 后，授权单聊通过 Stream 推送，入队即唤醒消息处理。详见[钉钉回复审批](plugins/autonpms/USER_GUIDE.md#钉钉回复审批)。

升级时取消已有 AutoNPMS `/loop`、Cron 和外部重复任务，更新插件并重启管理服务。手动单次巡检仍可用 `/autonpms:autonpms tick` 或 `$autonpms tick`，单次处理消息将 `tick` 换成 `inbox`。

## 本机管理面板

`npm run daemon -- panel` 启动[控制台](http://127.0.0.1:17321)。也可通过 open_dashboard 启动。status、logs 和 shutdown 分别用于查询、日志和退出，install / uninstall 仅管理 Windows 登录时启动面板。旧 start 命令兼容为启动面板。

面板显示后台调度、当前轮次及历史结果，保存扫描间隔后自动重新计时。begin_inspection 和 finish_inspection 登记每轮。服务每 15 秒更新心跳，巡检时 MCP 每 30 秒上报会话心跳，最长维持一小时，超过两分钟无心跳记为失联。仅信任本机用户，不要代理到公网。

点击缺陷标题可查看分析和审批建单，批准后在交互会话中要求插件通过 get_approved_workitem 继续处理。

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
| `get_bug` | 获取缺陷详情、目标工作空间和本地验收配置 |
| `save_analysis` | 保存问题现象、复现步骤和预期结果，验证命令仅供本地验收 |
| `notify_analysis` | 发送钉钉建单确认提示 |
| `confirm_workitem_creation` | 记录真人建单确认并生成 AutoWonder 请求 |
| `record_workitem_created` | 回写 AutoWonder 工单编号 |
| `prepare_delivery` | 根据真实工单号生成已审批的开工、验收和 QA 文档 |
| `record_pull_request` | [验收后通过代码平台 MCP 发起评审](plugins/autonpms/USER_GUIDE.md#巡检发起合并请求)，保存请求编号和链接 |
| `record_workitem_status` | 识别异常，返回本轮补传或原轮次重试动作，无法恢复时钉钉提醒 |
| `run_validation` / `save_validation` | 传入 id 执行验收或复验，结果由执行器判定 |
| `notify_validation` | 发送待确认合入提示 |

缺陷分析保存到 `artifacts/npms/analysis/<缺陷编号>.md`。状态依次为 `pending-analysis`、`pending-notification`、`awaiting-create-approval`、`create-approved`、`workitem-created`、`workitem-in-progress`、`pending-validation` 和 `pending-merge-approval`，拒绝建单、交付取消或验收失败时分别为 `create-rejected`、`workitem-canceled` 和 `validation-failed`。多个缺陷可以同时等待人工确认。巡检或状态更新异常退出后，如果 `state.lock` 仍然存在，在确认其中记录的进程已退出后可以移除该文件。

`confirm_workitem_creation` 只有在钉钉通知返回 `sent=true` 且状态为 `awaiting-create-approval` 时才允许通过。通知发送失败时禁止创建工单，必须保留待重试状态。返回的工单请求应交给 AutoWonder MCP 执行。创建工单时先调用 `prepare_delivery`，更新工单正文并上传需求、原图和三份交付文档，复核后分配数字员工，最后调用 `record_workitem_created`。

开发分支遵循数字员工在线流程，例如 `fix/aw-{workitemId}-{slug}`，建单后使用实际 AutoWonder 工单号。旧工单验收沿用原分支。起点、基线提交、验收范围或 QA 条件缺失时，保存为 `pending-plan`，补齐后再审批。

每轮巡检由当前宿主会话优先检查已关联工单，按已审批计划补传缺失文件，并对允许重试的正式失败执行自动重试一次。详见[工单异常处理](plugins/autonpms/USER_GUIDE.md#工单异常处理)。

## 自动验收

当前会话调用 `finish_inspection` 时会执行本地状态为 DONE 且处于 pending-validation 的工单验收，即使本轮采集失败也会执行。返回的 validations 包含每条缺陷的结果和报告路径。重复上报相同交付不会重复验收。失败后可向 `run_validation` 传入缺陷 id 复验，或在重新交付后自动验收。save_validation 保留为执行入口，旧客户端传入的判定不再生效。

本机配置 `.npms/validation.json` 示例（path 必须与候选仓库一致）：

```json
[
  {
    "path": "D:/example/web",
    "prepare": ["npm", "ci", "--ignore-scripts"],
    "commands": { "npm test": ["npm", "test"] }
  }
]
```

命令数组依次填写可执行文件及参数。Windows 请使用 node.exe 和 npm-cli.js 的绝对路径，或为 Maven 配置固定的 cmd.exe /d /c mvn.cmd test 参数。可选 prepare 先执行。只对可信仓库启用，测试和构建会以当前用户身份运行仓库代码，临时目录不提供安全沙箱。

优先克隆 origin 的开发分支，没有 origin 时克隆本地分支。每条命令限时 10 分钟，任一失败即停止。每个仓库都要有匹配项，所有 testCommands 都须命中配置。通过仅代表配置的检查成功，未覆盖的业务标准需在合入前人工核对。结果见 artifacts/npms/analysis/<编号>-validation.md。下轮 Agent 负责待合入通知。
