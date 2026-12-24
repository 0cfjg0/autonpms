import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import path from 'node:path';
import { chromium } from 'playwright';
import { config } from './config.js';
import { collectSource, parseSource, reactivatedAfter } from './bug-source.js';

async function installChromium() {
  const resolve = createRequire(import.meta.url).resolve;
  const cli = path.join(path.dirname(resolve('playwright/package.json')), 'cli.js');
  try {
    await promisify(execFile)(process.execPath, [cli, 'install', 'chromium'], {
      windowsHide: true, timeout: 600000, maxBuffer: 4 * 1024 * 1024
    });
  } catch (error) {
    throw new Error('Chromium 自动安装失败，请检查网络和浏览器缓存写权限后重试。' + error.message.slice(0, 300));
  }
}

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
    const launch = () => chromium.launchPersistentContext(config.profileDir, {
      headless: this.headless,
      viewport: { width: 1440, height: 900 },
      ignoreHTTPSErrors: false
    });
    try {
      this.context = await launch();
    } catch (error) {
      if (!error.message.includes("Executable doesn't exist")) {
        throw error;
      }
      await installChromium();
      this.context = await launch();
    }
    this.context.setDefaultTimeout(config.timeoutMs);
    this.page = this.context.pages()[0] ?? await this.context.newPage();
  }

  async close() {
    if (this.context) {
      await this.context.close();
    }
  }

  async openAssignedBugs() {
    const response = await this.page.goto(config.npmsUrl, { waitUntil: 'domcontentloaded' });
    if (response?.status() >= 400) {
      throw new Error('NPMS 缺陷列表加载失败，HTTP ' + response.status());
    }
    await this.page.waitForLoadState('networkidle').catch(() => {});
    return this.page.url();
  }

  async needsLogin(page = this.page) {
    const url = new URL(page.url());
    const target = new URL(config.npmsUrl);
    return url.origin !== target.origin ||
      /^(login|logout)$/i.test(url.searchParams.get('f') || '') ||
      await page.locator('input[type="password"]').count() > 0;
  }

  async isLoggedIn(timeout = 10000) {
    const target = new URL(config.npmsUrl);
    try {
      await this.page.waitForFunction(({ origin, route }) => {
        const url = new URL(location.href);
        if (url.origin !== origin || (route && url.searchParams.get('f') !== route)) {
          return false;
        }
        const text = document.body?.innerText || '';
        return !document.querySelector('input[type="password"]') &&
          Boolean(document.querySelector('a[href*="bugID="], #bugList, #bugForm') ||
            /共\s*\d+\s*项|暂无(?:数据|记录|缺陷|Bug)/i.test(text));
      }, { origin: target.origin, route: target.searchParams.get('f') }, { timeout });
      return true;
    } catch (error) {
      if (error.name === 'TimeoutError') {
        return false;
      }
      throw error;
    }
  }

  async listAssignedOpenBugs(limit = config.limit) {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new Error('NPMS_LIMIT 必须是非负整数，0 表示全部。');
    }
    const bugs = new Map();
    while (true) {
      if (!(await this.isLoggedIn())) {
        throw new Error(await this.needsLogin() ? '采集过程中 NPMS 登录态失效。' : '采集过程中无法识别 NPMS 缺陷列表。');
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

  async correctCause({ id, href, analysis }) {
    const detail = analysis.resolution;
    const origin = new URL(config.npmsUrl).origin;
    const matches = (url, action) => {
      const u = new URL(url);
      return u.origin === origin && u.searchParams.get('m') === 'bug' &&
        u.searchParams.get('f') === action && u.searchParams.getAll('bugID').join() === id;
    };
    if (!matches(href, 'view') || analysis.status !== 'resolved' || !detail.pendingCause) {
      throw new Error('原因修正与原缺陷不匹配');
    }
    const inspect = async page => {
      await page.goto(href, { waitUntil: 'domcontentloaded' });
      const url = 'https://autowonder.newcapec.cn/workitems/' + analysis.workitemId;
      if (!matches(page.url(), 'view') || !(await page.locator('body').innerText()).includes(url)) {
        throw new Error('请核对登录状态及原工单链接');
      }
      const links = await page.locator('a[href]').evaluateAll(items => items.map(item => item.href));
      const edit = links.find(link => matches(link, 'edit'));
      if (!edit) {
        throw new Error('缺少原缺陷编辑入口');
      }
      await page.goto(edit, { waitUntil: 'networkidle' });
      const form = page.locator('form:has([name=bugCause])');
      const values = await form.evaluate(f => ({
        action: f.action, status: f.status.value, resolution: f.resolution.value,
        hours: Number(f.resolvedHours.value), build: f.resolvedBuild.selectedOptions[0].text.trim(),
        cause: f.bugCause.value.trim()
      }));
      if (!matches(page.url(), 'edit') || !matches(values.action, 'edit') ||
          values.status !== 'resolved' || values.resolution !== 'fixed' || values.build !== detail.build ||
          !Number.isFinite(values.hours) || Math.abs(values.hours - detail.hours) > 0.051) {
        throw new Error('状态、版本或工时已变化，跳过原因修正');
      }
      return { form, values };
    };
    const page = await this.context.newPage();
    try {
      const { form, values } = await inspect(page);
      if (values.cause === detail.pendingCause) {
        return;
      }
      if (values.cause !== detail.cause.trim()) {
        throw new Error('缺陷原因已被修改，保留人工修改');
      }
      await form.locator('[name=bugCause]').fill(detail.pendingCause);
      const response = page.waitForResponse(r => r.request().method() === 'POST' &&
        r.url() === values.action, { timeout: 12000 }).catch(() => null);
      await form.locator('button[type=submit], input[type=submit], #submit').first().click();
      const saved = await response;
      await saved?.finished().catch(() => {});
      const check = await this.context.newPage();
      try {
        const { values: after } = await inspect(check);
        if (after.cause !== detail.pendingCause || after.hours !== values.hours) {
          throw new Error('未确认原因修正结果');
        }
      } finally {
        await check.close();
      }
    } finally {
      await page.close();
    }
  }

  async resolveBug({ id, href, analysis }) {
    const workitem = 'https://autowonder.newcapec.cn/workitems/' + analysis.workitemId;
    const note = 'AutoWonder 工单：' + workitem;
    const origin = new URL(config.npmsUrl).origin;
    const matches = (url, action) => {
      const route = new URL(url);
      return route.origin === origin && route.searchParams.get('m') === 'bug' &&
        route.searchParams.get('f') === action && route.searchParams.getAll('bugID').join() === id;
    };
    if (!matches(href, 'view')) {
      throw new Error('原缺陷链接不匹配');
    }
    const page = await this.context.newPage();
    let alert = '';
    page.on('dialog', async dialog => {
      alert = dialog.message().slice(0, 240);
      await dialog.dismiss();
    });
    try {
      const read = async target => {
        await target.goto(href, { waitUntil: 'domcontentloaded' });
        if (!matches(target.url(), 'view')) {
          throw new Error('缺陷页面跳转，请检查登录和权限');
        }
        const text = await target.locator('body').innerText();
        return text.match(/(?:Bug\s*状态|缺陷状态)[\t ]+([^\r\n]+)/i)?.[1]?.trim();
      };
      const status = await read(page);
      const verifyNote = async target => {
        if (!(await target.locator('body').innerText()).includes(workitem) &&
            !await target.locator('a').evaluateAll((links, url) => links.some(a => a.href === url), workitem)) {
          throw new Error('未核实 AutoWonder 工单链接');
        }
      };
      if (/^(已解决|解决|resolved)$/i.test(status)) {
        await verifyNote(page);
        return;
      }
      if (!/^(激活|未解决|active)$/i.test(status)) {
        throw new Error('原缺陷非激活状态，未修改');
      }
      if (reactivatedAfter(parseSource(await page.locator('body').innerText()), analysis.createdAt)) {
        throw new Error('缺陷已重新激活，不能使用旧工单解决');
      }
      const links = await page.locator('a[href]').evaluateAll(items => items.map(a => a.href));
      const link = links.find(url => matches(url, 'resolve'));
      if (!link) {
        throw new Error('未找到原缺陷解决入口');
      }
      await page.goto(link, { waitUntil: 'domcontentloaded' });
      const form = page.locator('form:has(select[name="resolution"])');
      const action = await form.evaluate(element => element.action);
      if (!matches(page.url(), 'resolve') || !matches(action, 'resolve')) {
        throw new Error('解决表单与原缺陷不匹配');
      }
      const choice = form.locator('select[name="resolution"]');
      const fixed = choice.locator('option[value="fixed"]');
      if (await fixed.count() !== 1 || !/修复|解决|fixed/i.test(await fixed.innerText())) {
        throw new Error('无法确认已修复选项');
      }
      await choice.selectOption('fixed', { force: true });
      const build = form.locator('select[name="resolvedBuild"]');
      if (await build.count()) {
        const detail = analysis.resolution;
        if (!detail || detail.workitemId !== analysis.workitemId || detail.id !== id ||
            !Number.isFinite(detail.hours) || !detail.cause) {
          throw new Error('请补齐工单执行时长及缺陷原因');
        }
        const first = await build.evaluate(el => {
          const option = Array.from(el.options).find(o => !o.matches(':disabled') && !o.hidden &&
            o.value.trim() && o.text.trim() && !/^请选择/.test(o.text.trim()));
          return option && { index: option.index, label: option.text.trim() };
        });
        if (!first) {
          throw new Error('没有可选的解决版本');
        }
        await build.selectOption({ index: first.index }, { force: true });
        detail.build = first.label;
        await form.locator('[name="resolvedHours"]').fill(String(detail.hours));
        await form.locator('[name="bugCause"]').fill(detail.cause);
      }
      const comment = form.locator('textarea[name="comment"]');
      const editor = form.locator('iframe.ke-edit-iframe');
      if (await editor.count()) {
        await editor.contentFrame().locator('body').evaluate((body, url) => {
          const link = document.createElement('a');
          link.href = url;
          link.textContent = url;
          body.replaceChildren('AutoWonder 工单：', link);
          body.dispatchEvent(new Event('input', { bubbles: true }));
        }, workitem);
      }
      await comment.evaluate((el, value) => { el.value = value; }, note);
      await page.route('**/*', async route => {
        const req = route.request();
        if (req.method() === 'POST' && matches(req.url(), 'resolve') &&
            ![workitem, encodeURIComponent(workitem)].some(url => req.postData()?.includes(url))) {
          return route.abort();
        }
        return route.fallback();
      });
      const response = page.waitForResponse(r => r.request().method() === 'POST' &&
        matches(r.url(), 'resolve'), { timeout: 10000 }).catch(() => null);
      await form.locator('button[type="submit"], input[type="submit"], #submit').first().click();
      const saved = await response;
      await saved?.finished().catch(() => {});
      const reason = await page.locator('.text-danger:visible, .alert-danger:visible, .help-block:visible')
        .allTextContents().catch(() => []);
      // NPMS 保存成功会刷新原窗口，用独立标签页复查，避免导航互相中断。
      const check = await this.context.newPage();
      try {
        if (!/^(已解决|解决|resolved)$/i.test(await read(check))) {
          throw new Error('未确认已解决：' + (alert || reason.join(' ').trim() ||
            (saved ? '服务器返回 ' + saved.status() + '，请核对解决表单' : '未收到提交响应，请核对备注和必填项')));
        }
        await verifyNote(check);
      } finally {
        await check.close();
      }
    } finally {
      await page.close();
    }
  }

  async readBugDetail(href) {
    const detailPage = await this.context.newPage();
    try {
      await detailPage.goto(href, { waitUntil: 'domcontentloaded' });
      await detailPage.waitForLoadState('networkidle').catch(() => {});
      const title = await detailPage.title();
      const text = (await detailPage.locator('body').innerText()).trim();
      if (await this.needsLogin(detailPage)) {
        throw new Error('读取缺陷详情时 NPMS 登录态失效。');
      }
      const status = text.match(/(?:Bug\s*状态|缺陷状态)[\t ]+([^\r\n]+)/i)?.[1]?.trim() ?? '';
      const source = await collectSource(detailPage, new URL(href).searchParams.get('bugID'));
      return { href, title, text, status, source };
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
