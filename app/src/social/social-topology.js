// 星链共鸣 · 全域社交拓扑引擎（2026-12-10）：
//   ① 双向记忆神经桥（Memory ⇄ Qzone）：刷空间认识熟人、回聊天记得刚看过的说说与名片赞；
//   ② 空间 → 私聊跨界回响（Cross-Channel Echo）：高共鸣好友动态触发 8~20 分钟延迟私聊关心；
//   ③ 海边小屋 × 说说 × 个性签名心境微漂移（Tri-Sync Mood Drift）；
//   ④ 多维关系共鸣星图（Chat + Qzone + Profile Likes 综合拓扑）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from '../core/config.js';
import { ttsConfigured } from '../llm/tts-openai.js';
import { displayNameOf } from '../core/display-name.js';
import { visibleImpressions } from '../core/memory-visibility.js';
import { chatAllowed } from '../core/access.js';
import { formatShortTime, minuteOfDayInZone, sanitizeUserText, todayKey } from '../core/util.js';

const STATE_FILE_NAME = 'social-topology.json';
const PROFILE_LIKES_FILE_NAME = 'profile-likes-recent.json';
const HOUR_MS = 3600 * 1000;
const MAX_PULSES = 240;
const MAX_THREADS = 160;
const MAX_OWN_MOMENTS = 60;
const MAX_PROFILE_LIKES = 100;
const MAX_ECHO_HISTORY = 120;
const MAX_SIGNATURES = 40;
const ACTIVE_START_MIN = 9 * 60 + 30;
const ACTIVE_END_MIN = 23 * 60;

const DEFAULT_SETTINGS = Object.freeze({
  memoryBridgeEnabled: true,
  crossEchoEnabled: true,
  signatureSyncEnabled: true,
  cabinAtmosphereEnabled: true,
  echoDailyMax: 2,
  echoUserCooldownHours: 72,
  signatureMinIntervalHours: 24
});

const HIGH_RESONANCE_RE = /难过|委屈|崩了|崩溃|累死|好累|失眠|睡不着|诸事不顺|考砸|补考|挂科|生病|发烧|感冒|住院|焦虑|emo|孤独|没人陪|分手|失业|好开心|上岸|拿奖|录取|生日|纪念日|毕业|出发|旅行|演唱会|漫展|零二|Zero\s*Two|\b02\b/i;
const SOFT_SHARE_RE = /吃|烧烤|火锅|奶茶|甜品|咖啡|晚霞|夕阳|下雨|下雪|海边|星星|猫|狗|游戏|通关|抽卡|新番|歌|听歌|画画|拍|风景/i;
const PRIVACY_SENSITIVE_RE = /https?:\/\/|\b\d{7,12}\b|@|手机号|微信|密码|token|身份证|地址|群号/i;

let activeTopologyInstance = null;

export function setActiveSocialTopology(instance) {
  activeTopologyInstance = instance || null;
}

export function getActiveSocialTopology() {
  return activeTopologyInstance;
}

function clean(value, max = 300) {
  return sanitizeUserText(String(value ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim()).slice(0, max);
}

function readJsonSafe(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* 首次运行或外部文件暂不存在时安全回退默认值 */
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function defaultState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    ownMoments: [],
    feedPulses: [],
    commentThreads: [],
    profileLikes: [],
    echoHistory: [],
    signatureHistory: [],
    lastSyncAt: 0
  };
}

function normalizeSettings(raw = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const clamp = (v, min, max, def) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def;
  };
  return {
    memoryBridgeEnabled: s.memoryBridgeEnabled !== false,
    crossEchoEnabled: s.crossEchoEnabled !== false,
    signatureSyncEnabled: s.signatureSyncEnabled !== false,
    cabinAtmosphereEnabled: s.cabinAtmosphereEnabled !== false,
    echoDailyMax: clamp(s.echoDailyMax, 0, 6, DEFAULT_SETTINGS.echoDailyMax),
    echoUserCooldownHours: clamp(s.echoUserCooldownHours, 6, 336, DEFAULT_SETTINGS.echoUserCooldownHours),
    signatureMinIntervalHours: clamp(s.signatureMinIntervalHours, 6, 168, DEFAULT_SETTINGS.signatureMinIntervalHours)
  };
}

function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 1,
    settings: normalizeSettings(raw.settings),
    ownMoments: Array.isArray(raw.ownMoments) ? raw.ownMoments.slice(0, MAX_OWN_MOMENTS) : [],
    feedPulses: Array.isArray(raw.feedPulses) ? raw.feedPulses.slice(0, MAX_PULSES) : [],
    commentThreads: Array.isArray(raw.commentThreads) ? raw.commentThreads.slice(0, MAX_THREADS) : [],
    profileLikes: Array.isArray(raw.profileLikes) ? raw.profileLikes.slice(0, MAX_PROFILE_LIKES) : [],
    echoHistory: Array.isArray(raw.echoHistory) ? raw.echoHistory.slice(0, MAX_ECHO_HISTORY) : [],
    signatureHistory: Array.isArray(raw.signatureHistory) ? raw.signatureHistory.slice(0, MAX_SIGNATURES) : [],
    lastSyncAt: Number(raw.lastSyncAt) || 0
  };
}

