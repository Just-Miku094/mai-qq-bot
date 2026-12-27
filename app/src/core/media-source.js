// One source lease covers the final response, probe and every conversion attempt.
// Download deadlines apply only to transport. Withdrawal and drain also cover the consumer.
import { mediaDownload } from './media-budget.js';
import { withMediaSpool } from './media-spool.js';

export function useMediaSource(signal, kind, fetch, consume) {
  return withMediaSpool({ signal, kind }, async createSink => {
    const file = await mediaDownload(signal, (deadline, reserveBytes) =>
      fetch(deadline, reserveBytes, createSink));
    signal?.throwIfAborted();
    return consume(file);
  });
}
