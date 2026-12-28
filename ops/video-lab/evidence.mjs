// Isolated prototype. No default capture, network client, snapshot storage or model.
// capture({input,mode,signal}) is a trusted, cancellable, in-memory adapter for
// the captureBilibiliSnapshot *shape*. The stock collector persists snapshots.
// inspect({buffer,signal}) only borrows one JPEG and returns the boolean true
// for a successful check. It must not retain the pixels or perform side effects.
import { addAbortListener } from 'node:events';
import { imageType } from '../../app/src/core/image-type.js';
import { withMediaBudget } from '../../app/src/core/media-budget.js';
import { claimClip } from './capture.mjs';
import { mediaSignal, trackMedia } from '../../app/src/core/media-lifecycle.js';
import { assertImageGeometry, assertGeometry } from '../../app/src/tools/media-geometry.js';

const MAX_BYTES = 6 * 1024 * 1024;
const EMPTY = Object.freeze({
  kind: 'unavailable', durationSec: null, seekSec: null, sampled: 0, inspected: false,
  subtitle: false, heardClip: false, keywordCount: 0, complete: false
});
const integer = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;

function validImage(buffer, meta, frame) {
  if (!Buffer.isBuffer(buffer) || !integer(buffer.length, frame ? 1024 : 128, MAX_BYTES)
      || meta.bytes !== buffer.length) return false;
  const mime = imageType(buffer);
  if (meta.mime !== mime || !['image/jpeg','image/png','image/webp'].includes(mime)) return false;
  if (mime === 'image/jpeg' && buffer.readUInt16BE(buffer.length - 2) !== 0xffd9) return false;
  const size = assertImageGeometry(buffer, mime);
  if (!size) return false;
  if (frame) {
    if (mime !== 'image/jpeg' || size.width > 1280) return false;
    assertGeometry(size.width, size.height, true);
  }
  return true;
}

function project(snap, bvid, buffer) {
  const { meta, actualMode: kind } = snap;
  if (meta?.bvid !== bvid || (snap.bvid !== undefined && snap.bvid !== bvid)
      || (meta.url !== undefined && meta.url !== 'https://www.bilibili.com/video/' + bvid)
      || !['frame', 'cover', 'metadata'].includes(kind) || meta.kind !== 'bilibili_' + kind) return null;
  const { durationSec = null, seekSec, sampled } = meta;
  if (durationSec !== null && !integer(durationSec, 1, 86400)) return null;
  if (kind === 'metadata') {
    if (buffer != null || snap.base64Uri != null || (meta.bytes ?? 0) !== 0
        || (sampled ?? 0) !== 0 || (seekSec ?? 0) !== 0) return null;
    return { ...EMPTY, kind, durationSec };
  }
  if (!validImage(buffer, meta, kind === 'frame')) return null;
  if (kind === 'cover') {
    if ((sampled ?? 0) !== 0 || (seekSec ?? 0) !== 0) return null;
    return { ...EMPTY, kind, durationSec };
  }
  if (!integer(durationSec, 2, 86400) || !integer(seekSec, 1, durationSec - 1)
      || !integer(sampled, 1, durationSec < 12 ? 1 : 3) || snap.fallbackReason) return null;
  // sampled is how many candidates the collector checked. Only ONE is in
  // buffer. Terms can mix subtitles, local ASR and comments; never quote them.
  const keywords = new Set();
  if (Array.isArray(meta.terms)) {
    for (let i = 0; i < Math.min(6, meta.terms.length); i++) {
      const term = meta.terms[i];
      if (typeof term === 'string' && term.length <= 16 && /^[\p{L}]{2,8}$/u.test(term))
        keywords.add(term.toLowerCase());
    }
  }
  return {
    ...EMPTY, kind, durationSec, seekSec, sampled, keywordCount: keywords.size,
    subtitle: meta.mediaSource === 'subtitle', heardClip: meta.mediaSource === 'local'
  };
}

async function inspectFrame(inspect, buffer, signal) {
  signal.throwIfAborted();
  const bytes = Buffer.alloc(buffer.length);
  bytes.set(buffer);
  const wipe = () => bytes.fill(0);
  const listener = addAbortListener(signal, wipe);
  try {
    const checked = await inspect({ buffer: bytes, signal });
    signal.throwIfAborted();
    return checked === true;
  } finally {
    listener[Symbol.dispose]();
    wipe();
  }
}

