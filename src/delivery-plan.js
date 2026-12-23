import { z } from 'zod';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { config, validAuthor } from './config.js';

export function authorInstructions(author) {
  if (!author) {
    return [];
  }
  if (!validAuthor(author)) {
    throw new Error('Git Author 格式应为 姓名 <邮箱>');
  }
  return [
    'Git Author `' + author + '`',
    '各仓库新增和返工提交都使用 `git commit --author="' + author + '" -m "提交说明"`，保留实际 Committer。',
    '推送前用 `git log -1 --format="%an <%ae>"` 核对姓名和邮箱。不得用平台账号或隐私邮箱替代，无法匹配时暂停并报告。'
  ];
}

const text = z.string().trim().min(1).max(1000);
const id = z.number().int().positive();
export const planSchema = z.object({
  sdlcId: id,
  agentId: id,
  branchPattern: z.string().regex(/^[a-z][a-z0-9-]*\/[a-z0-9-]*\{workitemId\}-\{slug\}$/),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  baselines: z.array(z.object({
    repoId: id,
    baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i),
    finding: text,
    existingFix: z.boolean()
  })).min(1),
  qa: z.discriminatedUnion('applicable', [
    z.object({ applicable: z.literal(false), source: text, justification: text }),
    z.object({ applicable: z.literal(true), source: text, deployment: text, merge: text, smoke: text, expected: text })
  ])
});

export function branchFor(plan, workitemId = '{workitemId}') {
  return plan.branchPattern.replace('{workitemId}', String(workitemId)).replace('{slug}', plan.slug);
}

export function checkPlan(plan, targets, agentId) {
  if (plan.agentId !== agentId || targets.length !== plan.baselines.length ||
      !targets.every(t => plan.baselines.filter(b => b.repoId === t.id).length === 1)) {
    throw new Error('交付计划与数字员工或目标仓库不匹配');
  }
}

export function planSummary(plan, targets) {
  const qa = plan.qa;
  return [
    '交付流程 #' + plan.sdlcId + ' · 数字员工 #' + plan.agentId,
    ...targets.map(t => {
      const base = plan.baselines.find(b => b.repoId === t.id);
      return t.name + ' 起点及评审目标 ' + t.branch + ' @ ' + base.baseCommit +
        (base.existingFix ? '（已有相关修复，优先验收）' : '') + ' · ' + base.finding;
    }),
    'QA 配置来源：' + qa.source,
    ...(qa.applicable ? ['部署：' + qa.deployment, '合并：' + qa.merge, '冒烟：' + qa.smoke, '通过条件：' + qa.expected] :
      ['本轮不部署，依据：' + qa.justification])
  ];
}

export async function writeDeliveryFiles(bug, workitemId) {
  const a = bug.analysis;
  const plan = a.plan;
  if (!plan || !a.approval?.approved || !a.approval.at) {
    throw new Error('缺少经过确认的开发起点、验收或 QA 配置');
  }
  checkPlan(plan, a.targets, plan.agentId);
  const dir = path.join(config.artifactDir, 'delivery', String(workitemId));
  const branch = branchFor(plan, workitemId);
  const summary = planSummary(plan, a.targets);
  const contents = {
    'implementation-plan.md': [
      '# NPMS #' + bug.id + ' · AutoWonder #' + workitemId,
      '审批时间：' + a.approval.at, ...summary,
      'sourceBranch: ' + branch,
      ...authorInstructions(a.author),
      '从已批准起点核对 HEAD，记录各仓库实际 baseCommit、targetBranch、headCommit。返工沿用原分支。',
      '已有相关修复时先验证，避免重复修改。', a.summary
    ],
    'acceptance.md': ['# 验收范围', a.summary, ...(a.reproductionSteps || []),
      ...a.acceptanceCriteria.map(item => '- [ ] ' + item)],
    'qa-config.md': ['# QA 部署与冒烟', ...summary.slice(1 + a.targets.length)]
  };
  await fs.mkdir(dir, { recursive: true });
  const files = [];
  for (const [filename, lines] of Object.entries(contents)) {
    const sourcePath = path.join(dir, filename);
    const data = Buffer.from(lines.join('\n\n') + '\n');
    await fs.writeFile(sourcePath, data, { mode: 0o600 });
    files.push({ filename, sourcePath, size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
  }
  return { branch, files };
}
