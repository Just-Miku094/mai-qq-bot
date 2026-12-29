/** 当前地址对应的设置原值：优先"该供应商自己的条"，没有退回全局（与服务端 effectiveThinkingRaw 同口径）。
 *  「跟随服务商默认」＝ 配置里没有具体思考要求（'on' / true / 未设置）。 */
function readThinkingValue(c, { hostOfUrl }) {
  const host = hostOfUrl(c.api?.baseUrl);
  const map = c.api?.thinkingByService;
  if (host && map && typeof map === 'object' && map[host] != null) return map[host];
  return c.api?.thinking;
}
/** 当前渠道可用的档位（内置=预设清单；自定义/表外=映射里的键）。 */
function listThinkingStops(c, { uiServiceOfUrl }) {
  const service = uiServiceOfUrl(c.api?.baseUrl);
  const params = c.api?.thinkingParams && typeof c.api.thinkingParams === 'object' && !Array.isArray(c.api.thinkingParams)
    ? c.api.thinkingParams : null;
  const levels = (!service || service.id === 'custom') && params
    ? ['off', 'low', 'medium', 'high', 'max'].filter((lv) => params[lv] && typeof params[lv] === 'object')
    : (service ? service.levels : []);
  return levels.filter((l) => ['off', 'low', 'medium', 'high', 'max'].includes(l));
}
/** 渲染一条档位分段（ChatGPT 式：一排档位块，选中项实心高亮）。
 *  只列当前渠道可用的档位；「跟随服务商默认」不是强度轴上的一个点，单独用勾选框表达；
 *  渠道没有可调档位时（未实测 / 官方不支持）不出控件，如实说明。
 *  withOn=true 时最左多一格「默认」（"聊天单独设档"的两条用它表达各行的默认）。 */
function thinkingSegmentHtml(id, stops, cur, service, withOn) {
  const offApprox = Boolean(service && service.canDisable === false);
  const label = (v2) => (v2 === 'on' ? '默认'
    : v2 === 'off' ? (offApprox ? '关闭（近似）' : '关闭')
      : ({ low: '低', medium: '中', high: '高', max: '最高' }[v2] || v2));
  const title = (v2) => (v2 === 'off' && offApprox
    ? '该渠道不支持真正关闭思考：将按最低档发送（实测）'
    : (v2 === 'on' ? '跟随服务商默认（不干预）' : ''));
  const all = withOn ? ['on', ...stops] : stops;
  return `<div class="seg" id="${id}" data-stops="${all.join(',')}" role="group" aria-label="思考模式">
      ${all.map((v2) => `<button type="button" class="seg-item${v2 === cur ? ' selected' : ''}" data-v="${v2}"${title(v2) ? ` title="${title(v2)}"` : ''}>${label(v2)}</button>`).join('')}
    </div>`;
}

export { readThinkingValue, listThinkingStops, thinkingSegmentHtml };
