export const obstacles = [
  { x: -1.95, z: -1.62, w: 1.82, d: 2.15 }, // KayKit double bed (north-west)
  { x: -0.78, z: -2.62, w: 0.62, d: 0.62 }, // Nightstand
  { x:  1.55, z: -2.42, w: 1.88, d: 0.95 }, // Desk (north-east)
  { x:  2.62, z:  0.35, w: 0.58, d: 1.45 }, // Bookcase & cabinet (east wall)
  { x: -1.65, z:  2.22, w: 1.75, d: 0.92 }, // Cozy sofa (south-west, facing north)
  { x: -1.65, z:  1.18, w: 1.08, d: 0.68 }, // Low coffee table in front of sofa
  { x: -0.22, z:  1.92, w: 0.92, d: 0.88 }  // Cozy armchair
];
const step = 0.25, N = 25, min = -3;
export function blocked(x, z) {
  return x < -2.75 || x > 2.75 || z < -2.75 || z > 2.75 ||
    obstacles.some((o) => Math.abs(x - o.x) < o.w / 2 + 0.18 && Math.abs(z - o.z) < o.d / 2 + 0.18);
}
export function route(from, to) {
  if (blocked(to.x, to.z)) return [];
  const cell = (v) => Math.max(0, Math.min(N - 1, Math.round((v - min) / step)));
  const start = [cell(from.x), cell(from.z)], end = [cell(to.x), cell(to.z)], key = (x, z) => x + z * N;
  const queue = [start], prev = new Map([[key(...start), null]]);
  for (let i = 0; i < queue.length; i++) {
    const [x, z] = queue[i];
    if (x === end[0] && z === end[1]) {
      let k = key(x, z), out = [];
      while (prev.get(k) !== null) {
        out.push({ x: min + (k % N) * step, z: min + Math.floor(k / N) * step });
        k = prev.get(k);
      }
      return out.reverse();
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const a = x + dx, b = z + dz, k = key(a, b);
      if (a < 0 || a >= N || b < 0 || b >= N || prev.has(k) || blocked(min + a * step, min + b * step)) continue;
      prev.set(k, key(x, z));
      queue.push([a, b]);
    }
  }
  return [];
}
