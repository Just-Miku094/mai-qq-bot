import { showWeather } from '../weather-label.js';
import * as T from '../three.module.js';
import { RoomEnvironment } from '../addons/RoomEnvironment.js';
import { placeGLTF } from '../addons/model-loader.js';
import { createZeroTwoAvatar } from '../addons/zero-two-avatar.js';
import { createWorld } from './world.js';
import { buildMapRoute } from './house-nav.js';

const host = document.querySelector('#viewport');
const label = document.querySelector('#activity');
const hint = document.querySelector('#hint');
const loadingEl = document.querySelector('#loading');

let renderer;
try {
  renderer = new T.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
} catch {
  loadingEl.textContent = 'WebGL 不可用，请使用插画版';
  throw Error('WebGL unavailable');
}

let low = false;
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.65));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = T.PCFSoftShadowMap;
renderer.outputColorSpace = T.SRGBColorSpace;
renderer.toneMapping = T.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.06;
host.append(renderer.domElement);

const world = createWorld(renderer, { quality: 'high' });
world.setCeilingVisible(false);
let labelsShown = false;
world.setLabelsVisible(false);

// Boost IBL reflection & soft bounced interior light via RoomEnvironment
const pmrem = new T.PMREMGenerator(renderer);
world.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
world.scene.environmentIntensity = 0.45;

// Animated shoreline seafoam wave along the south beach
const foamWave = new T.Mesh(
  new T.PlaneGeometry(46, 0.55),
  new T.MeshBasicMaterial({ color: '#effbff', transparent: true, opacity: 0.68 })
);
foamWave.rotation.x = -Math.PI / 2;
foamWave.position.set(6.6, -0.075, 15.2);
world.root.add(foamWave);

// Drifting pink Sakura petals across courtyard & balcony
const PETAL_N = 56;
const petalGeo = new T.BufferGeometry();
const petalArr = new Float32Array(PETAL_N * 3);
for (let i = 0; i < PETAL_N; i++) {
  petalArr[i * 3] = -2.5 + Math.random() * 18.5;
  petalArr[i * 3 + 1] = 0.2 + Math.random() * 3.6;
  petalArr[i * 3 + 2] = -6.5 + Math.random() * 17.5;
}
petalGeo.setAttribute('position', new T.BufferAttribute(petalArr, 3));
const sakuraPetals = new T.Points(
  petalGeo,
  new T.PointsMaterial({ color: '#ffc8dc', size: 0.09, transparent: true, opacity: 0.82 })
);
world.root.add(sakuraPetals);

