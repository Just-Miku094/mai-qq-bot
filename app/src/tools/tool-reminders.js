import { getConfig } from '../core/config.js';
import { traceReceipt } from '../core/decision-trace.js';
import { displayNameOf } from '../core/display-name.js';
import { MAX_REMINDER_TEXT, nextAtFromHHMM, nextOccurrenceAt, normalizeRepeat } from '../core/reminders.js';
import { safeSlice, sanitizeUserText } from '../core/util.js';
import { estimateVoiceDurationSeconds } from '../llm/tts-fish.js';
import { ttsServiceOf } from '../llm/tts-presets.js';
import { synthesizeSpeech, ttsConfigured } from '../llm/tts.js';
import { formatVoiceHistoryLabel } from '../maibot/voice-resonance.js';
import { normalizeMid, resolveMessageTarget } from './message-target.js';
import { actionDone, actionGate, err, ok, sendErr } from './tool-common.js';
import { checkVoiceQuota, recurringRemindersByContext, reminderSnapshot, voiceQuota } from './tool-quotas.js';
import { countVoiceEvent, joinVoiceFlight, runVoiceFlight } from './voice-flight.js';

const attemptedVoice = new WeakSet();

// 只给聊天中的 Fish 免费档默认请求多留 15 秒。试音、自定义时限、其它声线服务和整轮取消不变。
function chatVoiceConfig(tts) {
  if (ttsServiceOf(tts)?.provider !== 'fish' || Number(tts.timeoutMs) !== 30000) return tts;
  const model = String(tts.model || '').trim().toLowerCase();
  if (model && model !== 's3-pro-free' && model !== 's2.1-pro-free') return tts;
  return { ...tts, timeoutMs: 45000 };
}

// 会话记录保留固定类别，模型只收到原有降级指令。绝不拼接上游错误或响应原文。
function synthesisFailureCode(error) {
  if (error?.name === 'TimeoutError') return 'VOICE_TIMEOUT';
  if (error?.code === 'FISH_LIMIT') return 'VOICE_LIMIT';
  switch (error?.fishReason) {
    case 'transport': return 'VOICE_TRANSPORT';
    case 'http': return 'VOICE_HTTP';
    case 'oversized': return 'VOICE_OVERSIZED';
    case 'empty': return 'VOICE_EMPTY';
    default: return 'VOICE_UNAVAILABLE';
  }
}

function staleVoice() {
  return err('原消息已失效，取消本次语音，不补发文字或重试。', {
    reportIncident: false, midRunStaleBlocked: true
  });
}

// 只记录发送器实际确认的文字。部分成功时不能让 done 掩盖缺失的回执。
function recordVoiceText(ctx, result) {
  const sent = Array.isArray(result?.sent) ? result.sent : [];
  if (!sent.length) return 'unconfirmed';
  if (ctx.session) {
    ctx.session.visibleReply = true;
    if (Array.isArray(ctx.session.sent)) {
      ctx.session.sent.push(...sent.map(({ text, at, messageId }) => ({ type: 'text', text, at, messageId })));
    }
  }
  return result.failed?.length ? 'partial' : 'sent';
}

