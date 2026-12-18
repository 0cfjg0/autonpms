import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { config, saveSettings } from './config.js';
import { scan } from './inspection.js';
import { readState, saveState, withStateLock } from './state-store.js';
import { notifyMarkdown } from './dingtalk.js';

const server = new McpServer({ name: 'autonpms', version: '0.1.0' });
const bugId = z.string().regex(/^\d+$/);
const text = z.string().trim().min(1);
const repository = z.object({ path: text, branch: text, reason: text });
const bugFilters = z.object({
  ids: z.array(text),
  priorities: z.array(text),
  types: z.array(text),
  creators: z.array(text),
  assignees: z.array(text),
  statuses: z.array(text),
  titleKeywords: z.array(text),
  excludeTitleKeywords: z.array(text)
}).partial().default({});

function result(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function getBug(state, id) {
  const bug = state.bugs[id];
  if (!bug) {
    throw new Error(`缺陷 ${id} 尚未采集，请先调用 scan_bugs。`);
  }
  return bug;
}

function getRepositories() {
  try {
    return z.array(z.object({ path: text, branch: text })).parse(JSON.parse(config.repositories));
  } catch {
    throw new Error('候选仓库配置格式错误，请调用 configure_autonpms 重新配置。');
  }
}

function getDevelopmentBranch(id) {
  const initials = String(config.userInitials || '').trim().toLowerCase();
  if (!/^[a-z]+$/.test(initials)) {
    throw new Error('未配置用户姓名拼音首字母，请先通过 Agent 调用 configure_autonpms 设置 userInitials。');
  }
  return `bugfix/${initials}-${id}`;
}

function setupStatus() {
  const repositories = getRepositories();
  let filters = {};
  try {
    filters = JSON.parse(config.bugFilters || '{}');
  } catch {
    filters = { invalid: true };
  }
  const robotReady = Boolean(config.dingTalkRobotCode && config.dingTalkUserIds.length &&
    ((config.dingTalkAppKey && config.dingTalkAppSecret) || config.dingTalkAccessToken));
  return {
    configured: Boolean(config.npmsUrl) && repositories.length > 0 && robotReady &&
      Boolean(config.userInitials) && Boolean(config.autoWonderWorkspaceId && config.autoWonderAgentId),
    repositories,
    bugFilters: filters,
    npms: { url: config.npmsUrl, headless: config.headless, limit: config.limit, pollIntervalMs: config.pollIntervalMs },
    autoWonder: { workspaceId: config.autoWonderWorkspaceId || null, agentId: config.autoWonderAgentId || null },
    userInitials: config.userInitials || null,
    dingTalk: {
      mode: config.dingTalkMode || (robotReady ? 'robot' : config.dingTalkWebhook ? 'webhook' : 'unconfigured'),
      robotConfigured: Boolean(config.dingTalkRobotCode),
      recipientsConfigured: config.dingTalkUserIds.length,
      credentialsConfigured: Boolean((config.dingTalkAppKey && config.dingTalkAppSecret) || config.dingTalkAccessToken),
      webhookConfigured: Boolean(config.dingTalkWebhook)
    }
  };
}

server.registerTool('get_setup_status', {
  description: '查看 autonpms 首次使用配置状态。凭证只返回是否已配置，不返回密钥。',
  annotations: { readOnlyHint: true }
}, async () => result(setupStatus()));

server.registerTool('configure_autonpms', {
  description: '首次使用时批量配置 autonpms。将候选仓库、分支、巡检参数和钉钉机器人凭证一次性保存到本地受保护配置中。',
  inputSchema: {
    repositories: z.array(z.object({ path: text, branch: text })).min(1),
    bugFilters,
    npmsUrl: z.string().url().optional(),
    headless: z.boolean().optional(),
    limit: z.number().int().min(0).optional(),
    pollIntervalMs: z.number().int().min(1000).optional(),
    autoWonderWorkspaceId: z.number().int().positive().optional(),
    autoWonderAgentId: z.number().int().positive().optional(),
    userInitials: z.string().regex(/^[A-Za-z]+$/).optional(),
    dingTalkRobotCode: text.optional(),
    dingTalkUserIds: z.array(text).min(1).optional(),
    dingTalkAppKey: text.optional(),
    dingTalkAppSecret: text.optional(),
    dingTalkAccessToken: text.optional(),
    dingTalkWebhook: z.string().url().optional(),
    dingTalkSecret: text.optional(),
    dingTalkTimeoutMs: z.number().int().min(0).optional()
  },
  annotations: { destructiveHint: false, openWorldHint: false }
}, async (input) => withStateLock(async () => {
  const values = {
    ...(input.npmsUrl === undefined ? {} : { NPMS_URL: input.npmsUrl }),
    ...(input.headless === undefined ? {} : { NPMS_HEADLESS: input.headless }),
    ...(input.limit === undefined ? {} : { NPMS_LIMIT: input.limit }),
    ...(input.pollIntervalMs === undefined ? {} : { NPMS_POLL_INTERVAL_MS: input.pollIntervalMs }),
    ...(input.autoWonderWorkspaceId === undefined ? {} : { AUTOWONDER_WORKSPACE_ID: input.autoWonderWorkspaceId }),
    ...(input.autoWonderAgentId === undefined ? {} : { AUTOWONDER_AGENT_ID: input.autoWonderAgentId }),
    ...(input.userInitials === undefined ? {} : { AUTONPMS_USER_INITIALS: input.userInitials.toLowerCase() }),
    NPMS_REPOSITORIES: JSON.stringify(input.repositories),
    NPMS_BUG_FILTERS: JSON.stringify(input.bugFilters),
    ...(input.dingTalkRobotCode === undefined ? {} : { DINGTALK_ROBOT_CODE: input.dingTalkRobotCode }),
    ...(input.dingTalkUserIds === undefined ? {} : { DINGTALK_USER_IDS: input.dingTalkUserIds.join(',') }),
    ...(input.dingTalkAppKey === undefined ? {} : { DINGTALK_APP_KEY: input.dingTalkAppKey }),
    ...(input.dingTalkAppSecret === undefined ? {} : { DINGTALK_APP_SECRET: input.dingTalkAppSecret }),
    ...(input.dingTalkAccessToken === undefined ? {} : { DINGTALK_ACCESS_TOKEN: input.dingTalkAccessToken }),
    ...(input.dingTalkWebhook === undefined ? {} : { DINGTALK_WEBHOOK: input.dingTalkWebhook }),
    ...(input.dingTalkSecret === undefined ? {} : { DINGTALK_SECRET: input.dingTalkSecret }),
    ...(input.dingTalkTimeoutMs === undefined ? {} : { DINGTALK_TIMEOUT_MS: input.dingTalkTimeoutMs }),
    DINGTALK_MODE: input.dingTalkRobotCode || input.dingTalkAppKey || input.dingTalkAccessToken ? 'robot' : input.dingTalkWebhook ? 'webhook' : ''
  };
  saveSettings(values);
  return result({ configured: true, status: {
    ...setupStatus(),
    dingTalk: { ...setupStatus().dingTalk, credentialsSaved: Boolean(input.dingTalkAppSecret || input.dingTalkAccessToken) }
  } });
}));

function summarize(bug) {
  return {
    id: bug.id,
    title: bug.title,
    href: bug.href,
    currentlyAssignedOpen: bug.currentlyAssignedOpen ?? null,
    analysisStatus: bug.analysis?.status ?? 'pending-analysis',
    workitemId: bug.analysis?.workitemId,
    documentPath: bug.analysis?.documentPath,
    lastSeenAt: bug.lastSeenAt
  };
}

server.registerTool('scan_bugs', {
  description: '复用 NPMS 浏览器登录态，采集指派给当前用户的未解决缺陷，并保存详情和本地状态。',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
}, async () => {
  const snapshot = await scan();
  const state = await readState();
  return result({ count: snapshot.count, newBugs: snapshot.newBugs, bugs: snapshot.bugs.map((bug) => summarize(state.bugs[bug.id])) });
});

server.registerTool('list_bugs', {
  description: '读取本地状态中的缺陷列表与分析进度，无需访问 NPMS。',
  inputSchema: { includeHistorical: z.boolean().default(false) },
  annotations: { readOnlyHint: true }
}, async ({ includeHistorical }) => {
  const state = await readState();
  const bugs = Object.values(state.bugs).filter((bug) => includeHistorical || bug.currentlyAssignedOpen !== false);
  return result({ updatedAt: state.updatedAt, bugs: bugs.map(summarize) });
});

server.registerTool('get_bug', {
  description: '读取指定缺陷的详情、已有分析和用户配置的候选仓库。',
  inputSchema: { id: bugId },
  annotations: { readOnlyHint: true }
}, async ({ id }) => {
  const state = await readState();
  return result({ bug: getBug(state, id), repositories: getRepositories() });
});

server.registerTool('save_analysis', {
  description: '保存宿主 Agent 生成的缺陷分析、候选仓库和验收标准为 Markdown，进入待通知状态。',
  inputSchema: {
    id: bugId,
    summary: text,
    analysis: text,
    repositories: z.array(repository),
    acceptanceCriteria: z.array(text).min(1),
    testCommands: z.array(text),
    uncertainties: z.array(text)
  },
  annotations: { destructiveHint: false, openWorldHint: false }
}, async ({ id, ...analysis }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  const developmentBranch = getDevelopmentBranch(id);
  if (bug.currentlyAssignedOpen !== true || !bug.detail) {
    throw new Error('请先巡检并确认该缺陷仍为未解决状态。');
  }
  if (bug.analysis?.status === 'awaiting-create-approval') {
    throw new Error('该缺陷已发送建单确认通知。');
  }
  const configured = getRepositories();
  for (const repo of analysis.repositories) {
    if (!configured.some((candidate) => candidate.path === repo.path && candidate.branch === repo.branch)) {
      throw new Error(`仓库及分支未配置为候选项：${repo.path} (${repo.branch})`);
    }
  }
  const documentPath = path.join(config.artifactDir, 'analysis', `${id}.md`);
  await fs.mkdir(path.dirname(documentPath), { recursive: true });
  const markdown = [
    `# NPMS #${id} ${bug.title || ''}`,
    `缺陷链接：${bug.href}`,
    `Development branch: ${developmentBranch}`,
    '## 待修复问题', analysis.summary,
    '## 问题分析', analysis.analysis,
    '## 建议仓库及目标分支', ...analysis.repositories.map((repo) => `- ${repo.path} (${repo.branch})：${repo.reason}`),
    '## 验收标准', ...analysis.acceptanceCriteria.map((criterion) => `- [ ] ${criterion}`),
    '## 建议验证命令', ...analysis.testCommands.map((command) => `- ${command}`),
    '## 待确认事项', ...analysis.uncertainties.map((item) => `- ${item}`)
  ].join('\n\n');
  await fs.writeFile(documentPath, `${markdown}\n`, 'utf8');
  bug.analysis = { ...analysis, developmentBranch, documentPath, status: 'pending-notification', updatedAt: new Date().toISOString() };
  await saveState(state);
  return result({ id, documentPath, status: bug.analysis.status });
}));

