// Record only completed automatic projections. No cards, message IDs or user strings enter these counters.
const totals = { searches: 0, candidates: 0, selected: 0, excerpts: 0, verified: 0 };

export function recordProjection(count, rendered, excerpt, quantity) {
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(rendered)
    || rendered < 0 || rendered > count) return;
  totals.searches++;
  totals.candidates += count;
  totals.selected += rendered;
  if (rendered && excerpt === true) totals.excerpts++;
  if (rendered && quantity === true) totals.verified++;
}

export function projectionStats() {
  return { ...totals };
}
