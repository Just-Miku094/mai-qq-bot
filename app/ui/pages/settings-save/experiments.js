'use strict';

function collectExperimentsDraft({ patch, c, chk, identityPilotSettingsPatch }) {
  // 扩展会提升或移走部分卡片。缺席、退役的控件无权改写已保存的授权。
  const active = selector => document.querySelector(selector + ':not(:disabled)');
  const friend = active('#cfg-auto-friend-enabled');
  const slang = active('#cfg-slang-pilot-enabled');
  const incident = document.querySelector('#cfg-incident-pilot-enabled');
  if (document.querySelector('#cfg-identity-pilot-enabled')) {
    const autoFriendEnabled = friend && chk('#cfg-auto-friend-enabled');
    const enabled = chk('#cfg-identity-pilot-enabled') || !!autoFriendEnabled;
    patch.identityPilot = friend ? identityPilotSettingsPatch(
      c, enabled,
      { enabled: autoFriendEnabled, activeDispatchEnabled: autoFriendEnabled },
      { enabled: autoFriendEnabled, autoWhitelist: true }
    ) : { ...c.identityPilot, enabled };
  }
  if (slang) patch.slangPilot = { ...c.slangPilot, enabled: chk('#cfg-slang-pilot-enabled') };
  if (incident) {
    const enabled = chk('#cfg-incident-pilot-enabled');
    const ownerUin = enabled && incident.experimentDraftOwner?.();
    patch.incidentPilot = { ...c.incidentPilot, enabled, ...(ownerUin ? { ownerUin } : {}) };
  }
  if (document.querySelector('#cfg-living-memory-enabled')) patch.livingMemory = {
    ...(c.livingMemory || {}),
    enabled: chk('#cfg-living-memory-enabled', c.livingMemory?.enabled === true)
  };
  // 群游戏在本页只保留生命周期开关；详细配置与「正在进行的局」在「设置 → 群游戏」。
  // 两个页面各写一半 patch 段容易漏字段，所以这里只写 enabled 一个字段。
  if (document.querySelector('#cfg-game-enabled')) patch.groupGame = {
    ...(c.groupGame || {}),
    enabled: chk('#cfg-game-enabled', c.groupGame?.enabled === true)
  };
}

function collectGroupGameDraft({ patch, c, val, chk, clampInt, pickedSessionValues, numKeep }) {
  const gameChats = pickedSessionValues('cfg-game-chats-box');
  patch.groupGame = {
    ...(c.groupGame || {}),
    allowPrivateInvite: chk('#cfg-game-private', c.groupGame?.allowPrivateInvite === true),
    // 游戏期间私聊豁免：只影响引擎发给"本局在册玩家"的私聊；模型发送永远受白名单
    allowGamePrivateDm: chk('#cfg-game-privatedm', c.groupGame?.allowGamePrivateDm === true),
    dailyLimitPerChat: clampInt(val('#cfg-game-daily', c.groupGame?.dailyLimitPerChat ?? 6), 1, 50, 6),
    maxDurationMin: numKeep(val('#cfg-game-maxtime', c.groupGame?.maxDurationMin ?? 60), c.groupGame?.maxDurationMin, 5, 180, 60),
    maxPlayers: clampInt(val('#cfg-game-maxplayers', c.groupGame?.maxPlayers ?? 10), 2, 30, 10),
    roundSeconds: clampInt(val('#cfg-game-round', c.groupGame?.roundSeconds ?? 0), 0, 600, 0),
    discussSeconds: clampInt(val('#cfg-game-discuss', c.groupGame?.discussSeconds ?? 0), 0, 600, 0),
    // 清空输入框 = 回到默认 45（与引擎"键缺失按 45"一致）；写 0 才是关闭报名。
    // ⚠️ 不能写 `val(...) || 45`：控件缺失时回退值本身是数字，存过 0（关闭报名）会被
    // || 抬回 45（2026-10-12 审查）。空串单独判，数字 0 原样进 clampInt。
    recruitSeconds: (() => {
      const raw = val('#cfg-game-recruit', c.groupGame?.recruitSeconds ?? 45);
      return clampInt(String(raw).trim() === '' ? 45 : raw, 0, 300, 45);
    })(),
    revealWords: chk('#cfg-game-reveal', c.groupGame?.revealWords !== false),
    games: [
      ['number-bomb', '#cfg-game-bomb'],
      ['undercover', '#cfg-game-undercover'],
      ['werewolf', '#cfg-game-werewolf']
    ].filter(([, sel]) => chk(sel, sel === '#cfg-game-werewolf' ? false : true)).map(([id]) => id),
    ...(gameChats ? { chats: gameChats } : {})
  };
}

function collectRemindersDraft({ patch, c, chk }) {
  // 这一页只有一个开关；列表与取消是即时操作，不走保存
  patch.reminders = { enabled: chk('#cfg-reminders-enabled', c.reminders?.enabled !== false) };
}

export { collectExperimentsDraft, collectGroupGameDraft, collectRemindersDraft };
