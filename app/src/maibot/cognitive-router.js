// Google AI Pro 双油箱四阶心智分流路由器与跨家族零掉线护盾（2026-12-10）。
// 核心原则：
//   1. 02 的对话灵魂（chat）与每日说说（write）死守主旗舰 gemini-4-hydrogen 且保持 systemHash 稳定以守住 90%+ 会话缓存；
//   2. 好友空间互动决策（qzone）走均衡型 gemini-4-carbon（low）；
//   3. 后台纯 JSON 提炼/评分任务（judge：长期记忆、语感黑话、贴纸审图、记忆整理等）优先收割独立且常年闲置的
//      Claude 5.5 副油箱（claude-sonnet-5-5 low），副油箱不足时回落极速 gemini-4-neon（low），0% 消耗 Hydrogen；
//   4. 明确的验证、权限和限流响应全通道停止，不换模型或新建会话。

import { acpRestriction } from './acp-access.js';

const routerStats = {
  chatHydrogen: 0,
  writeHydrogen: 0,
  qzoneCarbon: 0,
  ambientGroupHelium: 0,
  weeklyConserveHelium: 0,
  judgeClaudeTank: 0,
  judgeNeon: 0,
  failoverClaude: 0,
  directPassthrough: 0,
  lastRoute: null
};

export function resetCognitiveRouterStats() {
  routerStats.chatHydrogen = 0;
  routerStats.writeHydrogen = 0;
  routerStats.qzoneCarbon = 0;
  routerStats.ambientGroupHelium = 0;
  routerStats.weeklyConserveHelium = 0;
  routerStats.judgeClaudeTank = 0;
  routerStats.judgeNeon = 0;
  routerStats.failoverClaude = 0;
  routerStats.directPassthrough = 0;
  routerStats.lastRoute = null;
}

export function getCognitiveRouterStats() {
  return { ...routerStats };
}

export function recordCognitiveFailover(fromModel = '', toModel = 'claude-sonnet-5-5') {
  routerStats.failoverClaude += 1;
  routerStats.lastRoute = { tier: 'failover-claude', fromModel, model: toModel, at: Date.now() };
}

function cloneApiWithModel(api, model, { freshSession = false } = {}) {
  const base = api && typeof api === 'object' ? api : {};
  const acp = base.acp && typeof base.acp === 'object' ? base.acp : {};
  return {
    ...base,
    model,
    acp: {
      ...acp,
      model,
      ...(freshSession ? { freshSession: true } : {})
    }
  };
}

/**
 * 为一次 ACP 调用选择最合适的 Google AI Pro 模型池与思考档位。
 */
