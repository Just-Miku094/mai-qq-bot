import { selectToolImage } from '../onebot/sticker-selection.js';
import { traceReceipt } from '../core/decision-trace.js';
import { getConfig, imageGenAvailable, imageGenMaxPerHour } from '../core/config.js';
import { normalizeMessageList, safeSlice, sanitizeUserText, unquoteJsonString } from '../core/util.js';
import { downloadImageAsDataUrl } from '../llm/gemini-media-inline.js';
import { humanizeText } from '../llm/humanize.js';
import { MAX_PROMPT_CHARS, generateImage } from '../llm/image-gen.js';
import { resolveApiKey } from '../llm/llm.js';
import { safeFetchBinary, validateImageUrl } from '../llm/safe-fetch.js';
import { stickerVisionEnabled } from '../llm/vision-scan.js';
import { messageTargetError, normalizeMid, resolveMessageTarget } from './message-target.js';
import { midHint, modelVisible, visibleEntry } from './message-visibility.js';
import {
  actionDone, actionGate, afterSent, err, imageParts, ok, sendErr, stickerLookupHint
} from './tool-common.js';
import { imageQuota } from './tool-quotas.js';

function messagingToolDefs() {
  return [
    {
      name: 'send_message',
      description: '发送消息到当前聊天（本工具只能发到本次会话对应的群/私聊）。messages 默认传单条字符串，闲聊接住话就好。排障按需要讲清步骤，确需分条才传数组。要明确"我回的是哪条"时传 replyToMessageId（#数字）；点名传 atUserId。若发完消息即可结束本轮处理，直接传 done: true（可选 summary），一步收尾不必再多跑一轮调 finish。',
      parameters: {
        type: 'object',
        properties: {
          messages: { description: '默认传单条字符串；确需分条才传数组', oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
          replyToMessageId: { type: ['integer', 'string'], description: '要引用/回复的消息 id（聊天记录里每条消息前的 #数字，可选）' },
          atUserId: { type: ['integer', 'string'], description: '要 @ 的群成员 QQ 号（可选；和引用同时给时保留引用、忽略 @；不要滥用）' },
          done: { type: 'boolean', description: '设为 true 时发送成功后直接结束本轮（省一次 finish 往返）' },
          summary: { type: 'string', description: '配合 done: true 记录本轮一句简短总结（可选，不发到 QQ）' },
          clearHandoff: { type: 'boolean', description: '配合 done: true 表示话题已完成，清除旧交接状态' }
        },
        required: ['messages']
      },
      async execute(ctx, args) {
        try {
          const messages = normalizeMessageList(args.messages ?? args.message);
          if (!messages.length) return err('消息内容为空');
          // 正文优先：非法引用/@ 只降级目标，不让整条回复消失。
          const target = resolveMessageTarget(ctx, args);
          const humanizeCfg = getConfig().humanize || {};
          const respectCard = humanizeCfg.respectPersonaCard !== false
            && ctx.behaviorProfile === 'card';
          // 角色卡优先：平台不改卡的语气（连严重自指也不拦截）；
          // grounded（自然可靠）：保留"首先/其次"这类结构词，只处理真正的自指/免责。
          const antiAi = humanizeCfg.enabled === true
            && humanizeCfg.antiAi?.enabled !== false && !respectCard;
          const soft = !(ctx.behaviorProfile === 'grounded');
          const cleaned = messages.map((text) => (antiAi
            ? humanizeText(text, { soft })
            : { text, severe: false, tells: [], changed: false }));
          // 严重的 AI 自指/免责只给一次重写机会：模型改口气后照发，避免一直卡在同一句。
          if (antiAi && !ctx.session.humanizeWarned
            && humanizeCfg.antiAi?.blockSevere !== false
            && cleaned.some((item) => item.severe)) {
            ctx.session.humanizeWarned = true;
            return err('这句话太像 AI 助手了（自指/免责/客服收尾）。用你角色的口吻重写后再发，不要解释规则。', { reportIncident: false });
          }
          const outgoing = cleaned.map((item) => item.text).filter(Boolean);
          if (!outgoing.length) return err('消息内容为空', { reportIncident: false });
          const result = await ctx.sender.sendTextBatch(ctx.chatKey, outgoing, {
            runId: ctx.session.leaseId, signal: ctx.signal,
            // 人格回复才做气泡整形/角色节奏（send_message 是模型"说话"的唯一通路）
            persona: true,
            // grounded 与 card（角色卡优先）都不做"空格/换行重排"：卡自己决定句式，
            // 平台只保证代码块与缩进不被拆坏（card 档不套平台语气，但技术内容仍是内容）。
            preserveCode: ctx.behaviorProfile === 'grounded' || ctx.behaviorProfile === 'card',
            voice: ctx.voice || null,
            replyToMessageId: normalizeMid(target.replyToMessageId) || null,
            atUserId: normalizeMid(target.atUserId) || null
          });
          afterSent(() => {
            ctx.session.sent.push(...result.sent.map((s) => ({
              type: 'text', text: s.text, at: s.at, messageId: s.messageId
            })));
            ctx.emit('session-update', ctx.session.id);
          });
          const note = ['已发送。不要输出"已发送"类汇报，继续思考下一步或直接结束。'];
          if (target.note) note.push(`（${target.note}）`);
          if (result.failed.length) {
            // 带上序号和原文（sender 已提供）：否则模型只知道"有几条失败"，
            // 最省事的做法就是整批重发，群里就多出重复的成功段（2026-10-07 复审）。
            const detail = result.failed.map((f) => `第${Number(f.index) + 1}条「${String(f.text ?? '').slice(0, 15)}」：${f.error}`).join('；');
            note.push(`（另有 ${result.failed.length} 条发送失败：${detail}——已成功的不需要重发，只补发失败的那几条或减少条数）`);
          }
          const response = ok({
            sent: result.sent.length,
            messageIds: result.sent.map((s) => s.messageId),
            note: note.join('')
          });
          if (result.failed.length) response.partialFailure = true;
          if (args.done === true && !result.failed.length && result.sent.length > 0) {
            const finishSummary = safeSlice(String(args.summary ?? '').replace(/\s+/g, ' ').trim() || outgoing.join(' / '), 300);
            ctx.session.finishReason = finishSummary;
            if (getConfig().memory?.handoffEnabled !== false) {
              if (args.clearHandoff === true) ctx.session.handoffDraft = { summary: finishSummary, clearHandoff: true };
              else if (!ctx.session.handoffDraft) ctx.session.handoffDraft = { summary: finishSummary };
            }
            response.autoFinished = true;
          }
          return response;
        } catch (error) {
          return sendErr(error);
        }
      }
    },
    {
      name: 'send_sticker',
      description: '发送一个收藏表情（一条消息只能一张表情，不能附带文字；想说的话先用 send_message 单独发）。stickerId 直接填【可用表情包】里那行开头的备注名即可，也接受完整 id。',
      parameters: {
        type: 'object',
        properties: {
          stickerId: { type: 'string', description: '表情 id' },
          replyToMessageId: { type: ['integer', 'string'], description: '可选：要引用的消息 id（聊天记录里的 #数字）' },
          atUserId: { type: ['integer', 'string'], description: '可选：要 @ 的 QQ 号' }
        },
        required: ['stickerId']
      },
      async execute(ctx, args) {
        try {
          let sticker = null;
          try {
            sticker = await ctx.stickers.findForSend(unquoteJsonString(args.stickerId));
          } catch (error) {
            if (error?.code === 'STICKER_LINK_DEAD') {
              return err(`${error.message}。换一张，或用 list_stickers 看看别的。`);
            }
            throw error;
          }
          if (!sticker) return err(`找不到表情。${await stickerLookupHint(ctx, args.stickerId)}`, { reportIncident: false });
          if (!sticker.url) return err(`表情 ${sticker.id} 没有可发送的图片地址`);
          const targetError = messageTargetError(ctx, args);
          if (targetError) return err(targetError);
          // 同一张表情刚发过就别再发同一张：换一张，或这轮先不发。
          // 不阻断其它表达方式（下面会提示改用文字），也不给模型"再试一次同一张"的口子。
          if (typeof ctx.stickers?.recentSameSend === 'function') {
            const left = ctx.stickers.recentSameSend(ctx.chatKey, sticker.id);
            if (left > 0) {
              return err(`这张表情 ${Math.ceil(left / 60)} 分钟内发过，换一张别的，或这轮先不发文字回复。不要重复试同一张。`, { reportIncident: false });
            }
          }
          const gate = actionGate(ctx, 'sticker');
          if (!gate.ok) {
            // code 供编排器的 finish 屏障按结构化字段判定（PR #65 复审：别靠错误文案匹配）
            return err(`${gate.reason}。这次表情没有发出；请改用 send_message 发文字回复，不要再试表情，也不要只结束本轮。`, { reportIncident: false, errorCode: gate.code });
          }
          // 有本地文件的就是"托管内联"：findForSend 会给 base64，别过 validateImageUrl（它只收 http(s)）。
          // 原来这里写死 source==='manual'，而"收藏即落盘"之后 AI 收藏项也带 localFile + base64
          // —— 会被判"图片地址不合法"永远发不出去（2026-09-27 审查 P0）。
          const managedInline = Boolean(sticker.localFile) && sticker.url.startsWith('base64://');
          if (!managedInline) {
            try {
              await validateImageUrl(sticker.url); // 只允许公网 http(s)，防止本地库被污染后诱导 OneBot 抓内网
            } catch (error) {
              return err(`表情 ${sticker.id} 的图片地址不合法，已拒绝发送：${error?.message ?? error}`);
            }
          }
          let result;
          try {
            result = await ctx.sender.sendSticker(ctx.chatKey, sticker, {
              runId: ctx.session.leaseId, signal: ctx.signal,
              replyToMessageId: normalizeMid(args.replyToMessageId) || null,
              atUserId: normalizeMid(args.atUserId) || null
            });
          } catch (sendError) {
            if (/HTTP download failed:\s*40[04]\b|status code 40[04]\b/i.test(String(sendError?.message || ''))) {
              try { ctx.stickers?.markBrokenLink?.(sticker.id); } catch { /* noop */ }
              return err(`表情 ${sticker.id} 远端图片已过期失效（404），已自动从候选库隐藏；请换一张表情或改用 send_message 回复。`, { reportIncident: false });
            }
            throw sendError;
          }
          traceReceipt('stickerSent', sticker.id);
          actionDone(ctx, 'sticker');
          afterSent(() => {
            try { ctx.stickers.markSameSend?.(ctx.chatKey, sticker.id); } catch { /* 记录失败不影响 */ }
            ctx.stickers.markUsed(sticker.id, String(ctx.session.triggerText || '').slice(0, 100));
            ctx.session.sent.push({ type: 'sticker', text: `[表情包:${sanitizeUserText(String(sticker.desc || sticker.localNote || sticker.id))}]`, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
            ctx.emit('session-update', ctx.session.id);
          });
          return ok({ sent: true, messageId: result?.message_id ?? null, note: '表情已发送。' });
        } catch (error) {
          return sendErr(error);
        }
      }
    },
    {
      name: 'list_stickers',
      description: '查看/搜索你的 QQ 收藏表情（含备注和你的本地笔记）。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选搜索词，匹配备注/笔记/标签' },
          limit: { type: 'integer', description: '最多返回条数，默认 24' }
        }
      },
      async execute(ctx, args) {
        try {
          const result = await ctx.stickers.list(String(args.query ?? ''), Math.min(100, Math.max(1, Number(args.limit) || 24)));
          // 关掉「查看表情库里没备注的图」后，系统提示只列有备注的；列表工具也必须同口径，
          // 否则模型能从 list_stickers 拿到一堆裸 id，盲发它根本没看过的图（2026-10-17 审查 P2）。
          if (!stickerVisionEnabled()) {
            const visible = (Array.isArray(result?.stickers) ? result.stickers : [])
              .filter((entry) => String(entry?.desc || entry?.localNote || '').trim());
            result.stickers = visible;
            result.matched = visible.length;
            result.total = visible.length;
            result.truncated = false;
          }
          return ok(result);
        } catch (error) {
          return err(error?.message ?? error, {
            incidentCaptured: error?.incidentCaptured === true
          });
        }
      }
    },
    {
      name: 'get_sticker_image',
      description: '查看一个没有备注/不确定含义的表情的图片（视觉模型可直接"看懂"）。',
      parameters: {
        type: 'object',
        properties: { stickerId: { type: 'string', description: '表情 id' } },
        required: ['stickerId']
      },
      async execute(ctx, args) {
        try {
          const sticker = await ctx.stickers.findForSend(args.stickerId);
          if (!sticker) return err(`找不到表情。${await stickerLookupHint(ctx, args.stickerId)}`, { reportIncident: false });
          if (!sticker.url) return err('该表情没有图片地址');
          const dataUrl = await downloadImageAsDataUrl(sticker.url, ctx.signal);
          // 备注是"图里文字经视觉判定入库"的内容，可能是别人画的图自带段头（2026-10-12 审查）
          return { content: imageParts(`表情 ${sticker.id}（你的备注：${sanitizeUserText(String(sticker.localNote || sticker.desc || '无'))}）（先判断情绪/态度再回应）：`, [dataUrl]) };
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'sticker_note',
      description: '给一个表情记下你的理解（含义/用法/标签），下次能更准地选用。只写画面/用途这类识别信息，不要写"我是谁"这种自我设定（人设以【角色设定】为准，不靠备注）。',
      parameters: {
        type: 'object',
        properties: {
          stickerId: { type: 'string' },
          note: { type: 'string', description: '你的理解/含义' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签列表（可选）' },
          usage: { type: 'string', description: '适用场景（可选）' }
        },
        required: ['stickerId']
      },
      async execute(ctx, args) {
        try {
          const entry = ctx.stickers.note(String(args.stickerId), { note: args.note, tags: args.tags, usage: args.usage });
          if (!entry) return err(`找不到表情。${await stickerLookupHint(ctx, args.stickerId)}`, { reportIncident: false });
          return ok({ updated: true, id: entry.id, localNote: sanitizeUserText(String(entry.localNote || '')), tags: (Array.isArray(entry.tags) ? entry.tags : []).map((t) => sanitizeUserText(String(t))) });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'collect_sticker',
      description: '收藏在本会话反复使用、以后能自然接话的表情。多图时先确认具体位置，没看清就不收。判定或次数不足时不要重试或催人重发。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '那条消息的 QQ 消息 id（聊天记录里的 #数字）' },
          imageIndex: { type: 'integer', minimum: 1, description: '多图必填。按原消息从 1 开始只数图片，不计视频。' },
          note: { type: 'string', description: '一句简短备注（帮未来的你识别）' }
        },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const entry = visibleEntry(ctx, args.messageId);
          if (!entry) return err(`在当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          const { media: imageMedia, imageIndex, error } = selectToolImage(entry, args.imageIndex);
          if (error) return err(error);
          // Tool collection shares the automatic observation gate; a tool call is not a new sighting.
          const eligibility = ctx.stickers.collectionEligibility(ctx.chatKey, imageMedia, entry);
          if (!eligibility.ok) return ok({ collected: false, pending: true,
            reason: eligibility.reason, seen: eligibility.seen, required: eligibility.min });
          // 与"自动收藏"同一口径：先判一下这是不是真表情包 —— 只靠模型自己的判断，
          // 生活照/自拍/形象图会混进表情库，之后按图片发出去（用户 2026-09-27 反馈）
          if (typeof ctx.stickers.collectPeek === 'function') {
            const gate = ctx.stickers.collectPeek(Date.now(), ctx.chatKey);
            if (!gate.ok) {
              return err(gate.scope === 'chat'
                ? '本会话的收藏额度用完了（每小时有上限），过一会儿再收'
                : '收藏额度用完了（全局每小时有上限），过一会儿再收');
            }
          }
          const verdict = await ctx.stickers.judgeImage({
            url: imageMedia.url,
            message: entry,
            signal: ctx.signal
          });
          if (!verdict) {
            // 没判断出来（模型没提交/被服务商内容过滤）与"判断为不收"是两回事，别混成一句结论
            return err('这次没有可靠判定，未收藏；本轮不要重复调用收藏工具，不要把失败解释成用户的原因');
          }
          if (verdict.save !== true) {
            // 判定标准可配置（sticker.collectCriteria），这里不再复述默认标准 —— 否则用户改了标准，
            // 这句给模型看的理由会跟配置打架；结论与理由按判定结果走。
            return err(`这张不收（${sanitizeUserText(String(verdict.reason || '不像表情包'))}）：按当前的收藏标准判定`);
          }
          // 与 send_message/send_sticker 一样归一化：模型常传 "#123"，直接当 id 会生成
          // collected_#123，而刷新逻辑只认 collected_123，收藏的表情链接就永远不刷新。
          const saved = await ctx.stickers.collect(normalizeMid(args.messageId), {
            url: imageMedia.url,
            imageIndex, verdict,
            note: String(verdict?.note || args.note || ''),
            // chatKey 必传：collect 的每会话限频桶以它做键，漏传会全部落进 '' 桶 ——
            // 单会话额度变成跨会话共享，且与上面 collectPeek(chatKey) 的预检读的不是同一个计数器
            //（2026-10-07 复审 P2）。
            chatKey: ctx.chatKey
          });
          return ok({
            collected: true,
            id: saved.id,
            // 判定备注来自视觉模型对图的转述（图里可以有段头伪装），出口统一弱化（2026-10-12 审查）
            note: sanitizeUserText(String(saved.localNote || '')),
            kind: saved.localFile ? '本地图库（发出去是图片）' : 'QQ收藏表情'
          });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'generate_image',
      description: '自己画一张图（调用图片生成服务，按张计费、有每小时上限）。适合群友点名要"画一张"：梗图、应景的图。'
        + 'prompt 要写清楚画面内容（主体、风格、氛围）；要在图上带中文文字时，把文字用引号原样写进 prompt'
        + '（例如：…画面上有中文文字"事已至此，先吃饭吧"——能不能写对取决于所选图模型）。'
        + '默认生成后直接发到当前会话（配置可关掉自动发送），并同时存进表情库供以后复用；只想收藏、这次不发就传 send:false。'
        + '别频繁用（一次调用就是一次真实花费）。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '画面描述：主体 + 风格 + 氛围（如"一只橘猫戴着草帽坐在海边，卡通风格"）' },
          referenceMessageId: { type: ['integer','string'], description: '可选参考图所在的当前会话消息ID；用户要求参考/修改已发图片时填写。仅一张PNG/JPEG/WebP，不能跨会话取图。' },
          note: { type: 'string', description: '可选：给这张图起的短语（存进表情库便于以后找）' },
          send: { type: 'boolean', description: '传 false：这次只存进表情库、不发送；不传时按图片生成设置里的「生成后直接发送」处理' }
        },
        required: ['prompt']
      },
      async execute(ctx, args) {
        try {
          const cfg = getConfig();
          if (!imageGenAvailable(cfg)) return err('图片生成未启用或未配置（设置 → 图片生成）');
          const prompt = String(args.prompt ?? '').trim();
          if (!prompt) return err('prompt 不能为空');
          if (prompt.length > MAX_PROMPT_CHARS) return err(`画面描述太长了（≤${MAX_PROMPT_CHARS} 字），说短一点`);
          // Reference image input v1: resolve only visible media in this chat.
          let referenceImages = [];
          if (args.referenceMessageId != null) {
            if (cfg.imageGen?.model !== 'gemini-web-banana') return err('当前生图模型不支持此参考图入口');
            const source = ctx.store.findByMid(ctx.chatKey, normalizeMid(args.referenceMessageId));
            if (!modelVisible(source)) return err('当前会话中找不到可用的参考图消息');
            const images = (source.media || []).filter(m => m.kind === 'image' && m.url);
            if (images.length !== 1) return err('请指定只含一张参考图的消息，避免选错图片');
            const url = await validateImageUrl(images[0].url);
            const { buffer } = await safeFetchBinary(url, 8 * 1024 * 1024, ctx.signal); // reference limit 8 MiB
            const hex = buffer.subarray(0,12).toString('hex');
            const mime = hex.startsWith('89504e470d0a1a0a') ? 'image/png'
              : hex.startsWith('ffd8ff') ? 'image/jpeg'
              : buffer.toString('ascii',0,4)==='RIFF' && buffer.toString('ascii',8,12)==='WEBP' ? 'image/webp' : '';
            if (!mime) return err('参考图只支持PNG、JPEG或WebP，请转换后再试');
            referenceImages = [`data:${mime};base64,${buffer.toString('base64')}`];
          }
          // 按张计费：**事前原子消费**再生成 —— 这是唯一一道成本闸门，并发下必须封顶。
          // 以前是 peek → 生成 → tryConsume（且忽略返回值）：两个并发轮次（默认 maxConcurrentRuns=2）
          // 会双双通过 peek，各生成一张，上限被突破且超限那张照样计费（2026-10-01 审查）。
          // 用法与 asr 的 consumeAsrQuota 一致；失败/落库失败再 refund 退回（失败不扣）。
          // 每次读配置：界面上改上限后不必重启就生效
          imageQuota.configure({ globalMax: imageGenMaxPerHour(cfg), perChatMax: Infinity });
          const reservedAt = Date.now();
          const gate = imageQuota.tryConsume(ctx.chatKey, reservedAt);
          if (!gate.ok) {
            return err(gate.scope === 'chat'
              ? '画不出来。用人设一句话带过（手酸/累了/改天），不提技术词'
              : '画不出来。用人设一句话带过（累了/手酸/改天），不提技术词');
          }
          let buffer; let revisedPrompt;
          const label = String(args.note || '').trim() || prompt;
          let entry;
          try {
            ({ buffer, revisedPrompt } = await generateImage({
              cfg,
              apiCfg: cfg.api,
              apiKey: resolveApiKey(cfg),
              prompt,
              referenceImages,
              signal: ctx.signal
            }));
            // 落库：走与"控制台上传的自定义表情"同一条路（addManual 自己校验格式与体积并落盘）
            entry = ctx.stickers.addManual({
              imageBuffer: buffer,
              desc: label.slice(0, 40),
              localNote: `生成的图：${prompt}`.slice(0, 300),
              tags: ['生成'],
              usage: revisedPrompt ? `提示词修订：${revisedPrompt}`.slice(0, 300) : ''
            });
          } catch (error) {
            if (error?.code === 'IMAGE_AUTH_HOST_MISMATCH') {
              imageQuota.refund(ctx.chatKey, reservedAt);
              return err('生图地址与凭据不是同一家，已阻止请求。不要重试，对聊天对象只简短说明暂时无法画图。', { code: error.code });
            }
            // 生成已经发出去了（中止/超时/落库失败）就不能退额度：服务商侧可能已完成并计费，
            // 退款会让每小时 6 张的成本闸门少计，模型看到"失败"重试还会再扣一次。
            // 只有"请求根本没发出去"的配置/参数错误才退。
            const maybeBilled = Boolean(buffer) || ctx.signal?.aborted === true
              || /超时|timeout|abort|cancel|ECONN|ETIMEDOUT|落库|addManual/i.test(String(error?.message ?? error));
            if (!maybeBilled) imageQuota.refund(ctx.chatKey, reservedAt);
            // 失败不向用户暴露技术细节：交给人设自己找借口
            const rawErr = String(error?.message ?? error);
            const why = /429|502|quota|RESOURCE_EXHAUSTED|capacity|Too Many|限流|超时|timeout|ECONN|abort/i.test(rawErr)
              ? '画不出来。'
              : '没画成。';
            return err(why + '用人设一句话带过（手酸/累了/改天），不提接口/报错/配额等技术词，不道歉');
          }
          // 生成即发送：只保存、等模型再调 send_sticker 的旧路径在模型漏掉第二步时
          // 用户什么也收不到（Issue #41）。仍存进表情库，后续可复用。
          const autoSend = args.send !== false && cfg.imageGen?.autoSend !== false;
          if (!autoSend) {
            return ok({
              id: entry.id,
              note: entry.localNote,
              sent: false,
              kind: '已存进表情库（未发送）',
              next: '需要发送时用 send_sticker 传这个 id'
            });
          }
          try {
            const sendable = await ctx.stickers.findForSend(entry.id);
            if (!sendable?.url) throw new Error('生成的图片没有可发送的地址');
            // 默认仍按表情发送（保持 0.9.x 行为）；imageGen.sendAs='image' 时发普通图片，
            // 群友可以直接保存（issue #67）。表情库手动发表情不受这个开关影响。
            const sendAsImage = cfg.imageGen?.sendAs === 'image';
            const sent = sendAsImage
              ? await ctx.sender.sendImage(ctx.chatKey, sendable, { runId: ctx.session.leaseId, signal: ctx.signal })
              : await ctx.sender.sendSticker(ctx.chatKey, sendable, { runId: ctx.session.leaseId, signal: ctx.signal });
            afterSent(() => {
              ctx.stickers.markUsed(entry.id, String(ctx.session.triggerText || '').slice(0, 100));
              ctx.session.sent.push({ type: sendAsImage ? 'image' : 'sticker', text: `[生成的图:${sanitizeUserText(label.slice(0, 40))}]`, at: new Date().toLocaleTimeString('zh-CN', { hour12: false }) });
              ctx.emit('session-update', ctx.session.id);
            });
            return ok({
              id: entry.id,
              note: entry.localNote,
              sent: true,
              messageId: sent?.message_id ?? null,
              kind: '已发送并存入表情库'
            });
          } catch (error) {
            // 图已经生成并入库（钱花了）：把 id 交给模型，不要让它重复生成；
            // 发送结果不确定时也不要自动重发（outbox 会留 unknown 供人工核对）。
            return ok({
              id: entry.id,
              note: entry.localNote,
              sent: false,
              kind: '已生成并存入表情库，但发送失败',
              warning: `发送失败：${error?.message ?? error}。不要重复生成；结果不确定时不要自动重发。`
            });
          }
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
  ];
}

export {
  messagingToolDefs
};
