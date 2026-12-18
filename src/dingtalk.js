import crypto from 'node:crypto';
import { config } from './config.js';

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
  const webhook = options.webhook ?? config.dingTalkWebhook;
  if (!webhook) {
    return { sent: false, reason: 'webhook-not-configured' };
  }
  const secret = options.secret ?? config.dingTalkSecret;
  const message = createBugMarkdown(list);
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
  const timeoutMs = options.timeoutMs ?? config.dingTalkTimeoutMs;
  const controller = Number.isFinite(timeoutMs) && timeoutMs > 0 ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller?.signal
    });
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
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.errcode) {
    throw new Error(`钉钉通知发送失败：${result.errmsg || response.statusText}`);
  }
  return { sent: true, message, result };
}
