import { showWeather } from './weather-label.js';
import * as T from './three.module.js';
import { RoomEnvironment } from './addons/RoomEnvironment.js';
import { RoundedBoxGeometry } from './addons/RoundedBoxGeometry.js';
import { placeGLTF } from './addons/model-loader.js';
import { createZeroTwoAvatar } from './addons/zero-two-avatar.js';
import { route, obstacles } from './navigation.js';

const host = document.querySelector('#viewport');
const hint = document.querySelector('#hint');
const label = document.querySelector('#activity');
const loadingEl = document.querySelector('#loading');

let renderer;
try {
  renderer = new T.WebGLRenderer({ antialias: true, alpha: false, powerPreference: 'high-performance' });
} catch {
  loadingEl.textContent = '当前浏览器未启用 WebGL，请使用 2D 插画版。';
  throw Error('WebGL unavailable');
}

renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = T.PCFSoftShadowMap;
renderer.outputColorSpace = T.SRGBColorSpace;
renderer.toneMapping = T.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
host.append(renderer.domElement);

const scene = new T.Scene();
scene.background = new T.Color('#17263b');
scene.fog = new T.FogExp2('#17263b', 0.018);

// PMREM IBL Global Illumination so wood, ceramics, books, and pastries look warm and dimensional
const pmrem = new T.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.52;

const camera = new T.PerspectiveCamera(36, 1, 0.1, 120);
const target = new T.Vector3(0.1, 0.72, -0.15);
let az = 0.76, elev = 0.62, radius = 10.6, low = false, following = true, paused = false;
let state = {}, path = [], desired = 'cushion_nap', pose = 'stand', transit = 0;

// Warm coastal lighting + bedside/desk point lights
const hemi = new T.HemisphereLight(0xdceeff, 0x9c7b69, 1.05);
scene.add(hemi);

const sun = new T.DirectionalLight(0xfff1db, 2.55);
sun.position.set(-6.5, 9.2, 5.5);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.bias = -0.0004;
Object.assign(sun.shadow.camera, { left: -6.5, right: 6.5, top: 6.5, bottom: -6.5, near: 1, far: 26 });
scene.add(sun);

const warmLampBed = new T.PointLight(0xffcb8e, 1.35, 4.5, 1.8);
warmLampBed.position.set(-0.78, 1.15, -2.55);
scene.add(warmLampBed);

const warmLampDesk = new T.PointLight(0xffd6a3, 1.15, 4.2, 1.8);
warmLampDesk.position.set(2.32, 1.32, -2.42);
scene.add(warmLampDesk);

// Procedural warm oak plank floor texture
function makeWoodFloorTex() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#cfa782';
  ctx.fillRect(0, 0, 512, 512);
  const rows = 8;
  const rh = 512 / rows;
  for (let r = 0; r < rows; r++) {
    const y = r * rh;
    const off = (r % 2) * 128;
    for (let x = -128; x < 512; x += 256) {
      const tone = 192 + ((r * 17 + x) % 22);
      ctx.fillStyle = `rgb(${tone}, ${Math.round(tone * 0.79)}, ${Math.round(tone * 0.60)})`;
      ctx.fillRect(x + off + 1, y + 1, 254, rh - 2);
      ctx.strokeStyle = 'rgba(110, 74, 46, 0.22)';
      ctx.strokeRect(x + off + 1, y + 1, 254, rh - 2);
      ctx.fillStyle = 'rgba(135, 92, 58, 0.09)';
      for (let g = 0; g < 5; g++) {
        ctx.fillRect(x + off + 8, y + 8 + g * 11, 238, 2);
      }
    }
  }
  const tex = new T.CanvasTexture(c);
  tex.wrapS = tex.wrapT = T.RepeatWrapping;
  tex.repeat.set(2.6, 2.6);
  tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

