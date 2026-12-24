import { z } from 'zod';
import { config } from './config.js';
import { reactivatedAfter } from './bug-source.js';
import { notifyPull, registerMerge } from './merge.js';
import { readState, saveState, withStateLock } from './state-store.js';
import { validationRepos } from './workspace-repos.js';
import { localDelivery } from './workitem-queue.js';

export function gitTarget(origin, repo) {
  if (repo.gitMcp === false) {
    return null;
  }
  const match = origin.match(/^(?:https:\/\/(?:[^/]+@)?|ssh:\/\/git@|git@)([\w.-]+)[/:]([\w.-]+(?:\/[\w.-]+)+)$/);
  if (!match) {
    return null;
  }
  const host = match[1].toLowerCase();
  const server = repo.gitMcp ?? (host === 'cnb.cool' ? 'cnb' : null);
  if (!server || !/^[\w-]+$/.test(server) || (server === 'cnb' && host !== 'cnb.cool')) {
    return null;
  }
  return { server, host, repo: match[2].replace(/\.git$/, '') };
}

export function pendingPulls(bugs, candidates) {
  const requests = [];
  for (const bug of Object.values(bugs)) {
    const a = bug.analysis;
    const v = a?.validation;
    if (a?.status !== 'pending-merge-approval' || reactivatedAfter(bug.detail?.source, a.createdAt) ||
        a.issue || (a.delivery?.statusCategory !== 'DONE' && !localDelivery(a)) ||
        !a.approval?.approved || !v?.passed || v.branch !== a.developmentBranch || !a.targets?.length) {
      continue;
    }
    for (const target of a.targets) {
      let local;
      try {
        [local] = validationRepos([target], candidates);
      } catch {
        continue;
      }
      const source = v.sources?.find(item => item.path === local.path);
      if (!source?.remote || target.branch === v.branch || v.pulls?.[target.id] || a.externalMerges?.[target.id] ||
          (!local.repoId && source.remote.repo.split('/').pop() !== target.name) ||
          local.gitMcp === false || (local.gitMcp ?? 'cnb') !== source.remote.server) {
        continue;
      }
      requests.push({ id: bug.id, repoId: target.id, workspaceId: a.workspaceId, workitemId: a.workitemId,
        ...source.remote, path: local.path, commit: source.commit, head: v.branch, base: target.branch,
        title: bug.id + '-' + bug.title, body: 'NPMS #' + bug.id + ' · AutoWonder #' + a.workitemId +
          '\n\n' + v.summary + '\n\n验收提交 ' + source.commit });
    }
  }
  return requests;
}

export function registerPulls(server, result, send) {
  registerMerge(server, result, gitTarget);
  server.registerTool('record_pull_request', {
    description: '复核平台返回的合并请求后，按验收提交和目标仓库记录评审编号，禁止自动合并。',
    inputSchema: { id: z.string().regex(/^\d+$/), repoId: z.number().int().positive(),
      repo: z.string(), head: z.string(), base: z.string(), commit: z.string(),
      number: z.number().int().positive(), url: z.string().url() }
  }, async input => withStateLock(async () => {
    const state = await readState();
    const task = pendingPulls(state.bugs, JSON.parse(config.repositories)).find(item =>
      ['id', 'repoId', 'repo', 'head', 'base', 'commit'].every(key => item[key] === input[key]));
    const url = new URL(input.url);
    if (!task || url.protocol !== 'https:' || url.hostname !== task.host || url.username || url.password ||
        !url.pathname.startsWith('/' + task.repo + '/')) {
      throw new Error('合并请求与待评审仓库、分支或验收提交不一致，或已记录');
    }
    const validation = state.bugs[input.id].analysis.validation;
    validation.pulls ||= {};
    const pull = { ...input, server: task.server, at: new Date().toISOString() };
    validation.pulls[input.repoId] = pull;
    await saveState(state);
    await notifyPull(pull, send);
    await saveState(state);
    return result({ ...input, notified: Boolean(pull.notice) });
  }));
}
