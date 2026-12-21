import test from 'node:test';
import assert from 'node:assert/strict';
import { bugFilters, detailFields, matchesBugFilter } from '../src/bug-filters.js';
import { inspect } from '../src/inspection.js';

const text = '所属产品\t教务产品\n由谁创建\t测试 于 2026-12-17 23:59:59\n当前指派\t测试 于 2026-12-18 09:00:00\n最后修改\t';
const detail = detailFields(text);
const match = filters => matchesBugFilter({ title: '实验排课' }, detail, filters, Date.parse('2026-12-17T16:01:00Z'));

test('项目、标题、日期交集和排除', () => {
  assert.equal(detail.project, '教务产品');
  assert.equal(detailFields(text + '\n所属项目\t西湖').project, '西湖');
  assert.ok(match({ projectKeywords: ['教务'], titleKeywords: ['选课', '排课'], startDate: '2026-12-17', endDate: '2026-12-17' }));
  assert.ok(!match({ projectKeywords: ['其他'], titleKeywords: ['实验'] }));
  assert.ok(!match({ excludeProjectKeywords: ['教务'] }));
  assert.ok(!match({ excludeTitleKeywords: ['排课'] }));
  assert.ok(!match({ recentDays: 1 }));
  assert.ok(match({ recentDays: 2 }));
  assert.ok(match({ recentDays: 1, timeField: 'assignedAt' }));
  assert.ok(!match({ recentDays: 2, timeField: 'updatedAt' }));
  assert.throws(() => bugFilters.parse({ startDate: '2026-12-18', endDate: '2026-12-17' }));
  assert.throws(() => bugFilters.parse({ startDate: '2026-02-29' }));
});

test('未命中规则的激活缺陷不中断后续扫描', async () => {
  process.env.NPMS_BUG_FILTERS = JSON.stringify({ titleKeywords: ['实验'], projectKeywords: ['教务'] });
  const browser = {
    listAssignedOpenBugs: async () => [{ id: '1', title: '其他' }, { id: '2', title: '实验排课' }],
    readBugDetail: async () => ({ status: '激活', text }),
    saveDiagnostics: async () => null,
    page: { url: () => '' }
  };
  const result = await inspect(browser, { full: true });
  assert.deepEqual(result.bugs.map(b => b.id), ['2']);
});
