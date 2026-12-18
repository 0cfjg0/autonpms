import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { config } from './config.js';

export class NpmsBrowser {
  constructor(options = {}) {
    this.headless = options.headless ?? config.headless;
    this.browser = null;
    this.context = null;
    this.page = null;
  }

  async start() {
    await fs.mkdir(config.profileDir, { recursive: true });
    await fs.mkdir(config.artifactDir, { recursive: true });
    this.context = await chromium.launchPersistentContext(config.profileDir, {
      headless: this.headless,
      viewport: { width: 1440, height: 900 },
      ignoreHTTPSErrors: false
    });
    this.context.setDefaultTimeout(config.timeoutMs);
    this.page = this.context.pages()[0] ?? await this.context.newPage();
  }

  async close() {
    if (this.context) {
      await this.context.close();
    }
  }

  async openAssignedBugs() {
    await this.page.goto(config.npmsUrl, { waitUntil: 'domcontentloaded' });
    await this.page.waitForLoadState('networkidle').catch(() => {});
    return this.page.url();
  }

  async isLoggedIn() {
    const loginHints = await this.page.locator('input[type="password"], input[name*="password" i]').count();
    const urlLooksLikeLogin = /(?:login|signin|auth)/i.test(this.page.url());
    return loginHints === 0 && !urlLooksLikeLogin && new URL(this.page.url()).origin === new URL(config.npmsUrl).origin;
  }

  async waitForManualLogin() {
    if (await this.isLoggedIn()) {
      return true;
    }
    if (this.headless) {
      throw new Error('当前未登录，NPMS_HEADLESS=true 时无法进行人工登录。请先运行 npm run npms:login。');
    }
    console.log('请在打开的浏览器中完成 NPMS 登录，完成后回到终端按回车继续。');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    await this.page.goto(config.npmsUrl, { waitUntil: 'domcontentloaded' });
    if (!(await this.isLoggedIn())) {
      throw new Error('未检测到有效登录态。');
    }
    return true;
  }

  async listAssignedOpenBugs(limit = config.limit) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error('NPMS_LIMIT 必须是非负整数，0 表示全部。');
    }
    const bugs = new Map();
    while (true) {
      if (!(await this.isLoggedIn())) {
        throw new Error('采集过程中 NPMS 登录态失效。');
      }
      const rows = await this.page.locator('table tbody tr').evaluateAll((elements) => elements.flatMap((row) => {
        const cells = [...row.querySelectorAll('td')].map((cell) => cell.innerText.trim());
        const link = [...row.querySelectorAll('a[href]')].find((item) => {
          const url = new URL(item.href);
          return url.origin === location.origin && url.searchParams.get('m') === 'bug' &&
            url.searchParams.get('f') === 'view' && /^\d+$/.test(url.searchParams.get('bugID') || '');
        });
        if (!link) {
          return [];
        }
        return [{
          id: new URL(link.href).searchParams.get('bugID'),
          text: row.innerText.trim(),
          cells,
          title: link.innerText.trim(),
          href: link.href
        }];
      }));
      const previousCount = bugs.size;
      for (const bug of rows) {
        bugs.set(bug.id, bug);
      }
      if (limit > 0 && bugs.size >= limit) {
        return [...bugs.values()].slice(0, limit);
      }
      const pagination = await this.page.locator('body').innerText();
      const pageInfo = pagination.match(/共\s*(\d+)\s*项\s*每页\s*\d+\s*项[\s\S]{0,80}?(\d+)\s*\/\s*(\d+)/);
      if (pageInfo && Number(pageInfo[2]) >= Number(pageInfo[3])) {
        if (bugs.size !== Number(pageInfo[1])) {
          throw new Error(`NPMS 分页采集数量不一致，预期 ${pageInfo[1]} 条，实际 ${bugs.size} 条。`);
        }
        break;
      }
      const next = this.page.locator('a[rel="next"], a[title*="下一页"], button[title*="下一页"], [aria-label="下一页"], .pager-next a, a.pager-next, button.pager-next, .pager .next a, .pager a.next, .pager a:has(.icon-chevron-right), .pager a:has(.icon-angle-right)').filter({ visible: true }).first();
      if (!(await next.count()) || !(await next.isEnabled()) || await next.evaluate((element) => element.closest('.disabled, [aria-disabled="true"]') !== null)) {
        if (pageInfo && Number(pageInfo[2]) < Number(pageInfo[3])) {
          throw new Error('无法定位 NPMS 下一页控件。');
        }
        break;
      }
      if (bugs.size === previousCount) {
        throw new Error('NPMS 分页未返回新的缺陷。');
      }
      const previousHref = rows[0]?.href;
      await next.click();
      await this.page.waitForFunction((href) => {
        return ![...document.querySelectorAll('table tbody tr a[href]')].some((link) => link.href === href);
      }, previousHref);
      await this.page.waitForLoadState('networkidle').catch(() => {});
    }
    return [...bugs.values()];
  }

  async readBugDetail(href) {
    const detailPage = await this.context.newPage();
    try {
      await detailPage.goto(href, { waitUntil: 'domcontentloaded' });
      await detailPage.waitForLoadState('networkidle').catch(() => {});
      const title = await detailPage.title();
      const text = (await detailPage.locator('body').innerText()).trim();
      if (new URL(detailPage.url()).origin !== new URL(config.npmsUrl).origin) {
        throw new Error('读取缺陷详情时 NPMS 登录态失效。');
      }
      const status = text.match(/(?:Bug\s*状态|缺陷状态)[\t ]+([^\r\n]+)/i)?.[1]?.trim() ?? '';
      return { href, title, text, status };
    } finally {
      await detailPage.close();
    }
  }

  async saveDiagnostics(name = 'npms-check') {
    const filePath = path.join(config.artifactDir, `${name}.png`);
    await this.page.screenshot({ path: filePath, fullPage: true });
    return filePath;
  }
}
