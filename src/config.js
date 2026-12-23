import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const projectDir = path.resolve(process.env.AUTONPMS_HOME || fileURLToPath(new URL('..', import.meta.url)));
const settingsDir = path.join(projectDir, '.npms');
const settingsPath = path.join(settingsDir, 'settings.json');

export function validAuthor(value) {
  return value === '' || (typeof value === 'string' && value.length <= 200 &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'-]* <[\w.+-]+@[\w.-]+\.[a-z]{2,}>$/iu.test(value));
}

function loadDotEnv() {
  const values = {};
  try {
    const text = requireDotEnv();
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (match && !match[1].startsWith('#')) {
        values[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
      }
    }
  } catch {
    // .env is optional. Environment variables remain the source of truth.
  }
  return values;
}

function requireDotEnv() {
  return fs.readFileSync(path.join(projectDir, '.env'), 'utf8');
}

function readSettings() {
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('插件配置格式错误。');
    }
    return settings;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

export const config = {};

export function refreshConfig() {
  const dotEnv = loadDotEnv();
  const settings = readSettings();
  const value = (name, fallback) => process.env[name] ?? settings[name] ?? dotEnv[name] ?? fallback;
  Object.assign(config, {
  settingsDir,
  daemonPort: Number(value('AUTONPMS_PORT', '17321')),
  loginReminder: String(value('NPMS_LOGIN_REMINDER', 'false')).toLowerCase() === 'true',
  npmsUrl: value('NPMS_URL', 'https://npms.newcapec.cn/index.php?m=my&f=bug&type=assignedTo'),
  profileDir: path.resolve(projectDir, value('NPMS_PROFILE_DIR', '.npms/browser-profile')),
  artifactDir: path.resolve(projectDir, value('NPMS_ARTIFACT_DIR', 'artifacts/npms')),
  headless: String(value('NPMS_HEADLESS', 'true')).trim().toLowerCase() !== 'false',
  timeoutMs: Number(value('NPMS_TIMEOUT_MS', '30000')),
  limit: Number(value('NPMS_LIMIT', '0')),
  pollIntervalMs: Number(value('NPMS_POLL_INTERVAL_MS', '300000')),
  agent: String(value('AUTONPMS_AGENT', 'off')).trim().toLowerCase(),
  repositories: value('NPMS_REPOSITORIES', '[]'),
  bugFilters: value('NPMS_BUG_FILTERS', '{}'),
  autoWonderWorkspaceId: Number(value('AUTOWONDER_WORKSPACE_ID', '0')),
  autoWonderAgentId: Number(value('AUTOWONDER_AGENT_ID', '0')),
  author: String(value('AUTOWONDER_AUTHOR', '')).trim(),
  userInitials: value('AUTONPMS_USER_INITIALS', ''),
  dingTalkMode: value('DINGTALK_MODE', ''),
  dingTalkReplies: String(value('DINGTALK_REPLIES', 'false')).toLowerCase() === 'true',
  dingTalkRobotCode: value('DINGTALK_ROBOT_CODE', ''),
  dingTalkUserIds: value('DINGTALK_USER_IDS', '').split(',').map((id) => id.trim()).filter(Boolean),
  dingTalkAppKey: value('DINGTALK_APP_KEY', ''),
  dingTalkAppSecret: value('DINGTALK_APP_SECRET', ''),
  dingTalkAccessToken: value('DINGTALK_ACCESS_TOKEN', ''),
  dingTalkWebhook: value('DINGTALK_WEBHOOK', ''),
  dingTalkSecret: value('DINGTALK_SECRET', ''),
  dingTalkTimeoutMs: Number(value('DINGTALK_TIMEOUT_MS', '10000')),
  dingTalkAtMobiles: value('DINGTALK_AT_MOBILES', '')
    .split(',')
    .map((mobile) => mobile.trim())
    .filter(Boolean)
  });
  return config;
}

export function saveSettings(values) {
  fs.mkdirSync(settingsDir, { recursive: true });
  const lockPath = `${settingsPath}.lock`;
  const lock = fs.openSync(lockPath, 'wx');
  const tempPath = `${settingsPath}.${process.pid}.tmp`;
  try {
    const previous = readSettings();
    fs.writeFileSync(tempPath, `${JSON.stringify({ ...previous, ...values }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, settingsPath);
    return refreshConfig();
  } finally {
    fs.closeSync(lock);
    fs.unlinkSync(lockPath);
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
  }
}

refreshConfig();
