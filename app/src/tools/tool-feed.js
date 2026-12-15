import { safeSlice, sanitizeUserText } from '../core/util.js';
import { assertPublicUrlLiteral } from '../llm/safe-fetch.js';
import { buildShareText, shareSourceLabel } from './share-text.js';
import { afterSent, err, ok, sendErr } from './tool-common.js';

function feedToolDefs() {
  return [
    {
      name: 'schedule_wake',
      description: '给自己安排一次稍后的主动发言机会。适用：想等这波聊完再接话、话题冷一点再补一句、过一会儿想追问某件事、或想让群里过会儿有人说话。到点后你会被唤醒，并看到自己当时留的想法。只能安排当前所在的这个会话；同一会话只保留最近一次安排（再次调用会覆盖）。注意：这不是给别人设提醒，是给自己安排开口时机。',
      parameters: {
        type: 'object',
        properties: {
          minutes: { type: 'number', description: '多少分钟后唤醒自己（5~240 分钟）' },
          note: { type: 'string', description: '给未来的自己留一句话：到点想做什么、想说什么' }
        },
        required: ['minutes']
      },
      async execute(ctx, args) {
        try {
          if (typeof ctx.scheduleWake !== 'function') return err('当前环境不支持自主唤醒');
          const m = Number(args.minutes);
          if (!Number.isFinite(m) || m < 5 || m > 240) return err('minutes 需要是 5~240 之间的数字');
          const note = safeSlice(String(args.note ?? ''), 200);
          const at = ctx.scheduleWake(Math.round(m * 60000), note);
          const when = new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
          return ok({ scheduled: true, minutes: Math.round(m), at: when, note, hint: '到点会作为主动机会唤醒你；不需要再回复这条结果。' });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'life_feed_next',
      description: '从生活层候选队列里取 1-3 条见闻（B站或插件来源，含标题、UP、时长、播放、标签、链接、简介）。想主动分享点群友可能感兴趣的内容时用它；取到后用自己的语气说，不要念标题。每天有领取上限，取完不想用可以用 life_feed_feedback 标记 skip。',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'number', description: '要几条，1~3，默认 2' },
          topic: { type: 'string', description: '可选：只看标题/简介/标签里包含这个词的候选' }
        }
      },
      async execute(ctx, args) {
        try {
          const feed = ctx.getLifeFeed?.();
          if (!feed) return err('生活层没有开启');
          // 自主节奏（paced）唤醒带 manual:true 派发，但不是人工：不能绕过手动模式/目标群/额度。
          const humanShare = ctx.session?.manual === true && ctx.paced !== true;
          if (!humanShare) {
            if (feed.shareMode?.() === 'manual') return err('生活层当前是手动分享模式，等管理员在控制台点分享。', { reportIncident: false });
            if (feed.isShareTarget?.(ctx.chatKey) === false) return err('当前会话不在见闻分享目标里。', { reportIncident: false });
          }
          const count = Math.max(1, Math.min(3, Math.round(Number(args.count) || 2)));
          const topic = safeSlice(String(args.topic ?? ''), 20);
          const result = feed.next({ count, topic, manual: humanShare });
          if (result.error) return err(result.error);
          return ok({
            items: result.items.map((item) => ({
              bvid: item.id,
              // 标题/UP/简介来自公开页面，按不可信文本处理，去掉段头伪装
              title: sanitizeUserText(String(item.title ?? '')),
              up: sanitizeUserText(String(item.up ?? '')),
              source: sanitizeUserText(String(item.source ?? '')),
              via: sanitizeUserText(String(item.via ?? '')),
              durationSec: item.duration,
              play: item.play,
              tags: (Array.isArray(item.tags) ? item.tags : []).map((tag) => sanitizeUserText(String(tag))),
              url: sanitizeUserText(String(item.url ?? '')),
              summary: sanitizeUserText(safeSlice(String(item.desc ?? ''), 200))
            })),
            note: '选好后用 share_bilibili 分享（会先发标题+链接+你的话，再补封面），别念标题；不要用 send_message 重复发链接。不想发就用 life_feed_feedback 标记 skip。'
          });
        } catch (error) {
          return err(`生活层取内容失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'life_feed_feedback',
      description: '回写生活层：shared=已经分享到群里；skip=这条不想用；more_like_this=以后多找类似的。不调用不会报错，但 shared 会让这条从队列移除并计入已领取。',
      parameters: {
        type: 'object',
        properties: {
          bvid: { type: 'string', description: 'life_feed_next 返回的 BV 号' },
          action: { type: 'string', enum: ['shared', 'skip', 'more_like_this'], description: '处理结果' }
        },
        required: ['bvid', 'action']
      },
      async execute(ctx, args) {
        try {
          const feed = ctx.getLifeFeed?.();
          if (!feed) return err('生活层没有开启');
          const result = feed.feedback({
            id: String(args.bvid ?? '').trim(),
            action: String(args.action ?? 'skip'),
            chatKey: ctx.chatKey
          });
          return result.ok ? ok(result) : err(result.error);
        } catch (error) {
          return err(`生活层回写失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'share_bilibili',
      description: '分享一条见闻：先发标题/来源/UP/时长/摘要/链接和你的一句话，再发封面（有封面时）。用于主动分享或控制台手动分享；不要再用 send_message 重复发链接。',
      parameters: {
        type: 'object',
        properties: {
          bvid: { type: 'string', description: 'life_feed_next 返回的 BV 号' },
          comment: { type: 'string', description: '你自己的一句话/推荐理由，最多 300 字' }
        },
        required: ['bvid']
      },
      async execute(ctx, args) {
        // 发送前占用的分享名额；发送确定失败/异常时退回。发送成功后立刻清空，
        // 后续 cover/feedback 出错不能把已发出的分享额度退回去。
        let reservation = null;
        try {
          const feed = ctx.getLifeFeed?.();
          if (!feed) return err('生活层没有开启');
          const item = feed.candidate(String(args.bvid ?? '').trim());
          if (!item) return err('这条见闻不在候选队列里（可能已过期或已分享）');
          // 手动分享（控制台/管理员触发）不占自动额度；模型自己分享时在发送前再查一次，
          // 防止一次领取 3 条后连续分享超过 maxOffersPerDay。
          const humanShare = ctx.session?.manual === true && ctx.paced !== true;
          if (!humanShare) {
            if (feed.shareMode?.() === 'manual') return err('生活层当前是手动分享模式，等管理员在控制台点分享。', { reportIncident: false });
            if (feed.isShareTarget?.(ctx.chatKey) === false) return err('当前会话不在见闻分享目标里。', { reportIncident: false });
          }
          // 每日分享上限对人工和自动都生效（手动只跳过“手动模式/目标白名单”这两道，不跳过额度）。
          // 有 reserveShare 的版本用同步占位，避免两个会话都在 await 发送时同时看到剩 1 次。
          if (typeof feed.reserveShare === 'function') {
            const reserved = feed.reserveShare(item.id, { manual: humanShare });
            if (reserved?.error) return err(reserved.error);
            reservation = { feed, id: item.id };
          } else {
            const left = feed.shareQuotaLeft?.();
            if (Number.isFinite(left) && left <= 0) return err('今天的分享额度已经用完，明天再继续');
          }
          const comment = safeSlice(String(args.comment ?? ''), 300);
          const text = buildShareText(item, comment);
          // 先发正文：正文失败时还没发封面，重试不会重复封面；封面失败只降级成文本。
          const result = await ctx.sender.sendTextBatch(ctx.chatKey, [text], {
            runId: ctx.session.leaseId, signal: ctx.signal, persona: false
          });
          if (!result.sent.length) {
            if (reservation) {
              try { reservation.feed.releaseShare?.(reservation.id); } catch { /* 忽略 */ }
              reservation = null;
            }
            return err(`标题链接没有发出去：${result.failed?.[0]?.error || '未知原因'}`);
          }
          // 正文已确认发出：额度不能再退回（封面/反馈失败只会丢封面或统计）。
          reservation = null;
          let coverSent = false;
          if (item.cover) {
            try {
              // 图片段是交给协议端去取的（不经 safe-fetch）：必须先挡内网/本机字面量，
              // 否则插件/RSS 提供的内网 https 地址会被协议端请求并把响应发进群。
              assertPublicUrlLiteral(item.cover, { label: '封面地址' });
              await ctx.sender.sendImage(ctx.chatKey, {
                id: `feed-${item.id}`, url: item.cover, desc: item.title
              }, { runId: ctx.session.leaseId, signal: ctx.signal });
              coverSent = true;
            } catch { /* 封面失败/地址不安全只降级成文本，不阻断分享 */ }
          }
          afterSent(() => {
            const mid = result.sent[0]?.messageId;
            ctx.session.lastShare = {
              bvid: item.id,
              messageId: mid,
              chatKey: ctx.chatKey,
              title: safeSlice(item.title, 40),
              at: Date.now()
            };
            ctx.session.sent.push({
              type: 'text',
              text: `[${shareSourceLabel(item)}分享:${safeSlice(item.title, 40)}]`,
              messageId: mid,
              at: new Date().toLocaleTimeString('zh-CN', { hour12: false })
            });
            ctx.emit('session-update', ctx.session.id);
          });
          feed.feedback({ id: item.id, action: 'shared', chatKey: ctx.chatKey, messageId: result.sent[0]?.messageId, manual: humanShare });
          return ok({ sent: result.sent.length, cover: coverSent, note: '已发标题链接和封面；不要再重复发同一条。' });
        } catch (error) {
          if (reservation) {
            try { reservation.feed.releaseShare?.(reservation.id); } catch { /* 忽略 */ }
          }
          return sendErr(error);
        }
      }
    },
  ];
}

export {
  feedToolDefs
};
