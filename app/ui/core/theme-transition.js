// 主题切换的"从按钮处倒水铺满全屏"流体过渡（2026-12-22 参照 Liquid Theme Reveal / theme-pour 重构）。
//
// 真实浏览器中开启 View Transitions API，以单一 requestAnimationFrame 循环驱动
// ::view-transition-new(root) 的动态 SVG clip-path：
//   1. 细长液柱从点击按钮下缘自然摆动倾泻，伴随表面张力粗细微变与分离下落液滴；
//   2. 液柱落到底部产生抛物线飞溅小液滴与局部冲击涟漪；
//   3. 液体在底部积聚为持续起伏的多谐波波浪液面，平稳上涨覆盖全视口；
//   4. 可选 Web Audio API 本地合成阶段同步水声（默认关闭，随动画真实阶段触发，中断即停）。
// 在无完整 DOM/rAF 的单测桩环境中退化回既有 --vt-x/--vt-y/--vt-r 圆形波纹路径，保持 100% 兼容。
'use strict';

/** 上一次过渡是否还在跑：在跑的期间再开一次会被浏览器忽略，这时直接直切，别把用户的操作吞掉。 */
let busy = false;
/** 单测与过渡兜底时长（与 console-theme-transition.test.mjs 800ms 断言对齐）。 */
const REVEAL_MS = 500;
const BUSY_FALLBACK_MS = REVEAL_MS + 200;
/** 真实浏览器倒水铺满动画总时长（ms）。 */
const POUR_MS = 1020;

const POUR_SOUND_KEY = 'qqa-pour-sound';
const POUR_VOLUME_KEY = 'qqa-pour-volume';
const POUR_DEFAULT_VOL = 0.45;

/** 单例 AudioContext 与当前活动音效会话（严格只在用户交互后按需创建，不自动播放）。 */
let pourAudioCtx = null;
let pourAudioNoiseBuf = null;
let pourActiveAudio = null;

/** 动效是否被关掉（用户设置优先，其次跟随系统 prefers-reduced-motion）。 */
function motionDisabled() {
  const mode = document.documentElement.dataset.motion || '';
  if (mode === 'off' || mode === 'reduced') return true;
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch { return false; }
}

/** 读取倒水转场音效偏好（默认关闭、音量 45%）。 */
function getPourSoundPrefs() {
  let enabled = false;
  let volume = POUR_DEFAULT_VOL;
  try {
    if (typeof localStorage !== 'undefined') {
      enabled = localStorage.getItem(POUR_SOUND_KEY) === '1';
      const rawVol = localStorage.getItem(POUR_VOLUME_KEY);
      if (rawVol !== null && rawVol !== '') {
        const parsed = Number(rawVol);
        if (Number.isFinite(parsed)) volume = Math.max(0, Math.min(1, parsed));
      }
    }
  } catch { /* 忽略隐私模式只读异常 */ }
  return { enabled, volume };
}

/** 写入倒水转场音效偏好并广播给外观面板 / 浮层同步。 */
function setPourSoundPrefs({ enabled, volume } = {}) {
  const cur = getPourSoundPrefs();
  const nextEnabled = typeof enabled === 'boolean' ? enabled : cur.enabled;
  const nextVolume = Number.isFinite(Number(volume))
    ? Math.max(0, Math.min(1, Math.round(Number(volume) * 100) / 100))
    : cur.volume;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(POUR_SOUND_KEY, nextEnabled ? '1' : '0');
      localStorage.setItem(POUR_VOLUME_KEY, String(nextVolume));
    }
  } catch { /* 忽略只读存储 */ }
  if (!nextEnabled || nextVolume <= 0) {
    try { pourActiveAudio?.stop?.(); } catch { /* 忽略 */ }
    pourActiveAudio = null;
  }
  try {
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('qqa:pour-sound', {
        detail: { enabled: nextEnabled, volume: nextVolume }
      }));
    }
  } catch { /* 忽略无 CustomEvent 单测环境 */ }
  return { enabled: nextEnabled, volume: nextVolume };
}

