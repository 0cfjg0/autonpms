import test from 'node:test';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { setTimeout as delay } from 'node:timers/promises';

test('钉钉单聊决策、全部通过、回执去重和插件领取', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-replies-'));
  const repo = { path: 'demo', branch: 'main' };
  Object.assign(process.env, {
    AUTONPMS_HOME: home, NPMS_ARTIFACT_DIR: home, AUTONPMS_PORT: '27336',
    DINGTALK_APP_KEY: '', DINGTALK_APP_SECRET: '', DINGTALK_REPLIES: 'true',
    DINGTALK_USER_IDS: 'user', DINGTALK_ROBOT_CODE: 'bot', AUTOWONDER_WORKSPACE_ID: '1',
    AUTOWONDER_AGENT_ID: '2', NPMS_REPOSITORIES: JSON.stringify([{ ...repo, projects: ['教务'], titleKeywords: ['排课'] }])
  });
  const { saveState, readState } = await import('../src/state-store.js');
  const { handleReply } = await import('../src/dingtalk-stream.js');
  const { startServer } = await import('../src/daemon.js');
  const { manage } = await import('../src/daemon-client.js');
  const server = startServer();
  await once(server, 'listening');
  const client = new Client({ name: 'test', version: '1' });
  t.after(async () => {
    await client.close();
    await manage('shutdown');
    await fs.rm(home, { recursive: true, force: true });
  });
  const now = Date.now();
  const bugs = {};
  for (const id of ['1', '2', '3', '4', '5', '6', '7']) {
    bugs[id] = { id, title: '排课', detail: { project: id === '6' ? '其他' : '教务',
      source: { revision: 'r1', description: '排课原始描述', comments: '更新备注', images: [] } },
      currentlyAssignedOpen: true, analysis: {
        status: 'awaiting-create-approval', notification: { sent: true },
        notifiedAt: new Date(now + (id === '4' ? 1000 : -1000)).toISOString(),
        replyScope: { userIds: [id === '7' ? 'other' : 'user'], robotCode: 'bot', workspaceId: 1, agentId: 2 },
        targetWorkspaceId: id === '5' ? 99 : 1, sourceRevision: 'r1',
        targets: id === '6' ? [] : [{ id: 9, name: 'remote', branch: 'develop' }],
        plan: { agentId: 2, sdlcId: 11475, branchPattern: 'fix/aw-{workitemId}-{slug}', slug: 'schedule',
          baselines: [{ repoId: 9, baseCommit: 'a'.repeat(40), existingFix: true, finding: '已有相关修复' }],
          qa: { applicable: false, source: '测试配置', justification: '只核对现有修复' } },
        documentPath: path.join(home, id + '.md'),
        developmentBranch: 'fix/aw-{workitemId}-schedule', acceptanceCriteria: ['正常'], uncertainties: [], summary: '排课'
      } };
  }
  bugs[2].analysis.author = 'Example User <user@example.org>';
  const { imagePath } = await import('../src/bug-source.js');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const filename = 'npms-2-' + createHash('sha256').update(png).digest('hex') + '.png';
  await fs.mkdir(path.dirname(imagePath(filename)), { recursive: true });
  await fs.writeFile(imagePath(filename), png);
  bugs[2].detail.source.images.push({ filename, mimeType: 'image/png', size: png.length });
  bugs[2].detail.source.comments += ' ![截图1](' + filename + ')';
  await saveState({ bugs });
  const replies = [];
  let ack = 0;
  let wakes = 0;
  const send = (content, msgId, other = {}) => handleReply({ data: JSON.stringify({
    conversationType: '1', msgtype: 'text', robotCode: 'bot', senderStaffId: 'user',
    senderCorpId: 'corp', chatbotCorpId: 'corp', createAt: now, msgId, text: { content }, ...other
  }) }, () => { ack++; }, () => {}, async message => { replies.push(message); }, () => { wakes++; });
  await send('全部通过', 'a', { senderStaffId: 'stranger' });
  await send('全部通过', 'b', { conversationType: '2' });
  await send('不要全部通过', 'c');
  await send('拒绝建单 #1', 'd');
  await send('全部通过', 'e');
  await send('全部通过', 'e');
  assert.equal(ack, 6);
  assert.equal(wakes, 3);
  assert.equal(replies.length, 3);
  assert.equal((await readState()).bugs[1].analysis.status, 'awaiting-create-approval');
  const { createScheduler } = await import('../src/scheduler.js');
  const calls = [];
  const isolated = { bugs: {}, inbox: [] };
  const scheduler = createScheduler({ busy: () => false, report() {}, read: async () => isolated,
    scan: async () => ({ bugs: [] }), run: async (agent, task) => {
      calls.push([agent, task]);
      isolated.inbox[0].done = Date.now();
    } });
  try {
    scheduler.configure('codex', 300000);
    await scheduler.drain();
    await scheduler.drain();
    const frame = { data: JSON.stringify({ conversationType: '1', msgtype: 'text', robotCode: 'bot',
      senderStaffId: 'user', senderCorpId: 'corp', chatbotCorpId: 'corp', createAt: now,
      msgId: 'wake-test', text: { content: '查进度' } }) };
    await handleReply(frame, () => {}, () => {}, async () => {}, () => {
      isolated.inbox.push({ sender: 'user', robotCode: 'bot', msgId: 'wake-test' });
      scheduler.wake();
    });
    await delay(50);
    assert.deepEqual(calls, [['codex', 'inbox']]);
    const saved = await readState();
    saved.inbox = saved.inbox.filter(item => item.msgId !== 'wake-test');
    await saveState(saved);
  } finally {
    scheduler.configure('off', 300000);
  }
  const { registerInbox } = await import('../src/dingtalk-inbox.js');
  const handlers = {};
  let failed = true;
  registerInbox({ registerTool(name, schema, fn) {
    handlers[name] = input => fn(z.object(schema.inputSchema).parse(input || {}));
  } }, value => value, async (msg, options) => {
    assert.deepEqual(options.userIds, ['user']);
    if (failed) {
      failed = false;
      return { sent: false };
    }
    return { sent: true };
  });
  const next = handlers.next_dingtalk_message;
  const apply = handlers.apply_dingtalk_decision;
  const reply = handlers.reply_dingtalk_message;
  const question = await next();
  assert.equal(question.text, '不要全部通过');
  assert.ok((await next()).empty);
  assert.equal((await reply({ ticket: question.ticket, text: '需要处理哪几条？' })).sent, false);
  assert.ok((await next()).redelivery);
  const no = await next();
  assert.equal(no.history[0].reply, '需要处理哪几条？');
  await assert.rejects(apply({ ticket: no.ticket, reject: ['1', '7'] }), /范围/);
  await apply({ ticket: no.ticket, reject: ['1'] });
  await assert.rejects(apply({ ticket: no.ticket, approve: ['2'] }), /已执行/);
  await reply({ ticket: no.ticket, text: '已拒绝 #1' });
  const yes = await next();
  assert.deepEqual(yes.candidates.map(b => b.id), ['2', '3']);
  await apply({ ticket: yes.ticket, approve: ['2', '3'] });
  await reply({ ticket: yes.ticket, text: '已批准' });
  const result = (await readState()).bugs;
  assert.equal(result[1].analysis.status, 'create-rejected');
  for (const id of ['4', '5', '6', '7']) {
    assert.equal(result[id].analysis.status, 'awaiting-create-approval');
  }
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['src/mcp-server.js'], env: process.env }));
  const call = (name, args = {}) => client.callTool({ name, arguments: args });
  await send('昨天教学大纲那个单为什么卡住了？', 'natural', { createAt: Date.now() });
  const incoming = JSON.parse((await call('next_dingtalk_message')).content[0].text);
  assert.equal(incoming.text, '昨天教学大纲那个单为什么卡住了？');
  const detail = await call('get_bug', { id: '2' });
  assert.equal(detail.content.find(item => item.type === 'image').data, png.toString('base64'));
  const run = JSON.parse((await call('begin_inspection')).content[0].text);
  assert.deepEqual(run.approvedIds, ['2', '3']);
  const claim = (workspaceId = 1, defaultBranch = 'develop', id = 9) => call('claim_dingtalk_workitem', {
    id: '2', runId: run.runId, workspace: { workspaceId, items: [{ id, name: 'remote', defaultBranch }] }
  });
  assert.ok((await claim(99)).isError);
  assert.ok((await claim(1, 'wrong')).isError);
  assert.ok((await claim(1, 'develop', 10)).isError);
  const { workitem } = JSON.parse((await claim()).content[0].text);
  assert.equal(workitem.workspaceId, 1);
  assert.equal(workitem.title, '2-排课');
  const authorFlag = 'git commit --author="Example User <user@example.org>"';
  assert.ok(workitem.contentMd.includes(authorFlag));
  assert.match(workitem.contentMd, /remote .*develop/);
  assert.equal(workitem.document.contentMd, workitem.contentMd);
  assert.ok(workitem.contentMd.includes(filename));
  assert.deepEqual(await fs.readFile(workitem.attachments[0].sourcePath), png);
  assert.match(workitem.contentMd, /排课原始描述[\s\S]*更新备注/);
  assert.doesNotMatch(workitem.contentMd, /demo|main/);
  assert.ok((await claim()).isError);
  const args = { id: '2', workitemId: 11962, workspaceId: 1, agentId: 2, sdlcId: 11475 };
  assert.ok((await call('prepare_delivery', { ...args, agentId: 3 })).isError);
  const pack = JSON.parse((await call('prepare_delivery', args)).content[0].text);
  assert.equal(pack.branch, 'fix/aw-11962-schedule');
  assert.ok(pack.contentMd.includes(pack.branch));
  assert.ok(pack.contentMd.includes(authorFlag));
  assert.ok((await fs.readFile(pack.files[0].sourcePath, 'utf8')).includes(authorFlag));
  assert.deepEqual(pack.files.map(f => f.filename), ['implementation-plan.md', 'acceptance.md', 'qa-config.md']);
  assert.match(await fs.readFile(pack.files[0].sourcePath, 'utf8'), /已有相关修复，优先验收/);
  assert.ok((await call('prepare_delivery', { ...args, workitemId: 11963 })).isError);
  assert.ok(!(await call('record_workitem_created', { ...args, assignedAgentId: 2 })).isError);
  await call('finish_inspection', { runId: run.runId, ok: true });
});