function makeSeaPaintingTex() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const ctx = c.getContext('2d');
  const sky = ctx.createLinearGradient(0, 0, 0, 155);
  sky.addColorStop(0, '#89c4f4');
  sky.addColorStop(0.65, '#cbe8fa');
  sky.addColorStop(1, '#ffe7d6');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 512, 155);
  const sea = ctx.createLinearGradient(0, 150, 0, 256);
  sea.addColorStop(0, '#2c93b5');
  sea.addColorStop(0.6, '#3fb2c8');
  sea.addColorStop(1, '#7fe0de');
  ctx.fillStyle = sea;
  ctx.fillRect(0, 150, 512, 106);
  ctx.fillStyle = 'rgba(255,255,255,0.65)';
  for (const [cx, cy, rw] of [[110, 52, 54], [310, 42, 68], [430, 68, 42]]) {
    ctx.beginPath(); ctx.ellipse(cx, cy, rw, 16, 0, 0, Math.PI * 2); ctx.fill();
  }
  const tex = new T.CanvasTexture(c);
  tex.colorSpace = T.SRGBColorSpace;
  return tex;
}

// Architectural diorama base & rounded walls
const woodTex = makeWoodFloorTex();
const floorBase = new T.Mesh(
  new RoundedBoxGeometry(6.55, 0.28, 6.55, 4, 0.08),
  new T.MeshStandardMaterial({ color: '#7e5c45', roughness: 0.75 })
);
floorBase.position.set(0, -0.15, 0);
floorBase.receiveShadow = true;
scene.add(floorBase);

const floorTop = new T.Mesh(
  new T.PlaneGeometry(6.32, 6.32),
  new T.MeshStandardMaterial({ map: woodTex, roughness: 0.72, metalness: 0.02 })
);
floorTop.rotation.x = -Math.PI / 2;
floorTop.position.set(0, 0.002, 0);
floorTop.receiveShadow = true;
scene.add(floorTop);

const wallMat = new T.MeshStandardMaterial({ color: '#f3ebe1', roughness: 0.9 });
const wainscotMat = new T.MeshStandardMaterial({ color: '#e5d6c5', roughness: 0.84 });
const trimMat = new T.MeshStandardMaterial({ color: '#c49a76', roughness: 0.68 });
const curtainMat = new T.MeshStandardMaterial({ color: '#f6cbd8', roughness: 0.92, transparent: true, opacity: 0.88 });

// North wall (with subtle wainscot & top crown molding)
const northWall = new T.Mesh(new RoundedBoxGeometry(6.52, 3.05, 0.16, 3, 0.03), wallMat);
northWall.position.set(0, 1.48, -3.2);
northWall.receiveShadow = true;
northWall.castShadow = true;
scene.add(northWall);

const northWainscot = new T.Mesh(new T.BoxGeometry(6.38, 0.85, 0.03), wainscotMat);
northWainscot.position.set(0, 0.43, -3.11);
northWainscot.receiveShadow = true;
scene.add(northWainscot);

// West wall with true panoramic sea-view cutout! (z from -0.35 to +1.75, y from 0.95 to 2.45)
function addWestSeg(z0, z1, y0, y1) {
  const m = new T.Mesh(new T.BoxGeometry(0.16, y1 - y0, z1 - z0), wallMat);
  m.position.set(-3.2, (y0 + y1) / 2, (z0 + z1) / 2);
  m.castShadow = true; m.receiveShadow = true;
  scene.add(m);
}
addWestSeg(-3.28, 3.28, -0.04, 0.95);
addWestSeg(-3.28, 3.28, 2.45, 3.01);
addWestSeg(-3.28, -0.35, 0.95, 2.45);
addWestSeg(1.75, 3.28, 0.95, 2.45);

// Window wood frame, glass, sheer sakura curtains & outdoor sea/sakura vista!
const winCenterZ = 0.70;
const sill = new T.Mesh(new RoundedBoxGeometry(0.28, 0.06, 2.26, 2, 0.015), trimMat);
sill.position.set(-3.16, 0.95, winCenterZ);
scene.add(sill);
const headTrim = new T.Mesh(new RoundedBoxGeometry(0.24, 0.06, 2.26, 2, 0.015), trimMat);
headTrim.position.set(-3.16, 2.45, winCenterZ);
scene.add(headTrim);
for (const fz of [-0.35, 0.70, 1.75]) {
  const mullion = new T.Mesh(new T.BoxGeometry(0.18, 1.5, 0.055), trimMat);
  mullion.position.set(-3.18, 1.70, fz);
  scene.add(mullion);
}
const winGlass = new T.Mesh(
  new T.PlaneGeometry(2.08, 1.46),
  new T.MeshPhysicalMaterial({ color: '#dff4ff', transparent: true, opacity: 0.18, roughness: 0.08, side: T.DoubleSide })
);
winGlass.rotation.y = Math.PI / 2;
winGlass.position.set(-3.18, 1.70, winCenterZ);
scene.add(winGlass);

