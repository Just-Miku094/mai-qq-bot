// Advisory only. Inspect this batch's already-visible receipts, never the store or
// the model's arguments. No history, identities or tool output enter the hint.
const timeout = '【本轮查证】只读查询超时，不等于对方没说过。仍缺这条证据且尚未重试时，优先按原条件重试一次。';
const timeoutMessage = /^(?:只读(?:缓存|查询)?(?:暂时)?超时|查询超时|超时|ETIMEDOUT|request timed out|timeout)(?:，本次没有结果，稍后可以重试)?。?$/i;
const check = '【本轮查证】旧话只作材料，核对当事人、时间和更正。';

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

function inspectBatch(toolResults) {
  if (!Array.isArray(toolResults) || !toolResults.length) return '';
  let history = false;
  let memory = false;
  let more = false;
  let empty = false;
  let blankPage = false;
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
    if (!Array.isArray(rows) || (data.count != null && data.count !== rows.length)
      || !rows.every(row => visible(row, recent))) return '';
    if (!rows.length) {
      // The timeline and unfiltered roll-up are not keyword misses.
      if (recent) {
        if (data.count !== 0 || data.hasMore === true) return '';
        blankPage = true;
        continue;
      }
      if (data.hasMore != null) return '';
      if (!(typeof data.query === 'string' && data.query.trim())
        && !(data.ok === true && data.count === 0 && Array.isArray(data.impressions))) return '';
      empty = true;
    } else if (recent) {
      // get_recent_messages silently cuts at either cap. safeSlice may also
      // leave one code unit unused when a surrogate pair straddles the cap.
      if (rows.some(row => row.text.length >= 1999)
        || rows.reduce((n, row) => n + row.text.length, 0) >= 23999) return '';
      history = true;
      more ||= data.hasMore === true;
    } else {
      memory = true;
    }
  }
  if ((memory && empty) || (blankPage && (history || memory))) return '';
  return { history, memory, more, empty, blankPage };
}

const avoidLoop = '同一人的同一问题，没新线索就别换人名或主题来回查印象。';
const notFound = '没有依据就保留未知，用自己的话说清哪一点目前没找到，别断言对方从未提过或记录不可见。';

function advice(batch, historySeen, missed) {
  if (batch.blankPage) {
    return missed ? '【本轮查证】这页没有可见记录。' + avoidLoop + '有新线索或明确要找更早的记录时仍可补查。' + notFound : '';
  }
  if (!batch.history && batch.empty) {
    const next = historySeen ? '结合已读记录，缺更早的原话才往前翻。' : '需要本人原话就先翻聊天记录。';
    return '【本轮查证】本次印象没命中。' + avoidLoop + next + notFound;
  }
  const specific = batch.history
    ? '本人原话都能确认就直接回，不要重复查证。只问本人时不带旁人细节。除非另问印象，别再查印象核对原话。' + (missed ? avoidLoop : '')
    : '';
  const missing = batch.more ? '缺更早的原话就翻页。' : batch.history ? '只补查还缺的部分。' : '';
  const impression = batch.memory ? '印象不等于本人原话，只问印象且已答全就停，需要原话再查记录。' : '';
  return check + specific + impression + missing + notFound;
}

// Keep no text, names, IDs or scores. Scope both flags to this turn and drop
// them when the input changes or the batch is mixed, blocked or unrecognised.
export function createReadEvidenceHint() {
  let previous;
  let historySeen = false;
  let missed = false;
  return (toolResults, revision = 0) => {
    const batch = inspectBatch(toolResults);
    if (revision !== previous || typeof batch === 'string') {
      historySeen = false;
      missed = false;
    }
    previous = revision;
    if (typeof batch === 'string') return batch;
    historySeen ||= batch.history || batch.blankPage;
    missed = !batch.memory && (missed || batch.empty);
    return advice(batch, historySeen, missed);
  };
}

// Without a turn, do not try to reason about failed prior searches.
export function readEvidenceHint(toolResults) {
  const batch = inspectBatch(toolResults);
  if (typeof batch === 'string') return batch;
  return batch.empty || batch.blankPage ? '' : advice(batch, false, false);
}
