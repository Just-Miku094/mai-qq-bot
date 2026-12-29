'use strict';

function collectAppearanceDraft({ patch, c, val, chk, currentAppearance, appearancePatch }) {
  // 外观那十来项都在"点了就生效"，这里只负责把它们持久化。取值一律走 appearancePatch：
  // 它是 ui/core/appearance.js 里那份"模型 → 可存对象"的唯一映射，加一个轴只改那一处，
  // 免得出现"界面能调、保存丢了"（这个坑本轮之前踩过：面板挂在别的 section 里就全存不下去）。
  const appearanceNow = appearancePatch(currentAppearance());
  patch.ui = {
    ...(c.ui || {}),
    ...appearanceNow,
    // 明暗落在 ui.theme 上（老字段，服务端与首屏内联脚本都在用），不是 ui.mode
    theme: appearanceNow.mode,
    showVision: chk('#cfg-showvision', c.ui?.showVision !== false),
    // 兜底与运行期 refreshIntervalMs 一样夹到 >=1000：原来不夹，界面显示 500、实际按 15000 跑
    refreshMs: Math.max(1000, Number(val('#cfg-refreshms', c.ui?.refreshMs ?? 15000)) || 15000)
  };
  delete patch.ui.mode;
  // 不再回传 memberNotes：备注有自己的写入口（人物记忆页 saveMemberNote 的 __replace__ /
  // 模型工具 set_member_note），这里拿可能过期的快照做深合并，会把别处已删的备注合并复活
  //（2026-10-10 复核：深合并删不掉键，但能把控制台快照里还留着的键加回来）。
}

function collectOneBotDraft({ patch, c, val, chk, clampInt, enteredCredential }) {
  // 协议端自动更新开关（属于 autoUpdate 段；同一个区块里还有 agent 自己的自动更新设置）
  patch.autoUpdate = {
    ...(c.autoUpdate || {}),
    snowluma: {
      ...(c.autoUpdate?.snowluma || {}),
      enabled: chk('#cfg-snowluma-auto', c.autoUpdate?.snowluma?.enabled === true),
      // 默认开：勾选框未渲染（老页面）时保持服务端原值语义（!== false 即视为开）
      followBaseline: chk('#cfg-snowluma-follow-baseline', c.autoUpdate?.snowluma?.followBaseline !== false)
    }
  };
  // 这两个令牌的"保持不变"是**留空**（服务端不认 ****** 这个哨兵，真提交会把令牌
  // 改成字面量 ******），所以掩码一律当"没改"。控制台的「显示/隐藏」在隐藏时
  // 已把输入框还原成空，这里再兜一层，防别的路径把掩码留在框里。
  const wsToken = enteredCredential('#cfg-obtoken');
  const httpToken = enteredCredential('#cfg-obhttptoken');
  // 心跳策略：只有三个合法值；界面里是下拉框，兜底仍按 auto（服务端也有一层兜底）。
  const hb = val('#cfg-wsheartbeat', 'auto').trim();
  // 补课窗口：留空/非法 = 不改（清空输入框就变成"一律不回复"太吓人），0 才是显式的"只补记录"。
  const rawWindow = val('#cfg-catchup-window', '').trim();
  const windowMin = rawWindow === '' ? null : Number(rawWindow);
  const rawCount = val('#cfg-catchup-count', '').trim();
  const catchupCount = rawCount === '' ? null : clampInt(rawCount, 1, 500, c.onebot?.catchupHistoryCount ?? 100);
  patch.onebot = {
    wsUrl: val('#cfg-wsurl', c.onebot?.wsUrl || '').trim(),
    httpUrl: val('#cfg-httpurl', c.onebot?.httpUrl || '').trim(),
    wsHeartbeat: ['auto', 'on', 'off'].includes(hb) ? hb : 'auto',
    ...(windowMin !== null && Number.isFinite(windowMin) && windowMin >= 0
      ? { catchupReplyWindowMs: Math.round(windowMin * 60000) }
      : {}),
    ...(catchupCount !== null ? { catchupHistoryCount: catchupCount } : {}),
    ...(wsToken ? { accessToken: wsToken } : {}),
    ...(httpToken ? { httpAccessToken: httpToken } : {})
  };
}

export { collectAppearanceDraft, collectOneBotDraft };