// Sheer curtains flanking the sea window
for (const cz of [-0.46, 1.86]) {
  const cur = new T.Mesh(new T.CylinderGeometry(0.11, 0.14, 1.95, 16, 1, false, 0, Math.PI), curtainMat);
  cur.rotation.y = Math.PI / 2;
  cur.position.set(-3.06, 1.56, cz);
  cur.castShadow = true;
  scene.add(cur);
}
const curtainRod = new T.Mesh(new T.CylinderGeometry(0.016, 0.016, 2.65, 12), trimMat);
curtainRod.rotation.x = Math.PI / 2;
curtainRod.position.set(-3.06, 2.56, winCenterZ);
scene.add(curtainRod);

// Outdoor coastal diorama outside the west window (ocean waves + sandy terrace + blooming Sakura tree!)
const vistaGroup = new T.Group();
scene.add(vistaGroup);
const vistaBackdrop = new T.Mesh(
  new T.PlaneGeometry(11, 6.2),
  new T.MeshBasicMaterial({ map: makeSeaPaintingTex() })
);
vistaBackdrop.rotation.y = Math.PI / 2;
vistaBackdrop.position.set(-7.6, 2.1, 0.5);
vistaGroup.add(vistaBackdrop);

const seaWater = new T.Mesh(
  new T.PlaneGeometry(4.4, 9.5, 16, 24),
  new T.MeshStandardMaterial({ color: '#2ca2be', roughness: 0.25, metalness: 0.12 })
);
seaWater.rotation.x = -Math.PI / 2;
seaWater.position.set(-5.5, -0.22, 0.5);
vistaGroup.add(seaWater);

const foamStrip = new T.Mesh(
  new T.PlaneGeometry(0.38, 9.2),
  new T.MeshBasicMaterial({ color: '#effcff', transparent: true, opacity: 0.72 })
);
foamStrip.rotation.x = -Math.PI / 2;
foamStrip.position.set(-4.05, -0.20, 0.5);
vistaGroup.add(foamStrip);

const gardenTerrace = new T.Mesh(
  new RoundedBoxGeometry(1.35, 0.22, 5.2, 2, 0.04),
  new T.MeshStandardMaterial({ color: '#8ab074', roughness: 0.92 })
);
gardenTerrace.position.set(-3.95, -0.22, 0.65);
gardenTerrace.receiveShadow = true;
vistaGroup.add(gardenTerrace);

// Floating warm dust & sakura petals
const petalGeo = new T.BufferGeometry();
const PETAL_COUNT = 38;
const petalPos = new Float32Array(PETAL_COUNT * 3);
for (let i = 0; i < PETAL_COUNT; i++) {
  petalPos[i * 3] = -3.8 + Math.random() * 6.5;
  petalPos[i * 3 + 1] = 0.3 + Math.random() * 2.6;
  petalPos[i * 3 + 2] = -2.6 + Math.random() * 5.4;
}
petalGeo.setAttribute('position', new T.BufferAttribute(petalPos, 3));
const petals = new T.Points(
  petalGeo,
  new T.PointsMaterial({ color: '#ffd3e2', size: 0.065, transparent: true, opacity: 0.78 })
);
scene.add(petals);

