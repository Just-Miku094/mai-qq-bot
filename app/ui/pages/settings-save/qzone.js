'use strict';

function collectQzoneDraft({ patch, c, val, chk, clampInt, intKeepPositive }) {
  patch.qzoneInteractions = {
    ...(c.qzoneInteractions || {}),
    enabled: chk('#cfg-qzi-enabled', c.qzoneInteractions?.enabled === true),
    startupCatchup: chk('#cfg-qzi-catchup', c.qzoneInteractions?.startupCatchup === true),
    // 两个都空 = 全天；只填一个或格式不对时保留原值，避免一次误保存把时段清掉。
    activeHours: (() => {
      const start = String(val('#cfg-qzi-active-start', c.qzoneInteractions?.activeHours?.start || '')).trim();
      const end = String(val('#cfg-qzi-active-end', c.qzoneInteractions?.activeHours?.end || '')).trim();
      if (!start && !end) return null;
      const valid = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
      if (!valid(start) || !valid(end) || start === end) return c.qzoneInteractions?.activeHours ?? null;
      return { start, end };
    })(),
    feedIntervalMinutes: clampInt(
      val('#cfg-qzi-feed-interval', c.qzoneInteractions?.feedIntervalMinutes),
      5, 1440, 60
    ),
    replyIntervalMinutes: clampInt(
      val('#cfg-qzi-reply-interval', c.qzoneInteractions?.replyIntervalMinutes),
      1, 1440, 5
    ),
    ...(() => {
      // 随机间隔：两端都填才生效，否则置 null；最短 > 最长时交换。
      const pair = (minSel, maxSel, lo, oldMin, oldMax) => {
        const a = String(val(minSel, oldMin ?? '')).trim();
        const b = String(val(maxSel, oldMax ?? '')).trim();
        if (a === '' || b === '') return [null, null];
        const x = clampInt(a, lo, 1440, lo);
        const y = clampInt(b, lo, 1440, lo);
        return x <= y ? [x, y] : [y, x];
      };
      const q0 = c.qzoneInteractions || {};
      const [fMin, fMax] = pair('#cfg-qzi-feed-min', '#cfg-qzi-feed-max', 5, q0.feedIntervalMinMinutes, q0.feedIntervalMaxMinutes);
      const [rMin, rMax] = pair('#cfg-qzi-reply-min', '#cfg-qzi-reply-max', 1, q0.replyIntervalMinMinutes, q0.replyIntervalMaxMinutes);
      const skip = Number(val('#cfg-qzi-skip', q0.skipProbability ?? 0));
      return {
        feedIntervalMinMinutes: fMin, feedIntervalMaxMinutes: fMax,
        replyIntervalMinMinutes: rMin, replyIntervalMaxMinutes: rMax,
        skipProbability: Number.isFinite(skip) ? Math.min(0.9, Math.max(0, skip)) : 0
      };
    })(),
    feedFetchCount: clampInt(
      val('#cfg-qzi-feed-count', c.qzoneInteractions?.feedFetchCount),
      1, 50, 30
    ),
    ownPostCount: clampInt(
      val('#cfg-qzi-own-count', c.qzoneInteractions?.ownPostCount),
      1, 30, 10
    ),
    maxAgeHours: clampInt(
      val('#cfg-qzi-max-age', c.qzoneInteractions?.maxAgeHours),
      1, 720, 72
    ),
    maxBatchItems: clampInt(
      val('#cfg-qzi-batch-items', c.qzoneInteractions?.maxBatchItems),
      1, 50, 20
    ),
    allowLikes: chk('#cfg-qzi-likes', c.qzoneInteractions?.allowLikes !== false),
    allowComments: chk('#cfg-qzi-comments', c.qzoneInteractions?.allowComments !== false),
    allowReplies: chk('#cfg-qzi-replies', c.qzoneInteractions?.allowReplies !== false),
    maxLikesPerRun: clampInt(
      val('#cfg-qzi-max-likes', c.qzoneInteractions?.maxLikesPerRun),
      0, 20, 3
    ),
    maxCommentsPerRun: clampInt(
      val('#cfg-qzi-max-comments', c.qzoneInteractions?.maxCommentsPerRun),
      0, 10, 2
    ),
    maxRepliesPerRun: clampInt(
      val('#cfg-qzi-max-replies', c.qzoneInteractions?.maxRepliesPerRun),
      0, 20, 5
    ),
    commentMaxChars: clampInt(
      val('#cfg-qzi-comment-chars', c.qzoneInteractions?.commentMaxChars),
      5, 200, 60
    ),
    replyMaxChars: clampInt(
      val('#cfg-qzi-reply-chars', c.qzoneInteractions?.replyMaxChars),
      5, 200, 60
    ),
    actionDelayMinMs: clampInt(
      val('#cfg-qzi-delay-min', c.qzoneInteractions?.actionDelayMinMs),
      0, 10000, 700
    ),
    actionDelayMaxMs: clampInt(
      val('#cfg-qzi-delay-max', c.qzoneInteractions?.actionDelayMaxMs),
      0, 15000, 1800
    ),
    maxDecisionRounds: intKeepPositive(
      val('#cfg-qzi-decision-rounds', c.qzoneInteractions?.maxDecisionRounds ?? 3),
      c.qzoneInteractions?.maxDecisionRounds, 1, 5, 3
    )
  };
}

export { collectQzoneDraft };
