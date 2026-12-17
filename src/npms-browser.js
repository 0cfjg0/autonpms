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
    return loginHints === 0 && !urlLooksLikeLogin;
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
    const rows = await this.page.locator('table tbody tr').evaluateAll((elements) => elements.map((row) => {
      const cells = [...row.querySelectorAll('td')].map((cell) => cell.innerText.trim());
      const links = [...row.querySelectorAll('a[href]')];
      const titleLink = links.find((link) => link.innerText.trim().length > 0);
      return {
        id: cells[0] ?? null,
        text: row.innerText.trim(),
        cells,
        title: titleLink?.innerText.trim() ?? null,
        href: titleLink?.href ?? null
      };
    }).filter((item) => item.id || item.title));
    const fallback = rows.length > 0 ? rows : await this.page.locator('a[href]').evaluateAll((links) => links.map((link) => ({
      id: null,
      text: link.innerText.trim(),
      cells: [],
      title: link.innerText.trim(),
      href: link.href
    })).filter((item) => item.text));
    return fallback.slice(0, limit);
  }

  async readBugDetail(href) {
    const detailPage = await this.context.newPage();
    try {
      await detailPage.goto(href, { waitUntil: 'domcontentloaded' });
      await detailPage.waitForLoadState('networkidle').catch(() => {});
      const title = await detailPage.title();
      const text = (await detailPage.locator('body').innerText()).trim();
      return { href, title, text };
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
