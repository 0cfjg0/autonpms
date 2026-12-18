import readline from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { NpmsBrowser } from './npms-browser.js';
import { inspect, scan } from './inspection.js';
import { notifyMarkdown } from './dingtalk.js';
import { runAutopilot } from './autopilot.js';

async function waitForEnter() {
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  await input.question('登录完成后按回车继续。');
  input.close();
}

async function run() {
  const command = process.argv[2] ?? 'check';
  if (!['login', 'check', 'snapshot', 'watch', 'autopilot', 'test-notification'].includes(command)) {
    throw new Error(`不支持的命令：${command}。可用命令为 login、check、snapshot、watch、autopilot、test-notification。`);
  }
  if (command === 'test-notification') {
    const notification = await notifyMarkdown({ title: 'autonpms 通知测试', text: '### autonpms 通知测试\n\n钉钉机器人通知链路已接通。' });
    if (!notification.sent) {
      throw new Error(`未发送测试提示：${notification.reason}。请检查 .env 中的钉钉配置。`);
    }
    console.log('钉钉测试提示发送成功。');
    return;
  }
  if (command === 'snapshot') {
    console.log(JSON.stringify(await scan({ headless: config.headless, manualLogin: true, notify: true }), null, 2));
    return;
  }
  if (command === 'watch') {
    if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 1000) {
      throw new Error('NPMS_POLL_INTERVAL_MS 必须大于或等于 1000。');
    }
    let stopping = false;
    const controller = new AbortController();
    const stop = () => {
      stopping = true;
      controller.abort();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    while (!stopping) {
      try {
        const result = await scan();
        console.log(`[NPMS] ${new Date().toISOString()} 采集 ${result.count} 条未解决缺陷。`);
      } catch (error) {
        console.error(`[NPMS] ${error.message}`);
      }
      if (!stopping) {
        await delay(config.pollIntervalMs, undefined, { signal: controller.signal }).catch((error) => {
          if (error.name !== 'AbortError') {
            throw error;
          }
        });
      }
    }
    return;
  }
  if (command === 'autopilot') {
    if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 1000) {
      throw new Error('NPMS_POLL_INTERVAL_MS 必须大于或等于 1000。');
    }
    let stopping = false;
    const controller = new AbortController();
    const stop = () => { stopping = true; controller.abort(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    while (!stopping) {
      try {
        const result = await runAutopilot();
        console.log(`[NPMS] ${new Date().toISOString()} 自动分析完成：${result.result || '已完成。'}`);
      } catch (error) {
        console.error(`[NPMS] ${error.message}`);
      }
      if (!stopping) {
        await delay(config.pollIntervalMs, undefined, { signal: controller.signal }).catch((error) => {
          if (error.name !== 'AbortError') throw error;
        });
      }
    }
    return;
  }
  const browser = new NpmsBrowser({ headless: command === 'check' ? undefined : false });
  try {
    await browser.start();
    await browser.openAssignedBugs();
    if (command === 'login') {
      if (!(await browser.isLoggedIn())) {
        console.log('请在打开的浏览器中完成 NPMS 登录。');
        await waitForEnter();
      }
      if (!(await browser.isLoggedIn())) {
        throw new Error('登录态验证失败。');
      }
      console.log('NPMS 登录态已保存。');
      return;
    }
    await browser.waitForManualLogin();
    console.log(JSON.stringify(await inspect(browser), null, 2));
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(`[NPMS] ${error.message}`);
  process.exitCode = 1;
});
