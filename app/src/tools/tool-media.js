import { filterBlockedHistory } from '../core/blocklist.js';
import { getConfig } from '../core/config.js';
import { displayNameOf } from '../core/display-name.js';
import { sanitizeUserText, textWithQuote } from '../core/util.js';
import {
  downloadImageWithMeta, downloadVideoWithMeta, formatVideoMetaHint
} from '../llm/gemini-media-inline.js';
import { readVisualUrl } from '../llm/message-visuals.js';
import { VIDEO_EVIDENCE_NOTE } from '../llm/video-reply.js';
import { visionEnabled } from '../llm/vision-scan.js';
import { transcribeMessageAudio } from './audio-transcribe.js';
import { midHint, modelVisible, visibleEntry } from './message-visibility.js';
import {
  currentMessageImageUrls, err, getMessageImagesDescription, imageParts, ok, sanitizeDeep
} from './tool-common.js';

function mediaToolDefs() {
  return [
    {
      name: 'get_message_detail',
      description: '按 QQ 消息 id 查看单条消息详情（完整文本、发送者、时间）。id 用聊天记录里每条消息前的 #数字，不要自己编。',
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: 'QQ 消息 id（聊天记录里的 #数字，可能为负数）' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        const entry = ctx.store.findByMid(ctx.chatKey, args.messageId);
        // game-secret 的行当作"不存在"：不确认它的存在，也不回正文（2026-09-29 审查 P1）。
        // 屏蔽名单是"历史也不能再进工具结果"：按 mid 直读同样要过滤（2026-11-02 全项目审查 P2）。
        if (!modelVisible(entry) || !filterBlockedHistory([entry], ctx.chatKey).length) {
          return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
        }
        return ok({
          messageId: entry.mid,
          time: new Date(entry.ts).toLocaleString('zh-CN', { hour12: false }),
          sender: entry.self ? '我' : displayNameOf(entry.senderId, entry.senderName),
          senderId: entry.senderId,
          // 正文与【过去状态】同形（缺引用块就补）；reply 是结构化原字段（供取 id/发送者用），
          // 但 sender/text 是别人可控文本：与其他出口同口径过段头弱化（2026-10-12 审查）
          text: textWithQuote(entry),
          reply: entry.reply ? sanitizeDeep(entry.reply) : entry.reply
        });
      }
    },
    {
      name: 'get_message_images',
      description: getMessageImagesDescription(),
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: 'QQ 消息 id（聊天记录里的 #数字，可能为负数）' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const entry = visibleEntry(ctx, args.messageId);
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          if (!visionEnabled() || getConfig().messageTypes?.images === false) {
            return err('当前未开启图片查看。', { reportIncident: false });
          }
          const viewables = await currentMessageImageUrls(ctx, entry);
          if (!viewables.length) return ok(`消息 ${args.messageId} 没有可查看的图片，本次未看到画面，请勿推测内容`);
          // 「消息类型」页可以关掉视频画面（省一次抽帧 + 一次视觉调用）：关了就跳过视频帧条，
          // 不下载也不进模型；图片/表情照常。视频的声音仍在 get_message_audio 那条路上。
          const videoFrames = getConfig().messageTypes?.videoFrames !== false;
          const dataUrls = [];
          const loadedImages = [];
          const failed = [];
          let videoCount = 0;
          let lastVideoMeta = null;
          let gifCount = 0;
          let skippedVideo = 0;
          for (const [index, item] of viewables.entries()) {
            ctx.signal?.throwIfAborted();
            if (item.kind === 'video' && !videoFrames) { skippedVideo += 1; continue; }
            try {
              if (item.kind === 'video') {
                const vid = await readVisualUrl(ctx, item, ctx.signal, url => downloadVideoWithMeta(url, ctx.signal));
                dataUrls.push(vid.dataUrl);
                lastVideoMeta = vid.meta;
                videoCount += 1;
              } else {
                const img = await readVisualUrl(ctx, item, ctx.signal, url => downloadImageWithMeta(url, ctx.signal));
                dataUrls.push(img.dataUrl);
                loadedImages.push({ ...item.source, isGif: img.isGif });
                if (img.isGif) gifCount += 1;
              }
            } catch {
              ctx.signal?.throwIfAborted();
              failed.push(`第${index + 1}项${item.kind === 'video' ? '视频' : '图片'}`);
            }
          }
          ctx.signal?.throwIfAborted();
          if (!dataUrls.length) {
            // 全部被"关掉视频画面"挡下：这不是错误，说清为什么看不到（别再让它换 id 重试）；
            // 但如果本来有图片且下载失败，也要一并说出来 —— 否则模型会以为这条消息里只有视频。
            if (skippedVideo) {
              const failedText = failed.length ? `；另有 ${failed.length} 张图片获取失败` : '';
              return ok(`视频画面查看在设置里关着（消息类型 → 视频画面）：这条消息有 ${skippedVideo} 条视频没看${failedText}。要听里面的声音用 get_message_audio。`);
            }
            return err(`图片获取失败，本次未看到画面，不要猜测内容：${failed.join('；')}`);
          }
          // 有图看着、但视频被设置挡下时也要说清（否则模型以为这条消息只有这些图）
          const note = [
            viewables.length === 4 ? '本次最多查看前 4 项，其他内容未核实' : '',
            failed.length ? `${failed.join('、')}获取失败，不要推测缺失内容` : '',
            skippedVideo ? `${skippedVideo} 条视频未看（消息类型页关着视频画面）` : ''
          ].filter(Boolean).join('；');
          const noteText = note ? `（${note}）` : '';
          // 这张图它之前收藏时已经理解过（库里有备注）→ 直接给出当时的理解，别让它重新描述画面
          const known = [];
          for (const m of dataUrls.length === 1 ? loadedImages : []) {
            try {
              // 消息里的文件名是 "<MD5>.jpg"，库里存的是纯 MD5 → 去后缀、大写再比一次；最后退到 URL
              const file = String(m.file || '').trim();
              const bare = file.replace(/\.[a-z0-9]+$/i, '').toUpperCase();
              const hit = (file ? await ctx.stickers.find(file) : null)
                || (bare ? await ctx.stickers.find(bare) : null)
                || (m.url ? await ctx.stickers.find(String(m.url)) : null);
              // 备注/描述来自"图里文字经视觉判定入库"的内容，出口统一弱化（2026-10-12 审查）
              const label = hit ? sanitizeUserText(String(hit.localNote || hit.desc || '').trim()) : '';
              if (label && !known.includes(label)) known.push(label);
            } catch { /* 查库失败不影响看图 */ }
          }
          const knownHint = known.length
            ? `（这张你之前看过并记过情绪备注：「${known.join('」「')}」——只体会情绪自然接话，严禁照念备注或复述画面）`
            : '';
          const allStickers = loadedImages.every(
            (m) => m.isGif || m.isSticker === true || /表情/.test(String(m.summary || ''))
          );
          const entryText = String(entry.text || '').trim();
          const entryLooksLikeSticker = allStickers || (loadedImages.length === 1 && !failed.length && (entryText === '[表情包]' || entryText === '[动画表情]'));
          let lead;
          let kindHint;
          if (videoCount > 0) {
            lead = `消息 ${args.messageId} 的图片内容${noteText}${knownHint}`;
            kindHint = `其中 ${videoCount} 条是视频：${formatVideoMetaHint(lastVideoMeta)}${VIDEO_EVIDENCE_NOTE}`;
          } else if (entryLooksLikeSticker) {
            lead = `消息 ${args.messageId} 的表情包/动画表情${noteText}${knownHint}`;
            kindHint = gifCount > 0
              ? '动图已按时间抽 4 帧成 2×2（左上→右上→左下→右下，黑格是填充）便于你感受动作情绪。注意：这是对方发来表达当下情绪的动画表情/表情包，不是让你当看图解说员，更不需要为了证明“我看懂了图”而去描述画面！请直接接住背后的情绪或顺着当前话题自然接话（或回发一张贴切表情包）；严禁复述画里的角色、动物、动作、姿势、画风、文字或帧变化，也不要专门引用纯表情包消息去评图。'
              : '注意：这是对方发来表达当下情绪的表情包，不是让你当看图解说员，更不需要为了证明“我看懂了图”而去描述画面！请直接接住背后的情绪或顺着当前话题自然接话（或回发一张贴切表情包）；严禁复述画里的角色、动物、动作、姿势、画风或文字，也不要专门引用纯表情包消息去评图。';
          } else {
            lead = `消息 ${args.messageId} 的图片内容${noteText}${knownHint}`;
            kindHint = '若这是用来表态的梗图/表情包，只体会情绪自然接话，严禁解说画面、复述角色动作或为了证明“我看懂了图”而专门引用评图；若对方是分享日常照片/作品/截图或正经求助看图，像朋友一样自然回应他想分享的重点或准确解答，不要逐项报菜名式解说画面。';
          }
          return { content: imageParts(`${lead}（${kindHint}）：`, dataUrls) };
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
    {
      name: 'get_message_audio',
      description: '把某条消息里的语音/音频/视频转成文字（语音识别，支持 QQ 语音、音频文件、视频里的音轨）。消息文本出现 [语音] / [视频] / [文件…m4a|mp3|wav|mp4] 时可用。id 用聊天记录里每条消息前的 #数字。转写完直接基于文字回应即可。',
      parameters: {
        type: 'object',
        properties: { messageId: { type: ['integer', 'string'], description: 'QQ 消息 id（聊天记录里的 #数字，可能为负数）' } },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          const entry = visibleEntry(ctx, args.messageId);
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          const result = await transcribeMessageAudio(ctx, entry);
          if (!result.ok) return err(result.error);
          const audioNote = result.caveat
            ? `以上是自动识别的结果${result.caveat}`
            : '以上是这段音频的完整转写。直接基于内容回应，不要复述"我转写了"。';
          const videoTrack = Array.isArray(entry.media) && entry.media.some(item => item?.kind === 'video');
          return ok({
            transcript: sanitizeUserText(result.text),
            note: videoTrack ? audioNote + ' ' + VIDEO_EVIDENCE_NOTE : audioNote
          });
        } catch (error) {
          return err(error?.message ?? error);
        }
      }
    },
  ];
}

export {
  mediaToolDefs
};
