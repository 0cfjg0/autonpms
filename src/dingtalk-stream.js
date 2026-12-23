import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';
import { setTimeout as delay } from 'node:timers/promises';
import { config, refreshConfig } from './config.js';
import { enqueueReply } from './dingtalk-inbox.js';
import { notifyMarkdown } from './dingtalk.js';

export async function handleReply(frame, ack, log, send = notifyMarkdown, wake) {
  const message = JSON.parse(frame.data);
  let queued;
  for (let attempt = 0; ; attempt++) {
    try {
      queued = await enqueueReply(message);
      break;
    } catch (error) {
      if (!error.message.includes('已有巡检或状态更新') || attempt >= 120) {
        throw error;
      }
      await delay(500);
    }
  }
  try {
    ack();
  } finally {
    if (queued) {
      wake?.();
    }
  }
  if (!queued) {
    return;
  }
  const { sender } = queued;
  const title = 'AutoNPMS 已收到';
  const text = '消息已入队，处理结果将单独回复。';
  log('钉钉单聊消息已入队');
  try {
    await send({ title, text }, { userIds: [sender] });
  } catch {
    log('钉钉消息已入队，回执发送失败');
  }
}

export function replyListener(log, wake) {
  let client;
  let credentials;
  let pending = Promise.resolve();
  function close() {
    const previous = client;
    client = null;
    previous?.disconnect();
  }
  function sync() {
    refreshConfig();
    const { dingTalkAppKey: clientId, dingTalkAppSecret: clientSecret } = config;
    const ready = clientId && clientSecret && config.dingTalkUserIds.length && config.dingTalkRobotCode;
    if (!config.dingTalkReplies || !ready) {
      close();
      return config.dingTalkReplies ? '缺少机器人配置' : '未开启';
    }
    if (!client || credentials.clientId !== clientId || credentials.clientSecret !== clientSecret) {
      close();
      credentials = { clientId, clientSecret };
      const stream = new DWClient({ ...credentials, keepAlive: true, autoReconnect: true });
      client = stream;
      stream.registerCallbackListener(TOPIC_ROBOT, frame => {
        pending = pending.then(async () => {
          if (stream !== client) {
            return;
          }
          refreshConfig();
          await handleReply(frame, () => stream.socketCallBackResponse(frame.headers.messageId, {}), log, notifyMarkdown, wake);
        }).catch(() => log('钉钉消息处理失败'));
      });
      stream.on('error', () => log('钉钉 Stream 连接异常'));
      stream.connect().catch(() => log('钉钉 Stream 连接失败'));
    }
    return client.connected ? '已连接' : '连接中';
  }
  return { sync, close };
}
