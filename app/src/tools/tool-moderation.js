import { hasParticipant, memberHint, normalizeMid } from './message-target.js';
import { modelVisible } from './message-visibility.js';
import { adminRequest } from './moderation-auth.js';
import { normalizePokeName, resolvePokeTarget } from './poke-target.js';
import {
  actionDone, actionGate, err, moderationTargetError, normalizeTarget, ok, sendErr, trackDirectWrite
} from './tool-common.js';

function moderationToolDefs() {
  return [
    {
      name: 'set_group_card',
      description: '修改你自己在当前群的群名片（群昵称）。只能改自己的，不能改别人。名字要符合本群氛围（一般 2~8 字），别带广告或奇怪符号。别人问"你叫什么/改下名片"或名片跟当前人设明显不符时可以用，别频繁改。',
      parameters: {
        type: 'object',
        properties: { card: { type: 'string', description: '新的群名片（2~8 字；不支持传空字符串清空，想恢复默认请直接设成群昵称本名）' } },
        required: ['card']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群名片只能在群聊里改');
          const raw = String(args.card ?? '').trim();
          if (!raw) return err('card 不能为空（清空名片请说「恢复默认」而不是发空白）');
          const card = raw.slice(0, 20);
          if (ctx.sender?.setCard) {
            // 只传 signal：名片写入不进 outbox，没有租约记账要配对（原先还传了 runId，
            // 而 setCard 并不消费它 —— 2026-10-05 复审顺手去掉）。
            // 但发送路径同样要进账本：否则生产上"群名片"这类写入完全没有可见性。
            await trackDirectWrite(ctx, 'group-card', { card }, () => ctx.sender.setCard(ctx.chatKey, card, { signal: ctx.signal }));
          } else if (ctx.onebot?.setGroupCard) {
            await trackDirectWrite(ctx, 'group-card', { card }, () => ctx.onebot.setGroupCard(ctx.chatId, ctx.selfId, card, ctx.signal));
          } else {
            return err('当前环境不支持改群名片');
          }
          return ok({ card, note: '群名片已修改。' });
        } catch (error) {
          // 与 send_message/send_sticker 同一收口：禁言（GROUP_MUTED）不记异常、
          // sender 已捕获过的事故不记两遍（2026-10-07 复审）。
          return sendErr(error, {}, `改群名片失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'set_group_ban',
      feature: 'moderation',
      description: '禁言群成员（仅全局管理员在群里明确要求时可用）。minutes=0 表示解除禁言；最长 30 天。不要主动使用，不要对管理员或自己使用。',
      parameters: {
        type: 'object',
        properties: {
          targetUserId: { type: ['integer', 'string'], description: '要禁言的群成员 QQ 号' },
          minutes: { type: 'integer', description: '禁言分钟数；0 = 解除禁言；最大 43200（30 天）' }
        },
        required: ['targetUserId', 'minutes']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('禁言只能在群聊里执行');
          const admin = adminRequest(ctx, [/禁言|解禁|解除禁言|封禁|封号|小黑屋/]);
          if (!admin.ok) return err(admin.reason, { reportIncident: false });
          const targetCheck = moderationTargetError(ctx, args.targetUserId, admin.owner);
          if (targetCheck.error) return err(targetCheck.error, { reportIncident: false });
          const rawMinutes = args.minutes;
          if (rawMinutes === null || rawMinutes === '' || typeof rawMinutes === 'boolean') {
            return err('minutes 必须是 0 或正整数（0 = 解禁）');
          }
          const minutesValue = Number(rawMinutes);
          if (!Number.isInteger(minutesValue) || minutesValue < 0) return err('minutes 必须是 0 或正整数（0 = 解禁）');
          const minutes = Math.min(43200, minutesValue);
          await trackDirectWrite(ctx, 'ban', { target: targetCheck.target, minutes }, () => ctx.onebot.setGroupBan(ctx.chatId, Number(targetCheck.target), minutes * 60, ctx.signal));
          return ok({ targetUserId: targetCheck.target, minutes, note: minutes ? '已禁言。' : '已解除禁言。' });
        } catch (error) {
          return sendErr(error, {}, `禁言失败：${String(error?.message ?? error).slice(0, 120)}`);
        }
      }
    },
    {
      name: 'kick_group_member',
      feature: 'moderation',
      description: '把群成员移出群（仅全局管理员在群里明确要求时可用）。不要主动使用，不要对管理员或自己使用。',
      parameters: {
        type: 'object',
        properties: {
          targetUserId: { type: ['integer', 'string'], description: '要移出的群成员 QQ 号' },
          rejectAddRequest: { type: 'boolean', description: '是否同时拒绝对方再次加群（默认 false）' }
        },
        required: ['targetUserId']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('踢人只能在群聊里执行');
          const admin = adminRequest(ctx, [/踢出|踢人|移出群|请出群|赶出群|移除群/]);
          if (!admin.ok) return err(admin.reason, { reportIncident: false });
          const targetCheck = moderationTargetError(ctx, args.targetUserId, admin.owner);
          if (targetCheck.error) return err(targetCheck.error, { reportIncident: false });
          await trackDirectWrite(ctx, 'kick', { target: targetCheck.target }, () => ctx.onebot.kickGroupMember(ctx.chatId, Number(targetCheck.target), args.rejectAddRequest === true, ctx.signal));
          return ok({ targetUserId: targetCheck.target, note: '已移出群。' });
        } catch (error) {
          return sendErr(error, {}, `移出群失败：${String(error?.message ?? error).slice(0, 120)}`);
        }
      }
    },
    {
      name: 'recall_message',
      feature: 'moderation',
      description: '撤回一条消息。可以随时撤回你自己刚发的；撤回别人的消息只能由全局管理员在群里明确要求时执行。messageId 用 send_message 返回的 messageIds，或聊天记录里的 #数字。',
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: '要撤回的消息 id' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const mid = normalizeMid(args.messageId);
          if (!/^-?\d+$/.test(mid)) return err('messageId 要是消息 id（聊天记录里的 #数字）');
          const entry = ctx.store?.findByMid?.(ctx.chatKey, mid);
          const sentThisRun = (ctx.session?.sent || []).some((item) =>
            item?.messageId != null && String(item.messageId) === String(mid));
          // 只允许撤当前会话里能定位到的消息：delete_msg 是全局 message id，
          // 不校验归属时管理员口令可被利用去删别的群里的消息。
          if (!entry && !sentThisRun) return err('当前会话里找不到这条消息（可能不是本群消息，或已经撤回）。');
          const own = entry?.self === true || sentThisRun;
          if (!own) {
            if (ctx.kind !== 'group') return err('撤回别人的消息只能在群聊里执行');
            const admin = adminRequest(ctx, [/撤回|撤掉|删掉|删除消息/]);
            if (!admin.ok) return err(admin.reason, { reportIncident: false });
          }
          await trackDirectWrite(ctx, 'delete-msg', { mid }, () => ctx.onebot.deleteMessage(Number(mid), ctx.signal));
          // 保留 sent 记录但标 recalled：reply-guard 仍有"确实发过"的证据，不会误补兜底。
          for (const item of ctx.session?.sent || []) {
            if (item?.messageId != null && String(item.messageId) === String(mid)) item.recalled = true;
          }
          return ok({ messageId: mid, note: '已撤回。不要解释撤回原因，除非对方问。' });
        } catch (error) {
          return sendErr(error, {}, `撤回失败：${String(error?.message ?? error).slice(0, 120)}`);
        }
      }
    },
    {
      name: 'set_group_admin',
      feature: 'moderation',
      description: '设置/取消群管理员（仅全局管理员在群里明确要求时可用）。不要主动使用，不要对管理员或自己使用。',
      parameters: {
        type: 'object',
        properties: {
          targetUserId: { type: ['integer', 'string'], description: '目标群成员 QQ 号' },
          enable: { type: 'boolean', description: 'true = 设为管理员；false = 取消管理员' }
        },
        required: ['targetUserId', 'enable']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群管理员设置只能在群聊里执行');
          const admin = adminRequest(ctx, [/设(?:置|为|成)?.*管理员|取消.*管理员|撤销.*管理员|升为.*管理员|给.*管理员|管理员.*(?:取消|撤销|撤掉|下了|下掉|去掉)/]);
          if (!admin.ok) return err(admin.reason, { reportIncident: false });
          if (typeof args.enable !== 'boolean') return err('enable 必须是 true 或 false');
          const targetCheck = moderationTargetError(ctx, args.targetUserId, admin.owner);
          if (targetCheck.error) return err(targetCheck.error, { reportIncident: false });
          await trackDirectWrite(ctx, 'set-admin', { target: targetCheck.target, enable: args.enable }, () => ctx.onebot.setGroupAdmin(ctx.chatId, Number(targetCheck.target), args.enable, ctx.signal));
          return ok({ targetUserId: targetCheck.target, enable: args.enable, note: '群管理员设置已更新。' });
        } catch (error) {
          return sendErr(error, {}, `设置群管理员失败：${String(error?.message ?? error).slice(0, 120)}`);
        }
      }
    },
    {
      name: 'send_poke',
      description: '拍一拍（群聊传 targetUserId；私聊默认拍对方）。targetUserId 应传数字 QQ 号：不知道对方 QQ 号时，先调 get_active_members 或 get_recent_messages 查到再拍；传群名片/备注只在唯一对上一个成员时才会拍，重名或对不上会报错，不要传"未知"或 0 这类占位。适合用"戳一下"代替一句废话、回应别人的拍一拍，或偶尔逗一下正在聊的人。别频繁。',
      parameters: {
        type: 'object',
        properties: { targetUserId: { type: ['integer', 'string'], description: '要拍的群友 QQ 号（数字，群聊必填；不知道就先查 get_active_members）' } }
      },
      async execute(ctx, args) {
        try {
          const rawText = args.targetUserId === undefined || args.targetUserId === null
            ? ''
            : String(args.targetUserId).trim();
          if (ctx.kind === 'group' && rawText === '') {
            return err(`群聊拍一拍必须传 targetUserId（数字 QQ 号）。${memberHint(ctx)}`);
          }

          let target = null;
          if (rawText !== '') {
            // @ 前缀先统一剥掉，再做数字判断：模型常写 "@101"（意图是 QQ），
            // 不能让它掉进名字前缀，误拍到 "1011号" 这类成员。
            const nameText = normalizePokeName(rawText);
            let targetText = normalizeTarget(nameText);
            if (ctx.kind === 'private') {
              if (!targetText || String(ctx.chatId) !== targetText) {
                return err('私聊只能拍当前聊天对象，省略 targetUserId 即可');
              }
            } else {
              if (!targetText) {
                // 纯数字但位数不合法（如 16 位占位）也直接拒绝，不要再拿去做名字匹配。
                if (/^\d+$/.test(nameText)) {
                  return err(`targetUserId 必须是 1-15 位数字 QQ 号（收到：${JSON.stringify(args.targetUserId)}）。${memberHint(ctx)}`);
                }
                const resolved = resolvePokeTarget(ctx, nameText);
                if (resolved.error) {
                  return err(`${resolved.error}${resolved.hint ? memberHint(ctx) : ''}`);
                }
                targetText = normalizeTarget(resolved.userId);
                if (!targetText) {
                  return err(`按名字反查到的 QQ 号不合法（收到：${JSON.stringify(args.targetUserId)}）。${memberHint(ctx)}`);
                }
              }
              if (!hasParticipant(ctx, targetText)) {
                const looksLikeMessageId = modelVisible(ctx.store?.findByMid?.(ctx.chatKey, targetText));
                return err(`${targetText} 不是当前群中已出现的成员 QQ 号`
                  + `${looksLikeMessageId ? '，它是消息 id' : ''}。${memberHint(ctx)}`);
              }
            }
            target = Number(targetText);
          }

          if (ctx.signal?.aborted) return err('已取消，没有发起拍一拍。', { reportIncident: false });
          const humanGate = actionGate(ctx, 'poke');
          if (!humanGate.ok) return err(humanGate.reason, { reportIncident: false });
          try {
            await ctx.sender.poke(ctx.chatKey, target, { runId: ctx.session.leaseId, signal: ctx.signal });
          } catch (error) {
            const failed = error?.outcome === 'failed' || error?.code === 'GROUP_MUTED';
            return sendErr(error, {}, failed
              ? '拍一拍未发出，不要说已经拍过。'
              : '拍一拍送达未确认，不要说已经拍过，也不要重复拍。');
          }
          actionDone(ctx, 'poke');
          if (ctx.session) ctx.session.visibleReply = true;   // 拍一拍同样是可见回复
          return ok({ poked: true, note: '拍一拍已成功，无需再用文字汇报。', ...(target === null ? {} : { targetUserId: target }) });
        } catch (error) {
          return sendErr(error);
        }
      }
    },
  ];
}

export {
  moderationToolDefs
};
