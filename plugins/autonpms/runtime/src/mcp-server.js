import { randomUUID } from 'node:crypto';
import { pendingPulls, registerPulls } from './pull-requests.js';
import { registerInbox } from './dingtalk-inbox.js';
import { registerWorkitemQueue } from './workitem-queue.js';
import { imagePath, readImage, sourceMarkdown } from './bug-source.js';
import { issueSchema, latestExecution, needsRecovery, reportIssue } from './workitem-health.js';
import { branchFor, checkPlan, planSchema, planSummary, writeDeliveryFiles } from './delivery-plan.js';
import { bugFilters, readFilters, saveFilters } from './bug-filters.js';
import { validate, validatePending, validationCommands } from './validation.js';
import { decide, canDispatch, matchingRepositories } from './approval.js';
import { workspace, currentTargets, selectTargets, verifyTargets } from './workspace-repos.js';
import { manage } from './daemon-client.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { config, refreshConfig, saveSettings, validAuthor } from './config.js';
import { readState, saveState, withStateLock } from './state-store.js';
import { notifyMarkdown } from './dingtalk.js';

const server = new McpServer({ name: 'autonpms', version: '0.2.0' });
const bugId = z.string().regex(/^\d+$/);
const text = z.string().trim().min(1);
const candidate = z.object({ path: text, branch: text, repoId: z.number().int().positive().optional(),
  gitMcp: z.union([z.literal(false), z.string().regex(/^[\w-]+$/)]).optional(),
  projects: z.array(text).optional(), titleKeywords: z.array(text).optional() });
server.registerTool('set_bug_filters', {
  description: '替换扫描筛选配置。先读取 get_setup_status 的 bugFilters，保留未修改的字段。空对象清除规则。',
  inputSchema: { filters: bugFilters.removeDefault() }
}, async ({ filters }) => result(saveFilters(filters)));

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
    return z.array(candidate).parse(JSON.parse(config.repositories));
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
    filters = readFilters();
  } catch {
    filters = { invalid: true };
  }
  const robotReady = Boolean(config.dingTalkRobotCode && config.dingTalkUserIds.length &&
    ((config.dingTalkAppKey && config.dingTalkAppSecret) || config.dingTalkAccessToken));
  return {
    configured: Boolean(config.npmsUrl) && robotReady &&
      Boolean(config.userInitials) && Boolean(config.autoWonderWorkspaceId && config.autoWonderAgentId),
    repositories,
    bugFilters: filters,
    npms: { url: config.npmsUrl, headless: config.headless, limit: config.limit, pollIntervalMs: config.pollIntervalMs },
    autoWonder: { workspaceId: config.autoWonderWorkspaceId || null, agentId: config.autoWonderAgentId || null },
    userInitials: config.userInitials || null,
    author: config.author || null,
    dingTalk: {
      replies: config.dingTalkReplies,
      mode: config.dingTalkMode || (robotReady ? 'robot' : config.dingTalkWebhook ? 'webhook' : 'unconfigured'),
      robotConfigured: Boolean(config.dingTalkRobotCode),
      recipientsConfigured: config.dingTalkUserIds.length,
      credentialsConfigured: Boolean((config.dingTalkAppKey && config.dingTalkAppSecret) || config.dingTalkAccessToken),
      webhookConfigured: Boolean(config.dingTalkWebhook)
    }
  };
}

for (const [name, action, description] of [
  ['get_daemon_status', 'status', '查看后台巡检运行状态和面板地址'],
  ['get_daemon_logs', 'logs', '查看最近的后台事件'],
  ['open_dashboard', 'panel', '启动本机管理服务，按已保存的后台调度配置运行并返回地址'],
  ['open_npms_login', 'login', '首次使用自动安装 Chromium，打开 NPMS 扫码窗口']
]) {
  server.registerTool(name, { description, inputSchema: {},
    annotations: { readOnlyHint: ['status', 'logs'].includes(action) }
  }, async () => result(await manage(action)));
}

