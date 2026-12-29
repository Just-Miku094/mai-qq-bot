'use strict';

function collectMomentsDraft({
  patch, c, val, chk, dailyWriterPatch, $$, clampInt, parseList, pickedSessionValues, intKeep,
  intKeepPositive
}) {
  const digestChats = pickedSessionValues('cfg-digest-chats-box');
  const briefingChats = pickedSessionValues('cfg-briefing-chats-box');
  patch.groupDigest = {
    ...(c.groupDigest || {}),
    enabled: chk('#cfg-digest-enabled', c.groupDigest?.enabled === true),
    // HH:MM 之外的输入不采纳（"9点半"这类会静默不排程）：退回已保存的值，宁可不改也不存坏值
    time: (() => {
      const raw = String(val('#cfg-digest-time', '') || '').trim();
      return /^([01]?\d|2[0-3]):([0-5]\d)$/.test(raw) ? raw : (c.groupDigest?.time || '09:30');
    })(),
    maxChars: intKeep(val('#cfg-digest-max', c.groupDigest?.maxChars ?? 300), c.groupDigest?.maxChars, 80, 600, 300),
    ...(digestChats ? { chats: digestChats } : {})
  };
  patch.adminBriefing = {
    ...(c.adminBriefing || {}),
    enabled: chk('#cfg-briefing-enabled', c.adminBriefing?.enabled === true),
    time: (() => {
      const raw = String(val('#cfg-briefing-time', '') || '').trim();
      return /^([01]?\d|2[0-3]):([0-5]\d)$/.test(raw) ? raw : (c.adminBriefing?.time || '09:30');
    })(),
    maxChars: clampInt(val('#cfg-briefing-max', c.adminBriefing?.maxChars), 80, 600, 300),
    // 不勾 = 空数组 = 所有当前可运行的白名单群（与「群日报」必须显式选群不同）；
    // 列表没渲染出来（null）时不动存量值。
    ...(briefingChats ? { chats: briefingChats } : {})
  };
  patch.dailyMoments = {
    ...(c.dailyMoments || {}),
    enabled: chk('#cfg-moments-enabled', c.dailyMoments?.enabled === true),
    source: ['self', 'group', 'mixed'].includes(String(val('#cfg-moments-source', c.dailyMoments?.source || 'self')))
      ? String(val('#cfg-moments-source', c.dailyMoments?.source || 'self'))
      : 'self',
    useLifeFeed: chk('#cfg-moments-lifefeed', c.dailyMoments?.useLifeFeed === true),
    autoPublish: String(val('#cfg-moments-autopublish', c.dailyMoments?.autoPublish === true ? 'auto' : 'draft')) === 'auto',
    startupCatchup: chk('#cfg-moments-catchup', c.dailyMoments?.startupCatchup !== false),
    hour: clampInt(val('#cfg-moments-hour', c.dailyMoments?.hour), 0, 23, 23),
    minute: clampInt(val('#cfg-moments-minute', c.dailyMoments?.minute), 0, 59, 30),
    scheduleWindows: val('#cfg-moments-schedule-mode', 'fixed') === 'windows'
      ? $$('#moment-window-rows .moment-window-row').map((row) => ({
        start: row.querySelector('.moment-window-start').value,
        end: row.querySelector('.moment-window-end').value,
        count: Number(row.querySelector('.moment-window-count').value)
      }))
      : null,
    intervalDays: (() => {
      const picked = val('#cfg-moments-interval', String(c.dailyMoments?.intervalDays || 1));
      return picked === 'custom'
        ? clampInt(val('#cfg-moments-interval-custom', c.dailyMoments?.intervalDays), 1, 30, 3)
        : clampInt(picked, 1, 30, 1);
    })(),
    minMessagesPerGroup: clampInt(
      val('#cfg-moments-min-messages', c.dailyMoments?.minMessagesPerGroup),
      0, 100, 3
    ),
    maxGroups: clampInt(val('#cfg-moments-max-groups', c.dailyMoments?.maxGroups), 1, 50, 12),
    maxMessagesPerGroup: clampInt(
      val('#cfg-moments-max-messages', c.dailyMoments?.maxMessagesPerGroup),
      5, 300, 80
    ),
    maxPromptChars: intKeepPositive(
      val('#cfg-moments-max-prompt', c.dailyMoments?.maxPromptChars ?? 120000),
      c.dailyMoments?.maxPromptChars, 20000, 500000, 120000
    ),
    allowImages: chk('#cfg-moments-images', c.dailyMoments?.allowImages !== false),
    maxImages: clampInt(val('#cfg-moments-max-images', c.dailyMoments?.maxImages), 0, 4, 1),
    visibility: (() => {
      const picked = Number(val('#cfg-moments-visibility', c.dailyMoments?.visibility ?? 4));
      return [1, 4, 16, 64, 128].includes(picked) ? picked : 4;
    })(),
    targetUins: parseList(val('#cfg-moments-target-uins',
      (Array.isArray(c.dailyMoments?.targetUins) ? c.dailyMoments.targetUins : []).join(',')))
      .map(Number).filter((id) => Number.isInteger(id) && id >= 10000 && id <= 999999999999999).slice(0, 200),
    maxResearchCalls: clampInt(
      val('#cfg-moments-research', c.dailyMoments?.maxResearchCalls),
      0, 10, 4
    ),
    maxRounds: clampInt(val('#cfg-moments-rounds', c.dailyMoments?.maxRounds), 2, 16, 8)
  };
  const writer = dailyWriterPatch();
  if (writer) patch.dailyMoments.writer = writer;
  else delete patch.dailyMoments.writer;
}

export { collectMomentsDraft };
