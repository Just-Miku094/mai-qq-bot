import fs from 'node:fs';
import { chatAllowed } from '../core/access.js';
import { filterBlockedHistory } from '../core/blocklist.js';
import { getConfig } from '../core/config.js';
import { displayNameOf } from '../core/display-name.js';
import { visibleImpressions } from '../core/memory-visibility.js';
import { isTimeActive } from '../core/time-gate.js';
import { formatShortTime } from '../core/util.js';
import { sampleMomentStickers } from '../llm/moment-style.js';
import { withMediaBudget, mediaDownload, mediaError } from '../core/media-budget.js';
import { assertImageGeometry } from '../tools/media-geometry.js';
import { convertGifToStillStrip } from '../tools/image-downsample.js';
import { DAY_MS, cleanText, dayStartFromKey, imageMime } from './moment-content.js';

function buildMomentCandidates(groups, max = 6) {
  const scored = [];
  for (const group of groups) {
    const messages = Array.isArray(group.messages) ? group.messages : [];
    for (const message of messages) {
      const text = String(message?.text || '').trim();
      if (text.length < 4 || text.length > 220) continue;
      if (/^\[(?:图片|表情包|语音|视频|文件)/.test(text)) continue;
      if (/https?:\/\//i.test(text)) continue;
      if (/^(?:收到|好的|哈哈|草|6|？|\?|在吗|早|晚安|谢谢|1|2)$/.test(text)) continue;
      const score = (message.self ? 3 : 0)
        + (text.length >= 8 ? 2 : 0)
        + (/[?？!！…]/.test(text) ? 1 : 0)
        + (Array.isArray(message.images) && message.images.length ? 1 : 0);
      scored.push({ text, self: message.self === true, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  const seen = new Set();
  for (const item of scored) {
    if (seen.has(item.text)) continue;
    seen.add(item.text);
    picked.push({ id: `moment-${picked.length + 1}`, text: item.text, self: item.self });
    if (picked.length >= Math.max(1, Math.min(8, Number(max) || 6))) break;
  }
  return picked;
}

/**
 * 「我的一天」式纪事判断（启发式，只拦最明显的形态）。
 *
 * 素材是当天的**完整日志**，模型很容易把它复述成按时间线走的纪要 —— 线上实测过
 * 「九点、十一点半、两点、四点、七点、十点，一格一格敲过去」「回我的总共三句」
 * 「全天最长的一条是两个字的」这类正文。提示词已经写了禁令但压不干净（实测过：
 * 加了禁令后仍有一半样本在数次数），所以这里再加一道硬闸。
 *
 * 判断错一次的代价只是让模型重写一次（调用方把重写上限设为一次、第二次照收），
 * 不会因为风格判断把当天的发布卡死。
 */
/**
 * 诚实边界硬闸（self 模式）：正文断言了“我”的现实行动/现场，而 self 素材里根本没有
 * 这些事实 —— 提示词管不住的，这里拦一次让模型改成观点/感受（只重写一次，第二次照收，
 * 与纪事体同口径：风格判断不能把当天的发布卡死）。
 * 观点（“我觉得/我想去”）不算；带明确过去时间的动作（今天/刚/上周 去/吃/买/见）才算。
 */
/** 当前人设的兴趣库（roles/interests.json，self 模式的素材引擎）。读不到给空，不挡发布。 */
function loadPersonaInterests() {
  try {
    const raw = JSON.parse(fs.readFileSync(new URL('../../roles/interests.json', import.meta.url), 'utf8'));
    const perCard = raw && typeof raw === 'object' ? raw : {};
    const templateId = String(getConfig().persona?.templateId || '').trim();
    const hit = templateId && perCard[templateId] ? perCard[templateId] : null;
    return hit ? { topics: hit.topics || [], stances: hit.stances || [] } : { topics: [], stances: [] };
  } catch {
    return { topics: [], stances: [] };
  }
}

async function collectMomentSnapshot(manager, dayKey, cfg) {
  const start = dayStartFromKey(dayKey);
  const end = start + DAY_MS;
  const rootConfig = getConfig();
  if (cfg.source === 'self') {
    return {
      dayKey,
      start,
      end,
      source: 'self',
      selfNames: [rootConfig.persona?.botName, rootConfig.persona?.selfNickname, manager.onebot.selfNickname]
        .filter(Boolean),
      groups: [],
      momentCandidates: [],
      imageMap: new Map(),
      imageCandidates: [],
      // 查重数据源：最近 5 条已发正文（self 模式不收集群聊，但已发历史要防自我重复）
      recentPublished: manager.state.records.filter((record) => record.status === 'published')
        .slice(0, 5).map((record) => record.content)
    };
  }
  // 白名单/黑名单口径只留 chatAllowed 一处：这里原来手抄了一份 allow 的判断、**漏了 deny.groups**
  // （deny 没有界面控件，只能手改 config.json）** —— 被管理员屏蔽的群，当天消息照样进模型提示词。
  // #assertPublishAllowed 用的也是 chatAllowed，但它在模型跑完之后才抛，等于只挡了发布没挡外发。
  const chatKeys = manager.store.listChats()
    .filter((chatKey) => String(chatKey).startsWith('group:'))
    .filter((chatKey) => isTimeActive(chatKey))
    .filter((chatKey) => chatAllowed(chatKey, rootConfig));
  const collected = [];

  for (const chatKey of chatKeys) {
    const [, groupId] = chatKey.split(':');
    const scanLimit = Math.min(2000, Math.max(cfg.maxMessagesPerGroup * 4, 200));
    const dayMessages = filterBlockedHistory(
      manager.store.recent(chatKey, { limit: scanLimit, readOnly: true }), chatKey
    ).filter((message) => Number(message.ts) >= start && Number(message.ts) < end);
    const humanCount = dayMessages.filter((message) => !message.self).length;
    const members = manager.memory.members(chatKey);
    const handoff = manager.memory.getHandoff(chatKey);
    if (humanCount < cfg.minMessagesPerGroup && !members.length && !handoff) continue;
    const groupName = cleanText(await manager.resolveChatName(groupId), 100) || groupId;
    collected.push({
      chatKey,
      groupName,
      humanCount,
      lastTs: dayMessages.at(-1)?.ts || 0,
      messages: dayMessages.slice(-cfg.maxMessagesPerGroup),
      members,
      handoff
    });
  }

  collected.sort((a, b) => b.humanCount - a.humanCount || b.lastTs - a.lastTs);
  const picked = collected.slice(0, cfg.maxGroups);
  const imageMap = new Map();
  let imageSeq = 0;
  const groups = picked.map((group) => {
    const messages = group.messages.map((message) => {
      const media = [];
      let imageIndex = 0;
      for (let index = 0; index < (message.media || []).length; index++) {
        const item = message.media[index];
        if (!cfg.allowImages || item?.kind !== 'image' || !item.url || imageMap.size >= 24) continue;
        const id = `image-${++imageSeq}`;
        imageMap.set(id, {
          id,
          type: 'message',
          chatKey: group.chatKey,
          mid: message.mid,
          mediaIndex: imageIndex++,
          fallbackUrl: String(item.url),
          label: `${group.groupName} / ${message.self ? '我' : displayNameOf(String(message.senderId || ''), message.senderName || '群友')} / ${cleanText(message.text, 100)}`
        });
        media.push(id);
      }
      return {
        at: formatShortTime(message.ts),
        self: message.self === true,
        sender: message.self
          ? (rootConfig.persona?.botName || '我')
          : cleanText(displayNameOf(String(message.senderId || ''), message.senderName || '群友'), 60),
        text: cleanText(message.text, 260),
        images: media
      };
    });
    return {
      chatKey: group.chatKey,
      groupName: group.groupName,
      messageCount: group.humanCount,
      messages,
      memories: group.members.slice(0, 20).map((member) => ({
        name: cleanText(member.name || '群友', 60),
        // 与记忆读侧同一口径：perChat / hidePrivateInGroup 下，私聊来源的印象不能因为
        // 「这个人也在本群说过话」就被写进公开说说（2026-10-19 全项目审查 P2）。
        impressions: visibleImpressions(member.impressions, group.chatKey)
          .slice(-3).map((item) => cleanText(item.content, 220))
      })),
      // 交接文本是模型从群消息整理出来的（很可能原样搬了群友的话），而它是**另一条**注入路径：
      // 整个 snapshot.groups 会被 JSON.stringify 进写说说的提示词（见下面 userPrompt 的拼装），
      // 所以要和记忆读侧（memory-global.formatHandoffForPrompt 必洗）同一口径。
      // 2026-10-01 审查：A1 只洗了群材料，这四行漏了 —— 群友伪造段头被模型写进交接后正好绕过去。
      handoff: group.handoff ? {
        topic: cleanText(group.handoff.topic, 200),
        summary: cleanText(group.handoff.summary, 1200),
        facts: (Array.isArray(group.handoff.facts) ? group.handoff.facts : [])
          .slice(0, 8).map((item) => cleanText(item, 240)).filter(Boolean),
        nextStep: cleanText(group.handoff.nextStep, 400)
      } : null
    };
  });

  if (cfg.allowImages && imageMap.size < 24) {
    try {
      const entries = (await manager.stickers.sync(false)).entries || [];
      const recentRefs = manager.state.records.slice(0, 6).flatMap((r) => (r.imageRefs || []).map((x) => x?.stickerId).filter(Boolean));
      for (const sticker of sampleMomentStickers(entries, recentRefs, manager.random, 12)) {
        if (imageMap.size >= 24) break;
        const id = `image-${++imageSeq}`;
        imageMap.set(id, { id, type: 'sticker', stickerId: sticker.id, fallbackUrl: sticker.url, label: `收藏图：${cleanText(sticker.localNote || sticker.desc || '未备注', 160)}` });
      }
    } catch { /* 配图是可选项 */ }
  }

  while (JSON.stringify(groups).length > cfg.maxPromptChars) {
    const target = [...groups]
      .filter((group) => group.messages.length > 5)
      .sort((a, b) => b.messages.length - a.messages.length)[0];
    if (!target) break;
    target.messages.shift();
  }

  return {
    dayKey,
    start,
    end,
    source: cfg.source,
    selfNames: [rootConfig.persona?.botName, rootConfig.persona?.selfNickname, manager.onebot.selfNickname]
      .filter(Boolean),
    recentPublished: manager.state.records.filter((record) => record.status === 'published')
      .slice(0, 5).map((record) => record.content),
    groups,
    momentCandidates: buildMomentCandidates(groups),
    imageMap,
    imageCandidates: [...imageMap.values()].map((image) => ({
      id: image.id,
      description: image.label
    }))
  };
}

async function resolveImageSource(manager, snapshot, imageId) {
  const candidate = snapshot.imageMap.get(String(imageId || ''));
  if (!candidate) return '';
  if (candidate.type === 'sticker') {
    const sticker = await manager.stickers.findForSend(candidate.stickerId);
    return String(sticker?.url || candidate.fallbackUrl || '');
  }
  if (candidate.type === 'message' && candidate.mid != null) {
    try {
      const message = await manager.onebot.getMsg(candidate.mid);
      const images = (Array.isArray(message?.message) ? message.message : [])
        .filter((segment) => segment?.type === 'image');
      const image = images[candidate.mediaIndex] || images[0];
      const fresh = String(image?.data?.url || image?.data?.file || '').trim();
      if (fresh) return fresh;
    } catch { /* 使用落库地址兜底 */ }
    // 草稿发布通常是次日：QQ 图片链接/ getMsg 可能已失效。用本条消息落库时保存的媒体地址兜底，
    // 不把易过期 URL 写进状态文件（2026-11-03 复核 P2）。
    try {
      const row = manager.store.findByMid?.(candidate.chatKey, candidate.mid);
      const media = Array.isArray(row?.media) ? row.media[candidate.mediaIndex] || row.media[0] : null;
      const stored = String(media?.url || media?.file || '').trim();
      if (stored) return stored;
    } catch { /* 继续走 fallbackUrl */ }
  }
  return String(candidate.fallbackUrl || '');
}

async function loadImageCandidate(manager, snapshot, imageId, signal) {
  const candidate = snapshot.imageMap.get(String(imageId || ''));
  if (!candidate) return null;
  if (candidate.prepared) return candidate.prepared;
  return withMediaBudget({ bytes: 8 * 1024 * 1024, signal }, async () => {
    if (candidate.prepared) return candidate.prepared;
    const source = await resolveImageSource(manager, snapshot, imageId);
    if (!source) return null;
    const { buffer, contentType } = await mediaDownload(signal, async deadline => {
      if (source.startsWith('base64://')) {
        const encoded = source.slice('base64://'.length);
        if (encoded.length > 4 * Math.ceil(8 * 1024 * 1024 / 3)) throw mediaError('input');
        return { buffer: Buffer.from(encoded, 'base64') };
      }
      const safeUrl = await manager.validateImage(source);
      deadline.throwIfAborted();
      return manager.fetchBinary(safeUrl, 8 * 1024 * 1024, deadline);
    });
    signal?.throwIfAborted();
    if (buffer.length > 8 * 1024 * 1024) throw mediaError('input');
    return prepareImageCandidate(candidate, buffer, contentType, signal);
  });
}

async function prepareImageCandidate(candidate, buffer, contentType, signal) {
  const mime = imageMime(buffer, contentType);
  if (!assertImageGeometry(buffer, mime)) throw mediaError('decode', '图片尺寸无法识别');
  // GIF 与消息图片同一收口：主流视觉网关不收 image/gif，且动图情绪在动作里——
  // 抽帧条转 JPEG 给模型判读；空间上传（uploadSource）仍用原始 GIF 保留动画。
  let visionBuffer = buffer;
  let visionMime = mime;
  if (mime === 'image/gif') {
    const strip = await convertGifToStillStrip(buffer, signal);
    signal?.throwIfAborted();
    if (strip?.length) { visionBuffer = strip; visionMime = 'image/jpeg'; }
  }
  const encoded = buffer.toString('base64');
  candidate.prepared = {
    dataUrl: `data:${visionMime};base64,${visionBuffer.toString('base64')}`,
    uploadSource: `base64://${encoded}`
  };
  return candidate.prepared;
}

export {
  collectMomentSnapshot, loadImageCandidate, loadPersonaInterests
};
