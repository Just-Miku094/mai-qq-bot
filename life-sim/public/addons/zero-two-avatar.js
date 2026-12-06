import * as THREE from '../three.module.js';

function makeFaceTexture(sleeping = false) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 256, 256);

  // Base warm porcelain skin
  ctx.fillStyle = '#fbe3d8';
  ctx.fillRect(0, 0, 256, 256);

  // Soft rosy blush on cheeks
  for (const cx of [74, 182]) {
    const g = ctx.createRadialGradient(cx, 158, 2, cx, 158, 26);
    g.addColorStop(0, 'rgba(244, 134, 156, 0.55)');
    g.addColorStop(1, 'rgba(244, 134, 156, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, 158, 26, 0, Math.PI * 2);
    ctx.fill();
  }

  // Delicate pink eyebrows
  ctx.strokeStyle = '#c86f88';
  ctx.lineWidth = 4.2;
  ctx.lineCap = 'round';
  for (const dir of [-1, 1]) {
    const ex = 128 + dir * 44;
    ctx.beginPath();
    ctx.moveTo(ex - dir * 16, 98);
    ctx.quadraticCurveTo(ex, 92, ex + dir * 15, 97);
    ctx.stroke();
  }

  if (sleeping) {
    // Peaceful closed eyelashes
    for (const dir of [-1, 1]) {
      const ex = 128 + dir * 44;
      ctx.strokeStyle = '#cf3c5c';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(ex + dir * 14, 132);
      ctx.lineTo(ex + dir * 22, 128);
      ctx.stroke();

      ctx.strokeStyle = '#382933';
      ctx.lineWidth = 5.5;
      ctx.beginPath();
      ctx.moveTo(ex - 18, 130);
      ctx.quadraticCurveTo(ex, 142, ex + 18, 130);
      ctx.stroke();
    }
    // Gentle sleeping mouth
    ctx.strokeStyle = '#cf6d7e';
    ctx.lineWidth = 3.6;
    ctx.beginPath();
    ctx.arc(128, 174, 6, 0.15 * Math.PI, 0.85 * Math.PI);
    ctx.stroke();
  } else {
    // Signature Zero Two emerald-teal eyes with crimson outer eye shadow
    for (const dir of [-1, 1]) {
      const ex = 128 + dir * 44;
      const ey = 132;

      // Signature crimson eye corner accent
      ctx.fillStyle = '#d63759';
      ctx.beginPath();
      ctx.ellipse(ex + dir * 16, ey - 3, 10, 8, dir * -0.25, 0, Math.PI * 2);
      ctx.fill();

      // Sclera
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.ellipse(ex, ey, 19, 21, 0, 0, Math.PI * 2);
      ctx.fill();

      // Emerald iris gradient
      const ig = ctx.createLinearGradient(ex, ey - 18, ex, ey + 18);
      ig.addColorStop(0, '#136b68');
      ig.addColorStop(0.55, '#26a69a');
      ig.addColorStop(1, '#7ef0e1');
      ctx.fillStyle = ig;
      ctx.beginPath();
      ctx.ellipse(ex, ey + 1, 14.5, 17.5, 0, 0, Math.PI * 2);
      ctx.fill();

      // Pupil
      ctx.fillStyle = '#133d3f';
      ctx.beginPath();
      ctx.ellipse(ex, ey + 2, 6.5, 8.5, 0, 0, Math.PI * 2);
      ctx.fill();

      // Crisp starlight catchlights
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(ex - 5, ey - 6, 4.8, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ex + 5.5, ey + 6.5, 2.4, 0, Math.PI * 2);
      ctx.fill();

      // Upper dark lash arch
      ctx.strokeStyle = '#2a1c26';
      ctx.lineWidth = 6.2;
      ctx.beginPath();
      ctx.moveTo(ex - 19, ey - 4);
      ctx.quadraticCurveTo(ex, ey - 22, ex + 19, ey - 3);
      ctx.stroke();
    }

    // Tiny nose & warm gentle smile
    ctx.fillStyle = '#dfb0a4';
    ctx.beginPath();
    ctx.arc(128, 153, 2.2, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = '#cc6276';
    ctx.lineWidth = 4.2;
    ctx.beginPath();
    ctx.moveTo(115, 171);
    ctx.quadraticCurveTo(128, 181, 141, 171);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createZeroTwoAvatar() {
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);

  const mkMat = (color, rough = 0.72, metal = 0.02) =>
    new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });

  const skinMat = mkMat('#fbe3d8', 0.78);
  const hairMat = mkMat('#f4a6bf', 0.62);
  const hairDarkMat = mkMat('#e38ca8', 0.66);
  const hornMat = mkMat('#c92d4f', 0.38, 0.08);
  const bandMat = mkMat('#f7f4f2', 0.45);
  const coatMat = mkMat('#bc2c47', 0.68);
  const collarMat = mkMat('#f6f1eb', 0.75);
  const goldMat = mkMat('#e3bd68', 0.35, 0.35);
  const skirtMat = mkMat('#262b3a', 0.78);
  const tightMat = mkMat('#232630', 0.72);
  const bootMat = mkMat('#3b232a', 0.55);

  const awakeTex = makeFaceTexture(false);
  const sleepTex = makeFaceTexture(true);
  const faceMat = new THREE.MeshStandardMaterial({
    map: awakeTex,
    roughness: 0.76,
    metalness: 0
  });

  // Head pivot (allows subtle breathing head tilt)
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 1.18, 0);
  body.add(headGroup);

  // Base head + front face decal hemisphere
  const headCore = new THREE.Mesh(new THREE.SphereGeometry(0.225, 28, 22), skinMat);
  headCore.scale.set(1.02, 0.98, 0.96);
  headCore.castShadow = true;
  headGroup.add(headCore);

  const faceFront = new THREE.Mesh(
    new THREE.SphereGeometry(0.227, 28, 22, -Math.PI * 0.36, Math.PI * 0.72, Math.PI * 0.22, Math.PI * 0.58),
    faceMat
  );
  faceFront.rotation.y = Math.PI / 2;
  faceFront.scale.set(0.96, 0.98, 1.02);
  headGroup.add(faceFront);

  // Sculpted hair crown
  const hairCrown = new THREE.Mesh(new THREE.SphereGeometry(0.242, 28, 22), hairMat);
  hairCrown.position.set(0, 0.025, -0.018);
  hairCrown.scale.set(1.05, 1.03, 1.04);
  hairCrown.castShadow = true;
  headGroup.add(hairCrown);

  // Front bangs (soft layered locks across forehead)
  const bangSpecs = [
    [0, 0.10, 0.205, 0.075, 0.17, 0.045, 0],
    [-0.085, 0.095, 0.19, 0.068, 0.165, 0.045, 0.16],
    [0.085, 0.095, 0.19, 0.068, 0.165, 0.045, -0.16],
    [-0.155, 0.06, 0.145, 0.055, 0.17, 0.05, 0.28],
    [0.155, 0.06, 0.145, 0.055, 0.17, 0.05, -0.28]
  ];
  for (const [bx, by, bz, sx, sy, sz, rz] of bangSpecs) {
    const lock = new THREE.Mesh(new THREE.ConeGeometry(sx, sy, 12), hairMat);
    lock.rotation.x = Math.PI;
    lock.rotation.z = rz;
    lock.position.set(bx, by, bz);
    lock.scale.z = sz / sx;
    lock.castShadow = true;
    headGroup.add(lock);
  }

  // Cheek-framing long side strands
  for (const side of [-1, 1]) {
    const strand = new THREE.Mesh(new THREE.CapsuleGeometry(0.036, 0.28, 8, 12), hairMat);
    strand.position.set(side * 0.205, -0.09, 0.085);
    strand.rotation.z = side * -0.08;
    strand.rotation.x = 0.06;
    strand.castShadow = true;
    headGroup.add(strand);
  }

  // Flowing long back hair group (sways gently)
  const hairBack = new THREE.Group();
  hairBack.position.set(0, 0.04, -0.14);
  headGroup.add(hairBack);
  for (let i = -2; i <= 2; i++) {
    const strand = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.068 - Math.abs(i) * 0.006, 0.54 - Math.abs(i) * 0.03, 8, 14),
      i % 2 === 0 ? hairMat : hairDarkMat
    );
    strand.position.set(i * 0.068, -0.30, -Math.abs(i) * 0.012);
    strand.rotation.z = i * -0.055;
    strand.rotation.x = 0.12;
    strand.castShadow = true;
    hairBack.add(strand);
  }

  // Signature white headband + subtle crimson horns
  const band = new THREE.Mesh(
    new THREE.TorusGeometry(0.228, 0.018, 10, 32, Math.PI * 0.85),
    bandMat
  );
  band.rotation.set(-0.32, 0, Math.PI * 0.075);
  band.position.set(0, 0.08, 0.01);
  headGroup.add(band);

  for (const side of [-1, 1]) {
    const horn = new THREE.Mesh(new THREE.ConeGeometry(0.034, 0.135, 14), hornMat);
    horn.position.set(side * 0.105, 0.255, 0.055);
    horn.rotation.z = side * -0.22;
    horn.rotation.x = -0.12;
    horn.castShadow = true;
    headGroup.add(horn);
  }

  // Neck
  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.062, 0.1, 14), skinMat);
  neck.position.set(0, 0.95, 0);
  body.add(neck);

  // Tailored crimson coat torso + white collar + gold ribbon
  const torso = new THREE.Mesh(new THREE.CylinderGeometry(0.135, 0.165, 0.40, 20), coatMat);
  torso.position.set(0, 0.74, 0);
  torso.scale.set(1.05, 1, 0.78);
  torso.castShadow = true;
  body.add(torso);

  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.148, 0.138, 0.09, 20), collarMat);
  collar.position.set(0, 0.90, 0.008);
  collar.scale.set(1.06, 1, 0.82);
  body.add(collar);

  const tie = new THREE.Mesh(new THREE.ConeGeometry(0.036, 0.15, 8), goldMat);
  tie.rotation.x = Math.PI;
  tie.position.set(0, 0.81, 0.128);
  body.add(tie);

  for (const side of [-1, 1]) {
    for (const by of [0.78, 0.68]) {
      const btn = new THREE.Mesh(new THREE.SphereGeometry(0.014, 10, 8), goldMat);
      btn.position.set(side * 0.055, by, 0.125);
      body.add(btn);
    }
  }

  // Flared pleated skirt
  const skirt = new THREE.Mesh(new THREE.CylinderGeometry(0.155, 0.245, 0.19, 24), skirtMat);
  skirt.position.set(0, 0.48, 0);
  skirt.scale.set(1.04, 1, 0.86);
  skirt.castShadow = true;
  body.add(skirt);

  const skirtTrim = new THREE.Mesh(new THREE.CylinderGeometry(0.247, 0.252, 0.022, 24), collarMat);
  skirtTrim.position.set(0, 0.395, 0);
  skirtTrim.scale.set(1.04, 1, 0.86);
  body.add(skirtTrim);

  // Articulated Arms
  const arms = [];
  for (const side of [-1, 1]) {
    const armPivot = new THREE.Group();
    armPivot.position.set(side * 0.185, 0.88, 0);
    const sleeve = new THREE.Mesh(new THREE.CapsuleGeometry(0.045, 0.22, 8, 12), coatMat);
    sleeve.position.set(0, -0.13, 0);
    sleeve.castShadow = true;
    armPivot.add(sleeve);
    const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.048, 0.035, 12), collarMat);
    cuff.position.set(0, -0.24, 0);
    armPivot.add(cuff);
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.04, 12, 10), skinMat);
    hand.position.set(0, -0.285, 0);
    armPivot.add(hand);
    armPivot.rotation.z = side * -0.14;
    body.add(armPivot);
    arms.push(armPivot);
  }

  // Articulated Legs
  const legs = [];
  for (const side of [-1, 1]) {
    const legPivot = new THREE.Group();
    legPivot.position.set(side * 0.082, 0.42, 0);
    const legMesh = new THREE.Mesh(new THREE.CapsuleGeometry(0.048, 0.26, 8, 12), tightMat);
    legMesh.position.set(0, -0.17, 0);
    legMesh.castShadow = true;
    legPivot.add(legMesh);
    const boot = new THREE.Mesh(new THREE.BoxGeometry(0.095, 0.09, 0.145), bootMat);
    boot.position.set(0, -0.365, 0.022);
    boot.castShadow = true;
    legPivot.add(boot);
    body.add(legPivot);
    legs.push(legPivot);
  }

  let currentMode = 'stand';

  function setPose(mode = 'stand') {
    currentMode = mode;
    body.rotation.set(0, 0, 0);
    body.position.set(0, 0, 0);
    headGroup.rotation.set(0, 0, 0);
    hairBack.rotation.set(0, 0, 0);
    arms[0].rotation.set(0, 0, 0.14);
    arms[1].rotation.set(0, 0, -0.14);
    legs[0].rotation.set(0, 0, 0);
    legs[1].rotation.set(0, 0, 0);

    const isSleep = mode === 'sleep';
    if (faceMat.map !== (isSleep ? sleepTex : awakeTex)) {
      faceMat.map = isSleep ? sleepTex : awakeTex;
      faceMat.needsUpdate = true;
    }

    if (mode === 'sleep') {
      body.rotation.x = -Math.PI / 2;
      body.rotation.z = 0.08;
      arms[0].rotation.set(-0.25, 0, 0.28);
      arms[1].rotation.set(-0.25, 0, -0.28);
    } else if (mode === 'desk') {
      legs.forEach((l) => { l.rotation.x = -Math.PI / 2; });
      arms[0].rotation.set(-0.78, 0.15, 0.12);
      arms[1].rotation.set(-0.85, -0.18, -0.12);
      headGroup.rotation.x = 0.12;
    } else if (mode === 'sit' || mode === 'rest') {
      legs.forEach((l) => { l.rotation.x = -Math.PI / 2; });
      arms[0].rotation.set(-0.35, 0.1, 0.16);
      arms[1].rotation.set(-0.35, -0.1, -0.16);
    }
  }

  function update(tSec, walking = false) {
    if (walking) {
      if (faceMat.map !== awakeTex) {
        faceMat.map = awakeTex;
        faceMat.needsUpdate = true;
      }
      const swing = Math.sin(tSec * 9.5);
      legs[0].rotation.x = swing * 0.48;
      legs[1].rotation.x = -swing * 0.48;
      arms[0].rotation.x = -swing * 0.36;
      arms[1].rotation.x = swing * 0.36;
      body.position.y = Math.abs(Math.cos(tSec * 9.5)) * 0.025;
      hairBack.rotation.x = 0.12 + Math.abs(swing) * 0.08;
      hairBack.rotation.z = swing * 0.05;
      headGroup.rotation.z = swing * 0.03;
    } else if (currentMode === 'sleep') {
      const b = Math.sin(tSec * 1.8);
      body.scale.set(1, 1 + b * 0.012, 1);
    } else {
      body.scale.set(1, 1, 1);
      const b = Math.sin(tSec * 2.1);
      headGroup.rotation.z = Math.sin(tSec * 1.1) * 0.035;
      hairBack.rotation.x = 0.04 + b * 0.025;
      if (currentMode === 'desk') {
        arms[1].rotation.z = -0.12 + Math.sin(tSec * 4.2) * 0.05;
      }
    }
  }

  return { root, body, headGroup, arms, legs, setPose, update };
}