export function routeAcpCognitiveCall({
  api = {},
  purpose = '',
  hasTools = false,
  ambientGroup = false,
  quota = null,
  record = true
} = {}) {
  const acp = api?.acp && typeof api.acp === 'object' ? api.acp : {};
  const cfg = acp.cognitiveRouter && typeof acp.cognitiveRouter === 'object' ? acp.cognitiveRouter : {};
  const primaryModel = String(acp.model || api?.model || 'gemini-4-hydrogen').trim() || 'gemini-4-hydrogen';
  const normPurpose = String(purpose || '').trim().toLowerCase();

  if (cfg.enabled === false) {
    if (record) routerStats.directPassthrough += 1;
    return { api, model: primaryModel, effortOverride: null, tier: 'direct' };
  }

  const gemini5hRem = quota?.gemini && Number.isFinite(quota.gemini.remainingFraction)
    ? quota.gemini.remainingFraction
    : null;
  const geminiWeeklyObj = quota?.weekly?.gemini && quota.weekly.gemini.source === 'google_official'
    ? quota.weekly.gemini
    : null;
  const geminiWeeklyRem = geminiWeeklyObj && Number.isFinite(geminiWeeklyObj.remainingFraction)
    ? geminiWeeklyObj.remainingFraction
    : null;
  const geminiRem = gemini5hRem !== null && geminiWeeklyRem !== null
    ? Math.min(gemini5hRem, geminiWeeklyRem)
    : (gemini5hRem !== null ? gemini5hRem : geminiWeeklyRem);
  const claudeRem = quota?.claude && Number.isFinite(quota.claude.remainingFraction)
    ? quota.claude.remainingFraction
    : null;
  const claudeWeekly = quota?.weekly?.claude && typeof quota.weekly.claude === 'object'
    ? quota.weekly.claude
    : null;
  const claudeWeeklyRem = claudeWeekly && Number.isFinite(claudeWeekly.remainingFraction)
    ? claudeWeekly.remainingFraction
    : null;
  const failoverModel = String(cfg.failoverModel || 'claude-sonnet-5-5').trim() || 'claude-sonnet-5-5';
  const judgeClaudeModel = String(cfg.judgeClaudeModel || 'claude-sonnet-5-5').trim() || 'claude-sonnet-5-5';
  const judgeNeonModel = String(cfg.judgeNeonModel || 'gemini-4-neon').trim() || 'gemini-4-neon';
  const qzoneModel = String(cfg.qzoneModel || 'gemini-4-carbon').trim() || 'gemini-4-carbon';

  // 1. 紧急跨油箱预分流：Gemini 主油箱实测 < 4%，且 Claude 5h ≥ 10% 且周池 ≥ 3%
  if (
    cfg.failoverToClaude !== false
    && geminiRem !== null && geminiRem < 0.04
    && (claudeRem === null || claudeRem >= 0.10)
    && (claudeWeeklyRem === null || claudeWeeklyRem >= 0.03)
    && primaryModel.startsWith('gemini-')
  ) {
    if (record) {
      routerStats.failoverClaude += 1;
      routerStats.lastRoute = { tier: 'failover-claude', purpose: normPurpose, model: failoverModel, at: Date.now() };
    }
    return {
      api: cloneApiWithModel(api, failoverModel, { freshSession: true }),
      model: failoverModel,
      effortOverride: normPurpose === 'judge' ? 'low' : 'medium',
      tier: 'failover-claude'
    };
  }

  // 2. 后台纯内部 JSON 提炼/评估与表情/媒体描述（judge / sticker-image-description / media-describe）：
  //    优先收割独立 Claude 5.5 副油箱（原生支持视觉）；平时保留 22% 周池做主对话应急护盾，
  //    消耗节奏过快（paceRatio > 1.85 且余量 < 65%）时回落 Neon，末日 24h 内放宽至 8% 收割。
  const isJudgePurpose = normPurpose === 'judge'
    || normPurpose === 'sticker-image-description'
    || normPurpose === 'media-describe';
  if (isJudgePurpose) {
    const inFinalDayHarvest = Boolean(
      claudeWeekly && Number.isFinite(claudeWeekly.minutesToReset) && claudeWeekly.minutesToReset <= 1440
    );
    const minWeeklyShield = inFinalDayHarvest ? 0.08 : 0.22;
    const min5h = inFinalDayHarvest ? 0.18 : 0.30;
    const overWeeklyPace = Boolean(
      claudeWeekly && !inFinalDayHarvest
      && Number(claudeWeekly.paceRatio) > 1.85
      && claudeWeeklyRem !== null && claudeWeeklyRem < 0.65
    );
    const weeklyAllowsHarvest = claudeWeeklyRem === null || (claudeWeeklyRem >= minWeeklyShield && !overWeeklyPace);
    const canUseClaudeTank = !hasTools
      && cfg.dualTankJudge !== false
      && claudeRem !== null && claudeRem >= min5h
      && weeklyAllowsHarvest;
    const chosen = canUseClaudeTank ? judgeClaudeModel : judgeNeonModel;
    const tier = canUseClaudeTank ? 'judge-claude-tank' : 'judge-neon';
    if (record) {
      if (canUseClaudeTank) routerStats.judgeClaudeTank += 1;
      else routerStats.judgeNeon += 1;
      routerStats.lastRoute = { tier, purpose: normPurpose, model: chosen, at: Date.now() };
    }
    return {
      api: cloneApiWithModel(api, chosen, { freshSession: true }),
      model: chosen,
      effortOverride: 'low',
      tier
    };
  }

  // 2.4 奶氦双猫动态分流：开启 ambientGroupHelium 时，私聊与被 @/引用/点名的直呼对话走旗舰主模型（如 Neon Low），
  //     非直呼群聊日常插话常驻轻快 Helium (low)，兼顾硬核细节理解与日常水群松弛省额。
  const ambientModel = String(cfg.conserveModel || 'gemini-helium').trim() || 'gemini-helium';
  if (
    cfg.ambientGroupHelium === true
    && primaryModel.startsWith('gemini-')
    && primaryModel !== ambientModel
    && normPurpose === 'chat'
    && ambientGroup === true
  ) {
    if (record) {
      routerStats.ambientGroupHelium += 1;
      routerStats.lastRoute = { tier: 'ambient-group-helium', purpose: normPurpose, model: ambientModel, at: Date.now() };
    }
    return {
      api: cloneApiWithModel(api, ambientModel, { freshSession: false }),
      model: ambientModel,
      effortOverride: 'low',
      tier: 'ambient-group-helium'
    };
  }

  // 2.5 周池水位自适应软换挡：Gemini 周池进入低水位（< 25% 或超速且 < 40%）时，
  //     将空间互动与非直呼群聊环境插话自动平顺下切至轻快 Helium (low)，保住私聊与被 @ 主对话的旗舰体验。
  const conserveModel = String(cfg.conserveModel || 'gemini-helium').trim() || 'gemini-helium';
  const weeklySoftFloor = Number.isFinite(Number(cfg.weeklySoftFloor)) ? Number(cfg.weeklySoftFloor) : 0.25;
  const weeklyTight = geminiWeeklyRem !== null && geminiWeeklyRem >= 0.04
    && (geminiWeeklyRem < weeklySoftFloor || (Number(geminiWeeklyObj?.paceRatio) > 1.65 && geminiWeeklyRem < 0.40));
  if (
    weeklyTight
    && cfg.weeklyConserve !== false
    && primaryModel.startsWith('gemini-')
    && (normPurpose === 'qzone' || (normPurpose === 'chat' && ambientGroup === true))
  ) {
    if (record) {
      routerStats.weeklyConserveHelium += 1;
      routerStats.lastRoute = { tier: 'weekly-conserve-helium', purpose: normPurpose, model: conserveModel, at: Date.now() };
    }
    return {
      api: cloneApiWithModel(api, conserveModel, { freshSession: normPurpose === 'qzone' }),
      model: conserveModel,
      effortOverride: 'low',
      tier: 'weekly-conserve-helium'
    };
  }

  // 3. QQ 空间好友动态/评论互动决策（purpose === 'qzone'）：走均衡型 Carbon (low)
  if (normPurpose === 'qzone') {
    if (record) {
      routerStats.qzoneCarbon += 1;
      routerStats.lastRoute = { tier: 'qzone-carbon', purpose: normPurpose, model: qzoneModel, at: Date.now() };
    }
    return {
      api: cloneApiWithModel(api, qzoneModel, { freshSession: true }),
      model: qzoneModel,
      effortOverride: 'low',
      tier: 'qzone-carbon'
    };
  }

  // 4. 主对话与每日说说（chat / write / 默认）：原样坚守 Hydrogen 与稳定思考档位，护航人设与 90%+ 会话缓存
  const tier = normPurpose === 'write' ? 'write-hydrogen' : 'chat-hydrogen';
  if (record) {
    if (normPurpose === 'write') routerStats.writeHydrogen += 1;
    else routerStats.chatHydrogen += 1;
    routerStats.lastRoute = { tier, purpose: normPurpose || 'chat', model: primaryModel, at: Date.now() };
  }
  return {
    api,
    model: primaryModel,
    effortOverride: null,
    tier
  };
}

