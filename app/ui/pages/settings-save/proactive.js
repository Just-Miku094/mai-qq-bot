'use strict';

function collectProactiveDraft({ patch, c, val, chk, $$, numKeep, intKeepPositive, isClock }) {
  patch.proactive = {
    ...c.proactive,
    enabled: chk('#cfg-proactive', !!c.proactive?.enabled),
    checkIntervalMinMs: Math.round(numKeep(
      val('#cfg-pro-min', (Number(c.proactive?.checkIntervalMinMs) || 1800000) / 60000),
      (Number(c.proactive?.checkIntervalMinMs) || 1800000) / 60000, 1, 1440, 30
    ) * 60000),
    checkIntervalMaxMs: Math.round(numKeep(
      val('#cfg-pro-max', (Number(c.proactive?.checkIntervalMaxMs) || 5400000) / 60000),
      (Number(c.proactive?.checkIntervalMaxMs) || 5400000) / 60000, 2, 1440, 90
    ) * 60000),
    probability: numKeep(val('#cfg-pro-prob', (Number(c.proactive?.probability) || 0) * 100), (Number(c.proactive?.probability) || 0) * 100, 0, 100, 25) / 100,
    // 后端按 max(300000, …) 收口；这里同口径，避免界面显示 2 分钟、实际按 5 分钟算
    idleThresholdMs: Math.round(numKeep(
      val('#cfg-pro-idle', (Number(c.proactive?.idleThresholdMs) || 1800000) / 60000),
      (Number(c.proactive?.idleThresholdMs) || 1800000) / 60000, 5, 1440, 30
    ) * 60000),
    // 默认 true（与升级前行为一致）：没这个控件时才退回已保存配置
    followUpEnabled: chk('#cfg-pro-followup', c.proactive?.followUpEnabled !== false),
    followUpDelayMinutes: intKeepPositive(
      val('#cfg-pro-followup-delay', c.proactive?.followUpDelayMinutes ?? 10),
      c.proactive?.followUpDelayMinutes, 1, 120, 10
    ),
    followUpCooldownMinutes: intKeepPositive(
      val('#cfg-pro-followup-cooldown', c.proactive?.followUpCooldownMinutes ?? 20),
      c.proactive?.followUpCooldownMinutes, 1, 240, 20
    ),
    selfWakeEnabled: chk('#cfg-pro-selfwake', c.proactive?.selfWakeEnabled !== false),
    // 范围：群聊默认 true（升级前行为），私聊默认 false（主动私聊需显式打开）；
    // 控件缺失时都按已保存值回退。
    groupEnabled: chk('#cfg-pro-group', c.proactive?.groupEnabled !== false),
    privateEnabled: chk('#cfg-pro-private', c.proactive?.privateEnabled === true),
    scopeMode: val('#cfg-pro-mode', c.proactive?.scopeMode === 'perChat' ? 'perChat' : 'shared') === 'perChat' ? 'perChat' : 'shared',
    perChatMaxPerTick: Math.round(numKeep(
      val('#cfg-pro-per-max', Number(c.proactive?.perChatMaxPerTick) || 2),
      Number(c.proactive?.perChatMaxPerTick) || 2, 1, 10, 2
    )),
    // 时段：空列表 = 全天；结束允许 24:00；格式不对直接拒绝保存，不静默丢掉用户刚填的值。
    activeHours: {
      windows: (() => {
        const rows = $$('#pro-windows .pro-window').map((row) => ({
          start: String(row.querySelector('.pro-start')?.value ?? '').trim(),
          end: String(row.querySelector('.pro-end')?.value ?? '').trim()
        })).filter((window) => window.start || window.end);
        for (const window of rows) {
          if (!isClock(window.start) || !isClock(window.end, { end: true })) {
            throw new Error('主动发言时段格式不对：开始/结束用 HH:MM，结束可以填 24:00');
          }
          if (window.start === window.end) {
            throw new Error('主动发言时段的开始和结束不能相同；要全天就别加时段');
          }
        }
        return rows;
      })()
    }
  };
}

export { collectProactiveDraft };
