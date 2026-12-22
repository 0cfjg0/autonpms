import { config, refreshConfig } from './config.js';
import { NpmsBrowser } from './npms-browser.js';
import { inspect, scan } from './inspection.js';
import { notifyMarkdown } from './dingtalk.js';
import { readyToResolve } from './merge.js';
import { readState, saveState, withStateLock } from './state-store.js';

export class NpmsSession {
  constructor(report, create = options => new NpmsBrowser(options), notify = notifyMarkdown) {
    this.report = report;
    this.create = create;
    this.notify = notify;
    this.status = '未检测';
    this.busy = false;
  }

  update(status) {
    this.status = status;
    this.report({ status, checkedAt: Date.now() });
  }

  async close() {
    clearInterval(this.poll);
    this.poll = null;
    const browser = this.browser;
    this.browser = null;
    await browser?.close();
  }

  async expired() {
    this.update('需要扫码');
    if (config.loginReminder && !this.reminded) {
      try {
        const result = await this.notify({ title: 'NPMS 需要重新登录',
          text: '请在电脑上打开 AutoNPMS 管理面板，点击「扫码登录」恢复巡检。' });
        this.reminded = result.sent;
      } catch {
        this.update('需要扫码，提醒发送失败');
      }
    }
  }

  async run(action) {
    if (this.busy) {
      throw new Error('NPMS 浏览器正在使用中，请稍后重试');
    }
    this.busy = true;
    try {
      refreshConfig();
      const login = action === 'login';
      if (this.poll && this.browser && !this.browser.page.isClosed()) {
        if (login) {
          await this.browser.page.bringToFront();
          return this.status;
        }
        throw new Error('等待钉钉扫码，请完成登录后重试');
      }
      if (!this.browser || this.browser.page.isClosed() || (login && this.browser.headless) ||
          this.profile !== config.profileDir || this.url !== config.npmsUrl) {
        await this.close();
        const browser = this.create({ headless: !login && config.headless });
        await browser.start();
        this.browser = browser;
        this.profile = config.profileDir;
        this.url = config.npmsUrl;
        browser.context.once('close', () => {
          if (this.browser === browser) {
            clearInterval(this.poll);
            this.poll = null;
            this.browser = null;
            this.update('浏览器已关闭');
          }
        });
      }
      const browser = this.browser;
      if (login) {
        await browser.page.bringToFront();
      }
      await browser.openAssignedBugs();
      if (!(await browser.isLoggedIn(login ? 1000 : 10000))) {
        if (login) {
          this.waitForLogin(browser);
          return this.status;
        }
        await this.expired();
        throw new Error('NPMS 登录态失效，请在面板点击扫码登录');
      }
      this.reminded = false;
      this.update('已登录');
      if (login) {
        return this.status;
      }
      if (action === 'resolve') {
        return await resolveMerged(browser);
      }
      if (action === 'check') {
        return await inspect(browser);
      }
      return await scan(browser, { notify: action === 'snapshot' });
    } catch (error) {
      if (/采集过程中|读取缺陷详情时/.test(error.message) && error.message.includes('登录态失效')) {
        await this.expired();
      }
      throw error;
    } finally {
      this.busy = false;
    }
  }

  waitForLogin(browser) {
    this.update('等待扫码');
    const deadline = Date.now() + 300000;
    this.poll = setInterval(async () => {
      if (this.busy) {
        return;
      }
      this.busy = true;
      try {
        const ok = await browser.isLoggedIn(800).catch(() => false);
        if (this.browser !== browser) {
          return;
        }
        if (ok || Date.now() >= deadline || browser.page.isClosed()) {
          clearInterval(this.poll);
          this.poll = null;
          if (ok) {
            this.reminded = false;
          }
          this.update(ok ? '已登录' : '扫码超时');
        }
      } finally {
        this.busy = false;
      }
    }, 2000);
  }
}

export async function resolveMerged(browser) {
  const results = [];
  for (const { id } of Object.values((await readState()).bugs).filter(readyToResolve)) {
    await withStateLock(async () => {
      const state = await readState();
      const bug = state.bugs[id];
      if (!bug || !readyToResolve(bug)) {
        return;
      }
      try {
        await browser.resolveBug(bug);
        bug.analysis.workitemUrl = 'https://autowonder.newcapec.cn/workitems/' + bug.analysis.workitemId;
        if (bug.analysis.issue) {
          bug.analysis.lastIssue = bug.analysis.issue;
          delete bug.analysis.issue;
        }
        bug.status = '已解决';
        bug.currentlyAssignedOpen = false;
        bug.analysis.status = 'resolved';
        bug.analysis.resolvedAt = new Date().toISOString();
        delete bug.analysis.resolveError;
        results.push({ id, status: '已解决' });
      } catch (error) {
        bug.analysis.resolveError = error.message.split('\n')[0].slice(0, 180);
        results.push({ id, error: bug.analysis.resolveError });
      }
      await saveState(state);
    });
    if (/登录|页面跳转/.test(results.at(-1)?.error)) {
      break;
    }
  }
  return results;
}
