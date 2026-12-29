'use strict';

function collectStoreDraft({
  patch, c, val, chk, $, IO_PROFILES, clampInt, sliderToTierUI, numKeep, intKeepPositive
}) {
  // 读取历史档位（替代原来的「最多条数 + 字符预算」两个固定值）
  patch.store = {
    ...(c.store || {}),
    // 档位 = 滑条位置换算（唯一真相是滑条的实时 value）。
    // 后端 updateConfig 还会用 tier-slider.js 再权威换算一次，双保险。
    contextTier: (() => {
      const sl = $('#ctx-tier-slider');
      const pos = sl ? Number(sl.value) : (c.store?.contextSliderPos ?? 100);
      return sliderToTierUI(pos).tier;
    })(),
    // 滑条位置存下来，重开设置页能还原到用户拖动的位置
    contextSliderPos: (() => {
      const sl = $('#ctx-tier-slider');
      return sl ? Number(sl.value) : (c.store?.contextSliderPos ?? 100);
    })(),
    // 3 档概率由滑条位置线性决定（不再让用户单独填数字）
    randomPercent: (() => {
      const sl = $('#ctx-tier-slider');
      const pos = sl ? Number(sl.value) : (c.store?.contextSliderPos ?? 100);
      return sliderToTierUI(pos).randomPercent;
    })(),
    // 下界是 0 不是 1：四个输入框都写着 min="0"，后端也把 0 当合法值（= 不读历史），
    // 夹到 1 会让"填 0"静默变成"读 1 条"，与界面和文档都对不上。
    atCount: clampInt(val('#cfg-atcount', c.store?.atCount), 0, 500, 20),
    keywordCount: clampInt(val('#cfg-kwcount', c.store?.keywordCount), 0, 500, 15),
    keywords: String($('#cfg-keywords')?.value || '')
      .split('\n').map((x) => x.trim()).filter(Boolean),
    blacklistKeywords: (() => {
      const field = $('#cfg-blacklist-keywords');
      return field ? String(field.value).split('\n').map((x) => x.trim()).filter(Boolean)
        : (c.store?.blacklistKeywords || []);
    })(),
    randomCount: clampInt(val('#cfg-randcount', c.store?.randomCount), 0, 500, 8),
    allCount: clampInt(val('#cfg-allcount', c.store?.allCount), 0, 500, 80),
    pastStateMaxChars: clampInt(val('#cfg-pastchars', c.store?.pastStateMaxChars), 100, 100000, 24000),
    contextLayering: {
      ...(c.store?.contextLayering || {}),
      enabled: chk('#cfg-context-layering', c.store?.contextLayering?.enabled !== false),
      maxHistoryMessages: intKeepPositive(
        val('#cfg-context-layer-messages', c.store?.contextLayering?.maxHistoryMessages ?? 24),
        c.store?.contextLayering?.maxHistoryMessages, 1, 500, 24
      ),
      maxHistoryChars: intKeepPositive(
        val('#cfg-context-layer-chars', c.store?.contextLayering?.maxHistoryChars ?? 8000),
        c.store?.contextLayering?.maxHistoryChars, 500, 100000, 8000
      )
    },
    // 统一开关 + 分群滑条表（__replace__：删掉的群设置要真删，深合并做不到）
    unifiedTier: chk('#cfg-unifiedtier', c.store?.unifiedTier !== false),
    // 明确声明语义：滑条上的数字就是概率（后端据此跳过老配置迁移）
    sliderMode: 'probability',
    groupSliderPos: {
      __replace__: (() => { try { return JSON.parse($('#tier-group-json')?.value || '{}'); } catch { return {}; } })()
    },
    maxMessagesPerChat: clampInt(val('#cfg-store-maxmessages', c.store?.maxMessagesPerChat ?? 0), 0, 1000000, 0),
    keepSessionFiles: numKeep(val('#cfg-store-keepsessions', c.store?.keepSessionFiles ?? 2000), c.store?.keepSessionFiles, 0, 100000, 2000),
    // 留档压缩天数与总量上限：显式填 0 是"关闭"，但**清空输入框要保留原值** ——
    // 用 clampInt 会把空串当成 0，等于用户清空一下就把两个磁盘保护同时关掉。
    sessionCompressAfterDays: numKeep(val('#cfg-store-compressdays', c.store?.sessionCompressAfterDays ?? 30), c.store?.sessionCompressAfterDays, 0, 3650, 30),
    sessionMaxTotalMb: numKeep(val('#cfg-store-sessionmb', c.store?.sessionMaxTotalMb ?? 1024), c.store?.sessionMaxTotalMb, 0, 1048576, 1024),
    // 磁盘写入档位：只暴露三个预设，选「自定义」时保持配置文件里的原值
    ...(() => {
      const preset = IO_PROFILES[val('#cfg-store-ioprofile', 'balanced')];
      return preset
        ? { sessionPersistMs: preset.persistMs, sqliteSynchronous: preset.synchronous }
        : {
          // 清空 = 保持原值（不能变成 2000ms：那会把「省 IO」反向改成最费 IO 的 2 秒）
          sessionPersistMs: numKeep(val('#cfg-store-persistms', c.store?.sessionPersistMs ?? 10000), c.store?.sessionPersistMs, 2000, 60000, 10000),
          sqliteSynchronous: String(val('#cfg-store-sqlitesync', c.store?.sqliteSynchronous || 'FULL')).toUpperCase() === 'NORMAL' ? 'NORMAL' : 'FULL'
        };
    })()
  };
}

function collectFailureNoticeDraft({ patch, c, val, chk, intKeepPositive }) {
  // 注：老字段 pastStateLimit 已无读取方；pastStateMaxChars 仍在用（prompt.js 读它夹"过去
  // 状态"上限）—— 别误删。这里不再做 delete：patch 只是发给服务端的合并片段，
  // updateConfig 是深合并，删 patch 里的字段清不掉已存值（2026-10-12 审查：原来的两行
  // delete 就是这种无效代码）
  patch.failureNotice = {
    ...(c.failureNotice || {}),
    enabled: chk('#cfg-failure-notice', c.failureNotice?.enabled !== false),
    cooldownMinutes: intKeepPositive(
      val('#cfg-failure-notice-cooldown', c.failureNotice?.cooldownMinutes ?? 8),
      c.failureNotice?.cooldownMinutes, 1, 240, 8
    )
  };
}

export { collectStoreDraft, collectFailureNoticeDraft };
