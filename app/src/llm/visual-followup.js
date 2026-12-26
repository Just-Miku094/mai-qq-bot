import { isVisual } from '../core/media-locator.js';
import { canReadQuotedImage } from './visual-continuity.js';

const followupMs = 90000;

// 只接明确指向刚发画面的追问。单说“好看吗”、要求转发、否定或换话题都不取历史附件。
function askedKind(text) {
  if (!text || text.length > 140 || /[\[\]]|不要|不用|不想|别|无需|算了|忽略|发给|转发|分享|撤回|换个|他人|他的|她的|上次|昨天|之前的/.test(text)) return '';
  if (!/刚才|刚刚|刚发|这张|那张|这段|那段|上张|上一[张条个段]|这个视频|那个视频|图上|图里|视频里/.test(text)) return '';
  if (!/[?？]|什么|哪|几|怎么|啥|多少|看看|看下|看懂|帮我看|说说|读一下|分析|评价|认得|写的|吗|呢/.test(text)) return '';
  const video = /视频|短片|录像/.test(text);
  const image = /图(?!书)|照片|相片|[这那上]一?张/.test(text);
  return image === video ? '' : video ? 'video' : 'image';
}

export function recentVisualForQuestion({ canSeeImages, store, chatKey, cfg = {}, allowFollowup = true }, entries) {
  if (!allowFollowup || !canSeeImages || cfg.api?.vision === false || cfg.messageTypes?.images === false
    || entries.length !== 1 || !store?.recent || !/^(?:group|private):\d+$/.test(chatKey)) return null;
  const q = entries[0];
  if (!q || q.self || q.chatKey !== chatKey || q.eventKind !== 'message' || q.media?.length || q.reply
    || !Number.isSafeInteger(q.id) || !Number.isSafeInteger(q.ts) || !/^\d+$/.test(q.senderId)) return null;
  const kind = askedKind(q.text);
  if (!kind || (kind === 'video' && cfg.messageTypes?.videoFrames === false)) return null;
  const privateChat = chatKey.startsWith('private:');
  if (privateChat && String(q.senderId) !== chatKey.slice(8)) return null;
  if ((!privateChat && q.text.includes('@') && !q.mentionsSelf) || !canReadQuotedImage(q, chatKey, cfg)) return null;

  // 不跳过别人的插话。只允许中间有一次机器人对本人的文字回复。
  const rows = store.recent(chatKey, { beforeId: q.id, limit: 2, scope: 'chat' });
  let row = rows.at(-1);
  if (row?.self) {
    if (row.chatKey !== chatKey || row.media?.length || !row.read || !canReadQuotedImage(row, chatKey, cfg)
      || (!privateChat && String(row.targetUserId) !== String(q.senderId))) return null;
    row = rows.at(-2);
  }
  if (!row || row.self || !row.read || row.eventKind !== 'message' || row.chatKey !== chatKey
    || String(row.senderId) !== String(q.senderId) || !/^-?\d+$/.test(row.mid) || row.id >= q.id
    || !Number.isSafeInteger(row.ts) || row.ts > q.ts || q.ts - row.ts > followupMs
    || Date.now() - row.ts > followupMs || row.ts < (Number(cfg.persona?.changedAt) || 0)
    || row.reply || /\[引用#/.test(row.text) || !canReadQuotedImage(row, chatKey, cfg)) return null;
  const items = row.media?.filter(isVisual);
  if (items?.length !== 1 || items[0].kind !== kind) return null;
  const item = items[0];
  if (item.stickerId || item.isSticker || /表情/.test(item.summary || '') || /表情/.test(row.text)
    || /\.gif$/i.test(item.file || '')) return null;
  return row;
}
