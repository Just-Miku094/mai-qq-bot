'use strict';

// 滑条填充色的终点必须对齐滑块**球心**：range 的球心在轨道两端各内缩半个球宽，
// 纯百分比渐变在低值时会露出"球和条没连上"的缝（2026-10-02 用户实测：10/60 时差约 6px；
// 另外两个滑条恰好停在高位、填充多出一两个像素盖住球心，所以看不出来）。用 calc 精确对齐。
// 18px 与 styles/usage.css 里 ::-webkit-slider-thumb 的宽度一致 —— 改样式时这里要同步。
const SLIDER_THUMB_PX = 18;
function sliderFillPos(ratio) {
  const n = Number(ratio);
  const r = Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
  return `calc(${SLIDER_THUMB_PX / 2}px + ${Number(r.toFixed(4))} * (100% - ${SLIDER_THUMB_PX}px))`;
}

export { sliderFillPos };
