// 本地记忆辅助图片工具：支持只读看图（view_memory_image）与直接发送给 QQ（send_memory_image），
// 只操作 data/memory/assets/manifest.json 登记的精选图，独立于表情包随机库。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../core/config.js';
import { detectImageMime, toVisionImage } from '../llm/gemini-media-inline.js';
import { sanitizeUserText } from '../core/util.js';

export const MAX_MEMORY_IMAGE_SEND_PER_RUN = 2;

export function memoryAssetsDir(dataDir = DATA_DIR) {
  return path.join(path.resolve(String(dataDir || DATA_DIR)), 'memory', 'assets');
}

export function loadMemoryAssetsManifest(dataDir = DATA_DIR) {
  const file = path.join(memoryAssetsDir(dataDir), 'manifest.json');
  try {
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed?.assets) ? parsed.assets : [];
    return list.filter((a) => a && typeof a.id === 'string' && typeof a.file === 'string');
  } catch {
    return [];
  }
}

export function searchMemoryAssets(assets, query = '') {
  const raw = String(query || '').toLowerCase().trim();
  if (!raw) return assets;
  const tokens = [...new Set([
    ...raw.split(/[\s,，、/]+/).filter(Boolean),
    ...(raw.match(/[a-z0-9_]+|[\u4e00-\u9fff]{1,2}/g) || [])
  ])];
  return assets
    .map((asset) => {
      const hay = `${asset.id} ${asset.title || ''} ${(asset.tags || []).join(' ')} ${asset.description || ''}`.toLowerCase();
      let score = hay.includes(raw) ? 20 : 0;
      for (const t of tokens) if (hay.includes(t)) score += t.length >= 2 ? 3 : 1;
      return { asset, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.asset);
}

function selectSafeAssetBuffers(dir, assets, { assetId = '', query = '', limit = 2 } = {}) {
  const cleanId = String(assetId || '').trim();
  const cleanQuery = String(query || '').trim();
  const cap = Math.max(1, Math.min(2, Number(limit) || 2));
  const selected = cleanId
    ? assets.filter((a) => a.id === cleanId).slice(0, 1)
    : searchMemoryAssets(assets, cleanQuery).slice(0, cap);
  if (!selected.length) {
    return { error: `没有找到匹配的记忆参考图；可用 id：${assets.map((a) => a.id).join(', ')}` };
  }
  const rootResolved = path.resolve(dir);
  const loaded = [];
  for (const asset of selected) {
    const full = path.resolve(rootResolved, asset.file);
    if (!full.startsWith(rootResolved + path.sep) || !fs.existsSync(full)) continue;
    const buffer = fs.readFileSync(full);
    if (buffer.length) loaded.push({ asset, buffer, mime: detectImageMime(buffer) || 'image/jpeg' });
  }
  return loaded.length ? { items: loaded } : { error: '参考图文件缺失或无法读取' };
}

export function createMemoryAssetToolDef({ ok, err, imageParts, dataDirFn = () => DATA_DIR }) {
  return {
    name: 'view_memory_image',
    description: '查看本地保存的记忆辅助图片（如角色设定图、全片总览、关键分镜与精修对比图）。当别人问起细节需要自己先看图确认时调用：不传参数返回清单，传 assetId 或 query 直接看图（每次最多 2 张）；若想把图发到 QQ 群/私聊给别人看，请调 send_memory_image。',
    parameters: {
      type: 'object',
      properties: {
        assetId: { type: 'string', description: '精确参考图 id（如 char_overview_28 / all30_overview / clip11_86_basketball）' },
        query: { type: 'string', description: '按关键词匹配参考图（如 "86"、"辛"、"三视图"、"全片"、"披风"）' },
        limit: { type: 'integer', description: 'query 匹配时最多返回几张图（1~2，默认 2）' }
      }
    },
    async execute(ctx, args) {
      try {
        const dataDir = dataDirFn();
        const assets = loadMemoryAssetsManifest(dataDir);
        if (!assets.length) return ok({ total: 0, assets: [], note: '当前还没有存入记忆辅助图片。' });
        const assetId = String(args?.assetId || '').trim();
        const query = String(args?.query || '').trim();
        if (!assetId && !query) {
          return ok({
            total: assets.length,
            assets: assets.map((a) => ({
              id: sanitizeUserText(a.id),
              title: sanitizeUserText(a.title || a.id),
              tags: (a.tags || []).map((t) => sanitizeUserText(String(t))),
              description: sanitizeUserText(a.description || '')
            })),
            note: '请传 assetId 或 query 获取具体图片。'
          });
        }
        const resolved = selectSafeAssetBuffers(memoryAssetsDir(dataDir), assets, { assetId, query, limit: args?.limit });
        if (resolved.error) return err(resolved.error, { reportIncident: false });
        const dataUrls = [];
        const pickedMeta = [];
        for (const { asset, buffer, mime } of resolved.items) {
          const vis = await toVisionImage(buffer, mime, ctx?.signal);
          if (vis?.dataUrl) {
            dataUrls.push(vis.dataUrl);
            pickedMeta.push({ id: asset.id, title: sanitizeUserText(asset.title || ''), description: sanitizeUserText(asset.description || '') });
          }
        }
        if (!dataUrls.length) return err('参考图编码失败', { reportIncident: false });
        return { content: imageParts(JSON.stringify({ count: dataUrls.length, assets: pickedMeta, note: '以下是本地记忆参考图，请结合画面细节自然回答。' }), dataUrls) };
      } catch (error) {
        return err(`读取记忆辅助图片失败：${String(error?.message ?? error).slice(0, 120)}`, { reportIncident: false });
      }
    }
  };
}

export function createSendMemoryImageToolDef({
  ok, err, sendErr = null, afterSent = null, normalizeMid = null, messageTargetError = null, dataDirFn = () => DATA_DIR
}) {
  return {
    name: 'send_memory_image',
    description: '把本地记忆库里保存的精选辅助图片作为普通图片直接发送到当前 QQ 聊天（群友可直接点击保存；单轮最多发 2 张）。当别人想亲眼看看设定图、对比图或某个参考镜头图时调用；只传 assetId 或 query（不传会报错），配文字说明请再用 send_message。',
    parameters: {
      type: 'object',
      properties: {
        assetId: { type: 'string', description: '精确参考图 id（可用 view_memory_image 无参列清单查看）' },
        query: { type: 'string', description: '或传关键词匹配最相关的一张图（如 "三视图"、"86 篮球"、"全片总览"）' },
        replyToMessageId: { type: ['integer', 'string'], description: '可选：要引用的消息 id（聊天记录里的 #数字）' },
        atUserId: { type: ['integer', 'string'], description: '可选：要 @ 的 QQ 号' }
      }
    },
    async execute(ctx, args) {
      try {
        const dataDir = dataDirFn();
        const assets = loadMemoryAssetsManifest(dataDir);
        if (!assets.length) return err('当前没有可发送的记忆辅助图片', { reportIncident: false });
        const assetId = String(args?.assetId || '').trim();
        const query = String(args?.query || '').trim();
        if (!assetId && !query) return err('请传入 assetId 或 query 指定要发送的记忆图片', { reportIncident: false });
        const targetErr = typeof messageTargetError === 'function' ? messageTargetError(ctx, args || {}) : '';
        if (targetErr) return err(targetErr, { reportIncident: false });

        const sentCount = Number(ctx?.session?._memoryImageSentCount) || 0;
        if (sentCount >= MAX_MEMORY_IMAGE_SEND_PER_RUN) {
          return err(`本轮最多发送 ${MAX_MEMORY_IMAGE_SEND_PER_RUN} 张记忆参考图，请先用文字简短回答，别刷屏。`, { reportIncident: false });
        }
        const resolved = selectSafeAssetBuffers(memoryAssetsDir(dataDir), assets, { assetId, query, limit: 1 });
        if (resolved.error) return err(resolved.error, { reportIncident: false });
        const { asset, buffer } = resolved.items[0];
        if (!ctx?.sender?.sendImage) return err('当前会话未接入图片发送能力');

        const mid = typeof normalizeMid === 'function' ? normalizeMid : ((v) => (v == null || v === '' ? '' : String(v).trim()));
        const result = await ctx.sender.sendImage(
          ctx.chatKey,
          { id: `mem_${asset.id}`, desc: sanitizeUserText(asset.title || asset.id), url: `base64://${buffer.toString('base64')}` },
          {
            runId: ctx?.session?.leaseId,
            signal: ctx?.signal,
            replyToMessageId: mid(args?.replyToMessageId) || null,
            atUserId: mid(args?.atUserId) || null
          }
        );
        if (ctx?.session) ctx.session._memoryImageSentCount = sentCount + 1;
        const recordSent = () => {
          ctx?.session?.sent?.push({
            type: 'image',
            text: `[图片:${sanitizeUserText(String(asset.title || asset.id))}]`,
            at: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
            messageId: result?.message_id ?? null
          });
          ctx?.emit?.('session-update', ctx?.session?.id);
        };
        if (typeof afterSent === 'function') afterSent(recordSent);
        else recordSent();

        return ok({ sent: true, assetId: asset.id, title: sanitizeUserText(asset.title || ''), messageId: result?.message_id ?? null, note: '记忆参考图已发出。' });
      } catch (error) {
        return typeof sendErr === 'function' ? sendErr(error) : err(error?.message ?? error);
      }
    }
  };
}

export function createMemoryAssetToolDefs(deps) {
  return [createMemoryAssetToolDef(deps), createSendMemoryImageToolDef(deps)];
}