let activeRun;
server.registerTool('begin_inspection', {
  description: '登记当前会话的一轮巡检，返回 finish_inspection 需要的 runId',
  inputSchema: {}
}, async () => {
  const runId = randomUUID();
  refreshConfig();
  const bugs = Object.values((await readState()).bugs);
  const approvedIds = bugs.filter(canDispatch).map(bug => bug.id);
  const status = await manage('begin?runId=' + runId);
  clearInterval(activeRun?.timer);
  const timer = setInterval(() => {
    if (Date.now() - status.runStarted > 3600000) {
      clearInterval(timer);
      return;
    }
    manage('pulse?runId=' + runId).catch(() => clearInterval(timer));
  }, 30000);
  timer.unref();
  activeRun = { runId, timer };
  const tracked = bugs
    .filter(bug => bug.analysis?.workitemId && !['resolved', 'workitem-deleted', 'workitem-canceled'].includes(bug.analysis.status))
    .map(summarize);
  return result({ runId, address: status.address, approvedIds, tracked });
});

server.registerTool('finish_inspection', {
  description: '结束本轮巡检，自动执行 DONE 工单的待验收队列并返回结果，即使巡检异常也需调用',
  inputSchema: { runId: z.string().uuid(), ok: z.boolean() }
}, async ({ runId, ok }) => {
  if (activeRun?.runId !== runId || activeRun.finishing) {
    throw new Error('当前会话未持有该巡检任务');
  }
  const run = activeRun;
  run.finishing = true;
  let validations = [];
  let completed = false;
  try {
    validations = await validatePending();
    completed = ok && validations.every(item => item.status === 'pending-merge-approval');
  } finally {
    clearInterval(run.timer);
    if (activeRun === run) {
      activeRun = null;
    }
    const passed = validations.filter(item => item.status === 'pending-merge-approval').length;
    await manage('finish?' + new URLSearchParams({ runId, ok: completed, passed, total: validations.length }));
  }
  const pulls = completed ? pendingPulls((await readState()).bugs, getRepositories()) : [];
  return result({ runId, ok: completed, validations, pulls });
});

registerPulls(server, result);
registerInbox(server, result);
registerWorkitemQueue(server, result);

server.registerTool('get_setup_status', {
  description: '查看 autonpms 首次使用配置状态。凭证只返回是否已配置，不返回密钥。',
  annotations: { readOnlyHint: true }
}, async () => result(setupStatus()));

