import { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validationRepos } from './workspace-repos.js';
import { localDelivery } from './workitem-queue.js';
import { config } from './config.js';
import { notifyMarkdown } from './dingtalk.js';
import { readState, saveState, withStateLock } from './state-store.js';
import { manage } from './daemon-client.js';
import { reactivatedAfter } from './bug-source.js';

function eligible(bug) {
  const a = bug.analysis;
  return a?.status === 'pending-merge-approval' && !reactivatedAfter(bug.detail?.source, a.createdAt) && !a.issue && (a.delivery?.statusCategory === 'DONE' || localDelivery(a)) &&
    a.approval?.approved && a.validation?.passed && a.targets?.length && a.workspaceId === config.autoWonderWorkspaceId;
}

export function readyToResolve(bug) {
  const a = bug.analysis;
  if (reactivatedAfter(bug.detail?.source, a?.createdAt)) {
    return false;
  }
  if (a?.status === 'resolved') {
    return Boolean(a.workspaceId === config.autoWonderWorkspaceId && a.workitemId &&
      a.resolution?.pendingCause && a.resolution.workitemId === a.workitemId && a.resolution.id === bug.id);
  }
  if (!a?.targets?.length || !a.workitemId || !a.approval?.approved || a.workspaceId !== config.autoWonderWorkspaceId ||
      ['resolved', 'workitem-deleted', 'workitem-canceled'].includes(a.status)) {
    return false;
  }
  return a.targets.every(t => {
    const external = a.externalMerges?.[t.id];
    return (external?.mergedAt && external.workitemId === a.workitemId && external.base === t.branch) ||
      (eligible(bug) && a.validation.pulls?.[t.id]?.mergedAt);
  });
}

function entries(state) {
  return Object.values(state.bugs).filter(eligible).flatMap(bug => {
    const a = bug.analysis;
    return a.targets.flatMap(t => {
      const p = a.validation.pulls?.[t.id];
      if (p && !p.server) {
        const source = a.validation.sources?.find(s => s.remote?.repo === p.repo && s.commit === p.commit);
        p.server = source?.remote.server;
      }
      return p && !a.externalMerges?.[t.id] && !p.mergedAt && p.server && p.base === t.branch && p.head === a.developmentBranch ? [p] : [];
    });
  });
}

export const token = p => p.repoId + '!' + p.number;

export async function notifyPull(p, send = notifyMarkdown) {
  if (p.notice || p.mergedAt) {
    return;
  }
  const title = 'NPMS #' + p.id + ' 待合并 ' + token(p);
  const { dingTalkRobotCode: robotCode, dingTalkUserIds: userIds } = config;
  const direct = Boolean(robotCode && userIds.length);
  const text = ['### ' + title, '[' + p.repo + ' MR #' + p.number + '](' + p.url + ')',
    p.head + ' → ' + p.base, '验收提交 ' + p.commit,
    direct && config.dingTalkReplies ? '单聊回复「合并 ' + token(p) + '」，多个编号用空格分开，或回复「全部合并」。' :
      '未开启单聊审批，请检查钉钉回复配置。'].join('\n\n');
  try {
    const response = await send({ title, text }, { robotCode, userIds });
    if (response.sent) {
      p.notice = { at: Date.now(), robotCode, userIds: direct ? userIds : [] };
      delete p.notificationError;
      return;
    }
  } catch {
    // 保留已创建的 MR，下轮仅重发通知。
  }
  p.notificationError = '钉钉通知未送达';
}

export function availableMerges(state, message) {
  return entries(state).filter(p => !p.approved && p.notice?.robotCode === message.robotCode &&
    p.notice.userIds.includes(message.sender) && p.notice.at <= message.sentAt);
}

