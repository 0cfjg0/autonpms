import path from 'node:path';
import fs from 'node:fs';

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
  return fs.readFileSync('.env', 'utf8');
}

const dotEnv = loadDotEnv();
const value = (name, fallback) => process.env[name] ?? dotEnv[name] ?? fallback;

export const config = {
  npmsUrl: value('NPMS_URL', 'https://npms.newcapec.cn/index.php?m=my&f=bug&type=assignedTo'),
  profileDir: path.resolve(value('NPMS_PROFILE_DIR', '.npms/browser-profile')),
  artifactDir: path.resolve(value('NPMS_ARTIFACT_DIR', 'artifacts/npms')),
  headless: value('NPMS_HEADLESS', 'false').toLowerCase() === 'true',
  timeoutMs: Number(value('NPMS_TIMEOUT_MS', '30000')),
  limit: Number(value('NPMS_LIMIT', '20')),
  dingTalkWebhook: value('DINGTALK_WEBHOOK', ''),
  dingTalkSecret: value('DINGTALK_SECRET', ''),
  dingTalkTimeoutMs: Number(value('DINGTALK_TIMEOUT_MS', '10000')),
  dingTalkAtMobiles: value('DINGTALK_AT_MOBILES', '')
    .split(',')
    .map((mobile) => mobile.trim())
    .filter(Boolean)
};
