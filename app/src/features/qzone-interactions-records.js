export function defaultState() {
  return {
    version: 1,
    accountId: '',
    feedInitializedAt: 0,
    replyInitializedAt: 0,
    lastFeedPollAt: 0,
    lastReplyPollAt: 0,
    feeds: [],
    comments: [],
    watchedPosts: [],
    runs: []
  };
}

export function normalizeState(raw) {
  const fallback = defaultState();
  const state = raw && typeof raw === 'object' ? raw : {};
  for (const key of ['feeds', 'comments', 'watchedPosts', 'runs']) {
    if (!Array.isArray(state[key])) state[key] = fallback[key];
  }
  state.version = 1;
  // 2026-10-06 复审 P2：持久化状态绑定账号（详见 runRound 里的闸门）。旧状态文件没有该字段
  // 时保持空串，首次运行回填当前 selfId。
  state.accountId = String(state.accountId || '');
  state.feedInitializedAt = Number(state.feedInitializedAt) || 0;
  state.replyInitializedAt = Number(state.replyInitializedAt) || 0;
  state.lastFeedPollAt = Number(state.lastFeedPollAt) || 0;
  state.lastReplyPollAt = Number(state.lastReplyPollAt) || 0;
  state.nextFeedPollAt = Number(state.nextFeedPollAt) || 0;
  state.nextReplyPollAt = Number(state.nextReplyPollAt) || 0;
  return state;
}

export function hasKey(items, key) {
  return items.some((item) => item.key === key);
}

export function isReplyCandidate(post, comment, root, selfId) {
  const directedToSelf = String(comment.targetUin || '') === selfId
    || String(root?.uin || '') === selfId;
  return (!comment.parentTid && String(post.uin) === selfId) || directedToSelf;
}