const approved = new WeakMap();
export function verifiedVideo(evidence, bvid) {
  if (approved.get(evidence)!==bvid || !bvid) return false;
  approved.delete(evidence);
  return true;
}

export function createVideoEvidence({ capture, inspect, inspectVideo, wantsVideo, wantsCompact, drain = false, timeoutMs = 25000 } = {}) {
  if (inspectVideo !== undefined && (typeof inspectVideo !== 'function' || typeof wantsVideo !== 'function'))
    throw new TypeError('invalid video inspector');
  if (typeof capture !== 'function' || (inspect !== undefined && typeof inspect !== 'function')
      || !integer(timeoutMs, 1, 120000)) throw new TypeError('invalid evidence adapter');
  const counters = {
    calls: 0, video: 0, frame: 0, cover: 0, metadata: 0, inspected: 0, unavailable: 0,
    invalid: 0, rejected: 0, failed: 0, timeout: 0, cancelled: 0
  };
  function fail(reason) {
    counters.unavailable++;
    counters[reason]++;
    return EMPTY;
  }

  async function watch(request) {
    counters.calls++;
    const { source, bvid, signal: parent } = request ?? {};
    if (source !== 'bilibili' || typeof bvid !== 'string' || !/^BV[0-9a-zA-Z]{10}$/.test(bvid)
        || (parent !== undefined && !(parent instanceof AbortSignal))) return fail('invalid');
    if (parent?.aborted) return fail('cancelled');

    const deadline = new AbortController();
    const signal = mediaSignal(parent ? AbortSignal.any([parent, deadline.signal]) : deadline.signal);
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const stop = () => fail(deadline.signal.aborted ? 'timeout' : 'cancelled');
    const cancelled = Promise.withResolvers();
    const listener = addAbortListener(signal, () => cancelled.resolve(null));
    let job;
    try {
      // Race outside the lease. A late, non-cooperative provider cannot free
      // its slot while still running, retry, or publish a stale result.
      const video = !!inspectVideo && wantsVideo()===true;
      const captureJob = withMediaBudget({ bytes: MAX_BYTES, signal }, async linked => {
        linked.throwIfAborted();
        const snap = await capture({ input: bvid, mode: video ? 'video' : 'frame', signal: linked,
          ...(video && wantsCompact?.()===true?{compact:true}:{}) });
        linked.throwIfAborted();
        if (video && snap?.actualMode==='video') return snap;
        const buffer = snap?.buffer;
        const out = snap && project(snap, bvid, buffer);
        if (out?.kind === 'frame' && inspect)
          out.inspected = await inspectFrame(inspect, buffer, linked);
        return out;
      });
      // Download/remux holds a media slot. The bounded, one-at-a-time
      // model turn is tracked for shutdown but releases that slot first.
      job = captureJob.then(async out => {
        if (!video || out?.actualMode!=='video') return out;
        const clip=claimClip(out,bvid);
        if (!clip) return null;
        const wipe=()=>clip.buffer.fill(0);
        const sub=addAbortListener(signal,wipe);
        try {
          signal.throwIfAborted();
          // Use the very same cancellation signal as the wipe handler. It
          // already includes media shutdown, revocation and the deadline.
          const ok=await trackMedia(signal,()=>inspectVideo({buffer:clip.buffer,signal}));
          signal.throwIfAborted();
          if (ok!==true) return null;
          const result=Object.freeze({...EMPTY,kind:'video',durationSec:clip.durationSec,
            audioTrack:clip.audio,compact:clip.compact===true,inspected:true});
          approved.set(result,bvid);
          return result;
        } finally {sub[Symbol.dispose]();wipe();}
      });
      const result = await Promise.race([job, cancelled.promise]);
      if (signal.aborted) return stop();
      if (!result) return fail('rejected');
      counters[result.kind]++;
      if (result.inspected) counters.inspected++;
      return Object.freeze(result);
    } catch {
      return signal.aborted ? stop() : fail('failed');
    } finally {
      clearTimeout(timer);
      listener[Symbol.dispose]();
      // The queue already resolves the caller immediately on abort. Keep its
      // physical slot until the reader has closed and accounted for any work.
      if (drain && job && signal.aborted) await job.catch(()=>{});
    }
  }

  return Object.freeze({ watch, stats: () => Object.freeze({ ...counters }) });
}
