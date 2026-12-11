// 社交星图 60fps 伪 3D 宇宙星轨 Canvas 渲染引擎（零外部依赖，浏览器 ES Module）
// 约定：全部顶层标识符统一以 ST6M_ / st6m 开头，避免共享 vm 沙箱命名冲突；禁止出现双星号以遵守 ui-markdown-stars 门禁。
'use strict';

const ST6M_COLORS = {
  chat: '#38bdf8',
  qzone: '#fb7185',
  like: '#fbbf24',
  echo: '#c084fc'
};

const ST6M_RGB = {
  chat: [56, 189, 248],
  qzone: [251, 113, 133],
  like: [251, 191, 36],
  echo: [192, 132, 252]
};

const ST6M_RINGS = [0.43, 0.69, 0.94];
const ST6M_DEFAULT_CAM = { yaw: 0.28, pitch: 0.48, zoom: 1.0 };

function st6mClamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function st6mRgba(rgb, alpha) {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${st6mClamp(alpha, 0, 1).toFixed(3)})`;
}

function st6mHash(str) {
  const s = String(str || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function st6mMakeRng(seed) {
  let s = (seed >>> 0) || 1337;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function st6mPrimaryChannel(node) {
  const chs = Array.isArray(node?.channels) ? node.channels : [];
  if (chs.includes('echo')) return 'echo';
  if (chs.includes('qzone')) return 'qzone';
  if (chs.includes('like')) return 'like';
  return 'chat';
}

function st6mIsReducedMotion() {
  try {
    const mode = document.documentElement?.getAttribute('data-motion');
    if (mode === 'reduced' || mode === 'off') return true;
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }
  } catch {
    return false;
  }
  return false;
}

function st6mBuildBackdrop(width, height, dpr) {
  if (typeof document === 'undefined' || width <= 0 || height <= 0) return null;
  const off = document.createElement('canvas');
  off.width = Math.max(1, Math.round(width * dpr));
  off.height = Math.max(1, Math.round(height * dpr));
  const ctx = typeof off.getContext === 'function' ? off.getContext('2d') : null;
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const cx = width * 0.5;
  const cy = height * 0.5;
  const maxR = Math.hypot(width, height) * 0.66;

  const baseGrad = ctx.createRadialGradient(cx, cy * 0.86, 12, cx, cy, maxR);
  baseGrad.addColorStop(0, '#142048');
  baseGrad.addColorStop(0.42, '#0a102a');
  baseGrad.addColorStop(0.78, '#060a1c');
  baseGrad.addColorStop(1, '#040713');
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, width, height);

  const clouds = [
    { x: width * 0.24, y: height * 0.28, r: maxR * 0.56, col: [251, 113, 133], a: 0.145 },
    { x: width * 0.78, y: height * 0.70, r: maxR * 0.62, col: [168, 85, 247], a: 0.155 },
    { x: width * 0.76, y: height * 0.22, r: maxR * 0.48, col: [56, 189, 248], a: 0.125 },
    { x: width * 0.30, y: height * 0.78, r: maxR * 0.42, col: [251, 191, 36], a: 0.055 }
  ];
  for (const c of clouds) {
    const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, c.r);
    g.addColorStop(0, st6mRgba(c.col, c.a));
    g.addColorStop(0.5, st6mRgba(c.col, c.a * 0.32));
    g.addColorStop(1, st6mRgba(c.col, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
  }

  const rng = st6mMakeRng(90210);
  for (let i = 0; i < 90; i += 1) {
    const sx = rng() * width;
    const sy = rng() * height;
    const sr = 0.4 + rng() * 0.9;
    ctx.fillStyle = `rgba(219,234,254,${(0.08 + rng() * 0.22).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(sx, sy, sr, 0, Math.PI * 2);
    ctx.fill();
  }

  const vig = ctx.createRadialGradient(cx, cy, maxR * 0.44, cx, cy, maxR * 0.98);
  vig.addColorStop(0, 'rgba(3,6,18,0)');
  vig.addColorStop(1, 'rgba(2,5,16,0.52)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, width, height);
  return off;
}

function st6mCreateStarfield(count) {
  const rng = st6mMakeRng(20261211);
  const palette = ['#e2e8f0', '#bae6fd', '#fbcfe8', '#ddd6fe', '#fde68a'];
  const list = [];
  for (let i = 0; i < count; i += 1) {
    const layer = i % 3;
    list.push({
      nx: rng(),
      ny: rng(),
      depth: layer === 0 ? 0.18 : (layer === 1 ? 0.40 : 0.68),
      size: layer === 0 ? 0.65 + rng() * 0.7 : (layer === 1 ? 0.9 + rng() * 0.9 : 1.1 + rng() * 1.15),
      phase: rng() * Math.PI * 2,
      speed: 0.8 + rng() * 2.1,
      baseAlpha: 0.24 + rng() * 0.56,
      color: palette[Math.floor(rng() * palette.length)],
      sparkle: i < 14
    });
  }
  return list;
}

function st6mBuildLayout(rawNodes, prevItems) {
  const prevMap = new Map();
  if (Array.isArray(prevItems)) {
    for (const p of prevItems) prevMap.set(p.uin, p);
  }
  const list = Array.isArray(rawNodes) ? rawNodes : [];
  const total = list.length;
  const items = list.map((node, idx) => {
    const ring = idx < 5 ? 0 : (idx < 12 ? 1 : 2);
    const ringCount = ring === 0
      ? Math.min(5, total)
      : (ring === 1 ? Math.min(7, Math.max(1, total - 5)) : Math.max(1, total - 12));
    const ringIdx = ring === 0 ? idx : (ring === 1 ? idx - 5 : idx - 12);
    const h = st6mHash(node.uin || node.name || idx);
    const jitter = ((h % 1000) / 1000 - 0.5) * 0.18;
    const ringOffset = ring === 0 ? -Math.PI * 0.42 : (ring === 1 ? 0.34 : -0.18);
    const baseAngle = ringOffset + (ringIdx / Math.max(1, ringCount)) * Math.PI * 2 + jitter;
    const score = Number(node.totalScore) || 10;
    const primaryCh = st6mPrimaryChannel(node);
    const chs = Array.isArray(node.channels) && node.channels.length ? node.channels : ['chat'];
    const photonCount = score >= 50 ? 2 : 1;
    const photons = [];
    for (let p = 0; p < photonCount; p += 1) {
      photons.push({
        offset: ((h % 97) / 97 + p / photonCount) % 1,
        speed: 0.16 + ((h >> 4) % 10) * 0.011 + (ring === 0 ? 0.05 : 0),
        reverse: p % 2 === 1
      });
    }
    const uin = String(node.uin || '');
    const old = prevMap.get(uin);
    return {
      uin,
      node,
      idx,
      ring,
      radiusRatio: ST6M_RINGS[ring],
      baseAngle,
      yRatio: (((h >> 8) % 100) / 100 - 0.5) * 0.15,
      orbitDrift: (ring === 0 ? 0.022 : (ring === 1 ? 0.014 : 0.009)) * (ring === 1 ? -1 : 1),
      score,
      primaryCh,
      color: ST6M_COLORS[primaryCh] || ST6M_COLORS.chat,
      rgb: ST6M_RGB[primaryCh] || ST6M_RGB.chat,
      channels: chs,
      radius: st6mClamp(6.8 + score * 0.095 + (node.isAdmin ? 2.2 : 0), 7.2, 16.5),
      arcLift: (idx % 2 === 0 ? 1 : -1) * (0.14 + (ring * 0.05)),
      satPhase: ((h >> 12) % 628) / 100,
      photons,
      flash: old ? old.flash : 0,
      dimFactor: old ? old.dimFactor : 1
    };
  });

  const webLinks = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i];
      const b = items[j];
      if (Math.abs(a.ring - b.ring) > 1) continue;
      let shared = 0;
      for (const ch of a.channels) {
        if (b.channels.includes(ch)) shared += 1;
      }
      if (shared < 2) continue;
      const dAng = Math.abs(Math.atan2(Math.sin(a.baseAngle - b.baseAngle), Math.cos(a.baseAngle - b.baseAngle)));
      if (dAng < 1.35) {
        webLinks.push({ a, b, shared, strength: shared * 0.4 + (1.35 - dAng) * 0.3 });
      }
    }
  }
  webLinks.sort((x, y) => y.strength - x.strength);
  return { items, webLinks: webLinks.slice(0, 16) };
}

