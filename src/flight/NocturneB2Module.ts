import * as THREE from 'three';
import { assetUrl } from '../utils/assetUrl';
import type { CanopyTintId, JetSkinId } from './JetSkins';
import type { JetTelemetry } from './JetTelemetry';

/**
 * Solaris 0328 · Nocturne R9 — B-2 Spirit Bespoke Living Systems Module.
 *
 * Brings all native features of `Solaris B-2 Spirit.glb` into Solaris cleanly:
 *  1. Four native AnimationClips (`GearDeploy`, `SurfaceSweep`, `WheelRoll`, `NoseSteer`) driven by live flight & Hangar state.
 *  2. Animated bevel-foil filigree inlay (`b2_inlay_mask.png`), carbon-chevron micro-weave, travelling pulse,
 *     click-triggered wing ripple, and Solaris 6-skin palette mapping (`flame_phantom` = signature Nocturne Amber Gold,
 *     `plasma_ion` = Aurora Cyan, `nebula_prism` = Ruby Crimson, `aurora_jade` = Emerald Jade, `myth_sovereign` = Myth Violet,
 *     `stock` = Unlit Stealth Obsidian).
 *  3. View-dependent smoked canopy glazing (stealth reflective outside, low-absorption crystal-clear inside).
 *  4. Live 11-design / 16-surface 3D B-2 flight deck (`ATT`, `MAP`, `SYS`, `WEATHER`, `COMPASS`, `BUS`, `LOG`,
 *     `RIBBON`, `CLOCK`, `AUX`, `STATUS`) fed in real time by Solaris `JetTelemetry`, throttled strictly when inside.
 *  5. Physical 3D cabin throttle, twin side-sticks, gear lever, cabin lighting, crew visibility, and exterior switch culling.
 */

export interface NocturneB2VisualInput {
  dt: number;
  timeSec: number;
  throttle: number;
  boost: number;
  darkness: number;
  gear: number;
  cmdRoll: number;
  cmdPitch: number;
  cmdYaw: number;
  onGround: boolean;
  groundSpeedMs: number;
}

export interface NocturneB2TelemetryInput {
  speedMps: number;
  altitudeM: number;
  headingDeg: number;
  pitchDeg: number;
  rollDeg: number;
  throttle: number;
  gear: number;
  airborne: boolean;
  boost: number;
  mach: number;
  gLoad: number;
  nearest: string;
}

interface B2SkinPalette {
  hueHex: number;
  theme: number;
  level: number;
  enamelActive: boolean;
}

const SKIN_PALETTES: Record<JetSkinId, B2SkinPalette> = {
  flame_phantom: { hueHex: 0xffaa45, theme: 0, level: 1.0, enamelActive: true },
  plasma_ion: { hueHex: 0x49eaff, theme: 1, level: 1.05, enamelActive: true },
  nebula_prism: { hueHex: 0xf64932, theme: 1, level: 1.05, enamelActive: true },
  aurora_jade: { hueHex: 0x2df5a8, theme: 1, level: 1.0, enamelActive: true },
  myth_sovereign: { hueHex: 0xa855f7, theme: 1, level: 1.32, enamelActive: true },
  stock: { hueHex: 0xe7bb7b, theme: 0, level: 0.0, enamelActive: false },
};

type DisplayId =
  | 'ATT'
  | 'MAP'
  | 'SYS'
  | 'WEATHER'
  | 'COMPASS'
  | 'BUS'
  | 'LOG'
  | 'RIBBON'
  | 'CLOCK'
  | 'AUX'
  | 'STATUS';

interface DisplayPanel {
  id: DisplayId;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  material: THREE.MeshStandardMaterial;
}

interface MovingControl {
  obj: THREE.Object3D;
  key: string;
  restQuat: THREE.Quaternion;
  angle: number;
}

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;
const INK = '#48f757';
const PALE = '#e8f2e7';
const DIM = '#4ac95b';
const LINE = '#39715e';
const AMBER = '#f6c466';
const BLUE = '#72c6e4';

function wrapDeg(v: number, n = 360): number {
  return ((v % n) + n) % n;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function fmtHdg(v: number): string {
  return String(Math.round(wrapDeg(v, 360)) % 360).padStart(3, '0');
}

function fmtSec(v: number): string {
  return String(Math.floor(Math.max(0, v)) % 60).padStart(2, '0');
}

function fmtClock(t: number): string {
  return `${fmtSec(t / 3600 + 8)}:${fmtSec(t / 60)}:${fmtSec(t)}`;
}

let sharedInlayMaskPromise: Promise<THREE.Texture | null> | null = null;
let sharedInlayMaskTex: THREE.Texture | null = null;
let sharedFallbackBlackTex: THREE.DataTexture | null = null;
let sharedTerrainCanvas: HTMLCanvasElement | null = null;

function getFallbackBlackTex(): THREE.DataTexture {
  if (!sharedFallbackBlackTex) {
    const data = new Uint8Array([0, 0, 0, 255]);
    const t = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
    t.needsUpdate = true;
    sharedFallbackBlackTex = t;
  }
  return sharedFallbackBlackTex;
}

function loadSharedInlayMask(): Promise<THREE.Texture | null> {
  if (sharedInlayMaskTex) return Promise.resolve(sharedInlayMaskTex);
  if (sharedInlayMaskPromise) return sharedInlayMaskPromise;
  if (typeof document === 'undefined') return Promise.resolve(null);

  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin('anonymous');
  const url = assetUrl('textures/b2_inlay_mask.png');
  sharedInlayMaskPromise = loader
    .loadAsync(url)
    .then((tex) => {
      tex.flipY = false;
      tex.anisotropy = 16;
      tex.colorSpace = THREE.NoColorSpace;
      tex.needsUpdate = true;
      sharedInlayMaskTex = tex;
      return tex;
    })
    .catch((err) => {
      console.warn('[Solaris B-2] Failed to load Nocturne inlay mask:', err);
      sharedInlayMaskPromise = null;
      return null;
    });
  return sharedInlayMaskPromise;
}

function getSharedTerrainCanvas(): HTMLCanvasElement | null {
  if (sharedTerrainCanvas) return sharedTerrainCanvas;
  if (typeof document === 'undefined') return null;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const px = ctx.createImageData(size, size);
  const bands: ReadonlyArray<readonly [number, number, number]> = [
    [1, 25, 111],
    [3, 59, 164],
    [20, 88, 60],
    [69, 131, 38],
    [150, 170, 51],
    [198, 181, 53],
    [214, 152, 45],
    [195, 108, 56],
    [230, 191, 128],
  ];
  const hash = (x: number, y: number): number => {
    let a = Math.imul(x, 10394271) ^ Math.imul(y, 41530333);
    a = Math.imul(a ^ (a >>> 14), 0x745d9f3b);
    return ((a ^ (a >>> 12)) >>> 0) / 4294967296 - 0.5;
  };
  const noise = (x: number, y: number): number => {
    const i = Math.floor(x);
    const j = Math.floor(y);
    let u = x - i;
    let v = y - j;
    u *= u * (3 - 2 * u);
    v *= v * (3 - 2 * v);
    return (hash(i, j) * (1 - u) + hash(i + 1, j) * u) * (1 - v) +
      (hash(i, j + 1) * (1 - u) + hash(i + 1, j + 1) * u) * v;
  };
  const buf = new Float32Array(size * size);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const x = i / size;
      const y = j / size;
      let n = 0;
      for (let k = 4, a = 0.415; k < size; k *= 2, a *= 0.66) n += noise(x * k, y * k) * a;
      const c = 0.43 + 0.55 * (1 - x) - y + 0.095 * Math.sin(7 * x) + 0.11 * Math.sin(11 * y) + n * 0.53;
      const lake = noise(x * 13, y * 7) + 0.15 * Math.sin(x * 60 + y * 5);
      buf[j * size + i] =
        (c < 0 && x > 0.94 - 0.47 * y + n * 0.56 + 0.038 * Math.sin(y * 21)) ||
        y > 0.945 + n * 0.3 ||
        lake > 0.14 + 2.7 * Math.max(0, 0.59 - x, y - 0.25)
          ? -0.4 + n
          : 0.03 + 0.86 * (1 - x) + n + 0.066 * Math.sin(30 * x + 6 * y);
    }
  }
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const idx = j * size + i;
      const h = buf[idx];
      const v = clamp(1.45 + h * 6.1, 0.02, 7.99);
      const relief = clamp(1 + (h - (buf[idx - size - 1] ?? h)) * 3, 0.64, 1.26);
      const a = Math.floor(v);
      const k = v - a;
      for (let t = 0; t < 3; t++) {
        px.data[idx * 4 + t] = (bands[a][t] * (1 - k) + bands[a + 1][t] * k) * (h < 0 ? 1 : relief);
      }
      px.data[idx * 4 + 3] = 255;
    }
  }
  ctx.putImageData(px, 0, 0);
  sharedTerrainCanvas = canvas;
  return canvas;
}

