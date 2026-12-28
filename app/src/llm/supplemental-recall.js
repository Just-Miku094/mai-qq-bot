// Reuse the ordinary evidence gate. Never concatenate unrelated speakers,
// replay a chat row into the prompt, or send a supplemental query to an embedder.
import { authoredMessageText } from '../core/util.js';
import { DATA_DIR } from '../core/paths.js';
import { readHistoryExclusions, isExcludedHistoryTime } from '../core/history-exclusions.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { livingMemoryScopeAllowed, normalizeLivingMemoryConfig } from '../living-memory/config.js';
import { uncertainSource } from '../living-memory/local-detail.js';
import { projectionValid } from '../living-memory/fact-source.js';
import { redactionReason } from '../living-memory/util.js';
import { stillPhotoKey } from './visual-continuity.js';

const historical = /记得|还记|上次|之前|来着|上回|那次/;
const key = s => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
function speech(m) {
  return authoredMessageText(m).replace(/@\S+|\[(?:图片|动画表情|表情包|at[^\]]*)\]/gi, ' ').trim();
}
function safe(text, cfg) {
  const clean = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return !redactionReason(clean) && !/已撤回|合并转发|https?:\/\/|(?:\d[ -]?){7,}/i.test(clean)
    && !matchesBlacklistKeyword(clean, cfg.store?.blacklistKeywords);
}

function context(deps, entries) {
  const { livingMemory, proactive, chatKey } = deps;
  if (!livingMemory?.recall || proactive || !/^group:\d+$/.test(chatKey) || !entries?.length || entries.length > 6) return;
  const cfg = livingMemory.getConfig?.() || deps.cfg;
  const limits = normalizeLivingMemoryConfig(cfg?.livingMemory);
  if (limits.mode !== 'active' || !livingMemoryScopeAllowed(limits, chatKey)) return;
  const first = entries[0];
  if (!/^\d+$/.test(first.senderId) || !first.senderName || cfg.blocklist?.[chatKey.slice(6)]?.map(String).includes(String(first.senderId))) return;
  const excluded = readHistoryExclusions(livingMemory.dataDir || DATA_DIR);
  for (const m of entries) {
    if (m.self || m.chatKey !== chatKey || m.eventKind !== 'message'
      || m.senderId !== first.senderId || m.senderName !== first.senderName
      || !Number.isSafeInteger(m.id) || !Number.isSafeInteger(m.ts) || m.ts < first.ts || m.ts - first.ts > 90_000
      || isExcludedHistoryTime(excluded, m.ts) || !safe(speech(m), cfg)
      || /已撤回|合并转发/.test(m.text) || matchesBlacklistKeyword(m.text, cfg.store?.blacklistKeywords)
      || (m.reply && (m !== entries.at(-1) || !m.reply.self)) || (m.text.includes('[引用') && !authoredMessageText(m))) return;
  }
  const text = entries.map(speech).filter(Boolean).join(' ');
  if (text.length > 540 || /换个?话题|不说这个|说错了|发错了|不是这个/.test(text)) return;
  return { cfg, excluded, limits, text, trigger: { ...entries.at(-1), text, mentionsSelf: entries.some(m => m.mentionsSelf) } };
}

// The general recall query still uses the real messages. Only the evidence
// verifier sees this single-speaker view of an already merged burst.
export function burstEvidence(deps) {
  if (deps.triggerEntries?.length > 1) {
    try { return context(deps, deps.triggerEntries)?.trigger; } catch { /* normal recall remains available */ }
  }
  return null;
}

function singlePicture(batch, mm, cfg) {
  if (cfg.api?.vision === false || cfg.messageTypes?.images === false || mm.attachedCount !== 1
    || mm.videoCount || mm.attachedMids?.length !== 1) return;
  const photo = batch.find(m => String(m.mid ?? m.id) === mm.attachedMids[0]);
  const media = photo?.media || [];
  if (photo && !photo.reply && media.length === 1 && media[0]?.kind === 'image'
    && !media[0].isSticker && !media[0].stickerId && !/表情/.test(media[0].summary || '')) return photo;
}

// Use an exact repeated photo only to obtain a unique title, never the
// earlier caption itself, an inferred identity, a URL or archive-only notes.
function repeatedTitle(store, photo, { cfg, excluded }) {
  const stamp = stillPhotoKey(photo.media[0]);
  if (!stamp || !store?.db) return;
  const shots = store.db.prepare(
    'SELECT mid FROM (SELECT mid,media FROM messages WHERE chat_key=? AND sender_id=? AND self=0 '
    + "AND event_kind='message' AND state='acked' AND ts<? AND ts>=? AND id<? ORDER BY ts DESC LIMIT 500) "
    + 'WHERE media LIKE ? LIMIT 6'
  ).all(photo.chatKey, photo.senderId, photo.ts, photo.ts - 180 * 86_400_000, photo.id, '%' + stamp + '%');
  if (shots.length >= 6) return;
  const found = new Map();
  for (const { mid } of shots) {
    if (!/^-?\d+$/.test(mid)) continue;
    const m = store.findByMid(photo.chatKey, mid);
    if (!m?.read || m.self || m.eventKind !== 'message' || m.id >= photo.id || m.senderId !== photo.senderId
      || m.senderName !== photo.senderName || m.reply || m.media?.length !== 1 || stillPhotoKey(m.media[0]) !== stamp
      || isExcludedHistoryTime(excluded, m.ts) || !safe(m.text, cfg) || uncertainSource(m.text) || /发错|认错|似乎|大概|应该是|疑似/.test(m.text)) return;
    for (const [title] of speech(m).matchAll(/《[\p{L}\p{N} ·]{2,40}》/gu)) found.set(title, String(mid));
  }
  if (found.size === 1) {
    const [[title, mid]] = found;
    return { title, mid };
  }
}

