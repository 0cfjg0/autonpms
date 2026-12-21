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
  const { saveState, readState } = await import('../src/state-store.js');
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
  const record = statusCategory => call('record_workitem_status', { id: '42', statusCategory });
  await saveState({ bugs: { 42: { id: '42', analysis: { workitemId: 12, workspaceId: 9,
    status: 'workitem-in-progress', delivery: { statusCategory: 'IN_PROGRESS' } } } } });
  await assert.rejects(reportIssue({ ...issue, workspaceId: 10 }), /不符/);
  await assert.rejects(reportIssue({ ...issue, recovery: { closed: true } }), /开放/);
  const retry = await call('report_workitem_issue', issue);
  assert.deepEqual(retry.action, { workitemId: 12, workspaceId: 9, action: 'retry', dispatchId: 7 });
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
  await record('DONE');
  const deleted = await call('report_workitem_issue', { id: '42', workitemId: 12, workspaceId: 9,
    kind: 'DELETED', reason: '平台确认已删除' });
  assert.equal(deleted.status, 'workitem-deleted');
  assert.equal(deleted.workitemId, 12);
  await assert.rejects(record('DONE'), /已删除/);
  assert.deepEqual(await validatePending(), []);
});