// ------------------------------------------------------------------ Canvas2D Flight Deck Painters (512x512)

function drawText(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  s: string | number,
  size = 14,
  color = INK,
  align: CanvasTextAlign = 'left',
): void {
  c.font = `600 ${size}px Consolas, "JetBrains Mono", Menlo, monospace`;
  c.textAlign = align;
  c.textBaseline = 'middle';
  c.fillStyle = color;
  c.fillText(String(s), x, y);
}

function drawPath(
  c: CanvasRenderingContext2D,
  pts: ReadonlyArray<readonly [number, number]>,
  color: string,
  width = 1,
  close = false,
): void {
  c.beginPath();
  for (let i = 0; i < pts.length; i++) {
    if (i === 0) c.moveTo(pts[i][0], pts[i][1]);
    else c.lineTo(pts[i][0], pts[i][1]);
  }
  if (close) c.closePath();
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke();
}

function drawRect(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string | CanvasGradient,
): void {
  c.fillStyle = color;
  c.fillRect(x, y, w, h);
}

function drawCircle(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  color: string,
  width = 1,
  start = 0,
  end = TAU,
): void {
  c.beginPath();
  c.arc(x, y, r, start, end);
  c.strokeStyle = color;
  c.lineWidth = width;
  c.stroke();
}

function drawWingSymbol(c: CanvasRenderingContext2D, x: number, y: number, angle = 0, s = 1, color = PALE): void {
  c.save();
  c.translate(x, y);
  c.rotate(angle);
  c.scale(s, s);
  drawPath(
    c,
    [
      [0, -10],
      [15, 5],
      [10, 8],
      [4, 4],
      [0, 8],
      [-4, 4],
      [-10, 8],
      [-15, 5],
    ],
    color,
    2.0,
    true,
  );
  c.restore();
}

const SOFTKEY_LABELS: Partial<Record<DisplayId, readonly [string, string, string, string]>> = {
  ATT: ['FD', 'UNITS', 'SYNC', 'BRT'],
  MAP: ['RANGE', 'LAYER', 'NEXT', 'GRID'],
  SYS: ['TREND', 'SCALE', 'PEAK', 'BRT'],
  WEATHER: ['SWEEP', 'RANGE', 'INTENS', 'GRID'],
  COMPASS: ['HDG-', 'HDG+', 'NEXT', 'ROSE'],
  BUS: ['LIGHT', 'TEST', 'PAGE', 'BRT'],
};

interface DeckRenderState {
  seconds: number;
  speedKt: number;
  altitudeFt: number;
  heading: number;
  pitch: number;
  bank: number;
  throttle: number;
  gear: number;
  mach: number;
  gLoad: number;
  boost: number;
  nearest: string;
}

function drawBaseHeader(c: CanvasRenderingContext2D, id: DisplayId): void {
  drawRect(c, 0, 0, 512, 512, '#060706');
  const menu = ['FUEL', 'LVL', 'ELEC', 'AIR', 'ENG'];
  const activeIdx: Partial<Record<DisplayId, number>> = {
    ATT: 1,
    WEATHER: 3,
    STATUS: 0,
    SYS: 4,
    COMPASS: 2,
    BUS: 2,
  };
  const k = activeIdx[id];
  if (k === undefined) return;
  for (let i = 0; i < menu.length; i++) {
    const x = 68 + i * 94;
    drawText(c, x, 22, menu[i], 16, k === i ? PALE : '#4ddc49', 'center');
    if (k === i) {
      drawPath(
        c,
        [
          [x - 35, 32],
          [x - 35, 7],
          [x + 35, 7],
          [x + 35, 32],
          [x - 35, 32],
        ],
        PALE,
        1.2,
      );
    }
  }
}

function drawSoftkeys(c: CanvasRenderingContext2D, id: DisplayId): void {
  const tags = SOFTKEY_LABELS[id];
  if (!tags) return;
  drawRect(c, 0, 474, 512, 38, '#050606');
  for (let i = 0; i < tags.length; i++) {
    drawText(c, 73 + i * 122, 490, tags[i], 15, i % 3 === 0 ? PALE : '#4cea4e', 'center');
  }
}

