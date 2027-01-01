'use strict';

function collectModelDraft({
  patch, c, val, chk, $, clampInt, hasOwnPrice, hostOfUrl, mulOf, state, numKeep, reviewInputError
}) {
  // ⚠️ 模型名与开关状态必须读**界面实时值**（c.api 是上次保存的旧值）：
  // 用户可能改了模型/开关但还没保存过，用旧值会把价格存到错误的模型名下。
  const curModel = String(($('#cfg-model')?.value ?? c.api?.model) || '').trim();
  const officialOn = ($('#cfg-useofficialprice')?.checked) ?? (c.api?.useOfficialPrice !== false);
  // 卡片上的「自填单价」三个框只在真能生效时可编辑（与 refreshModelPriceCard 同一判据）：
  // 官方价开关开着、或这个模型走渠道价时它们停用，这时保持配置里的原值 ——
  // 读停用框里的值写进配置，会凭空造出一条「全局兜底单价」（对所有未定价模型生效）。
  const vendorNow = String(state.modelPrices?.currentVendor || '').trim();
  const hasChannelPrice = Boolean(
    vendorNow && curModel && hasOwnPrice((c.api?.modelPrices || {})[`${vendorNow}：${curModel}`])
  );
  const fields = ['#cfg-price-in', '#cfg-price-out', '#cfg-price-cached'].map(sel => $(sel));
  const original = state.priceCardFields;
  // 即时定价与未提交的卡片草稿碰撞后，新增渠道价也可能已经停用了三个框。
  if (original?.stale && original.input === fields[0]) {
    throw reviewInputError('当前模型的价格已变化，请保留单价草稿并刷新后重新核对。');
  }
  const unlocked = !!curModel && !officialOn && !hasChannelPrice && fields.every(el => el && !el.disabled);
  // 别把卡片上的兜底值或已有的明确免费条目，在保存其他设置时改写成一条新价格。
  const priceEditable = unlocked && fields.some((el, i) => Number(el.value) !== Number(original?.values[i]));
  if (priceEditable && (!original?.scope?.ready() || original.input !== fields[0]
      || original.scope.config !== c || curModel !== original.model || vendorNow !== original.vendor)) {
    throw reviewInputError('价格或模型已变化，请保留输入并刷新后重新核对。');
  }
  const priceIn = priceEditable ? (Number(val('#cfg-price-in', 0)) || 0) : (Number(c.api.priceInputPerM) || 0);
  const priceOut = priceEditable ? (Number(val('#cfg-price-out', 0)) || 0) : (Number(c.api.priceOutputPerM) || 0);
  const priceCached = priceEditable ? (Number(val('#cfg-price-cached', 0)) || 0) : (Number(c.api.priceCachedPerM) || 0);
  patch.magpie = { enabled: chk('#cfg-magpie-enabled', c.magpie?.enabled === true), baseUrl: val('#cfg-magpie-url', c.magpie?.baseUrl || 'http://127.0.0.1:3425/v1').trim(), quotaAlertEnabled: chk('#cfg-magpie-quota-alert', c.magpie?.quotaAlertEnabled !== false) };
  patch.api = {
    vision: chk('#cfg-vision', c.api.vision !== false),
    // 每日花费上限（改进方案 #8）：金额 0/非法 = 永不超限（宁可不拦，也不把 0 当"零预算即封锁"）；
    // 控件缺失时回退已存值，而不是写死的 20（2026-10-12 审查）
    budget: {
      ...(c.api?.budget || {}),
      enabled: chk('#cfg-budget-enabled', c.api?.budget?.enabled === true),
      dailyYuan: Number(val('#cfg-budget-daily', c.api?.budget?.dailyYuan ?? 20)) || 0,
      notify: chk('#cfg-budget-notify', c.api?.budget?.notify !== false),
      onExceed: val('#cfg-budget-onexceed', 'degrade') === 'block' ? 'block' : 'degrade'
    },
    // 思考模式：每供应商独立（thinkingByService[主机]）。只有用户真的动过控件才写，
    // 避免"保存别的字段"顺手改动；全局 api.thinking 保持不动（作为未配置供应商的兜底）。
    // 勾了「聊天单独设档」→ 存 {chat, default} 对象（各任务按用途取，与你手写的配置同形）；
    // 否则存单个语义值（'on' = 跟随服务商默认）。
    thinkingByService: (() => {
      const map = c.api?.thinkingByService || {};
      if (!state.thinkingTouched) return map;
      const host = hostOfUrl(val('#cfg-baseurl', c.api?.baseUrl) || c.api?.baseUrl);
      // 只写"用户点选时所在的那一家"：换家后没重新点选就保存，写出去的是界面的回退显示值，
      // 而且会盖到新家头上（审查 2026-09-28）。
      if (!host || host !== state.thinkingTouchedHost) return map;
      const segVal = (id) => document.querySelector(`#${id} .seg-item.selected`)?.dataset.v || '';
      if (document.querySelector('#cfg-thinking-split')?.checked) {
        const obj = {};
        for (const key of ['chat', 'judge', 'write', 'default']) {
          obj[key] = segVal(`thinking-seg-${key}`) || 'on';
        }
        return { ...map, [host]: obj };
      }
      const cb = document.querySelector('#cfg-thinking-default');
      if (cb && cb.checked) return { ...map, [host]: 'on' };
      const v = segVal('thinking-seg');
      if (v) return { ...map, [host]: v };
      return map;
    })(),
    // 自定义档位映射：非法 JSON 拒绝提交；清空要"真删"——deepMerge 只并集不删键，
    // 必须走 __replace__ 整体替换（否则删掉的键/清空动作永远不生效，实测）。
    thinkingParams: (() => {
      const node = document.querySelector('#cfg-thinking-params');
      if (!node) return c.api?.thinkingParams || {};   // 控件不在场（保存其他区块）→ 原值
      const raw = node.value.trim();
      if (!raw) return { __replace__: {} };
      try {
        const o = JSON.parse(raw);
        if (o && typeof o === 'object' && !Array.isArray(o)) return { __replace__: o };
        throw reviewInputError('not-object');
      } catch {
        throw reviewInputError('自定义档位映射须为 JSON 对象');
      }
    })(),
    // 高级逃生口：非法 JSON 拒绝提交；同样要能"清空"（__replace__）——否则配错一个会让所有
    // 请求 400 的 extraBody 从界面上永远清不掉（实测）。
    extraBody: (() => {
      const node = document.querySelector('#cfg-extra-body');
      if (!node) return c.api?.extraBody || {};   // 控件不在场（保存其他区块）→ 原值
      const raw = node.value.trim();
      if (!raw) return { __replace__: {} };
      try {
        const o = JSON.parse(raw);
        if (o && typeof o === 'object' && !Array.isArray(o)) return { __replace__: o };
        throw reviewInputError('not-object');
      } catch {
        throw reviewInputError('模型请求参数须为 JSON 对象');
      }
    })(),
    temperature: numKeep(val('#cfg-temperature', c.api.temperature), c.api.temperature, 0, 2, 0.8),
    maxRounds: Number(val('#cfg-maxrounds', c.api.maxRounds)) || 12,
    maxRunTokens: clampInt(
      val('#cfg-max-run-tokens', c.api.maxRunTokens),
      20000, 1000000, 160000
    ),
    contextWindowTokens: clampInt(
      val('#cfg-context-window-tokens', c.api.contextWindowTokens),
      16000, 2000000, 1000000
    ),
    // 超时按秒输入、按毫秒落盘；留空/非法保持原值，避免把 60 秒静默改成 5 秒。
    timeoutMs: Math.round(numKeep(
      val('#cfg-api-timeout', (c.api.timeoutMs > 0 ? c.api.timeoutMs : 60000) / 1000),
      (c.api.timeoutMs > 0 ? c.api.timeoutMs : 60000) / 1000, 5, 300, 60
    ) * 1000),
    runTimeoutMs: Math.round(numKeep(
      val('#cfg-run-timeout', (c.api.runTimeoutMs > 0 ? c.api.runTimeoutMs : 180000) / 1000),
      (c.api.runTimeoutMs > 0 ? c.api.runTimeoutMs : 180000) / 1000, 30, 240, 180
    ) * 1000),
    // 成本核算：官方价开关（走中转站时通常要关掉开关自己填）
    useOfficialPrice: chk('#cfg-useofficialprice', c.api.useOfficialPrice !== false),
    // 账户级口径三选一：官方价估算 / 渠道倍率 / 按月付
    costMode: (() => {
      const picked = $('input[name="cost-mode"]:checked')?.value;
      return ['official', 'multiplier', 'subscription'].includes(picked) ? picked : (c.api.costMode || 'official');
    })(),
    costMultiplier: mulOf(val('#cfg-cost-multiplier', c.api.costMultiplier ?? 1)),
    costMonthlyFee: Number(val('#cfg-cost-monthly', c.api.costMonthlyFee ?? 0)) || 0,
    // 没有价格的模型按当前模型的价估算（默认开）
    fallbackToCurrentModel: chk('#cfg-fallback-current', c.api.fallbackToCurrentModel !== false),
    // 远程价格表 URL：留空 = 只用内置表
    priceRemoteUrl: val('#cfg-price-remote-url', String(c.api.priceRemoteUrl ?? '')).trim(),
    // 全局兜底单价：仅当没有模型级价格时生效
    priceInputPerM: priceIn,
    priceOutputPerM: priceOut,
    priceCachedPerM: priceCached
  };
  // 把当前模型的单价存进 modelPrices[模型]（只影响这一个模型，不动内置官方表）。
  // 官方价开关打开时不写（那时输入框禁用，读到的就是官方价，写进去会凭空多一条自定义价）；
  // 这个模型已经有**渠道价**时也不写 —— 卡片显示的正是那条渠道价，
  // 存成 modelPrices[模型] 会把"只对这个渠道生效"悄悄扩大成所有渠道。
  if (curModel && priceEditable) {
    const nextMap = { ...(c.api?.modelPrices || {}) };
    const i = Number(val('#cfg-price-in', 0)) || 0;
    const o = Number(val('#cfg-price-out', 0)) || 0;
    const cached = val('#cfg-price-cached', '');
    const ca = String(cached).trim() === '' ? i : Number(cached);
    if (![i, o, ca].every(v => Number.isFinite(v) && v >= 0)) throw reviewInputError('单价必须是非负数。');
    // 输入/输出才是"按 token 定价"的表达：只填缓存命中不算一条价（写进去会变成
    // in:0/out:0 的"明确免费价"，把官方价直接算成 0 元）。
    if (i || o) {
      const next = { ...nextMap[curModel], in: i, out: o, cached: ca };
      delete next.billing;
      delete next.amount;
      delete next.period;
      nextMap[curModel] = next;
    } else if (!String(nextMap[curModel]?.billing || '').trim()) {
      delete nextMap[curModel];   // 全 0（且不是包月/不计费）= 清除自定义，回落到官方表
    }
    // 同样需要整体替换，否则 delete 掉的那一项会在合并时复活
    patch.api.modelPrices = { __replace__: nextMap };
  }
}

export { collectModelDraft };
