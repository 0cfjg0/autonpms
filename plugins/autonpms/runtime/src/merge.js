import { z } from 'zod';
import { config } from './config.js';
import { notifyMarkdown } from './dingtalk.js';
import { readState, saveState, withStateLock } from './state-store.js';
import { manage } from './daemon-client.js';

function eligible(bug) {
  const a = bug.analysis;
  return a?.status === 'pending-merge-approval' && !a.issue && a.delivery?.statusCategory === 'DONE' &&
    a.approval?.approved && a.validation?.passed && a.targets?.length && a.workspaceId === config.autoWonderWorkspaceId;
}

export function readyToResolve(bug) {
  const a = bug.analysis;
  return eligible(bug) && a.targets.every(t => a.validation.pulls?.[t.id]?.mergedAt);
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
      return p && !p.mergedAt && p.server && p.base === t.branch && p.head === a.developmentBranch ? [p] : [];
    });
  });
}

const token = p => p.repoId + '!' + p.number;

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

export function approveMerges(state, message, text) {
  const sender = message.senderStaffId;
  const all = text === '全部合并';
  const candidates = entries(state).filter(p => !p.approved && p.notice?.robotCode === message.robotCode &&
    p.notice.userIds.includes(sender) && p.notice.at <= Number(message.createAt));
  const selected = new Set();
  if (all) {
    for (const p of candidates) {
      selected.add(p);
    }
  } else {
    const keys = text.slice(2).trim().split(/[\s,，、]+/);
    for (const key of keys) {
      const found = candidates.filter(p => key === token(p) || /^(?:MR|#|!)?\d+$/i.test(key) &&
        key.replace(/^(?:MR|#|!)/i, '') === String(p.number));
      if (found.length !== 1) {
        return { sender, merge: true, ids: [] };
      }
      selected.add(found[0]);
    }
  }
  for (const p of selected) {
    p.approved = { sender, msgId: message.msgId, at: Date.now(), commit: p.commit };
  }
  return { sender, merge: true, ids: [...selected].map(token) };
}

export function registerMerge(server, result) {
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
    return result({ tasks, resolve: Object.values(state.bugs).filter(readyToResolve).map(b => b.id),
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
    description: '通过已登录的 NPMS 会话将所有仓库已合入的原缺陷改为已解决并复核。',
    inputSchema: {}
  }, async () => result((await manage('resolve')).result));
}
