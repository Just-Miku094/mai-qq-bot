// The bucket after the last finite bound is open. Never approximate that tail with an average.
export const boundsMs = Object.freeze([1, 5, 10, 25, 50, 100, 250, 500, 1000, 2000, 4000, 8000, 15000, 30000, 60000]);

export function latencyHistogram() {
  const buckets = new Array(boundsMs.length + 1).fill(0);
  let count = 0;
  return {
    add(ms) {
      if (!Number.isFinite(ms) || ms < 0) return;
      const i = boundsMs.findIndex(bound => ms <= bound);
      buckets[i < 0 ? boundsMs.length : i]++;
      count++;
    },
    snapshot() {
      let rank = Math.ceil(count * 0.95);
      let index = 0;
      while (index < boundsMs.length && rank > buckets[index]) rank -= buckets[index++];
      return {
        buckets: buckets.slice(),
        p95Ms: count ? boundsMs[index] ?? null : null,
        overflow: index === boundsMs.length
      };
    }
  };
}
