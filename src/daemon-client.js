import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';

export const stateFile = path.join(config.settingsDir, 'daemon.json');
export const address = 'http://127.0.0.1:' + config.daemonPort;
export const entry = fileURLToPath(new URL('./daemon.js', import.meta.url));

export function snapshot() {
  if (!fs.existsSync(stateFile)) {
    return { logs: [] };
  }
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}

export function health(state) {
  if (!state.pid) {
    return 'offline';
  }
  try {
    process.kill(state.pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') {
      return 'offline';
    }
    return 'unknown';
  }
  return Date.now() - state.heartbeat > 60000 ? 'stale' : 'online';
}

async function request(action, state) {
  const response = await fetch(address + '/api/' + action, {
    method: action === 'status' ? 'GET' : 'POST',
    headers: { 'X-Autonpms': state.instance },
    redirect: 'error',
    signal: AbortSignal.timeout(['login', 'scan', 'check', 'snapshot', 'resolve'].includes(action.split('?')[0]) ? 1800000 : 2500)
  });
  const data = await response.json();
  if (!response.ok || data.instance !== state.instance) {
    throw new Error(data.error || '管理端口被其他服务占用');
  }
  return data;
}

export async function manage(action) {
  let state = snapshot();
  if (['status', 'logs'].includes(action)) {
    if (action === 'logs') {
      return state.logs;
    }
    let service = health(state);
    if (service === 'online' || service === 'unknown') {
      try {
        const { bugs, logs, ...status } = await request('status', state);
        return status;
      } catch {
        service = 'unreachable';
      }
    }
    const stopped = service === 'offline';
    return { ...state, logs: undefined, service, busy: stopped ? false : null, address };
  }
  if (['offline', 'stale'].includes(health(state))) {
    if (action === 'shutdown') {
      return manage('status');
    }
    if (!['panel', 'login', 'scan', 'check', 'snapshot'].includes(action) && !action.startsWith('begin?')) {
      throw new Error('管理服务未启动');
    }
    const child = spawn(process.execPath, [entry], {
      detached: true, windowsHide: true, stdio: 'ignore', cwd: path.dirname(config.settingsDir)
    });
    let failure;
    child.on('error', error => { failure = error; });
    child.unref();
    for (let i = 0; i < 50; i++) {
      await delay(100);
      state = snapshot();
      if (health(state) === 'online' || failure) {
        break;
      }
    }
    if (failure || health(state) !== 'online') {
      throw failure || new Error('管理服务启动失败，请检查端口或运行 node src/daemon.js 查看错误');
    }
  }
  const { bugs, logs, ...status } = await request(action === 'panel' ? 'status' : action, state);
  return status;
}
