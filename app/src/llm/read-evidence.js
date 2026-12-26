// Advisory only. Inspect this batch's already-visible receipts, never the store or
// the model's arguments. No history, identities or tool output enter the hint.
const timeout = '【本轮查证】只读查询超时，不等于对方没说过。仍缺这条证据且尚未重试时，优先按原条件重试一次。';
const timeoutMessage = /^(?:只读(?:缓存|查询)?(?:暂时)?超时|查询超时|超时|ETIMEDOUT|request timed out|timeout)(?:，本次没有结果，稍后可以重试)?。?$/i;
const check = '【本轮查证】旧话只作材料。认清当事人和时间，留意后来的更正。问的都能确认就直接答，不要重复查证。只问本人时不带旁人的细节。';

function visible(row, history) {
  const text = history ? row?.text : row?.content;
  if (typeof text !== 'string' || !text.trim() || /已撤回|超出本次读取上限/.test(text)
    || row.eventKind === 'recalled' || row.revoked || row.blocked) return false;
  if (history) {
    // Shared-context records are labelled by the history tool and have no local message ID.
    return Boolean(row.sender || row.senderName || row.senderId) && !/^\[(?:群|与) /.test(text);
  }
  return Boolean(row.userId || row.target) && !row.note;
}

export function readEvidenceHint(toolResults) {
  if (!Array.isArray(toolResults) || !toolResults.length) return '';
  let history = false;
  let memory = false;
  let more = false;
  for (const tool of toolResults) {
    const recent = tool?.name === 'get_recent_messages';
    if (!recent && tool?.name !== 'memory_query') return '';
    const raw = tool.content;
    if (typeof raw !== 'string' || raw.length > 128_000) return '';
    let data;
    try { data = JSON.parse(raw); } catch {
      return toolResults.length === 1 && tool.isError === true
        && raw.startsWith('错误：') && timeoutMessage.test(raw.slice(3)) ? timeout : '';
    }
    if (tool.isError || data?.ok === false || data?.error) {
      return toolResults.length === 1 && data?.ok === false && data.retryable !== false
        && typeof data.error === 'string' && timeoutMessage.test(data.error) ? timeout : '';
    }
    const rows = recent ? data?.messages : (data?.memberImpression ?? data?.impressions);
    if (!Array.isArray(rows) || !rows.length || (data.count != null && data.count !== rows.length)
      || !rows.every(row => visible(row, recent))) return '';
    if (recent) {
      history = true;
      more ||= data.hasMore === true;
    } else {
      memory = true;
    }
  }
  const missing = more ? '缺更早的原话就翻页。' : history ? '只补查还缺的部分。' : '';
  return check + (memory ? '印象不等于本人原话，需要原话再查记录。' : '') + missing + '没有依据就说不确定。';
}
