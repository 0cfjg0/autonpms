import { z } from 'zod';
import { notifyMarkdown } from './dingtalk.js';
import { assignLocal } from './workitem-queue.js';
import { writeDeliveryFiles } from './delivery-plan.js';
import { readState, requeueDeletedWorkitem, saveState, withStateLock } from './state-store.js';

const positiveId = z.number().int().positive();
export const issueSchema = {
  id: z.string().regex(/^\d+$/),
  workspaceId: positiveId,
  workitemId: positiveId,
  kind: z.enum(['DELETED', 'ABNORMAL', 'RETRY_FAILED']),
  reason: z.string().trim().min(1).max(500).describe('已确认的删除证据或脱敏的故障摘要'),
  statusCategory: z.enum(['NEW', 'IN_PROGRESS', 'PENDING_DECISION']).optional(),
  documents: z.array(z.object({ name: z.string(), size: z.number().optional() })).optional(),
  sdlcId: positiveId.optional(),
  manualPause: z.boolean().optional(),
  recovery: z.object({
    closed: z.boolean(),
    executions: z.array(z.object({
      dispatchId: positiveId,
      status: z.string(),
      resumeMode: z.string().nullable(),
      retryable: z.boolean().optional()
    }))
  }).optional()
};

const formalModes = new Set([null, 'COMMENT_REWORK', 'RECOVERY', 'RETURNING_WORKER']);
const interactions = new Set(['COMMENT_INTERACTION', 'SIDE_INTERACTION', 'CANONICAL_INTERACTION']);
const failures = new Set(['FAILED', 'ERROR', 'TIMEOUT', 'TIMED_OUT', 'STUCK']);
const activeStatuses = new Set(['QUEUED', 'PENDING', 'DISPATCHING', 'RUNNING']);

export function latestExecution(recovery) {
  return recovery?.executions?.findLast(item => !interactions.has(item.resumeMode));
}

function executionActive(execution) {
  return activeStatuses.has(execution?.status.toUpperCase());
}

export function needsRecovery(input) {
  if (['DONE', 'CANCELED'].includes(input.statusCategory) || input.manualPause || input.recovery?.closed) {
    return false;
  }
  const latest = latestExecution(input.recovery);
  return input.statusCategory === 'PENDING_DECISION' || failures.has(latest?.status.toUpperCase()) ||
    ['STUCK', 'STALLED', 'BLOCKED', 'FAILED', 'ERROR', 'ABNORMAL'].includes(input.health?.toUpperCase());
}

