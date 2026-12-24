import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';

test('钉钉分仓审批、全部合并、复查与 NPMS 已解决回写', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'merge-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  Object.assign(process.env, { AUTONPMS_HOME: home, NPMS_ARTIFACT_DIR: home, DINGTALK_REPLIES: 'true',
    DINGTALK_USER_IDS: 'user', DINGTALK_ROBOT_CODE: 'bot', AUTOWONDER_WORKSPACE_ID: '1' });
  const { config } = await import('../src/config.js');
  const { registerMerge, notifyPull } = await import('../src/merge.js');
  const { enqueueReply, registerInbox } = await import('../src/dingtalk-inbox.js');
  const { resolveMerged } = await import('../src/npms-session.js');
  const { NpmsBrowser } = await import('../src/npms-browser.js');
  const { readState, saveState } = await import('../src/state-store.js');
  const tools = {};
  registerMerge({ registerTool(name, schema, fn) { tools[name] = fn; } }, value => value);
  const pulls = {};
  for (const repoId of [41, 42]) {
    const pull = { id: '1', repoId, server: 'cnb', repo: 'team/' + repoId, commit: 'a'.repeat(40),
      number: 12, head: 'fix/test', base: 'main', url: 'https://cnb.cool/team/' + repoId + '/-/pulls/12' };
    await notifyPull(pull, async message => {
      assert.match(message.text, /全部合并/);
      return { sent: true };
    });
    pulls[repoId] = pull;
  }
  const href = new URL('/index.php?m=bug&f=view&bugID=1', config.npmsUrl).href;
  await saveState({ bugs: { 1: { id: '1', href, analysis: { status: 'pending-merge-approval',
    workspaceId: 1, workitemId: 11971, approval: { approved: true }, delivery: { statusCategory: 'DONE' },
    targets: [41, 42].map(id => ({ id, branch: 'main' })), developmentBranch: 'fix/test',
    validation: { passed: true, pulls } } } } });
  registerInbox({ registerTool(name, schema, fn) { tools[name] = fn; } }, value => value, async () => ({ sent: true }));
  const reply = (content, msgId, createAt = Date.now()) => enqueueReply({ conversationType: '1',
    msgtype: 'text', robotCode: 'bot', senderStaffId: 'user', senderCorpId: 'corp', chatbotCorpId: 'corp',
    createAt, msgId, text: { content } });
  const next = () => tools.next_dingtalk_message({});
  const finish = ticket => tools.reply_dingtalk_message({ ticket, text: '已处理' });
  const apply = (ticket, merge) => tools.apply_dingtalk_decision({ ticket, merge, approve: [], reject: [] });
  await reply('全部合并', 'old', 1);
  const old = await next();
  assert.deepEqual(old.merges, []);
  await assert.rejects(apply(old.ticket, ['41!12']), /范围/);
  await finish(old.ticket);
  await reply('合并 12', 'ambiguous');
  const ambiguous = await next();
  assert.deepEqual(ambiguous.merges.map(m => m.key), ['41!12', '42!12']);
  await assert.rejects(apply(ambiguous.ticket, ['12']), /范围/);
  await finish(ambiguous.ticket);
  await reply('只合第一个', 'one');
  const one = await next();
  await apply(one.ticket, ['41!12']);
  await finish(one.ticket);
  assert.equal(await reply('全部合并', 'one'), null);
  const [first] = (await tools.merge_queue()).tasks;
  await assert.rejects(tools.record_merged_pull({ ...first, merged: true, commit: 'changed' }), /不一致/);
  assert.equal((await tools.record_merged_pull({ ...first, merged: true })).resolve, false);
  assert.deepEqual(await resolveMerged({}), []);
  await reply('剩下的也合并', 'two');
  const two = await next();
  assert.deepEqual(two.merges.map(m => m.key), ['42!12']);
  await apply(two.ticket, ['42!12']);
  await finish(two.ticket);
  const [second] = (await tools.merge_queue()).tasks;
  assert.equal((await tools.record_merged_pull({ ...second, merged: true })).resolve, true);
  assert.ok((await resolveMerged({ async resolveBug() { throw new Error('登录失效'); } }))[0].error);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const npms = new NpmsBrowser();
  npms.context = await browser.newContext();
  let posts = 0;
  await npms.context.route('**/*', route => {
    const request = route.request();
    const url = 'https://autowonder.newcapec.cn/workitems/11971';
    if (request.method() === 'POST') {
      const fields = new URLSearchParams(request.postData());
      assert.equal(fields.get('resolution'), 'fixed');
      assert.equal(fields.get('comment'), 'AutoWonder 工单：' + url);
      assert.equal(fields.get('resolvedBuild'), '8');
      assert.equal(fields.get('resolvedHours'), '0.5');
      assert.equal(fields.get('bugCause'), '测试原因');
      posts++;
    }
    const body = request.url() === href ?
      '<table><tr><td>Bug状态</td><td>' + (posts ? '已解决' : '激活') +
      '</td></tr></table><a href="?m=bug&f=resolve&bugID=1">解决</a>' + (posts ? url : '') :
      '<form method="post"><textarea name="comment"></textarea><select name="resolution"><option value="fixed">已修复</option></select>' +
      '<select name="resolvedBuild"><option></option><option disabled>停用</option><option value="8">主干</option><option>V8.0</option></select>' +
      '<input name="resolvedHours"><input name="bugCause"><button id="submit">保存</button></form>';
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  assert.match((await resolveMerged(npms))[0].error, /工单执行时长/);
  assert.equal(posts, 0);
  const state = await readState();
  const a = state.bugs[1].analysis;
  a.resolution = { id: '1', workitemId: 11971, hours: 0.5, cause: '测试原因' };
  await saveState(state);
  assert.deepEqual(await resolveMerged(npms), [{ id: '1', status: '已解决' }]);
  assert.deepEqual(await resolveMerged(npms), []);
  assert.equal(posts, 1);
  assert.equal((await readState()).bugs[1].analysis.status, 'resolved');
  assert.equal((await readState()).bugs[1].analysis.resolution.build, '主干');
  const resolved = await readState();
  resolved.bugs[1].analysis.resolution.pendingCause = '点击监听重复绑定';
  await saveState(resolved);
  let cause = '人工更新';
  let updates = 0;
  await npms.context.route('**/*', route => {
    const req = route.request();
    if (req.method() === 'POST') {
      updates++;
      cause = new URLSearchParams(req.postData()).get('bugCause');
    }
    const body = req.url() === href ?
      'https://autowonder.newcapec.cn/workitems/11971<a href="?m=bug&f=edit&bugID=1">编辑</a>' :
      '<form method="post"><input name="status" value="resolved"><input name="resolution" value="fixed">' +
      '<select name="resolvedBuild"><option>主干</option></select><input name="resolvedHours" value="0.5">' +
      '<input name="bugCause" value="' + cause + '"><button type="submit">保存</button></form>';
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  assert.match((await resolveMerged(npms))[0].error, /人工修改/);
  assert.equal(updates, 0);
  cause = '测试原因';
  assert.equal((await resolveMerged(npms))[0].corrected, true);
  assert.equal(cause, '点击监听重复绑定');
  assert.deepEqual(await resolveMerged(npms), []);
  assert.equal(updates, 1);
  const { gitTarget } = await import('../src/pull-requests.js');
  registerMerge({ registerTool(name, schema, fn) { tools[name] = fn; } }, value => value, gitTarget);
  execFileSync('git', ['init', '--quiet', home]);
  execFileSync('git', ['-C', home, 'remote', 'add', 'origin', 'https://cnb.cool/team/demo.git']);
  config.repositories = JSON.stringify([{ repoId: 41, path: home }]);
  a.status = 'workitem-decision';
  delete a.validation;
  a.targets = [{ id: 41, name: 'demo', branch: 'main' }];
  await saveState(state);
  const external = { id: '1', repoId: 41, number: 7, repo: 'team/demo', headRepo: 'team/demo',
    head: 'fix/external', base: 'main', commit: 'a'.repeat(40), mergedAt: new Date().toISOString(),
    merged: true, body: 'NPMS #1 · AutoWonder #11971' };
  await assert.rejects(tools.reconcile_merged_pull({ ...external, body: 'NPMS #11 · AutoWonder #11971' }), /关联/);
  await assert.rejects(tools.reconcile_merged_pull({ ...external, base: 'wrong' }), /不匹配/);
  const git = (...args) => execFileSync('git', ['-C', home, '-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args],
    { encoding: 'utf8', input: '' }).trim();
  const tree = git('mktree');
  const original = git('commit-tree', tree, '-m', 'original');
  const updated = git('commit-tree', tree, '-p', original, '-m', 'updated');
  a.validation = { pulls: { 41: { ...external, commit: original } } };
  await saveState(state);
  await assert.rejects(tools.reconcile_merged_pull({ ...external, commit: updated }));
  git('update-ref', 'refs/remotes/origin/main', updated);
  await assert.rejects(tools.reconcile_merged_pull({ ...external, commit: updated, body: '' }), /关联/);
  assert.ok((await tools.reconcile_merged_pull({ ...external, commit: updated })).resolve);
  assert.equal((await readState()).bugs[1].analysis.validation.pulls[41].commit, original);
  delete a.validation;
  state.bugs[1].detail = { source: { latestFeedback: '2026-12-23 15:48:25, 由 测试 激活。' } };
  a.createdAt = '2026-12-21T09:00:00Z';
  await saveState(state);
  await assert.rejects(tools.reconcile_merged_pull(external), /不匹配/);
  delete state.bugs[1].detail;
  delete a.createdAt;
  await saveState(state);
  assert.ok((await tools.reconcile_merged_pull(external)).resolve);
  assert.deepEqual((await tools.merge_queue()).resolve, ['1']);
});
