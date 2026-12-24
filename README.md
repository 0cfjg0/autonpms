# autonpms

首次使用请看 [AutoNPMS 安装与使用手册](plugins/autonpms/USER_GUIDE.md)，包含客户端安装、首次配置、扫码登录、巡检、建单和验收示例。

autonpms 是供 Codex 和 Claude Code 使用的本地缺陷巡检插件，包含 MCP 服务与共用 Skill。Playwright 复用 NPMS 浏览器登录态，宿主会话整理缺陷并生成交付材料，AutoWonder 数字员工按工单实施修复。需要本地接手时，由宿主会话按交付记录执行本地修复或验收。

## 使用场景

autonpms 适合需要同时维护多个代码仓库、在 NPMS 接收缺陷并通过 AutoWonder 跟进修复的研发人员。

- **日常巡检**：上班后查看指派给自己的未解决缺陷，或开启本机后台扫描。
- **整理缺陷**：从原始反馈提取业务场景、复现步骤和预期结果，交由 AutoWonder 排查和修复。
- **跟踪交付**：在本机管理面板查看哪些缺陷待确认建单、哪些正在交付、哪些验收失败或等待合入。

## 处理流程

1. **发现缺陷**。插件复用 NPMS 登录态，按配置筛选缺陷，用缺陷编号更新本地记录。
2. **描述问题**。当前会话根据 NPMS 记录整理缺陷，缺失信息标为待确认。根因和实现方案由 AutoWonder 判断。
3. **确认建单**。补齐开工计划后，经授权发送钉钉提醒。通知成功后，开发人员可以在会话、面板或已启用审批的钉钉单聊确认。
4. **分配修复**。面板批准后，在交互会话中继续建单。钉钉批准后，由消息处理触发巡检，扫描成功后领取待建单请求。建单时先创建未分配工单，核对所需文档和附件已上传后再分配数字员工。
5. **自动验收**。交付状态为 `DONE` 或本地接手后已提交交付时，插件在临时目录检出交付分支，执行本机配置的检查并生成报告。失败时可修复后复验。
6. **发起评审并合入**。宿主会话通过代码平台 MCP 创建或复用与验收提交一致的 MR，插件记录 MR 并发钉钉通知。接收人可单聊回复 `合并 12 15`、`合并 42!12` 或 `全部合并`。巡检复核批准的提交后执行合入。
7. **回写并关闭**。所有目标仓库的合入均确认后，巡检核对工时和缺陷原因，回写 NPMS。确认 NPMS 已解决且工单链接有效后，按 AutoWonder 状态模板关闭工单。失败项保留待办供后续巡检复查。

## 独立安装

需要 Node.js 20 或更高版本、npm、Git 和仓库访问权限。首次启动需要访问 npm 依赖源，首次扫码或巡检需要下载 Playwright Chromium。使用工单交付功能需要在客户端配置 AutoWonder MCP，发起和合入 MR 还需要相应代码平台的 MCP。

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
- README 中的 npm 命令在源码仓库根目录执行。通过客户端独立安装时，可以直接调用文中对应的 MCP 工具。

### 开发与打包

开发者在项目根目录执行 `npm ci`。修改源码后运行 `npm run plugin:build` 同步插件内的 runtime，运行 `npm run plugin:check` 检查一致性，运行 `node scripts/check-install.mjs` 验证独立安装。提交发布时需包含 runtime 和两个市场清单。测试本地市场时将安装命令中的仓库名替换为项目根目录的绝对路径。

## 首次配置

通过 `get_setup_status` 查看缺失项，用 `configure_autonpms` 保存配置。完整建单流程需要 NPMS 地址、姓名拼音首字母、AutoWonder 工作空间及数字员工 ID、钉钉企业机器人的 RobotCode 与接收人，以及应用凭证或临时 accessToken。保存后再次调用 `get_setup_status` 确认 `configured`。该值检查配置是否齐全，外部权限在实际调用时验证。凭证在状态中仅显示是否已配置。

配置写入数据目录下的 `.npms/settings.json`。从源码执行时，未设置 `AUTONPMS_HOME` 则使用仓库根目录。配置优先级从高到低为进程环境变量、`.npms/settings.json`、数据目录的 `.env`、内置默认值。