/** 按需获取/解锁 Web Audio 上下文（仅用户手势内调用）。 */
function pourEnsureAudioContext() {
  try {
    const Ctor = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext);
    if (typeof Ctor !== 'function') return null;
    if (!pourAudioCtx || pourAudioCtx.state === 'closed') {
      pourAudioCtx = new Ctor();
      pourAudioNoiseBuf = null;
    }
    if (pourAudioCtx.state === 'suspended' && typeof pourAudioCtx.resume === 'function') {
      pourAudioCtx.resume().catch(() => {});
    }
    return pourAudioCtx;
  } catch {
    return null;
  }
}

/** 构造 1.5 秒柔和粉红感滤波噪声缓冲，供水花与连续流水复用。 */
function pourNoiseBuffer(ctx) {
  if (pourAudioNoiseBuf && pourAudioNoiseBuf.sampleRate === ctx.sampleRate) return pourAudioNoiseBuf;
  const len = Math.max(1, Math.floor(ctx.sampleRate * 1.5));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  let b0 = 0; let b1 = 0; let b2 = 0;
  for (let i = 0; i < len; i += 1) {
    const w = Math.random() * 2 - 1;
    b0 = 0.997 * b0 + w * 0.029;
    b1 = 0.985 * b1 + w * 0.032;
    b2 = 0.950 * b2 + w * 0.048;
    data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + w * 0.16) * 0.55));
  }
  pourAudioNoiseBuf = buf;
  return buf;
}

/** 播放极轻的简短水滴切换反馈（用于减少动效模式或开关试听）。 */
function previewPourSound(toDark = false) {
  const prefs = getPourSoundPrefs();
  if (!prefs.enabled || prefs.volume <= 0) return false;
  const ctx = pourEnsureAudioContext();
  if (!ctx) return false;
  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(toDark ? 440 : 590, now);
    osc.frequency.exponentialRampToValueAtTime(toDark ? 250 : 860, now + 0.06);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.075 * prefs.volume, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.085);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.095);
    return true;
  } catch {
    return false;
  }
}

