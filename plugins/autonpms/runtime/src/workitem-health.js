import { z } from 'zod';
import { notifyMarkdown } from './dingtalk.js';
import { readState, requeueDeletedWorkitem, saveState, withStateLock } from './state-store.js';

const positiveId = z.number().int().positive();
export const issueSchema = {
  id: z.string().regex(/^\d+$/),
  workspaceId: positiveId,
  workitemId: positiveId,
  kind: z.enum(['DELETED', 'ABNORMAL', 'RETRY_FAILED']),
  reason: z.string().trim().min(1).max(500).describe('已确认的删除证据或脱敏的故障摘要'),
  statusCategory: z.enum(['NEW', 'IN_PROGRESS']).optional(),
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
    if (!['workitem-created', 'workitem-in-progress', 'workitem-recovering', 'workitem-abnormal'].includes(a.status)) {
      throw new Error('工单不在交付中，禁止自动恢复');
    }
    if (!input.statusCategory || recovery?.closed) {
      throw new Error('只处理开放且未等待人工决定的在途工单');
    }
    const execution = recovery?.executions.findLast(item => !interactions.has(item.resumeMode));
    const issue = a.issue || { detectedAt: now };
    if (kind === 'RETRY_FAILED' && !issue.attemptedAt) {
      throw new Error('未记录恢复尝试');
    }
    issue.reason = reason;
    a.issue = issue;
    // 同一连续异常只领取一次恢复动作，即使重试后平台生成新的执行编号。
    if (!issue.attemptedAt && !issue.notifiedAt && execution?.retryable === true &&
        formalModes.has(execution.resumeMode) && ['FAILED', 'ERROR', 'TIMEOUT', 'TIMED_OUT'].includes(execution.status.toUpperCase())) {
      issue.dispatchId = execution.dispatchId;
      issue.attemptedAt = now;
      a.status = 'workitem-recovering';
      await saveState(state);
      return { ...result(), action: { action: 'retry', dispatchId: execution.dispatchId, workitemId, workspaceId } };
    }
    a.status = 'workitem-abnormal';
    await saveState(state);
    if (issue.notifiedAt) {
      return result();
    }
    const title = 'NPMS #' + id + ' 工单交付异常';
    const message = {
      title,
      text: [
        '### ' + title, bug.title || '', '工作空间 ' + workspaceId + ' · AutoWonder 工单 #' + workitemId,
        issue.attemptedAt ? '已尝试恢复执行 #' + issue.dispatchId + '，仍未恢复' : '当前无可安全重试的正式交付',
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
