import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('工单删除、原轮次恢复、故障提醒及去重', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-health-'));
  Object.assign(process.env, { AUTONPMS_HOME: home, NPMS_ARTIFACT_DIR: home });
  const { saveState, readState, saveBugSnapshot } = await import('../src/state-store.js');
  const { reportIssue } = await import('../src/workitem-health.js');
  const { validatePending } = await import('../src/validation.js');
  const client = new Client({ name: 'health-test', version: '1' });
  t.after(async () => {
    await client.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['src/mcp-server.js'], env: process.env
  }));
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    if (response.isError) {
      throw new Error(response.content[0].text);
    }
    return JSON.parse(response.content[0].text);
  };
  const issue = { id: '42', workitemId: 12, workspaceId: 9, kind: 'ABNORMAL',
    statusCategory: 'IN_PROGRESS', reason: '执行器异常', recovery: { closed: false, executions: [
      { dispatchId: 7, status: 'FAILED', retryable: true, resumeMode: null },
      { dispatchId: 8, status: 'FAILED', retryable: true, resumeMode: 'COMMENT_INTERACTION' }
    ] } };
  const record = statusCategory => call('record_workitem_status', {
    id: '42', workitemId: 12, workspaceId: 9, statusCategory, health: 'NORMAL'
  });
  await saveState({ bugs: { 42: { id: '42', analysis: { workitemId: 12, workspaceId: 9,
    status: 'workitem-in-progress', delivery: { statusCategory: 'IN_PROGRESS' } } } } });
  await assert.rejects(reportIssue({ ...issue, workspaceId: 10 }), /不符/);
  await assert.rejects(reportIssue({ ...issue, recovery: { closed: true } }), /开放/);
  const automatic = () => call('record_workitem_status', issue);
  assert.ok((await call('record_workitem_status', { ...issue, manualPause: true })).skipped);
  const retry = await automatic();
  assert.deepEqual(retry.action, { workitemId: 12, workspaceId: 9, action: 'retry', dispatchId: 7 });
  assert.equal((await automatic()).action, undefined);
  const queued = await call('record_workitem_status', { ...issue, recovery: { closed: false,
    executions: [{ dispatchId: 9, status: 'QUEUED', resumeMode: 'RECOVERY' }] } });
  assert.equal(queued.status, 'workitem-recovering');
  const running = await call('record_workitem_status', { ...issue, recovery: { closed: false,
    executions: [{ dispatchId: 9, status: 'RUNNING', resumeMode: 'RECOVERY' }] } });
  assert.equal(running.status, 'workitem-recovering');
  assert.equal((await readState()).bugs[42].analysis.issue.dispatchId, 7);
  assert.equal((await record('IN_PROGRESS')).status, 'workitem-in-progress');
  assert.ok((await readState()).bugs[42].analysis.lastIssue.resolvedAt);

  let sends = 0;
  const notify = async message => {
    assert.match(message.text, /执行器异常/);
    sends++;
    return { sent: sends > 1 };
  };
  assert.equal((await reportIssue(issue, notify)).status, 'workitem-recovering');
  assert.equal(sends, 0);
  const failure = await reportIssue({ ...issue, kind: 'RETRY_FAILED' }, notify);
  assert.equal(failure.status, 'workitem-abnormal');
  assert.ok(failure.issue.notificationError);
  assert.ok((await reportIssue(issue, notify)).issue.notifiedAt);
  await reportIssue(issue, notify);
  assert.equal(sends, 2);
  await record('IN_PROGRESS');
  const blocked = await reportIssue({ ...issue, recovery: { closed: false, executions: [] } }, notify);
  assert.equal(blocked.status, 'workitem-abnormal');
  assert.equal(sends, 3);
  await record('IN_PROGRESS');
  const state = await readState();
  Object.assign(state.bugs[42].analysis, {
    approval: { approved: true, at: new Date().toISOString() }, assignedAgentId: 2, targetWorkspaceId: 9,
    targets: [{ id: 5, name: 'remote', branch: 'develop' }], developmentBranch: 'fix/aw-12-schedule',
    acceptanceCriteria: ['正常'], summary: '排课',
    plan: { sdlcId: 11475, agentId: 2, branchPattern: 'fix/aw-{workitemId}-{slug}', slug: 'schedule',
      baselines: [{ repoId: 5, baseCommit: 'b'.repeat(40), existingFix: false, finding: '未修复' }],
      qa: { applicable: false, source: '测试', justification: '本地验收' } }
  });
  await saveState(state);
  const pending = { ...issue, statusCategory: 'PENDING_DECISION', sdlcId: 11475,
    recovery: { closed: false, executions: [{ dispatchId: 7, status: 'SUCCEEDED', resumeMode: null, retryable: false }] },
    documents: [{ name: 'acceptance.md' }, { name: 'qa-config.md' }] };
  const active = await call('record_workitem_status', { ...pending, handoff: 'accept', revision: '9',
    recovery: { closed: false, executions: [{ dispatchId: 9, status: 'RUNNING', resumeMode: null }] } });
  assert.match(active.skipped, /排队或运行/);
  assert.equal((await readState()).bugs[42].analysis.localTask, undefined);
  const supplement = await reportIssue(pending, notify);
  assert.deepEqual(supplement.upload.files.map(f => f.filename), ['implementation-plan.md']);
  assert.equal(sends, 3);
  pending.documents.push({ name: 'implementation-plan.md' });
  assert.equal((await reportIssue(pending, notify)).status, 'workitem-decision');
  assert.equal((await reportIssue({ ...pending, recovery: issue.recovery }, notify)).action, undefined);
  assert.equal(sends, 4);
  await record('DONE');
  const deleted = await call('report_workitem_issue', { id: '42', workitemId: 12, workspaceId: 9,
    kind: 'DELETED', reason: '平台确认已删除' });
  assert.equal(deleted.status, 'workitem-deleted');
  assert.equal(deleted.workitemId, 12);
  await assert.rejects(record('DONE'), /已删除/);
  assert.deepEqual(await validatePending(), []);

  await saveBugSnapshot([], { complete: true });
  assert.equal((await readState()).bugs[42].analysis.status, 'workitem-deleted');
  const open = { id: '42', status: '激活', detail: { status: '激活' } };
  await saveBugSnapshot([open]);
  await saveBugSnapshot([open]);
  const restored = (await readState()).bugs[42];
  assert.equal(restored.analysis, undefined);
  assert.deepEqual(restored.deletedWorkitems.map(item => item.workitemId), [12]);
  const listed = await call('list_bugs');
  assert.equal(listed.bugs[0].analysisStatus, 'pending-analysis');
  assert.equal(listed.bugs[0].workitemId, undefined);

  restored.analysis = { workspaceId: 9, workitemId: 13, status: 'workitem-in-progress',
    approval: { approved: true }, claimedAt: 'previous' };
  await saveState({ bugs: { 42: restored } });
  const requeued = await reportIssue({ ...issue, workitemId: 13, kind: 'DELETED' }, notify, new Set(['42']));
  assert.equal(requeued.status, 'pending-analysis');
  const again = (await readState()).bugs[42];
  assert.equal(again.analysis, undefined);
  assert.deepEqual(again.deletedWorkitems.map(item => item.workitemId), [12, 13]);
  assert.equal(again.deletedWorkitems[1].approval.approved, true);
  again.analysis = { workitemId: 14, status: 'workitem-canceled' };
  await saveState({ bugs: { 42: again } });
  await saveBugSnapshot([open]);
  assert.equal((await readState()).bugs[42].analysis.status, 'workitem-canceled');
});