function paintAttitude(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  c.save();
  c.beginPath();
  c.rect(114, 111, 288, 262);
  c.clip();
  c.translate(258, 242);
  c.rotate(-s.bank * DEG);
  c.translate(0, clamp(s.pitch, -80, 80) * 5);
  drawRect(c, -500, -1300, 1000, 1300, '#4685bb');
  drawRect(c, -500, 0, 1000, 1300, '#9b5018');
  drawPath(
    c,
    [
      [-350, 0],
      [350, 0],
    ],
    PALE,
    2.3,
  );
  for (let a = -60; a <= 60; a += 5) {
    if (a === 0) continue;
    const y = -a * 5;
    const d = a % 10 === 0 ? 43 : 24;
    drawPath(
      c,
      [
        [-d, y],
        [-5, y],
      ],
      PALE,
      1.6,
    );
    drawPath(
      c,
      [
        [5, y],
        [d, y],
      ],
      PALE,
      1.6,
    );
    if (a % 10 === 0) drawText(c, -d - 6, y, Math.abs(a), 13, PALE, 'right');
  }
  c.restore();

  for (let i = -4; i <= 4; i++) {
    const a = (i * 10 - 90) * DEG;
    drawPath(
      c,
      [
        [258 + 103 * Math.cos(a), 242 + 103 * Math.sin(a)],
        [258 + (i % 3 ? 112 : 118) * Math.cos(a), 242 + (i % 3 ? 112 : 118) * Math.sin(a)],
      ],
      PALE,
      2,
    );
  }
  drawPath(
    c,
    [
      [252, 144],
      [258, 132],
      [264, 144],
      [252, 144],
    ],
    PALE,
    2,
  );
  drawPath(
    c,
    [
      [200, 240],
      [220, 240],
      [235, 252],
      [251, 240],
      [263, 240],
      [279, 252],
      [294, 240],
      [316, 240],
    ],
    '#ffe073',
    2.9,
  );
  drawCircle(c, 258, 240, 6, '#f1aec3', 1.8);

  const tapes: ReadonlyArray<readonly [number, number, string, number]> = [
    [72, s.speedKt, 'KT', 10],
    [438, s.altitudeFt, 'FT', 100],
  ];
  for (const [x, val, unit, step] of tapes) {
    drawText(c, x, 170, `${Math.round(val)}${unit}`, 15, INK, 'center');
    drawText(c, x, 238, Math.round(val), 22, PALE, 'center');
    for (let i = -4; i <= 4; i++) {
      if (Math.abs(i) < 2) continue;
      const yy = 238 + i * 16;
      drawRect(c, x + (x < 256 ? 29 : -33), yy, 4, 2, PALE);
      if (i % 4 === 0) drawText(c, x, yy, Math.round(val - i * step), 11, PALE, 'center');
    }
    drawPath(
      c,
      [
        [x - 24, 330],
        [x - 24, 395],
      ],
      INK,
      2,
    );
    drawText(c, x + 4, 360, (val / 100).toFixed(1), 13, INK, 'center');
  }
  for (let i = -1; i <= 1; i++) {
    const x = 256 + 83 * i;
    drawText(c, x, 68, fmtHdg(s.heading + i * 10), 16, INK, 'center');
    for (let j = -4; j <= 4; j++) {
      const t = x + j * 8.3;
      drawPath(
        c,
        [
          [t, j ? 81 : 77],
          [t, 89],
        ],
        INK,
        1.8,
      );
    }
  }
  drawPath(
    c,
    [
      [233, 53],
      [280, 53],
      [280, 78],
      [233, 78],
      [233, 53],
    ],
    PALE,
    1.4,
  );
  drawText(c, 90, 435, `M ${s.mach.toFixed(2)}`, 16, PALE, 'center');
  drawText(c, 414, 432, `${s.gLoad.toFixed(1)}G`, 15, INK, 'center');
  drawText(c, 256, 450, s.gear > 0.9 ? 'GEAR DOWN' : s.gear < 0.12 ? 'STEALTH CLEAN' : 'TRANSIT', 15, INK, 'center');
}

function paintWeatherHorizon(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  const cy = 255 + Math.sin(s.seconds * 0.42) * 3;
  c.save();
  c.beginPath();
  c.rect(8, 40, 496, 414);
  c.clip();
  c.translate(256, cy);
  c.rotate(-s.bank * DEG);
  c.translate(0, clamp(s.pitch, -70, 70) * 3);
  drawRect(c, -520, 24, 1040, 610, '#2a3338');
  for (let i = -7; i <= 7; i++) {
    const y = i * 33 + 18;
    if (i === 0) {
      drawPath(
        c,
        [
          [-255, y],
          [255, y],
        ],
        PALE,
        2,
      );
      continue;
    }
    drawText(c, -51, y, -i * 5, 13, PALE, 'right');
    for (const q of [-1, 1]) {
      drawPath(
        c,
        [
          [q * 45, y + 4],
          [q * 45, y],
          [q * 13, y],
        ],
        PALE,
        1.5,
      );
    }
  }
  c.restore();
  drawText(c, 256, 62, fmtHdg(s.heading), 20, PALE, 'center');
  drawText(c, 88, 210, Math.round(s.speedKt), 18, PALE, 'center');
  drawText(c, 410, 210, Math.round(s.altitudeFt), 17, PALE, 'center');
  drawCircle(c, 256, 245, 11, PALE, 2);
  drawPath(
    c,
    [
      [208, 245],
      [245, 245],
      [256, 229],
      [267, 245],
      [304, 245],
    ],
    PALE,
    2,
  );
}

function paintMap(c: CanvasRenderingContext2D, s: DeckRenderState, terrain: HTMLCanvasElement | null): void {
  drawRect(c, 0, 0, 512, 512, '#0d193c');
  c.save();
  c.beginPath();
  c.rect(0, 25, 512, 446);
  c.clip();
  if (terrain) {
    c.drawImage(terrain, 0, 25, 512, 446);
  }
  for (let i = 0; i < 5; i++) {
    drawPath(
      c,
      [
        [i * 112, 25],
        [i * 112, 466],
      ],
      'rgba(255,255,255,0.12)',
      1,
    );
    drawPath(
      c,
      [
        [0, 57 + i * 90],
        [512, 57 + i * 90],
      ],
      'rgba(255,255,255,0.12)',
      1,
    );
  }
  c.restore();
  const topTags = [
    `GS ${Math.round(s.speedKt)}`,
    `TRK ${fmtHdg(s.heading)}`,
    `M ${s.mach.toFixed(2)}`,
    s.nearest.slice(0, 6).toUpperCase(),
    'R 20NM',
  ];
  for (let i = 0; i < topTags.length; i++) {
    drawText(c, 10 + i * 100, 13, topTags[i], 12, i % 2 ? INK : PALE);
  }
  drawWingSymbol(c, 256, 260, s.heading * DEG, 1.35, '#faf0ad');
  drawText(c, 488, 453, '20 NM', 13, PALE, 'right');
}

function paintPower(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  const labels = ['CH', 'PCT', 'N1', 'N2', 'EGT', 'FLOW', 'P-A', 'P-B', 'T-A', 'T-B', 'VIB', 'DC', 'AC', 'LOAD', 'GEN'];
  const signals = [0, 78, 71, 89, 345, 1217, 44, 46, 56, 51, 1.1, 28, 113, 60, 81];
  const xs = [79, 163, 349, 433];
  const green = '#4dea56';
  drawRect(c, 0, 0, 512, 512, '#050605');
  for (let j = 0; j < 5; j++) {
    drawText(c, 51 + j * 102, 21, ['FUEL', 'LVL', 'ELEC', 'AIR', 'SYS'][j], 18, green, 'center');
  }
  drawPath(
    c,
    [
      [425, 4],
      [494, 4],
      [494, 37],
      [425, 37],
      [425, 4],
    ],
    PALE,
    1.5,
  );
  drawPath(
    c,
    [
      [26, 52],
      [486, 52],
      [486, 399],
      [26, 399],
      [26, 52],
    ],
    PALE,
    1.4,
  );
  for (let i = 0; i < 4; i++) {
    const xLine = xs[i] + (i % 2 ? 44 : -44);
    drawPath(
      c,
      [
        [xLine, 52],
        [xLine, 399],
      ],
      LINE,
      0.8,
    );
  }
  const pwr = 0.72 + s.throttle * 0.28 + s.boost * 0.14;
  for (let j = 0; j < labels.length; j++) {
    const y = 66 + 23 * j;
    drawText(c, 256, y, labels[j], 16, PALE, 'center');
    for (let i = 0; i < 4; i++) {
      const v = signals[j] * pwr + 0.6 * Math.sin(s.seconds * 0.75 + i * 0.62 + j * 0.7);
      drawText(c, xs[i], y, j === 0 ? `0${i + 1}` : v.toFixed(j === 10 ? 1 : 0), 19, j === 0 ? PALE : green, 'center');
    }
  }
  drawText(c, 20, 424, `4x F118-GE-100   ${s.boost > 0.1 ? 'OVERDRIVE' : 'STEALTH DRY'}`, 16, s.boost > 0.1 ? AMBER : green);
  drawText(c, 20, 450, `NOCTURNE 0328    ${fmtClock(s.seconds)}`, 16, green);
}

