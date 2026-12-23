import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

test('隔离验证调度、心跳、审批和本机访问限制', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-test-'));
  Object.assign(process.env, {
    AUTONPMS_HOME: home, AUTONPMS_PORT: '27329', NPMS_ARTIFACT_DIR: home,
    AUTOWONDER_WORKSPACE_ID: '1', AUTOWONDER_AGENT_ID: '2'
  });
  process.env.NPMS_REPOSITORIES = JSON.stringify([{ path: 'demo', branch: 'main' }]);
  process.env.DINGTALK_REPLIES = 'false';
  delete process.env.NPMS_POLL_INTERVAL_MS;
  delete process.env.AUTONPMS_AGENT;
  delete process.env.NPMS_BUG_FILTERS;
  const { startServer } = await import('../src/daemon.js');
  const { manage, health, address, snapshot } = await import('../src/daemon-client.js');
  const { saveState, readState } = await import('../src/state-store.js');
  const server = startServer();
  await once(server, 'listening');
  t.after(async () => {
    await manage('shutdown');
    await fs.rm(home, { recursive: true });
  });
  const initial = await manage('status');
  assert.equal(initial.busy, false);
  assert.equal(initial.agent, 'off');
  assert.equal(health({ ...initial, heartbeat: 1 }), 'stale');
  const post = (route, origin = address) => fetch(address + '/api/' + route, {
    method: 'POST', headers: { origin, 'X-Autonpms': initial.instance }
  });
  assert.equal((await post('start', 'https://example.com')).status, 403);
  assert.equal((await fetch(address + '/api/start', { method: 'POST' })).status, 403);
  assert.equal((await post('interval?ms=1000')).status, 200);
  const saveRules = filters => post('filters?' + new URLSearchParams({ filters: JSON.stringify(filters) }));
  assert.equal((await saveRules({ projectKeywords: ['教务'], recentDays: 7 })).status, 200);
  assert.equal((await manage('status')).filters.recentDays, 7);
  assert.equal((await saveRules({ recentDays: -1 })).status, 409);
  assert.equal((await saveRules({})).status, 200);
  assert.deepEqual((await manage('status')).filters, {});
  await assert.rejects(manage('start'));
  await manage('begin?runId=first');
  assert.equal((await post('agent?mode=invalid')).status, 409);
  assert.equal((await manage('agent?mode=codex')).agent, 'codex');
  assert.equal((await manage('agent?mode=off')).agent, 'off');
  await assert.rejects(manage('begin?runId=second'));
  await assert.rejects(manage('finish?runId=second'));
  await manage('pulse?runId=first');
  assert.equal(snapshot().busy, true);
  await manage('finish?runId=first&ok=true');
  assert.equal(snapshot().busy, false);
  assert.equal(snapshot().last.message, '会话巡检完成');
  await saveState({ bugs: { 123: { id: '123', analysis: {
    status: 'awaiting-create-approval', notification: { sent: true }, targetWorkspaceId: 1, targets: [{ id: 5, name: 'demo', branch: 'main' }]
  } } } });
  const version = (await readState()).updatedAt;
  assert.equal((await post('approve?id=123&version=old')).status, 409);
  assert.equal((await post('approve?id=123&version=' + version)).status, 200);
  assert.equal((await readState()).bugs[123].analysis.status, 'create-approved');
  assert.equal((await post('approve?id=123&version=' + version)).status, 409);
});
