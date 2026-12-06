// Navigation adapted from feiyu-room-template MIT; see /feiyu/LICENSE-template.txt
export const HOME_LAYOUT = Object.freeze({
  size: { w: 13.2, d: 9.0, h: 2.8, wall: 0.16 },
  rooms: [
    { id: 'kitchen', name: '厨房', bounds: [0, 0, 4.2, 3.6] },
    { id: 'dining', name: '餐厅', bounds: [0, 3.6, 4.2, 7.6] },
    { id: 'living', name: '客厅', bounds: [4.2, 0, 8.4, 7.6] },
    { id: 'her_room', name: '她的房间', bounds: [8.4, 0, 13.2, 4.4] },
    { id: 'corridor', name: '走廊', bounds: [8.4, 4.4, 13.2, 5.6] },
    { id: 'bathroom', name: '卫生间', bounds: [10.8, 5.6, 13.2, 8.2] },
    { id: 'laundry', name: '家政间', bounds: [8.4, 5.6, 10.8, 7.6] },
    { id: 'balcony', name: '阳台', bounds: [0, 7.6, 8.2, 9.0] },
    { id: 'foyer', name: '玄关', bounds: [0, 5.2, 1.4, 7.2] },
    { id: 'garden', name: '菜园', bounds: [-1.05, -7.55, 13.15, -0.25] },
    { id: 'yard', name: '屋外小径', bounds: [-1.05, -0.25, -0.2, 7] }
  ],
  // spot：pos 是脚底落点；pose 决定立绘高度/动作；facing 是朝向（度，0=北，90=东）。
  spots: {
    kitchen: {
      fridge: { pos: [1.5, 2.7], pose: 'stand', facing: -90, label: '冰箱前', access: 'k_fridge' },
      sink: { pos: [1.3, 1.45], pose: 'stand', facing: 0, label: '水槽前', access: 'k_sink' },
      stove: { pos: [2.85, 1.45], pose: 'stand', facing: 0, label: '灶台前', access: 'kitchen' },
      dining: { pos: [2.1, 5.9], pose: 'sit', facing: 0, label: '餐桌边', access: 'dining_s', elev: 0.44 }
    },
    living: {
      sofa: { pos: [6.3, 5.12], pose: 'sit', facing: 0, label: '沙发上', access: 'living_sofa', elev: 0.4 },
      water: { pos: [4.95, 4.6], pose: 'stand', facing: -90, label: '饮水机旁', access: 'living_water' },
      shelf: { pos: [7.85, 1.75], pose: 'stand', facing: 90, label: '书架前', access: 'living_n' },
      rug: { pos: [5.4, 2.7], pose: 'sit', facing: 180, label: '地毯上', access: 'living_n', elev: 0.02 },
      tv: { pos: [6.3, 3.2], pose: 'sit', facing: 0, label: '电视前', access: 'living_n', elev: 0.02 }
    },
    her_room: {
      bed: { pos: [11.4, 1.32], pose: 'lie', facing: 180, label: '床上', access: 'beside', elev: 0.52 },
      bedside: { pos: [10.1, 1.55], pose: 'stand', facing: 90, label: '床边', access: 'beside' },
      desk: { pos: [9.5, 3.15], pose: 'sit', facing: -90, label: '书桌前', access: 'desk', elev: 0.44 },
      wardrobe: { pos: [12.1, 3.45], pose: 'stand', facing: 0, label: '衣柜前', access: 'wardrobe' },
      window: { pos: [12.55, 2.75], pose: 'stand', facing: 90, label: '窗边', access: 'window_n' }
    },
    corridor: {
      gallery: { pos: [9.8, 4.68], pose: 'stand', facing: 0, label: '画廊墙前', access: 'corridor_door' }
    },
    bathroom: {
      sink: { pos: [12.0, 6.45], pose: 'stand', facing: 90, label: '洗手台前', access: 'bath_vanity' },
      toilet: { pos: [11.9, 6.2], pose: 'sit', facing: -90, label: '马桶边', access: 'bath_toilet', elev: 0.4 },
      shower: { pos: [11.5, 7.1], pose: 'stand', facing: 180, label: '淋浴间', access: 'bath_shower' }
    },
    laundry: {
      washer: { pos: [9.7, 6.5], pose: 'stand', facing: 90, label: '洗衣机前', access: 'laundry' }
    },
    balcony: {
      rail: { pos: [3.0, 8.45], pose: 'stand', facing: 180, label: '栏杆边', access: 'bal_w' },
      chair: { pos: [7.6, 8.4], pose: 'sit', facing: 180, label: '躺椅上', access: 'bal_e', elev: 0.36 },
      plant: { pos: [1.2, 8.2], pose: 'stand', facing: 90, label: '花盆边', access: 'bal_w' }
    },
    garden: {
      gate: { pos: [.72, -3.6], pose: 'stand', facing: 90, label: '菜园门口', access: 'g_gate' },
      shop: { pos: [2, -6.35], pose: 'stand', facing: 0, label: '种子工作台', access: 'g_shop' },
      market: { pos: [4.7, -6.35], pose: 'stand', facing: 0, label: '收成篮旁', access: 'g_market' },
      compost: { pos: [11.42, -6.35], pose: 'stand', facing: 90, label: '堆肥箱旁', access: 'g_compost' },
      ...Object.fromEntries(Array.from({length: 8}, (_, i) => [`plot${i}`, {pos: [[2,4.7,7.4,10.1][i % 4], i < 4 ? -.9 : -3.6], pose: 'stand', facing: 0, label: `第 ${i + 1} 畦旁`, access: `g_plot${i}`}]))
    },
    yard: { path: { pos: [-.65, 3], pose: 'stand', facing: 0, label: '屋外小径', access: 'yard_mid' } },
    foyer: {
      door: { pos: [0.95, 6.25], pose: 'stand', facing: -90, label: '门口', access: 'foyer' },
      shoe: { pos: [0.85, 5.4], pose: 'stand', facing: -90, label: '鞋柜旁', access: 'shoe' }
    }
  }
});

