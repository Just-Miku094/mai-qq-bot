// A transport epoch owns work in progress. Completed sends are tied to the
// account and the exact local row, so reconnecting the same account is safe.
const clients = new WeakMap();
const TARGET_LIMIT = 4096;

export function accountId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : '';
}

export function targetMessageId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value !== 0 ? String(value) : '';
  return typeof value === 'string' && /^-?[1-9]\d{0,19}$/.test(value) ? value : '';
}

function verifiedAccount(onebot) {
  if ('connected' in onebot && onebot.connected !== true) return '';
  const id = accountId(onebot.selfId);
  // Adapters without a separate verification stage supply their own selfId.
  if ('verifiedSelfId' in onebot && accountId(onebot.verifiedSelfId) !== id) return '';
  return id;
}

export function observeOwnership(onebot, status) {
  if (!onebot || typeof onebot !== 'object') return null;
  let state = clients.get(onebot);
  if (!state) {
    state = { offline: false, epoch: null, targets: new Map() };
    clients.set(onebot, state);
  }
  if (typeof status?.connected === 'boolean') state.offline = !status.connected;
  const account = state.offline ? '' : verifiedAccount(onebot);
  const previous = state.epoch;
  if (previous && account === previous.owner.account && previous.socket === onebot.socket) return previous.owner;

  state.epoch = null;
  if (account) {
    const controller = new AbortController();
    const owner = Object.freeze({
      account,
      signal: controller.signal,
      current: () => !controller.signal.aborted && observeOwnership(onebot) === owner
    });
    state.epoch = { owner, controller, socket: onebot.socket };
  }
  // Abort listeners can synchronously re-enter and must never see the old epoch.
  previous?.controller.abort();
  return state.epoch?.owner ?? null;
}

export function captureOwnership(onebot, event) {
  const owner = observeOwnership(onebot);
  if (event?.self_id != null && accountId(event.self_id) !== owner?.account) return null;
  return owner;
}

function targetKey(chatKey, stored) {
  if (!stored || stored.crossChat || stored.chatKey !== chatKey || !/^group:[1-9]\d{0,19}$/.test(chatKey)
      || stored.self !== true || stored.senderId !== 'self' || !['message', 'face'].includes(stored.eventKind)
      || !Number.isSafeInteger(stored.id) || stored.id <= 0 || !Number.isFinite(stored.ts)
      || typeof stored.mid !== 'string' || !targetMessageId(stored.mid)) return null;
  return chatKey + '/' + stored.mid;
}

export function invalidateSelfTarget(onebot, chatKey, mid) {
  clients.get(onebot)?.targets.delete(chatKey + '/' + mid);
}

// Only callers witnessing an original send/echo may create a proof. In
// particular, appendSelf may return a historical row or even another chat.
export function recordSelfTarget(onebot, owner, chatKey, stored) {
  const key = targetKey(chatKey, stored);
  if (!key || stored.duplicate || !owner || observeOwnership(onebot) !== owner) return false;
  const { targets } = clients.get(onebot);
  if (targets.has(key)) {
    // A reused platform ID after local retention is ambiguous, even if both
    // rows happened to be authored by this account.
    if (ownsSelfTarget(onebot, owner, chatKey, stored)) return true;
    targets.delete(key);
    return false;
  }
  targets.set(key, { account: owner.account, id: stored.id, ts: stored.ts, kind: stored.eventKind });
  if (targets.size > TARGET_LIMIT) targets.delete(targets.keys().next().value);
  return true;
}

export function ownsSelfTarget(onebot, owner, chatKey, stored) {
  const key = targetKey(chatKey, stored);
  if (!key || !owner || observeOwnership(onebot) !== owner) return false;
  const proof = clients.get(onebot).targets.get(key);
  return proof?.account === owner.account && proof.id === stored.id && proof.ts === stored.ts
    && proof.kind === stored.eventKind;
}