export function reportIssue(input, notify = notifyMarkdown, scannedIds) {
  return withStateLock(async () => {
    const { id, workspaceId, workitemId, kind, reason, recovery } = input;
    const state = await readState();
    const bug = state.bugs[id];
    const a = bug?.analysis;
    if (!a || a.workitemId !== workitemId || a.workspaceId !== workspaceId) {
      throw new Error('工单或工作空间与本地记录不符');
    }
    const now = new Date().toISOString();
    const result = () => ({ id, workitemId, status: a.status, issue: a.issue });
    if (a.status === 'workitem-deleted') {
      return result();
    }
    if (kind === 'DELETED') {
      a.status = 'workitem-deleted';
      a.delivery = { statusCategory: 'DELETED', updatedAt: now, summary: reason };
      a.issue = { reason, deletedAt: now };
      const requeued = scannedIds?.has(id) && requeueDeletedWorkitem(bug);
      await saveState(state);
      if (requeued) {
        return { id, status: 'pending-analysis', deletedWorkitemId: workitemId };
      }
      return result();
    }
    const execution = latestExecution(recovery);
    if (kind === 'ABNORMAL' && executionActive(execution) &&
        (input.statusCategory === 'PENDING_DECISION' || a.issue?.attemptedAt)) {
      return { ...result(), skipped: '正式执行仍在排队或运行' };
    }
    if (input.statusCategory === 'PENDING_DECISION' && kind === 'ABNORMAL' &&
        (a.localTask || ['workitem-created', 'workitem-in-progress', 'workitem-recovering', 'workitem-abnormal', 'workitem-decision'].includes(a.status)) &&
        !['resolved', 'workitem-canceled'].includes(a.status) && assignLocal(bug, input)) {
      await saveState(state);
      return { ...result(), localTask: a.localTask };
    }
    if (!['workitem-created', 'workitem-in-progress', 'workitem-recovering', 'workitem-abnormal', 'workitem-decision'].includes(a.status)) {
      throw new Error('工单不在交付中，禁止自动恢复');
    }
    if (!input.statusCategory || recovery?.closed || input.manualPause) {
      throw new Error('只处理开放且未人工暂停的在途工单');
    }
    const issue = a.issue || { detectedAt: now };
    if (kind === 'RETRY_FAILED' && !issue.attemptedAt) {
      throw new Error('未记录恢复尝试');
    }
    issue.reason = reason;
    a.issue = issue;
    const decision = input.statusCategory === 'PENDING_DECISION';
    if (!decision && kind === 'ABNORMAL' && issue.attemptedAt && !issue.notifiedAt &&
        !issue.notificationError && execution?.dispatchId === issue.dispatchId &&
        Date.now() - Date.parse(issue.attemptedAt) < 60000) {
      return result();
    }
    if (input.documents && a.plan && a.approval?.approved && input.sdlcId === a.plan.sdlcId &&
        a.targetWorkspaceId === workspaceId && a.plan.agentId === a.assignedAgentId && !issue.uploadAttemptedAt && kind === 'ABNORMAL') {
      const { files, branch } = await writeDeliveryFiles(bug, workitemId);
      const missing = files.filter(file => !input.documents.some(doc => doc.name.split('/').pop() === file.filename));
      if (missing.length && branch === a.developmentBranch) {
        issue.uploadAttemptedAt = now;
        issue.missing = missing.map(file => file.filename);
        a.status = 'workitem-recovering';
        await saveState(state);
        return { ...result(), upload: { workspaceId, workitemId, files: missing } };
      }
    }
    if (issue.missing && input.documents) {
      issue.missing = issue.missing.filter(name => !input.documents.some(doc => doc.name.split('/').pop() === name));
    }
    // 同一连续异常只领取一次恢复动作，即使重试后平台生成新的执行编号。
    if (!decision && !issue.missing?.length && !issue.attemptedAt && execution?.retryable === true &&
        formalModes.has(execution.resumeMode) && failures.has(execution.status.toUpperCase())) {
      issue.dispatchId = execution.dispatchId;
      issue.attemptedAt = now;
      a.status = 'workitem-recovering';
      await saveState(state);
      return { ...result(), action: { action: 'retry', dispatchId: execution.dispatchId, workitemId, workspaceId } };
    }
    a.status = decision ? 'workitem-decision' : 'workitem-abnormal';
    await saveState(state);
    if (issue.notifiedAt) {
      return result();
    }
    const title = 'NPMS #' + id + ' 工单交付异常';
    const message = {
      title,
      text: [
        '### ' + title, bug.title || '', '工作空间 ' + workspaceId + ' · AutoWonder 工单 #' + workitemId,
        ...(issue.uploadAttemptedAt ? [issue.missing?.length ? '未补齐：' + issue.missing.join('、') : '已补齐交付文件'] : []),
        decision ? '等待人工决策，请核对开工条件和验收范围' :
          issue.attemptedAt ? '已请求恢复执行 #' + issue.dispatchId + '，仍未恢复' : '当前无可安全重试的正式交付',
        '异常原因：' + reason, '请在 AutoWonder 核对交付记录并处理。'
      ].join('\n\n')
    };
    try {
      const response = await notify(message);
      if (response.sent) {
        issue.notifiedAt = new Date().toISOString();
        delete issue.notificationError;
      } else {
        issue.notificationError = response.reason || '未发送';
      }
    } catch {
      issue.notificationError = '钉钉提醒发送失败，下轮重试';
    }
    await saveState(state);
    return result();
  });
}