const NODES = Object.freeze({
  yard_door: [-.65, 6.25],
  yard_mid: [-.65, 3],
  yard_gate: [-.65, -3.6],
  g_gate: [.72, -3.6],
  g_front: [.72, -.9],
  g_back: [.72, -6.35],
  g_shop: [2, -6.35],
  g_market: [4.7, -6.35],
  g_compost: [11.42, -6.35],
  ...Object.fromEntries(Array.from({length:8}, (_,i)=>[`g_plot${i}`, [[2,4.7,7.4,10.1][i % 4],i<4?-.9:-3.6]])),
  foyer: [0.95, 6.25],
  shoe: [0.85, 5.4],
  dining_s: [2.1, 6.3],
  dining_w: [0.9, 6.0],
  dining_wm: [0.9, 4.2],
  kitchen: [2.1, 2.6],
  k_sink: [1.3, 1.45],
  k_fridge: [1.5, 2.7],
  living_w: [4.9, 5.9],
  living_wm: [4.9, 4.1],
  living_water: [5.0, 4.6],
  living_n: [6.3, 1.5],
  living_e: [7.9, 3.9],
  living_gate: [7.9, 4.9],
  living_sofa: [7.5, 5.15],
  living_sw: [4.9, 6.7],
  living_se: [7.9, 6.9],
  gate: [8.55, 5.0],
  corridor: [9.2, 5.0],
  corridor_e: [12.3, 5.0],
  corridor_door: [9.15, 4.75],
  bedroom_in: [9.15, 4.05],
  bedroom_c: [10.4, 2.7],
  beside: [10.1, 1.55],
  desk: [9.5, 3.15],
  wardrobe: [12.1, 3.4],
  window_n: [12.55, 2.75],
  bath_out: [12.35, 5.4],
  bath_in: [12.35, 5.95],
  bath_c: [11.8, 6.55],
  bath_vanity: [12.0, 6.45],
  bath_toilet: [11.9, 6.2],
  bath_shower: [11.5, 7.1],
  laundry: [9.7, 6.5],
  bal_door_in: [6.3, 7.25],
  bal_door_out: [6.3, 7.9],
  bal_c: [6.0, 8.4],
  bal_w: [3.0, 8.4],
  bal_e: [7.6, 8.4]
});

