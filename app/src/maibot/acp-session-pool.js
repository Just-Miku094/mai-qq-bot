// Per-chat stateful ACP session pool with incremental context delta slicing and cache reuse.
// Keeps 0 MB idle agy processes by reusing ACP sessionId via session/resume across calls,
// while rotating automatically on idle timeout, max turns, persona/config hash change, or retraction.
import crypto from 'node:crypto';
import { compactAcpSystemPrompt } from './compact-acp.js';

export const ACP_POOL_DEFAULTS = Object.freeze({
  sessionIdleMinutes: 720,
  sessionMaxTurns: 0,
  coldHeavyIdleMinutes: 6,
  coldHeavyTokens: 60_000,
  hardMaxPromptTokens: 92_000,
  maxCachedSessions: 64,
  maxSeenMessageIds: 400,
  maxSeenImageHashes: 64
});

const DATA_URL_RE = /^data:([^;]+);base64,(.+)$/i;
const RECALLED_LINE = /\[(?:消息)?已撤回\]/;
const MSG_LINE_RE = /^\[[\d-]+\s+[\d:]+\]\s+#(-?\d+)\s+.*$/gm;

const MEMORY_SECTION_PREFIXES = [
  '【记忆】',
  '【对群友的全局印象】',
  '【相关长期记忆】',
  '【本群梗库】'
];

const OMIT_ON_RESUME_PREFIXES = [
  '【可用表情包】',
  '【表情包】',
  '【可用技能】',
  '【上次会话交接】',
  '【当前对话线程】'
];

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function capSet(set, limit) {
  while (set.size > limit) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

export function extractTextAndImages(content, { imagesSupported = true } = {}) {
  const textParts = [];
  const images = [];
  if (typeof content === 'string') {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text);
      } else if (part.type === 'image_url') {
        const url = String(part.image_url?.url || '').trim();
        const m = DATA_URL_RE.exec(url);
        if (m && imagesSupported) {
          images.push({
            mimeType: m[1],
            data: m[2],
            hash: sha256(m[2]).slice(0, 16)
          });
        } else if (url) {
          textParts.push(`[Image URL: ${url.slice(0, 200)}]`);
        }
      }
    }
  }
  return { text: textParts.join('\n'), images };
}

export function computeAcpSystemHash({
  messages = [],
  model = '',
  effort = '',
  tools = null,
  compactSystem = true
} = {}) {
  const sysParts = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '');
    if (role !== 'system' && role !== 'developer') continue;
    const { text } = extractTextAndImages(msg.content, { imagesSupported: false });
    const trimmed = text.trim();
    if (trimmed) sysParts.push(compactSystem ? compactAcpSystemPrompt(trimmed) : trimmed);
  }
  const toolNames = Array.isArray(tools)
    ? tools.map((t) => String(t?.function?.name || t?.name || '').trim()).filter(Boolean).sort()
    : [];
  const payload = `${sysParts.join('\n')}\n|model=${model}|effort=${effort}|tools=${toolNames.join(',')}`;
  return sha256(payload);
}

function extractMessageLines(text) {
  const out = [];
  const src = String(text || '');
  MSG_LINE_RE.lastIndex = 0;
  let match;
  while ((match = MSG_LINE_RE.exec(src)) !== null) {
    // 占位与原文使用不同的去重键。重建后不要为同一条撤回反复清空上下文。
    const mid = match[1];
    const id = RECALLED_LINE.test(match[0]) ? 'recalled:' + mid : mid;
    out.push({ id, mid, line: match[0] });
  }
  return out;
}

function splitSections(text) {
  const src = String(text || '');
  if (!src.trim()) return [];
  return src.split(/(?=^【)/m).map((s) => s.trim()).filter(Boolean);
}

function isMemorySection(sec) {
  return MEMORY_SECTION_PREFIXES.some((p) => sec.startsWith(p));
}

function isOmittedStaticSection(sec) {
  return OMIT_ON_RESUME_PREFIXES.some((p) => sec.startsWith(p));
}

function computeMemoryFingerprint(sections) {
  const mem = sections.filter(isMemorySection);
  return mem.length ? sha256(mem.join('\n\n')) : '';
}