function workitemContent(bug, analysis) {
  return [
    `# 修复 NPMS 缺陷 #${bug.id}`,
    `缺陷链接：${bug.href}`,
    `Development branch: ${analysis.developmentBranch || getDevelopmentBranch(bug.id)}`,
    `## 待修复问题\n${analysis.summary}`,
    `## 问题分析\n${analysis.analysis}`,
    `## 建议仓库及目标分支\n${analysis.repositories.map((repo) => `- ${repo.path} (${repo.branch})：${repo.reason}`).join('\n')}`,
    `## 验收标准\n${analysis.acceptanceCriteria.map((criterion) => `- [ ] ${criterion}`).join('\n')}`,
    `## 建议验证命令\n${analysis.testCommands.map((command) => `- ${command}`).join('\n')}`,
    `## 待确认事项\n${analysis.uncertainties.map((item) => `- ${item}`).join('\n')}`
  ].join('\n\n');
}

server.registerTool('confirm_workitem_creation', {
  description: '记录真人对指定缺陷的建单决定。approved=true 后返回可直接提交给 AutoWonder 的工单标题、正文和文档信息。',
  inputSchema: { id: bugId, approved: z.boolean(), comment: z.string().max(2000).optional() },
  annotations: { destructiveHint: false, openWorldHint: false }
}, async ({ id, approved, comment }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  const analysis = bug.analysis;
  if (!analysis || analysis.status !== 'awaiting-create-approval' || analysis.notification?.sent !== true) {
    throw new Error('钉钉建单确认提示尚未成功发送，禁止创建 AutoWonder 工单。请先调用 notify_analysis 并确认发送成功。');
  }
  if (approved && (!config.autoWonderWorkspaceId || !config.autoWonderAgentId)) {
    throw new Error('未配置 AutoWonder 工作空间或数字员工，无法自动启动交付。请先通过 Agent 调用 configure_autonpms 设置 autoWonderWorkspaceId 和 autoWonderAgentId。');
  }
  analysis.approval = { approved, comment: comment || '', at: new Date().toISOString() };
  analysis.status = approved ? 'create-approved' : 'create-rejected';
  await saveState(state);
  if (!approved) {
    return result({ id, approved: false, status: analysis.status });
  }
  const contentMd = workitemContent(bug, analysis);
  return result({
    id,
    approved: true,
    status: analysis.status,
    workitem: {
      workspaceId: config.autoWonderWorkspaceId || null,
      workType: 'BUG',
      title: `修复 NPMS 缺陷 #${id}：${bug.title || analysis.summary}`,
      developmentBranch: analysis.developmentBranch || getDevelopmentBranch(id),
      priority: 2,
      contentMd,
      document: { filename: `npms-${id}-analysis.md`, contentMd, sourcePath: analysis.documentPath },
      suggestedAgentId: config.autoWonderAgentId || null,
      deliveryReady: Boolean(config.autoWonderWorkspaceId && config.autoWonderAgentId)
    }
  });
}));

