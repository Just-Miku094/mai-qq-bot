// Qzone 好友动态视觉增强：自动抓取配图并转成 data URL 喂给 Gemini，同时在保存 session 审计前剥离大体积 base64。
import { downloadImageAsDataUrl } from './gemini-media-inline.js';

function cleanLine(value, max = 120) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function sanitizeQzoneMessagesForSession(messages = []) {
  return structuredClone(messages || []).map((message) => {
    if (!Array.isArray(message?.content)) return message;
    message.content = message.content.map((part) => {
      const url = String(part?.image_url?.url || '');
      if (part?.type !== 'image_url' || !url.startsWith('data:')) return part;
      const mime = /^data:([^;,]+)/.exec(url)?.[1] || 'image/jpeg';
      return {
        ...part,
        image_url: {
          ...part.image_url,
          url: `[inline ${mime} omitted from session snapshot; ${url.length} chars]`
        }
      };
    });
    return message;
  });
}

export async function buildQzoneMultimodalUserContent({
  userPrompt,
  feeds = [],
  visionEnabled = false,
  maxImages = 6,
  maxPerPost = 2,
  timeoutMs = 8000,
  signal = null,
  downloadImageFn = downloadImageAsDataUrl
} = {}) {
  if (!visionEnabled || !Array.isArray(feeds) || !feeds.length) {
    return { content: userPrompt, attachedCount: 0 };
  }
  const targets = [];
  const seen = new Set();
  for (const item of feeds) {
    const imgs = Array.isArray(item?.state?.post?.images) ? item.state.post.images : [];
    let perPost = 0;
    for (const rawUrl of imgs) {
      const url = String(rawUrl || '').trim();
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      targets.push({
        id: String(item.id || ''),
        author: cleanLine(item?.data?.author || item?.state?.post?.nickname || '好友', 40),
        url
      });
      perPost += 1;
      if (perPost >= maxPerPost || targets.length >= maxImages) break;
    }
    if (targets.length >= maxImages) break;
  }
  if (!targets.length) return { content: userPrompt, attachedCount: 0 };

  const results = await Promise.all(targets.map(async (target) => {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const sig = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeoutSig])
      : timeoutSig;
    try {
      const dataUrl = await downloadImageFn(target.url, sig);
      if (!dataUrl || !String(dataUrl).startsWith('data:')) return null;
      return { ...target, dataUrl };
    } catch {
      return null;
    }
  }));

  const attached = results.filter(Boolean);
  if (!attached.length) return { content: userPrompt, attachedCount: 0 };

  const manifest = attached.map((item, idx) => `- 图 ${idx + 1}：对应动态 ${item.id}（${item.author}）`);
  return {
    content: [
      {
        type: 'text',
        text: `${userPrompt}\n\n【好友动态配图（已附带以下 ${attached.length} 张动态图片，可结合画面内容自然互动，勿机械描述画面）】\n${manifest.join('\n')}`
      },
      ...attached.map((item) => ({ type: 'image_url', image_url: { url: item.dataUrl } }))
    ],
    attachedCount: attached.length
  };
}
