import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';
import { setTimeout as delay } from 'node:timers/promises';
import { config, refreshConfig } from './config.js';
import { decideFromDingTalk } from './approval.js';
import { notifyMarkdown } from './dingtalk.js';

export async function handleReply(frame, ack, log, send = notifyMarkdown) {
  const message = JSON.parse(frame.data);
  let decision;
  for (let attempt = 0; ; attempt++) {
    try {
      decision = await decideFromDingTalk(message);
      break;
    } catch (error) {
      if (!error.message.includes('已有巡检或状态更新') || attempt >= 120) {
        throw error;
      }
      await delay(500);
    }
  }
  ack();
  if (!decision) {
    return;
  }
  const { ids, approved, sender } = decision;
  const title = decision.merge ? (ids.length ? '已批准合并，等待会话巡检' : '未匹配或编号重复，请使用仓库ID!MR编号') :
    !ids.length ? '未匹配到可审批的缺陷' : approved ? '已批准，等待插件建单' : '已拒绝建单';
  const text = title + (ids.length ? '（' + ids.length + ' 条）\n\n' + ids.map(id => '#' + id).join('、') : '');
  log('钉钉 ' + text);
  try {
    await send({ title, text }, { userIds: [sender] });
  } catch {
    log('钉钉审批已处理，回执发送失败');
  }
}

export function replyListener(log) {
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
          await handleReply(frame, () => stream.socketCallBackResponse(frame.headers.messageId, {}), log);
        }).catch(() => log('钉钉消息处理失败'));
      });
      stream.on('error', () => log('钉钉 Stream 连接异常'));
      stream.connect().catch(() => log('钉钉 Stream 连接失败'));
    }
    return client.connected ? '已连接' : '连接中';
  }
  return { sync, close };
}
