import { NpmsSession } from './npms-session.js';
import { planSummary } from './delivery-plan.js';
import { replyListener } from './dingtalk-stream.js';
import { createScheduler, runAgent } from './scheduler.js';
import http from 'node:http';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { config, refreshConfig, saveSettings } from './config.js';
import { address, entry, snapshot, stateFile } from './daemon-client.js';
import { readState } from './state-store.js';
import { decide } from './approval.js';
import { readFilters, saveFilters } from './bug-filters.js';

const assets = new Map([['/', 'text/html'], ['/panel.css', 'text/css'], ['/panel.js', 'text/javascript']]);

export function startServer() {
  const state = { instance: randomUUID(), pid: process.pid, started: Date.now(),
    busy: false, logs: [] };
  let run;
  let workerId;
  let heartbeat;
  let closing = false;
  let replyScope;
  const scheduler = createScheduler({
    async run(agent, task) {
      workerId = randomUUID();
      try {
        await runAgent(agent, task, workerId);
      } finally {
        if (run?.owner === workerId) {
          finish('执行器退出，巡检未完成');
        }
        workerId = null;
      }
    },
    scan: () => session.run('scan'),
    busy: () => closing || state.busy || session.busy,
    report(phase, message) {
      state.phase = phase;
      persist(message);
    }
  });
  const replies = replyListener(persist, scheduler.wake);
  function syncScheduler() {
    const ms = config.pollIntervalMs;
    const valid = Number.isInteger(ms) && ms >= 1000 && ms <= 2147483647;
    state.interval = valid ? ms : 300000;
    state.agent = valid && ['claude', 'codex'].includes(config.agent) ? config.agent : 'off';
    scheduler.configure(state.agent, state.interval);
  }
  function syncReplies() {
    try {
      state.dingTalkStream = replies.sync();
      syncScheduler();
      const scope = JSON.stringify([config.dingTalkReplies, config.dingTalkRobotCode, config.dingTalkUserIds]);
      if (scope !== replyScope) {
        replyScope = scope;
        scheduler.wake();
      }
    } catch {
      state.dingTalkStream = '连接异常';
    }
  }
  const session = new NpmsSession(info => {
    const changed = state.login?.status !== info.status;
    state.login = info;
    persist(changed ? 'NPMS ' + info.status : undefined);
  });

  function persist(message) {
    state.heartbeat = Date.now();
    if (message) {
      state.logs.unshift({ time: state.heartbeat, message });
      state.logs.length = Math.min(100, state.logs.length);
    }
    const temp = stateFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(temp, stateFile);
  }

  function finish(message) {
    state.last = { time: Date.now(), message };
    state.busy = false;
    run = null;
    persist(message);
  }

  async function shutdown() {
    closing = true;
    scheduler.configure('off', state.interval);
    clearInterval(heartbeat);
    replies.close();
    await session.close();
    state.pid = null;
    persist('管理服务退出');
    server.close();
  }

  function requireRun(params, owner, finishing = false) {
    if (!run || run.id !== params.get('runId') || run.owner !== owner || (run.finishing && !finishing)) {
      throw new Error('巡检编号或执行器不匹配，或已开始收尾');
    }
    state.sessionHeartbeat = Date.now();
    return run;
  }

  async function action(name, params, owner) {
    if (closing) {
      throw new Error('正在退出');
    }
    switch (name) {
      case 'filters': {
        const filters = readFilters();
        const patch = JSON.parse(params.get('filters'));
        for (const key of ['projectKeywords', 'excludeProjectKeywords', 'titleKeywords', 'excludeTitleKeywords',
          'timeField', 'startDate', 'endDate', 'recentDays']) {
          filters[key] = patch[key] ?? undefined;
        }
        saveFilters(filters);
        persist('扫描规则已更新');
        break;
      }
      case 'agent': {
        const mode = params.get('mode');
        if (!['off', 'claude', 'codex'].includes(mode) || process.env.AUTONPMS_AGENT !== undefined) {
          throw new Error('执行器无效或已由系统环境变量 AUTONPMS_AGENT 指定');
        }
        saveSettings({ AUTONPMS_AGENT: mode });
        syncScheduler();
        persist('后台调度已切换为 ' + state.agent);
        break;
      }
      case 'interval': {
        const interval = Number(params.get('ms'));
        if (!Number.isInteger(interval) || interval < 1000 || interval > 2147483647 || process.env.NPMS_POLL_INTERVAL_MS) {
          throw new Error('间隔需为 1000 至 2147483647 毫秒且未被系统环境变量覆盖');
        }
        saveSettings({ NPMS_POLL_INTERVAL_MS: interval });
        syncScheduler();
        persist('巡检间隔更新为 ' + interval / 1000 + ' 秒');
        break;
      }
      case 'approve':
      case 'reject': {
        const id = params.get('id');
        const version = params.get('version');
        if (!/^\d+$/.test(id) || !version) {
          throw new Error('缺少审批信息');
        }
        refreshConfig();
        await decide({ id, version, approved: name === 'approve' });
        persist('#' + id + (name === 'approve' ? ' 已批准，待插件建单' : ' 已拒绝建单'));
        break;
      }
      case 'begin':
        if (state.busy || state.phase === 'scan') {
          throw new Error('已有会话在巡检');
        }
        if (!params.get('runId') || (owner && owner !== workerId)) {
          throw new Error('缺少巡检编号或执行器已失效');
        }
        run = { id: params.get('runId'), owner };
        state.busy = true;
        state.runStarted = Date.now();
        state.sessionHeartbeat = state.runStarted;
        persist('会话开始巡检');
        break;
      case 'pulse':
      case 'prepare-finish':
      case 'finish':
        requireRun(params, owner, name === 'finish');
        if (name === 'prepare-finish') {
          run.finishing = true;
        }
        if (name === 'finish') {
          const total = Number(params.get('total'));
          const passed = Number(params.get('passed'));
          const summary = (total > 0 ? '，自动验收通过 ' + passed + '/' + total : '') +
            (run.npmsScanDeferred ? '，NPMS 缺陷采集待扫码' : '');
          finish((params.get('ok') === 'true' ? '会话巡检完成' : '会话巡检异常') + summary);
        }
        break;
      case 'shutdown':
        if (state.busy || session.busy || scheduler.running) {
          throw new Error('请等待当前会话巡检结束');
        }
        await shutdown();
        break;
      default:
        throw new Error('未知操作');
    }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const { host, origin } = req.headers;
    if ('http://' + host !== address || (origin && origin !== address)) {
      return res.writeHead(403).end();
    }
    try {
      if (req.url === '/favicon.ico') {
        return res.writeHead(204).end();
      }
      if (req.method === 'GET' && assets.has(req.url)) {
        const file = new URL('.' + (req.url === '/' ? '/panel.html' : req.url), import.meta.url);
        const bytes = fs.readFileSync(file);
        return res.writeHead(200, { 'Content-Type': assets.get(req.url) + '; charset=utf-8' }).end(bytes);
      }
      const key = req.headers['x-autonpms'];
      const url = new URL(req.url, address);
      const status = req.method === 'GET' && url.pathname === '/api/status';
      if (!url.pathname.startsWith('/api/') || (!status && req.method !== 'POST') ||
          (key !== state.instance && !(status && key === 'panel'))) {
        return res.writeHead(403).end();
      }
      res.setHeader('Content-Type', 'application/json');
      if (!status) {
        const name = url.pathname.slice(5);
        const owner = req.headers['x-autonpms-worker'] || null;
        if (name === 'scanned') {
          const current = requireRun(url.searchParams, owner);
          return res.end(JSON.stringify({ instance: state.instance, ids: current.ids || [] }));
        }
        if (['login', 'scan', 'check', 'snapshot', 'resolve'].includes(name) && !closing) {
          const current = name === 'scan' && url.searchParams.has('runId') ? requireRun(url.searchParams, owner) : null;
          if (current) {
            current.ids = null;
            current.scanning = true;
            current.npmsScanDeferred = false;
          }
          try {
            const cached = current && state.phase === 'tick' ? scheduler.takeSnapshot() : null;
            const result = cached ?? await session.run(name, url.searchParams.get('ids')?.split(','));
            if (current) {
              requireRun(url.searchParams, owner).ids = result.bugs.map(bug => bug.id);
            }
            return res.end(JSON.stringify({ instance: state.instance, result, login: state.login }));
          } catch (error) {
            if (/登录态失效|等待钉钉扫码/.test(error.message)) {
              if (current) {
                current.npmsScanDeferred = true;
              }
              return res.writeHead(409).end(JSON.stringify({ error: error.message, code: 'NPMS_LOGIN_REQUIRED' }));
            }
            throw error;
          } finally {
            if (current) {
              current.scanning = false;
            }
          }
        }
        await action(name, url.searchParams, owner);
        if (name === 'prepare-finish') {
          return res.end(JSON.stringify({ instance: state.instance, npmsScanDeferred: Boolean(run.npmsScanDeferred) }));
        }
      }
      const data = await readState().catch(() => ({ bugs: {}, warning: '缺陷状态读取失败' }));
      const counts = {};
      const bugs = Object.values(data.bugs).map(bug => {
        const a = bug.analysis;
        const stage = a?.status || (bug.currentlyAssignedOpen ? 'pending-analysis' : 'history');
        counts[stage] = (counts[stage] || 0) + 1;
        return { id: bug.id, title: bug.title, stage, branch: a?.developmentBranch, workitem: a?.workitemId,
          summary: a?.summary, feedback: a?.feedbackSummary, issue: a?.issue, reproductionSteps: a?.reproductionSteps, repositories: a?.targets ?? a?.repositories, criteria: a?.acceptanceCriteria, uncertainties: a?.uncertainties,
          validation: a?.validation?.summary, report: a?.validation?.documentPath,
          plan: a?.plan ? planSummary(a.plan, a.targets) : [] };
      });
      let filters;
      try {
        filters = readFilters();
      } catch {
        data.warning = '扫描规则格式有误，请检查 NPMS_BUG_FILTERS';
      }
      res.end(JSON.stringify({ ...state, filters, address, service: state.pid ? 'online' : 'offline',
        version: data.updatedAt, warning: data.warning, bugs, counts }));
    } catch (error) {
      res.writeHead(409).end(JSON.stringify({ error: error.message }));
    }
  });

  // 由操作系统独占本机端口，只有绑定成功的进程才写心跳。
  server.listen(config.daemonPort, '127.0.0.1', () => {
    fs.mkdirSync(config.settingsDir, { recursive: true });
    const previous = snapshot();
    state.logs = previous.logs;
    state.last = previous.last;
    state.interval = config.pollIntervalMs;
    if (!Number.isInteger(state.interval) || state.interval < 1000 || state.interval > 2147483647) {
      throw new Error('巡检间隔配置无效');
    }
    syncReplies();
    persist('管理服务启动');
    heartbeat = setInterval(() => {
      syncReplies();
      if (run && (run.owner || run.scanning)) {
        state.sessionHeartbeat = Date.now();
      }
      if (run && (Date.now() - state.sessionHeartbeat > 15 * 60000 || Date.now() - state.runStarted > 3600000)) {
        finish('巡检会话失联');
      } else {
        persist();
      }
    }, 15000);
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  });
  return server;
}

if (process.argv[1] === entry) {
  startServer();
}
