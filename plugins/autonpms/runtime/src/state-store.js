import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { reactivatedAfter } from './bug-source.js';

const statePath = path.join(config.artifactDir, 'bug-state.json');

export async function readState() {
  try {
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
    if (!state?.bugs || typeof state.bugs !== 'object' || Array.isArray(state.bugs)) {
      throw new Error(`缺陷状态文件格式错误：${statePath}`);
    }
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { bugs: {}, updatedAt: null };
    }
    throw error;
  }
}

export function requeueDeletedWorkitem(bug) {
  if (bug.analysis?.status !== 'workitem-deleted' || !bug.currentlyAssignedOpen) {
    return false;
  }
  bug.deletedWorkitems ??= [];
  bug.deletedWorkitems.push(bug.analysis);
  delete bug.analysis;
  return true;
}

export async function saveBugSnapshot(bugs, { complete = false } = {}) {
  const state = await readState();
  const newBugs = [];
  if (complete) {
    for (const bug of Object.values(state.bugs)) {
      bug.currentlyAssignedOpen = false;
    }
  }
  const now = new Date().toISOString();
  for (const bug of Array.isArray(bugs) ? bugs : []) {
    const bugKey = getBugKey(bug);
    if (!bugKey) {
      continue;
    }
    const previous = state.bugs[bugKey] ?? {};
    const analysis = previous.analysis;
    if (analysis?.status === 'resolved' && analysis.workitemClosedAt && analysis.resolvedAt &&
        reactivatedAfter(bug.detail?.source, analysis.resolvedAt)) {
      previous.resolvedHistory ??= [];
      previous.resolvedHistory.push(analysis);
      delete previous.analysis;
      delete previous.discoveryNotifiedAt;
      if (previous.firstSeenAt) {
        newBugs.push(bug);
      }
    }
    if (analysis && !analysis.workitemId && !analysis.claimedAt &&
        bug.detail?.source && analysis.status !== 'create-rejected') {
      if (!analysis.sourceRevision) {
        // 旧版分析未记录原文版本，以当前快照补齐基线，避免误判更新而重置审批。
        analysis.sourceRevision = bug.detail.source.revision;
      } else if (analysis.sourceRevision !== bug.detail.source.revision) {
        previous.previousAnalysis = analysis;
        delete previous.analysis;
      }
    }
    if (!previous.firstSeenAt) {
      newBugs.push(bug);
    }
    state.bugs[bugKey] = {
      ...previous,
      ...bug,
      id: bugKey,
      currentlyAssignedOpen: true,
      firstSeenAt: previous.firstSeenAt ?? now,
      lastSeenAt: now
    };
    // 只有本次快照实际命中的未解决缺陷才恢复待分析。
    requeueDeletedWorkitem(state.bugs[bugKey]);
  }
  await saveState(state);
  Object.defineProperty(state, 'newBugs', {
    value: newBugs,
    enumerable: false
  });
  return state;
}

export async function saveState(state) {
  state.updatedAt = new Date().toISOString();
  await fs.mkdir(config.artifactDir, { recursive: true });
  const tempPath = `${statePath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, statePath);
}

export async function withStateLock(action) {
  await fs.mkdir(config.artifactDir, { recursive: true });
  const lockPath = path.join(config.artifactDir, 'state.lock');
  let lock;
  try {
    lock = await fs.open(lockPath, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') {
      throw new Error(`已有巡检或状态更新正在运行，请稍后重试（${lockPath}）。`);
    }
    throw error;
  }
  try {
    await lock.writeFile(String(process.pid));
    return await action();
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

function getBugKey(bug) {
  const id = typeof bug?.id === 'string' || typeof bug?.id === 'number'
    ? String(bug.id).trim()
    : '';
  if (id) {
    return id;
  }
  const href = typeof bug?.href === 'string' ? bug.href : '';
  const match = href.match(/[?&]bugID=(\d+)/i);
  return match?.[1] ?? null;
}
