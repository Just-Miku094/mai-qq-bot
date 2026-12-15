// 会话内 4 大实时 QQ 空间与社交拓扑 MCP 工具：
//   ① qzone_peek         — 实时查看好友空间说说 / 自己说说及评论 / 好友动态流
//   ② qzone_react        — 当场给空间说说点赞或留短评（防风控限频 + 同步去重）
//   ③ qzone_post_moment  — 灵感直发或应管理员要求发一条空间说说（可配表情库/参考明信片）
//   ④ social_footprint   — 查看今日名片点赞榜、近期空间互动与某人多维社交轨迹
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, getConfig } from '../core/config.js';
import { displayNameOf } from '../core/display-name.js';
import { historyAllowsSourceTime } from '../core/history-exclusions.js';
import { formatShortTime, sanitizeUserText, todayKey } from '../core/util.js';
import { parseQzoneFeed, QzoneWebClient } from '../onebot/qzone-feed.js';
import { toVisionImage } from '../llm/gemini-media-inline.js';
import { loadMemoryAssetsManifest, memoryAssetsDir } from '../tools/memory-assets.js';
import { getActiveSocialTopology } from './social-topology.js';
import { captureBilibiliSnapshot, captureWebpageSnapshot, extractBvidSync, loadSnapshotById } from './media-snapshot.js';

const HOUR_MS = 3600 * 1000;
const REACT_MAX_PER_HOUR = 4;
const POST_COOLDOWN_MS = 6 * HOUR_MS;
const POST_MAX_PER_DAY = 2;
const PRIVACY_BLOCK_RE = /https?:\/\/|\b\d{7,12}\b|token|api[_-]?key|sk-fish/i;

const reactTimestamps = [];
const postTimestamps = [];
let activeQzoneManager = null;

export function setActiveQzoneManager(manager) {
  activeQzoneManager = manager || null;
}

export function resetSocialToolRateLimits() {
  reactTimestamps.length = 0;
  postTimestamps.length = 0;
}