/** 启动一次与液体动画真实阶段绑定的同步水声会话。 */
function pourStartAudioSession(toDark) {
  try { pourActiveAudio?.stop?.(); } catch { /* 忽略 */ }
  pourActiveAudio = null;

  const prefs = getPourSoundPrefs();
  if (!prefs.enabled || prefs.volume <= 0) return null;
  const ctx = pourEnsureAudioContext();
  if (!ctx) return null;

  const vol = prefs.volume;
  let stopped = false;
  let impacted = false;
  let flowNode = null;
  let flowFilter = null;
  let flowGain = null;
  let master = null;

  try {
    master = ctx.createGain();
    master.gain.setValueAtTime(vol, ctx.currentTime);
    master.connect(ctx.destination);

    // 阶段 1：开始流出（短促滴落/倾倒声：浅→深低沉，深→浅清亮）
    const t0 = ctx.currentTime;
    const dripOsc = ctx.createOscillator();
    const dripGain = ctx.createGain();
    dripOsc.type = 'sine';
    dripOsc.frequency.setValueAtTime(toDark ? 490 : 640, t0);
    dripOsc.frequency.exponentialRampToValueAtTime(toDark ? 235 : 910, t0 + 0.055);
    dripGain.gain.setValueAtTime(0.0001, t0);
    dripGain.gain.linearRampToValueAtTime(0.08, t0 + 0.008);
    dripGain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.075);
    dripOsc.connect(dripGain);
    dripGain.connect(master);
    dripOsc.start(t0);
    dripOsc.stop(t0 + 0.085);
  } catch {
    return null;
  }

  const startFlow = () => {
    if (stopped || flowNode) return;
    try {
      const now = ctx.currentTime;
      const src = ctx.createBufferSource();
      src.buffer = pourNoiseBuffer(ctx);
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.Q.setValueAtTime(2.6, now);
      filter.frequency.setValueAtTime(toDark ? 300 : 480, now);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.055, now + 0.06);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(master);
      src.start(now);
      flowNode = src;
      flowFilter = filter;
      flowGain = gain;
    } catch { /* 忽略 */ }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    try {
      const now = ctx.currentTime;
      if (flowGain) {
        flowGain.gain.cancelScheduledValues(now);
        flowGain.gain.setTargetAtTime(0.0001, now, 0.018);
      }
      if (master) {
        master.gain.cancelScheduledValues(now);
        master.gain.setTargetAtTime(0.0001, now, 0.02);
      }
      const n = flowNode;
      const m = master;
      flowNode = null;
      flowFilter = null;
      flowGain = null;
      setTimeout(() => {
        try { n?.stop?.(); n?.disconnect?.(); } catch { /* 忽略 */ }
        try { m?.disconnect?.(); } catch { /* 忽略 */ }
      }, 90);
    } catch { /* 忽略 */ }
    if (pourActiveAudio === ctrl) pourActiveAudio = null;
  };

  const ctrl = {
    // 阶段 2：触底水花声（由动画实际触底帧触发）
    onImpact() {
      if (stopped || impacted) return;
      impacted = true;
      try {
        const now = ctx.currentTime;
        const splash = ctx.createBufferSource();
        splash.buffer = pourNoiseBuffer(ctx);
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.Q.setValueAtTime(1.8, now);
        bp.frequency.setValueAtTime(toDark ? 680 : 1120, now);
        bp.frequency.exponentialRampToValueAtTime(toDark ? 340 : 620, now + 0.11);
        const sg = ctx.createGain();
        sg.gain.setValueAtTime(0.0001, now);
        sg.gain.linearRampToValueAtTime(0.11, now + 0.012);
        sg.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
        splash.connect(bp);
        bp.connect(sg);
        sg.connect(master);
        splash.start(now);
        splash.stop(now + 0.14);

        // 两颗微气泡水韵
        for (const [dt, f0, f1] of [[0.018, toDark ? 360 : 520, toDark ? 520 : 820], [0.055, toDark ? 420 : 660, toDark ? 600 : 980]]) {
          const bo = ctx.createOscillator();
          const bg = ctx.createGain();
          bo.type = 'sine';
          bo.frequency.setValueAtTime(f0, now + dt);
          bo.frequency.exponentialRampToValueAtTime(f1, now + dt + 0.045);
          bg.gain.setValueAtTime(0.0001, now + dt);
          bg.gain.linearRampToValueAtTime(0.045, now + dt + 0.008);
          bg.gain.exponentialRampToValueAtTime(0.0001, now + dt + 0.055);
          bo.connect(bg);
          bg.connect(master);
          bo.start(now + dt);
          bo.stop(now + dt + 0.06);
        }
      } catch { /* 忽略 */ }
      startFlow();
    },
    // 阶段 3：液面上涨连续流水调制（音高随真实水位 fill 平滑上扬）
    onRising(fill) {
      if (stopped) return;
      if (!flowNode && fill > 0.02) startFlow();
      if (!flowFilter || !flowGain) return;
      try {
        const f = Math.max(0, Math.min(1, Number(fill) || 0));
        const now = ctx.currentTime;
        const targetHz = toDark ? (280 + f * 340) : (460 + f * 520);
        const targetGain = f > 0.86 ? 0.055 * Math.max(0, (1 - f) / 0.14) : 0.055;
        flowFilter.frequency.setTargetAtTime(targetHz, now, 0.04);
        flowGain.gain.setTargetAtTime(Math.max(0.0001, targetGain), now, 0.04);
      } catch { /* 忽略 */ }
    },
    // 阶段 4：正常完成柔和收尾音（被中断时不播）
    onComplete() {
      if (stopped) return;
      try {
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(toDark ? 330 : 587, now);
        osc.frequency.exponentialRampToValueAtTime(toDark ? 440 : 784, now + 0.075);
        g.gain.setValueAtTime(0.0001, now);
        g.gain.linearRampToValueAtTime(0.055, now + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 0.095);
        osc.connect(g);
        g.connect(master);
        osc.start(now);
        osc.stop(now + 0.11);
      } catch { /* 忽略 */ }
      setTimeout(stop, 95);
    },
    stop
  };

  pourActiveAudio = ctrl;
  return ctrl;
}

/**
 * 扩散的圆心与半径（兼作默认坐标）。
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

/** 计算液体出水口位置：按钮触发时精确对齐到按钮正下方边缘，复刻原帖从切换按钮流出的观感。 */
function pourSpoutOrigin(ev, fallbackOrigin) {
  const w = window.innerWidth || 1000;
  const h = window.innerHeight || 600;
  const el = ev && ev.currentTarget;
  if (el && typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) {
      return {
        x: Math.round(Math.max(14, Math.min(w - 14, r.left + r.width / 2))),
        y: Math.round(Math.max(0, Math.min(h - 10, r.bottom - 2))),
        r: fallbackOrigin.r
      };
    }
  }
  return fallbackOrigin;
}

