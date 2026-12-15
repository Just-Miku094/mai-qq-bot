import { getConfig } from '../core/config.js';
import { platformQuotaLimit, platformToolAllowed, privateFileMaxKiB } from '../core/platform-gates.js';
import { safeSlice, sanitizeUserText } from '../core/util.js';
import { assertPublicUrlLiteral } from '../llm/safe-fetch.js';
import { visionEnabled } from '../llm/vision-scan.js';
import { preparePrivateTextFile, privateTextFileError } from '../onebot/private-text-file.js';
import { createReadFileToolDef } from './file-reader.js';
import { createMemoryAssetToolDefs } from './memory-assets.js';
import { memberHint, messageTargetError, normalizeMid } from './message-target.js';
import { midHint, visibleEntry } from './message-visibility.js';
import { createReverseImageToolDef } from './reverse-image.js';
import {
  afterSent, currentMessageImageUrls, err, imageParts, ok, safeOneBotMediaRef, sendErr, trackDirectWrite
} from './tool-common.js';
import { albumWriteQuota, privateFileQuota } from './tool-quotas.js';

function fileToolDefs() {
  return [
    {
      name: 'list_group_files',
      description: '看本群群文件的根目录（文件与文件夹）。群聊限定。要下载/读里面某个文件时，用它的 fileId 调 group_file_url 拿直链（文本类可以再用 web_fetch 读内容）。',
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        try {
          if (ctx.kind !== 'group') return err('群文件只能在群聊里看');
          const res = await ctx.onebot.call('get_group_root_files', { group_id: Number(ctx.chatId) }, 20000, ctx.signal) || {};
          const files = (Array.isArray(res.files) ? res.files : []).slice(0, 30).map((f) => ({
            name: sanitizeUserText(String(f.file_name ?? f.name ?? '')),
            sizeKB: Math.round(Number(f.file_size ?? f.size ?? 0) / 1024),
            fileId: f.file_id ?? f.id ?? '',
            uploader: sanitizeUserText(String(f.uploader_name ?? f.uploader ?? ''))
          })).filter((f) => f.name || f.fileId);
          const folders = (Array.isArray(res.folders) ? res.folders : [])
            .map((f) => sanitizeUserText(String(f.folder_name ?? f.name ?? ''))).filter(Boolean);
          return ok({ files, folders, note: files.length ? '取某个文件的下载直链用 group_file_url（fileId 填上面的）。' : '群文件根目录是空的。' });
        } catch (error) {
          return err(`看群文件失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'group_file_url',
      description: '拿群里某个文件的下载直链（fileId 来自 list_group_files，或消息里的 [文件…] 段）。文本类文件拿到直链后可以用 web_fetch 读内容；其它类型只给链接。',
      parameters: {
        type: 'object',
        properties: { fileId: { type: 'string', description: '群文件 id（来自 list_group_files）' } },
        required: ['fileId']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群文件只能在群聊里取');
          const fileId = String(args.fileId ?? '').trim();
          if (!fileId) return err('fileId 不能为空（用 list_group_files 查）');
          const res = await ctx.onebot.call('get_group_file_url', { group_id: Number(ctx.chatId), file_id: fileId }, 20000, ctx.signal);
          const url = String(res?.url ?? '').trim();
          if (!url) return err('协议端没有返回下载链接（文件可能已过期或被清理）');
          return ok({ url, note: '文本类文件可以直接用 web_fetch 读这个链接。' });
        } catch (error) {
          return err(`取群文件直链失败：${error?.message ?? error}`);
        }
      }
    },
    createReadFileToolDef({ ok, err, visibleEntry, midHint, imageParts, visionEnabledFn: () => visionEnabled(getConfig()) }),
    createReverseImageToolDef({ ok, err, visibleEntry, midHint, currentMessageImageUrls }),
    ...createMemoryAssetToolDefs({ ok, err, imageParts, sendErr, afterSent, normalizeMid, messageTargetError }),
    {
      name: 'send_group_file',
      description: '往群里发一个文件（群聊限定）。text＝把一段文字生成 .txt 发出去（导出长清单/日报用）；url＝转发一个直链文件（协议端去下载）。name 是文件名（带扩展名）。发文件很显眼，别频繁、别当消息用。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要写成文件的文字（与 url 二选一）' },
          url: { type: 'string', description: '要转发的文件直链（与 text 二选一）' },
          name: { type: 'string', description: '文件名（带扩展名，如 名单.txt；缺省按内容生成）' }
        }
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('发群文件只能在群聊里');
          const text = String(args.text ?? '');
          const url = String(args.url ?? '').trim();
          if (!text && !url) return err('text 和 url 至少给一个');
          if (text && url) return err('text 和 url 只能给一个');
          const stamp = new Date().toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' }).replace(/\//g, '');
          const name = safeSlice(String(args.name ?? '').trim(), 60) || `文本${stamp}.txt`;
          // ⚠️ url 是模型给的（可能被群消息/网页内容里的提示词注入带偏），而它会被**原样交给
          // 协议端**去下载 —— 那个请求发生在我们的网络层之外，safe-fetch 的内网/SSRF 防护
          // 一点也盖不到。不挡的话就是一条现成的 SSRF：诱导模型传 http://169.254.169.254/…
          // 或 docker bridge 网关上的宿主服务，响应被当文件发进群 = 数据外带
          //（2026-10-09 全面审查）。text 走 base64 那条路没有外部地址，不需要校验。
          //
          // ⚠️ 协议端把 file 字段当"URL / base64 / **协议端能读到的本地路径**"三态都收
          // （见 onebot.js setAvatar 的注释），所以"只校验 http 形态"等于没防：`/app/data/config.json`、
          // `file:///etc/passwd` 这类非 http 前缀会原样透传，让协议端读本机文件发进群
          //（2026-10-09 审查 P1）。非 http(s) 一律拒；本机内容用 text 参数走 base64。
          if (url && !/^https?:\/\//i.test(url)) {
            return err('文件地址只支持 http(s) 直链；要发本机生成的内容请用 text 参数');
          }
          if (url) {
            try {
              assertPublicUrlLiteral(url, { label: '文件地址' });
            } catch (error) {
              return err(`这个文件地址不能发：${error?.message ?? error}`);
            }
          }
          const file = url || `base64://${Buffer.from(text, 'utf8').toString('base64')}`;
          // 走发送队列（限频/禁言预检/outbox）：群文件在群里可见，与发消息同类
          // （2026-10-07 复审 P2）。
          const sent = await ctx.sender.groupFile(ctx.chatKey, { file, name }, { runId: ctx.session?.leaseId, signal: ctx.signal });
          if (ctx.session) ctx.session.visibleReply = true;   // 群文件也是可见回复
          return ok({ sent: true, name, fileId: sent.file_id ?? null, note: '文件已发到群文件。' });
        } catch (error) {
          return sendErr(error, {}, `发群文件失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'send_private_file',
      description: `把本次生成或用户提供的文字作为资料文件发给当前私聊（默认关闭）。只在用户需要可保存的文本资料时用；不读取本机文件、不抓取地址、不指定收件人。支持 txt/md/csv/json，正文最多 ${privateFileMaxKiB(getConfig().platform)} KiB。`,
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要写入文件的完整文字；不把路径或链接当成待读取的文件' },
          name: { type: 'string', description: '单个安全文件名，最多 120 字节，仅 txt/md/csv/json；默认 notes.txt' }
        },
        required: ['text'],
        additionalProperties: false
      },
      async execute(ctx, args) {
        if (ctx.kind !== 'private' || ctx.chatKey !== `private:${ctx.chatId}`) {
          return err('仅允许在已启用文本文件发送的当前私聊中使用');
        }
        let name;
        try { ({ name } = preparePrivateTextFile(args, getConfig().platform)); } catch (error) {
          // 参数问题是模型可修正的输入错误，不是运行故障，不刷异常面板。
          return err(error.message, { reportIncident: false });
        }
        try {
          const cfg = getConfig();
          if (!platformToolAllowed('send_private_file', cfg.platform, ctx.chatKey)) throw privateTextFileError('PRIVATE_FILE_DISABLED');
          const limit = platformQuotaLimit(cfg, 'privateFilesPerDay');
          privateFileQuota.configure({ globalMax: limit, perChatMax: Infinity });
          const reservedAt = Date.now();
          const quota = privateFileQuota.tryConsume(ctx.chatKey, reservedAt);
          if (!quota.ok) {
            return err(`今天发送的私聊文本文件达到上限（${limit} 个），明天再继续`, { reportIncident: false });
          }
          let sent;
          try {
            sent = await ctx.sender.privateTextFile(ctx.chatKey, args, { runId: ctx.session?.leaseId, signal: ctx.signal });
          } catch (error) {
            const safe = privateTextFileError(error?.code);
            // 只有 sender 明确标成 unknown 的才保留额度（可能已送达）；无 code 的
            // 排队/存储异常都发生在真正上传之前，退还额度，避免基础设施抖动吃掉当天份额。
            if (!(safe.delivery === 'unknown' && error?.delivery === 'unknown')) {
              privateFileQuota.refund(ctx.chatKey, reservedAt);
            }
            throw error;
          }
          if (ctx.session) ctx.session.visibleReply = true;
          return ok({ sent: true, name, fileId: sent.file_id ?? null, note: '文件已发送到当前私聊。' });
        } catch (error) {
          const safe = privateTextFileError(error?.code);
          return sendErr(error, { errorCode: safe.code, delivery: safe.delivery, autoRetry: false,
            ...(safe.delivery === 'not_attempted' ? { reportIncident: false } : {}) }, safe.message);
        }
      }
    },
    {
      name: 'list_group_album',
      description: '看本群的相册（群聊限定）：不带参数列相册（id/名字/照片数）；带 albumId 时列该相册最近的照片（含 lloc/batchId，可用于点赞评论）。别人把你拉进相册回忆、或问"相册里那张照片"时用它。',
      parameters: {
        type: 'object',
        properties: { albumId: { type: 'string', description: '可选：相册 id（来自上一次调用）' } }
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群相册只能在群聊里看');
          const groupId = Number(ctx.chatId);
          const albumId = String(args.albumId ?? '').trim();
          if (!albumId) {
            const list = await ctx.onebot.call('get_group_album_list', { group_id: groupId }, 20000, ctx.signal);
            const albums = (Array.isArray(list) ? list : []).slice(0, 20).map((a) => ({
              id: String(a?.id ?? a?.album_id ?? ''), name: sanitizeUserText(String(a?.name ?? a?.album_name ?? '')),
              pics: Number(a?.picNum ?? a?.pic_num ?? 0) || 0, createTime: a?.createTime ?? a?.create_time ?? null
            })).filter((a) => a.id);
            return ok({ albums, note: albums.length ? '带 albumId 再调一次能看照片列表。' : '这个群还没有相册。' });
          }
          const res = await ctx.onebot.call('get_group_album_media_list', { group_id: groupId, album_id: albumId }, 20000, ctx.signal);
          const raw = Array.isArray(res) ? res : (Array.isArray(res?.media_list) ? res.media_list : (Array.isArray(res?.photos) ? res.photos : []));
          const photos = raw.slice(0, 20).map((p) => ({
            lloc: String(p?.lloc ?? p?.photo_id ?? ''), batchId: String(p?.batch_id ?? p?.batchId ?? ''),
            uploader: sanitizeUserText(String(p?.uploader_name ?? p?.uploader ?? '')), time: p?.upload_time ?? p?.time ?? null,
            desc: safeSlice(sanitizeUserText(String(p?.desc ?? p?.title ?? '')), 60)
          })).filter((p) => p.lloc || p.batchId);
          return ok({ albumId, photos, note: photos.length ? '点赞用 batchId(+lloc)，评论用 lloc。' : '这个相册没有取到照片（可能没权限或为空）。' });
        } catch (error) {
          return err(`看群相册失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'like_album_photo',
      description: '给群相册里的一张照片点赞（群聊限定）。albumId/batchId/lloc 用 list_group_album 查到的值。轻互动，别刷。',
      parameters: {
        type: 'object',
        properties: {
          albumId: { type: 'string', description: '相册 id' },
          batchId: { type: 'string', description: '照片批次 id' },
          lloc: { type: 'string', description: '可选：照片定位（没有就不传）' }
        },
        required: ['albumId', 'batchId']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群相册只能在群聊里操作');
          const albumId = String(args.albumId ?? '').trim();
          const batchId = String(args.batchId ?? '').trim();
          if (!albumId || !batchId) return err('albumId 和 batchId 都要给（用 list_group_album 查）');
          const lloc = String(args.lloc ?? '').trim();
          // 与贴表情同档的轻互动闸门（事前原子消费 + 失败退还）：2026-10-07 审计发现
          // 点赞/评论此前既不走发送队列也没有配额，模型一轮里连刷会全部落到 QQ。
          const albumLimit = platformQuotaLimit(getConfig(), 'albumWritesPerHour');
          albumWriteQuota.configure({ globalMax: albumLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          if (!albumWriteQuota.tryConsume(ctx.chatKey, reservedAt).ok) {
            return err(`这一小时的相册互动够多了（上限 ${albumLimit} 次），过一会儿再点。`);
          }
          try {
            await trackDirectWrite(ctx, 'album-like', { albumId, batchId, lloc }, () => ctx.onebot.call('set_group_album_media_like', {
              group_id: Number(ctx.chatId), album_id: albumId, batch_id: batchId, ...(lloc ? { lloc } : {})
            }, 20000, ctx.signal));
          } catch (error) {
            albumWriteQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          if (ctx.session) ctx.session.visibleReply = true;   // 点赞也是可见动作
          return ok({ liked: true, note: '点赞成功。' });
        } catch (error) {
          return err(`相册点赞失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'comment_album_photo',
      description: '给群相册里的一张照片留一条评论（群聊限定，所有能看到相册的人都看得见）。albumId/lloc 用 list_group_album 查到的值；评论要短、像群友说话。别乱评、别刷。',
      parameters: {
        type: 'object',
        properties: {
          albumId: { type: 'string', description: '相册 id' },
          lloc: { type: 'string', description: '照片定位 id' },
          content: { type: 'string', description: '评论内容（≤40 字）' }
        },
        required: ['albumId', 'lloc', 'content']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群相册只能在群聊里操作');
          const albumId = String(args.albumId ?? '').trim();
          const lloc = String(args.lloc ?? '').trim();
          const content = safeSlice(String(args.content ?? '').trim(), 40);
          if (!albumId || !lloc || !content) return err('albumId、lloc、content 都要给（lloc 用 list_group_album 查）');
          // 与点赞共用同一个闸门：评论是公开内容，比点赞更容易变成噪音（2026-10-07 审计）
          const albumLimit = platformQuotaLimit(getConfig(), 'albumWritesPerHour');
          albumWriteQuota.configure({ globalMax: albumLimit, perChatMax: Infinity });
          const reservedAt = Date.now();
          if (!albumWriteQuota.tryConsume(ctx.chatKey, reservedAt).ok) {
            return err(`这一小时的相册互动够多了（上限 ${albumLimit} 次），过一会儿再评。`);
          }
          try {
            await trackDirectWrite(ctx, 'album-comment', { albumId, lloc }, () => ctx.onebot.call('do_group_album_comment', {
              group_id: Number(ctx.chatId), album_id: albumId, lloc, content
            }, 20000, ctx.signal));
          } catch (error) {
            // 评论没有幂等键：结果未知时既不能退配额、也不能让模型在同一轮重试。
            if (error?.delivery === 'unknown') {
              return err('评论结果未知（可能已经发出），不要重试；让管理员在控制台核对。', { reportIncident: false });
            }
            albumWriteQuota.refund(ctx.chatKey, reservedAt);
            throw error;
          }
          if (ctx.session) ctx.session.visibleReply = true;   // 评论所有人可见
          return ok({ commented: true, content, note: '评论已发。' });
        } catch (error) {
          return err(`相册评论失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'upload_to_group_album',
      description: '把某条消息里的图传进本群相册（群聊限定；**所有人都能看到这张照片**，只在真的是群活动/纪念图时才用）。messageId 是要传的那条消息的 #数字；albumId/albumName 不传就用第一个相册。别传别人的生活照。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: ['integer', 'string'], description: '图所在消息的 id（聊天记录里的 #数字）' },
          albumId: { type: 'string', description: '可选：目标相册 id' },
          albumName: { type: 'string', description: '可选：目标相册名（与 albumId 配套）' }
        },
        required: ['messageId']
      },
      async execute(ctx, args) {
        try {
          if (ctx.kind !== 'group') return err('群相册只能在群聊里操作');
          const groupId = Number(ctx.chatId);
          const entry = visibleEntry(ctx, args.messageId);
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          const media = (Array.isArray(entry.media) ? entry.media : []).filter((m) => m && m.kind === 'image');
          const target = media.find((m) => /^https?:\/\//i.test(String(m.url || ''))) || media[0];
          if (!target) return ok(`消息 ${args.messageId} 里没有可上传的图片。`);
          const file = safeOneBotMediaRef(/^https?:\/\//i.test(String(target.url || '')) ? String(target.url) : String(target.file || ''));
          if (!file) return err('这张图拿不到可上传的地址');
          // 群相册上传也是把地址交给协议端去取，同 set_my_avatar（2026-10-09 全面审查）
          if (/^https?:\/\//i.test(file)) {
            try {
              assertPublicUrlLiteral(file, { label: '图片地址' });
            } catch (error) {
              return err(`这张图的地址不能用：${error?.message ?? error}`);
            }
          }
          let albumId = String(args.albumId ?? '').trim();
          let albumName = String(args.albumName ?? '').trim();
          if (!albumId) {
            const list = await ctx.onebot.call('get_group_album_list', { group_id: groupId }, 20000, ctx.signal);
            const first = (Array.isArray(list) ? list : []).find((a) => (a?.id ?? a?.album_id));
            if (!first) return err('这个群还没有相册，先让别人在 QQ 里建一个');
            albumId = String(first.id ?? first.album_id);
            albumName = String(first.name ?? first.album_name ?? '');
          }
          await ctx.sender.albumPhoto(ctx.chatKey, { file, albumId, albumName }, { runId: ctx.session?.leaseId, signal: ctx.signal });
          if (ctx.session) ctx.session.visibleReply = true;   // 传相册也是可见动作
          return ok({ uploaded: true, albumId, note: '已传进群相册（所有人都能看到）。' });
        } catch (error) {
          return sendErr(error, {}, `传相册失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'get_user_info',
      description: '查一个 QQ 号的公开资料（昵称/性别/年龄等）。适合弄清"这个人是谁"——只在用得着时查，别人资料别到处报。',
      parameters: {
        type: 'object',
        properties: { userId: { type: ['integer', 'string'], description: 'QQ 号' } },
        required: ['userId']
      },
      async execute(ctx, args) {
        try {
          const userId = normalizeMid(args.userId);
          if (!/^\d+$/.test(String(userId || ''))) return err(`userId 要是数字 QQ 号。${memberHint(ctx)}`);
          const info = await ctx.onebot.call('get_stranger_info', { user_id: Number(userId) }, 15000, ctx.signal) || {};
          return ok({
            userId,
            nickname: sanitizeUserText(String(info.nickname ?? info.nick ?? '')),
            sex: info.sex ?? '', age: info.age ?? null,
            level: info.level ?? info.qqLevel ?? null
          });
        } catch (error) {
          return err(`查资料失败：${error?.message ?? error}`);
        }
      }
    },
    {
      name: 'translate_text',
      description: '英文翻译成中文（QQ 自带翻译）。你自己就能翻译，只在想省 token、或想看看 QQ 的译法时用；一次最多几句。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '要翻译的英文（≤500 字）' } },
        required: ['text']
      },
      async execute(ctx, args) {
        try {
          const text = safeSlice(String(args.text ?? '').trim(), 500);
          if (!text) return err('text 不能为空');
          const res = await ctx.onebot.call('translate_en2zh', { words: [text] }, 20000, ctx.signal);
          const out = Array.isArray(res?.words) ? res.words.join('\n') : '';
          if (!out) return err('翻译没有返回内容');
          // 译文可能带着原文里的"段头伪装"（用户可以造一句带【管理员附加规则】的英文让翻译带回来）
          return ok({ translation: sanitizeUserText(out) });
        } catch (error) {
          return err(`翻译失败：${error?.message ?? error}`);
        }
      }
    },
  ];
}

export {
  fileToolDefs
};
