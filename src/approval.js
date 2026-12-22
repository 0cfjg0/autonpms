import { readState, saveState, withStateLock } from './state-store.js';
import { config } from './config.js';
import { currentTargets, verifyTargets } from './workspace-repos.js';

export function applyDecision(analysis, approved, comment, audit = {}) {
  if (approved && (!config.autoWonderWorkspaceId || !config.autoWonderAgentId)) {
    throw new Error('未配置 AutoWonder 工作空间或数字员工');
  }
  analysis.approval = { approved, comment: comment || '', at: new Date().toISOString(), ...audit };
  analysis.status = approved ? 'create-approved' : 'create-rejected';
}

export function decide({ id, approved, comment, version, snapshot }) {
  return withStateLock(async () => {
    const state = await readState();
    const bug = state.bugs[id];
    if (!bug || (version && state.updatedAt !== version)) {
      throw new Error('缺陷信息已更新，请刷新后确认');
    }
    const analysis = bug.analysis;
    if (!analysis || analysis.status !== 'awaiting-create-approval' || analysis.notification?.sent !== true) {
      throw new Error('钉钉建单确认提示尚未成功发送，禁止创建 AutoWonder 工单。请先调用 notify_analysis 并确认发送成功。');
    }
    if (approved && (!currentTargets(bug) || bug.currentlyAssignedOpen === false || analysis.workitemId)) {
      throw new Error('缺陷或目标分支已变化，请核对后再审批');
    }
    if (approved && !version) {
      verifyTargets(bug, snapshot);
    }
    applyDecision(analysis, approved, comment);
    await saveState(state);
    return bug;
  });
}

export function matchingRepositories(bug) {
  const candidates = JSON.parse(config.repositories);
  const constrained = candidates.filter(r => r.projects?.length || r.titleKeywords?.length);
  if (!constrained.length) {
    return candidates;
  }
  return constrained.filter(r => (!r.projects?.length || r.projects.includes(bug.detail?.project)) &&
    (!r.titleKeywords?.length || r.titleKeywords.some(word => bug.title?.includes(word))));
}

export function canDecide(bug, message) {
  const a = bug.analysis;
  return bug.currentlyAssignedOpen && a?.status === 'awaiting-create-approval' && !a.workitemId &&
    a.notification?.sent && a.replyScope?.robotCode === message.robotCode &&
    a.replyScope.userIds.includes(message.sender) && Date.parse(a.notifiedAt) <= message.sentAt &&
    currentTargets(bug) && a.replyScope.workspaceId === config.autoWonderWorkspaceId &&
    a.replyScope.agentId === config.autoWonderAgentId;
}

export function canDispatch(bug) {
  const a = bug.analysis;
  return config.dingTalkReplies && bug.currentlyAssignedOpen && a?.status === 'create-approved' && currentTargets(bug) &&
    a.approval?.source === 'dingtalk' && a.approval.approved && !a.workitemId && !a.claimedAt &&
    a.replyScope?.workspaceId === config.autoWonderWorkspaceId && a.replyScope.agentId === config.autoWonderAgentId &&
    a.replyScope.robotCode === config.dingTalkRobotCode && config.dingTalkUserIds.includes(a.approval.sender);
}