function paintCompass(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  c.save();
  c.translate(256, 251);
  c.rotate(-s.heading * DEG);
  for (let i = 0; i < 72; i++) {
    const a = i * 5 * DEG;
    const px = Math.sin(a);
    const py = -Math.cos(a);
    const major = i % 6 === 0;
    drawPath(
      c,
      [
        [px * (major ? 131 : 142), py * (major ? 131 : 142)],
        [px * 151, py * 151],
      ],
      major ? PALE : DIM,
      major ? 2 : 1,
    );
    if (major) {
      const n = i / 6;
      const card: Record<number, string> = { 0: 'N', 3: 'E', 6: 'S', 9: 'W' };
      drawText(c, px * 168, py * 168, card[n] ?? String(n * 3), 18, PALE, 'center');
    }
  }
  drawCircle(c, 0, 0, 151, LINE);
  drawCircle(c, 0, 0, 83, LINE);
  c.restore();
  drawWingSymbol(c, 256, 251, 0, 1.85, PALE);
  drawText(c, 24, 69, `TRK  ${fmtHdg(s.heading)}`, 18, PALE);
  drawText(c, 487, 69, s.nearest.slice(0, 8).toUpperCase(), 18, BLUE, 'right');
  drawText(c, 22, 443, `ALT  ${Math.round(s.altitudeFt)} FT`, 18, PALE);
  drawText(c, 489, 443, 'TRACK UP', 15, INK, 'right');
}

function paintStatus(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['AIRFRAME', 'B-2 SPIRIT'],
    ['EDITION', 'NOCTURNE R9'],
    ['GEAR', s.gear > 0.9 ? 'DOWN' : s.gear < 0.1 ? 'UP' : 'TRANSIT'],
    ['BOOST', s.boost > 0.1 ? 'ACTIVE' : 'STBY'],
    ['CLOCK', fmtClock(s.seconds)],
  ];
  for (let i = 0; i < rows.length; i++) {
    const q = 67 + i * 19;
    drawText(c, 31, q, rows[i][0], 14, PALE);
    drawText(c, 220, q, rows[i][1], 14, INK);
  }
  for (let j = 0; j < 4; j++) {
    const x = 58 + 126 * j;
    const y = 266;
    const n = Math.round(27 + j * 4 + 48 * s.throttle + 15 * s.boost + Math.cos(j * 4 + s.seconds * 0.7) * 2);
    drawPath(
      c,
      [
        [x, y - 75],
        [x, y + 49],
      ],
      INK,
      2,
    );
    drawText(c, x, y - 96, n, 16, INK, 'center');
    drawRect(c, x - 15, y + 38 - clamp(n, 0, 110), 14, 5, PALE);
    drawText(c, x, 344, `0${j + 1}`, 14, INK, 'center');
    drawPath(
      c,
      [
        [x - 15, 391],
        [x + 15, 391],
        [x + 15, 423],
        [x - 15, 423],
        [x - 15, 391],
      ],
      PALE,
      2,
    );
  }
}

function paintSystemBoard(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  drawRect(c, 0, 0, 512, 512, '#050606');
  for (let j = 0; j < 4; j++) {
    const x = 63 + j * 129;
    drawCircle(c, x, 80, 45, PALE, 2);
    drawText(c, x, 80, Math.round((0.54 + s.throttle * 0.39) * 100 + 3 * Math.sin(s.seconds * 0.7 + j * 0.9)), 21, PALE, 'center');
  }
  const ticks = ['CABIN', 'STEALTH', 'AVIONICS', 'CORE'];
  for (let i = 0; i < 4; i++) {
    const x = 64 + 128 * i;
    drawText(c, x, 163, ticks[i], 19, INK, 'center');
    drawPath(
      c,
      [
        [x, 196],
        [x, 243],
        [x + (i % 2 ? -32 : 32), 243],
        [x + (i % 2 ? -32 : 32), 312],
      ],
      PALE,
      2,
    );
    drawCircle(c, x, 196, 7, INK, 4);
    drawRect(c, x - 35, 317, 70, 81, '#090a0a');
    drawPath(
      c,
      [
        [x - 35, 317],
        [x + 35, 317],
        [x + 35, 398],
        [x - 35, 398],
        [x - 35, 317],
      ],
      PALE,
      2,
    );
    drawText(c, x, 357, 'ON', 22, PALE, 'center');
  }
  drawPath(
    c,
    [
      [42, 288],
      [469, 288],
    ],
    PALE,
    2,
  );
  drawText(c, 256, 435, `BUS LOAD  ${Math.round(78 + s.throttle * 18)} %`, 18, INK, 'center');
}

function paintUtilityLog(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  drawRect(c, 0, 0, 512, 512, '#050705');
  const ac = '#59ff5a';
  drawText(c, 256, 36, 'SOLARIS · NOCTURNE 0328', 24, ac, 'center');
  const rows: ReadonlyArray<readonly [string, string]> = [
    ['CLOCK', fmtClock(s.seconds)],
    ['SECTOR', s.nearest.slice(0, 9).toUpperCase()],
    ['MACH', s.mach.toFixed(2)],
    ['GEAR', s.gear > 0.5 ? 'DEPLOYED' : 'RETRACTED'],
    ['MODE', s.boost > 0.1 ? 'OVERDRIVE' : 'CRUISE'],
  ];
  for (let i = 0; i < rows.length; i++) {
    const y = 110 + i * 73;
    drawText(c, 16, y, `- ${rows[i][0]}`, 24, ac);
    drawText(c, 496, y, `${rows[i][1]} -`, 24, i === 1 ? AMBER : ac, 'right');
  }
}

function paintRibbons(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  drawRect(c, 0, 0, 512, 512, '#050505');
  const nodes: ReadonlyArray<readonly [string, boolean]> = [
    ['JNL', true],
    ['ILL', true],
    ['RAD', true],
    ['GEAR', s.gear > 0.5],
  ];
  for (let i = 0; i < 4; i++) {
    const x = 64 + i * 128;
    drawText(c, x, 36, nodes[i][0], 22, AMBER, 'center');
    drawText(c, x, 83, nodes[i][1] ? 'ON' : 'UP', 24, AMBER, 'center');
    drawPath(
      c,
      [
        [x - 43, 166],
        [x + 43, 166],
        [x + 43, 216],
        [x - 43, 216],
        [x - 43, 166],
      ],
      PALE,
      2,
    );
    drawText(c, x, 192, `0${i + 1}`, 22, PALE, 'center');
    drawCircle(c, x, 131, 7, nodes[i][1] ? INK : AMBER, 4);
    drawText(c, x, 428, ['01A', '01B', '02A', '02B'][i], 20, PALE, 'center');
    drawText(c, x, 475, nodes[i][1] ? 'LIVE' : 'STBY', 17, nodes[i][1] ? INK : AMBER, 'center');
  }
}

function paintStandbyClock(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  drawRect(c, 0, 0, 512, 512, '#070603');
  for (let j = 0; j < 2; j++) {
    const x = 128 + j * 256;
    for (let k = 0; k <= 24; k++) {
      const a = (0.8 + (k * 1.4) / 24) * Math.PI;
      const r = k % 3 === 0 ? 90 : 100;
      drawPath(
        c,
        [
          [x + r * Math.cos(a), 256 + 2 * r * Math.sin(a)],
          [x + 108 * Math.cos(a), 256 + 216 * Math.sin(a)],
        ],
        AMBER,
        k % 3 === 0 ? 4 : 2,
      );
    }
    drawText(c, x, 164, j === 0 ? 'TIME' : 'AIR', 33, AMBER, 'center');
    drawText(c, x, 255, j ? `${Math.round(s.speedKt)} KT` : fmtClock(s.seconds).slice(3), 42, '#ffdc99', 'center');
    drawText(c, x, 348, j ? `${fmtHdg(s.heading)}°` : 'SOL', 30, AMBER, 'center');
  }
}

