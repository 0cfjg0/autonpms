import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { readState, saveState, withStateLock } from './state-store.js';

const positive = z.number().int().positive();

export async function withDeliveryLock(action, timeout = 300000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await withStateLock(action);
    } catch (error) {
      if (!error.message.startsWith('已有巡检或状态更新') || Date.now() >= deadline) {
        throw error;
      }
      await delay(500);
    }
  }
}
const binding = { id: z.string().regex(/^\d+$/), workspaceId: positive, workitemId: positive };

function bound(bug) {
  const a = bug.analysis;
  return a?.workitemId && a.workspaceId === config.autoWonderWorkspaceId;
}

function completed(bug) {
  const a = bug.analysis;
  return bound(bug) && a.status === 'resolved' && a.resolvedAt && !bug.currentlyAssignedOpen &&
    ['已解决', '已完成'].includes(bug.status) && !a.resolveError && !a.resolution?.pendingCause;
}

export function localDelivery(a) {
  return a.delivery?.statusCategory === 'PENDING_DECISION' ? a.localTask?.commits : undefined;
}

export function assignLocal(bug, input) {
  const a = bug.analysis;
  const task = input.handoff || ({ '验证中': 'accept', '修复中': 'repair' })[input.statusName];
  if (!['accept', 'repair'].includes(task) || !bound(bug) || !a.approval?.approved ||
      !a.targets?.length || bug.currentlyAssignedOpen === false || input.manualPause || input.recovery?.closed) {
    return false;
  }
  if (a.localTask && a.localTask.source === task && a.localTask.revision === input.revision) {
    return true;
  }
  if (a.issue) {
    a.lastIssue = a.issue;
    delete a.issue;
  }
  a.delivery = { statusCategory: 'PENDING_DECISION', statusName: input.statusName,
    summary: input.reason, updatedAt: input.deliveryUpdatedAt || new Date().toISOString() };
  a.localTask = { source: task, revision: input.revision, reason: input.reason };
  a.status = task === 'repair' ? 'local-repair' : 'local-acceptance';
  delete a.validation;
  return true;
}

function requireBound(state, input) {
  const bug = state.bugs[input.id];
  if (!bug || !bound(bug) || bug.analysis.workspaceId !== input.workspaceId ||
      bug.analysis.workitemId !== input.workitemId) {
    throw new Error('工单或工作空间与本地记录不符');
  }
  return bug;
}

export function registerWorkitemQueue(server, result) {
  server.registerTool('workitem_queue', {
    description: '读取本地 Agent 验收、修复及 NPMS 已解决后待关闭的工单。',
    inputSchema: {}
  }, async () => {
    const local = [];
    const close = [];
    for (const bug of Object.values((await readState()).bugs)) {
      if (!bound(bug)) {
        continue;
      }
      const a = bug.analysis;
      const ref = { id: bug.id, workspaceId: a.workspaceId, workitemId: a.workitemId };
      if (completed(bug) && !a.workitemClosedAt) {
        close.push(ref);
      }
      if (bug.currentlyAssignedOpen !== false && a.localTask && ['local-repair', 'local-acceptance'].includes(a.status)) {
        local.push({ ...ref, task: a.status, reason: a.localTask.reason, targets: a.targets, author: a.author || null,
          branch: a.developmentBranch, criteria: a.acceptanceCriteria, failure: a.validation?.summary });
      }
    }
    return result({ local, close });
  });

  server.registerTool('record_workitem_closed', {
    description: '只在复查平台节点确为已关闭后回写关闭结果，不重复验收。',
    inputSchema: { ...binding, templateId: positive, statusNodeId: positive,
      statusName: z.enum(['已关闭', '关闭', 'Closed', 'CLOSED']) }
  }, async input => withStateLock(async () => {
    const state = await readState();
    const bug = requireBound(state, input);
    if (!completed(bug)) {
      throw new Error('原缺陷尚未确认完成');
    }
    const a = bug.analysis;
    a.workitemClosedAt ||= new Date().toISOString();
    a.closedNode = { templateId: input.templateId, id: input.statusNodeId, name: input.statusName };
    await saveState(state);
    return result({ id: bug.id, closedAt: a.workitemClosedAt });
  }));

  server.registerTool('submit_local_delivery', {
    description: '本地 Agent 核对或修复后，提交真实的远端源分支和各仓库 SHA，待隔离验收。',
    inputSchema: { ...binding, branch: z.string().regex(/^(?:fix|bugfix)\/[a-zA-Z0-9._/-]+$/),
      commits: z.array(z.object({ repoId: positive, sha: z.string().regex(/^[a-f0-9]{40}$/) })).min(1),
      evidence: z.string().trim().min(1).max(2000) }
  }, async input => withDeliveryLock(async () => {
    const state = await readState();
    const bug = requireBound(state, input);
    const a = bug.analysis;
    if (!['local-repair', 'local-acceptance'].includes(a.status) || !a.localTask ||
        !a.approval?.approved || bug.currentlyAssignedOpen === false ||
        !input.branch.split(/\D+/).some(n => n === bug.id || n === String(a.workitemId)) ||
        a.targets.length !== input.commits.length || a.targets.some(t => t.branch === input.branch ||
          input.commits.filter(c => c.repoId === t.id).length !== 1)) {
      throw new Error('本地任务与提交分支或仓库不匹配');
    }
    a.localTask.commits = input.commits;
    a.localTask.evidence = input.evidence;
    a.developmentBranch = input.branch;
    a.status = 'pending-validation';
    await saveState(state);
    return result({ id: bug.id, status: a.status });
  }));
}
