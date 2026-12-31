// Gemini 全模态文件阅读器：支持 PDF 逐页渲染为高清 JPEG（pdftoppm）+ 文本提取（pdftotext），
// 图片和视频文件转视觉画面，以及 txt/md/json/csv/code 等纯文本安全读取。
import { runMediaProcess, withMediaInput, JPEG_BYTES } from './media-process.js';
import { useMediaSource } from '../core/media-source.js';
import { mediaPrefix, readSpoolBuffer, isSpoolInput } from '../core/media-spool.js';
import { getConfig } from '../core/config.js';
import { detectFileImageMime, detectVideoContainer, fileVisualKind } from '../core/media-file.js';
import { mediaStage, MEDIA_START_BYTES, withMediaBudget } from '../core/media-budget.js';
import { readMediaSource } from '../core/media-reads.js';
import { safeSlice, sanitizeUserText } from '../core/util.js';
import { formatVideoMetaHint, toVisionImage } from '../llm/gemini-media-inline.js';
import { VIDEO_EVIDENCE_NOTE } from '../llm/video-reply.js';
import { safeFetchBinary, validateImageUrl } from '../llm/safe-fetch.js';
import { extractMediaFromSegments } from '../onebot/onebot.js';
import { resolveFileSegmentUrl } from './audio-transcribe.js';
import { convertGifToStillStrip, convertStillImageToJpeg, convertVideoToStoryboard } from './image-downsample.js';

const FILE_MAX_BYTES = 32 * 1024 * 1024;
const TEXT_MAX_CHARS = 48000;
const PDF_TEXT_MAX_CHARS = 36000;
const PDF_DEFAULT_MAX_PAGES = 4;
const PDF_HARD_MAX_PAGES = 6;

const PDF_EXT_RE = /\.pdf$/i;

function runCmdCapture(bin, args, { timeoutMs = 20000, signal } = {}) {
  return mediaStage(bin === 'pdfinfo' ? 'probe' : 'transcode', async () => {
    const { code, stdout } = await runMediaProcess(bin, args, signal, {
      timeout: timeoutMs, maxStdout: bin === 'pdftotext' ? 1024 * 1024 : 64 * 1024
    });
    if (code !== 0) throw new Error('PDF 处理失败');
    return stdout;
  }).then(out => out.toString('utf8'));
}

function isPdfBuffer(buffer, fileName = '', mime = '') {
  if (buffer?.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return true;
  if (/application\/pdf/i.test(String(mime || ''))) return true;
  return PDF_EXT_RE.test(String(fileName || ''));
}

function looksBinary(buffer) {
  if (!buffer?.length) return false;
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) return true;
  }
  return false;
}

export async function readPdfBuffer(buffer, options = {}) {
  if (!buffer?.length || buffer.length > FILE_MAX_BYTES) throw new Error('PDF 大小超限或为空');
  return withMediaBudget({ bytes: buffer.length, signal: options.signal }, () => readPdfPages(buffer, options));
}

async function readPdfPages(buffer, { startPage = 1, maxPages = PDF_DEFAULT_MAX_PAGES, visionEnabled = true, signal = null } = {}) {
  signal?.throwIfAborted();
  const fromPage = Math.max(1, Math.floor(Number(startPage) || 1));
  const limitPages = Math.max(1, Math.min(PDF_HARD_MAX_PAGES, Math.floor(Number(maxPages) || PDF_DEFAULT_MAX_PAGES)));
  const toPage = fromPage + limitPages - 1;
  return withMediaInput(buffer, signal, async pdfPath => {
    let totalPages = 0;
    try {
      const info = await runCmdCapture('pdfinfo', [pdfPath], { timeoutMs: 8000, signal });
      const m = /Pages:\s*(\d+)/i.exec(info);
      if (m) totalPages = parseInt(m[1], 10) || 0;
    } catch { signal?.throwIfAborted(); /* pdfinfo 可选 */ }

    const effectiveEnd = totalPages > 0 ? Math.min(toPage, totalPages) : toPage;
    let text = '';
    try {
      const rawText = await runCmdCapture('pdftotext', ['-f', String(fromPage), '-l', String(effectiveEnd), pdfPath, '-'], { timeoutMs: 15000, signal });
      text = safeSlice(sanitizeUserText(String(rawText || '').trim()), PDF_TEXT_MAX_CHARS);
    } catch { signal?.throwIfAborted(); /* 扫描版 PDF 允许纯图 */ }

    const dataUrls = [];
    if (visionEnabled) {
      // Poppler writes one JPEG to stdout. Never leave page files in the public temp area.
      const deadline = AbortSignal.timeout(25000);
      const renderSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      for (let n = 0; n < limitPages && fromPage + n <= effectiveEnd; n++) {
        const page = String(fromPage + n);
        try {
          const buf = await mediaStage('transcode', async () => {
            const { code, stdout } = await runMediaProcess('pdftoppm', [
              '-jpeg', '-singlefile', '-scale-to', '2048', '-f', page, '-l', page, pdfPath
            ], renderSignal, { maxStdout: JPEG_BYTES, timeout: 25000 });
            if (code !== 0 || !stdout.length) throw new Error('PDF 处理失败');
            return stdout;
          });
          dataUrls.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
        } catch (error) {
          signal?.throwIfAborted();
          if (error?.mediaReason !== 'output' || renderSignal.aborted) break;
        }
      }
    }
    if (!text && !dataUrls.length) {
      throw new Error('PDF 既没有提取出文字也未能渲染页面图片（请确认文件完整且系统已安装 poppler-utils）');
    }
    return {
      kind: 'pdf',
      startPage: fromPage,
      endPage: effectiveEnd,
      totalPages: totalPages || null,
      renderedPages: dataUrls.length,
      text,
      dataUrls
    };
  });
}

