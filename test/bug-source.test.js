import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { chromium } from 'playwright';

test('原文与备注图片保留位置，选取最近一次打回及之后的反馈', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'npms-source-'));
  process.env.AUTONPMS_HOME = home;
  process.env.NPMS_ARTIFACT_DIR = home;
  const { collectSource, readImage, sourceMarkdown } = await import('../src/bug-source.js');
  const { saveBugSnapshot, saveState, readState } = await import('../src/state-store.js');
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  const page = await browser.newPage();
  const [first, second] = await page.evaluate(() => ['blue', 'red'].map(color => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL();
  }));
  await page.setContent('<header>导航</header><h2>重现步骤</h2><p>原始问题</p><img src="' + first + '">' +
    '<h2>历史记录</h2><div>2026-12-01 10:00:00, 由 测试 激活。</div><p>第一次回归失败</p>' +
    '<div>2026-12-02 10:00:00, 由 开发 解决。</div>' +
    '<div>2026-12-03 10:00:00, 由 测试 激活。</div><p>切换学期后列表未更新</p><img src="' + second + '">' +
    '<div>2026-12-04 10:00:00, 由 测试 添加备注。</div><p>补充截图</p><img src="' + second + '">' +
    '<div>2026-12-05 10:00:00, 由 负责人 指派给 开发。</div><div>返回</div><div>基本信息</div>');
  const source = await collectSource(page, '42');
  assert.equal(source.missing, 0);
  assert.equal(source.images.length, 2);
  assert.ok(source.description.includes(source.images[0].filename));
  assert.ok(source.latestFeedback.includes(source.images[1].filename));
  assert.ok((await readImage(source.images[1])).equals(Buffer.from(second.split(',')[1], 'base64')));
  assert.match(source.latestFeedback, /切换学期后列表未更新[\s\S]*补充截图/);
  assert.doesNotMatch(source.latestFeedback, /第一次回归失败/);
  assert.match(source.comments, /第一次回归失败/);
  assert.doesNotMatch(sourceMarkdown(source).join('\n'), /导航|基本信息/);
  await saveState({ bugs: { 42: { id: '42', analysis: { status: 'create-approved', sourceRevision: source.revision } } } });
  await page.locator('p').last().evaluate(p => { p.textContent = '新的回归反馈'; });
  const updated = await collectSource(page, '42');
  await saveBugSnapshot([{ id: '42', detail: { source: updated } }]);
  const bug = (await readState()).bugs[42];
  assert.equal(bug.analysis, undefined);
  assert.equal(bug.previousAnalysis.status, 'create-approved');
  await saveState({ bugs: { 43: { id: '43', detail: { source }, analysis: { status: 'awaiting-create-approval' } } } });
  await saveBugSnapshot([{ id: '43', detail: { source } }]);
  const legacy = (await readState()).bugs[43];
  assert.equal(legacy.analysis.status, 'awaiting-create-approval');
  assert.equal(legacy.analysis.sourceRevision, source.revision);
  assert.equal(legacy.previousAnalysis, undefined);
  const closed = { status: 'resolved', workitemId: 123, resolvedAt: '2026-12-22T06:10:57Z', workitemClosedAt: '2026-12-22T06:11:00Z' };
  await saveState({ bugs: { 44: { id: '44', analysis: closed, firstSeenAt: closed.resolvedAt, discoveryNotifiedAt: closed.resolvedAt } } });
  const reopened = { id: '44', detail: { source: { latestFeedback: '2026-12-21 15:48:25, 由 测试 激活。' } } };
  assert.equal((await saveBugSnapshot([reopened])).bugs[44].analysis.workitemId, 123);
  reopened.detail.source.latestFeedback = '2026-12-23 15:48:25, 由 测试 激活。';
  const snapshot = await saveBugSnapshot([reopened]);
  assert.equal(snapshot.bugs[44].analysis, undefined);
  assert.equal(snapshot.bugs[44].discoveryNotifiedAt, undefined);
  assert.deepEqual(snapshot.bugs[44].resolvedHistory, [closed]);
  assert.equal(snapshot.newBugs.length, 1);
  assert.equal((await saveBugSnapshot([reopened])).newBugs.length, 0);
  await page.locator('img').first().evaluate(img => { img.src = 'data:image/png;base64,AAAA'; });
  assert.equal((await collectSource(page, '42')).missing, 1);
});
