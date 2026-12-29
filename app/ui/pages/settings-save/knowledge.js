'use strict';

function collectKnowledgeDraft({ patch, c, val, chk, clampInt }) {
  patch.knowledge = {
    ...(c.knowledge || {}),
    enabled: chk('#cfg-knowledge-enabled', c.knowledge?.enabled === true),
    dir: String(val('#cfg-knowledge-dir', c.knowledge?.dir || '')).trim(),
    maxResults: clampInt(val('#cfg-knowledge-maxresults', c.knowledge?.maxResults ?? 4), 1, 10, 4),
    chunkChars: clampInt(val('#cfg-knowledge-chunk', c.knowledge?.chunkChars ?? 900), 200, 4000, 900),
    overlapChars: clampInt(val('#cfg-knowledge-overlap', c.knowledge?.overlapChars ?? 120), 0, 2000, 120)
  };
}

function collectMemoryDraft({ patch, c, val, chk, memThreshold, intKeepPositive }) {
  patch.memory = {
    ...(c.memory || {}),
    consolidateEnabled: chk('#cfg-mem-consolidate', c.memory?.consolidateEnabled !== false),
    handoffEnabled: chk('#cfg-mem-handoff', c.memory?.handoffEnabled !== false),
    handoffTtlMinutes: intKeepPositive(val('#cfg-mem-handoff-ttl', c.memory?.handoffTtlMinutes ?? 1440), c.memory?.handoffTtlMinutes, 5, 10080, 1440),
    handoffMaxChars: intKeepPositive(val('#cfg-mem-handoff-max', c.memory?.handoffMaxChars ?? 4000), c.memory?.handoffMaxChars, 500, 12000, 4000),
    useChatModel: chk('#cfg-mem-usechat', c.memory?.useChatModel !== false),
    provider: val('#cfg-mem-provider', c.memory?.provider || '').trim(),
    model: val('#cfg-mem-model', c.memory?.model || '').trim(),
    consolidateMinIntervalMs: Number(val('#cfg-mem-interval', c.memory?.consolidateMinIntervalMs ?? 21600000)) || 21600000,
    // 发现新人的门槛：这两项决定"聊天多但零印象"的人能不能进记忆
    discoverMinMessages: memThreshold(val('#cfg-mem-discover-min', c.memory?.discoverMinMessages ?? 20), c.memory?.discoverMinMessages, 500, 20),
    discoverMaxMembers: memThreshold(val('#cfg-mem-discover-max', c.memory?.discoverMaxMembers ?? 3), c.memory?.discoverMaxMembers, 20, 3),
    maxImpressionsPerPerson: Math.max(5, Math.min(200, Number(val('#cfg-mem-max-per-person', c.memory?.maxImpressionsPerPerson ?? 50)) || 50)),
    impressionRetentionDays: Math.max(0, Math.min(3650, Number(val('#cfg-mem-retention-days', c.memory?.impressionRetentionDays ?? 0)) || 0)),
    // #13 记忆可见性：默认 global + 不隐藏 = 历史行为
    visibility: {
      mode: val('#cfg-mem-visibility', c.memory?.visibility?.mode === 'perChat' ? 'perChat' : 'global'),
      hidePrivateInGroup: chk('#cfg-mem-hideprivate', c.memory?.visibility?.hidePrivateInGroup === true)
    },
    privateSharedContext: chk('#cfg-mem-private-shared', c.memory?.privateSharedContext === true),
    crossScopeSharedContext: chk('#cfg-mem-cross-scope-shared', c.memory?.crossScopeSharedContext === true)
  };
}

export { collectKnowledgeDraft, collectMemoryDraft };
