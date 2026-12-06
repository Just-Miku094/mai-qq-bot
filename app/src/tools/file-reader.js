// Gemini 全模态文件阅读器：支持 PDF 逐页渲染为高清 JPEG（pdftoppm）+ 文本提取（pdftotext），
// 图片文件直转视觉 JPEG/PNG，以及 txt/md/json/csv/code 等纯文本安全读取。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageType } from '../core/image-type.js';
import { safeSlice, sanitizeUserText } from '../core/util.js';
import { downloadImageWithMeta, toVisionImage } from '../llm/gemini-media-inline.js';
import { safeFetchBinary, validateImageUrl } from '../llm/safe-fetch.js';
import { extractMediaFromSegments } from '../onebot/onebot.js';

const FILE_MAX_BYTES = 32 * 1024 * 1024;
const TEXT_MAX_CHARS = 48000;
const PDF_TEXT_MAX_CHARS = 36000;
const PDF_DEFAULT_MAX_PAGES = 4;
const PDF_HARD_MAX_PAGES = 6;

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif|heic)$/i;
const PDF_EXT_RE = /\.pdf$/i;

function runCmdCapture(bin, args, { timeoutMs = 20000, signal = null, binary = false } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    const chunks = [];
    let stderr = '';
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      fn(val);
    };
    const onAbort = () => finish(reject, signal?.reason || new Error('已中止'));
    const timer = setTimeout(() => finish(reject, new Error(`${bin} 执行超时`)), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-1200); });
    child.on('error', (error) => finish(reject, error));
    child.on('close', (code) => {
      const out = Buffer.concat(chunks);
      if (code === 0) finish(resolve, binary ? out : out.toString('utf8'));
      else finish(reject, new Error(`${bin} exit ${code}: ${stderr.trim().slice(-200) || 'failed'}`));
    });
  });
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

