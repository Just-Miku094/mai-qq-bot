// 按当前供应商解释思考配置。外部函数按调用传入，避免跨页初始化依赖。
import { MODEL_SERVICES_UI } from '../core/constants.js';
import { esc } from '../core/dom.js';

function thinkingView({ currentThinkingRaw, renderThinkingSeg, thinkingStops, uiServiceOfUrl }) {
  const probeUrl = value => String(value || '').trim().replace(/[/]+$/, '');
  function modelServiceOptionsHtml(currentUrl) {
    // 默认选中"当前地址对应的那家"（认不出来就选「自定义」）——避免下拉停在第一项、
    // 与实际在用的服务不一致（2026-09-27 控制台实测发现：实际用 Command Code，
    // 下拉却默认停在 DeepSeek 官方，容易被误读）。
    const matched = currentUrl ? uiServiceOfUrl(currentUrl) : null;
    const sel = matched ? matched.id : (currentUrl ? 'custom' : 'deepseek');
    return MODEL_SERVICES_UI.map((s) => `<option value="${s.id}"${s.id === sel ? ' selected' : ''}>${esc(s.label)}</option>`).join('');
  }

  function thinkingIsDefault(c) {
    const v = currentThinkingRaw(c);
    return v === 'on' || v === true || v == null;
  }

  /** 折叠行摘要：不展开也能看到当前思考设置（默认视图保持一行，不打扰）。 */
  function thinkingAdvancedSummary(c) {
    const v = currentThinkingRaw(c);
    const level = { low: '低', medium: '中', high: '高', max: '最高' }[v];
    const label = v && typeof v === 'object' ? '按用途分设'
      : v === 'off' ? '关闭' : level || '跟随服务商默认';
    const extra = c.api?.extraBody && Object.keys(c.api.extraBody || {}).length ? ' · 额外参数已设置' : '';
    // 探测结论只在"记录的地址与当前地址同一家"时显示（与提示行同口径）——否则换了供应商还挂着"已实测"。
    const probeRec = c.api?.thinkingProbe && c.api.thinkingProbe.ok !== false
      && probeUrl(c.api.thinkingProbe.baseUrl) === probeUrl(c.api?.baseUrl) ? c.api.thinkingProbe : null;
    const probe = probeRec ? ' · 已实测' : '';
    return `（当前：${label}${extra}${probe}）`;
  }

  /** 统一模式（一条管全部任务，配「跟随服务商默认」勾选）。 */
  function thinkingSegHtml(c) {
    const service = uiServiceOfUrl(c.api?.baseUrl);
    const stops = thinkingStops(c);
    const rawNow = currentThinkingRaw(c);
    const isPerPurpose = Boolean(rawNow && typeof rawNow === 'object' && !Array.isArray(rawNow));
    if (stops.length < 2 && !isPerPurpose) {
      return `<div class="hint u-caption">${service && service.canDisable === false
        ? '这条渠道没有可调的思考档位（该服务不支持调整/关闭思考）。'
        : '未实测：先点「测试思考能力」探明可用档位，或用下方「额外请求参数」自定义。'}</div>`;
    }
    const cur = typeof rawNow === 'string' && stops.includes(rawNow)
      ? rawNow
      : (stops.includes('off') ? 'off' : stops[0]);
    const tips = isPerPurpose
      ? `<div class="hint u-caption">当前为按用途分别设置（${esc(Object.entries(rawNow).map(([k, v3]) => `${k}=${v3}`).join(' / '))}）；勾下面的「聊天单独设档」可继续按用途调整，或点档位改为统一值。</div>`
      : '';
    return `${tips}${renderThinkingSeg('thinking-seg', stops, cur, service, false)}`;
  }

  function thinkingHintText(c) {
    const service = uiServiceOfUrl(c.api?.baseUrl);
    // 探测结果只在"记录的地址与当前地址同一家"时展示——换了供应商就该显示"未实测"。
    const urlHost = probeUrl(c.api?.baseUrl);
    const providerProbe = (() => {
      const p = (c.providers || []).find((x) => x.id === c.api?.provider);
      return p && p.thinkingProbe?.ok !== false && probeUrl(p.baseURL) === urlHost ? p.thinkingProbe : null;
    })();
    const apiProbe = c.api?.thinkingProbe && c.api.thinkingProbe.ok !== false
      && probeUrl(c.api.thinkingProbe.baseUrl) === urlHost ? c.api.thinkingProbe : null;
    const probe = providerProbe || apiProbe || null;
    const bits = [];
    const hasParams = c.api?.thinkingParams && Object.keys(c.api.thinkingParams || {}).length > 0;
    bits.push(service
      ? `渠道：${service.label}${service.defaultNote ? `（${service.defaultNote}）` : ''}。${service.note}`
      : (hasParams
        ? `渠道未识别：档位来自你的「自定义档位映射」（${Object.keys(c.api.thinkingParams).join('/')}）。`
        : '渠道未识别：在下面「自定义档位映射」里填 {\"low\":{\"reasoning_effort\":\"low\"}, …} 就能用档位条；或用「额外请求参数」整体自定义。'));
    bits.push('每个供应商各自一条设置：这里改的只对当前这家生效。');
    bits.push('勾「按任务分别设档」：聊天（含其中的工具调用）/ 判断 · 总结（记忆整理、身份与关系评估、收不收表情）/ 写作（每日动态、空间互动文案）/ 其他任务，各选各的档；每行选「默认」= 跟随服务商默认。');
    if (probe) {
      const when = probe.checkedAt ? new Date(probe.checkedAt).toLocaleDateString() : '';
      bits.push(probe.canDisable === true ? `已实测（${when}）：可关闭。`
        : probe.canDisable === false ? `已实测（${when}）：忽略关闭参数，思考仍在发生。`
          : `已实测（${when}）：未配置关闭参数，无法据此断定。`);
    } else {
      bits.push('未实测：点右侧「测试思考能力」按真实请求探明。');
    }
    return bits.join(' ');
  }

  return { modelServiceOptionsHtml, thinkingIsDefault, thinkingAdvancedSummary, thinkingSegHtml, thinkingHintText };
}

export { thinkingView };
