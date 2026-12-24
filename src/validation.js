import { gitTarget } from './pull-requests.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { validationRepos } from './workspace-repos.js';
import { branchFor } from './delivery-plan.js';
import { localDelivery, withDeliveryLock } from './workitem-queue.js';
import { readState, saveState } from './state-store.js';

function execute(cwd, argv, timeout = 600000) {
  const env = { CI: 'true', GIT_TERMINAL_PROMPT: '0' };
  for (const name of ['PATH', 'SystemRoot', 'USERPROFILE', 'HOME', 'TEMP', 'TMP', 'JAVA_HOME', 'MAVEN_HOME', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'ComSpec', 'SSH_AUTH_SOCK', 'LANG']) {
    if (process.env[name]) {
      env[name] = process.env[name];
    }
  }
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    let expired = false;
    const append = chunk => { output = (output + chunk).slice(-8000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      expired = true;
      if (process.platform === 'win32') {
        spawn(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill();
        }
      }
    }, timeout);
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      if (expired || code !== 0) {
        reject(new Error(expired ? '执行超时' : '退出码 ' + code + '\n' + output));
      } else {
        resolve(output.trim());
      }
    });
  });
}

async function profilesForValidation() {
  return JSON.parse(await fs.readFile(path.join(config.settingsDir, 'validation.json'), 'utf8')
    .catch(error => {
      if (error.code === 'ENOENT') {
        throw new Error('请配置 .npms/validation.json 中的可信验收命令');
      }
      throw error;
    }));
}

export async function validationCommands() {
  const profiles = await profilesForValidation().catch(() => []);
  return profiles.map(profile => ({ path: profile.path, commands: Object.keys(profile.commands) }));
}

async function plan(analysis) {
  const candidates = JSON.parse(config.repositories);
  const profiles = await profilesForValidation();
  const commands = new Set(analysis.testCommands);
  const covered = new Set();
  const jobs = [];
  const repositories = analysis.targets ? validationRepos(analysis.targets, candidates) : analysis.repositories;
  for (const repo of repositories) {
    if (!candidates.some(r => r.path === repo.path && r.branch === repo.branch)) {
      throw new Error('仓库或目标分支不在候选配置中');
    }
    const profile = profiles.find(p => p.path === repo.path);
    const steps = Object.entries(profile?.commands || {}).filter(([name]) => commands.has(name));
    if (!steps.length) {
      throw new Error('仓库缺少已授权检查 ' + repo.path);
    }
    for (const [name, argv] of steps) {
      if (!Array.isArray(argv) || !argv.length || argv.some(arg => typeof arg !== 'string' || !arg)) {
        throw new Error('命令参数配置错误 ' + name);
      }
      covered.add(name);
    }
    if (profile.prepare) {
      if (!Array.isArray(profile.prepare) || !profile.prepare.length || profile.prepare.some(arg => typeof arg !== 'string')) {
        throw new Error('仓库准备命令配置错误');
      }
      steps.unshift(['准备依赖', profile.prepare]);
    }
    const target = analysis.targets?.[jobs.length];
    const expected = localDelivery(analysis)?.find(item => item.repoId === target?.id)?.sha;
    jobs.push({ repo, steps, expected, author: analysis.author });
  }
  if (!jobs.length || !commands.size || commands.size !== covered.size) {
    throw new Error('缺少验收仓库、命令或命令未获授权');
  }
  return jobs;
}