function hasRetractionInvalidation(userText, seenMessageIds) {
  const src = String(userText || '');
  if (src.includes('撤回了一条消息')) return true;
  if (!RECALLED_LINE.test(src) || !seenMessageIds?.size) return false;
  for (const { id, mid } of extractMessageLines(src)) {
    if (id !== mid && seenMessageIds.has(mid)) return true;
  }
  return false;
}

export function collectSeedSnapshot(messages, imagesSupported) {
  const seenMessageIds = new Set();
  const seenImageHashes = new Set();
  const userSections = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || 'user');
    if (role === 'system' || role === 'developer') continue;
    const { text, images } = extractTextAndImages(msg.content, { imagesSupported });
    for (const { id } of extractMessageLines(text)) seenMessageIds.add(id);
    for (const img of images) seenImageHashes.add(img.hash);
    if (role === 'user') userSections.push(...splitSections(text));
  }
  capSet(seenMessageIds, ACP_POOL_DEFAULTS.maxSeenMessageIds);
  capSet(seenImageHashes, ACP_POOL_DEFAULTS.maxSeenImageHashes);
  return {
    seenMessageIds,
    seenImageHashes,
    lastMemoryFingerprint: computeMemoryFingerprint(userSections),
    messagesLen: Array.isArray(messages) ? messages.length : 0
  };
}

function isPastHistorySection(sec) {
  return sec.startsWith('【过去状态】') || sec.startsWith('【生命周期续接】');
}

function sliceStructuredUserSections(text, entry, addedMessageIds) {
  const sections = splitSections(text);
  const hasPastSection = sections.some(isPastHistorySection);
  const hasWakeSection = sections.some((s) => s.startsWith('【本次唤醒】'));
  const currentMemFp = computeMemoryFingerprint(sections);
  const memoryChanged = Boolean(currentMemFp) && currentMemFp !== entry.lastMemoryFingerprint;
  const out = [];

  if (!hasPastSection && !hasWakeSection) {
    if (text.trim()) out.push(text.trim());
    for (const { id } of extractMessageLines(text)) addedMessageIds.push(id);
    return { out, lastMemoryFingerprint: currentMemFp || entry.lastMemoryFingerprint };
  }

  for (const sec of sections) {
    if (isPastHistorySection(sec)) {
      const lines = extractMessageLines(sec);
      const unseen = [];
      for (const item of lines) {
        addedMessageIds.push(item.id);
        if (!entry.seenMessageIds.has(item.id)) unseen.push(item.line);
      }
      if (unseen.length) {
        out.push(['【上轮之后补齐的聊天记录】', ...unseen].join('\n'));
      }
      continue;
    }
    if (isOmittedStaticSection(sec)) continue;
    if (isMemorySection(sec)) {
      if (memoryChanged) out.push(sec);
      continue;
    }
    if (sec.startsWith('【本次唤醒】')) {
      for (const { id } of extractMessageLines(sec)) addedMessageIds.push(id);
    }
    out.push(sec);
  }
  return { out, lastMemoryFingerprint: currentMemFp || entry.lastMemoryFingerprint };
}

// 附图号按当前消息中的实际图片排列。ACP 把本次请求的所有新图放在同一个文本块后面，
// 所以跨消息累计图块号，但每条消息重新计算附图号。仅混排时需要两者的对应关系。
function appendSessionImages(images, seen, attached, addedHashes) {
  let reused = 0;
  const positions = [];
  for (const [index, img] of images.entries()) {
    const label = `附图 ${index + 1}`;
    if (seen.has(img.hash)) {
      reused += 1;
      positions.push(`${label} 复用本会话之前的画面`);
    } else {
      addedHashes.push(img.hash);
      attached.push({ type: 'image', mimeType: img.mimeType, data: img.data });
      positions.push(`${label} 对应本次第 ${attached.length} 个图块`);
    }
  }
  const mapping = reused && reused < images.length ? `本条附图顺序：${positions.join('，')}。` : '';
  return { reused, mapping };
}

