// One response owns one sink. Neither abort nor a transport error may let the caller
// release its budget / scratch directory while a write is still in flight.
import { addAbortListener } from 'node:events';

const BLOCK_BYTES = 64 * 1024;

function declaredBytes(header) {
  if (header == null) return null;
  if (Array.isArray(header) || !/^\d+$/.test(String(header)) || !Number.isSafeInteger(Number(header))) {
    throw new Error('媒体响应长度无效');
  }
  return Number(header);
}

export function readMediaBody(stream, { contentLength, contentType, maxBytes, reserveBytes, createSink, signal }) {
  let failure;
  const cancel = error => {
    failure ??= error;
    stream.destroy();
  };
  function check() {
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (stream.errored) throw stream.errored;
    if (stream.aborted || stream.rstCode) throw new Error('媒体响应提前结束');
  }
  async function consume() {
    let sink;
    const abort = signal && addAbortListener(signal, () => cancel(signal.reason));
    try {
      check();
      const length = declaredBytes(contentLength);
      const over = () => new Error(`响应体超过 ${maxBytes} 字节限制`);
      if (length !== null && length > maxBytes) throw over();
      if (length === 0) throw new Error('媒体响应为空');
      if (length !== null) reserveBytes(length);
      sink = createSink({ length, contentType });
      check();
      let total = 0;
      // Async iteration pauses pulling until the previous block has been accepted.
      for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
        check();
        if (total + chunk.length > maxBytes) throw over();
        if (length !== null && total + chunk.length > length) throw new Error('媒体响应长度不一致');
        for (let offset = 0; offset < chunk.length; offset += BLOCK_BYTES) {
          const block = chunk.subarray(offset, offset + BLOCK_BYTES);
          total += block.length;
          if (length === null) reserveBytes(total);
          await sink.write(block);
          check();
        }
      }
      check();
      if (!stream.readableEnded || !total || (length !== null && length !== total)) throw new Error('媒体响应提前结束');
      const body = await sink.finish();
      check();
      if (body?.length !== total) throw new Error('媒体响应长度不一致');
      return { body, truncated: false };
    } catch (error) {
      failure ??= error;
      stream.destroy();
      try { await sink?.abort(); } catch { /* keep the original failure reason */ }
      throw failure;
    } finally {
      abort?.[Symbol.dispose]();
    }
  }
  return { promise: consume(), cancel };
}
