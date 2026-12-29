'use strict';

function collectMessageTypesDraft({ patch, c, val, chk, intKeepPositive }) {
  // 四个开关都在这一页（默认 true，缺值按 true 回落 —— 与 DEFAULT_CONFIG 同口径）
  patch.messageTypes = {
    expandForward: chk('#cfg-expand-forward', c.messageTypes?.expandForward !== false),
    videoFrames: chk('#cfg-video-frames', c.messageTypes?.videoFrames !== false),
    images: chk('#cfg-mt-images', c.messageTypes?.images !== false),
    stickers: chk('#cfg-mt-stickers', c.messageTypes?.stickers !== false),
    enrichTimeoutMs: intKeepPositive(
      val('#cfg-mt-enrich-timeout', c.messageTypes?.enrichTimeoutMs ?? 5000),
      c.messageTypes?.enrichTimeoutMs, 200, 15000, 5000
    )
  };
}

function collectMuteDraft({ patch, c, val, chk, intKeepPositive }) {
  const m = c.mute || {};
  patch.mute = {
    enabled: chk('#cfg-mute-enabled', m.enabled === true),
    dryRun: chk('#cfg-mute-dryrun', m.dryRun !== false),
    maxMinutes: intKeepPositive(val('#cfg-mute-max', m.maxMinutes ?? 60), m.maxMinutes, 1, 1440, 60),
    cooldownMinutes: intKeepPositive(val('#cfg-mute-cooldown', m.cooldownMinutes ?? 360), m.cooldownMinutes, 1, 10080, 360),
    dailyLimit: intKeepPositive(val('#cfg-mute-daily', m.dailyLimit ?? 3), m.dailyLimit, 1, 20, 3)
  };
}

function collectTokenSaverDraft({ patch, c, $ }) {
  const picked = $('input[name="token-saver-mode"]:checked')?.value;
  patch.tokenSaver = {
    mode: ['off', 'balanced', 'aggressive'].includes(picked) ? picked : (c.tokenSaver?.mode || 'off')
  };
}

function collectTimeControlDraft({ patch, chk, state }) {
  patch.timeControl = {
    ...structuredClone(state.timeControlDraft),
    enabled: chk('#tc-enabled'),
    overrides: { __replace__: structuredClone(state.timeControlDraft.overrides) }
  };
}

export { collectMessageTypesDraft, collectMuteDraft, collectTokenSaverDraft, collectTimeControlDraft };
