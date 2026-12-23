import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { createScheduler, inspectionNeeded } from '../src/scheduler.js';

Object.assign(config, { autoWonderWorkspaceId: 1, dingTalkReplies: true,
  dingTalkRobotCode: 'bot', dingTalkUserIds: ['user'] });
const message = msgId => ({ msgId, sender: 'user', robotCode: 'bot', corp: 'company' });

function setup(t, overrides = {}) {
  const state = { bugs: {}, inbox: [] };
  const calls = [];
  let time = 1000;
  const scheduler = createScheduler({ now: () => time, busy: () => false, read: async () => state,
    report() {}, scan: async () => {
      calls.push('scan');
      return { count: 1, newBugs: 0, bugs: [{ id: '1', detail: 'private' }] };
    },
    run: async (agent, task) => { calls.push(task); }, ...overrides });
  t.after(() => scheduler.configure('off', 300000));
  scheduler.configure('claude', 300000);
  return { scheduler, state, calls, advance: ms => { time += ms; } };
}

test('空闲和待审批只在本机扫描，有任务才唤醒模型并仅复用一次快照', async t => {
  const { scheduler, calls, state, advance } = setup(t, { run: async (agent, task) => {
    calls.push(task, scheduler.takeSnapshot(), scheduler.takeSnapshot());
  } });
  await scheduler.drain();
  await scheduler.drain();
  state.bugs[1] = { currentlyAssignedOpen: true, analysis: { status: 'awaiting-create-approval' } };
  advance(300000);
  await scheduler.drain();
  assert.deepEqual(calls, ['scan', 'scan']);
  delete state.bugs[1].analysis;
  advance(300000);
  await scheduler.drain();
  assert.deepEqual(calls.slice(2), ['scan', 'tick', { count: 1, newBugs: 0, bugs: [{ id: '1' }] }, undefined]);
});

test('启动恢复积压，同人消息等待租约，忙时合并唤醒，关闭后不再执行', async t => {
  let busy = true;
  const { scheduler, calls, state, advance } = setup(t, { busy: () => busy,
    run: async (agent, task) => {
      calls.push(task);
      state.inbox.shift();
      scheduler.wake();
      await scheduler.drain();
    } });
  state.inbox.push({ ...message('a'), until: 2000 }, message('b'));
  await scheduler.drain();
  busy = false;
  await scheduler.drain();
  await scheduler.drain();
  assert.deepEqual(calls, ['scan']);
  advance(1000);
  await scheduler.drain();
  assert.deepEqual(calls, ['scan', 'inbox']);
  await scheduler.drain();
  scheduler.configure('off', 300000);
  state.inbox.push(message('c'));
  scheduler.wake();
  await scheduler.drain();
  assert.deepEqual(calls, ['scan', 'inbox', 'inbox']);
});

test('执行器无进展按退避间隔重试，过期租约不会造成忙循环', async t => {
  const { scheduler, state, calls, advance } = setup(t);
  await scheduler.drain();
  await scheduler.drain();
  state.inbox.push({ ...message('a'), until: 900 });
  scheduler.wake();
  await scheduler.drain();
  advance(14999);
  await scheduler.drain();
  assert.deepEqual(calls, ['scan', 'inbox']);
  advance(1);
  await scheduler.drain();
  advance(15000);
  await scheduler.drain();
  assert.deepEqual(calls, ['scan', 'inbox', 'inbox']);
});

test('采集失败不使用旧缺陷建单，仍处理在途和待关闭工单', async t => {
  const { state, calls, scheduler, advance } = setup(t, { scan: async () => { throw new Error('expired'); } });
  state.bugs[1] = { currentlyAssignedOpen: true };
  await scheduler.drain();
  await scheduler.drain();
  assert.deepEqual(calls, []);
  const analysis = { status: 'workitem-in-progress', workitemId: 10, workspaceId: 1 };
  state.bugs[1].analysis = analysis;
  advance(300000);
  await scheduler.drain();
  assert.deepEqual(calls, ['tick']);
  analysis.status = 'resolved';
  assert.equal(inspectionNeeded(state), true);
  analysis.workitemClosedAt = '2026-01-01';
  assert.equal(inspectionNeeded(state), false);
});
