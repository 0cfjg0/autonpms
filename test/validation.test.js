import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('交付门禁、可信命令、隔离执行、失败复验与重复调度', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-validation-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'repo');
  const repositories = [{ path: repo, branch: 'main', repoId: 5 }];
  process.env.AUTOWONDER_WORKSPACE_ID = '1';
  Object.assign(process.env, { AUTONPMS_HOME: root, AUTONPMS_PORT: '27330', NPMS_ARTIFACT_DIR: root, NPMS_REPOSITORIES: JSON.stringify(repositories) });
  const { saveState, readState } = await import('../src/state-store.js');
  const { validate, validatePending } = await import('../src/validation.js');
  await fs.mkdir(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '-qm', 'initial', '--allow-empty');
  git('branch', 'bugfix/ab-12');
  git('branch', 'bugfix/ab-14');
  await fs.mkdir(path.join(root, '.npms'));
  const file = path.join(root, '.npms', 'validation.json');
  const profile = code => fs.writeFile(file, JSON.stringify([{ path: repo, commands: {
    test: [process.execPath, '-e', 'process.exit(' + code + ')']
  } }]));
  await profile(1);
  const analysis = { status: 'pending-validation', workitemId: 1, delivery: { statusCategory: 'IN_PROGRESS' },
    repositories, testCommands: ['test'], developmentBranch: 'bugfix/ab-12', acceptanceCriteria: ['test'] };
  const save = () => saveState({ bugs: { 12: { id: '12', analysis } } });
  await save();
  await assert.rejects(validate('12'), /仅允许/);
  analysis.delivery.statusCategory = 'DONE';
  analysis.testCommands.push('untrusted');
  await save();
  assert.match((await validate('12')).summary, /未获授权/);
  analysis.testCommands.pop();
  analysis.author = 'other <other@example.invalid>';
  await save();
  assert.match((await validate('12')).summary, /作者与审批记录不符/);
  analysis.author = git('log', '-1', '--format=%an <%ae>');
  await save();
  const events = [];
  await validatePending(event => events.push(event));
  const failed = (await readState()).bugs[12].analysis;
  assert.equal(failed.status, 'validation-failed');
  assert.equal(failed.validation.checks[0].status, 'failed');
  await profile(0);
  const result = await validate('12');
  assert.equal(result.status, 'pending-merge-approval');
  assert.match(await fs.readFile(result.documentPath, 'utf8'), new RegExp(git('rev-parse', 'HEAD')));
  assert.equal(git('branch', '--show-current'), 'main');
  await validatePending(event => events.push(event));
  assert.equal(events.length, 2);

  await t.test('MCP 会话收尾自动验收、重新交付复验及 NPMS 登录失效', async context => {
    const { NpmsSession } = await import('../src/npms-session.js');
    context.mock.method(NpmsSession.prototype, 'run', async action => {
      assert.ok(['scan', 'resolve'].includes(action));
      throw new Error('NPMS 登录态失效，请在面板点击扫码登录');
    });
    const { startServer } = await import('../src/daemon.js');
    const server = startServer();
    await once(server, 'listening');
    const client = new Client({ name: 'validation-test', version: '1' });
    const call = async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError, response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    const delivery = statusCategory => call('record_workitem_status', { id: '12', statusCategory });
    const inspect = async ok => {
      const { runId } = await call('begin_inspection');
      await delivery('DONE');
      return call('finish_inspection', { runId, ok });
    };
    try {
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: ['src/mcp-server.js'], env: { ...process.env, AUTONPMS_USER_INITIALS: 'ab' }
      }));
      const state = await readState();
      const author = '示例用户 <demo@example.com>';
      await assert.rejects(call('configure_autonpms', { author: 'no email' }), /作者格式/);
      await call('configure_autonpms', { author });
      assert.equal((await call('get_setup_status')).author, author);
      state.bugs[13] = { id: '13', title: '切换学期', currentlyAssignedOpen: true,
        detail: { source: { revision: 'v1', description: '学期切换异常', comments: '测试打回', latestFeedback: '测试打回', images: [] } },
        href: 'https://example.org/13' };
      await saveState(state);
      const doc = await call('save_analysis', {
        sourceRevision: 'v1', feedbackSummary: '切换后仍有旧数据',
        id: '13', summary: '仍显示上学期课程', reproductionSteps: ['进入课程列表', '切换到本学期'],
        workspace: { workspaceId: 1, items: [{ id: 5, name: 'course', defaultBranch: 'develop' }] },
        repoIds: [5], acceptanceCriteria: ['只显示本学期课程'], testCommands: ['local-test'], uncertainties: []
      });
      const content = await fs.readFile(doc.documentPath, 'utf8');
      assert.ok(content.includes(author));
      await call('configure_autonpms', { author: '' });
      assert.equal((await call('get_setup_status')).author, null);
      assert.equal((await readState()).bugs[13].analysis.author, author);
      assert.match(content, /仍显示上学期课程[\s\S]*2\. 切换到本学期[\s\S]*只显示本学期课程/);
      assert.doesNotMatch(content, /问题分析|修复方案|local-test/);
      assert.match(content, /course .*develop/);
      assert.match(content, /本次打回问题[\s\S]*切换后仍有旧数据[\s\S]*学期切换异常[\s\S]*测试打回/);
      assert.ok(!content.includes(repo));
      assert.deepEqual((await readState()).bugs[13].analysis.testCommands, ['local-test']);
      await delivery('IN_PROGRESS');
      await profile(1);
      const failure = await inspect(false);
      assert.equal(failure.validations[0].status, 'validation-failed');
      assert.equal((await inspect(true)).validations.length, 0);
      await delivery('IN_PROGRESS');
      await profile(0);
      const success = await inspect(true);
      assert.equal(success.validations[0].status, 'pending-merge-approval');
      const panel = await call('get_daemon_status');
      assert.equal(panel.busy, false);
      assert.match(panel.last.message, /1\/1/);
      assert.equal((await inspect(true)).validations.length, 0);
      const mixedState = await readState();
      const passed = mixedState.bugs[12].analysis;
      Object.assign(passed, { workspaceId: 1, approval: { approved: true },
        targets: [{ id: 5, name: 'repo', branch: 'main' }] });
      passed.validation.sources[0].remote = { server: 'cnb', host: 'cnb.cool', repo: 'team/repo' };
      mixedState.bugs[14] = { id: '14', analysis: { ...analysis, status: 'pending-validation',
        testCommands: ['untrusted'] } };
      await saveState(mixedState);
      const mixed = await inspect(true);
      assert.equal(mixed.ok, false);
      assert.equal(mixed.validations[0].status, 'validation-failed');
      assert.deepEqual(mixed.pulls.map(pull => pull.id), ['12']);
      const deferredState = await readState();
      deferredState.bugs[14].analysis = { ...passed, status: 'pending-validation',
        developmentBranch: 'bugfix/ab-14', approval: undefined, validation: undefined };
      await saveState(deferredState);
      const { runId } = await call('begin_inspection');
      await assert.rejects(call('scan_bugs', { runId }), /登录态失效/);
      const resolution = await call('resolve_merged_bugs');
      assert.equal(resolution.deferred, true);
      const expired = await call('finish_inspection', { runId, ok: false });
      assert.equal(expired.npmsScanDeferred, true);
      assert.equal(expired.validations[0].status, 'pending-merge-approval', expired.validations[0].summary);
      assert.deepEqual(expired.pulls.map(pull => pull.id), ['12']);
      assert.match((await call('get_daemon_status')).last.message, /NPMS 缺陷采集待扫码/);
    } finally {
      await client.close();
      process.emit('SIGTERM');
    }
  });
});