// Populate real CC0 KayKit & Kenney 3D Props, Sweets & Coastal Sakura Courtyard!
async function populateVillaModels() {
  const p = world.root;
  const jobs = [
    // 1. Dining Room Table: Honey Pancakes, Honey Jar, Croissant, Tea & Strawberries! (y = 0.775)
    placeGLTF(p, '/models/kenney/pancakes.glb', { x: 2.10, y: 0.785, z: 5.18, width: 0.22 }),
    placeGLTF(p, '/models/kenney/honey.glb', { x: 2.34, y: 0.775, z: 5.02, height: 0.14, ry: -0.4 }),
    placeGLTF(p, '/models/kenney/cup-tea.glb', { x: 1.84, y: 0.775, z: 5.12, height: 0.10, ry: 0.5 }),
    placeGLTF(p, '/models/kenney/croissant.glb', { x: 2.10, y: 0.785, z: 4.60, width: 0.18, ry: 0.3 }),
    placeGLTF(p, '/models/kenney/strawberry.glb', { x: 2.15, y: 0.84, z: 5.18, height: 0.06 }),

    // 2. Kitchen Counter: Cake & Coffee Machine
    placeGLTF(p, '/models/kenney/cake.glb', { x: 2.35, y: 0.92, z: 0.52, width: 0.26, ry: 0.2 }),
    placeGLTF(p, '/models/kenney/mug.glb', { x: 1.65, y: 0.92, z: 0.55, height: 0.10, ry: 0.8 }),

    // 3. Living Room: Lollipop, Cupcake & Books on Coffee Table (y = 0.432), Throw Pillows, Speakers & Plants
    placeGLTF(p, '/models/kenney/lollypop.glb', { x: 6.32, y: 0.435, z: 3.92, height: 0.14, rx: Math.PI / 2, rz: 0.5 }),
    placeGLTF(p, '/models/kenney/cupcake.glb', { x: 6.46, y: 0.432, z: 3.75, height: 0.11 }),
    placeGLTF(p, '/models/kaykit/pillow_A.gltf', { x: 5.65, y: 0.52, z: 5.22, width: 0.38, rx: 0.35, ry: 0.25 }),
    placeGLTF(p, '/models/kaykit/pillow_B.gltf', { x: 6.95, y: 0.52, z: 5.22, width: 0.38, rx: 0.35, ry: -0.25 }),
    placeGLTF(p, '/models/kenney/speakerSmall.glb', { x: 5.38, y: 0.455, z: 0.36, height: 0.28, ry: 0.15 }),
    placeGLTF(p, '/models/kenney/speakerSmall.glb', { x: 7.22, y: 0.455, z: 0.36, height: 0.28, ry: -0.15 }),
    placeGLTF(p, '/models/kaykit/cactus_medium_A.gltf', { x: 4.58, y: 0, z: 2.15, height: 0.58 }),
    placeGLTF(p, '/models/kenney/pottedPlant.glb', { x: 7.95, y: 0, z: 3.25, height: 0.72 }),

    // 4. Zero Two's Bedroom: Plush Teddy Bear on Bed, Picture Book & Standing Frame on Desk, Windowsill Succulents
    placeGLTF(p, '/models/kenney/bear.glb', { x: 12.12, y: 0.68, z: 0.92, height: 0.36, ry: -0.55 }),
    placeGLTF(p, '/models/kaykit/pillow_A.gltf', { x: 11.50, y: 0.67, z: 0.85, width: 0.42, ry: 0.08 }),
    placeGLTF(p, '/models/kaykit/pictureframe_standing_A.gltf', { x: 8.68, y: 0.768, z: 2.86, height: 0.19, ry: 1.1 }),
    placeGLTF(p, '/models/kaykit/book_single.gltf', { x: 9.05, y: 0.772, z: 2.92, width: 0.22, rx: -Math.PI / 2, rz: 0.18 }),
    placeGLTF(p, '/models/kaykit/cactus_small_B.gltf', { x: 12.88, y: 0, z: 1.95, height: 0.44 }),
    placeGLTF(p, '/models/kenney/pottedPlant.glb', { x: 10.65, y: 0, z: 3.92, height: 0.68 }),

    // 5. Sea-View Balcony: Potted Flowers & Tea Cup
    placeGLTF(p, '/models/kenney/plantSmall1.glb', { x: 2.1, y: 0.01, z: 8.55, height: 0.34 }),
    placeGLTF(p, '/models/kenney/plantSmall2.glb', { x: 4.8, y: 0.01, z: 8.55, height: 0.34 }),
    placeGLTF(p, '/models/kenney/plantSmall3.glb', { x: 6.85, y: 0.42, z: 8.42, height: 0.22 }),

    // 6. Outdoor Sakura Courtyard, Coastal Palms, Stone Walkway & Garden Plots! (ground y = -0.055)
    placeGLTF(p, '/models/kenney/tree_detailed.glb', { x: -2.2, y: -0.055, z: 2.2, height: 3.25, sakuraTint: true, ry: 0.4 }),
    placeGLTF(p, '/models/kenney/tree_detailed.glb', { x: 14.8, y: -0.055, z: 2.4, height: 3.45, sakuraTint: true, ry: -0.8 }),
    placeGLTF(p, '/models/kenney/tree_detailed.glb', { x: 5.8, y: -0.055, z: -3.2, height: 2.95, sakuraTint: true, ry: 1.3 }),
    placeGLTF(p, '/models/kenney/tree_palmDetailedShort.glb', { x: -2.4, y: -0.08, z: 9.4, height: 2.85, ry: 0.5 }),
    placeGLTF(p, '/models/kenney/tree_palmDetailedShort.glb', { x: 14.9, y: -0.08, z: 9.2, height: 2.95, ry: -0.6 }),
    placeGLTF(p, '/models/kenney/plant_bushDetailed.glb', { x: -1.1, y: -0.055, z: 7.4, height: 0.52 }),
    placeGLTF(p, '/models/kenney/plant_bushDetailed.glb', { x: 13.9, y: -0.055, z: 6.2, height: 0.55 }),
    placeGLTF(p, '/models/kenney/path_stone.glb', { x: -0.65, y: -0.05, z: 5.8, width: 0.78, ry: Math.PI / 2, castShadow: false }),
    placeGLTF(p, '/models/kenney/path_stone.glb', { x: -0.65, y: -0.05, z: 4.4, width: 0.78, ry: Math.PI / 2, castShadow: false }),
    placeGLTF(p, '/models/kenney/path_stone.glb', { x: -0.65, y: -0.05, z: 3.0, width: 0.78, ry: Math.PI / 2, castShadow: false }),
    placeGLTF(p, '/models/kenney/path_stone.glb', { x: -0.65, y: -0.05, z: 1.6, width: 0.78, ry: Math.PI / 2, castShadow: false }),
    placeGLTF(p, '/models/kenney/flower_redA.glb', { x: 1.6, y: -0.055, z: -1.2, height: 0.36 }),
    placeGLTF(p, '/models/kenney/flower_yellowA.glb', { x: 3.4, y: -0.055, z: -1.4, height: 0.32 }),
    placeGLTF(p, '/models/kenney/flower_purpleA.glb', { x: 8.6, y: -0.055, z: -1.3, height: 0.35 }),
    placeGLTF(p, '/models/kenney/flower_redA.glb', { x: 11.2, y: -0.055, z: -1.2, height: 0.36 }),
    placeGLTF(p, '/models/kenney/crop_carrot.glb', { x: 2.0, y: -0.055, z: -2.6, height: 0.42 }),
    placeGLTF(p, '/models/kenney/crop_pumpkin.glb', { x: 4.7, y: -0.055, z: -2.6, height: 0.34 }),
    placeGLTF(p, '/models/kenney/fence_simple.glb', { x: 2.0, y: -0.055, z: -4.8, width: 1.8, ry: 0 }),
    placeGLTF(p, '/models/kenney/fence_simple.glb', { x: 4.0, y: -0.055, z: -4.8, width: 1.8, ry: 0 }),
    placeGLTF(p, '/models/kenney/fence_simple.glb', { x: 6.0, y: -0.055, z: -4.8, width: 1.8, ry: 0 }),
    placeGLTF(p, '/models/kenney/fence_simple.glb', { x: 8.0, y: -0.055, z: -4.8, width: 1.8, ry: 0 })
  ];
  await Promise.allSettled(jobs);
  loadingEl.hidden = true;
}

