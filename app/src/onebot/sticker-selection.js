import crypto from 'node:crypto';
import { resolveToolCalls } from '../tools/inline-tools.js';

// QQ 常用内容 MD5 当文件名。普通的 image.png、IMG_001.jpg 不足以证明是同一张图。
export function stickerIdentity(media) {
  const file = String(media?.file || '').trim();
  const md5 = /^\{?([0-9a-f]{32})\}?(?:\.[a-z0-9]+)?$/i.exec(file)?.[1]?.toUpperCase();
  if (md5) return md5;
  const raw = String(media?.url || '').trim();
  if (!raw) return '';
  const fileId = /[?&]fileid=([^&#]+)/i.exec(raw)?.[1];
  if (fileId) return fileId;
  // 不把临时签名写入观察记录。没有稳定标识时宁可分开计数。
  return 'url-' + crypto.createHash('sha256').update(raw).digest('hex');
}

export function collectionImages(message) {
  return (Array.isArray(message?.media) ? message.media : []).filter(m => m?.kind === 'image');
}

export function selectToolImage(message, index) {
  const images = collectionImages(message);
  // 看图刷新会将新 URL 追加至记录末尾。同一张图多条地址不等于多张图。
  if (index == null && images.length > 1 && new Set(images.map(stickerIdentity)).size > 1) return { error: '多图消息请指定 imageIndex，从 1 开始只数图片。' };
  const imageIndex = index ?? 1;
  const media = Number.isInteger(imageIndex) && images[imageIndex - 1];
  if (!media?.url || media.fromFile) return { error: '该位置没有可收藏的图片，文件附件不进表情库' };
  const latest = images.findLast(m => m.url && !m.fromFile && stickerIdentity(m) === stickerIdentity(media));
  return { media: latest || media, imageIndex };
}

// 一条消息最多判一张，优先明确的 QQ 表情，再看本会话重复次数。附件不参与。
export function collectionCandidates(message) {
  const unique = new Map();
  for (const [i, media] of collectionImages(message).slice(0, 12).entries()) {
    if (!media.url || media.fromFile) continue;
    const key = stickerIdentity(media);
    const sticker = media.isSticker === true || /表情/.test(String(media.summary || ''));
    if (key && (!unique.has(key) || (sticker && !unique.get(key).sticker))) {
      unique.set(key, { key, media, imageIndex: i + 1, sticker });
    }
  }
  return [...unique.values()];
}

// 只给判图模型看固定词表的数量，不暴露旧图、群名、群友备注或手写指令。
const emotions = {
  问候: /问好|你好|早安|晚安|挥手|打招呼/,
  开心: /开心|哈哈|大笑|笑哭|欢呼|高兴/,
  疑惑: /疑惑|困惑|问号|不解|迷惑/,
  无语: /无语|沉默|无奈|翻白眼|嫌弃/,
  期待: /期待|星星眼|搓手|眼巴巴/,
  感谢: /感谢|谢谢|感恩|鞠躬/,
  亲近: /抱抱|贴贴|撒娇|比心|摸头|安慰/,
  委屈: /委屈|难过|伤心|哭泣|流泪/,
  惊讶: /震惊|惊讶|惊呆|吃惊/,
  调侃: /调侃|坏笑|偷笑|捉弄|得意/,
  生气: /生气|愤怒|气呼呼|恼火|红温/
};

export function stickerMoodSummary(entries) {
  const labels = entries.filter(e => !e.hidden)
    .map(e => [e.localNote, e.desc, e.usage, ...(Array.isArray(e.tags) ? e.tags : [])].filter(Boolean).join(' '))
    .filter(Boolean);
  if (!labels.length) return '';
  const counts = Object.entries(emotions).map(([name, re]) => [name, labels.filter(s => re.test(s)).length]);
  if (!counts.some(([, n]) => n)) return '';
  return '现有图库备注粗略命中（可重叠，0 也可能是漏标）：'
    + counts.map(([name, n]) => name + n).join('、')
    + '。质量相当时优先补较少的日常情绪；常见情绪有独特用法也可收。没有看过旧图，不要声称具体重复。';
}

export function parseStickerPick(response) {
  if (!response || /filter|safety|length|max_tokens/i.test(response.finishReason || '')) return null;
  const message = response.message;
  const calls = resolveToolCalls(message);
  try {
    let pick;
    if (calls.length) {
      const fn = calls[0]?.function;
      if (calls.length !== 1 || fn?.name !== 'submit_sticker_pick') return null;
      pick = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : fn.arguments;
    } else {
      // 兼容只输出裸 JSON 的模型。思考草稿和夹杂说明的示例都不算最终决定。
      const raw = String(message?.content || '').trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, '');
      pick = JSON.parse(raw);
    }
    if (typeof pick?.save !== 'boolean') return null;
    return pick;
  } catch { return null; }
}
