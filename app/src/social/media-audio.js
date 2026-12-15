import fs from 'node:fs';
import { asrAvailable, asrLocalModel, asrProvider, getConfig } from '../core/config.js';
import { consumeAsrQuota, localTranscribe, refundAsrQuota } from '../tools/audio-transcribe.js';
import { mediaTerms } from './media-selection.js';

const CLIP_SECONDS = 8;
const PCM_BYTES = 32000 * CLIP_SECONDS;

function audible(pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.length < 16000 || pcm.length > PCM_BYTES || pcm.length % 2) return false;
  let count = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > 96 && ++count >= 160) return true;
  }
  return false;
}

// 只复用管理员已启用的本机识别器，不经过在线供应商路由。音轨和转写全文不进截图元数据。
export async function localMediaWords({
  url, headers, sec, chatKey, signal, ffmpeg, execFileImpl, lock,
  cfg = getConfig(), transcribe = localTranscribe
}) {
  const skip = (source) => ({ source, terms: [] });
  signal?.throwIfAborted();
  if (asrProvider(cfg) !== 'local' || !asrAvailable(cfg) || !fs.existsSync(asrLocalModel(cfg))) return skip('disabled');
  if (!/^https?:\/\//i.test(url)) return skip('unavailable');
  const deadline = AbortSignal.timeout(10000);
  const limited = signal ? AbortSignal.any([signal, deadline]) : deadline;
  return lock(async () => {
    signal?.throwIfAborted();
    if (deadline.aborted) return skip('timeout');
    const quota = consumeAsrQuota(Date.now(), cfg, chatKey);
    if (!quota.ok) return skip('quota');
    let used = false;
    try {
      const { stdout } = await execFileImpl(ffmpeg, [
        '-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'http,https,tcp,tls',
        '-headers', headers, '-ss', String(Math.max(0, sec - CLIP_SECONDS / 2)), '-i', url,
        '-t', String(CLIP_SECONDS), '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000',
        '-f', 's16le', 'pipe:1'
      ], { signal: limited, encoding: 'buffer', timeout: 4000, maxBuffer: PCM_BYTES, killSignal: 'SIGKILL' });
      limited.throwIfAborted();
      if (!audible(stdout)) return skip('silent');
      const text = await transcribe(cfg, stdout, limited);
      limited.throwIfAborted();
      if (!text?.trim()) return skip('silent');
      used = true;
      return { source: 'local', terms: mediaTerms(text.slice(0, 800).split(/[。！？!?,，、\n]+/u), { perWord: true }) };
    } catch {
      signal?.throwIfAborted();
      return skip(deadline.aborted ? 'timeout' : 'unavailable');
    } finally {
      if (!used) refundAsrQuota(chatKey, quota.at);
    }
  }, limited).catch((err) => {
    signal?.throwIfAborted();
    if (deadline.aborted) return skip('timeout');
    throw err;
  });
}