function st6mProject(x, y, z, cam, cx, cy, baseR) {
  const cosY = Math.cos(cam.yaw);
  const sinY = Math.sin(cam.yaw);
  const rx = x * cosY - z * sinY;
  const rz1 = x * sinY + z * cosY;

  const cosP = Math.cos(cam.pitch);
  const sinP = Math.sin(cam.pitch);
  const ry = y * cosP - rz1 * sinP;
  const rz = y * sinP + rz1 * cosP;

  const fov = 780;
  const camDist = 660 / cam.zoom;
  const depth = camDist + rz;
  if (depth <= 70) {
    return { sx: cx, sy: cy, scale: 0.1, z: rz, visible: false, depthAlpha: 0 };
  }
  const persp = fov / depth;
  const sx = cx + rx * persp;
  const sy = cy + ry * persp;
  const normZ = st6mClamp(rz / Math.max(120, baseR), -1, 1);
  const depthAlpha = st6mClamp(1 - (normZ + 1) * 0.24, 0.46, 1);
  return { sx, sy, scale: persp, z: rz, visible: true, depthAlpha };
}

function st6mQuadPoint(x0, y0, cx, cy, x1, y1, t) {
  const mt = 1 - t;
  return {
    x: mt * mt * x0 + 2 * mt * t * cx + t * t * x1,
    y: mt * mt * y0 + 2 * mt * t * cy + t * t * y1
  };
}

function st6mDrawRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function st6mMakeNoopController() {
  return {
    update() {},
    focusNode() {},
    setFilter() {},
    zoomBy() {},
    resetView() {},
    setAutoOrbit() {},
    toggleAutoOrbit() { return false; },
    triggerPulseBurst() {},
    resize() {},
    destroy() {}
  };
}