/** 把圆心与半径写进 <html> 的内联变量（给基础 keyframes 与单测断言用）。 */
function setRevealVars(origin) {
  const style = document.documentElement.style;
  style.setProperty('--vt-x', `${origin.x}px`);
  style.setProperty('--vt-y', `${origin.y}px`);
  style.setProperty('--vt-r', `${origin.r}px`);
}

const pourFmt = (n) => (Math.round(n * 10) / 10).toString();

/** 顺时针圆形 SVG 子路径：确保与液柱、波浪在 nonzero 规则下融为一体并各自揭示新主题。 */
function pourCirclePath(cx, cy, r) {
  const rr = Math.max(1.2, r);
  const rf = pourFmt(rr);
  const yf = pourFmt(cy);
  return `M ${pourFmt(cx - rr)} ${yf} A ${rf} ${rf} 0 1 1 ${pourFmt(cx + rr)} ${yf} A ${rf} ${rf} 0 1 1 ${pourFmt(cx - rr)} ${yf} Z`;
}

/** 确定性下落分离液滴与触底飞溅参数表（无随机抖动，60fps 轨迹顺滑连贯）。 */
const POUR_FALL_DROPS = [
  { delay: 0.015, speed: 1.14, dx: -13, r: 4.1 },
  { delay: 0.045, speed: 1.07, dx: 12, r: 3.4 },
  { delay: 0.085, speed: 1.18, dx: -9, r: 4.8 },
  { delay: 0.130, speed: 1.02, dx: 14, r: 3.1 }
];

const POUR_SPLASH_DROPS = [
  { vx: -152, vy: -225, g: 760, r: 4.8, dt: 0.00 },
  { vx: 148, vy: -235, g: 780, r: 4.6, dt: 0.00 },
  { vx: -98, vy: -285, g: 820, r: 5.3, dt: 0.01 },
  { vx: 104, vy: -275, g: 810, r: 5.1, dt: 0.01 },
  { vx: -215, vy: -165, g: 710, r: 3.8, dt: 0.02 },
  { vx: 210, vy: -172, g: 720, r: 3.9, dt: 0.02 },
  { vx: -58, vy: -315, g: 890, r: 4.1, dt: 0.03 },
  { vx: 62, vy: -308, g: 880, r: 4.0, dt: 0.03 },
  { vx: -130, vy: -195, g: 760, r: 3.0, dt: 0.05 },
  { vx: 126, vy: -188, g: 760, r: 2.9, dt: 0.05 }
];

/**
 * 计算某一时刻 progress ∈ [0, 1] 的 Liquid Theme Reveal（theme-pour）联合 SVG 裁剪轮廓：
 *   细长摆动液柱 + 分离下落液滴 + 触底飞溅水珠 + 底部涌升多谐波波浪液面。
 */
