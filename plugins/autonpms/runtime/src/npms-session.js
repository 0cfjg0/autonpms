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

  async openBrowser(headless) {
    await this.close();
    const browser = this.create({ headless });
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
    return browser;
  }

  async finishLogin(browser) {
    if (config.headless && !browser.headless) {
      // Chromium 退出时会清理会话 Cookie，仅在内存中移交给同一配置目录。
      const cookies = await browser.context.cookies();
      const background = await this.openBrowser(true);
      await background.context.addCookies(cookies);
      await background.openAssignedBugs();
      if (!(await background.isLoggedIn(10000))) {
        await this.expired();
        return;
      }
    }
    this.reminded = false;
    this.update('已登录');
  }

  async run(action, ids) {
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
      const headless = !login && config.headless;
      const reusable = this.browser && !this.browser.page.isClosed() &&
        this.profile === config.profileDir && this.url === config.npmsUrl;
      if (login && reusable && this.browser.headless) {
        await this.browser.openAssignedBugs();
        if (await this.browser.isLoggedIn(1000)) {
          await this.finishLogin(this.browser);
          return this.status;
        }
        if (!(await this.browser.needsLogin())) {
          throw new Error('无法识别 NPMS 缺陷列表，请稍后重试');
        }
      }
      if (!reusable || this.browser.headless !== headless) {
        await this.openBrowser(headless);
      }
      const browser = this.browser;
      if (login) {
        await browser.page.bringToFront();
      }
      await browser.openAssignedBugs();
      if (!(await browser.isLoggedIn(login ? 1000 : 10000))) {
        if (!(await browser.needsLogin())) {
          throw new Error('无法识别 NPMS 缺陷列表，请稍后重试');
        }
        if (login) {
          this.waitForLogin(browser);
          return this.status;
        }
        await this.expired();
        throw new Error('NPMS 登录态失效，请在面板点击扫码登录');
      }
      await this.finishLogin(browser);
      if (login) {
        return this.status;
      }
      if (action === 'resolve') {
        return await resolveMerged(browser, ids);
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
            await this.finishLogin(browser);
          } else {
            await this.close();
            this.update('扫码超时');
          }
        }
      } catch {
        this.update('登录态移交失败，请重新扫码');
      } finally {
        this.busy = false;
      }
    }, 2000);
  }
}

export async function resolveMerged(browser, ids) {
  const results = [];
  for (const { id } of Object.values((await readState()).bugs).filter(readyToResolve)) {
    if (ids && !ids.includes(id)) {
      continue;
    }
    await withStateLock(async () => {
      const state = await readState();
      const bug = state.bugs[id];
      if (!bug || !readyToResolve(bug)) {
        return;
      }
      try {
        if (bug.analysis.status === 'resolved') {
          const detail = bug.analysis.resolution;
          await browser.correctCause(bug);
          detail.cause = detail.pendingCause;
          delete detail.pendingCause;
          delete bug.analysis.resolveError;
          await saveState(state);
          results.push({ id, status: '已解决', corrected: true });
          return;
        }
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