export function registerMerge(server, result, gitTarget) {
  server.registerTool('reconcile_merged_pull', {
    description: '核实外部已合入 MR。提交平台实际仓库、分支、源提交、合入时间和关联缺陷及工单的正文。',
    inputSchema: {
      id: z.string().regex(/^\d+$/), repoId: z.number().int().positive(), number: z.coerce.number().int().positive(),
      repo: z.string(), headRepo: z.string(), base: z.string(), head: z.string(), commit: z.string().regex(/^[a-f0-9]{40}$/i),
      merged: z.literal(true), mergedAt: z.string().datetime({ offset: true }), body: z.string()
    }
  }, async input => withStateLock(async () => {
    const state = await readState();
    const bug = state.bugs[input.id];
    const a = bug?.analysis;
    const target = a?.targets?.find(t => t.id === input.repoId);
    if (!target || !a.workitemId || !a.approval?.approved || a.workspaceId !== config.autoWonderWorkspaceId ||
        ['resolved', 'workitem-canceled', 'workitem-deleted'].includes(a.status) ||
        reactivatedAfter(bug.detail?.source, a.createdAt) || Date.parse(input.mergedAt) < Date.parse(a.createdAt) || input.headRepo !== input.repo ||
        input.base !== target.branch || input.head === input.base) {
      throw new Error('MR 与当前缺陷或目标分支不匹配');
    }
    const [local] = validationRepos([target], JSON.parse(config.repositories));
    const { stdout } = await promisify(execFile)('git', ['remote', 'get-url', 'origin'], { cwd: local.path });
    const remote = gitTarget(stdout.trim(), local);
    const saved = a.validation?.pulls?.[target.id];
    const linked = new RegExp('AutoWonder(?: 工单)?[：: ]*#' + a.workitemId + '(?![0-9])').test(input.body) &&
      new RegExp('(?:bugID=|NPMS #)' + bug.id + '(?![0-9])').test(input.body);
    if (remote?.repo !== input.repo || (saved ? saved.number !== input.number || saved.repo !== input.repo ||
        saved.head !== input.head || saved.base !== input.base : !linked)) {
      throw new Error('仓库、MR 或原始缺陷和工单关联证据不符');
    }
    if (saved && saved.commit !== input.commit) {
      if (!linked || !/^[a-f0-9]{40}$/i.test(saved.commit)) {
        throw new Error('变更后的源提交缺少关联证据');
      }
      const check = async (from, to) => promisify(execFile)('git', ['merge-base', '--is-ancestor', from, to],
        { cwd: local.path, timeout: 15000 });
      await check(saved.commit, input.commit);
      await check(input.commit, 'refs/remotes/origin/' + target.branch);
    }
    const { body, headRepo, ...record } = input;
    a.externalMerges ||= {};
    a.externalMerges[target.id] = { ...record, workitemId: a.workitemId };
    await saveState(state);
    return result({ id: bug.id, resolve: readyToResolve(bug) });
  }));
  server.registerTool('merge_queue', {
    description: '重发未送达的 MR 通知，返回钉钉已批准的合并任务和待回写缺陷。',
    inputSchema: {}
  }, async () => withStateLock(async () => {
    const state = await readState();
    const tasks = [];
    for (const p of entries(state)) {
      await notifyPull(p);
      if (p.approved?.commit === p.commit && config.dingTalkReplies &&
          p.notice?.robotCode === config.dingTalkRobotCode && config.dingTalkUserIds.includes(p.approved.sender)) {
        const { id, repoId, server, repo, number, head, base, commit } = p;
        tasks.push({ id, repoId, server, repo, number, head, base, commit });
      }
    }
    await saveState(state);
    const reconcile = Object.values(state.bugs).filter(b => b.analysis?.workitemId && b.analysis.approval?.approved &&
      !reactivatedAfter(b.detail?.source, b.analysis.createdAt) &&
      !['resolved', 'workitem-canceled', 'workitem-deleted'].includes(b.analysis.status) && !readyToResolve(b))
      .map(b => ({ id: b.id, workitemId: b.analysis.workitemId, targets: b.analysis.targets, createdAt: b.analysis.createdAt }));
    return result({ tasks, reconcile, resolve: Object.values(state.bugs).filter(readyToResolve).map(b => b.id),
      unsent: entries(state).filter(p => !p.notice).map(token) });
  }));

  server.registerTool('record_merged_pull', {
    description: '仅在平台复查确认已合入后，按实际合入的源提交回写。',
    inputSchema: { id: z.string().regex(/^\d+$/), repoId: z.number().int().positive(),
      repo: z.string(), number: z.number().int().positive(), head: z.string(), base: z.string(),
      commit: z.string(), merged: z.literal(true) }
  }, async input => withStateLock(async () => {
    const state = await readState();
    const p = entries(state).find(item =>
      ['id', 'repoId', 'repo', 'number', 'head', 'base', 'commit'].every(key => item[key] === input[key]));
    if (!p || p.approved?.commit !== p.commit) {
      throw new Error('未批准或 MR 与审批记录不一致');
    }
    p.mergedAt = new Date().toISOString();
    await saveState(state);
    return result({ id: p.id, resolve: readyToResolve(state.bugs[p.id]) });
  }));

  server.registerTool('resolve_merged_bugs', {
    description: '传入工单交付进度 totalDurationMs 和从对应工单提取的缺陷原因。自动换算工时，选首个有效版本并核实解决备注。',
    inputSchema: { details: z.array(z.object({ id: z.string().regex(/^\d+$/), workitemId: z.number().int().positive(),
      totalDurationMs: z.number().int().positive(), cause: z.string().trim().min(1) })).optional() }
  }, async ({ details }) => {
    if (details?.length) {
      await withStateLock(async () => {
        const state = await readState();
        for (const detail of details) {
          const bug = state.bugs[detail.id];
          if (!bug || !readyToResolve(bug) || bug.analysis.status === 'resolved' || bug.analysis.workitemId !== detail.workitemId) {
            throw new Error('缺陷与待回写工单不匹配 #' + detail.id);
          }
          bug.analysis.resolution = { ...detail, hours: Math.round(detail.totalDurationMs / 36000) / 100 };
        }
        await saveState(state);
      });
    }
    const action = details?.length ? 'resolve?ids=' + details.map(d => d.id).join(',') : 'resolve';
    try {
      return result((await manage(action)).result);
    } catch (error) {
      if (error.code === 'NPMS_LOGIN_REQUIRED') {
        return result({ deferred: true, reason: error.message });
      }
      throw error;
    }
  });
}
