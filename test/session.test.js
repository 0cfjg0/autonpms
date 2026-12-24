import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';

test('同一浏览器跨巡检保留会话 Cookie，失效时只提醒一次', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-session-'));
  let valid = true;
  let unexpectedPage = false;
  let visits = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url === '/favicon.ico') {
      res.end();
      return;
    }
    visits++;
    if (visits === 1) {
      res.setHeader('Set-Cookie', 'demo=ok; HttpOnly; Path=/');
    }
    if (unexpectedPage) {
      res.end('<p>Temporary maintenance</p>');
    } else if (valid && (visits === 1 || req.headers.cookie === 'demo=ok')) {
      res.end('<form id="bugForm">共 0 项 每页 10 项 1 / 1</form>');
    } else {
      res.end('<input type="password">');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  Object.assign(process.env, { AUTONPMS_HOME: root, NPMS_PROFILE_DIR: path.join(root, 'profile'),
    NPMS_ARTIFACT_DIR: root, NPMS_URL: 'http://127.0.0.1:' + server.address().port + '/',
    NPMS_LOGIN_REMINDER: 'true', NPMS_BUG_FILTERS: '{}' });
  delete process.env.NPMS_HEADLESS;
  const { NpmsSession } = await import('../src/npms-session.js');
  let reminders = 0;
  const session = new NpmsSession(() => {}, undefined, async () => {
    reminders++;
    return { sent: true };
  });
  t.after(async () => {
    await session.close();
    server.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await session.run('scan');
  const browser = session.browser;
  assert.ok(browser.headless);
  // 用无界面实例模拟刚完成扫码的浏览器，验证真实的会话 Cookie 移交。
  browser.headless = false;
  await session.finishLogin(browser);
  const background = session.browser;
  assert.notEqual(background, browser);
  assert.ok(background.headless);
  assert.equal(session.status, '已登录');
  await session.run('scan');
  assert.equal(session.browser, background);
  assert.equal(session.status, '已登录');
  const check = background.isLoggedIn.bind(background);
  background.isLoggedIn = () => check(150);
  assert.equal(await session.run('login'), '已登录');
  assert.equal(session.browser, background);
  unexpectedPage = true;
  await assert.rejects(session.run('scan'), /无法识别/);
  assert.equal(reminders, 0);
  assert.equal(session.status, '已登录');
  unexpectedPage = false;
  valid = false;
  await assert.rejects(session.run('scan'), /登录态失效/);
  await assert.rejects(session.run('scan'), /登录态失效/);
  assert.equal(reminders, 1);
});