// Load all real CC0 KayKit & Kenney 3D Furniture, Food & Nature Assets!
async function populateStudioAssets() {
  const tasks = [
    // 1. Sleeping Zone (North-West)
    placeGLTF(scene, '/models/kaykit/rug_oval_A.gltf', { x: -1.85, y: 0.005, z: -1.25, width: 2.55, ry: Math.PI / 2, castShadow: false }),
    placeGLTF(scene, '/models/kaykit/bed_double_B.gltf', { x: -1.95, y: 0, z: -1.62, width: 1.82, ry: 0 }),
    placeGLTF(scene, '/models/kenney/bear.glb', { x: -2.35, y: 0.56, z: -2.02, height: 0.34, ry: 0.35 }),
    placeGLTF(scene, '/models/kaykit/pillow_A.gltf', { x: -1.58, y: 0.56, z: -2.08, width: 0.42, ry: -0.2 }),
    placeGLTF(scene, '/models/kaykit/cabinet_small_decorated.gltf', { x: -0.78, y: 0, z: -2.62, height: 0.68, ry: 0 }),
    placeGLTF(scene, '/models/kaykit/lamp_table.gltf', { x: -0.78, y: 0.68, z: -2.62, height: 0.38 }),

    // 2. Desk & Creative Art Zone (North-East, sleek 1.86m width -> y_top = 0.62m)
    placeGLTF(scene, '/models/kaykit/table_medium_long.gltf', { x: 1.55, y: 0, z: -2.42, width: 1.86, ry: 0 }),
    placeGLTF(scene, '/models/kaykit/chair_A_wood.gltf', { x: 1.55, y: 0, z: -1.62, height: 0.78, ry: Math.PI }),
    placeGLTF(scene, '/models/kenney/computerScreen.glb', { x: 1.55, y: 0.62, z: -2.58, height: 0.40, ry: 0 }),
    placeGLTF(scene, '/models/kenney/computerKeyboard.glb', { x: 1.52, y: 0.62, z: -2.32, width: 0.34, ry: 0 }),
    placeGLTF(scene, '/models/kenney/computerMouse.glb', { x: 1.78, y: 0.62, z: -2.32, depth: 0.09, ry: 0 }),
    placeGLTF(scene, '/models/kaykit/book_single.gltf', { x: 1.02, y: 0.62, z: -2.32, width: 0.21, rx: -Math.PI / 2, rz: 0.22 }),
    placeGLTF(scene, '/models/kenney/mug.glb', { x: 2.02, y: 0.62, z: -2.26, height: 0.10, ry: -0.6 }),
    placeGLTF(scene, '/models/kaykit/lamp_table.gltf', { x: 2.24, y: 0.62, z: -2.56, height: 0.34 }),
    placeGLTF(scene, '/models/kaykit/pictureframe_standing_A.gltf', { x: 0.92, y: 0.62, z: -2.60, height: 0.19, ry: 0.3 }),

    // 3. Properly Scaled Sideboard & Decorated Book Rack (East Wall, zero overlap with desk!)
    placeGLTF(scene, '/models/kaykit/cabinet_medium_decorated.gltf', { x: 2.66, y: 0, z: 0.38, width: 1.32, ry: -Math.PI / 2 }),
    placeGLTF(scene, '/models/kaykit/shelf_B_large_decorated.gltf', { x: 2.86, y: 1.28, z: 0.38, width: 1.28, ry: -Math.PI / 2 }),
    placeGLTF(scene, '/models/kaykit/shelf_A_big.gltf', { x: 1.55, y: 1.72, z: -3.02, width: 1.52, ry: 0 }),
    placeGLTF(scene, '/models/kaykit/book_set.gltf', { x: 1.35, y: 1.84, z: -2.98, height: 0.22, ry: 0 }),
    placeGLTF(scene, '/models/kenney/plantSmall1.glb', { x: 1.92, y: 1.84, z: -2.98, height: 0.23 }),

    // 4. Cozy Lounge, Sofa & Honey-Pancake Coffee Table in Front of Sofa (Clean Spacing!)
    placeGLTF(scene, '/models/kaykit/rug_rectangle_stripes_A.gltf', { x: -1.18, y: 0.006, z: 1.62, width: 2.75, ry: 0, castShadow: false }),
    placeGLTF(scene, '/models/kaykit/couch_pillows.gltf', { x: -1.65, y: 0, z: 2.22, width: 1.72, ry: Math.PI }),
    placeGLTF(scene, '/models/kaykit/armchair_pillows.gltf', { x: -0.22, y: 0, z: 1.92, width: 0.90, ry: -Math.PI * 0.72 }),
    placeGLTF(scene, '/models/kaykit/table_low.gltf', { x: -1.65, y: 0, z: 1.18, width: 1.05, ry: 0 }),
    placeGLTF(scene, '/models/kenney/plate.glb', { x: -1.82, y: 0.22, z: 1.16, width: 0.25 }),
    placeGLTF(scene, '/models/kenney/pancakes.glb', { x: -1.82, y: 0.235, z: 1.16, width: 0.19 }),
    placeGLTF(scene, '/models/kenney/honey.glb', { x: -1.52, y: 0.22, z: 1.08, height: 0.13, ry: 0.4 }),
    placeGLTF(scene, '/models/kenney/cup-tea.glb', { x: -1.42, y: 0.22, z: 1.26, height: 0.095, ry: -0.5 }),
    placeGLTF(scene, '/models/kenney/lollypop.glb', { x: -1.62, y: 0.228, z: 1.30, height: 0.12, rx: Math.PI / 2, rz: 0.6 }),
    placeGLTF(scene, '/models/kenney/strawberry.glb', { x: -1.78, y: 0.28, z: 1.16, height: 0.055 }),

    // 5. Wall Art, Standing Lamp, Greenery & Outdoor Blooming Sakura Tree!
    placeGLTF(scene, '/models/kaykit/pictureframe_large_A.gltf', { x: -1.95, y: 1.65, z: -3.09, height: 0.78, ry: 0 }),
    placeGLTF(scene, '/models/kaykit/pictureframe_medium.gltf', { x: 0.18, y: 1.72, z: -3.09, height: 0.58, ry: 0 }),
    placeGLTF(scene, '/models/kaykit/lamp_standing.gltf', { x: 2.68, y: 0, z: -1.25, height: 1.55 }),
    placeGLTF(scene, '/models/kenney/pottedPlant.glb', { x: -2.72, y: 0, z: 0.05, height: 0.72 }),
    placeGLTF(scene, '/models/kaykit/cactus_medium_A.gltf', { x: 2.55, y: 0, z: 2.45, height: 0.58 }),
    placeGLTF(scene, '/models/kenney/plantSmall2.glb', { x: -3.14, y: 0.98, z: 1.42, height: 0.24 }),
    placeGLTF(scene, '/models/kenney/tree_detailed.glb', { x: -4.05, y: -0.11, z: 1.35, height: 2.85, sakuraTint: true, ry: 0.6 }),
    placeGLTF(scene, '/models/kenney/flower_redA.glb', { x: -3.72, y: -0.11, z: 0.25, height: 0.32 }),
    placeGLTF(scene, '/models/kenney/flower_purpleA.glb', { x: -3.78, y: -0.11, z: 2.15, height: 0.28 })
  ];
  await Promise.allSettled(tasks);
  loadingEl.hidden = true;
}