server.registerTool('record_workitem_created', {
  description: 'AutoWonder 创建成功并上传文档后，回写工单编号和执行状态。',
  inputSchema: { id: bugId, workitemId: z.number().int().positive(), workspaceId: z.number().int().positive(), workitemUrl: z.string().url().optional(), assignedAgentId: z.number().int().positive().optional() },
  annotations: { destructiveHint: false, openWorldHint: true }
}, async ({ id, workitemId, workspaceId, workitemUrl, assignedAgentId }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  const analysis = bug.analysis;
  if (!analysis || analysis.status !== 'create-approved') {
    throw new Error('该缺陷尚未获得人工建单确认。');
  }
  analysis.workitemId = workitemId;
  analysis.workspaceId = workspaceId;
  analysis.workitemUrl = workitemUrl || null;
  analysis.assignedAgentId = assignedAgentId || null;
  analysis.createdAt = new Date().toISOString();
  analysis.status = 'workitem-created';
  await saveState(state);
  return result({ id, workitemId, workspaceId, status: analysis.status });
}));

server.registerTool('record_workitem_status', {
  description: '保存宿主 Agent 从 AutoWonder 查询到的工单交付状态和进度摘要。',
  inputSchema: {
    id: bugId,
    statusCategory: z.enum(['NEW', 'IN_PROGRESS', 'PENDING_DECISION', 'DONE', 'CANCELED']),
    statusName: text.optional(),
    summary: text.optional(),
    deliveryUpdatedAt: z.string().datetime().optional()
  },
  annotations: { destructiveHint: false, openWorldHint: true }
}, async ({ id, statusCategory, statusName, summary, deliveryUpdatedAt }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  if (!bug.analysis?.workitemId) {
    throw new Error('该缺陷尚未关联 AutoWonder 工单。');
  }
  bug.analysis.delivery = {
    statusCategory,
    statusName: statusName || null,
    summary: summary || '',
    updatedAt: deliveryUpdatedAt || new Date().toISOString()
  };
  if (statusCategory === 'CANCELED') {
    bug.analysis.status = 'workitem-canceled';
  } else if (statusCategory === 'DONE') {
    bug.analysis.status = 'pending-validation';
  } else if (bug.analysis.status === 'workitem-created') {
    bug.analysis.status = 'workitem-in-progress';
  }
  await saveState(state);
  return result({ id, workitemId: bug.analysis.workitemId, status: bug.analysis.status, delivery: bug.analysis.delivery });
}));

