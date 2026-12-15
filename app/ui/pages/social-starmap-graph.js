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

  // kind: 0 = AI 核心核团, 1 = 好友主神经元, 2 = 皮层中继中间神经元
  const coreNode = {
    idx: 0,
    id: 'AI',
    uin: 'AI',
    kind: 0,
    name: 'AI',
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

  // AI 与 3 个皮层内枢纽形成中央神经核团互连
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


function st6mFace(q, position) {
  const m = st6mQMatrix(q);
  const v = st6mUnit([0, 3, 6].map((i) => st6mDot(m.slice(i, i + 3), position)));
  const axis = st6mCross(v, [0, 0, 1]);
  const turn = st6mQTurn(st6mLen(axis) < 1e-8 ? [0, 1, 0] : st6mUnit(axis), Math.acos(st6mClamp(v[2], -1, 1)));
  return st6mQNorm(st6mQMul(turn, q));
}

function st6mSlerp(from, to, t) {
  const dot = from.reduce((v, x, i) => v + x * to[i], 0);
  const angle = Math.acos(Math.min(1, Math.abs(dot)));
  const weight = (u) => angle < 1e-5 ? u : Math.sin(u * angle) / Math.sin(angle);
  const a = weight(1 - t);
  const b = weight(t) * (dot < 0 ? -1 : 1);
  return st6mQNorm(from.map((x, i) => a * x + b * to[i]));
}

export { ST6M_TAU, ST6M_BINS, ST6M_RGB, st6mClamp, st6mRgba, st6mMakeRng, st6mMul, st6mDot, st6mCross, st6mLen, st6mUnit, st6mMix, st6mPerp, st6mFibonacci, st6mQMul, st6mQNorm, st6mQTurn, st6mQMatrix, st6mProject, st6mBin, st6mIsReducedMotion, st6mBuildGraph, st6mFace, st6mSlerp };
