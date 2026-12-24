import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config, refreshConfig } from './config.js';
import { applyDecision, canDecide } from './approval.js';
import { availableMerges, token } from './merge.js';
import { notifyMarkdown } from './dingtalk.js';
import { readState, saveState, withStateLock } from './state-store.js';

function authorized(m) {
  return config.dingTalkReplies && m.robotCode && m.robotCode === config.dingTalkRobotCode &&
    config.dingTalkUserIds.includes(m.sender);
}

export async function enqueueReply(message) {
  const m = { sender: message.senderStaffId, robotCode: message.robotCode, corp: message.senderCorpId,
    msgId: message.msgId, sentAt: Number(message.createAt), text: String(message.text?.content || '').trim() };
  if (!authorized(m) || message.conversationType !== '1' || message.msgtype !== 'text' ||
      !m.corp || m.corp !== message.chatbotCorpId || !m.msgId || !m.text ||
      !Number.isSafeInteger(m.sentAt) || m.sentAt <= 0 || m.sentAt > Date.now() + 60000) {
    return null;
  }
  return withStateLock(async () => {
    const state = await readState();
    const inbox = state.inbox ||= [];
    const receipts = state.dingTalkReceipts || [];
    if (receipts.includes(m.msgId) || inbox.some(item => item.msgId === m.msgId)) {
      return null;
    }
    state.dingTalkReceipts = [...receipts, m.msgId].slice(-1000);
    inbox.push(m);
    await saveState(state);
    return m;
  });
}

function sameChat(a, b) {
  return a.sender === b.sender && a.robotCode === b.robotCode && a.corp === b.corp;
}

export function pendingChats(state) {
  const pending = (state.inbox || []).filter(m => !m.done && authorized(m));
  return pending.filter((msg, i) => !pending.slice(0, i).some(prev => sameChat(prev, msg)));
}

export function retryReply(msgId, send = notifyMarkdown) {
  return withStateLock(async () => {
    const state = await readState();
    const message = pendingChats(state).find(item => item.msgId === msgId);
    if (message?.reply && !(message.until > Date.now())) {
      return deliver(state, message, send);
    }
  });
}

async function deliver(state, m, send) {
  try {
    const response = await send({ title: 'AutoNPMS 处理结果', text: m.reply },
      { userIds: [m.sender], robotCode: m.robotCode });
    if (!response.sent) {
      return { sent: false };
    }
  } catch {
    return { sent: false };
  }
  m.done = Date.now();
  const recent = state.inbox.filter(item => item.done && sameChat(m, item)).slice(-10);
  state.inbox = state.inbox.filter(item => !item.done || !sameChat(m, item) || recent.includes(item));
  await saveState(state);
  return { sent: true };
}

export function registerInbox(server, result, send = notifyMarkdown) {
  const tool = (name, description, inputSchema, handler) => {
    server.registerTool(name, { description, inputSchema }, input => withStateLock(async () => {
      refreshConfig();
      const state = await readState();
      const inbox = state.inbox || [];
      const item = input.ticket && inbox.find(m => m.ticket === input.ticket);
      if (input.ticket && (!item || !authorized(item) || item.reply || item.until <= Date.now())) {
        throw new Error('消息已处理或领取已失效');
      }
      return result(await handler(state, input, item));
    }));
  };
  tool('next_dingtalk_message', '领取一条待模型理解的单聊文本，返回同一人的历史和可审批对象。', {}, async state => {
    const inbox = state.inbox || [];
    const m = pendingChats(state).find(msg => !(msg.until > Date.now()));
    if (!m) {
      return { empty: true };
    }
    if (m.reply) {
      return { redelivery: true, ...await deliver(state, m, send) };
    }
    m.ticket = randomUUID();
    m.until = Date.now() + 10 * 60000;
    await saveState(state);
    const bugs = Object.values(state.bugs);
    return { ticket: m.ticket, text: m.text, sentAt: m.sentAt, applied: m.applied,
      history: inbox.filter(x => x.done && sameChat(x, m)).map(({ text, reply, sentAt }) => ({ text, reply, sentAt })),
      candidates: bugs.filter(b => canDecide(b, m)).map(({ id, title, analysis: a }) =>
        ({ id, title, targets: a.targets, notifiedAt: a.notifiedAt })),
      merges: availableMerges(state, m).map(p => ({ key: token(p), id: p.id, repo: p.repo,
        head: p.head, base: p.base, commit: p.commit, notifiedAt: p.notice.at })),
      tracked: bugs.filter(b => b.analysis?.replyScope?.robotCode === m.robotCode &&
        b.analysis.replyScope.userIds.includes(m.sender) && Date.parse(b.analysis.notifiedAt) <= m.sentAt &&
        b.analysis.workitemId).map(({ id, title, analysis: a }) =>
        ({ id, title, workspaceId: a.workspaceId, workitemId: a.workitemId, status: a.status, createdAt: a.createdAt })) };
  });

  const ticket = z.string().uuid();
  const ids = z.array(z.string().min(1)).default([]);
  tool('apply_dingtalk_decision', '仅提交本条真人明确授权的具体缺陷编号或 MR key，不明确时先追问。',
    { ticket, approve: ids, reject: ids, merge: ids }, async (state, { approve, reject, merge }, m) => {
      if (m.applied) {
        throw new Error('本条消息已执行审批，请复核结果后回复');
      }
      const bugs = [...approve, ...reject];
      const available = availableMerges(state, m);
      const pulls = merge.map(key => available.filter(p => token(p) === key));
      if ((!bugs.length && !merge.length) || new Set(bugs).size !== bugs.length ||
          new Set(merge).size !== merge.length || pulls.some(matches => matches.length !== 1) ||
          bugs.some(id => !Object.hasOwn(state.bugs, id) || !canDecide(state.bugs[id], m))) {
        throw new Error('范围为空、重复或不在该消息可审批范围内，未执行');
      }
      for (const id of bugs) {
        applyDecision(state.bugs[id].analysis, approve.includes(id), m.text,
          { source: 'dingtalk', sender: m.sender, messageId: m.msgId, sentAt: m.sentAt });
      }
      for (const [p] of pulls) {
        p.approved = { sender: m.sender, msgId: m.msgId, at: Date.now(), commit: p.commit };
      }
      m.applied = { approve, reject, merge };
      await saveState(state);
      return m.applied;
    });

  tool('reply_dingtalk_message', '向原发件人发送追问或真实处理结果，结束当前消息。发送失败自动重试。',
    { ticket, text: z.string().trim().min(1).max(3000) }, async (state, input, m) => {
      m.reply = input.text;
      delete m.until;
      await saveState(state);
      return deliver(state, m, send);
    });
}