function reminderToolDefs() {
  return [
    {
      name: 'remind',
      description: '给当前会话设一个定时提醒（到点你会被唤醒，用你的口吻把这件事说出来）；也可查询/取消。minutes 或 HH:MM 二选一，HH:MM 按北京时间、已过则算明天。这是给别人设的提醒（重启后依然有效），与给自己排开口时机的 schedule_wake 不同。要重复提醒（每天几点、每周几几点）就传 repeat 对象，到点自动续；只想要一次就别传。'
        + '是「A 让你提醒 B」时（如"12 点提醒他吃饭"），把 to 填成被提醒的人、from 填成提要求的人 —— 到点你才能说清是谁请你提醒谁，别让被提醒的人以为是自己设的。from 要能在最近这轮消息里对上人（填他的群名片/备注名或 QQ 号；对不上就不会记录）。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'cancel'], description: 'add=新增；list=查看本会话待触发；cancel=取消（不传 id 取消最近一条）' },
          minutes: { type: 'number', description: 'add 用：多少分钟后（1~43200）。与 at 二选一；传了 repeat 且两者都没传时，首次触发按 repeat 规则算' },
          at: { type: 'string', description: 'add 用：绝对时间 HH:MM（北京时间，已过则算明天）' },
          text: { type: 'string', description: 'add 用：提醒内容（必填，≤200 字）' },
          to: { type: 'string', description: 'add 用：提醒谁（群名片/备注/名字；可选）' },
          from: { type: 'string', description: 'add 用：谁请你提醒的（填本轮消息里那位群友的称呼或 QQ 号；对不上人就不会记录）' },
          repeat: {
            type: 'object',
            description: 'add 用：周期提醒。传对象，例如每天 21:00 = {"kind":"daily","hour":21,"minute":0}；每周五 18:30 = {"kind":"weekly","weekday":5,"hour":18,"minute":30}；cron = {"kind":"cron","cron":"30 18 * * 5"}。可选 tz（IANA，如 Asia/Shanghai）与 jitterMs（0~3600000，随机错开）。不传=一次性',
            properties: {
              kind: { type: 'string', enum: ['daily', 'weekly', 'cron'] },
              hour: { type: 'integer', minimum: 0, maximum: 23 },
              minute: { type: 'integer', minimum: 0, maximum: 59 },
              weekday: { type: 'integer', minimum: 0, maximum: 6, description: '0=周日 … 6=周六（kind=weekly 时必填）' },
              cron: { type: 'string', description: 'kind=cron 时必填：5 字段（分 时 日 月 周），日/月只认 *' },
              tz: { type: 'string', description: 'IANA 时区，如 Asia/Shanghai；默认项目时区' },
              jitterMs: { type: 'integer', minimum: 0, maximum: 3600000, description: '随机抖动上限（毫秒）' }
            },
            required: ['kind']
          },
          id: { type: 'string', description: 'cancel 用：提醒 id（list 里可见）' }
        },
        required: ['action']
      },
      async execute(ctx, args) {
        const store = ctx.reminders;
        if (!store) return err('当前环境不支持提醒');
        // 控制台开关（设置 → 定时提醒）：关掉后不再接受新的提醒，已有数据保留
        if (getConfig().reminders?.enabled === false) return err('定时提醒未启用（管理员可在控制台打开）');
        const action = String(args.action || '');
        // 提醒的绝对时间按项目统一口径（Asia/Shanghai）格式化：服务器时区不同时，
        // "明天 09:30" 会被格式化成另一个钟点误导模型（2026-09-29 审查 P2）
        const fmt = (ts) => new Date(ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        if (action === 'list') {
          const items = store.list(ctx.chatKey);
          if (!items.length) return ok({ pending: 0, hint: '本会话没有待触发的提醒' });
          return ok({
            pending: items.length,
            reminders: items.map((it) => ({
              id: it.id, at: fmt(it.at), text: it.text,
              ...(it.targetName ? { to: it.targetName } : {}),
              ...(it.createdBy ? { from: it.createdBy } : {})
            }))
          });
        }
        if (action === 'cancel') {
          const hit = store.cancel({ id: String(args.id || ''), chatKey: ctx.chatKey });
          if (!hit) return err('没找到对应的待触发提醒（可用 list 查看 id）');
          return ok({ canceled: true, text: hit.text, at: fmt(hit.at) });
        }
        let at = null;
        let firstOccurrence = null;
        // repeat 可能是对象（schema 声明的形式）或字符串（"daily"/"weekly:mon"/cron）。
        // 旧写法 String(object) 会得到 "[object Object]"，带时刻的周期提醒根本建不出来。
        const repeatArg = typeof args.repeat === 'string' ? args.repeat.trim() : args.repeat;
        const hasRepeat = repeatArg !== undefined && repeatArg !== null
          && !(typeof repeatArg === 'string' && repeatArg === '');
        const quietCfg = getConfig().reminders?.quiet || null;
        let normalizedRepeat = null;
        if (hasRepeat) {
          try { normalizedRepeat = normalizeRepeat(repeatArg); } catch (error) { return err(String(error?.message ?? error)); }
          // 周期提醒：at/minutes 只定首次触发点；都不传时按 repeat 规则算第一次
          if (args.at !== undefined && String(args.at).trim() !== '') {
            at = nextAtFromHHMM(String(args.at));
            if (at === null) return err('at 需要是 HH:MM（24 小时制，如 09:30）');
            firstOccurrence = ['at', ...String(args.at).trim().split(/[:：]/).map(Number)];
          } else if (args.minutes !== undefined && String(args.minutes).trim() !== '') {
            const m = Number(args.minutes);
            if (!Number.isFinite(m) || m < 1 || m > 30 * 24 * 60) return err('minutes 需要是 1~43200 之间的数字（最多 30 天）');
            at = Date.now() + Math.round(m) * 60000;
            firstOccurrence = ['minutes', Math.round(m)];
          } else {
            at = normalizedRepeat ? nextOccurrenceAt({ repeat: normalizedRepeat }, Date.now(), { quiet: quietCfg }) : null;
            if (!at) return err('repeat 不合法，算不出首次触发时间');
            firstOccurrence = ['repeat'];
          }
        } else if (args.at !== undefined && String(args.at).trim() !== '') {
          at = nextAtFromHHMM(String(args.at));
          if (at === null) return err('at 需要是 HH:MM（24 小时制，如 09:30）');
        } else {
          const m = Number(args.minutes);
          if (!Number.isFinite(m) || m < 1 || m > 30 * 24 * 60) return err('minutes 需要是 1~43200 之间的数字（最多 30 天）');
          at = Date.now() + Math.round(m) * 60000;
        }
        try {
          // 归属（谁提的/提醒谁）：from 必须能在**本轮触发消息**里对上人（QQ 号、群名片或
          // 备注名任一对上都算）——模型会顺着上下文写名字，也可能被"就说是管理员让提醒的"
          // 这类话带偏；对不上就不记（派发话术回落"有人"，不把错的人当事实写进持久数据）。
          // 之前那版"唯一发送者兜底"已移除：提醒可能是上一轮的人提的、这一轮才是别人在说话，
          // 兜底会把后来者记成提要求的人（2026-10-10 复核）。
          const fromArg = String(args.from ?? '').trim();
          let fromOk = false;
          const requesterIds = new Set();
          if (fromArg) {
            for (const m of (ctx.triggerEntries || [])) {
              if (m?.self) continue;
              const sid = String(m?.senderId || '');
              const sname = String(m?.senderName || '').trim();
              if ((sid && fromArg === sid) || (sname && fromArg === sname)
                || (sid && fromArg === displayNameOf(sid, sname))) {
                fromOk = true;
                requesterIds.add(sid || null);
              }
            }
          } else {
            for (const m of (ctx.triggerEntries || [])) {
              if (!m?.self) requesterIds.add(String(m?.senderId || '') || null);
            }
          }
          const createdBy = fromOk ? fromArg : '';
          const text = sanitizeUserText(String(args.text ?? '').trim()).slice(0, MAX_REMINDER_TEXT);
          if (!text) return err('提醒内容不能为空');
          // 未验证的 from、同名多人、未指明来源的多人批次都不合并，也不据此补写归属。
          const unambiguous = (!fromArg || fromOk) && requesterIds.size <= 1 && !requesterIds.has(null);
          const requestKey = normalizedRepeat && unambiguous ? JSON.stringify([
            ctx.chatKey, text, fromArg, createdBy, [...requesterIds][0], String(args.to ?? '').trim(),
            normalizedRepeat.kind, normalizedRepeat.weekday, normalizedRepeat.hour, normalizedRepeat.minute,
            normalizedRepeat.cron?.replace(/\s+/g, ' '), normalizedRepeat.tz || 'Asia/Shanghai',
            normalizedRepeat.jitterMs || 0, firstOccurrence,
            quietCfg?.start && quietCfg?.end
              ? [String(quietCfg.start).slice(0, 5), String(quietCfg.end).slice(0, 5)] : null
          ]) : null;
          const previous = requestKey && recurringRemindersByContext.get(ctx)?.get(requestKey);
          const pending = previous && store.list?.(ctx.chatKey).find((item) =>
            item.id === previous.id && item.chatKey === ctx.chatKey && item.status === 'pending'
            && reminderSnapshot(item) === previous.snapshot);
          const { id, at: actualAt } = pending || store.add({
            chatKey: ctx.chatKey, at,
            text: String(args.text ?? ''),
            createdBy,
            targetName: String(args.to ?? ''),
            repeat: hasRepeat ? repeatArg : null,
            quiet: quietCfg
          });
          if (requestKey && !pending) {
            const item = store.list?.(ctx.chatKey).find((entry) => entry.id === id);
            if (item) {
              if (!recurringRemindersByContext.has(ctx)) recurringRemindersByContext.set(ctx, new Map());
              recurringRemindersByContext.get(ctx).set(requestKey, { id, snapshot: reminderSnapshot(item) });
            }
          }
          return ok({
            created: !pending, ...(pending ? { reused: true } : {}), id, at: fmt(actualAt ?? at),
            ...(createdBy ? { from: createdBy } : {}),
            note: (pending
              ? '本轮已创建相同的周期提醒，已复用原任务，没有重复创建。'
              : '到点你会被唤醒并知道该提醒什么；不需要再回复这条结果。')
              + (fromArg && !fromOk
                ? '（from 在最近这轮消息里对不上人，这次没有记录归属；要记的话填对方的群名片/备注名或 QQ 号）'
                : '')
          });
        } catch (error) {
          return err(String(error?.message ?? error));
        }
      }
    },
    {
      name: 'group_game',
      description: '主持群游戏：action=start 开局（game 传 number-bomb 数字炸弹 / undercover 谁是卧底 / werewolf 狼人杀 6~9 人）、stop 结束、status 查看。开局后群友用普通发言参与，轮次、计票与判定都由系统负责，你只负责氛围与解说；**绝不要提到谁的词或谁的身份**。',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'stop', 'status'], description: 'start=开局；stop=结束；status=看当前局' },
          game: { type: 'string', description: 'start 用：number-bomb（数字炸弹）/ undercover（谁是卧底）/ werewolf（狼人杀，6~9 人，夜里走私聊）' },
          players: { type: 'array', items: { type: 'string' }, description: 'start 可选：指定参与者，传 QQ 号或**群名片**都行（只认最近活跃的群友，名片要一字不差）。想锁定"就这几个人玩"时传它（传了就不走报名，直接发牌）；不传的话，需要私聊的游戏（谁是卧底/狼人杀）会先挂一段报名（默认 45 秒，管理员可改）让大家回「我玩」，不需要私聊的数字炸弹才直接按最近活跃的人开局' }
        },
        required: ['action']
      },
      async execute(ctx, args) {
        const mgr = ctx.games;
        if (!mgr) return err('当前环境不支持群游戏');
        if (ctx.kind !== 'group') return err('群游戏只在群聊里开');
        const action = String(args.action || '');
        if (action === 'status') return ok(mgr.status(ctx.chatKey));
        if (action === 'stop') {
          const r = await mgr.stop(ctx.chatKey, '主持人叫停');
          return r.ok ? ok({ stopped: true }) : err(r.error);
        }
        const players = Array.isArray(args.players) && args.players.length
          ? args.players.map((x) => ({ userId: String(x), name: String(x) }))
          : null;
        const r = await mgr.start({ chatKey: ctx.chatKey, gameId: String(args.game || ''), players });
        return r.ok ? ok({ started: true, note: `${r.text}。接下来顺着群友的发言解说着走，别替他们玩。` }) : err(r.error);
      }
    },
    {
      name: 'send_voice',
      description: '把一段短口语合成语音发到当前会话。平时主要打字，对方想听时优先开口。熟人报喜、需要打气、俏皮互怼或道晚安时，试着用一句短语音传达心情，不重复发同样的文字。排错或需要复制时用文字。默认纯正日语（自称ボク，除非对方指定中文），请紧扣当下话题自然组织短句并用 emotion 或 [chuckle]/[sigh]/[soft]/[playful]/<whisper> 表达心绪。说日语时尽量填 meaning 记下简短中文大意（仅存你记忆防忘，不发到 QQ）；如需顺手点名或补一句中文点评可传 followText，发完即结束可传 done: true。防风控硬上限 80 字（1~2 句短口语），绝不念长段。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要说的内容（防风控硬上限 ≤80 字，1~2 句口语短句）' },
          emotion: {
            type: 'string',
            enum: ['neutral', 'happy', 'sad', 'angry', 'soft', 'excited', 'tired', 'shy', 'playful', 'serious', 'whisper', 'encouraging', 'teasing', 'humming'],
            description: '说话情绪；鼓励/打气用 encouraging，俏皮调侃用 teasing 或 playful，温柔哄人用 soft，深夜耳语用 whisper，轻哼旋律用 humming。'
          },
          meaning: { type: 'string', description: '说日语时的简短中文大意（仅存入你自己的记忆防忘，不发到QQ）' },
          followText: { type: 'string', description: '发完语音后顺手跟一条简短中文气泡（可选；如群里点名或看图补一句点评，平时不必填，切勿每次附带翻译字幕）' },
          replyToMessageId: { type: ['integer', 'string'], description: '要引用/锚定的消息 id（#数字，可选）' },
          atUserId: { type: ['integer', 'string'], description: '群聊要关联/@ 的成员 QQ 号（可选）' },
          done: { type: 'boolean', description: '设为 true 时发送成功后直接结束本轮（省一次 finish 往返）' },
          summary: { type: 'string', description: '配合 done: true 记录本轮一句简短总结（可选）' }
        },
        required: ['text']
      },
      async execute(ctx, args) {
        const cfg = getConfig();
        if (!ttsConfigured(cfg)) return err('语音回复未启用或未配置（设置 → 语音回复）');
        const text = String(args.text ?? '').trim();
        const spokenText = text.replace(/<\/?whisper>|\[[a-zA-Z\s,]+\]/g, '').trim();
        if (!spokenText) return err('text 不能为空');
        if (spokenText.length > 80) return err('语音内容太长啦（防风控硬上限 ≤80 字，无论自己说还是别人给的文段都不能念长段，请浓缩成 1~2 句短语音或改用 send_message 打字）');
        const humanGate = actionGate(ctx, 'voice');
        if (!humanGate.ok) return err(humanGate.reason, { reportIncident: false });
        if (ctx.signal?.aborted) return err('本轮已取消。', { reportIncident: false });
        // 合成和投递分别记账。请求前可无损停止，已请求的 Fish 次数必须保留。
        const current = () => ctx.deliveryCurrent?.(args.replyToMessageId) !== false;
        if (!current()) return staleVoice();
        if (attemptedVoice.has(ctx)) return joinVoiceFlight(ctx, args, cfg) ?? err('本轮已经尝试过语音，不再合成或补发同一句。', { reportIncident: false });
        const at = Date.now();
        const voiceGate = checkVoiceQuota(cfg.tts, ctx.chatKey, true, at);
        if (!voiceGate.ok) {
          return err('这轮只用 send_message 自然打字，不重试、不提限额。', { reportIncident: false });
        }
        attemptedVoice.add(ctx);
        return runVoiceFlight(ctx, args, cfg, current, async ({ signal, fetchFn, dispatched, recalled }) => {
          let audio = null;
          try {
            audio = await synthesizeSpeech({ cfg: chatVoiceConfig(cfg.tts), text, emotion: String(args.emotion ?? '').trim(), signal, fetchFn });
          } catch (error) {
            if (!dispatched()) voiceQuota.refund(ctx.chatKey, at);
            if (recalled()) return staleVoice();
            if (signal.aborted) return err('本轮已取消，不再改发文字。', { reportIncident: false });
            if (!current()) return staleVoice();
            countVoiceEvent('synthesisFailed');
            const why = error?.code === 'FISH_LIMIT' ? '服务限流' : '合成服务不可用';
            if (/[\u3040-\u30ff]/.test(spokenText)) {
              countVoiceEvent('handedBack');
              return err(`语音合成失败（${why}），未将日语语音台词直接当文字发出；请改用 send_message 用中文自然回复对方。`, { reportIncident: false, errorCode: synthesisFailureCode(error) });
            }
            try {
              const target = resolveMessageTarget(ctx, args);
              const result = await ctx.sender.sendTextBatch(ctx.chatKey, [spokenText], {
                runId: ctx.session?.leaseId, signal,
                replyToMessageId: normalizeMid(target.replyToMessageId) || null,
                atUserId: normalizeMid(target.atUserId) || null
              });
              const status = recordVoiceText(ctx, result);
              if (status === 'unconfirmed') {
                countVoiceEvent('fallbackFailed');
                return err('语音合成失败，文字发送未确认，不要声称已发出或自动重发。');
              }
              countVoiceEvent('textFallback');
              traceReceipt('textFallback');
              if (status === 'partial') {
                traceReceipt('fallbackPartial');
                return { ...ok({ sent: true, fallback: 'text', partial: true, warning: '语音未发出，只有部分文字发送成功，不要重复已发内容。' }), partialFailure: true };
              }
              return ok({ sent: true, fallback: 'text', warning: `语音合成失败（${why}），已改用文字发出；不需要再回复这条结果。` });
            } catch (sendError) {
              countVoiceEvent('fallbackFailed');
              return sendErr(sendError, {}, `${why}；改发文字也失败了。`);
            }
          }
          try {
            if (recalled()) return staleVoice();
            if (signal.aborted) return err('本轮已取消，不再发送语音。', { reportIncident: false });
            if (!current()) return staleVoice();
            const target = resolveMessageTarget(ctx, args);
            const replyId = normalizeMid(target.replyToMessageId) || null;
            const atId = normalizeMid(target.atUserId) || null;
            const seconds = estimateVoiceDurationSeconds(audio.buffer, spokenText);
            const historyLabel = formatVoiceHistoryLabel(text, args.meaning);
            const voiceRes = await ctx.sender.voice(ctx.chatKey, { file: `base64://${audio.buffer.toString('base64')}`, seconds, label: historyLabel }, { runId: ctx.session?.leaseId, signal, replyToMessageId: replyId, atUserId: atId });
            countVoiceEvent('sent');
            traceReceipt('voiceSent');
            actionDone(ctx, 'voice');
            if (ctx.session) {
              ctx.session.visibleReply = true;
              if (Array.isArray(ctx.session.sent)) ctx.session.sent.push({ type: 'voice', text: `[语音${seconds}秒:${historyLabel}]`, at: Date.now(), messageId: voiceRes?.message_id ?? null });
            }
            const follow = String(args.followText ?? '').trim().slice(0, 200);
            let followStatus = '';
            if (follow && (signal.aborted || !current())) followStatus = 'cancelled';
            else if (follow) {
              try {
                const fRes = await ctx.sender.sendTextBatch(ctx.chatKey, [follow], { runId: ctx.session?.leaseId, signal, replyToMessageId: replyId, atUserId: atId });
                followStatus = recordVoiceText(ctx, fRes);
              } catch { followStatus = 'unconfirmed'; }
            }
            if (followStatus && followStatus !== 'sent') {
              countVoiceEvent('followIncomplete');
              traceReceipt('followIncomplete');
              return {
                ...ok({ sent: true, seconds, followStatus, warning: '语音已发出，附言未确认完整发送。不要重发语音，也不要声称附言已完整送达。' }),
                partialFailure: true
              };
            }
            const response = ok({ sent: true, seconds, ...(followStatus ? { followStatus } : {}), note: '语音已发出；不需要再回复这条结果。' });
            if (args.done === true && ctx.session) {
              const finishSummary = safeSlice(String(args.summary ?? '').replace(/\s+/g, ' ').trim() || historyLabel, 300);
              ctx.session.finishReason = finishSummary;
              if (getConfig().memory?.handoffEnabled !== false && !ctx.session.handoffDraft) ctx.session.handoffDraft = { summary: finishSummary };
              response.autoFinished = true;
            }
            return response;
          } catch (error) {
            countVoiceEvent('sendFailed');
            return sendErr(error, {}, '未确认语音送达，不要声称已发送或自动重试。');
          }
        });
      }
    },
  ];
}

export {
  reminderToolDefs
};