function buildIncrementalTurnBlocks(userMsg, entry, { imagesSupported = true, maxTurns = 0 } = {}) {
  const { text, images } = extractTextAndImages(userMsg?.content, { imagesSupported });
  const nextTurn = entry.turns + 1;
  const addedMessageIds = [];
  const addedImageHashes = [];
  const blocks = [];

  const turnLabel = Number(maxTurns) > 0 ? `第 ${nextTurn}/${maxTurns} 轮` : `第 ${nextTurn} 轮`;
  const header = `【增量续聊（${turnLabel}）】上一轮你的工具调用已由宿主执行完毕；请继续沿用本会话开头的【角色设定】与规则处理下方增量上下文。`;
  const sliced = sliceStructuredUserSections(text, entry, addedMessageIds);
  const textOut = [header, ...sliced.out];

  const attachedImages = [];
  const { reused, mapping } = appendSessionImages(images, entry.seenImageHashes, attachedImages, addedImageHashes);
  if (mapping) textOut.push(mapping);
  else if (reused) textOut.push(`[Image already shown earlier in session x${reused}]`);

  blocks.push({ type: 'text', text: textOut.join('\n\n') });
  for (const imgBlock of attachedImages) blocks.push(imgBlock);

  return {
    promptBlocks: blocks,
    snapshot: {
      addedMessageIds,
      addedImageHashes,
      lastMemoryFingerprint: sliced.lastMemoryFingerprint,
      messagesLen: 2
    }
  };
}

function buildIntraTurnBlocks(tailMessages, entry, { imagesSupported = true } = {}) {
  const blocks = [];
  const textOut = ['【同轮工具结果与补充消息】'];
  const attachedImages = [];
  const addedMessageIds = [];
  const addedImageHashes = [];
  let lastMemoryFingerprint = entry.lastMemoryFingerprint;
  const localSeen = new Set(entry.seenMessageIds || []);
  let usefulCount = 0;

  for (const msg of tailMessages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '');
    if (role === 'assistant' || role === 'system' || role === 'developer') continue;
    const { text, images } = extractTextAndImages(msg.content, { imagesSupported });
    if (role === 'tool') {
      for (const { id } of extractMessageLines(text)) addedMessageIds.push(id);
      const label = String(msg.name || msg.tool_call_id || 'tool').trim();
      textOut.push(`【工具返回：${label}】\n${text}`);
      usefulCount += 1;
    } else if (role === 'user') {
      const trimmed = text.trim();
      if (trimmed) {
        const isStructured = trimmed.includes('【本次唤醒】')
          && (trimmed.includes('【过去状态】') || trimmed.includes('【生命周期续接】') || trimmed.includes('【此刻状态】'));
        if (isStructured) {
          const prevCount = addedMessageIds.length;
          const sliced = sliceStructuredUserSections(trimmed, { ...entry, seenMessageIds: localSeen, lastMemoryFingerprint }, addedMessageIds);
          for (let k = prevCount; k < addedMessageIds.length; k += 1) localSeen.add(addedMessageIds[k]);
          lastMemoryFingerprint = sliced.lastMemoryFingerprint;
          if (sliced.out.length) {
            textOut.push(sliced.out.join('\n\n'));
            usefulCount += 1;
          }
        } else {
          for (const { id } of extractMessageLines(trimmed)) {
            addedMessageIds.push(id);
            localSeen.add(id);
          }
          textOut.push(trimmed);
          usefulCount += 1;
        }
      }
    }
    const { reused, mapping } = appendSessionImages(images, entry.seenImageHashes, attachedImages, addedImageHashes);
    if (mapping) textOut.push(mapping);
    else if (reused) textOut.push('[Image already shown earlier in session]');
    usefulCount += images.length - reused;
  }

  if (!usefulCount) return null;
  blocks.push({ type: 'text', text: textOut.join('\n\n') });
  for (const imgBlock of attachedImages) blocks.push(imgBlock);
  return {
    promptBlocks: blocks,
    snapshot: {
      addedMessageIds,
      addedImageHashes,
      lastMemoryFingerprint
    }
  };
}