function adminUinSet(cfg = getConfig()) {
  const out = new Set();
  for (const cand of [
    cfg?.admin?.qq,
    cfg?.admin?.uin,
    cfg?.identityPilot?.friendProposal?.ownerUin,
    cfg?.incidentPilot?.ownerUin
  ]) {
    const s = String(cand || '').trim();
    if (/^\d+$/.test(s)) out.add(s);
  }
  if (Array.isArray(cfg?.admin?.qqs)) {
    for (const q of cfg.admin.qqs) {
      const s = String(q || '').trim();
      if (/^\d+$/.test(s)) out.add(s);
    }
  }
  return out;
}

function isDaytimeActive(now = Date.now()) {
  const m = minuteOfDayInZone(now);
  return m >= ACTIVE_START_MIN && m < ACTIVE_END_MIN;
}

export function classifyPostMood(text = '') {
  const s = String(text || '');
  if (/难过|委屈|崩|累|失眠|诸事不顺|考砸|补考|挂科|生病|发烧|焦虑|emo|孤独|恨|惨/.test(s)) return 'low';
  if (/开心|上岸|拿奖|录取|生日|可爱|喜欢|好吃|好看|牛|太棒|哈哈|赢/.test(s)) return 'joy';
  if (/零二|Zero\s*Two|\b02\b/i.test(s)) return 'mention_self';
  return 'daily';
}

export function scoreCrossChannelEcho(post, action = {}, acquaintance = {}) {
  const content = clean(post?.content || '', 300);
  const imgs = Array.isArray(post?.images) ? post.images.length : Number(post?.imagesCount) || 0;
  let score = 0;
  const reasons = [];

  if (HIGH_RESONANCE_RE.test(content)) {
    score += 48;
    reasons.push('高共鸣情绪/近况');
  } else if (SOFT_SHARE_RE.test(content) && (content.length >= 10 || imgs > 0)) {
    score += 22;
    reasons.push('生活碎片分享');
  }

  if (imgs > 0 && content.length >= 6) {
    score += 10;
    reasons.push('带图动态');
  }
  if (action?.action === 'like_comment' || action?.action === 'comment') {
    score += 18;
    reasons.push('已主动互动');
  } else if (action?.action === 'like') {
    score += 8;
  }

  if (acquaintance.isAdmin) {
    score += 22;
    reasons.push('最亲近的人');
  } else if (acquaintance.hasPrivate || (Number(acquaintance.interactions) || 0) >= 40) {
    score += 18;
    reasons.push('高亲密熟人');
  } else if ((Number(acquaintance.interactions) || 0) >= 12) {
    score += 10;
    reasons.push('熟人');
  }

  return { score, reasons, mood: classifyPostMood(content) };
}

export function extractSignatureCandidate(content = '') {
  const raw = String(content || '').trim();
  if (!raw || raw.includes('\n')) return '';
  const text = clean(raw, 40).replace(/[。！？…]+$/, '').trim();
  if (text.length < 6 || text.length > 26) return '';
  if (PRIVACY_SENSITIVE_RE.test(text)) return '';
  return text;
}

