import * as THREE from 'three';

/** One corner post; each blade runs parallel to its street (yaw = atan2(dx, dz) of the street). */
export interface SignData {
  x: number;
  y: number;
  z: number;
  blades: { text: string; yaw: number }[];
}

// Seattle blades: white text on green, white border, stacked on one post.
const SIGN_GREEN = '#0f6b45';
const BLADE_HEIGHT = 0.3; // m
const SLOT_PX = 64;
const PX_PER_M = SLOT_PX / BLADE_HEIGHT;
const ATLAS_WIDTH = 2048;
const FIRST_BLADE_Y = 3.1;
const BLADE_GAP = 0.36;
const POLE_HEIGHT = FIRST_BLADE_Y - BLADE_HEIGHT / 2; // blades sit on top of the post

interface Slot { u0: number; u1: number; v0: number; v1: number; length: number }

function drawAtlas(texts: string[]): { canvas: HTMLCanvasElement; slots: Map<string, Slot> } {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  const font = `bold ${Math.round(SLOT_PX * 0.62)}px "Arial Narrow", "Helvetica Neue", Arial, sans-serif`;
  ctx.font = font;
  const pad = SLOT_PX * 0.35;
  const widths = texts.map((t) => Math.ceil(ctx.measureText(t).width + pad * 2));

  // Shelf-pack blades into rows of SLOT_PX.
  const placed: { x: number; y: number; w: number }[] = [];
  let x = 0;
  let y = 0;
  for (const w of widths) {
    if (x + w > ATLAS_WIDTH) { x = 0; y += SLOT_PX; }
    placed.push({ x, y, w });
    x += w;
  }
  canvas.width = ATLAS_WIDTH;
  canvas.height = THREE.MathUtils.ceilPowerOfTwo(y + SLOT_PX);

  ctx.font = font; // resizing the canvas resets context state
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  const slots = new Map<string, Slot>();
  texts.forEach((text, i) => {
    const p = placed[i];
    ctx.fillStyle = SIGN_GREEN;
    ctx.fillRect(p.x, p.y, p.w, SLOT_PX);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3;
    ctx.strokeRect(p.x + 4, p.y + 4, p.w - 8, SLOT_PX - 8);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(text, p.x + p.w / 2, p.y + SLOT_PX / 2 + 2);
    slots.set(text, {
      u0: p.x / canvas.width,
      u1: (p.x + p.w) / canvas.width,
      v0: 1 - (p.y + SLOT_PX) / canvas.height,
      v1: 1 - p.y / canvas.height,
      length: p.w / PX_PER_M,
    });
  });
  return { canvas, slots };
}

export function buildSigns(signs: SignData[], anisotropy: number): THREE.Group {
  const group = new THREE.Group();
  const texts = [...new Set(signs.flatMap((s) => s.blades.map((b) => b.text)))];
  const { canvas, slots } = drawAtlas(texts);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = anisotropy;

  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];

  const up = new THREE.Vector3(0, 1, 0);
  for (const sign of signs) {
    sign.blades.forEach((blade, i) => {
      const slot = slots.get(blade.text)!;
      const d = new THREE.Vector3(Math.sin(blade.yaw), 0, Math.cos(blade.yaw));
      const n = new THREE.Vector3(d.z, 0, -d.x);
      const c = new THREE.Vector3(sign.x, sign.y + FIRST_BLADE_Y + i * BLADE_GAP, sign.z);
      const half = d.clone().multiplyScalar(slot.length / 2);
      const h = up.clone().multiplyScalar(BLADE_HEIGHT / 2);
      // Two single-sided faces so the text reads left-to-right from either side of the street.
      for (const side of [1, -1]) {
        const o = c.clone().addScaledVector(n, 0.02 * side);
        const along = half.clone().multiplyScalar(side);
        const base = pos.length / 3;
        for (const p of [o.clone().add(along).sub(h), o.clone().sub(along).sub(h), o.clone().sub(along).add(h), o.clone().add(along).add(h)]) {
          pos.push(p.x, p.y, p.z);
        }
        uv.push(slot.u0, slot.v0, slot.u1, slot.v0, slot.u1, slot.v1, slot.u0, slot.v1);
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      }
    });
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  group.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: texture })));

  const poles = new THREE.InstancedMesh(
    new THREE.CylinderGeometry(0.05, 0.05, POLE_HEIGHT, 6).translate(0, POLE_HEIGHT / 2, 0),
    new THREE.MeshLambertMaterial({ color: '#9aa0a6' }),
    signs.length,
  );
  const m = new THREE.Matrix4();
  signs.forEach((s, i) => poles.setMatrixAt(i, m.makeTranslation(s.x, s.y, s.z)));
  poles.castShadow = true;
  group.add(poles);
  return group;
}
