'use strict';

function bindResponseAndCollectionSliders({ $, paramActiveForProbability, segOfProbability, sliderDesc, sliderFillPos }) {
  // ── 响应档位滑条：拖动时即时反馈（档位 + 概率 + 参数高亮）──
  // ⚠️ 档位的唯一真相是滑条的 value（DOM 实时值），不用全局变量记录 ——
  //   曾经用过 window.__ctxTier，结果每次重渲染重新绑定事件时被"未保存的旧配置"
  //   无条件覆盖（选了 2 档，切走再切回就变回 4 档），还踩了 `|| 4` 的 falsy 陷阱。
  const tierSlider = $('#ctx-tier-slider');
  if (tierSlider) {
    const sync = () => {
      const pos = Number(tierSlider.value);
      // 提示行：显示当前概率与"哪些一定回"
      const note = $('#ctx-tier-note');
      if (note) note.innerHTML = sliderDesc(pos);
      // 参数区高亮：①②（被 @ / 关键词）始终算数；③ 概率在中间时用得上；④ 只有 100% 才用得上
      const on = paramActiveForProbability(pos);
      const actives = [on.at, on.keyword, on.random, on.all];
      document.querySelectorAll('.tier-param').forEach((el, idx) => {
        el.classList.toggle('dim', !actives[idx]);
      });
      // 刻度段高亮：概率落在哪一段就点亮哪一段。
      // ⚠️ 之前这段完全没做，颜色全靠 CSS 写死（.s1 永远亮、.s4 永远橙），
      //    所以拖动滑条时刻度毫无反应 —— 看起来就像"没生效"。
      const seg = segOfProbability(pos);
      document.querySelectorAll('#tier-scale .tier-seg').forEach((el) => {
        el.classList.toggle('on', Number(el.dataset.seg) === seg);
      });
      // 滑条填充色（用 CSS 变量告诉样式当前百分比；终点对齐球心，见 sliderFillPos 注释）
      tierSlider.style.setProperty('--pos', sliderFillPos(pos / 100));
    };
    tierSlider.addEventListener('input', sync);
    sync();   // 初始同步一次
  }

  // ── 表情清单条数 / 每小时最多收藏：同款 1~60 滑条（2026-10-02 用户要求"做移动条"）。
  //    手感（用户当天又反馈"一卡一卡"）靠两件事：① step=0.1 —— 60 格的 step=1 拖起来一格一格跳，
  //    细步长跟手（显示与保存仍四舍五入成整数）；② 填充色按**原始值**算，不用四舍五入值，
  //    否则填充会比滑块慢半格。方向键单独处理成按 1 走（不然按十下才动一格）。
  for (const [sliderSel, nowSel] of [
    ['#cfg-sticker-max', '#cfg-sticker-max-now'],
    ['#cfg-sticker-collect-max', '#cfg-sticker-collect-max-now']
  ]) {
    const slider = $(sliderSel);
    if (!slider) continue;
    const now = $(nowSel);
    const syncStickerSlider = () => {
      const min = Number(slider.min) || 1;
      const max = Number(slider.max) || 60;
      const raw = Number(slider.value);
      const v = Number.isFinite(raw) ? Math.min(max, Math.max(min, raw)) : min;
      const text = String(Math.round(v));
      if (now && now.textContent !== text) now.textContent = text;   // 只在整数值变化时写 DOM
      slider.style.setProperty('--pos', sliderFillPos((v - min) / Math.max(1, max - min)));
    };
    slider.addEventListener('input', syncStickerSlider);
    slider.addEventListener('keydown', (event) => {
      const delta = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
      if (!delta) return;
      const min = Number(slider.min) || 1;
      const max = Number(slider.max) || 60;
      const cur = Number(slider.value);
      event.preventDefault();
      slider.value = String(Math.min(max, Math.max(min, Math.round(Number.isFinite(cur) ? cur : min) + delta)));
      syncStickerSlider();
    });
    syncStickerSlider();
  }
}

export { bindResponseAndCollectionSliders };
