import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const defaultPrompt = `使用 autonpms 插件完成一次自动巡检和缺陷分析。

1. 调用 get_setup_status，配置未完成时停止并说明缺少哪些配置。
2. 调用 scan_bugs 获取最新未解决缺陷。
3. 调用 list_bugs，处理状态为 pending-analysis 的缺陷，以及状态为 pending-notification 但尚未发送通知的缺陷。
4. 对每个待处理缺陷调用 get_bug，检查配置的候选代码仓库，分析根因和影响范围。
5. 调用 save_analysis 生成问题分析、候选仓库、验收标准和验证命令。
6. 对保存成功且需要通知的缺陷调用 notify_analysis。
7. 只有 notify_analysis 返回 sent=true 才算完成提示。notify_analysis 返回失败、未配置或异常时立即停止该缺陷处理，不调用 confirm_workitem_creation，不创建 AutoWonder 工单。
8. 对状态为 workitem-created 或 workitem-in-progress 的缺陷，使用 AutoWonder MCP 查询工单和交付进度，并调用 record_workitem_status 保存状态。
9. 对状态为 pending-validation 且交付已完成的缺陷，在 configured repository 的 developmentBranch 上执行验收标准中的命令，调用 save_validation 保存结果。通过后调用 notify_validation。
10. 自动驾驶模式绝不调用 confirm_workitem_creation，不创建 AutoWonder 工单，不修改代码，不执行 Git 提交或合入。

完成后用中文简要汇总处理数量和失败原因。`;

function runClaude(prompt) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.claudeExecutable, ['-p', prompt, '--output-format', 'json', '--no-session-persistence'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => child.kill(), config.claudeTimeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(`Claude Code 自动分析失败（退出码 ${code ?? 'unknown'}，信号 ${signal || 'none'}）：${stderr || stdout}`));
        return;
      }
      let output;
      try {
        output = JSON.parse(stdout);
      } catch {
        output = { result: stdout.trim() };
      }
      resolve({ output, stderr });
    });
  });
}

export async function runAutopilot() {
  await fs.mkdir(config.artifactDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const logPath = path.join(config.artifactDir, 'autopilot-last-run.json');
  try {
    const result = await runClaude(config.autopilotPrompt || defaultPrompt);
    const record = { startedAt, finishedAt: new Date().toISOString(), success: true, ...result.output };
    await fs.writeFile(logPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    return record;
  } catch (error) {
    const record = { startedAt, finishedAt: new Date().toISOString(), success: false, error: error.message };
    await fs.writeFile(logPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    throw error;
  }
}