const camera = new T.PerspectiveCamera(40, 1, 0.1, 200);
const focus = new T.Vector3(6.6, 0.55, 4.4);
let az = 0.34, el = 0.96, r = 16.5, follow = true, current = '', walking = null, desired = 'cushion_nap', paused = false;

// Sculpted Zero Two Chibi Avatar
const z2 = createZeroTwoAvatar();
const marker = z2.root;
world.scene.add(marker);

const subSpots = {
  deep_sleep:      { x: 11.4,  z: 1.32, y: 0.72, rotY: Math.PI,      pose: 'sleep', place: '卧室床铺',     envKind: 'idle' },
  storybook:       { x: 7.85,  z: 1.75, y: 0,    rotY: Math.PI / 2,  pose: 'stand', place: '客厅书架前',   envKind: 'idle' },
  draw:            { x: 9.5,   z: 3.12, y: 0.12, rotY: -Math.PI / 2, pose: 'desk',  place: '卧室书桌',     envKind: 'desk' },
  window_gaze:     { x: 12.55, z: 2.75, y: 0,    rotY: Math.PI / 2,  pose: 'stand', place: '卧室海景窗',   envKind: 'idle' },
  honey_treat:     { x: 2.1,   z: 5.9,  y: 0.12, rotY: Math.PI,      pose: 'desk',  place: '餐厅餐桌',     envKind: 'idle' },
  morning_stretch: { x: 2.1,   z: 5.9,  y: 0.12, rotY: Math.PI,      pose: 'sit',   place: '餐厅餐桌',     envKind: 'idle' },
  night_candy:     { x: 6.3,   z: 5.12, y: 0.12, rotY: Math.PI,      pose: 'sit',   place: '客厅沙发',     envKind: 'idle' },
  cushion_nap:     { x: 6.3,   z: 5.12, y: 0.12, rotY: Math.PI,      pose: 'sit',   place: '客厅沙发',     envKind: 'idle' },
  anime_game:      { x: 6.3,   z: 3.2,  y: -0.14,rotY: Math.PI,      pose: 'sit',   place: '客厅电视前',   envKind: 'game' },
  music_hum:       { x: 7.6,   z: 8.4,  y: 0.08, rotY: 0,            pose: 'sit',   place: '海景阳台躺椅', envKind: 'idle' },
  sleep:           { x: 11.4,  z: 1.32, y: 0.72, rotY: Math.PI,      pose: 'sleep', place: '卧室床铺',     envKind: 'idle' },
  desk:            { x: 9.5,   z: 3.12, y: 0.12, rotY: -Math.PI / 2, pose: 'desk',  place: '卧室书桌',     envKind: 'desk' },
  rest:            { x: 6.3,   z: 5.12, y: 0.12, rotY: Math.PI,      pose: 'sit',   place: '客厅沙发',     envKind: 'idle' }
};