// Sculpted Zero Two Chibi Avatar
const z2 = createZeroTwoAvatar();
const avatar = z2.root;
scene.add(avatar);
avatar.position.set(0.2, 0, 0.6);

const spotMap = {
  deep_sleep:      { x: -0.88, z: -1.45, finalX: -1.95, finalY: 0.62, finalZ: -1.55, rotY: 0, pose: 'sleep' },
  storybook:       { x:  1.92, z:  0.38, finalX:  1.98, finalY: 0,    finalZ:  0.38, rotY: Math.PI / 2, pose: 'stand' },
  draw:            { x:  1.55, z: -1.55, finalX:  1.55, finalY: 0.08, finalZ: -1.62, rotY: Math.PI, pose: 'desk' },
  morning_stretch: { x:  1.55, z: -1.55, finalX:  1.55, finalY: 0.08, finalZ: -1.62, rotY: Math.PI, pose: 'sit' },
  honey_treat:     { x: -1.65, z:  0.52, finalX: -1.65, finalY: 0.10, finalZ:  2.05, rotY: Math.PI, pose: 'sit' },
  night_candy:     { x: -0.92, z:  1.45, finalX: -1.55, finalY: 0.10, finalZ:  2.05, rotY: Math.PI, pose: 'sit' },
  cushion_nap:     { x: -0.92, z:  1.45, finalX: -1.72, finalY: 0.10, finalZ:  2.05, rotY: Math.PI, pose: 'sit' },
  anime_game:      { x:  0.42, z:  1.65, finalX: -0.22, finalY: 0.10, finalZ:  1.88, rotY: -Math.PI * 0.72, pose: 'sit' },
  window_gaze:     { x: -2.42, z:  0.70, finalX: -2.52, finalY: 0,    finalZ:  0.70, rotY: -Math.PI / 2, pose: 'stand' },
  music_hum:       { x:  0.35, z:  0.25, finalX:  0.35, finalY: 0,    finalZ:  0.25, rotY: 0.35, pose: 'stand' },
  sleep:           { x: -0.88, z: -1.45, finalX: -1.95, finalY: 0.62, finalZ: -1.55, rotY: 0, pose: 'sleep' },
  desk:            { x:  1.55, z: -1.55, finalX:  1.55, finalY: 0.08, finalZ: -1.62, rotY: Math.PI, pose: 'desk' },
  rest:            { x: -0.92, z:  1.45, finalX: -1.72, finalY: 0.10, finalZ:  2.05, rotY: Math.PI, pose: 'sit' }
};

