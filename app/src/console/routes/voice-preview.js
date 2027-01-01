import { stale } from '../config/device-guard.js';
import { mediaPreview } from '../config/media-preview.js';
import { synthesizeSpeech } from '../../llm/tts.js';

const counts = { active: 0, ok: 0, disconnected: 0, shutdown: 0, timeout: 0, limited: 0, failed: 0 };

export function voicePreviewStats() {
  return { ...counts };
}

// A completed request body can emit close before synthesis starts. Only a broken
// upload or an unfinished response losing its peer means client cancellation.
export function createVoicePreview({ guard, json, getConfig, readBody, stopSignal, synthesize = synthesizeSpeech }) {
  return async (req, res) => {
    const cfg = getConfig().tts;
    const ms = Math.min(120000, Math.max(5000, Number(cfg?.timeoutMs) || 30000));
    const deadlineAt = Date.now() + ms;
    const controller = new AbortController();
    const { signal } = controller;
    let outcome = 'failed';
    const cancel = (reason) => {
      if (signal.aborted) return;
      outcome = reason;
      controller.abort(new DOMException('Preview stopped', reason === 'timeout' ? 'TimeoutError' : 'AbortError'));
    };
    const disconnect = () => { if (!res.writableFinished) cancel('disconnected'); };
    const shutdown = () => cancel('shutdown');
    const gone = () => req.aborted || req.socket?.destroyed || res.destroyed || res.writableEnded;
    const check = () => {
      if (gone()) disconnect();
      if (stopSignal?.aborted || guard.stopping()) shutdown();
      if (Date.now() >= deadlineAt) cancel('timeout');
      signal.throwIfAborted();
    };
    const preview = mediaPreview(guard, req, check);
    const timer = setTimeout(() => cancel('timeout'), ms);
    req.once?.('aborted', disconnect);
    res.once?.('close', disconnect);
    stopSignal?.addEventListener('abort', shutdown, { once: true });
    counts.active++;
    try {
      check();
      // Bound even an uncooperative reader. A late resolution cannot cross check().
      const stopped = new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      const work = async () => {
        const body = await readBody(req);
        const { tts } = preview.read();
        if (tts?.enabled !== true) return null;
        const text = String(body.text ?? '').trim().slice(0, 80) || 'おはよう！今日は何して遊ぶ？';
        const emotion = String(body.emotion ?? '').trim().slice(0, 32);
        return synthesize({ ...preview.options, cfg: tts, text, emotion, signal, deadlineAt });
      };
      const result = await Promise.race([work(), stopped]);
      preview.read();
      if (!result) return json(res, 400, { ok: false, error: '语音回复未启用（勾上并保存后再试听）' });
      const { buffer, format } = result;
      const safeFormat = ['wav', 'mp3', 'flac', 'pcm', 'opus', 'ogg', 'aac'].includes(format) ? format : 'mp3';
      outcome = 'ok';
      return json(res, 200, { ok: true, ...preview.changed(), format: safeFormat, audio: buffer.toString('base64') });
    } catch (error) {
      if (gone() || outcome === 'disconnected') return;
      if (!req.complete && signal.aborted) {
        res.setHeader('Connection', 'close');
        res.once?.('finish', () => { if (req.complete === false) req.destroy?.(); });
      }
      if (outcome === 'shutdown') return json(res, 503, { ok: false, error: '服务正在停止' });
      if (outcome !== 'timeout' && preview.stale(error)) return stale(json, res);
      if (outcome === 'timeout' || error?.name === 'TimeoutError' || error?.code === 'FISH_TIMEOUT') {
        outcome = 'timeout';
        return json(res, 504, { ok: false, ...preview.changed(), error: '试听超时' });
      }
      if (error?.code === 'FISH_LIMIT' || error?.status === 429) {
        outcome = 'limited';
        const delay = error.retryAfterMs;
        if (Number.isFinite(delay) && delay > 0) res.setHeader('Retry-After', String(Math.ceil(delay / 1000)));
        return json(res, 429, { ok: false, ...preview.changed(), error: '语音请求较多，请稍后再试' });
      }
      return json(res, 400, { ok: false, ...preview.changed(), error: '试听失败，请检查语音设置' });
    } finally {
      clearTimeout(timer);
      req.off?.('aborted', disconnect);
      res.off?.('close', disconnect);
      stopSignal?.removeEventListener('abort', shutdown);
      counts.active--;
      counts[outcome]++;
    }
  };
}
