import readline from 'node:readline/promises';
import fs from 'node:fs/promises';
import { NpmsBrowser } from './npms-browser.js';
import { saveBugSnapshot } from './state-store.js';
import { notifyNewBugs } from './dingtalk.js';

async function waitForEnter() {
  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  await input.question('登录完成后按回车继续。');
  input.close();
}

async function run() {
  const command = process.argv[2] ?? 'check';
  if (!['login', 'check', 'snapshot'].includes(command)) {
    throw new Error(`不支持的命令：${command}。可用命令为 login、check、snapshot。`);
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
    const bugs = await browser.listAssignedOpenBugs();
    const details = [];
    for (const bug of bugs.slice(0, 5)) {
      if (bug.href) {
        details.push(await browser.readBugDetail(bug.href));
      }
    }
    const screenshot = await browser.saveDiagnostics();
    const result = { url: browser.page.url(), count: bugs.length, bugs, details, screenshot };
    if (command === 'snapshot') {
      const state = await saveBugSnapshot(bugs);
      const { newBugs } = state;
      let notification;
      let notificationError;
      try {
        notification = await notifyNewBugs(newBugs);
      } catch (error) {
        notificationError = error;
        notification = { sent: false, reason: 'send-failed', error: error.message };
      }
      const snapshot = {
        ...result,
        stateFile: 'artifacts/npms/bug-state.json',
        newBugs: newBugs.length,
        notification
      };
      await fs.writeFile('artifacts/npms/last-check.json', `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      console.log(JSON.stringify({ ...snapshot, trackedBugs: Object.keys(state.bugs).length }, null, 2));
      if (notificationError) {
        throw notificationError;
      }
      return;
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await browser.close();
  }
}

run().catch((error) => {
  console.error(`[NPMS] ${error.message}`);
  process.exitCode = 1;
});