server.registerTool('configure_autonpms', {
  description: '首次使用时批量配置 autonpms。将候选仓库、分支、巡检参数和钉钉机器人凭证一次性保存到本地受保护配置中。',
  inputSchema: {
    repositories: z.array(candidate).optional(),
    dingTalkReplies: z.boolean().optional(),
    bugFilters: bugFilters.removeDefault().optional(),
    npmsUrl: z.string().url().optional(),
    headless: z.boolean().optional(),
    limit: z.number().int().min(0).optional(),
    pollIntervalMs: z.number().int().min(1000).optional(),
    autoWonderWorkspaceId: z.number().int().positive().optional(),
    autoWonderAgentId: z.number().int().positive().optional(),
    author: z.string().trim().refine(validAuthor, '作者格式应为 姓名 <邮箱>').optional().describe('Git 作者，空字符串恢复默认身份'),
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
    ...(input.author === undefined ? {} : { AUTOWONDER_AUTHOR: input.author }),
    ...(input.userInitials === undefined ? {} : { AUTONPMS_USER_INITIALS: input.userInitials.toLowerCase() }),
    ...(input.repositories && { NPMS_REPOSITORIES: JSON.stringify(input.repositories) }),
    ...(input.dingTalkReplies === undefined ? {} : { DINGTALK_REPLIES: input.dingTalkReplies }),
    ...(input.bugFilters && { NPMS_BUG_FILTERS: JSON.stringify(input.bugFilters) }),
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
    workspaceId: bug.analysis?.workspaceId,
    issue: bug.analysis?.issue,
    validationNotifiedAt: bug.analysis?.validation?.notifiedAt,
    pulls: Object.values(bug.analysis?.validation?.pulls || {}).map(({ repo, number, url, mergedAt }) =>
      ({ repo, number, url, mergedAt })),
    resolveError: bug.analysis?.resolveError,
    documentPath: bug.analysis?.documentPath,
    lastSeenAt: bug.lastSeenAt
  };
}

server.registerTool('scan_bugs', {
  description: '复用 NPMS 浏览器登录态，采集指派给当前用户的未解决缺陷，并保存详情和本地状态。',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
}, async () => {
  const run = activeRun;
  if (run) {
    run.scannedIds = null;
  }
  const { result: snapshot } = await manage(run ? 'scan?runId=' + run.runId : 'scan');
  if (run) {
    run.scannedIds = new Set(snapshot.bugs.map(bug => bug.id));
  }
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
  refreshConfig();
  const bug = getBug(state, id);
  const response = result({ bug, workspaceId: config.autoWonderWorkspaceId, validationRepositories: matchingRepositories(bug), validationCommands: await validationCommands() });
  for (const image of bug.detail?.source?.images || []) {
    const bytes = await readImage(image);
    response.content.push({ type: 'text', text: image.filename },
      { type: 'image', mimeType: image.mimeType, data: bytes.toString('base64') });
  }
  return response;
});

server.registerTool('save_analysis', {
  description: '仅根据 NPMS 整理缺陷现象、复现步骤与预期结果。无需阅读源码、分析根因或设计修复方案。',
  inputSchema: {
    id: bugId,
    summary: text.describe('业务场景和实际出现的错误，避免实现细节'),
    sourceRevision: text.optional().describe('原样传入 get_bug 返回的 detail.source.revision'),
    feedbackSummary: text.optional().describe('最近一次测试打回提出的实际问题，结合后续备注和截图说明'),
    reproductionSteps: z.array(text).default([]).describe('仅列出已知操作，未提供时留空'),
    workspace,
    repoIds: z.array(z.number().int().positive()).min(1),
    plan: planSchema.optional().describe('基于数字员工在线工作流的开工计划。资料不足仅保存草稿，禁止伪造 QA 确认。'),
    replaceTargets: z.boolean().default(false).describe('经用户要求重新指定仓库，废止原审批并重新通知'),
    acceptanceCriteria: z.array(text).min(1).describe('用户可观察的预期结果，信息不足时注明待确认'),
    testCommands: z.array(text),
    uncertainties: z.array(text)
  },
  annotations: { destructiveHint: false, openWorldHint: false }
}, async ({ id, workspace, repoIds, replaceTargets, ...analysis }) => withStateLock(async () => {
  refreshConfig();
  const state = await readState();
  const bug = getBug(state, id);
  const developmentBranch = analysis.plan ? branchFor(analysis.plan) : '待确认';
  if (bug.currentlyAssignedOpen !== true || !bug.detail) {
    throw new Error('请先巡检并确认该缺陷仍为未解决状态。');
  }
  const source = bug.detail.source;
  if (!source || source.revision !== analysis.sourceRevision || source.missing) {
    throw new Error('缺陷原始资料缺失、已更新或图片不完整，请重新巡检并读取 get_bug。');
  }
  if (source.latestFeedback && !analysis.feedbackSummary) {
    throw new Error('存在测试打回记录，请结合最新反馈和图片说明本次问题。');
  }
  if (bug.analysis?.workitemId || bug.analysis?.preparedId || bug.analysis?.claimedAt ||
      (!replaceTargets && ['awaiting-create-approval', 'create-approved'].includes(bug.analysis?.status))) {
    throw new Error('该缺陷已进入审批或交付流程，禁止覆盖。');
  }
  analysis.targets = selectTargets(workspace, repoIds);
  if (!validAuthor(config.author)) {
    throw new Error('AUTOWONDER_AUTHOR 格式应为 姓名 <邮箱>');
  }
  analysis.author = config.author;
  if (analysis.plan) {
    checkPlan(analysis.plan, analysis.targets, config.autoWonderAgentId);
  }
  analysis.targetWorkspaceId = workspace.workspaceId;
  const documentPath = path.join(config.artifactDir, 'analysis', `${id}.md`);
  await fs.mkdir(path.dirname(documentPath), { recursive: true });
  const markdown = workitemContent(bug, { ...analysis, developmentBranch });
  await fs.writeFile(documentPath, `${markdown}\n`, 'utf8');
  const status = analysis.plan ? 'pending-notification' : 'pending-plan';
  bug.analysis = { ...analysis, developmentBranch, documentPath, status, updatedAt: new Date().toISOString() };
  await saveState(state);
  return result({ id, documentPath, status: bug.analysis.status });
}));

function defectDescription(analysis, heading) {
  const steps = analysis.reproductionSteps || [];
  return [
    heading + ' 问题现象', analysis.summary,
    ...(analysis.author ? ['Git Author：' + analysis.author + '。新增提交使用此作者，保留实际提交者。'] : []),
    ...(analysis.feedbackSummary ? [heading + ' 本次打回问题', analysis.feedbackSummary] : []),
    heading + ' 复现步骤', ...(steps.length ? steps.map((step, i) => `${i + 1}. ${step}`) : ['原缺陷未提供，待确认']),
    heading + ' 预期结果', ...analysis.acceptanceCriteria.map(item => '- ' + item),
    ...(analysis.plan ? [heading + ' 开工确认', ...planSummary(analysis.plan, analysis.targets)] : []),
    ...(analysis.uncertainties.length ? [heading + ' 待确认事项', ...analysis.uncertainties.map(item => '- ' + item)] : []),
    heading + ' 仓库及目标分支（工作空间 ' + analysis.targetWorkspaceId + '）',
    ...analysis.targets.map(repo => `- ${repo.name} (#${repo.id}) · ${repo.branch}`)
  ];
}

function workitemContent(bug, analysis) {
  return [
    `# NPMS #${bug.id} ${bug.title || ''}`,
    `缺陷链接：${bug.href}`,
    `Development branch: ${analysis.developmentBranch || getDevelopmentBranch(bug.id)}`,
    ...defectDescription(analysis, '##'),
    ...sourceMarkdown(bug.detail.source)
  ].join('\n\n');
}

server.registerTool('confirm_workitem_creation', {
  description: '记录真人对指定缺陷的建单决定。approved=true 后返回可直接提交给 AutoWonder 的工单标题、正文和文档信息。',
  inputSchema: { id: bugId, approved: z.boolean(), workspace: workspace.optional(), comment: z.string().max(2000).optional() },
  annotations: { destructiveHint: false, openWorldHint: false }
}, async ({ id, approved, comment, workspace }) => {
  refreshConfig();
  const bug = await decide({ id, approved, comment, snapshot: workspace });
  const analysis = bug.analysis;
  if (!approved) {
    return result({ id, approved: false, status: analysis.status });
  }
  return approvedRequest(bug, workspace);
});

server.registerTool('claim_dingtalk_workitem', {
  description: '当前巡检独占领取一条钉钉已批准的建单请求。领取后必须核对已有工单，禁止盲目重试。',
  inputSchema: { id: bugId, runId: z.string().uuid(), workspace }
}, async ({ id, runId, workspace }) => withStateLock(async () => {
  refreshConfig();
  const state = await readState();
  const bug = getBug(state, id);
  if (activeRun?.runId !== runId || activeRun.finishing || !canDispatch(bug)) {
    throw new Error('巡检或审批已失效，或工单已领取');
  }
  const request = await approvedRequest(bug, workspace);
  bug.analysis.claimedAt = new Date().toISOString();
  await saveState(state);
  return request;
}));

server.registerTool('get_approved_workitem', {
  description: '取回面板已批准且尚未关联工单的建单请求',
  inputSchema: { id: bugId, workspace },
  annotations: { readOnlyHint: true }
}, async ({ id, workspace }) => approvedRequest(getBug(await readState(), id), workspace));

async function approvedRequest(bug, snapshot) {
  refreshConfig();
  verifyTargets(bug, snapshot);
  const { id, analysis } = bug;
  if (!analysis?.plan) {
    throw new Error('旧审批缺少开工计划，请重新整理并审批');
  }
  checkPlan(analysis.plan, analysis.targets, config.autoWonderAgentId);
  if (analysis?.status !== 'create-approved' || !analysis.approval?.approved ||
      !analysis.notification?.sent || analysis.workitemId) {
    throw new Error('没有待执行的建单审批');
  }
  const title = bug.title?.trim() || bug.cells?.[4]?.trim();
  if (!title) {
    throw new Error('缺少 NPMS 缺陷标题，请重新采集后建单。');
  }
  const contentMd = workitemContent(bug, analysis);
  const source = bug.detail?.source;
  if (!source || source.missing || source.revision !== analysis.sourceRevision) {
    throw new Error('缺陷原始资料已变化或不完整，请重新整理并确认。');
  }
  const attachments = [];
  for (const image of source.images) {
    await readImage(image);
    attachments.push({ ...image, sourcePath: imagePath(image.filename) });
  }
  const documentPath = path.join(config.artifactDir, 'analysis', id + '.md');
  await fs.mkdir(path.dirname(documentPath), { recursive: true });
  await fs.writeFile(documentPath, contentMd + '\n', 'utf8');
  return result({
    id,
    approved: true,
    status: analysis.status,
    preparedId: analysis.preparedId || null,
    workitem: {
      workspaceId: config.autoWonderWorkspaceId || null,
      workType: 'BUG',
      title: `${id}-${title}`,
      developmentBranch: analysis.developmentBranch || getDevelopmentBranch(id),
      priority: 2,
      contentMd,
      document: { filename: id + '.md', contentMd, sourcePath: documentPath },
      attachments,
      suggestedAgentId: config.autoWonderAgentId || null,
      deliveryReady: Boolean(config.autoWonderWorkspaceId && config.autoWonderAgentId)
    }
  });
}

server.registerTool('prepare_delivery', {
  description: '创建未分配工单后，根据已审批的计划和实际工单号生成待上传的开工、验收和 QA 文件。',
  inputSchema: { id: bugId, workspaceId: z.number().int().positive(), workitemId: z.number().int().positive(),
    sdlcId: z.number().int().positive(), agentId: z.number().int().positive() }
}, async ({ id, workspaceId, workitemId, sdlcId, agentId }) => withStateLock(async () => {
  refreshConfig();
  const state = await readState();
  const bug = getBug(state, id);
  const a = bug.analysis;
  if (a?.status !== 'create-approved' || !a.plan || !currentTargets(bug) ||
      workspaceId !== a.targetWorkspaceId || agentId !== config.autoWonderAgentId ||
      a.plan.agentId !== agentId || a.plan.sdlcId !== sdlcId ||
      (a.preparedId && a.preparedId !== workitemId)) {
    throw new Error('缺少已确认的计划，或工单、流程、数字员工已变化，禁止分配');
  }
  const pack = await writeDeliveryFiles(bug, workitemId);
  a.preparedId = workitemId;
  a.claimedAt ||= new Date().toISOString();
  a.developmentBranch = pack.branch;
  const contentMd = workitemContent(bug, a);
  await fs.writeFile(a.documentPath, contentMd + '\n', 'utf8');
  await saveState(state);
  return result({ ...pack, contentMd, requirements: a.documentPath, workitemId });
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
  if (analysis.targetWorkspaceId !== workspaceId) {
    throw new Error('建单工作空间与审批记录不符');
  }
  if (analysis.plan && (analysis.preparedId !== workitemId || analysis.plan.agentId !== assignedAgentId)) {
    throw new Error('工单尚未准备交付文件或数字员工与审批不符');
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

server.registerTool('report_workitem_issue', {
  description: '确认工单删除或报告交付异常。仅当返回 action 时由当前会话调用 AutoWonder control_delivery 一次；复查仍异常时报告 RETRY_FAILED。无法恢复会发送钉钉提醒。',
  inputSchema: issueSchema,
  annotations: { readOnlyHint: false, openWorldHint: true }
}, async input => result(await reportIssue(input, notifyMarkdown, activeRun?.scannedIds)));

server.registerTool('record_workitem_status', {
  description: '每轮提交真实工单状态和恢复信息。异常时执行返回的 upload 补传或 action 原轮次重试并复查，无法恢复时发送提醒。',
  inputSchema: {
    id: bugId,
    workspaceId: issueSchema.workspaceId.optional(),
    workitemId: issueSchema.workitemId.optional(),
    recovery: issueSchema.recovery,
    documents: issueSchema.documents,
    sdlcId: issueSchema.sdlcId,
    manualPause: issueSchema.manualPause,
    handoff: z.enum(['accept', 'repair', 'manual']).optional(),
    revision: z.string().trim().min(1).optional(),
    health: z.string().nullish(),
    healthReason: z.string().nullish(),
    statusCategory: z.enum(['NEW', 'IN_PROGRESS', 'PENDING_DECISION', 'DONE', 'CANCELED']),
    statusName: text.optional(),
    summary: text.optional(),
    deliveryUpdatedAt: z.string().datetime().optional()
  },
  annotations: { destructiveHint: false, openWorldHint: true }
}, async input => {
  if (needsRecovery(input)) {
    if (!input.workspaceId || !input.workitemId) {
      throw new Error('异常巡检必须提供工作空间和工单编号');
    }
    const reason = (input.healthReason || input.summary || input.health || latestExecution(input.recovery)?.status || '工单等待人工确认').slice(0, 500);
    return result(await reportIssue({ ...input, kind: 'ABNORMAL', reason }));
  }
  return recordNormalStatus(input);
});

async function recordNormalStatus({ id, statusCategory, statusName, summary, deliveryUpdatedAt, workitemId, workspaceId, manualPause, recovery, health }) {
  return withStateLock(async () => {
    const state = await readState();
    const bug = getBug(state, id);
    if (!bug.analysis?.workitemId) {
      throw new Error('该缺陷尚未关联 AutoWonder 工单。');
    }
    if (bug.analysis.status === 'resolved') {
      return result({ id, status: 'resolved', skipped: '原缺陷已解决' });
    }
    if (bug.analysis.status === 'workitem-deleted') {
      throw new Error('工单已删除，忽略后续状态更新');
    }
    if ((workitemId && workitemId !== bug.analysis.workitemId) || (workspaceId && workspaceId !== bug.analysis.workspaceId)) {
      throw new Error('工单或工作空间与本地记录不符');
    }
    if ((manualPause || recovery?.closed) && !['DONE', 'CANCELED'].includes(statusCategory)) {
      return result({ id, status: bug.analysis.status, skipped: '暂停或关闭，未执行恢复' });
    }
    if (bug.analysis.issue && !['DONE', 'CANCELED'].includes(statusCategory)) {
      const execution = latestExecution(recovery);
      const confirmed = execution ? ['RUNNING', 'SUCCEEDED'].includes(execution.status.toUpperCase()) :
        ['NORMAL', 'HEALTHY'].includes(health?.toUpperCase());
      if (!confirmed || !workitemId || !workspaceId) {
        return result({ id, status: bug.analysis.status, skipped: '等待确认恢复结果' });
      }
    }
    const previous = bug.analysis.delivery;
    if (!bug.analysis.issue && previous?.statusCategory === statusCategory &&
        (!deliveryUpdatedAt || Date.parse(deliveryUpdatedAt) <= Date.parse(previous.updatedAt))) {
      return result({ id, status: bug.analysis.status, delivery: previous });
    }
    if (previous && deliveryUpdatedAt && Date.parse(deliveryUpdatedAt) < Date.parse(previous.updatedAt) &&
        !(bug.analysis.issue && previous.statusCategory === statusCategory)) {
      throw new Error('交付状态已过期');
    }
    if (bug.analysis.issue) {
      bug.analysis.lastIssue = { ...bug.analysis.issue, resolvedAt: new Date().toISOString() };
      delete bug.analysis.issue;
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
    } else {
      bug.analysis.status = 'workitem-in-progress';
    }
    delete bug.analysis.localTask;
    delete bug.analysis.validation;
    await saveState(state);
    return result({ id, workitemId: bug.analysis.workitemId, status: bug.analysis.status, delivery: bug.analysis.delivery });
  });
}

for (const name of ['run_validation', 'save_validation']) {
  server.registerTool(name, {
    description: '按本地可信配置执行已交付工单验收并保存实测结果，支持失败复验。',
    inputSchema: { id: bugId },
    annotations: { readOnlyHint: false, openWorldHint: true }
  }, async ({ id }) => result(await validate(id)));
}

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
  if (analysis.validation.notifiedAt) {
    return result({ id, sent: false, reason: 'already-notified' });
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
  inputSchema: { id: bugId, resendLegacy: z.boolean().default(false).describe('用户明确要求为旧通知重新发送审批提示时开启') },
  annotations: { destructiveHint: false, openWorldHint: true }
}, async ({ id, resendLegacy }) => withStateLock(async () => {
  const state = await readState();
  const bug = getBug(state, id);
  if (bug.currentlyAssignedOpen !== true || !bug.analysis) {
    throw new Error('缺陷当前未处于未解决状态，或尚未保存分析。');
  }
  const analysis = bug.analysis;
  const legacy = resendLegacy && analysis.status === 'awaiting-create-approval' && !analysis.replyScope;
  if (!legacy && analysis.status !== 'pending-notification') {
    return result({ id, sent: false, reason: 'already-notified', status: analysis.status });
  }
  refreshConfig();
  if (!currentTargets(bug)) {
    throw new Error('请先确认仓库与目标分支，再发送审批通知');
  }
  const replies = config.dingTalkReplies && config.dingTalkRobotCode && config.dingTalkAppKey &&
    config.dingTalkAppSecret && config.dingTalkUserIds.length && currentTargets(bug);
  if (resendLegacy && (!legacy || !replies)) {
    throw new Error('请先启用钉钉回复并确认该缺陷为旧版待审批通知');
  }
  const message = {
    title: `NPMS #${id} 待确认建单`,
    text: [
      `### NPMS #${id} 待确认建单`,
      `[${bug.title || id}](${bug.href})`,
      ...defectDescription(analysis, '####'),
      `开发分支：${analysis.developmentBranch || getDevelopmentBranch(id)}`,
      `缺陷文档：${analysis.documentPath}`,
      '请核对缺陷描述、开发起点、分支规则、基线检查、验收范围和 QA 条件。批准建单即确认以上内容。',
      ...(replies ? [`单聊回复「建单 ${id}」或「拒绝建单 ${id}」。回复「全部通过」批准你收到的全部待建单缺陷。`] : [])
    ].join('\n\n')
  };
  try {
    const notification = await notifyMarkdown(message);
    if (legacy && !notification.sent) {
      return result({ id, sent: false, reason: notification.reason, status: analysis.status });
    }
    if (notification.sent) {
      analysis.status = 'awaiting-create-approval';
      analysis.notifiedAt = new Date().toISOString();
      analysis.replyScope = replies ? {
        robotCode: config.dingTalkRobotCode, userIds: config.dingTalkUserIds,
        workspaceId: config.autoWonderWorkspaceId, agentId: config.autoWonderAgentId
      } : null;
    }
    analysis.notification = { sent: notification.sent, reason: notification.reason };
    await saveState(state);
    return result({ id, ...analysis.notification, status: analysis.status });
  } catch (error) {
    if (legacy) {
      throw error;
    }
    analysis.notification = { sent: false, reason: 'send-failed', error: error.message };
    await saveState(state);
    throw error;
  }
}));

await server.connect(new StdioServerTransport());