function go(key) {
  const curSp = spotMap[desired] || spotMap.cushion_nap;
  if (pose === 'sleep' || avatar.position.y > 0.05 || avatar.position.y < -0.05) {
    avatar.position.set(curSp.x, 0, curSp.z);
  } else {
    avatar.position.y = 0;
  }
  z2.setPose('stand');
  desired = spotMap[key] ? key : 'cushion_nap';
  pose = 'stand';
  transit = 0;
  const d = spotMap[desired];
  path = route(avatar.position, { x: d.x, z: d.z });
  if (!path.length) {
    transit = 1;
  }
}

function applyPose() {
  const sp = spotMap[desired] || spotMap.cushion_nap;
  pose = sp.pose;
  transit = 0;
  avatar.position.set(sp.finalX, sp.finalY, sp.finalZ);
  avatar.rotation.y = sp.rotY;
  z2.setPose(sp.pose);
}

function markSubButtons(sub) {
  for (const b of document.querySelectorAll('[data-sub]')) {
    b.setAttribute('aria-pressed', b.dataset.sub === sub ? 'true' : 'false');
  }
}

async function sync() {
  try {
    const r = await fetch('/api/state');
    if (!r.ok) throw Error();
    state = await r.json();
    paused = state.paused;
    const activeKey = state.subActivity || state.activity || 'cushion_nap';
    label.textContent = `${state.activityLabel}（心境：${state.moodTag || '温柔'}）` + (paused ? ' · 生活暂停' : '');
    markSubButtons(activeKey);
    if (following && desired !== activeKey) go(activeKey);
    const air = state.atmosphere;
    const day = air?.daylight ?? (state.period === 'night' ? 0 : 1);
    const light = air?.light ?? 1;
    const angle = ((air?.solarHour ?? air?.hour ?? 12) - 6) * Math.PI / 12;
    sun.position.set(-6.5 * Math.cos(angle), 3 + 6.2 * day, 5.5);
    sun.color.set(day < 0.1 ? 0x9cbcff : day < 0.65 ? 0xffbd8f : 0xfff1db);
    vistaBackdrop.material.color.set(day < 0.1 ? 0x334363 : day < 0.65 ? 0xffb991 : 0xffffff)
      .multiplyScalar(0.46 + 0.54 * light);
    foamStrip.material.opacity = 0.14 + day * light * 0.58;
    sun.intensity = (0.52 + day * 2.03) * light;
    hemi.intensity = 0.55 + 0.5 * day * Math.sqrt(light);
    warmLampBed.intensity = 2.2 - day * light * 1.05;
    warmLampDesk.intensity = 1.9 - day * light * 0.85;
    showWeather(label, air);
  } catch {
    label.textContent = '状态连接中断 · 保留当前场景';
  }
}

document.querySelector('#follow').onclick = () => {
  following = true;
  document.querySelector('#follow').setAttribute('aria-pressed', 'true');
  desired = '';
  sync();
  hint.textContent = '已恢复跟随真实生活状态。';
};

for (const b of document.querySelectorAll('[data-sub]')) {
  b.onclick = async () => {
    following = true;
    document.querySelector('#follow').setAttribute('aria-pressed', 'true');
    try {
      const r = await fetch('/api/shift', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subActivity: b.dataset.sub })
      });
      if (r.ok) {
        state = await r.json();
        const k = state.subActivity || b.dataset.sub;
        label.textContent = `${state.activityLabel}（心境：${state.moodTag || '温柔'}）`;
        showWeather(label, state.atmosphere);
        markSubButtons(k);
        go(k);
        return;
      }
    } catch {}
    go(b.dataset.sub);
  };
}