server.registerTool('save_validation', {
  description: '保存宿主 Agent 在缺陷开发分支执行验收后的结果、命令和证据。通过后进入待确认合入状态。',
  inputSchema: {
    id: bugId,
    passed: z.boolean(),
    branch: text,
    summary: text,
    checks: z.array(z.object({ command: text, status: z.enum(['passed', 'failed', 'skipped']), output: z.string().max(10000).optional() })).min(1),
    evidence: z.array(text)
  },
  annotations: { destructiveHint: false, openWorldHint: false }
}, async ({ id, ...validation }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  const analysis = bug.analysis;
  if (!analysis?.workitemId || !['pending-validation', 'workitem-in-progress'].includes(analysis.status)) {
    throw new Error('该缺陷当前不在待验证状态，或尚未关联 AutoWonder 工单。');
  }
  if (validation.branch !== analysis.developmentBranch) {
    throw new Error(`验收分支不匹配，应使用 ${analysis.developmentBranch}。`);
  }
  const documentPath = path.join(config.artifactDir, 'analysis', `${id}-validation.md`);
  const markdown = [
    `# NPMS #${id} 验收记录`,
    `开发分支：${validation.branch}`,
    `验收结果：${validation.passed ? '通过' : '未通过'}`,
    `## 总结\n${validation.summary}`,
    '## 检查项', ...validation.checks.map((check) => `- [${check.status}] ${check.command}${check.output ? `\n  输出：\n  ${check.output.replaceAll('\n', '\n  ')}` : ''}`),
    '## 证据', ...validation.evidence.map((item) => `- ${item}`)
  ].join('\n\n');
  await fs.mkdir(path.dirname(documentPath), { recursive: true });
  await fs.writeFile(documentPath, `${markdown}\n`, 'utf8');
  analysis.validation = { ...validation, documentPath, updatedAt: new Date().toISOString() };
  analysis.status = validation.passed ? 'pending-merge-approval' : 'validation-failed';
  await saveState(state);
  return result({ id, status: analysis.status, documentPath });
}));

