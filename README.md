# autonpms

本项目第一阶段提供 NPMS 的本地只读验证器。它使用 Playwright 持久化浏览器 Profile，支持首次人工登录、复用登录态、读取指派给当前用户的缺陷列表和打开缺陷详情。

## 运行环境

- Node.js 20 或更高版本
- npm
- 首次运行需要安装 Playwright 浏览器

## 安装

```powershell
npm install
npx playwright install chromium
Copy-Item .env.example .env
```

## 首次登录

```powershell
npm run npms:login
```

命令会打开可视化浏览器。NPMS 当前会跳转到钉钉统一身份认证页面，完成钉钉扫码或组织要求的认证后回到终端按回车，登录态会保存到 `.npms/browser-profile`。

## 只读检查

```powershell
npm run npms:check
```

检查会访问用户提供的 `assignedTo` 页面，读取表格行或页面链接，并打开最多 5 条详情。诊断截图保存到 `artifacts/npms/`，不会更新缺陷状态文件。

也可以使用快照命令保存结构化缺陷结果：

```powershell
npm run npms:snapshot
```

结果会写入 `artifacts/npms/last-check.json`，并以缺陷编号维护 `artifacts/npms/bug-state.json`。重复巡检会更新最近发现时间，不会重复生成缺陷记录。

配置钉钉机器人 Webhook 后，快照发现新缺陷时会发送 Markdown 通知：

```dotenv
DINGTALK_WEBHOOK=https://oapi.dingtalk.com/robot/send?access_token=你的token
DINGTALK_SECRET=SECxxxxxxxx
DINGTALK_TIMEOUT_MS=10000
DINGTALK_AT_MOBILES=13800000000,13900000000
```

`DINGTALK_SECRET` 用于机器人加签，未启用加签时留空。`DINGTALK_TIMEOUT_MS` 控制通知请求超时时间，设置为 `0` 可关闭超时。通知只发送本次首次发现的缺陷。即使通知失败，快照文件也会先写入并记录失败原因。

当前版本不会更新 NPMS，不创建 AutoWonder 工单，也不执行 Git 操作。
