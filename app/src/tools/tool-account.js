import { getConfig } from '../core/config.js';
import { traceReceipt } from '../core/decision-trace.js';
import { platformQuotaLimit } from '../core/platform-gates.js';
import { safeSlice, sanitizeUserText, todayKey, unquoteJsonString } from '../core/util.js';
import { assertPublicUrlLiteral, validateImageUrl } from '../llm/safe-fetch.js';
import { setMemberNote } from '../memory/memory-global.js';
import { faceNameOf } from '../onebot/face-catalog.js';
import { hasParticipant, memberHint, messageTargetError, normalizeMid } from './message-target.js';
import { midHint, visibleEntry } from './message-visibility.js';
import {
  actionDone, actionGate, afterSent, cleanHtmlText, err, faceLookup, messageInChat, ok, recentNameOf,
  safeOneBotMediaRef, sanitizeDeep, sendErr, stickerLookupHint, trackDirectWrite
} from './tool-common.js';
import {
  TODO_PER_GROUP_PER_DAY, avatarQuota, profileQuota, reactionQuota, remarkQuota, signedDayByChat, todoDayByChat
} from './tool-quotas.js';

function accountToolDefs() {
  return [
    {
      name: 'send_face',
      description: '发送一个 QQ 系统表情（就是聊天记录里显示成 [表情14 微笑] 的那种小黄脸、汪汪等）。name 填中文名，例如 微笑 / 得意 / 流泪 / 害羞 / 酷 / 白眼 / 玫瑰 / 爱心 / 强 / 抱拳 / 打call / 汪汪。只能发表情本身，不能同时带文字——想说话请先用 send_message 单独发。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '表情中文名，如 微笑、玫瑰、汪汪' },
          text: { type: 'string', description: '可选：和表情放在同一条消息里的文字（文字在前、表情在后），例如 text 填「你可真行」就是「你可真行[微笑]」' },
          replyToMessageId: { type: ['integer', 'string'], description: '可选：要引用的消息 id（聊天记录里的 #数字）' },
          atUserId: { type: ['integer', 'string'], description: '可选：要 @ 的 QQ 号' }
        },
        required: ['name']
      },
      async execute(ctx, args) {
        try {
          const hit = faceLookup(unquoteJsonString(args.name));
          if (hit.error) return err(hit.error, { reportIncident: false });
          const targetError = messageTargetError(ctx, args);
          if (targetError) return err(targetError);
          const result = await ctx.sender.sendFace(ctx.chatKey, hit.face, {
            runId: ctx.session.leaseId, signal: ctx.signal,
            replyToMessageId: normalizeMid(args.replyToMessageId) || null,
            atUserId: normalizeMid(args.atUserId) || null,
            text: args.text ? unquoteJsonString(args.text) : null
          });
          afterSent(() => {
            ctx.session.sent.push({ type: 'face', text: `${args.text ? unquoteJsonString(args.text) : ''}[表情:${hit.face.name}]`, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
            ctx.emit('session-update', ctx.session.id);
          });
          return ok({ sent: true, faceId: hit.face.id, name: hit.face.name, messageId: result?.message_id ?? null, note: '系统表情已发送。' });
        } catch (error) {
          return sendErr(error);
        }
      }
    },
    {
      name: 'react_to_message',
      description: '给**群聊**里一条消息贴 QQ「表情回应」（消息下方多一个表情，比回一句话更轻；私聊消息 QQ 不支持表情回应）。messageId 用聊天记录里那条消息前的 #数字；emojiId 用 QQ 系统表情编号（和 send_face 同一套：经典小黄脸 14=微笑、13=呲牙、179=抠鼻，新表情如 128077=👍、128514=😂、128064=👀）。'
        + '适合"看到/赞同/笑死/无语但不想开口"的时候；别人给你贴了表情可以回敬一个（聊天记录里会出现 [贴表情] 行）。set=false 撤回自己贴的。别每条都贴。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '要贴的那条消息 id（聊天记录里的 #数字）' },
          emojiId: { type: ['integer', 'string'], description: 'QQ 系统表情编号（数字）' },
          set: { type: 'boolean', description: '默认 true=贴上；false=撤回自己贴的这个' }
        },
        required: ['messageId', 'emojiId']
      },
      async execute(ctx, args) {
        try {
          // QQ 实测：私聊消息不支持表情回应（协议端会回 retcode=100
          // "emoji reactions are not supported on private messages"）——在工具层先说清楚。
          if (ctx.kind !== 'group') return err('表情回应只能贴在群聊消息上（QQ 私聊不支持）。私聊里想表达态度就回一句话或发个表情。');
          const mid = normalizeMid(args.messageId);
          if (!/^-?\d+$/.test(mid)) return err(`messageId 要是消息 id（收到的是 ${mid}）。${midHint(ctx)}`);
          const emojiId = String(args.emojiId ?? '').trim();
          if (!/^\d+$/.test(emojiId)) return err('emojiId 要是 QQ 系统表情编号（数字），如 14 微笑、128077 👍');
          // 协议端的 message_id 是全局的：不校验归属的话，被提示词注入引导就能给别的群
          // 的消息贴表情（跨会话副作用），违反"模型物理上无法操作其它会话"的约束。
          if (!messageInChat(ctx, mid)) return err('这条消息不在当前会话里，不能贴表情');
          const humanGate = actionGate(ctx, 'react');
          if (!humanGate.ok) return err(humanGate.reason, { reportIncident: false });
          const cfg = getConfig();
          const reactLimit = platformQuotaLimit(cfg, 'reactionsPerHour');
          reactionQuota.configure({ globalMax: reactLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          const gate = reactionQuota.tryConsume(ctx.chatKey, reservedAt);
          if (!gate.ok) return err(`这一小时贴的表情够多了（上限 ${reactLimit} 次），过一会儿再贴`);
          try {
            // 与 OneBotClient.reactToMessage 同一实现（wire 形状只留一处，2026-10-07 复审 P3）
            await trackDirectWrite(ctx, 'react', { mid, emojiId }, () => ctx.onebot.reactToMessage(mid, emojiId, args.set !== false, ctx.signal));
            actionDone(ctx, 'react');
          } catch (error) {
            reactionQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          const name = faceNameOf(emojiId);
          const verb = args.set === false ? '撤回' : '贴上';
          afterSent(() => {
            ctx.session.sent.push({ type: 'reaction', text: `[贴表情]${verb} ${name || emojiId}（消息 #${mid}）`, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
            ctx.emit('session-update', ctx.session.id);
          });
          return ok({ reacted: true, messageId: mid, emojiId, note: `表情回应已${verb}。` });
        } catch (error) {
          return err(`贴表情失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'get_message_reactions',
      description: '看一条群聊消息被贴了哪些表情回应、都是谁贴的（私聊消息没有表情回应）。适合确认"刚才那个表情是对我发的吗"、或想知道自己哪句话被点了什么。',
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: '消息 id（聊天记录里的 #数字）' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const mid = normalizeMid(args.messageId);
          if (!/^-?\d+$/.test(mid)) return err('messageId 要是消息 id（聊天记录里那条消息前的 #数字）');
          if (!messageInChat(ctx, mid)) return err('这条消息不在当前会话里，不能查它的表情回应');
          const res = await ctx.onebot.call('get_msg_emoji_likes', { message_id: Number(mid) }, 15000, ctx.signal);
          const list = Array.isArray(res) ? res : [];
          if (!list.length) return ok({ messageId: mid, reactions: [], note: '这条消息还没有表情回应。' });
          const reactions = list.slice(0, 10).map((item) => {
            const emojiId = String(item?.emoji_id ?? '');
            const users = (Array.isArray(item?.users) ? item.users : [])
              .map((u) => ({ userId: String(u?.user_id ?? u ?? ''), name: recentNameOf(ctx, u?.user_id ?? u) }))
              .filter((u) => u.userId);
            return { emojiId, name: faceNameOf(emojiId) || '', count: Number(item?.count) || users.length || 1, users };
          });
          return ok({ messageId: mid, reactions });
        } catch (error) {
          return err(`查表情回应失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_my_signature',
      description: '改你自己的 QQ 个性签名（资料页上那行字）。偶尔配合心情/近况改一句（如"摸鱼中""今日宜发呆"），别频繁（每天最多几次）、别写成广告或联系方式。',
      parameters: {
        type: 'object',
        properties: { signature: { type: 'string', description: '签名内容（≤40 字，随手一句最好）' } },
        required: ['signature']
      },
      async execute(ctx, args) {
        try {
          const signature = safeSlice(String(args.signature ?? '').trim(), 40);
          if (!signature) return err('signature 不能为空');
          const profileLimit = platformQuotaLimit(getConfig(), 'profilePerDay');
          profileQuota.configure({ globalMax: profileLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          if (!profileQuota.tryConsume(ctx.chatKey, reservedAt).ok) return err(`今天的资料改动次数用完了（每天最多 ${profileLimit} 次）`);
          try {
            await trackDirectWrite(ctx, 'signature', { signature }, () => ctx.onebot.call('set_self_longnick', { long_nick: signature }, 15000, ctx.signal));
          } catch (error) {
            profileQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          return ok({ signature, note: '个性签名已改。' });
        } catch (error) {
          return err(`改签名失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_my_status',
      description: '改你自己的自定义在线状态（"摸鱼中"这种，别人看你头像旁会显示）。wording 写状态文案；faceId 是状态图标编号，不知道就传 0 用默认图标。偶尔用（每天最多几次）。',
      parameters: {
        type: 'object',
        properties: {
          wording: { type: 'string', description: '状态文案（≤16 字，如 摸鱼中 / 睡觉中 / 写代码中）' },
          faceId: { type: ['integer', 'string'], description: '可选：状态图标编号，缺省 0' }
        },
        required: ['wording']
      },
      async execute(ctx, args) {
        try {
          const wording = safeSlice(String(args.wording ?? '').trim(), 16);
          if (!wording) return err('wording 不能为空');
          const faceId = Number(normalizeMid(args.faceId) || 0) || 0;
          const profileLimit = platformQuotaLimit(getConfig(), 'profilePerDay');
          profileQuota.configure({ globalMax: profileLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          if (!profileQuota.tryConsume(ctx.chatKey, reservedAt).ok) return err(`今天的资料改动次数用完了（每天最多 ${profileLimit} 次）`);
          try {
            await trackDirectWrite(ctx, 'status', { faceId, wording }, () => ctx.onebot.call('set_diy_online_status', { face_id: faceId, face_type: 1, wording }, 15000, ctx.signal));
          } catch (error) {
            profileQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          return ok({ wording, note: '在线状态已改。' });
        } catch (error) {
          return err(`改在线状态失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_my_avatar',
      description: '换你自己的 QQ 头像（账号级，所有人都看得到）。图源二选一：messageId＝用某条消息里的图；stickerId＝表情库里的图（生成的图也在库里，见【可用表情包】）。很显眼的能力：别拿群友的生活照/别人的头像，偶尔一次就好（按周算额度，别当日常动作）。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '图片所在消息的 id（聊天记录里的 #数字）' },
          stickerId: { type: 'string', description: '表情库里的图（备注名或 id）' }
        }
      },
      async execute(ctx, args) {
        try {
          const stickerId = unquoteJsonString(String(args.stickerId ?? '')).trim();
          const mid = normalizeMid(args.messageId);
          if (!stickerId && !mid) return err('要给图源：messageId（消息里的图）或 stickerId（表情库里的图）二选一');
          let file = '';
          if (stickerId) {
            const sticker = await ctx.stickers.findForSend(stickerId).catch(() => null);
            if (!sticker?.url) return err(`找不到表情 ${stickerId}。${await stickerLookupHint(ctx, stickerId)}`, { reportIncident: false });
            // 与 send_sticker 同一道防线：本地托管的走 base64，公网链接必须过校验
            const managedInline = Boolean(sticker.localFile) && sticker.url.startsWith('base64://');
            if (!managedInline) {
              try {
                await validateImageUrl(sticker.url);
              } catch (error) {
                return err(`表情 ${sticker.id} 的图片地址不合法，已拒绝用作头像：${error?.message ?? error}`);
              }
            }
            file = sticker.url;
          } else {
            const entry = visibleEntry(ctx, mid);
            if (!entry) return err(`当前会话找不到消息 ${mid}。${midHint(ctx)}`);
            const media = (Array.isArray(entry.media) ? entry.media : []).filter((m) => m && m.kind === 'image');
            const target = media.find((m) => /^https?:\/\//i.test(String(m.url || ''))) || media[0];
            if (!target) return ok(`消息 ${mid} 里没有可用的图片。`);
            file = safeOneBotMediaRef(/^https?:\/\//i.test(String(target.url || '')) ? String(target.url) : String(target.file || ''));
            if (!file) return err('这张图拿不到可用的地址');
            // 走 url 时是协议端去取，不经 safe-fetch —— 同上，先挡内网（2026-10-09 审查）
            if (/^https?:\/\//i.test(file)) {
              try {
                assertPublicUrlLiteral(file, { label: '图片地址' });
              } catch (error) {
                return err(`这张图的地址不能用：${error?.message ?? error}`);
              }
            }
          }
          const avatarLimit = platformQuotaLimit(getConfig(), 'avatarsPerWeek');
          avatarQuota.configure({ globalMax: avatarLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          if (!avatarQuota.tryConsume(ctx.chatKey, reservedAt).ok) return err(`这周的换头像次数用完了（每周最多 ${avatarLimit} 次）`);
          try {
            await trackDirectWrite(ctx, 'avatar', {}, () => ctx.onebot.setAvatar(file, { signal: ctx.signal }));
          } catch (error) {
            avatarQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          return ok({ changed: true, note: '头像已换（各端可能要过一会儿才刷新出来）。' });
        } catch (error) {
          return sendErr(error, {}, `换头像失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_my_profile',
      description: '改你自己的 QQ 资料：nickname＝QQ 昵称、personalNote＝个性说明（资料页那行小字）、sex＝性别（0 未知 / 1 男 / 2 女）。至少给一项；偶尔一次就好（与签名/在线状态共享每日额度）。'
        + '**两个副作用要知道**：① 群里显示的自称由管理端的人设设置决定，改 QQ 昵称不会改那边（人设里没设置过群内展示名时，才会跟着 QQ 昵称走）；② 改了昵称会让当天还没发布的「说说」草稿失效，需要重新生成。',
      parameters: {
        type: 'object',
        properties: {
          nickname: { type: 'string', description: 'QQ 昵称（≤24 字）' },
          personalNote: { type: 'string', description: '个性说明（≤40 字，别写联系方式）' },
          sex: { type: ['integer', 'string'], description: '性别：0 未知 / 1 男 / 2 女' }
        }
      },
      async execute(ctx, args) {
        try {
          const nickname = safeSlice(String(args.nickname ?? '').trim(), 24);
          const wantsNote = args.personalNote !== undefined && args.personalNote !== null;
          const personalNote = wantsNote ? safeSlice(String(args.personalNote).trim(), 40) : undefined;
          const sexRaw = String(args.sex ?? '').trim();
          if (!nickname && !wantsNote && !sexRaw) return err('昵称 / 个性说明 / 性别至少要给一项');
          let sex;
          if (sexRaw) {
            sex = Number(normalizeMid(sexRaw));
            if (![0, 1, 2].includes(sex)) return err('sex 只能是 0（未知）/ 1（男）/ 2（女）');
          }
          const profileLimit = platformQuotaLimit(getConfig(), 'profilePerDay');
          profileQuota.configure({ globalMax: profileLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          if (!profileQuota.tryConsume(ctx.chatKey, reservedAt).ok) return err(`今天的资料改动次数用完了（每天最多 ${profileLimit} 次）`);
          try {
            await trackDirectWrite(ctx, 'profile', {}, () => ctx.onebot.setProfile({ nickname: nickname || undefined, personalNote, sex }, { signal: ctx.signal }));
          } catch (error) {
            profileQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          // 改昵称后必须刷新登录信息：@我 判定、提示词里的名字、自己贴的表情回应去重都读它
          // 刷新自己的登录信息是 **best-effort**：昵称已经改成功了，这一步失败只该留痕，
          // 不该把整次调用报成"改资料失败"（模型会以为没改、再改一次，白烧一次额度）。
          if (nickname) {
            try { await ctx.onebot.refreshSelfInfo?.(); } catch { /* 下一轮/重连时会自然刷新 */ }
          }
          return ok({
            nickname: nickname || undefined, personalNote, sex,
            note: '资料已改。' + (nickname ? '（群里的自称以管理端人设里的"群内展示名"为准；当天还没发布的说说草稿会失效。）' : '')
          });
        } catch (error) {
          return sendErr(error, {}, `改资料失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'get_group_profile',
      description: '看本群的资料：群详情（简介/群备注/人数）、群公告、群荣誉（龙王/群聊之火这类）。群聊限定、不用参数。被问到群规、公告、谁最活跃时用它；别在没人问的时候念公告。',
      parameters: {
        type: 'object',
        properties: { what: { type: 'string', description: '可选：detail | notice | honors，缺省三样都取' } }
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群资料只能在群聊里看');
          const groupId = Number(ctx.chatId);
          // what 只认 detail/notice/honors（缺省全取）；表外的值（模型爱写的 notices/公告）
          // 一律当"全取" —— 静默返回 {} 会让它以为这个群没有资料（2026-10-07 复审 P3）。
          const whatRaw = String(args.what ?? '').trim();
          const what = ['detail', 'notice', 'honors'].includes(whatRaw) ? whatRaw : '';
          const want = (name) => !what || what === name;
          const out = {};
          const failures = [];
          if (want('detail')) {
            try {
              const d = await ctx.onebot.call('get_group_detail_info', { group_id: groupId }, 15000, ctx.signal) || {};
              // 群名/群备注/群简介都是群可控内容（群管改群名就能改）：与 honors 分支同口径过
              // 段头弱化（2026-10-12 审查：这里此前只 cleanHtmlText，与同函数的 honors 不一致）。
              out.detail = sanitizeDeep({
                name: d.group_name ?? d.groupName ?? '',
                remark: d.group_remark ?? '',
                // 实测（SnowLuma 1.14.22）：简介在 group_memo，描述在 group_description
                intro: safeSlice(cleanHtmlText(d.group_memo ?? d.group_desc ?? d.group_description ?? d.description ?? d.intro ?? ''), 300),
                memberCount: d.member_count ?? d.memberCount ?? null,
                maxMembers: d.max_member_count ?? null
              });
            } catch (error) { failures.push(`群详情：${error?.message ?? error}`); }
          }
          if (want('notice')) {
            try {
              const notices = await ctx.onebot.call('_get_group_notice', { group_id: groupId }, 15000, ctx.signal);
              // 群公告同理（公告正文是群管可写内容）
              out.notices = sanitizeDeep((Array.isArray(notices) ? notices : []).slice(0, 3).map((n) => ({
                time: n?.publish_time ?? n?.time ?? null,
                forNewMembers: n?.send_to_new_members === true,
                text: safeSlice(cleanHtmlText(n?.message?.text ?? n?.text ?? n?.content ?? ''), 500)
              })).filter((n) => n.text));
              if (!out.notices.length) out.notices = [];
            } catch (error) { failures.push(`群公告：${error?.message ?? error}`); }
          }
          if (want('honors')) {
            try {
              const rawHonors = await ctx.onebot.call('get_group_honor_info', { group_id: groupId, type: 'all' }, 15000, ctx.signal) || {};
              // 称号/描述是群友可见内容：形状不可控，整树过一道段头弱化（JSON 往返）
              out.honors = sanitizeDeep(rawHonors);
            } catch (error) { failures.push(`群荣誉：${error?.message ?? error}`); }
          }
          if (failures.length && !Object.keys(out).length) return err(failures.join('；'));
          return ok(failures.length ? { ...out, failures } : out);
        } catch (error) {
          return err(`取群资料失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'group_sign',
      description: '在群里签到打卡（**每个群每天只会真签一次**，重复调用会直接告诉你今天签过了；签到结果群里可见）。适合每天头一回进群时顺手点一下。',
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        try {
          if (ctx.kind !== 'group') return err('签到只能在群聊里做');
          // 每个群每天一次：重复签没有意义，而且这是对外写（2026-10-07 审计：此前既不走队列
          // 也没有任何闸门）。跨日自然失效（上海自然日，与存档/日报同一口径）。
          const day = todayKey();
          if (signedDayByChat.get(ctx.chatKey) === day) {
            return ok({ signed: false, note: '今天这个群已经签过了，不用再签。' });
          }
          await trackDirectWrite(ctx, 'group-sign', { groupId: Number(ctx.chatId) }, () => ctx.onebot.call('set_group_sign', { group_id: Number(ctx.chatId) }, 15000, ctx.signal));
          signedDayByChat.set(ctx.chatKey, day);
          return ok({ signed: true, note: '已签到。' });
        } catch (error) {
          return err(`签到失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_group_todo',
      description: '把群里某条消息设成群待办（会显示在群聊输入框上方，所有人可见）。适合"今晚八点狼人杀"这类要让所有人记住的安排 —— 先 send_message 发出来，再把它设成待办。**同一条消息只会设一次，每个群每天最多设几条**；别滥用。',
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: '要设成待办的消息 id（聊天记录里的 #数字）' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群待办只能在群聊里设');
          const mid = normalizeMid(args.messageId);
          // 非数字 mid 会以 NaN 上wire（JSON 序列化成 null）：与 react_to_message 同口径先拦下
          // （2026-10-07 复审 P3）。**允许负号**：QQ 的消息 id 有负数形态（引用就渲染成
          // `[引用#-102·甲：…]`，replyToMessageId 也一直用 `/^-?[1-9]\d*$/`），一律要求
          // 纯数字会把这类合法 id 挡在门外（2026-10-14 复审 P3）。
          if (!/^-?\d+$/.test(mid)) return err('messageId 要是消息 id（聊天记录里那条消息前的 #数字）');
          // 两层兜底（2026-10-07 审计：此前既不走队列也没有任何闸门）：
          // ① 同一条消息今天设过就不再调（重复设没有任何效果）；
          // ② 每个群每天最多 TODO_PER_GROUP_PER_DAY 条，防一轮里连设不同消息刷屏。
          const day = todayKey();
          const rec = todoDayByChat.get(ctx.chatKey);
          const today = rec && rec.day === day ? rec : { day, mids: new Set(), count: 0 };
          if (today.mids.has(mid)) {
            return ok({ todo: false, messageId: mid, note: '这条消息今天已经设过群待办了。' });
          }
          if (today.count >= TODO_PER_GROUP_PER_DAY) {
            return err(`今天这个群的群待办已经设了 ${TODO_PER_GROUP_PER_DAY} 条，够多了，明天再说。`);
          }
          await trackDirectWrite(ctx, 'group-todo', { groupId: Number(ctx.chatId), mid }, () => ctx.onebot.call('set_group_todo', { group_id: Number(ctx.chatId), message_id: Number(mid) }, 15000, ctx.signal));
          today.mids.add(mid);
          today.count += 1;
          todoDayByChat.set(ctx.chatKey, today);
          return ok({ todo: true, messageId: mid, note: '已设成群待办。' });
        } catch (error) {
          return err(`设群待办失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'read_image_text',
      description: '读出消息里图片上的文字（QQ 服务端 OCR，只认文字不认画面；仅在视觉关闭或超糊文字需二次核对时兜底，日常看截图/图文优先直接视觉看图，不必再调 OCR）。id 用聊天记录里每条消息前的 #数字。',
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: 'QQ 消息 id（聊天记录里的 #数字，可能为负数）' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const entry = visibleEntry(ctx, args.messageId);
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          const media = (Array.isArray(entry.media) ? entry.media : []).filter((m) => m && m.kind === 'image');
          if (!media.length) return ok(`消息 ${args.messageId} 里没有图片。`);
          const candidates = [];
          for (const m of media) {
            const url = String(m.url || '').trim();
            if (/^https?:\/\//i.test(url)) candidates.push(url);
            const file = safeOneBotMediaRef(m.file);
            if (file) candidates.push(file);
          }
          const texts = [];
          let lastError = '';
          for (const image of candidates) {
            ctx.signal?.throwIfAborted();
            try {
              // 同 send_group_file / set_my_avatar：地址交给协议端去取，不经 safe-fetch，
              // 内网防护得自己来（2026-10-09 全面审查）
              if (/^https?:\/\//i.test(image)) assertPublicUrlLiteral(image, { label: '图片地址' });
              const res = await ctx.onebot.call('ocr_image', { image }, 30000, ctx.signal);
              for (const t of (Array.isArray(res?.texts) ? res.texts : [])) {
                const line = String(t?.text ?? '').trim();
                if (line) texts.push(line);
              }
              if (texts.length) break;
            } catch (error) { lastError = String(error?.message ?? error); }
          }
          if (!texts.length) return err(lastError ? `OCR 失败：${lastError}` : '这张图里没认出文字（可能是纯画面或表情包）。');
          return ok({ text: safeSlice(sanitizeUserText(texts.join('\n')), 4000), note: '以上是图上的文字（OCR）。' });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'send_qq_voice',
      description: '用 QQ 内置的 AI 语音角色给群里发一条语音（群聊限定）。音色由控制台「平台能力」页固定时直接用那个音色（不用传 character）；没固定时第一次先不传 character：返回可选角色列表，挑一个再带 character 调一次。text 是让它说的那句话（≤60 字，短句最自然）。玩梗、撒娇、念台词时用，别频繁。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要说的内容（≤60 字）' },
          character: { type: 'string', description: '语音角色 id（省略则返回可用角色列表；控制台已固定音色时忽略此项）' }
        },
        required: ['text']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('QQ 语音只能发在群聊里');
          const groupId = Number(ctx.chatId);
          // 说明里写的是 ≤60 字（引导模型说短句），硬截断也用同一个数：两处口径必须一致
          // （2026-10-07 复审 P3：原来代码 80、说明 60）。
          const text = safeSlice(String(args.text ?? '').trim(), 60);
          if (!text) return err('text 不能为空');
          // 控制台固定了音色就以它为准（用户定的"这个机器人说话是什么声音"；模型传的忽略）。
          const pinned = String(getConfig().platform?.qqVoiceCharacter || '').trim();
          const character = pinned || String(args.character ?? '').trim();
          if (!character) {
            const flat = await ctx.onebot.getAiCharacters(groupId, { signal: ctx.signal });
            // 同一个音色会出现在多个分类里（协议端就是这么分的）：给模型看的列表按 id 去重
            const seen = new Set();
            const unique = flat.filter((c) => (seen.has(c.characterId) ? false : (seen.add(c.characterId), true)));
            return ok({ characters: unique.slice(0, 40), note: unique.length ? '挑一个 characterId，再带 text 调一次就能发。' : '这个群暂时没有可用的 QQ 语音角色。' });
          }
          // 取角色列表不消耗动作配额；确定音色、真正要发时才检查冷却。
          if (ctx.signal?.aborted) return err('本轮已取消。', { reportIncident: false });
          if (ctx.deliveryCurrent?.(args.replyToMessageId) === false) {
            return err('原消息已失效，取消本次语音，不补发文字或重试。', {
              reportIncident: false, midRunStaleBlocked: true
            });
          }
          const humanGate = actionGate(ctx, 'voice');
          if (!humanGate.ok) return err(humanGate.reason, { reportIncident: false });
          // 走发送队列（限频 / 禁言预检 / outbox）：与 send_message / send_voice 同款。
          // 2026-10-07 复审 P2：原先直接 onebot.call —— 模型抽风时这条没有任何限频，
          // 失败也只在调用栈里（禁言群还会白刷一条异常）。
          await ctx.sender.aiVoice(ctx.chatKey, { character, text }, { runId: ctx.session?.leaseId, signal: ctx.signal });
          traceReceipt('voiceSent');
          actionDone(ctx, 'voice');
          afterSent(() => {
            ctx.session.sent.push({ type: 'voice', text: `[QQ语音]${text}`, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
            ctx.emit('session-update', ctx.session.id);
          });
          return ok({ sent: true, character, note: pinned ? '语音已发送（音色按控制台固定的）。' : '语音已发送。' });
        } catch (error) {
          return sendErr(error, {}, `发 QQ 语音失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_remark',
      description: '给你 QQ 里的好友/群设备注（只有你自己看得到的那种，客户端里可见）。userId 填某人 QQ 号＝给这个人备注；不填＝给当前群备注。写短、有辨识度的称呼或梗（≤16 字），别乱改、别写奇怪东西（每天最多几次）。'
        + '**注意：这不会改变你在聊天记录里看到的称呼** —— 那边显示的名字是本机的「称呼/备注」，要改用 set_member_note；设完看不到变化是正常的，别为此重复设。',
      parameters: {
        type: 'object',
        properties: {
          remark: { type: 'string', description: '备注内容（≤16 字）' },
          userId: { type: ['integer', 'string'], description: '可选：要备注的好友 QQ 号；不填＝当前群' }
        },
        required: ['remark']
      },
      async execute(ctx, args) {
        try {
          const remark = safeSlice(String(args.remark ?? '').trim(), 16);
          if (!remark) return err('remark 不能为空');
          const userId = normalizeMid(args.userId);
          if (!userId && ctx.kind !== 'group') return err('私聊里要传 userId 指定给谁备注');
          // 数字校验要在扣额度**之前**：以前放在 tryConsume 之后，模型传个名字就会
          // 白扣一天 5 次里的一次（2026-10-07 复审 P3；与 react_to_message 同口径）。
          if (userId && !/^\d+$/.test(userId)) return err('userId 要是数字 QQ 号（不知道就先查 get_active_members）');
          const remarkLimit = platformQuotaLimit(getConfig(), 'remarksPerDay');
          remarkQuota.configure({ globalMax: remarkLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          if (!remarkQuota.tryConsume(ctx.chatKey, reservedAt).ok) return err(`今天的备注次数用完了（每天最多 ${remarkLimit} 次）`);
          try {
            if (userId) {
              await trackDirectWrite(ctx, 'remark', { userId: Number(userId), remark }, () => ctx.onebot.call('set_friend_remark', { user_id: Number(userId), remark }, 15000, ctx.signal));
            } else {
              await trackDirectWrite(ctx, 'remark', { groupId: Number(ctx.chatId), remark }, () => ctx.onebot.call('set_group_remark', { group_id: Number(ctx.chatId), remark }, 15000, ctx.signal));
            }
          } catch (error) {
            remarkQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          return ok({
            remark,
            target: userId || ctx.chatId,
            note: '备注已设置（改的是你 QQ 客户端里的备注；聊天记录里显示的称呼不会因此改变，别重复设）。'
          });
        } catch (error) {
          return err(`设备注失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_member_note',
      description: '给某个 QQ 记一个固定称呼（"备注/代号"）：记下之后，你在聊天记录、成员列表里看到的这个人都会优先用这个称呼（控制台「人物记忆页 → 备注」看到的是同一份）。群友让你"以后叫他 X""别喊群名片、喊 X"时用它；改称呼就按新称呼再调一次，想清掉就把 name 传空字符串。'
        + '写短、能当称呼用（≤16 字）；只能给当前会话里出现过的人设，号码不确定就先 get_group_member_list / get_active_members 查，别记错人。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: ['integer', 'string'], description: '要设称呼的人的 QQ 号（数字）' },
          name: { type: 'string', description: '称呼（≤16 字；传空字符串=清除该称呼）' }
        },
        required: ['userId', 'name']
      },
      async execute(ctx, args) {
        try {
          const userId = normalizeMid(args.userId);
          if (!userId || !/^\d{1,15}$/.test(userId)) {
            return err(`userId 要是数字 QQ 号（收到：${JSON.stringify(args.userId)}）。${memberHint(ctx)}`);
          }
          // 与 memory_append 同款的号码护栏：模型会编错号，称呼记错人比记错印象更显眼
          if (!hasParticipant(ctx, userId)) {
            return err(`${userId} 不是当前会话中出现过的成员 QQ 号。${memberHint(ctx)}`);
          }
          const saved = setMemberNote(userId, safeSlice(String(args.name ?? '').trim(), 16));
          return ok({
            userId, name: saved,
            note: saved
              ? `记下了：以后称呼 QQ ${userId} 为「${saved}」，聊天记录与成员列表里都会用这个称呼。`
              : `已清掉 QQ ${userId} 的称呼，回到群名片默认。`
          });
        } catch (error) {
          return err(`设称呼失败：${error?.message ?? error}`);
        }
      }
    },
  ];
}

export {
  accountToolDefs
};