function checkVisualAccess(kind, visionEnabled, videoFramesEnabled) {
  if (!kind) return;
  if (!visionEnabled) throw new Error('图片输入已关闭，无法查看图片或视频文件');
  if (kind === 'video' && !videoFramesEnabled) throw new Error('视频画面已关闭，未读取画面');
}

export async function classifyAndReadFileBuffer(buffer, {
  fileName = '',
  mime = '',
  startPage = 1,
  maxPages = PDF_DEFAULT_MAX_PAGES,
  visionEnabled = true,
  videoFramesEnabled = true,
  signal = null
} = {}) {
  signal?.throwIfAborted();
  if (!buffer?.length) throw new Error('文件内容为空');
  if (buffer.length > FILE_MAX_BYTES) throw new Error('文件超过 32 MiB');
  const head = mediaPrefix(buffer);
  const imgMime = detectFileImageMime(head);
  if (imgMime) {
    checkVisualAccess('image', visionEnabled, videoFramesEnabled);
    let dataUrl;
    if (buffer.length > 12 * 1024 * 1024) {
      const jpeg = imgMime === 'image/gif'
        ? await convertGifToStillStrip(buffer, signal)
        : await convertStillImageToJpeg(buffer, signal);
      if (!jpeg?.length) throw new Error('大图转换失败');
      dataUrl = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    } else {
      ({ dataUrl } = await toVisionImage(buffer, imgMime, signal));
    }
    signal?.throwIfAborted();
    return { kind: 'image', fileName, dataUrls: [dataUrl], text: '' };
  }
  if (detectVideoContainer(head, buffer.length)) {
    checkVisualAccess('video', visionEnabled, videoFramesEnabled);
    const result = await convertVideoToStoryboard(buffer, signal);
    signal?.throwIfAborted();
    if (!result?.buffer?.length) throw new Error('视频抽帧失败，未看到画面');
    return {
      kind: 'video', fileName, videoMeta: result.meta,
      text: formatVideoMetaHint(result.meta) + '这里只读取了画面，未转写音轨。' + VIDEO_EVIDENCE_NOTE,
      dataUrls: [`data:image/jpeg;base64,${result.buffer.toString('base64')}`]
    };
  }
  if (isPdfBuffer(head, fileName, mime)) {
    return readPdfBuffer(buffer, { startPage, maxPages, visionEnabled, signal });
  }
  // 过期链接有时返回状态码 200 的错误页，扩展名和 MIME 都不能证明画面有效。
  if (fileVisualKind(fileName, mime)) throw new Error('文件内容无法识别为图片或视频，链接可能已失效');
  if (looksBinary(head)) throw new Error('暂不支持该文件类型，仅支持 PDF、图片、视频或 UTF-8 文本和代码文件');
  // Text sanitization spans chunk boundaries. Keep the existing full, capped decoder semantics.
  const bytes = isSpoolInput(buffer) ? await readSpoolBuffer(buffer, signal, FILE_MAX_BYTES) : buffer;
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const cleaned = safeSlice(sanitizeUserText(decoded), TEXT_MAX_CHARS);
  return {
    kind: 'text',
    fileName,
    totalChars: decoded.length,
    truncated: decoded.length > TEXT_MAX_CHARS,
    text: cleaned,
    dataUrls: []
  };
}

