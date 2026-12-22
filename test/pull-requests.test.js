import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

test('验收后按工作空间分支发起 CNB 评审并去重', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-pull-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const repos = [{ path: home, repoId: 42, branch: 'other' }];
  Object.assign(process.env, { AUTONPMS_HOME: home, NPMS_ARTIFACT_DIR: home, NPMS_REPOSITORIES: JSON.stringify(repos) });
  const { gitTarget, pendingPulls, registerPulls } = await import('../src/pull-requests.js');
  const { readState, saveState } = await import('../src/state-store.js');
  const remote = gitTarget('https://user:secret@cnb.cool/team/group/demo.git', repos[0]);
  assert.deepEqual(remote, { host: 'cnb.cool', server: 'cnb', repo: 'team/group/demo' });
  assert.equal(gitTarget('git@cnb.cool:team/demo.git', { gitMcp: false }), null);
  assert.equal(gitTarget('https://other.example/team/demo', {}), null);
  const branch = 'fix/aw-12-test';
  const validation = { branch, passed: false, sources: [{ path: home, remote, commit: 'a'.repeat(40) }] };
  const bugs = { 1: { id: '1', title: '排课', analysis: { validation, status: 'pending-merge-approval',
    workitemId: 12, workspaceId: 1, approval: { approved: true }, developmentBranch: branch,
    delivery: { statusCategory: 'DONE' }, targets: [{ id: 42, name: 'demo', branch: 'develop' }] } } };
  assert.deepEqual(pendingPulls(bugs, repos), []);
  validation.passed = true;
  const [task] = pendingPulls(bugs, repos);
  assert.equal(task.base, 'develop');
  assert.equal(task.head, branch);
  await saveState({ bugs });
  let record;
  registerPulls({ registerTool(name, schema, handler) { record = handler; } }, value => value, async () => ({ sent: true }));
  const input = { ...task, number: 5, url: 'https://cnb.cool/team/group/demo/-/pulls/5' };
  await assert.rejects(record({ ...input, base: 'main' }), /不一致/);
  await assert.rejects(record({ ...input, repo: 'team/other' }), /不一致/);
  assert.equal((await record(input)).number, 5);
  assert.deepEqual(pendingPulls((await readState()).bugs, repos), []);
  await assert.rejects(record(input), /已记录/);
});
