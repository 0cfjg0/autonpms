import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { NpmsBrowser } from './npms-browser.js';
import { saveBugSnapshot, saveState, withStateLock } from './state-store.js';
import { notifyNewBugs } from './dingtalk.js';

function getBugFilters() {
  try {
    const filters = JSON.parse(config.bugFilters || '{}');
    return filters && typeof filters === 'object' && !Array.isArray(filters) ? filters : {};
  } catch {
    throw new Error('缺陷筛选条件配置格式错误，请通过 Agent 调用 configure_autonpms 重新配置。');
  }
}

function matchesBugFilter(bug, detail, filters) {
  const values = bug.cells || [];
  const priority = values[2] || '';
  const type = values[3] || '';
  const title = bug.title || values[4] || '';
  const creator = values[5] || '';
  const assignee = values[6] || '';
  const includes = (items, value) => !items?.length || items.some((item) => value.includes(item));
  const excludes = (items, value) => !items?.some((item) => value.includes(item));
  return includes(filters.ids, bug.id) &&
    includes(filters.priorities, priority) &&
    includes(filters.types, type) &&
    includes(filters.creators, creator) &&
    includes(filters.assignees, assignee) &&
    includes(filters.statuses, detail.status) &&
    includes(filters.titleKeywords, title) &&
    excludes(filters.excludeTitleKeywords, title);
}

export async function inspect(browser, { full = false } = {}) {
  const listed = await browser.listAssignedOpenBugs();
  const filters = getBugFilters();
  const details = [];
  const bugs = [];
  for (const bug of full ? listed : listed.slice(0, 5)) {
    const detail = await browser.readBugDetail(bug.href);
    details.push(detail);
    if (full) {
      if (/^(激活|未解决|active)$/i.test(detail.status) && matchesBugFilter(bug, detail, filters)) {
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

export async function scan({ headless = true, manualLogin = false, notify = false } = {}) {
  return withStateLock(async () => {
    const browser = new NpmsBrowser({ headless });
    let result;
    try {
      await browser.start();
      await browser.openAssignedBugs();
      if (manualLogin) {
        await browser.waitForManualLogin();
      } else if (!(await browser.isLoggedIn())) {
        throw new Error('NPMS 登录态失效，请运行 npm run npms:login 后重试。');
      }
      result = await inspect(browser, { full: true });
    } finally {
      await browser.close();
    }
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