Git 作者可通过 `configure_autonpms` 的 `author` 字段或 `AUTOWONDER_AUTHOR` 设置，格式为 `姓名 <邮箱>`。新分析会记录生效值，验收会核对每个交付分支 HEAD 的 Git Author。详见[使用手册中的 Git 作者配置](plugins/autonpms/USER_GUIDE.md#git-作者)。

## 工作空间仓库与本地验收

宿主会话通过 AutoWonder 的 `list_repos` 获取目标工作空间仓库，按 ID 选择仓库，目标分支取 `defaultBranch`。建单前重新查询，仓库名称、分支或工作空间变化时需重新确认。旧版仅有本地路径的待审批记录需重新整理。

`NPMS_REPOSITORIES` 配置本地验收及代码平台映射。每个工作空间仓库需要唯一匹配的本地目录，优先填写 `repoId`，省略时按本地目录名匹配工作空间仓库名。验收使用本地仓库的 `origin` 识别远端，`cnb.cool` 默认使用 `cnb` MCP。可用 `gitMcp` 指定平台服务名，设为 `false` 关闭该仓库的自动评审。

```dotenv
NPMS_REPOSITORIES='[{"path":"D:/example/web","branch":"main","repoId":42}]'
```

## 扫描规则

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
NPMS_LIMIT=0
NPMS_POLL_INTERVAL_MS=300000
```

`NPMS_LIMIT=0` 表示采集所有页面。正整数限制筛选前最多读取的缺陷条数。

## 首次登录

```powershell
npm run npms:login
```

也可调用 `open_npms_login` 或在管理面板点击“扫码登录”。请在 5 分钟内完成认证。默认无界面模式下，扫码成功后服务关闭扫码窗口并在后台复核登录状态。巡检和回写默认无界面运行，登录失效后通过同一入口重新扫码。需要观察浏览器调试时可设置 `NPMS_HEADLESS=false`。

登录失效提醒默认关闭。在 .env 设置 `NPMS_LOGIN_REMINDER=true` 可使用已配置的钉钉机器人提醒，同一进程内连续失效仅成功发送一次。修改插件代码后，当前 Claude Code 会话需通过 `/mcp` 重连 autonpms 或重启客户端以加载新的 MCP 代码。

NPMS 登录失效时，新缺陷采集、本轮建单和 NPMS 回写待扫码后恢复。已关联工单的巡检、恢复、验收、MR 处理以及已满足条件的工单关闭继续执行。

Codex、Claude Code 和源码命令可共用同一个 `AUTONPMS_HOME` 及浏览器配置目录。关闭客户端后，常驻管理服务仍可复用已登录的 Chromium。退出管理服务或浏览器时，临时会话 Cookie 可能随浏览器关闭而清除。服务端会话到期后需要重新扫码。

## 只读检查

```powershell
npm run npms:check
```

检查会读取 `assignedTo` 页面的缺陷列表，并打开最多 5 条详情。诊断截图保存到 `artifacts/npms/`。该命令仅用于诊断。

## 快照与持续采集

使用快照命令保存结构化缺陷结果。配置钉钉通知后，该命令也会尝试向接收人发送尚未通知的缺陷发现提醒。

```powershell
npm run npms:snapshot
```

快照会读取各页详情，筛选未解决缺陷，将结果写入 `artifacts/npms/last-check.json`，并以缺陷编号维护 `artifacts/npms/bug-state.json`。重复巡检会更新最近发现时间。

只需更新本地快照和状态时，可调用 `scan_bugs`。源码命令 `npm run npms:watch` 会持续调用同一采集流程，每次结束后等待 `NPMS_POLL_INTERVAL_MS` 毫秒。完整的分析、建单确认和交付跟踪由宿主会话执行。

## 按需唤醒模型

后台调度默认关闭。在面板选择 Claude Code 或 Codex 并点击“应用”，也可将 `AUTONPMS_AGENT` 设为 `claude`、`codex` 或 `off`。所选 CLI 需可从 PATH 启动，已登录并安装插件，且具备所需 MCP 的非交互权限。管理服务持续运行时，关闭交互会话后仍可调度。

### 自动循环巡检命令

通过客户端安装插件后，在任一会话中输入“调用 AutoNPMS 的 `open_dashboard`，返回管理面板地址”。打开面板，把“后台调度”设为要执行巡检的 **Codex** 或 **Claude Code**，点击“应用”。

使用源码时，在仓库根目录执行下面对应的一组 PowerShell 命令。首条命令停止已运行的管理服务，使新进程读取本次指定的执行器。若服务正忙，等当前任务结束后重新执行。使用独立安装的数据时，先让终端的 `AUTONPMS_HOME` 指向同一数据目录。

**Codex**

```powershell
npm run daemon -- shutdown
$env:AUTONPMS_AGENT = 'codex'
npm run daemon -- panel
```

**Claude Code**

```powershell
npm run daemon -- shutdown
$env:AUTONPMS_AGENT = 'claude'
npm run daemon -- panel
```

在面板查看执行器和最近日志，或在源码目录运行 `npm run daemon -- status` 和 `npm run daemon -- logs`。通过环境变量指定执行器时，面板会锁定该选项。要改为由面板保存设置，先停止服务，在 PowerShell 中执行 `Remove-Item Env:AUTONPMS_AGENT -ErrorAction SilentlyContinue`，再启动服务并在面板应用所选执行器。停止循环时，面板配置可选“关闭”，环境变量配置可将值改为 `off` 后重启服务。

### 调度行为

启用后先处理钉钉积压，再执行本地扫描。默认一轮结束后等待 5 分钟再扫描。有待分析、待通知、钉钉批准待建单或需继续跟进的工单时，定时任务才启动模型。两次定时唤醒至少间隔 15 分钟，唤醒后的下一次定时扫描仅采集。

开启钉钉 Stream 回复后，授权接收人的新单聊消息入队即触发调度，当前任务结束后优先处理消息。后台可直接重发已保存的回复。关闭后台调度时仍可接收并回执，通过 `inbox` 手动处理队列。详见[钉钉回复审批](plugins/autonpms/USER_GUIDE.md#钉钉回复审批)。

升级时取消已有 AutoNPMS `/loop`、Cron 和外部重复任务，更新插件并重启管理服务。手动单次巡检在 Codex 中输入 `$autonpms tick`，在 Claude Code 中输入 `/autonpms:autonpms tick`。单次处理消息将 `tick` 换成 `inbox`。

## 本机管理面板

`npm run daemon -- panel` 或 `open_dashboard` 启动管理服务并返回面板地址。源码命令可将 `panel` 换成 `status`、`logs` 或 `shutdown` 以查询状态、查看日志或停止服务，也可用 `install` 和 `uninstall` 管理 Windows 登录自启。旧命令 `start` 等同于 `panel`。默认面板地址为 [127.0.0.1:17321](http://127.0.0.1:17321)。

面板显示后台调度、当前轮次和最近日志。保存扫描间隔后重新计时。使用 `begin_inspection` 返回的同一个 `runId` 执行本轮扫描、工单异常处理、建单领取和 `finish_inspection`，跨 MCP 连接继续时也传入原编号。管理服务每 15 秒检查巡检状态，手动巡检空闲超过 15 分钟或任一轮超过 1 小时会被回收。后台执行器退出时会释放该执行器尚未结束的轮次。面板仅供本机使用。

点击缺陷标题可查看分析并审批建单。面板批准后，在交互会话中指定缺陷编号，通过 `get_approved_workitem` 继续处理。

### 企业机器人单聊通知

在钉钉开发者后台创建企业内部应用机器人，开通机器人主动发送单聊消息所需的接口权限，并确认机器人及接收人在应用可用范围内。在 `.env` 中填入以下配置。

```dotenv
DINGTALK_ROBOT_CODE=机器人RobotCode
DINGTALK_USER_IDS=接收人UserId
DINGTALK_APP_KEY=应用ClientID
DINGTALK_APP_SECRET=应用ClientSecret
DINGTALK_TIMEOUT_MS=10000
```

多个接收人以逗号分隔。应用凭证用于自动获取并刷新 accessToken。仅发送通知时也可配置临时 `DINGTALK_ACCESS_TOKEN`。接收单聊审批需要发布钉钉 Stream 配置、填写应用 Client ID、Client Secret 和 RobotCode，并通过 `configure_autonpms` 设置 `dingTalkReplies=true` 或配置 `DINGTALK_REPLIES=true`。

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

`DINGTALK_SECRET` 用于机器人加签，未启用加签时留空。`DINGTALK_TIMEOUT_MS` 控制通知请求超时，设为 `0` 时关闭超时。群 Webhook 用于发出通知，首次配置检查和单聊回复审批需要企业机器人。通知成功后记录发送时间，失败时保留待重试状态。

## MCP 工具和处理状态

| 工具 | 用途 |
| --- | --- |
| `scan_bugs` | 分页采集并保存未解决缺陷 |
| `list_bugs` | 查询本地缺陷及分析状态 |
| `get_bug` | 获取缺陷详情、目标工作空间和本地验收配置 |
| `save_analysis` | 保存问题现象、复现步骤和预期结果，验证命令仅供本地验收 |
| `notify_analysis` | 发送钉钉建单确认提示 |
| `confirm_workitem_creation` | 记录真人建单确认并生成 AutoWonder 请求 |
| `get_approved_workitem` / `claim_dingtalk_workitem` | 分别继续交互审批和钉钉审批的待建单请求 |
| `prepare_delivery` | 根据真实工单号生成已审批的开工、验收和 QA 文档 |
| `record_workitem_created` | 分配成功后记录 AutoWonder 工单编号 |
| `record_workitem_status` | 识别异常，返回本轮补传或原轮次重试动作，无法恢复时钉钉提醒 |
| `workitem_queue` / `submit_local_delivery` | 查看本地接手及待关闭事项，登记本地交付 |
| `run_validation` / `save_validation` | 按缺陷 `id` 执行验收或复验 |
| `notify_validation` | 发送验收通过摘要 |
| `record_pull_request` | 记录代码平台返回的 MR 并尝试发送 MR 审批通知 |
| `merge_queue` / `resolve_merged_bugs` | 查询待合入及待回写事项，按缺陷回写 NPMS |
| `record_workitem_closed` | 复核 AutoWonder 已关闭后记录工单状态 |

缺陷分析默认保存到数据目录的 `artifacts/npms/analysis/<缺陷编号>.md`。主流程从 `pending-analysis` 经待通知、待审批、已建单等状态进入 `pending-validation`。验收通过后为 `pending-merge-approval`，这个状态也包含等待创建 MR 的记录。查看 `list_bugs` 返回的 `pulls` 可确认是否已有 MR。NPMS 确认已解决后为 `resolved`，AutoWonder 关闭单独记录。计划不全、验收失败或工单取消时分别为 `pending-plan`、`validation-failed` 和 `workitem-canceled`。

建单审批要求钉钉通知已成功发送且缺陷为 `awaiting-create-approval`。批准后，先检查是否已有工单。新建时通过 AutoWonder MCP 创建未分配工单，拿到真实工单号后调用 `prepare_delivery`。更新工单正文，上传需求、原图和 `implementation-plan.md`、`acceptance.md`、`qa-config.md`。逐项核对上传结果后分配数字员工，再调用 `record_workitem_created`。材料上传中断时复用已保存的 `preparedId` 继续。

开发分支遵循数字员工在线流程，例如 `fix/aw-{workitemId}-{slug}`，建单后使用实际 AutoWonder 工单号。旧工单验收沿用原分支。起点、基线提交、验收范围或 QA 条件缺失时，保存为 `pending-plan`，补齐后再审批。

每轮巡检由当前宿主会话优先检查已关联工单，按已审批计划补传缺失文件，并对允许重试的正式失败执行自动重试一次。详见[工单异常处理](plugins/autonpms/USER_GUIDE.md#工单异常处理)。

## 自动验收

调用 `finish_inspection` 时会执行验收队列，包括状态为 `pending-validation` 的 AutoWonder `DONE` 交付和已提交的本地交付。即使本轮采集失败，收尾时也会处理已有待验收项。返回值 `validations` 包含结果和报告路径。重复上报同一次远程交付会沿用已有结果。失败后可向 `run_validation` 传入缺陷 `id` 复验，重新交付也可触发自动验收。`save_validation` 是同一执行入口。

在数据目录的 `.npms/validation.json` 中配置验收命令。以下示例适用于使用 Node.js 内置测试框架且无需安装依赖的仓库，`path` 与 `NPMS_REPOSITORIES` 中的路径一致。

```json
[
  {
    "path": "D:/example/web",
    "commands": { "node --test": ["node", "--test"] }
  }
]
```

命令数组依次填写可执行文件及参数。可用 `prepare` 配置先行执行的准备命令。Windows 上调用 npm 脚本时，可在数组中指定 `node.exe`、`npm-cli.js` 的绝对路径及 npm 参数。验收命令以当前用户身份运行，只为可信仓库配置。

优先从 `origin` 克隆交付分支。没有 `origin` 时从本地仓库克隆。每个仓库至少要有一项匹配的检查，分析中的全部 `testCommands` 都须匹配配置中的命令名。准备和检查命令每条限时 10 分钟，任一失败即停止。报告默认保存在 `artifacts/npms/analysis/<缺陷编号>-validation.md`，未覆盖的业务标准需在合入前人工核对。

巡检正常完成或仅因 NPMS 登录而推迟采集时，`finish_inspection` 的 `pulls` 会列出已通过验收且符合条件的交付。待扫码标记为 `npmsScanDeferred`，验收失败单独出现在 `validations` 中。宿主会话在同一轮通过代码平台 MCP 查重、创建或复用 MR，再调用 `record_pull_request` 触发 MR 审批通知。详见[巡检发起合并请求](plugins/autonpms/USER_GUIDE.md#巡检发起合并请求)。