function append(message, text) {
  if (typeof message.content === 'string') message.content += '\n\n' + text;
  else message.content[0].text += '\n\n' + text;
}

export function turnRecall(deps) {
  const { initialRecall = {}, store, chatKey, triggerEntries, ctx, session, signal, livingMemory } = deps;
  const used = initialRecall.text || '';
  let attempts = 0;
  let photoReady = false;
  let done = false;
  function note(hit) {
    done = true;
    if (!session.livingMemory) return;
    session.livingMemory.corroborated = true;
    session.livingMemory.supplemental = { source: hit.source, added: 1 };
  }
  async function search(c, source, extra = '', mid) {
    const remainingChars = Math.min(540, c.limits.maxInjectChars - used.length - 2);
    if (done || attempts >= 2 || remainingChars < 136 || !ctx?.mediaSources?.add || signal?.aborted) return;
    const text = [c.text, extra].filter(Boolean).join(' ');
    if (!text || text.length > 600) return;
    attempts++;
    const result = await livingMemory.recall({ chatKey, triggerEntries: [{ ...c.trigger, text }],
      localOnly: true, remainingChars, signal, messageStore: store });
    signal?.throwIfAborted();
    if (!result?.text || result.mode !== 'active' || result.text.length > remainingChars || !result.evidenceMids?.length
      || result.entries?.length !== 1 || result.entries[0]?.scopeKey !== chatKey) return;
    const detail = key(result.evidenceSentence || '');
    if (!detail || key(used).includes(detail)) return;
    if (source === 'visual-query' && !historical.test(c.text)
      && !(extra.match(/\d{2,4}/g) || []).some(n => result.evidenceSentence.match(/\d+/g)?.includes(n))) return;
    const mids = new Set(result.evidenceMids.map(String));
    if (mid) mids.add(mid);
    for (const id of mids) {
      const row = store.findByMid(chatKey, id);
      if (!row?.read || row.eventKind !== 'message' || (!row.self && row.senderId !== c.trigger.senderId)) return;
    }
    // Only commit the dependencies of an accepted supplement. Never count
    // ordinary references as numeric corroboration or suppress a new photo.
    if (!projectionValid(store, chatKey, result.projectionRefs)) return;
    if (result.projectionRefs?.length) deps.projectionRefs?.push(...result.projectionRefs);
    for (const id of mids) ctx.mediaSources.add(id);
    return { source, text: result.text };
  }
  return {
    async prepare(pending, initial = false) {
      try {
        if (done || !triggerEntries?.length || !livingMemory?.recall || deps.proactive) return;
        if (initial && (!pending.attachedCount || initialRecall.evidenceMids?.length)) return;
        const batch = pending.absorbed;
        const c = context(deps, initial ? triggerEntries : [...triggerEntries, ...batch]);
        if (!c) return;
        const delta = key(batch.map(speech).join(' '));
        const prior = key(triggerEntries.map(speech).join(' '));
        const fresh = !initial && delta.length >= 2 && !prior.includes(delta) && !/^(这个|那个|看看|好的|是吗|对了|就是|嗯嗯|图片)$/.test(delta);
        const photo = singlePicture(batch, pending, c.cfg);
        if (!fresh && !photo) return;
        const aboutPast = historical.test(c.text);
        const introduction = c.trigger.mentionsSelf && (initial ? batch.length > 1 : triggerEntries.length > 0)
          && /问|帮我看|请教|看看/.test(c.text);
        const old = photo && aboutPast && !c.text.includes('《') && repeatedTitle(store, photo, c);
        const hit = (fresh || old) && await search(c, old ? 'repeated-photo' : 'followup', old?.title, old?.mid);
        if (hit) {
          append(pending.userMessage, hit.text);
          pending.supplement = hit;
        } else if (photo && deps.queryAvailable && (aboutPast || introduction) && attempts < 2) {
          const clue = aboutPast ? '作品名或零件名' : '作品名和具体数值';
          append(pending.userMessage, '若附图在追问旧事，可用图上确实看清的' + clue + '调用 memory_query（query）核对。看不清或没查到就别猜。');
          pending.photoQuery = true;
        }
      } catch { signal?.throwIfAborted(); }
    },
    commit(pending) {
      photoReady = Boolean(pending.photoQuery);
      if (pending.supplement) note(pending.supplement);
    },
    // Only after the actual model has consumed the image and its allowed read
    // tool succeeded. No tool permission change or extra automatic model turn.
    async fromImageQuery(args) {
      if (!photoReady || done || args?.timeline || typeof args?.query !== 'string') return;
      photoReady = false;
      try {
        const c = context(deps, triggerEntries);
        const term = args.query.trim();
        if (!c || (args.userId && String(args.userId) !== String(c.trigger.senderId))
          || !/^[\p{L}\p{N} 《》·-]{3,40}$/u.test(term) || !safe(term, c.cfg) || historical.test(term) || term.includes('帮我算')
          || !/\p{L}{2}/u.test(term) || key(c.text).includes(key(term))) return;
        // A bare introduction is not evidence that a past event occurred.
        // In that case the ordinary gate still requires specific numerical evidence.
        if (!historical.test(c.text) && !/(?<!\d)\d{2,4}(?!\d)/.test(term)) return;
        const hit = await search(c, 'visual-query', term);
        if (hit) { note(hit); return hit.text; }
      } catch { signal?.throwIfAborted(); }
    }
  };
}
