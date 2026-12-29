'use strict';

function collectConversationDraft({ patch, c, val, chk, $, clampInt, numKeep, intKeep, intKeepPositive }) {
  let wakeDelayMinMs = clampInt(
    val('#cfg-wakedelay-min', c.wakeDelayMinMs ?? c.wakeDelayMs),
    0, 20000, 8000
  );
  let wakeDelayMaxMs = clampInt(
    val('#cfg-wakedelay-max', c.wakeDelayMaxMs ?? c.wakeDelayMs),
    0, 20000, 12000
  );
  if (wakeDelayMinMs > wakeDelayMaxMs) {
    [wakeDelayMinMs, wakeDelayMaxMs] = [wakeDelayMaxMs, wakeDelayMinMs];
  }
  patch.wakeDelayMinMs = wakeDelayMinMs;
  patch.wakeDelayMaxMs = wakeDelayMaxMs;
  patch.wakeDelayMs = Math.round((wakeDelayMinMs + wakeDelayMaxMs) / 2);
  patch.drainDelayMs = numKeep(val('#cfg-draindelay', c.drainDelayMs), c.drainDelayMs, 0, 600000, 1200);
  patch.directWakeDelayMs = intKeep(val('#cfg-direct-wake-delay', c.directWakeDelayMs ?? 300), c.directWakeDelayMs ?? 300, 0, 5000, 300);
  patch.burstMergeDelayMs = intKeep(val('#cfg-burst-merge-delay', c.burstMergeDelayMs ?? 1200), c.burstMergeDelayMs ?? 1200, 0, 5000, 1200);
  patch.maxBatchWaitMs = intKeepPositive(val('#cfg-max-batch-wait', c.maxBatchWaitMs ?? 20000), c.maxBatchWaitMs, 100, 20000, 20000);
  patch.maxConcurrentRuns = Number(val('#cfg-maxruns', c.maxConcurrentRuns)) || 2;
  patch.conversation = {
    ...(c.conversation || {}),
    mode: val('#cfg-conversation-mode', c.conversation?.mode || 'legacy'),
    unifiedMode: chk('#cfg-conversation-unified', c.conversation?.unifiedMode !== false),
    groupModes: {
      __replace__: (() => {
        try { return JSON.parse($('#conversation-group-json')?.value || '{}'); } catch { return {}; }
      })()
    },
    burstMergeEnabled: chk('#cfg-burst-merge-enabled', c.conversation?.burstMergeEnabled !== false),
    recallSyncEnabled: chk('#cfg-recall-sync-enabled', c.conversation?.recallSyncEnabled !== false),
    continuationWindowMs: clampInt(
      val('#cfg-cont-window', (c.conversation?.continuationWindowMs ?? 180000) / 1000),
      10, 1800, 180
    ) * 1000,
    threadTtlMs: clampInt(
      val('#cfg-thread-ttl', (c.conversation?.threadTtlMs ?? 1800000) / 60000),
      5, 1440, 30
    ) * 60000,
    continuationContextCount: clampInt(
      val('#cfg-cont-history', c.conversation?.continuationContextCount),
      1, 500, 100
    ),
    silentIdleMs: clampInt(
      val('#cfg-life-silent', (c.conversation?.silentIdleMs ?? 300000) / 60000),
      1, 60, 5
    ) * 60000,
    activeIdleMs: clampInt(
      val('#cfg-life-active', (c.conversation?.activeIdleMs ?? 1200000) / 60000),
      1, 120, 20
    ) * 60000,
    hardLifetimeMs: clampInt(
      val('#cfg-life-hard', (c.conversation?.hardLifetimeMs ?? 1800000) / 60000),
      5, 240, 30
    ) * 60000,
    rolloverArmedMs: clampInt(
      val('#cfg-life-rollover', (c.conversation?.rolloverArmedMs ?? 600000) / 60000),
      1, 60, 10
    ) * 60000,
    lifecycleContextCount: clampInt(
      val('#cfg-life-history', c.conversation?.lifecycleContextCount),
      1, 500, 100
    ),
    lifecycleRolloverInputTokens: clampInt(
      val('#cfg-life-tokens', c.conversation?.lifecycleRolloverInputTokens),
      5000, 500000, 32000
    ),
    maxTranscriptChars: clampInt(
      val('#cfg-life-chars', c.conversation?.maxTranscriptChars),
      20000, 1000000, 240000
    ),
    replyGuardEnabled: chk('#cfg-reply-guard', c.conversation?.replyGuardEnabled !== false),
    pokeReplyEnabled: chk('#cfg-poke-reply', c.conversation?.pokeReplyEnabled !== false)
  };
}

function collectDeliveryDraft({ patch, c, val, chk, clampInt, numKeep }) {
  patch.pacing = {
    ...(c.pacing || {}),
    enabled: chk('#cfg-pacing-enabled', c.pacing?.enabled === true),
    defaultWakeMinutes: clampInt(val('#cfg-pacing-default', c.pacing?.defaultWakeMinutes ?? 20), 1, 240, 20),
    minWakeMinutes: clampInt(val('#cfg-pacing-min', c.pacing?.minWakeMinutes ?? 5), 1, 240, 5),
    maxSilenceMinutes: clampInt(val('#cfg-pacing-max', c.pacing?.maxSilenceMinutes ?? 45), 1, 240, 45),
    instantOnMention: chk('#cfg-pacing-instant', c.pacing?.instantOnMention !== false)
  };
  patch.send = {
    ...c.send,
    minGapMs: Number(val('#cfg-mingap', c.send?.minGapMs)) || 1000,
    maxGapMs: Number(val('#cfg-maxgap', c.send?.maxGapMs)) || 3000,
    // 回退值必须与 config.js 的 DEFAULT_CONFIG.send.maxPerMinute 一致（80）
    maxPerMinute: Number(val('#cfg-maxpermin', c.send?.maxPerMinute)) || 80,
    maxPerHour: Number(val('#cfg-maxperhour', c.send?.maxPerHour)) || 500,
    byLengthMs: numKeep(val('#cfg-bylength', c.send?.byLengthMs), c.send?.byLengthMs, 0, 1000, 20),
    hardSplitAt: Number(val('#cfg-hardsplit', c.send?.hardSplitAt)) || 0
    // typingIndicator 的控件在「平台能力」页 → 由下面 sec === 'platform' 的块负责保存；
    // 这里靠 ...c.send 原样带过，不读别的分区的控件
  };
}

export { collectConversationDraft, collectDeliveryDraft };
