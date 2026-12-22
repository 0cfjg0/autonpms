import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('本地接手、验收失败转修复、关闭去重', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-queue-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  Object.assign(process.env, { AUTONPMS_HOME: home, NPMS_ARTIFACT_DIR: home, AUTOWONDER_WORKSPACE_ID: '9',
    NPMS_REPOSITORIES: '[]' });
  const { saveState, readState } = await import('../src/state-store.js');
  const { registerWorkitemQueue, withDeliveryLock } = await import('../src/workitem-queue.js');
  const lock = path.join(home, 'state.lock');
  await fs.writeFile(lock, 'test');
  const waiting = withDeliveryLock(() => 'saved', 3000);
  await new Promise(resolve => setTimeout(resolve, 100));
  await fs.unlink(lock);
  assert.equal(await waiting, 'saved');
  const { reportIssue } = await import('../src/workitem-health.js');
  const { validate } = await import('../src/validation.js');
  const tools = {};
  registerWorkitemQueue({ registerTool(name, schema, fn) { tools[name] = fn; } }, value => value);
  const ref = { id: '42', workspaceId: 9, workitemId: 12 };
  await saveState({ bugs: { 42: { id: '42', currentlyAssignedOpen: true, analysis: {
    workspaceId: 9, workitemId: 12, approval: { approved: true }, status: 'workitem-in-progress',
    acceptanceCriteria: ['通过'], targets: [{ id: 5, branch: 'main', name: 'test' }] } } } });
  const pending = { ...ref, kind: 'ABNORMAL', statusCategory: 'PENDING_DECISION',
    statusName: '验证中', reason: '测试完成待验收', revision: 'a' };
  const report = input => reportIssue(input, () => assert.fail('不应直接发送异常提醒'));
  assert.equal((await report(pending)).status, 'local-acceptance');
  assert.equal((await tools.workitem_queue()).local.length, 1);
  const submit = { ...ref, branch: 'fix/aw-12-demo', commits: [{ repoId: 5, sha: 'a'.repeat(40) }], evidence: 'check' };
  await assert.rejects(tools.submit_local_delivery({ ...submit, branch: 'fix/aw-123-demo' }), /不匹配/);
  await tools.submit_local_delivery(submit);
  assert.equal((await report(pending)).status, 'pending-validation');
  assert.equal((await validate('42')).status, 'local-repair');
  assert.equal((await report(pending)).status, 'local-repair');
  const close = { ...ref, templateId: 3, statusNodeId: 6, statusName: '已关闭' };
  await assert.rejects(tools.record_workitem_closed(close), /未确认/);
  const state = await readState();
  const bug = state.bugs[42];
  bug.currentlyAssignedOpen = false;
  bug.status = '已解决';
  bug.analysis.status = 'resolved';
  bug.analysis.resolvedAt = new Date().toISOString();
  await saveState(state);
  assert.deepEqual((await tools.workitem_queue()).close, [ref]);
  await tools.record_workitem_closed(close);
  assert.deepEqual((await tools.workitem_queue()).close, []);
});