export async function readPdfBuffer(buffer, { startPage = 1, maxPages = PDF_DEFAULT_MAX_PAGES, visionEnabled = true, signal = null } = {}) {
  signal?.throwIfAborted();
  const fromPage = Math.max(1, Math.floor(Number(startPage) || 1));
  const limitPages = Math.max(1, Math.min(PDF_HARD_MAX_PAGES, Math.floor(Number(maxPages) || PDF_DEFAULT_MAX_PAGES)));
  const toPage = fromPage + limitPages - 1;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-pdf-'));
  const pdfPath = path.join(workDir, 'doc.pdf');
  const pagePrefix = path.join(workDir, 'page');
  try {
    fs.writeFileSync(pdfPath, buffer);
    let totalPages = 0;
    try {
      const info = await runCmdCapture('pdfinfo', [pdfPath], { timeoutMs: 8000, signal });
      const m = /Pages:\s*(\d+)/i.exec(info);
      if (m) totalPages = parseInt(m[1], 10) || 0;
    } catch { /* pdfinfo 可选 */ }

    const effectiveEnd = totalPages > 0 ? Math.min(toPage, totalPages) : toPage;
    let text = '';
    try {
      const rawText = await runCmdCapture('pdftotext', ['-f', String(fromPage), '-l', String(effectiveEnd), pdfPath, '-'], { timeoutMs: 15000, signal });
      text = safeSlice(sanitizeUserText(String(rawText || '').trim()), PDF_TEXT_MAX_CHARS);
    } catch { /* 扫描版 PDF 允许纯图 */ }

    const dataUrls = [];
    if (visionEnabled) {
      try {
        await runCmdCapture('pdftoppm', ['-jpeg', '-r', '150', '-f', String(fromPage), '-l', String(effectiveEnd), pdfPath, pagePrefix], { timeoutMs: 25000, signal });
        const files = fs.readdirSync(workDir)
          .filter((name) => /^page-\d+\.jpe?g$/i.test(name))
          .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
          .slice(0, limitPages);
        for (const f of files) {
          const buf = fs.readFileSync(path.join(workDir, f));
          if (buf.length) dataUrls.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
        }
      } catch { /* pdftoppm 失败退回纯文本 */ }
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
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
  }
}

export async function classifyAndReadFileBuffer(buffer, {
  fileName = '',
  mime = '',
  startPage = 1,
  maxPages = PDF_DEFAULT_MAX_PAGES,
  visionEnabled = true,
  signal = null
} = {}) {
  if (!buffer?.length) throw new Error('文件内容为空');
  if (isPdfBuffer(buffer, fileName, mime)) {
    return readPdfBuffer(buffer, { startPage, maxPages, visionEnabled, signal });
  }
  const imgMime = imageType(buffer) || (IMAGE_EXT_RE.test(String(fileName || '')) ? String(mime || 'image/jpeg').split(';')[0] : '');
  if (imgMime && imgMime.startsWith('image/')) {
    if (!visionEnabled) throw new Error('这是一个图片文件，但当前未开启视觉输入');
    const converted = await toVisionImage(buffer, imgMime, signal);
    return { kind: 'image', fileName, dataUrls: [converted.dataUrl], text: '' };
  }
  if (looksBinary(buffer)) {
    throw new Error(`暂不支持直接读取该二进制文件（${fileName || mime || 'unknown'}），仅支持 PDF、图片或 UTF-8 文本/代码文件`);
  }
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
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

async function resolveFileUrlFromMessage(ctx, entry) {
  let media = Array.isArray(entry?.media) ? entry.media : [];
  if (entry?.mid != null && typeof ctx.onebot?.getMsg === 'function') {
    try {
      const data = await ctx.onebot.getMsg(entry.mid);
      const segments = Array.isArray(data?.message) ? data.message : [];
      const fresh = extractMediaFromSegments(segments);
      if (fresh.length) media = fresh;
    } catch { /* 用存档 */ }
  }
  for (const item of media) {
    if (!item || !['file', 'image'].includes(item.kind)) continue;
    let url = String(item.url || '').trim();
    if (!/^https?:\/\//i.test(url) && item.fileId && ctx.kind === 'group' && typeof ctx.onebot?.call === 'function') {
      try {
        const res = await ctx.onebot.call('get_group_file_url', { group_id: Number(ctx.chatId), file_id: String(item.fileId) }, 15000, ctx.signal);
        url = String(res?.url || '').trim();
      } catch { /* 继续找 */ }
    }
    if (/^https?:\/\//i.test(url)) return { url, fileName: String(item.file || '') };
  }
  return null;
}

export function createReadFileToolDef({ ok, err, visibleEntry, midHint, imageParts, visionEnabledFn }) {
  return {
    name: 'read_file',
    description: '直接读取群文件或聊天消息里的文件（支持 PDF 逐页渲染为高清图+提取文本，直接看懂图表/公式/排版；支持图片文件与 txt/md/json/csv/log/代码等文本文件）。群文件传 fileId（来自 list_group_files），消息里发的 [文件 ...] 传 messageId（#数字）。PDF 默认读第 1~4 页，可用 startPage / maxPages 翻页（每次最多 6 页）。',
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
        let url = '';
        let fileName = '';
        const fileId = String(args?.fileId ?? '').trim();
        if (fileId) {
          if (ctx.kind !== 'group') return err('通过 fileId 取群文件只能在群聊里使用；私聊文件请传 messageId');
          const res = await ctx.onebot.call('get_group_file_url', { group_id: Number(ctx.chatId), file_id: fileId }, 20000, ctx.signal);
          url = String(res?.url ?? '').trim();
          if (!url) return err('协议端没有返回文件下载链接（可能已过期或被清理）');
          fileName = fileId;
        } else if (args?.messageId !== undefined && args?.messageId !== null && String(args.messageId).trim() !== '') {
          const entry = visibleEntry(ctx, args.messageId);
          if (!entry) return err(`当前会话找不到消息 ${args.messageId}。${midHint(ctx)}`);
          const found = await resolveFileUrlFromMessage(ctx, entry);
          if (!found?.url) return err(`消息 ${args.messageId} 里没有可直接下载的文件直链（如果是音频/视频请用 get_message_audio / get_message_images）`);
          url = found.url;
          fileName = found.fileName;
        } else {
          return err('请至少传入 fileId（群文件）或 messageId（消息 #数字）');
        }

        const safeUrl = await validateImageUrl(url);
        const canSee = typeof visionEnabledFn === 'function' ? visionEnabledFn() : true;
        if (IMAGE_EXT_RE.test(fileName)) {
          if (!canSee) return err('这是一个图片文件，但当前未开启视觉输入');
          const img = await downloadImageWithMeta(safeUrl, ctx.signal);
          return { content: imageParts(JSON.stringify({ kind: 'image', fileName }, null, 1), [img.dataUrl]) };
        }

        const { buffer, contentType } = await safeFetchBinary(safeUrl, FILE_MAX_BYTES, ctx.signal);
        const result = await classifyAndReadFileBuffer(buffer, {
          fileName,
          mime: contentType,
          startPage: args?.startPage,
          maxPages: args?.maxPages,
          visionEnabled: canSee,
          signal: ctx.signal
        });

        const { dataUrls = [], ...metaPayload } = result;
        if (dataUrls.length) {
          return { content: imageParts(JSON.stringify(metaPayload, null, 1), dataUrls) };
        }
        return ok(metaPayload);
      } catch (error) {
        return err(`读取文件失败：${error?.message ?? error}`);
      }
    }
  };
}