function st6MountStarMap(canvas, options = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') {
    return st6mMakeNoopController();
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return st6mMakeNoopController();
  }

  const callbacks = {
    onSelect: typeof options.onSelect === 'function' ? options.onSelect : null,
    onHover: typeof options.onHover === 'function' ? options.onHover : null,
    onOrbitStateChange: typeof options.onOrbitStateChange === 'function' ? options.onOrbitStateChange : null
  };

  let width = 640;
  let height = 460;
  let dpr = 1;
  let backdrop = null;
  let destroyed = false;
  let rafId = 0;
  let lastTs = 0;
  let simTime = 0;
  let isVisible = true;
  let isPageVisible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
  let reducedMotion = st6mIsReducedMotion();

  let selectedUin = String(options.selectedUin || '');
  let filterChannel = String(options.filterChannel || 'all');
  let hoveredUin = '';
  let autoOrbit = options.autoOrbit !== false;

  let layout = st6mBuildLayout(options.nodes || [], null);
  const bgStars = st6mCreateStarfield(126);
  const labelWidthCache = new Map();
  const meteors = [];
  const particles = [];
  const shockwaves = [];
  const pulseWaves = [];
  let nextMeteorIn = 2.4;
  let pulseOverdrive = 0;
  let projectedCache = [];
  let lastCoreProj = { sx: 320, sy: 240, visible: false };

  const cam = { ...ST6M_DEFAULT_CAM, tiltYaw: 0, tiltPitch: 0 };
  const targetCam = { ...ST6M_DEFAULT_CAM, tiltYaw: 0, tiltPitch: 0 };

  const drag = {
    active: false,
    moved: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    pointerType: 'mouse'
  };

  function nodeMatchesFilter(item) {
    if (!filterChannel || filterChannel === 'all') return true;
    return item.channels.includes(filterChannel);
  }

  function spawnBurst(sx, sy, rgb, count, ringScale) {
    shockwaves.push({
      x: sx,
      y: sy,
      r: 8,
      maxR: 46 * (ringScale || 1),
      life: 0,
      dur: 0.72,
      rgb
    });
    shockwaves.push({
      x: sx,
      y: sy,
      r: 4,
      maxR: 28 * (ringScale || 1),
      life: 0,
      dur: 0.52,
      rgb: [255, 255, 255]
    });
    for (let i = 0; i < count; i += 1) {
      const ang = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
      const spd = 42 + Math.random() * 115;
      particles.push({
        x: sx,
        y: sy,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        size: 1.1 + Math.random() * 2.1,
        life: 0,
        dur: 0.45 + Math.random() * 0.45,
        rgb: i % 4 === 0 ? [255, 255, 255] : rgb
      });
    }
    if (particles.length > 180) {
      particles.splice(0, particles.length - 180);
    }
  }

  function spawnMeteor() {
    const fromLeft = Math.random() > 0.42;
    const sx = fromLeft ? width * (0.06 + Math.random() * 0.45) : width * (0.55 + Math.random() * 0.4);
    const sy = height * (0.04 + Math.random() * 0.34);
    const ang = fromLeft ? (0.34 + Math.random() * 0.32) : (Math.PI - 0.34 - Math.random() * 0.32);
    const spd = 320 + Math.random() * 220;
    const tints = [[186, 230, 253], [251, 182, 206], [221, 214, 254]];
    meteors.push({
      x: sx,
      y: sy,
      vx: Math.cos(ang) * spd,
      vy: Math.sin(ang) * spd,
      len: 52 + Math.random() * 54,
      life: 0,
      dur: 0.72 + Math.random() * 0.48,
      rgb: tints[Math.floor(Math.random() * tints.length)]
    });
  }

  function getBaseRadius() {
    return Math.max(106, Math.min(width, height) * 0.415);
  }

  function computeProjections(curCam) {
    const cx = width * 0.5;
    const cy = height * 0.52;
    const baseR = getBaseRadius();
    const viewCam = {
      yaw: curCam.yaw + curCam.tiltYaw,
      pitch: st6mClamp(curCam.pitch + curCam.tiltPitch, 0.14, 1.15),
      zoom: curCam.zoom
    };
    const coreProj = st6mProject(0, 0, 0, viewCam, cx, cy, baseR);
    const list = layout.items.map((item) => {
      const ang = item.baseAngle + simTime * item.orbitDrift;
      const orbitR = item.radiusRatio * baseR;
      const x = Math.cos(ang) * orbitR;
      const z = Math.sin(ang) * orbitR;
      const y = item.yRatio * baseR + Math.sin(simTime * 1.2 + item.satPhase) * 3.5;
      const proj = st6mProject(x, y, z, viewCam, cx, cy, baseR);
      const radiusScale = width < 480 ? 0.68 : 0.78;
      return {
        item,
        x,
        y,
        z,
        ang,
        orbitR,
        proj,
        screenR: Math.max(4.8, item.radius * proj.scale * radiusScale)
      };
    });
    return { cx, cy, baseR, viewCam, coreProj, list };
  }

  function drawStarfield(viewCam) {
    const shiftX = Math.sin(viewCam.yaw) * 26;
    const shiftY = (viewCam.pitch - ST6M_DEFAULT_CAM.pitch) * 38;
    for (const st of bgStars) {
      let sx = (st.nx * width - shiftX * st.depth) % width;
      let sy = (st.ny * height - shiftY * st.depth) % height;
      if (sx < 0) sx += width;
      if (sy < 0) sy += height;
      const tw = 0.58 + 0.42 * Math.sin(simTime * st.speed + st.phase);
      const alpha = st.baseAlpha * tw;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = st.color;
      ctx.beginPath();
      ctx.arc(sx, sy, st.size, 0, Math.PI * 2);
      ctx.fill();
      if (st.sparkle && tw > 0.72) {
        const arm = st.size * 3.2 * tw;
        ctx.strokeStyle = st.color;
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(sx - arm, sy);
        ctx.lineTo(sx + arm, sy);
        ctx.moveTo(sx, sy - arm);
        ctx.lineTo(sx, sy + arm);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    if (meteors.length) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const m of meteors) {
        const p = m.life / m.dur;
        const fade = p < 0.2 ? p / 0.2 : Math.max(0, 1 - (p - 0.2) / 0.8);
        const speed = Math.hypot(m.vx, m.vy) || 1;
        const tx = m.x - (m.vx / speed) * m.len;
        const ty = m.y - (m.vy / speed) * m.len;
        const g = ctx.createLinearGradient(m.x, m.y, tx, ty);
        g.addColorStop(0, st6mRgba([255, 255, 255], 0.9 * fade));
        g.addColorStop(0.28, st6mRgba(m.rgb, 0.65 * fade));
        g.addColorStop(1, st6mRgba(m.rgb, 0));
        ctx.strokeStyle = g;
        ctx.lineWidth = 1.8;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(m.x, m.y);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  function drawOrbits(frame) {
    const { cx, cy, baseR, viewCam } = frame;

    ctx.save();
    ctx.lineWidth = 0.7;
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2;
      const p0 = st6mProject(Math.cos(a) * baseR * 0.16, 0, Math.sin(a) * baseR * 0.16, viewCam, cx, cy, baseR);
      const p1 = st6mProject(Math.cos(a) * baseR * 0.96, 0, Math.sin(a) * baseR * 0.96, viewCam, cx, cy, baseR);
      if (!p0.visible || !p1.visible) continue;
      ctx.strokeStyle = i % 3 === 0 ? 'rgba(125,211,252,0.11)' : 'rgba(148,163,184,0.055)';
      ctx.beginPath();
      ctx.moveTo(p0.sx, p0.sy);
      ctx.lineTo(p1.sx, p1.sy);
      ctx.stroke();
    }

    const ringColors = [
      [251, 113, 133],
      [56, 189, 248],
      [192, 132, 252]
    ];
    const segs = 72;

    for (let rIdx = 0; rIdx < ST6M_RINGS.length; rIdx += 1) {
      const r = ST6M_RINGS[rIdx] * baseR;
      const col = ringColors[rIdx];
      const pts = [];
      for (let i = 0; i <= segs; i += 1) {
        const a = (i / segs) * Math.PI * 2;
        pts.push(st6mProject(Math.cos(a) * r, 0, Math.sin(a) * r, viewCam, cx, cy, baseR));
      }

      for (let i = 0; i < segs; i += 1) {
        const p0 = pts[i];
        const p1 = pts[i + 1];
        if (!p0.visible || !p1.visible) continue;
        const alpha = (0.11 + (p0.depthAlpha - 0.45) * 0.30) * (rIdx === 0 ? 1.15 : 0.95);
        ctx.strokeStyle = st6mRgba(col, alpha);
        ctx.lineWidth = rIdx === 0 ? 1.2 : 1.0;
        ctx.beginPath();
        ctx.moveTo(p0.sx, p0.sy);
        ctx.lineTo(p1.sx, p1.sy);
        ctx.stroke();
      }

      const ticks = rIdx === 0 ? 24 : 36;
      ctx.strokeStyle = st6mRgba(col, 0.24);
      ctx.lineWidth = 0.8;
      for (let t = 0; t < ticks; t += 1) {
        const a = (t / ticks) * Math.PI * 2;
        const len = t % 3 === 0 ? 5.5 : 2.6;
        const pa = st6mProject(Math.cos(a) * (r - len), 0, Math.sin(a) * (r - len), viewCam, cx, cy, baseR);
        const pb = st6mProject(Math.cos(a) * (r + len), 0, Math.sin(a) * (r + len), viewCam, cx, cy, baseR);
        if (!pa.visible || !pb.visible) continue;
        ctx.beginPath();
        ctx.moveTo(pa.sx, pa.sy);
        ctx.lineTo(pb.sx, pb.sy);
        ctx.stroke();
      }

      if (rIdx === 2) {
        ctx.font = '600 8.5px ui-monospace, SFMono-Regular, Consolas, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const degs = ['000°', '090°', '180°', '270°'];
        for (let d = 0; d < 4; d += 1) {
          const a = d * (Math.PI * 0.5);
          const pd = st6mProject(Math.cos(a) * (r + 14), 0, Math.sin(a) * (r + 14), viewCam, cx, cy, baseR);
          if (!pd.visible) continue;
          ctx.fillStyle = `rgba(148,163,184,${(0.32 * pd.depthAlpha).toFixed(3)})`;
          ctx.fillText(degs[d], pd.sx, pd.sy);
        }
      }

      const scanDir = rIdx % 2 === 0 ? 1 : -1;
      const scanHead = simTime * (0.42 - rIdx * 0.08) * scanDir + rIdx * 2.1;
      const arcSteps = 14;
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let s = 0; s < arcSteps; s += 1) {
        const f0 = s / arcSteps;
        const f1 = (s + 1) / arcSteps;
        const a0 = scanHead - scanDir * f0 * 0.72;
        const a1 = scanHead - scanDir * f1 * 0.72;
        const p0 = st6mProject(Math.cos(a0) * r, 0, Math.sin(a0) * r, viewCam, cx, cy, baseR);
        const p1 = st6mProject(Math.cos(a1) * r, 0, Math.sin(a1) * r, viewCam, cx, cy, baseR);
        if (!p0.visible || !p1.visible) continue;
        const fade = (1 - f0) * (1 - f0);
        ctx.strokeStyle = st6mRgba(col, 0.56 * fade * p0.depthAlpha);
        ctx.lineWidth = 2.6 * (1 - f0 * 0.6);
        ctx.beginPath();
        ctx.moveTo(p0.sx, p0.sy);
        ctx.lineTo(p1.sx, p1.sy);
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  function drawConstellationWeb(frame) {
    if (!layout.webLinks.length) return;
    const byUin = new Map();
    for (const p of frame.list) byUin.set(p.item.uin, p);

    ctx.save();
    ctx.setLineDash([3, 5]);
    for (const link of layout.webLinks) {
      const pa = byUin.get(link.a.uin);
      const pb = byUin.get(link.b.uin);
      if (!pa || !pb || !pa.proj.visible || !pb.proj.visible) continue;
      const focused = pa.item.uin === selectedUin || pb.item.uin === selectedUin
        || pa.item.uin === hoveredUin || pb.item.uin === hoveredUin;
      const dim = Math.min(pa.item.dimFactor, pb.item.dimFactor);
      const alpha = (focused ? 0.36 : 0.11) * dim * Math.min(pa.proj.depthAlpha, pb.proj.depthAlpha);
      if (alpha < 0.02) continue;
      ctx.strokeStyle = focused ? `rgba(186,230,253,${alpha.toFixed(3)})` : `rgba(148,163,184,${alpha.toFixed(3)})`;
      ctx.lineWidth = focused ? 1.15 : 0.75;
      ctx.beginPath();
      ctx.moveTo(pa.proj.sx, pa.proj.sy);
      ctx.lineTo(pb.proj.sx, pb.proj.sy);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawFilamentsAndPhotons(frame) {
    const { cx, cy, baseR, viewCam, coreProj, list } = frame;
    if (!coreProj.visible) return;
    const speedBoost = 1 + pulseOverdrive * 2.2;

    ctx.save();
    for (const entry of list) {
      const { item, x, y, z, proj } = entry;
      if (!proj.visible) continue;
      const active = item.uin === selectedUin;
      const hovered = item.uin === hoveredUin;
      const emph = active || hovered;
      const dim = item.dimFactor;

      const mid = st6mProject(
        x * 0.52,
        y * 0.5 - Math.abs(item.arcLift) * baseR * 0.52,
        z * 0.52,
        viewCam,
        cx,
        cy,
        baseR
      );
      if (!mid.visible) continue;

      const baseOp = emph ? 0.90 : st6mClamp(0.24 + (item.score / 120) * 0.42, 0.22, 0.64);
      const finalOp = baseOp * dim * proj.depthAlpha;

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.strokeStyle = st6mRgba(item.rgb, finalOp * (emph ? 0.44 : 0.22));
      ctx.lineWidth = emph ? 5.2 : 2.6;
      ctx.beginPath();
      ctx.moveTo(coreProj.sx, coreProj.sy);
      ctx.quadraticCurveTo(mid.sx, mid.sy, proj.sx, proj.sy);
      ctx.stroke();
      ctx.restore();

      if (emph) {
        const grad = ctx.createLinearGradient(coreProj.sx, coreProj.sy, proj.sx, proj.sy);
        grad.addColorStop(0, st6mRgba([251, 113, 133], finalOp * 0.8));
        grad.addColorStop(0.55, st6mRgba(item.rgb, finalOp));
        grad.addColorStop(1, st6mRgba([255, 255, 255], finalOp * 0.96));
        ctx.strokeStyle = grad;
      } else {
        ctx.strokeStyle = st6mRgba(item.rgb, finalOp * 0.88);
      }
      ctx.lineWidth = emph ? 2.15 : 1.1;
      ctx.beginPath();
      ctx.moveTo(coreProj.sx, coreProj.sy);
      ctx.quadraticCurveTo(mid.sx, mid.sy, proj.sx, proj.sy);
      ctx.stroke();

      if (dim > 0.3) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        for (const ph of item.photons) {
          let t = (ph.offset + simTime * ph.speed * speedBoost) % 1;
          if (ph.reverse && !active) continue;
          if (ph.reverse) t = 1 - t;
          const pt = st6mQuadPoint(coreProj.sx, coreProj.sy, mid.sx, mid.sy, proj.sx, proj.sy, t);
          const midTailT = st6mClamp(ph.reverse ? t + 0.038 : t - 0.038, 0, 1);
          const endTailT = st6mClamp(ph.reverse ? t + 0.082 : t - 0.082, 0, 1);
          const ptMid = st6mQuadPoint(coreProj.sx, coreProj.sy, mid.sx, mid.sy, proj.sx, proj.sy, midTailT);
          const ptEnd = st6mQuadPoint(coreProj.sx, coreProj.sy, mid.sx, mid.sy, proj.sx, proj.sy, endTailT);

          ctx.strokeStyle = st6mRgba(item.rgb, 0.34 * dim);
          ctx.lineWidth = emph ? 2.0 : 1.3;
          ctx.beginPath();
          ctx.moveTo(ptMid.x, ptMid.y);
          ctx.lineTo(ptEnd.x, ptEnd.y);
          ctx.stroke();

          ctx.strokeStyle = st6mRgba(item.rgb, 0.78 * dim);
          ctx.lineWidth = emph ? 2.9 : 2.0;
          ctx.beginPath();
          ctx.moveTo(pt.x, pt.y);
          ctx.lineTo(ptMid.x, ptMid.y);
          ctx.stroke();

          ctx.fillStyle = st6mRgba([255, 255, 255], 0.95 * dim);
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, emph ? 2.45 : 1.7, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }
    ctx.restore();
  }

  function drawPulseWaves(frame) {
    if (!pulseWaves.length) return;
    const { cx, cy, baseR, viewCam } = frame;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const pw of pulseWaves) {
      if (pw.life < 0) continue;
      const r = pw.radiusRatio * baseR;
      const alpha = Math.max(0, 1 - pw.life / pw.dur);
      const segs = 64;
      ctx.strokeStyle = st6mRgba(pw.rgb, alpha * 0.85);
      ctx.lineWidth = 2.6 + alpha * 2.4;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i <= segs; i += 1) {
        const a = (i / segs) * Math.PI * 2;
        const p = st6mProject(Math.cos(a) * r, 0, Math.sin(a) * r, viewCam, cx, cy, baseR);
        if (!p.visible) continue;
        if (!started) {
          ctx.moveTo(p.sx, p.sy);
          started = true;
        } else {
          ctx.lineTo(p.sx, p.sy);
        }
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawCore(frame) {
    const { cx, cy, baseR, viewCam, coreProj } = frame;
    if (!coreProj.visible) return;
    const x = coreProj.sx;
    const y = coreProj.sy;
    const coreR = Math.max(18, 22 * coreProj.scale * 0.92);
    const breath = 0.5 + 0.5 * Math.sin(simTime * 2.1);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const corona = ctx.createRadialGradient(x, y, coreR * 0.25, x, y, coreR * (3.1 + breath * 0.35));
    corona.addColorStop(0, 'rgba(255,140,175,0.52)');
    corona.addColorStop(0.32, 'rgba(251,113,133,0.28)');
    corona.addColorStop(0.62, 'rgba(192,132,252,0.14)');
    corona.addColorStop(1, 'rgba(56,189,248,0)');
    ctx.fillStyle = corona;
    ctx.beginPath();
    ctx.arc(x, y, coreR * 3.5, 0, Math.PI * 2);
    ctx.fill();

    for (let w = 0; w < 2; w += 1) {
      const wp = (simTime * 0.34 + w * 0.5) % 1;
      const wr = coreR * (1.2 + wp * 1.9);
      ctx.strokeStyle = `rgba(251,113,133,${((1 - wp) * 0.42).toFixed(3)})`;
      ctx.lineWidth = 1.4 * (1 - wp) + 0.4;
      ctx.beginPath();
      ctx.arc(x, y, wr, 0, Math.PI * 2);
      ctx.stroke();
    }

    const gyroR1 = baseR * 0.165;
    const gyroR2 = baseR * 0.215;
    for (let gIdx = 0; gIdx < 2; gIdx += 1) {
      const gr = gIdx === 0 ? gyroR1 : gyroR2;
      const spin = simTime * (gIdx === 0 ? 0.72 : -0.46);
      const tilt = gIdx === 0 ? 0.38 : -0.52;
      ctx.strokeStyle = gIdx === 0 ? 'rgba(253,164,175,0.58)' : 'rgba(125,211,252,0.44)';
      ctx.lineWidth = gIdx === 0 ? 1.35 : 1.0;
      ctx.setLineDash(gIdx === 0 ? [8, 5] : [4, 7]);
      ctx.beginPath();
      let started = false;
      for (let i = 0; i <= 40; i += 1) {
        const a = (i / 40) * Math.PI * 2 + spin;
        const p = st6mProject(Math.cos(a) * gr, Math.sin(a) * gr * tilt, Math.sin(a) * gr, viewCam, cx, cy, baseR);
        if (!p.visible) continue;
        if (!started) {
          ctx.moveTo(p.sx, p.sy);
          started = true;
        } else {
          ctx.lineTo(p.sx, p.sy);
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);

      for (let k = 0; k < 4; k += 1) {
        const a = (k / 4) * Math.PI * 2 + spin;
        const p = st6mProject(Math.cos(a) * gr, Math.sin(a) * gr * tilt, Math.sin(a) * gr, viewCam, cx, cy, baseR);
        if (!p.visible) continue;
        ctx.fillStyle = gIdx === 0 ? '#fecdd3' : '#bae6fd';
        ctx.beginPath();
        ctx.arc(p.sx, p.sy, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();

    ctx.save();
    const orb = ctx.createRadialGradient(x - coreR * 0.3, y - coreR * 0.3, coreR * 0.1, x, y, coreR);
    orb.addColorStop(0, '#fff1f2');
    orb.addColorStop(0.28, '#fb7185');
    orb.addColorStop(0.76, '#e11d48');
    orb.addColorStop(1, '#881337');
    ctx.fillStyle = orb;
    ctx.beginPath();
    ctx.arc(x, y, coreR, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = 'rgba(255,241,242,0.85)';
    ctx.lineWidth = 1.6;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `800 ${Math.round(coreR * 0.62)}px system-ui, -apple-system, sans-serif`;
    ctx.fillText('02', x, y - coreR * 0.08);
    ctx.fillStyle = 'rgba(255,241,242,0.86)';
    ctx.font = `700 ${Math.max(7, Math.round(coreR * 0.25))}px ui-monospace, Consolas, monospace`;
    ctx.fillText('CORE', x, y + coreR * 0.44);
    ctx.restore();
  }

  function drawStarPlanet(entry) {
    const { item, proj, screenR } = entry;
    if (!proj.visible) return;
    const x = proj.sx;
    const y = proj.sy;
    const active = item.uin === selectedUin;
    const hovered = item.uin === hoveredUin;
    const emph = active || hovered;
    const flashBoost = item.flash;
    const r = screenR * (emph ? 1.18 : 1) * (1 + flashBoost * 0.22);
    const alpha = item.dimFactor * proj.depthAlpha;

    ctx.save();
    ctx.globalAlpha = st6mClamp(alpha, 0.14, 1);

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const glowR = r * (emph ? 3.4 : 2.55) + flashBoost * 24;
    const g = ctx.createRadialGradient(x, y, r * 0.15, x, y, glowR);
    g.addColorStop(0, st6mRgba([255, 255, 255], 0.55 + flashBoost * 0.4));
    g.addColorStop(0.32, st6mRgba(item.rgb, (emph ? 0.58 : 0.36) + flashBoost * 0.35));
    g.addColorStop(1, st6mRgba(item.rgb, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, glowR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (item.node.isAdmin || item.score >= 52) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(-0.34);
      ctx.strokeStyle = item.node.isAdmin
        ? 'rgba(253,224,71,0.68)'
        : st6mRgba(item.rgb, 0.45);
      ctx.lineWidth = item.node.isAdmin ? 1.5 : 1.05;
      ctx.beginPath();
      ctx.ellipse(0, 0, r * 1.92, r * 0.62, 0, 0, Math.PI * 2);
      ctx.stroke();
      if (item.node.isAdmin) {
        ctx.strokeStyle = 'rgba(251,113,133,0.48)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.ellipse(0, 0, r * 2.28, r * 0.78, 0.18, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    const planet = ctx.createRadialGradient(x - r * 0.32, y - r * 0.32, r * 0.1, x, y, r);
    planet.addColorStop(0, '#ffffff');
    planet.addColorStop(0.36, item.color);
    planet.addColorStop(0.86, st6mRgba(item.rgb, 0.92));
    planet.addColorStop(1, 'rgba(9,14,33,0.92)');
    ctx.fillStyle = planet;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = item.node.isAdmin ? 'rgba(254,240,138,0.92)' : 'rgba(255,255,255,0.72)';
    ctx.lineWidth = emph ? 1.7 : 1.1;
    ctx.stroke();

    if (item.dimFactor > 0.32) {
      const chs = item.channels;
      for (let c = 0; c < chs.length; c += 1) {
        const ch = chs[c];
        const satAng = item.satPhase + simTime * (0.95 + c * 0.28) + (c / chs.length) * Math.PI * 2;
        const satDist = r + 5.8 + (c % 2) * 2.4;
        const sx = x + Math.cos(satAng) * satDist;
        const sy = y + Math.sin(satAng) * satDist * 0.72;
        ctx.fillStyle = ST6M_COLORS[ch] || '#e2e8f0';
        ctx.beginPath();
        ctx.arc(sx, sy, emph ? 2.5 : 1.95, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (emph) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(simTime * (active ? 0.65 : 1.1));
      const retR = r + 10.5;
      ctx.strokeStyle = active ? '#ffffff' : st6mRgba(item.rgb, 0.92);
      ctx.lineWidth = active ? 1.65 : 1.3;
      for (let q = 0; q < 4; q += 1) {
        const a0 = q * (Math.PI * 0.5) + 0.16;
        const a1 = a0 + 0.52;
        ctx.beginPath();
        ctx.arc(0, 0, retR, a0, a1);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.restore();
  }

  function drawShockwavesAndParticles() {
    if (!shockwaves.length && !particles.length) return;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const sw of shockwaves) {
      const p = sw.life / sw.dur;
      const eased = 1 - Math.pow(1 - p, 3);
      const rad = sw.r + (sw.maxR - sw.r) * eased;
      ctx.strokeStyle = st6mRgba(sw.rgb, (1 - p) * 0.85);
      ctx.lineWidth = 2.2 * (1 - p) + 0.4;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, rad, 0, Math.PI * 2);
      ctx.stroke();
    }
    for (const pt of particles) {
      const p = pt.life / pt.dur;
      const fade = 1 - p;
      ctx.fillStyle = st6mRgba(pt.rgb, fade * 0.95);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.size * (0.4 + fade * 0.6), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawLabels(frame) {
    const candidates = frame.list
      .filter((e) => e.proj.visible && e.item.dimFactor > 0.25)
      .slice()
      .sort((a, b) => {
        const pa = (a.item.uin === selectedUin ? 1000 : 0)
          + (a.item.uin === hoveredUin ? 800 : 0)
          + (a.item.node.isAdmin ? 300 : 0)
          + a.item.score;
        const pb = (b.item.uin === selectedUin ? 1000 : 0)
          + (b.item.uin === hoveredUin ? 800 : 0)
          + (b.item.node.isAdmin ? 300 : 0)
          + b.item.score;
        return pb - pa;
      });

    const placed = [];
    if (frame.coreProj.visible) {
      const coreR = Math.max(18, 22 * frame.coreProj.scale * 0.92);
      placed.push({
        x: frame.coreProj.sx - coreR - 8,
        y: frame.coreProj.sy - coreR - 6,
        w: (coreR + 8) * 2,
        h: (coreR + 6) * 2
      });
    }
    const compact = width < 480;
    ctx.save();
    ctx.textBaseline = 'middle';

    function hitsPlaced(x, y, w, h) {
      for (const box of placed) {
        if (x < box.x + box.w + 4 && x + w + 4 > box.x
          && y < box.y + box.h + 3 && y + h + 3 > box.y) {
          return true;
        }
      }
      return false;
    }

    for (const entry of candidates) {
      const { item, proj, screenR } = entry;
      const active = item.uin === selectedUin;
      const hovered = item.uin === hoveredUin;
      const emph = active || hovered;
      const rawName = String(item.node.name || '好友').slice(0, compact ? 5 : 7);
      const text = `${item.node.isAdmin ? '★ ' : ''}${rawName}${emph ? ` · ${item.score}` : ''}`;
      const fontStr = `${emph ? 600 : 500} ${compact ? 10 : 11}px system-ui, -apple-system, sans-serif`;
      ctx.font = fontStr;
      const cacheKey = `${fontStr}|${text}`;
      let tw = labelWidthCache.get(cacheKey);
      if (tw === undefined) {
        tw = ctx.measureText(text).width;
        if (labelWidthCache.size > 160) labelWidthCache.clear();
        labelWidthCache.set(cacheKey, tw);
      }
      const padX = emph ? 8 : 6;
      const boxW = tw + padX * 2;
      const boxH = compact ? 18 : 20;
      const bx = st6mClamp(proj.sx - boxW * 0.5, 8, width - boxW - 8);
      const byBelow = st6mClamp(proj.sy + screenR + 9, 54, height - boxH - 54);
      const byAbove = st6mClamp(proj.sy - screenR - boxH - 8, 54, height - boxH - 54);

      let by = byBelow;
      if (hitsPlaced(bx, byBelow, boxW, boxH)) {
        if (!hitsPlaced(bx, byAbove, boxW, boxH)) {
          by = byAbove;
        } else if (!emph) {
          continue;
        } else {
          // 选中节点也尽量避开 02 核心本身
          const coreBox = placed[0];
          const hitsCore = coreBox && bx < coreBox.x + coreBox.w && bx + boxW > coreBox.x
            && byBelow < coreBox.y + coreBox.h && byBelow + boxH > coreBox.y;
          if (hitsCore) by = byAbove;
        }
      }
      placed.push({ x: bx, y: by, w: boxW, h: boxH });

      ctx.globalAlpha = st6mClamp(item.dimFactor * (emph ? 1 : proj.depthAlpha * 0.92), 0.25, 1);
      st6mDrawRoundedRect(ctx, bx, by, boxW, boxH, 999);
      ctx.fillStyle = emph ? 'rgba(9,15,38,0.92)' : 'rgba(7,11,28,0.74)';
      ctx.fill();
      ctx.strokeStyle = emph ? st6mRgba(item.rgb, 0.82) : 'rgba(148,163,184,0.24)';
      ctx.lineWidth = emph ? 1.15 : 0.8;
      ctx.stroke();

      ctx.fillStyle = emph ? '#ffffff' : '#e2e8f0';
      ctx.textAlign = 'center';
      ctx.fillText(text, bx + boxW * 0.5, by + boxH * 0.5 + 0.5);
    }
    ctx.restore();
  }

  function stepSimulation(dt) {
    simTime += dt;
    if (autoOrbit && !drag.active) {
      targetCam.yaw += dt * 0.11;
    }

    const smooth = 1 - Math.exp(-dt * 8.5);
    cam.yaw += (targetCam.yaw - cam.yaw) * smooth;
    cam.pitch += (targetCam.pitch - cam.pitch) * smooth;
    cam.zoom += (targetCam.zoom - cam.zoom) * smooth;
    cam.tiltYaw += (targetCam.tiltYaw - cam.tiltYaw) * smooth;
    cam.tiltPitch += (targetCam.tiltPitch - cam.tiltPitch) * smooth;

    for (const item of layout.items) {
      const targetDim = nodeMatchesFilter(item) ? 1 : 0.16;
      item.dimFactor += (targetDim - item.dimFactor) * (1 - Math.exp(-dt * 10));
      if (item.flash > 0) {
        item.flash = Math.max(0, item.flash - dt * 1.9);
      }
    }

    if (pulseOverdrive > 0) {
      pulseOverdrive = Math.max(0, pulseOverdrive - dt * 0.7);
    }

    nextMeteorIn -= dt;
    if (nextMeteorIn <= 0) {
      spawnMeteor();
      nextMeteorIn = 3.4 + Math.random() * 3.8;
    }
    for (let i = meteors.length - 1; i >= 0; i -= 1) {
      const m = meteors[i];
      m.life += dt;
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      if (m.life >= m.dur) meteors.splice(i, 1);
    }

    for (let i = shockwaves.length - 1; i >= 0; i -= 1) {
      shockwaves[i].life += dt;
      if (shockwaves[i].life >= shockwaves[i].dur) shockwaves.splice(i, 1);
    }

    for (let i = particles.length - 1; i >= 0; i -= 1) {
      const pt = particles[i];
      pt.life += dt;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.vx *= Math.pow(0.18, dt);
      pt.vy *= Math.pow(0.18, dt);
      if (pt.life >= pt.dur) particles.splice(i, 1);
    }

    for (let i = pulseWaves.length - 1; i >= 0; i -= 1) {
      const pw = pulseWaves[i];
      if (pw.life < 0) {
        pw.life += dt;
        continue;
      }
      const prevRatio = pw.radiusRatio;
      pw.life += dt;
      const p = st6mClamp(pw.life / pw.dur, 0, 1);
      pw.radiusRatio = 0.1 + 1.06 * (1 - Math.pow(1 - p, 2.2));
      for (const entry of projectedCache) {
        if (!pw.hit.has(entry.item.uin) && prevRatio <= entry.item.radiusRatio && pw.radiusRatio >= entry.item.radiusRatio) {
          pw.hit.add(entry.item.uin);
          entry.item.flash = 1;
          if (entry.proj.visible) {
            spawnBurst(entry.proj.sx, entry.proj.sy, entry.item.rgb, 7, 0.58);
          }
        }
      }
      if (pw.life >= pw.dur) pulseWaves.splice(i, 1);
    }
  }

  function renderFrame() {
    if (destroyed) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (backdrop) {
      ctx.drawImage(backdrop, 0, 0, width, height);
    } else {
      ctx.fillStyle = '#060918';
      ctx.fillRect(0, 0, width, height);
    }

    const frame = computeProjections(cam);
    projectedCache = frame.list;
    lastCoreProj = frame.coreProj;

    drawStarfield(frame.viewCam);
    drawOrbits(frame);
    drawConstellationWeb(frame);
    drawFilamentsAndPhotons(frame);
    drawPulseWaves(frame);

    const zQueue = frame.list.map((entry) => ({ kind: 'star', z: entry.proj.z, entry }));
    zQueue.push({ kind: 'core', z: frame.coreProj.z });
    zQueue.sort((a, b) => b.z - a.z);

    for (const obj of zQueue) {
      if (obj.kind === 'core') {
        drawCore(frame);
      } else {
        drawStarPlanet(obj.entry);
      }
    }

    drawShockwavesAndParticles();
    drawLabels(frame);
  }

  function shouldAnimate() {
    return !destroyed && !reducedMotion && isVisible && isPageVisible;
  }

  function stopLoop() {
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
  }

  function tick(ts) {
    rafId = 0;
    if (!shouldAnimate()) return;
    const dt = lastTs ? Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000)) : 0.016;
    lastTs = ts;
    stepSimulation(dt);
    renderFrame();
    if (shouldAnimate() && typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick);
    }
  }

  function startLoop() {
    if (destroyed) return;
    if (!shouldAnimate()) {
      stopLoop();
      cam.yaw = targetCam.yaw;
      cam.pitch = targetCam.pitch;
      cam.zoom = targetCam.zoom;
      for (const item of layout.items) {
        item.dimFactor = nodeMatchesFilter(item) ? 1 : 0.16;
      }
      renderFrame();
      return;
    }
    if (!rafId && typeof requestAnimationFrame === 'function') {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  function hitTest(px, py, isTouch) {
    let best = null;
    let bestDist = Infinity;
    const pad = isTouch ? 18 : 11;
    for (const entry of projectedCache) {
      if (!entry.proj.visible) continue;
      const dx = px - entry.proj.sx;
      const dy = py - entry.proj.sy;
      const dist = Math.hypot(dx, dy);
      const hitR = Math.max(isTouch ? 26 : 18, entry.screenR + pad);
      if (dist <= hitR && dist < bestDist) {
        best = entry;
        bestDist = dist;
      }
    }
    return best;
  }

  function getCanvasPos(e) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  }

  function onPointerDown(e) {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    const pos = getCanvasPos(e);
    drag.active = true;
    drag.moved = false;
    drag.pointerId = e.pointerId;
    drag.startX = pos.x;
    drag.startY = pos.y;
    drag.lastX = pos.x;
    drag.lastY = pos.y;
    drag.pointerType = e.pointerType || 'mouse';
    if (typeof canvas.setPointerCapture === 'function' && e.pointerId !== undefined) {
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    canvas.style.cursor = 'grabbing';
  }

  function onPointerMove(e) {
    const pos = getCanvasPos(e);
    if (drag.active && (drag.pointerId === null || e.pointerId === drag.pointerId)) {
      const dx = pos.x - drag.lastX;
      const dy = pos.y - drag.lastY;
      if (Math.hypot(pos.x - drag.startX, pos.y - drag.startY) > 6) {
        drag.moved = true;
        if (hoveredUin) {
          hoveredUin = '';
          if (callbacks.onHover) callbacks.onHover(null);
        }
      }
      if (drag.moved) {
        targetCam.yaw += dx * 0.0068;
        const allowPitch = drag.pointerType !== 'touch'
          || Boolean(canvas.parentElement?.classList?.contains('is-immersive'));
        if (allowPitch) {
          targetCam.pitch = st6mClamp(targetCam.pitch + dy * 0.0052, 0.16, 1.08);
        }
        if (reducedMotion) startLoop();
      }
      drag.lastX = pos.x;
      drag.lastY = pos.y;
      return;
    }

    if (e.pointerType === 'touch') return;
    const nx = (pos.x / Math.max(1, width) - 0.5) * 2;
    const ny = (pos.y / Math.max(1, height) - 0.5) * 2;
    targetCam.tiltYaw = nx * 0.085;
    targetCam.tiltPitch = ny * 0.065;

    const hit = hitTest(pos.x, pos.y, false);
    const nextHover = hit ? hit.item.uin : '';
    canvas.style.cursor = hit ? 'pointer' : 'grab';
    if (nextHover !== hoveredUin || hit) {
      hoveredUin = nextHover;
      if (callbacks.onHover) {
        callbacks.onHover(hit
          ? { node: hit.item.node, x: hit.proj.sx, y: hit.proj.sy, width, height }
          : null);
      }
    }
  }

  function onPointerUp(e) {
    if (!drag.active) return;
    const wasMoved = drag.moved;
    const pType = drag.pointerType;
    drag.active = false;
    drag.moved = false;
    drag.pointerId = null;
    if (typeof canvas.releasePointerCapture === 'function' && e.pointerId !== undefined) {
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    canvas.style.cursor = hoveredUin ? 'pointer' : 'grab';
    if (wasMoved) return;

    const pos = getCanvasPos(e);
    const hit = hitTest(pos.x, pos.y, pType === 'touch');
    if (hit) {
      selectedUin = hit.item.uin;
      hit.item.flash = 1;
      spawnBurst(hit.proj.sx, hit.proj.sy, hit.item.rgb, 20, 1.05);
      if (callbacks.onSelect) callbacks.onSelect(hit.item.node);
      if (reducedMotion) startLoop();
      return;
    }
    if (lastCoreProj.visible && Math.hypot(pos.x - lastCoreProj.sx, pos.y - lastCoreProj.sy) <= 30) {
      triggerPulseBurst();
    }
  }

  function onPointerCancel(e) {
    if (!drag.active) return;
    drag.active = false;
    drag.moved = false;
    drag.pointerId = null;
    if (typeof canvas.releasePointerCapture === 'function' && e.pointerId !== undefined) {
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    canvas.style.cursor = hoveredUin ? 'pointer' : 'grab';
  }

  function onPointerLeave() {
    targetCam.tiltYaw = 0;
    targetCam.tiltPitch = 0;
    if (hoveredUin) {
      hoveredUin = '';
      if (callbacks.onHover) callbacks.onHover(null);
    }
    if (!drag.active) canvas.style.cursor = 'grab';
  }

  function onWheel(e) {
    const immersive = Boolean(canvas.parentElement?.classList?.contains('is-immersive'));
    if (!immersive && !e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 0.11 : -0.11;
    targetCam.zoom = st6mClamp(targetCam.zoom + factor, 0.72, 1.72);
    if (reducedMotion) startLoop();
  }

  function onDblClick(e) {
    const pos = getCanvasPos(e);
    if (!hitTest(pos.x, pos.y, false)) {
      targetCam.yaw = ST6M_DEFAULT_CAM.yaw;
      targetCam.pitch = ST6M_DEFAULT_CAM.pitch;
      targetCam.zoom = ST6M_DEFAULT_CAM.zoom;
      if (reducedMotion) startLoop();
    }
  }

  function resize() {
    if (destroyed) return;
    const host = canvas.parentElement || canvas;
    const rect = host.getBoundingClientRect();
    const nextW = Math.max(240, Math.round(rect.width || canvas.clientWidth || 640));
    const nextH = Math.max(240, Math.round(rect.height || canvas.clientHeight || 460));
    const nextDpr = Math.min(typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1, 2);
    if (nextW === width && nextH === height && nextDpr === dpr && backdrop) return;
    width = nextW;
    height = nextH;
    dpr = nextDpr;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    backdrop = st6mBuildBackdrop(width, height, dpr);
    renderFrame();
  }

  function onVisibilityChange() {
    isPageVisible = document.visibilityState !== 'hidden';
    if (shouldAnimate()) startLoop();
    else stopLoop();
  }

  let resizeObs = null;
  if (typeof ResizeObserver === 'function' && canvas.parentElement) {
    resizeObs = new ResizeObserver(() => resize());
    resizeObs.observe(canvas.parentElement);
  }
  const onWinResize = () => resize();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', onWinResize);
  }

  let interObs = null;
  if (typeof IntersectionObserver === 'function') {
    interObs = new IntersectionObserver((entries) => {
      isVisible = entries.some((en) => en.isIntersecting);
      if (shouldAnimate()) startLoop();
      else stopLoop();
    }, { threshold: 0.04 });
    interObs.observe(canvas);
  }

  let motionObs = null;
  const onMotionChange = () => {
    const next = st6mIsReducedMotion();
    if (next !== reducedMotion) {
      reducedMotion = next;
      startLoop();
    }
  };
  if (typeof MutationObserver === 'function' && document.documentElement) {
    motionObs = new MutationObserver(onMotionChange);
    motionObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] });
  }
  let motionMedia = null;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      motionMedia = window.matchMedia('(prefers-reduced-motion: reduce)');
      if (typeof motionMedia.addEventListener === 'function') {
        motionMedia.addEventListener('change', onMotionChange);
      }
    } catch { /* ignore */ }
  }

  canvas.style.cursor = 'grab';
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('dblclick', onDblClick);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  function triggerPulseBurst() {
    if (destroyed) return;
    pulseWaves.push({
      radiusRatio: 0.1,
      life: 0,
      dur: 1.55,
      rgb: [56, 189, 248],
      hit: new Set()
    });
    pulseWaves.push({
      radiusRatio: 0.06,
      life: -0.14,
      dur: 1.68,
      rgb: [251, 113, 133],
      hit: new Set()
    });
    pulseOverdrive = 1;
    const frame = computeProjections(cam);
    if (frame.coreProj.visible) {
      spawnBurst(frame.coreProj.sx, frame.coreProj.sy, [251, 113, 133], 24, 1.3);
    }
    if (reducedMotion) startLoop();
  }

  resize();
  startLoop();

  return {
    update(next = {}) {
      if (destroyed) return;
      if (Array.isArray(next.nodes)) {
        layout = st6mBuildLayout(next.nodes, layout.items);
      }
      if (next.selectedUin !== undefined) {
        selectedUin = String(next.selectedUin || '');
      }
      if (next.filterChannel !== undefined) {
        filterChannel = String(next.filterChannel || 'all');
      }
      if (reducedMotion) startLoop();
    },
    focusNode(uin) {
      if (destroyed) return;
      selectedUin = String(uin || '');
      const found = projectedCache.find((e) => e.item.uin === selectedUin);
      if (found) {
        found.item.flash = 1;
        if (found.proj.visible) {
          spawnBurst(found.proj.sx, found.proj.sy, found.item.rgb, 18, 0.96);
        }
      }
      if (reducedMotion) startLoop();
    },
    setFilter(channel) {
      if (destroyed) return;
      filterChannel = String(channel || 'all');
      if (reducedMotion) startLoop();
    },
    zoomBy(delta) {
      if (destroyed) return;
      targetCam.zoom = st6mClamp(targetCam.zoom + (Number(delta) || 0), 0.72, 1.72);
      if (reducedMotion) startLoop();
    },
    resetView() {
      if (destroyed) return;
      targetCam.yaw = ST6M_DEFAULT_CAM.yaw;
      targetCam.pitch = ST6M_DEFAULT_CAM.pitch;
      targetCam.zoom = ST6M_DEFAULT_CAM.zoom;
      targetCam.tiltYaw = 0;
      targetCam.tiltPitch = 0;
      if (reducedMotion) startLoop();
    },
    setAutoOrbit(flag) {
      autoOrbit = Boolean(flag);
      if (callbacks.onOrbitStateChange) callbacks.onOrbitStateChange(autoOrbit);
    },
    toggleAutoOrbit() {
      autoOrbit = !autoOrbit;
      if (callbacks.onOrbitStateChange) callbacks.onOrbitStateChange(autoOrbit);
      return autoOrbit;
    },
    triggerPulseBurst,
    resize,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      if (resizeObs) resizeObs.disconnect();
      if (interObs) interObs.disconnect();
      if (motionObs) motionObs.disconnect();
      if (motionMedia && typeof motionMedia.removeEventListener === 'function') {
        motionMedia.removeEventListener('change', onMotionChange);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onWinResize);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDblClick);
      labelWidthCache.clear();
      backdrop = null;
    }
  };
}

export { st6MountStarMap };