function buildLiquidPourPath(progress, origin, width, height) {
  const p = Math.max(0, Math.min(1, Number(progress) || 0));
  const W = Math.max(1, Number(width) || 1);
  const H = Math.max(1, Number(height) || 1);
  const bx = Math.max(0, Math.min(W, Number(origin?.x ?? W / 2)));
  const by = Math.max(0, Math.min(H, Number(origin?.y ?? 0)));

  if (p >= 0.999) {
    return {
      clipPath: 'none',
      wavePoints: [],
      streamEdges: null,
      droplets: [],
      splashDroplets: [],
      splashFactor: 0,
      waterLevel: -60,
      streamHit: true,
      fill: 1
    };
  }

  const streamHitP = by > H * 0.78 ? 0.11 : 0.22;
  const sProg = Math.min(1, p / streamHitP);
  const yTip = by + (H + 14 - by) * Math.pow(sProg, 1.55);
  const streamHit = yTip >= H - 4;

  const poolStart = Math.max(0.07, streamHitP - 0.035);
  const poolSpan = 0.96 - poolStart;
  const u = Math.max(0, Math.min(1, (p - poolStart) / poolSpan));
  const fill = 1 - Math.pow(1 - u, 1.95);
  const waterLevel = H + 20 - (H + 76) * fill;

  const subpaths = [];
  let streamEdges = null;
  const wavePoints = [];
  const droplets = [];
  const splashDroplets = [];

  // 1) 按钮出水口润湿珠（纤细自然，液面淹过按钮时顺滑收口）
  if (waterLevel > by - 14) {
    const spoutR = Math.max(5, Math.min(10.5, W * 0.0078)) * (1 - u * 0.28);
    subpaths.push(pourCirclePath(bx, by, spoutR));
  }

  // 提前计算波浪在落水点 x = bx 处的精确液面高度，确保液柱始终无缝插入波谷而不悬空
  const waveAmp = u > 0.001 ? Math.max(9, Math.min(26, H * 0.028)) * Math.sin(Math.PI * Math.pow(u, 0.72)) : 0;
  const waveAtBx = u > 0.001
    ? waterLevel + waveAmp * (
      Math.sin(-p * 17)
      + 0.48 * Math.sin((bx / Math.max(88, W * 0.11)) + p * 23)
      + 0.20 * Math.cos(-p * 31) * (1 - u * 0.65)
      - 0.62 * Math.cos(p * 26) * (1 - u * 0.72)
    )
    : H + 20;

  // 2) 细长自然摆动液柱（严控半宽 5.5~9.5px，无缝插入真实波浪液面 waveAtBx，仅在交界 26px 内做柔和弯月面）
  if (waveAtBx > by - 8) {
    const yEnd = Math.min(yTip, Math.max(by + 12, waveAtBx + 22));
    const steps = 16;
    const leftPts = [];
    const rightPts = [];
    const baseHalfW = Math.max(5.5, Math.min(9.5, W * 0.0072));
    const pinchFade = waveAtBx < by + 56 ? Math.max(0.35, (waveAtBx - by + 10) / 66) : 1;

    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const y = by + (yEnd - by) * t;
      // 表面张力引起的粗细微变化（顶部稍阔、中段细长微搏动）
      const taper = 1.06 - 0.22 * t + 0.14 * Math.sin(t * 14 - p * 28);
      // 仅在落入真实波浪液面 waveAtBx 附近的 26px 内做柔和弯月面过渡，无缝衔接波面
      const distAboveWave = Math.max(0, waveAtBx + 6 - y);
      const meniscus = (u > 0.01 && distAboveWave < 26)
        ? Math.pow(1 - distAboveWave / 26, 2.2) * Math.min(13, baseHalfW * 1.35)
        : 0;
      const halfW = Math.max(3.2, baseHalfW * taper * pinchFade + meniscus);
      const sway = (Math.sin(t * 7.5 - p * 22) * 2.4 + Math.cos(t * 13 + p * 16) * 0.9) * Math.sin(t * Math.PI);
      const cx = bx + sway;
      leftPts.push([cx - halfW, y]);
      rightPts.push([cx + halfW, y]);
    }

    const parts = [`M ${pourFmt(leftPts[0][0])} ${pourFmt(leftPts[0][1])}`];
    parts.push(`L ${pourFmt(rightPts[0][0])} ${pourFmt(rightPts[0][1])}`);
    for (let i = 1; i < rightPts.length; i += 1) {
      parts.push(`L ${pourFmt(rightPts[i][0])} ${pourFmt(rightPts[i][1])}`);
    }
    const tipHalf = Math.max(4, (rightPts[steps][0] - leftPts[steps][0]) * 0.5);
    parts.push(`Q ${pourFmt((leftPts[steps][0] + rightPts[steps][0]) * 0.5)} ${pourFmt(yEnd + tipHalf * 0.95)} ${pourFmt(leftPts[steps][0])} ${pourFmt(leftPts[steps][1])}`);
    for (let i = steps - 1; i >= 0; i -= 1) {
      parts.push(`L ${pourFmt(leftPts[i][0])} ${pourFmt(leftPts[i][1])}`);
    }
    parts.push('Z');
    subpaths.push(parts.join(' '));
    streamEdges = { leftPts, rightPts, yEnd, halfWidth: baseHalfW };
  }

  // 3) 液柱旁的分离下落液滴（作为 SVG clip-path 子路径，液滴内部直接揭示新主题）
  if (p > 0.015 && p < 0.38 && waterLevel > by + 32) {
    for (const d of POUR_FALL_DROPS) {
      const local = (p - d.delay) / (streamHitP * 1.15);
      if (local <= 0.04 || local >= 1.12) continue;
      const dy = by + (H - by) * Math.pow(Math.min(1.12, local * d.speed), 1.62);
      if (dy >= waterLevel - 2 || dy <= by + 6) continue;
      const cx = bx + d.dx * (0.45 + 0.55 * Math.sin(local * Math.PI));
      const r = d.r * (1 - 0.18 * Math.min(1, local));
      subpaths.push(pourCirclePath(cx, dy, r));
      droplets.push([cx, dy, r]);
    }
  }

  // 4) 触底抛物线飞溅小液滴（同样并入 SVG clip-path，飞溅点滴即刻透出新主题）
  const splashFactor = u > 0 ? Math.sin(Math.PI * Math.min(1, u / 0.50)) : 0;
  if (p >= streamHitP - 0.025 && p <= streamHitP + 0.42) {
    const launchY = Math.min(H - 6, waterLevel + 6);
    for (const s of POUR_SPLASH_DROPS) {
      const rawAge = (p - (streamHitP - 0.02 + s.dt)) / 0.36;
      if (rawAge <= 0.01 || rawAge >= 1) continue;
      const x = bx + s.vx * rawAge;
      const y = launchY + s.vy * rawAge + 0.5 * s.g * rawAge * rawAge;
      if (x < -12 || x > W + 12 || y < -12 || y > waterLevel + 4) continue;
      const r = s.r * (1 - 0.36 * rawAge);
      if (r < 1.4) continue;
      subpaths.push(pourCirclePath(x, y, r));
      splashDroplets.push([x, y, r]);
    }
  }

  // 5) 底部积聚 + 持续起伏的多谐波波浪液面（平滑上涨直至铺满整个视口）
  if (u > 0.001) {
    const segs = 28;
    const amp = Math.max(9, Math.min(26, H * 0.028)) * Math.sin(Math.PI * Math.pow(u, 0.72));
    const sigma = Math.max(64, W * (0.08 + 0.30 * u));
    const xMin = -16;
    const xMax = W + 16;
    for (let i = 0; i <= segs; i += 1) {
      const rx = i / segs;
      const x = xMin + (xMax - xMin) * rx;
      const dist = x - bx;
      const w1 = Math.sin((dist / Math.max(130, W * 0.21)) - p * 17);
      const w2 = 0.48 * Math.sin((x / Math.max(88, W * 0.11)) + p * 23);
      const w3 = 0.20 * Math.cos((dist / Math.max(54, W * 0.06)) - p * 31) * (1 - u * 0.65);
      // 落水点局部冲击凹坑与微涟漪
      const impact = -0.62 * Math.exp(-((dist * dist) / (2 * sigma * sigma))) * Math.cos(p * 26) * (1 - u * 0.72);
      const spreadLift = u < 0.22
        ? (1 - Math.exp(-((dist * dist) / (2 * Math.pow(sigma * 1.1, 2))))) * (1 - u / 0.22) * 34
        : 0;
      const y = waterLevel + amp * (w1 + w2 + w3 + impact) + spreadLift;
      wavePoints.push([x, y]);
    }

    const poolParts = [`M ${pourFmt(xMin)} ${pourFmt(H + 30)}`, `L ${pourFmt(wavePoints[0][0])} ${pourFmt(wavePoints[0][1])}`];
    for (let i = 0; i < wavePoints.length - 1; i += 1) {
      const [x0, y0] = wavePoints[i];
      const [x1, y1] = wavePoints[i + 1];
      const mx = (x0 + x1) / 2;
      const my = (y0 + y1) / 2;
      poolParts.push(`Q ${pourFmt(x0)} ${pourFmt(y0)} ${pourFmt(mx)} ${pourFmt(my)}`);
    }
    const last = wavePoints[wavePoints.length - 1];
    poolParts.push(`L ${pourFmt(last[0])} ${pourFmt(last[1])}`, `L ${pourFmt(xMax)} ${pourFmt(H + 30)}`, 'Z');
    subpaths.push(poolParts.join(' '));
  }

  return {
    clipPath: subpaths.length ? `path("${subpaths.join(' ')}")` : `circle(0px at ${bx}px ${by}px)`,
    wavePoints,
    streamEdges,
    droplets,
    splashDroplets,
    splashFactor,
    waterLevel,
    streamHit,
    fill
  };
}

