import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';

test('钉钉分仓审批、全部合并、复查与 NPMS 已解决回写', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'merge-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  Object.assign(process.env, { AUTONPMS_HOME: home, NPMS_ARTIFACT_DIR: home, DINGTALK_REPLIES: 'true',
    DINGTALK_USER_IDS: 'user', DINGTALK_ROBOT_CODE: 'bot', AUTOWONDER_WORKSPACE_ID: '1' });
  const { config } = await import('../src/config.js');
  const { registerMerge, notifyPull } = await import('../src/merge.js');
  const { decideFromDingTalk } = await import('../src/approval.js');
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
    workspaceId: 1, approval: { approved: true }, delivery: { statusCategory: 'DONE' },
    targets: [41, 42].map(id => ({ id, branch: 'main' })), developmentBranch: 'fix/test',
    validation: { passed: true, pulls } } } } });
  const reply = (content, msgId, createAt = Date.now()) => decideFromDingTalk({ conversationType: '1',
    msgtype: 'text', robotCode: 'bot', senderStaffId: 'user', senderCorpId: 'corp', chatbotCorpId: 'corp',
    createAt, msgId, text: { content } });
  assert.deepEqual((await reply('全部合并', 'old', 1)).ids, []);
  assert.deepEqual((await reply('合并 12', 'ambiguous')).ids, []);
  assert.deepEqual((await reply('合并 41!12', 'one')).ids, ['41!12']);
  assert.equal(await reply('全部合并', 'one'), null);
  const [first] = (await tools.merge_queue()).tasks;
  await assert.rejects(tools.record_merged_pull({ ...first, merged: true, commit: 'changed' }), /不一致/);
  assert.equal((await tools.record_merged_pull({ ...first, merged: true })).resolve, false);
  assert.deepEqual(await resolveMerged({}), []);
  assert.deepEqual((await reply('全部合并', 'two')).ids, ['42!12']);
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
    if (request.method() === 'POST' && request.postData() === 'resolution=fixed') {
      posts++;
    }
    const body = request.url() === href ?
      '<table><tr><td>Bug状态</td><td>' + (posts ? '已解决' : '激活') +
      '</td></tr></table><a href="?m=bug&f=resolve&bugID=1">解决</a>' :
      '<form method="post"><select name="resolution"><option value="fixed">已修复</option></select><button id="submit">保存</button></form>';
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
  assert.deepEqual(await resolveMerged(npms), [{ id: '1', status: '已解决' }]);
  assert.deepEqual(await resolveMerged(npms), []);
  assert.equal(posts, 1);
  assert.equal((await readState()).bugs[1].analysis.status, 'resolved');
});