document.querySelector('#quality').onclick = (e) => {
  low = !low;
  renderer.setPixelRatio(low ? 1 : Math.min(devicePixelRatio, 1.75));
  renderer.shadowMap.enabled = !low;
  e.target.textContent = '画质：' + (low ? '节能' : '精装');
};

function reset() { az = 0.76; elev = 0.62; radius = 10.6; }
document.querySelector('#reset').onclick = reset;

let down = null, moved = false;
const canvas = renderer.domElement;
canvas.onpointerdown = (e) => { down = { x: e.clientX, y: e.clientY }; moved = false; canvas.setPointerCapture(e.pointerId); };
canvas.onpointermove = (e) => {
  if (!down) return;
  const dx = e.clientX - down.x, dy = e.clientY - down.y;
  if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
  az -= dx * 0.006;
  elev = Math.max(0.24, Math.min(1.32, elev + dy * 0.004));
  down = { x: e.clientX, y: e.clientY };
};
canvas.onpointerup = (e) => {
  down = null;
  if (moved) return;
  const rect = canvas.getBoundingClientRect(), ray = new T.Raycaster();
  ray.setFromCamera(new T.Vector2((e.clientX - rect.left) / rect.width * 2 - 1, -(e.clientY - rect.top) / rect.height * 2 + 1), camera);
  const point = new T.Vector3();
  if (ray.ray.intersectPlane(new T.Plane(new T.Vector3(0, 1, 0), 0), point)) {
    if (pose === 'sleep' || avatar.position.y !== 0) {
      const curSp = spotMap[desired] || spotMap.cushion_nap;
      avatar.position.set(curSp.x, 0, curSp.z);
    }
    const p = route(avatar.position, point);
    if (p.length) {
      following = false;
      pose = 'stand';
      z2.setPose('stand');
      path = p;
      transit = 0;
      desired = 'walk';
      document.querySelector('#follow').setAttribute('aria-pressed', 'false');
      hint.textContent = '正在走向点击位置 · 点“跟随真实状态”恢复自动同步。';
    } else {
      hint.textContent = '这里摆放了精装家具或超出房间边界，换块空地试试吧。';
    }
  }
};
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  radius = Math.max(5.8, Math.min(16, radius + e.deltaY * 0.008));
}, { passive: false });

function resize() {
  const w = host.clientWidth, h = host.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
new ResizeObserver(resize).observe(host);
resize();

let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  if (document.hidden) return;
  const dt = Math.min((now - last) / 1000, 0.25);
  last = now;
  const tSec = now * 0.001;

  camera.position.set(
    target.x + Math.sin(az) * Math.cos(elev) * radius,
    target.y + Math.sin(elev) * radius,
    target.z + Math.cos(az) * Math.cos(elev) * radius
  );
  camera.lookAt(target);

  // Gentle shoreline foam & sakura petal drift
  foamStrip.position.x = -4.05 + Math.sin(tSec * 1.4) * 0.14;
  foamStrip.material.opacity = 0.52 + Math.sin(tSec * 1.4) * 0.2;
  const posAttr = petalGeo.attributes.position;
  for (let i = 0; i < PETAL_COUNT; i++) {
    let py = posAttr.getY(i) - dt * 0.14;
    let px = posAttr.getX(i) + Math.sin(tSec + i) * dt * 0.08;
    if (py < 0.08) { py = 2.75; px = -3.8 + ((i * 0.67) % 6.2); }
    posAttr.setXY(i, px, py);
  }
  posAttr.needsUpdate = true;

  const isWalking = path.length > 0 && !paused;
  if (isWalking) {
    const p = path[0], dx = p.x - avatar.position.x, dz = p.z - avatar.position.z, d = Math.hypot(dx, dz);
    if (d < 0.045) path.shift();
    else {
      const step = Math.min(d, dt * 1.35);
      avatar.position.x += dx / d * step;
      avatar.position.z += dz / d * step;
      avatar.rotation.y = Math.atan2(dx, dz);
    }
    if (!path.length && desired !== 'walk') transit = 1;
  } else if (transit) {
    applyPose();
  }
  z2.update(tSec, isWalking);
  renderer.render(scene, camera);
}

populateStudioAssets();
requestAnimationFrame(frame);
go('cushion_nap');
sync();
setInterval(sync, 15000);
window.__dorm3d = { avatar, route, obstacles, get pose() { return pose; }, get pathLength() { return path.length; } };
