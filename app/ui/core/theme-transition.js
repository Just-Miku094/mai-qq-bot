// 主题切换的"从按钮处倒水铺满全屏"流体过渡（2026-12-20 升级，保留圆形波纹兼容契约）。
//
// 真实浏览器中开启 View Transitions API，使用 requestAnimationFrame 驱动
// ::view-transition-new(root) 的多子路径 SVG clip-path（重力水柱自点击按钮处倾泻而下，
// 触底溅开并伴随双谐波液面涌升直至淹没全屏），同时叠加一层轻量化 <canvas> 液态高光棱与水花。
// 在无完整 DOM/rAF 的单测桩环境中退化回既有 --vt-x/--vt-y/--vt-r 圆形波纹路径，保持 100% 兼容。
'use strict';

/** 上一次过渡是否还在跑：在跑的期间再开一次会被浏览器忽略，这时直接直切，别把用户的操作吞掉。 */
let busy = false;
/** 单测与过渡兜底时长（与 console-theme-transition.test.mjs 800ms 断言对齐）。 */
const REVEAL_MS = 500;
const BUSY_FALLBACK_MS = REVEAL_MS + 200;
/** 真实浏览器倒水铺满动画总时长（ms）。 */
const POUR_MS = 840;

/** 动效是否被关掉（用户设置优先，其次跟随系统 prefers-reduced-motion）。 */
function motionDisabled() {
  const mode = document.documentElement.dataset.motion || '';
  if (mode === 'off' || mode === 'reduced') return true;
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch { return false; }
}

/**
 * 扩散的圆心与半径（兼作倒水出水口坐标）。
 * 圆心：优先用指针落点（clientX/Y），否则用触发元素（currentTarget）的中心 ——
 * 键盘触发时没有坐标，元素中心是唯一合理的起点。半径取视口四角到圆心的最远距离。
 */
function revealOrigin(ev) {
  const w = window.innerWidth || 0;
  const h = window.innerHeight || 0;
  let x = w / 2;
  let y = h / 2;
  const el = ev && ev.currentTarget;
  if (el && typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect();
    x = r.left + r.width / 2;
    y = r.top + r.height / 2;
  }
  if (ev && ev.detail > 0 && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
    x = ev.clientX;
    y = ev.clientY;
  }
  const dx = Math.max(x, w - x);
  const dy = Math.max(y, h - y);
  const radius = Math.ceil(Math.sqrt(dx * dx + dy * dy));
  return { x: Math.round(x), y: Math.round(y), r: radius };
}

/** 把圆心与半径写进 <html> 的内联变量（给基础 keyframes 与单测断言用）。 */
function setRevealVars(origin) {
  const style = document.documentElement.style;
  style.setProperty('--vt-x', `${origin.x}px`);
  style.setProperty('--vt-y', `${origin.y}px`);
  style.setProperty('--vt-r', `${origin.r}px`);
}

const fmt = (n) => (Math.round(n * 10) / 10).toString();

/**
 * 计算某一时刻 progress ∈ [0, 1] 的"从按钮处倒水 → 触底溅开 → 液面涌升铺满全屏"几何数据。
 * 所有子路径均按顺时针绕向生成，保证 CSS clip-path: path(...) 的 nonzero 规则自然融合成一整片液体。
 */
