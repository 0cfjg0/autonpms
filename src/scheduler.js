import { spawn } from 'node:child_process';
import path from 'node:path';
import { config } from './config.js';
import { readState } from './state-store.js';
import { canDispatch } from './approval.js';
import { pendingChats, retryReply } from './dingtalk-inbox.js';

export function inspectionNeeded(state, scanned = true) {
  return Object.values(state.bugs).some(bug => {
    const a = bug.analysis;
    if (a?.workitemId && a.workspaceId === config.autoWonderWorkspaceId) {
      if (a.status === 'resolved') {
        return !a.workitemClosedAt || Boolean(a.resolution?.pendingCause);
      }
      return !['workitem-deleted', 'workitem-canceled'].includes(a.status);
    }
    return scanned && bug.currentlyAssignedOpen && (!a || ['pending-analysis', 'pending-notification'].includes(a.status) ||
      canDispatch(bug));
  });
}

export function runAgent(agent, task, workerId) {
  if (!['claude', 'codex'].includes(agent) || !['tick', 'inbox'].includes(task)) {
    throw new Error('执行器或任务无效');
  }
  const windows = process.platform === 'win32';
  const args = agent === 'claude' ? ['-p', '--permission-mode', 'dontAsk'] :
    ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-'];
  const skill = agent === 'claude' ? '/autonpms:autonpms' : '$autonpms';
  const home = path.dirname(config.settingsDir);
  const env = { ...process.env, AUTONPMS_HOME: home, AUTONPMS_WORKER_ID: workerId };
  if (windows) {
    env.NoDefaultCurrentDirectoryInExePath = '1';
  }
  delete env.CLAUDECODE;
  return new Promise((resolve, reject) => {
    // 命令行只使用固定参数，消息正文留在 MCP 收件箱。
    const child = spawn(windows ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : agent,
      windows ? ['/d', '/c', agent, ...args] : args,
      { cwd: home, windowsHide: true, env, stdio: ['pipe', 'ignore', 'ignore'] });
    child.once('error', reject);
    child.stdin.on('error', () => {});
    child.stdin.end('调用 ' + skill + ' ' + task + ' 执行一次。仅按插件审批规则处理，禁止创建循环或修改后台调度配置。\n');
    child.once('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error('执行器退出', { cause: code }));
      }
    });
  });
}

export function createScheduler({ scan, busy, report, run = runAgent, retry = retryReply, read = readState, now = Date.now }) {
  let agent = 'off';
  let interval;
  let timer;
  let nextScan = Infinity;
  let nextTick = 0;
  let skipNextScan = false;
  let nextMessage = Infinity;
  let running = false;
  let failures = 0;
  let snapshot;

  function schedule() {
    clearTimeout(timer);
    if (running || agent === 'off') {
      return;
    }
    const due = Math.min(nextScan, nextMessage);
    timer = setTimeout(drain, Math.max(busy() ? 1000 : 0, due - now()));
    timer.unref();
  }

  function wake() {
    nextMessage = now();
    schedule();
  }

  function configure(mode, ms) {
    if (mode === agent && interval === ms) {
      return;
    }
    const changed = agent !== mode;
    agent = mode;
    interval = ms;
    nextScan = now() + (changed ? 0 : ms);
    if (changed) {
      failures = 0;
      nextMessage = now();
    }
    schedule();
  }

  async function drain() {
    clearTimeout(timer);
    if (running || agent === 'off' || busy()) {
      schedule();
      return;
    }
    running = true;
    const mode = agent;
    const inbox = nextMessage <= now();
    const scanning = !inbox && nextScan <= now();
    try {
      if (inbox) {
        nextMessage = Infinity;
        const messages = pendingChats(await read());
        const first = messages.find(m => !m.until || m.until <= now());
        if (first && agent === mode) {
          if (first.reply) {
            report('inbox', '本地重发钉钉回复');
            await retry(first.msgId);
          } else {
            report('inbox', '钉钉消息唤醒 ' + mode);
            await run(mode, 'inbox');
          }
          const left = pendingChats(await read());
          if (left.some(m => m.msgId === first.msgId && !(m.until > now()))) {
            throw new Error(first.reply ? '钉钉重发失败' : '消息未处理');
          }
          failures = 0;
          nextMessage = Math.min(nextMessage, ...left.map(m => m.until || now()));
        } else {
          nextMessage = Math.min(nextMessage, ...messages.map(m => m.until || now()));
        }
      } else if (scanning) {
        const skipTick = skipNextScan;
        skipNextScan = false;
        report('scan');
        try {
          const result = await scan();
          snapshot = { count: result.count, newBugs: result.newBugs, bugs: result.bugs.map(({ id }) => ({ id })) };
        } catch {
          report('scan', '后台采集未完成，请检查登录和扫描配置');
        }
        const state = await read();
        if (agent === mode && !busy() && nextMessage > now() && inspectionNeeded(state, Boolean(snapshot))) {
          if (!skipTick && now() >= nextTick) {
            skipNextScan = true;
            nextTick = now() + 15 * 60000;
            report('tick', '有待办或在途工单，唤醒 ' + mode);
            await run(mode, 'tick');
          } else {
            report('scan', '巡检间隔内，仅本地采集');
          }
        } else if (snapshot && nextMessage > now()) {
          report('scan', '扫描完成，无需调用模型');
        }
      }
    } catch (error) {
      if (inbox) {
        nextMessage = now() + Math.min(300000, 15000 * 2 ** Math.min(failures++, 5));
      }
      const reason = ['钉钉重发失败', '消息未处理'].includes(error?.message) ? error.message :
        Number.isInteger(error?.cause) ? '执行器退出码 ' + error.cause :
        ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code) ? '执行器启动失败 ' + error.code : '后台处理未完成';
      report(null, reason + '，保留待办');
    } finally {
      if (scanning && mode === agent) {
        nextScan = now() + interval;
      }
      snapshot = undefined;
      running = false;
      report(null);
      schedule();
    }
  }

  return { configure, wake, drain, get running() { return running; },
    takeSnapshot() {
      const value = snapshot;
      snapshot = undefined;
      return value;
    }
  };
}