function paintChronograph(c: CanvasRenderingContext2D, s: DeckRenderState): void {
  drawRect(c, 0, 0, 512, 512, '#060706');
  drawText(c, 28, 100, 'LOG 01', 42, INK);
  drawText(c, 477, 100, 'UTC', 42, AMBER, 'right');
  drawText(c, 256, 242, fmtClock(s.seconds), 72, PALE, 'center');
  for (let i = 0; i < 24; i++) {
    drawRect(c, 26 + i * 19, 354, 12, 43, i / 24 < 0.72 + 0.28 * s.throttle ? INK : DIM);
  }
  drawText(c, 26, 451, 'THRUST', 30, PALE);
  drawText(c, 482, 451, `${Math.round(s.throttle * 100)} %`, 32, INK, 'right');
}

// ------------------------------------------------------------------ Nocturne B-2 Controller

export class NocturneB2Controller {
  private readonly model: THREE.Object3D;
  private readonly mixer: THREE.AnimationMixer;
  private readonly gearAction: THREE.AnimationAction | null = null;
  private readonly sweepAction: THREE.AnimationAction | null = null;
  private readonly rollAction: THREE.AnimationAction | null = null;
  private readonly steerAction: THREE.AnimationAction | null = null;
  private readonly gearDuration: number;
  private readonly sweepDuration: number;
  private readonly rollDuration: number;
  private readonly steerDuration: number;

  private readonly inlayUniforms: {
    uB2Filament: { value: THREE.Texture };
    uB2Hue: { value: THREE.Color };
    uB2Moment: { value: number };
    uB2Fuel: { value: number };
    uB2Flash: { value: number };
    uB2TouchUv: { value: THREE.Vector2 };
    uB2Level: { value: number };
    uB2Theme: { value: number };
    uB2Twill: { value: THREE.Texture };
    uB2HasTwill: { value: number };
  };

  private readonly glassUniforms: {
    uB2Inside: { value: number };
    uB2TintMode: { value: number };
  };

  private readonly trimMats: Array<{ mat: THREE.MeshStandardMaterial; baseColor: THREE.Color }> = [];
  private readonly enamelMats: THREE.MeshStandardMaterial[] = [];
  private readonly exteriorCullNodes: Array<{ obj: THREE.Object3D; baseVisible: boolean }> = [];
  private observerNode: THREE.Object3D | null = null;
  private legsNode: THREE.Object3D | null = null;
  private readonly movingControls: MovingControl[] = [];
  private readonly cabinLights: THREE.PointLight[] = [];
  private readonly panels = new Map<DisplayId, DisplayPanel>();
  private readonly disposables: Array<{ dispose(): void }> = [];

  private readonly deckState: DeckRenderState = {
    seconds: 0,
    speedKt: 240,
    altitudeFt: 12000,
    heading: 284,
    pitch: 0,
    bank: 0,
    throttle: 0.45,
    gear: 1,
    mach: 0.42,
    gLoad: 1.0,
    boost: 0,
    nearest: 'EARTH',
  };

  private readonly tmpAxis = new THREE.Vector3();
  private readonly tmpRot = new THREE.Quaternion();
  private wheelSpin = 0;
  private insideWeight = 0;
  private insideOn = false;
  private skinId: JetSkinId = 'flame_phantom';
  private deckRefreshAccum = 99;
  private disposed = false;

  constructor(model: THREE.Object3D, animations: ReadonlyArray<THREE.AnimationClip>) {
    this.model = model;
    this.mixer = new THREE.AnimationMixer(model);

    const byName = new Map<string, THREE.AnimationClip>();
    for (const c of animations) byName.set(c.name, c);

    const gearClip = byName.get('GearDeploy');
    this.gearDuration = gearClip?.duration ?? 1;
    if (gearClip) {
      this.gearAction = this.mixer.clipAction(gearClip);
      this.gearAction.setLoop(THREE.LoopOnce, 1);
      this.gearAction.clampWhenFinished = true;
      this.gearAction.play();
      this.gearAction.paused = true;
      this.gearAction.time = this.gearDuration;
    }

    const sweepClip = byName.get('SurfaceSweep');
    this.sweepDuration = sweepClip?.duration ?? 2.5;
    if (sweepClip) {
      this.sweepAction = this.mixer.clipAction(sweepClip);
      this.sweepAction.setLoop(THREE.LoopOnce, 1);
      this.sweepAction.clampWhenFinished = true;
      this.sweepAction.play();
      this.sweepAction.paused = true;
      this.sweepAction.time = 0;
    }

    const rollClip = byName.get('WheelRoll');
    this.rollDuration = rollClip?.duration ?? 1;
    if (rollClip) {
      this.rollAction = this.mixer.clipAction(rollClip);
      this.rollAction.setLoop(THREE.LoopOnce, 1);
      this.rollAction.clampWhenFinished = true;
      this.rollAction.play();
      this.rollAction.paused = true;
      this.rollAction.time = 0;
    }

    const steerClip = byName.get('NoseSteer');
    this.steerDuration = steerClip?.duration ?? 1;
    if (steerClip) {
      this.steerAction = this.mixer.clipAction(steerClip);
      this.steerAction.setLoop(THREE.LoopOnce, 1);
      this.steerAction.clampWhenFinished = true;
      this.steerAction.play();
      this.steerAction.paused = true;
      this.steerAction.time = 0;
    }

    const fallbackTex = getFallbackBlackTex();
    this.inlayUniforms = {
      uB2Filament: { value: sharedInlayMaskTex ?? fallbackTex },
      uB2Hue: { value: new THREE.Color(0xffaa45) },
      uB2Moment: { value: 0 },
      uB2Fuel: { value: 0 },
      uB2Flash: { value: 10 },
      uB2TouchUv: { value: new THREE.Vector2(0.5, 0.5) },
      uB2Level: { value: 1.0 },
      uB2Theme: { value: 0 },
      uB2Twill: { value: fallbackTex },
      uB2HasTwill: { value: 0 },
    };

    this.glassUniforms = {
      uB2Inside: { value: 0 },
      uB2TintMode: { value: 1 },
    };

    // Pass 1: discover twill texture, skin/trim/glass/tire materials, crew, controls, and live displays
    const hullMats = new Set<THREE.MeshStandardMaterial>();
    const glassMats = new Set<THREE.MeshStandardMaterial>();
    const grainMats = new Set<THREE.MeshStandardMaterial>();
    const seenTrim = new Set<THREE.Material>();
    const seenEnamel = new Set<THREE.Material>();
    let twillMap: THREE.Texture | null = null;

    model.traverse((obj) => {
      const name = obj.name ?? '';
      if (name === 'Guest8_Observer') {
        this.observerNode = obj;
      } else if (name === 'Guest8_Legs') {
        this.legsNode = obj;
      }

      if (name.startsWith('SC_')) {
        const key = name.slice(3).toUpperCase();
        if (key === 'THROTTLE' || key === 'GEAR' || key === 'STICK_L' || key === 'STICK_R') {
          this.movingControls.push({
            obj,
            key,
            restQuat: obj.quaternion.clone(),
            angle: 0,
          });
        } else {
          // Micro cockpit buttons/knobs hidden outside cockpit for rock-solid exterior FPS
          this.exteriorCullNodes.push({ obj, baseVisible: obj.visible });
        }
      }

      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const rawMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];

      // Replace static LCD_* materials with live Canvas2D display panels (only when DOM canvas is available)
      let replacedAny = false;
      const nextMats = rawMats.map((m) => {
        const mn = m?.name ?? '';
        const lcdMatch = /^LCD_(STATUS|ATT|MAP|SYS|WEATHER|COMPASS|BUS|LOG|RIBBON|CLOCK|AUX)(?:[._ ]\d+)?$/i.exec(mn);
        if (lcdMatch && typeof document !== 'undefined') {
          const panel = this.ensureDisplayPanel(lcdMatch[1].toUpperCase() as DisplayId);
          if (panel) {
            replacedAny = true;
            return panel.material;
          }
        }
        return m;
      });
      if (replacedAny) {
        mesh.material = Array.isArray(mesh.material) ? nextMats : nextMats[0];
      }

      for (const m of nextMats) {
        const sm = m as THREE.MeshStandardMaterial;
        if (!sm) continue;
        const mn = sm.name ?? '';
        // Mark all B-2 materials so generic fighter JetMaterials doesn't overwrite Nocturne shaders
        sm.userData.solarisB2Native = true;

        if (mn.includes('twill under satin') && sm.map) {
          twillMap = sm.map;
        }
        if (/^Graphite • (upper|lower)$/.test(mn)) {
          hullMats.add(sm);
        }
        if (mn.includes('smoked glazing')) {
          mesh.castShadow = false;
          glassMats.add(sm);
        }
        if (
          !seenTrim.has(sm) &&
          /Nocturne|honey|pale gold|champagne|Ottone|[Ss]addle|[Bb]urnished|[Ff]iligree|[Gg]ilt|[Cc]uoio/i.test(mn)
        ) {
          seenTrim.add(sm);
          this.trimMats.push({ mat: sm, baseColor: sm.color.clone() });
        }
        if (!seenEnamel.has(sm) && mn.includes('yellow enamel')) {
          seenEnamel.add(sm);
          this.enamelMats.push(sm);
        }
        if (/graphite vulcanite|worn contact|warm epoxy|warm silver/.test(mn)) {
          grainMats.add(sm);
        }
      }
    });

