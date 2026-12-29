'use strict';

function collectPlatformDraft({
  patch, c, val, chk, state, ALL_GATE_KEYS, QUOTA_ROWS, gateCheckboxId, gateDefaultOn,
  privateFileMaxKiBValue, numKeep
}) {
  // 「正在输入」控件在本页、配置键在 send 段：updateConfig 是 deepMerge，
  // 只带这一个键不会碰 send 段的其他字段。
  patch.send = {
    typingIndicator: chk('#cfg-typing', c.send?.typingIndicator !== false)
  };
  // 平台能力开关：与 DEFAULT_CONFIG.platform 一一对应，
  // 缺控件时按已保存值回退（旧页面/旧存档不会把开关误抹）。
  const platform = { ...c.platform };
  // 门控键（读/写分开的 15 项）：键名表与渲染同一份（platform.js）。
  // 缺控件时按已保存值回退、没存过就按内置默认取向 —— 渲染失败也不会把开关抹成默认。
  for (const key of ALL_GATE_KEYS) {
    const saved = typeof c.platform?.[key] === 'boolean' ? c.platform[key] : gateDefaultOn(key);
    platform[key] = chk(`#${gateCheckboxId(key)}`, saved);
  }
  // 音色（下拉；列表由 platform.js 异步补全）：缺控件时按已保存值回退
  platform.qqVoiceCharacter = String(val('#cfg-platform-voicechar', c.platform?.qqVoiceCharacter || '')).trim();
  platform.privateFileMaxKiB = privateFileMaxKiBValue(Number(val('#cfg-platform-privatefilemaxkib', privateFileMaxKiBValue(c.platform?.privateFileMaxKiB))));
  // 写入闸门上限：**留空/非法 = 不写这一项**，让服务端的内置默认真正生效。
  // （原来写的是 ui 里那份 dflt —— 那是第二份真源：服务端以后收紧默认值，
  //   点过一次保存的实例就会把旧数字固化进 config，永远不跟着变。2026-10-07 审计 P2）
  // 用 __replace__ 整表替换：这样"清空输入框"能把 config 里那一项**真删掉**（回落默认），
  // 而不是留在那里让旧值继续生效。
  // 取整与服务端 platformQuotaLimit 同口径：夹到 1~200、向下取整（0<n<1 也不许变成 0 ——
  // 闸门内部把 0 当"不限量"）。
  const quotas = {};
  for (const [key] of QUOTA_ROWS) {
    const raw = String(val(`#cfg-platform-quota-${key}`, '')).trim();
    const n = Number(raw);
    if (!raw || !Number.isFinite(n) || n <= 0) continue;
    quotas[key] = Math.max(1, Math.min(200, Math.floor(n)));
  }
  platform.quotas = { __replace__: quotas };
  // 按群覆盖：草稿（platform.js 维护，切群不丢）里所有群的改动一次提交。
  // __replace__ 是必须的 —— 普通深合并删不掉"被清空的群"。
  // 草稿只在编辑器真渲染过之后才存在（白名单为空 / 渲染失败时它没有）：
  // 那种情况回落到已保存值，别拿空表把用户之前的覆盖悄悄清掉。
  const perGroupDraft = state.platformPerGroupDraft
    ?? (c.platform?.perGroup && typeof c.platform.perGroup === 'object' ? c.platform.perGroup : {});
  platform.perGroup = { __replace__: structuredClone(perGroupDraft) };
  // 全局行为开关（不属于工具门控）：已读标记 / 日报卡片仍走全局
  platform.readReceipts = chk('#cfg-platform-readreceipts', c.platform?.readReceipts === true);
  platform.forwardCards = chk('#cfg-platform-forwardcards', c.platform?.forwardCards !== false);
  patch.platform = platform;
  // 插件宿主高级项：只提交这几个键，不整段替换 plugins（避免把 enabledIds 等现场状态覆盖掉）。
  // requireIsolation 保持配置默认的 fail-closed，不在界面提供关闭。
  patch.plugins = {
    limits: {
      memoryMb: numKeep(val('#cfg-plugin-memory', c.plugins?.limits?.memoryMb ?? 128), c.plugins?.limits?.memoryMb, 32, 1024, 128),
      callsPerMinute: numKeep(val('#cfg-plugin-calls', c.plugins?.limits?.callsPerMinute ?? 120), c.plugins?.limits?.callsPerMinute, 10, 1000, 120),
      concurrency: numKeep(val('#cfg-plugin-concurrency', c.plugins?.limits?.concurrency ?? 4), c.plugins?.limits?.concurrency, 1, 32, 4),
      diskMb: numKeep(val('#cfg-plugin-disk', c.plugins?.limits?.diskMb ?? 256), c.plugins?.limits?.diskMb, 8, 4096, 256),
      totalMemoryMb: numKeep(val('#cfg-plugin-total-memory', c.plugins?.limits?.totalMemoryMb ?? 0), c.plugins?.limits?.totalMemoryMb, 0, 8192, 0)
    },
    networkIsolation: chk('#cfg-plugin-netiso', c.plugins?.networkIsolation !== false),
    requireNetworkIsolation: chk('#cfg-plugin-requirenetiso', c.plugins?.requireNetworkIsolation === true)
  };
}

export { collectPlatformDraft };