export class SocialTopologyEngine {
  constructor({
    dataDir = DATA_DIR,
    memory = null,
    onebot = null,
    scheduleWake = null,
    fetchImpl = fetch,
    cabinUrl = 'http://127.0.0.1:8340/api/state',
    cabinFile = '/mnt/data/qq-agent/life-data/context.json',
    now = () => Date.now(),
    random = Math.random,
    log = console.log
  } = {}) {
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, STATE_FILE_NAME);
    this.profileLikesFile = path.join(dataDir, PROFILE_LIKES_FILE_NAME);
    this.memory = memory;
    this.onebot = onebot;
    this.scheduleWake = typeof scheduleWake === 'function' ? scheduleWake : null;
    this.fetch = fetchImpl;
    this.cabinUrl = cabinUrl;
    this.cabinFile = cabinFile;
    this.now = now;
    this.random = random;
    this.log = log;
    this.cabinCache = { at: 0, value: null };
    this.state = normalizeState(readJsonSafe(this.stateFile, defaultState()));
    this.bootstrapFromDisk();
  }

  #save() {
    this.state.ownMoments = this.state.ownMoments.slice(0, MAX_OWN_MOMENTS);
    this.state.feedPulses = this.state.feedPulses.slice(0, MAX_PULSES);
    this.state.commentThreads = this.state.commentThreads.slice(0, MAX_THREADS);
    this.state.profileLikes = this.state.profileLikes.slice(0, MAX_PROFILE_LIKES);
    this.state.echoHistory = this.state.echoHistory.slice(0, MAX_ECHO_HISTORY);
    this.state.signatureHistory = this.state.signatureHistory.slice(0, MAX_SIGNATURES);
    try {
      writeJsonAtomic(this.stateFile, this.state);
    } catch (error) {
      this.log('[social-topology] 保存台账失败:', error?.message ?? error);
    }
  }

  getSettings() {
    return { ...this.state.settings };
  }

  updateSettings(patch = {}) {
    this.state.settings = normalizeSettings({ ...this.state.settings, ...(patch || {}) });
    this.#save();
    return this.getSettings();
  }

  /** 启动或刷新时从 daily-moments / qzone-interactions / profile-likes-recent 无损冷启动吸纳真实记录。 */
  bootstrapFromDisk() {
    let changed = false;

    const dm = readJsonSafe(path.join(this.dataDir, 'daily-moments.json'), null);
    if (Array.isArray(dm?.records)) {
      for (const rec of dm.records.slice(0, 30)) {
        if (!rec || rec.status !== 'published' || !String(rec.content || '').trim()) continue;
        const tid = String(rec.tid || rec.id || '');
        if (!tid) continue;
        if (this.state.ownMoments.some((m) => m.tid === tid)) continue;
        const imgLabel = Array.isArray(rec.imageRefs) && rec.imageRefs[0]?.label
          ? clean(rec.imageRefs[0].label, 80) : '';
        this.state.ownMoments.push({
          tid,
          dayKey: String(rec.dayKey || todayKey(Number(rec.endedAt || rec.startedAt) || this.now())),
          content: clean(rec.content, 240),
          imageLabel: imgLabel,
          source: String(rec.source || 'daily-moments'),
          ts: Number(rec.endedAt || rec.startedAt || this.now())
        });
        changed = true;
      }
      this.state.ownMoments.sort((a, b) => Number(b.ts) - Number(a.ts));
    }

    const qz = readJsonSafe(path.join(this.dataDir, 'qzone-interactions.json'), null);
    if (Array.isArray(qz?.feeds)) {
      for (const item of qz.feeds.slice(0, 80)) {
        const post = item?.post;
        if (!post?.uin || !post?.tid) continue;
        const key = `${post.uin}:${post.tid}`;
        const existing = this.state.feedPulses.find((p) => p.key === key);
        const ts = Number(post.time) ? Number(post.time) * 1000 : Number(item.updatedAt || item.discoveredAt || this.now());
        const entry = {
          key,
          uin: String(post.uin),
          nickname: clean(post.nickname || '', 60),
          tid: String(post.tid),
          content: clean(post.content || '', 260),
          imagesCount: Array.isArray(post.images) ? post.images.length : 0,
          decision: String(item.decision || (item.status === 'unread' ? 'unread' : 'skip')),
          myComment: clean(item.commentContent || '', 100),
          liked: item.likeStatus === 'done' || Boolean(post.isLiked),
          mood: classifyPostMood(post.content || ''),
          ts
        };
        if (existing) {
          if (existing.decision !== entry.decision || existing.myComment !== entry.myComment || existing.liked !== entry.liked) {
            Object.assign(existing, entry);
            changed = true;
          }
        } else {
          this.state.feedPulses.push(entry);
          changed = true;
        }
      }
      this.state.feedPulses.sort((a, b) => Number(b.ts) - Number(a.ts));
    }

    if (Array.isArray(qz?.comments)) {
      for (const item of qz.comments.slice(0, 80)) {
        const c = item?.comment;
        if (!c?.uin || !item?.key) continue;
        const ts = Number(c.time) ? Number(c.time) * 1000 : Number(item.updatedAt || item.discoveredAt || this.now());
        const entry = {
          key: String(item.key),
          uin: String(c.uin),
          nickname: clean(c.nickname || '', 60),
          postOwnerUin: String(item.postOwnerUin || item.post?.uin || ''),
          postTid: String(item.postTid || item.post?.tid || ''),
          postSnippet: clean(item.postContent || item.post?.content || '', 80),
          theirComment: clean(c.content || '', 180),
          myReply: clean(item.replyContent || '', 120),
          replied: item.replyStatus === 'done' || item.status === 'replied' || Boolean(item.replyContent),
          ts
        };
        const existing = this.state.commentThreads.find((t) => t.key === entry.key);
        if (existing) {
          if (existing.replied !== entry.replied || existing.myReply !== entry.myReply) {
            Object.assign(existing, entry);
            changed = true;
          }
        } else {
          this.state.commentThreads.push(entry);
          changed = true;
        }
      }
      this.state.commentThreads.sort((a, b) => Number(b.ts) - Number(a.ts));
    }

    if (this.ingestProfileLikesFile()) changed = true;

    if (changed) {
      this.state.lastSyncAt = this.now();
      this.#save();
    }
    return changed;
  }

  ingestProfileLikesFile() {
    const raw = readJsonSafe(this.profileLikesFile, null);
    const items = Array.isArray(raw?.items) ? raw.items : [];
    if (!items.length) return false;
    let changed = false;
    for (const item of items) {
      const uin = String(item?.uin || '').trim();
      if (!/^\d+$/.test(uin)) continue;
      const dayKey = String(item.dayKey || todayKey(Number(item.ts) || this.now()));
      const key = `${dayKey}:${uin}`;
      const existing = this.state.profileLikes.find((x) => x.key === key);
      const next = {
        key,
        dayKey,
        uin,
        nickname: clean(item.nick || item.nickname || '', 60),
        count: Math.max(1, Number(item.count) || 1),
        likedBack: Boolean(item.likedBack),
        ts: Number(item.ts) || this.now()
      };
      if (existing) {
        if (next.count > existing.count || (next.likedBack && !existing.likedBack) || next.ts > existing.ts) {
          Object.assign(existing, next, { count: Math.max(existing.count, next.count), likedBack: existing.likedBack || next.likedBack });
          changed = true;
        }
      } else {
        this.state.profileLikes.push(next);
        changed = true;
      }
    }
    this.state.profileLikes.sort((a, b) => Number(b.ts) - Number(a.ts));
    return changed;
  }

  recordOwnMoment({ tid, content, imageLabel = '', source = 'chat-tool', ts = this.now() } = {}) {
    const id = String(tid || `local-${ts}`);
    const cleanContent = clean(content, 240);
    if (!cleanContent) return null;
    const entry = {
      tid: id,
      dayKey: todayKey(ts),
      content: cleanContent,
      imageLabel: clean(imageLabel, 80),
      source: String(source || 'daily-moments'),
      ts: Number(ts) || this.now()
    };
    this.state.ownMoments = [entry, ...this.state.ownMoments.filter((m) => m.tid !== id)];
    this.#save();
    return entry;
  }

  recordFeedPulse({ uin, nickname = '', tid, content = '', imagesCount = 0, decision = 'viewed', myComment = '', liked = false, ts = this.now() } = {}) {
    const uid = String(uin || '').trim();
    const postId = String(tid || '').trim();
    if (!uid || !postId) return null;
    const key = `${uid}:${postId}`;
    const prev = this.state.feedPulses.find((p) => p.key === key);
    const entry = {
      key,
      uin: uid,
      nickname: clean(nickname || prev?.nickname || '', 60),
      tid: postId,
      content: clean(content || prev?.content || '', 260),
      imagesCount: Math.max(Number(imagesCount) || 0, Number(prev?.imagesCount) || 0),
      decision: String(decision || prev?.decision || 'viewed'),
      myComment: clean(myComment || prev?.myComment || '', 100),
      liked: Boolean(liked || prev?.liked),
      mood: classifyPostMood(content || prev?.content || ''),
      ts: Number(ts) || prev?.ts || this.now()
    };
    this.state.feedPulses = [entry, ...this.state.feedPulses.filter((p) => p.key !== key)]
      .sort((a, b) => Number(b.ts) - Number(a.ts));
    this.#save();
    return entry;
  }

  recordCommentThread({ key, uin, nickname = '', postOwnerUin = '', postTid = '', postSnippet = '', theirComment = '', myReply = '', replied = false, ts = this.now() } = {}) {
    const k = String(key || `${postOwnerUin}:${postTid}:${uin}:${ts}`);
    if (!uin) return null;
    const entry = {
      key: k,
      uin: String(uin),
      nickname: clean(nickname, 60),
      postOwnerUin: String(postOwnerUin || ''),
      postTid: String(postTid || ''),
      postSnippet: clean(postSnippet, 80),
      theirComment: clean(theirComment, 180),
      myReply: clean(myReply, 120),
      replied: Boolean(replied),
      ts: Number(ts) || this.now()
    };
    this.state.commentThreads = [entry, ...this.state.commentThreads.filter((t) => t.key !== k)]
      .sort((a, b) => Number(b.ts) - Number(a.ts));
    this.#save();
    return entry;
  }

  recordProfileLikesBatch(infos = [], now = this.now()) {
    const day = todayKey(now);
    let added = 0;
    for (const u of Array.isArray(infos) ? infos : []) {
      const uin = String(u?.uin || '').trim();
      if (!/^\d+$/.test(uin)) continue;
      const key = `${day}:${uin}`;
      const existing = this.state.profileLikes.find((x) => x.key === key);
      const count = Math.max(1, Number(u.count ?? u.customId ?? 1) || 1);
      const nick = clean(u.nick || u.nickname || '', 60);
      const ts = Number(u.latestTime) ? Number(u.latestTime) * 1000 : now;
      if (existing) {
        existing.count = Math.max(existing.count, count);
        if (nick) existing.nickname = nick;
        if (ts > existing.ts) existing.ts = ts;
      } else {
        this.state.profileLikes.push({ key, dayKey: day, uin, nickname: nick, count, likedBack: Boolean(u.likedBack), ts });
        added += 1;
      }
    }
    this.state.profileLikes.sort((a, b) => Number(b.ts) - Number(a.ts));
    this.#save();
    return added;
  }

  /** 空间互动决策前调用：为好友动态/评论作者提供熟人称呼与公开安全印象（不含【】段头）。 */
  buildQzoneAcquaintanceBrief({ uins = [], memory = this.memory } = {}) {
    if (!this.state.settings.memoryBridgeEnabled || !memory) return '';
    const unique = [...new Set((Array.isArray(uins) ? uins : []).map((u) => String(u || '').trim()).filter((u) => /^\d+$/.test(u)))];
    if (!unique.length) return '';
    const admins = adminUinSet();
    const lines = [];
    for (const uin of unique.slice(0, 12)) {
      const member = typeof memory.people?.getMember === 'function'
        ? memory.people.getMember(uin)
        : (typeof memory.globalMembers === 'function' ? memory.globalMembers().find((m) => String(m.userId) === uin) : null);
      const noteName = displayNameOf(uin, member?.name || '');
      const isAdmin = admins.has(uin);
      const interactions = Number(member?.relationship?.interactions) || 0;
      const safeImps = member?.impressions
        ? visibleImpressions(member.impressions, 'group:0', { mode: 'global', hidePrivateInGroup: true })
          .slice(-2)
          .map((e) => clean(e.content, 68))
          .filter(Boolean)
        : [];
      if (!isAdmin && !noteName && !safeImps.length && interactions < 3) continue;
      const tag = isAdmin
        ? '管理员/最亲近的人（公开空间保持含蓄自然、不公开喊Darling）'
        : (interactions >= 50 ? `很熟的朋友（互动${interactions}次）` : (interactions >= 10 ? `熟人（互动${interactions}次）` : '认识的群友'));
      const namePart = noteName ? `常用称呼「${clean(noteName, 24)}」` : `QQ尾号${uin.slice(-4)}`;
      lines.push(`- ${namePart}（${tag}）${safeImps.length ? `：${safeImps.join('；')}` : ''}`);
    }
    if (!lines.length) return '';
    return `空间熟人印象参考（仅用于拿捏称呼与熟稔分寸，严禁把私聊秘密或隐私细节写进公开评论）：\n${lines.join('\n')}`;
  }

  /** 聊天提示词【记忆】段末尾调用：按需注入 02 近期说说与当前聊天对象的空间/名片足迹（无【】段头，空则 0 Token）。 */
  buildChatSocialDigest({ chatKey = '', userIds = [], now = this.now() } = {}) {
    if (!this.state.settings.memoryBridgeEnabled) return '';
    this.ingestProfileLikesFile();
    const lines = [];
    const uids = new Set((Array.isArray(userIds) ? userIds : []).map((u) => String(u || '').trim()).filter(Boolean));
    const isPrivate = String(chatKey).startsWith('private:');
    if (isPrivate) uids.add(String(chatKey).slice(8));

    const recentOwn = this.state.ownMoments.filter((m) => now - Number(m.ts) <= 72 * HOUR_MS).slice(0, 2);
    if (recentOwn.length) {
      const ownText = recentOwn.map((m) => {
        const img = m.imageLabel ? `（配图：${m.imageLabel.slice(0, 24)}）` : '';
        return `「${m.content.slice(0, 44)}」${img}`;
      }).join('；');
      lines.push(`- 我近期发过的空间说说：${ownText}`);
    }

    for (const uin of [...uids].slice(0, 6)) {
      const name = displayNameOf(uin, '') || `对方(${uin.slice(-4)})`;
      const feed = this.state.feedPulses.find((p) => p.uin === uin && now - Number(p.ts) <= 48 * HOUR_MS);
      if (feed) {
        const act = feed.myComment
          ? `我点过赞并评论了「${feed.myComment.slice(0, 32)}」`
          : (feed.liked ? '我点过赞' : '我刷到过');
        lines.push(`- ${clean(name, 20)} 近期发过空间动态：「${feed.content.slice(0, 48)}」（${act}）`);
      }
      const cmt = this.state.commentThreads.find((c) => c.uin === uin && now - Number(c.ts) <= 48 * HOUR_MS);
      if (cmt) {
        const rep = cmt.myReply ? `，我回过「${cmt.myReply.slice(0, 28)}」` : '';
        lines.push(`- ${clean(name, 20)} 曾在空间评论「${cmt.theirComment.slice(0, 42)}」${rep}`);
      }
      const today = todayKey(now);
      const like = this.state.profileLikes.find((l) => l.uin === uin && l.dayKey === today);
      if (like) {
        lines.push(`- ${clean(name, 20)} 今天给我 QQ 名片点了 ${like.count} 个赞${like.likedBack ? '（我已回赞）' : ''}`);
      }
    }

    if (!lines.length) return '';
    return `空间与社交近况（自然记得即可，不要生硬报菜名，也不要把别人私密说说拿到无关群里乱说）：\n${lines.join('\n')}`;
  }

  /** 私聊主动开话题时，如果对方 24h 内发过空间动态或点过名片赞，提供一个自然话头提示（无【】段头）。 */
  proactiveTopicHintForChat(chatKey = '', now = this.now()) {
    if (!this.state.settings.memoryBridgeEnabled || !String(chatKey).startsWith('private:')) return '';
    const uin = String(chatKey).slice(8);
    const feed = this.state.feedPulses.find((p) => p.uin === uin && now - Number(p.ts) <= 24 * HOUR_MS && p.content);
    if (feed) {
      return `顺便一提，你不久前在 QQ 空间看到 TA 发了动态「${feed.content.slice(0, 48)}」，可以顺嘴从这个自然聊起（别说成系统提醒）。`;
    }
    const like = this.state.profileLikes.find((l) => l.uin === uin && l.dayKey === todayKey(now));
    if (like) {
      return `顺便一提，TA 今天刚给你 QQ 名片点了 ${like.count} 个赞，聊起来时可以自然带一句。`;
    }
    return '';
  }

  /** 空间批处理结束后调用：归档动态/评论并按严格护栏评估「空间 → 私聊跨界回响」。 */
  ingestQzoneRun({ feeds = [], replies = [], feedActions = [], replyActions = [], memory = this.memory, scheduleWake = this.scheduleWake, now = this.now() } = {}) {
    const feedActionMap = new Map((Array.isArray(feedActions) ? feedActions : []).map((a) => [a.id, a]));
    const replyActionMap = new Map((Array.isArray(replyActions) ? replyActions : []).map((a) => [a.id, a]));

    for (const item of Array.isArray(feeds) ? feeds : []) {
      const post = item?.state?.post || item?.post;
      if (!post?.uin || !post?.tid) continue;
      const act = feedActionMap.get(item.id) || {};
      this.recordFeedPulse({
        uin: post.uin,
        nickname: post.nickname,
        tid: post.tid,
        content: post.content,
        imagesCount: Array.isArray(post.images) ? post.images.length : 0,
        decision: act.action || item?.state?.decision || 'reviewed',
        myComment: act.content || item?.state?.commentContent || '',
        liked: ['like', 'like_comment'].includes(act.action) || item?.state?.likeStatus === 'done',
        ts: Number(post.time) ? Number(post.time) * 1000 : now
      });
    }

    for (const item of Array.isArray(replies) ? replies : []) {
      const st = item?.state || item;
      const c = st?.comment;
      if (!c?.uin) continue;
      const act = replyActionMap.get(item.id) || {};
      this.recordCommentThread({
        key: st.key,
        uin: c.uin,
        nickname: c.nickname,
        postOwnerUin: st.postOwnerUin || st.post?.uin || '',
        postTid: st.postTid || st.post?.tid || '',
        postSnippet: st.postContent || st.post?.content || '',
        theirComment: c.content,
        myReply: act.content || st.replyContent || '',
        replied: act.action === 'reply' || st.replyStatus === 'done' || st.status === 'replied' || Boolean(act.content || st.replyContent),
        ts: Number(c.time) ? Number(c.time) * 1000 : now
      });
    }

    return this.evaluateAndScheduleEchoes({ feeds, feedActions, memory, scheduleWake, now });
  }

  evaluateAndScheduleEchoes({ feeds = [], feedActions = [], memory = this.memory, scheduleWake = this.scheduleWake, now = this.now() } = {}) {
    const scheduled = [];
    const s = this.state.settings;
    if (!s.crossEchoEnabled || typeof scheduleWake !== 'function') return scheduled;
    const cfg = getConfig();
    if (cfg.runtime?.mode !== 'active' || cfg.runtime?.paused) return scheduled;
    if (!isDaytimeActive(now)) return scheduled;

    const today = todayKey(now);
    let todayCount = this.state.echoHistory.filter((e) => e.dayKey === today).length;
    if (todayCount >= s.echoDailyMax) return scheduled;

    const admins = adminUinSet(cfg);
    const denyPrivate = new Set((cfg.deny?.private || []).map(String));
    const actionMap = new Map((Array.isArray(feedActions) ? feedActions : []).map((a) => [a.id, a]));
    const cooldownMs = s.echoUserCooldownHours * HOUR_MS;

    const candidates = [];
    for (const item of Array.isArray(feeds) ? feeds : []) {
      const post = item?.state?.post || item?.post;
      if (!post?.uin || !post?.tid) continue;
      const uin = String(post.uin);
      if (denyPrivate.has(uin)) continue;
      if (!admins.has(uin) && !chatAllowed(`private:${uin}`)) continue;

      const postMs = Number(post.time) ? Number(post.time) * 1000 : now;
      if (now - postMs > 6 * HOUR_MS) continue;

      const postKey = `${uin}:${post.tid}`;
      if (this.state.echoHistory.some((e) => e.postKey === postKey)) continue;
      const lastForUser = this.state.echoHistory.find((e) => e.uin === uin);
      if (lastForUser && now - Number(lastForUser.ts) < cooldownMs) continue;

      const member = typeof memory?.people?.getMember === 'function' ? memory.people.getMember(uin) : null;
      const interactions = Number(member?.relationship?.interactions) || 0;
      const hasPrivate = Array.isArray(member?.sourceChatKeys) && member.sourceChatKeys.includes(`private:${uin}`);
      const isAdmin = admins.has(uin);
      if (!isAdmin && !hasPrivate && interactions < 12) continue;

      const act = actionMap.get(item.id) || {};
      const evalRes = scoreCrossChannelEcho(post, act, { isAdmin, hasPrivate, interactions });
      if (evalRes.score < 58) continue;
      candidates.push({ uin, post, postKey, act, evalRes });
    }

    candidates.sort((a, b) => b.evalRes.score - a.evalRes.score);
    for (const cand of candidates) {
      if (todayCount >= s.echoDailyMax) break;
      const delayMs = Math.round((8 + this.random() * 12) * 60 * 1000);
      const name = displayNameOf(cand.uin, cand.post.nickname || '') || cand.post.nickname || '对方';
      const didWhat = cand.act.content
        ? `你刚在空间点过赞并留了一句「${clean(cand.act.content, 40)}」`
        : (cand.act.action === 'like' ? '你刚在空间点了个赞' : '你刚刷到这条动态');
      const voiceOpt = ttsConfigured(getConfig()) ? '（若觉得亲口说一句鼓励或轻声安慰更有温度，也可自主选 send_voice 发条短语音）' : '';
      const note = `空间近况回响：你刚刷到 ${clean(name, 24)} 在 QQ 空间发了动态「${clean(cand.post.content, 90)}」（${didWhat}）。如果你觉得值得像真朋友一样顺道私聊关心或搭两句话，就自然发 1~2 句短话${voiceOpt}；如果觉得没必要打扰，直接 finish 不发即可。`;
      try {
        scheduleWake(`private:${cand.uin}`, delayMs, note, { kind: 'selfWake' });
        const rec = {
          id: `${cand.postKey}:${now}`,
          postKey: cand.postKey,
          uin: cand.uin,
          nickname: clean(name, 40),
          contentSnippet: clean(cand.post.content, 80),
          score: cand.evalRes.score,
          mood: cand.evalRes.mood,
          reasons: cand.evalRes.reasons,
          delayMin: Math.round(delayMs / 60000),
          dayKey: today,
          ts: now
        };
        this.state.echoHistory.unshift(rec);
        scheduled.push(rec);
        todayCount += 1;
      } catch (error) {
        this.log('[social-topology] 安排空间跨界私聊回响失败:', error?.message ?? error);
      }
    }

    if (scheduled.length) this.#save();
    return scheduled;
  }

  /** 读取海边小屋 127.0.0.1:8340 实时心境（60s 缓存，失败静默降级）。 */
  async fetchCabinAtmosphere({ force = false } = {}) {
    if (!this.state.settings.cabinAtmosphereEnabled) return null;
    const now = this.now();
    if (!force && this.cabinCache.value && now - this.cabinCache.at < 60000) {
      return this.cabinCache.value;
    }
    try {
      let data = null;
      if (this.fetch === fetch && this.cabinFile && fs.existsSync(this.cabinFile)) {
        const local = readJsonSafe(this.cabinFile, null);
        if (local && local.enabled !== false && (local.activityLabel || local.moodTag)) data = local;
      }
      if (!data) {
        const res = await this.fetch(this.cabinUrl, { signal: AbortSignal.timeout(1200) });
        if (!res.ok) return this.cabinCache.value;
        data = await res.json();
      }
      const s = data?.state || data || {};
      if (!s.activityLabel && !s.moodTag) return this.cabinCache.value;
      const snap = {
        activity: clean(s.activity || '', 40),
        activityLabel: clean(s.activityLabel || '', 60),
        moodTag: clean(s.moodTag || '', 40),
        energy: Math.round(Number(s.energy) || 0),
        mood: Math.round(Number(s.mood) || 0),
        fetchedAt: now
      };
      this.cabinCache = { at: now, value: snap };
      return snap;
    } catch {
      /* 海边小屋未开启或短暂不可达时静默忽略 */
      return this.cabinCache.value;
    }
  }

  getCachedCabinHint() {
    if (!this.state.settings.cabinAtmosphereEnabled || !this.cabinCache.value) return '';
    const c = this.cabinCache.value;
    return `海边小屋此刻氛围参考：${c.activityLabel || '在屋里待着'}（心境：${c.moodTag || '平静'}，精力 ${c.energy}/100）。仅作感官与心境灵感，不编造真实线下出行。`;
  }

  /** 新说说发布后，若为干净短句心境且满足冷却与白天窗口，温柔同步一次 QQ 个性签名。 */
  async maybeDriftSignatureFromMoment({ moment, onebot = this.onebot, now = this.now() } = {}) {
    const s = this.state.settings;
    if (!s.signatureSyncEnabled || !onebot || !moment?.content) return { synced: false, reason: 'disabled_or_empty' };
    const cfg = getConfig();
    if (cfg.runtime?.mode !== 'active' || cfg.runtime?.paused) return { synced: false, reason: 'inactive' };
    if (!isDaytimeActive(now)) return { synced: false, reason: 'quiet_hours' };

    const candidate = extractSignatureCandidate(moment.content);
    if (!candidate) return { synced: false, reason: 'not_short_mood' };

    const latest = this.state.signatureHistory[0];
    if (latest && latest.signature === candidate) return { synced: false, reason: 'same_signature' };
    if (latest && now - Number(latest.ts) < s.signatureMinIntervalHours * HOUR_MS) {
      return { synced: false, reason: 'cooldown' };
    }

    try {
      await onebot.call('set_self_longnick', { long_nick: candidate }, 15000);
      const entry = {
        signature: candidate,
        sourceTid: String(moment.tid || ''),
        dayKey: todayKey(now),
        ts: now
      };
      this.state.signatureHistory.unshift(entry);
      this.#save();
      this.log(`[social-topology] 个性签名心境微漂移成功 → 「${candidate}」`);
      return { synced: true, entry };
    } catch (error) {
      this.log('[social-topology] 个性签名微漂移失败（不影响主流程）:', error?.message ?? error);
      return { synced: false, reason: String(error?.message || error) };
    }
  }

  /** 处理 daily-moments-update 事件：吸收最新说说并尝试签名微漂移。 */
  async onDailyMomentsUpdate({ onebot = this.onebot } = {}) {
    const beforeTid = this.state.ownMoments[0]?.tid || '';
    this.bootstrapFromDisk();
    const newest = this.state.ownMoments[0];
    if (newest && newest.tid !== beforeTid && newest.dayKey === todayKey(this.now())) {
      await this.maybeDriftSignatureFromMoment({ moment: newest, onebot });
    }
  }

  /** 计算多维关系共鸣星图（Chat + Qzone + Profile Likes）。 */
  computeConstellation({ memory = this.memory, now = this.now() } = {}) {
    const admins = adminUinSet();
    const map = new Map();
    const ensure = (uin, fallbackNick = '') => {
      const id = String(uin || '').trim();
      if (!/^\d+$/.test(id)) return null;
      if (!map.has(id)) {
        const display = displayNameOf(id, fallbackNick) || fallbackNick || `QQ ${id.slice(-4)}`;
        map.set(id, {
          uin: id,
          name: clean(display, 24),
          isAdmin: admins.has(id),
          chatInteractions: 0,
          warmth: 0,
          qzoneFeeds: 0,
          qzoneComments: 0,
          profileLikes: 0,
          echoes: 0,
          lastActiveAt: 0,
          recentEvents: []
        });
      }
      const node = map.get(id);
      if (fallbackNick && node.name.startsWith('QQ ')) {
        node.name = clean(displayNameOf(id, fallbackNick) || fallbackNick, 24);
      }
      return node;
    };

    const members = typeof memory?.globalMembers === 'function' ? memory.globalMembers() : [];
    for (const m of members) {
      const n = ensure(m.userId, m.name);
      if (!n) continue;
      n.chatInteractions = Number(m.relationship?.interactions) || 0;
      n.warmth = Number(m.relationship?.warmth) || 0;
      n.lastActiveAt = Math.max(n.lastActiveAt, Number(m.relationship?.lastInteractionAt || m.updatedAt || 0));
    }

    for (const f of this.state.feedPulses) {
      const n = ensure(f.uin, f.nickname);
      if (!n) continue;
      n.qzoneFeeds += 1;
      n.lastActiveAt = Math.max(n.lastActiveAt, Number(f.ts) || 0);
      if (n.recentEvents.length < 6) {
        n.recentEvents.push({
          kind: 'qzone_feed',
          ts: f.ts,
          time: formatShortTime(f.ts),
          text: f.content || '发了一条空间动态',
          sub: f.myComment ? `我评论：${f.myComment}` : (f.liked ? '我点过赞' : '已阅览')
        });
      }
    }

    for (const c of this.state.commentThreads) {
      const n = ensure(c.uin, c.nickname);
      if (!n) continue;
      n.qzoneComments += 1;
      n.lastActiveAt = Math.max(n.lastActiveAt, Number(c.ts) || 0);
      if (n.recentEvents.length < 6) {
        n.recentEvents.push({
          kind: 'qzone_comment',
          ts: c.ts,
          time: formatShortTime(c.ts),
          text: `评了说说：「${c.theirComment}」`,
          sub: c.myReply ? `我回复：${c.myReply}` : '待续'
        });
      }
    }

    for (const l of this.state.profileLikes) {
      const n = ensure(l.uin, l.nickname);
      if (!n) continue;
      n.profileLikes += Number(l.count) || 1;
      n.lastActiveAt = Math.max(n.lastActiveAt, Number(l.ts) || 0);
      if (n.recentEvents.length < 6) {
        n.recentEvents.push({
          kind: 'profile_like',
          ts: l.ts,
          time: formatShortTime(l.ts),
          text: `给名片点了 ${l.count} 个赞`,
          sub: l.likedBack ? '已回赞' : l.dayKey
        });
      }
    }

    for (const e of this.state.echoHistory) {
      const n = ensure(e.uin, e.nickname);
      if (!n) continue;
      n.echoes += 1;
      n.lastActiveAt = Math.max(n.lastActiveAt, Number(e.ts) || 0);
      if (n.recentEvents.length < 6) {
        n.recentEvents.push({
          kind: 'cross_echo',
          ts: e.ts,
          time: formatShortTime(e.ts),
          text: `空间→私聊跨界回响：「${e.contentSnippet}」`,
          sub: `共鸣分 ${e.score}`
        });
      }
    }

    const nodes = [...map.values()].map((n) => {
      const chatScore = Math.min(45, Math.round(Math.log2(n.chatInteractions + 1) * 6 + Math.max(0, n.warmth) * 0.25));
      const qzoneScore = Math.min(35, n.qzoneFeeds * 5 + n.qzoneComments * 8);
      const likeScore = Math.min(20, Math.round(Math.sqrt(n.profileLikes) * 4));
      const recencyBonus = n.lastActiveAt && (now - n.lastActiveAt < 72 * HOUR_MS) ? 8 : 0;
      const totalScore = Math.min(100, chatScore + qzoneScore + likeScore + recencyBonus + (n.isAdmin ? 12 : 0));
      const channels = [];
      if (n.chatInteractions > 0) channels.push('chat');
      if (n.qzoneFeeds > 0 || n.qzoneComments > 0) channels.push('qzone');
      if (n.profileLikes > 0) channels.push('like');
      if (n.echoes > 0) channels.push('echo');
      n.recentEvents.sort((a, b) => Number(b.ts) - Number(a.ts));
      return { ...n, chatScore, qzoneScore, likeScore, totalScore, channels };
    }).filter((n) => n.totalScore >= 8)
      .sort((a, b) => b.totalScore - a.totalScore)
      .slice(0, 18);

    return nodes;
  }

  // 只回放已留存且归属于当前可见节点的事件。聊天只有累计值，不反推时间。
  pulseTimeline(constellation, now) {
    const start = now - 168 * HOUR_MS;
    const visible = new Set(constellation.map((n) => String(n.uin)));
    const buckets = new Map();
    for (const [source, channel] of [['feedPulses', 'qzone'], ['commentThreads', 'qzone'],
      ['profileLikes', 'like'], ['echoHistory', 'echo']]) {
      for (const row of this.state[source]) {
        const uin = String(row.uin);
        const ts = Number(row.ts);
        if (!visible.has(uin) || !(ts >= start && ts <= now)) continue;
        const hour = Math.min(167, Math.floor((ts - start) / HOUR_MS));
        const key = [hour, channel, uin].join('/');
        if (!buckets.has(key)) buckets.set(key, { hour, channel, uin, count: 0 });
        buckets.get(key).count += 1;
      }
    }
    return { start, events: [...buckets.values()].sort((a, b) => a.hour - b.hour) };
  }

  async snapshot({ memory = this.memory, forceCabin = false } = {}) {
    this.bootstrapFromDisk();
    const cabin = await this.fetchCabinAtmosphere({ force: forceCabin });
    const now = this.now();
    const constellation = this.computeConstellation({ memory, now });
    return {
      ok: true,
      settings: this.getSettings(),
      cabin,
      stats: {
        constellationNodes: constellation.length,
        ownMoments: this.state.ownMoments.length,
        feedPulses: this.state.feedPulses.length,
        commentThreads: this.state.commentThreads.length,
        profileLikesToday: this.state.profileLikes.filter((l) => l.dayKey === todayKey(now)).length,
        echoesTotal: this.state.echoHistory.length,
        signaturesTotal: this.state.signatureHistory.length
      },
      constellation,
      timeline: this.pulseTimeline(constellation, now),
      ownMoments: this.state.ownMoments.slice(0, 12),
      feedPulses: this.state.feedPulses.slice(0, 20),
      commentThreads: this.state.commentThreads.slice(0, 20),
      profileLikes: this.state.profileLikes.slice(0, 20),
      echoHistory: this.state.echoHistory.slice(0, 15),
      signatureHistory: this.state.signatureHistory.slice(0, 15),
      lastSyncAt: this.state.lastSyncAt
    };
  }
}
