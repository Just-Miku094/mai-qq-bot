import { getConfig } from '../core/config.js';
import { oneBotEventTimeMs } from '../core/history-exclusions.js';
import { pokeId } from '../core/poke.js';
import { createTimeBudget } from '../core/time-budget.js';
import { isTimeActive } from '../core/time-gate.js';
import { sanitizeUserText } from '../core/util.js';
import { ownsSelfTarget, targetMessageId } from '../onebot/event-ownership.js';
import { faceNameOf } from '../onebot/face-catalog.js';
import { allowed } from './http-auth.js';
import { emojiNoticeKey } from './notice-dedup.js';

function describe(likes) {
  return (Array.isArray(likes) ? likes : []).map(like => {
    const emojiId = String(like?.emoji_id ?? '');
    const name = faceNameOf(emojiId);
    const count = Number(like?.count) || 1;
    return `${name ? `「${name}」` : ''}${emojiId || '?'}${count > 1 ? `×${count}` : ''}`;
  }).join('、') || '一个表情';
}

// Only per-chat serialized ingress calls this function. Reserve nothing during
// the await: a lost connection must not suppress a replay on the next socket.
export async function ingestReaction(event, arrivedInactive, ticket, {
  onebot, store, orchestrator, resolveAtName, noticeDedup, notifyStored
}) {
  const group = pokeId(event.group_id);
  const actor = pokeId(event.user_id);
  if (!ticket || !group || !actor || actor === ticket.owner.account
    || [event.sender_id, event.operator_id].some(v => v != null && pokeId(v) !== actor)) return;
  const current = () => {
    if (!ticket.current()) return false;
    const config = getConfig();
    return allowed('group', group, config) && !(config.blocklist?.[group] || []).map(String).includes(actor);
  };
  if (!current()) return;
  const chat = 'group:' + group;
  const key = ticket.owner.account + '/' + emojiNoticeKey(chat, actor, event);
  if (noticeDedup.has(key)) return;
  const lookup = new AbortController();
  const signal = AbortSignal.any([lookup.signal, ticket.signal]);
  const max = Math.max(200, Math.min(15000, Number(getConfig().messageTypes?.enrichTimeoutMs) || 5000));
  const budget = createTimeBudget(max, { signal });
  let name;
  try {
    name = await budget.run(resolveAtName(group, actor, signal, () => !budget.expired && current()));
  } finally {
    lookup.abort();
  }
  if (!current()) return;
  if (!name) {
    const prior = store.recent(chat, { limit: 500 })?.find(m => !m.self && m.senderId === actor && m.senderName);
    name = prior?.senderName || actor;
  }
  const mid = targetMessageId(event.message_id);
  function targetsUs() {
    if (!mid) return false;
    try {
      const row = store.findByMid(chat, mid);
      return ['message', 'face'].includes(row?.eventKind) && row.self === true && row.mid === mid
        && ownsSelfTarget(onebot, ticket.owner, chat, row);
    } catch { return false; }
  }
  const toSelf = targetsUs();
  const verb = event.sub_type === 'remove' ? '撤回了表情回应' : '贴了表情';
  const text = sanitizeUserText(`[贴表情] ${name} ${verb}：${describe(event.likes)}${toSelf ? '（贴的是你说的那条）' : ''}`);
  const add = event.sub_type == null || event.sub_type === 'add';
  const recordOnly = !toSelf || !add || arrivedInactive || !isTimeActive(chat);
  if (!current() || noticeDedup.has(key)) return;
  const stored = store.appendIncoming(chat, {
    mid: null, ts: oneBotEventTimeMs(event), senderId: actor, senderName: name,
    text, media: [], eventKind: 'emoji-like'
  }, { recordOnly });
  noticeDedup.alreadySeen(key);
  notifyStored(chat);
  if (recordOnly) return;
  // Synchronous observers can also stop intake or revoke the target.
  if (!current() || !isTimeActive(chat) || !targetsUs()) {
    store.markRead(chat, [stored.id]);
    return;
  }
  orchestrator.onIncoming(chat);
}
