import { pokeText } from '../core/poke.js';
import crypto from 'node:crypto';
import { filterBlockedHistory } from '../core/blocklist.js';
import { DATA_DIR, getConfig } from '../core/config.js';
import { displayNameOf } from '../core/display-name.js';
import { historyAllowsSourceTime } from '../core/history-exclusions.js';
import { matchesBlacklistKeyword } from '../core/keyword-rules.js';
import { safeSlice, sanitizeUserText, stripQuoteMessageId, textWithQuote } from '../core/util.js';
import { readMediaSource } from '../core/media-reads.js';
import { downloadImageWithMeta, downloadVideoWithMeta, formatVideoMetaHint } from '../llm/gemini-media-inline.js';
import { VIDEO_EVIDENCE_NOTE } from '../llm/video-reply.js';
import { visionEnabled } from '../llm/vision-scan.js';
import { readForwardMessages, readForwardNodesById } from '../onebot/forward-reader.js';
import { expandForwardNodes } from '../onebot/onebot.js';
import { midHint, modelVisible } from './message-visibility.js';
import { err, imageParts, ok } from './tool-common.js';

function historyToolDefs() {
  return [
    {
      name: 'get_recent_messages',
      description: '往前翻当前会话的更多历史消息（提示词里只带了最近一段；需要更早的上下文时用）。返回带 messageId（就是聊天记录里的 #数字），可用于引用或看图。消息文本出现 [合并转发聊天记录] 时，用 read_forward 展开看内容。开启「群聊与私聊共用上下文」时会同时包含其它会话的消息，并标注 [群 <群号>] / [与 <QQ>]（这些消息没有可用 messageId）。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '最多返回条数，默认 30，最大 100' },
          offset: { type: 'integer', description: '跳过最近 N 条，用于翻更早的消息' }
        }
      },
      async execute(ctx, args) {
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));
        const offset = Math.max(0, Number(args.offset) || 0);
        const memCfg = getConfig().memory || {};
        const crossScope = memCfg.crossScopeSharedContext === true;
        const sharedPrivate = !crossScope && memCfg.privateSharedContext === true
          && String(ctx.chatKey || '').startsWith('private:');
        const sharedContext = crossScope || sharedPrivate;
        const pastCount = Math.max(0, Number(ctx.session.pastStateCount) || 0);
        // 共享上下文的 pastState 不包含 leased 触发消息；pastStateCount 却把触发数加上了，
        // 直接用会多跳过 N 条（复审 P2）。
        const offsetBase = sharedContext
          ? Math.max(0, pastCount - Math.max(0, Number(ctx.triggerEntries?.length) || 0))
          : pastCount;
        let messages = ctx.store.recent(ctx.chatKey, {
          limit,
          offset: offset + offsetBase,
          scope: crossScope ? 'all' : (sharedPrivate ? 'private' : 'chat'),
          // 共享上下文时与【过去状态】同口径：只翻已处理的历史，不把别处的未读带进来
          readOnly: sharedContext
        })
          // 引擎发的游戏私聊（身份/查验结果/行动回执）连翻页都不该看到：模型在私聊里不是上帝视角
          .filter((m) => m.eventKind !== 'game-secret');
        // 与【过去状态】同一口径：屏蔽名单生效前存档的消息，翻页也不能漏出来。
        messages = filterBlockedHistory(messages, ctx.chatKey, { crossScope });
        return ok({
          count: messages.length,
          messages: (() => {
            // 与【过去状态】同口径给单条和总量设上限：合并转发存档单条可达数 KB，
            // limit=100 时一次能把 200–400KB 塞进下一轮请求（上游 400 / 巨额 token）。
            let used = 0;
            const MAX_LINE = 2000;
            const MAX_TOTAL = 24000;
            return messages.map((m) => {
              const cross = sharedContext && String(m.chatKey || '') !== String(ctx.chatKey);
              const [kind, id] = cross ? String(m.chatKey || '').split(':') : [];
              const label = !cross ? '' : (kind === 'group' ? `[群 ${id || '?'}]` : `[与 ${id || '另一位好友'}]`);
              const body = m.eventKind === 'poke' ? pokeText(m, ctx.selfId) : null;
              const raw = body ? (cross ? label + ' ' + body : body) : cross ? `${label} ${stripQuoteMessageId(m.text)}` : textWithQuote(m);
              const room = Math.max(0, MAX_TOTAL - used);
              const text = room > 0 ? safeSlice(raw, Math.min(MAX_LINE, room)) : '[…超出本次读取上限，用更小的 limit 或 get_message_detail]';
              used += text.length;
              return {
                // 别的会话的 mid 在当前会话无效，不能给模型拿去引用/看图
                messageId: cross ? undefined : (m.mid ?? undefined),
                time: new Date(m.ts).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
                sender: m.self ? '我' : displayNameOf(m.senderId, m.senderName),
                // 与【过去状态】同一套渲染：正文缺引用块时补上（回复 + 合并转发卡片那类记录）
                text
              };
            });
          })()
        });
      }
    },
    {
      name: 'read_forward',
      description: '展开查看合并转发的聊天记录。消息文本出现 [合并转发聊天记录] / [转发消息 …] / [卡片聊天记录 …] 占位符时用。参数填那条转发消息前的 #数字（千万别用方括号里那串长 id，会过期报错）。展开结果会写回存档，以后再看就是展开的文本，不用重复调。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '转发消息自己的 QQ 消息 id（聊天记录里的 #数字，可能为负数）' }
        },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
          if (!modelVisible(entry) || !filterBlockedHistory([entry], ctx.chatKey).length) {
            return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          }
          const cfgNow = getConfig();
          const canAttachForwardImages = visionEnabled(cfgNow) && cfgNow.messageTypes?.images !== false;
          const canAttachForwardVideos = canAttachForwardImages && cfgNow.messageTypes?.videoFrames !== false;
          const attachForwardImages = async (mediaList, payload) => {
            if (!canAttachForwardImages) return ok(payload);
            const seen = new Set();
            const items = [];
            for (const m of mediaList || []) {
              const kind = m?.kind === 'video' ? 'video' : (m?.kind === 'image' ? 'image' : '');
              if (!kind || (kind === 'video' && !canAttachForwardVideos)) continue;
              const u = String(m?.url || '').trim();
              if (!/^https?:\/\//i.test(u) || seen.has(`${kind}:${u}`)) continue;
              seen.add(`${kind}:${u}`);
              items.push({ kind, url: u });
              if (items.length >= 4) break;
            }
            if (!items.length) return ok(payload);
            const fetched = (await Promise.all(items.map(async (item) => {
              const timeoutMs = item.kind === 'video' ? 35000 : 8000;
              const sig = typeof AbortSignal.any === 'function' && ctx.signal
                ? AbortSignal.any([ctx.signal, AbortSignal.timeout(timeoutMs)])
                : AbortSignal.timeout(timeoutMs);
              try {
                if (item.kind === 'video') {
                  const v = await downloadVideoWithMeta(item.url, sig);
                  return { kind: 'video', dataUrl: v.dataUrl, meta: v.meta };
                }
                const img = await downloadImageWithMeta(item.url, sig);
                return { kind: 'image', dataUrl: img.dataUrl, meta: null };
              } catch { return null; }
            }))).filter(Boolean);
            if (!fetched.length) return ok(payload);
            const imgs = fetched.map((x) => x.dataUrl);
            const videoHints = fetched.filter((x) => x.kind === 'video').map((x) => formatVideoMetaHint(x.meta));
            const outPayload = {
              ...payload,
              attachedImages: imgs.length,
              ...(videoHints.length ? { attachedVideos: videoHints.length, videoHints, videoNote: VIDEO_EVIDENCE_NOTE } : {})
            };
            return { content: imageParts(JSON.stringify(outPayload, null, 1), imgs) };
          };
          if (String(entry.text || '').startsWith('[合并转发 共')) {
            return attachForwardImages(entry.media, { messageId: entry.mid, text: entry.text, note: '该转发已展开（读的是存档）' });
          }
          // 同一取消信号覆盖顶层与嵌套查询，撤回后不再尝试兼容路径。
          const reader = { call: (action, params) => readMediaSource(ctx.signal,
            () => ctx.onebot.call(action, params, undefined, ctx.signal)) };
          const nodes = await readForwardMessages(reader, entry.mid);
          ctx.signal?.throwIfAborted();
          const ex = await expandForwardNodes(nodes, {
            filterNode: (node) => historyAllowsSourceTime(DATA_DIR, node?.time),
            fetchNested: (rid) => readForwardNodesById(reader, rid)
          });
          ctx.signal?.throwIfAborted();
          if (!ex || !ex.text) return err('转发内容为空或已被 QQ 服务端丢弃（发送时间太久）');
          if (matchesBlacklistKeyword(ex.text, cfgNow.store?.blacklistKeywords)) {
            return err('转发内容命中消息关键词黑名单，已拦截，不写入存档。', { reportIncident: false });
          }
          ctx.store.updateByMid(ctx.chatKey, entry.mid, { text: ex.text, appendMedia: ex.media || [] });
          return attachForwardImages(ex.media, { messageId: entry.mid, text: ex.text, images: (ex.media || []).length });
        } catch (error) {
          return err(`展开失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'get_active_members',
      description: '查看当前会话最近活跃的成员（QQ 号、名字、最近发言时间、发言数），用于 @ 或拍一拍时找人。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '默认 10，最大 20' } }
      },
      async execute(ctx, args) {
        const members = ctx.store.activeMembers(ctx.chatKey, Math.min(20, Math.max(1, Number(args.limit) || 10)));
        return ok({
          members: members.map((m) => ({
            userId: m.userId,
            name: displayNameOf(m.userId, m.name),
            lastSeen: new Date(m.lastTs).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
            recentCount: m.count
          }))
        });
      }
    },
    {
      name: 'dice',
      description: '掷骰子/随机：骰子（默认 1 个 6 面）、区间整数、抛硬币、从名单里随机抽一个。用于游戏主持、抽签、随机点名、公平做决定。结果由系统随机数生成，可如实转述。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['dice', 'number', 'coin', 'pick'], description: 'dice=掷骰子；number=区间整数；coin=抛硬币；pick=从 items 抽一个' },
          sides: { type: 'integer', description: '骰子面数（默认 6，2~1000）' },
          count: { type: 'integer', description: '骰子个数（默认 1，1~10）' },
          min: { type: 'integer', description: 'number 用：最小值（默认 1）' },
          max: { type: 'integer', description: 'number 用：最大值（默认 100）' },
          items: { type: 'array', items: { type: 'string' }, description: 'pick 用：候选名单（2~50 个）' }
        },
        required: ['kind']
      },
      async execute(_ctx, args) {
        const roll = (n) => crypto.randomInt(0, n);
        const kind = String(args.kind || '');
        if (kind === 'dice') {
          const sides = Math.min(1000, Math.max(2, Number(args.sides) || 6));
          const count = Math.min(10, Math.max(1, Number(args.count) || 1));
          const rolls = Array.from({ length: count }, () => 1 + roll(sides));
          const total = rolls.reduce((a, b) => a + b, 0);
          return ok({ kind, sides, count, rolls, total, text: count === 1 ? `🎲 ${rolls[0]}` : `🎲 ${rolls.join(' + ')} = ${total}` });
        }
        if (kind === 'coin') return ok({ kind, result: roll(2) === 0 ? '正面' : '反面' });
        if (kind === 'pick') {
          const items = (Array.isArray(args.items) ? args.items : [])
            .map((x) => sanitizeUserText(String(x ?? '').trim())).filter(Boolean).slice(0, 50);
          if (items.length < 2) return err('pick 需要 2~50 个候选项（items 数组）');
          const picked = items[roll(items.length)];
          return ok({ kind, picked, candidates: items.length });
        }
        const min = Math.trunc(Number(args.min) || 1);
        const max = Math.trunc(Number(args.max) || 100);
        if (max <= min) return err('max 必须大于 min');
        return ok({ kind: 'number', min, max, result: min + roll(max - min + 1) });
      }
    },
    {
      name: 'get_group_member_list',
      description: '获取本群完整成员名单（QQ 号 / 群名片 / 角色），用于随机点名、找人、统计群规模。名单可能偏旧（协议端缓存）；大群按角色排序后只返回前 limit 个。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '最多返回多少（默认 50，最大 200）' } }
      },
      async execute(ctx, args) {
        if (ctx.kind !== 'group') return err('只有群聊才有成员名单');
        const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
        let list = null;
        try {
          list = await ctx.onebot.getGroupMemberList(ctx.chatId);
        } catch (error) {
          return err(`获取成员名单失败：${String(error?.message ?? error).slice(0, 120)}（协议端可能不支持该接口）`);
        }
        const rank = { owner: 0, admin: 1, member: 2 };
        const mapped = (Array.isArray(list) ? list : []).map((m) => {
          const userId = String(m?.user_id ?? m?.userId ?? '');
          return {
            userId,
            // 显示名口径统一走 displayNameOf（备注优先于群名片）
            name: displayNameOf(userId, String(m?.card || m?.nickname || m?.name || '')),
            role: String(m?.role || 'member')
          };
        }).filter((m) => /^\d{1,15}$/.test(m.userId));
        if (!mapped.length) return err('协议端返回了空名单');
        mapped.sort((a, b) => (rank[a.role] ?? 3) - (rank[b.role] ?? 3));
        return ok({ total: mapped.length, returned: Math.min(limit, mapped.length), members: mapped.slice(0, limit) });
      }
    },
  ];
}

export {
  historyToolDefs
};