function clean(value, max = 300) {
  return sanitizeUserText(String(value ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim()).slice(0, max);
}

function ok(data) {
  return { content: JSON.stringify({ ok: true, ...data }), isError: false };
}

function err(message, extra = {}) {
  return { content: JSON.stringify({ ok: false, error: String(message), ...extra }), isError: true, reportIncident: false };
}

function isAdminContext(ctx, cfg = getConfig()) {
  const admins = new Set(
    [cfg?.admin?.qq, cfg?.admin?.uin, cfg?.identityPilot?.friendProposal?.ownerUin, cfg?.incidentPilot?.ownerUin, ...(cfg?.admin?.qqs || [])]
      .map((x) => String(x || '').trim())
      .filter((x) => /^\d+$/.test(x))
  );
  if (ctx?.kind === 'private' && admins.has(String(ctx?.chatId || ''))) return true;
  if (Array.isArray(ctx?.triggerEntries) && ctx.triggerEntries.some((m) => admins.has(String(m?.senderId || '')))) {
    return true;
  }
  return false;
}

function pruneRecent(list, windowMs, now = Date.now()) {
  const cutoff = now - windowMs;
  while (list.length && list[0] < cutoff) list.shift();
}

function resolveOptionalImageBase64(ctx, { stickerId = '', memoryImageId = '', snapshotId = '' } = {}) {
  const snapId = String(snapshotId || '').trim();
  if (snapId) {
    const snap = loadSnapshotById(snapId);
    if (!snap) return { error: `找不到或已过期的实况截图 ${snapId}，请先调用 capture_media_snapshot 重新抓拍` };
    return {
      image: snap.base64Uri,
      label: clean(snap.meta?.caption || snap.meta?.title || '实况截图', 60)
    };
  }
  const sid = String(stickerId || '').trim();
  if (sid && ctx?.stickers && typeof ctx.stickers.get === 'function') {
    const entry = ctx.stickers.get(sid);
    if (!entry) return { error: `找不到表情包 ${sid}` };
    const local = typeof ctx.stickers.localPath === 'function' ? ctx.stickers.localPath(entry) : entry.localPath;
    if (local && fs.existsSync(local)) {
      const buf = fs.readFileSync(local);
      return {
        image: `base64://${buf.toString('base64')}`,
        label: clean(entry.description || entry.label || '收藏表情图', 60)
      };
    }
    if (entry.url && /^https?:\/\//i.test(entry.url)) {
      return { image: entry.url, label: clean(entry.description || entry.label || '收藏表情图', 60) };
    }
  }
  const mid = String(memoryImageId || '').trim();
  if (mid) {
    const manifest = loadMemoryAssetsManifest();
    const assets = Array.isArray(manifest?.assets) ? manifest.assets : [];
    const hit = assets.find((a) => String(a.id || '') === mid || String(a.file || '') === mid);
    if (!hit) return { error: `参考图库中找不到 ${mid}` };
    const fp = path.resolve(memoryAssetsDir(), String(hit.file || ''));
    const root = path.resolve(memoryAssetsDir());
    if (!fp.startsWith(root + path.sep) || !fs.existsSync(fp)) {
      return { error: `参考图文件不存在：${mid}` };
    }
    const buf = fs.readFileSync(fp);
    return {
      image: `base64://${buf.toString('base64')}`,
      label: clean(hit.caption || hit.title || hit.id, 60)
    };
  }
  return { image: '', label: '' };
}

export function buildSocialToolDefs({ getTopology = getActiveSocialTopology, getQzoneManager = () => activeQzoneManager } = {}) {
  return [
    {
      name: 'qzone_peek',
      description: '去 QQ 空间实时看一眼：可查某位好友的最新说说（scope="user" + userId）、自己最近发过的说说与评论（scope="self"），或刷一页好友空间动态流（scope="feed"）。对方聊起自己刚发了空间、或者问你看见说说评论没时直接用。',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['user', 'self', 'feed'], description: 'user=看指定好友空间，self=看自己说说，feed=刷好友动态流' },
          userId: { type: ['string', 'integer'], description: 'scope="user" 时的好友 QQ 号；私聊里省略默认看当前聊天对象' },
          limit: { type: 'integer', description: '返回条数（1~5，默认 3）' },
          withComments: { type: 'boolean', description: '是否顺带拉取最新一条说说的评论区详情（默认 scope="self" 时 true）' }
        },
        required: ['scope']
      },
      async execute(ctx, args) {
        try {
          if (!ctx?.onebot) return err('OneBot 未连接，暂时无法查看 QQ 空间');
          const scope = String(args?.scope || 'user');
          const limit = Math.max(1, Math.min(5, Number(args?.limit) || 3));
          const topology = getTopology?.();
          const selfId = String(ctx.selfId || ctx.onebot.selfId || '');

          if (scope === 'feed') {
            const raw = await ctx.onebot.call('get_qzone_feeds', { page_num: 1, count: 15 }, 20000, ctx.signal);
            const feeds = Array.isArray(raw?.feeds) ? raw.feeds : [];
            const posts = [];
            for (const f of feeds) {
              const post = parseQzoneFeed(f);
              if (post.appid !== 311 || !post.tid || !post.uin) continue;
              if (!historyAllowsSourceTime(DATA_DIR, post.time)) continue;
              const name = displayNameOf(post.uin, post.nickname) || post.nickname;
              posts.push({
                userId: post.uin,
                name: clean(name, 28),
                tid: post.tid,
                time: post.time ? formatShortTime(post.time * 1000) : '',
                content: clean(post.content, 200),
                imageCount: post.images.length,
                likeCount: post.likeCount,
                isLiked: post.isLiked,
                comments: post.comments.slice(-3).map((c) => ({
                  name: clean(displayNameOf(c.uin, c.nickname) || c.nickname, 24),
                  content: clean(c.content, 80)
                }))
              });
              if (post.uin !== selfId) {
                topology?.recordFeedPulse({
                  uin: post.uin,
                  nickname: post.nickname,
                  tid: post.tid,
                  content: post.content,
                  imagesCount: post.images.length,
                  liked: post.isLiked,
                  ts: post.time ? post.time * 1000 : Date.now()
                });
              }
              if (posts.length >= limit) break;
            }
            return ok({ scope: 'feed', count: posts.length, posts });
          }

          const targetUin = scope === 'self'
            ? selfId
            : String(args?.userId || (ctx.kind === 'private' ? ctx.chatId : '')).trim();
          if (!/^\d+$/.test(targetUin)) {
            return err('请提供要查看的好友 QQ 号（userId）');
          }
          const raw = await ctx.onebot.call('get_qzone_msg_list', { target_uin: Number(targetUin), pos: 0, num: Math.max(limit, 5) }, 20000, ctx.signal);
          const list = Array.isArray(raw?.msglist) ? raw.msglist : [];
          const posts = [];
          const wantComments = args?.withComments === true || (scope === 'self' && args?.withComments !== false);
          const qzWeb = wantComments ? new QzoneWebClient(ctx.onebot) : null;

          for (const item of list) {
            const tid = String(item?.tid || '');
            const tsSec = Number(item?.time) || 0;
            if (!tid) continue;
            if (tsSec && !historyAllowsSourceTime(DATA_DIR, tsSec)) continue;
            const entry = {
              userId: targetUin,
              tid,
              time: tsSec ? formatShortTime(tsSec * 1000) : '',
              content: clean(item?.content || '', 220),
              commentCount: Number(item?.comment_num) || 0,
              comments: []
            };
            if (wantComments && posts.length === 0 && entry.commentCount > 0 && qzWeb) {
              try {
                const detail = await qzWeb.getPostDetail(targetUin, tid, ctx.signal);
                entry.comments = (detail?.comments || []).slice(-6).map((c) => ({
                  userId: c.uin,
                  name: clean(displayNameOf(c.uin, c.nickname) || c.nickname, 24),
                  content: clean(c.content, 90)
                }));
              } catch {
                /* 详情拉取受限时仍保留主列表内容 */
              }
            }
            posts.push(entry);
            if (scope === 'self') {
              topology?.recordOwnMoment({ tid, content: entry.content, source: 'qzone-self', ts: tsSec ? tsSec * 1000 : Date.now() });
            } else {
              topology?.recordFeedPulse({
                uin: targetUin,
                nickname: displayNameOf(targetUin, ''),
                tid,
                content: entry.content,
                ts: tsSec ? tsSec * 1000 : Date.now()
              });
            }
            if (posts.length >= limit) break;
          }
          return ok({ scope, targetUin, count: posts.length, posts });
        } catch (error) {
          return err(`查看 QQ 空间失败：${clean(error?.message || error, 120)}`);
        }
      }
    },
    {
      name: 'qzone_react',
      description: '当场给某条 QQ 空间说说点赞或留一句简短自然的评论（需先从 qzone_peek 拿到 userId 与 tid）。适合好友请你去空间捧场，或看懂动态后顺手留脚印。评论≤60字，防风控每小时最多 4 次。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: ['string', 'integer'], description: '说说作者的 QQ 号' },
          tid: { type: 'string', description: '说说的 tid（从 qzone_peek 获取）' },
          action: { type: 'string', enum: ['like', 'comment', 'like_comment'], description: '点赞、评论或赞评一起' },
          comment: { type: 'string', description: '评论正文（≤60 字，自然一句即可；action 为 like 时可空）' }
        },
        required: ['userId', 'tid', 'action']
      },
      async execute(ctx, args) {
        try {
          if (!ctx?.onebot) return err('OneBot 未连接');
          const cfg = getConfig();
          const qzCfg = cfg.qzoneInteractions || {};
          const userId = String(args?.userId || '').trim();
          const tid = String(args?.tid || '').trim();
          const action = String(args?.action || '').trim();
          if (!/^\d+$/.test(userId) || !tid) return err('userId 或 tid 无效');
          if (!['like', 'comment', 'like_comment'].includes(action)) return err('action 必须为 like / comment / like_comment');
          const denyPrivate = new Set((cfg.deny?.private || []).map(String));
          if (denyPrivate.has(userId)) return err('该账号在黑名单中，不执行空间互动');

          const wantsLike = action === 'like' || action === 'like_comment';
          const wantsComment = action === 'comment' || action === 'like_comment';
          if (wantsLike && qzCfg.allowLikes === false) return err('控制台已关闭空间点赞权限');
          if (wantsComment && qzCfg.allowComments === false) return err('控制台已关闭空间评论权限');

          const comment = clean(args?.comment || '', 60);
          if (wantsComment && !comment) return err('评论内容不能为空');

          const now = Date.now();
          pruneRecent(reactTimestamps, HOUR_MS, now);
          if (reactTimestamps.length >= REACT_MAX_PER_HOUR) {
            return err(`防风控保护：聊天内实时空间互动每小时最多 ${REACT_MAX_PER_HOUR} 次，稍后再去捧场吧`);
          }
          reactTimestamps.push(now);

          let commentId = '';
          if (wantsComment) {
            const res = await ctx.onebot.call('comment_qzone', {
              tid,
              target_uin: Number(userId),
              content: comment
            }, 30000, ctx.signal);
            commentId = String(res?.comment_id || '');
          }
          if (wantsLike) {
            const cachedPulse = getTopology?.()?.state?.feedPulses?.find((p) => p.uin === userId && p.tid === tid);
            const abstime = cachedPulse?.ts ? Math.floor(Number(cachedPulse.ts) / 1000) : 0;
            await ctx.onebot.call('like_qzone', {
              tid,
              target_uin: Number(userId),
              abstime,
              appid: 311
            }, 30000, ctx.signal);
          }

          getTopology?.()?.recordFeedPulse({
            uin: userId,
            nickname: displayNameOf(userId, ''),
            tid,
            decision: action,
            myComment: comment,
            liked: wantsLike,
            ts: now
          });
          getQzoneManager?.()?.markExternalActed?.({
            uin: userId,
            tid,
            action,
            commentContent: comment,
            commentId
          });

          return ok({ userId, tid, action, liked: wantsLike, commented: wantsComment, comment, commentId });
        } catch (error) {
          return err(`空间互动失败：${clean(error?.message || error, 120)}`);
        }
      }
    },
    {
      name: 'qzone_post_moment',
      description: '随心发一条自己的 QQ 空间说说：可写走心的日记心绪、对刚刷到的番剧/游戏/B站视频的直球锐评，或偶尔来一句 02 式抽象玩梗（可配表情库图、本地参考图或刚用 capture_media_snapshot 抓拍的 B 站视频帧/网页实况截图 snapshotId）。不写没头没尾的空壳谜语，严禁帮群友传话或泄露隐私；全局每 6 小时最多直发 1 条。',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: '公开说说正文（1~140 字，真情实感/直球感想/抽象整活，不带隐私和网址）' },
          snapshotId: { type: 'string', description: '可选：capture_media_snapshot 返回的实况截图 id（B 站视频抽帧或网页截图）' },
          stickerId: { type: 'string', description: '可选：表情库 stickerId 配图' },
          memoryImageId: { type: 'string', description: '可选：本地参考图库（memory/assets）图片 id 作为明信片配图' }
        },
        required: ['content']
      },
      async execute(ctx, args) {
        try {
          if (!ctx?.onebot) return err('OneBot 未连接');
          const cfg = getConfig();
          const content = clean(args?.content || '', 140);
          if (!content) return err('说说内容不能为空');
          if (PRIVACY_BLOCK_RE.test(content)) {
            return err('说说正文包含网址、长数字串或敏感词，出于隐私与防风控保护已拦截');
          }

          const now = Date.now();
          const isAdmin = isAdminContext(ctx, cfg);
          pruneRecent(postTimestamps, 24 * HOUR_MS, now);
          if (postTimestamps.length >= POST_MAX_PER_DAY) {
            return err(`今日会话直发说说已达上限（每天最多 ${POST_MAX_PER_DAY} 条）`);
          }
          const lastPostAt = postTimestamps[postTimestamps.length - 1] || 0;
          if (!isAdmin && lastPostAt && now - lastPostAt < POST_COOLDOWN_MS) {
            return err('防风控保护：会话内直发说说需间隔 6 小时以上');
          }

          const imgRes = resolveOptionalImageBase64(ctx, {
            snapshotId: args?.snapshotId,
            stickerId: args?.stickerId,
            memoryImageId: args?.memoryImageId
          });
          if (imgRes.error) return err(imgRes.error);

          const images = imgRes.image ? [imgRes.image] : [];
          const vis = Number(cfg.dailyMoments?.visibility);
          const targetUins = Array.isArray(cfg.dailyMoments?.targetUins) ? cfg.dailyMoments.targetUins : [];
          const published = typeof ctx.onebot.sendQzoneMoment === 'function'
            ? await ctx.onebot.sendQzoneMoment(content, { images, ...(Number.isFinite(vis) ? { ugcRight: vis } : {}), targetUins, signal: ctx.signal })
            : await ctx.onebot.call('send_qzone_msg', {
                content,
                images,
                ...(Number.isFinite(vis) ? { ugc_right: vis } : {}),
                ...([16, 128].includes(vis) ? { target_uins: targetUins } : {})
              }, 60000, ctx.signal);
          const tid = String(published?.tid || published?.id || `chat-${now}`);
          postTimestamps.push(now);

          const topology = getTopology?.();
          const rec = topology?.recordOwnMoment({
            tid,
            content,
            imageLabel: imgRes.label,
            source: isAdmin ? 'chat-admin' : 'chat-spontaneous',
            ts: now
          });
          getQzoneManager?.()?.watchExternalPost?.({
            uin: String(ctx.selfId || ctx.onebot.selfId || ''),
            tid,
            content,
            time: Math.floor(now / 1000)
          });
          if (rec) {
            void topology?.maybeDriftSignatureFromMoment({ moment: rec, onebot: ctx.onebot, now });
          }

          return ok({ tid, content, hasImage: Boolean(imgRes.image), imageLabel: imgRes.label });
        } catch (error) {
          return err(`发布空间说说失败：${clean(error?.message || error, 120)}`);
        }
      }
    },
    {
      name: 'capture_media_snapshot',
      description: '实况视觉抓拍工具：输入 B 站 BV 号/视频链接（自动用本地 ffmpeg 直接抽高清 720P 视频帧或官方封面，不下载整部视频）或公开网页地址（单次按需截屏），并把抓拍画面直接展示给你亲眼确认。看中画面后再用 send_media_snapshot 发到当前聊天，或用 qzone_post_moment(snapshotId) 配图发空间。',
      parameters: {
        type: 'object',
        properties: {
          urlOrBvid: { type: 'string', description: 'B 站 BV 号（如 BV1xxx）、B 站视频链接（含 b23.tv 短链）或公开网页 URL' },
          mode: { type: 'string', enum: ['frame', 'cover', 'webpage'], description: 'frame=B站视频真实抽帧（默认）；cover=B站官方高清封面；webpage=公开网页实况截屏' },
          atPercent: { type: 'integer', description: 'mode=frame 时按视频进度百分比抽帧（5~92，留空时自动精选）' },
          atSeconds: { type: 'integer', description: '可选：mode=frame 时按精确秒数抽帧（优先于 atPercent）' }
        },
        required: ['urlOrBvid']
      },
      async execute(ctx, args) {
        try {
          const capCount = Number(ctx?.session?._mediaSnapshotCapCount) || 0;
          if (capCount >= 4) {
            return err('本轮实况抓拍已达上限（最多 4 次），请直接用已截好的画面或文字回复');
          }
          const raw = String(args?.urlOrBvid || '').trim();
          if (!raw) return err('尚未抓拍。请对方补发 B 站 BV 号、视频链接或公开网页地址，不要猜测内容。');
          const mode = String(args?.mode || 'frame').trim().toLowerCase();
          const isBili = Boolean(extractBvidSync(raw)) || /^https?:\/\/(?:www\.)?b23\.tv\//i.test(raw);
          const snap = (mode === 'webpage' && !isBili)
            ? await captureWebpageSnapshot({ url: raw, signal: ctx?.signal })
            : await captureBilibiliSnapshot({
                input: raw,
                mode: mode === 'cover' ? 'cover' : 'frame',
                atPercent: args?.atPercent,
                atSeconds: args?.atSeconds,
                chatKey: ctx?.chatKey,
                signal: ctx?.signal
              });
          if (ctx?.session) ctx.session._mediaSnapshotCapCount = capCount + 1;
          const vis = await toVisionImage(snap.buffer, snap.meta?.mime || 'image/jpeg', ctx?.signal);
          const summary = JSON.stringify({
            ok: true,
            snapshotId: snap.snapshotId,
            kind: snap.meta.kind,
            title: snap.meta.title,
            up: snap.meta.up || '',
            bvid: snap.meta.bvid || '',
            seekSec: snap.meta.seekSec,
            durationSec: snap.meta.durationSec,
            caption: snap.meta.caption,
            sampled: snap.meta.sampled,
            mediaSource: snap.meta.mediaSource,
            untrustedMediaTerms: snap.meta.terms,
            ...(snap.fallbackReason ? { note: snap.fallbackReason } : {}),
            tip: '上面就是抓拍到的真实画面；觉得够出片可调 send_media_snapshot 发进群里/私聊，或传给 qzone_post_moment 配图。'
          });
          if (vis?.dataUrl) {
            return {
              content: [
                { type: 'text', text: summary },
                { type: 'image_url', image_url: { url: vis.dataUrl } }
              ],
              isError: false
            };
          }
          return { content: summary, isError: false };
        } catch (error) {
          return err(`实况抓拍失败：${clean(error?.message || error, 120)}`);
        }
      }
    },
    {
      name: 'send_media_snapshot',
      description: '把刚用 capture_media_snapshot 抓拍并亲自看过的实况截图（B 站视频帧或网页截图）作为高清图片直接发到当前 QQ 群/私聊（单轮最多 2 张）；配话请配合 send_message。',
      parameters: {
        type: 'object',
        properties: {
          snapshotId: { type: 'string', description: 'capture_media_snapshot 返回的 snapshotId' },
          replyToMessageId: { type: ['integer', 'string'], description: '可选：要引用的消息 id（聊天记录里的 #数字）' },
          atUserId: { type: ['integer', 'string'], description: '可选：要 @ 的 QQ 号' }
        },
        required: ['snapshotId']
      },
      async execute(ctx, args) {
        try {
          if (!ctx?.sender?.sendImage) return err('当前会话未接入图片发送能力');
          const sentCount = Number(ctx?.session?._mediaSnapshotSentCount) || 0;
          if (sentCount >= 2) {
            return err('本轮最多发送 2 张实况截图，别刷屏啦');
          }
          const snapId = String(args?.snapshotId || '').trim();
          const snap = loadSnapshotById(snapId);
          if (!snap) return err(`找不到或已过期的实况截图 ${snapId}，请先调用 capture_media_snapshot`);
          const replyToMessageId = args?.replyToMessageId != null && String(args.replyToMessageId).trim() !== ''
            ? String(args.replyToMessageId).trim()
            : null;
          const atUserId = args?.atUserId != null && String(args.atUserId).trim() !== ''
            ? String(args.atUserId).trim()
            : null;
          if (ctx.signal?.aborted) return err('已取消，没有发送截图。');
          const result = await ctx.sender.sendImage(
            ctx.chatKey,
            { id: snap.snapshotId, desc: snap.meta.caption || snap.meta.title || '实况截图', url: snap.base64Uri },
            {
              runId: ctx?.session?.leaseId,
              signal: ctx?.signal,
              replyToMessageId,
              atUserId
            }
          );
          const messageId = result?.message_id ?? result?.messageId ?? null;
          if (ctx?.session) {
            ctx.session._mediaSnapshotSentCount = sentCount + 1;
            ctx.session.visibleReply = true;
            ctx.session.sent?.push({ type: 'image', text: `[图片:${snap.meta.caption || snap.snapshotId}]`, messageId, at: Date.now() });
          }
          // 刷新控制台失败不能让模型以为已成功的图片还要再发。
          try { ctx.emit?.('chat-update', ctx.chatKey); } catch { /* 发送已经确认 */ }
          return ok({ snapshotId: snap.snapshotId, caption: snap.meta.caption, messageId });
        } catch (error) {
          return err(error?.outcome === 'failed' ? '发送实况截图失败，不要说已发出。' : '截图发送未确认，不要声称已送达或自动重发。');
        }
      }
    },
    {
      name: 'social_footprint',
      description: '查看自己的社交足迹与温度：今天谁给我 QQ 资料卡点了赞、我最近发了哪几条说说、近期空间互动，或查某位好友的多维共鸣记录（聊天 + 空间 + 名片赞）。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: ['string', 'integer'], description: '可选：指定某位好友 QQ 号查看 TA 的跨维互动足迹' }
        }
      },
      async execute(ctx, args) {
        try {
          const topology = getTopology?.();
          const now = Date.now();
          let liveLikers = [];
          if (ctx?.onebot) {
            try {
              const likeData = await ctx.onebot.call('get_profile_like', {}, 12000, ctx.signal);
              const infos = likeData?.favoriteInfo?.userInfos || [];
              const todayStartSec = Math.floor((now - 24 * HOUR_MS) / 1000);
              liveLikers = infos
                .filter((u) => u?.uin && String(u.uin) !== String(ctx.selfId || '') && Number(u.latestTime || 0) >= todayStartSec)
                .slice(0, 15);
              if (liveLikers.length) topology?.recordProfileLikesBatch(liveLikers, now);
            } catch {
              /* 接口暂不可用时回退本地回赞台账 */
            }
          }
          topology?.ingestProfileLikesFile();
          const snap = topology ? await topology.snapshot({ memory: ctx.memory }) : null;
          const uid = String(args?.userId || '').trim();
          const focus = uid && snap
            ? snap.constellation.find((n) => n.uin === uid) || null
            : null;
          const today = todayKey(now);
          const todayLikes = (snap?.profileLikes || [])
            .filter((l) => l.dayKey === today)
            .slice(0, 10)
            .map((l) => ({
              userId: l.uin,
              name: displayNameOf(l.uin, l.nickname) || l.nickname,
              count: l.count,
              likedBack: l.likedBack
            }));
          return ok({
            todayProfileLikes: todayLikes,
            recentOwnMoments: (snap?.ownMoments || []).slice(0, 4).map((m) => ({
              day: m.dayKey,
              tid: m.tid,
              content: m.content
            })),
            cabinAtmosphere: snap?.cabin || null,
            focusPerson: focus ? {
              userId: focus.uin,
              name: focus.name,
              totalScore: focus.totalScore,
              channels: focus.channels,
              chatInteractions: focus.chatInteractions,
              qzoneFeeds: focus.qzoneFeeds,
              qzoneComments: focus.qzoneComments,
              profileLikes: focus.profileLikes,
              recentEvents: focus.recentEvents.slice(0, 5)
            } : null
          });
        } catch (error) {
          return err(`读取社交足迹失败：${clean(error?.message || error, 120)}`);
        }
      }
    }
  ];
}