/**
 * 只对明确的临时服务不可用尝试一次备用模型。
 */
export function shouldFailoverAcpErrorToClaude(error, { api = {}, quota = null } = {}) {
  if (acpRestriction(error)) return false;
  const acp = api?.acp && typeof api.acp === 'object' ? api.acp : {};
  const cfg = acp.cognitiveRouter && typeof acp.cognitiveRouter === 'object' ? acp.cognitiveRouter : {};
  if (cfg.enabled === false || cfg.failoverToClaude === false) return false;
  const curModel = String(acp.model || api?.model || '').toLowerCase();
  if (!curModel.startsWith('gemini-')) return false;
  const claudeRem = quota?.claude && Number.isFinite(quota.claude.remainingFraction)
    ? quota.claude.remainingFraction
    : null;
  if (claudeRem !== null && claudeRem < 0.10) return false;
  const claudeWeeklyRem = quota?.weekly?.claude && Number.isFinite(quota.weekly.claude.remainingFraction)
    ? quota.weekly.claude.remainingFraction
    : null;
  if (claudeWeeklyRem !== null && claudeWeeklyRem < 0.03) return false;
  const status = Number(error?.status || error?.statusCode || 0);
  return status === 503 || /\b503\b/.test(String(error?.message || error || ''));
}

export function buildClaudeFailoverApi(api = {}) {
  const cfg = api?.acp?.cognitiveRouter || {};
  const failoverModel = String(cfg.failoverModel || 'claude-sonnet-5-5').trim() || 'claude-sonnet-5-5';
  return cloneApiWithModel(api, failoverModel, { freshSession: true });
}
