// 重画档位后立即重新安装滑块与键盘监听。
import { enhanceSeg } from '../core/segment.js';

/** 思考区随界面上的 Base URL 联动（未保存也要跟着变）：切换供应商后段位与提示必须换家。 */
function updateThinkingControls(url, paramsOverride, splitOverride, {
  state, splitRowsHtml, isSplitThinking, thinkingAdvancedSummary, thinkingSegHtml, thinkingHintText
}) {
  const probeUrl = value => String(value || '').trim().replace(/[/]+$/, '');
  const fake = {
    api: {
      ...(state.config?.api || {}),
      baseUrl: String(url || ''),
      ...(paramsOverride !== undefined ? { thinkingParams: paramsOverride } : {})
    },
    providers: state.providers || []
  };
  // 分设开关：优先用显式传参；否则以"界面上勾选状态"为准（用户刚勾的先生效，不用等保存）；再退回配置。
  const splitCbNow = document.getElementById('cfg-thinking-split');
  const split = splitOverride !== undefined
    ? Boolean(splitOverride)
    : (splitCbNow ? splitCbNow.checked : isSplitThinking(fake));
  if (splitCbNow) splitCbNow.checked = split;
  const rows = split ? splitRowsHtml(fake) : null;
  const slot = document.getElementById('thinking-seg-slot');
  if (slot) {
    slot.innerHTML = split ? rows.inner : thinkingSegHtml(fake);
    // 整块 innerHTML 会连**滑块**一起换掉（滑块是 enhanceSeg 插进去的子元素），
    // 而选中态现在完全靠滑块托底（.seg-item.selected 是"白字 + 透明底"）。
    // 不补这一次，重画之后选中档就是白字贴浅色轨道 —— 看不见。
    // 必须用 enhanceSeg（幂等）：它除了插滑块、定位，还会挂上"点击后重新对位"与方向键/Home/End
    // 两个监听 —— refreshSeg 只定位不挂监听，重建出来的新节点上这些全是缺的（方向键按了没反应、
    // 点别的档位滑块不动）。2026-10-08 审查修正。
    enhanceSeg(slot);
  }
  const splitNote = document.getElementById('thinking-split-note');
  if (splitNote) splitNote.innerHTML = split ? rows.note : '';
  const defRow = document.getElementById('cfg-thinking-default-row');
  if (defRow) defRow.hidden = split;
  const hint = document.getElementById('thinking-hint');
  if (hint) hint.textContent = thinkingHintText(fake);
  const seg = document.getElementById('thinking-seg');
  const cb = document.getElementById('cfg-thinking-default');
  if (seg && cb && !split) seg.classList.toggle('dim', cb.checked);
  const summary = document.querySelector('#thinking-advanced summary');
  if (summary) summary.textContent = `高级：思考模式${thinkingAdvancedSummary(fake)}`;
  // 探测结论文案只在"当前地址确实有实测记录"时保留：换了供应商/地址还挂着上一家的
  // 实测结论，会和提示行的「未实测」自相矛盾（审查 2026-09-28）。
  const noteNode = document.getElementById('probe-thinking-result');
  if (noteNode && state.lastProbeNote) {
    const urlHost = probeUrl(fake.api.baseUrl);
    const probeP = (fake.providers || []).find((x) => x.id === fake.api?.provider);
    const probeAlive = (probeP && probeP.thinkingProbe && probeP.thinkingProbe.ok !== false
        && probeUrl(probeP.baseURL) === urlHost)
      || (fake.api?.thinkingProbe && fake.api.thinkingProbe.ok !== false
        && probeUrl(fake.api.thinkingProbe.baseUrl) === urlHost);
    if (!probeAlive) {
      state.lastProbeNote = '';
      noteNode.hidden = true;
    }
  }
}

export { updateThinkingControls };