    if (twillMap) {
      this.inlayUniforms.uB2Twill.value = twillMap;
      this.inlayUniforms.uB2HasTwill.value = 1;
    }

    // Patch Graphite • upper & Graphite • lower with Nocturne carbon weave + gold/colored filigree inlay + click ripple
    for (const mat of hullMats) {
      this.patchHullInlayMaterial(mat, mat.name === 'Graphite • upper');
    }

    // Patch smoked stealth canopy glazing (reflective exterior -> crystal-clear tinted interior)
    for (const mat of glassMats) {
      this.patchCanopyGlazing(mat);
    }

    // Patch tires & cast gear metalwork with subtle close-up patina grain
    for (const mat of grainMats) {
      this.patchHardwareGrain(mat);
    }

    // Warm subtle cabin fill lights (active strictly inside cockpit/GoPro)
    const flood = new THREE.PointLight(0xffebca, 0, 3.2, 1.6);
    flood.position.set(0.05, 1.75, 5.6);
    const leftRead = new THREE.PointLight(0xffe5bc, 0, 2.0, 1.7);
    leftRead.position.set(0.88, 1.60, 5.38);
    const rightRead = new THREE.PointLight(0xd4eaff, 0, 2.0, 1.7);
    rightRead.position.set(-0.88, 1.60, 5.38);
    model.add(flood, leftRead, rightRead);
    this.cabinLights.push(flood, leftRead, rightRead);

    // Load 253 KB Nocturne bevel-foil mask asynchronously & bind immediately on arrival
    void loadSharedInlayMask().then((tex) => {
      if (this.disposed || !tex) return;
      this.inlayUniforms.uB2Filament.value = tex;
    });

