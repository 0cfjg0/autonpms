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
  const now = new Date().toISOString();
  for (const bug of bugs) {
    const previous = state.bugs[bug.id] ?? {};
    state.bugs[bug.id] = {
      ...previous,
      ...bug,
      firstSeenAt: previous.firstSeenAt ?? now,
      lastSeenAt: now
    };
  }
  state.updatedAt = now;
  await fs.mkdir(config.artifactDir, { recursive: true });
  await fs.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  return state;
}