export class AcpSessionPool {
  constructor({ maxEntries = ACP_POOL_DEFAULTS.maxCachedSessions } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || ACP_POOL_DEFAULTS.maxCachedSessions);
    this.entries = new Map();
    this.stats = {
      totalSeeds: 0,
      totalResumes: 0,
      resumeFallbacks: 0,
      coldHeavyRollovers: 0,
      evictedHardHeavy: 0
    };
  }

  getStats() {
    return {
      activeSessions: this.entries.size,
      totalSeeds: this.stats.totalSeeds,
      totalResumes: this.stats.totalResumes,
      resumeFallbacks: this.stats.resumeFallbacks,
      coldHeavyRollovers: this.stats.coldHeavyRollovers,
      evictedHardHeavy: this.stats.evictedHardHeavy
    };
  }

  activeSessionIds() {
    const out = new Set();
    for (const entry of this.entries.values()) {
      if (entry?.sessionId) out.add(String(entry.sessionId));
    }
    return out;
  }

  getEntry(sessionKey) {
    return sessionKey ? (this.entries.get(String(sessionKey)) || null) : null;
  }

  markInFlight(sessionKey, flag) {
    if (!sessionKey) return;
    const entry = this.entries.get(String(sessionKey));
    if (entry) entry.inFlight = Boolean(flag);
  }

  invalidate(sessionKey, { isFallback = false } = {}) {
    if (sessionKey) this.entries.delete(String(sessionKey));
    else this.entries.clear();
    if (isFallback) this.stats.resumeFallbacks += 1;
  }

  reset() {
    this.entries.clear();
    this.stats = { totalSeeds: 0, totalResumes: 0, resumeFallbacks: 0, coldHeavyRollovers: 0, evictedHardHeavy: 0 };
  }

  prepareTurn({
    sessionKey = '',
    messages = [],
    systemHash = '',
    imagesSupported = true,
    idleMs = ACP_POOL_DEFAULTS.sessionIdleMinutes * 60_000,
    maxTurns = ACP_POOL_DEFAULTS.sessionMaxTurns,
    coldHeavyIdleMs = ACP_POOL_DEFAULTS.coldHeavyIdleMinutes * 60_000,
    coldHeavyTokens = ACP_POOL_DEFAULTS.coldHeavyTokens,
    hardMaxTokens = ACP_POOL_DEFAULTS.hardMaxPromptTokens,
    now = Date.now(),
    buildSeedBlocks
  } = {}) {
    const key = String(sessionKey || '').trim();
    if (!key) {
      return { mode: 'stateless', promptBlocks: buildSeedBlocks(), snapshot: null, closeAfterPrompt: true };
    }

    const entry = this.entries.get(key) || null;
    if (entry?.inFlight) {
      return { mode: 'stateless', promptBlocks: buildSeedBlocks(), snapshot: null, closeAfterPrompt: true };
    }

    const hasAssistantOrTool = (Array.isArray(messages) ? messages : [])
      .some((m) => m && (m.role === 'assistant' || m.role === 'tool'));
    const lastUserMsg = [...(Array.isArray(messages) ? messages : [])]
      .reverse()
      .find((m) => m && m.role === 'user');
    const lastUserText = lastUserMsg ? extractTextAndImages(lastUserMsg.content, { imagesSupported: false }).text : '';

    const turnCap = Number(maxTurns) > 0 ? Number(maxTurns) : 0;
    const idleElapsed = entry ? (now - entry.lastActiveAt) : 0;
    const expired = !entry || (idleElapsed > idleMs);
    const coldHeavy = Boolean(
      entry
      && !expired
      && !hasAssistantOrTool
      && coldHeavyIdleMs > 0
      && coldHeavyTokens > 0
      && idleElapsed > coldHeavyIdleMs
      && (Number(entry.lastPromptTokens) || 0) >= coldHeavyTokens
    );
    const hardHeavy = Boolean(
      entry
      && !expired
      && !coldHeavy
      && !hasAssistantOrTool
      && hardMaxTokens > 0
      && (Number(entry.lastPromptTokens) || 0) >= hardMaxTokens
    );
    const hashMismatch = Boolean(entry && entry.systemHash !== systemHash);
    const overTurns = Boolean(entry && !hasAssistantOrTool && turnCap > 0 && entry.turns >= turnCap);
    const retracted = Boolean(entry && hasRetractionInvalidation(lastUserText, entry.seenMessageIds));

    if (!entry || expired || coldHeavy || hardHeavy || hashMismatch || overTurns || retracted) {
      if (coldHeavy) this.stats.coldHeavyRollovers += 1;
      if (hardHeavy) this.stats.evictedHardHeavy += 1;
      const retireSessionId = entry?.sessionId || '';
      if (entry) this.entries.delete(key);
      return {
        mode: 'seed',
        retireSessionId,
        promptBlocks: buildSeedBlocks(),
        snapshot: collectSeedSnapshot(messages, imagesSupported),
        closeAfterPrompt: turnCap === 1
      };
    }

    if (hasAssistantOrTool) {
      if (messages.length > entry.lastSyncedMessagesLen) {
        const tail = messages.slice(entry.lastSyncedMessagesLen);
        const intra = buildIntraTurnBlocks(tail, entry, { imagesSupported });
        if (intra) {
          intra.snapshot.messagesLen = messages.length;
          return {
            mode: 'resume-intra',
            sessionId: entry.sessionId,
            promptBlocks: intra.promptBlocks,
            snapshot: intra.snapshot,
            closeAfterPrompt: false
          };
        }
      }
      this.entries.delete(key);
      return {
        mode: 'seed',
        retireSessionId: entry.sessionId,
        promptBlocks: buildSeedBlocks(),
        snapshot: collectSeedSnapshot(messages, imagesSupported),
        closeAfterPrompt: turnCap === 1
      };
    }

    if (!lastUserMsg) {
      this.entries.delete(key);
      return {
        mode: 'seed',
        retireSessionId: entry.sessionId,
        promptBlocks: buildSeedBlocks(),
        snapshot: collectSeedSnapshot(messages, imagesSupported),
        closeAfterPrompt: turnCap === 1
      };
    }

    const inc = buildIncrementalTurnBlocks(lastUserMsg, entry, { imagesSupported, maxTurns: turnCap });
    inc.snapshot.messagesLen = messages.length;
    const closeAfterPrompt = turnCap > 0 && (entry.turns + 1) >= turnCap;
    return {
      mode: 'resume-turn',
      sessionId: entry.sessionId,
      promptBlocks: inc.promptBlocks,
      snapshot: inc.snapshot,
      closeAfterPrompt
    };
  }

  commitSuccess(sessionKey, {
    sessionId = '',
    systemHash = '',
    mode = 'seed',
    snapshot = null,
    closeAfterPrompt = false,
    promptTokens = 0,
    now = Date.now()
  } = {}) {
    const key = String(sessionKey || '').trim();
    if (!key || mode === 'stateless') return;

    if (mode === 'seed') this.stats.totalSeeds += 1;
    else if (mode === 'resume-turn' || mode === 'resume-intra') this.stats.totalResumes += 1;

    if (closeAfterPrompt || !sessionId) {
      this.entries.delete(key);
      return;
    }

    const prev = this.entries.get(key);
    let next;
    if (mode === 'seed' || !prev || prev.sessionId !== sessionId) {
      next = {
        sessionId: String(sessionId),
        systemHash: String(systemHash || ''),
        turns: 1,
        createdAt: now,
        lastActiveAt: now,
        seenMessageIds: new Set(snapshot?.seenMessageIds || []),
        seenImageHashes: new Set(snapshot?.seenImageHashes || []),
        lastMemoryFingerprint: String(snapshot?.lastMemoryFingerprint || ''),
        lastSyncedMessagesLen: Number(snapshot?.messagesLen) || 0,
        lastPromptTokens: Math.max(0, Number(promptTokens) || 0),
        inFlight: false
      };
    } else {
      next = prev;
      next.lastActiveAt = now;
      next.inFlight = false;
      if (mode === 'resume-turn') next.turns += 1;
      if (Number(promptTokens) > 0) next.lastPromptTokens = Number(promptTokens);
      for (const id of snapshot?.addedMessageIds || []) next.seenMessageIds.add(id);
      for (const h of snapshot?.addedImageHashes || []) next.seenImageHashes.add(h);
      if (snapshot?.lastMemoryFingerprint !== undefined) {
        next.lastMemoryFingerprint = String(snapshot.lastMemoryFingerprint || '');
      }
      if (Number.isFinite(Number(snapshot?.messagesLen))) {
        next.lastSyncedMessagesLen = Number(snapshot.messagesLen);
      }
    }

    capSet(next.seenMessageIds, ACP_POOL_DEFAULTS.maxSeenMessageIds);
    capSet(next.seenImageHashes, ACP_POOL_DEFAULTS.maxSeenImageHashes);

    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, next);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      this.entries.delete(oldestKey);
    }
  }
}

export const defaultAcpSessionPool = new AcpSessionPool();

export function getAcpSessionPoolStats() {
  return defaultAcpSessionPool.getStats();
}

export function resetAcpSessionPool() {
  defaultAcpSessionPool.reset();
}