// 每条边都是「同一房间内直线可达」或「穿过门洞」。不写穿墙的捷径。
const EDGES = Object.freeze([
  ['foyer','yard_door'], ['yard_door','yard_mid'], ['yard_mid','yard_gate'], ['yard_gate','g_gate'],
  ['g_gate','g_front'], ['g_gate','g_back'], ['g_back','g_shop'], ['g_shop','g_market'], ['g_market','g_compost'],
  ['g_front','g_plot0'], ['g_plot0','g_plot1'], ['g_plot1','g_plot2'], ['g_plot2','g_plot3'],
  ['g_gate','g_plot4'], ['g_plot4','g_plot5'], ['g_plot5','g_plot6'], ['g_plot6','g_plot7'],
  ['foyer', 'shoe'], ['foyer', 'dining_s'], ['dining_s', 'dining_w'], ['dining_w', 'dining_wm'],
  ['dining_wm', 'kitchen'], ['kitchen', 'k_sink'], ['kitchen', 'k_fridge'],
  ['kitchen', 'living_w'], ['dining_s', 'living_w'],
  ['living_w', 'living_wm'], ['living_w', 'living_sw'], ['living_wm', 'living_n'],
  ['living_n', 'living_e'], ['living_n', 'living_sofa'],
  ['living_e', 'living_gate'], ['living_gate', 'living_se'], ['living_se', 'living_sw'],
  ['living_sofa', 'living_gate'], ['living_wm', 'living_water'],
  ['living_gate', 'gate'], ['gate', 'corridor'],
  ['living_sw', 'bal_door_in'], ['living_se', 'bal_door_in'],
  ['bal_door_in', 'bal_door_out'], ['bal_door_out', 'bal_c'], ['bal_c', 'bal_w'], ['bal_c', 'bal_e'],
  ['corridor', 'corridor_door'], ['corridor_door', 'bedroom_in'], ['bedroom_in', 'bedroom_c'],
  ['bedroom_c', 'beside'], ['bedroom_c', 'desk'], ['bedroom_c', 'wardrobe'], ['bedroom_c', 'window_n'],
  ['corridor', 'corridor_e'], ['corridor_e', 'bath_out'], ['bath_out', 'bath_in'], ['bath_in', 'bath_c'],
  ['bath_c', 'bath_vanity'], ['bath_c', 'bath_toilet'], ['bath_c', 'bath_shower'],
  ['corridor', 'laundry']
]);

const ADJ = new Map();
for (const [a, b] of EDGES) {
  if (!NODES[a] || !NODES[b]) continue;
  const d = Math.hypot(NODES[a][0] - NODES[b][0], NODES[a][1] - NODES[b][1]);
  if (!ADJ.has(a)) ADJ.set(a, []);
  if (!ADJ.has(b)) ADJ.set(b, []);
  ADJ.get(a).push([b, d]);
  ADJ.get(b).push([a, d]);
}

export function roomAtPoint(pos) {
  const x = Number(Array.isArray(pos) ? pos[0] : pos?.x);
  const z = Number(Array.isArray(pos) ? pos[1] : pos?.z);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  let best = null;
  let bestArea = Infinity;
  for (const room of HOME_LAYOUT.rooms) {
    const [x0, z0, x1, z1] = room.bounds;
    if (x < x0 || x > x1 || z < z0 || z > z1) continue;
    const area = (x1 - x0) * (z1 - z0);
    if (area < bestArea) { best = room; bestArea = area; }
  }
  return best;
}