function buildLiquidPourPath(progress, origin, width, height) {
  const p = Math.max(0, Math.min(1, Number(progress) || 0));
  const W = Math.max(1, Number(width) || 1);
  const H = Math.max(1, Number(height) || 1);
  const bx = Math.max(0, Math.min(W, Number(origin?.x ?? W / 2)));
  const by = Math.max(0, Math.min(H, Number(origin?.y ?? 0)));

  if (p >= 0.999) {
    return { clipPath: 'none', wavePoints: [], streamEdges: null, splashFactor: 0, waterLevel: -60 };
  }

  const streamHitP = by > H * 0.78 ? 0.12 : 0.26;
  const sProg = Math.min(1, p / streamHitP);
  const yTip = by + (H + 28 - by) * Math.pow(sProg, 1.65);

  const poolStart = Math.max(0.08, streamHitP - 0.06);
  const poolSpan = 0.95 - poolStart;
  const u = Math.max(0, Math.min(1, (p - poolStart) / poolSpan));
  const fill = 1 - Math.pow(1 - u, 2.15);
  const waterLevel = H + 28 - (H + 92) * fill;

  const subpaths = [];
  let streamEdges = null;
  const wavePoints = [];

  // 1) 按钮出水口润湿水珠（顺时针圆弧）
  if (waterLevel > by - 16) {
    const sr = Math.max(6, 12 + 18 * Math.sin(Math.min(1, p * 2.4) * Math.PI * 0.5) * (1 - u * 0.35));
    const sy = fmt(by);
    const r = fmt(sr);
    subpaths.push(`M ${fmt(bx - sr)} ${sy} A ${r} ${r} 0 1 1 ${fmt(bx + sr)} ${sy} A ${r} ${r} 0 1 1 ${fmt(bx - sr)} ${sy} Z`);
  }

  // 2) 重力倾泻水柱（自 (bx, by) 向下加速落入液面，带微幅毛细波纹）
  if (waterLevel > by - 10) {
    const yEnd = Math.min(yTip, Math.max(by + 16, waterLevel + 32));
    const steps = 10;
    const leftPts = [];
    const rightPts = [];
    const baseSpoutW = Math.max(12, Math.min(26, W * 0.018));
    const poolJoinBoost = u > 0 ? Math.min(W * 0.14, Math.pow(u, 0.7) * W * 0.16) : 0;

    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const y = by + (yEnd - by) * t;
      const neck = 1 - 0.18 * Math.sin(t * Math.PI);
      const flare = Math.pow(t, 2.1) * (14 + poolJoinBoost);
      const halfW = baseSpoutW * neck + flare;
      const wobble = (Math.sin(t * 9.5 - p * 26) * 4.5 + Math.cos(t * 15 + p * 18) * 2.2) * Math.sin(t * Math.PI);
      const cx = bx + wobble;
      leftPts.push([cx - halfW, y]);
      rightPts.push([cx + halfW, y]);
    }

    const parts = [`M ${fmt(leftPts[0][0])} ${fmt(leftPts[0][1])}`];
    parts.push(`L ${fmt(rightPts[0][0])} ${fmt(rightPts[0][1])}`);
    for (let i = 1; i < rightPts.length; i += 1) {
      parts.push(`L ${fmt(rightPts[i][0])} ${fmt(rightPts[i][1])}`);
    }
    const tipR = Math.max(10, (rightPts[steps][0] - leftPts[steps][0]) * 0.5);
    parts.push(`Q ${fmt(bx)} ${fmt(yEnd + tipR * 0.65)} ${fmt(leftPts[steps][0])} ${fmt(leftPts[steps][1])}`);
    for (let i = steps - 1; i >= 0; i -= 1) {
      parts.push(`L ${fmt(leftPts[i][0])} ${fmt(leftPts[i][1])}`);
    }
    parts.push('Z');
    subpaths.push(parts.join(' '));
    streamEdges = { leftPts, rightPts, yEnd };
  }

  // 3) 触底铺开 + 双谐波液面涌升（覆盖全宽直至淹没顶部）
  const splashFactor = u > 0 ? Math.sin(Math.PI * Math.min(1, u / 0.55)) : 0;
  if (u > 0.001) {
    const segs = 26;
    const amp = Math.max(10, Math.min(36, H * 0.038)) * Math.sin(Math.PI * Math.pow(u, 0.76));
    const sigma = Math.max(70, W * (0.10 + 0.38 * u));
    const xMin = -14;
    const xMax = W + 14;
    for (let i = 0; i <= segs; i += 1) {
      const rx = i / segs;
      const x = xMin + (xMax - xMin) * rx;
      const dist = x - bx;
      const w1 = Math.sin((dist / Math.max(120, W * 0.19)) - p * 18);
      const w2 = 0.52 * Math.sin((x / Math.max(95, W * 0.12)) + p * 24);
      const impact = -0.55 * Math.exp(-((dist * dist) / (2 * sigma * sigma))) * Math.cos(p * 28) * (1 - u * 0.75);
      const spreadLift = u < 0.25 ? (1 - Math.exp(-((dist * dist) / (2 * Math.pow(sigma * 1.15, 2))))) * (1 - u / 0.25) * 44 : 0;
      const y = waterLevel + amp * (w1 + w2 + impact) + spreadLift;
      wavePoints.push([x, y]);
    }

    const poolParts = [`M ${fmt(xMin)} ${fmt(H + 30)}`, `L ${fmt(wavePoints[0][0])} ${fmt(wavePoints[0][1])}`];
    for (let i = 0; i < wavePoints.length - 1; i += 1) {
      const [x0, y0] = wavePoints[i];
      const [x1, y1] = wavePoints[i + 1];
      const mx = (x0 + x1) / 2;
      const my = (y0 + y1) / 2;
      poolParts.push(`Q ${fmt(x0)} ${fmt(y0)} ${fmt(mx)} ${fmt(my)}`);
    }
    const last = wavePoints[wavePoints.length - 1];
    poolParts.push(`L ${fmt(last[0])} ${fmt(last[1])}`, `L ${fmt(xMax)} ${fmt(H + 30)}`, 'Z');
    subpaths.push(poolParts.join(' '));
  }

  return {
    clipPath: subpaths.length ? `path("${subpaths.join(' ')}")` : `circle(0px at ${bx}px ${by}px)`,
    wavePoints,
    streamEdges,
    splashFactor,
    waterLevel
  };
}