    this.setInsideView(false, 0);
    this.setSkin(this.skinId);
    this.mixer.update(0);
    this.paintAllDisplays();
  }

  private ensureDisplayPanel(id: DisplayId): DisplayPanel | null {
    const existing = this.panels.get(id);
    if (existing) return existing;
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return null;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.flipY = false;
    texture.generateMipmaps = true;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.anisotropy = 8;

    const material = new THREE.MeshStandardMaterial({
      name: `LIVE_${id}`,
      color: 0x030403,
      emissive: 0xffffff,
      emissiveMap: texture,
      emissiveIntensity: 1.05,
      roughness: 0.36,
      metalness: 0.06,
      toneMapped: false,
      envMapIntensity: 0.1,
    });
    material.userData.solarisB2Native = true;

    const panel: DisplayPanel = { id, canvas, ctx, texture, material };
    this.panels.set(id, panel);
    this.disposables.push(texture, material);
    return panel;
  }

  private patchHullInlayMaterial(mat: THREE.MeshStandardMaterial, isUpper: boolean): void {
    const prevCompile = mat.onBeforeCompile;
    mat.customProgramCacheKey = () => `solaris-b2-nocturne-v1-${isUpper ? 'up' : 'lo'}`;
    mat.onBeforeCompile = (shader, renderer) => {
      prevCompile?.call(mat, shader, renderer);
      Object.assign(shader.uniforms, this.inlayUniforms);

      shader.fragmentShader =
        /* glsl */ `
uniform sampler2D uB2Filament;
uniform sampler2D uB2Twill;
uniform float uB2HasTwill;
uniform float uB2Moment;
uniform float uB2Flash;
uniform float uB2Level;
uniform float uB2Fuel;
uniform float uB2Theme;
uniform vec3 uB2Hue;
uniform vec2 uB2TouchUv;
` + shader.fragmentShader;

      if (isUpper) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <metalnessmap_fragment>',
          /* glsl */ `
#include <metalnessmap_fragment>
if (uB2HasTwill > 0.5) {
  float b2Strip = smoothstep(0.26, 0.305, metalnessFactor) * (1.0 - smoothstep(0.325, 0.355, metalnessFactor));
  vec2 b2WeaveUv = vMapUv * vec2(54.0, 23.6) / 0.22;
  float b2Thread = texture2D(uB2Twill, b2WeaveUv).g - 0.026;
  diffuseColor.rgb *= 1.0 + b2Strip * clamp(b2Thread * 2.5, -0.043, 0.043);
  roughnessFactor = clamp(roughnessFactor - b2Strip * b2Thread * 0.9, 0.21, 1.0);
}
`,
        );
      }

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        /* glsl */ `
{
  float b2Foil = texture2D(uB2Filament, vMapUv).r;
  vec2 b2Pin = (vMapUv - 0.5) * vec2(2.0, 0.875);
  float b2LineT = length(b2Pin * vec2(1.0, 1.24));
  float b2Sig = fract(uB2Moment * 0.17 - b2LineT * 0.72);
  float b2Sweep = pow(max(0.0, sin(3.14159265 * b2Sig)), 19.0);
  float b2SparkDist = length((vMapUv - uB2TouchUv) * vec2(2.0, 0.875));
  float b2Ripple = exp(-86.0 * abs(b2SparkDist - uB2Flash * 0.86)) * max(0.0, 1.0 - 0.48 * uB2Flash);
  float b2Zone = smoothstep(0.018, 0.15, b2Foil);
  float b2Gold = smoothstep(0.047, 0.30, diffuseColor.r - diffuseColor.b);
  outgoingLight = mix(
    outgoingLight,
    outgoingLight.bgr * 0.42 + uB2Hue * length(outgoingLight) * 0.78,
    uB2Theme * max(b2Zone, b2Gold)
  );
  outgoingLight += uB2Hue * b2Foil * (
    uB2Level * (0.18 + 0.06 * sin(uB2Moment * 1.9 + b2LineT * 22.0) + b2Sweep * (1.45 + uB2Fuel * 3.1))
    + b2Ripple * 5.2
  );
  outgoingLight += uB2Hue * max(0.0, b2Ripple * 0.18) * max(uB2Level, 0.35);
  vec3 b2SpecDir = inverseTransformDirection(reflect(-normalize(vViewPosition), normal), viewMatrix);
  float b2StripAng = abs(dot(b2SpecDir, normalize(vec3(0.42, 0.72, 0.56))) - 0.42);
  float b2Sheen = exp(-b2StripAng * b2StripAng * 134.0) * 0.048 + exp(-b2StripAng * b2StripAng * 1600.0) * 0.042;
  outgoingLight += b2Sheen * vec3(0.76, 0.89, 1.0) * (1.0 - b2Zone * 0.72);
}
#include <opaque_fragment>
`,
      );
    };
    mat.needsUpdate = true;
  }

  private patchCanopyGlazing(mat: THREE.MeshStandardMaterial): void {
    mat.transparent = true;
    mat.depthWrite = false;
    mat.side = THREE.DoubleSide;
    mat.roughness = 0.072;
    mat.metalness = 0.18;
    mat.envMapIntensity = 1.25;
    mat.customProgramCacheKey = () => 'solaris-b2-canopy-glass-v1';
    const prevCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, renderer) => {
      prevCompile?.call(mat, shader, renderer);
      Object.assign(shader.uniforms, this.glassUniforms);
      shader.fragmentShader =
        /* glsl */ `
uniform float uB2Inside;
uniform float uB2TintMode;
` +
        shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          /* glsl */ `
{
  float b2Grazing = pow(1.0 - clamp(abs(dot(normalize(vViewPosition), normal)), 0.0, 1.0), 3.0);
  vec3 b2GlassCol = uB2TintMode > 1.5
    ? vec3(0.11, 0.085, 0.032)
    : (uB2TintMode > 0.5 ? vec3(0.024, 0.040, 0.052) : vec3(0.032, 0.056, 0.072));
  float b2Refl = (0.42 + b2Grazing * 0.68) * (1.0 - 0.62 * uB2Inside);
  outgoingLight = mix(b2GlassCol, outgoingLight, b2Refl);
  float extAlpha = uB2TintMode > 1.5 ? (0.62 + b2Grazing * 0.30) : (uB2TintMode > 0.5 ? (0.56 + b2Grazing * 0.32) : (0.34 + b2Grazing * 0.34));
  float intAlpha = 0.032 + b2Grazing * 0.085;
  diffuseColor.a = mix(extAlpha, intAlpha, uB2Inside);
}
#include <opaque_fragment>
`,
        );
    };
    mat.needsUpdate = true;
  }

  private patchHardwareGrain(mat: THREE.MeshStandardMaterial): void {
    const isTire = /vulcanite|worn contact/.test(mat.name);
    if (isTire) mat.color.multiplyScalar(1.22);
    mat.customProgramCacheKey = () => (isTire ? 'solaris-b2-rubber-r7' : 'solaris-b2-cast-r7');
    const prevCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, renderer) => {
      prevCompile?.call(mat, shader, renderer);
      shader.vertexShader =
        'varying vec3 vB2PartP;\n' +
        shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvB2PartP = position;');
      shader.fragmentShader =
        /* glsl */ `
varying vec3 vB2PartP;
float b2Fibers(vec3 v) {
  vec3 p = fract(v * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float b2Grain7(vec3 p) {
  vec3 q = floor(p);
  vec3 t = smoothstep(0.0, 1.0, fract(p));
  return mix(
    mix(mix(b2Fibers(q), b2Fibers(q + vec3(1,0,0)), t.x), mix(b2Fibers(q + vec3(0,1,0)), b2Fibers(q + vec3(1,1,0)), t.x), t.y),
    mix(mix(b2Fibers(q + vec3(0,0,1)), b2Fibers(q + vec3(1,0,1)), t.x), mix(b2Fibers(q + vec3(0,1,1)), b2Fibers(q + vec3(1,1,1)), t.x), t.y),
    t.z
  );
}
` +
        shader.fragmentShader.replace(
          '#include <roughnessmap_fragment>',
          /* glsl */ `
#include <roughnessmap_fragment>
{
  float b2Pat = b2Grain7(vB2PartP * 32.0) * 0.65 + b2Grain7(vB2PartP * 105.0) * 0.35;
  float b2Por = b2Grain7(vB2PartP * 409.0);
  float b2Fall = 1.0 - smoothstep(4.0, 12.0, length(vViewPosition));
  diffuseColor.rgb *= 1.0 + b2Fall * ((b2Pat - 0.5) * ${isTire ? '0.46' : '0.31'} + (b2Por - 0.5) * 0.19);
  roughnessFactor = clamp(roughnessFactor + b2Fall * (0.12 * (b2Pat - 0.5) + 0.09 * (b2Por - 0.5)), 0.15, 0.98);
}
`,
        );
    };
    mat.needsUpdate = true;
  }

  public setSkin(skinId: JetSkinId): void {
    this.skinId = skinId;
    const p = SKIN_PALETTES[skinId] ?? SKIN_PALETTES.flame_phantom;
    this.inlayUniforms.uB2Hue.value.setHex(p.hueHex);
    this.inlayUniforms.uB2Theme.value = p.theme;
    this.inlayUniforms.uB2Level.value = p.level;
    for (const { mat, baseColor } of this.trimMats) {
      mat.color.copy(baseColor).lerp(this.inlayUniforms.uB2Hue.value, 0.41 * p.theme);
    }
    this.pulse();
  }

  public setCanopyTint(tint: CanopyTintId): void {
    this.glassUniforms.uB2TintMode.value = tint === 'gold' ? 2 : tint === 'smoked' ? 1 : 0;
  }

  public setInsideView(on: boolean, blendWeight = on ? 1 : 0): void {
    this.insideOn = on;
    this.insideWeight = clamp(blendWeight, 0, 1);
    this.glassUniforms.uB2Inside.value = this.insideWeight;
    const showCabinDetail = on || this.insideWeight > 0.08;

    if (this.observerNode) {
      // Keep the mission commander in the right seat visible in cockpit, GoPro, and exterior!
      this.observerNode.visible = true;
    }
    if (this.legsNode) {
      // Hide pilot foreground legs in first-person cockpit so camera never clips inside suit knees
      this.legsNode.visible = !showCabinDetail;
    }
    for (let i = 0; i < this.exteriorCullNodes.length; i++) {
      const entry = this.exteriorCullNodes[i];
      entry.obj.visible = showCabinDetail && entry.baseVisible;
    }

    const lightScale = showCabinDetail ? 1 : 0;
    if (this.cabinLights[0]) this.cabinLights[0].intensity = 1.45 * lightScale;
    if (this.cabinLights[1]) this.cabinLights[1].intensity = 0.52 * lightScale;
    if (this.cabinLights[2]) this.cabinLights[2].intensity = 0.28 * lightScale;

    if (showCabinDetail) {
      this.deckRefreshAccum = 99;
    }
  }

  /** Trigger a luminous Nocturne wave rippling across the 52.4 m wings (from click point or centre). */
  public pulse(localJetPos?: THREE.Vector3): void {
    if (localJetPos) {
      // Map Solaris jet-local XZ (x in [-26.21..26.21], z in [-10.52..10.52]) into upper/lower wing UV space
      const u = clamp(0.5 - localJetPos.x / 52.42, 0.05, 0.95);
      const v = clamp(0.5 + localJetPos.z / 21.04, 0.05, 0.95);
      this.inlayUniforms.uB2TouchUv.value.set(u, v);
    } else {
      this.inlayUniforms.uB2TouchUv.value.set(0.5, 0.5);
    }
    this.inlayUniforms.uB2Flash.value = 0;
  }

  public syncTelemetry(t: JetTelemetry): void {
    const s = this.deckState;
    s.speedKt = (t.iasMps ?? t.speedMps ?? 0) * 1.94384;
    s.altitudeFt = (t.altitudeMslM ?? t.altKm * 1000) * 3.28084;
    s.heading = wrapDeg(t.headingDeg ?? 0);
    s.pitch = t.pitchDeg ?? 0;
    s.bank = t.rollDeg ?? 0;
    s.throttle = clamp(t.throttle ?? 0, 0, 1);
    s.gear = clamp(t.surfaces?.gear ?? (t.gearDown ? 1 : 0), 0, 1);
    s.mach = t.mach ?? 0;
    s.gLoad = t.gLoad ?? 1;
    s.boost = clamp(t.boost ?? 0, 0, 1);
    s.nearest = t.nearest || 'EARTH';
  }

  public update(input: NocturneB2VisualInput): void {
    const dt = clamp(input.dt, 0, 0.12);
    const power = clamp(input.throttle, 0, 1);
    const boost = clamp(input.boost, 0, 1);
    const dusk = clamp(input.darkness, 0, 1);

    // 1. Advance animated bevel-foil inlay, trim glow & enamel medallion shimmer
    this.inlayUniforms.uB2Moment.value += dt * (1 + power * 0.45 + boost * 1.15);
    this.inlayUniforms.uB2Flash.value = Math.min(20, this.inlayUniforms.uB2Flash.value + dt);
    this.inlayUniforms.uB2Fuel.value = power + boost * 0.65;

    const mom = this.inlayUniforms.uB2Moment.value;
    const flash = this.inlayUniforms.uB2Flash.value;
    const lvl = this.inlayUniforms.uB2Level.value;
    const trimIntensity = lvl * (0.048 + dusk * 0.14) * (0.7 + 0.29 * Math.sin(mom * 2.0) + 2.6 * Math.exp(-3.0 * flash));
    for (let i = 0; i < this.trimMats.length; i++) {
      const m = this.trimMats[i].mat;
      if (m.emissive) {
        m.emissive.copy(this.inlayUniforms.uB2Hue.value);
        m.emissiveIntensity = trimIntensity;
      }
    }

    const palette = SKIN_PALETTES[this.skinId] ?? SKIN_PALETTES.flame_phantom;
    const enamelGlow = palette.enamelActive ? (0.045 + dusk * 0.25) * (0.72 + 0.28 * Math.sin(input.timeSec * 1.5)) : 0;
    for (let i = 0; i < this.enamelMats.length; i++) {
      const em = this.enamelMats[i];
      em.emissive.setHex(0xffb400);
      em.emissiveIntensity = enamelGlow;
    }

    // 2. Drive the 4 native GLB AnimationClips cleanly from Solaris flight/hangar state
    if (this.gearAction) {
      this.gearAction.time = clamp(input.gear, 0, 1) * this.gearDuration;
    }
    if (this.sweepAction) {
      const rollVal = clamp(input.cmdRoll + 0.24 * input.cmdPitch, -1, 1);
      const tSweep =
        rollVal >= 0
          ? rollVal * Math.min(1.0, this.sweepDuration * 0.5)
          : this.sweepDuration + rollVal * Math.max(0.2, this.sweepDuration - 2.125);
      this.sweepAction.time = clamp(tSweep, 0, this.sweepDuration);
    }
    if (this.rollAction) {
      if (input.onGround && Math.abs(input.groundSpeedMs) > 0.1) {
        this.wheelSpin = (this.wheelSpin + dt * input.groundSpeedMs * 0.3) % 1;
        if (this.wheelSpin < 0) this.wheelSpin += 1;
      }
      this.rollAction.time = this.wheelSpin * this.rollDuration;
    }
    if (this.steerAction) {
      const steerVal = clamp(input.cmdYaw + input.cmdRoll * 0.65, -1, 1);
      const steerFrac = steerVal > 0 ? 0.32 * steerVal : steerVal < 0 ? 1 + steerVal * 0.3 : 0;
      this.steerAction.time = clamp(steerFrac, 0, 1) * this.steerDuration;
    }
    this.mixer.update(0);

    // 3. Animate physical 3D flightdeck throttle, twin sticks & gear lever
    this.deckState.seconds += dt;
    this.deckState.throttle = power;
    this.deckState.gear = clamp(input.gear, 0, 1);
    this.deckState.boost = boost;

    if (this.insideOn || this.insideWeight > 0.08) {
      const k = dt > 0 ? 1 - Math.exp(-14 * dt) : 1;
      for (let i = 0; i < this.movingControls.length; i++) {
        const mc = this.movingControls[i];
        let targetAngle = 0;
        if (mc.key === 'THROTTLE') {
          targetAngle = (power - 0.22) * -0.95;
          this.tmpAxis.set(1, 0, 0);
        } else if (mc.key === 'GEAR') {
          targetAngle = (1 - this.deckState.gear) * -0.71;
          this.tmpAxis.set(1, 0, 0);
        } else {
          targetAngle = clamp(input.cmdRoll, -1, 1) * 0.32;
          this.tmpAxis.set(0, 0, 1);
        }
        mc.angle += (targetAngle - mc.angle) * k;
        this.tmpRot.setFromAxisAngle(this.tmpAxis, mc.angle);
        mc.obj.quaternion.copy(mc.restQuat).multiply(this.tmpRot);
      }

      // Repaint 11 live flightdeck displays at ~10 Hz strictly while in cockpit/GoPro
      this.deckRefreshAccum += dt;
      if (this.deckRefreshAccum >= 0.1) {
        this.deckRefreshAccum = 0;
        this.paintAllDisplays();
      }
    }
  }

  private paintAllDisplays(): void {
    if (this.panels.size === 0) return;
    const terrain = getSharedTerrainCanvas();
    const s = this.deckState;
    for (const [id, panel] of this.panels) {
      const c = panel.ctx;
      c.save();
      c.setTransform(1, 0, 0, 1, 0, 0);
      drawBaseHeader(c, id);
      switch (id) {
        case 'ATT':
          paintAttitude(c, s);
          break;
        case 'WEATHER':
          paintWeatherHorizon(c, s);
          break;
        case 'MAP':
          paintMap(c, s, terrain);
          break;
        case 'SYS':
          paintPower(c, s);
          break;
        case 'COMPASS':
          paintCompass(c, s);
          break;
        case 'STATUS':
          paintStatus(c, s);
          break;
        case 'BUS':
          paintSystemBoard(c, s);
          break;
        case 'LOG':
          paintUtilityLog(c, s);
          break;
        case 'RIBBON':
          paintRibbons(c, s);
          break;
        case 'CLOCK':
          paintStandbyClock(c, s);
          break;
        case 'AUX':
          paintChronograph(c, s);
          break;
      }
      drawSoftkeys(c, id);
      c.restore();
      panel.texture.needsUpdate = true;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.mixer.stopAllAction();
    this.mixer.uncacheRoot(this.model);
    for (const l of this.cabinLights) {
      l.removeFromParent();
    }
    this.cabinLights.length = 0;
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
    this.panels.clear();
  }
}
