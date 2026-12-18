import crypto from 'node:crypto';
import { config } from './config.js';

const apiBase = 'https://api.dingtalk.com/v1.0';
let cachedToken;

function signedWebhook(webhook, secret, timestamp = Date.now()) {
  if (!secret) {
    return { url: webhook, timestamp };
  }
  const stringToSign = `${timestamp}\n${secret}`;
  const sign = crypto.createHmac('sha256', secret).update(stringToSign).digest('base64');
  const separator = webhook.includes('?') ? '&' : '?';
  return {
    url: `${webhook}${separator}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`,
    timestamp
  };
}

function formatBug(bug) {
  const title = bug.title || bug.text || `缺陷 ${bug.id}`;
  const link = bug.href ? `[${title}](${bug.href})` : title;
  return `- ${bug.id ? `#${bug.id} ` : ''}${link}`;
}

export function createBugMarkdown(bugs) {
  const list = Array.isArray(bugs) ? bugs : [];
  const lines = list.map(formatBug);
  return {
    title: `NPMS 发现 ${list.length} 个新缺陷`,
    text: `### NPMS 发现 ${list.length} 个新缺陷\n\n${lines.join('\n')}`
  };
}

export async function notifyNewBugs(bugs, options = {}) {
  const list = Array.isArray(bugs) ? bugs : [];
  if (!list.length) {
    return { sent: false, reason: 'no-new-bugs' };
  }
  return notifyMarkdown(createBugMarkdown(list), options);
}

export async function notifyMarkdown(message, options = {}) {
  const robotCode = options.robotCode ?? config.dingTalkRobotCode;
  const userIds = options.userIds ?? config.dingTalkUserIds;
  if (options.webhook === undefined && (robotCode || userIds.length)) {
    return notifyRobot(message, { ...options, robotCode, userIds });
  }
  const webhook = options.webhook ?? config.dingTalkWebhook;
  if (!webhook) {
    return { sent: false, reason: 'webhook-not-configured' };
  }
  const secret = options.secret ?? config.dingTalkSecret;
  const configuredMobiles = options.atMobiles ?? config.dingTalkAtMobiles;
  const atMobiles = Array.isArray(configuredMobiles)
    ? configuredMobiles
    : String(configuredMobiles || '')
      .split(',')
      .map((mobile) => mobile.trim())
      .filter(Boolean);
  const payload = {
    msgtype: 'markdown',
    markdown: message,
    at: {
      atMobiles,
      isAtAll: false
    }
  };
  const { url } = signedWebhook(webhook, secret, options.timestamp);
  const { response, result } = await postJson(url, payload, options);
  if (!response.ok || result.errcode !== 0) {
    throw new Error(`钉钉通知发送失败：${result.errmsg || response.statusText}`);
  }
  return { sent: true, message, result };
}

async function notifyRobot(message, options) {
  const { robotCode, userIds } = options;
  if (!robotCode || !Array.isArray(userIds) || !userIds.length) {
    throw new Error('请配置 DINGTALK_ROBOT_CODE 和 DINGTALK_USER_IDS。');
  }
  const accessToken = await getAccessToken(options);
  if (!accessToken) {
    return { sent: false, reason: 'robot-credentials-not-configured' };
  }
  const { response, result } = await postJson(`${apiBase}/robot/oToMessages/batchSend`, {
    robotCode,
    userIds,
    msgKey: 'sampleMarkdown',
    msgParam: JSON.stringify({ title: message.title, text: message.text })
  }, options, { 'x-acs-dingtalk-access-token': accessToken });
  if (!response.ok || result.code) {
    if (response.status === 401) {
      cachedToken = undefined;
    }
    throw new Error(`钉钉单聊通知发送失败：${result.code || response.status} ${result.message || response.statusText}`);
  }
  if (result.invalidStaffIdList?.length || result.flowControlledStaffIdList?.length) {
    throw new Error(`钉钉单聊通知存在未送达用户（无效用户 ${result.invalidStaffIdList?.length || 0}，限流用户 ${result.flowControlledStaffIdList?.length || 0}）。`);
  }
  if (!result.processQueryKey) {
    throw new Error('钉钉单聊通知未返回有效的发送记录。');
  }
  return { sent: true, message, result };
}

async function getAccessToken(options) {
  const appKey = options.appKey ?? config.dingTalkAppKey;
  const appSecret = options.appSecret ?? config.dingTalkAppSecret;
  if (!appKey || !appSecret) {
    return options.accessToken ?? config.dingTalkAccessToken;
  }
  if (cachedToken?.appKey === appKey && cachedToken.appSecret === appSecret && Date.now() < cachedToken.expiresAt) {
    return cachedToken.token;
  }
  const { response, result } = await postJson(`${apiBase}/oauth2/accessToken`, { appKey, appSecret }, options);
  if (!response.ok || !result.accessToken) {
    throw new Error(`钉钉应用授权失败：${result.code || response.status} ${result.message || response.statusText}`);
  }
  cachedToken = {
    appKey,
    appSecret,
    token: result.accessToken,
    expiresAt: Date.now() + Math.max(0, (Number(result.expireIn) - 60) * 1000)
  };
  return cachedToken.token;
}

async function postJson(url, payload, options, headers = {}) {
  const timeoutMs = options.timeoutMs ?? config.dingTalkTimeoutMs;
  const controller = Number.isFinite(timeoutMs) && timeoutMs > 0 ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: controller?.signal
    });
    const result = await response.json().catch(() => ({}));
    return { response, result };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`钉钉通知发送超时（${timeoutMs} ms）。`);
    }
    throw error;
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}
