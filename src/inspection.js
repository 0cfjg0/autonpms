import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { saveBugSnapshot, saveState, withStateLock } from './state-store.js';
import { notifyNewBugs } from './dingtalk.js';

import { detailFields, matchesBugFilter, readFilters } from './bug-filters.js';

export async function inspect(browser, { full = false } = {}) {
  const listed = await browser.listAssignedOpenBugs();
  const filters = readFilters();
  const now = Date.now();
  const details = [];
  const bugs = [];
  for (const bug of full ? listed : listed.slice(0, 5)) {
    const detail = await browser.readBugDetail(bug.href);
    Object.assign(detail, detailFields(detail.text));
    details.push(detail);
    if (full) {
      if (/^(激活|未解决|active)$/i.test(detail.status)) {
        if (!matchesBugFilter(bug, detail, filters, now)) {
          continue;
        }
        bugs.push({ ...bug, status: detail.status, detail });
      } else if (!/^(已解决|已关闭|解决|关闭|resolved|closed)$/i.test(detail.status)) {
        throw new Error(`缺陷 ${bug.id} 状态无法识别：${detail.status || '空'}`);
      }
    }
  }
  const resultBugs = full ? bugs : listed;
  const screenshot = await browser.saveDiagnostics();
  return { url: browser.page.url(), count: resultBugs.length, bugs: resultBugs, details, screenshot };
}

export async function scan(browser, { notify = false } = {}) {
  return withStateLock(async () => {
    const result = await inspect(browser, { full: true });
    const state = await saveBugSnapshot(result.bugs, { complete: config.limit === 0 });
    const pending = result.bugs.filter((bug) => !state.bugs[bug.id].discoveryNotifiedAt);
    let notification = { sent: false, reason: 'not-requested' };
    let notificationError;
    if (notify) {
      try {
        notification = await notifyNewBugs(pending);
        if (notification.sent) {
          for (const bug of pending) {
            state.bugs[bug.id].discoveryNotifiedAt = new Date().toISOString();
          }
          await saveState(state);
        }
      } catch (error) {
        notificationError = error;
        notification = { sent: false, reason: 'send-failed', error: error.message };
      }
    }
    const snapshot = {
      ...result,
      stateFile: path.join(config.artifactDir, 'bug-state.json'),
      newBugs: state.newBugs.length,
      trackedBugs: Object.keys(state.bugs).length,
      notification
    };
    await fs.writeFile(path.join(config.artifactDir, 'last-check.json'), `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    if (notificationError) {
      throw notificationError;
    }
    return snapshot;
  });
}
