// 社交星图 60fps 真 3D 体积神经网络 / 突触皮层观测引擎（Volumetric 3D Neural Connectome，零依赖 ES Module）
// 架构融合：Fibonacci 球壳体积分布 + 四元数自由轨迹球旋转 + 避让型 3D 三次贝塞尔轴突 + 24 级景深分桶 + BFS 多跳突触级联放电 + 菲涅尔透光胞体。
// 约定：全部顶层标识符以 ST6M_ / st6m 开头；禁用双星号写法以遵守 ui-markdown-stars 门禁。
'use strict';

const ST6M_TAU = Math.PI * 2;
const ST6M_GOLD = Math.PI * (3 - Math.sqrt(5));
const ST6M_BINS = 24;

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
  echo: [192, 132, 252],
  core: [251, 113, 133],
  relay: [96, 178, 246],
  amber: [251, 191, 36]
};

function st6mClamp(x, lo, hi) {
  return Math.max(lo, Math.min(hi, x));
}

function st6mRgba(rgb, a) {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${st6mClamp(a, 0, 1).toFixed(3)})`;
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
  let s = (seed >>> 0) || 20261212;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function st6mAdd(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function st6mSub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function st6mMul(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function st6mDot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function st6mCross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}
function st6mLen(a) { return Math.hypot(a[0], a[1], a[2]); }
function st6mUnit(a) {
  const l = st6mLen(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
function st6mMix(a, b, t) {
  const u = 1 - t;
  return [a[0] * u + b[0] * t, a[1] * u + b[1] * t, a[2] * u + b[2] * t];
}
function st6mPerp(u) {
  return st6mUnit(st6mCross(u, Math.abs(u[1]) < 0.8 ? [0, 1, 0] : [1, 0, 0]));
}

function st6mFibonacci(i, n, r, phase = 0) {
  const y = 1 - (2 * (i + 0.5)) / Math.max(1, n);
  const s = Math.sqrt(Math.max(0, 1 - y * y));
  const a = ST6M_GOLD * i + phase;
  return [r * s * Math.cos(a), r * y, r * s * Math.sin(a)];
}

function st6mQMul(q1, q2) {
  const [w, x, y, z] = q1;
  const [a, b, c, d] = q2;
  return [
    w * a - x * b - y * c - z * d,
    w * b + x * a + y * d - z * c,
    w * c - x * d + y * a + z * b,
    w * d + x * c - y * b + z * a
  ];
}

function st6mQNorm(q) {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
}

function st6mQTurn(axis, angle) {
  const half = angle * 0.5;
  const s = Math.sin(half);
  return [Math.cos(half), axis[0] * s, axis[1] * s, axis[2] * s];
}

function st6mQMatrix(q) {
  const [w, x, y, z] = q;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)
  ];
}

function st6mProject(p, m, cam, out) {
  const x = p[0];
  const y = p[1];
  const z = p[2];
  const rz = m[6] * x + m[7] * y + m[8] * z;
  const denom = cam.distance - rz;
  const safeDenom = denom > 0.35 ? denom : 0.35;
  const scale = cam.f / safeDenom;
  out.z = rz;
  out.scale = scale;
  out.sx = cam.cx + (m[0] * x + m[1] * y + m[2] * z) * scale;
  out.sy = cam.cy - (m[3] * x + m[4] * y + m[5] * z) * scale;
  out.depth01 = st6mClamp(0.5 + rz / 2.25, 0, 1);
  out.visible = denom > 0.45;
  return out;
}

function st6mBin(depth01) {
  return Math.max(0, Math.min(ST6M_BINS - 1, Math.floor(depth01 * ST6M_BINS)));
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

function st6mClearance(p, line) {
  let best = Infinity;
  for (let j = 1; j < line.length; j += 1) {
    const a = line[j - 1];
    const d = st6mSub(line[j], a);
    const v = st6mSub(p, a);
    const t = st6mClamp(st6mDot(v, d) / (st6mDot(d, d) || 1), 0, 1);
    const dist = st6mLen(st6mSub(v, st6mMul(d, t)));
    if (dist < best) best = dist;
  }
  return best;
}

function st6mBuildAxonCurve(nodes, aIdx, bIdx) {
  const p = nodes[aIdx].p;
  const q = nodes[bIdx].p;
  const d = st6mLen(st6mSub(q, p));
  const tangent = st6mUnit(st6mSub(q, p));
  const u = st6mPerp(tangent);
  const v = st6mCross(tangent, u);
  const others = [];
  for (let i = 0; i < nodes.length; i += 1) {
    if (i !== aIdx && i !== bIdx && nodes[i].kind !== 2) others.push(nodes[i]);
  }

  let best = null;
  let quality = -1;
  const attempts = Math.min(10, others.length + 2);
  for (let k = 0; k < attempts; k += 1) {
    const angle = aIdx * ST6M_GOLD + bIdx * 0.73 + (k * Math.PI) / attempts;
    const bend = st6mAdd(st6mMul(u, Math.cos(angle)), st6mMul(v, Math.sin(angle)));
    const c1 = st6mAdd(st6mMix(p, q, 0.30), st6mMul(bend, 0.21 * d + 0.014));
    const c2 = st6mAdd(st6mMix(p, q, 0.72), st6mMul(bend, 0.12 * d + 0.010));
    const line = [];
    for (let i = 0; i <= 10; i += 1) {
      const t = i / 10;
      const s = 1 - t;
      const s2 = s * s;
      const t2 = t * t;
      line.push([
        s2 * s * p[0] + 3 * s2 * t * c1[0] + 3 * s * t2 * c2[0] + t2 * t * q[0],
        s2 * s * p[1] + 3 * s2 * t * c1[1] + 3 * s * t2 * c2[1] + t2 * t * q[1],
        s2 * s * p[2] + 3 * s2 * t * c1[2] + 3 * s * t2 * c2[2] + t2 * t * q[2]
      ]);
    }
    let minRatio = 99;
    for (const o of others) {
      const ratio = st6mClearance(o.p, line) / Math.max(0.015, o.r);
      if (ratio < minRatio) minRatio = ratio;
    }
    if (minRatio > quality) {
      best = line;
      quality = minRatio;
    }
    if (minRatio >= 1.35) break;
  }

  const root = best[8];
  const dir = st6mUnit(st6mSub(best[9], root));
  const tip = st6mAdd(best[9], st6mMul(st6mPerp(dir), Math.min(0.055, 0.22 * d)));
  const fork = [root, st6mMix(best[9], tip, 0.38), tip];
  const arc = [0];
  for (let i = 1; i < best.length; i += 1) {
    arc.push(arc[i - 1] + st6mLen(st6mSub(best[i], best[i - 1])));
  }
  return {
    line: best,
    arc,
    L: arc[arc.length - 1] || 0.01,
    fork
  };
}

function st6mBuildDendrites(pos, r, seed, count) {
  const rng = st6mMakeRng(seed);
  const list = [];
  for (let i = 0; i < count; i += 1) {
    const dir = st6mUnit([rng() - 0.5, rng() - 0.5, rng() - 0.5]);
    const ortho = st6mPerp(dir);
    const len = r * (2.2 + rng() * 1.9);
    const p0 = st6mAdd(pos, st6mMul(dir, r * 0.92));
    const p1 = st6mAdd(pos, st6mAdd(st6mMul(dir, len * 0.55), st6mMul(ortho, (rng() - 0.5) * len * 0.45)));
    const p2 = st6mAdd(pos, st6mAdd(st6mMul(dir, len), st6mMul(ortho, (rng() - 0.5) * len * 0.65)));
    list.push({ p0, p1, p2, phase: rng() * ST6M_TAU });
  }
  return list;
}

function st6mBuildGraph(rawFriends, prevDimMap) {
  const list = Array.isArray(rawFriends) ? rawFriends : [];
  const scores = list.map((f) => Number(f.totalScore) || 10);
  const low = scores.length ? Math.min(...scores) : 0;
  const high = scores.length ? Math.max(...scores) : 100;
  const span = Math.max(1, high - low);

  // kind: 0 = 02 核心核团, 1 = 好友主神经元, 2 = 皮层中继中间神经元
  const coreNode = {
    idx: 0,
    id: '02',
    uin: '02',
    kind: 0,
    name: '02',
    score: 100,
    isAdmin: false,
    channels: ['chat', 'qzone', 'like', 'echo'],
    primaryCh: 'qzone',
    rgb: ST6M_RGB.core,
    color: ST6M_COLORS.qzone,
    p: [0, 0, 0],
    r: 0.088,
    p2: {},
    hit: -99,
    pending: Infinity,
    dimFactor: 1,
    dendrites: st6mBuildDendrites([0, 0, 0], 0.088, 202, 8),
    raw: null
  };

  const nodes = [coreNode];
  const nFriends = list.length;

  list.forEach((f, i) => {
    const score = Number(f.totalScore) || 10;
    const norm = 1 - (score - low) / span; // 0 = 最高共鸣(内壳), 1 = 较低共鸣(外壳)
    const h = st6mHash(f.uin || f.name || i);
    const shell = Math.min(2, Math.floor(norm * 2.99));
    const jitterR = ((h % 100) / 100 - 0.5) * 0.09;
    const radius = st6mClamp(0.42 + shell * 0.17 + norm * 0.16 + jitterR, 0.36, 0.96);
    const pos = st6mFibonacci(i, Math.max(1, nFriends), radius, 0.45);
    const primaryCh = st6mPrimaryChannel(f);
    const rgb = f.isAdmin ? ST6M_RGB.qzone : (ST6M_RGB[primaryCh] || ST6M_RGB.chat);
    const chs = Array.isArray(f.channels) && f.channels.length ? f.channels : ['chat'];
    const r = st6mClamp(0.036 + (1 - norm) * 0.018 + (f.isAdmin ? 0.008 : 0), 0.030, 0.062);
    const uin = String(f.uin || '');
    nodes.push({
      idx: nodes.length,
      id: uin,
      uin,
      kind: 1,
      name: String(f.name || '好友'),
      score,
      isAdmin: Boolean(f.isAdmin),
      channels: chs,
      chSet: new Set(chs),
      primaryCh,
      rgb,
      color: ST6M_COLORS[primaryCh] || ST6M_COLORS.chat,
      p: pos,
      r,
      p2: {},
      hit: -99,
      pending: Infinity,
      dimFactor: prevDimMap?.get(uin) ?? 1,
      dendrites: st6mBuildDendrites(pos, r, h, f.isAdmin ? 7 : 5),
      vesiclePhase: ((h >> 6) % 628) / 100,
      raw: f
    });
  });

  // 42 个 3D 体积皮层中继神经元：前 3 个为近核枢纽，后 39 个按球体体积均匀铺满三维空间
  const relayStart = nodes.length;
  const relayCount = 42;
  const hubs = [0];
  for (let i = 0; i < relayCount; i += 1) {
    const isHub = i < 3;
    const r = isHub
      ? 0.27
      : Math.cbrt(0.04 + 0.94 * (((17 * (i - 3)) % 39 + 0.5) / 39));
    const pos = isHub
      ? st6mFibonacci(i, 3, r, 1.35)
      : st6mFibonacci(i - 3, 39, r, 1.85);
    const idx = nodes.length;
    if (isHub) hubs.push(idx);
    nodes.push({
      idx,
      id: `relay-${i}`,
      uin: '',
      kind: 2,
      isHub,
      name: '',
      score: 0,
      isAdmin: false,
      channels: [],
      chSet: new Set(),
      primaryCh: 'chat',
      rgb: isHub ? [147, 197, 253] : ST6M_RGB.relay,
      color: '#60b2f6',
      p: pos,
      r: isHub ? 0.017 : 0.011,
      p2: {},
      hit: -99,
      pending: Infinity,
      dimFactor: 1,
      dendrites: [],
      raw: null
    });
  }

  const friendIds = [];
  for (let i = 1; i < relayStart; i += 1) friendIds.push(i);
  const relayIds = [];
  for (let i = relayStart; i < nodes.length; i += 1) relayIds.push(i);

  const near = (i, pool) => pool
    .filter((j) => j !== i)
    .map((j) => [j, st6mLen(st6mSub(nodes[i].p, nodes[j].p))])
    .sort((a, b) => a[1] - b[1]);

  const adj = nodes.map(() => []);
  const edges = [];
  const pairMap = new Map();

  function link(a, b, edgeKind) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const key = lo * nodes.length + hi;
    if (pairMap.has(key)) return pairMap.get(key);
    const curve = st6mBuildAxonCurve(nodes, a, b);
    const aNode = nodes[a];
    const bNode = nodes[b];
    const isAdminEdge = aNode.isAdmin || bNode.isAdmin;
    const mainNode = aNode.kind === 1 ? aNode : (bNode.kind === 1 ? bNode : aNode);
    const e = {
      a,
      b,
      edgeKind, // 'core' | 'friend' | 'mesh'
      isAdminEdge,
      rgb: isAdminEdge ? ST6M_RGB.qzone : mainNode.rgb,
      ...curve,
      p: curve.line.map(() => ({})),
      fp: curve.fork.map(() => ({})),
      duration: 0.24 + curve.L / 1.05
    };
    adj[a].push([b, e]);
    adj[b].push([a, e]);
    edges.push(e);
    pairMap.set(key, e);
    return e;
  }

  // 02 与 3 个皮层内枢纽形成中央神经核团互连
  for (let i = 0; i < hubs.length; i += 1) {
    for (let j = i + 1; j < hubs.length; j += 1) {
      link(hubs[i], hubs[j], 'core');
    }
  }

  const routes = [];
  for (let idx = 0; idx < friendIds.length; idx += 1) {
    const i = friendIds[idx];
    const nearestHub = near(i, hubs)[0]?.[0] ?? 0;
    const directCore = nodes[i].isAdmin || st6mLen(nodes[i].p) < 0.56;
    if (directCore) {
      const e0 = link(0, i, 'core');
      routes.push({
        nodes: [0, i],
        edges: [e0],
        next: idx * 0.22 + 0.35,
        reverse: idx % 2 === 1
      });
    } else {
      const eHub = link(0, nearestHub, 'core');
      const eLeg = link(nearestHub, i, 'core');
      routes.push({
        nodes: [0, nearestHub, i],
        edges: [eHub, eLeg],
        next: idx * 0.24 + 0.4,
        reverse: idx % 2 === 1
      });
    }

    // 好友神经元间的 3D kNN + 共享通道突触连接
    const candidates = near(i, friendIds).slice(0, 6);
    const ranked = candidates.map(([j, dist]) => {
      let shared = 0;
      for (const c of nodes[i].chSet) {
        if (nodes[j].chSet.has(c)) shared += 1;
      }
      const affinity = 0.48 / (0.18 + dist) + shared / (1 + 2.4 * dist);
      return [j, affinity];
    }).sort((a, b) => b[1] - a[1]);

    const maxFriends = ranked.slice(0, 3);
    for (const [j] of maxFriends) {
      link(i, j, 'friend');
    }

    // 每个好友连接 2 个最近皮层中继，织成丰满立体的 3D 体积神经网络
    const nearRelays = near(i, relayIds).slice(0, 2);
    for (const [rIdx, dist] of nearRelays) {
      if (dist < 0.64) link(i, rIdx, 'mesh');
    }
  }

  // 皮层中继神经元按 3D 空间近邻连结（严格度数与距离剪枝，保持通透不糊）
  for (const rIdx of relayIds) {
    if (!nodes[rIdx].isHub) {
      const nHub = near(rIdx, hubs)[0];
      if (nHub && nHub[1] < 0.65) link(rIdx, nHub[0], 'mesh');
    }
    const nearRelays = near(rIdx, relayIds).slice(0, 2);
    for (const [other, dist] of nearRelays) {
      if (dist < 0.54 && adj[rIdx].length < 5 && adj[other].length < 5) {
        link(rIdx, other, 'mesh');
      }
    }
  }

  const uinToIdx = new Map();
  for (const n of nodes) {
    if (n.uin) uinToIdx.set(n.uin, n.idx);
  }
  const stageDur = Math.max(0.32, ...edges.map((e) => e.duration)) * 0.72;

  return {
    nodes,
    edges,
    adj,
    routes,
    friendCount: friendIds.length,
    relayCount,
    uinToIdx,
    stageDur
  };
}

function st6mBuildBackdrop(width, height, dpr) {
  if (typeof document === 'undefined' || width <= 0 || height <= 0) return null;
  const off = document.createElement('canvas');
  off.width = Math.max(1, Math.round(width * dpr));
  off.height = Math.max(1, Math.round(height * dpr));
  const ctx = typeof off.getContext === 'function' ? off.getContext('2d') : null;
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const cx = width * 0.46;
  const cy = height * 0.44;
  const maxR = Math.hypot(width, height) * 0.72;

  // 深邃神经皮层暗场
  const base = ctx.createRadialGradient(cx, cy, 10, width * 0.5, height * 0.5, maxR);
  base.addColorStop(0, '#0d152c');
  base.addColorStop(0.45, '#070b1a');
  base.addColorStop(0.82, '#040610');
  base.addColorStop(1, '#020308');
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, width, height);

  // 克制的低透明度体积神经雾
  const mists = [
    { x: width * 0.32, y: height * 0.34, r: maxR * 0.54, col: [251, 113, 133], a: 0.075 },
    { x: width * 0.72, y: height * 0.62, r: maxR * 0.58, col: [139, 92, 246], a: 0.085 },
    { x: width * 0.66, y: height * 0.26, r: maxR * 0.48, col: [56, 189, 248], a: 0.070 },
    { x: width * 0.28, y: height * 0.74, r: maxR * 0.42, col: [34, 211, 238], a: 0.045 }
  ];
  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  for (const m of mists) {
    const g = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r);
    g.addColorStop(0, st6mRgba(m.col, m.a));
    g.addColorStop(0.55, st6mRgba(m.col, m.a * 0.3));
    g.addColorStop(1, st6mRgba(m.col, 0));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
  }
  ctx.restore();

  // 四角电影级暗角
  const vig = ctx.createRadialGradient(width * 0.5, height * 0.5, maxR * 0.36, width * 0.5, height * 0.5, maxR * 0.96);
  vig.addColorStop(0, 'rgba(0,0,0,0)');
  vig.addColorStop(1, 'rgba(0,0,0,0.56)');
  ctx.fillStyle = vig;
  ctx.fillRect(0, 0, width, height);
  return off;
}

function st6mCreateDust(count) {
  const rng = st6mMakeRng(12122026);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    // 在半径 0.35..1.55 的三维空间内散布“组织液微尘”，提供强烈 3D 旋转视差
    const r = 0.42 + rng() * 1.15;
    const p = st6mFibonacci(i, count, r, rng() * 0.5);
    out.push({
      p,
      size: 0.6 + rng() * 1.15,
      alpha: 0.08 + rng() * 0.16,
      tint: i % 5 === 0 ? [251, 182, 206] : (i % 3 === 0 ? [186, 230, 253] : [196, 181, 253])
    });
  }
  return out;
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
  if (!ctx) return st6mMakeNoopController();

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

  let graph = st6mBuildGraph(options.nodes || [], null);
  const dust = st6mCreateDust(150);
  const labelWidthCache = new Map();
  let pulses = [];
  const sparks = [];
  const dustProj = { sx: 0, sy: 0, z: 0, scale: 1, depth01: 0.5, visible: true };
  const tmpPtA = { sx: 0, sy: 0, z: 0, scale: 1, depth01: 0.5, visible: true };
  const tmpPtB = { sx: 0, sy: 0, z: 0, scale: 1, depth01: 0.5, visible: true };

  // 初始四元数：优雅 3D 仰俯侧角，立刻展现完整纵深
  const DEFAULT_Q = st6mQNorm(st6mQMul(st6mQTurn([1, 0, 0], 0.34), st6mQTurn([0, 1, 0], -0.42)));
  let quat = DEFAULT_Q.slice();
  let spinAxis = [0, 1, 0];
  let spinSpeed = 0;
  let zoom = 1.0;
  let targetZoom = 1.0;
  let lastInteractTime = -10;
  let resetAnim = 0;

  const drag = {
    active: false,
    moved: false,
    pointerId: null,
    pointerType: 'mouse',
    rect: null,
    v: [0, 0, 1],
    startX: 0,
    startY: 0,
    lastX: 0,
    lastTime: 0
  };

  const bins = Array.from({ length: ST6M_BINS }, () => ({
    mesh: [],
    main: [],
    pulse: [],
    soma: []
  }));

  function nodeMatchesFilter(n) {
    if (n.kind !== 1) return true;
    if (!filterChannel || filterChannel === 'all') return true;
    return n.chSet.has(filterChannel);
  }

  function isNeighborOfFocused(nodeIdx, focusIdx) {
    if (focusIdx < 0) return false;
    if (nodeIdx === focusIdx || nodeIdx === 0) return true;
    for (const [nb] of graph.adj[focusIdx]) {
      if (nb === nodeIdx) return true;
    }
    return false;
  }

  function pushPulse(e, from, start, duration, rgb, cascade) {
    pulses.push({
      e,
      from,
      start,
      end: start + duration,
      rgb: rgb || e.rgb,
      cascade: Boolean(cascade)
    });
    if (pulses.length > 96) {
      pulses.splice(0, pulses.length - 96);
    }
  }

  function spawnSynapseSparks(sx, sy, rgb, count) {
    for (let i = 0; i < count; i += 1) {
      const a = (ST6M_TAU * i) / count + (Math.random() - 0.5) * 0.5;
      const spd = 24 + Math.random() * 72;
      sparks.push({
        x: sx,
        y: sy,
        vx: Math.cos(a) * spd,
        vy: Math.sin(a) * spd,
        size: 0.9 + Math.random() * 1.5,
        life: 0,
        dur: 0.36 + Math.random() * 0.32,
        rgb: i % 3 === 0 ? [255, 255, 255] : rgb
      });
    }
    if (sparks.length > 120) {
      sparks.splice(0, sparks.length - 120);
    }
  }

  // 真实 3D 图上 BFS 多跳突触级联放电
  function fireCascade(startUin = '02') {
    if (destroyed) return;
    const root = graph.uinToIdx.get(String(startUin || '02')) ?? 0;
    const t = simTime;
    const hops = new Int8Array(graph.nodes.length);
    hops.fill(-1);
    const queue = [root];
    hops[root] = 0;
    graph.nodes[root].hit = t;
    if (graph.nodes[root].p2?.visible) {
      spawnSynapseSparks(graph.nodes[root].p2.sx, graph.nodes[root].p2.sy, graph.nodes[root].rgb, 14);
    }

    for (const n of graph.nodes) n.pending = Infinity;

    for (let i = 0; i < queue.length; i += 1) {
      const a = queue[i];
      if (hops[a] >= 3) continue;
      for (const [b] of graph.adj[a]) {
        if (hops[b] < 0) {
          hops[b] = hops[a] + 1;
          queue.push(b);
        }
      }
    }

    const stage = graph.stageDur;
    for (const e of graph.edges) {
      const ha = hops[e.a];
      const hb = hops[e.b];
      if (ha < 0 || hb < 0 || Math.abs(ha - hb) !== 1) continue;
      const from = ha < hb ? e.a : e.b;
      const to = from === e.a ? e.b : e.a;
      const start = t + hops[from] * stage * 0.78;
      const dur = stage * 0.92;
      const waveRgb = hops[from] === 0 ? ST6M_RGB.core : (e.edgeKind === 'mesh' ? ST6M_RGB.chat : e.rgb);
      pushPulse(e, from, start, dur, waveRgb, true);
      graph.nodes[to].pending = Math.min(graph.nodes[to].pending, start + dur);
    }
    if (reducedMotion) startLoop();
  }

  function makeViewFn(m, cam) {
    const a = 0.022 * Math.sin(simTime * 0.84);
    const b = 0.018 * Math.sin(simTime * 0.62);
    const c = 0.020 * Math.cos(simTime * 0.74);
    const warped = [0, 0, 0];
    return (pt, out) => {
      warped[0] = (1 + a) * pt[0] + b * pt[2];
      warped[1] = (1 - b) * pt[1] + c * pt[0];
      warped[2] = (1 + c) * pt[2] + a * pt[1];
      return st6mProject(warped, m, cam, out);
    };
  }

  function drawDust(view) {
    for (const d of dust) {
      view(d.p, dustProj);
      if (!dustProj.visible) continue;
      const f = dustProj.depth01;
      const alpha = d.alpha * (0.25 + 0.75 * f * f);
      if (alpha < 0.015) continue;
      const rad = Math.max(0.5, d.size * (0.45 + 0.75 * f));
      ctx.fillStyle = st6mRgba(d.tint, alpha);
      ctx.beginPath();
      ctx.arc(dustProj.sx, dustProj.sy, rad, 0, ST6M_TAU);
      ctx.fill();
    }
  }

  function drawFresnelSoma(n, fog, hit, focusDim, isSelected, isHovered) {
    const { sx, sy, scale } = n.p2;
    const baseR = Math.max(n.kind === 2 ? 1.5 : 5.5, n.r * scale);
    const emph = isSelected || isHovered;
    const r = baseR * (1 + hit * 0.24) * (emph ? 1.18 : 1);
    const alpha = st6mClamp(fog * focusDim, 0.08, 1);

    // 1. 中继中间神经元（通透微光突触小结）
    if (n.kind === 2) {
      ctx.save();
      if (hit > 0.05 || n.isHub) {
        ctx.globalCompositeOperation = 'lighter';
        const gr = r * (n.isHub ? 3.2 : 2.6 + hit * 1.4);
        const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, gr);
        g.addColorStop(0, st6mRgba(n.rgb, alpha * (0.22 + hit * 0.55)));
        g.addColorStop(1, st6mRgba(n.rgb, 0));
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(sx, sy, gr, 0, ST6M_TAU);
        ctx.fill();
      }
      ctx.fillStyle = st6mRgba(n.rgb, alpha * (n.isHub ? 0.72 : 0.44 + hit * 0.42));
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, ST6M_TAU);
      ctx.fill();
      ctx.restore();
      return;
    }

    ctx.save();
    ctx.globalAlpha = alpha;

    // 2. 细腻树突触须（仅前景或聚焦节点清晰显现）
    if (n.dendrites.length && (fog > 0.34 || emph)) {
      ctx.save();
      ctx.strokeStyle = st6mRgba(n.rgb, (emph ? 0.46 : 0.26) * fog);
      ctx.lineCap = 'round';
      for (const den of n.dendrites) {
        if (!den.dp0 || !den.dp2 || !den.dp0.visible || !den.dp2.visible) continue;
        ctx.lineWidth = Math.max(0.45, 0.95 * (baseR / 16));
        ctx.beginPath();
        ctx.moveTo(den.dp0.sx, den.dp0.sy);
        ctx.quadraticCurveTo(den.dp1.sx, den.dp1.sy, den.dp2.sx, den.dp2.sy);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 3. 体积外层辉光（柔和不过曝）
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const haloR = r * (n.kind === 0 ? 3.4 : (emph ? 3.1 : 2.55));
    const halo = ctx.createRadialGradient(sx, sy, r * 0.2, sx, sy, haloR);
    halo.addColorStop(0, st6mRgba(n.rgb, (n.kind === 0 ? 0.34 : 0.19) + hit * 0.34));
    halo.addColorStop(0.45, st6mRgba(n.rgb, (n.kind === 0 ? 0.14 : 0.08) + hit * 0.16));
    halo.addColorStop(1, st6mRgba(n.rgb, 0));
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(sx, sy, haloR, 0, ST6M_TAU);
    ctx.fill();
    ctx.restore();

    // 4. 空心菲涅尔玻璃胞体膜（中心通透、边缘高亮）
    const memb = ctx.createRadialGradient(sx, sy, r * 0.08, sx, sy, r);
    memb.addColorStop(0, st6mRgba(n.rgb, n.kind === 0 ? 0.16 : 0.06));
    memb.addColorStop(0.68, st6mRgba(n.rgb, n.kind === 0 ? 0.28 : 0.16));
    memb.addColorStop(0.92, st6mRgba(n.rgb, emph || n.kind === 0 ? 0.88 : 0.72));
    memb.addColorStop(1, st6mRgba([255, 255, 255], emph ? 0.92 : 0.45));
    ctx.fillStyle = memb;
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, ST6M_TAU);
    ctx.fill();

    // 清晰膜轮廓
    ctx.strokeStyle = n.isAdmin
      ? 'rgba(253,224,71,0.82)'
      : st6mRgba(n.kind === 0 ? [255, 228, 232] : n.rgb, emph ? 0.95 : 0.62);
    ctx.lineWidth = emph || n.kind === 0 ? 1.35 : 0.9;
    ctx.stroke();

    // 5. 偏移发光细胞核仁 + 微高光
    const nx = sx - r * 0.18;
    const ny = sy - r * 0.18;
    const nr = r * (n.kind === 0 ? 0.46 : 0.36);
    const nuc = ctx.createRadialGradient(nx, ny, 0, nx, ny, nr);
    nuc.addColorStop(0, '#ffffff');
    nuc.addColorStop(0.45, st6mRgba(n.rgb, 0.92));
    nuc.addColorStop(1, st6mRgba(n.rgb, 0));
    ctx.fillStyle = nuc;
    ctx.beginPath();
    ctx.arc(nx, ny, nr, 0, ST6M_TAU);
    ctx.fill();

    // 02 核团专属双层心跳脉冲波 + 精致核心字标
    if (n.kind === 0) {
      const wave = (simTime * 0.42) % 1;
      ctx.strokeStyle = st6mRgba(ST6M_RGB.core, (1 - wave) * 0.42);
      ctx.lineWidth = 1.2 * (1 - wave) + 0.3;
      ctx.beginPath();
      ctx.arc(sx, sy, r * (1.1 + wave * 1.45), 0, ST6M_TAU);
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `800 ${Math.max(10, Math.round(r * 0.56))}px system-ui, -apple-system, sans-serif`;
      ctx.fillText('02', sx, sy + 0.5);
    }

    // isAdmin 专属双层膜 + 6 颗慢转琥珀色突触小泡
    if (n.isAdmin) {
      ctx.strokeStyle = 'rgba(251,113,133,0.48)';
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.arc(sx, sy, r * 1.42, 0, ST6M_TAU);
      ctx.stroke();

      for (let v = 0; v < 6; v += 1) {
        const va = n.vesiclePhase + simTime * 0.52 + (v / 6) * ST6M_TAU;
        const vx = sx + Math.cos(va) * r * 1.68;
        const vy = sy + Math.sin(va) * r * 1.12;
        ctx.fillStyle = v % 2 === 0 ? '#fbbf24' : '#fda4af';
        ctx.beginPath();
        ctx.arc(vx, vy, Math.max(1.2, r * 0.11), 0, ST6M_TAU);
        ctx.fill();
      }
    }

    // 选中 / 悬停极细准星圆环
    if (emph && n.kind === 1) {
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(simTime * (isSelected ? 0.55 : 0.95));
      ctx.strokeStyle = isSelected ? 'rgba(255,255,255,0.88)' : st6mRgba(n.rgb, 0.85);
      ctx.lineWidth = 1.25;
      for (let q = 0; q < 4; q += 1) {
        const a0 = q * (Math.PI * 0.5) + 0.22;
        ctx.beginPath();
        ctx.arc(0, 0, r + 6.5, a0, a0 + 0.48);
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.restore();
  }

  // 极简克制的编辑感引线标签（彻底告别堆叠胶囊）
  function drawEditorialLabels(focusIdx) {
    const core = graph.nodes[0];
    const placed = [];
    if (core?.p2?.visible) {
      const cr = Math.max(16, core.r * core.p2.scale);
      placed.push({ x: core.p2.sx - cr - 8, y: core.p2.sy - cr - 8, w: (cr + 8) * 2, h: (cr + 8) * 2 });
    }

    const candidates = [];
    for (const n of graph.nodes) {
      if (n.kind !== 1 || !n.p2?.visible || n.dimFactor < 0.3) continue;
      const isSel = n.uin === selectedUin;
      const isHov = n.uin === hoveredUin;
      const isNeighbor = focusIdx > 0 && isNeighborOfFocused(n.idx, focusIdx);
      // 远景深处非聚焦节点隐藏标签，保留纯粹 3D 空间层次
      if (!isSel && !isHov && n.p2.depth01 < 0.42) continue;
      const prio = (isSel ? 1200 : 0) + (isHov ? 1000 : 0) + (n.isAdmin ? 450 : 0) + (isNeighbor ? 120 : 0) + n.score + n.p2.depth01 * 45;
      candidates.push({ n, isSel, isHov, prio });
    }
    candidates.sort((a, b) => b.prio - a.prio);

    const compact = width < 480;
    const maxLabels = compact ? 6 : 9;
    let shown = 0;

    function collides(x, y, w, h) {
      for (const b of placed) {
        if (x < b.x + b.w + 6 && x + w + 6 > b.x && y < b.y + b.h + 4 && y + h + 4 > b.y) {
          return true;
        }
      }
      return false;
    }

    ctx.save();
    ctx.textBaseline = 'middle';

    for (const item of candidates) {
      const { n, isSel, isHov } = item;
      const emph = isSel || isHov;
      if (!emph && shown >= maxLabels) break;

      const r = Math.max(5.5, n.r * n.p2.scale);
      const rawName = n.name.slice(0, compact ? 6 : 8);
      const text = `${n.isAdmin ? '★ ' : ''}${rawName}${emph ? `  ${n.score}` : ''}`;
      const font = `${emph ? 600 : 500} ${compact ? 10 : 11}px system-ui, -apple-system, sans-serif`;
      ctx.font = font;
      const key = `${font}|${text}`;
      let tw = labelWidthCache.get(key);
      if (tw === undefined) {
        tw = ctx.measureText(text).width;
        if (labelWidthCache.size > 160) labelWidthCache.clear();
        labelWidthCache.set(key, tw);
      }

      const rightSide = n.p2.sx < width * 0.68;
      const dirX = rightSide ? 1 : -1;
      const dirY = n.p2.sy > height * 0.56 ? 1 : -1;
      const lead = compact ? 13 : 17;
      const ax = n.p2.sx + dirX * (r + 3);
      const ay = n.p2.sy + dirY * (r * 0.52);
      const elbowX = st6mClamp(ax + dirX * lead, 14, width - 14);
      const elbowY = st6mClamp(ay + dirY * (lead * 0.62), 56, height - 58);
      const tx = rightSide ? elbowX + 6 : elbowX - 6 - tw;
      const boxX = st6mClamp(tx, 10, width - tw - 10);
      const boxY = elbowY - 8;
      const boxW = tw + 4;
      const boxH = 16;

      if (!emph && collides(boxX, boxY, boxW, boxH)) continue;
      placed.push({ x: boxX, y: boxY, w: boxW, h: boxH });
      shown += 1;

      const labelAlpha = emph ? 0.96 : st6mClamp((n.p2.depth01 - 0.25) * 1.15, 0.36, 0.78) * n.dimFactor;
      ctx.globalAlpha = labelAlpha;

      // 0.6px 极细科技引线 + 端节点
      ctx.strokeStyle = emph ? st6mRgba(n.rgb, 0.85) : 'rgba(203,213,225,0.34)';
      ctx.lineWidth = emph ? 0.95 : 0.65;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(elbowX, elbowY);
      ctx.lineTo(rightSide ? boxX - 2 : boxX + boxW + 2, elbowY);
      ctx.stroke();

      ctx.fillStyle = emph ? st6mRgba(n.rgb, 0.95) : 'rgba(226,232,240,0.65)';
      ctx.beginPath();
      ctx.arc(elbowX, elbowY, emph ? 1.8 : 1.2, 0, ST6M_TAU);
      ctx.fill();

      // 干净浅色文字（无厚重黑胶囊底，仅极微暗影保对比度）
      ctx.fillStyle = 'rgba(4,7,18,0.65)';
      ctx.textAlign = 'left';
      ctx.fillText(text, boxX + 1, elbowY + 1);
      ctx.fillStyle = emph ? '#ffffff' : (n.isAdmin ? '#fde68a' : '#e2e8f0');
      ctx.fillText(text, boxX, elbowY);
    }
    ctx.restore();
  }

  function stepSimulation(dt) {
    simTime += dt;

    if (resetAnim > 0) {
      resetAnim = Math.max(0, resetAnim - dt * 3.2);
      const s = 1 - Math.exp(-dt * 9);
      quat = st6mQNorm([
        quat[0] + (DEFAULT_Q[0] - quat[0]) * s,
        quat[1] + (DEFAULT_Q[1] - quat[1]) * s,
        quat[2] + (DEFAULT_Q[2] - quat[2]) * s,
        quat[3] + (DEFAULT_Q[3] - quat[3]) * s
      ]);
      spinSpeed *= Math.exp(-8 * dt);
    } else if (!drag.active) {
      if (spinSpeed > 0.0005) {
        const decay = Math.exp(-4.2 * dt);
        quat = st6mQNorm(st6mQMul(st6mQTurn(spinAxis, (spinSpeed * (1 - decay)) / 4.2), quat));
        spinSpeed *= decay;
      }
      if (autoOrbit) {
        const idleBlend = st6mClamp((simTime - lastInteractTime - 0.8) / 1.4, 0, 1);
        const yawStep = dt * 0.16 * idleBlend;
        const nodStep = dt * 0.032 * Math.sin(simTime * 0.35) * idleBlend;
        quat = st6mQNorm(st6mQMul(st6mQTurn([0, 1, 0], yawStep), quat));
        quat = st6mQNorm(st6mQMul(st6mQTurn([1, 0, 0], nodStep), quat));
      }
    }

    zoom += (targetZoom - zoom) * (1 - Math.exp(-dt * 8.5));

    for (const n of graph.nodes) {
      const targetDim = nodeMatchesFilter(n) ? 1 : 0.14;
      n.dimFactor += (targetDim - n.dimFactor) * (1 - Math.exp(-dt * 10));
      if (simTime >= n.pending) {
        n.hit = Math.max(n.hit, n.pending);
        n.pending = Infinity;
        if (n.kind !== 2 && n.p2?.visible) {
          spawnSynapseSparks(n.p2.sx, n.p2.sy, n.rgb, 6);
        }
      }
    }

    // 常态自发生物电脉冲（保持 8-14 条稀疏克制，高级不乱）
    for (const r of graph.routes) {
      if (simTime >= r.next) {
        const friendIdx = r.nodes[r.nodes.length - 1];
        const friendNode = graph.nodes[friendIdx];
        if (!friendNode || friendNode.dimFactor > 0.35) {
          let start = simTime;
          for (let i = 0; i < r.edges.length; i += 1) {
            const j = r.reverse ? r.edges.length - 1 - i : i;
            const edge = r.edges[j];
            const from = r.nodes[j + (r.reverse ? 1 : 0)];
            pushPulse(edge, from, start, edge.duration, friendNode?.rgb || edge.rgb, false);
            start += edge.duration * 0.92;
          }
          r.reverse = !r.reverse;
        }
        r.next = simTime + 2.4 + (friendIdx % 5) * 0.38;
      }
    }

    // 清理完成脉冲并在抵达节点触发去极化辉光
    if (pulses.length) {
      const nextPulses = [];
      for (const pl of pulses) {
        if (simTime >= pl.end) {
          const targetIdx = pl.from === pl.e.a ? pl.e.b : pl.e.a;
          const targetNode = graph.nodes[targetIdx];
          if (targetNode) targetNode.hit = Math.max(targetNode.hit, pl.end);
          continue;
        }
        nextPulses.push(pl);
      }
      pulses = nextPulses;
    }

    for (let i = sparks.length - 1; i >= 0; i -= 1) {
      const sp = sparks[i];
      sp.life += dt;
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.vx *= Math.pow(0.16, dt);
      sp.vy *= Math.pow(0.16, dt);
      if (sp.life >= sp.dur) sparks.splice(i, 1);
    }
  }

  function renderFrame() {
    if (destroyed) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (backdrop) {
      ctx.drawImage(backdrop, 0, 0, width, height);
    } else {
      ctx.fillStyle = '#040610';
      ctx.fillRect(0, 0, width, height);
    }

    const cam = {
      cx: width * 0.5,
      cy: height * 0.5,
      distance: 2.38 / zoom,
      f: Math.min(width, height) * 1.12
    };
    const m = st6mQMatrix(quat);
    const view = makeViewFn(m, cam);

    // 1. 远近组织液微尘视差层
    drawDust(view);

    // 2. 投影所有神经元胞体 & 树突，入景深桶
    const hoverIdx = hoveredUin ? (graph.uinToIdx.get(hoveredUin) ?? -1) : -1;
    const selIdx = selectedUin ? (graph.uinToIdx.get(selectedUin) ?? -1) : -1;
    const focusIdx = hoverIdx > 0 ? hoverIdx : selIdx;

    for (const n of graph.nodes) {
      view(n.p, n.p2);
      if (n.p2.visible) {
        bins[st6mBin(n.p2.depth01)].soma.push(n);
      }
      if (n.dendrites.length && n.p2.visible && (n.p2.depth01 > 0.35 || n.idx === focusIdx || n.kind === 0)) {
        for (const den of n.dendrites) {
          const sway = Math.sin(simTime * 1.4 + den.phase) * 0.012;
          den.dp0 = view(den.p0, den.dp0 || {});
          den.dp1 = view(den.p1, den.dp1 || {});
          den.dp2 = view([den.p2[0] + sway, den.p2[1] - sway * 0.7, den.p2[2]], den.dp2 || {});
        }
      }
    }

    // 3. 投影 3D 弯曲轴突 + 树突分叉，按线段中点深度入 24 桶
    for (const e of graph.edges) {
      const na = graph.nodes[e.a];
      const nb = graph.nodes[e.b];
      const edgeDim = Math.min(na.dimFactor, nb.dimFactor);
      const isHoveredEdge = hoverIdx > 0 && (e.a === hoverIdx || e.b === hoverIdx);
      const isSelectedEdge = selIdx > 0 && (e.a === selIdx || e.b === selIdx);
      const isFocusedEdge = isHoveredEdge || isSelectedEdge;
      // 仅在主动悬停时大幅压暗非邻边，默认态保持整个 3D 神经网络通透饱满
      const edgeAlphaBoost = hoverIdx > 0
        ? (isHoveredEdge ? 1.55 : 0.28)
        : (isSelectedEdge ? 1.38 : 1.0);

      for (let i = 0; i < e.line.length; i += 1) {
        view(e.line[i], e.p[i]);
      }
      const bucketKey = e.edgeKind === 'mesh' ? 'mesh' : 'main';
      for (let i = 1; i < e.p.length; i += 1) {
        const p0 = e.p[i - 1];
        const p1 = e.p[i];
        if (!p0.visible || !p1.visible) continue;
        const bIdx = st6mBin((p0.depth01 + p1.depth01) * 0.5);
        bins[bIdx][bucketKey].push({
          a: p0,
          b: p1,
          rgb: e.rgb,
          dim: edgeDim * edgeAlphaBoost,
          emph: isFocusedEdge || e.isAdminEdge
        });
      }
      if (e.edgeKind !== 'mesh' && e.fork.length === 3) {
        for (let i = 0; i < 3; i += 1) view(e.fork[i], e.fp[i]);
        for (let i = 1; i < 3; i += 1) {
          const p0 = e.fp[i - 1];
          const p1 = e.fp[i];
          if (!p0.visible || !p1.visible) continue;
          const bIdx = st6mBin((p0.depth01 + p1.depth01) * 0.5);
          bins[bIdx].mesh.push({ a: p0, b: p1, rgb: e.rgb, dim: edgeDim * 0.85, emph: isFocusedEdge });
        }
      }
    }

    // 4. 投影生物电动作电位（按真实 3D 弧长切出流光彗尾）
    for (const pl of pulses) {
      if (simTime < pl.start || simTime >= pl.end) continue;
      const e = pl.e;
      const f = (simTime - pl.start) / (pl.end - pl.start);
      const headDist = e.L * (pl.from === e.a ? f : 1 - f);
      const tailLen = pl.cascade ? 0.22 : 0.16;
      const tailDist = st6mClamp(headDist + (pl.from === e.a ? -tailLen : tailLen), 0, e.L);
      const loD = Math.min(headDist, tailDist);
      const hiD = Math.max(headDist, tailDist);
      for (let i = 1; i < e.arc.length; i += 1) {
        const s0 = e.arc[i - 1];
        const segLen = e.arc[i] - s0;
        if (segLen <= 1e-6) continue;
        const segLo = Math.max(s0, loD);
        const segHi = Math.min(s0 + segLen, hiD);
        if (segHi <= segLo) continue;
        const pt0 = view(st6mMix(e.line[i - 1], e.line[i], (segLo - s0) / segLen), { ...tmpPtA });
        const pt1 = view(st6mMix(e.line[i - 1], e.line[i], (segHi - s0) / segLen), { ...tmpPtB });
        if (!pt0.visible || !pt1.visible) continue;
        const bIdx = st6mBin((pt0.depth01 + pt1.depth01) * 0.5);
        bins[bIdx].pulse.push({ a: pt0, b: pt1, rgb: pl.rgb, cascade: pl.cascade });
      }
    }

    // 5. 由远到近逐桶渲染（真 3D 前后遮挡 + 景深雾化）
    for (let bIdx = 0; bIdx < ST6M_BINS; bIdx += 1) {
      const bucket = bins[bIdx];
      const d = (bIdx + 0.5) / ST6M_BINS;
      const fog = 0.12 + 0.88 * d * d;

      // 皮层弱连接（中继微丝）
      if (bucket.mesh.length) {
        ctx.beginPath();
        ctx.strokeStyle = `rgba(96,174,248,${(0.30 * fog).toFixed(3)})`;
        ctx.lineWidth = 0.55 + 0.42 * d;
        for (const seg of bucket.mesh) {
          ctx.moveTo(seg.a.sx, seg.a.sy);
          ctx.lineTo(seg.b.sx, seg.b.sy);
        }
        ctx.stroke();
        bucket.mesh.length = 0;
      }

      // 主突触轴突
      if (bucket.main.length) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        for (const seg of bucket.main) {
          const op = st6mClamp((seg.emph ? 0.62 : 0.40) * fog * seg.dim, 0.03, 0.80);
          ctx.strokeStyle = st6mRgba(seg.rgb, op);
          ctx.lineWidth = (seg.emph ? 1.4 : 0.88) + 0.72 * d;
          ctx.beginPath();
          ctx.moveTo(seg.a.sx, seg.a.sy);
          ctx.lineTo(seg.b.sx, seg.b.sy);
          ctx.stroke();
        }
        ctx.restore();
        bucket.main.length = 0;
      }

      // 生物电神经脉冲光束（外层青/彩辉光 + 内层白金电芯）
      if (bucket.pulse.length) {
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.lineCap = 'round';
        for (const seg of bucket.pulse) {
          ctx.strokeStyle = st6mRgba(seg.rgb, (seg.cascade ? 0.48 : 0.34) * (0.35 + 0.65 * d));
          ctx.lineWidth = (seg.cascade ? 3.8 : 2.8) * (0.55 + 0.55 * d);
          ctx.beginPath();
          ctx.moveTo(seg.a.sx, seg.a.sy);
          ctx.lineTo(seg.b.sx, seg.b.sy);
          ctx.stroke();

          ctx.strokeStyle = `rgba(248,250,255,${((seg.cascade ? 0.92 : 0.78) * (0.4 + 0.6 * d)).toFixed(3)})`;
          ctx.lineWidth = (seg.cascade ? 1.4 : 1.0) * (0.6 + 0.6 * d);
          ctx.beginPath();
          ctx.moveTo(seg.a.sx, seg.a.sy);
          ctx.lineTo(seg.b.sx, seg.b.sy);
          ctx.stroke();
        }
        ctx.restore();
        bucket.pulse.length = 0;
      }

      // 同深度桶内神经元胞体按 z 精确排序绘制
      if (bucket.soma.length) {
        bucket.soma.sort((a, b) => a.p2.z - b.p2.z);
        for (const n of bucket.soma) {
          const hit = Math.exp(-5.5 * Math.max(0, simTime - n.hit));
          const isSel = n.kind === 1 && n.uin === selectedUin;
          const isHov = n.kind === 1 && n.uin === hoveredUin;
          let focusDim = n.dimFactor;
          if (hoverIdx > 0 && n.kind === 1 && !isHov && !isNeighborOfFocused(n.idx, hoverIdx)) {
            focusDim *= 0.32;
          }
          drawFresnelSoma(n, fog, hit, focusDim, isSel, isHov);
        }
        bucket.soma.length = 0;
      }
    }

    // 6. 突触放电微粒火花
    if (sparks.length) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (const sp of sparks) {
        const fade = Math.max(0, 1 - sp.life / sp.dur);
        ctx.fillStyle = st6mRgba(sp.rgb, fade * 0.9);
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * (0.4 + 0.6 * fade), 0, ST6M_TAU);
        ctx.fill();
      }
      ctx.restore();
    }

    // 7. 极简编辑感引线标签
    drawEditorialLabels(focusIdx);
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
    const dt = lastTs ? st6mClamp((ts - lastTs) / 1000, 0.001, 0.05) : 0.016;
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
      zoom = targetZoom;
      for (const n of graph.nodes) {
        n.dimFactor = nodeMatchesFilter(n) ? 1 : 0.14;
      }
      renderFrame();
      return;
    }
    if (!rafId && typeof requestAnimationFrame === 'function') {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  function trackballVec(clientX, clientY, rect) {
    const s = Math.min(rect.width, rect.height) * 0.5 || 1;
    const x = (clientX - rect.left - rect.width * 0.5) / s;
    const y = (rect.top + rect.height * 0.5 - clientY) / s;
    const d = x * x + y * y;
    const z = d < 0.5 ? Math.sqrt(Math.max(0, 1 - d)) : 0.5 / Math.sqrt(d);
    return st6mUnit([x, y, z]);
  }

  function hitTest(px, py, isTouch) {
    let best = null;
    let bestZ = -Infinity;
    const pad = isTouch ? 18 : 11;
    for (const n of graph.nodes) {
      if (n.kind === 2 || !n.p2?.visible) continue;
      const dist = Math.hypot(px - n.p2.sx, py - n.p2.sy);
      const hitR = Math.max(isTouch ? 26 : 16, n.r * n.p2.scale + pad);
      if (dist <= hitR && n.p2.z > bestZ) {
        best = n;
        bestZ = n.p2.z;
      }
    }
    return best;
  }

  function onPointerDown(e) {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    const rect = canvas.getBoundingClientRect();
    drag.active = true;
    drag.moved = false;
    drag.pointerId = e.pointerId;
    drag.pointerType = e.pointerType || 'mouse';
    drag.rect = rect;
    drag.startX = e.clientX;
    drag.startY = e.clientY;
    drag.lastX = e.clientX;
    drag.v = trackballVec(e.clientX, e.clientY, rect);
    drag.lastTime = simTime;
    spinSpeed = 0;
    resetAnim = 0;
    lastInteractTime = simTime;
    if (typeof canvas.setPointerCapture === 'function' && e.pointerId !== undefined) {
      try { canvas.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    canvas.style.cursor = 'grabbing';
  }

  function onPointerMove(e) {
    if (drag.active && (drag.pointerId === null || e.pointerId === drag.pointerId)) {
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 5) {
        drag.moved = true;
        if (hoveredUin) {
          hoveredUin = '';
          if (callbacks.onHover) callbacks.onHover(null);
        }
      }
      if (drag.moved && drag.rect) {
        const allowFull3D = drag.pointerType !== 'touch'
          || Boolean(canvas.parentElement?.classList?.contains('is-immersive'));
        const dt = Math.max(0.008, simTime - drag.lastTime);
        if (allowFull3D) {
          const v = trackballVec(e.clientX, e.clientY, drag.rect);
          const c = st6mCross(drag.v, v);
          const s = st6mLen(c);
          const d = st6mDot(drag.v, v);
          if (s > 1e-6 || d < 0) {
            spinAxis = s > 1e-6 ? st6mMul(c, 1 / s) : st6mPerp(drag.v);
            const ang = Math.atan2(s, d);
            quat = st6mQNorm(st6mQMul(st6mQTurn(spinAxis, ang), quat));
            spinSpeed = st6mClamp(ang / dt, 0, 7.5);
          }
          drag.v = v;
        } else {
          // 移动端非沉浸态：横向自由旋绕 Y 轴，纵向让位于页面顺滑滚动
          const dx = e.clientX - drag.lastX;
          const ang = dx * 0.0085;
          spinAxis = [0, 1, 0];
          quat = st6mQNorm(st6mQMul(st6mQTurn(spinAxis, ang), quat));
          spinSpeed = st6mClamp(Math.abs(ang) / dt, 0, 5.5) * (ang >= 0 ? 1 : -1);
          if (spinSpeed < 0) {
            spinAxis = [0, -1, 0];
            spinSpeed = -spinSpeed;
          }
        }
        drag.lastX = e.clientX;
        drag.lastTime = simTime;
        lastInteractTime = simTime;
        if (reducedMotion) startLoop();
      }
      return;
    }

    if (e.pointerType === 'touch') return;
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const hit = hitTest(px, py, false);
    const nextHover = hit && hit.kind === 1 ? hit.uin : '';
    canvas.style.cursor = hit ? 'pointer' : 'grab';
    if (nextHover !== hoveredUin || (hit && hit.kind === 1)) {
      hoveredUin = nextHover;
      if (callbacks.onHover) {
        callbacks.onHover(hit && hit.kind === 1
          ? { node: hit.raw, x: hit.p2.sx, y: hit.p2.sy, width, height }
          : null);
      }
    }
  }

  function onPointerUp(e) {
    if (!drag.active) return;
    const wasMoved = drag.moved;
    const pType = drag.pointerType;
    const rect = drag.rect || canvas.getBoundingClientRect();
    drag.active = false;
    drag.moved = false;
    drag.pointerId = null;
    if (typeof canvas.releasePointerCapture === 'function' && e.pointerId !== undefined) {
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    canvas.style.cursor = hoveredUin ? 'pointer' : 'grab';
    if (wasMoved) {
      spinSpeed *= Math.exp(-8 * Math.max(0, simTime - drag.lastTime));
      lastInteractTime = simTime;
      return;
    }

    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    const hit = hitTest(px, py, pType === 'touch');
    if (hit) {
      if (hit.kind === 0) {
        fireCascade('02');
      } else if (hit.kind === 1) {
        selectedUin = hit.uin;
        fireCascade(hit.uin);
        if (callbacks.onSelect) callbacks.onSelect(hit.raw);
      }
      if (reducedMotion) startLoop();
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
    const factor = e.deltaY < 0 ? 0.12 : -0.12;
    targetZoom = st6mClamp(targetZoom + factor, 0.72, 1.82);
    if (reducedMotion) startLoop();
  }

  function onDblClick(e) {
    const rect = canvas.getBoundingClientRect();
    if (!hitTest(e.clientX - rect.left, e.clientY - rect.top, false)) {
      resetView();
    }
  }

  function resetView() {
    if (destroyed) return;
    resetAnim = 1;
    targetZoom = 1.0;
    spinSpeed = 0;
    if (reducedMotion) {
      quat = DEFAULT_Q.slice();
      startLoop();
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

  const onMotionChange = () => {
    const next = st6mIsReducedMotion();
    if (next !== reducedMotion) {
      reducedMotion = next;
      startLoop();
    }
  };
  let motionObs = null;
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

  resize();
  startLoop();

  return {
    update(next = {}) {
      if (destroyed) return;
      if (Array.isArray(next.nodes)) {
        const prevDim = new Map();
        for (const n of graph.nodes) {
          if (n.uin) prevDim.set(n.uin, n.dimFactor);
        }
        graph = st6mBuildGraph(next.nodes, prevDim);
        pulses = [];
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
      fireCascade(selectedUin || '02');
    },
    setFilter(channel) {
      if (destroyed) return;
      filterChannel = String(channel || 'all');
      if (reducedMotion) startLoop();
    },
    zoomBy(delta) {
      if (destroyed) return;
      targetZoom = st6mClamp(targetZoom + (Number(delta) || 0), 0.72, 1.82);
      if (reducedMotion) startLoop();
    },
    resetView,
    setAutoOrbit(flag) {
      autoOrbit = Boolean(flag);
      if (callbacks.onOrbitStateChange) callbacks.onOrbitStateChange(autoOrbit);
    },
    toggleAutoOrbit() {
      autoOrbit = !autoOrbit;
      if (callbacks.onOrbitStateChange) callbacks.onOrbitStateChange(autoOrbit);
      return autoOrbit;
    },
    triggerPulseBurst() {
      fireCascade('02');
    },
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

