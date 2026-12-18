import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';

const statePath = path.join(config.artifactDir, 'bug-state.json');

export async function readState() {
  try {
    return JSON.parse(await fs.readFile(statePath, 'utf8'));
  } catch {
    return { bugs: {}, updatedAt: null };
  }
}

export async function saveBugSnapshot(bugs) {
  const state = await readState();
  const newBugs = [];
  if (!state.bugs || typeof state.bugs !== 'object' || Array.isArray(state.bugs)) {
    state.bugs = {};
  }
  const now = new Date().toISOString();
  for (const bug of Array.isArray(bugs) ? bugs : []) {
    const bugKey = getBugKey(bug);
    if (!bugKey) {
      continue;
    }
    const previous = state.bugs[bugKey] ?? {};
    if (!previous.firstSeenAt) {
      newBugs.push(bug);
    }
    state.bugs[bugKey] = {
      ...previous,
      ...bug,
      firstSeenAt: previous.firstSeenAt ?? now,
      lastSeenAt: now
    };
  }
  state.updatedAt = now;
  await fs.mkdir(config.artifactDir, { recursive: true });
  const tempPath = `${statePath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fs.rename(tempPath, statePath);
  Object.defineProperty(state, 'newBugs', {
    value: newBugs,
    enumerable: false
  });
  return state;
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
