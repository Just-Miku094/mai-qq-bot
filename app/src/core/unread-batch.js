import { safeSlice } from './util.js';

// 与未读领取的原规则一致：首条总能放下，每条预留元信息空间，
// 截断标记不额外计入预算，切分时保留完整的代理对。
export function fitUnreadBatch(pending, maxChars = 32000) {
  const messages = [];
  let chars = 0;
  for (const m of pending) {
    const cut = safeSlice(m.text, 2000);
    const len = cut.length + 100;
    if (messages.length && chars + len > maxChars) break;
    messages.push({ ...m, text: cut.length < m.text.length ? `${cut} [truncated; use get_message_detail]` : m.text });
    chars += len;
  }
  return messages;
}