async function verify({ repo, steps, expected, author }, branch, checks, evidence) {
  const git = (cwd, ...args) => execute(cwd, ['git', ...args], 120000);
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'autonpms-'));
  try {
    const remotes = await git(repo.path, 'remote');
    const source = remotes.split(/\s+/).includes('origin') ? await git(repo.path, 'remote', 'get-url', 'origin') : repo.path;
    const cache = expected && await git(repo.path, 'rev-parse', '--is-shallow-repository') === 'false'
      ? ['--reference-if-able', repo.path] : ['--depth=1'];
    await git(repo.path, 'clone', '--quiet', '--no-local', ...cache, '--single-branch', '--no-tags', '--branch', branch, '--', source, temp);
    const head = () => git(temp, 'rev-parse', 'HEAD');
    const commit = await head();
    if (author) {
      const actual = await git(temp, 'log', '-1', '--format=%an <%ae>');
      evidence.push('Git Author：' + actual);
      if (actual !== author) {
        throw new Error(`交付分支 HEAD 作者与审批记录不符，期望 ${author}，实际 ${actual}`);
      }
    }
    if (expected && commit !== expected) {
      throw new Error('远端分支与本地 Agent 交付提交不一致');
    }
    const checkBranch = async () => {
      if (await git(temp, 'branch', '--show-current') !== branch || await head() !== commit) {
        throw new Error('验收分支或提交已变化');
      }
    };
    await checkBranch();
    evidence.push(repo.path + ' · ' + branch + ' · ' + commit);
    for (const [command, argv] of steps) {
      const check = { repository: repo.path, command, status: 'failed' };
      checks.push(check);
      try {
        check.output = await execute(temp, argv);
        await checkBranch();
        check.status = 'passed';
      } catch (error) {
        check.output = error.message;
        throw new Error('检查失败 ' + command);
      }
    }
    return { path: repo.path, commit, remote: gitTarget(source, repo) };
  } finally {
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

function eligible(a) {
  return a?.workitemId && (a.delivery?.statusCategory === 'DONE' || localDelivery(a)) &&
    ['pending-validation', 'validation-failed'].includes(a.status);
}

export async function validate(id) {
  if (!/^\d+$/.test(id)) {
    throw new Error('无效缺陷编号');
  }
  const lockPath = path.join(config.artifactDir, id + '.validation.lock');
  await fs.mkdir(config.artifactDir, { recursive: true });
  const lock = await fs.open(lockPath, 'wx');
  try {
    await lock.writeFile(String(process.pid));
    const a = (await readState()).bugs[id]?.analysis;
    if (!eligible(a)) {
      throw new Error('仅允许验收已交付的待验收或验收失败工单');
    }
    const { developmentBranch: branch } = a;
    const checks = [];
    const evidence = [];
    const sources = [];
    let summary;
    try {
      const valid = a.plan ? branch === branchFor(a.plan, a.workitemId) : new RegExp('^bugfix/[a-z]+-' + id + '$').test(branch);
      if (!valid && !localDelivery(a)) {
        throw new Error('开发分支不符合缺陷编号');
      }
      for (const job of await plan(a)) {
        sources.push(await verify(job, branch, checks, evidence));
      }
    } catch (error) {
      summary = error.message.replace(/(https?:\/\/)[^/\s]+@/g, '$1***@').slice(-2000);
    }
    const passed = !summary && checks.length > 0 && checks.every(c => c.status === 'passed');
    return await saveValidation(id, a, { branch, passed, checks, evidence, sources,
      summary: summary || '自动检查通过 ' + checks.length + ' 项' });
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

export async function validatePending(log = () => {}) {
  const state = await readState();
  const results = [];
  for (const [id, bug] of Object.entries(state.bugs)) {
    if (bug.analysis?.status !== 'pending-validation' || !eligible(bug.analysis)) {
      continue;
    }
    try {
      log('#' + id + ' 开始自动验收');
      const result = await validate(id);
      results.push(result);
      log('#' + id + (result.status === 'pending-merge-approval' ? ' 自动检查通过' : ' 验收未通过'));
    } catch {
      results.push({ id, status: 'interrupted', summary: '验收中断或正在执行，下轮检查' });
      log('#' + id + ' 验收中断或正在执行，下轮检查');
    }
  }
  return results;
}

function saveValidation(id, original, validation) {
  return withDeliveryLock(async () => {
    const state = await readState();
    const analysis = state.bugs[id]?.analysis;
    if (!eligible(analysis) || JSON.stringify(analysis) !== JSON.stringify(original)) {
      throw new Error('交付状态已变化，验收结果作废');
    }
    const documentPath = path.join(config.artifactDir, 'analysis', id + '-validation.md');
    const markdown = [
      '# NPMS #' + id + ' 验收记录', '开发分支：' + validation.branch,
      '验收结果：' + (validation.passed ? '通过' : '未通过'), validation.summary,
      '## 验收标准', ...analysis.acceptanceCriteria.map(item => '- ' + item),
      '## 检查项', ...validation.checks.map(c => '- [' + c.status + '] ' + (c.repository || '') + ' ' + c.command + '\n' + (c.output || '')),
      '## 证据', ...validation.evidence
    ].join('\n\n');
    await fs.mkdir(path.dirname(documentPath), { recursive: true });
    await fs.writeFile(documentPath, markdown + '\n', 'utf8');
    analysis.validation = { ...validation, documentPath, updatedAt: new Date().toISOString() };
    analysis.status = validation.passed ? 'pending-merge-approval' : 'validation-failed';
    if (!validation.passed && localDelivery(analysis)) {
      analysis.status = 'local-repair';
    }
    await saveState(state);
    return { id, status: analysis.status, documentPath, summary: validation.summary };
  });
}