/** 创建固定全屏液面高光与水花画布（纯装饰，不挡交互，过渡完成即销毁）。 */
function createPourCanvas(W, H) {
  const canvas = document.createElement('canvas');
  canvas.className = 'vt-pour-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(1, Math.round(W * dpr));
  canvas.height = Math.max(1, Math.round(H * dpr));
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.scale(dpr, dpr);
  document.body.appendChild(canvas);
  return { canvas, ctx };
}

/** 在液面前沿绘制折射水光棱与溅起的小水珠。 */
function renderPourHighlights(ctx, W, H, frame, progress, origin, droplets, toDark) {
  if (!ctx) return;
  ctx.clearRect(0, 0, W, H);
  const fade = progress > 0.80 ? Math.max(0, 1 - (progress - 0.80) / 0.20) : 1;
  if (fade <= 0.01) return;

  const glowColor = toDark ? `rgba(56, 189, 248, ${(0.36 * fade).toFixed(3)})` : `rgba(45, 212, 191, ${(0.34 * fade).toFixed(3)})`;
  const rimColor = toDark ? `rgba(224, 247, 255, ${(0.76 * fade).toFixed(3)})` : `rgba(255, 255, 255, ${(0.88 * fade).toFixed(3)})`;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1) 液面高光浪棱
  if (frame.wavePoints.length > 2) {
    ctx.beginPath();
    ctx.moveTo(frame.wavePoints[0][0], frame.wavePoints[0][1]);
    for (let i = 0; i < frame.wavePoints.length - 1; i += 1) {
      const [x0, y0] = frame.wavePoints[i];
      const [x1, y1] = frame.wavePoints[i + 1];
      ctx.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
    }
    ctx.strokeStyle = glowColor;
    ctx.lineWidth = 11;
    ctx.stroke();

    ctx.strokeStyle = rimColor;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }

  // 2) 下落水柱两侧折射棱光
  if (frame.streamEdges && frame.streamEdges.leftPts.length > 1) {
    for (const side of [frame.streamEdges.leftPts, frame.streamEdges.rightPts]) {
      ctx.beginPath();
      ctx.moveTo(side[0][0], side[0][1]);
      for (let i = 1; i < side.length; i += 1) ctx.lineTo(side[i][0], side[i][1]);
      ctx.strokeStyle = glowColor;
      ctx.lineWidth = 6.5;
      ctx.stroke();
      ctx.strokeStyle = rimColor;
      ctx.lineWidth = 1.7;
      ctx.stroke();
    }
  }

  // 3) 触底飞溅微水珠
  const splashAge = Math.max(0, progress - 0.18);
  if (splashAge > 0 && splashAge < 0.65) {
    const dt = splashAge / 0.65;
    for (const d of droplets) {
      const x = origin.x + d.vx * dt;
      const y = (H - 8) + d.vy * dt + 0.5 * d.g * dt * dt;
      if (y > H + 12 || y < -12) continue;
      const alpha = Math.max(0, (1 - dt) * 0.85 * fade);
      ctx.beginPath();
      ctx.arc(x, y, d.r * (1 - dt * 0.35), 0, Math.PI * 2);
      ctx.fillStyle = toDark ? `rgba(186, 230, 253, ${alpha.toFixed(3)})` : `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
      ctx.fill();
    }
  }
  ctx.restore();
}

/**
 * 执行一次"带流体倒水波纹的"外观变更。
 * `apply` 里必须同步改完所有主题相关的属性/变量（View Transitions 会在回调返回后立刻取快照）。
 * 返回 true 表示走了动画，false 表示直切。
 */
function applyWithReveal(apply, ev) {
  if (typeof apply !== 'function') return false;
  if (busy || motionDisabled() || typeof document.startViewTransition !== 'function') {
    apply();
    return false;
  }
  const origin = revealOrigin(ev);
  setRevealVars(origin);
  busy = true;

  const canPour = typeof window !== 'undefined'
    && typeof window.requestAnimationFrame === 'function'
    && typeof document.createElement === 'function'
    && Boolean(document.body);

  let applied = false;
  const once = () => { if (applied) return; applied = true; apply(); };

  let pourCanvas = null;
  let rafId = 0;
  let cleaned = false;
  const cleanupVisuals = () => {
    if (cleaned) return;
    cleaned = true;
    if (rafId && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
    rafId = 0;
    if (pourCanvas) {
      try { pourCanvas.remove(); } catch { /* 忽略 */ }
      pourCanvas = null;
    }
    try {
      delete document.documentElement.dataset.vtPour;
      document.documentElement.style.removeProperty('--vt-pour-clip');
    } catch { /* 忽略 */ }
  };

  let pourDone = Promise.resolve();
  try {
    const W = window.innerWidth || 1000;
    const H = window.innerHeight || 600;
    if (canPour) {
      document.documentElement.dataset.vtPour = '1';
      const initial = buildLiquidPourPath(0.001, origin, W, H);
      document.documentElement.style.setProperty('--vt-pour-clip', initial.clipPath);
    }

    const t = document.startViewTransition(once);
    if (t && typeof t.updateCallbackDone?.then === 'function') t.updateCallbackDone.then(() => {}, once);
    setTimeout(once, BUSY_FALLBACK_MS);

    if (canPour && t && typeof t.ready?.then === 'function') {
      pourDone = t.ready.then(() => new Promise((resolve) => {
        const toDark = document.documentElement.getAttribute('data-theme') === 'dark';
        const { canvas, ctx } = createPourCanvas(W, H);
        pourCanvas = canvas;
        const droplets = Array.from({ length: 14 }, (_, idx) => {
          const dir = idx % 2 === 0 ? 1 : -1;
          const spread = 35 + ((idx * 37) % 190);
          return {
            vx: dir * spread * (0.7 + (idx % 4) * 0.28),
            vy: -(160 + ((idx * 53) % 190)),
            g: 560 + (idx % 3) * 90,
            r: 2.2 + (idx % 4) * 1.1
          };
        });
        const t0 = typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
        const tick = (now) => {
          if (cleaned) { resolve(); return; }
          const cur = typeof now === 'number' ? now : Date.now();
          const progress = Math.min(1, Math.max(0, (cur - t0) / POUR_MS));
          const frame = buildLiquidPourPath(progress, origin, W, H);
          document.documentElement.style.setProperty('--vt-pour-clip', frame.clipPath);
          renderPourHighlights(ctx, W, H, frame, progress, origin, droplets, toDark);
          if (progress < 1) {
            rafId = window.requestAnimationFrame(tick);
          } else {
            cleanupVisuals();
            resolve();
          }
        };
        rafId = window.requestAnimationFrame(tick);
      })).catch(() => { cleanupVisuals(); });
    }

    const done = () => { cleanupVisuals(); busy = false; };
    const timer = setTimeout(done, canPour ? POUR_MS + 350 : BUSY_FALLBACK_MS);
    const finishP = t && typeof t.finished?.then === 'function' ? t.finished : Promise.resolve();
    Promise.allSettled([finishP, pourDone]).then(() => { clearTimeout(timer); done(); });
  } catch {
    cleanupVisuals();
    once();
    busy = false;
    return false;
  }
  return true;
}

export { applyWithReveal, buildLiquidPourPath, motionDisabled, revealOrigin };
