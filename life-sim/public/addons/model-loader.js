import * as THREE from '../three.module.js';
import { GLTFLoader } from './GLTFLoader.js';

const loader = new GLTFLoader();
const modelCache = new Map();

export function loadGLTFModel(url) {
  if (!modelCache.has(url)) {
    const p = new Promise((resolve, reject) => {
      loader.load(
        url,
        (gltf) => resolve(gltf.scene),
        undefined,
        (err) => reject(err)
      );
    });
    modelCache.set(url, p);
  }
  return modelCache.get(url);
}

function isGreenFoliage(color) {
  if (!color) return false;
  return color.g > color.r * 1.15 && color.g > color.b * 1.15 && color.g > 0.22;
}

export async function placeGLTF(parent, url, opts = {}) {
  const {
    x = 0, y = 0, z = 0,
    ry = 0, rx = 0, rz = 0,
    height = null, width = null, depth = null, scale = null,
    alignBottom = true, centerXZ = true,
    castShadow = true, receiveShadow = true,
    sakuraTint = false,
    tintColor = null,
    envMapIntensity = 0.72,
    roughnessBoost = 0
  } = opts;

  try {
    const baseScene = await loadGLTFModel(url);
    const clone = baseScene.clone(true);

    clone.traverse((node) => {
      if (!node.isMesh) return;
      node.castShadow = castShadow;
      node.receiveShadow = receiveShadow;
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      const nextMats = mats.map((m) => {
        if (!m) return m;
        const mc = m.clone();
        if (mc.map) mc.map.colorSpace = THREE.SRGBColorSpace;
        if (typeof mc.envMapIntensity === 'number') mc.envMapIntensity = envMapIntensity;
        if (typeof mc.roughness === 'number') {
          mc.roughness = Math.min(1, Math.max(0.15, mc.roughness + roughnessBoost));
        }
        if (sakuraTint && mc.color && isGreenFoliage(mc.color)) {
          mc.color.set('#f6acc5');
          if (mc.emissive) {
            mc.emissive.set('#f7b8ce');
            mc.emissiveIntensity = 0.08;
          }
        } else if (tintColor && mc.color) {
          mc.color.set(tintColor);
        }
        return mc;
      });
      node.material = Array.isArray(node.material) ? nextMats : nextMats[0];
    });

    // Measure unrotated bounding box
    clone.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(clone);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    let s = 1;
    if (typeof scale === 'number') s = scale;
    else if (typeof height === 'number' && size.y > 1e-4) s = height / size.y;
    else if (typeof width === 'number' && size.x > 1e-4) s = width / size.x;
    else if (typeof depth === 'number' && size.z > 1e-4) s = depth / size.z;

    clone.scale.multiplyScalar(s);
    const ox = centerXZ ? -center.x * s : 0;
    const oz = centerXZ ? -center.z * s : 0;
    const oy = alignBottom ? -box.min.y * s : -center.y * s;
    clone.position.set(ox, oy, oz);

    const holder = new THREE.Group();
    holder.position.set(x, y, z);
    holder.rotation.set(rx, ry, rz);
    holder.add(clone);
    parent.add(holder);
    return holder;
  } catch (err) {
    console.warn('[model-loader] skipped asset:', url, err);
    return null;
  }
}