function nearestNodeInRoom(pos, roomId) {
  const room = HOME_LAYOUT.rooms.find((r) => r.id === roomId);
  if (!room) return nearestNode(pos);
  const [x0, z0, x1, z1] = room.bounds;
  let best = null;
  let bestD = Infinity;
  for (const [id, p] of Object.entries(NODES)) {
    if (p[0] < x0 || p[0] > x1 || p[1] < z0 || p[1] > z1) continue;
    const d = Math.hypot(p[0] - pos[0], p[1] - pos[1]);
    if (d < bestD) { bestD = d; best = id; }
  }
  return best ? { id: best, pos: NODES[best], distance: bestD } : nearestNode(pos);
}
const SPOT_INDEX=Object.fromEntries(Object.entries(HOME_LAYOUT.spots).flatMap(([room,spots])=>Object.entries(spots).map(([id,v])=>[`${room}.${id}`,v])));
function spotOf(room,spot){return SPOT_INDEX[`${room}.${spot}`]}
export function nearestNode(pos) {
  let best = null;
  let bestD = Infinity;
  for (const [id, p] of Object.entries(NODES)) {
    const d = Math.hypot(p[0] - pos[0], p[1] - pos[1]);
    if (d < bestD) { bestD = d; best = id; }
  }
  return { id: best, pos: NODES[best], distance: bestD };
}

/** Dijkstra：图很小（40 个点），用不着 A*，也保证结果是预置路点。 */
export function graphPath(fromId, toId) {
  if (!NODES[fromId] || !NODES[toId]) return null;
  if (fromId === toId) return [NODES[fromId]];
  const dist = new Map([[fromId, 0]]);
  const prev = new Map();
  const open = [[0, fromId]];
  const seen = new Set();
  while (open.length) {
    open.sort((a, b) => a[0] - b[0]);
    const [d, id] = open.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === toId) break;
    for (const [next, w] of ADJ.get(id) || []) {
      const nd = d + w;
      if (nd < (dist.get(next) ?? Infinity)) {
        dist.set(next, nd);
        prev.set(next, id);
        open.push([nd, next]);
      }
    }
  }
  if (!dist.has(toId)) return null;
  const out = [];
  let cur = toId;
  while (cur) { out.push(NODES[cur]); cur = prev.get(cur); }
  return out.reverse();
}

// 大件家具的近似禁行区：只用于同房间直达边的碰撞检查，不改变站位。
// 这是“地图建模”的保守近似；小摆件不参与，避免把路网打得太碎。
const NAV_KEEPOUT = Object.freeze([
  { room: 'living', rect: [5.15, 0.05, 7.45, 0.90] },   // 电视柜
  { room: 'living', rect: [5.15, 4.55, 7.45, 5.90] },   // 沙发
  { room: 'living', rect: [5.40, 2.85, 7.20, 3.95] },   // 茶几
  { room: 'living', rect: [7.45, 0.75, 8.30, 2.95] },   // 书架
  { room: 'kitchen', rect: [0.15, 0.10, 1.15, 3.35] },  // 西侧橱柜
  { room: 'kitchen', rect: [3.35, 0.10, 4.10, 3.35] },  // 东侧橱柜
  { room: 'dining', rect: [1.20, 4.30, 3.00, 5.50] },   // 餐桌+椅
  { room: 'her_room', rect: [10.15, 0.20, 12.55, 2.40] }, // 床
  { room: 'her_room', rect: [8.85, 2.60, 10.15, 3.75] },  // 书桌
  { room: 'her_room', rect: [11.30, 3.00, 12.90, 3.95] }, // 衣柜
  { room: 'bathroom', rect: [11.15, 5.95, 12.85, 7.05] }, // 洗手台
  { room: 'bathroom', rect: [10.80, 6.70, 12.45, 7.85] }, // 淋浴
  { room: 'laundry', rect: [9.05, 6.00, 10.35, 7.15] },   // 洗衣机
  { room: 'balcony', rect: [1.00, 7.90, 4.60, 9.00] }     // 栏杆/花盆
]);