function publicFileName(value) {
  const raw = String(value || '').trim();
  if (/^[a-z]+:/i.test(raw)) return '';
  return safeSlice(sanitizeUserText(raw.split(/[\\/]/).pop().split(/[?#]/)[0]), 240);
}

function hasLocator(item) {
  return ['file', 'image', 'video'].includes(item?.kind) && (item.fileId || /^https?:\/\//i.test(item.url));
}

async function messageFile(ctx, entry) {
  const archived = Array.isArray(entry.media) ? entry.media.filter(hasLocator) : [];
  if (entry.mid != null && typeof ctx.onebot?.getMsg === 'function') {
    try {
      const data = await readMediaSource(ctx.signal, () => ctx.onebot.getMsg(entry.mid, ctx.signal));
      ctx.signal?.throwIfAborted();
      const fresh = extractMediaFromSegments(Array.isArray(data?.message) ? data.message : []).find(hasLocator);
      if (fresh) {
        const matches = archived.filter(item => item.kind === fresh.kind && (fresh.fileId
          ? item.fileId === fresh.fileId : fresh.file && fresh.file === item.file));
        if (matches.length !== 1) return fresh;
        const [old] = matches;
        return { ...old, ...fresh, file: fresh.file || old.file, url: fresh.url || old.url };
      }
    } catch { ctx.signal?.throwIfAborted(); }
  }
  return archived[0];
}

async function fetchFile(ctx, item, reserveBytes, createSink) {
  const { signal } = ctx;
  signal?.throwIfAborted();
  const lookup = () => resolveFileSegmentUrl(ctx, { fileSegId: item.fileId, busid: item.busid }, { signal });
  const download = async url => {
    const safe = await validateImageUrl(url, { signal });
    return safeFetchBinary(safe, FILE_MAX_BYTES, signal, { reserveBytes, createSink });
  };
  const url = String(item.url || '').trim();
  const direct = /^https?:\/\//i.test(url);
  if (direct) {
    try { return await download(url); }
    catch (error) {
      signal?.throwIfAborted();
      if (!item.fileId || !/^HTTP (401|403|404|410)$/.test(error.message)) throw error;
    }
  }
  const fresh = item.fileId && await lookup();
  signal?.throwIfAborted();
  if (!fresh || fresh === url) throw new Error('无法取得新的下载链接，文件可能已过期或被清理');
  return download(fresh);
}

export function createReadFileToolDef({ ok, err, visibleEntry, midHint, imageParts, visionEnabledFn }) {
  return {
    name: 'read_file',
    description: '直接读取群文件或聊天消息里的文件（支持 PDF 逐页渲染为高清图+提取文本，直接看懂图表/公式/排版；支持图片、视频按时间抽帧查看和 txt/md/json/csv/log/代码等文本文件，文件上限 32 MiB）。群文件传 fileId（来自 list_group_files），消息里发的 [文件 ...] 传 messageId（#数字）。PDF 默认读第 1~4 页，可用 startPage / maxPages 翻页（每次最多 6 页）。',
    parameters: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: '群文件 id（来自 list_group_files，群聊适用）' },
        messageId: { type: ['integer', 'string'], description: '带 [文件 ...] 的 QQ 消息 id（#数字）' },
        startPage: { type: 'integer', description: 'PDF 起始页码，默认 1' },
        maxPages: { type: 'integer', description: 'PDF 本次最多读取页数（1~6，默认 4）' }
      }
    },
    async execute(ctx, args) {
      try {
        ctx.signal?.throwIfAborted();
        const fileId = String(args?.fileId ?? '').trim();
        let item;
        if (fileId) {
          if (ctx.kind !== 'group') return err('通过 fileId 取群文件只能在群聊里使用，私聊文件请传 messageId');
          item = { fileId };
        } else if (String(args?.messageId ?? '').trim()) {
          const entry = visibleEntry(ctx, args.messageId);
          if (entry?.eventKind === 'recalled') return err('原消息已撤回，无法读取文件。', { reportIncident: false });
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          item = await messageFile(ctx, entry);
          if (!item) return err(`消息 ${args.messageId} 里没有可读取的文件`);
        } else {
          return err('请至少传入 fileId（群文件）或 messageId（消息 #数字）');
        }
        const canSee = () => (visionEnabledFn?.() ?? true) && getConfig().messageTypes?.images !== false;
        const canWatch = () => getConfig().messageTypes?.videoFrames !== false;
        const kind = item.kind === 'image' || item.kind === 'video' ? item.kind : fileVisualKind(item.file);
        checkVisualAccess(kind, canSee(), canWatch());
        const result = await withMediaBudget({ bytes: MEDIA_START_BYTES, signal: ctx.signal }, () =>
          useMediaSource(ctx.signal, kind === 'video' ? 'video' : 'image',
            (signal, reserveBytes, createSink) => fetchFile({ ...ctx, signal }, item, reserveBytes, createSink),
            ({ buffer, contentType }) => classifyAndReadFileBuffer(buffer, {
              fileName: publicFileName(item.file),
              mime: contentType,
              startPage: args?.startPage,
              maxPages: args?.maxPages,
              visionEnabled: canSee(),
              videoFramesEnabled: canWatch(),
              signal: ctx.signal
            })));
        ctx.signal?.throwIfAborted();
        if (result.dataUrls.length) checkVisualAccess(result.kind, canSee(), canWatch());
        const { dataUrls = [], ...metaPayload } = result;
        if (dataUrls.length) {
          return { content: imageParts(JSON.stringify(metaPayload, null, 1), dataUrls) };
        }
        return ok(metaPayload);
      } catch (error) {
        if (ctx.signal?.aborted) return err('已取消读取文件。', { reportIncident: false });
        return err(`读取文件失败：${error?.message ?? error}`);
      }
    }
  };
}