function pose(name) {
  const sp = subSpots[name] || subSpots.cushion_nap;
  current = name;
  marker.position.set(sp.x, sp.y, sp.z);
  marker.rotation.set(0, sp.rotY, 0);
  z2.setPose(sp.pose);
  hint.textContent = `当前位置：${sp.place} · 实时联动虚拟小窝 2.0`;
}

function travel(name) {
  const sp = subSpots[name] || subSpots.cushion_nap;
  desired = name;
  const route = buildMapRoute([marker.position.x, marker.position.z], { pos: [sp.x, sp.z] }, Date.now(), 1.35);
  if (!route || route.points.length < 2) {
    pose(name);
    return;
  }
  marker.position.y = 0;
  marker.rotation.set(0, 0, 0);
  z2.setPose('stand');
  current = 'walk';
  walking = { points: route.points, index: 1 };
  hint.textContent = `正在穿过房门前往：${sp.place}…`;
}

function markActive(sub) {
  for (const b of document.querySelectorAll('[data-sub]')) {
    b.setAttribute('aria-pressed', b.dataset.sub === sub ? 'true' : 'false');
  }
}

async function sync() {
  try {
    const res = await fetch('/api/state');
    if (!res.ok) throw Error();
    const s = await res.json();
    paused = s.paused;
    const targetKey = s.subActivity || s.activity || 'cushion_nap';
    const sp = subSpots[targetKey] || subSpots.cushion_nap;
    label.textContent = `${s.activityLabel}（心境：${s.moodTag || '温柔'}）` + (s.paused ? ' · 暂停' : '');
    showWeather(label, s.atmosphere);
    markActive(targetKey);
    if (follow && desired !== targetKey) travel(targetKey);
    const now = new Date();
    const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Tokyo' }).format(now)) % 24;
    world.updateEnvironment({ hour: s.atmosphere?.solarHour ?? s.atmosphere?.hour ?? hour, light: s.atmosphere?.light ?? 1, lamp: true, asleep: s.activity === 'sleep', kind: sp.envKind });
    world.setClock(hour, now.getUTCMinutes());
  } catch {
    label.textContent = '生活状态连接中断';
  }
}

document.querySelector('#follow').onclick = () => {
  follow = true;
  document.querySelector('#follow').setAttribute('aria-pressed', 'true');
  desired = '';
  sync();
};

for (const b of document.querySelectorAll('[data-sub]')) {
  b.onclick = async () => {
    follow = true;
    document.querySelector('#follow').setAttribute('aria-pressed', 'true');
    try {
      const r = await fetch('/api/shift', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subActivity: b.dataset.sub })
      });
      if (r.ok) {
        const s = await r.json();
        paused = s.paused;
        const k = s.subActivity || b.dataset.sub;
        const sp = subSpots[k] || subSpots.cushion_nap;
        label.textContent = `${s.activityLabel}（心境：${s.moodTag || '温柔'}）`;
        showWeather(label, s.atmosphere);
        markActive(k);
        const now = new Date();
        const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Tokyo' }).format(now)) % 24;
        world.updateEnvironment({ hour: s.atmosphere?.solarHour ?? s.atmosphere?.hour ?? hour, light: s.atmosphere?.light ?? 1, lamp: true, asleep: s.activity === 'sleep', kind: sp.envKind });
        if (desired !== k) travel(k);
        return;
      }
    } catch {}
    travel(b.dataset.sub);
  };
}