function pointInRect(p, rect) {
  return p[0] >= rect[0] && p[0] <= rect[2] && p[1] >= rect[1] && p[1] <= rect[3];
}
function segmentHitsRect(a, b, rect, pad = 0.08) {
  const x0 = rect[0] - pad, z0 = rect[1] - pad, x1 = rect[2] + pad, z1 = rect[3] + pad;
  // Liang–Barsky：线段与轴对齐矩形的相交测试。
  let t0 = 0, t1 = 1;
  const dx = b[0] - a[0], dz = b[1] - a[1];
  for (const [p, q] of [[-dx, a[0] - x0], [dx, x1 - a[0]], [-dz, a[1] - z0], [dz, z1 - a[1]]]) {
    if (Math.abs(p) < 1e-9) { if (q < 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return t0 <= t1;
}
function segmentClear(a, b, roomId) {
  if (!roomId) return false;
  for (const item of NAV_KEEPOUT) {
    if (item.room !== roomId) continue;
    // 起点/终点本来就在家具上（沙发、床等）时，允许它离场，不把自己锁死。
    if (pointInRect(a, item.rect) || pointInRect(b, item.rect)) continue;
    if (segmentHitsRect(a, b, item.rect)) return false;
  }
  return true;
}
function dijkstraPath(nodeMap, edgeMap, startId, endId) {
  if (!nodeMap[startId] || !nodeMap[endId]) return null;
  if (startId === endId) return [startId];
  const dist = new Map([[startId, 0]]);
  const prev = new Map();
  const open = [[0, startId]];
  const seen = new Set();
  while (open.length) {
    open.sort((a, b) => a[0] - b[0]);
    const [d, id] = open.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === endId) break;
    for (const [next, w] of edgeMap.get(id) || []) {
      const nd = d + w;
      if (nd < (dist.get(next) ?? Infinity)) {
        dist.set(next, nd); prev.set(next, id); open.push([nd, next]);
      }
    }
  }
  if (!dist.has(endId)) return null;
  const out = [];
  let cur = endId;
  while (cur) { out.push(cur); cur = prev.get(cur); }
  return out.reverse();
}

/** 动态地图路由：同房间可见节点直达，跨房间仍走门洞图。 */
export function buildMapRoute(from, target, now, speed = 0.55) {
  if (!Array.isArray(from) || from.length < 2) return null;
  const toPos = Array.isArray(target.pos) ? target.pos : spotOf(target.room, target.spot)?.pos;
  if (!Array.isArray(toPos)) return null;
  const fromRoom = roomAtPoint(from);
  const toRoom = roomAtPoint(toPos);
  if (!fromRoom || !toRoom) return null;
  const nodeMap = {};
  const edgeMap = new Map();
  const addNode = (id, pos) => { nodeMap[id] = pos; if (!edgeMap.has(id)) edgeMap.set(id, []); };
  const addEdge = (a, b) => {
    if (!nodeMap[a] || !nodeMap[b] || a === b) return;
    const d = Math.hypot(nodeMap[a][0] - nodeMap[b][0], nodeMap[a][1] - nodeMap[b][1]);
    edgeMap.get(a).push([b, d]); edgeMap.get(b).push([a, d]);
  };
  for (const [id, p] of Object.entries(NODES)) addNode(id, p);
  const fromId = '__from__', toId = '__to__';
  addNode(fromId, from); addNode(toId, toPos);
  // 原有门洞图
  for (const [id, list] of ADJ) for (const [next, w] of list) {
    if (nodeMap[id] && nodeMap[next]) {
      edgeMap.get(id).push([next, w]);
      if (!edgeMap.get(next).some(([n]) => n === id)) edgeMap.get(next).push([id, w]);
    }
  }
  const outdoor = (room) => room.id === 'garden' || room.id === 'yard';
  // 室外保持原来的菜畦/小径图：菜畦和围栏不是规则矩形，不能用室内可见性捷径。
  if (outdoor(fromRoom)) addEdge(fromId, nearestNodeInRoom(from, fromRoom.id).id);
  if (outdoor(toRoom)) addEdge(toId, nearestNodeInRoom(toPos, toRoom.id).id);
  if (!outdoor(fromRoom) && !outdoor(toRoom)) {
    // 同房间可见性捷径：只在同一个矩形房间内，避开大件家具。
    const roomNodes = Object.entries(NODES).filter(([, p]) => roomAtPoint(p)?.id === fromRoom.id);
    const targetNodes = Object.entries(NODES).filter(([, p]) => roomAtPoint(p)?.id === toRoom.id);
    for (const [a] of roomNodes) {
      if (segmentClear(from, nodeMap[a], fromRoom.id)) addEdge(fromId, a);
      for (const [b] of roomNodes) {
        if (a < b && segmentClear(nodeMap[a], nodeMap[b], fromRoom.id)) addEdge(a, b);
      }
    }
    for (const [b] of targetNodes) {
      if (segmentClear(nodeMap[b], toPos, toRoom.id)) addEdge(b, toId);
      for (const [a] of targetNodes) {
        if (a < b && segmentClear(nodeMap[a], nodeMap[b], toRoom.id)) addEdge(a, b);
      }
    }
    // 同一房间直接可见时，允许不经过任何命名路点。
    if (fromRoom.id === toRoom.id && segmentClear(from, toPos, fromRoom.id)) addEdge(fromId, toId);
  } else {
    // 一端在室外：室内/室外端点各接最近路点，跨房间仍然只走已有门洞图。
    if (!outdoor(fromRoom)) {
      const roomNodes = Object.entries(NODES).filter(([, p]) => roomAtPoint(p)?.id === fromRoom.id);
      for (const [a] of roomNodes) if (segmentClear(from, nodeMap[a], fromRoom.id)) addEdge(fromId, a);
    }
    if (!outdoor(toRoom)) {
      const targetNodes = Object.entries(NODES).filter(([, p]) => roomAtPoint(p)?.id === toRoom.id);
      for (const [b] of targetNodes) if (segmentClear(nodeMap[b], toPos, toRoom.id)) addEdge(b, toId);
    }
  }
  const ids = dijkstraPath(nodeMap, edgeMap, fromId, toId);
  if (!ids) return null;
  const points = ids.map((id) => nodeMap[id].slice());
  const total = polylineLength(points);
  return { points, departAt: now, arriveAt: now + Math.max(1, total / speed * 1000), speed, target };
}

/** 从当前点走到目标 spot：按地图可见性选最近路线。 */
export function buildRoute(from, fromSpotDef, target, now, speed = 0.55) {
  if (!Array.isArray(from) || from.length < 2) return null;
  const toSpotDef = spotOf(target.room, target.spot);
  const toPos = Array.isArray(target.pos) ? target.pos : toSpotDef?.pos;
  if (!toPos) return null;
  const mapped = buildMapRoute(from, { ...target, pos: toPos }, now, speed);
  if (mapped) return mapped;
  // 极端情况下（房间数据不完整）保底走原来的门洞图。
  const startId = fromSpotDef?.access || nearestNode(from).id;
  const endId = target.access || toSpotDef?.access || nearestNode(toPos).id;
  const nodes = graphPath(startId, endId);
  if (!nodes) return null;
  const points = [from, ...nodes];
  const end = toPos.slice();
  if (Math.hypot(points.at(-1)[0] - end[0], points.at(-1)[1] - end[1]) > 0.04) points.push(end);
  const total = polylineLength(points);
  return { points, departAt: now, arriveAt: now + Math.max(1, total / speed * 1000), speed, target };
}

export function polylineLength(points) {
  let d = 0;
  for (let i = 1; i < points.length; i += 1) d += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return d;
}