server.registerTool('notify_validation', {
  description: '发送验收结果和待确认合入提示。仅允许发送已通过验收的工单。',
  inputSchema: { id: bugId },
  annotations: { destructiveHint: false, openWorldHint: true }
}, async ({ id }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  const analysis = bug.analysis;
  if (!analysis?.validation?.passed || analysis.status !== 'pending-merge-approval') {
    throw new Error('该缺陷尚未通过验收，禁止发送合入确认提示。');
  }
  const message = {
    title: `NPMS #${id} 待确认合入`,
    text: [
      `### NPMS #${id} 待确认合入`,
      `[${bug.title || id}](${bug.href})`,
      `开发分支：${analysis.developmentBranch}`,
      `AutoWonder 工单：${analysis.workitemId}`,
      '#### 验收总结', analysis.validation.summary,
      '#### 检查项', ...analysis.validation.checks.map((check) => `- ${check.status}：${check.command}`),
      `验收文档：${analysis.validation.documentPath}`,
      '请人工确认是否合入目标分支。'
    ].join('\n\n')
  };
  const notification = await notifyMarkdown(message);
  if (notification.sent) {
    analysis.validation.notifiedAt = new Date().toISOString();
    analysis.validation.notification = { sent: true };
    await saveState(state);
  }
  return result({ id, sent: notification.sent, reason: notification.reason, status: analysis.status });
}));

server.registerTool('notify_analysis', {
  description: '通过已配置的钉钉机器人发送指定缺陷的分析摘要和建单确认提示。发送成功后记录待人工确认状态，失败可重试。',
  inputSchema: { id: bugId },
  annotations: { destructiveHint: false, openWorldHint: true }
}, async ({ id }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  if (bug.currentlyAssignedOpen !== true || !bug.analysis) {
    throw new Error('缺陷当前未处于未解决状态，或尚未保存分析。');
  }
  const analysis = bug.analysis;
  if (analysis.status === 'awaiting-create-approval') {
    return result({ id, sent: false, reason: 'already-notified', status: analysis.status });
  }
  const message = {
    title: `NPMS #${id} 待确认建单`,
    text: [
      `### NPMS #${id} 待确认建单`,
      `[${bug.title || id}](${bug.href})`,
      '#### 待修复问题', analysis.summary,
      '#### 分析结论', analysis.analysis,
      `#### 开发分支\n${analysis.developmentBranch || getDevelopmentBranch(id)}`,
      '#### 建议仓库及目标分支', ...analysis.repositories.map((repo) => `- ${repo.path} (${repo.branch})：${repo.reason}`),
      '#### 验收标准', ...analysis.acceptanceCriteria.map((criterion) => `- ${criterion}`),
      '#### 待确认事项', ...(analysis.uncertainties.length ? analysis.uncertainties.map((item) => `- ${item}`) : ['- 无']),
      `本地分析文档：${analysis.documentPath}`,
      '请人工确认修复方案、仓库、目标分支和开发分支后，再确认是否建单。'
    ].join('\n\n')
  };
  try {
    const notification = await notifyMarkdown(message);
    if (notification.sent) {
      analysis.status = 'awaiting-create-approval';
      analysis.notifiedAt = new Date().toISOString();
    }
    analysis.notification = { sent: notification.sent, reason: notification.reason };
    await saveState(state);
    return result({ id, ...analysis.notification, status: analysis.status });
  } catch (error) {
    analysis.notification = { sent: false, reason: 'send-failed', error: error.message };
    await saveState(state);
    throw error;
  }
}));

await server.connect(new StdioServerTransport());