document.querySelector('#labelsBtn').onclick = (e) => {
  labelsShown = !labelsShown;
  world.setLabelsVisible(labelsShown);
  e.target.setAttribute('aria-pressed', String(labelsShown));
  e.target.textContent = '房间标签：' + (labelsShown ? '开' : '关');
};

document.querySelector('#quality').onclick = (e) => {
  low = !low;
  renderer.setPixelRatio(low ? 1 : Math.min(devicePixelRatio, 1.65));
  renderer.shadowMap.enabled = !low;
  e.target.textContent = '画质：' + (low ? '节能' : '精装');
};

document.querySelector('#reset').onclick = () => { az = 0.34; el = 0.96; r = 16.5; };

let down;
renderer.domElement.onpointerdown = (e) => { down = [e.clientX, e.clientY]; renderer.domElement.setPointerCapture(e.pointerId); };
renderer.domElement.onpointermove = (e) => {
  if (!down) return;
  az -= (e.clientX - down[0]) * 0.006;
  el = Math.min(1.4, Math.max(0.25, el + (e.clientY - down[1]) * 0.004));
  down = [e.clientX, e.clientY];
};
renderer.domElement.onpointerup = () => { down = null; };
renderer.domElement.addEventListener('wheel', (e) => {
  e.preventDefault();
  r = Math.max(8.5, Math.min(34, r + e.deltaY * 0.015));
}, { passive: false });

new ResizeObserver(() => {
  renderer.setSize(host.clientWidth, host.clientHeight, false);
  camera.aspect = host.clientWidth / host.clientHeight;
  camera.updateProjectionMatrix();
}).observe(host);

let previous = performance.now();
function tick(t) {
  const dt = Math.max(0, Math.min(0.25, (t - previous) / 1000));
  previous = t;
  const tSec = t * 0.001;
  requestAnimationFrame(tick);
  if (document.hidden) return;

  camera.position.set(
    focus.x + Math.sin(az) * Math.cos(el) * r,
    Math.sin(el) * r,
    focus.z + Math.cos(az) * Math.cos(el) * r
  );
  world.updateCutaway(camera.position, focus, true);
  camera.lookAt(focus);

  // Animate gentle shoreline foam & drifting sakura petals
  foamWave.position.z = 15.2 + Math.sin(tSec * 1.3) * 0.32;
  foamWave.material.opacity = 0.45 + Math.sin(tSec * 1.3) * 0.22;
  const pa = petalGeo.attributes.position;
  for (let i = 0; i < PETAL_N; i++) {
    let py = pa.getY(i) - dt * 0.18;
    let px = pa.getX(i) + Math.sin(tSec * 0.9 + i) * dt * 0.12;
    if (py < 0.05) { py = 3.6; px = -2.2 + ((i * 1.13) % 18); }
    pa.setXY(i, px, py);
  }
  pa.needsUpdate = true;

  const isWalking = !!(walking && !paused);
  if (isWalking) {
    let remaining = dt * 1.55;
    while (walking && remaining > 0) {
      const p = walking.points[walking.index];
      const dx = p[0] - marker.position.x, dz = p[1] - marker.position.z;
      const d = Math.hypot(dx, dz);
      if (d <= remaining + 0.001) {
        marker.position.x = p[0];
        marker.position.z = p[1];
        remaining -= d;
        walking.index++;
        if (walking.index >= walking.points.length) {
          walking = null;
          pose(desired);
        }
      } else {
        marker.position.x += dx / d * remaining;
        marker.position.z += dz / d * remaining;
        marker.rotation.y = Math.atan2(dx, dz);
        remaining = 0;
      }
    }
  }
  z2.update(tSec, !!walking && !paused);
  renderer.render(world.scene, camera);
}

populateVillaModels();
requestAnimationFrame(tick);
pose('cushion_nap');
sync();
setInterval(sync, 15000);
window.__feiyu = { world, marker, get activity() { return current; }, get walking() { return !!walking; } };