/** 创建固定全屏轻质液面折光细丝画布（纯装饰，不挡交互，过渡完成即销毁）。 */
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

/** 克制的 1px 液面微折光细丝（绝不画厚重霓虹粗边，让新旧主题轮廓对比成为视觉主角）。 */
function renderPourHighlights(ctx, W, H, frame, progress, toDark) {
  if (!ctx) return;
  ctx.clearRect(0, 0, W, H);
  const fade = progress > 0.82 ? Math.max(0, 1 - (progress - 0.82) / 0.18) : 1;
  if (fade <= 0.01) return;

  const rimColor = toDark
    ? `rgba(186, 230, 253, ${(0.22 * fade).toFixed(3)})`
    : `rgba(255, 255, 255, ${(0.34 * fade).toFixed(3)})`;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = rimColor;
  ctx.lineWidth = 1.15;

  if (frame.wavePoints.length > 2) {
    ctx.beginPath();
    ctx.moveTo(frame.wavePoints[0][0], frame.wavePoints[0][1]);
    for (let i = 0; i < frame.wavePoints.length - 1; i += 1) {
      const [x0, y0] = frame.wavePoints[i];
      const [x1, y1] = frame.wavePoints[i + 1];
      ctx.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
    }
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * 执行一次"带流体倒水揭示的"外观变更。
 * `apply` 里必须同步改完所有主题相关的属性/变量（View Transitions 会在回调返回后立刻取快照）。
 * 返回 true 表示走了动画，false 表示直切。
 */
function applyWithReveal(apply, ev) {
  if (typeof apply !== 'function') return false;
  if (busy || motionDisabled() || typeof document.startViewTransition !== 'function') {
    const reducedSound = !busy && motionDisabled();
    apply();
    if (reducedSound) {
      const toDark = document.documentElement.getAttribute?.('data-theme') === 'dark';
      previewPourSound(toDark);
    }
    return false;
  }
  const origin = revealOrigin(ev);
  const spout = pourSpoutOrigin(ev, origin);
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
  let audioSession = null;
  let visHandler = null;

  const cleanupVisuals = (completedNormally = false) => {
    if (cleaned) return;
    cleaned = true;
    if (rafId && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
    rafId = 0;
    if (visHandler && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', visHandler);
      visHandler = null;
    }
    if (audioSession) {
      if (completedNormally) audioSession.onComplete();
      else audioSession.stop();
      audioSession = null;
    }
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
      const initial = buildLiquidPourPath(0.001, spout, W, H);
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
        audioSession = pourStartAudioSession(toDark);

        if (typeof document.addEventListener === 'function') {
          visHandler = () => {
            if (document.hidden) {
              cleanupVisuals(false);
              resolve();
            }
          };
          document.addEventListener('visibilitychange', visHandler);
        }

        const t0 = typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now();
        const tick = (now) => {
          if (cleaned) { resolve(); return; }
          const cur = typeof now === 'number' ? now : Date.now();
          const progress = Math.min(1, Math.max(0, (cur - t0) / POUR_MS));
          const frame = buildLiquidPourPath(progress, spout, W, H);
          document.documentElement.style.setProperty('--vt-pour-clip', frame.clipPath);
          renderPourHighlights(ctx, W, H, frame, progress, toDark);

          if (audioSession) {
            if (frame.streamHit) audioSession.onImpact();
            if (frame.fill > 0.01) audioSession.onRising(frame.fill);
          }

          if (progress < 1) {
            rafId = window.requestAnimationFrame(tick);
          } else {
            cleanupVisuals(true);
            try { if (typeof t.skipTransition === 'function') t.skipTransition(); } catch { /* 忽略 */ }
            resolve();
          }
        };
        rafId = window.requestAnimationFrame(tick);
      })).catch(() => { cleanupVisuals(false); });
    }

    const done = () => { cleanupVisuals(false); busy = false; };
    const timer = setTimeout(done, canPour ? POUR_MS + 350 : BUSY_FALLBACK_MS);
    const finishP = t && typeof t.finished?.then === 'function' ? t.finished : Promise.resolve();
    Promise.allSettled([finishP, pourDone]).then(() => { clearTimeout(timer); done(); });
  } catch {
    cleanupVisuals(false);
    once();
    busy = false;
    return false;
  }
  return true;
}

export {
  applyWithReveal,
  buildLiquidPourPath,
  getPourSoundPrefs,
  motionDisabled,
  previewPourSound,
  revealOrigin,
  setPourSoundPrefs
};
