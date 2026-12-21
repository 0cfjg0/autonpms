import path from 'node:path';
import { z } from 'zod';
import { config } from './config.js';

const id = z.number().int().positive();
export const workspace = z.object({
  workspaceId: id,
  items: z.array(z.object({
    id, name: z.string().trim().min(1), defaultBranch: z.string().trim().nullish()
  })).min(1)
}).describe('当前会话刚从目标工作空间 autowonder_list_repos 分页读取的仓库列表');

export function selectTargets(snapshot, repoIds) {
  if (!snapshot || snapshot.workspaceId !== config.autoWonderWorkspaceId) {
    throw new Error('请重新查询目标工作空间的仓库列表');
  }
  const index = new Map(snapshot.items.map(repo => [repo.id, repo]));
  if (index.size !== snapshot.items.length || !repoIds?.length || new Set(repoIds).size !== repoIds.length) {
    throw new Error('工作空间仓库编号缺失或重复');
  }
  return repoIds.map(repoId => {
    const repo = index.get(repoId);
    if (!repo?.defaultBranch) {
      throw new Error('目标工作空间未找到仓库或未设置默认分支 #' + repoId);
    }
    return { id: repo.id, name: repo.name, branch: repo.defaultBranch };
  });
}

export function currentTargets(bug) {
  const a = bug.analysis;
  return Boolean(a?.targetWorkspaceId && a.targetWorkspaceId === config.autoWonderWorkspaceId &&
    a.targets?.length && a.targets.every(repo => repo.id && repo.name && repo.branch));
}

export function verifyTargets(bug, snapshot) {
  if (!currentTargets(bug)) {
    throw new Error('请按目标工作空间重新整理仓库并确认建单');
  }
  const targets = bug.analysis.targets;
  const fresh = selectTargets(snapshot, targets.map(repo => repo.id));
  if (fresh.some((repo, i) => repo.name !== targets[i].name || repo.branch !== targets[i].branch)) {
    throw new Error('工作空间仓库或默认分支已变化，请重新确认');
  }
}

// 本地目录只用于执行验收，不能反向决定交付目标。
export function validationRepos(targets, candidates) {
  return targets.map(target => {
    const matches = candidates.filter(repo => repo.repoId ? repo.repoId === target.id :
      path.win32.basename(repo.path) === target.name);
    if (matches.length !== 1) {
      throw new Error('缺少唯一的本地验收目录 ' + target.name);
    }
    return matches[0];
  });
}
