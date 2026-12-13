import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { assetUrl } from '../utils/assetUrl';
import type { CockpitLayout } from './CockpitControls';
import {
  buildAirframeEnvelope,
  defaultAirframeEnvelope,
  type AirframeEnvelope,
} from './ChaseFraming';
import { createJetSurfaceState, type JetAirframeId, type JetSurfaceState, type JetTelemetry } from './JetTelemetry';
import { NocturneB2Controller } from './NocturneB2Module';
import {
  JET_SKIN_BY_ID,
  chosenCanopyTint,
  chosenHoloAura,
  chosenJetSkin,
  type CanopyTintId,
  type JetSkinId,
} from './JetSkins';

/** Optional real-time aerodynamic and surface telemetry fed from FlightModel / JetController. */
export interface JetVisualState {
  /** Frame step (s) for surface actuator lag smoothing and vapor advection. */
  dt?: number;
  /** Target aerodynamic surface deflections, airbrake, gear, and iris state. */
  surfaces?: JetSurfaceState;
  /** Angle of attack (deg) driving over-wing/LERX condensation sheet intensity. */
  aoaDeg?: number;
  /** True airspeed (m/s) driving airflow advection & reactive skin animation. */
  airspeedMps?: number;
  /** Current Mach number for transonic vapor surge. */
  mach?: number;
  /** Normal load factor (G) driving subtle outboard wing aeroelastic flex. */
  gLoad?: number;
  /** Relative atmospheric density [0..1] (0 in vacuum). */
  airDensity?: number;
  /** Dynamic pressure (Pa). */
  qPa?: number;
  /** Discrete afterburner zone [0..3]. */
  abStage?: 0 | 1 | 2 | 3;
  /** Normalized boost / afterburner surge [0..1]. */
  boost?: number;
  /** Ambient darkness factor [0..1] boosting emissive skin details at night. */
  ambientDarkness?: number;
  /** Angular maneuver jerk [0..1+] exciting living flame turbulence. */
  maneuverJerk?: number;
  /** Live environment bounce tint hex driving world-reactive clearcoat/nebula highlights. */
  worldTintHex?: number;
  /** Weight-on-wheels flag for oleo strut compression and taxi light glow. */
  onGround?: boolean;
  /** Forward ground roll speed (m/s). */
  groundSpeedMs?: number;
}

/**
 * The Solaris jet, SX-1 "Kestrel": an original single-seat interceptor built from code, in metres.
 * The nose points down -Z and the canopy up +Y, matching the flight model and a three.js camera.
 *
 * Fuselage and canopy are lofted from superellipse cross-sections (a chined, blended body); wings,
 * fins and stabilators are extruded planforms. One panel-line texture (painted on a canvas, tiled
 * every 4 m) drives the colour variation, roughness and bump of the coating, so the jet catches
 * the Sun and the reflection of the world below like a real airframe.
 */

export const JET_LENGTH_M = 17.2;

interface Station {
  z: number;
  /** Half width. */
  w: number;
  /** Height above / below the centre line. */
  top: number;
  bot: number;
  /** Centre line height. */
  y: number;
  /** Superellipse exponent: 2 is an ellipse, higher is boxier (a chine). */
  n: number;
}

const FUSELAGE: Station[] = [
  { z: -9.0, w: 0.015, top: 0.015, bot: 0.015, y: 0.0, n: 2.0 },
  { z: -8.4, w: 0.24, top: 0.2, bot: 0.15, y: 0.02, n: 2.2 },
  { z: -7.2, w: 0.55, top: 0.44, bot: 0.34, y: 0.05, n: 2.5 },
  { z: -5.6, w: 0.86, top: 0.66, bot: 0.5, y: 0.07, n: 2.7 },
  { z: -3.6, w: 1.08, top: 0.76, bot: 0.6, y: 0.05, n: 2.9 },
  { z: -1.4, w: 1.5, top: 0.7, bot: 0.66, y: 0.0, n: 3.3 },
  { z: 1.4, w: 1.72, top: 0.62, bot: 0.66, y: 0.0, n: 3.5 },
  { z: 4.0, w: 1.58, top: 0.56, bot: 0.6, y: 0.0, n: 3.5 },
  { z: 6.2, w: 1.3, top: 0.48, bot: 0.52, y: 0.0, n: 3.1 },
  { z: 7.5, w: 1.12, top: 0.43, bot: 0.47, y: 0.0, n: 2.9 },
];

const signPow = (v: number, p: number): number => Math.sign(v) * Math.pow(Math.abs(v), p);

/** Loft a closed tube through the stations (capped at the tail). UVs are in metres. */
function loft(stations: Station[], radial = 64): THREE.BufferGeometry {
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let s = 0; s < stations.length; s++) {
    const st = stations[s];
    const e = 2 / st.n;
    let arc = 0;
    let px = 0;
    let py = 0;
    for (let i = 0; i <= radial; i++) {
      const a = (i / radial) * Math.PI * 2;
      const c = Math.cos(a);
      const sn = Math.sin(a);
      const x = st.w * signPow(c, e);
      const y = st.y + (sn >= 0 ? st.top : st.bot) * signPow(sn, e);
      if (i > 0) arc += Math.hypot(x - px, y - py);
      px = x;
      py = y;
      pos.push(x, y, st.z);
      uv.push(arc, st.z);
    }
  }
  const row = radial + 1;
  for (let s = 0; s < stations.length - 1; s++) {
    for (let i = 0; i < radial; i++) {
      const a = s * row + i;
      const b = a + row;
      idx.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  // Tail cap
  const last = stations[stations.length - 1];
  const centre = pos.length / 3;
  pos.push(0, last.y, last.z);
  uv.push(0, last.z);
  const base = (stations.length - 1) * row;
  for (let i = 0; i < radial; i++) idx.push(base + i, centre, base + i + 1);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** A flat planform (points in x, z) extruded to a thin bevelled panel lying in the XZ plane. */
function planform(points: Array<[number, number]>, thickness: number, bevel: number): THREE.BufferGeometry {
  const shape = new THREE.Shape(points.map(([x, z]) => new THREE.Vector2(x, z)));
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 3,
    curveSegments: 4,
  });
  // Shape (x, s) extruded along +depth → (x, -depth, s): the planform lies flat, s becomes z
  g.rotateX(Math.PI / 2);
  g.translate(0, thickness / 2, 0);
  g.computeVertexNormals();
  return g;
}

/** A fin: planform in (z, height), extruded across x, standing up. */
function fin(points: Array<[number, number]>, thickness: number, bevel: number): THREE.BufferGeometry {
  const shape = new THREE.Shape(points.map(([z, h]) => new THREE.Vector2(z, h)));
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 3,
    curveSegments: 4,
  });
  // (a, b, c) → (-c, b, a): a along z, b up, depth across x
  g.rotateY(-Math.PI / 2);
  g.translate(thickness / 2, 0, 0);
  g.computeVertexNormals();
  return g;
}

/** Shared panel-line texture trio so multiple JetModel instances (player + AI traffic) never resynthesize 1024px canvases. */
let sharedPanelTextures: { color: THREE.CanvasTexture; rough: THREE.CanvasTexture; bump: THREE.CanvasTexture } | null = null;
/** Shared GLB ArrayBuffer download cache so AI traffic jets reuse the exact downloaded SU-30 / Gripen binary without refetching. */
const sharedGlbBufferCache = new Map<string, Promise<ArrayBuffer>>();
let sharedDracoLoader: DRACOLoader | null = null;

/** Shared same-origin Draco WASM decoder pool for player, hangar, and AI bot GLB loads. */
export function getSharedDracoLoader(): DRACOLoader {
  if (!sharedDracoLoader) {
    const base = (
      (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) ||
      '/'
    ).replace(/\/?$/, '/');
    sharedDracoLoader = new DRACOLoader();
    sharedDracoLoader.setDecoderPath(`${base}draco/`);
  }
  return sharedDracoLoader;
}

export function fetchCachedGlbBuffer(url: string): Promise<ArrayBuffer> {
  const cached = sharedGlbBufferCache.get(url);
  if (cached) return cached;
  const pending = fetch(url, { priority: 'high' } as RequestInit)
    .then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status} loading airframe ${url}`);
      const buf = await res.arrayBuffer();
      const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
      if (buf.byteLength < 12 || head[0] !== 0x67 || head[1] !== 0x6c || head[2] !== 0x54 || head[3] !== 0x46) {
        throw new Error(`Invalid glTF binary response for ${url} (${buf.byteLength} bytes)`);
      }
      return buf;
    })
    .catch((err) => {
      sharedGlbBufferCache.delete(url);
      throw err;
    });
  sharedGlbBufferCache.set(url, pending);
  return pending;
}

/** Panel lines, access hatches and rivets for the coating, one 4 m tile. */
function panelTextures(): { color: THREE.CanvasTexture; rough: THREE.CanvasTexture; bump: THREE.CanvasTexture } {
  if (sharedPanelTextures) return sharedPanelTextures;
  const S = 1024;
  const mk = (): [HTMLCanvasElement, CanvasRenderingContext2D] => {
    const c = document.createElement('canvas');
    c.width = c.height = S;
    return [c, c.getContext('2d') as CanvasRenderingContext2D];
  };
  const [cc, cx] = mk();
  const [rc, rx] = mk();
  const [bc, bx] = mk();
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);

  cx.fillStyle = '#7f8790';
  cx.fillRect(0, 0, S, S);
  rx.fillStyle = '#8a8a8a';
  rx.fillRect(0, 0, S, S);
  bx.fillStyle = '#808080';
  bx.fillRect(0, 0, S, S);

  // Large panels, each a slightly different shade of the coating
  const cols = 4;
  const rows = 6;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = (c / cols) * S + (r % 2 ? S / cols / 2 : 0);
      const y = (r / rows) * S;
      const w = S / cols;
      const h = S / rows;
      const tone = 120 + Math.floor((rnd() - 0.5) * 16);
      cx.fillStyle = `rgb(${tone},${tone + 7},${tone + 15})`;
      cx.fillRect(x, y, w, h);
      cx.fillRect(x - S, y, w, h);
      const rt = 125 + Math.floor((rnd() - 0.5) * 40);
      rx.fillStyle = `rgb(${rt},${rt},${rt})`;
      rx.fillRect(x, y, w, h);
      rx.fillRect(x - S, y, w, h);
    }
  }
  // Seams
  const seam = (ctx: CanvasRenderingContext2D, colour: string, width: number): void => {
    ctx.strokeStyle = colour;
    ctx.lineWidth = width;
    for (let r = 0; r <= rows; r++) {
      const y = (r / rows) * S;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(S, y);
      ctx.stroke();
      for (let c = 0; c <= cols; c++) {
        const x = (c / cols) * S + (r % 2 ? S / cols / 2 : 0);
        ctx.beginPath();
        ctx.moveTo(x % S, y);
        ctx.lineTo(x % S, y + S / rows);
        ctx.stroke();
      }
    }
  };
  seam(cx, 'rgba(40,44,50,0.85)', 2.2);
  seam(rx, 'rgba(230,230,230,1)', 3);
  seam(bx, 'rgba(20,20,20,1)', 3);
  // Hatches and rivet rows
  for (let i = 0; i < 26; i++) {
    const w = 30 + rnd() * 90;
    const h = 24 + rnd() * 70;
    const x = rnd() * (S - w);
    const y = rnd() * (S - h);
    cx.strokeStyle = 'rgba(45,50,56,0.7)';
    cx.lineWidth = 1.5;
    cx.strokeRect(x, y, w, h);
    bx.strokeStyle = 'rgba(40,40,40,1)';
    bx.lineWidth = 2;
    bx.strokeRect(x, y, w, h);
  }
  for (let r = 0; r <= rows; r++) {
    const y = (r / rows) * S + 7;
    for (let x = 4; x < S; x += 11) {
      cx.fillStyle = 'rgba(160,168,176,0.55)';
      cx.fillRect(x, y, 1.6, 1.6);
      bx.fillStyle = 'rgba(200,200,200,1)';
      bx.fillRect(x, y, 2, 2);
    }
  }
  // Wear: a faint mottle so the coating isn't plastic-clean
  for (let i = 0; i < 4000; i++) {
    const a = rnd() * 0.05;
    cx.fillStyle = `rgba(${rnd() > 0.5 ? '255,255,255' : '0,0,0'},${a})`;
    cx.fillRect(rnd() * S, rnd() * S, 2 + rnd() * 9, 2 + rnd() * 9);
  }

  const tex = (c: HTMLCanvasElement, srgb: boolean): THREE.CanvasTexture => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(1 / 4, 1 / 4); // UVs are metres; one tile is 4 m
    t.anisotropy = 16;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  sharedPanelTextures = { color: tex(cc, true), rough: tex(rc, false), bump: tex(bc, false) };
  return sharedPanelTextures;
}

/** Tail art: the Solaris mark and the aircraft number, on a transparent decal. */
function tailDecal(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 256;
  const x = c.getContext('2d') as CanvasRenderingContext2D;
  x.clearRect(0, 0, 512, 256);
  // A low-visibility sun disc with a single orbit line
  x.strokeStyle = 'rgba(52,58,66,0.9)';
  x.lineWidth = 5;
  x.beginPath();
  x.ellipse(150, 118, 92, 34, -0.35, 0, Math.PI * 2);
  x.stroke();
  x.fillStyle = 'rgba(52,58,66,0.9)';
  x.beginPath();
  x.arc(150, 118, 30, 0, Math.PI * 2);
  x.fill();
  x.fillStyle = 'rgba(214,150,64,0.95)';
  x.beginPath();
  x.arc(222, 92, 7, 0, Math.PI * 2);
  x.fill();
  x.font = '600 44px "Inter", "Segoe UI", sans-serif';
  x.fillStyle = 'rgba(52,58,66,0.92)';
  x.fillText('SX-01', 270, 140);
  x.font = '500 22px "Inter", "Segoe UI", sans-serif';
  x.fillText('SOLARIS', 274, 176);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/** A soft round glow, for lights and the engine faces. */
export function glowTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const x = c.getContext('2d') as CanvasRenderingContext2D;
  const g = x.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, 'rgba(255,255,255,0.75)');
  g.addColorStop(0.45, 'rgba(255,255,255,0.18)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g;
  x.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}

const PLUME_VERT = /* glsl */ `
  varying vec3 vPos;
  varying vec3 vNormalV;
  varying vec3 vViewDir;
  varying float vAxialView;
  void main() {
    vPos = position;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vNormalV = normalize(normalMatrix * normal);
    vViewDir = normalize(-mv.xyz);
    // 1.0 when looking straight down the tailpipe (chase view), 0.0 from side profile
    vec3 axisV = normalize((modelViewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz);
    vAxialView = abs(dot(axisV, vViewDir));
    gl_Position = projectionMatrix * mv;
  }
`;

/**
 * Exhaust: an additive volume along +Z behind the nozzle. View-angle compensated so both
 * dead-astern chase view and 3/4 side view display a vivid translucent flame cone + 6 crisp
 * supersonic Mach shock diamonds in daylight without washing out to flat white.
 */
const PLUME_FRAG = /* glsl */ `
  uniform float uThrottle;
  uniform float uBoost;
  uniform float uVacuum;
  uniform float uTime;
  uniform float uLength;
  uniform float uCore;      // 1: the inner Mach shock-diamond core, 0: translucent outer flame sheath
  uniform float uSkinMode;
  varying vec3 vPos;
  varying vec3 vNormalV;
  varying vec3 vViewDir;
  varying float vAxialView;
  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
  }
  void main() {
    float t = clamp(vPos.z / uLength, 0.0, 1.0);           // 0 at the nozzle, 1 at the tail
    float facing = abs(dot(normalize(vNormalV), normalize(vViewDir)));
    float lipFade = smoothstep(0.0, 0.045, t);             // soft entry from nozzle lip (no hard ring)
    // Turbulence flowing downstream
    float ang = atan(vPos.y, vPos.x);
    float flow = noise(vec2(ang * 2.5, t * 9.0 - uTime * 28.0)) * 0.6 + noise(vec2(ang * 6.0, t * 22.0 - uTime * 58.0)) * 0.4;
    // Supersonic Mach shock diamonds: 6 crisp glowing nodes separated by dark expansion troughs
    float diamonds = 0.0;
    float diamondHalo = 0.0;
    for (int k = 0; k < 6; k++) {
      float x = 0.085 + float(k) * 0.145;
      float dCore = (t - x) / 0.025;
      float dHalo = (t - x) / 0.052;
      float w = pow(1.0 - float(k) / 6.6, 0.78);
      diamonds += exp(-dCore * dCore) * w;
      diamondHalo += exp(-dHalo * dHalo) * w;
    }
    float airMask = (1.0 - uVacuum) * (0.04 + 0.96 * smoothstep(0.05, 0.55, uBoost)) * lipFade;
    diamonds *= airMask;
    diamondHalo *= airMask;

    // View-angle compensated volumetric body: continuous cohesive translucent plasma cone enclosing focused diamonds!
    float axialBoost = smoothstep(0.54, 0.93, vAxialView);
    float cellWave = 0.86 + 0.14 * cos((t - 0.085) * 43.3);
    float bodyOuter = mix(pow(facing, 1.25), 0.82, axialBoost);
    float bodyCore = mix(pow(facing, 1.85), 0.94, axialBoost);
    float fadeOuter = pow(1.0 - t, mix(1.05, 1.85, uVacuum)) * lipFade;
    float fadeCore = pow(1.0 - t, 1.05) * lipFade;

    vec3 dryCol = vec3(0.28, 0.54, 0.96);                  // military dry power: crisp translucent heat-blue
    vec3 blueCollar = vec3(0.36, 0.58, 1.0);               // stoichiometric blue-violet combustion collar at lip
    vec3 abOuter = mix(vec3(1.0, 0.30, 0.05), vec3(0.84, 0.07, 0.01), smoothstep(0.06, 0.85, t));
    vec3 abCol = mix(blueCollar, abOuter, smoothstep(0.02, 0.14, t));
    vec3 envCol = mix(dryCol, abCol, smoothstep(0.05, 0.35, uBoost));
    vec3 diamondCol = mix(vec3(1.0, 0.64, 0.18), vec3(1.0, 0.88, 0.42), smoothstep(0.28, 0.94, diamonds));
    float pwrDry = 0.05 + 0.28 * uThrottle;
    float pwrAb = 1.15 + 1.55 * uBoost;
    float pwr = mix(pwrDry, pwrAb, smoothstep(0.04, 0.35, uBoost));
    float aOuter = bodyOuter * fadeOuter * cellWave * (0.42 + 0.38 * flow) * pwr * 0.56;
    float aCore = bodyCore * fadeCore * (0.08 * pwr + diamondHalo * 0.52 * pwr + diamonds * 1.75 * pwr);
    vec3 outRgb = mix(envCol * aOuter, mix(abOuter, diamondCol, clamp(diamonds * 1.05 + 0.16, 0.0, 1.0)) * aCore, uCore);
    if (uSkinMode > 4.5) {
      // Myth x Machine (Ultra Parallax): electric icy-cyan-to-ultraviolet supersonic plasma sheath + razor Mach shock diamonds (frame_8.6s)
      float swirlA = noise(vec2(ang * 4.4 + uTime * 7.2, t * 9.5 - uTime * 40.0));
      float swirlB = noise(vec2(ang * 11.0 - uTime * 12.2, t * 24.0 - uTime * 72.0));
      float swirlC = noise(vec2(ang * 6.2 - t * 14.5 + swirlA * 4.4, t * 16.5 - uTime * 52.0));
      float ragged = clamp(swirlA * 0.45 + swirlB * 0.35 + swirlC * 0.20, 0.0, 1.0);
      float shearErode = clamp(facing - pow(1.0 - ragged, 1.32) * (0.18 + 0.34 * smoothstep(0.05, 0.55, t)), 0.0, 1.0);
      float edgeErode = smoothstep(0.09, 0.76, shearErode);
      float ribbon = pow(smoothstep(0.22, 0.86, swirlC), 1.40);
      float flowTurb = smoothstep(0.14, 0.88, ragged) * (0.48 + 0.52 * ribbon);
      float elecFlicker = 0.88 + 0.12 * sin(uTime * 68.0 + t * 28.0) * cos(uTime * 41.0 + ang * 3.0);
      float throatEntry = smoothstep(0.0, 0.038, t);
      float tailFadeOuter = (1.0 - smoothstep(0.28, 0.98, t + (ragged - 0.5) * 0.22)) * lipFade;
      float tailFadeCore = (1.0 - smoothstep(0.62, 0.96, t)) * throatEntry;
      // 5 crisp electric icy-cyan -> ultraviolet Mach shock diamonds along exhaust centerline
      float dShock = 0.0;
      for (int k = 0; k < 5; k++) {
        float kx = 0.11 + float(k) * 0.165;
        float dc = (t - kx) / 0.054;
        float w = pow(1.0 - float(k) / 5.4, 0.52);
        dShock += exp(-dc * dc) * w;
      }
      dShock *= airMask * tailFadeCore;
      float bodyOuterIon = pow(edgeErode, 1.30) * (0.50 + 0.50 * flowTurb) * elecFlicker;
      float pwrIon = mix(0.07 + 0.24 * uThrottle, 1.05 + 1.15 * uBoost, smoothstep(0.04, 0.30, uBoost));
      float aIon = bodyOuterIon * tailFadeOuter * pwrIon * 0.92;
      float coreAxis = pow(facing, 2.55);
      float axialJet = (0.36 + dShock * 1.18) * elecFlicker;
      float aCore = coreAxis * tailFadeCore * axialJet * pwrIon;
      // Ultraviolet collar at nozzle lip -> vivid electric icy-cyan sheath -> deep plasma violet tail
      vec3 uvCollar = vec3(0.56, 0.22, 1.00);
      vec3 cyanSheath = mix(vec3(0.10, 0.62, 1.00), vec3(0.42, 0.92, 1.00), smoothstep(0.0, 0.45, ribbon) * 0.62 + (1.0 - t) * 0.38);
      vec3 mythSheath = mix(uvCollar, cyanSheath, smoothstep(0.02, 0.18, t));
      mythSheath = mix(mythSheath, vec3(0.54, 0.24, 1.00), smoothstep(0.52, 0.94, t) * 0.62);
      // Icy-cyan envelope -> radiant ultraviolet-lavender -> white-hot shock diamond tips (frame_8.6s)
      vec3 diamondCore = mix(vec3(0.26, 0.88, 1.00), vec3(0.76, 0.44, 1.00), smoothstep(0.18, 0.62, dShock));
      diamondCore = mix(diamondCore, vec3(0.98, 0.94, 1.00), smoothstep(0.56, 0.98, dShock));
      outRgb = mix(mythSheath * aIon, diamondCore * aCore, uCore);
    }
    outRgb *= mix(1.0, 0.45, uVacuum);
    gl_FragColor = vec4(outRgb, 1.0);
  }
`;

const SHOCK_DISC_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

/** Cross-axial supersonic Mach shock disk nodes: guarantees unmistakable shock diamonds from chase & 3/4 views. */
const SHOCK_DISC_FRAG = /* glsl */ `
  uniform float uBoost;
  uniform float uVacuum;
  uniform float uTime;
  uniform float uWeight;
  uniform float uSkinMode;
  varying vec2 vUv;
  void main() {
    float r = length(vUv * 2.0 - 1.0);
    float core = exp(-r * r * 14.0);
    float halo = exp(-r * r * 3.6);
    float pulse = 0.90 + 0.10 * sin(uTime * 54.0 + uWeight * 12.0);
    float vis = (1.0 - uVacuum) * smoothstep(0.08, 0.55, uBoost) * uWeight * pulse;
    vec3 col = mix(vec3(0.98, 0.32, 0.04), vec3(1.0, 0.80, 0.30), core);
    if (uSkinMode > 4.5) {
      // Myth x Machine: vivid electric icy-cyan-to-ultraviolet Mach shock diamond node with micro-flicker (frame_8.6s)
      if (uWeight < 0.30) discard;
      float mCore = exp(-r * r * 42.0);
      float mHalo = exp(-r * r * 10.5);
      float microArc = 0.88 + 0.12 * sin(uTime * 74.0 + uWeight * 19.0);
      vec3 mythShockCol = mix(vec3(0.22, 0.86, 1.00), vec3(0.72, 0.36, 1.00), smoothstep(0.18, 0.66, mCore));
      mythShockCol = mix(mythShockCol, vec3(0.98, 0.94, 1.00), pow(mCore, 1.9));
      float mythInt = (mHalo * 0.38 + mCore * 0.98) * vis * microArc * (0.55 + 0.62 * uBoost);
      gl_FragColor = vec4(mythShockCol * mythInt, 1.0);
      return;
    }
    float intensity = (halo * 0.14 + core * 0.68) * vis * (0.50 + 0.45 * uBoost);
    gl_FragColor = vec4(col * intensity, 1.0);
  }
`;

/** Where things are on a loaded airframe, metres, in the jet frame (nose -Z, canopy +Y). */
export interface AirframeAnchors {
  /** Shown in the HUD. */
  name: string;
  /** Attribution (CC BY): title, author, link. */
  credit: { title: string; author: string; url: string };
  /** The model file has its nose along +Z (turned round on load). */
  noseAlongPositiveZ: boolean;
  /** The model file has its nose along +X (turned a quarter round on load). */
  noseAlongPositiveX?: boolean;
  /** Extra scale on load, so the airframe is its real size in metres. */
  modelScale?: number;
  /** Materials (name prefixes) not drawn: battle damage and baked effects the jet does itself. */
  hideMaterials?: string[];
  /** Parts (mesh names in the file) left out, e.g. a canopy bow that blocks the pilot's view. */
  hideMeshes?: string[];
  /**
   * From inside (cockpit and GoPro views) the canopy is one clear sweep of glass: these frame and
   * rim meshes are hidden, and `insideClip` cuts the canopy frame out of the fuselage mesh it is
   * merged into (a box in the airframe's frame, metres, nose -Z). Outside they are all there.
   */
  insideHideMeshes?: string[];
  insideClip?: Array<{ material: string; min: [number, number, number]; max: [number, number, number] }>;
  /** The canopy's glass bubble (mesh name): from inside it is drawn as real glass (see insideGlass). */
  insideGlassMesh?: string;
  /**
   * The canopy's shape, measured from the model's glass, for one seamless bubble drawn from inside
   * (the model's own glass is two pieces with a gap where the bow was). Stations along the jet:
   * z (m, nose -Z), the sill height, the crown height and the half-width.
   */
  canopyProfile?: Array<[number, number, number, number]>;
  /** Fixes for materials the model ships untextured (plain white): colour, finish, glass. */
  materialTweaks?: Record<string, { color?: number; roughness?: number; metalness?: number; opacity?: number; emissive?: number; envMapIntensity?: number }>;
  lengthM: number;
  eye: THREE.Vector3;
  /** Exhaust exits, port then starboard. */
  nozzles: THREE.Vector3[];
  nozzleRadiusM: number;
  wingtips: THREE.Vector3[];
  finTips: THREE.Vector3[];
  tailLight: THREE.Vector3;
  hasInterior: boolean;
  /** Where a GoPro sits (rear cockpit, looking over the pilot), if there is room for one. */
  goproMount: THREE.Vector3;
  /** Name prefix of the canopy glass material (for the scratch glints). */
  canopyMaterial: string;
  /** The HUD combiner glass: centre and width, metres. */
  hudCentre: THREE.Vector3;
  hudWidthM: number;
  /** Where the moving stick and throttle are, and room on the console for added controls. */
  cockpit?: CockpitLayout;
  /** Hide fighter-style central HUD combiner glass when airframe uses native full-glass flight deck (e.g. B-2). */
  noHudGlass?: boolean;
  /** Airframe archetype identifier driving articulated surface & vapor geometry. */
  airframeId?: JetAirframeId;
  /** Optional bounding box in jet-local metres; any stray exported GLB triangle extending outside is pruned. */
  pruneOutlierBounds?: THREE.Box3;
  /** Canard/LERX strake vortex shedding anchor points, port then starboard (jet frame). */
  strakeVortex?: [THREE.Vector3, THREE.Vector3];
  /** Extended landing gear contact centres (nose, port main, stbd main) and per-leg flush bay heights. */
  wheelAnchors?: {
    nose: THREE.Vector3;
    mainL: THREE.Vector3;
    mainR: THREE.Vector3;
    bayY: number;
    noseBayY?: number;
    mainBayY?: number;
    mainMountX?: number;
    mainMountZ?: number;
    noseDual?: boolean;
    mainDual?: boolean;
  };
}

/**
 * "Su-30MKK with Kh-59M" by Jeyhun1985 (Sketchfab), CC BY 4.0, optimised (see ASSETS.md).
 * Anchors measured from the model's own parts (nozzle pair, wingtip rails, fins, front cockpit).
 */
export const SU30_URL = 'models/su30mkk.glb';
export const SU30_ANCHORS: AirframeAnchors = {
  name: 'SU-30MKI',
  credit: { title: 'Su-30MKK with Kh-59M', author: 'Jeyhun1985', url: 'https://sketchfab.com/3d-models/su-30mkk-with-kh-59m-da768c092b0f49b6b8bcb9e917e1e6a0' },
  noseAlongPositiveZ: true,
  lengthM: 22.6,
  eye: new THREE.Vector3(0, 1.15, -7.8), // front seat: 0.6 m behind the HUD glass, above the coaming
  nozzles: [new THREE.Vector3(-1.2, -0.51, 6.84), new THREE.Vector3(1.2, -0.51, 6.84)],
  nozzleRadiusM: 0.55,
  wingtips: [new THREE.Vector3(-7.4, -0.11, 2.32), new THREE.Vector3(7.4, -0.11, 2.32)],
  finTips: [new THREE.Vector3(-2.15, 3.8, 6.2), new THREE.Vector3(2.15, 3.8, 6.2)],
  tailLight: new THREE.Vector3(0, 0.3, 8.75),
  hasInterior: true,
  // Right behind the front pilot's helmet, a little high and to the right, as in helmet-cam footage
  goproMount: new THREE.Vector3(0.04, 1.27, -7.74),
  canopyMaterial: 'e961',
  // Hide the built-in bright-white GLB inner canopy bow (Object_3) in first-person cockpit/GoPro
  // so CockpitCanopyArch is the single crisp physical arch (keeps chase/flyby canopy 100% intact).
  insideHideMeshes: ['Object_3'],
  insideClip: [
    // Outer fuselage canopy bow & forward windscreen rim down to canopy sill (Object_21 & Object_27)
    { material: '0c5b99d1-5032-409d-bd33-20070e019df1', min: [-0.52, 0.74, -8.66], max: [0.52, 1.78, -7.15] },
    // Inner windscreen bow (Object_36) — 3 symmetric surgical boxes keep HUD housing (|x|<=0.12, y<=1.202) & dashboard 100% intact
    { material: '3305ca56-f56e-4f85-ad2d-32863f146ae0', min: [-0.50, 1.205, -8.62], max: [0.50, 1.75, -7.75] },
    { material: '3305ca56-f56e-4f85-ad2d-32863f146ae0', min: [-0.50, 0.80, -8.62], max: [-0.14, 1.21, -8.20] },
    { material: '3305ca56-f56e-4f85-ad2d-32863f146ae0', min: [0.14, 0.80, -8.62], max: [0.50, 1.21, -8.20] },
    // Front windscreen glass seam inside cockpit (CanopyShader + CockpitCanopyArch render interior glass)
    { material: 'e96155e4-6c04-46e2-b76d-57196fddf5ee', min: [-0.50, 0.72, -8.70], max: [0.50, 1.75, -7.15] },
  ],
  hudCentre: new THREE.Vector3(0, 1.13, -8.44),
  hudWidthM: 0.24,
  // Measured by ray scans: the centre stick rises to 0.64 m at z -8.30; the throttle grip stands
  // 18 cm proud of the left console at x -0.35, z -8.08; the console is flat at 0.42 m behind it
  cockpit: {
    stickBox: new THREE.Box3(new THREE.Vector3(-0.065, 0.2, -8.37), new THREE.Vector3(0.065, 0.7, -8.2)),
    stickPivot: new THREE.Vector3(0, 0.2, -8.29),
    throttleBox: new THREE.Box3(new THREE.Vector3(-0.395, 0.455, -8.15), new THREE.Vector3(-0.295, 0.7, -8.0)),
    throttlePivot: new THREE.Vector3(-0.345, 0.44, -8.075),
    console: new THREE.Vector3(-0.35, 0.425, -7.74),
  },
  airframeId: 'su30',
  materialTweaks: {
    // Anti-glare cockpit interior & glareshield finish so noon sunlight never washes out the panel
    '3305ca56-f56e-4f85-ad2d-32863f146ae0': { color: 0x8d97a2, roughness: 0.88, metalness: 0.12, envMapIntensity: 0.32 },
    'ffeddf5a-6eb4-4326-a840-bd26797b18c6': { color: 0x383d44, roughness: 0.86, metalness: 0.15, envMapIntensity: 0.3 },
    '3324ca19-059f-4f68-9c3d-7a7f86712c55': { color: 0x161a1f, roughness: 0.82, metalness: 0.18, envMapIntensity: 0.28 },
    'ff5a8533-2b31-4c3e-a6d1-db2b4d924566': { color: 0x7c848e, roughness: 0.86, metalness: 0.14, envMapIntensity: 0.34 },
    // Underwing pylons & Kh-59M ordnance: muted warm titanium-grey satin so missiles integrate cleanly
    'fada9c87-19b5-4acf-bc35-040720505049': { color: 0x9b978f, roughness: 0.58, metalness: 0.24, envMapIntensity: 0.40 },
  },
  strakeVortex: [new THREE.Vector3(-2.05, 0.22, -2.55), new THREE.Vector3(2.05, 0.22, -2.55)],
  wheelAnchors: {
    nose: new THREE.Vector3(0, -2.18, -7.2),
    mainL: new THREE.Vector3(-2.16, -2.18, 1.15),
    mainR: new THREE.Vector3(2.16, -2.18, 1.15),
    bayY: -0.78,
    noseBayY: -0.44,
    mainBayY: -0.78,
    mainMountX: 2.02,
    mainMountZ: 1.15,
    noseDual: true,
    mainDual: false,
  },
};

/**
 * "SAAB Jas 39A Gripen (Detailed Cockpit)" by ngkoret (Sketchfab), CC BY 4.0, optimised (see
 * ASSETS.md): the airframe simplified, the cockpit kept at full detail with its 4K texture.
 * Anchors in the turned frame (nose -Z, metres), from the model's own parts: the seat, the sight,
 * the nozzle petals, the wingtip rails and the fin.
 */
export const GRIPEN_URL = 'models/gripen.glb';
export const GRIPEN_ANCHORS: AirframeAnchors = {
  name: 'JAS 39 GRIPEN',
  credit: { title: 'SAAB Jas 39A Gripen (Detailed Cockpit)', author: 'ngkoret', url: 'https://sketchfab.com/3d-models/saab-jas-39a-gripen-detailed-cockpit-f4646ccf489341c28c4118de38feface' },
  noseAlongPositiveZ: false,
  noseAlongPositiveX: true,
  // The export is 1.093x its source; the real aircraft is 14.1 m nose to pitot
  modelScale: 0.8533,
  hideMaterials: ['bullet_glass_holes', 'bulletholes', 'damaged_gauges', 'gunfire', 'jet_flame_diamonds'],
  // The canopy bow with its three rear-view mirrors and their housings, and the thick inner rim:
  // they arched across the top of the view. The canopy is one clear sweep of glass instead
  hideMeshes: ['Object_17', 'Object_65', 'Object_66', 'Object_72'],
  // The rest of the frame: its outer skin, the inner rails and the rear bow
  // and the glass layers themselves (their edges cut across the view): the glass is drawn in
  // screen space instead (LensPipeline's CanopyShader)
  insideHideMeshes: ['Object_11', 'Object_43', 'Object_75', 'Object_78', 'Object_13', 'Object_15', 'Object_18'],
  canopyProfile: [
    [-5.22, 0.238, 0.26, 0.335],
    [-5.15, 0.24, 0.52, 0.35],
    [-5.08, 0.241, 0.69, 0.358],
    [-4.87, 0.256, 0.776, 0.367],
    [-4.66, 0.309, 0.804, 0.372],
    [-4.45, 0.322, 0.81, 0.371],
    [-4.23, 0.342, 0.813, 0.367],
    [-4.02, 0.361, 0.809, 0.36],
    [-3.81, 0.386, 0.794, 0.346],
    [-3.59, 0.409, 0.772, 0.33],
    [-3.38, 0.422, 0.757, 0.318],
  ],
  // The windscreen arch and canopy rails, part of the fuselage mesh: above the sill, pilot's bay
  insideClip: [
    { material: 'saab_jas39a_aircraft_normal_detail', min: [-0.66, 0.4, -5.38], max: [0.66, 1.6, -2.85] },
    // Lower side bow stubs along the forward windscreen arch (z: -4.94..-4.80)
    { material: 'saab_jas39a_aircraft_normal_detail', min: [-0.45, 0.34, -5.05], max: [0.45, 0.42, -4.75] },
    // The canopy's clips and the mirror mount, in the cockpit mesh (the panel and HUD sit lower)
    { material: 'saab_jas39a_cockpit', min: [-0.7, 0.62, -5.38], max: [0.7, 1.6, -2.85] },
    // Two floating black canopy-bow latch brackets at (±0.355, 0.421, -4.831) left behind when bow is hidden
    { material: 'saab_jas39a_cockpit', min: [-0.46, 0.345, -5.06], max: [-0.27, 0.62, -4.72] },
    { material: 'saab_jas39a_cockpit', min: [0.27, 0.345, -5.06], max: [0.46, 0.62, -4.72] },
    // The HUD's two bare posts above the up-front panel (the combiner glass and its symbols stay)
    { material: 'sw_sight_saab_39c', min: [-0.3, 0.36, -5.3], max: [0.3, 1.2, -4.7] },
  ],
  materialTweaks: {
    // The canopy's reflection layer: a whisper of glass, not a white veil
    dynamic_glass_chrome: { opacity: 0.035, roughness: 0.04, envMapIntensity: 0.65 },
    empty_glass: { opacity: 0.08, roughness: 0.03, envMapIntensity: 0.65 },
    dynamic_mirror: { color: 0xd8dadc, metalness: 1, roughness: 0.05 },
    // Multi-function displays: deep matte anti-glare OLED backing (replaced at runtime by MfdDisplays)
    dynamic_mfd: { color: 0x050a08, roughness: 0.14, emissive: 0x071a11, envMapIntensity: 0.12 },
    // Military Nextel matte charcoal cockpit coaming & HUD housing: eliminates sunlit white washout
    saab_jas39a_cockpit: { color: 0x2c3138, roughness: 0.90, metalness: 0.08, envMapIntensity: 0.24 },
    sw_sight_saab_39c: { color: 0x1a1e24, roughness: 0.93, metalness: 0.10, envMapIntensity: 0.18 },
    sw_gauge_mfd_jas39a: { color: 0x5c626b, roughness: 0.86, metalness: 0.14, envMapIntensity: 0.28 },
    saab_jas39a_lables: { color: 0xb0b7bf, roughness: 0.85, metalness: 0.05, envMapIntensity: 0.32 },
    seat_saab_jas39: { color: 0x989ea5, roughness: 0.87, metalness: 0.08, envMapIntensity: 0.34 },
    saab_jas39a_interior: { color: 0x1a1d21, roughness: 0.88, envMapIntensity: 0.28 },
    saab_jas39a_inside: { color: 0x22262b, roughness: 0.9, envMapIntensity: 0.28 },
    saab_jas39a_lables_1: { color: 0x191b1e, roughness: 0.82, envMapIntensity: 0.3 },
    sw_gauge_rpm_jas39a: { color: 0x15171a, roughness: 0.6, envMapIntensity: 0.25 },
    sw_gauge_exhaust_temperature_jas39a: { color: 0x15171a, roughness: 0.6, envMapIntensity: 0.25 },
    lau_7: { color: 0x8d9296, roughness: 0.55 },
    lavett_71: { color: 0x8d9296, roughness: 0.55 },
    bol_451_container: { color: 0x7d8288, roughness: 0.6 },
    mesh1: { color: 0x6f7378, roughness: 0.6 },
  },
  lengthM: 14.1,
  eye: new THREE.Vector3(0, 0.56, -4.62),
  nozzles: [new THREE.Vector3(0, 0, 5.46)],
  nozzleRadiusM: 0.41,
  wingtips: [new THREE.Vector3(-4.01, -0.19, 2.61), new THREE.Vector3(4.01, -0.19, 2.61)],
  finTips: [new THREE.Vector3(-0.05, 2.47, 4.57), new THREE.Vector3(0.05, 2.47, 4.57)],
  tailLight: new THREE.Vector3(0, 2.05, 4.94),
  hasInterior: true,
  // On the canopy frame behind the right shoulder: over-the-shoulder, clear of the glass
  goproMount: new THREE.Vector3(0.04, 0.68, -4.56),
  canopyMaterial: 'empty_glass',
  hudCentre: new THREE.Vector3(0, 0.47, -5.18),
  hudWidthM: 0.2,
  cockpit: {
    stickBox: new THREE.Box3(new THREE.Vector3(-0.06, -0.03, -5.02), new THREE.Vector3(0.05, 0.22, -4.87)),
    stickPivot: new THREE.Vector3(-0.008, -0.02, -4.95),
    throttleBox: new THREE.Box3(new THREE.Vector3(-0.425, 0.02, -4.92), new THREE.Vector3(-0.315, 0.18, -4.68)),
    throttlePivot: new THREE.Vector3(-0.37, 0.0, -4.78),
    console: new THREE.Vector3(-0.31, 0.045, -4.55),
    consoleScale: 0.78,
  },
  airframeId: 'gripen',
  // Strip stray exported cockpit triangles hanging at y = -4.04 m / z = -11.35 m inside Object_70
  pruneOutlierBounds: new THREE.Box3(new THREE.Vector3(-4.5, -1.38, -8.85), new THREE.Vector3(4.5, 2.75, 5.75)),
  strakeVortex: [new THREE.Vector3(-2.14, 0.2, -1.68), new THREE.Vector3(2.14, 0.2, -1.68)],
  wheelAnchors: {
    nose: new THREE.Vector3(0, -1.62, -4.38),
    mainL: new THREE.Vector3(-1.22, -1.62, 0.88),
    mainR: new THREE.Vector3(1.22, -1.62, 0.88),
    bayY: -0.56,
    noseBayY: -0.52,
    mainBayY: -0.56,
    mainMountX: 0.72,
    mainMountZ: 0.86,
    noseDual: true,
    mainDual: false,
  },
};

/**
 * Solaris 0328 · Nocturne R9 — Northrop Grumman B-2 Spirit Flying-Wing Stealth Bomber.
 * Full 52.42 m span, animated gold filigree bevel-foil inlay, 4 native animation clips
 * (GearDeploy, SurfaceSweep, WheelRoll, NoseSteer), and live 16-surface 2-seat flight deck.
 */
export const B2_URL = 'models/b2_spirit.glb';
export const B2_ANCHORS: AirframeAnchors = {
  name: 'B-2 SPIRIT',
  credit: {
    title: 'Solaris 0328 · Nocturne R9 (B-2 Spirit)',
    author: 'Solaris Atelier',
    url: 'https://solarises.vercel.app',
  },
  noseAlongPositiveZ: true,
  lengthM: 21.04,
  // Left pilot seat in rotated jet frame (nose -Z, right +X, up +Y): calibrated to clear overhead console & frame windscreen + all 16 live CRTs
  eye: new THREE.Vector3(-0.56, 1.54, -5.06),
  // Recessed twin stealth dorsal exhaust troughs
  nozzles: [new THREE.Vector3(-3.85, 0.62, 5.65), new THREE.Vector3(3.85, 0.62, 5.65)],
  nozzleRadiusM: 0.45,
  wingtips: [new THREE.Vector3(-26.21, 0.0, 7.74), new THREE.Vector3(26.21, 0.0, 7.74)],
  finTips: [new THREE.Vector3(-22.75, 0.4, 10.42), new THREE.Vector3(22.75, 0.4, 10.42)],
  tailLight: new THREE.Vector3(0, 0.35, 10.52),
  hasInterior: true,
  noHudGlass: true,
  // Over-shoulder wide-angle flightdeck GoPro capturing both seats, 16 glowing displays & panoramic stealth windscreen
  goproMount: new THREE.Vector3(-0.26, 1.56, -4.22),
  canopyMaterial: 'Canopy • smoked glazing',
  hudCentre: new THREE.Vector3(-0.56, 1.66, -5.68),
  hudWidthM: 0,
  airframeId: 'b2',
  strakeVortex: [new THREE.Vector3(-8.4, 0.35, -3.2), new THREE.Vector3(8.4, 0.35, -3.2)],
  wheelAnchors: {
    nose: new THREE.Vector3(0, -3.04, -6.23),
    mainL: new THREE.Vector3(-4.27, -3.04, 0.55),
    mainR: new THREE.Vector3(4.27, -3.04, 0.55),
    bayY: -0.95,
    noseBayY: -0.95,
    mainBayY: -0.95,
    mainMountX: 4.27,
    mainMountZ: 0.55,
    noseDual: true,
    mainDual: true,
  },
};

/** The airframes there are to fly, and the one chosen (a setting kept in the browser). */
export const AIRFRAMES = {
  gripen: { url: GRIPEN_URL, anchors: GRIPEN_ANCHORS },
  su30: { url: SU30_URL, anchors: SU30_ANCHORS },
  b2: { url: B2_URL, anchors: B2_ANCHORS },
} as const;
export type AirframeId = keyof typeof AIRFRAMES;
export const AIRFRAME_KEY = 'solaris.jet';
export function chosenAirframe(): AirframeId {
  try {
    const v = globalThis.localStorage?.getItem(AIRFRAME_KEY);
    return v === 'su30' || v === 'gripen' || v === 'b2' ? v : 'gripen';
  } catch {
    return 'gripen';
  }
}

/** The canopy bubble's cross-section at `z` (jet frame): [sill height, crown height, half-width]. */
function bubbleStation(profile: Array<[number, number, number, number]>, z: number): [number, number, number] {
  if (z <= profile[0][0]) return [profile[0][1], profile[0][2], profile[0][3]];
  for (let i = 1; i < profile.length; i++) {
    const [z1, s1, c1, w1] = profile[i];
    const [z0, s0, c0, w0] = profile[i - 1];
    if (z <= z1) {
      const f = (z - z0) / (z1 - z0);
      const e = f * f * (3 - 2 * f);
      return [s0 + (s1 - s0) * f, c0 + (c1 - c0) * e, w0 + (w1 - w0) * f];
    }
  }
  const last = profile[profile.length - 1];
  return [last[1], last[2], last[3]];
}

/** A point on the bubble's arch at angle t (0 left sill .. pi right sill): superellipse, exponent 2.6. */
function archPoint(sill: number, crown: number, half: number, t: number, z: number, out: THREE.Vector3): THREE.Vector3 {
  const c = Math.cos(t);
  const sn = Math.sin(t);
  return out.set(-Math.sign(c) * Math.pow(Math.abs(c), 2 / 2.6) * half * 1.012, sill + Math.pow(sn, 2 / 2.6) * (crown - sill) * 1.008 + 0.004, z);
}

/**
 * Sweeps a closed cross-section along a path: at each station the section's (a, b) map to
 * point + a * across + b * up. Each edge of the section is its own strip, so the faces keep hard
 * edges across the profile while staying smooth along the path.
 */
function sweep(stations: Array<{ p: THREE.Vector3; across: THREE.Vector3; up: THREE.Vector3 }>, section: Array<[number, number]>): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const v = new THREE.Vector3();
  for (let k = 0; k < section.length; k++) {
    const s0 = section[k];
    const s1 = section[(k + 1) % section.length];
    const base = pos.length / 3;
    for (const st of stations) {
      for (const [a, b] of [s0, s1]) {
        v.copy(st.p).addScaledVector(st.across, a).addScaledVector(st.up, b);
        pos.push(v.x, v.y, v.z);
      }
    }
    for (let i = 0; i < stations.length - 1; i++) {
      const q = base + i * 2;
      idx.push(q, q + 2, q + 1, q + 1, q + 2, q + 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/** Half-space plane separating a movable control surface from stationary structure (`normal·p >= dist`). */
interface ClipPlane {
  normal: THREE.Vector3;
  dist: number;
}

interface TriVert {
  p: THREE.Vector3;
  n: THREE.Vector3;
  u: THREE.Vector2;
  rp: THREE.Vector3;
  rn: THREE.Vector3;
}

interface SlicePartSpec {
  id: string;
  pivot: THREE.Vector3;
  planes: ClipPlane[];
  materialPrefixes?: string[];
  bounds?: THREE.Box3;
  addHingeSpar?: { start: THREE.Vector3; end: THREE.Vector3; radius: number };
}

interface CarvedPart {
  id: string;
  group: THREE.Group;
  triangleCount: number;
}

/** Clip convex polygon `poly` against half-space `plane`, outputting `inside` (`>=0`) and `outside` (`<=0`). */
function splitPolygonHalfSpace(poly: TriVert[], plane: ClipPlane): { inside: TriVert[]; outside: TriVert[] } {
  const inside: TriVert[] = [];
  const outside: TriVert[] = [];
  const eps = 1e-5;
  const dists = poly.map((v) => plane.normal.dot(v.p) - plane.dist);

  for (let i = 0; i < poly.length; i++) {
    const j = (i + 1) % poly.length;
    const a = poly[i];
    const b = poly[j];
    const da = dists[i];
    const db = dists[j];
    const aIn = da >= -eps;
    const bIn = db >= -eps;
    const aOut = da <= eps;
    const bOut = db <= eps;

    if (aIn) inside.push(a);
    if (aOut) outside.push(a);

    if ((da > eps && db < -eps) || (da < -eps && db > eps)) {
      const t = THREE.MathUtils.clamp(da / (da - db), 0, 1);
      const mid: TriVert = {
        p: new THREE.Vector3().lerpVectors(a.p, b.p, t),
        n: new THREE.Vector3().lerpVectors(a.n, b.n, t).normalize(),
        u: new THREE.Vector2().lerpVectors(a.u, b.u, t),
        rp: new THREE.Vector3().lerpVectors(a.rp, b.rp, t),
        rn: new THREE.Vector3().lerpVectors(a.rn, b.rn, t).normalize(),
      };
      inside.push(mid);
      outside.push({
        p: mid.p.clone(),
        n: mid.n.clone(),
        u: mid.u.clone(),
        rp: mid.rp.clone(),
        rn: mid.rn.clone(),
      });
    } else if (aIn && !bIn && Math.abs(da) <= eps && !aOut) {
      outside.push({
        p: a.p.clone(),
        n: a.n.clone(),
        u: a.u.clone(),
        rp: a.rp.clone(),
        rn: a.rn.clone(),
      });
    } else if (!aIn && bIn && Math.abs(db) <= eps && !bOut) {
      outside.push({
        p: b.p.clone(),
        n: b.n.clone(),
        u: b.u.clone(),
        rp: b.rp.clone(),
        rn: b.rn.clone(),
      });
    }
  }
  return { inside: inside.length >= 3 ? inside : [], outside: outside.length >= 3 ? outside : [] };
}

/** Emit non-degenerate triangle fan vertices from a convex polygon into `out`. */
function pushPolygonFan(poly: TriVert[], out: TriVert[][]): void {
  if (poly.length < 3) return;
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const cr = new THREE.Vector3();
  for (let k = 1; k < poly.length - 1; k++) {
    e1.subVectors(poly[k].p, poly[0].p);
    e2.subVectors(poly[k + 1].p, poly[0].p);
    if (cr.crossVectors(e1, e2).lengthSq() < 1e-12) continue;
    out.push([poly[0], poly[k], poly[k + 1]]);
  }
}

/** Build a convex clip half-space from a hinge segment `(start -> end)` and an in-surface direction point. */
function makeClipPlaneFromPoints(a: THREE.Vector3, b: THREE.Vector3, upApprox: THREE.Vector3, insideSample: THREE.Vector3): ClipPlane {
  const edge = new THREE.Vector3().subVectors(b, a);
  const normal = new THREE.Vector3().crossVectors(edge, upApprox).normalize();
  if (normal.dot(new THREE.Vector3().subVectors(insideSample, a)) < 0) normal.negate();
  return { normal, dist: normal.dot(a) };
}

function makeAxisPlane(axis: 'x' | 'y' | 'z', value: number, keepGreater: boolean): ClipPlane {
  const s = keepGreater ? 1 : -1;
  const normal = new THREE.Vector3(axis === 'x' ? s : 0, axis === 'y' ? s : 0, axis === 'z' ? s : 0);
  return { normal, dist: value * s };
}

const VAPOR_VERT = /* glsl */ `
  varying vec2 vUv;
  varying float vViewGrazing;
  void main() {
    vUv = uv;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec3 nV = normalize(normalMatrix * normal);
    vec3 vDir = normalize(-mv.xyz);
    vViewGrazing = mix(0.65, 1.25, pow(1.0 - abs(dot(nV, vDir)), 1.5));
    gl_Position = projectionMatrix * mv;
  }
`;

const VAPOR_FRAG = /* glsl */ `
  uniform float uIntensity;
  uniform float uTime;
  varying vec2 vUv;
  varying float vViewGrazing;

  float hash2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float noise2(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash2(i), hash2(i + vec2(1.0, 0.0)), f.x), mix(hash2(i + vec2(0.0, 1.0)), hash2(i + vec2(1.0, 1.0)), f.x), f.y);
  }
  float fbm2(vec2 p) {
    return noise2(p) * 0.62 + noise2(p * 2.13 + vec2(3.7, 1.9)) * 0.38;
  }

  void main() {
    if (uIntensity < 0.005) discard;
    // vUv.x: spanwise [0..1] (root -> tip); vUv.y: chordwise [0..1] (LE -> TE)
    float spanMask = smoothstep(0.0, 0.22, vUv.x) * (1.0 - smoothstep(0.76, 1.0, vUv.x));
    float chordMask = smoothstep(0.03, 0.24, vUv.y) * (1.0 - smoothstep(0.62, 1.0, vUv.y));
    float flow = fbm2(vec2(vUv.x * 7.5 + sin(vUv.y * 5.0) * 0.35, vUv.y * 4.5 - uTime * 9.5));
    float streaks = smoothstep(0.28, 0.84, flow);
    float alpha = clamp(spanMask * chordMask * streaks * uIntensity * vViewGrazing * 0.62, 0.0, 0.78);
    if (alpha < 0.005) discard;
    gl_FragColor = vec4(vec3(0.92, 0.96, 1.0), alpha);
  }
`;

interface HingeSurface {
  group: THREE.Group;
  axis: THREE.Vector3;
  sign: number;
}

interface AirbrakeUnit {
  mount: THREE.Group;
  pivot: THREE.Group;
  axis: THREE.Vector3;
  maxRad: number;
  piston?: { mesh: THREE.Mesh; baseLen: number };
}

interface GearLegRig {
  mount: THREE.Group;
  strut: THREE.Group;
  doors: THREE.Group[];
  doorAxis: THREE.Vector3;
  doorSigns: number[];
  piston: THREE.Group;
  pistonBaseY: number;
  torqueUpper: THREE.Group | null;
  torqueLower: THREE.Group | null;
  dragBrace: THREE.Group | null;
  wheelSpinGroup: THREE.Group;
  wheelR: number;
  wheelSpinRad: number;
  wheelSpinVel: number;
  deployCantZ: number;
  wheelAnchor: THREE.Vector3;
  retractAxis: THREE.Vector3;
  retractRad: number;
  isNose: boolean;
}

interface ArticulatedRig {
  canards: [HingeSurface | null, HingeSurface | null];
  flaps: [HingeSurface | null, HingeSurface | null];
  ailerons: [HingeSurface | null, HingeSurface | null];
  slats: [HingeSurface | null, HingeSurface | null];
  stabs: [HingeSurface | null, HingeSurface | null];
  rudders: HingeSurface[];
  wingFlex: [THREE.Group | null, THREE.Group | null];
  tvcPivots: THREE.Group[];
  irisPetals: THREE.Group[][];
  turbineRotors: THREE.Group[];
  mythVoidMeshes: THREE.Mesh[];
  linerMats: THREE.MeshStandardMaterial[];
  flameholderMats: THREE.MeshStandardMaterial[];
  flameholderGroups: THREE.Group[];
  mythIgniterMats: THREE.ShaderMaterial[];
  mythIgniterMeshes: THREE.Mesh[];
  turbineAngleRad: number;
  airbrakes: AirbrakeUnit[];
  gear: GearLegRig[];
  taxiLight: THREE.Sprite | null;
  vaporMat: THREE.ShaderMaterial | null;
  smooth: JetSurfaceState;
  smoothFlexRad: number;
  smoothOleoM: number;
}

export class JetModel {
  public readonly root = new THREE.Group();
  public readonly eye = new THREE.Vector3(0, 0.98, -4.55);
  public readonly nozzles = [new THREE.Vector3(-0.56, 0, 8.2), new THREE.Vector3(0.56, 0, 8.2)];
  public readonly wingtips = [new THREE.Vector3(-5.45, -0.02, 4.4), new THREE.Vector3(5.45, -0.02, 4.4)];
  /** LERX / canard-strake vortex shedding anchors, port then starboard (jet frame). */
  public readonly strakes = [new THREE.Vector3(-1.35, 0.08, -2.4), new THREE.Vector3(1.35, 0.08, -2.4)];
  /** Extended landing gear contact centres: [nose, port main, starboard main] in jet frame. */
  public readonly wheels = [
    new THREE.Vector3(0, -1.62, -4.4),
    new THREE.Vector3(-1.55, -1.62, 1.35),
    new THREE.Vector3(1.55, -1.62, 1.35),
  ];
  /** Active airframe identifier (`kestrel`, `gripen`, or `su30`). */
  public airframeId: JetAirframeId = 'kestrel';
  private cachedEnvelope: AirframeEnvelope = defaultAirframeEnvelope('kestrel', JET_LENGTH_M);
  /** Precomputed solid airframe hull sample geometry (cached per airframe load). */
  public getEnvelope(): AirframeEnvelope {
    return this.cachedEnvelope;
  }
  /** Smoothed surface/iris/gear state applied this frame. */
  public readonly surfaceState: JetSurfaceState = createJetSurfaceState();
  /** Meshes hidden in the cockpit view (the pilot's own helmet). */
  public readonly pilot = new THREE.Group();
  /** The pilot's helmet: hidden when the camera is on it (the helmet-mounted GoPro). */
  public crewHead: THREE.Object3D | null = null;
  private canopyGlass!: THREE.MeshPhysicalMaterial;

  private skinId: JetSkinId = chosenJetSkin();
  private canopyTint: CanopyTintId = chosenCanopyTint();
  private holoAuraEnabled: boolean = chosenHoloAura();
  private hullSkinMats: THREE.MeshPhysicalMaterial[] = [];
  private canopyMats: THREE.MeshPhysicalMaterial[] = [];
  private markingsTex: THREE.CanvasTexture | null = null;
  private mythReliefTex: THREE.Texture | null = null;
  private mythFxTex: THREE.Texture | null = null;
  private mythVoidTex: THREE.Texture | null = null;
  private mythSpriteTex: THREE.Texture | null = null;
  private mythGroundMode = false;
  private mythStormFlash = 0;
  private mythRitualClimaxFired = false;
  private mythPrevMach = 0;
  private readonly mythStrikePoint = new THREE.Vector3();
  private mythStrikeAge = 99;
  private mythSuppressNextShockwave = false;
  private nocturneB2: NocturneB2Controller | null = null;
  private disposed = false;
  private airframeDisposables: Array<{ dispose(): void }> = [];
  private loadToken = 0;
  private readonly skinTmpV = new THREE.Vector3();
  private readonly skinTmpM = new THREE.Matrix4();
  private readonly skinU = {
    uSkinMode: { value: 1 },
    uAirframeType: { value: 0 },
    uSkinTime: { value: 0 },
    uSkinAirspeed: { value: 0 },
    uSkinMach: { value: 0 },
    uSkinGLoad: { value: 1 },
    uSkinAB: { value: 0 },
    uSkinDarkness: { value: 0 },
    uSkinJerk: { value: 0 },
    uSkinLightSweep: { value: 0 },
    uSkinPulseAge: { value: 99 },
    uSkinPulseOrigin: { value: new THREE.Vector3(0, 0.25, -8.5) },
    uSkinCamLocal: { value: new THREE.Vector3(-8, 3.5, -14) },
    uWorldTint: { value: new THREE.Color(0x62b6ff) },
    uCanopyMode: { value: 0 },
    uSkinInside: { value: 0 },
    uMarkingsTex: { value: null as THREE.Texture | null },
    uMythReliefTex: { value: null as THREE.Texture | null },
    uMythFxTex: { value: null as THREE.Texture | null },
    uMythVoidTex: { value: null as THREE.Texture | null },
    uMythCharge: { value: 0.25 },
    uMythRitual: { value: 0 },
    uMythRitualPhase: { value: 99 },
  };
  private holoAuraGroup: THREE.Group | null = null;
  private holoAuraQuads: THREE.Mesh[] = [];
  private holoAuraMat: THREE.ShaderMaterial | null = null;
  private mythShockwaveGroup: THREE.Group | null = null;
  private mythShockwaveMat: THREE.ShaderMaterial | null = null;
  private mythShockwaveDiscA: THREE.Mesh | null = null;
  private mythShockwaveDiscB: THREE.Mesh | null = null;
  private mythShockwaveAge = 99;
  private mythShockwaveSpin = 0;
  private mythStormLight: THREE.PointLight | null = null;
  private emberPoints: THREE.Points | null = null;
  private emberMat: THREE.ShaderMaterial | null = null;
  private emberState: {
    pos: Float32Array;
    vel: Float32Array;
    age: Float32Array;
    life: Float32Array;
    seed: Float32Array;
    size: Float32Array;
    rng: number;
  } | null = null;
  private mythArcsMesh: THREE.Mesh | null = null;
  private mythArcsMat: THREE.ShaderMaterial | null = null;
  private mythArcState: {
    timer: number;
    rng: number;
    segIdx: number;
    maxSegs: number;
    scratchX: Float32Array;
    scratchY: Float32Array;
    scratchZ: Float32Array;
    posBuf: Float32Array | null;
    tanBuf: Float32Array | null;
    uvBuf: Float32Array | null;
    alpBuf: Float32Array | null;
    sedBuf: Float32Array | null;
  } | null = null;

  /** Set the active 3D livery (`'flame_phantom'`, `'plasma_ion'`, `'nebula_prism'`, `'aurora_jade'`, or `'stock'`) without shader recompilation. */
  public setSkin(skinId: JetSkinId): void {
    const prevMode = this.skinU.uSkinMode.value;
    this.skinId = skinId;
    const spec = JET_SKIN_BY_ID[skinId] ?? JET_SKIN_BY_ID.flame_phantom;
    this.skinU.uSkinMode.value = spec.shaderMode;
    this.applySkinMaterialProps();
    this.syncSkinFXPalette();
    this.nocturneB2?.setSkin(skinId);
    if (spec.shaderMode !== prevMode && spec.shaderMode > 0) {
      this.triggerSkinPulse();
    }
  }

  public getSkin(): JetSkinId {
    return this.skinId;
  }

  /** Enable or disable floating 3D wing/tail holographic tactical crest rings. */
  public setHoloAuraEnabled(enabled: boolean): void {
    this.holoAuraEnabled = enabled;
    if (this.holoAuraGroup) {
      this.holoAuraGroup.visible = enabled && this.skinId === 'myth_sovereign' && !this.insideOn;
    }
  }

  public getHoloAuraEnabled(): boolean {
    return this.holoAuraEnabled;
  }

  /** Trigger the choreographed 2.6 s Valorant-tier Myth × Machine Awaken Ritual (implosion -> fracture wave -> Singularity climax). */
  public triggerMythRitual(): void {
    this.skinU.uMythRitualPhase.value = 0;
    this.skinU.uMythRitual.value = 1;
    this.mythRitualClimaxFired = false;
    this.skinU.uMythCharge.value = 1.0;
    this.mythStormFlash = 0.85;
    this.mythSuppressNextShockwave = true;
    this.triggerSkinPulse();
    this.mythSuppressNextShockwave = false;
    if (this.skinId === 'myth_sovereign' && this.mythArcState) {
      this.rebuildMythArcs();
    }
  }

  /** Return current live Myth × Machine kinetic Storm Charge [0..1]. */
  public getMythCharge(): number {
    return this.skinU.uMythCharge.value;
  }

  /** Return discrete Storm Charge tier 0..5 (0 Idle <0.28, 1 Spark <0.45, 2 Surge <0.62, 3 Tempest <0.78, 4 Sovereign <0.92, 5 Overload >=0.92). */
  public getMythChargeTier(): number {
    const c = this.skinU.uMythCharge.value;
    if (c < 0.28) return 0;
    if (c < 0.45) return 1;
    if (c < 0.62) return 2;
    if (c < 0.78) return 3;
    if (c < 0.92) return 4;
    return 5;
  }

  /** Enable or disable Hangar floor grounding lightning bolts snapping from ventral wings/intakes to the epoxy deck. */
  public setMythGroundMode(onGround: boolean): void {
    if (this.mythGroundMode === onGround) return;
    this.mythGroundMode = onGround;
    if (this.skinId === 'myth_sovereign' && this.mythArcState) {
      this.rebuildMythArcs();
    }
  }

  /** Return live flickering ultraviolet lightning flash intensity [0..1] for Hangar floor/lighting reactivity. */
  public getMythStormFlash(): number {
    return this.mythStormFlash;
  }

  private triggerMythShockwave(): void {
    if (this.skinId !== 'myth_sovereign' || this.insideOn) return;
    this.mythShockwaveAge = 0;
    this.mythShockwaveSpin = 0;
    if (this.mythShockwaveGroup) {
      this.mythShockwaveGroup.visible = true;
    }
  }

  /** Set the ambient planet/sky rim color reflected cleanly through thin-film clearcoat and nebula depth. */
  public setWorldTint(color: THREE.ColorRepresentation): void {
    this.skinU.uWorldTint.value.set(color);
  }

  /** Update camera position in jet local rest-pose space for crisp 3D wing parallax depth. */
  public setSkinCameraWorld(camWorld: THREE.Vector3): void {
    this.root.updateMatrixWorld();
    this.skinTmpV.copy(camWorld).applyMatrix4(this.skinTmpM.copy(this.root.matrixWorld).invert());
    this.skinU.uSkinCamLocal.value.copy(this.skinTmpV);
  }

  /** Trigger a radial energy shockwave sweeping across the 3D skin (on click, AB light-off, Mach cone, or world switch). */
  public triggerSkinPulse(pos?: THREE.Vector3, isWorldSpace = false): void {
    if (pos) {
      if (isWorldSpace) {
        this.root.updateMatrixWorld();
        this.skinTmpV.copy(pos).applyMatrix4(this.skinTmpM.copy(this.root.matrixWorld).invert());
        this.skinU.uSkinPulseOrigin.value.copy(this.skinTmpV);
      } else {
        this.skinU.uSkinPulseOrigin.value.copy(pos);
      }
      this.mythStrikePoint.copy(this.skinU.uSkinPulseOrigin.value);
      this.mythStrikeAge = 0;
    } else {
      const zNose = this.airframeId === 'gripen' ? -5.6 : this.airframeId === 'su30' ? -9.8 : this.airframeId === 'b2' ? -4.0 : -7.5;
      this.skinU.uSkinPulseOrigin.value.set(0, 0.2, zNose);
    }
    this.skinU.uSkinPulseAge.value = 0;
    this.nocturneB2?.pulse(pos ? this.skinU.uSkinPulseOrigin.value : undefined);
    if (this.skinId === 'myth_sovereign') {
      this.skinU.uMythCharge.value = Math.min(1.0, this.skinU.uMythCharge.value + 0.34);
      if (!this.mythSuppressNextShockwave) {
        this.triggerMythShockwave();
      }
      if (this.mythArcState && pos) {
        this.rebuildMythArcs();
      }
    }
  }

  /** Set exterior canopy film tint (`'clear'`, `'smoked'`, or `'gold'`) without obscuring cockpit view. */
  public setCanopyTint(tint: CanopyTintId): void {
    this.canopyTint = tint;
    this.skinU.uCanopyMode.value = tint === 'gold' ? 2 : tint === 'smoked' ? 1 : 0;
    this.applyCanopyMaterialProps();
    this.nocturneB2?.setCanopyTint(tint);
  }

  /** Feed live Solaris telemetry into the B-2 Spirit's native 16-surface 3D flight deck. */
  public syncB2Telemetry(telemetry: JetTelemetry): void {
    this.nocturneB2?.syncTelemetry(telemetry);
  }

  public getCanopyTint(): CanopyTintId {
    return this.canopyTint;
  }

  private getMarkingsTexture(): THREE.CanvasTexture {
    if (this.markingsTex) return this.markingsTex;
    const c = document.createElement('canvas');
    c.width = 2048;
    c.height = 512;
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    ctx.clearRect(0, 0, c.width, c.height);
    // High-DPI stencil 'SB-143' matching SU-30MKI forward cheek nomenclature
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '800 328px "Bahnschrift", "DIN Condensed", "Arial Narrow", "Inter", sans-serif';
    ctx.fillStyle = '#090b10';
    ctx.fillText('SB-143', 1024, 264);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 16;
    this.markingsTex = t;
    this.skinU.uMarkingsTex.value = t;
    this.disposables.push(t);
    return t;
  }

  /** Lazy-init neutral ivory fallback + async browser load of full-color 2K Myth x Machine livery atlas (sRGB). */
  private getMythReliefTexture(): THREE.Texture {
    if (this.mythReliefTex) return this.mythReliefTex;
    const fallback = new THREE.DataTexture(new Uint8Array([220, 215, 206, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.needsUpdate = true;
    this.mythReliefTex = fallback;
    this.skinU.uMythReliefTex.value = fallback;
    this.disposables.push(fallback);

    if (typeof window !== 'undefined' && typeof Image !== 'undefined') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 16;
        tex.needsUpdate = true;
        this.mythReliefTex = tex;
        this.skinU.uMythReliefTex.value = tex;
        this.disposables.push(tex);
      };
      img.src = assetUrl('textures/myth_relief_atlas.webp');
    }
    return fallback;
  }

  /** Lazy-init linear 1:1 aligned 2K Myth x Machine Depth/POM Height (R), Purple Emissive (G), and Cavity AO (B) atlas. */
  private getMythFxTexture(): THREE.Texture {
    if (this.mythFxTex) return this.mythFxTex;
    const fallback = new THREE.DataTexture(new Uint8Array([165, 0, 40, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.NoColorSpace;
    fallback.needsUpdate = true;
    this.mythFxTex = fallback;
    this.skinU.uMythFxTex.value = fallback;
    this.disposables.push(fallback);

    if (typeof window !== 'undefined' && typeof Image !== 'undefined') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.NoColorSpace;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 16;
        tex.needsUpdate = true;
        this.mythFxTex = tex;
        this.skinU.uMythFxTex.value = tex;
        this.disposables.push(tex);
      };
      img.src = assetUrl('textures/myth_fx_atlas.webp');
    }
    return fallback;
  }

  /** Lazy-init seamless toroidal deep obsidian-void singularity chamber texture for Myth × Machine 3D parallax (sRGB). */
  private getMythVoidTexture(): THREE.Texture {
    if (this.mythVoidTex) return this.mythVoidTex;
    const fallback = new THREE.DataTexture(new Uint8Array([14, 7, 28, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.wrapS = THREE.RepeatWrapping;
    fallback.wrapT = THREE.RepeatWrapping;
    fallback.needsUpdate = true;
    this.mythVoidTex = fallback;
    this.skinU.uMythVoidTex.value = fallback;
    this.disposables.push(fallback);

    if (typeof window !== 'undefined' && typeof Image !== 'undefined') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (this.disposed) return;
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 16;
        tex.needsUpdate = true;
        this.mythVoidTex = tex;
        this.skinU.uMythVoidTex.value = tex;
        this.disposables.push(tex);
      };
      img.src = assetUrl('textures/myth_parallax_void.webp');
    }
    return fallback;
  }

  /** Lazy-init 4x4 additive Myth VFX sprite sheet (ONLY bound on separate additive VFX ShaderMaterials, ZERO hull samplers). */
  private getMythSpriteTexture(): THREE.Texture {
    if (this.mythSpriteTex) return this.mythSpriteTex;
    const fallback = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
    fallback.colorSpace = THREE.SRGBColorSpace;
    fallback.wrapS = THREE.ClampToEdgeWrapping;
    fallback.wrapT = THREE.ClampToEdgeWrapping;
    fallback.needsUpdate = true;
    this.mythSpriteTex = fallback;
    this.disposables.push(fallback);

    if (typeof window !== 'undefined' && typeof Image !== 'undefined') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (this.disposed) return;
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.anisotropy = 16;
        tex.needsUpdate = true;
        this.mythSpriteTex = tex;
        if (this.holoAuraMat) {
          this.holoAuraMat.uniforms.uMythSpriteTex.value = tex;
        }
        if (this.mythShockwaveMat) {
          this.mythShockwaveMat.uniforms.uMythSpriteTex.value = tex;
        }
        this.disposables.push(tex);
      };
      img.src = assetUrl('textures/myth_fx_sprites.webp');
    }
    return fallback;
  }

  private applySkinMaterialProps(): void {
    const mode = this.skinU.uSkinMode.value;
    const isCustom = mode > 0.5;
    for (const mat of this.hullSkinMats) {
      const stock = mat.userData.stockProps as
        | {
            color: THREE.Color;
            roughness: number;
            metalness: number;
            emissive: THREE.Color;
            emissiveIntensity: number;
            clearcoat: number;
            clearcoatRoughness: number;
            envMapIntensity: number;
            aoMapIntensity: number;
            normalScale: THREE.Vector2;
            iridescence?: number;
            iridescenceIOR?: number;
          }
        | undefined;
      if (isCustom) {
        if (!mat.userData.stockMaps) {
          mat.userData.stockMaps = {
            aoMap: mat.aoMap,
            roughnessMap: mat.roughnessMap,
            metalnessMap: mat.metalnessMap,
            normalMap: mat.normalMap,
            bumpMap: mat.bumpMap,
          };
        }
        const isRivet = !!mat.userData.isRivetLayer;
        mat.color.setHex(0xffffff);
        mat.roughness = 1.0;
        mat.metalness = 1.0;
        mat.emissive.setHex(0xffffff);
        mat.emissiveIntensity = 1.0;
        mat.clearcoat = isRivet ? 0.10 : mode === 5 ? 0.46 : 0.48;
        mat.clearcoatRoughness = isRivet ? 0.28 : mode === 5 ? 0.14 : 0.18;
        mat.envMapIntensity = mode === 5 ? 0.36 : 0.40;
        mat.aoMapIntensity = 0.0;
        // Strip muddy low-res Sketchfab camo AO/dirt/bump maps on bespoke finishes; procedural micro-seams supply clean panel crispness
        const hadMaps = !!(mat.aoMap || mat.roughnessMap || mat.metalnessMap || mat.normalMap || mat.bumpMap);
        mat.aoMap = null;
        mat.roughnessMap = null;
        mat.metalnessMap = null;
        mat.normalMap = null;
        mat.bumpMap = null;
        mat.iridescence = isRivet ? 0.04 : mode === 5 ? 0.02 : mode === 4 ? 0.14 : mode === 3 ? 0.20 : mode === 2 ? 0.16 : 0.06;
        mat.iridescenceIOR = mode === 5 ? 1.60 : mode === 2 ? 1.50 : mode === 3 ? 1.62 : mode === 4 ? 1.56 : 1.42;
        mat.iridescenceThicknessRange = mode === 5 ? [240, 520] : mode === 4 ? [240, 480] : mode === 3 ? [260, 520] : [180, 400];
        mat.normalScale?.set(0.04, 0.04);
        if (hadMaps) mat.needsUpdate = true;
      } else if (stock) {
        const smaps = mat.userData.stockMaps as
          | { aoMap: THREE.Texture | null; roughnessMap: THREE.Texture | null; metalnessMap: THREE.Texture | null; normalMap: THREE.Texture | null; bumpMap?: THREE.Texture | null }
          | undefined;
        if (smaps) {
          const needRestore = mat.aoMap !== smaps.aoMap || mat.normalMap !== smaps.normalMap || mat.bumpMap !== (smaps.bumpMap ?? null);
          mat.aoMap = smaps.aoMap;
          mat.roughnessMap = smaps.roughnessMap;
          mat.metalnessMap = smaps.metalnessMap;
          mat.normalMap = smaps.normalMap;
          mat.bumpMap = smaps.bumpMap ?? null;
          if (needRestore) mat.needsUpdate = true;
        }
        mat.color.copy(stock.color);
        mat.roughness = stock.roughness;
        mat.metalness = stock.metalness;
        mat.emissive.copy(stock.emissive);
        mat.emissiveIntensity = stock.emissiveIntensity;
        mat.clearcoat = stock.clearcoat;
        mat.clearcoatRoughness = stock.clearcoatRoughness;
        mat.envMapIntensity = stock.envMapIntensity;
        mat.aoMapIntensity = stock.aoMapIntensity;
        mat.iridescence = stock.iridescence ?? 0.001;
        mat.iridescenceIOR = stock.iridescenceIOR ?? 1.35;
        if (stock.normalScale) mat.normalScale?.copy(stock.normalScale);
      }
    }
  }

  private applyCanopyMaterialProps(): void {
    const inside = this.insideOn;
    const tint = this.canopyTint;
    for (const mat of this.canopyMats) {
      if (!mat.userData.stockCanopyMaps) {
        mat.userData.stockCanopyMaps = {
          map: mat.map,
          aoMap: mat.aoMap,
          roughnessMap: mat.roughnessMap,
          metalnessMap: mat.metalnessMap,
          normalMap: mat.normalMap,
        };
      }
      const hadCanopyMaps = !!(mat.map || mat.aoMap || mat.roughnessMap || mat.metalnessMap || mat.normalMap);
      if (hadCanopyMaps) {
        // Strip Sketchfab canopy dust/scratch roughness maps so exterior acrylic reads optical Swiss watch glass
        mat.map = null;
        mat.aoMap = null;
        mat.roughnessMap = null;
        mat.metalnessMap = null;
        mat.normalMap = null;
        mat.needsUpdate = true;
      }
      if (inside) {
        mat.color.setHex(0xb8c4cc);
        mat.roughness = 0.025;
        mat.metalness = 0.0;
        mat.opacity = mat === this.canopyGlass ? 0.06 : 0.055;
        mat.envMapIntensity = 0.35;
        mat.iridescence = 0.05;
      } else if (tint === 'gold') {
        mat.color.setHex(0xd4962a);
        mat.roughness = 0.022;
        mat.metalness = 0.24;
        mat.opacity = 0.36;
        mat.envMapIntensity = 1.25;
        mat.iridescence = 0.92;
        mat.iridescenceIOR = 1.82;
        mat.iridescenceThicknessRange = [290, 540];
        mat.clearcoat = 1.0;
        mat.clearcoatRoughness = 0.025;
      } else if (tint === 'smoked') {
        mat.color.setHex(0x0c0e13);
        mat.roughness = 0.025;
        mat.metalness = 0.10;
        mat.opacity = 0.54;
        mat.envMapIntensity = 1.05;
        mat.iridescence = 0.08;
        mat.iridescenceIOR = 1.45;
        mat.clearcoat = 1.0;
        mat.clearcoatRoughness = 0.03;
      } else {
        // Ultra-clear optical sapphire acrylic revealing cockpit seats sharply
        mat.color.setHex(0xe8f1fa);
        mat.roughness = 0.016;
        mat.metalness = 0.01;
        mat.transparent = true;
        mat.depthWrite = false;
        mat.opacity = 0.14;
        mat.envMapIntensity = 0.72;
        mat.iridescence = 0.04;
        mat.iridescenceIOR = 1.38;
        mat.clearcoat = 1.0;
        mat.clearcoatRoughness = 0.022;
      }
    }
  }

  /** The procedural airframe: flown until a loaded model takes over. */
  private body = new THREE.Group();
  /** A loaded airframe model (see loadAirframe), or null. */
  public airframe: THREE.Object3D | null = null;
  private insideMeshes: THREE.Object3D[] = [];
  private readonly clipU = {
    uClipOn: { value: 0 },
    uRootInv: { value: new THREE.Matrix4() },
  };
  private insideOn = false;
  private glassInside: THREE.MeshStandardMaterial | null = null;
  /** The Sun's direction in view space, and how much it lights the canopy (0 shade .. 1). */
  private glassSun = { value: new THREE.Vector3(0, 0, -1) };
  private glassSunK = { value: 0 };
  /** The eye in the jet's frame (metres), and the jet frame's rotation to world: for the pilot's reflection. */
  private glassEye = { value: new THREE.Vector3(0, 0.6, -4.6) };
  private glassToWorld = { value: new THREE.Matrix3() };
  private glassTmp = new THREE.Vector3();
  private glassMat4 = new THREE.Matrix4();

  /** Where the eye is (world position, in the scene the cockpit is drawn in): the canopy mirrors the pilot. */
  public setGlassEye(eyeWorld: THREE.Vector3): void {
    this.root.updateMatrixWorld();
    this.glassEye.value.copy(this.root.worldToLocal(this.glassTmp.copy(eyeWorld)));
    this.glassToWorld.value.setFromMatrix4(this.glassMat4.extractRotation(this.root.matrixWorld));
  }

  /** The Sun on the canopy glass: its direction in the overlay camera's view, and strength. */
  public setGlassSun(viewDir: THREE.Vector3, k: number): void {
    this.glassSun.value.copy(viewDir).normalize();
    this.glassSunK.value = k;
  }

  /**
   * The canopy reflects this: the lit cockpit captured from the pilot's eye, with the world outside
   * round it. Sampled as it is, sharp, by the glass's own shader: near-mirror glass needs no
   * prefiltered (blurred) copy, whose making every few frames cost the GPU 40-60 ms
   */
  public setGlassReflection(map: THREE.CubeTexture | THREE.Texture | null): void {
    this.glassEnv.value = map;
    this.glassEnvK.value = map ? 1 : 0;
  }
  private glassEnv: { value: THREE.Texture | null } = { value: null };
  private glassEnvK = { value: 0 };
  private glassInsideBlend = { value: 1 };

  /** The canopy bubble (hidden while the cockpit is captured for its own reflection). */
  public get canopyBubble(): THREE.Mesh | null {
    return this.bubble;
  }
  private bubble: THREE.Mesh | null = null;

  /**
   * One continuous canopy bubble through the measured stations: at each, an arch from sill to sill
   * over the crown (a superellipse, flatter at the top as real canopies are), drawn a few mm
   * outside the model's own glass. No pieces, no seams, so the glass reads as one sweep round you.
   */
  private buildBubble(profile: Array<[number, number, number, number]>): THREE.Mesh {
    const nz = 64;
    const na = 56;
    const pos: number[] = [];
    const uvs: number[] = [];
    const idx: number[] = [];
    const at = (z: number): [number, number, number] => {
      if (z <= profile[0][0]) return [profile[0][1], profile[0][2], profile[0][3]];
      for (let i = 1; i < profile.length; i++) {
        const [z1, s1, c1, w1] = profile[i];
        const [z0, s0, c0, w0] = profile[i - 1];
        if (z <= z1) {
          const f = (z - z0) / (z1 - z0);
          const e = f * f * (3 - 2 * f);
          return [s0 + (s1 - s0) * f, c0 + (c1 - c0) * e, w0 + (w1 - w0) * f];
        }
      }
      const last = profile[profile.length - 1];
      return [last[1], last[2], last[3]];
    };
    const z0 = profile[0][0];
    const z1 = profile[profile.length - 1][0];
    for (let i = 0; i <= nz; i++) {
      const z = z0 + ((z1 - z0) * i) / nz;
      const [sill, crown, half] = at(z);
      for (let j = 0; j <= na; j++) {
        const t = (j / na) * Math.PI;
        const c = Math.cos(t);
        const sn = Math.sin(t);
        // Superellipse arch (exponent 2.6): sides near vertical, a broad rounded top
        const x = -Math.sign(c) * Math.pow(Math.abs(c), 2 / 2.6) * half * 1.012;
        const y = sill + Math.pow(sn, 2 / 2.6) * (crown - sill) * 1.008 + 0.004;
        pos.push(x, y, z);
        uvs.push(j / na, i / nz);
      }
    }
    for (let i = 0; i < nz; i++) {
      for (let j = 0; j < na; j++) {
        const a = i * (na + 1) + j;
        const b = a + na + 1;
        idx.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    // Round the arch (0 left sill .. 1 right sill) and along it (0 nose .. 1 rear bow)
    g.setAttribute('aGlassUv', new THREE.Float32BufferAttribute(uvs, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    this.disposables.push(g);
    const mesh = new THREE.Mesh(g, this.insideGlass());
    mesh.name = 'canopy_bubble';
    mesh.renderOrder = 30;
    mesh.frustumCulled = false;
    mesh.userData.noAO = true;
    mesh.visible = false;
    return mesh;
  }

  /** The canopy's frame seen from inside: the sill rails with their seals, and the rear bow. */
  private canopyFrame: THREE.Group | null = null;

  /**
   * The frame the bubble sits in, built on the bubble's own shape so glass and frame meet exactly:
   * along each side a sill rail (a painted, chamfered extrusion with the glass seated in a black
   * rubber seal, bolt heads along its top), and behind the head the rear bow, an arch of the same
   * section. No bow in front: the canopy is one long oval of clear acrylic from the nose back, as
   * in a single-piece bubble canopy. It is what makes the glass's shape legible from inside.
   */
  private buildCanopyFrame(profile: Array<[number, number, number, number]>): THREE.Group {
    const group = new THREE.Group();
    group.name = 'canopy_frame';
    // Anti-glare anodized military charcoal canopy rail (matches the Gripen/Su-30 cockpit coaming)
    const paint = new THREE.MeshStandardMaterial({ color: 0x262b31, roughness: 0.78, metalness: 0.2, envMapIntensity: 0.42 });
    const seal = new THREE.MeshStandardMaterial({ color: 0x070809, roughness: 0.9, metalness: 0, envMapIntensity: 0.25 });
    const steel = new THREE.MeshStandardMaterial({ color: 0x454b52, roughness: 0.52, metalness: 0.58, envMapIntensity: 0.5 });
    this.disposables.push(paint, seal, steel);
    const z0 = profile[0][0];
    const z1 = profile[profile.length - 1][0];
    // Rail and seal sections: a = towards the cockpit's middle (m), b = up (m), glass edge at 0,0
    const rail: Array<[number, number]> = [[-0.014, -0.034], [0.062, -0.034], [0.074, -0.012], [0.068, 0.006], [0.03, 0.016], [-0.014, 0.016]];
    const bead: Array<[number, number]> = [[0.001, 0.015], [0.018, 0.015], [0.016, 0.026], [0.009, 0.031], [0.003, 0.027]];
    const tmp = new THREE.Vector3();
    const n = 72;
    for (const side of [-1, 1]) {
      const st: Array<{ p: THREE.Vector3; across: THREE.Vector3; up: THREE.Vector3 }> = [];
      // The rails start a little behind the nose, where the bubble is tall enough to have a side
      const za = z0 + (z1 - z0) * 0.06;
      for (let i = 0; i <= n; i++) {
        const z = za + ((z1 + 0.03 - za) * i) / n;
        const [sill, crown, half] = bubbleStation(profile, Math.min(z, z1));
        archPoint(sill, crown, half, side < 0 ? 0 : Math.PI, z, tmp);
        st.push({ p: tmp.clone(), across: new THREE.Vector3(-Math.sign(tmp.x), 0, 0), up: new THREE.Vector3(0, 1, 0) });
      }
      for (const [sec, mat] of [[rail, paint], [bead, seal]] as const) {
        const g = sweep(st, sec as Array<[number, number]>);
        this.disposables.push(g);
        const m = new THREE.Mesh(g, mat);
        m.renderOrder = 29;
        group.add(m);
      }
      // Bolt heads along the rail's top
      const boltGeo = new THREE.CylinderGeometry(0.0035, 0.004, 0.0015, 10);
      this.disposables.push(boltGeo);
      const count = Math.floor((z1 - za) / 0.11);
      const bolts = new THREE.InstancedMesh(boltGeo, steel, count);
      const mtx = new THREE.Matrix4();
      for (let i = 0; i < count; i++) {
        const z = za + 0.06 + i * 0.11;
        const [sill, crown, half] = bubbleStation(profile, z);
        archPoint(sill, crown, half, side < 0 ? 0 : Math.PI, z, tmp);
        mtx.makeTranslation(tmp.x - Math.sign(tmp.x) * 0.045, tmp.y + 0.013, z);
        bolts.setMatrixAt(i, mtx);
      }
      group.add(bolts);
    }
    // The rear bow: the arch of the last station, the same section turned to face forward
    {
      const [sill, crown, half] = bubbleStation(profile, z1);
      const st: Array<{ p: THREE.Vector3; across: THREE.Vector3; up: THREE.Vector3 }> = [];
      const centre = new THREE.Vector3(0, sill, z1);
      const na = 64;
      for (let j = 0; j <= na; j++) {
        const t = (j / na) * Math.PI;
        const p = archPoint(sill, crown, half, t, z1 + 0.012, new THREE.Vector3());
        // Inward: towards the arch's middle, in the arch's plane
        const across = new THREE.Vector3(centre.x - p.x, (centre.y + (crown - sill) * 0.25) - p.y, 0).normalize();
        st.push({ p, across, up: new THREE.Vector3(0, 0, 1) });
      }
      const bow: Array<[number, number]> = [[-0.012, -0.02], [0.05, -0.02], [0.06, 0.0], [0.055, 0.055], [-0.012, 0.065]];
      const bowSeal: Array<[number, number]> = [[0.0, -0.032], [0.016, -0.032], [0.014, -0.02], [0.002, -0.02]];
      for (const [sec, mat] of [[bow, paint], [bowSeal, seal]] as const) {
        const g = sweep(st, sec as Array<[number, number]>);
        this.disposables.push(g);
        const m = new THREE.Mesh(g, mat);
        m.renderOrder = 29;
        group.add(m);
      }
    }
    group.visible = false;
    return group;
  }

  /**
   * The canopy from inside, as glass: almost clear looking straight through, a mirror of the sky
   * at grazing angles (Fresnel), so the bubble is felt all round you, with the Sun's glint on it.
   * No diffuse colour (glass does not scatter), only reflection of the environment cube (the real
   * scene from where the jet is) and the Sun; the opacity follows the Fresnel term, so the
   * reflection shows where real glass reflects and nowhere else.
   */
  private insideGlass(): THREE.MeshStandardMaterial {
    if (this.glassInside) return this.glassInside;
    const m = new THREE.MeshStandardMaterial({ color: 0x000000, metalness: 0, roughness: 0.03, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      // Glass adds its reflection to what is seen through it and takes away only a little (its tint,
      // its dust): colour + background x (1 - alpha), the colour already weighted by the Fresnel term
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uGlassSun = this.glassSun;
      shader.uniforms.uGlassSunK = this.glassSunK;
      shader.uniforms.uGlassEnv = this.glassEnv;
      shader.uniforms.uGlassEnvK = this.glassEnvK;
      shader.uniforms.uGlassInsideBlend = this.glassInsideBlend;
      shader.uniforms.uGlassEye = this.glassEye;
      shader.uniforms.uGlassToWorld = this.glassToWorld;
      // Dust and wiped smears fixed to the glass itself (they shift with the head, as on a real canopy)
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vGlassLocal;\nattribute vec2 aGlassUv;\nvarying vec2 vGlassUv;\nvarying vec3 vGlassNrm;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlassLocal = position;\nvGlassUv = aGlassUv;\nvGlassNrm = objectNormal;');
      // Only the environment is reflected (the real scene from the jet, the Sun in it once, where
      // it is): the cockpit's own lamps made a row of false highlights slide across the bubble
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
reflectedLight.directSpecular = vec3(0.0);
reflectedLight.directDiffuse = vec3(0.0);
// The scene's blurred environment too: the glass reflects its own sharp capture (uGlassEnv)
reflectedLight.indirectSpecular = vec3(0.0);
reflectedLight.indirectDiffuse = vec3(0.0);`,
      );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
uniform vec3 uGlassSun;
uniform float uGlassSunK;
uniform samplerCube uGlassEnv;
uniform float uGlassEnvK;
uniform float uGlassInsideBlend;
varying vec3 vGlassLocal;
varying vec2 vGlassUv;
varying vec3 vGlassNrm;
uniform vec3 uGlassEye;
uniform mat3 uGlassToWorld;
// Ray against an ellipsoid (centre c, radii r): distance along the ray, or -1
float gEllipsoid(vec3 o, vec3 d, vec3 c, vec3 r) {
  vec3 oc = (o - c) / r;
  vec3 dd = d / r;
  float a = dot(dd, dd);
  float b = dot(oc, dd);
  float h = b * b - a * (dot(oc, oc) - 1.0);
  if (h < 0.0) return -1.0;
  float t = (-b - sqrt(h)) / a;
  return t > 0.0 ? t : -1.0;
}
float gH(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float gSpecks(vec3 p, float scale) {
  vec3 q = p * scale;
  vec3 c = floor(q);
  vec3 f = fract(q) - 0.5;
  float r = 0.06 + 0.16 * gH(c + 3.1);
  return step(0.84, gH(c)) * (1.0 - smoothstep(r * 0.3, r, length(f)));
}
// Fine acrylic canopy micro-scratches / cleaning hairline arcs (visible only under direct sunlight)
float gMicroScratch(vec2 uv) {
  vec2 p = uv * vec2(18.0, 26.0);
  vec2 cell = floor(p);
  vec2 f = fract(p) - 0.5;
  float h = gH(vec3(cell, 7.3));
  if (h < 0.72) return 0.0;
  float ang = (h - 0.72) * 22.0;
  float cs = cos(ang), sn = sin(ang);
  vec2 r = vec2(f.x * cs - f.y * sn, f.x * sn + f.y * cs);
  float len = 0.26 + 0.18 * fract(h * 19.7);
  float line = (1.0 - smoothstep(0.002, 0.014, abs(r.y))) * (1.0 - smoothstep(len * 0.4, len, abs(r.x)));
  return line;
}`)
        .replace(
        '#include <opaque_fragment>',
        `{
  vec3 V = normalize(vViewPosition);
  float nv = abs(dot(normalize(normal), V));
  float fres = pow(1.0 - nv, 3.8);
  // Coated fighter acrylic canopy: keep center forward sightline crystal-clear (~1% reflection)
  // so no dark cockpit/wing silhouette clouds the sky; build grazing reflection on side dome curves
  vec3 reflDir = inverseTransformDirection(reflect(-V, normalize(normal)), viewMatrix);
  float sideDoming = smoothstep(0.14, 0.78, abs(vGlassUv.x - 0.5) * 2.0 + 0.35 * (1.0 - nv));
  float reflK = mix(0.010, 0.26, pow(1.0 - nv, 4.6)) * sideDoming;
  vec3 mirrored = textureCube(uGlassEnv, reflDir).rgb;
  // Softly compress HDR reflection spikes so direct bright clouds never wash the canopy milky white
  mirrored = mirrored / (vec3(1.0) + mirrored * 0.42);
  // The pilot in the glass: only faintly visible on steep side shoulders (never floating in center sky)
  if (sideDoming > 0.25) {
    vec3 Vl = normalize(vGlassLocal - uGlassEye);
    vec3 Rl = reflect(Vl, normalize(vGlassNrm));
    vec3 headC = uGlassEye + vec3(0.0, 0.025, 0.075);
    float tHead = gEllipsoid(vGlassLocal, Rl, headC, vec3(0.145, 0.16, 0.16));
    vec3 shC = uGlassEye + vec3(0.0, -0.31, 0.13);
    float tSh = gEllipsoid(vGlassLocal, Rl, shC, vec3(0.27, 0.11, 0.14));
    if (tHead > 0.0 || tSh > 0.0) {
      bool head = tHead > 0.0 && (tSh < 0.0 || tHead < tSh);
      vec3 H = vGlassLocal + Rl * (head ? tHead : tSh);
      vec3 hn = normalize(head ? (H - headC) / vec3(0.145, 0.16, 0.16) : (H - shC) / vec3(0.27, 0.11, 0.14));
      vec3 nW = normalize(uGlassToWorld * hn);
      // Lit by the world round it: the environment in the surface's own direction and from above
      vec3 upW = normalize(uGlassToWorld * vec3(0.0, 1.0, 0.0));
      vec3 amb = (textureCube(uGlassEnv, nW).rgb + textureCube(uGlassEnv, upW).rgb) * 0.5;
      vec3 obj;
      if (head) {
        // The visor across the face: dark, gold-coated, a mirror itself; the shell a light grey
        bool visor = hn.z < -0.2 && hn.y > -0.45 && hn.y < 0.38;
        vec3 vr = textureCube(uGlassEnv, reflect(nW, upW)).rgb;
        obj = visor ? vec3(0.05, 0.04, 0.022) + vr * vec3(0.32, 0.26, 0.14) : vec3(0.58, 0.6, 0.62) * amb * (0.65 + 0.35 * max(hn.y, 0.0));
      } else {
        // Shoulders: olive flight suit under the harness straps
        float strap = step(abs(abs(hn.x) - 0.45), 0.08);
        obj = mix(vec3(0.21, 0.22, 0.16), vec3(0.06, 0.06, 0.055), strap) * amb;
      }
      mirrored = mix(mirrored, obj, smoothstep(0.25, 0.72, sideDoming) * 0.75);
    }
  }
  outgoingLight = mirrored * reflK * uGlassEnvK;
  float a = 0.005 + 0.17 * fres;
  // Subtle laminated fighter canopy cool-emerald coating tint (scaled by scene light so night sky stays crisp)
  float envL = min(1.0, dot(mirrored, vec3(0.33)));
  outgoingLight += vec3(0.002, 0.006, 0.008) * (uGlassSunK * 0.70 + envL * 0.85);
  // Near the frame the acrylic is thick and seen edge-on: green-teal laminated edge rim deepening
  // into the rubber seal so the bubble outline stays crisp from inside
  float toSill = min(vGlassUv.x, 1.0 - vGlassUv.x);
  float toEnd = min(vGlassUv.y * 1.6, 1.0 - vGlassUv.y);
  float rim = 1.0 - smoothstep(0.0, 0.068, min(toSill, toEnd * 0.6));
  outgoingLight += vec3(0.010, 0.038, 0.034) * rim + mirrored * 0.20 * rim * rim * uGlassEnvK;
  a += 0.11 * rim + 0.20 * rim * rim * rim;
  // Warm solar specular glint drawn crisply along the bubble curve
  vec3 sunV = normalize(uGlassSun);
  float sAlign = max(dot(reflect(-V, normalize(normal)), sunV), 0.0);
  float glint = pow(sAlign, 1100.0) * 5.2 + pow(sAlign, 72.0) * 0.10;
  outgoingLight += vec3(1.0, 0.94, 0.82) * glint * uGlassSunK;
  a += min(0.45, glint * 0.18) * uGlassSunK;
  // Micro-dust and fine acrylic hairline scratches: localized toward arched side glazing & direct sun cone
  float centerClear = smoothstep(0.18, 0.68, abs(vGlassUv.x - 0.5) * 2.0);
  float dust = (gSpecks(vGlassLocal, 145.0) + 0.65 * gSpecks(vGlassLocal + 3.7, 320.0)) * centerClear;
  float scratch = (gMicroScratch(vGlassUv) + 0.5 * gMicroScratch(vGlassUv * 1.63 + vec2(0.31, 0.19))) * centerClear;
  float toward = pow(max(dot(-V, uGlassSun), 0.0), 6.0) * uGlassSunK;
  outgoingLight += vec3(1.0, 0.94, 0.80) * (dust * (0.004 + 1.35 * toward) + scratch * (0.002 + 0.28 * toward));
  a += dust * (0.008 + 0.22 * toward) + scratch * (0.003 + 0.08 * toward);
  outgoingLight *= uGlassInsideBlend;
  diffuseColor.a = clamp(a * uGlassInsideBlend, 0.0, 0.88);
}
#include <opaque_fragment>`,
      );
    };
    m.customProgramCacheKey = () => 'solaris-canopy-glass';
    this.glassInside = m;
    this.disposables.push(m);
    return m;
  }

  /** Cockpit or GoPro view: hide the exterior canopy frame and smoothly fade interior acrylic glazing. */
  public setInsideView(on: boolean, blendWeight = on ? 1 : 0): void {
    if (on) this.clipU.uRootInv.value.copy(this.root.matrixWorld).invert();
    this.glassInsideBlend.value = THREE.MathUtils.clamp(blendWeight, 0, 1);
    this.nocturneB2?.setInsideView(on, blendWeight);
    if (on === this.insideOn) return;
    this.insideOn = on;
    this.skinU.uSkinInside.value = on ? 1 : 0;
    this.applyCanopyMaterialProps();
    for (const m of this.insideMeshes) m.visible = !on;
    this.clipU.uClipOn.value = on ? 1 : 0;
    if (this.bubble) this.bubble.visible = on;
    if (this.canopyFrame) this.canopyFrame.visible = on;
    const fxVisible = this.skinId !== 'stock' && !on;
    const isMyth = this.skinId === 'myth_sovereign';
    if (this.holoAuraGroup) this.holoAuraGroup.visible = isMyth && this.holoAuraEnabled && !on;
    if (this.emberPoints) this.emberPoints.visible = fxVisible;
    if (this.mythArcsMesh) this.mythArcsMesh.visible = isMyth && this.holoAuraEnabled && !on;
    if (this.mythShockwaveGroup && on) this.mythShockwaveGroup.visible = false;
    if (this.mythStormLight && on) this.mythStormLight.intensity = 0;
  }

  private addInsideClip(
    m: THREE.MeshStandardMaterial,
    boxes: Array<{ min: [number, number, number]; max: [number, number, number] }>,
  ): void {
    const MAX_BOXES = 4;
    const count = Math.min(boxes.length, MAX_BOXES);
    if (count === 0) return;
    const mins: THREE.Vector3[] = [];
    const maxs: THREE.Vector3[] = [];
    for (let i = 0; i < MAX_BOXES; i++) {
      const b = boxes[Math.min(i, count - 1)];
      mins.push(new THREE.Vector3(...b.min));
      maxs.push(new THREE.Vector3(...b.max));
    }
    const prev = m.onBeforeCompile;
    const prevKey = m.customProgramCacheKey;
    const uniforms = {
      uClipCount: { value: count },
      uClipMin: { value: mins },
      uClipMax: { value: maxs },
    };
    m.onBeforeCompile = (shader, renderer) => {
      prev?.call(m, shader, renderer);
      Object.assign(shader.uniforms, this.clipU, uniforms);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>
uniform mat4 uRootInv;
varying vec3 vRootPos;`)
        .replace('#include <project_vertex>', `#include <project_vertex>
vRootPos = (uRootInv * modelMatrix * vec4(transformed, 1.0)).xyz;`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
uniform float uClipOn;
uniform int uClipCount;
uniform vec3 uClipMin[${MAX_BOXES}];
uniform vec3 uClipMax[${MAX_BOXES}];
varying vec3 vRootPos;`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
if (uClipOn > 0.5) {
  for (int i = 0; i < ${MAX_BOXES}; i++) {
    if (i < uClipCount && all(greaterThan(vRootPos, uClipMin[i])) && all(lessThan(vRootPos, uClipMax[i]))) discard;
  }
}`);
    };
    m.customProgramCacheKey = () => `${prevKey ? `${prevKey.call(m)}|` : ''}solaris-canopy-clip-${MAX_BOXES}`;
    m.needsUpdate = true;
  }

  /** Upgrade any MeshStandardMaterial to MeshPhysicalMaterial while preserving PBR maps & stock defaults. */
  private upgradeToPhysical(src: THREE.Material): THREE.MeshPhysicalMaterial {
    const sm = src as THREE.MeshStandardMaterial;
    const pm =
      src instanceof THREE.MeshPhysicalMaterial
        ? src
        : new THREE.MeshPhysicalMaterial({
            name: sm.name,
            color: sm.color?.clone(),
            map: sm.map,
            normalMap: sm.normalMap,
            normalScale: sm.normalScale?.clone(),
            roughnessMap: sm.roughnessMap,
            roughness: sm.roughness,
            metalnessMap: sm.metalnessMap,
            metalness: sm.metalness,
            aoMap: sm.aoMap,
            aoMapIntensity: sm.aoMapIntensity,
            bumpMap: sm.bumpMap,
            bumpScale: sm.bumpScale,
            emissive: sm.emissive?.clone(),
            emissiveMap: sm.emissiveMap,
            emissiveIntensity: sm.emissiveIntensity,
            transparent: sm.transparent,
            opacity: sm.opacity,
            alphaTest: sm.alphaTest,
            side: sm.side,
            depthWrite: sm.depthWrite,
            envMapIntensity: sm.envMapIntensity,
          });
    pm.name = sm.name;
    pm.userData = { ...sm.userData };
    pm.userData.stockProps = {
      color: pm.color.clone(),
      roughness: pm.roughness,
      metalness: pm.metalness,
      emissive: pm.emissive.clone(),
      emissiveIntensity: pm.emissiveIntensity,
      clearcoat: pm.clearcoat || 0.001,
      clearcoatRoughness: pm.clearcoatRoughness || 0.12,
      envMapIntensity: pm.envMapIntensity ?? 1.0,
      aoMapIntensity: pm.aoMapIntensity ?? 1.0,
      normalScale: pm.normalScale ? pm.normalScale.clone() : new THREE.Vector2(1, 1),
      opacity: pm.opacity,
      iridescence: pm.iridescence || 0.001,
      iridescenceIOR: pm.iridescenceIOR || 1.35,
    };
    if (pm.clearcoat === 0) pm.clearcoat = 0.001;
    if (pm.iridescence === 0) pm.iridescence = 0.001;
    return pm;
  }

  /** Stamp jet-local rest-pose `aRestPos` & `aRestNormal` attributes onto exterior meshes. */
  private stampRestPose(targetObj: THREE.Object3D): void {
    this.root.updateMatrixWorld(true);
    const toJet = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const m = new THREE.Matrix4();
    const nm = new THREE.Matrix3();
    const p = new THREE.Vector3();
    const n = new THREE.Vector3();
    targetObj.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const geo = mesh.geometry;
      const pos = geo.attributes.position;
      if (!pos || geo.attributes.aRestPos) return;
      m.multiplyMatrices(toJet, mesh.matrixWorld);
      nm.getNormalMatrix(m);
      const nor = geo.attributes.normal;
      const rp = new Float32Array(pos.count * 3);
      const rn = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        p.fromBufferAttribute(pos, i).applyMatrix4(m);
        rp[i * 3] = p.x;
        rp[i * 3 + 1] = p.y;
        rp[i * 3 + 2] = p.z;
        if (nor) n.fromBufferAttribute(nor, i).applyMatrix3(nm).normalize();
        else n.set(0, 1, 0);
        rn[i * 3] = n.x;
        rn[i * 3 + 1] = n.y;
        rn[i * 3 + 2] = n.z;
      }
      geo.setAttribute('aRestPos', new THREE.BufferAttribute(rp, 3));
      geo.setAttribute('aRestNormal', new THREE.BufferAttribute(rn, 3));
    });
  }

  /** Attach the rest-pose 3D Flame Phantom livery shader onto an exterior hull PhysicalMaterial. */
  private patchHullSkinMaterial(mat: THREE.MeshPhysicalMaterial, isRivetLayer = false): void {
    if (mat.userData.solarisSkinPatched) return;
    mat.userData.solarisSkinPatched = true;
    mat.userData.isRivetLayer = isRivetLayer;
    this.getMarkingsTexture();
    this.getMythReliefTexture();
    this.getMythFxTexture();
    this.getMythVoidTexture();
    const prev = mat.onBeforeCompile;
    const prevKey = mat.customProgramCacheKey;
    const isRivetU = { value: isRivetLayer ? 1 : 0 };

    mat.onBeforeCompile = (shader, renderer) => {
      prev?.call(mat, shader, renderer);
      Object.assign(shader.uniforms, this.skinU, { uIsRivetOverlay: isRivetU });
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute vec3 aRestPos;
attribute vec3 aRestNormal;
varying vec3 vRestPos;
varying vec3 vRestNormal;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vRestPos = aRestPos;
vRestNormal = aRestNormal;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uSkinMode;
uniform float uAirframeType;
uniform float uSkinTime;
uniform float uSkinAirspeed;
uniform float uSkinMach;
uniform float uSkinGLoad;
uniform float uSkinAB;
uniform float uSkinDarkness;
uniform float uSkinJerk;
uniform float uSkinLightSweep;
uniform float uSkinPulseAge;
uniform vec3 uSkinPulseOrigin;
uniform vec3 uSkinCamLocal;
uniform vec3 uWorldTint;
uniform float uIsRivetOverlay;
uniform sampler2D uMarkingsTex;
uniform sampler2D uMythReliefTex;
uniform sampler2D uMythFxTex;
uniform sampler2D uMythVoidTex;
uniform float uMythCharge;
uniform float uMythRitual;
uniform float uMythRitualPhase;
varying vec3 vRestPos;
varying vec3 vRestNormal;

struct FpSkinEval {
  vec3 color;
  float roughness;
  float metalness;
  float clearcoatMul;
  vec3 emissive;
  float skinWeight;
  float reliefH;
};

float fpMirror01(float x) {
  return 1.0 - abs(1.0 - mod(x, 2.0));
}
vec2 fpMirror2(vec2 p) {
  return vec2(fpMirror01(p.x), fpMirror01(p.y));
}
vec2 fpRot2(vec2 p, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(p.x * c - p.y * s, p.x * s + p.y * c);
}
vec3 fpBumpNormal(vec3 surfPos, vec3 n, float h, float scale) {
  vec3 dPosX = dFdx(surfPos);
  vec3 dPosY = dFdy(surfPos);
  float pxArea = length(cross(dPosX, dPosY));
  float pxLen = max(sqrt(pxArea), 0.0028);
  vec3 r1 = cross(dPosY, n);
  vec3 r2 = cross(n, dPosX);
  float det = dot(dPosX, r1);
  if (abs(det) < 1e-8) return n;
  float dhX = clamp(dFdx(h), -0.055, 0.055);
  float dhY = clamp(dFdy(h), -0.055, 0.055);
  vec3 worldGrad = sign(det) * (dhX * r1 + dhY * r2) / abs(det);
  float mythGain = uSkinMode > 4.5 ? 0.92 : 1.0;
  float effScale = scale * mythGain;
  float maxWorldGrad = 0.44 / max(effScale, 0.001);
  float gradLen = length(worldGrad);
  if (gradLen > maxWorldGrad) worldGrad *= maxWorldGrad / gradLen;
  float distFade = 1.0 / (1.0 + pxLen * (uSkinMode > 4.5 ? 7.5 : 18.0));
  return normalize(n - worldGrad * effScale * distFade);
}

// Rest-space analytical 10-step Steep Parallax Occlusion Mapping for Myth x Machine 2K Real Relief
vec2 fpMythPom(vec2 baseUv, vec2 uvMin, vec2 uvMax, vec3 rp, vec3 rn, vec3 T_raw, vec3 B_raw, vec2 depthScale, float strength) {
  vec2 clamped = clamp(baseUv, uvMin, uvMax);
  if (strength < 0.02) return clamped;
  vec3 T = normalize(T_raw - rn * dot(T_raw, rn));
  vec3 B = normalize(B_raw - rn * dot(B_raw, rn));
  vec3 V = normalize(uSkinCamLocal - rp);
  float ndv = dot(rn, V);
  float pomFade = smoothstep(0.16, 0.48, ndv) * strength;
  if (pomFade < 0.01) return clamped;
  vec2 P = vec2(dot(V, T), dot(V, B)) / max(ndv, 0.28) * depthScale * pomFade;
  const float STEPS = 10.0;
  float stepD = 1.0 / STEPS;
  float layerD = 0.0;
  vec2 dUv = P / STEPS;
  vec2 cur = clamped;
  float h = texture2D(uMythFxTex, cur).r;
  for (int i = 0; i < 10; i++) {
    if (layerD >= (1.0 - h)) break;
    cur = clamp(cur - dUv, uvMin, uvMax);
    h = texture2D(uMythFxTex, cur).r;
    layerD += stepD;
  }
  vec2 prev = clamp(cur + dUv, uvMin, uvMax);
  float afterD = (1.0 - h) - layerD;
  float beforeD = (1.0 - texture2D(uMythFxTex, prev).r) - (layerD - stepD);
  float w = clamp(afterD / (afterD - beforeD + 0.0001), 0.0, 1.0);
  return clamp(mix(cur, prev, w), uvMin, uvMax);
}

float fpHash2(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float fpHash3(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}
float fpNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(fpHash2(i), fpHash2(i + vec2(1.0, 0.0)), f.x),
    mix(fpHash2(i + vec2(0.0, 1.0)), fpHash2(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}
float fpFbm2(vec2 p) {
  return fpNoise2(p) * 0.56 + fpNoise2(p * 2.17 + vec2(3.1, 1.7)) * 0.29 + fpNoise2(p * 4.43 - vec2(1.9, 5.3)) * 0.15;
}
// Ridged organic energy veins (magma cracks / plasma arcs / cosmic filaments)
float fpVeinRidge(vec2 p) {
  float a = abs(fpFbm2(p) - 0.5) * 2.0;
  float b = abs(fpFbm2(p * 1.9 + vec2(5.2, -3.7)) - 0.5) * 2.0;
  return pow(1.0 - clamp(min(a, b * 1.15), 0.0, 1.0), 5.5);
}
// Optical thin-film interference spectral iridescence
vec3 fpThinFilm(float ndv, float phase) {
  return 0.5 + 0.5 * cos(6.28318 * (ndv * 1.38 + phase + vec3(0.0, 0.33, 0.67)));
}
// True Interlocking Bespoke S-Curve Flame Lick: swells at base and tapers cleanly to a needle whip point
float fpTongue(float span, float center, float halfW, float off, float sCurveAmp, float swayPhase, float t, float flowSpd) {
  float along = clamp(-off, 0.0, 3.6);
  // Sweeping aerodynamic S-curvature pulling smoothly outboard/aft along the tongue
  float sBend = sCurveAmp * (sin(along * 1.55 + swayPhase * 0.45) + 0.35 * along) * smoothstep(0.0, 0.35, along);
  float breathe = 0.016 * sin(t * 1.25 * flowSpd - along * 1.45 + swayPhase * 2.1) * smoothstep(0.22, 1.4, along);
  // Broad sculpted belly tapering sharply down toward needle flame tip (not a blunt U-hump!)
  float w = halfW * pow(max(0.08, 1.0 - smoothstep(0.0, 2.25, along) * 0.82), 1.35);
  float d = abs(span - center - sBend - breathe) / max(w, 0.014);
  float env = max(0.0, 1.0 - d * d);
  return pow(env, 1.65);
}
// Sleek tapered shoulder/cowl cusps with broad smooth obsidian bays
float fpFlameCusps(float u, float skew, float freq2, float phase2) {
  float s1 = abs(sin((u + skew) * 0.5));
  float tip1 = 1.0 - pow(clamp(s1, 0.0, 1.0), 0.52);
  float s2 = abs(sin(u * freq2 + phase2));
  float tip2 = 1.0 - pow(clamp(s2, 0.0, 1.0), 0.62);
  return tip1 * 0.78 + tip2 * 0.22;
}
// Fine aerospace panel seams, inspection hatches, rudder hinges & micro-flush rivets (museum-grade craft)
float fpPanelGrooves(vec3 mp) {
  float ax = abs(mp.x);
  float seamZ = smoothstep(0.018, 0.0035, abs(fract(mp.z * 0.56) - 0.5));
  float seamX = smoothstep(0.018, 0.0035, abs(fract(ax * 0.68) - 0.5));
  float swept = smoothstep(0.016, 0.0035, abs(fract((mp.z - ax * 0.56) * 0.66) - 0.5)) * step(1.4, ax);
  float rudderHinge = smoothstep(0.022, 0.005, abs(mp.z - 5.20)) * step(1.75, ax) * step(0.70, mp.y);
  vec2 cell = floor(vec2(ax * 0.68, mp.z * 0.56));
  float cellTone = (fpHash2(cell) - 0.5) * 0.036;
  float rivetZ = smoothstep(0.010, 0.003, abs(fract(mp.z * 0.56 + 0.028) - 0.5))
               * smoothstep(0.18, 0.04, abs(fract(ax * 7.2) - 0.5));
  float lines = max(max(seamZ, seamX), max(swept, rudderHinge));
  return clamp(lines * 0.65 + rivetZ * 0.22 + max(cellTone, 0.0), 0.0, 0.78);
}
// Animated parallax starfield & prismatic metal flakes
float fpParallaxStars(vec2 uv, float t, float scale) {
  vec2 g = uv * scale;
  vec2 id = floor(g);
  vec2 lv = fract(g) - 0.5;
  float h = fpHash2(id);
  vec2 jitter = (vec2(fract(h * 19.3), fract(h * 41.7)) - 0.5) * 0.62;
  float d = length(lv - jitter);
  float twinkle = 0.45 + 0.55 * sin(t * (2.2 + fract(h * 11.1) * 4.5) + h * 42.0);
  return step(0.84, h) * smoothstep(0.13, 0.02, d) * twinkle;
}
// High-voltage forked lightning arc along 2D/3D airframe conduits (crawling animated bolts for Myth x Machine)
float fpMythBolt(vec2 uv, float t, float seed, float speed, float gateFreq) {
  float gate = smoothstep(0.05, 0.85, sin(t * gateFreq + seed * 6.283) + 0.35 * sin(t * (gateFreq * 2.17) + seed * 13.7));
  vec2 q = uv + vec2(fpFbm2(uv * 2.2 + vec2(t * speed, seed * 7.1)) - 0.5, fpFbm2(uv * 2.4 - vec2(t * speed * 1.15, seed * 4.3)) - 0.5) * 0.52;
  float r = abs(fpFbm2(q * 3.1 + vec2(seed * 9.3, -t * speed * 0.8)) - 0.5) * 2.0;
  float branch = pow(1.0 - clamp(r, 0.0, 1.0), 11.5);
  float wave = 0.35 + 0.65 * smoothstep(-0.2, 0.8, sin(uv.y * 1.6 - t * speed * 2.4 + seed * 11.0));
  return branch * gate * wave;
}
// Indian Air Force tricolor roundel (calibrated satin military pigments on Myth, crisp paint on Flame Phantom)
vec4 fpIafRoundel(vec2 delta, float r, float aa) {
  float d = length(delta) / r;
  float alpha = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, d);
  float isMyth = step(4.5, uSkinMode);
  vec3 saffron = mix(vec3(1.0, 0.36, 0.03), vec3(0.90, 0.33, 0.045), isMyth);
  vec3 white = mix(vec3(0.94, 0.95, 0.97), vec3(0.93, 0.92, 0.89), isMyth);
  vec3 green = mix(vec3(0.015, 0.42, 0.022), vec3(0.022, 0.39, 0.065), isMyth);
  vec3 rim = vec3(0.04, 0.045, 0.055);
  vec3 col = mix(white, saffron, smoothstep(0.66 - aa, 0.66 + aa, d));
  col = mix(green, col, smoothstep(0.34 - aa, 0.34 + aa, d));
  col = mix(col, rim, smoothstep(0.93 - aa, 0.97 + aa, d));
  return vec4(col, alpha * step(0.005, alpha));
}
// IAF rectangular tricolor fin flash (left-to-right nose->tail: Saffron | White | Green)
vec4 fpIafFinFlash(vec2 uv, float aa) {
  vec2 d2 = max(abs(uv - 0.5) - 0.5, vec2(0.0));
  float box = length(d2);
  float mask = (1.0 - smoothstep(0.0, aa, box)) * step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
  vec3 saffron = vec3(1.0, 0.38, 0.03);
  vec3 white = vec3(0.96, 0.97, 0.99);
  vec3 green = vec3(0.018, 0.48, 0.028);
  vec3 col = mix(saffron, white, smoothstep(0.333 - aa, 0.333 + aa, uv.x));
  col = mix(col, green, smoothstep(0.666 - aa, 0.666 + aa, uv.x));
  float border = 1.0 - smoothstep(0.0, 0.055, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)));
  col = mix(col, vec3(0.03, 0.035, 0.045), border * 0.75);
  return vec4(col, mask * step(0.005, mask));
}

FpSkinEval fpEvalSkin(vec3 rp, vec3 rnRaw, vec3 baseTex) {
  FpSkinEval res;
  res.color = baseTex;
  res.roughness = 0.5;
  res.metalness = 0.1;
  res.clearcoatMul = 1.0;
  res.emissive = vec3(0.0);
  res.skinWeight = 0.0;
  res.reliefH = 0.0;

  vec3 rn = normalize(rnRaw);
  float isGripen = step(0.5, uAirframeType) * (1.0 - step(1.5, uAirframeType));
  float isKestrel = step(1.5, uAirframeType);
  float isSu30 = 1.0 - step(0.5, uAirframeType);
  float ax = abs(rp.x);

  // Compute view-space / decal coords BEFORE any conditional branch to guarantee clean derivative evaluation
  vec3 camOffset = uSkinCamLocal - rp;
  vec3 viewDir = normalize(length(camOffset) > 0.05 ? camOffset : vec3(-0.4, 0.35, -0.85));
  float ndv = clamp(abs(dot(rn, viewDir)), 0.0, 1.0);
  float fresnel = pow(1.0 - ndv, 2.75);

  vec2 wCenter = isSu30 > 0.5 ? vec2(4.25, 1.82) : (isGripen > 0.5 ? vec2(2.74, 1.38) : vec2(3.65, 3.65));
  float wRad = isSu30 > 0.5 ? 0.50 : (isGripen > 0.5 ? 0.32 : 0.42);
  float aaWingRnd = clamp(fwidth(length(vec2(ax - wCenter.x, rp.z - wCenter.y)) / wRad), 0.0015, 0.012);
  vec2 rCheekPos = isSu30 > 0.5 ? vec2(-10.44, 0.02) : (isGripen > 0.5 ? vec2(-6.12, -0.05) : vec2(-6.35, 0.02));
  float rCheekRad = isSu30 > 0.5 ? 0.165 : 0.125;
  float aaCheekRnd = clamp(fwidth(length(rp.zy - rCheekPos) / rCheekRad), 0.0015, 0.012);
  // IAF Fin Flash centered cleanly inside flat obsidian vertical fin panel FORWARD of rudder hinge crease
  float z0Fin = isSu30 > 0.5 ? 4.26 : (isGripen > 0.5 ? 3.48 : 5.30);
  float z1Fin = isSu30 > 0.5 ? 5.04 : (isGripen > 0.5 ? 4.08 : 6.10);
  float y0Fin = isSu30 > 0.5 ? 1.54 : (isGripen > 0.5 ? 1.46 : 1.40);
  float y1Fin = isSu30 > 0.5 ? 2.02 : (isGripen > 0.5 ? 1.84 : 1.80);
  // Nose-to-tail: Saffron forward (-Z), White center, Green aft (+Z)
  vec2 fUv = vec2((rp.z - z0Fin) / (z1Fin - z0Fin), (rp.y - y0Fin) / (y1Fin - y0Fin));
  float aaFin = clamp(max(fwidth(fUv.x), fwidth(fUv.y)), 0.0012, 0.010);
  float zFront = isSu30 > 0.5 ? -10.14 : (isGripen > 0.5 ? -5.72 : -6.10);
  float zBack  = isSu30 > 0.5 ? -8.72  : (isGripen > 0.5 ? -4.58 : -5.05);
  float yBot   = isSu30 > 0.5 ? -0.15  : (isGripen > 0.5 ? -0.22 : -0.12);
  float yTop   = isSu30 > 0.5 ?  0.21  : (isGripen > 0.5 ?  0.12 :  0.14);
  float uSB = rp.x < 0.0 ? (rp.z - zFront) / (zBack - zFront) : (zBack - rp.z) / (zBack - zFront);
  float vSB = (rp.y - yBot) / (yTop - yBot);
  vec4 sbSample = texture2D(uMarkingsTex, clamp(vec2(uSB, vSB), 0.0, 1.0));

  if (uSkinMode < 0.5) return res;

  // 1. Engine nozzles: keep skinWeight = 1.0 so Watchmaker Metallurgy shader replaces blurry GLB brown texture!
  float nozzleMask = 0.0;
  float shroudCollar = 0.0;
  float nozAng = 0.0;
  float nozRadN = 0.0;
  if (isSu30 > 0.5) {
    vec2 nRel = vec2(ax - 1.22, rp.y + 0.51);
    float rNoz = length(nRel);
    nozAng = atan(nRel.y, nRel.x);
    nozRadN = clamp(rNoz / 0.62, 0.0, 1.5);
    nozzleMask = smoothstep(5.52, 5.70, rp.z) * (1.0 - smoothstep(0.61, 0.72, rNoz));
    shroudCollar = smoothstep(5.26, 5.40, rp.z) * (1.0 - smoothstep(5.54, 5.70, rp.z)) * (1.0 - smoothstep(0.58, 0.68, rNoz));
  } else if (isGripen > 0.5) {
    float rNoz = length(rp.xy);
    nozAng = atan(rp.y, rp.x);
    nozRadN = clamp(rNoz / 0.42, 0.0, 1.5);
    nozzleMask = smoothstep(4.74, 4.90, rp.z) * (1.0 - smoothstep(0.41, 0.50, rNoz));
    shroudCollar = smoothstep(4.48, 4.64, rp.z) * (1.0 - smoothstep(4.76, 4.90, rp.z)) * (1.0 - smoothstep(0.41, 0.50, rNoz));
  } else {
    vec2 nRel = vec2(ax - 0.56, rp.y);
    float rNoz = length(nRel);
    nozAng = atan(nRel.y, nRel.x);
    nozRadN = clamp(rNoz / 0.48, 0.0, 1.5);
    nozzleMask = smoothstep(7.02, 7.22, rp.z) * (1.0 - smoothstep(0.46, 0.56, rNoz));
  }
  res.skinWeight = 1.0;

  // Map Gripen & Kestrel cleanly into Su-30 metric silhouette space for consistent proportions
  vec3 mp = rp;
  if (isGripen > 0.5) {
    mp = vec3(rp.x * (7.35 / 4.02), rp.y * 1.48 + 0.25, (rp.z + 8.63) * (22.6 / 14.10) - 13.80);
  } else if (isKestrel > 0.5) {
    mp = vec3(rp.x * (7.35 / 5.45), rp.y * 1.35 + 0.15, (rp.z + 9.0) * (22.6 / 16.50) - 13.80);
  }
  float maxX = abs(mp.x);

  // 2. Matte cool slate grey radome nose cone (no flames on radome)
  float radomeZ = -11.00 - mp.y * 0.14;
  float radomeMask = 1.0 - smoothstep(radomeZ - 0.025, radomeZ + 0.025, rp.z);
  if (isGripen > 0.5) {
    float gRadZ = -6.48 - rp.y * 0.12;
    radomeMask = 1.0 - smoothstep(gRadZ - 0.025, gRadZ + 0.025, rp.z);
  } else if (isKestrel > 0.5) {
    radomeMask = 1.0 - smoothstep(-6.75, -6.70, rp.z);
  }
  float radomeSeam = isSu30 > 0.5
    ? exp(-pow((rp.z - radomeZ) / 0.012, 2.0))
    : (isGripen > 0.5 ? exp(-pow((rp.z + 6.48 + rp.y * 0.12) / 0.012, 2.0)) : exp(-pow((rp.z + 6.72) / 0.02, 2.0)));

  // 3. Clean aerospace panel seams & micro-rivets + whisper-fine metallic clearcoat grain
  float groove = fpPanelGrooves(mp);
  float weave = sin((mp.x + mp.z) * 52.0) * sin((mp.x - mp.z) * 52.0) * 0.5 + 0.5;

  // 4. Sculpted Coachbuilt Flame Calligraphy — razor-crisp silhouettes, laminar internal heat breath!
  float gNorm = clamp((uSkinGLoad - 1.0) / 8.0, 0.0, 1.0);
  float flowRate = 1.45 + uSkinAirspeed * 2.8 + uSkinAB * 3.6 + gNorm * 1.8;
  float advZ = mp.z - uSkinTime * flowRate;
  // Whisper-subtle laminar airbrushed tip breathing ONLY (never jagged muddy distortion!)
  float tipFloat = 0.024 * sin(advZ * 1.15 + maxX * 1.25) * (1.0 + 0.8 * uSkinAB);

  // Zone weights (wide fluid blend across nacelle-to-wing fillet & tail base eliminates root slivers!)
  float finZone = isSu30 > 0.5
    ? smoothstep(1.80, 2.04, ax) * smoothstep(0.50, 0.78, rp.y)
    : (isGripen > 0.5 ? (1.0 - smoothstep(0.20, 0.44, ax)) * smoothstep(0.55, 0.84, rp.y) * smoothstep(0.8, 1.15, rp.z)
                       : smoothstep(0.65, 1.0, ax) * smoothstep(0.40, 0.72, rp.y) * smoothstep(2.8, 3.2, rp.z));
  float stabZone = isSu30 > 0.5
    ? smoothstep(1.90, 2.24, ax) * smoothstep(3.86, 4.24, rp.z) * (1.0 - smoothstep(0.18, 0.45, rp.y))
    : 0.0;
  float wingZone = smoothstep(1.42, 2.34, maxX) * (1.0 - finZone) * (1.0 - stabZone);

  // A) Twin / Single Vertical Fins: lower-forward ~32% pearl wedge tapering cleanly out at nacelle root fillet!
  float zFinLE = isSu30 > 0.5 ? (1.65 + max(0.0, rp.y - 0.80) * 0.98)
               : (isGripen > 0.5 ? (1.92 + max(0.0, rp.y - 0.60) * 1.12) : (3.1 + max(0.0, rp.y - 0.4) * 1.15));
  float fyFin = isSu30 > 0.5 ? clamp((rp.y - 0.85) / 2.75, 0.0, 1.0) : clamp((rp.y - 0.62) / 1.85, 0.0, 1.0);
  // Smoothly merge tail root fillet into pure obsidian fuselage shoulder while feeding 3 diagonal S-tongues
  float finRootFade = smoothstep(0.0, 0.22, fyFin);
  float finTipCapPull = smoothstep(0.58, 0.80, fyFin) * (isSu30 > 0.5 ? 1.65 : 1.02);
  float finZBase = zFinLE + mix(0.18, (isSu30 > 0.5 ? mix(1.42, 0.36, fyFin) : mix(1.05, 0.28, fyFin)), finRootFade) - finTipCapPull;
  float finOff = rp.z - finZBase;
  float finT1 = fpTongue(fyFin, 0.16, 0.118, finOff, 0.085, 0.3, uSkinTime, flowRate);
  float finT2 = fpTongue(fyFin, 0.38, 0.108, finOff, 0.095, 1.5, uSkinTime, flowRate);
  float finT3 = fpTongue(fyFin, 0.58, 0.094, finOff, 0.075, 2.7, uSkinTime, flowRate);
  float finPeak = max(finT1, max(finT2, finT3)) * finRootFade;
  float finTongues = (isSu30 > 0.5 ? 1.10 : 0.95) * finPeak * (1.0 - smoothstep(0.60, 0.80, fyFin));
  float dFin = finOff + finTongues + tipFloat * 0.32;
  float finInnerLag = (isSu30 > 0.5 ? 0.54 : 0.46) * finPeak * (1.0 - smoothstep(0.60, 0.80, fyFin));

  // B) Horizontal Stabilators: ~35% inboard-forward pearl triangle feeding 2 sweeping S-flames into black aft stab!
  float sStab = clamp((ax - 2.0) / 2.85, 0.0, 1.0);
  float zStabLE = 4.05 + max(0.0, ax - 2.0) * 0.76;
  float stabBase = zStabLE + 0.56 - smoothstep(0.54, 0.84, sStab) * 0.62;
  float stabOff = rp.z - stabBase;
  float st1 = fpTongue(sStab, 0.22, 0.145, stabOff, 0.10, 0.6, uSkinTime, flowRate);
  float st2 = fpTongue(sStab, 0.52, 0.130, stabOff, 0.11, 1.9, uSkinTime, flowRate);
  float stabPeak = max(st1, st2);
  float stabTongues = 0.68 * stabPeak * (1.0 - smoothstep(0.58, 0.82, sStab));
  float dStab = stabOff + stabTongues + tipFloat * 0.22;
  float stabInnerLag = 0.38 * stabPeak * (1.0 - smoothstep(0.58, 0.82, sStab));

  // C) Main Wing TOP & BOTTOM — Sweeping Mid-Chord Diagonal S-Flames (Ref 2) + Clean Unbroken Black Outer Wing Roundel!
  float isTop = smoothstep(-0.20, 0.15, rn.y);
  float sWing = clamp((maxX - 1.80) / 5.60, 0.0, 1.0);
  float tipBlackPull = smoothstep(0.78, 0.92, sWing) * 1.25;
  // Mid-wing sweep diagonal (root -> mid-chord) so flames cascade across the full wing rather than only at tips
  float wingBayWave = 0.28 * sin(sWing * 13.8 - 0.5) * (1.0 - smoothstep(0.76, 0.90, sWing));
  float zWingTopBase = -0.32 + (maxX - 1.85) * 0.68 + wingBayWave - tipBlackPull;
  float wTopOff = mp.z - zWingTopBase;
  float wt1 = 2.15 * fpTongue(sWing, 0.14, 0.095, wTopOff,  0.095, 0.2, uSkinTime, flowRate);
  float wt2 = 1.95 * fpTongue(sWing, 0.34, 0.092, wTopOff,  0.110, 1.3, uSkinTime, flowRate);
  float wt3 = 1.72 * fpTongue(sWing, 0.54, 0.088, wTopOff,  0.105, 2.5, uSkinTime, flowRate);
  float wt4 = 1.32 * fpTongue(sWing, 0.73, 0.080, wTopOff,  0.095, 3.7, uSkinTime, flowRate);
  float wTopPeak = max(max(wt1, wt2), max(wt3, wt4)) * (1.0 - smoothstep(0.78, 0.92, sWing));
  float dWingTop = wTopOff + wTopPeak + tipFloat * 0.8;
  float wTopInnerLag = 0.58 * wTopPeak;
  if (isGripen > 0.5) {
    float gS = clamp((ax - 0.75) / 3.25, 0.0, 1.0);
    float gLE = -2.35 + max(0.0, ax - 0.75) * 1.32;
    float gBase = gLE + 1.10 + 0.16 * sin(gS * 11.2) - smoothstep(0.78, 0.92, gS) * 0.75;
    float gOff = rp.z - gBase;
    float gt1 = 1.24 * fpTongue(gS, 0.16, 0.138, gOff, 0.095, 0.4, uSkinTime, flowRate);
    float gt2 = 1.08 * fpTongue(gS, 0.42, 0.130, gOff, 0.105, 1.5, uSkinTime, flowRate);
    float gt3 = 0.90 * fpTongue(gS, 0.68, 0.118, gOff, 0.098, 2.6, uSkinTime, flowRate);
    float gPeak = max(gt1, max(gt2, gt3)) * (1.0 - smoothstep(0.78, 0.92, gS));
    // Keep forward Gripen canards silky alabaster white (smooth blend ahead of main delta root)
    float canardKeep = smoothstep(-2.4, -3.2, rp.z);
    dWingTop = mix(gOff + gPeak + tipFloat * 0.6, -1.2, canardKeep);
    wTopInnerLag = 0.56 * gPeak * (1.0 - canardKeep);
  }

  float zWingBotBase = 1.25 + (maxX - 5.0) * 0.48 + max(0.0, 3.55 - maxX) * 2.15 - tipBlackPull * 0.8;
  float wBotOff = mp.z - zWingBotBase;
  float wb1 = 1.28 * fpTongue(sWing, 0.34, 0.132, wBotOff, 0.085, 0.5, uSkinTime, flowRate);
  float wb2 = 1.15 * fpTongue(sWing, 0.59, 0.124, wBotOff, 0.095, 1.8, uSkinTime, flowRate);
  float wb3 = 0.98 * fpTongue(sWing, 0.80, 0.112, wBotOff, 0.085, 3.0, uSkinTime, flowRate);
  float wBotPeak = max(wb1, max(wb2, wb3)) * (1.0 - smoothstep(0.84, 0.95, sWing));
  float dWingBot = wBotOff + wBotPeak + tipFloat * 0.7;
  float wBotInnerLag = 0.56 * wBotPeak;
  if (isGripen > 0.5) {
    float gS = clamp((ax - 0.75) / 3.25, 0.0, 1.0);
    float gLEb = -1.75 + max(0.0, ax - 0.75) * 1.30 + max(0.0, 1.85 - ax) * 1.90;
    float gOffB = rp.z - (gLEb + 0.72);
    float gb1 = 0.82 * fpTongue(gS, 0.34, 0.140, gOffB, 0.085, 0.6, uSkinTime, flowRate);
    float gb2 = 0.70 * fpTongue(gS, 0.70, 0.130, gOffB, 0.095, 2.0, uSkinTime, flowRate);
    float gBotPeak = max(gb1, gb2) * (1.0 - smoothstep(0.82, 0.94, gS));
    dWingBot = gOffB + gBotPeak + tipFloat * 0.6;
    wBotInnerLag = 0.54 * gBotPeak;
  }
  float dWing = mix(dWingBot, dWingTop, isTop);
  float wingInnerLag = mix(wBotInnerLag, wTopInnerLag, isTop);

  // D) Bold Swept Dorsal Spine & Smooth Cheek-Strake Calligraphy (ZERO boxy nacelle corner!)
  float isVentral = isGripen > 0.5
    ? smoothstep(-0.35, -0.68, rn.y) * (1.0 - smoothstep(-0.42, -0.15, rp.y)) * (1.0 - smoothstep(3.2, 3.8, rp.z))
    : smoothstep(-0.35, -0.68, rn.y) * (1.0 - smoothstep(-0.74, -0.50, rp.y)) * (1.0 - smoothstep(3.9, 4.5, rp.z));

  float spineWave = sin((mp.z + 2.4) * 0.52) * 0.16;
  float spineSpear = 2.65 * fpTongue(abs(mp.x - spineWave), 0.0, 0.62, mp.z - 0.25, 0.14, 0.8, uSkinTime, flowRate);
  float flankLick = 1.55 * fpTongue(maxX, 1.38, 0.38, mp.z - 0.25, 0.14, 2.1, uSkinTime, flowRate);
  // Confined strictly to forward LERX intake cheek behind cockpit (never creates 90-deg corner on rear engine nacelle!)
  float lerxCheekZone = smoothstep(-5.8, -3.5, rp.z) * (1.0 - smoothstep(-1.4, -0.1, rp.z)) * smoothstep(0.38, 0.74, abs(rn.x)) * smoothstep(0.55, 1.15, maxX);
  float sideTongue = lerxCheekZone * (1.85 * exp(-pow((mp.y - 0.06) / 0.28, 2.0)) + 1.25 * exp(-pow((mp.y + 0.36) / 0.24, 2.0)));
  float shoulderSweep = 0.28 * (1.0 - cos(clamp((maxX - 0.35) / 1.55, 0.0, 1.0) * 3.14159));
  float fusePeak = max(max(spineSpear, flankLick), sideTongue);
  float dFuseTop = mp.z - (0.08 - fusePeak - shoulderSweep + tipFloat * 0.75);
  float fuseInnerLag = max(0.55 * fusePeak, sideTongue * 0.28);
  if (isGripen > 0.5) {
    // Smooth wide Gripen spine spear free of ridge aliasing spikes
    float gSpineX = abs(rp.x - 0.06 * sin((rp.z + 1.2) * 0.65));
    float gSpine = 2.45 * fpTongue(gSpineX, 0.0, 0.46, rp.z + 0.45, 0.11, 0.9, uSkinTime, flowRate);
    float gCheek = smoothstep(-3.6, -1.5, rp.z) * (1.0 - smoothstep(0.2, 1.2, rp.z)) * smoothstep(0.45, 0.78, abs(rn.x)) * 1.45 * exp(-pow((rp.y + 0.02) / 0.24, 2.0));
    float gfPeak = max(gSpine, gCheek);
    dFuseTop = rp.z - (-0.45 - gfPeak) + tipFloat * 0.65;
    fuseInnerLag = 0.54 * gfPeak;
  }
  float dFuseBot = isGripen > 0.5
    ? (rp.z - (2.35 + 0.22 * cos(ax * 2.4))) * 1.35 + tipFloat * 0.45
    : mp.z - (3.55 + 0.30 * cos(maxX * 2.4) + tipFloat * 0.50);
  float dFuse = mix(dFuseTop, dFuseBot, isVentral);
  float fuseBayLag = mix(fuseInnerLag, 0.0, isVentral);

  float dFlame = dFuse;
  dFlame = mix(dFlame, dWing, wingZone);
  dFlame = mix(dFlame, dStab, stabZone);
  dFlame = mix(dFlame, dFin, finZone);

  // Separate inner fire->black offset: deep inside tongue tips (rich molten gold-orange body), ultra-thin crisp hairline in black valleys!
  float tongueFillDepth = fuseBayLag;
  tongueFillDepth = mix(tongueFillDepth, wingInnerLag, wingZone);
  tongueFillDepth = mix(tongueFillDepth, stabInnerLag, stabZone);
  tongueFillDepth = mix(tongueFillDepth, finInnerLag, finZone);

  float canopyFrameMask = isSu30 > 0.5
    ? smoothstep(-9.58, -9.36, rp.z) * (1.0 - smoothstep(-5.18, -4.86, rp.z)) * smoothstep(0.81 - pow(clamp((rp.z + 7.2) / 2.4, -1.0, 1.0), 2.0) * 0.10, 0.90 - pow(clamp((rp.z + 7.2) / 2.4, -1.0, 1.0), 2.0) * 0.10, rp.y) * (1.0 - smoothstep(0.52, 0.61, ax))
    : (isGripen > 0.5 ? smoothstep(-5.90, -5.74, rp.z) * (1.0 - smoothstep(-3.44, -3.24, rp.z)) * smoothstep(0.25, 0.36, rp.y) * (1.0 - smoothstep(0.36, 0.46, ax)) : 0.0);

  float fw = clamp(fwidth(dFlame), 0.0025, 0.16);
  float shockR = uSkinPulseAge * 24.0;
  float dPulse = length(rp - uSkinPulseOrigin) - shockR;
  float shockRing = exp(-dPulse * dPulse * 5.2) * exp(-uSkinPulseAge * 1.35) * step(uSkinPulseAge, 2.8);

  vec3 basePaint = vec3(0.0);
  float fireBand = 0.0;
  float blackMask = 0.0;
  vec3 emissive = vec3(0.0);
  float paintRough = 0.36;
  float paintMetal = 0.02;

  if (uSkinMode > 4.5) {
    // MODE 5: MYTH x MACHINE · LEGEND — Multi-Layer 3D Steep POM + Sobel Relief + Velvet Obsidian Negatives + Forked FBM Lightning
    // Gate vertical fin across full inboard-to-outboard pylon wall so lower trailing rudder heel never exposes raw colStab!
    float su30WallFin = smoothstep(1.52, 1.72, ax) * smoothstep(0.24, 0.50, abs(rn.x)) * smoothstep(1.25, 1.95, rp.z) * smoothstep(-0.22, 0.14, rp.y);
    float mythFinZone = isSu30 > 0.5
      ? clamp(max(smoothstep(1.62, 1.84, ax) * smoothstep(0.32, 0.58, rp.y), su30WallFin), 0.0, 1.0)
      : finZone;
    float mythStabZone = isSu30 > 0.5
      ? smoothstep(1.66, 1.88, ax) * smoothstep(3.84, 4.18, rp.z) * (1.0 - smoothstep(0.08, 0.32, rp.y))
      : stabZone;
    float mythUseWing = smoothstep(1.52, 2.30, maxX) * (1.0 - mythFinZone) * (1.0 - mythStabZone);
    float sideProjW = smoothstep(0.32, 0.72, abs(rn.x)) * (1.0 - mythFinZone);

    float fyMythFin = isSu30 > 0.5 ? (rp.y - 0.14) / 3.20 : (rp.y - 0.62) / 1.85;
    float finLE_myth = isSu30 > 0.5 ? (1.78 + max(0.0, rp.y - 0.14) * 0.86) : (1.94 + max(0.0, rp.y - 0.62) * 1.12);
    float finChord_myth = isSu30 > 0.5 ? mix(3.28, 1.54, clamp(fyMythFin, 0.0, 1.0)) : mix(2.90, 1.38, clamp(fyMythFin, 0.0, 1.0));
    float fxMythFin = isSu30 > 0.5
      ? clamp((rp.z - finLE_myth) / finChord_myth, 0.04, 0.96)
      : clamp((rp.z - finLE_myth) / finChord_myth, 0.04, 0.86);

    // Protect nose SB-143 stencil box, crimson danger triangle, front sill collar & wing roundels cleanly across BOTH jets
    float wRndDist = length(vec2(ax - wCenter.x, rp.z - wCenter.y)) / wRad;
    float wRndClear = 1.0 - smoothstep(0.85, 1.48, wRndDist);
    float sbBoxClear = isSu30 > 0.5
      ? smoothstep(0.28, 0.52, abs(rn.x)) * smoothstep(-10.35, -9.95, rp.z) * (1.0 - smoothstep(-6.90, -6.20, rp.z)) * smoothstep(-0.18, -0.04, rp.y) * (1.0 - smoothstep(0.45, 0.58, rp.y))
      : smoothstep(0.22, 0.48, abs(rn.x)) * smoothstep(-6.20, -5.85, rp.z) * (1.0 - smoothstep(-4.35, -4.05, rp.z)) * smoothstep(-0.26, -0.12, rp.y) * (1.0 - smoothstep(0.18, 0.32, rp.y));
    float decalClear = clamp(max(sbBoxClear, wRndClear), 0.0, 1.0);
    float pomGate = (1.0 - max(radomeMask, nozzleMask)) * (1.0 - decalClear * 0.96);

    // 1) Top Dorsal / Full Planform UV [TL: u 0.008..0.492, v 0.508..0.992]
    float mzMin = isSu30 > 0.5 ? -12.60 : -10.80;
    float mzMax = isSu30 > 0.5 ? 8.40 : 7.20;
    float mxHalf = isSu30 > 0.5 ? 7.36 : 5.85;
    vec2 uvTopRaw = vec2(
      mix(0.012, 0.488, clamp((mp.z - mzMin) / (mzMax - mzMin), 0.0, 1.0)),
      mix(0.988, 0.512, clamp((mp.x + mxHalf) / (2.0 * mxHalf), 0.0, 1.0))
    );
    vec2 uvTopPom = fpMythPom(uvTopRaw, vec2(0.009, 0.509), vec2(0.491, 0.991), rp, rn, vec3(0.0, 0.0, 1.0), vec3(-1.0, 0.0, 0.0), vec2(0.0022, 0.0022), pomGate);

    // 2) Side Fuselage Profile UV [BL-Top: u 0.008..0.492, v 0.258..0.492] (clean cheek relief protecting vertical shoulder walls)
    float sideYNorm = isSu30 > 0.5 ? clamp((mp.y + 0.92) / 2.30, 0.0, 1.0) : clamp((rp.y + 0.48) / 1.40, 0.0, 1.0);
    vec2 uvSideRaw = vec2(
      mix(0.012, 0.488, clamp((mp.z + 13.80) / 18.20, 0.0, 1.0)),
      mix(0.262, 0.488, sideYNorm)
    );
    // Gate sideFuseMask strictly to steep lateral fuselage cheek walls (rn.y < 0.44) so colSide NEVER mirrors onto the dorsal spine!
    float sideSlope = smoothstep(0.56, 0.80, abs(rn.x)) * (1.0 - smoothstep(0.18, 0.44, rn.y)) * (1.0 - mythFinZone);
    float sideFuseMask = isSu30 > 0.5
      ? sideSlope * smoothstep(-6.6, -4.9, mp.z) * (1.0 - smoothstep(1.65, 2.35, maxX)) * (1.0 - smoothstep(3.0, 4.2, mp.z))
      : sideSlope * smoothstep(-3.8, -2.1, rp.z) * (1.0 - smoothstep(0.65, 1.40, ax)) * (1.0 - smoothstep(1.6, 2.7, rp.z));
    vec2 uvSidePom = fpMythPom(uvSideRaw, vec2(0.009, 0.259), vec2(0.491, 0.491), rp, rn, vec3(0.0, 0.0, 1.0), vec3(0.0, 1.0, 0.0), vec2(0.0018, 0.0014), pomGate * step(0.05, sideFuseMask));

    // 3) Full-Bleed Scanline-Rectified Vertical Tail Fin UV [TR: u 0.508..0.992, v 0.508..0.992]
    vec2 uvFinRaw = vec2(
      mix(0.514, 0.915, fxMythFin),
      mix(0.518, 0.975, clamp(fyMythFin, 0.04, 0.96))
    );
    vec2 uvFinPom = fpMythPom(uvFinRaw, vec2(0.509, 0.509), vec2(0.925, 0.985), rp, rn, vec3(0.0, 0.0, 1.0), vec3(0.0, 1.0, 0.0), vec2(0.0026, 0.0026), pomGate * mythFinZone);

    // 4) True Geometric Underside Delta Wing & Belly Plasma [BL-Bottom: u 0.008..0.492, v 0.008..0.242]
    float wingUnderDatum = isSu30 > 0.5 ? -0.22 : -0.14;
    float isTrueUnderside = 1.0 - smoothstep(wingUnderDatum - 0.12, wingUnderDatum, rp.y);
    float uwSpan = clamp((maxX - 1.75) / 5.65, 0.0, 1.0);
    float uwLE = -2.15 + maxX * 0.58;
    float uwChLen = mix(5.50, 1.45, uwSpan);
    float uwChord = clamp((mp.z - uwLE) / uwChLen, 0.0, 1.0);
    float uwSpanBlend = mix(clamp(maxX / 3.2, 0.0, 1.0), uwSpan, mythUseWing);
    float uwChordBlend = mix(clamp((mp.z + 5.8) / 11.2, 0.0, 1.0), uwChord, mythUseWing);
    vec2 uvUnderRaw = vec2(mix(0.012, 0.488, uwSpanBlend), mix(0.238, 0.012, uwChordBlend));
    vec3 uwT = vec3(rp.x < 0.0 ? -1.0 : 1.0, 0.0, 0.0);
    vec2 uvUnderPom = fpMythPom(uvUnderRaw, vec2(0.009, 0.009), vec2(0.491, 0.241), rp, rn, uwT, vec3(0.0, 0.0, -1.0), vec2(0.009, 0.005), pomGate * step(0.05, isTrueUnderside));

    // 5) Horizontal Stabilizer [BR-Top-Left: u 0.508..0.742, v 0.258..0.492] & Clean Ivory Intakes [BR-Top-Right: u 0.758..0.992, v 0.258..0.492]
    float stabSpan = clamp((ax - (isSu30 > 0.5 ? 1.72 : 1.0)) / 3.15, 0.0, 1.0);
    float stabChord = clamp((rp.z - zStabLE) / mix(2.85, 0.98, stabSpan), 0.0, 1.0);
    vec2 uvStab = vec2(mix(0.516, 0.732, stabSpan), mix(0.484, 0.266, stabChord));
    float intakeWallClean = isSu30 > 0.5
      ? smoothstep(-5.8, -4.5, rp.z) * (1.0 - smoothstep(-1.4, -0.5, rp.z)) * smoothstep(0.76, 0.94, ax) * (1.0 - smoothstep(1.52, 1.72, ax)) * (1.0 - smoothstep(-0.14, 0.04, rp.y))
      : 0.0;
    vec2 uvIntake = vec2(mix(0.762, 0.988, clamp((rp.z + 5.8) / 4.8, 0.0, 1.0)), mix(0.262, 0.488, clamp((rp.y + 0.8) / 1.2, 0.0, 1.0)));

    // Fetch aligned Color (uMythReliefTex) and Depth/Emissive/AO (uMythFxTex) per active region
    vec3 colTop = texture2D(uMythReliefTex, uvTopPom).rgb;
    vec3 fxTop = texture2D(uMythFxTex, uvTopPom).rgb;
    vec3 colSide = texture2D(uMythReliefTex, uvSidePom).rgb;
    vec3 fxSide = texture2D(uMythFxTex, uvSidePom).rgb;
    vec3 colFin = texture2D(uMythReliefTex, uvFinPom).rgb;
    vec3 fxFin = texture2D(uMythFxTex, uvFinPom).rgb;
    vec3 colUnder = texture2D(uMythReliefTex, uvUnderPom).rgb;
    vec3 fxUnder = texture2D(uMythFxTex, uvUnderPom).rgb;
    vec3 colStab = texture2D(uMythReliefTex, uvStab).rgb;
    vec3 fxStab = texture2D(uMythFxTex, uvStab).rgb;
    vec3 colIntake = texture2D(uMythReliefTex, uvIntake).rgb;
    vec3 fxIntake = texture2D(uMythFxTex, uvIntake).rgb;

    // Keep colTop pure asymmetric S1_master across entire dorsal spine & nacelle troughs (NEVER mix symmetric colStab onto fuselage!)
    float topUpGate = smoothstep(0.16, 0.42, abs(rn.y));
    vec3 topSafeCol = mix(mix(colTop, vec3(0.505, 0.488, 0.456), 0.20), colTop, topUpGate);
    vec3 topSafeFx = mix(vec3(fxTop.r, 0.0, fxTop.b), fxTop, topUpGate);
    vec3 realCol = mix(topSafeCol, colSide, sideFuseMask);
    vec3 fxData = mix(topSafeFx, fxSide, sideFuseMask);

    float underMix = clamp(isTrueUnderside * (mythUseWing * 0.96 + (1.0 - mythUseWing) * (1.0 - smoothstep(-0.35, -0.15, rp.y)) * 0.85), 0.0, 1.0);
    realCol = mix(realCol, colUnder, underMix);
    fxData = mix(fxData, fxUnder, underMix);

    realCol = mix(realCol, colStab, mythStabZone * 0.96);
    fxData = mix(fxData, fxStab, mythStabZone * 0.96);

    realCol = mix(realCol, colIntake, intakeWallClean * 0.88);
    fxData = mix(fxData, fxIntake, intakeWallClean * 0.88);

    float finApply = mythFinZone;
    // Gripen fin: diagonal wedge + top obsidian; Su-30 fin: organic root + upper tip + aft trailing rudder carbon frame (ZERO grey strip!)
    float gripenTopCap = isGripen > 0.5 ? finApply * smoothstep(0.76, 0.92, fyMythFin) : 0.0;
    float gripenFinAftObs = isGripen > 0.5
      ? finApply * clamp(max(gripenTopCap, smoothstep(0.66, 0.80, (rp.z - finLE_myth) / finChord_myth + fyMythFin * 0.16)), 0.0, 1.0)
      : 0.0;
    float finJagged = (fpFbm2(vec2(fxMythFin * 7.5 + rp.z * 0.8, fyMythFin * 4.0)) - 0.5) * 0.055;
    float su30RootCurve = 0.075 + fxMythFin * 0.165 + finJagged;
    float su30LETrim = (1.0 - smoothstep(0.04, 0.095 + finJagged * 0.4, fxMythFin)) * (1.0 - smoothstep(0.55, 0.85, fyMythFin));
    float su30RootObs = isSu30 > 0.5
      ? finApply * clamp(max(1.0 - smoothstep(su30RootCurve - 0.018, su30RootCurve + 0.022, fyMythFin), su30LETrim * 0.85), 0.0, 1.0)
      : 0.0;
    float su30RudderFrameObs = isSu30 > 0.5
      ? finApply * smoothstep(0.76 - 0.14 * fyMythFin + finJagged, 0.84 - 0.14 * fyMythFin + finJagged, fxMythFin)
      : 0.0;
    float su30TopCap = isSu30 > 0.5
      ? finApply * smoothstep(0.84 - finJagged * 0.7, 0.88 - finJagged * 0.7, fyMythFin + fxMythFin * 0.24 - 0.04)
      : 0.0;
    float finBlackFade = clamp(max(max(su30TopCap, su30RootObs), su30RudderFrameObs), 0.0, 1.0);
    realCol = mix(realCol, colFin, finApply);
    fxData = mix(fxData, fxFin, finApply);

    // Balanced cavity AO + etched parchment crispness (avoid quadruple soot darkening!)
    float pomH = fxData.r;
    float cavityAO = fxData.b;
    float creviceDark = 0.84 + 0.16 * pomH;
    realCol *= mix(1.0, creviceDark, 0.48) * 0.90;
    realCol = realCol / (vec3(1.0) + max(realCol - vec3(0.48), vec3(0.0)) * 0.48);

    // Restraint micro-ink detail (signed mp.x preserves crisp brushstrokes without muddy artifacts)
    float baseLum = dot(realCol, vec3(0.299, 0.587, 0.114));
    float inkZone = smoothstep(0.66, 0.20, baseLum) * (1.0 - finBlackFade) * (1.0 - radomeMask) * (1.0 - decalClear);
    float microStroke = fpFbm2(vec2(mp.z * 16.0 + mp.x * 12.0, (mp.z - mp.x) * 20.0));
    float hairCrack = smoothstep(0.32, 0.70, microStroke);
    realCol *= mix(vec3(1.0), mix(vec3(0.90, 0.88, 0.86), vec3(1.08, 1.07, 1.05), hairCrack), inkZone * 0.18);
    float midDarkPull = smoothstep(0.42, 0.14, baseLum) * inkZone;
    realCol *= (1.0 - 0.10 * midDarkPull);

    vec3 calmIvory = vec3(0.505, 0.488, 0.456);
    if (isSu30 > 0.5) {
      // Keep outboard wing leading edges, roundel borders & forebody nose dorsal up to cockpit clean warm ivory
      float outerWingClean = mythUseWing * smoothstep(0.24, 0.48, uwSpan) * (1.0 - smoothstep(0.34, 0.54, uwChord));
      float rndHaloClean = wRndClear;
      float noseForeIvory = smoothstep(-11.05, -10.85, rp.z) * (1.0 - smoothstep(-6.95, -6.55, rp.z)) * (1.0 - smoothstep(0.42, 0.76, ax)) * step(-0.08, rp.y);
      realCol = mix(realCol, mix(colStab * 0.78, calmIvory, 0.66), clamp(max(max(outerWingClean * 0.90, rndHaloClean * 0.78), noseForeIvory * 0.96), 0.0, 0.95));
      // Clean warm alabaster collar right along forward-to-aft canopy glass sill (zero blurry grey sill smear in 05!)
      float canopySillCollar = smoothstep(0.24, 0.54, abs(rn.x)) * (1.0 - mythFinZone) * smoothstep(-10.1, -9.3, rp.z) * (1.0 - smoothstep(-4.4, -3.4, rp.z)) * smoothstep(0.14, 0.32, rp.y) * (1.0 - smoothstep(0.78, 0.96, rp.y));
      realCol = mix(realCol, mix(colStab * 0.76, calmIvory, 0.72), canopySillCollar * 0.92);
    }
    if (isGripen > 0.5) {
      // Gripen: brighter bone-ivory forebody, canards, forward delta wings & intake walls (keeping aft elevons & tips midnight obsidian!)
      vec3 gCalmIvory = calmIvory * 1.12;
      float gCanard = smoothstep(-2.15, -2.55, rp.z) * smoothstep(0.65, 1.05, ax);
      float gOuterDelta = smoothstep(0.26, 0.55, clamp((ax - 1.15) / 2.95, 0.0, 1.0)) * (1.0 - smoothstep(0.38, 0.46, uwChord)) * (1.0 - smoothstep(2.95, 3.15, ax)) * (1.0 - mythFinZone);
      float gIntakeFlank = smoothstep(0.36, 0.72, abs(rn.x)) * (1.0 - mythFinZone) * smoothstep(-0.30, 0.14, rp.y) * smoothstep(-5.8, -4.6, rp.z) * (1.0 - smoothstep(-1.4, -0.1, rp.z));
      realCol = mix(realCol, mix(colStab * 0.84, gCalmIvory, 0.68), clamp(max(max(gCanard, gOuterDelta), gIntakeFlank), 0.0, 0.94));
      realCol *= mix(1.0, 1.08, (1.0 - mythFinZone) * smoothstep(0.25, 0.65, pomH));
    }

    // TRUE VELVET MIDNIGHT OBSIDIAN POCKETS (#05050a -> ~0.004 linear across Su-30 & Gripen!)
    float wingTrailingPocket = isSu30 > 0.5
      ? mythUseWing * smoothstep(0.50, 0.54, uwChord) * smoothstep(0.06, 0.10, uwSpan) * (1.0 - smoothstep(0.28, 0.34, uwSpan)) * (1.0 - mythStabZone) * (1.0 - wRndClear)
      : mythUseWing * smoothstep(0.40, 0.46, uwChord) * smoothstep(0.75, 0.98, ax) * (1.0 - smoothstep(2.95, 3.25, ax)) * (1.0 - mythFinZone) * (1.0 - wRndClear);
    float wingTipSlashObs = isSu30 > 0.5
      ? mythUseWing * smoothstep(0.84, 0.88, uwSpan) * (1.0 - smoothstep(0.26, 0.32, uwChord - (uwSpan - 0.84) * 1.1))
      : mythUseWing * smoothstep(3.05, 3.25, ax) * smoothstep(0.24, 0.34, uwChord) * (1.0 - mythFinZone);
    // Full midnight-obsidian horizontal stabilizers (top AND bottom, root to tip — matching S1_master & S5_em_ht!)
    float su30StabObs = isSu30 > 0.5 ? mythStabZone : 0.0;
    // Sleek full aft engine nacelle carbon cuffs + ventral nacelles (zero blotchy grey-metallic noise in 04 & 06!)
    float su30NacelleTopCuff = isSu30 > 0.5
      ? smoothstep(2.90, 3.35, rp.z) * smoothstep(0.62, 0.82, ax) * (1.0 - smoothstep(1.52, 1.66, ax)) * (1.0 - mythFinZone)
      : 0.0;
    float su30VentralNacelle = isSu30 > 0.5
      ? smoothstep(-0.35, 0.35, rp.z) * smoothstep(0.62, 0.82, ax) * (1.0 - smoothstep(1.56, 1.72, ax)) * (1.0 - smoothstep(-0.28, -0.04, rp.y)) * (1.0 - mythFinZone) * (1.0 - mythStabZone)
      : 0.0;
    float su30NacelleShroudObs = isSu30 > 0.5
      ? clamp(max(su30NacelleTopCuff, max(su30VentralNacelle, smoothstep(2.4, 3.2, rp.z) * smoothstep(0.62, 0.82, ax) * (1.0 - smoothstep(1.52, 1.66, ax)) * (1.0 - smoothstep(0.42, 0.72, rn.y)) * (1.0 - mythFinZone))), 0.0, 1.0)
      : 0.0;
    float stingerObsidian = (1.0 - smoothstep(0.45, 0.92, ax)) * smoothstep(5.45, 6.25, mp.z);
    float chinUnderPocket = isSu30 > 0.5
      ? (1.0 - smoothstep(-0.24, -0.06, rp.y)) * smoothstep(-10.5, -8.5, mp.z) * (1.0 - smoothstep(1.2, 2.5, mp.z)) * (1.0 - mythUseWing) * (1.0 - mythFinZone)
      : (1.0 - smoothstep(-0.42, -0.26, rp.y)) * smoothstep(-4.2, -3.1, rp.z) * (1.0 - smoothstep(1.2, 2.4, rp.z)) * (1.0 - mythUseWing) * (1.0 - mythFinZone);
    float obsPocketMask = clamp(
      max(
        max(max(wingTrailingPocket, wingTipSlashObs), max(stingerObsidian, su30StabObs)),
        max(max(chinUnderPocket * 0.92, gripenFinAftObs), max(finBlackFade, su30NacelleShroudObs))
      ) + underMix * 0.78,
      0.0, 1.0
    ) * (1.0 - decalClear);
    // Deep velvet obsidian albedo (#05050a -> ~0.004 linear mixed 99.5% so wedges NEVER wash out to primer grey!)
    realCol = mix(realCol, vec3(0.004, 0.004, 0.007), obsPocketMask * 0.995);

    // Preserve crisp technical panel grooves on midnight obsidian stabilators
    realCol = mix(realCol, vec3(0.022, 0.024, 0.036), groove * su30StabObs * 0.52);

    // Clean warm ivory plate behind SB-143, red danger triangle & outer-wing roundel margins
    realCol = mix(realCol, calmIvory, clamp(sbBoxClear * 0.92 + wRndClear * 0.68, 0.0, 0.94));
    float irstMask = isSu30 > 0.5
      ? (1.0 - smoothstep(0.18, 0.32, ax)) * smoothstep(-7.35, -7.15, rp.z) * (1.0 - smoothstep(-6.60, -6.40, rp.z)) * smoothstep(0.24, 0.36, rp.y) * (1.0 - smoothstep(0.62, 0.74, rp.y))
      : 0.0;
    // Crisp dark windscreen obsidian collar around IRST sensor ball (zero soft smudge ahead of IRST in 05!)
    float windscreenCollar = isSu30 > 0.5
      ? (1.0 - smoothstep(0.24, 0.42, ax)) * smoothstep(-7.58, -7.42, rp.z) * (1.0 - smoothstep(-6.35, -6.20, rp.z)) * smoothstep(0.18, 0.30, rp.y) * (1.0 - smoothstep(0.72, 0.84, rp.y))
      : 0.0;
    realCol = mix(realCol, vec3(0.006, 0.006, 0.010), windscreenCollar * 0.95);
    realCol = mix(realCol, vec3(0.085, 0.095, 0.115), irstMask * 0.94);
    realCol = mix(realCol, vec3(0.008, 0.008, 0.013), canopyFrameMask);

    // =========================================================================
    // VALORANT ULTRA-TIER 4-LAYER 3D PARALLAX INTERIOR VOID CHAMBER + RITUAL
    // =========================================================================
    // Choreographed 2.6 s Awaken Ritual shader beat (0-0.45s implosion -> 0.45-1.35s narrow fracture wave -> 1.35-2.20s storm harmonic -> settle)
    float ritActive = step(uMythRitualPhase, 2.60) * uMythRitual;
    float ritImplodeT = clamp(uMythRitualPhase / 0.45, 0.0, 1.0);
    float ritImplodeEnv = ritActive * (1.0 - smoothstep(0.36, 0.50, uMythRitualPhase));
    float distHeart = length(vec3(mp.x * 0.75, mp.y * 1.10, mp.z + 1.50));
    float implodeRing = exp(-pow(distHeart - mix(11.5, 0.45, ritImplodeT), 2.0) * 0.72) * ritImplodeEnv;
    float ritWaveT = clamp((uMythRitualPhase - 0.45) / 0.90, 0.0, 1.0);
    float ritWaveZ = mix(-10.5, 8.2, ritWaveT);
    float ritWaveEnv = ritActive * smoothstep(0.42, 0.50, uMythRitualPhase) * (1.0 - smoothstep(1.30, 1.52, uMythRitualPhase));
    float ritWaveFront = exp(-pow((mp.z - ritWaveZ) / 0.48, 2.0)) * ritWaveEnv;
    float ritFlashEnv = ritActive * smoothstep(1.28, 1.36, uMythRitualPhase) * (1.0 - smoothstep(2.05, 2.58, uMythRitualPhase));
    float ritStrobe = (0.55 + 0.45 * sin(uMythRitualPhase * 34.0 + mp.z * 0.65)) * exp(-max(0.0, uMythRitualPhase - 1.35) * 1.85) * ritFlashEnv;

    // Accurate tangent-space view ray matched to triplanar horizontal (wings/belly/stabs) vs vertical (twin fins/flanks) axes
    float sideVoidBlend = clamp(max(finApply, smoothstep(0.56, 0.84, abs(rn.x))), 0.0, 1.0);
    vec3 rawVoidT = mix(vec3(1.0, 0.0, 0.0), vec3(0.0, 0.0, 1.0), sideVoidBlend);
    vec3 rawVoidB = mix(vec3(0.0, 0.0, 1.0), vec3(0.0, 1.0, 0.0), sideVoidBlend);
    vec3 voidT = normalize(rawVoidT - rn * dot(rawVoidT, rn) + vec3(1e-5, 0.0, 0.0));
    vec3 voidB = normalize(rawVoidB - rn * dot(rawVoidB, rn) - voidT * dot(rawVoidB, voidT) + vec3(0.0, 1e-5, 0.0));
    float ndvVoidSafe = max(abs(dot(rn, viewDir)), 0.32);
    vec2 viewTS = clamp(vec2(dot(viewDir, voidT), dot(viewDir, voidB)) / ndvVoidSafe, vec2(-1.65), vec2(1.65));
    vec2 baseVoidUv = mix(vec2(mp.x, mp.z) * 0.24, vec2(mp.z, mp.y) * 0.26, sideVoidBlend);

    // Parallax Cavity Mask: locked to midnight obsidian pockets + ultra-selective high-threshold plasma cracks (NEVER bleaches carved black-ink Lion relief!)
    float fxCrackOpen = smoothstep(0.62, 0.92, fxData.g) * (0.24 + 0.52 * clamp(uMythCharge, 0.0, 1.0)) * (1.0 - mythStabZone) * (1.0 - su30NacelleShroudObs);
    float voidWindowRaw = clamp(max(obsPocketMask * 0.98, fxCrackOpen * 0.72), 0.0, 1.0);
    float voidWindowMask = voidWindowRaw
      * (1.0 - decalClear)
      * (1.0 - radomeMask)
      * (1.0 - nozzleMask)
      * (1.0 - canopyFrameMask)
      * (1.0 - windscreenCollar)
      * (1.0 - irstMask);

    // Depth 1 (Mid-Depth Containment Turbine & Hex Baffles) & Depth 2 (Deep Counter-Drifting Singularity Storm Core)
    float breathScale = 1.0 + 0.016 * sin(uSkinTime * 1.45) - implodeRing * 0.07;
    vec2 uvMid = baseVoidUv * breathScale - viewTS * 0.052;
    vec2 uvDeep = fpRot2(baseVoidUv * 0.72 + vec2(uSkinTime * 0.014, -uSkinTime * 0.011), 0.42) - viewTS * 0.135;
    vec3 voidMid = texture2D(uMythVoidTex, uvMid).rgb;
    vec3 voidDeep = texture2D(uMythVoidTex, uvDeep).rgb;
    // High-contrast gamma shaping preserves TRUE pitch-dark velvet obsidian (#05050A) with crisp recessed metallic rings & thin plasma filaments
    vec3 vMid = pow(max(voidMid, vec3(0.0)), vec3(2.4));
    vec3 vDeep = pow(max(voidDeep, vec3(0.0)), vec3(2.6));

    float midBolt = smoothstep(0.28, 0.78, vMid.b);
    float deepBolt = smoothstep(0.26, 0.76, vDeep.b);
    float boltMask = max(midBolt, deepBolt);
    float lipBevelMask = pow(smoothstep(0.04, 0.36, voidWindowMask) * (1.0 - smoothstep(0.40, 0.84, voidWindowMask)), 1.8);
    float cavityDepthShade = mix(0.55, 1.0, smoothstep(0.14, 0.72, voidWindowMask));

    // Preserve TRUE DEEP VELVET OBSIDIAN (#05050A) in pockets while revealing subtle brushed-titanium 3D parallax reactor depth underneath
    vec3 chamberAlbedo = vec3(0.004, 0.004, 0.008) + (vMid * 0.22 + vDeep * 0.14) * vec3(0.54, 0.48, 0.82) * cavityDepthShade;
    realCol = mix(realCol, chamberAlbedo, voidWindowMask * 0.94);

    // Layer 3 (Pass 27 + Kinetic Surge): Organic asymmetrical jagged FBM lightning veins (NO parallel wireframe rings or blurry X globs!)
    float tMyth = uSkinTime * (1.45 + uSkinAB * 2.0 + gNorm * 1.2 + uMythCharge * 1.4);
    float stingKink = (fpFbm2(vec2(mp.z * 2.6, 1.7)) - 0.5) * 0.28 + (fpFbm2(vec2(mp.z * 7.2, 4.3)) - 0.5) * 0.11;
    float stingPerp = rp.x * 1.55 - 0.16 * sin(mp.z * 1.25 + uSkinTime * 0.15) - stingKink * 0.72;
    float stingFork1 = (rp.x - (0.04 + (mp.z - 6.1) * 0.24)) * 1.85 - stingKink * 0.65;
    float stingFork2 = (rp.x + (0.06 + (mp.z - 6.6) * 0.22)) * 1.95 + stingKink * 0.55;
    float stingerBolt = clamp(
      exp(-stingPerp * stingPerp * 2000.0) + exp(-stingPerp * stingPerp * 320.0) * 0.52
      + (exp(-stingFork1 * stingFork1 * 2400.0) + exp(-stingFork1 * stingFork1 * 380.0) * 0.44) * smoothstep(6.0, 6.2, mp.z) * (1.0 - smoothstep(6.9, 7.2, mp.z))
      + (exp(-stingFork2 * stingFork2 * 2500.0) + exp(-stingFork2 * stingFork2 * 400.0) * 0.42) * smoothstep(6.5, 6.7, mp.z) * (1.0 - smoothstep(7.4, 7.7, mp.z)),
      0.0, 1.0
    ) * stingerObsidian;

    float chinRefY = isSu30 > 0.5 ? -0.36 : -0.44;
    float chinKink = (fpFbm2(vec2(mp.z * 2.1, 3.2)) - 0.5) * 0.24 + (fpFbm2(vec2(mp.z * 5.5, 9.1)) - 0.5) * 0.08;
    float chinPerp = (rp.y - chinRefY) * 2.4 - chinKink * 0.55;
    float chinFork = (rp.y - (chinRefY + 0.14 + (mp.z + 5.8) * 0.06)) * 2.8 - chinKink * 0.45;
    float chinBolt = clamp(exp(-chinPerp * chinPerp * 1650.0) + exp(-chinFork * chinFork * 2200.0) * 0.75 * smoothstep(-6.2, -5.2, mp.z) * (1.0 - smoothstep(-2.2, -1.2, mp.z)), 0.0, 1.0) * chinUnderPocket;

    // Visible LERX upper-cheek branching lightning feeding into the guardian lion's mane (matches frame_1.5s.png & 01/03/05!)
    float lerxKink = (fpFbm2(vec2(mp.z * 1.8, 2.7)) - 0.5) * 0.26 + (fpFbm2(vec2(mp.z * 5.2, 8.1)) - 0.5) * 0.095;
    float lerxChine = (maxX - (1.42 + (mp.z + 6.5) * 0.12 + lerxKink)) * 2.4;
    float lerxCheekBranch = (rp.y - (0.08 + (mp.z + 6.4) * 0.10 - lerxKink * 0.35)) * 2.9;
    float lerxBolt = isSu30 > 0.5 ? clamp(
      (exp(-lerxChine * lerxChine * 2100.0) + exp(-lerxChine * lerxChine * 340.0) * 0.54) * smoothstep(-6.4, -5.6, mp.z) * (1.0 - smoothstep(-1.4, -0.5, mp.z)) * smoothstep(-0.08, 0.18, rp.y)
      + (exp(-lerxCheekBranch * lerxCheekBranch * 2400.0) + exp(-lerxCheekBranch * lerxCheekBranch * 380.0) * 0.46) * smoothstep(-6.2, -5.5, mp.z) * (1.0 - smoothstep(-2.6, -1.8, mp.z)) * smoothstep(0.45, 0.80, abs(rn.x)) * (1.0 - smoothstep(1.6, 2.2, maxX)),
      0.0, 1.0
    ) * (1.0 - mythFinZone) : 0.0;
    // Gripen crisp elevon-pocket & outer wingtip rail hairline bolts
    float gElevKink = (fpFbm2(vec2(ax * 4.2, 6.2)) - 0.5) * 0.16;
    float gElevPerp = (uwChord - 0.62 - gElevKink) * 3.6;
    float gElevFork = (uwChord - (0.48 + (ax - 1.5) * 0.22 - gElevKink * 0.7)) * 4.0;
    float gElevBolt = isGripen > 0.5 ? clamp(
      exp(-gElevPerp * gElevPerp * 2100.0) + exp(-gElevPerp * gElevPerp * 340.0) * 0.52
      + (exp(-gElevFork * gElevFork * 2400.0) + exp(-gElevFork * gElevFork * 380.0) * 0.45) * step(1.4, ax) * step(ax, 2.9),
      0.0, 1.0
    ) * wingTrailingPocket : 0.0;
    float gTipPerp = (ax - 3.24 - (fpFbm2(vec2(rp.z * 5.0, 1.9)) - 0.5) * 0.14) * 3.8;
    float gTipBolt = isGripen > 0.5 ? clamp(exp(-gTipPerp * gTipPerp * 2200.0) + exp(-gTipPerp * gTipPerp * 360.0) * 0.50, 0.0, 1.0) * wingTipSlashObs : 0.0;

    // Wing trailing pocket: single clean jagged filament + acute forward spur (ZERO thick blurry X!)
    float wingKink = (fpFbm2(vec2(uwChord * 5.2, 4.8)) - 0.5) * 0.20 + (fpFbm2(vec2(uwChord * 12.0, 2.2)) - 0.5) * 0.07;
    float wingPerp = (uwSpan - 0.18 - wingKink * 0.65) * 3.8;
    float wingSpurPerp = (uwSpan - (0.20 - (uwChord - 0.62) * 0.28 + wingKink * 0.5)) * 4.2;
    float wingBolt = clamp(
      exp(-wingPerp * wingPerp * 2200.0) + exp(-wingPerp * wingPerp * 420.0) * 0.45
      + (exp(-wingSpurPerp * wingSpurPerp * 2500.0) + exp(-wingSpurPerp * wingSpurPerp * 460.0) * 0.40) * step(0.56, uwChord) * step(uwChord, 0.78),
      0.0, 1.0
    ) * (isSu30 > 0.5 ? wingTrailingPocket : 0.0);
    float wingTipPerp = (uwSpan - 0.90) * 4.5 - 0.14 * sin(uwChord * 7.0 + fpFbm2(vec2(uwChord * 4.5, 1.2)) * 2.1);
    float wingTipBolt = clamp(exp(-wingTipPerp * wingTipPerp * 2100.0) + exp(-wingTipPerp * wingTipPerp * 360.0) * 0.48, 0.0, 1.0) * wingTipSlashObs;

    // Horizontal stabilizer twin forked lightning bolts with vibrant overhead UV corona + razor core (pops in 02 & 09!)
    float stabKink = (fpFbm2(vec2(stabSpan * 6.5, 2.3)) - 0.5) * 0.14 + (fpFbm2(vec2(stabSpan * 15.0, 7.1)) - 0.5) * 0.045;
    float stabD1 = (stabChord - (0.20 + stabSpan * 0.56 + stabKink)) * 3.1;
    float stabD2 = (stabChord - (0.62 + (stabSpan - 0.18) * 0.38 + stabKink * 0.8)) * 3.4;
    float stabFork = (stabChord - (0.36 + (stabSpan - 0.42) * 0.92 - stabKink * 0.6)) * 3.8;
    float stabBolt = clamp(
      exp(-stabD1 * stabD1 * 1850.0) + exp(-stabD1 * stabD1 * 240.0) * 0.62
      + (exp(-stabD2 * stabD2 * 2100.0) + exp(-stabD2 * stabD2 * 280.0) * 0.56) * step(0.18, stabSpan) * step(stabSpan, 0.86)
      + (exp(-stabFork * stabFork * 2400.0) + exp(-stabFork * stabFork * 320.0) * 0.48) * step(0.42, stabSpan) * step(stabSpan, 0.92),
      0.0, 1.0
    ) * su30StabObs * 1.12;

    // Ventral nacelle razor-crisp aft plasma arc (zero blurry smudge in 09!)
    float nacKink = (fpFbm2(vec2(rp.z * 2.8, 5.4)) - 0.5) * 0.16;
    float nacPerp = (ax - 1.22 - nacKink * 0.65) * 3.2;
    float ventralNacBolt = clamp(exp(-nacPerp * nacPerp * 1900.0) + exp(-nacPerp * nacPerp * 280.0) * 0.48, 0.0, 1.0) * su30VentralNacelle * smoothstep(1.2, 2.0, rp.z) * (1.0 - smoothstep(4.8, 5.4, rp.z));

    // Vertical tail crooked forked lightning climbing out of roaring jaws & branching into upper fin tip (NO straight bar!)
    float finKink = (fpFbm2(vec2(fxMythFin * 9.5, 4.3)) - 0.5) * 0.12 + (fpFbm2(vec2(fxMythFin * 21.0, 9.7)) - 0.5) * 0.045;
    float finJawPerp = (fyMythFin - (0.04 + fxMythFin * 0.46 + finKink)) * 3.2;
    float finForkPerp = (fyMythFin - (0.28 + (fxMythFin - 0.45) * 0.82 - finKink * 0.72)) * 3.7;
    float finTipFork = (fyMythFin - (0.64 + (fxMythFin - 0.18) * 0.42 + finKink * 0.95)) * 3.5;
    float finEyeSpark = exp(-dot(vec2((fxMythFin - 0.50) * 1.2, fyMythFin - 0.56), vec2((fxMythFin - 0.50) * 1.2, fyMythFin - 0.56)) * 460.0) * 0.88;
    float finDiagBolt = clamp(
      (exp(-finJawPerp * finJawPerp * 2100.0) + exp(-finJawPerp * finJawPerp * 280.0) * 0.56) * step(0.08, fxMythFin) * step(fxMythFin, 0.94)
      + (exp(-finForkPerp * finForkPerp * 2400.0) + exp(-finForkPerp * finForkPerp * 340.0) * 0.48) * step(0.45, fxMythFin) * step(fxMythFin, 0.90)
      + (exp(-finTipFork * finTipFork * 1950.0) + exp(-finTipFork * finTipFork * 260.0) * 0.58) * step(0.18, fxMythFin) * step(fxMythFin, 0.78)
      + finEyeSpark,
      0.0, 1.0
    ) * (isSu30 > 0.5 ? finApply : 0.0);

    // Gripen fin: crisp diagonal jagged hairline filaments (boosted sharpness over velvet obsidian)
    float fxG = (rp.z - finLE_myth) / finChord_myth;
    float gKink = (fpFbm2(vec2(fyMythFin * 8.0, 2.1)) - 0.5) * 0.11;
    float gFinD1 = (fxG * 0.82 - fyMythFin * 0.62 - 0.34 - gKink) * 3.2;
    float gFinD2 = (fxG * 0.55 + fyMythFin * 0.45 - 0.88 - gKink * 0.7) * 3.5;
    float gFinBolt = clamp(exp(-gFinD1 * gFinD1 * 1850.0) + exp(-gFinD1 * gFinD1 * 260.0) * 0.52 + exp(-gFinD2 * gFinD2 * 2100.0) * 0.85 * step(0.45, fyMythFin), 0.0, 1.0) * gripenFinAftObs * 1.25;

    float sparseBolt = clamp(
      max(
        max(max(stingerBolt, max(gFinBolt, max(gElevBolt, gTipBolt))), max(chinBolt, lerxBolt)),
        max(max(wingBolt, wingTipBolt), max(max(stabBolt, finDiagBolt), ventralNacBolt))
      ),
      0.0, 1.0
    );
    // Completely suppress blurry baked purple smudge aft of wing roundels, on wingtips, on horizontal stabs & Gripen spine/rudder
    float wingBlurTrim = isSu30 > 0.5 ? (1.0 - mythUseWing * smoothstep(0.18, 0.34, uwSpan)) : (1.0 - smoothstep(0.15, 0.55, clamp((ax - 0.5) / 2.5, 0.0, 1.0)));
    float fxEmRaw = pow(fxData.g, 4.4) * wingBlurTrim * (1.0 - finBlackFade * 0.94) * (isGripen > 0.5 ? (1.0 - gripenFinAftObs * 0.98) * 0.72 : 1.0) * (1.0 - mythStabZone) * (1.0 - su30NacelleShroudObs);
    float emMask = clamp(max(fxEmRaw, sparseBolt), 0.0, 1.0) * (1.0 - decalClear * 0.96);

    // Warm Mediterranean travertine preservation (keeps carved ivory Lion crisp & legible!)
    float ivoryWarmth = clamp((1.0 - emMask) * (1.0 - obsPocketMask) * (1.0 - voidWindowMask * 0.7) * smoothstep(0.24, 0.65, pomH), 0.0, 1.0);
    realCol *= mix(vec3(1.0), vec3(1.045, 1.008, 0.935), ivoryWarmth);

    // Traveling kinetic electrical charge pulses racing nose -> tail through razor-sharp veins & subterranean parallax bolts
    float travelWave = 0.5 + 0.5 * sin(mp.z * 1.65 - uSkinTime * (4.5 + uMythCharge * 8.0) + sin(mp.x * 2.1 + uSkinTime * 2.2) * 1.7);
    float plasmaCrackle = 0.76 + 0.24 * sin((uvTopPom.x + uvFinPom.x) * 165.0 + (uvTopPom.y + uvUnderPom.y) * 125.0 + tMyth * 11.0);
    // Keep normal vein gain restrained (0.52..1.18) so JetMaterials' white-core boost ONLY hits razor-sharp vein centers (NEVER bleaches black ink!)
    float boostGain = clamp(0.58 + uMythCharge * 0.38 + uSkinAB * 0.28 + gNorm * 0.22 + uSkinDarkness * 0.18 + shockRing * 0.55 + ritWaveFront * 0.95, 0.52, 1.42);

    float haloScale = mix(0.32, 0.62, clamp(uMythCharge * 0.65 + uSkinAB * 0.35 + gNorm * 0.25, 0.0, 1.0));
    vec3 auraViolet = vec3(0.46, 0.08, 0.96) * smoothstep(0.12, 0.62, emMask) * (haloScale + 0.36 * travelWave * plasmaCrackle);
    vec3 hotCore = vec3(0.98, 0.94, 1.00) * pow(emMask, 7.5) * (0.68 + 0.52 * travelWave);

    // Subterranean 2-Layer Parallax Singularity Plasma Filaments ONLY (ZERO flat purple fog wash over obsidian pockets!)
    float deepPulse = 0.72 + 0.28 * sin(uSkinTime * 5.2 - mp.z * 0.9 + mp.x * 1.3);
    float voidIntensity = (0.45 + 0.55 * uMythCharge + ritWaveFront * 0.95 + shockRing * 0.45) * 0.58;
    vec3 midBoltCol = mix(vec3(0.43, 0.14, 1.00), vec3(0.96, 0.90, 1.00), smoothstep(0.55, 0.94, midBolt));
    vec3 deepBoltCol = mix(vec3(0.32, 0.07, 0.92), vec3(0.71, 0.42, 1.00), smoothstep(0.46, 0.92, deepBolt));
    vec3 voidParallaxEm = (deepBoltCol * deepBolt * (0.58 + 0.36 * deepPulse) + midBoltCol * midBolt * (0.72 + 0.42 * travelWave)) * voidWindowMask * voidIntensity;

    // Ultra-selective obsidian-pocket bevel glint + hairline vein rim ONLY (strictly gated away from carved Lion ink!)
    float selectiveRim = clamp(
      lipBevelMask * (0.35 + 0.50 * travelWave) * (0.35 + 0.55 * uMythCharge)
      + smoothstep(0.76, 0.96, emMask) * (0.28 + 0.44 * uMythCharge),
      0.0, 0.95
    );
    vec3 fractureBevelCol = mix(vec3(0.43, 0.14, 1.00), vec3(0.76, 0.52, 1.00), smoothstep(0.25, 0.85, travelWave));
    vec3 fractureRimEm = fractureBevelCol * selectiveRim * (0.28 + 0.42 * uMythCharge + ritWaveFront * 0.95) * (1.0 - decalClear) * (1.0 - radomeMask) * (1.0 - nozzleMask);

    // Narrow Awaken Ritual wave front (crisp thin fracture sweep; never bleaches black Lion ink into flat white!)
    float ritVeinGate = clamp(max(emMask * 0.9, max(boltMask * voidWindowMask, lipBevelMask * 0.65)), 0.0, 1.0);
    vec3 ritualEm = (
      vec3(0.48, 0.14, 1.00) * implodeRing * 0.85
      + mix(vec3(0.62, 0.24, 1.00), vec3(0.98, 0.94, 1.00), smoothstep(0.45, 0.95, ritWaveFront)) * ritWaveFront * (0.38 + 0.85 * ritVeinGate)
      + vec3(0.56, 0.20, 1.00) * ritStrobe * ritVeinGate * 0.72
    ) * (1.0 - decalClear * 0.90);

    // Layer 4: Subtle Refractive Fresnel Crystal Seal over parallax void windows + tight grazing indigo-violet rim catchlight
    float fresRim = pow(1.0 - ndv, 4.8);
    float crystalSealF = pow(1.0 - ndv, 3.6) * voidWindowMask;
    vec3 crystalSealCol = mix(vec3(0.36, 0.16, 0.82), vec3(0.72, 0.64, 0.98), crystalSealF) * crystalSealF * (0.10 + 0.14 * uMythCharge);
    vec3 rimCol = mix(vec3(0.28, 0.14, 0.65), vec3(0.62, 0.74, 1.00), fresRim) * fresRim * mix(0.020 + emMask * 0.08, 0.048 + emMask * 0.06, obsPocketMask);
    basePaint = clamp(realCol + rimCol + crystalSealCol, 0.0, 1.0);

    // Clean Sobel height-channel bump normal (restrained on obsidian & center spine so sunlit ridge never bands)
    res.reliefH = ((pomH - 0.50) + (microStroke - 0.50) * inkZone * 0.08) * (1.0 - decalClear) * (1.0 - radomeMask) * (1.0 - nozzleMask) * (1.0 - clamp(max(finBlackFade, su30StabObs), 0.0, 1.0)) * 0.32;
    fireBand = clamp(max(emMask * (0.65 + 0.35 * travelWave), voidWindowMask * boltMask * 0.75), 0.0, 1.0) * (1.0 - canopyFrameMask);
    blackMask = max(max(canopyFrameMask, windscreenCollar), max(obsPocketMask * 0.96, irstMask * 0.85));

    // Clean aerospace panel seams ONLY on light wing plates / stabs (NEVER over SB-143 or heavy center spine brushwork!)
    float spineGrooveTrim = mix(smoothstep(0.28, 0.58, baseLum), 1.0, su30StabObs);
    basePaint = mix(basePaint, basePaint * 0.92, groove * 0.16 * spineGrooveTrim * (1.0 - sbBoxClear) * (1.0 - fireBand * 0.65));

    // Subtle recessed intake duct interior glow (ZERO diffuse purple floor bounce beneath intake in 01/03!)
    float intakeAperture = isSu30 > 0.5
      ? smoothstep(-0.45, -0.82, rn.z) * (1.0 - smoothstep(0.32, 0.65, abs(ax - 1.24))) * smoothstep(-5.8, -5.1, rp.z) * (1.0 - smoothstep(-3.6, -2.5, rp.z)) * smoothstep(-0.78, -0.58, rp.y) * (1.0 - smoothstep(-0.28, -0.06, rp.y)) * (1.0 - isTop * 0.65)
      : smoothstep(-0.62, -0.88, rn.z) * (1.0 - smoothstep(0.20, 0.44, abs(ax - 0.62))) * smoothstep(-3.75, -3.20, rp.z) * (1.0 - smoothstep(-2.40, -1.80, rp.z)) * (1.0 - isTop * 0.72);

    float implodeDim = mix(1.0, 0.36, ritImplodeEnv * 0.70);
    float mythEmGate = (1.0 - radomeMask) * (1.0 - shroudCollar) * (1.0 - nozzleMask) * (1.0 - canopyFrameMask);
    emissive = ((auraViolet + hotCore) * boostGain + voidParallaxEm + fractureRimEm) * implodeDim * mythEmGate;
    emissive += (ritualEm + vec3(0.42, 0.16, 1.0) * (shockRing * 0.65 + intakeAperture * (0.14 + 0.30 * uSkinAB + 0.16 * uMythCharge))) * (1.0 - radomeMask) * (1.0 - nozzleMask) * (1.0 - canopyFrameMask);

    // True satin-matte museum ivory (~0.46..0.56), deep velvet carbon (~0.82), sleek crystal seal over parallax void (~0.26)
    paintRough = clamp(0.46 + cavityAO * 0.32 + (1.0 - pomH) * 0.14 + groove * 0.04, 0.44, 0.90);
    paintRough = mix(paintRough, 0.82, obsPocketMask * 0.94);
    paintRough = mix(paintRough, 0.26, voidWindowMask * (0.38 + 0.24 * crystalSealF));
    paintRough = mix(paintRough, 0.16, clamp(fireBand, 0.0, 1.0));
    paintRough = mix(paintRough, 0.22, irstMask);
    paintMetal = mix(0.03, 0.86, irstMask);
  } else {

  // 5. Calibrated Museum-Atelier Palettes (#ECEAE4 alabaster + Warm Sepia/Charcoal Halo, ZERO gray smear!)
  vec3 palPearl = vec3(0.76, 0.75, 0.725);     // Warm titanium alabaster pearl
  vec3 palObsidian = vec3(0.010, 0.012, 0.016); // Rich midnight satin carbon-obsidian (reads surface shape in Orbit!)
  vec3 palFireLow = vec3(0.32, 0.008, 0.001);  // Deep blood crimson fade into black
  vec3 palFireMid = vec3(0.98, 0.14, 0.004);   // Saturated molten vermilion-tangerine body
  vec3 palFireAmber = vec3(1.0, 0.40, 0.014);  // Luminous saffron-orange transition
  vec3 palFireHot = vec3(1.0, 0.78, 0.26);     // Focused 24k liquid gold core filament
  vec3 palNebA = vec3(0.75, 0.28, 0.04);
  vec3 palNebB = vec3(0.85, 0.62, 0.24);
  vec3 palFeather = vec3(0.50, 0.34, 0.26);    // Subtle warm sepia airbrush shadow kiss (zero dull grey mud!)
  float filmPhase = 0.06;

  if (uSkinMode > 3.5) {
    // Mode 4: Solaris Aurora Borealis (champagne ivory -> spruce teal -> emerald-jade -> liquid champagne gold)
    palPearl = vec3(0.755, 0.748, 0.728);
    palObsidian = vec3(0.009, 0.014, 0.016);
    palFireLow = vec3(0.01, 0.20, 0.22);
    palFireMid = vec3(0.03, 0.66, 0.42);
    palFireAmber = vec3(0.92, 0.74, 0.20);
    palFireHot = vec3(1.0, 0.90, 0.50);
    palNebA = vec3(0.04, 0.66, 0.42);
    palNebB = vec3(0.94, 0.76, 0.28);
    palFeather = vec3(0.24, 0.40, 0.36);
    filmPhase = 0.42;
  } else if (uSkinMode > 2.5) {
    // Mode 3: Nebula Sovereign Prism (moonstone pearl -> royal plum-amethyst -> champagne rose-gold)
    palPearl = vec3(0.755, 0.742, 0.760);
    palObsidian = vec3(0.011, 0.009, 0.018);
    palFireLow = vec3(0.22, 0.018, 0.34);
    palFireMid = vec3(0.64, 0.08, 0.44);
    palFireAmber = vec3(0.98, 0.48, 0.36);
    palFireHot = vec3(1.0, 0.84, 0.72);
    palNebA = vec3(0.56, 0.12, 0.48);
    palNebB = vec3(0.96, 0.68, 0.44);
    palFeather = vec3(0.36, 0.26, 0.44);
    filmPhase = 0.74;
  } else if (uSkinMode > 1.5) {
    // Mode 2: Cherenkov Ion Surge (cryo alabaster -> bold electric sapphire -> cyan plasma on midnight carbon)
    palPearl = vec3(0.745, 0.755, 0.770);
    palObsidian = vec3(0.009, 0.012, 0.020);
    palFireLow = vec3(0.02, 0.08, 0.48);
    palFireMid = vec3(0.06, 0.42, 1.0);
    palFireAmber = vec3(0.20, 0.78, 1.0);
    palFireHot = vec3(0.72, 0.94, 1.0);
    palNebA = vec3(0.12, 0.64, 0.98);
    palNebB = vec3(0.46, 0.32, 0.96);
    palFeather = vec3(0.24, 0.34, 0.50);
    filmPhase = 0.56;
  }

  vec3 sheenTint = mix(palNebB, uWorldTint, 0.28);

  // 6. Pure Dielectric Piano-Obsidian Lacquer
  float isAurora = step(3.5, uSkinMode);
  vec2 uvSurface = vec2(mp.x, mp.z);
  float auroraCurtain = isAurora > 0.5
    ? pow(0.5 + 0.5 * sin(uvSurface.x * 1.4 + fpFbm2(vec2(uvSurface.x * 0.45, uvSurface.y * 0.22 - uSkinTime * 0.45)) * 2.8), 4.0)
    : 0.0;

  vec3 parallaxVoid = palObsidian * mix(0.96, 1.04, weave);

  // Silky Titanium-Alabaster Forebody
  float fresnelRim = pow(1.0 - ndv, 4.8);
  vec3 filmCol = fpThinFilm(ndv, filmPhase + uSkinLightSweep * 0.14 + mp.z * 0.02);
  vec3 forebodyPaint = palPearl + mix(sheenTint, filmCol, 0.50) * fresnelRim * 0.020;

  // Warm Airbrushed Shadow Mist strictly outside the flame rim (no dull grey crossover band!)
  float featherShadow = smoothstep(-0.24 - fw, -0.004, dFlame) * (1.0 - smoothstep(-0.004, 0.006 + fw * 0.25, dFlame));
  float featherStrength = exp(clamp(dFlame, -0.24, 0.0) * 12.0) * featherShadow;
  forebodyPaint = mix(forebodyPaint, forebodyPaint * palFeather, featherStrength * 0.42);

  // Clean White -> Solid Fire -> Obsidian separation (fire begins immediately at dFlame = 0 so orange never dilutes to grey!)
  float bayMinWidth = 0.15 + 0.04 * uSkinAB + 0.03 * gNorm;
  float flameSpan = bayMinWidth + tongueFillDepth * (0.98 + 0.12 * uSkinAB);
  blackMask = smoothstep(flameSpan * 0.85 - fw, flameSpan + 0.08 + fw, dFlame);
  vec3 basePaintMix = mix(forebodyPaint, parallaxVoid, smoothstep(-fw * 0.5, fw * 0.5 + 0.004, dFlame));
  basePaint = basePaintMix;

  // Crisp hairline dark espresso-crimson accent sitting just on white side (-0.006)
  float rimOuter = exp(-pow((dFlame + 0.006) / max(fw * 0.75, 0.008), 2.0));
  basePaint = mix(basePaint, vec3(0.06, 0.022, 0.014), rimOuter * 0.72);

  // Multi-Pass Saturated Liquid Fire Ramp
  fireBand = smoothstep(-fw * 0.35, fw * 0.35 + 0.006, dFlame) * (1.0 - smoothstep(flameSpan * 0.84 - fw, flameSpan * 1.08 + fw, dFlame));
  float tFire = clamp(dFlame / max(flameSpan, 0.05), 0.0, 1.0);
  float streamA = 0.5 + 0.5 * sin(advZ * 1.55 - maxX * 0.85);
  float streamB = 0.5 + 0.5 * sin(advZ * 3.15 + maxX * 1.35 + 1.2);
  float liquidFlow = streamA * 0.65 + streamB * 0.35;
  float tipRichness = smoothstep(0.14, 0.58, tongueFillDepth);
  vec3 fireAlbedo = mix(palFireAmber, palFireMid, smoothstep(0.04, 0.44, tFire));
  fireAlbedo = mix(fireAlbedo, palFireLow, smoothstep(0.58, 0.96, tFire));
  float ribBand = exp(-pow((tFire - 0.24) / 0.12, 2.0)) * tipRichness;
  float hotCore = clamp(ribBand * (0.48 + 0.34 * liquidFlow + 0.28 * uSkinAB + 0.18 * gNorm), 0.0, 1.0);
  fireAlbedo = mix(fireAlbedo, palFireHot, smoothstep(0.45, 0.92, hotCore));
  fireAlbedo = mix(fireAlbedo, mix(palFireMid, palFireAmber, liquidFlow), auroraCurtain * isAurora * 0.45);

  fireBand *= (1.0 - canopyFrameMask);
  hotCore *= (1.0 - canopyFrameMask);

  basePaint = mix(basePaint, fireAlbedo, fireBand);
  basePaint = mix(basePaint, palObsidian, canopyFrameMask);
  blackMask = max(blackMask, canopyFrameMask);

  // Fine aerospace panel-line, rudder-hinge & delicate flush rivet etching across white AND obsidian panels
  basePaint = mix(basePaint, basePaint * 0.85 + vec3(0.036, 0.040, 0.048) * blackMask, groove * (1.0 - fireBand * 0.72));

  // 7. Subtle Clearcoat Sheen Wave + Luminous Prandtl-Glauert Caustic Shockwave
  float sweepZ = -12.0 + fract(uSkinTime * (0.14 + 0.18 * uSkinAB + 0.10 * gNorm)) * 20.5;
  float silkCaustic = exp(-pow((mp.z - sweepZ) / 0.55, 2.0)) * (0.08 + 0.24 * uSkinAB + 0.15 * gNorm);
  float totalWave = clamp(silkCaustic * (fireBand * 0.55 + groove * 0.28) + shockRing * 1.45, 0.0, 2.2);

  // 10. Hue-Locked Molten Fire Surge
  float pulseBeat = 0.88 + 0.12 * sin(uSkinTime * (2.6 + uSkinAB * 4.8 + gNorm * 2.8) - mp.z * 1.1);
  float travelingCore = smoothstep(0.25, 0.95, sin(advZ * 1.55 - maxX * 0.85)) * 0.55 + 0.45;
  float surgeActive = clamp(max(uSkinAB, gNorm * 0.95), 0.0, 1.0);
  float surgeBoost = clamp(0.08 + uSkinAB * 1.35 + gNorm * 0.90 + uSkinDarkness * 0.30 + clamp(uSkinJerk, 0.0, 1.0) * 0.30, 0.0, 2.35);
  vec3 outerEmberCol = mix(palFireLow, palFireMid, 0.85);
  vec3 innerCoreCol = mix(palFireAmber, palFireHot, smoothstep(0.60, 0.98, hotCore));

  float filamentHdr = pow(clamp(hotCore, 0.0, 1.0), 2.0) * travelingCore;
  emissive = (outerEmberCol * fireBand * (0.08 + 0.26 * surgeActive) + fireAlbedo * fireBand * 0.075 + innerCoreCol * filamentHdr * (0.58 + 1.05 * surgeActive)) * max(0.35, surgeBoost) * pulseBeat * (1.0 - radomeMask) * (1.0 - shroudCollar) * (1.0 - nozzleMask);
  emissive += mix(palFireMid, palFireHot, 0.65) * totalWave * (0.55 + 1.85 * shockRing) * (1.0 - radomeMask) * (1.0 - nozzleMask);

  // 11. Calibrated Bespoke Coachwork Roughness
  paintRough = mix(0.38, 0.32, smoothstep(0.0, 0.18, dFlame));
  paintRough = mix(paintRough, 0.30, fireBand);
  paintRough = clamp(paintRough + groove * 0.10, 0.065, 0.90);
  paintMetal = 0.02;
  }

  // 8. Indian Air Force Markings: Forward Cheek Roundel + SB-143 + Wing Roundels + Fin Flashes
  float cheekZone = isSu30 > 0.5
    ? smoothstep(0.50, 0.70, abs(rn.x)) * smoothstep(0.28, 0.45, ax) * smoothstep(-10.85, -10.55, rp.z) * (1.0 - smoothstep(-8.65, -8.35, rp.z)) * smoothstep(-0.32, -0.18, rp.y) * (1.0 - smoothstep(0.24, 0.38, rp.y))
    : smoothstep(0.32, 0.56, abs(rn.x)) * smoothstep(0.14, 0.30, ax) * smoothstep(-6.50, -6.25, rp.z) * (1.0 - smoothstep(-4.40, -4.10, rp.z));
  vec4 fwdRnd = fpIafRoundel(rp.zy - rCheekPos, rCheekRad, aaCheekRnd);
  basePaint = mix(basePaint, fwdRnd.rgb, fwdRnd.a * cheekZone);
  float sbInside = step(0.0, uSB) * step(uSB, 1.0) * step(0.0, vSB) * step(vSB, 1.0);
  float sbCrispA = smoothstep(0.32, 0.64, sbSample.a);
  basePaint = mix(basePaint, sbSample.rgb * mix(0.16, 0.03, step(4.5, uSkinMode)), sbCrispA * cheekZone * sbInside);

  // Solid crimson ejection seat danger triangle & nose pitot sensor dot matching frame_1.5s.png on Myth livery
  if (uSkinMode > 4.5 && isSu30 > 0.5) {
    float triZone = smoothstep(0.45, 0.65, abs(rn.x)) * smoothstep(0.28, 0.45, ax)
      * smoothstep(-10.2, -9.8, rp.z) * (1.0 - smoothstep(-8.8, -8.4, rp.z));
    vec2 triP = vec2((rp.z + 9.26) / 0.105, (0.285 - rp.y) / 0.105);
    float inTri = smoothstep(-0.015, 0.015, triP.y) * (1.0 - smoothstep(0.0, 0.022, abs(triP.x) - max(0.0, (1.0 - triP.y) * 0.62)));
    basePaint = mix(basePaint, vec3(0.68, 0.09, 0.12), inTri * triZone);
    float pitotDot = exp(-dot(vec2(rp.z + 11.14, rp.y + 0.04), vec2(rp.z + 11.14, rp.y + 0.04)) / 0.0046) * smoothstep(0.45, 0.78, abs(rn.x));
    float pitotCollar = smoothstep(-11.62, -11.74, rp.z) * (1.0 - smoothstep(-11.86, -11.96, rp.z));
    basePaint = mix(basePaint, vec3(0.96, 0.36, 0.045), pitotDot * radomeMask);
    basePaint = mix(basePaint, vec3(0.68, 0.71, 0.76), pitotCollar * radomeMask * 0.88);
  }

  // Wing IAF Tricolor Roundels (TOP & BOTTOM outer wings, crisp opaque insignia on Myth)
  float wingRndMask = smoothstep(0.45, 0.72, abs(rn.y)) * (1.0 - finZone) * (1.0 - stabZone);
  float yBand = isSu30 > 0.5 ? smoothstep(-0.26, -0.10, rp.y) : 1.0;
  vec4 wRnd = fpIafRoundel(vec2(ax - wCenter.x, rp.z - wCenter.y), wRad, aaWingRnd);
  float wingRndPop = wRnd.a * wingRndMask * yBand;
  vec3 wRndCol = wRnd.rgb * mix(1.0, 1.0 - groove * 0.16, step(4.5, uSkinMode));
  basePaint = mix(basePaint, wRndCol, wingRndPop);

  // IAF Tricolor Fin Flash centered cleanly inside vertical fins on flame/plasma/nebula/aurora liveries (Myth showcases unobstructed guardian crest)
  vec4 flash = fpIafFinFlash(fUv, aaFin);
  float finFlashPop = flash.a * finZone * smoothstep(0.42, 0.56, abs(rn.x)) * (1.0 - step(4.5, uSkinMode));
  basePaint = mix(basePaint, flash.rgb, finFlashPop);

  // 9. Satin Neutral Titanium Gull-Grey / Gunship Grey Radome & Watchmaker AL-31FP Exhaust Nozzle Metallurgy!
  vec3 radBase = uSkinMode > 4.5 ? vec3(0.155, 0.165, 0.188) : vec3(0.425, 0.430, 0.440);
  vec3 radomeGrey = radBase * mix(1.0, 0.88, groove * 0.30);
  basePaint = mix(basePaint, radomeGrey, radomeMask);
  basePaint = mix(basePaint, vec3(0.025, 0.028, 0.032), radomeSeam * 0.85);
  float heatBlueZone = smoothstep(5.32, 5.48, rp.z) * (1.0 - smoothstep(5.54, 5.66, rp.z));
  vec3 collarMetal = mix(vec3(0.11, 0.12, 0.14), vec3(0.24, 0.20, 0.16), smoothstep(5.22, 5.52, rp.z));
  collarMetal = mix(collarMetal, vec3(0.16, 0.21, 0.34), heatBlueZone * 0.65);
  basePaint = mix(basePaint, collarMetal, shroudCollar);
  float petalRib = 0.5 + 0.5 * cos(nozAng * 20.0);
  float axialBrushed = 0.90 + 0.10 * sin(rp.z * 48.0 + fpHash2(vec2(floor(nozAng * 6.3), floor(rp.z * 12.0))) * 4.0);
  float outerLip = smoothstep(6.25, 6.65, rp.z);
  vec3 petalBronze = uSkinMode > 4.5 ? vec3(0.48, 0.39, 0.30) * axialBrushed : vec3(0.46, 0.34, 0.22) * axialBrushed;
  vec3 petalSoot = uSkinMode > 4.5 ? vec3(0.19, 0.18, 0.21) * axialBrushed : vec3(0.15, 0.16, 0.18) * axialBrushed;
  vec3 nozMetalCol = mix(petalSoot, petalBronze, smoothstep(0.35, 0.72, petalRib));
  nozMetalCol = mix(nozMetalCol, uSkinMode > 4.5 ? vec3(0.24, 0.25, 0.29) : vec3(0.42, 0.22, 0.12), outerLip * 0.35 * petalRib);
  if (uSkinMode > 4.5) {
    float nozU = mix(0.512, 0.988, fpMirror01(nozAng / 3.14159265));
    float nozV = mix(0.238, 0.012, clamp((mp.z - 5.45) / 1.42, 0.0, 1.0));
    vec3 realNoz = texture2D(uMythReliefTex, vec2(nozU, nozV)).rgb * axialBrushed;
    nozMetalCol = mix(nozMetalCol, realNoz, 0.86);
  }
  basePaint = mix(basePaint, nozMetalCol, nozzleMask);

  float mythScallop = 0.55 + 0.45 * pow(0.5 + 0.5 * cos(nozAng * 24.0 + sin(uSkinTime * 5.0) * 0.2), 1.8);
  vec3 throatGlowCol = uSkinMode > 4.5
    ? mix(vec3(0.48, 0.18, 1.00), vec3(0.96, 0.88, 1.00), smoothstep(0.62, 0.96, mythScallop) * (0.55 + 0.45 * uSkinAB))
    : vec3(0.95, 0.34, 0.08);
  float mythThroatMask = uSkinMode > 4.5
    ? smoothstep(0.56, 0.84, nozRadN) * mythScallop * (0.14 + 0.24 * uMythCharge + 0.52 * uSkinAB)
    : (0.08 + 0.56 * uSkinAB);
  emissive += throatGlowCol * nozzleMask * (1.0 - smoothstep(0.68, 0.95, nozRadN)) * mythThroatMask;

  paintRough = mix(paintRough, uSkinMode > 4.5 ? 0.58 : 0.50, radomeMask);
  paintRough = mix(paintRough, 0.24, shroudCollar);
  paintRough = mix(paintRough, mix(0.30, 0.18, petalRib), nozzleMask);

  paintMetal = mix(paintMetal, 0.04, radomeMask);
  paintMetal = mix(paintMetal, 0.90, max(shroudCollar, nozzleMask));

  float baseCc = uSkinMode > 4.5 ? mix(0.56, 0.16, blackMask) : mix(0.28, 0.94, blackMask);
  float ccMul = baseCc * mix(1.0, 0.04, radomeMask) * (1.0 - max(shroudCollar, nozzleMask) * 0.82);

  res.color = basePaint;
  res.roughness = paintRough;
  res.metalness = paintMetal;
  res.clearcoatMul = ccMul;
  res.emissive = emissive;
  return res;
}`,
        )
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
FpSkinEval fpSkin = fpEvalSkin(vRestPos, normalize(vRestNormal), diffuseColor.rgb);
if (uSkinMode > 0.5) {
  diffuseColor.rgb = mix(diffuseColor.rgb, fpSkin.color, fpSkin.skinWeight);
}`,
        )
        .replace(
          '#include <normal_fragment_maps>',
          `#include <normal_fragment_maps>
if (uSkinMode > 4.5) {
  normal = fpBumpNormal(-vViewPosition, normal, fpSkin.reliefH, 0.016);
}`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          `#include <roughnessmap_fragment>
if (uSkinMode > 0.5) {
  roughnessFactor = mix(roughnessFactor, fpSkin.roughness, fpSkin.skinWeight);
}`,
        )
        .replace(
          '#include <metalnessmap_fragment>',
          `#include <metalnessmap_fragment>
if (uSkinMode > 0.5) {
  metalnessFactor = mix(metalnessFactor, fpSkin.metalness, fpSkin.skinWeight);
}`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
if (uSkinMode > 0.5) {
  totalEmissiveRadiance = mix(totalEmissiveRadiance, fpSkin.emissive, fpSkin.skinWeight);
}`,
        )
        .replace(
          '#include <lights_physical_fragment>',
          `#include <lights_physical_fragment>
#ifdef USE_CLEARCOAT
  if (uSkinMode > 0.5) {
    material.clearcoat *= mix(1.0, fpSkin.clearcoatMul, fpSkin.skinWeight);
  }
#endif`,
        );
    };
    mat.customProgramCacheKey = () => `${prevKey ? `${prevKey.call(mat)}|` : ''}solaris-jet-skin-v40-${isRivetLayer ? 1 : 0}`;
    mat.needsUpdate = true;
    if (!this.hullSkinMats.includes(mat)) this.hullSkinMats.push(mat);
  }

  /** Attach exterior canopy tint shader (Clear / Smoked / Gold Iridium) without obscuring cockpit view. */
  private patchCanopyMaterial(mat: THREE.MeshPhysicalMaterial): void {
    if (mat.userData.solarisCanopyPatched) return;
    mat.userData.solarisCanopyPatched = true;
    const prev = mat.onBeforeCompile;
    const prevKey = mat.customProgramCacheKey;
    mat.onBeforeCompile = (shader, renderer) => {
      prev?.call(mat, shader, renderer);
      Object.assign(shader.uniforms, this.skinU);
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute vec3 aRestPos;
attribute vec3 aRestNormal;
varying vec3 vRestPos;
varying vec3 vRestNormal;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vRestPos = aRestPos;
vRestNormal = aRestNormal;`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uCanopyMode;
uniform float uSkinInside;
uniform float uAirframeType;
varying vec3 vRestPos;
varying vec3 vRestNormal;`,
        )
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
float fpDomeMask = (uAirframeType < 0.5)
  ? smoothstep(0.62, 0.78, vRestPos.y) * smoothstep(-9.52, -9.25, vRestPos.z) * (1.0 - smoothstep(-4.68, -4.42, vRestPos.z))
  : 1.0;
float fpExtTint = fpDomeMask * (1.0 - uSkinInside);
if (uCanopyMode > 1.5) {
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.90, 0.66, 0.16), fpExtTint);
  diffuseColor.a = mix(diffuseColor.a, 0.36, fpExtTint);
} else if (uCanopyMode > 0.5) {
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.02, 0.025, 0.035), fpExtTint);
  diffuseColor.a = mix(diffuseColor.a, 0.54, fpExtTint);
} else {
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.84, 0.90, 0.96), fpExtTint);
  diffuseColor.a = mix(diffuseColor.a, 0.14, fpExtTint);
}
if (uSkinInside > 0.5) {
  diffuseColor.a = min(diffuseColor.a, 0.07);
}`,
        )
        .replace(
          '#include <lights_physical_fragment>',
          `#include <lights_physical_fragment>
if (uCanopyMode > 1.5 && fpExtTint > 0.01) {
  material.specularColor = mix(material.specularColor, vec3(1.0, 0.78, 0.24), fpExtTint * 0.85);
}`,
        );
    };
    mat.customProgramCacheKey = () => `${prevKey ? `${prevKey.call(mat)}|` : ''}solaris-canopy-tint-v1`;
    mat.needsUpdate = true;
    if (!this.canopyMats.includes(mat)) this.canopyMats.push(mat);
  }

  /** True when the loaded model has its own cockpit interior. */
  public hasInterior = false;
  /** The canopy glass of the loaded model (for scratch glints), if found. */
  public canopyMesh: THREE.Mesh | null = null;
  /** The HUD combiner, if the loaded airframe has one. */
  public hud: { centre: THREE.Vector3; widthM: number } | null = null;
  /** GoPro mount position, jet frame. */
  public readonly goproMount = new THREE.Vector3(0.12, 1.1, -3.6);
  /** The pilot seen from outside and from the GoPro (helmet and shoulders). */
  public readonly crew = new THREE.Group();
  /** Length of the airframe flown, metres (sets the chase distance). */
  public length = JET_LENGTH_M;
  private plumeScale = 1;
  private nozzleFaces: THREE.Mesh[] = [];
  private plumes: THREE.Mesh[] = [];
  private plumeMat: THREE.ShaderMaterial;
  private nozzleGlowMat: THREE.MeshBasicMaterial;
  private strobes: THREE.Sprite[] = [];
  private navLights: THREE.Sprite[] = [];
  private disposables: Array<{ dispose(): void }> = [];
  private readonly tvcAnchors: [THREE.Group, THREE.Group] = [new THREE.Group(), new THREE.Group()];
  private readonly kestrelExtras = new THREE.Group();
  private readonly loadedExtras = new THREE.Group();
  private kestrelRig!: ArticulatedRig;
  private rig!: ArticulatedRig;
  private readonly rigQuat = new THREE.Quaternion();
  private readonly tmpVecA = new THREE.Vector3();
  private readonly tmpVecB = new THREE.Vector3();

  private createEmptyRig(): ArticulatedRig {
    return {
      canards: [null, null],
      flaps: [null, null],
      ailerons: [null, null],
      slats: [null, null],
      stabs: [null, null],
      rudders: [],
      wingFlex: [null, null],
      tvcPivots: [...this.tvcAnchors],
      irisPetals: [[], []],
      turbineRotors: [],
      mythVoidMeshes: [],
      linerMats: [],
      flameholderMats: [],
      flameholderGroups: [],
      mythIgniterMats: [],
      mythIgniterMeshes: [],
      turbineAngleRad: 0,
      airbrakes: [],
      gear: [],
      taxiLight: null,
      vaporMat: null,
      smooth: createJetSurfaceState(),
      smoothFlexRad: 0,
      smoothOleoM: 0,
    };
  }

  constructor() {
    this.root.add(this.body);
    // Nothing shows until the real airframe arrives (no stand-in jet for the first seconds)
    this.root.visible = false;
    const tex = panelTextures();
    // Note: sharedPanelTextures is reused across player + AI bot airframes, so never dispose it per instance.

    const hull = new THREE.MeshPhysicalMaterial({
      color: 0xb4bcc6,
      map: tex.color,
      roughness: 0.62,
      roughnessMap: tex.rough,
      metalness: 0.32,
      bumpMap: tex.bump,
      bumpScale: 0.6,
      clearcoat: 0.25,
      clearcoatRoughness: 0.5,
      envMapIntensity: 1.0,
    });
    const darkHull = hull.clone();
    darkHull.color.set(0x5a626c);
    const edge = new THREE.MeshPhysicalMaterial({ color: 0x2b3036, roughness: 0.45, metalness: 0.4, clearcoat: 0.4 });
    const titanium = new THREE.MeshStandardMaterial({
      color: 0x262b33, roughness: 0.44, metalness: 0.88, envMapIntensity: 0.85,
    });
    const intakeDark = new THREE.MeshStandardMaterial({ color: 0x050607, roughness: 0.9, metalness: 0 });
    // Thin, nearly clear glass with a faint gold film: reflections show only as Fresnel glints
    // (a mirror-bright canopy reflecting the low-resolution sky cube looked like boxes)
    const glass = new THREE.MeshPhysicalMaterial({
      color: 0x9c8f70, roughness: 0.02, metalness: 0, transparent: true, opacity: 0.2,
      iridescence: 0.25, iridescenceIOR: 1.5, iridescenceThicknessRange: [300, 500],
      envMapIntensity: 0.8, side: THREE.DoubleSide, depthWrite: false,
    });
    this.canopyGlass = glass;
    this.disposables.push(hull, darkHull, edge, titanium, intakeDark, glass);

    const add = (g: THREE.BufferGeometry, m: THREE.Material, cast = true): THREE.Mesh => {
      const mesh = new THREE.Mesh(g, m);
      mesh.castShadow = cast;
      mesh.receiveShadow = true;
      this.body.add(mesh);
      this.disposables.push(g);
      return mesh;
    };

    // Fuselage
    add(loft(FUSELAGE, 72), hull);

    this.kestrelRig = this.createEmptyRig();
    this.rig = this.kestrelRig;
    this.body.add(this.kestrelExtras);
    this.root.add(this.loadedExtras);

    // Wings: cranked arrow, a little anhedral, with articulated trailing-edge flaperons
    const wingR: Array<[number, number]> = [[1.0, -2.8], [2.6, 0.4], [5.45, 3.7], [5.45, 4.9], [3.0, 5.25], [1.0, 5.65]];
    const wingL = wingR.map(([x, z]) => [-x, z] as [number, number]).reverse();
    const wr = add(planform(wingR, 0.16, 0.05), hull);
    const wl = add(planform(wingL, 0.16, 0.05), hull);
    wr.position.y = -0.08;
    wl.position.y = -0.08;
    wr.rotation.z = -0.035;
    wl.rotation.z = 0.035;

    for (const side of [-1, 1] as const) {
      const flapPts: Array<[number, number]> =
        side > 0
          ? [[1.15, 0], [5.25, -0.58], [5.25, 0.05], [1.15, 0.52]]
          : [[-5.25, -0.58], [-1.15, 0], [-1.15, 0.52], [-5.25, 0.05]];
      const fpGeo = planform(flapPts, 0.09, 0.025);
      this.disposables.push(fpGeo);
      const mount = new THREE.Group();
      mount.position.set(0, -0.08, 5.45);
      mount.rotation.z = -side * 0.035;
      const piv = new THREE.Group();
      const fp = new THREE.Mesh(fpGeo, darkHull);
      fp.castShadow = fp.receiveShadow = true;
      piv.add(fp);
      mount.add(piv);
      this.body.add(mount);
      this.kestrelRig.ailerons[side < 0 ? 0 : 1] = {
        group: piv,
        axis: new THREE.Vector3(1, 0, -side * 0.14).normalize(),
        sign: 1,
      };
    }

    // Dark leading-edge strips (radar-absorbent treatment)
    const leR: Array<[number, number]> = [[1.0, -2.8], [2.6, 0.4], [5.45, 3.7], [5.45, 3.95], [2.55, 0.75], [1.0, -2.3]];
    const leL = leR.map(([x, z]) => [-x, z] as [number, number]).reverse();
    const ler = add(planform(leR, 0.18, 0.04), edge, false);
    const lel = add(planform(leL, 0.18, 0.04), edge, false);
    ler.position.y = -0.09;
    lel.position.y = -0.09;
    ler.rotation.z = -0.035;
    lel.rotation.z = 0.035;

    // All-moving differential stabilators
    for (const side of [-1, 1] as const) {
      const zSpindle = 6.55;
      const stPts: Array<[number, number]> =
        side > 0
          ? [[1.25, 5.3 - zSpindle], [3.35, 6.9 - zSpindle], [3.35, 7.75 - zSpindle], [1.25, 7.9 - zSpindle]]
          : [[-3.35, 6.9 - zSpindle], [-1.25, 5.3 - zSpindle], [-1.25, 7.9 - zSpindle], [-3.35, 7.75 - zSpindle]];
      const stGeo = planform(stPts, 0.1, 0.03);
      this.disposables.push(stGeo);
      const piv = new THREE.Group();
      piv.position.set(0, 0.02, zSpindle);
      const sm = new THREE.Mesh(stGeo, darkHull);
      sm.castShadow = sm.receiveShadow = true;
      piv.add(sm);
      this.body.add(piv);
      this.kestrelRig.stabs[side < 0 ? 0 : 1] = { group: piv, axis: new THREE.Vector3(1, 0, 0), sign: 1 };
    }

    // Twin canted fins with the tail art + articulated rudder trailing edges
    const finShape: Array<[number, number]> = [[3.2, 0], [5.9, 2.35], [6.65, 2.35], [6.88, 0]];
    const decal = tailDecal();
    this.disposables.push(decal);
    const decalMat = new THREE.MeshStandardMaterial({ map: decal, transparent: true, roughness: 0.6, metalness: 0.2, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 });
    this.disposables.push(decalMat);
    for (const side of [-1, 1] as const) {
      const f = add(fin(finShape, 0.12, 0.035), hull);
      f.position.set(side * 0.95, 0.42, 0);
      f.rotation.z = -side * 0.4;
      const plane = new THREE.PlaneGeometry(2.2, 1.1);
      this.disposables.push(plane);
      const d = new THREE.Mesh(plane, decalMat);
      d.position.set(side * 0.1, 1.2, 5.8);
      d.rotation.y = side > 0 ? Math.PI / 2 : -Math.PI / 2;
      f.add(d);

      const rudPts: Array<[number, number]> = [[0, 0.1], [-0.08, 2.25], [0.48, 2.25], [0.58, 0.1]];
      const rudGeo = fin(rudPts, 0.085, 0.02);
      this.disposables.push(rudGeo);
      const rpiv = new THREE.Group();
      rpiv.position.set(0, 0, 6.82);
      const rm = new THREE.Mesh(rudGeo, darkHull);
      rm.castShadow = rm.receiveShadow = true;
      rpiv.add(rm);
      f.add(rpiv);
      this.kestrelRig.rudders.push({ group: rpiv, axis: new THREE.Vector3(0, 1, 0.04).normalize(), sign: 1 });
    }

    // Intakes: chined boxes under the wing roots, with dark mouths
    for (const side of [-1, 1]) {
      const st: Station[] = [
        { z: -2.4, w: 0.36, top: 0.34, bot: 0.34, y: 0, n: 4 },
        { z: -1.0, w: 0.46, top: 0.42, bot: 0.42, y: 0, n: 4 },
        { z: 2.2, w: 0.44, top: 0.4, bot: 0.4, y: 0, n: 4 },
      ];
      const m = add(loft(st, 32), darkHull);
      m.position.set(side * 1.42, -0.32, 0);
      const mouthGeo = new THREE.PlaneGeometry(0.66, 0.6);
      this.disposables.push(mouthGeo);
      const mouth = new THREE.Mesh(mouthGeo, intakeDark);
      mouth.position.set(side * 1.42, -0.32, -2.38);
      mouth.rotation.y = Math.PI;
      this.body.add(mouth);
    }

    // Nozzles inside TVC pivots: titanium shroud, 14-petal iris, turbine face & vectored plume
    this.nozzleGlowMat = new THREE.MeshBasicMaterial({ color: 0xff7a2a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false });
    this.disposables.push(this.nozzleGlowMat);
    const plumeUniforms = {
      uThrottle: { value: 0.5 }, uBoost: { value: 0 }, uVacuum: { value: 1 }, uTime: { value: 0 }, uLength: { value: 9 },
      uSkinMode: this.skinU.uSkinMode,
    };
    const plumeMaterial = (core: number): THREE.ShaderMaterial =>
      new THREE.ShaderMaterial({
        uniforms: { ...plumeUniforms, uCore: { value: core } },
        vertexShader: PLUME_VERT,
        fragmentShader: PLUME_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: core > 0.5 ? THREE.DoubleSide : THREE.FrontSide,
      });
    this.plumeMat = plumeMaterial(0);
    const coreMat = plumeMaterial(1);
    this.disposables.push(this.plumeMat, coreMat);
    const shockDiscGeo = new THREE.CircleGeometry(0.26, 20);
    this.disposables.push(shockDiscGeo);
    const shockDiscMats: THREE.ShaderMaterial[] = [];
    for (let k = 0; k < 6; k++) {
      const m = new THREE.ShaderMaterial({
        uniforms: {
          uBoost: plumeUniforms.uBoost,
          uVacuum: plumeUniforms.uVacuum,
          uTime: plumeUniforms.uTime,
          uSkinMode: this.skinU.uSkinMode,
          uWeight: { value: Math.pow(1 - k / 6.6, 0.78) },
        },
        vertexShader: SHOCK_DISC_VERT,
        fragmentShader: SHOCK_DISC_FRAG,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });
      this.disposables.push(m);
      shockDiscMats.push(m);
    }

    this.nozzles.forEach((n, i) => {
      const anchor = this.tvcAnchors[i];
      anchor.position.set(n.x, n.y, n.z - 1.05);
      this.root.add(anchor);

      const prof = [
        new THREE.Vector2(0.5, 0), new THREE.Vector2(0.53, 0.35), new THREE.Vector2(0.5, 0.75),
        new THREE.Vector2(0.43, 1.05), new THREE.Vector2(0.4, 1.06), new THREE.Vector2(0.44, 0.7), new THREE.Vector2(0.45, 0.1),
      ];
      const lathe = new THREE.LatheGeometry(prof, 18);
      lathe.rotateX(Math.PI / 2);
      this.disposables.push(lathe);
      const nz = new THREE.Mesh(lathe, titanium);
      nz.castShadow = nz.receiveShadow = true;
      nz.name = `kestrel_nozzle_${i}`;
      anchor.add(nz);
      this.kestrelRig.irisPetals[i] = this.buildNozzleIris(anchor, 0.44, 0.55, 0.42, titanium, `kestrel_iris_${i}`);
      this.buildTurbineCore(this.kestrelRig, anchor, 0.40, 0.24, `kestrel_turbine_${i}`);

      const faceGeo = new THREE.CircleGeometry(0.42, 48);
      this.disposables.push(faceGeo);
      const face = new THREE.Mesh(faceGeo, this.nozzleGlowMat);
      // Seat combustion glow behind the recessed 18-blade LP turbine rotor (coreZ = 0.24)
      face.position.set(0, 0, 0.14);
      face.userData.noEnvelope = true;
      anchor.add(face);
      this.nozzleFaces.push(face);

      const g = new THREE.CylinderGeometry(0.36, 0.22, 9, 48, 48, true);
      g.rotateX(-Math.PI / 2); // along +Z
      g.translate(0, 0, 4.5);
      const gc = new THREE.CylinderGeometry(0.26, 0.05, 9, 36, 24, true);
      gc.rotateX(-Math.PI / 2);
      gc.translate(0, 0, 4.5);
      this.disposables.push(g, gc);
      const p = new THREE.Mesh(g, this.plumeMat);
      const c = new THREE.Mesh(gc, coreMat);
      c.scale.set(0.76, 0.76, 0.80);
      p.add(c);
      // 6 cross-axial Mach shock diamond discs along the core centerline
      for (let k = 0; k < 6; k++) {
        const disc = new THREE.Mesh(shockDiscGeo, shockDiscMats[k]);
        const sDisc = 1.0 - k * 0.11;
        disc.position.set(0, 0, (0.085 + k * 0.145) * 9 * 0.80);
        disc.scale.set(sDisc, sDisc, 1);
        disc.renderOrder = 7;
        disc.frustumCulled = false;
        p.add(disc);
      }
      p.position.set(0, 0, 1.05);
      p.renderOrder = 5;
      c.renderOrder = 6;
      p.frustumCulled = false;
      c.frustumCulled = false;
      p.userData.noEnvelope = true;
      anchor.add(p);
      this.plumes.push(p);
    });

    // Kestrel dorsal airbrake, retractable oleo landing gear, and over-wing condensation vapor
    this.buildAirbrakeUnits(this.kestrelRig, this.kestrelExtras, [
      { pos: new THREE.Vector3(0, 0.64, -2.0), size: new THREE.Vector3(0.82, 0.05, 1.65), axis: new THREE.Vector3(1, 0, 0), maxRad: -0.92, bayColor: 0x101318, flapColor: 0x626b76 },
    ]);
    this.buildGearRig(this.kestrelRig, this.kestrelExtras, {
      nose: new THREE.Vector3(0, -1.62, -4.4),
      mainL: new THREE.Vector3(-1.55, -1.62, 1.35),
      mainR: new THREE.Vector3(1.55, -1.62, 1.35),
      bayY: -0.52,
      noseBayY: -0.44,
      mainBayY: -0.50,
      mainMountX: 1.28,
      mainMountZ: 1.32,
      noseDual: true,
      mainDual: false,
    });
    // Kestrel twin front intake compressor fans
    this.buildIntakeFan(this.kestrelRig, this.kestrelExtras, new THREE.Vector3(-0.72, -0.08, -1.85), 0.24, 'kestrel_fan_0');
    this.buildIntakeFan(this.kestrelRig, this.kestrelExtras, new THREE.Vector3(0.72, -0.08, -1.85), 0.24, 'kestrel_fan_1');
    this.kestrelRig.vaporMat = this.buildWingVapor(this.kestrelExtras, [
      new THREE.Vector3(1.05, 0.08, -2.2),
      new THREE.Vector3(5.25, -0.1, 3.85),
      new THREE.Vector3(5.25, -0.1, 5.15),
      new THREE.Vector3(1.1, 0.08, 5.3),
    ]);

    // Canopy (gold-film glass) and the pilot
    const canopyGeo = new THREE.SphereGeometry(1, 48, 24, 0, Math.PI * 2, 0, Math.PI / 2);
    canopyGeo.scale(0.56, 0.5, 2.05);
    this.disposables.push(canopyGeo);
    const canopy = new THREE.Mesh(canopyGeo, glass);
    canopy.position.set(0, 0.62, -4.35);
    canopy.renderOrder = 4;
    this.body.add(canopy);
    const frameGeo = new THREE.TorusGeometry(0.53, 0.035, 8, 40, Math.PI);
    this.disposables.push(frameGeo);
    for (const z of [-3.0, -5.15]) {
      const fr = new THREE.Mesh(frameGeo, edge);
      fr.position.set(0, 0.63, z);
      fr.scale.set(z < -4 ? 0.82 : 1, 0.95, 1);
      this.body.add(fr);
    }
    const helmetGeo = new THREE.SphereGeometry(0.15, 24, 16);
    const visorGeo = new THREE.SphereGeometry(0.152, 24, 12, -Math.PI * 0.42, Math.PI * 0.84, Math.PI * 0.32, Math.PI * 0.3);
    const seatGeo = new THREE.BoxGeometry(0.42, 0.6, 0.12);
    this.disposables.push(helmetGeo, visorGeo, seatGeo);
    const helmetMat = new THREE.MeshPhysicalMaterial({ color: 0xe9ecef, roughness: 0.35, clearcoat: 0.8 });
    const visorMat = new THREE.MeshPhysicalMaterial({ color: 0x8a6a2a, roughness: 0.05, metalness: 1, iridescence: 1, iridescenceIOR: 2 });
    const seatMat = new THREE.MeshStandardMaterial({ color: 0x1a1d21, roughness: 0.8 });
    this.disposables.push(helmetMat, visorMat, seatMat);
    const helmet = new THREE.Mesh(helmetGeo, helmetMat);
    helmet.position.set(0, 0.98, -4.4);
    const visor = new THREE.Mesh(visorGeo, visorMat);
    visor.rotation.y = Math.PI;
    helmet.add(visor);
    const seat = new THREE.Mesh(seatGeo, seatMat);
    seat.position.set(0, 0.86, -4.1);
    this.pilot.add(helmet, seat);
    this.body.add(this.pilot);

    // Lights: red port, green starboard, white tail; white strobes on the fins
    const glow = glowTexture();
    this.disposables.push(glow);
    const light = (color: number, p: THREE.Vector3, size: number, list: THREE.Sprite[]): void => {
      const m = new THREE.SpriteMaterial({ map: glow, color, blending: THREE.AdditiveBlending, depthWrite: false, transparent: true });
      this.disposables.push(m);
      const s = new THREE.Sprite(m);
      s.position.copy(p);
      s.scale.setScalar(size);
      s.renderOrder = 6;
      this.root.add(s);
      list.push(s);
    };
    light(0xff2a1a, new THREE.Vector3(-5.5, -0.04, 4.45), 0.55, this.navLights);
    light(0x22ff66, new THREE.Vector3(5.5, -0.04, 4.45), 0.55, this.navLights);
    light(0xffffff, new THREE.Vector3(0, 0.1, 7.7), 0.4, this.navLights);
    light(0xffffff, new THREE.Vector3(-1.9, 2.55, 7.0), 1.4, this.strobes);
    light(0xffffff, new THREE.Vector3(1.9, 2.55, 7.0), 1.4, this.strobes);
    // Formation strips: pale electroluminescent panels
    const stripGeo = new THREE.PlaneGeometry(0.06, 0.9);
    this.disposables.push(stripGeo);
    const stripMat = new THREE.MeshBasicMaterial({ color: 0x9dffc8, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    this.disposables.push(stripMat);
    for (const side of [-1, 1]) {
      const s = new THREE.Mesh(stripGeo, stripMat);
      s.position.set(side * 1.0, 0.62, -1.6);
      s.rotation.set(-Math.PI / 2, 0, side * 0.5);
      s.userData.noEnvelope = true;
      this.body.add(s);
    }

    this.root.traverse((o) => {
      o.frustumCulled = false;
    });
    // Initialize procedural Kestrel hull & canopy with shared rest-pose skin & canopy shaders
    this.stampRestPose(this.body);
    for (const mat of [hull, darkHull]) {
      const pm = this.upgradeToPhysical(mat);
      this.patchHullSkinMaterial(pm);
    }
    const glassPm = this.upgradeToPhysical(glass);
    this.patchCanopyMaterial(glassPm);
    this.setupSkinFX();
    this.skinU.uAirframeType.value = 2;
    this.repositionSkinFX();
    this.setSkin(this.skinId);
    this.setCanopyTint(this.canopyTint);
    this.rebuildSolidEnvelope();
  }

  /** Clear any previously loaded GLB airframe and free its WebGL buffers/materials/textures. */
  public clearLoadedAirframe(): void {
    if (this.nocturneB2) {
      this.nocturneB2.dispose();
      this.nocturneB2 = null;
    }
    if (this.airframe) {
      this.airframe.removeFromParent();
      this.airframe = null;
    }
    if (this.bubble) {
      this.bubble.removeFromParent();
      this.bubble = null;
    }
    if (this.canopyFrame) {
      this.canopyFrame.removeFromParent();
      this.canopyFrame = null;
    }
    this.loadedExtras.clear();
    // Prune carved GLB nozzles / iris petals / turbine cores from tvcAnchors so airframe hot-swaps never leave stale geometry
    for (let i = 0; i < this.tvcAnchors.length; i++) {
      const anchor = this.tvcAnchors[i];
      const keep = new Set<THREE.Object3D>();
      if (this.plumes[i]) keep.add(this.plumes[i]);
      if (this.nozzleFaces[i]) keep.add(this.nozzleFaces[i]);
      for (const ch of [...anchor.children]) {
        if (keep.has(ch) || ch.name.startsWith('kestrel_')) continue;
        anchor.remove(ch);
      }
    }
    this.crew.clear();
    this.crewHead = null;
    this.insideMeshes = [];
    this.canopyMesh = null;
    this.insideOn = false;
    this.skinU.uSkinInside.value = 0;
    this.clipU.uClipOn.value = 0;
    const loadedSet = new Set<THREE.Material>();
    for (const d of this.airframeDisposables) {
      if ((d as THREE.Material).isMaterial) loadedSet.add(d as THREE.Material);
      d.dispose();
    }
    this.airframeDisposables = [];
    this.hullSkinMats = this.hullSkinMats.filter((m) => !loadedSet.has(m));
    this.canopyMats = this.canopyMats.filter((m) => !loadedSet.has(m));
  }

  /**
   * Fly a loaded airframe instead of the procedural one: a glTF model in metres (meshopt
   * compression supported), turned so its nose points down -Z. The exhaust, nozzle glow, lights
   * and the pilot's eye move to the model's own positions (`anchors`, in the turned frame).
   */
  public async loadAirframe(url: string, anchors: AirframeAnchors, forceReplace = false): Promise<void> {
    if (this.airframe && !forceReplace) return;
    const token = ++this.loadToken;
    // Wait for Meshopt WASM decoder readiness before parsing compressed GLB buffers
    if (MeshoptDecoder && 'ready' in MeshoptDecoder && MeshoptDecoder.ready) {
      await MeshoptDecoder.ready;
    }
    const loader = new GLTFLoader();
    loader.setCrossOrigin('anonymous');
    loader.setDRACOLoader(getSharedDracoLoader());
    loader.setMeshoptDecoder(MeshoptDecoder);
    let gltf: Awaited<ReturnType<GLTFLoader['loadAsync']>>;
    if (typeof fetch === 'function') {
      // High-priority cached fetch prevents 150+ concurrent Google 3D Tile requests from starving
      // the jet GLB and lets AI traffic bots instantiate real Su-30/Gripen airframes with zero extra downloads.
      const buf = await fetchCachedGlbBuffer(url);
      const basePath = url.slice(0, url.lastIndexOf('/') + 1);
      gltf = await loader.parseAsync(buf, basePath);
    } else {
      gltf = await loader.loadAsync(url);
    }
    if (token !== this.loadToken) return;
    if (this.airframe) this.clearLoadedAirframe();

    const model = gltf.scene;
    if (anchors.noseAlongPositiveZ) model.rotation.y = Math.PI;
    if (anchors.noseAlongPositiveX) model.rotation.y = Math.PI / 2;
    if (anchors.modelScale) model.scale.setScalar(anchors.modelScale);
    const airframeId = anchors.airframeId ?? (anchors.nozzles.length === 1 ? 'gripen' : 'su30');
    const isB2 = airframeId === 'b2';
    const hidden = anchors.hideMaterials ?? [];
    const hullPrefixes = isB2 ? [] : airframeId === 'gripen' ? ['saab_jas39a_aircraft_normal_detail'] : ['0c5b', '1718', 'a04b'];
    const upgradedMats = new Map<THREE.Material, THREE.MeshPhysicalMaterial>();

    // Group all insideClip boxes per material so multi-box clipping never drops subsequent boxes
    const clipsByMat = new Map<string, Array<{ min: [number, number, number]; max: [number, number, number] }>>();
    for (const clip of anchors.insideClip ?? []) {
      let arr = clipsByMat.get(clip.material);
      if (!arr) {
        arr = [];
        clipsByMat.set(clip.material, arr);
      }
      arr.push({ min: clip.min, max: clip.max });
    }
    model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;

      // Upgrade hull & canopy materials cleanly to MeshPhysicalMaterial BEFORE insideClip & carving
      const rawMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const nextMats = rawMats.map((orig) => {
        const nm = orig?.name ?? '';
        const isHull = hullPrefixes.some((p) => nm.startsWith(p));
        const isCanopy = !isB2 && nm.startsWith(anchors.canopyMaterial);
        if (!isHull && !isCanopy) return orig;
        let up = upgradedMats.get(orig);
        if (!up) {
          up = this.upgradeToPhysical(orig);
          upgradedMats.set(orig, up);
          if (up !== orig) orig.dispose();
        }
        return up;
      });
      mesh.material = Array.isArray(mesh.material) ? nextMats : nextMats[0];
      // Disable ortho self-shadow moire & noisy GTAO across sculpted GLB airframe / intake splitters while casting crisp floor shadows
      mesh.receiveShadow = false;
      mesh.userData.noAO = true;

      const mats = nextMats;
      if (hidden.some((h) => mats[0]?.name?.startsWith(h))) mesh.visible = false;
      if (anchors.hideMeshes?.includes(mesh.name)) mesh.visible = false;
      if (anchors.insideHideMeshes?.includes(mesh.name)) this.insideMeshes.push(mesh);

      for (const m of mats) {
        const sm = m as THREE.MeshStandardMaterial;
        if (sm.transparent) sm.depthWrite = false;
        // Sketchfab exports fake reflections with emissive maps (mirrors glowing white, glass
        // glowing grey); here real light and the environment cube do that job
        if (sm.emissive) {
          if (sm.transparent) sm.emissive.setScalar(0);
          else if (sm.metalness >= 0.95 && sm.emissiveMap && sm.emissive.r > 0.9) {
            // Mirrors and chrome: no painted-on glow, a cleaner surface reflecting the real surroundings
            sm.emissiveIntensity = 0;
            sm.roughness = Math.min(sm.roughness, 0.25);
          }
        }
        if ('envMapIntensity' in sm) sm.envMapIntensity = 1;
        const tw = anchors.materialTweaks?.[sm.name];
        if (tw) {
          if (tw.color !== undefined) sm.color?.setHex(tw.color);
          if (tw.roughness !== undefined) sm.roughness = tw.roughness;
          if (tw.metalness !== undefined) sm.metalness = tw.metalness;
          if (tw.opacity !== undefined) sm.opacity = tw.opacity;
          if (tw.envMapIntensity !== undefined && 'envMapIntensity' in sm) sm.envMapIntensity = tw.envMapIntensity;
          if (tw.emissive !== undefined) {
            sm.emissive?.setHex(tw.emissive);
            sm.emissiveIntensity = 1;
          }
          // Refresh stock baseline snapshot after materialTweaks
          if (sm.userData.stockProps) {
            sm.userData.stockProps.color.copy(sm.color);
            sm.userData.stockProps.roughness = sm.roughness;
            sm.userData.stockProps.metalness = sm.metalness;
            sm.userData.stockProps.opacity = sm.opacity;
            sm.userData.stockProps.envMapIntensity = sm.envMapIntensity;
          }
        }

        const boxes = clipsByMat.get(sm.name);
        if (boxes && !sm.userData.canopyClip) {
          sm.userData.canopyClip = true;
          this.addInsideClip(sm, boxes);
        }
        if (hullPrefixes.some((p) => sm.name.startsWith(p))) {
          // Strip Sketchfab duplicate emissive/AO map bindings (`emissiveMap === map`, `aoMap === roughnessMap`)
          // so combined GLB + Skin + Micro-PBR + CSM shaders stay strictly <= 14/16 texture units on ANGLE D3D11!
          if (
            sm.emissiveMap &&
            (sm.emissiveMap === sm.map ||
              (sm.emissiveMap.source && sm.map?.source && sm.emissiveMap.source === sm.map.source))
          ) {
            sm.emissiveMap = null;
            sm.emissive?.setScalar(0);
          }
          if (
            sm.aoMap &&
            (sm.aoMap === sm.roughnessMap ||
              (sm.aoMap.source && sm.roughnessMap?.source && sm.aoMap.source === sm.roughnessMap.source))
          ) {
            sm.aoMap = null;
          }
          this.patchHullSkinMaterial(sm as THREE.MeshPhysicalMaterial, sm.name.startsWith('a04b'));
        }
        if (!isB2 && sm.name.startsWith(anchors.canopyMaterial)) {
          this.patchCanopyMaterial(sm as THREE.MeshPhysicalMaterial);
        }

        this.airframeDisposables.push(sm);
        for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap'] as const) {
          const t = sm[key] as THREE.Texture | null | undefined;
          if (t) {
            t.anisotropy = 16;
            this.airframeDisposables.push(t);
          }
        }
      }
      if (mats[0]?.name?.startsWith(anchors.canopyMaterial)) this.canopyMesh = mesh;
      this.airframeDisposables.push(mesh.geometry);
    });
    this.root.add(model);
    this.airframe = model;
    if (anchors.pruneOutlierBounds) {
      this.pruneOutlierTriangles(model, anchors.pruneOutlierBounds);
    }
    // Stamp jet-local rest-pose coords BEFORE carveAirframeParts splits & shifts pivots
    this.stampRestPose(model);
    if (anchors.canopyProfile) {
      this.bubble = this.buildBubble(anchors.canopyProfile);
      this.root.add(this.bubble);
      this.canopyFrame = this.buildCanopyFrame(anchors.canopyProfile);
      this.root.add(this.canopyFrame);
    }
    this.body.visible = false;
    this.root.visible = true;
    this.airframeId = airframeId;
    this.skinU.uAirframeType.value = airframeId === 'gripen' ? 1 : airframeId === 'kestrel' ? 2 : airframeId === 'b2' ? 3 : 0;
    this.hasInterior = anchors.hasInterior;
    this.length = anchors.lengthM;
    this.plumeScale = anchors.nozzleRadiusM / 0.36;

    this.eye.copy(anchors.eye);
    anchors.nozzles.forEach((n, i) => this.nozzles[i]?.copy(n));
    const single = anchors.nozzles.length === 1;
    if (single) this.nozzles[1]?.copy(anchors.nozzles[0]);
    anchors.wingtips.forEach((w, i) => this.wingtips[i]?.copy(w));
    if (anchors.strakeVortex) {
      this.strakes[0].copy(anchors.strakeVortex[0]);
      this.strakes[1].copy(anchors.strakeVortex[1]);
    }
    if (anchors.wheelAnchors) {
      this.wheels[0].copy(anchors.wheelAnchors.nose);
      this.wheels[1].copy(anchors.wheelAnchors.mainL);
      this.wheels[2].copy(anchors.wheelAnchors.mainR);
    }

    // Port red, starboard green, tail white; strobes on the fin tips
    this.navLights[0]?.position.copy(this.wingtips[0]).add(new THREE.Vector3(-0.05, 0, 0));
    this.navLights[1]?.position.copy(this.wingtips[1]).add(new THREE.Vector3(0.05, 0, 0));
    this.navLights[2]?.position.copy(anchors.tailLight);
    anchors.finTips.forEach((p, i) => this.strobes[i]?.position.copy(p));
    this.goproMount.copy(anchors.goproMount);
    this.hud = anchors.noHudGlass || anchors.hudWidthM <= 0
      ? null
      : { centre: anchors.hudCentre.clone(), widthM: anchors.hudWidthM };
    if (isB2) {
      this.nocturneB2 = new NocturneB2Controller(model, gltf.animations ?? []);
    } else {
      this.buildCrew();
    }
    this.setupLoadedRig(model, anchors);
    this.repositionSkinFX();
    this.setSkin(this.skinId);
    this.setCanopyTint(this.canopyTint);
    this.rebuildSolidEnvelope(anchors);
  }

  /**
   * Walk only solid hull meshes once on airframe load/fallback so chase framing tracks real geometry
   * (nose, wingtips/rails, stabilators, vertical fins, ventral fins, underwing pylons, nozzles, stinger)
   * with zero per-frame mesh traversal or heap allocations, strictly excluding plumes, vapor, particles,
   * light sprites, decorative FX, and retracted gear (gear anchors are supplied separately when `gearDown`).
   */
  private rebuildSolidEnvelope(anchors?: AirframeAnchors): void {
    if (this.airframeId === 'b2') {
      // Exact measured solid B-2 Spirit flying-wing envelope (excludes deployed 10-wheel bogies & cabin interior)
      this.cachedEnvelope = defaultAirframeEnvelope('b2', this.length);
      return;
    }
    this.root.updateMatrixWorld(true);
    const invRoot = this.skinTmpM.copy(this.root.matrixWorld).invert();
    const box = new THREE.Box3();
    const tmpM = new THREE.Matrix4();
    const tmpV = new THREE.Vector3();

    const lenHint = Math.max(8, this.length);
    const aftZThreshold = lenHint * 0.18;
    const stabZThreshold = lenHint * 0.25;
    const underwingXThreshold = this.airframeId === 'gripen' ? 1.2 : 1.85;

    let hasVerts = false;
    let nosePt: [number, number, number] = [0, 0, Infinity];
    let aftPt: [number, number, number] = [0, 0, -Infinity];
    let wingLeftPt: [number, number, number] = [Infinity, 0, 0];
    let wingRightPt: [number, number, number] = [-Infinity, 0, 0];
    let finLeftTopPt: [number, number, number] = [0, -Infinity, 0];
    let finRightTopPt: [number, number, number] = [0, -Infinity, 0];
    let bellyLowPt: [number, number, number] = [0, Infinity, 0];
    let aftLowLeftPt: [number, number, number] = [0, Infinity, 0];
    let aftLowRightPt: [number, number, number] = [0, Infinity, 0];
    let underwingLeftPt: [number, number, number] = [0, Infinity, 0];
    let underwingRightPt: [number, number, number] = [0, Infinity, 0];
    let stabLeftPt: [number, number, number] = [Infinity, 0, 0];
    let stabRightPt: [number, number, number] = [-Infinity, 0, 0];

    const isSolidHullMaterial = (mat: THREE.Material | undefined): boolean => {
      if (!mat) return false;
      if ((mat as THREE.ShaderMaterial).isShaderMaterial) return false;
      if (mat.blending === THREE.AdditiveBlending) return false;
      if (mat.transparent && (mat.opacity < 0.85 || mat.depthWrite === false)) return false;
      return true;
    };

    const walk = (node: THREE.Object3D): void => {
      if (!node.visible || node.userData?.noEnvelope) return;
      if (
        node === this.holoAuraGroup ||
        node === this.emberPoints ||
        node === this.mythArcsMesh ||
        node === this.mythShockwaveGroup ||
        node === this.mythStormLight ||
        node === this.bubble ||
        node === this.canopyFrame ||
        node === this.crew
      ) {
        return;
      }
      if ((node as THREE.Sprite).isSprite || (node as THREE.Points).isPoints || (node as THREE.Line).isLine) {
        return;
      }
      for (let i = 0; i < this.plumes.length; i++) {
        if (node === this.plumes[i] || node === this.nozzleFaces[i]) return;
      }
      for (let i = 0; i < this.navLights.length; i++) {
        if (node === this.navLights[i]) return;
      }
      for (let i = 0; i < this.strobes.length; i++) {
        if (node === this.strobes[i]) return;
      }

      if ((node as THREE.Mesh).isMesh) {
        const mesh = node as THREE.Mesh;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const hasSolidMat = mats.some((m) => isSolidHullMaterial(m));
        const posAttr = hasSolidMat ? mesh.geometry?.getAttribute('position') : undefined;
        if (posAttr && posAttr.count > 0) {
          tmpM.multiplyMatrices(invRoot, mesh.matrixWorld);
          // Stride keeps one-time load scan sub-millisecond even on high-poly GLBs while preserving exact extrema
          const count = posAttr.count;
          const stride = count > 24000 ? Math.max(1, Math.floor(count / 12000)) : 1;
          for (let vi = 0; vi < count; vi += stride) {
            tmpV.fromBufferAttribute(posAttr, vi).applyMatrix4(tmpM);
            const x = tmpV.x;
            const y = tmpV.y;
            const z = tmpV.z;
            if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
            // Guard against stray unpruned export outliers far beyond plausible airframe extents (supports 52.4 m B-2 span)
            const maxSpanGuard = Math.max(lenHint * 1.6, 32);
            if (Math.abs(x) > maxSpanGuard || Math.abs(y) > lenHint * 0.8 || Math.abs(z) > lenHint * 1.2) continue;

            box.expandByPoint(tmpV);
            hasVerts = true;

            if (z < nosePt[2]) nosePt = [x, y, z];
            if (z > aftPt[2]) aftPt = [x, y, z];
            if (x < wingLeftPt[0]) wingLeftPt = [x, y, z];
            if (x > wingRightPt[0]) wingRightPt = [x, y, z];
            if (x <= 0.15 && y > finLeftTopPt[1]) finLeftTopPt = [x, y, z];
            if (x >= -0.15 && y > finRightTopPt[1]) finRightTopPt = [x, y, z];
            if (y < bellyLowPt[1]) bellyLowPt = [x, y, z];
            if (z > aftZThreshold) {
              if (x <= 0 && y < aftLowLeftPt[1]) aftLowLeftPt = [x, y, z];
              if (x >= 0 && y < aftLowRightPt[1]) aftLowRightPt = [x, y, z];
            }
            if (x < -underwingXThreshold && y < underwingLeftPt[1]) underwingLeftPt = [x, y, z];
            if (x > underwingXThreshold && y < underwingRightPt[1]) underwingRightPt = [x, y, z];
            if (z > stabZThreshold) {
              if (x < stabLeftPt[0]) stabLeftPt = [x, y, z];
              if (x > stabRightPt[0]) stabRightPt = [x, y, z];
            }
          }
        }
      }

      for (let i = 0; i < node.children.length; i++) {
        walk(node.children[i]);
      }
    };

    if (this.airframe) {
      walk(this.airframe);
      walk(this.loadedExtras);
    } else {
      walk(this.body);
    }
    const activeNozzleCount = anchors ? anchors.nozzles.length : this.nozzles.length;
    for (let i = 0; i < activeNozzleCount; i++) {
      if (this.tvcAnchors[i]) walk(this.tvcAnchors[i]);
    }

    if (!hasVerts || box.isEmpty()) {
      this.cachedEnvelope = defaultAirframeEnvelope(this.airframeId, this.length);
      return;
    }

    const finTips: Array<readonly [number, number, number]> = anchors
      ? anchors.finTips.map((f) => [f.x, f.y, f.z] as const)
      : [[-1.1, 2.2, 6.4], [1.1, 2.2, 6.4]];
    const nozzles: Array<readonly [number, number, number]> = anchors
      ? anchors.nozzles.map((n) => [n.x, n.y, n.z] as const)
      : [[this.nozzles[0].x, this.nozzles[0].y, this.nozzles[0].z], [this.nozzles[1].x, this.nozzles[1].y, this.nozzles[1].z]];
    const tailPt: readonly [number, number, number] = anchors
      ? [anchors.tailLight.x, anchors.tailLight.y, anchors.tailLight.z]
      : [0, 0.25, 8.5];
    const wingL: readonly [number, number, number] = [this.wingtips[0].x, this.wingtips[0].y, this.wingtips[0].z];
    const wingR: readonly [number, number, number] = [this.wingtips[1].x, this.wingtips[1].y, this.wingtips[1].z];

    const extraHullPoints: Array<readonly [number, number, number]> = [];
    const pushIfValid = (pt: [number, number, number]): void => {
      if (Number.isFinite(pt[0]) && Number.isFinite(pt[1]) && Number.isFinite(pt[2])) {
        extraHullPoints.push(pt);
      }
    };
    pushIfValid(nosePt);
    pushIfValid(aftPt);
    pushIfValid(wingLeftPt);
    pushIfValid(wingRightPt);
    pushIfValid(finLeftTopPt);
    pushIfValid(finRightTopPt);
    pushIfValid(bellyLowPt);
    pushIfValid(aftLowLeftPt);
    pushIfValid(aftLowRightPt);
    pushIfValid(underwingLeftPt);
    pushIfValid(underwingRightPt);
    pushIfValid(stabLeftPt);
    pushIfValid(stabRightPt);

    // Deployed gear envelope: tire contact bottoms + outer main-tire/strut shoulders
    const gearPts: Array<readonly [number, number, number]> = [];
    for (let i = 0; i < this.wheels.length; i++) {
      const w = this.wheels[i];
      gearPts.push([w.x, w.y, w.z]);
      if (Math.abs(w.x) > 0.25) {
        const s = Math.sign(w.x);
        gearPts.push([w.x + s * 0.16, w.y + 0.35, w.z]);
      }
    }

    this.cachedEnvelope = buildAirframeEnvelope({
      airframeId: this.airframeId,
      lengthM: this.length,
      boxMin: [box.min.x, box.min.y, box.min.z],
      boxMax: [box.max.x, box.max.y, box.max.z],
      wingtips: [wingL, wingR],
      finTips,
      nozzles,
      tailLight: tailPt,
      wheelAnchors: gearPts,
      extraHullPoints,
    });
  }

  /**
   * The pilot in the front seat, built to read as a person in a GoPro shot: a flight helmet (a
   * shell longer than it is wide, the visor housing on top, a gold-tinted visor down), an oxygen
   * mask with its hose running to the chest, a sage flight suit, survival-vest harness straps over
   * the shoulders, and the arms reaching down to the stick and throttle. Jet frame: nose -Z.
   */
  private buildCrew(): void {
    this.crew.clear();
    const mat = <T extends THREE.Material>(m: T): T => {
      this.disposables.push(m);
      return m;
    };
    const geo = <T extends THREE.BufferGeometry>(g: T): T => {
      this.disposables.push(g);
      return g;
    };
    const suit = mat(new THREE.MeshStandardMaterial({ color: 0x5b6150, roughness: 0.92 }));
    const vest = mat(new THREE.MeshStandardMaterial({ color: 0x3d4234, roughness: 0.85 }));
    const strap = mat(new THREE.MeshStandardMaterial({ color: 0x23251f, roughness: 0.7 }));
    const glove = mat(new THREE.MeshStandardMaterial({ color: 0x2a2622, roughness: 0.8 }));
    // Matte grey-green shell, scuffed rather than glossy
    // A worn shell: mottled paint, scuffs and small scratches (a canvas texture, no file)
    const wear = (() => {
      const c = document.createElement('canvas');
      c.width = c.height = 512;
      const x = c.getContext('2d') as CanvasRenderingContext2D;
      x.fillStyle = '#7a7e72';
      x.fillRect(0, 0, 512, 512);
      let seed = 7;
      const rnd = (): number => {
        seed = (seed * 16807) % 2147483647;
        return seed / 2147483647;
      };
      for (let i = 0; i < 900; i++) {
        const v = 100 + Math.floor(rnd() * 40);
        x.fillStyle = `rgba(${v},${v + 4},${v - 6},0.08)`;
        x.beginPath();
        x.arc(rnd() * 512, rnd() * 512, 4 + rnd() * 26, 0, Math.PI * 2);
        x.fill();
      }
      x.lineCap = 'round';
      for (let i = 0; i < 140; i++) {
        const px = rnd() * 512;
        const py = rnd() * 512;
        const a = rnd() * Math.PI;
        const l = 4 + rnd() * 30;
        x.strokeStyle = rnd() < 0.5 ? 'rgba(190,192,182,0.35)' : 'rgba(40,42,36,0.3)';
        x.lineWidth = 0.6 + rnd() * 1.2;
        x.beginPath();
        x.moveTo(px, py);
        x.lineTo(px + Math.cos(a) * l, py + Math.sin(a) * l);
        x.stroke();
      }
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = 16;
      this.disposables.push(t);
      return t;
    })();
    const shell = mat(new THREE.MeshPhysicalMaterial({ color: 0xffffff, map: wear, roughness: 0.66, clearcoat: 0.1, clearcoatRoughness: 0.55 }));
    const housing = mat(new THREE.MeshStandardMaterial({ color: 0x5c6056, roughness: 0.55 }));
    const visor = mat(new THREE.MeshPhysicalMaterial({ color: 0x2b1e05, roughness: 0.04, metalness: 0.95, iridescence: 0.7, iridescenceIOR: 1.9, envMapIntensity: 1.4 }));
    const rubber = mat(new THREE.MeshStandardMaterial({ color: 0x2c2f31, roughness: 0.75 }));
    const metal = mat(new THREE.MeshStandardMaterial({ color: 0x9a9ea2, roughness: 0.35, metalness: 0.8 }));

    const head = new THREE.Group();
    this.crewHead = head;
    head.position.copy(this.eye).add(new THREE.Vector3(0, 0.06, 0.06));
    // Shell: taller and longer than wide, flattened a little at the sides
    const shellMesh = new THREE.Mesh(geo(new THREE.SphereGeometry(0.15, 40, 28)), shell);
    shellMesh.scale.set(0.9, 1.0, 1.1);
    // Visor housing: a raised cover over the brow
    const housingMesh = new THREE.Mesh(geo(new THREE.SphereGeometry(0.157, 40, 14, Math.PI * 1.18, Math.PI * 0.64, Math.PI * 0.12, Math.PI * 0.26)), housing);
    housingMesh.scale.copy(shellMesh.scale);
    // Visor down: a gold-tinted mirror over the eyes
    const visorMesh = new THREE.Mesh(geo(new THREE.SphereGeometry(0.16, 40, 14, Math.PI * 1.15, Math.PI * 0.7, Math.PI * 0.36, Math.PI * 0.2)), visor);
    visorMesh.scale.copy(shellMesh.scale);
    // Ear cups and the visor's side pivots
    const cupGeo = geo(new THREE.CylinderGeometry(0.045, 0.045, 0.03, 20));
    const pivotGeo = geo(new THREE.CylinderGeometry(0.014, 0.014, 0.012, 12));
    for (const s of [-1, 1]) {
      const cup = new THREE.Mesh(cupGeo, housing);
      cup.rotation.z = Math.PI / 2;
      cup.position.set(s * 0.13, -0.03, 0.01);
      const pivot = new THREE.Mesh(pivotGeo, metal);
      pivot.rotation.z = Math.PI / 2;
      pivot.position.set(s * 0.142, 0.02, -0.04);
      head.add(cup, pivot);
    }
    // Oxygen mask: a rubber cup over nose and mouth with the bayonet clips
    const mask = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.03, 0.058, 0.1, 22)), rubber);
    mask.rotation.x = Math.PI / 2 + 0.35;
    mask.position.set(0, -0.085, -0.145);
    const valve = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.022, 0.022, 0.02, 16)), metal);
    valve.rotation.x = Math.PI / 2 + 0.35;
    valve.position.set(0, -0.1, -0.195);
    // The details that make it read as a flight helmet from behind: the rubber edge roll, a strip of
    // reflective tape over the crown, and the chin-strap buckles
    const rim = new THREE.Mesh(geo(new THREE.TorusGeometry(0.142, 0.011, 8, 48)), rubber);
    rim.rotation.x = Math.PI / 2;
    rim.position.y = -0.07;
    rim.scale.set(0.92, 1.12, 1);
    const tape = new THREE.Mesh(geo(new THREE.TorusGeometry(0.151, 0.007, 6, 40, Math.PI * 0.62)), mat(new THREE.MeshStandardMaterial({ color: 0xcfcabb, roughness: 0.35, metalness: 0.2 })));
    tape.rotation.set(0, Math.PI / 2, Math.PI * 0.42);
    tape.scale.set(1.1, 1.0, 0.9);
    const buckleGeo = geo(new THREE.BoxGeometry(0.012, 0.03, 0.02));
    for (const sx of [-1, 1]) {
      const b = new THREE.Mesh(buckleGeo, metal);
      b.position.set(sx * 0.115, -0.11, -0.04);
      head.add(b);
    }
    head.add(shellMesh, housingMesh, visorMesh, mask, valve, rim, tape);

    // Hose: from the mask down to the connector on the left of the chest
    const hp = (x: number, y: number, z: number): THREE.Vector3 => head.position.clone().add(new THREE.Vector3(x, y, z));
    const hose = new THREE.Mesh(
      geo(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([hp(0, -0.13, -0.17), hp(-0.03, -0.24, -0.15), hp(-0.1, -0.34, -0.07), hp(-0.13, -0.44, 0.0)]), 28, 0.016, 10)),
      rubber
    );

    // Neck, torso, survival vest, harness
    const torsoAt = this.eye.clone().add(new THREE.Vector3(0, -0.42, 0.14));
    const neck = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.055, 0.065, 0.12, 16)), suit);
    neck.position.copy(this.eye).add(new THREE.Vector3(0, -0.13, 0.08));
    const torso = new THREE.Mesh(geo(new THREE.CapsuleGeometry(0.16, 0.26, 8, 20)), suit);
    torso.scale.set(1.3, 1, 0.72);
    torso.position.copy(torsoAt);
    const vestMesh = new THREE.Mesh(geo(new THREE.CapsuleGeometry(0.165, 0.18, 8, 20)), vest);
    vestMesh.scale.set(1.3, 1, 0.76);
    vestMesh.position.copy(torsoAt).add(new THREE.Vector3(0, 0.02, 0));
    const strapGeo = geo(new THREE.BoxGeometry(0.045, 0.42, 0.012));
    const straps: THREE.Mesh[] = [];
    for (const s of [-1, 1]) {
      const st = new THREE.Mesh(strapGeo, strap);
      st.position.copy(torsoAt).add(new THREE.Vector3(s * 0.09, 0.08, -0.13));
      st.rotation.x = -0.12;
      const back = new THREE.Mesh(strapGeo, strap);
      back.position.copy(torsoAt).add(new THREE.Vector3(s * 0.09, 0.14, 0.1));
      back.rotation.x = 0.5;
      straps.push(st, back);
    }

    // Arms: upper arm down from the shoulder, forearm forward to the stick (right) and throttle (left)
    const limb = (from: THREE.Vector3, to: THREE.Vector3, r: number, m: THREE.Material): THREE.Mesh => {
      const len = from.distanceTo(to);
      const mesh = new THREE.Mesh(geo(new THREE.CapsuleGeometry(r, Math.max(0.01, len - 2 * r), 6, 14)), m);
      mesh.position.copy(from).add(to).multiplyScalar(0.5);
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), to.clone().sub(from).normalize());
      return mesh;
    };
    const e = this.eye;
    const arms: THREE.Mesh[] = [];
    for (const s of [-1, 1]) {
      const shoulder = e.clone().add(new THREE.Vector3(s * 0.2, -0.3, 0.12));
      const elbow = e.clone().add(new THREE.Vector3(s * 0.24, -0.55, -0.06));
      const hand = e.clone().add(new THREE.Vector3(s * (s > 0 ? 0.06 : 0.22), -0.58, -0.36));
      arms.push(limb(shoulder, elbow, 0.055, suit), limb(elbow, hand, 0.047, suit));
      const fist = new THREE.Mesh(geo(new THREE.SphereGeometry(0.045, 16, 12)), glove);
      fist.scale.set(1, 0.85, 1.25);
      fist.position.copy(hand);
      arms.push(fist);
    }

    this.crew.add(head, hose, neck, torso, vestMesh, ...straps, ...arms);
    this.crew.traverse((o) => {
      o.castShadow = true;
      o.receiveShadow = true;
      o.frustumCulled = false;
    });
    this.root.add(this.crew);
  }

  private readonly rigAxisZ = new THREE.Vector3(0, 0, 1);

  private readonly baseWingtips: [THREE.Vector3, THREE.Vector3] = [
    new THREE.Vector3(-5.45, -0.02, 4.4),
    new THREE.Vector3(5.45, -0.02, 4.4),
  ];

  /** World position of landing gear contact [0 = nose, 1 = port main, 2 = stbd main]. */
  public getWheelWorld(index: 0 | 1 | 2, out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.wheels[index]).applyMatrix4(this.root.matrixWorld);
  }

  /**
   * Build a spinning 18-blade low-pressure turbine rotor, central spinner cone, recessed titanium
   * afterburner liner, and twin concentric glowing radial flameholder rings inside each nozzle.
   */
  private buildTurbineCore(
    rig: ArticulatedRig,
    parent: THREE.Group,
    innerR: number,
    coreZ: number,
    hostName?: string,
  ): void {
    const linerMat = new THREE.MeshStandardMaterial({
      color: 0x171a20,
      roughness: 0.62,
      metalness: 0.82,
      side: THREE.BackSide,
    });
    const bladeMat = new THREE.MeshStandardMaterial({
      color: 0x626975,
      roughness: 0.34,
      metalness: 0.90,
    });
    // Recessed twilight turbine chamber shader (subtle dark titanium depth behind plasma ring, never flat dead void)
    const voidMat = new THREE.ShaderMaterial({
      uniforms: {},
      vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `
        varying vec2 vUv;
        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float r = length(p);
          float concentric = 0.84 + 0.16 * sin(r * 22.0);
          float cone = exp(-r * r * 16.0);
          float ring = exp(-pow((r - 0.56) / 0.14, 2.0));
          vec3 col = vec3(0.014, 0.014, 0.024) * concentric + vec3(0.045, 0.032, 0.110) * (cone * 0.42 + ring * 0.34);
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    });
    const flameMat = new THREE.MeshStandardMaterial({
      color: 0x3b3532,
      roughness: 0.52,
      metalness: 0.75,
      emissive: new THREE.Color(0xff7220),
      emissiveIntensity: 0.08,
    });
    this.disposables.push(linerMat, bladeMat, voidMat, flameMat);
    rig.linerMats.push(linerMat);
    rig.flameholderMats.push(flameMat);

    const host = new THREE.Group();
    if (hostName) host.name = hostName;
    host.position.set(0, 0, coreZ);
    parent.add(host);

    // Recessed cylindrical titanium/bronze liner for realistic deep tailpipe volume
    const linerLen = Math.max(0.32, innerR * 1.15);
    const linerGeo = new THREE.CylinderGeometry(innerR * 0.94, innerR * 0.90, linerLen, 24, 1, true);
    linerGeo.rotateX(Math.PI / 2);
    linerGeo.translate(0, 0, linerLen * 0.35);
    this.disposables.push(linerGeo);
    host.add(new THREE.Mesh(linerGeo, linerMat));

    // Pitch-black recessed exhaust throat void cup (visible on Myth x Machine so turbine plug never blocks hollow dark throat!)
    const voidGeo = new THREE.CircleGeometry(innerR * 0.62, 24);
    this.disposables.push(voidGeo);
    const voidMesh = new THREE.Mesh(voidGeo, voidMat);
    voidMesh.position.z = innerR * 0.16;
    voidMesh.visible = false;
    host.add(voidMesh);
    rig.mythVoidMeshes.push(voidMesh);

    // Spinning 18-blade LP turbine wheel + bullet spinner cone
    const rotor = new THREE.Group();
    const hubR = innerR * 0.26;
    const coneGeo = new THREE.ConeGeometry(hubR, innerR * 0.65, 16);
    coneGeo.rotateX(Math.PI / 2);
    coneGeo.translate(0, 0, innerR * 0.22);
    this.disposables.push(coneGeo);
    rotor.add(new THREE.Mesh(coneGeo, bladeMat));

    const bladeCount = 18;
    const bladeLen = innerR * 0.66;
    const bladeW = ((Math.PI * 2 * innerR * 0.58) / bladeCount) * 0.82;
    const bladeGeo = new THREE.BoxGeometry(bladeW, bladeLen, 0.018);
    bladeGeo.translate(0, hubR + bladeLen * 0.45, 0);
    this.disposables.push(bladeGeo);

    for (let k = 0; k < bladeCount; k++) {
      const ang = (k / bladeCount) * Math.PI * 2;
      const pivot = new THREE.Group();
      pivot.rotation.z = ang;
      const blade = new THREE.Mesh(bladeGeo, bladeMat);
      // Aerodynamic turbine stator/rotor pitch angle so spinning reads sharply from aft chase view
      blade.rotation.y = 0.54;
      pivot.add(blade);
      rotor.add(pivot);
    }
    rotor.visible = true;
    host.add(rotor);
    rig.turbineRotors.push(rotor);

    // Twin concentric afterburner flameholder V-gutter rings + 8 radial fuel spraybars (standard)
    // and hollow-center 24-segment sapphire-violet to warm peach-white plasma igniter ring (Myth x Machine)
    const ringOuterGeo = new THREE.TorusGeometry(innerR * 0.68, Math.max(0.014, innerR * 0.042), 8, 28);
    const ringInnerGeo = new THREE.TorusGeometry(innerR * 0.39, Math.max(0.012, innerR * 0.036), 8, 22);
    const spokeGeo = new THREE.BoxGeometry(Math.max(0.014, innerR * 0.038), innerR * 0.72, 0.022);
    const igniterGeo = new THREE.PlaneGeometry(innerR * 1.84, innerR * 1.84);
    const igniterMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uBoost: { value: 0 },
        uCharge: this.skinU.uMythCharge,
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec2 vUv;
        uniform float uTime;
        uniform float uBoost;
        uniform float uCharge;
        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float r = length(p);
          float theta = atan(p.y, p.x);
          float abVis = smoothstep(0.05, 0.55, uBoost);
          // Iconic 24-petal radial scalloped violet-white plasma turbine igniter ring (frame_7.6s.png)
          float tooth = 0.5 + 0.5 * cos(theta * 24.0 + sin(uTime * 5.5) * 0.16);
          float toothSharp = pow(tooth, 1.55);
          float innerEdge = 0.44 + 0.14 * (1.0 - toothSharp);
          float outerEdge = 0.86 + 0.04 * toothSharp;
          float scallopedRing = smoothstep(innerEdge - 0.06, innerEdge + 0.05, r) * (1.0 - smoothstep(outerEdge - 0.06, outerEdge + 0.05, r));
          // Sharp incandescent inner flame-tips pointing radially inward
          float tipArc = exp(-pow((r - (innerEdge + 0.06)) / 0.065, 2.0)) * (0.45 + 0.55 * toothSharp);
          float outerHalo = exp(-pow((r - 0.72) / 0.18, 2.0)) * (0.38 + 0.32 * tooth);
          // Swirling electric plasma fill in center when Afterburner ignites (frame_8.6s.png)
          float swirlA = 0.5 + 0.5 * sin(theta * 6.0 + r * 9.0 - uTime * 18.0);
          float swirlB = 0.5 + 0.5 * cos(theta * 9.0 - r * 11.0 + uTime * 22.0);
          float abCore = exp(-r * r * 2.6) * abVis * (0.55 + 0.45 * mix(swirlA, swirlB, 0.5));
          float flicker = 0.90 + 0.10 * sin(uTime * 36.0 + theta * 4.0) * cos(uTime * 23.0 + tooth * 6.0);
          float mask = (scallopedRing * (0.62 + 0.58 * toothSharp) + tipArc * 1.15 + outerHalo * 0.45 + abCore * 1.35) * smoothstep(0.98, 0.84, r) * flicker;
          if (mask < 0.012) discard;
          vec3 deepViolet = vec3(0.42, 0.14, 1.00);
          vec3 elecLavender = vec3(0.76, 0.48, 1.00);
          vec3 whiteHot = vec3(0.98, 0.94, 1.00);
          vec3 icyCyan = vec3(0.32, 0.90, 1.00);
          vec3 ringCol = mix(deepViolet, elecLavender, smoothstep(0.25, 0.75, scallopedRing + toothSharp * 0.4));
          ringCol = mix(ringCol, whiteHot, clamp(tipArc * 0.92 + pow(toothSharp, 2.2) * scallopedRing * 0.55, 0.0, 1.0));
          vec3 col = mix(ringCol, mix(icyCyan, whiteHot, smoothstep(0.25, 0.90, abCore)), abVis * smoothstep(0.68, 0.12, r));
          float pwr = (0.72 + uCharge * 0.48 + uBoost * 0.95) * mask;
          gl_FragColor = vec4(col * pwr, clamp(mask, 0.0, 1.0));
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.disposables.push(ringOuterGeo, ringInnerGeo, spokeGeo, igniterGeo, igniterMat);
    const fhGroup = new THREE.Group();
    fhGroup.position.z = innerR * 0.34;
    fhGroup.add(new THREE.Mesh(ringOuterGeo, flameMat), new THREE.Mesh(ringInnerGeo, flameMat));
    for (let s = 0; s < 8; s++) {
      const sp = new THREE.Mesh(spokeGeo, flameMat);
      sp.rotation.z = (s / 8) * Math.PI;
      fhGroup.add(sp);
    }
    const isMyth = this.skinId === 'myth_sovereign';
    fhGroup.visible = !isMyth;
    host.add(fhGroup);
    rig.flameholderGroups.push(fhGroup);

    const igniterMesh = new THREE.Mesh(igniterGeo, igniterMat);
    igniterMesh.position.z = innerR * 0.35;
    igniterMesh.visible = isMyth;
    igniterMesh.userData.noAO = true;
    host.add(igniterMesh);
    rig.mythIgniterMats.push(igniterMat);
    rig.mythIgniterMeshes.push(igniterMesh);
  }

  /** Build 20 overlapping forged-titanium iris petals (convergent-divergent AB nozzle). */
  private buildNozzleIris(
    parent: THREE.Group,
    innerR: number,
    lengthM: number,
    hingeZ: number,
    mat?: THREE.Material,
    ringName?: string,
  ): THREE.Group[] {
    const petalMat =
      mat ??
      new THREE.MeshStandardMaterial({
        color: 0x24282f,
        roughness: 0.46,
        metalness: 0.86,
        side: THREE.DoubleSide,
      });
    if (!mat) this.disposables.push(petalMat);

    const petalCount = 20;
    const petalLen = Math.max(0.28, lengthM * 0.72);
    const petalW = ((Math.PI * 2 * innerR) / petalCount) * 1.28;
    const petalGeo = new THREE.BoxGeometry(petalW, 0.016, petalLen);
    petalGeo.translate(0, 0, petalLen * 0.5);
    this.disposables.push(petalGeo);

    const petals: THREE.Group[] = [];
    const ring = new THREE.Group();
    if (ringName) ring.name = ringName;
    ring.position.set(0, 0, hingeZ);
    parent.add(ring);

    for (let k = 0; k < petalCount; k++) {
      const ang = (k / petalCount) * Math.PI * 2;
      const radialR = innerR * (k % 2 === 0 ? 1.0 : 0.975);
      const carrier = new THREE.Group();
      carrier.position.set(Math.cos(ang) * radialR, Math.sin(ang) * radialR, 0);
      // Local +Y of carrier points radially outward; +X is tangential clockwise.
      carrier.rotation.z = ang - Math.PI / 2;
      const pivot = new THREE.Group();
      const mesh = new THREE.Mesh(petalGeo, petalMat);
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      pivot.add(mesh);
      carrier.add(pivot);
      ring.add(carrier);
      petals.push(pivot);
    }
    return petals;
  }

  /** Build conformal dorsal or fuselage airbrakes with dark hydraulic bays and telescoping struts. */
  private buildAirbrakeUnits(
    rig: ArticulatedRig,
    parent: THREE.Group,
    specs: Array<{
      pos: THREE.Vector3;
      size: THREE.Vector3;
      axis: THREE.Vector3;
      maxRad: number;
      bayColor: number;
      flapColor: number;
      tiltY?: number;
      tiltZ?: number;
    }>,
  ): void {
    const bayMat = new THREE.MeshStandardMaterial({ color: specs[0]?.bayColor ?? 0x101318, roughness: 0.85, metalness: 0.35 });
    const pistonMat = new THREE.MeshStandardMaterial({ color: 0xb8c0c8, roughness: 0.25, metalness: 0.9 });
    this.disposables.push(bayMat, pistonMat);

    for (const sp of specs) {
      const mat = this.upgradeToPhysical(
        new THREE.MeshPhysicalMaterial({
          color: sp.flapColor,
          roughness: 0.55,
          metalness: 0.38,
          clearcoat: 0.25,
        }),
      );
      this.patchHullSkinMaterial(mat);
      this.disposables.push(mat);

      const mount = new THREE.Group();
      mount.position.copy(sp.pos);
      if (sp.tiltY) mount.rotation.y = sp.tiltY;
      if (sp.tiltZ) mount.rotation.z = sp.tiltZ;
      parent.add(mount);

      const bayGeo = new THREE.BoxGeometry(sp.size.x * 0.92, sp.size.y * 0.55, sp.size.z * 0.94);
      bayGeo.translate(0, -sp.size.y * 0.45, sp.size.z * 0.5);
      const flapGeo = new THREE.BoxGeometry(sp.size.x, sp.size.y, sp.size.z);
      flapGeo.translate(0, 0, sp.size.z * 0.5);
      const baseLen = sp.size.z * 0.45;
      const rodGeo = new THREE.CylinderGeometry(0.022, 0.026, baseLen, 8);
      rodGeo.rotateX(Math.PI / 2);
      rodGeo.translate(0, 0, baseLen * 0.5);
      this.disposables.push(bayGeo, flapGeo, rodGeo);

      const bay = new THREE.Mesh(bayGeo, bayMat);
      bay.receiveShadow = true;
      mount.add(bay);

      const pivot = new THREE.Group();
      const flap = new THREE.Mesh(flapGeo, mat);
      flap.castShadow = flap.receiveShadow = true;
      pivot.add(flap);
      mount.add(pivot);
      this.stampRestPose(pivot);

      const piston = new THREE.Mesh(rodGeo, pistonMat);
      piston.position.set(0, 0.01, sp.size.z * 0.14);
      mount.add(piston);

      rig.airbrakes.push({ mount, pivot, axis: sp.axis.clone().normalize(), maxRad: sp.maxRad, piston: { mesh: piston, baseLen } });
    }
  }

    // Strip stray exported GLB triangles outside nominal airframe bounds (fixes Gripen Object_70 black lines at y=-4.04m)
  private pruneOutlierTriangles(model: THREE.Object3D, bounds: THREE.Box3): void {
    this.root.updateMatrixWorld(true);
    const invRoot = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const toLocal = new THREE.Matrix4();
    const va = new THREE.Vector3();
    const vb = new THREE.Vector3();
    const vc = new THREE.Vector3();

    model.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      const geo = mesh.geometry;
      const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!pos || pos.count < 3) return;
      if (!geo.boundingBox) geo.computeBoundingBox();
      toLocal.multiplyMatrices(invRoot, mesh.matrixWorld);
      if (geo.boundingBox) {
        const localBox = geo.boundingBox.clone().applyMatrix4(toLocal);
        if (bounds.containsBox(localBox)) return;
      }

      const collapseUnreferenced = (kept: number[]): void => {
        const used = new Uint8Array(pos.count);
        for (let i = 0; i < kept.length; i++) used[kept[i]] = 1;
        const refIdx = kept.length > 0 ? kept[0] : -1;
        const rx = refIdx >= 0 ? pos.getX(refIdx) : 0;
        const ry = refIdx >= 0 ? pos.getY(refIdx) : 0;
        const rz = refIdx >= 0 ? pos.getZ(refIdx) : 0;
        let touched = false;
        for (let vi = 0; vi < pos.count; vi++) {
          if (!used[vi]) {
            pos.setXYZ(vi, rx, ry, rz);
            touched = true;
          }
        }
        if (touched) pos.needsUpdate = true;
      };

      const idxAttr = geo.getIndex();
      if (idxAttr) {
        const src = idxAttr.array;
        const kept: number[] = [];
        for (let i = 0; i + 2 < src.length; i += 3) {
          const i0 = src[i];
          const i1 = src[i + 1];
          const i2 = src[i + 2];
          va.fromBufferAttribute(pos, i0).applyMatrix4(toLocal);
          vb.fromBufferAttribute(pos, i1).applyMatrix4(toLocal);
          vc.fromBufferAttribute(pos, i2).applyMatrix4(toLocal);
          if (bounds.containsPoint(va) && bounds.containsPoint(vb) && bounds.containsPoint(vc)) {
            kept.push(i0, i1, i2);
          }
        }
        if (kept.length !== src.length) {
          collapseUnreferenced(kept);
          geo.setIndex(kept);
          geo.clearGroups();
          geo.computeBoundingBox();
          geo.computeBoundingSphere();
        }
      } else {
        const keepIndices: number[] = [];
        for (let i = 0; i + 2 < pos.count; i += 3) {
          va.fromBufferAttribute(pos, i).applyMatrix4(toLocal);
          vb.fromBufferAttribute(pos, i + 1).applyMatrix4(toLocal);
          vc.fromBufferAttribute(pos, i + 2).applyMatrix4(toLocal);
          if (bounds.containsPoint(va) && bounds.containsPoint(vb) && bounds.containsPoint(vc)) {
            keepIndices.push(i, i + 1, i + 2);
          }
        }
        if (keepIndices.length !== pos.count) {
          collapseUnreferenced(keepIndices);
          geo.setIndex(keepIndices);
          geo.clearGroups();
          geo.computeBoundingBox();
          geo.computeBoundingSphere();
        }
      }
    });
  }

  /** Measure the actual solid fuselage belly minimum Y at `(mountX, mountZ)` so gear struts never float detached. */
  private sampleHullBellyY(mountX: number, mountZ: number): number | null {
    if (!this.airframe) return null;
    this.root.updateMatrixWorld(true);
    const invRoot = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const toLocal = new THREE.Matrix4();
    const v = new THREE.Vector3();
    let minY = Infinity;
    let hits = 0;

    this.airframe.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh || !mesh.visible || !mesh.geometry) return;
      const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
      const nm = `${mesh.name} ${mat?.name ?? ''}`;
      if (/pylon|missile|lau_7|bol_451|lavett|litening|fada9c87|5b3d0ca9|glass|chrome/i.test(nm)) return;
      const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute | undefined;
      if (!pos) return;
      toLocal.multiplyMatrices(invRoot, mesh.matrixWorld);
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(toLocal);
        if (Math.abs(v.x - mountX) <= 0.42 && Math.abs(v.z - mountZ) <= 0.55) {
          if (v.y < minY && v.y > -1.45) {
            minY = v.y;
            hits++;
          }
        }
      }
    });
    return hits >= 12 && Number.isFinite(minY) ? minY : null;
  }

  /** Procedural vulcanized aircraft tire tread + sidewall bump/albedo canvas texture. */
  private createTireTreadTexture(): THREE.CanvasTexture | null {
    if (typeof document === 'undefined') return null;
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 128;
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#1d2026';
    ctx.fillRect(0, 0, 256, 128);
    // Circumferential main aircraft drainage grooves (5 crisp dark channels)
    const grooves = [26, 44, 64, 84, 102];
    for (const gy of grooves) {
      ctx.fillStyle = '#090a0d';
      ctx.fillRect(0, gy - 3, 256, 6);
      ctx.fillStyle = '#2d313a';
      ctx.fillRect(0, gy - 4, 256, 1);
      ctx.fillRect(0, gy + 3, 256, 1);
    }
    // Fine diagonal shoulder siping ribs for realistic spinning motion cue
    ctx.strokeStyle = '#101217';
    ctx.lineWidth = 2;
    for (let x = -16; x < 272; x += 16) {
      ctx.beginPath();
      ctx.moveTo(x, 6);
      ctx.lineTo(x + 8, 22);
      ctx.moveTo(x, 122);
      ctx.lineTo(x + 8, 106);
      ctx.stroke();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.repeat.set(3, 1);
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    this.disposables.push(tex);
    return tex;
  }

  /** Build a spinning 16-blade titanium front engine intake compressor fan + spinner cone inside an air duct. */
  private buildIntakeFan(
    rig: ArticulatedRig,
    parent: THREE.Group,
    pos: THREE.Vector3,
    radius: number,
    name: string,
  ): void {
    const ductMat = new THREE.MeshStandardMaterial({ color: 0x101318, roughness: 0.78, metalness: 0.55, side: THREE.DoubleSide });
    const fanMat = new THREE.MeshStandardMaterial({ color: 0x9aa4b2, roughness: 0.28, metalness: 0.92, side: THREE.DoubleSide });
    const spinnerMat = new THREE.MeshStandardMaterial({ color: 0xcbd2dc, roughness: 0.22, metalness: 0.94 });
    this.disposables.push(ductMat, fanMat, spinnerMat);

    const host = new THREE.Group();
    host.name = name;
    host.position.copy(pos);
    parent.add(host);

    // Dark recessed circular compressor shroud
    const ductGeo = new THREE.CylinderGeometry(radius * 1.02, radius * 1.02, radius * 0.85, 22, 1, true);
    ductGeo.rotateX(Math.PI / 2);
    const backGeo = new THREE.CircleGeometry(radius * 0.98, 20);
    backGeo.rotateY(Math.PI);
    backGeo.translate(0, 0, radius * 0.34);
    this.disposables.push(ductGeo, backGeo);
    host.add(new THREE.Mesh(ductGeo, ductMat), new THREE.Mesh(backGeo, ductMat));

    // Spinning 16-blade titanium compressor rotor + bullet nose cone facing forward (-Z)
    const rotor = new THREE.Group();
    const hubR = radius * 0.26;
    const coneGeo = new THREE.ConeGeometry(hubR, radius * 0.58, 16);
    coneGeo.rotateX(-Math.PI / 2);
    coneGeo.translate(0, 0, -radius * 0.22);
    this.disposables.push(coneGeo);
    rotor.add(new THREE.Mesh(coneGeo, spinnerMat));

    const bladeCount = 16;
    const bladeLen = radius * 0.72;
    const bladeW = ((Math.PI * 2 * radius * 0.6) / bladeCount) * 0.92;
    const bladeGeo = new THREE.BoxGeometry(bladeW, bladeLen, 0.014);
    bladeGeo.translate(0, hubR + bladeLen * 0.44, 0);
    this.disposables.push(bladeGeo);

    for (let k = 0; k < bladeCount; k++) {
      const ang = (k / bladeCount) * Math.PI * 2;
      const pv = new THREE.Group();
      pv.rotation.z = ang;
      const bl = new THREE.Mesh(bladeGeo, fanMat);
      bl.rotation.y = -0.48;
      pv.add(bl);
      rotor.add(pv);
    }

    host.add(rotor);
    rig.turbineRotors.push(rotor);
  }

  /** Build 3-strut retractable oleo-pneumatic landing gear with articulated doors, torque links, brakes & nose taxi lamps. */
  private buildGearRig(
    rig: ArticulatedRig,
    parent: THREE.Group,
    cfg: {
      nose: THREE.Vector3;
      mainL: THREE.Vector3;
      mainR: THREE.Vector3;
      bayY: number;
      noseBayY?: number;
      mainBayY?: number;
      mainMountX?: number;
      mainMountZ?: number;
      noseDual?: boolean;
      mainDual?: boolean;
    },
  ): void {
    const legMat = new THREE.MeshStandardMaterial({ color: 0xc8cfd6, roughness: 0.42, metalness: 0.62 });
    const darkForgedMat = new THREE.MeshStandardMaterial({ color: 0x3b424c, roughness: 0.52, metalness: 0.72 });
    const chromeMat = new THREE.MeshStandardMaterial({ color: 0xedf2f7, roughness: 0.10, metalness: 0.98 });
    const tireTex = this.createTireTreadTexture();
    const tireMat = new THREE.MeshStandardMaterial({
      color: 0x20232a,
      map: tireTex ?? undefined,
      bumpMap: tireTex ?? undefined,
      bumpScale: 0.012,
      roughness: 0.88,
      metalness: 0.06,
    });
    const hubMat = new THREE.MeshStandardMaterial({ color: 0xd4dae2, roughness: 0.34, metalness: 0.78 });
    const rotorMat = new THREE.MeshStandardMaterial({ color: 0x565c66, roughness: 0.45, metalness: 0.86 });
    const caliperMat = new THREE.MeshStandardMaterial({ color: 0x8b2420, roughness: 0.38, metalness: 0.55 });
    const bayMat = new THREE.MeshStandardMaterial({ color: 0x161a20, roughness: 0.82, metalness: 0.3 });
    const doorMat = new THREE.MeshStandardMaterial({ color: 0x626b75, roughness: 0.55, metalness: 0.38 });
    const noseDoorMat = new THREE.MeshStandardMaterial({ color: 0x6c171c, roughness: 0.42, metalness: 0.28 });
    const lampLensMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: new THREE.Color(0xfff4d6),
      emissiveIntensity: 2.2,
      roughness: 0.1,
      metalness: 0.1,
    });
    this.disposables.push(
      legMat,
      darkForgedMat,
      chromeMat,
      tireMat,
      hubMat,
      rotorMat,
      caliperMat,
      bayMat,
      doorMat,
      noseDoorMat,
      lampLensMat,
    );

    const isSu30 = this.airframeId === 'su30';
    const isGripen = this.airframeId === 'gripen';

    const legs = [
      {
        pos: cfg.nose,
        isNose: true,
        sideSign: 0,
        mountX: cfg.nose.x,
        mountZ: cfg.nose.z,
        nominalBayY: cfg.noseBayY ?? cfg.bayY,
        retractAxis: new THREE.Vector3(1, 0, 0),
        retractRad: isSu30 ? -1.52 : 1.52,
        dual: cfg.noseDual ?? true,
      },
      {
        pos: cfg.mainL,
        isNose: false,
        sideSign: -1,
        mountX: -(cfg.mainMountX ?? Math.abs(cfg.mainL.x)),
        mountZ: cfg.mainMountZ ?? cfg.mainL.z,
        nominalBayY: cfg.mainBayY ?? cfg.bayY,
        retractAxis: new THREE.Vector3(0, 0, 1),
        retractRad: 1.50,
        dual: cfg.mainDual ?? false,
      },
      {
        pos: cfg.mainR,
        isNose: false,
        sideSign: 1,
        mountX: cfg.mainMountX ?? Math.abs(cfg.mainR.x),
        mountZ: cfg.mainMountZ ?? cfg.mainR.z,
        nominalBayY: cfg.mainBayY ?? cfg.bayY,
        retractAxis: new THREE.Vector3(0, 0, 1),
        retractRad: -1.50,
        dual: cfg.mainDual ?? false,
      },
    ];

    // Helper: create realistic beveled aircraft tire geometry (LatheGeometry rotated around axle X)
    const makeTireGeo = (r: number, w: number): THREE.BufferGeometry => {
      const rimR = r * 0.54;
      const hw = w * 0.5;
      const sh = r * 0.14;
      const pts = [
        new THREE.Vector2(rimR, -hw * 0.86),
        new THREE.Vector2(r - sh, -hw),
        new THREE.Vector2(r, -hw * 0.72),
        new THREE.Vector2(r, hw * 0.72),
        new THREE.Vector2(r - sh, hw),
        new THREE.Vector2(rimR, hw * 0.86),
        new THREE.Vector2(rimR, -hw * 0.86),
      ];
      const g = new THREE.LatheGeometry(pts, 28);
      g.rotateZ(Math.PI / 2);
      return g;
    };

    for (const lg of legs) {
      // Automated hull-belly fit validation: seat trunnion cleanly >= 6 cm inside solid belly skin (ZERO floating gap!)
      const measuredBellyY = this.sampleHullBellyY(lg.mountX, lg.mountZ);
      let mountY = lg.nominalBayY;
      if (measuredBellyY !== null && mountY < measuredBellyY + 0.05) {
        mountY = measuredBellyY + 0.07;
      }

      const wheelR = lg.isNose ? (isSu30 ? 0.29 : 0.21) : (isSu30 ? 0.43 : 0.33);
      const wheelW = lg.isNose ? (isSu30 ? 0.16 : 0.12) : (isSu30 ? 0.26 : 0.21);
      const dx = lg.pos.x - lg.mountX;
      const dyAxle = Math.max(0.45, mountY - (lg.pos.y + wheelR));
      const strutAxleLen = Math.hypot(dx, dyAxle);
      const lengthM = strutAxleLen + wheelR;
      const deployCantZ = lg.isNose ? 0 : Math.atan2(dx, dyAxle);

      const mount = new THREE.Group();
      mount.name = lg.isNose ? 'gear_mount_nose' : lg.sideSign < 0 ? 'gear_mount_mainL' : 'gear_mount_mainR';
      mount.position.set(lg.mountX, mountY, lg.mountZ);
      mount.userData.noEnvelope = true;
      parent.add(mount);

      // Recessed hydraulic wheel well box tucked cleanly into belly skin
      const bayW = lg.isNose ? (isSu30 ? 0.52 : 0.40) : (isSu30 ? 0.64 : 0.46);
      const bayL = lg.isNose ? (isSu30 ? 1.15 : 0.86) : (isSu30 ? 1.25 : 0.95);
      const bayGeo = new THREE.BoxGeometry(bayW, 0.08, bayL);
      this.disposables.push(bayGeo);
      const bay = new THREE.Mesh(bayGeo, bayMat);
      bay.position.y = 0.02;
      mount.add(bay);

      // Articulated split bay doors with inner hydraulic door-actuator struts
      const doorW = bayW * 0.46;
      const doorGeo = new THREE.BoxGeometry(doorW, 0.02, bayL * 0.96);
      const doorActGeo = new THREE.CylinderGeometry(0.012, 0.012, bayW * 0.34, 6);
      this.disposables.push(doorGeo, doorActGeo);
      const doors: THREE.Group[] = [];
      const doorSigns = [-1, 1];
      for (const s of doorSigns) {
        const dp = new THREE.Group();
        dp.position.set(s * (bayW * 0.48), -0.02, 0);
        const useCrimson = isSu30 && s < 0;
        const dm = new THREE.Mesh(doorGeo, useCrimson ? noseDoorMat : doorMat);
        dm.position.x = -s * (doorW * 0.5);
        dp.add(dm);
        const act = new THREE.Mesh(doorActGeo, chromeMat);
        act.position.set(-s * (doorW * 0.35), 0.04, bayL * 0.25);
        act.rotation.z = s * 0.65;
        dp.add(act);
        mount.add(dp);
        doors.push(dp);
      }

      // Main forged trunnion strut assembly
      const strut = new THREE.Group();
      mount.add(strut);
      const oleoStrokeLen = Math.min(0.42, Math.max(0.24, lengthM * 0.26));
      const upperLen = Math.max(0.32, lengthM - wheelR - oleoStrokeLen);

      // Upper trunnion yoke + outer forged shock cylinder + collar rings
      const trunnionGeo = new THREE.CylinderGeometry(lg.isNose ? 0.065 : 0.085, lg.isNose ? 0.065 : 0.085, bayW * 0.72, 12);
      trunnionGeo.rotateZ(Math.PI / 2);
      const upperGeo = new THREE.CylinderGeometry(lg.isNose ? 0.056 : 0.076, lg.isNose ? 0.050 : 0.068, upperLen, 14);
      upperGeo.translate(0, -upperLen * 0.5, 0);
      const collarGeo = new THREE.CylinderGeometry(lg.isNose ? 0.068 : 0.092, lg.isNose ? 0.068 : 0.092, 0.09, 14);
      collarGeo.translate(0, -upperLen + 0.045, 0);
      this.disposables.push(trunnionGeo, upperGeo, collarGeo);
      strut.add(
        new THREE.Mesh(trunnionGeo, darkForgedMat),
        new THREE.Mesh(upperGeo, legMat),
        new THREE.Mesh(collarGeo, darkForgedMat),
      );

      // Articulated folding drag-brace / side-stay strut bracing the main cylinder
      const dragBrace = new THREE.Group();
      dragBrace.position.set(0, -upperLen * 0.62, 0);
      const braceLen = Math.hypot(upperLen * 0.62, lg.isNose ? 0.42 : 0.38);
      const braceGeo = new THREE.CylinderGeometry(0.024, 0.028, braceLen, 8);
      braceGeo.translate(0, braceLen * 0.5, 0);
      this.disposables.push(braceGeo);
      const braceMesh = new THREE.Mesh(braceGeo, darkForgedMat);
      if (lg.isNose) {
        braceMesh.rotation.x = Math.atan2(0.42, upperLen * 0.62) * (isSu30 ? 1 : -1);
      } else {
        braceMesh.rotation.z = -lg.sideSign * Math.atan2(0.38, upperLen * 0.62);
      }
      dragBrace.add(braceMesh);
      strut.add(dragBrace);

      // Telescoping mirror-chrome oleo piston (steers on nose gear!)
      const piston = new THREE.Group();
      piston.position.y = -upperLen;
      strut.add(piston);
      const axleDropY = -(lengthM - upperLen - wheelR);
      const oleoGeo = new THREE.CylinderGeometry(lg.isNose ? 0.038 : 0.052, lg.isNose ? 0.038 : 0.052, oleoStrokeLen + 0.14, 14);
      oleoGeo.translate(0, -(oleoStrokeLen * 0.5 - 0.04), 0);
      this.disposables.push(oleoGeo);
      piston.add(new THREE.Mesh(oleoGeo, chromeMat));

      // Articulated 2-piece V-shaped scissor torque links behind the oleo strut
      const linkLen = Math.max(0.14, oleoStrokeLen * 0.58);
      const linkGeo = new THREE.BoxGeometry(0.036, 0.022, linkLen);
      linkGeo.translate(0, 0, linkLen * 0.5);
      this.disposables.push(linkGeo);
      const torqueUpper = new THREE.Group();
      torqueUpper.position.set(0, -upperLen + 0.04, 0.055);
      torqueUpper.add(new THREE.Mesh(linkGeo, legMat));
      strut.add(torqueUpper);

      const torqueLower = new THREE.Group();
      torqueLower.position.set(0, axleDropY + 0.06, 0.055);
      torqueLower.add(new THREE.Mesh(linkGeo, legMat));
      piston.add(torqueLower);

      // Horizontal ground-level axle yoke (cancels main-leg splay cant so tires sit 100% flat on tarmac!)
      const axleYoke = new THREE.Group();
      axleYoke.position.set(0, axleDropY, 0);
      axleYoke.rotation.z = -deployCantZ;
      piston.add(axleYoke);

      const offsets = lg.dual ? [-wheelW * 0.78, wheelW * 0.78] : [0];
      const axleSpan = lg.dual ? wheelW * 2.15 : wheelW * 1.45;
      const axleGeo = new THREE.CylinderGeometry(0.032, 0.032, axleSpan, 12);
      axleGeo.rotateZ(Math.PI / 2);
      this.disposables.push(axleGeo);
      axleYoke.add(new THREE.Mesh(axleGeo, darkForgedMat));

      // Fixed brake calipers on the yoke + spinning wheel group (tires + alloy rims + ventilated rotors!)
      const wheelSpinGroup = new THREE.Group();
      axleYoke.add(wheelSpinGroup);

      const tireGeo = makeTireGeo(wheelR, wheelW);
      const hubOuterGeo = new THREE.CylinderGeometry(wheelR * 0.56, wheelR * 0.56, wheelW * 0.94, 18);
      hubOuterGeo.rotateZ(Math.PI / 2);
      const hubCapGeo = new THREE.CylinderGeometry(wheelR * 0.24, wheelR * 0.28, wheelW * 1.06, 12);
      hubCapGeo.rotateZ(Math.PI / 2);
      const spokeGeo = new THREE.BoxGeometry(wheelW * 0.98, wheelR * 0.88, wheelR * 0.09);
      const discGeo = new THREE.CylinderGeometry(wheelR * 0.44, wheelR * 0.44, 0.035, 16);
      discGeo.rotateZ(Math.PI / 2);
      const caliperGeo = new THREE.BoxGeometry(0.065, wheelR * 0.28, wheelR * 0.34);
      this.disposables.push(tireGeo, hubOuterGeo, hubCapGeo, spokeGeo, discGeo, caliperGeo);

      for (const ox of offsets) {
        const tireMesh = new THREE.Mesh(tireGeo, tireMat);
        tireMesh.position.x = ox;
        tireMesh.castShadow = true;
        wheelSpinGroup.add(tireMesh);

        const rimMesh = new THREE.Mesh(hubOuterGeo, hubMat);
        rimMesh.position.x = ox;
        wheelSpinGroup.add(rimMesh);

        const capMesh = new THREE.Mesh(hubCapGeo, darkForgedMat);
        capMesh.position.x = ox;
        wheelSpinGroup.add(capMesh);

        // 4 crossed machined spokes (8 visible rim ribs) that show unmistakable wheel rotation!
        for (let sp = 0; sp < 4; sp++) {
          const spMesh = new THREE.Mesh(spokeGeo, darkForgedMat);
          spMesh.position.x = ox;
          spMesh.rotation.x = (sp / 4) * Math.PI;
          wheelSpinGroup.add(spMesh);
        }

        // Ventilated carbon brake rotor disc + stationary red-anodized brake caliper
        const brakeSide = lg.isNose ? Math.sign(ox || 1) : -lg.sideSign;
        const disc = new THREE.Mesh(discGeo, rotorMat);
        disc.position.x = ox - brakeSide * (wheelW * 0.46);
        wheelSpinGroup.add(disc);

        const caliper = new THREE.Mesh(caliperGeo, caliperMat);
        caliper.position.set(ox - brakeSide * (wheelW * 0.46), wheelR * 0.22, wheelR * 0.22);
        axleYoke.add(caliper);
      }

      // Nose gear extras: Su-30/Gripen FOD mudguard fender + dual LED taxi/landing lamp housings + glow
      if (lg.isNose) {
        const fenderGeo = new THREE.CylinderGeometry(
          wheelR * 1.12,
          wheelR * 1.12,
          wheelW * (lg.dual ? 2.45 : 1.35),
          16,
          1,
          true,
          -Math.PI * 0.15,
          Math.PI * 0.58,
        );
        fenderGeo.rotateZ(Math.PI / 2);
        this.disposables.push(fenderGeo);
        const fender = new THREE.Mesh(fenderGeo, isSu30 ? darkForgedMat : legMat);
        fender.rotation.x = Math.PI * 0.12;
        axleYoke.add(fender);

        // Dual forward landing/taxi lamp housings mounted on steerable nose piston
        const lampBodyGeo = new THREE.CylinderGeometry(0.045, 0.052, 0.075, 10);
        lampBodyGeo.rotateX(Math.PI / 2);
        const lensGeo = new THREE.CircleGeometry(0.040, 10);
        lensGeo.rotateY(Math.PI);
        this.disposables.push(lampBodyGeo, lensGeo);
        for (const lx of isGripen ? [0] : [-0.055, 0.055]) {
          const housing = new THREE.Mesh(lampBodyGeo, darkForgedMat);
          housing.position.set(lx, axleDropY + wheelR + 0.12, -0.09);
          const lens = new THREE.Mesh(lensGeo, lampLensMat);
          lens.position.set(lx, axleDropY + wheelR + 0.12, -0.13);
          piston.add(housing, lens);
        }

        const lampGlow = glowTexture();
        this.disposables.push(lampGlow);
        const sm = new THREE.SpriteMaterial({
          map: lampGlow,
          color: 0xf7fbff,
          blending: THREE.AdditiveBlending,
          transparent: true,
          depthWrite: false,
        });
        this.disposables.push(sm);
        const taxi = new THREE.Sprite(sm);
        taxi.position.set(0, axleDropY + wheelR + 0.12, -0.18);
        taxi.scale.setScalar(0.55);
        piston.add(taxi);
        rig.taxiLight = taxi;
      }

      rig.gear.push({
        mount,
        strut,
        doors,
        doorAxis: new THREE.Vector3(0, 0, 1),
        doorSigns,
        piston,
        pistonBaseY: -upperLen,
        torqueUpper,
        torqueLower,
        dragBrace,
        wheelSpinGroup,
        wheelR,
        wheelSpinRad: 0,
        wheelSpinVel: 0,
        deployCantZ,
        wheelAnchor: lg.pos.clone(),
        retractAxis: lg.retractAxis,
        retractRad: lg.retractRad,
        isNose: lg.isNose,
      });
    }
  }

  /** Build symmetrical conformal upper-wing / LERX condensation vapor sheets driven by AoA, q and Mach. */
  private buildWingVapor(
    parent: THREE.Group,
    quadR: [THREE.Vector3, THREE.Vector3, THREE.Vector3, THREE.Vector3],
  ): THREE.ShaderMaterial {
    const segU = 12;
    const segV = 12;
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    const [rLE, tLE, tTE, rTE] = quadR;
    const pA = new THREE.Vector3();
    const pB = new THREE.Vector3();
    const pC = new THREE.Vector3();

    for (const side of [-1, 1]) {
      const base = pos.length / 3;
      for (let j = 0; j <= segV; j++) {
        const v = j / segV;
        pA.lerpVectors(rLE, rTE, v);
        pB.lerpVectors(tLE, tTE, v);
        for (let i = 0; i <= segU; i++) {
          const u = i / segU;
          pC.lerpVectors(pA, pB, u);
          // Slight aerodynamic suction bow along middle chord
          const arch = Math.sin(v * Math.PI) * (1 - u * 0.45) * 0.14;
          pos.push(pC.x * side, pC.y + arch, pC.z);
          uv.push(u, v);
        }
      }
      for (let j = 0; j < segV; j++) {
        for (let i = 0; i < segU; i++) {
          const a = base + j * (segU + 1) + i;
          const b = a + 1;
          const c = a + segU + 1;
          const d = c + 1;
          idx.push(a, c, b, b, c, d);
        }
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const mat = new THREE.ShaderMaterial({
      uniforms: { uIntensity: { value: 0 }, uTime: { value: 0 } },
      vertexShader: VAPOR_VERT,
      fragmentShader: VAPOR_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.disposables.push(geo, mat);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.renderOrder = 4;
    mesh.frustumCulled = false;
    mesh.userData.noEnvelope = true;
    parent.add(mesh);
    return mat;
  }

  /**
   * Partition straddling & interior triangles of merged GLB meshes along exact convex hinge planes
   * into independent pivoted `THREE.Group` parts without holes or jagged borders.
   */
  private carveAirframeParts(
    model: THREE.Object3D,
    specs: SlicePartSpec[],
    targetParent: THREE.Group,
  ): Map<string, CarvedPart> {
    const out = new Map<string, CarvedPart>();
    if (!specs.length) return out;
    this.root.updateMatrixWorld(true);
    const toJet = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const meshes: THREE.Mesh[] = [];
    model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && m.visible) meshes.push(m);
    });

    const states = new Map<
      THREE.Mesh,
      {
        tris: TriVert[][];
        dirty: boolean;
        invM: THREE.Matrix4;
        invNormalM: THREE.Matrix3;
        matName: string;
        mat: THREE.Material | THREE.Material[];
      }
    >();

    for (const spec of specs) {
      const g = new THREE.Group();
      g.position.copy(spec.pivot);
      targetParent.add(g);
      if (spec.addHingeSpar) {
        const s = spec.addHingeSpar;
        const len = s.start.distanceTo(s.end);
        const sparGeo = new THREE.CylinderGeometry(s.radius, s.radius, len, 8);
        const sparMat = new THREE.MeshStandardMaterial({ color: 0x1a1e24, roughness: 0.78, metalness: 0.5 });
        this.disposables.push(sparGeo, sparMat);
        const spar = new THREE.Mesh(sparGeo, sparMat);
        const mid = new THREE.Vector3().addVectors(s.start, s.end).multiplyScalar(0.5).sub(spec.pivot);
        const dir = new THREE.Vector3().subVectors(s.end, s.start).normalize();
        spar.position.copy(mid);
        spar.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
        g.add(spar);
      }
      out.set(spec.id, { id: spec.id, group: g, triangleCount: 0 });
    }

    const triBox = new THREE.Box3();
    for (const mesh of meshes) {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const matName = mats[0]?.name ?? '';
      const relevant = specs.filter((sp) => !sp.materialPrefixes || sp.materialPrefixes.some((p) => matName.startsWith(p)));
      if (!relevant.length) continue;

      const geo = mesh.geometry;
      const pos = geo.attributes.position;
      if (!pos) continue;
      const nor = geo.attributes.normal;
      const uv = geo.attributes.uv;
      const restPosAttr = geo.attributes.aRestPos;
      const restNorAttr = geo.attributes.aRestNormal;
      const idx = geo.index;

      const m = new THREE.Matrix4().multiplyMatrices(toJet, mesh.matrixWorld);
      const normalM = new THREE.Matrix3().getNormalMatrix(m);
      const invM = new THREE.Matrix4().copy(m).invert();
      const invNormalM = new THREE.Matrix3().getNormalMatrix(invM);

      // Quick mesh AABB reject in jet space
      if (!geo.boundingBox) geo.computeBoundingBox();
      const meshJetBox = geo.boundingBox!.clone().applyMatrix4(m);
      const activeSpecs = relevant.filter((sp) => !sp.bounds || meshJetBox.intersectsBox(sp.bounds));
      if (!activeSpecs.length) continue;

      const cnt = idx ? idx.count : pos.count;
      const tris: TriVert[][] = [];
      for (let t = 0; t < cnt; t += 3) {
        const tri: TriVert[] = [];
        for (let k = 0; k < 3; k++) {
          const vi = idx ? idx.getX(t + k) : t + k;
          const p = new THREE.Vector3().fromBufferAttribute(pos, vi).applyMatrix4(m);
          const n = nor
            ? new THREE.Vector3().fromBufferAttribute(nor, vi).applyMatrix3(normalM).normalize()
            : new THREE.Vector3(0, 1, 0);
          tri.push({
            p,
            n,
            u: uv ? new THREE.Vector2(uv.getX(vi), uv.getY(vi)) : new THREE.Vector2(),
            rp: restPosAttr ? new THREE.Vector3().fromBufferAttribute(restPosAttr, vi) : p.clone(),
            rn: restNorAttr ? new THREE.Vector3().fromBufferAttribute(restNorAttr, vi).normalize() : n.clone(),
          });
        }
        tris.push(tri);
      }

      const st = { tris, dirty: false, invM, invNormalM, matName, mat: mesh.material };
      states.set(mesh, st);

      for (const spec of activeSpecs) {
        const entry = out.get(spec.id)!;
        const captured: TriVert[][] = [];
        const remainder: TriVert[][] = [];

        for (const tri of st.tris) {
          if (spec.bounds) {
            triBox.makeEmpty();
            triBox.expandByPoint(tri[0].p).expandByPoint(tri[1].p).expandByPoint(tri[2].p);
            if (!triBox.intersectsBox(spec.bounds)) {
              remainder.push(tri);
              continue;
            }
          }

          let allOut = false;
          let allIn = true;
          for (const pl of spec.planes) {
            let anyIn = false;
            for (let k = 0; k < 3; k++) {
              const d = pl.normal.dot(tri[k].p) - pl.dist;
              if (d >= -1e-5) anyIn = true;
              if (d < 1e-5) allIn = false;
            }
            if (!anyIn) {
              allOut = true;
              break;
            }
          }

          if (allOut) {
            remainder.push(tri);
            continue;
          }
          if (allIn) {
            captured.push(tri);
            continue;
          }

          // Straddler: sequential convex half-space partition cleanly into captured vs remainder
          let cur: TriVert[][] = [tri];
          for (const pl of spec.planes) {
            const nextCur: TriVert[][] = [];
            for (const sub of cur) {
              const { inside, outside } = splitPolygonHalfSpace(sub, pl);
              if (outside.length >= 3) pushPolygonFan(outside, remainder);
              if (inside.length >= 3) pushPolygonFan(inside, nextCur);
            }
            cur = nextCur;
            if (!cur.length) break;
          }
          for (const c of cur) captured.push(c);
        }

        if (captured.length) {
          st.tris = remainder;
          st.dirty = true;
          const outP: number[] = [];
          const outN: number[] = [];
          const outU: number[] = [];
          const outRP: number[] = [];
          const outRN: number[] = [];
          for (const tri of captured) {
            for (let k = 0; k < 3; k++) {
              outP.push(tri[k].p.x - spec.pivot.x, tri[k].p.y - spec.pivot.y, tri[k].p.z - spec.pivot.z);
              outN.push(tri[k].n.x, tri[k].n.y, tri[k].n.z);
              outU.push(tri[k].u.x, tri[k].u.y);
              outRP.push(tri[k].rp.x, tri[k].rp.y, tri[k].rp.z);
              outRN.push(tri[k].rn.x, tri[k].rn.y, tri[k].rn.z);
            }
          }
          const partGeo = new THREE.BufferGeometry();
          partGeo.setAttribute('position', new THREE.Float32BufferAttribute(outP, 3));
          partGeo.setAttribute('normal', new THREE.Float32BufferAttribute(outN, 3));
          partGeo.setAttribute('uv', new THREE.Float32BufferAttribute(outU, 2));
          partGeo.setAttribute('aRestPos', new THREE.Float32BufferAttribute(outRP, 3));
          partGeo.setAttribute('aRestNormal', new THREE.Float32BufferAttribute(outRN, 3));
          if (!nor) partGeo.computeVertexNormals();
          const pm = new THREE.Mesh(partGeo, mesh.material);
          pm.castShadow = pm.receiveShadow = true;
          pm.frustumCulled = false;
          entry.group.add(pm);
          entry.triangleCount += captured.length;
          this.airframeDisposables.push(partGeo);
        }
      }
    }

    // Write back compacted remainder geometries once per touched source mesh
    for (const [mesh, st] of states) {
      if (!st.dirty) continue;
      const outP: number[] = [];
      const outN: number[] = [];
      const outU: number[] = [];
      const outRP: number[] = [];
      const outRN: number[] = [];
      const lp = new THREE.Vector3();
      const ln = new THREE.Vector3();
      for (const tri of st.tris) {
        for (let k = 0; k < 3; k++) {
          lp.copy(tri[k].p).applyMatrix4(st.invM);
          ln.copy(tri[k].n).applyMatrix3(st.invNormalM).normalize();
          outP.push(lp.x, lp.y, lp.z);
          outN.push(ln.x, ln.y, ln.z);
          outU.push(tri[k].u.x, tri[k].u.y);
          outRP.push(tri[k].rp.x, tri[k].rp.y, tri[k].rp.z);
          outRN.push(tri[k].rn.x, tri[k].rn.y, tri[k].rn.z);
        }
      }
      const nextGeo = new THREE.BufferGeometry();
      nextGeo.setAttribute('position', new THREE.Float32BufferAttribute(outP, 3));
      nextGeo.setAttribute('normal', new THREE.Float32BufferAttribute(outN, 3));
      nextGeo.setAttribute('uv', new THREE.Float32BufferAttribute(outU, 2));
      nextGeo.setAttribute('aRestPos', new THREE.Float32BufferAttribute(outRP, 3));
      nextGeo.setAttribute('aRestNormal', new THREE.Float32BufferAttribute(outRN, 3));
      mesh.geometry.dispose();
      mesh.geometry = nextGeo;
      this.airframeDisposables.push(nextGeo);
    }
    return out;
  }

  /** Build a flush 3-screen `dynamic_mfd` cluster & bezel frames inside the Su-30MKK front cockpit. */
  private buildSu30MfdCluster(parent: THREE.Group): void {
    const pos: number[] = [];
    const nor: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];

    const bezelMat = new THREE.MeshStandardMaterial({ color: 0x11151b, roughness: 0.65, metalness: 0.45 });
    const screenMat = new THREE.MeshStandardMaterial({
      color: 0x0a0f0d,
      roughness: 0.12,
      emissive: 0x0b2416,
      emissiveIntensity: 1,
    });
    screenMat.name = 'dynamic_mfd';
    this.disposables.push(bezelMat, screenMat);

    // Exact atlas rectangles matching MfdDisplays.ts SLOT_RECTS (1024x1024 top-left -> Three.js bottom-left V = 1 - y/1024)
    const slots = [
      {
        cx: -0.215,
        cy: 0.785,
        cz: -8.47,
        w: 0.156,
        h: 0.1195,
        rx: -0.18,
        ry: 0.1,
        u0: 8 / 1024,
        u1: 504 / 1024,
        vTop: 1 - 66 / 1024,
        vBot: 1 - 446 / 1024,
      },
      {
        cx: 0.0,
        cy: 0.835,
        cz: -8.296,
        w: 0.128,
        h: 0.166,
        rx: -0.17,
        ry: 0.0,
        u0: 66 / 1024,
        u1: 450 / 1024,
        vTop: 1 - 520 / 1024,
        vBot: 1 - 1020 / 1024,
      },
      {
        cx: 0.215,
        cy: 0.785,
        cz: -8.47,
        w: 0.156,
        h: 0.1195,
        rx: -0.18,
        ry: -0.1,
        u0: 520 / 1024,
        u1: 1016 / 1024,
        vTop: 1 - 578 / 1024,
        vBot: 1 - 958 / 1024,
      },
    ];

    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const n = new THREE.Vector3();

    for (const s of slots) {
      euler.set(s.rx, s.ry, 0, 'YXZ');
      q.setFromEuler(euler);
      n.set(0, 0, 1).applyQuaternion(q).normalize();

      // Matte anodized bezel backing behind the glass
      const bGeo = new THREE.BoxGeometry(s.w + 0.016, s.h + 0.016, 0.014);
      this.disposables.push(bGeo);
      const bezel = new THREE.Mesh(bGeo, bezelMat);
      bezel.quaternion.copy(q);
      bezel.position.set(s.cx, s.cy, s.cz).addScaledVector(n, -0.008);
      parent.add(bezel);

      const hw = s.w * 0.5;
      const hh = s.h * 0.5;
      const base = pos.length / 3;
      const corners: Array<[number, number, number, number]> = [
        [-hw, hh, s.u0, s.vTop],
        [hw, hh, s.u1, s.vTop],
        [-hw, -hh, s.u0, s.vBot],
        [hw, -hh, s.u1, s.vBot],
      ];
      for (const [lx, ly, cu, cv] of corners) {
        p.set(lx, ly, 0).applyQuaternion(q).add(new THREE.Vector3(s.cx, s.cy, s.cz));
        pos.push(p.x, p.y, p.z);
        nor.push(n.x, n.y, n.z);
        uv.push(cu, cv);
      }
      // CCW winding facing +Z (pilot)
      idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
    }

    const screenGeo = new THREE.BufferGeometry();
    screenGeo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    screenGeo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    screenGeo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    screenGeo.setIndex(idx);
    this.disposables.push(screenGeo);

    const mesh = new THREE.Mesh(screenGeo, screenMat);
    mesh.name = 'Su30DynamicMfd';
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    parent.add(mesh);
  }

  /**
   * Build a single-draw-call live standby avionics & annunciator cluster (`dynamic_standby` material)
   * fitted flush into the upper glareshield & engine gauge bezels of both JAS 39 Gripen and Su-30MKK.
   *
   * Atlas layout (4x2 tiles, flipY = false -> v=0 top, v=1 bottom):
   *  - (0, 0): Speedometer (IAS knots / km/h + Mach + Vne barber pole)
   *  - (1, 0): Standby Artificial Horizon (ADI pitch/roll ball + slip ball)
   *  - (2, 0): Barometric / Radar Altimeter (dual needles + digital AGL/MSL)
   *  - (3, 0): VSI + G-Meter (climb/sink rate + live G & peak-G bug)
   *  - (0, 1): Engine N1 RPM % + AB Stage
   *  - (1, 1): Engine EGT °C + Fuel %
   *  - (2, 1): AoA Indexer (▼ ○ ▲) + Mach/AoA/FBW strip
   *  - (3, 1): Master Warning / Caution / GPWS / Gear / Airbrake Annunciator Matrix
   */
  private buildStandbyCluster(parent: THREE.Group, id: 'gripen' | 'su30'): void {
    const pos: number[] = [];
    const nor: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];

    const bezelMat = new THREE.MeshStandardMaterial({
      color: 0x101317,
      roughness: 0.86,
      metalness: 0.24,
      envMapIntensity: 0.28,
    });
    const faceMat = new THREE.MeshStandardMaterial({
      color: 0x050a08,
      roughness: 0.16,
      emissive: 0x06160e,
      emissiveIntensity: 1,
      envMapIntensity: 0.15,
    });
    faceMat.name = 'dynamic_standby';
    this.disposables.push(bezelMat, faceMat);

    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const n = new THREE.Vector3();
    const ctr = new THREE.Vector3();

    const addDial = (
      cx: number,
      cy: number,
      cz: number,
      radius: number,
      rx: number,
      ry: number,
      col: number,
      row: number,
      addBezelRing: boolean,
    ): void => {
      euler.set(rx, ry, 0, 'YXZ');
      q.setFromEuler(euler);
      n.set(0, 0, 1).applyQuaternion(q).normalize();
      ctr.set(cx, cy, cz);

      if (addBezelRing) {
        const ringGeo = new THREE.TorusGeometry(radius * 1.04, radius * 0.09, 8, 28);
        this.disposables.push(ringGeo);
        const ring = new THREE.Mesh(ringGeo, bezelMat);
        ring.position.copy(ctr).addScaledVector(n, 0.001);
        ring.quaternion.copy(q);
        ring.frustumCulled = false;
        parent.add(ring);
      }

      const segs = 28;
      const base = pos.length / 3;
      const uMid = (col + 0.5) * 0.25;
      const vMid = (row + 0.5) * 0.5;
      // Center vertex
      pos.push(ctr.x, ctr.y, ctr.z);
      nor.push(n.x, n.y, n.z);
      uv.push(uMid, vMid);

      for (let k = 0; k < segs; k++) {
        const a = (k / segs) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        p.set(ca * radius, sa * radius, 0).applyQuaternion(q).add(ctr);
        pos.push(p.x, p.y, p.z);
        nor.push(n.x, n.y, n.z);
        // flipY = false: +Y (up) maps to smaller v
        uv.push((col + 0.5 + 0.485 * ca) * 0.25, (row + 0.5 - 0.485 * sa) * 0.5);
      }
      for (let k = 0; k < segs; k++) {
        const next = (k + 1) % segs;
        idx.push(base, base + 1 + k, base + 1 + next);
      }
    };

    const addPod = (
      cx: number,
      cy: number,
      cz: number,
      w: number,
      h: number,
      rx: number,
      ry: number,
      col: number,
      row: number,
    ): void => {
      euler.set(rx, ry, 0, 'YXZ');
      q.setFromEuler(euler);
      n.set(0, 0, 1).applyQuaternion(q).normalize();
      ctr.set(cx, cy, cz);

      const bGeo = new THREE.BoxGeometry(w + 0.006, h + 0.006, 0.008);
      this.disposables.push(bGeo);
      const bezel = new THREE.Mesh(bGeo, bezelMat);
      bezel.quaternion.copy(q);
      bezel.position.copy(ctr).addScaledVector(n, -0.0045);
      bezel.frustumCulled = false;
      parent.add(bezel);

      const hw = w * 0.5;
      const hh = h * 0.5;
      const u0 = col * 0.25 + 0.004;
      const u1 = (col + 1) * 0.25 - 0.004;
      const vTop = row * 0.5 + 0.008;
      const vBot = (row + 1) * 0.5 - 0.008;
      const base = pos.length / 3;
      const corners: Array<[number, number, number, number]> = [
        [-hw, hh, u0, vTop],
        [hw, hh, u1, vTop],
        [-hw, -hh, u0, vBot],
        [hw, -hh, u1, vBot],
      ];
      for (const [lx, ly, cu, cv] of corners) {
        p.set(lx, ly, 0).applyQuaternion(q).add(ctr);
        pos.push(p.x, p.y, p.z);
        nor.push(n.x, n.y, n.z);
        uv.push(cu, cv);
      }
      idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
    };

    if (id === 'gripen') {
      // Exact jet-space positions measured from gripen.glb sw_gauge_* meshes (rx = -0.142 rad upper, -0.24 rad lower)
      addDial(-0.2125, 0.3027, -5.1745, 0.0298, -0.142, 0, 0, 0, false); // Speedometer (sw_gauge_speed_1400)
      addDial(-0.1438, 0.3027, -5.1725, 0.0285, -0.142, 0, 1, 0, false); // Artificial Horizon (sw_gauge_aviahorizon)
      addDial(0.1453, 0.3027, -5.1745, 0.0298, -0.142, 0, 3, 0, false); // VSI + G-Meter (sw_gauge_gyrocompass)
      addDial(0.2125, 0.3027, -5.1735, 0.0298, -0.142, 0, 2, 0, false); // Baro / Radar Altimeter (sw_gauge_altimeter)
      addDial(0.3025, 0.0562, -5.1165, 0.0195, -0.24, 0, 0, 1, false); // Engine N1 RPM (sw_gauge_rpm)
      addDial(0.3534, 0.0562, -5.1165, 0.0195, -0.24, 0, 1, 1, false); // Engine EGT / Fuel (sw_gauge_exhaust_temp)
      // Left & right glareshield corner pods: AoA Indexer + Master Caution / GPWS Annunciator Matrix
      addPod(-0.272, 0.301, -5.171, 0.036, 0.054, -0.142, 0.06, 2, 1);
      addPod(0.272, 0.301, -5.171, 0.036, 0.054, -0.142, -0.06, 3, 1);
    } else {
      // Su-30MKK upper glareshield standby cluster aligned above buildSu30MfdCluster
      addDial(-0.252, 0.892, -8.444, 0.031, -0.18, 0.1, 0, 0, true); // Speedometer
      addDial(-0.178, 0.892, -8.436, 0.031, -0.18, 0.08, 1, 0, true); // Artificial Horizon
      addDial(0.178, 0.892, -8.436, 0.031, -0.18, -0.08, 3, 0, true); // VSI + G-Meter
      addDial(0.252, 0.892, -8.444, 0.031, -0.18, -0.1, 2, 0, true); // Baro / Radar Altimeter
      addDial(0.326, 0.805, -8.442, 0.024, -0.18, -0.12, 0, 1, true); // Engine N1 RPM
      addDial(0.326, 0.742, -8.430, 0.024, -0.18, -0.12, 1, 1, true); // Engine EGT / Fuel
      // AoA Indexer & Master Caution / Warning Annunciator Matrix flanking HUD combiner
      addPod(-0.118, 0.962, -8.352, 0.038, 0.060, -0.14, 0.08, 2, 1);
      addPod(0.118, 0.962, -8.352, 0.044, 0.060, -0.14, -0.08, 3, 1);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    this.disposables.push(geo);

    const mesh = new THREE.Mesh(geo, faceMat);
    mesh.name = id === 'gripen' ? 'GripenStandbyCluster' : 'Su30StandbyCluster';
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;
    parent.add(mesh);
  }

  /** Slice articulated GLB control surfaces, wire TVC/iris, airbrakes, landing gear, and vapor sheets. */
  private setupLoadedRig(model: THREE.Object3D, anchors: AirframeAnchors): void {
    this.loadedExtras.clear();
    const rig = this.createEmptyRig();
    const id = this.airframeId;
    if (id === 'b2') {
      // B-2 Spirit uses recessed dorsal stealth exhaust troughs (no protruding fighter AB cones)
      // and its own native animated 10-wheel gear & split drag-rudders/elevons inside b2_spirit.glb.
      for (let i = 0; i < this.tvcAnchors.length; i++) {
        this.tvcAnchors[i].visible = false;
        if (this.plumes[i]) this.plumes[i].visible = false;
        if (this.nozzleFaces[i]) this.nozzleFaces[i].visible = false;
      }
      rig.vaporMat = this.buildWingVapor(this.loadedExtras, [
        new THREE.Vector3(3.2, 0.52, -7.8),
        new THREE.Vector3(24.5, 0.16, 6.6),
        new THREE.Vector3(22.2, 0.14, 9.8),
        new THREE.Vector3(5.8, 0.42, 7.6),
      ]);
      this.baseWingtips[0].copy(this.wingtips[0]);
      this.baseWingtips[1].copy(this.wingtips[1]);
      this.rig = rig;
      return;
    }
    const single = anchors.nozzles.length === 1;

    // Position TVC anchors & move plumes/faces cleanly under them so exhaust gimbal tracks nozzles
    const tvcPivotsZ = id === 'gripen' ? 4.86 : 5.82;
    this.nozzles.forEach((n, i) => {
      const anchor = this.tvcAnchors[i];
      const kestrelNz = anchor.getObjectByName(`kestrel_nozzle_${i}`);
      if (kestrelNz) kestrelNz.visible = false;
      const kestrelIris = anchor.getObjectByName(`kestrel_iris_${i}`);
      if (kestrelIris) kestrelIris.visible = false;
      const kestrelTurb = anchor.getObjectByName(`kestrel_turbine_${i}`);
      if (kestrelTurb) kestrelTurb.visible = false;
      anchor.position.set(n.x, n.y, tvcPivotsZ);
      anchor.quaternion.identity();
      const active = !(single && i > 0);
      anchor.visible = active;
      const dz = n.z - tvcPivotsZ;
      const p = this.plumes[i];
      if (p) {
        p.position.set(0, 0, dz);
        p.visible = active;
      }
      const f = this.nozzleFaces[i];
      if (f) {
        // Seat inner combustion glow disc cleanly BEHIND the spinning 18-blade turbine rotor so
        // metallic blades and dark titanium liner read with crisp depth during dry cruise!
        f.position.set(0, 0, Math.max(0.02, dz - anchors.nozzleRadiusM * 1.18));
        f.scale.setScalar((anchors.nozzleRadiusM * 0.76) / 0.42);
        f.visible = active;
      }
    });

    const specs: SlicePartSpec[] = [];
    const pass2Specs: SlicePartSpec[] = [];
    const up = new THREE.Vector3(0, 1, 0);
    const axisBind = new Map<string, { role: 'canard' | 'flap' | 'aileron' | 'slat' | 'stab' | 'rudder' | 'tvc' | 'flex'; side: 0 | 1; axis: THREE.Vector3; sign: number }>();

    if (id === 'gripen') {
      const gMat = ['saab_jas39a_aircraft_normal_detail'];
      for (const side of [0, 1] as const) {
        const s = side === 0 ? -1 : 1;
        const canId = `canard_${side}`;
        specs.push({
          id: canId,
          pivot: new THREE.Vector3(s * 0.74, 0.21, -2.62),
          planes: [makeAxisPlane('x', s * 0.735, s > 0)],
          materialPrefixes: gMat,
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 0.72 : -2.25, -0.08, -4.18),
            new THREE.Vector3(s > 0 ? 2.25 : -0.72, 0.44, -1.42),
          ),
        });
        axisBind.set(canId, { role: 'canard', side, axis: new THREE.Vector3(1, 0, 0), sign: 1 });

        const fA = new THREE.Vector3(s * 0.85, -0.14, 1.82);
        const fB = new THREE.Vector3(s * 2.03, -0.15, 1.88);
        const flapId = `flap_${side}`;
        specs.push({
          id: flapId,
          pivot: fA.clone().lerp(fB, 0.5),
          planes: [
            makeClipPlaneFromPoints(fA, fB, up, new THREE.Vector3(s * 1.4, -0.15, 2.45)),
            makeAxisPlane('x', s > 0 ? 0.85 : -2.03, true),
            makeAxisPlane('x', s > 0 ? 2.03 : -0.85, false),
            makeAxisPlane('y', -0.37, true),
            makeAxisPlane('y', 0.08, false),
          ],
          materialPrefixes: gMat,
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 0.82 : -2.07, -0.4, 1.7),
            new THREE.Vector3(s > 0 ? 2.07 : -0.82, 0.12, 2.68),
          ),
          addHingeSpar: { start: fA, end: fB, radius: 0.018 },
        });
        const fAxis = new THREE.Vector3().subVectors(side === 1 ? fB : fA, side === 1 ? fA : fB).normalize();
        axisBind.set(flapId, { role: 'flap', side, axis: fAxis, sign: 1 });

        const aA = new THREE.Vector3(s * 2.03, -0.16, 1.88);
        const aB = new THREE.Vector3(s * 3.48, -0.18, 2.02);
        const ailId = `aileron_${side}`;
        specs.push({
          id: ailId,
          pivot: aA.clone().lerp(aB, 0.5),
          planes: [
            makeClipPlaneFromPoints(aA, aB, up, new THREE.Vector3(s * 2.75, -0.17, 2.55)),
            makeAxisPlane('x', s > 0 ? 2.03 : -3.48, true),
            makeAxisPlane('x', s > 0 ? 3.48 : -2.03, false),
            makeAxisPlane('y', -0.38, true),
            makeAxisPlane('y', 0.06, false),
          ],
          materialPrefixes: gMat,
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 2.0 : -3.52, -0.42, 1.75),
            new THREE.Vector3(s > 0 ? 3.52 : -2.0, 0.1, 2.68),
          ),
          addHingeSpar: { start: aA, end: aB, radius: 0.016 },
        });
        const aAxis = new THREE.Vector3().subVectors(side === 1 ? aB : aA, side === 1 ? aA : aB).normalize();
        axisBind.set(ailId, { role: 'aileron', side, axis: aAxis, sign: 1 });

        // Gripen leading-edge droop elevons / slats on BOTH delta wing leading edges
        const slA = new THREE.Vector3(s * 1.05, -0.11, -0.95);
        const slB = new THREE.Vector3(s * 3.35, -0.18, 1.38);
        const slatId = `slat_${side}`;
        specs.push({
          id: slatId,
          pivot: slA.clone().lerp(slB, 0.5),
          planes: [
            makeClipPlaneFromPoints(slA, slB, up, new THREE.Vector3(s * 2.5, -0.14, -0.35)),
            makeAxisPlane('x', s > 0 ? 1.02 : -3.40, true),
            makeAxisPlane('x', s > 0 ? 3.40 : -1.02, false),
            makeAxisPlane('y', -0.34, true),
            makeAxisPlane('y', 0.14, false),
          ],
          materialPrefixes: gMat,
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 1.0 : -3.45, -0.38, -1.55),
            new THREE.Vector3(s > 0 ? 3.45 : -1.0, 0.18, 1.65),
          ),
        });
        axisBind.set(slatId, {
          role: 'slat',
          side,
          axis: new THREE.Vector3().subVectors(side === 1 ? slB : slA, side === 1 ? slA : slB).normalize(),
          sign: 1,
        });

        pass2Specs.push({
          id: `flex_${side}`,
          pivot: new THREE.Vector3(s * 2.03, -0.16, 1.3),
          planes: [makeAxisPlane('x', s * 2.03, s > 0)],
          materialPrefixes: ['saab_jas39a_aircraft_normal_detail', 'lau_7', 'bol_451_container'],
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 2.0 : -4.15, -0.78, -0.8),
            new THREE.Vector3(s > 0 ? 4.15 : -2.0, 0.22, 3.72),
          ),
        });
      }

      const rA = new THREE.Vector3(0, 1.02, 3.74);
      const rB = new THREE.Vector3(0, 2.52, 4.18);
      specs.push({
        id: 'rudder_0',
        pivot: rA.clone().lerp(rB, 0.5),
        planes: [
          makeClipPlaneFromPoints(rA, rB, new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1.8, 4.5)),
          makeAxisPlane('y', 1.02, true),
          makeAxisPlane('y', 2.54, false),
          makeAxisPlane('x', -0.14, true),
          makeAxisPlane('x', 0.14, false),
        ],
        materialPrefixes: gMat,
        bounds: new THREE.Box3(new THREE.Vector3(-0.16, 0.98, 3.68), new THREE.Vector3(0.16, 2.58, 4.75)),
        addHingeSpar: { start: rA, end: rB, radius: 0.018 },
      });
      axisBind.set('rudder_0', { role: 'rudder', side: 0, axis: new THREE.Vector3().subVectors(rB, rA).normalize(), sign: 1 });

      specs.push({
        id: 'tvc_0',
        pivot: new THREE.Vector3(0, 0, tvcPivotsZ),
        planes: [makeAxisPlane('z', tvcPivotsZ, true)],
        materialPrefixes: gMat,
        bounds: new THREE.Box3(new THREE.Vector3(-0.48, -0.48, tvcPivotsZ - 0.05), new THREE.Vector3(0.48, 0.48, 5.55)),
      });
    } else {
      // Su-30MKK
      const sMat = ['0c5b', '1718', 'a04b'];
      for (const side of [0, 1] as const) {
        const s = side === 0 ? -1 : 1;
        const fA = new THREE.Vector3(s * 2.35, -0.01, 2.28);
        const fB = new THREE.Vector3(s * 4.82, -0.02, 2.66);
        const flapId = `flap_${side}`;
        specs.push({
          id: flapId,
          pivot: fA.clone().lerp(fB, 0.5),
          planes: [
            makeClipPlaneFromPoints(fA, fB, up, new THREE.Vector3(s * 3.5, -0.02, 3.2)),
            makeAxisPlane('x', s > 0 ? 2.35 : -4.82, true),
            makeAxisPlane('x', s > 0 ? 4.82 : -2.35, false),
            makeAxisPlane('y', -0.24, true),
            makeAxisPlane('y', 0.2, false),
          ],
          materialPrefixes: sMat,
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 2.3 : -4.88, -0.28, 2.0),
            new THREE.Vector3(s > 0 ? 4.88 : -2.3, 0.25, 3.6),
          ),
          addHingeSpar: { start: fA, end: fB, radius: 0.022 },
        });
        axisBind.set(flapId, {
          role: 'flap',
          side,
          axis: new THREE.Vector3().subVectors(side === 1 ? fB : fA, side === 1 ? fA : fB).normalize(),
          sign: 1,
        });

        const aA = new THREE.Vector3(s * 5.18, -0.02, 2.75);
        const aB = new THREE.Vector3(s * 7.18, -0.01, 3.38);
        const ailId = `aileron_${side}`;
        specs.push({
          id: ailId,
          pivot: aA.clone().lerp(aB, 0.5),
          planes: [
            makeClipPlaneFromPoints(aA, aB, up, new THREE.Vector3(s * 6.2, -0.02, 3.8)),
            makeAxisPlane('x', s > 0 ? 5.18 : -7.22, true),
            makeAxisPlane('x', s > 0 ? 7.22 : -5.18, false),
            makeAxisPlane('y', -0.24, true),
            makeAxisPlane('y', 0.2, false),
          ],
          materialPrefixes: sMat,
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 5.14 : -7.28, -0.28, 2.55),
            new THREE.Vector3(s > 0 ? 7.28 : -5.14, 0.25, 4.25),
          ),
          addHingeSpar: { start: aA, end: aB, radius: 0.02 },
        });
        axisBind.set(ailId, {
          role: 'aileron',
          side,
          axis: new THREE.Vector3().subVectors(side === 1 ? aB : aA, side === 1 ? aA : aB).normalize(),
          sign: 1,
        });

        const slA = new THREE.Vector3(s * 2.65, 0.0, -1.35);
        const slB = new THREE.Vector3(s * 5.12, -0.01, 0.9);
        const slatId = `slat_${side}`;
        specs.push({
          id: slatId,
          pivot: slA.clone().lerp(slB, 0.5),
          planes: [
            makeClipPlaneFromPoints(slA, slB, up, new THREE.Vector3(s * 4.0, 0.0, -0.8)),
            makeAxisPlane('x', s > 0 ? 2.65 : -5.12, true),
            makeAxisPlane('x', s > 0 ? 5.12 : -2.65, false),
            makeAxisPlane('y', -0.2, true),
            makeAxisPlane('y', 0.22, false),
          ],
          materialPrefixes: sMat,
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 2.6 : -5.18, -0.24, -1.8),
            new THREE.Vector3(s > 0 ? 5.18 : -2.6, 0.25, 1.4),
          ),
        });
        axisBind.set(slatId, {
          role: 'slat',
          side,
          axis: new THREE.Vector3().subVectors(side === 1 ? slB : slA, side === 1 ? slA : slB).normalize(),
          sign: 1,
        });

        const stabId = `stab_${side}`;
        specs.push({
          id: stabId,
          pivot: new THREE.Vector3(s * 2.15, -0.46, 5.6),
          planes: [makeAxisPlane('x', s * 2.06, s > 0), makeAxisPlane('z', 4.2, true)],
          materialPrefixes: ['0c5b', 'a04b'],
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 2.04 : -5.08, -0.82, 4.18),
            new THREE.Vector3(s > 0 ? 5.08 : -2.04, 0.14, 7.42),
          ),
        });
        axisBind.set(stabId, { role: 'stab', side, axis: new THREE.Vector3(1, 0, 0), sign: 1 });

        // Su-30MKK twin vertical fin rudders (measured directly from su30mkk.glb):
        // Fin chord runs z = [2.60..4.53] at y=1.30 to z = [3.89..5.50] at y=3.12 (x = ±2.15).
        // Hinge sits cleanly INSIDE the fin at 74% chord (zero protruding hinge rod in empty sky!).
        const rA = new THREE.Vector3(s * 2.15, 1.30, 4.08);
        const rB = new THREE.Vector3(s * 2.15, 3.12, 5.06);
        const rudId = `rudder_${side}`;
        specs.push({
          id: rudId,
          pivot: rA.clone().lerp(rB, 0.5),
          planes: [
            makeClipPlaneFromPoints(rA, rB, new THREE.Vector3(1, 0, 0), new THREE.Vector3(s * 2.15, 2.2, 5.6)),
            makeAxisPlane('x', s * 2.15 - 0.18, true),
            makeAxisPlane('x', s * 2.15 + 0.18, false),
            makeAxisPlane('y', 1.30, true),
            makeAxisPlane('y', 3.12, false),
          ],
          materialPrefixes: ['0c5b', 'a04b'],
          bounds: new THREE.Box3(
            new THREE.Vector3(s * 2.15 - 0.24, 1.25, 3.95),
            new THREE.Vector3(s * 2.15 + 0.24, 3.18, 5.75),
          ),
        });
        axisBind.set(rudId, { role: 'rudder', side, axis: new THREE.Vector3().subVectors(rB, rA).normalize(), sign: 1 });

        specs.push({
          id: `tvc_${side}`,
          pivot: new THREE.Vector3(s * 1.22, -0.51, tvcPivotsZ),
          planes: [makeAxisPlane('z', tvcPivotsZ, true)],
          materialPrefixes: ['0c5b', 'a04b'],
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 0.55 : -1.88, -1.16, tvcPivotsZ - 0.05),
            new THREE.Vector3(s > 0 ? 1.88 : -0.55, 0.1, 6.92),
          ),
        });

        pass2Specs.push({
          id: `flex_${side}`,
          pivot: new THREE.Vector3(s * 5.16, -0.02, 2.15),
          planes: [makeAxisPlane('x', s * 5.16, s > 0)],
          bounds: new THREE.Box3(
            new THREE.Vector3(s > 0 ? 5.12 : -7.5, -0.45, -0.4),
            new THREE.Vector3(s > 0 ? 7.5 : -5.12, 0.25, 4.4),
          ),
        });
      }
    }

    const parts = this.carveAirframeParts(model, specs, this.loadedExtras);
    const flexParts = this.carveAirframeParts(model, pass2Specs, this.loadedExtras);

    for (const side of [0, 1] as const) {
      const fp = flexParts.get(`flex_${side}`);
      if (fp && fp.triangleCount > 0) rig.wingFlex[side] = fp.group;
    }

    for (const [partId, info] of axisBind) {
      const carved = parts.get(partId);
      if (!carved || carved.triangleCount === 0) continue;
      const hs: HingeSurface = { group: carved.group, axis: info.axis, sign: info.sign };
      if (info.role === 'canard') rig.canards[info.side] = hs;
      else if (info.role === 'flap') rig.flaps[info.side] = hs;
      else if (info.role === 'aileron') {
        const wf = rig.wingFlex[info.side];
        if (wf) {
          carved.group.position.sub(wf.position);
          wf.add(carved.group);
        }
        rig.ailerons[info.side] = hs;
      } else if (info.role === 'slat') rig.slats[info.side] = hs;
      else if (info.role === 'stab') rig.stabs[info.side] = hs;
      else if (info.role === 'rudder') rig.rudders.push(hs);
    }

    const activeCount = single ? 1 : 2;
    for (let i = 0; i < activeCount; i++) {
      const tvc = parts.get(`tvc_${i}`);
      if (tvc && tvc.triangleCount > 0) {
        tvc.group.position.set(0, 0, 0);
        this.tvcAnchors[i].add(tvc.group);
      }
      const dz = this.nozzles[i].z - tvcPivotsZ;
      // Inset Gripen's inner convergent-divergent iris petals cleanly INSIDE the GLB outer nozzle shroud
      // so zero boxy petals ever poke outside the tailcone lip!
      const irisRadius = id === 'gripen' ? anchors.nozzleRadiusM * 0.78 : anchors.nozzleRadiusM * 0.89;
      const irisLen = id === 'gripen' ? anchors.nozzleRadiusM * 0.66 : anchors.nozzleRadiusM * 0.90;
      const irisHingeZ = Math.max(0.06, dz - anchors.nozzleRadiusM * (id === 'gripen' ? 0.50 : 0.58));
      rig.irisPetals[i] = this.buildNozzleIris(this.tvcAnchors[i], irisRadius, irisLen, irisHingeZ);
      this.buildTurbineCore(
        rig,
        this.tvcAnchors[i],
        anchors.nozzleRadiusM * (id === 'gripen' ? 0.75 : 0.84),
        Math.max(0.04, dz - anchors.nozzleRadiusM * 0.88),
      );
    }

    // Airbrakes, spinning front intake compressor fans, retractable gear, and over-wing condensation vapor
    if (id === 'gripen') {
      this.buildIntakeFan(rig, this.loadedExtras, new THREE.Vector3(-0.66, -0.05, -1.65), 0.25, 'gripen_fan_0');
      this.buildIntakeFan(rig, this.loadedExtras, new THREE.Vector3(0.66, -0.05, -1.65), 0.25, 'gripen_fan_1');
      this.buildAirbrakeUnits(rig, this.loadedExtras, [
        { pos: new THREE.Vector3(-0.44, 0.04, 3.72), size: new THREE.Vector3(0.32, 0.04, 0.85), axis: new THREE.Vector3(0, 1, 0), maxRad: -0.68, bayColor: 0x101318, flapColor: 0x6c727a, tiltZ: 0.42 },
        { pos: new THREE.Vector3(0.44, 0.04, 3.72), size: new THREE.Vector3(0.32, 0.04, 0.85), axis: new THREE.Vector3(0, 1, 0), maxRad: 0.68, bayColor: 0x101318, flapColor: 0x6c727a, tiltZ: -0.42 },
      ]);
      rig.vaporMat = this.buildWingVapor(this.loadedExtras, [
        new THREE.Vector3(0.82, 0.04, -2.0),
        new THREE.Vector3(3.75, -0.1, 1.95),
        new THREE.Vector3(3.75, -0.1, 2.55),
        new THREE.Vector3(0.85, 0.04, 2.38),
      ]);
      this.buildStandbyCluster(this.loadedExtras, 'gripen');
    } else {
      this.buildIntakeFan(rig, this.loadedExtras, new THREE.Vector3(-1.24, -0.68, -2.55), 0.41, 'su30_fan_0');
      this.buildIntakeFan(rig, this.loadedExtras, new THREE.Vector3(1.24, -0.68, -2.55), 0.41, 'su30_fan_1');
      this.buildAirbrakeUnits(rig, this.loadedExtras, [
        { pos: new THREE.Vector3(0, 1.46, -4.3), size: new THREE.Vector3(0.96, 0.055, 1.75), axis: new THREE.Vector3(1, 0, 0), maxRad: -0.92, bayColor: 0x10141b, flapColor: 0x627488 },
      ]);
      rig.vaporMat = this.buildWingVapor(this.loadedExtras, [
        new THREE.Vector3(1.55, 0.22, -4.2),
        new THREE.Vector3(7.05, 0.04, 2.45),
        new THREE.Vector3(7.05, 0.04, 3.95),
        new THREE.Vector3(2.2, 0.12, 3.15),
      ]);
      if (id === 'su30') {
        this.buildSu30MfdCluster(this.loadedExtras);
        this.buildStandbyCluster(this.loadedExtras, 'su30');
      }
    }

    if (anchors.wheelAnchors) {
      this.buildGearRig(rig, this.loadedExtras, anchors.wheelAnchors);
    }

    this.baseWingtips[0].copy(this.wingtips[0]);
    this.baseWingtips[1].copy(this.wingtips[1]);
    this.rig = rig;
  }

  /** Smoothly animate all articulated surfaces, TVC nozzles, iris petals, airbrakes, gear and vapor. */
  private applyRigAnimation(dt: number, timeSec: number, visual?: JetVisualState): void {
    const rig = this.rig;
    const target = visual?.surfaces;
    const sm = rig.smooth;
    const kSurf = dt > 0 ? 1 - Math.exp(-16 * dt) : 1;
    const kSlow = dt > 0 ? 1 - Math.exp(-8 * dt) : 1;
    const damp = (cur: number, dst: number, k = kSurf): number => cur + (dst - cur) * k;

    sm.canardRad = damp(sm.canardRad, target?.canardRad ?? 0);
    sm.elevonLeftRad = damp(sm.elevonLeftRad, target?.elevonLeftRad ?? 0);
    sm.elevonRightRad = damp(sm.elevonRightRad, target?.elevonRightRad ?? 0);
    sm.flapLeftRad = damp(sm.flapLeftRad, target?.flapLeftRad ?? 0);
    sm.flapRightRad = damp(sm.flapRightRad, target?.flapRightRad ?? 0);
    sm.rudderRad = damp(sm.rudderRad, target?.rudderRad ?? 0);
    sm.tvcPitchLeftRad = damp(sm.tvcPitchLeftRad, target?.tvcPitchLeftRad ?? 0);
    sm.tvcPitchRightRad = damp(sm.tvcPitchRightRad, target?.tvcPitchRightRad ?? 0);
    sm.tvcYawLeftRad = damp(sm.tvcYawLeftRad, target?.tvcYawLeftRad ?? 0);
    sm.tvcYawRightRad = damp(sm.tvcYawRightRad, target?.tvcYawRightRad ?? 0);
    sm.slat = damp(sm.slat, target?.slat ?? 0, kSlow);
    sm.airbrake = damp(sm.airbrake, target?.airbrake ?? 0, kSlow);
    sm.gear = damp(sm.gear, target?.gear ?? 0, kSlow);
    sm.nozzleIris = damp(sm.nozzleIris, target?.nozzleIris ?? 0, kSlow);

    const gLoad = visual?.gLoad ?? 1;
    const flexTarget = THREE.MathUtils.clamp((gLoad - 1) * (this.airframeId === 'gripen' ? 0.0045 : 0.0075), -0.025, 0.07);
    rig.smoothFlexRad = damp(rig.smoothFlexRad, flexTarget, kSlow);
    const oleoTarget = visual?.onGround && sm.gear > 0.85 ? 0.06 : 0;
    rig.smoothOleoM = damp(rig.smoothOleoM, oleoTarget, kSurf);

    const rotHinge = (hs: HingeSurface | null, rad: number): void => {
      if (!hs) return;
      hs.group.quaternion.setFromAxisAngle(hs.axis, rad * hs.sign);
    };

    rotHinge(rig.canards[0], sm.canardRad);
    rotHinge(rig.canards[1], sm.canardRad);
    rotHinge(rig.flaps[0], sm.flapLeftRad);
    rotHinge(rig.flaps[1], sm.flapRightRad);
    rotHinge(rig.ailerons[0], sm.elevonLeftRad);
    rotHinge(rig.ailerons[1], sm.elevonRightRad);
    rotHinge(rig.stabs[0], sm.elevonLeftRad);
    rotHinge(rig.stabs[1], sm.elevonRightRad);
    rotHinge(rig.slats[0], -sm.slat * 0.34);
    rotHinge(rig.slats[1], -sm.slat * 0.34);
    for (const r of rig.rudders) rotHinge(r, sm.rudderRad);

    for (const side of [0, 1] as const) {
      const wf = rig.wingFlex[side];
      if (wf) wf.rotation.z = (side === 0 ? -1 : 1) * rig.smoothFlexRad;
      const tipShiftY = Math.sin(rig.smoothFlexRad) * (this.airframeId === 'gripen' ? 1.95 : 2.25);
      this.wingtips[side].copy(this.baseWingtips[side]);
      this.wingtips[side].y += tipShiftY;
      this.navLights[side]?.position.set(this.wingtips[side].x + (side === 0 ? -0.05 : 0.05), this.wingtips[side].y, this.wingtips[side].z);
    }

    // TVC nozzle 3D gimbal & 14-petal variable titanium iris
    const tvcP = [sm.tvcPitchLeftRad, sm.tvcPitchRightRad];
    const tvcY = [sm.tvcYawLeftRad, sm.tvcYawRightRad];
    const irisAng = THREE.MathUtils.lerp(0.24, -0.08, THREE.MathUtils.clamp(sm.nozzleIris, 0, 1));
    for (let i = 0; i < 2; i++) {
      const anch = rig.tvcPivots[i];
      if (!anch || !anch.visible) continue;
      // Rotate Y (+tvcYaw = right) then X (-tvcPitch = up)
      anch.rotation.order = 'YXZ';
      anch.rotation.set(-tvcP[i], tvcY[i], 0);
      for (const petal of rig.irisPetals[i]) petal.rotation.x = irisAng;
    }

    // Airbrake panels & telescoping hydraulic actuators (hide flush on GLB airframes when stowed)
    for (const ab of rig.airbrakes) {
      if (rig !== this.kestrelRig) ab.mount.visible = sm.airbrake > 0.015;
      const ang = ab.maxRad * sm.airbrake;
      ab.pivot.quaternion.setFromAxisAngle(ab.axis, ang);
      if (ab.piston) {
        this.tmpVecA.set(0, 0.02, ab.piston.baseLen * 1.1).applyQuaternion(ab.pivot.quaternion);
        const start = this.tmpVecB.copy(ab.piston.mesh.position);
        const dir = this.tmpVecA.sub(start);
        const dist = Math.max(0.05, dir.length());
        ab.piston.mesh.scale.set(1, 1, dist / ab.piston.baseLen);
        if (dist > 1e-4) {
          this.rigQuat.setFromUnitVectors(this.rigAxisZ, dir.normalize());
          ab.piston.mesh.quaternion.copy(this.rigQuat);
        }
      }
    }

    // Staged landing gear doors (0..0.32), strut swing (0.16..0.96), oleo shock + V-scissor torque links, wheel spin, nose steering
    const doorOpen = THREE.MathUtils.smoothstep(sm.gear, 0.0, 0.32);
    const strutOut = THREE.MathUtils.smoothstep(sm.gear, 0.16, 0.96);
    const groundSpd = visual?.groundSpeedMs ?? visual?.airspeedMps ?? 0;
    const onGroundNow = !!visual?.onGround && sm.gear > 0.85;
    for (const lg of rig.gear) {
      // Hide entire gear mount cleanly when stowed on GLB models so zero floating dark bay boxes show under retracted wings
      lg.mount.visible = rig === this.kestrelRig || sm.gear > 0.012;
      lg.strut.visible = sm.gear > 0.04;
      const retractAng = lg.retractRad * (1 - strutOut);
      if (lg.isNose) {
        lg.strut.quaternion.setFromAxisAngle(lg.retractAxis, retractAng);
      } else {
        // Blend cleanly from retracted angle into outward splay cant (deployCantZ) so wheels lock wide and flat
        const totalZ = lg.deployCantZ * strutOut + retractAng;
        lg.strut.quaternion.setFromAxisAngle(lg.retractAxis, totalZ);
      }

      const oleoStroke = rig.smoothOleoM * strutOut;
      lg.piston.position.y = lg.pistonBaseY + oleoStroke;
      if (lg.torqueUpper && lg.torqueLower) {
        const scAng = 0.46 + oleoStroke * 3.1;
        lg.torqueUpper.rotation.x = scAng;
        lg.torqueLower.rotation.x = -scAng;
      }
      if (lg.dragBrace) {
        lg.dragBrace.scale.y = THREE.MathUtils.lerp(0.32, 1.0, strutOut);
      }
      for (let d = 0; d < lg.doors.length; d++) {
        lg.doors[d].quaternion.setFromAxisAngle(lg.doorAxis, lg.doorSigns[d] * doorOpen * 1.48);
      }
      if (lg.isNose) lg.piston.rotation.y = -sm.rudderRad * 0.48 * strutOut;

      // Spin rubber tires proportionally to ground roll speed, coasting smoothly to a stop after takeoff
      if (onGroundNow) {
        lg.wheelSpinVel = groundSpd / Math.max(0.15, lg.wheelR);
      } else {
        lg.wheelSpinVel *= Math.exp(-2.4 * dt);
      }
      if (sm.gear < 0.25) lg.wheelSpinVel = 0;
      lg.wheelSpinRad = (lg.wheelSpinRad + lg.wheelSpinVel * dt) % (Math.PI * 200);
      lg.wheelSpinGroup.rotation.x = -lg.wheelSpinRad;
    }
    if (rig.taxiLight) rig.taxiLight.visible = sm.gear > 0.72;

    // Expose smoothed control deflections for telemetry/verification
    Object.assign(this.surfaceState, sm);

    // Over-wing/LERX condensation sheet driven by AoA/q/Mach in flight or interactive SHOCKWAVE / 9G peak pulse
    if (rig.vaporMat) {
      const absAoa = Math.abs(visual?.aoaDeg ?? 0);
      const rho = visual?.airDensity ?? 1;
      const qPa = visual?.qPa ?? 0;
      const mach = visual?.mach ?? 0;
      const aoaK = THREE.MathUtils.smoothstep(absAoa, 7.5, 21.0);
      const qK = THREE.MathUtils.clamp((qPa - 3200) / 14000, 0, 1);
      const transonic = 1 + 0.55 * Math.exp(-Math.pow((mach - 0.96) / 0.12, 2));
      const pulseVapor = Math.max(0, 1 - this.skinU.uSkinPulseAge.value / 1.45) * 0.68;
      rig.vaporMat.uniforms.uIntensity.value = THREE.MathUtils.clamp(Math.max(aoaK * qK * rho * transonic, pulseVapor), 0, 1);
      rig.vaporMat.uniforms.uTime.value = timeSec;
    }
  }

  /**
   * Cut a moving part (a stick, a throttle grip) out of the loaded airframe's merged meshes: every
   * triangle lying inside `box` (jet frame) moves into a new mesh hung from a pivot at `pivot`,
   * and is removed from the original. Returns the pivot to rotate, or null if nothing was found.
   */
  public extractPart(box: THREE.Box3, pivot: THREE.Vector3): THREE.Group | null {
    if (!this.airframe) return null;
    this.root.updateMatrixWorld(true);
    const toJet = new THREE.Matrix4().copy(this.root.matrixWorld).invert();
    const group = new THREE.Group();
    group.position.copy(pivot);
    const v = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const meshes: THREE.Mesh[] = [];
    this.airframe.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
    });
    for (const mesh of meshes) {
      const geo = mesh.geometry;
      const index = geo.index;
      const pos = geo.attributes.position;
      if (!index || !pos) continue;
      const m = new THREE.Matrix4().multiplyMatrices(toJet, mesh.matrixWorld);
      const normalM = new THREE.Matrix3().getNormalMatrix(m);
      const nor = geo.attributes.normal;
      const uv = geo.attributes.uv;
      const outP: number[] = [];
      const outN: number[] = [];
      const outU: number[] = [];
      for (let t = 0; t < index.count; t += 3) {
        let inside = true;
        for (let k = 0; k < 3; k++) {
          v[k].fromBufferAttribute(pos, index.getX(t + k)).applyMatrix4(m);
          if (!box.containsPoint(v[k])) inside = false;
        }
        if (!inside) continue;
        for (let k = 0; k < 3; k++) {
          const i = index.getX(t + k);
          outP.push(v[k].x - pivot.x, v[k].y - pivot.y, v[k].z - pivot.z);
          if (nor) {
            const n = new THREE.Vector3().fromBufferAttribute(nor, i).applyMatrix3(normalM).normalize();
            outN.push(n.x, n.y, n.z);
          }
          if (uv) outU.push(uv.getX(i), uv.getY(i));
        }
        // Collapse the triangle in the original (degenerate: drawn as nothing)
        const a = index.getX(t);
        index.setX(t + 1, a);
        index.setX(t + 2, a);
      }
      if (!outP.length) continue;
      index.needsUpdate = true;
      const part = new THREE.BufferGeometry();
      part.setAttribute('position', new THREE.Float32BufferAttribute(outP, 3));
      if (outN.length) part.setAttribute('normal', new THREE.Float32BufferAttribute(outN, 3));
      else part.computeVertexNormals();
      if (outU.length) part.setAttribute('uv', new THREE.Float32BufferAttribute(outU, 2));
      const pm = new THREE.Mesh(part, mesh.material);
      pm.castShadow = mesh.castShadow;
      pm.receiveShadow = mesh.receiveShadow;
      if (mesh.userData.noAO) pm.userData.noAO = true;
      pm.frustumCulled = false;
      group.add(pm);
      this.disposables.push(part);
    }
    if (!group.children.length) return null;
    this.root.add(group);
    return group;
  }

  /** The model could not load: fly the built-in airframe instead. */
  public showBuiltIn(): void {
    this.airframeId = 'kestrel';
    this.body.visible = true;
    this.root.visible = true;
    this.rig = this.kestrelRig;
    this.loadedExtras.clear();
    this.nozzles.forEach((n, i) => {
      const anchor = this.tvcAnchors[i];
      anchor.visible = true;
      anchor.position.set(n.x, n.y, n.z - 1.05);
      anchor.rotation.set(0, 0, 0);
      const kestrelNz = anchor.getObjectByName(`kestrel_nozzle_${i}`);
      if (kestrelNz) kestrelNz.visible = true;
      const kestrelIris = anchor.getObjectByName(`kestrel_iris_${i}`);
      if (kestrelIris) kestrelIris.visible = true;
      const kestrelTurb = anchor.getObjectByName(`kestrel_turbine_${i}`);
      if (kestrelTurb) kestrelTurb.visible = true;
      this.plumes[i]?.position.set(0, 0, 1.05);
      if (this.plumes[i]) this.plumes[i].visible = true;
      this.nozzleFaces[i]?.position.set(0, 0, 0.14);
      if (this.nozzleFaces[i]) this.nozzleFaces[i].visible = true;
    });
    this.baseWingtips[0].set(-5.45, -0.02, 4.4);
    this.baseWingtips[1].set(5.45, -0.02, 4.4);
    this.skinU.uAirframeType.value = 2;
    this.repositionSkinFX();
    this.syncSkinFXPalette();
    this.rebuildSolidEnvelope();
  }

  /** Build floating 3D Holo-Aura wing/spine crests, 3D Singularity Shockwave Shell, 3D lightning arcs & thermal spark field. */
  private setupSkinFX(): void {
    if (this.holoAuraGroup || this.emberPoints) return;

    const mythSpriteTex = this.getMythSpriteTexture();

    const HOLO_VERT = /* glsl */ `
      attribute float aRole;
      varying vec2 vUv;
      varying vec3 vLocalPos;
      varying float vRole;
      void main() {
        vUv = uv;
        vRole = aRole;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vLocalPos = wp.xyz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `;
    const HOLO_FRAG = /* glsl */ `
      uniform float uTime;
      uniform float uAB;
      uniform float uGLoad;
      uniform float uPulseAge;
      uniform float uScale;
      uniform float uSkinMode;
      uniform float uMythCharge;
      uniform float uMythRitual;
      uniform sampler2D uMythSpriteTex;
      uniform vec3 uAccent;
      uniform vec3 uCore;
      uniform vec3 uWorldTint;
      varying vec2 vUv;
      varying vec3 vLocalPos;
      varying float vRole;

      float ringBand(float r, float radius, float width) {
        return exp(-pow((r - radius) / width, 2.0));
      }

      vec2 holoRot2(vec2 p, float a) {
        float c = cos(a);
        float s = sin(a);
        return vec2(p.x * c - p.y * s, p.x * s + p.y * c);
      }

      vec3 sampleMythCell(vec2 uv01, float col, float rowTop) {
        if (uv01.x < 0.015 || uv01.x > 0.985 || uv01.y < 0.015 || uv01.y > 0.985) return vec3(0.0);
        vec2 cellMin = vec2(col * 0.25 + 0.008, (3.0 - rowTop) * 0.25 + 0.008);
        vec2 cellSize = vec2(0.25 - 0.016);
        // Strip black-floor compression noise so additive quad edges remain 100% invisible
        return max(texture2D(uMythSpriteTex, cellMin + uv01 * cellSize).rgb - vec3(0.05), vec3(0.0));
      }

      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float r = length(p);
        if (r > 1.0) discard;

        float gNorm = clamp((uGLoad - 1.0) / 8.0, 0.0, 1.0);
        float pulseFlash = exp(-uPulseAge * 1.6) * step(uPulseAge, 3.0);

        if (uSkinMode > 4.5) {
          // Myth x Machine: restrained crisp additive floating dorsal Roaring Lion + Storm-Rune halo (ZERO grey box / ZERO fuzzy blobs)
          float rFade = 1.0 - smoothstep(0.36, 0.49, length(vUv - 0.5));
          if (rFade < 0.005) discard;
          float spinSpeed = 0.42 + uMythCharge * 1.15 + uAB * 0.65 + uMythRitual * 0.95;
          vec2 uvMandala = holoRot2(p, -uTime * spinSpeed * 0.72) * 0.5 + 0.5;
          float breathe = 1.0 + 0.025 * sin(uTime * 2.4) + pulseFlash * 0.05;
          vec2 uvEmblem = (p / breathe) * 0.5 + 0.5;

          vec3 mandalaCol = sampleMythCell(uvMandala, 2.0, 2.0);
          vec3 lionCol = sampleMythCell(uvEmblem * 1.12 - 0.06, 0.0, 2.0);
          vec3 clean = mandalaCol * (0.42 + 0.25 * uMythCharge)
                     + lionCol * (0.72 + 0.35 * uMythCharge + 0.35 * uMythRitual);
          if (dot(clean, vec3(0.333)) * rFade < 0.015) discard;

          float chargeVis = clamp(0.32 + 0.22 * uMythCharge + 0.16 * uMythRitual + 0.14 * pulseFlash, 0.30, 0.55) * uScale * rFade;
          float flicker = 0.94 + 0.06 * sin(uTime * 22.0 + vRole * 9.0 + r * 5.0);
          vec3 outCol = clean * vec3(0.84, 0.56, 1.0) * chargeVis * flicker;
          gl_FragColor = vec4(outCol, 1.0);
          return;
        }

        float spin = uTime * (0.55 + uAB * 1.45 + gNorm * 1.25);
        float theta = atan(p.y, p.x);

        // Two depth-parallax offset layers for crisp hologram stereo separation
        vec2 pTop = p + vec2(sin(uTime * 0.9) * 0.014, cos(uTime * 0.7) * 0.014);
        float rTop = length(pTop);
        float thTop = atan(pTop.y, pTop.x);

        // Outer precision 24-tick aerospace telemetry dial
        float outerArc = ringBand(r, 0.86, 0.015);
        float ticks24 = smoothstep(0.55, 0.92, cos(theta * 24.0 + spin * 1.4));
        float outerDash = smoothstep(0.15, 0.55, sin(theta * 3.0 - spin * 1.1));

        // Counter-rotating dual middle reticle rings
        float midRingA = ringBand(rTop, 0.66, 0.014) * (0.45 + 0.55 * smoothstep(-0.1, 0.35, cos(thTop * 4.0 + spin * 1.8)));
        float midRingB = ringBand(r, 0.50, 0.012) * (0.45 + 0.55 * smoothstep(-0.2, 0.25, sin(theta * 6.0 - spin * 2.2)));

        // Rotating sweeping radar sector beam
        float sweepDiff = fract((theta - spin * 2.4) / 6.2831853);
        float sweepBeam = smoothstep(0.78, 1.0, sweepDiff) * smoothstep(0.18, 0.86, r) * (1.0 - smoothstep(0.84, 0.94, r));

        // Inner triangular chevron crest
        float tri = max(max(pTop.y * -0.95, abs(pTop.x) * 0.86 - pTop.y * 0.45), 0.0);
        float crest = smoothstep(0.27, 0.255, tri) * smoothstep(0.15, 0.175, tri);
        float centerCore = exp(-r * r * 24.0);

        float ringWave = ringBand(r, fract(uTime * 0.32 + uPulseAge * 0.85) * 0.95, 0.032) * (0.30 + 0.70 * pulseFlash);

        float alpha = outerArc * (0.45 + 0.55 * max(ticks24, outerDash))
                    + midRingA * 0.90
                    + midRingB * 0.80
                    + sweepBeam * 0.24
                    + crest * 0.78
                    + centerCore * 0.22
                    + ringWave * 0.55;

        alpha *= (0.58 + 0.42 * uAB + 0.32 * gNorm + 0.48 * pulseFlash) * uScale;
        alpha = clamp(alpha, 0.0, 0.95);
        if (alpha < 0.008) discard;

        vec3 tint = mix(uAccent, uWorldTint, 0.22);
        vec3 col = mix(tint * 1.5, uCore * 2.6, clamp(crest * 0.6 + centerCore * 0.8 + outerArc * ticks24 * 0.4 + pulseFlash * 0.5, 0.0, 1.0));
        gl_FragColor = vec4(col * alpha, alpha);
      }
    `;

    this.holoAuraMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uAB: { value: 0 },
        uGLoad: { value: 1 },
        uPulseAge: { value: 99 },
        uScale: { value: 1 },
        uSkinMode: this.skinU.uSkinMode,
        uMythCharge: this.skinU.uMythCharge,
        uMythRitual: this.skinU.uMythRitual,
        uMythSpriteTex: { value: mythSpriteTex },
        uAccent: { value: new THREE.Color(0xff6218) },
        uCore: { value: new THREE.Color(0xffcf54) },
        uWorldTint: { value: new THREE.Color(0x62b6ff) },
      },
      vertexShader: HOLO_VERT,
      fragmentShader: HOLO_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.disposables.push(this.holoAuraMat);

    const makeRoleQuadGeo = (roleVal: number): THREE.PlaneGeometry => {
      const geo = new THREE.PlaneGeometry(1, 1);
      geo.rotateX(-Math.PI / 2);
      const count = geo.attributes.position.count;
      const roleArr = new Float32Array(count);
      roleArr.fill(roleVal);
      geo.setAttribute('aRole', new THREE.BufferAttribute(roleArr, 1));
      this.disposables.push(geo);
      return geo;
    };
    const wingQuadGeo = makeRoleQuadGeo(0);
    const dorsalQuadGeo = makeRoleQuadGeo(1);

    const group = new THREE.Group();
    group.name = 'jet_holo_aura';
    group.userData.noAO = true;
    group.userData.noEnvelope = true;
    // Sleek floating dorsal Roaring Lion + Storm-Rune halo only (hide bulky wingtip circles so jet silhouette stays 100% razor-clean!)
    this.holoAuraQuads = [];
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(i === 2 ? dorsalQuadGeo : wingQuadGeo, this.holoAuraMat);
      m.name = i === 2 ? 'myth_holo_lion_crest' : `myth_holo_wing_${i}`;
      m.visible = i === 2;
      m.frustumCulled = false;
      m.renderOrder = 7;
      m.userData.noAO = true;
      m.userData.noEnvelope = true;
      group.add(m);
      this.holoAuraQuads.push(m);
    }
    group.visible = false;
    this.holoAuraGroup = group;
    this.root.add(group);

    // 3D Singularity Shockwave Shell (2 intersecting additive quads, visible=false when idle -> 0 GPU cost)
    const SHOCK_VERT = /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `;
    const SHOCK_FRAG = /* glsl */ `
      uniform float uTime;
      uniform float uAge;
      uniform float uImplodeWeight;
      uniform float uExpandProgress;
      uniform float uIntensity;
      uniform sampler2D uMythSpriteTex;
      varying vec2 vUv;

      vec2 swRot2(vec2 p, float a) {
        float c = cos(a);
        float s = sin(a);
        return vec2(p.x * c - p.y * s, p.x * s + p.y * c);
      }

      vec3 swSampleCell(vec2 uv01, float col, float rowTop) {
        if (uv01.x < 0.015 || uv01.x > 0.985 || uv01.y < 0.015 || uv01.y > 0.985) return vec3(0.0);
        vec2 cellMin = vec2(col * 0.25 + 0.008, (3.0 - rowTop) * 0.25 + 0.008);
        vec2 cellSize = vec2(0.25 - 0.016);
        return max(texture2D(uMythSpriteTex, cellMin + uv01 * cellSize).rgb - vec3(0.06), vec3(0.0));
      }

      void main() {
        vec2 p = vUv * 2.0 - 1.0;
        float dist = length(vUv - 0.5);
        // 100% HOLLOW center (Valorant competitive readability Rule #1: sculpted jet silhouette NEVER buried in white fog!)
        float hollow = smoothstep(0.16, 0.30, dist) * (1.0 - smoothstep(0.41, 0.495, dist));
        if (hollow < 0.005 || uIntensity < 0.005) discard;

        // Sleek hollow fractured obsidian-violet shock ring (Row 1 Cell 0) + subtle counter-rotating storm halo (Row 1 Cell 2)
        vec2 uvRing = swRot2(p, uTime * 1.9) * 0.5 + 0.5;
        vec2 uvVortex = swRot2(p, -uTime * 4.4) * 0.5 + 0.5;

        vec3 ringCol = swSampleCell(uvRing, 0.0, 1.0);
        vec3 vortexCol = swSampleCell(uvVortex, 2.0, 1.0);

        float implodeMix = clamp(uImplodeWeight, 0.0, 1.0);
        float expandMix = 1.0 - implodeMix;
        float ringMask = max(ringCol.r, max(ringCol.g, ringCol.b)) * (expandMix * 1.15 + implodeMix * 0.65)
                       + max(vortexCol.r, max(vortexCol.g, vortexCol.b)) * (implodeMix * 0.72 + expandMix * (1.0 - uExpandProgress * 0.75) * 0.42);
        ringMask *= hollow;
        if (ringMask < 0.015) discard;

        // Deep saturated electric ultraviolet (#7524FF) with thin crisp lavender-white jagged tips ONLY on sharpest outer ring peaks
        vec3 deepUv = vec3(0.46, 0.14, 1.00);
        vec3 crispTip = vec3(0.95, 0.88, 1.00);
        vec3 tinted = mix(deepUv, crispTip, smoothstep(0.58, 1.08, ringMask) * 0.72);
        // Strict peak cap <= 0.55 so HDR bloom stays sleek electric violet instead of blowing out to pure white
        vec3 outRgb = tinted * clamp(ringMask * uIntensity, 0.0, 0.55);
        gl_FragColor = vec4(outRgb, 1.0);
      }
    `;
    this.mythShockwaveMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uAge: { value: 99 },
        uImplodeWeight: { value: 0 },
        uExpandProgress: { value: 0 },
        uIntensity: { value: 0 },
        uMythSpriteTex: { value: mythSpriteTex },
      },
      vertexShader: SHOCK_VERT,
      fragmentShader: SHOCK_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.disposables.push(this.mythShockwaveMat);

    // Radius = 1.0 unit plane so mesh.scale directly maps to shockwave radius in metres (2.8 -> 0.55 -> 14.5 m)
    const shockGeo = new THREE.PlaneGeometry(2, 2);
    this.disposables.push(shockGeo);

    const swGroup = new THREE.Group();
    swGroup.name = 'jet_myth_shockwave';
    swGroup.visible = false;
    swGroup.userData.noAO = true;
    swGroup.userData.noEnvelope = true;

    const discA = new THREE.Mesh(shockGeo, this.mythShockwaveMat);
    discA.rotation.x = -Math.PI / 2; // Horizontal XZ sweep across wings & Hangar floor
    discA.frustumCulled = false;
    discA.renderOrder = 9;
    discA.userData.noAO = true;
    discA.userData.noEnvelope = true;

    const discB = new THREE.Mesh(shockGeo, this.mythShockwaveMat);
    discB.frustumCulled = false; // Vertical XY cross-section around fuselage & twin tails
    discB.renderOrder = 9;
    discB.userData.noAO = true;
    discB.userData.noEnvelope = true;

    swGroup.add(discA, discB);
    this.mythShockwaveDiscA = discA;
    this.mythShockwaveDiscB = discB;
    this.mythShockwaveGroup = swGroup;
    this.root.add(swGroup);

    // 48 Whisper-Fine Pinpoint HDR Trailing Embers from the Aft Flame Cores & Nozzles
    const SPARK_COUNT = 48;
    const pos = new Float32Array(SPARK_COUNT * 3);
    const vel = new Float32Array(SPARK_COUNT * 3);
    const age = new Float32Array(SPARK_COUNT);
    const life = new Float32Array(SPARK_COUNT);
    const seed = new Float32Array(SPARK_COUNT);
    const size = new Float32Array(SPARK_COUNT);
    this.emberState = { pos, vel, age, life, seed, size, rng: 42197 };

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAgeNorm', new THREE.BufferAttribute(age, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    this.disposables.push(g);

    const EMBER_VERT = /* glsl */ `
      attribute float aAgeNorm;
      attribute float aSeed;
      attribute float aSize;
      uniform float uPixelRatio;
      uniform float uAB;
      uniform float uGLoad;
      varying float vAge;
      varying float vSeed;
      void main() {
        vAge = aAgeNorm;
        vSeed = aSeed;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        float dist = max(0.35, -mv.z);
        float swell = 1.0 + uAB * 0.45 + clamp((uGLoad - 1.0) / 8.0, 0.0, 1.0) * 0.35;
        float lifeCurve = sin(clamp(aAgeNorm, 0.0, 1.0) * 3.14159265);
        gl_PointSize = clamp((aSize * swell * lifeCurve * 82.0 * uPixelRatio) / dist, 1.2, 4.4);
      }
    `;
    const EMBER_FRAG = /* glsl */ `
      uniform float uTime;
      uniform float uAB;
      uniform vec3 uAccent;
      uniform vec3 uCore;
      varying float vAge;
      varying float vSeed;
      void main() {
        vec2 p = gl_PointCoord * 2.0 - 1.0;
        float r = length(p);
        if (r > 1.0) discard;

        // Ultra-crisp pinpoint HDR micro-spark + hairline 4-point glint
        float ax = abs(p.x);
        float ay = abs(p.y);
        float starCross = exp(-ax * 22.0) * exp(-ay * 4.5) + exp(-ay * 22.0) * exp(-ax * 4.5);
        float coreBokeh = exp(-r * r * 42.0);
        float twinkle = 0.55 + 0.45 * sin(uTime * (5.0 + vSeed * 8.0) + vSeed * 43.0);

        float mask = (coreBokeh * 0.85 + starCross * 0.42) * twinkle * sin(clamp(vAge, 0.0, 1.0) * 3.14159265);
        if (mask < 0.015) discard;

        vec3 tint = mix(uAccent, uCore, clamp(coreBokeh * 0.85 + uAB * 0.25, 0.0, 1.0));
        float hdr = 1.65 + uAB * 1.15;
        gl_FragColor = vec4(tint * hdr * mask, clamp(mask, 0.0, 1.0));
      }
    `;

    this.emberMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uAB: { value: 0 },
        uGLoad: { value: 1 },
        uPixelRatio: { value: typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1 },
        uAccent: { value: new THREE.Color(0xff6218) },
        uCore: { value: new THREE.Color(0xffcf54) },
      },
      vertexShader: EMBER_VERT,
      fragmentShader: EMBER_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.disposables.push(this.emberMat);

    const pts = new THREE.Points(g, this.emberMat);
    pts.name = 'jet_skin_embers';
    pts.frustumCulled = false;
    pts.renderOrder = 7;
    pts.userData.noAO = true;
    pts.userData.noEnvelope = true;
    this.emberPoints = pts;
    this.root.add(pts);

    for (let i = 0; i < SPARK_COUNT; i++) {
      this.respawnEmber(i, true);
    }
    this.setupMythArcMesh();
    this.syncSkinFXPalette();
  }

  private setupMythArcMesh(): void {
    const MAX_SEGS = 896;
    const g = new THREE.BufferGeometry();
    const pos = new Float32Array(MAX_SEGS * 4 * 3);
    const tan = new Float32Array(MAX_SEGS * 4 * 3);
    const side = new Float32Array(MAX_SEGS * 4);
    const uv = new Float32Array(MAX_SEGS * 4 * 2);
    const alpha = new Float32Array(MAX_SEGS * 4);
    const seed = new Float32Array(MAX_SEGS * 4);
    const indices = new Uint16Array(MAX_SEGS * 6);
    for (let i = 0; i < MAX_SEGS; i++) {
      const b = i * 4;
      side[b] = -1;
      side[b + 1] = 1;
      side[b + 2] = -1;
      side[b + 3] = 1;
      uv[b * 2 + 1] = -1;
      uv[(b + 1) * 2 + 1] = 1;
      uv[(b + 2) * 2 + 1] = -1;
      uv[(b + 3) * 2 + 1] = 1;
      const io = i * 6;
      indices[io] = b;
      indices[io + 1] = b + 1;
      indices[io + 2] = b + 2;
      indices[io + 3] = b + 2;
      indices[io + 4] = b + 1;
      indices[io + 5] = b + 3;
    }
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aTangent', new THREE.BufferAttribute(tan, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    g.setAttribute('aUv', new THREE.BufferAttribute(uv, 2).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(alpha, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1).setUsage(THREE.DynamicDrawUsage));
    g.setIndex(new THREE.BufferAttribute(indices, 1));
    g.setDrawRange(0, 0);
    this.disposables.push(g);

    const ARC_VERT = /* glsl */ `
      attribute vec3 aTangent;
      attribute float aSide;
      attribute vec2 aUv;
      attribute float aAlpha;
      attribute float aSeed;
      uniform float uHalfWidth;
      varying vec2 vUv;
      varying float vAlpha;
      varying float vSeed;
      void main() {
        vUv = aUv;
        vAlpha = aAlpha;
        vSeed = aSeed;
        vec4 wp0 = modelMatrix * vec4(position, 1.0);
        vec3 wTan = normalize((modelMatrix * vec4(aTangent, 0.0)).xyz + vec3(1e-5, 0.0, 0.0));
        vec3 vDir = normalize(cameraPosition - wp0.xyz);
        vec3 perp = normalize(cross(wTan, vDir) + vec3(0.0, 1e-5, 0.0));
        float taper = sin(clamp(aUv.x, 0.0, 1.0) * 3.14159265);
        float w = uHalfWidth * (0.28 + 0.72 * taper) * clamp(aAlpha, 0.35, 1.0);
        gl_Position = projectionMatrix * viewMatrix * (wp0 + vec4(perp * aSide * w, 0.0));
      }
    `;
    const ARC_FRAG = /* glsl */ `
      uniform float uTime;
      uniform float uBoostGlow;
      varying vec2 vUv;
      varying float vAlpha;
      varying float vSeed;
      void main() {
        float taper = mix(0.55, 1.12, sin(vUv.x * 3.14159));
        float d = abs(vUv.y) / max(taper, 0.3);
        // Razor-thin incandescent filament core wrapped in saturated #6E24FF electric violet plasma (frame_1.5s & frame_5.2s)
        float halo = exp(-d * 3.8);
        float midPlasma = exp(-d * d * 22.0);
        float core = exp(-d * d * 98.0);
        float tip = smoothstep(0.0, 0.07, vUv.x) * (1.0 - smoothstep(0.93, 1.0, vUv.x));
        float travelWave = 0.74 + 0.26 * sin(vUv.x * 14.0 - uTime * 28.0 + vSeed * 19.0);
        float travelSpike = pow(0.5 + 0.5 * sin(vUv.x * 14.0 - uTime * 28.0 + vSeed * 19.0), 4.0);
        float flicker = 0.82 + 0.18 * sin(uTime * 46.0 + vSeed * 53.0);
        float lum = (halo * 0.42 + midPlasma * 0.68 + core * (1.75 + travelSpike * 0.65)) * tip * flicker * travelWave * vAlpha * uBoostGlow;
        if (lum < 0.01) discard;
        vec3 col = mix(vec3(0.431, 0.141, 1.0), vec3(0.710, 0.420, 1.00), clamp(midPlasma * 1.15, 0.0, 1.0));
        col = mix(col, vec3(1.0, 0.985, 1.0), clamp(core * 1.35 + travelSpike * core * 0.3, 0.0, 1.0));
        gl_FragColor = vec4(col * lum, clamp((halo * 0.58 + core) * tip * vAlpha, 0.0, 0.95));
      }
    `;
    this.mythArcsMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uHalfWidth: { value: 0.085 },
        uBoostGlow: { value: 1.0 },
      },
      vertexShader: ARC_VERT,
      fragmentShader: ARC_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.disposables.push(this.mythArcsMat);
    const mesh = new THREE.Mesh(g, this.mythArcsMat);
    mesh.name = 'jet_myth_lightning';
    mesh.frustumCulled = false;
    mesh.renderOrder = 8;
    mesh.userData.noAO = true;
    mesh.userData.noEnvelope = true;
    mesh.visible = false;
    this.mythArcsMesh = mesh;
    this.root.add(mesh);

    // Lightweight live violet storm PointLight casting real flickering purple light onto marble wings & Hangar wet floor
    const stormLight = new THREE.PointLight(0x9d4edd, 0, 26, 1.6);
    stormLight.name = 'jet_myth_storm_light';
    stormLight.castShadow = false;
    stormLight.position.set(0, 0.35, 1.2);
    stormLight.userData.noEnvelope = true;
    this.mythStormLight = stormLight;
    this.root.add(stormLight);
    this.disposables.push(stormLight);

    // Pre-allocate ALL scratch arrays ONCE (4 recursion levels x 32 stations = 128 floats each -> ZERO GC in rebuildMythArcs!)
    this.mythArcState = {
      timer: 0,
      rng: 91837,
      segIdx: 0,
      maxSegs: MAX_SEGS,
      scratchX: new Float32Array(128),
      scratchY: new Float32Array(128),
      scratchZ: new Float32Array(128),
      posBuf: pos,
      tanBuf: tan,
      uvBuf: uv,
      alpBuf: alpha,
      sedBuf: seed,
    };
    this.rebuildMythArcs();
  }

  private nextMythRand(): number {
    if (!this.mythArcState) return 0.5;
    this.mythArcState.rng = (this.mythArcState.rng * 48271) % 2147483647;
    return this.mythArcState.rng / 2147483647;
  }

  /** Zero-allocation recursive multi-branch 3D jagged plasma filament builder writing into pre-allocated mythArcState buffers. */
  private pushMythChain(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    rawSteps: number,
    jitter: number,
    arcAlpha: number,
    forkDepth: number,
    recLevel = 0,
    branchSpread = 0.24,
  ): void {
    const st = this.mythArcState;
    if (!st || !st.posBuf || !st.tanBuf || !st.uvBuf || !st.alpBuf || !st.sedBuf) return;
    if (recLevel >= 4 || st.segIdx >= st.maxSegs) return;

    const steps = rawSteps > 30 ? 30 : rawSteps < 2 ? 2 : rawSteps;
    const baseOff = recLevel * 32;
    const tmpX = st.scratchX;
    const tmpY = st.scratchY;
    const tmpZ = st.scratchZ;
    const seedVal = this.nextMythRand();

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const env = Math.sin(t * Math.PI);
      const k1 = (this.nextMythRand() - 0.5) * jitter * env;
      const k2 = Math.sin(t * 17.0 + seedVal * 29.0) * jitter * 0.28 * env;
      const mid = i > 0 && i < steps ? 1 : 0;
      tmpX[baseOff + i] = x0 + (x1 - x0) * t + mid * (k1 + k2);
      tmpY[baseOff + i] = y0 + (y1 - y0) * t + mid * ((this.nextMythRand() - 0.5) * jitter * 0.80 * env + 0.04 * env);
      tmpZ[baseOff + i] = z0 + (z1 - z0) * t + mid * ((this.nextMythRand() - 0.5) * jitter * env);
    }

    const pos = st.posBuf;
    const tan = st.tanBuf;
    const uv = st.uvBuf;
    const alp = st.alpBuf;
    const sed = st.sedBuf;
    const maxSegs = st.maxSegs;

    for (let i = 0; i < steps && st.segIdx < maxSegs; i++) {
      const ax = tmpX[baseOff + i];
      const ay = tmpY[baseOff + i];
      const az = tmpZ[baseOff + i];
      const bx = tmpX[baseOff + i + 1];
      const by = tmpY[baseOff + i + 1];
      const bz = tmpZ[baseOff + i + 1];
      const dx = bx - ax;
      const dy = by - ay;
      const dz = bz - az;
      const inv = 1 / Math.max(1e-4, Math.hypot(dx, dy, dz));
      const tx = dx * inv;
      const ty = dy * inv;
      const tz = dz * inv;
      const u0 = i / steps;
      const u1 = (i + 1) / steps;
      const b = st.segIdx * 4;
      for (let k = 0; k < 2; k++) {
        const v = b + k;
        pos[v * 3] = ax;
        pos[v * 3 + 1] = ay;
        pos[v * 3 + 2] = az;
        uv[v * 2] = u0;
      }
      for (let k = 2; k < 4; k++) {
        const v = b + k;
        pos[v * 3] = bx;
        pos[v * 3 + 1] = by;
        pos[v * 3 + 2] = bz;
        uv[v * 2] = u1;
      }
      for (let k = 0; k < 4; k++) {
        const v = b + k;
        tan[v * 3] = tx;
        tan[v * 3 + 1] = ty;
        tan[v * 3 + 2] = tz;
        alp[v] = arcAlpha;
        sed[v] = seedVal;
      }
      st.segIdx++;
    }

    if (forkDepth > 0 && recLevel < 3 && st.segIdx + 8 < maxSegs && steps >= 6) {
      const branches = forkDepth > 1 ? 2 : 1;
      for (let br = 0; br < branches; br++) {
        const fi = Math.max(1, Math.floor(steps * (0.24 + this.nextMythRand() * 0.50)));
        const fx = tmpX[baseOff + fi];
        const fy = tmpY[baseOff + fi];
        const fz = tmpZ[baseOff + fi];
        this.pushMythChain(
          fx,
          fy,
          fz,
          fx + (this.nextMythRand() - 0.5) * branchSpread,
          fy + (this.nextMythRand() - 0.45) * branchSpread * 0.85,
          fz + (0.06 + this.nextMythRand() * 0.45) * branchSpread,
          6,
          jitter * 0.48,
          arcAlpha * 0.62,
          forkDepth - 1,
          recLevel + 1,
          branchSpread * 0.65,
        );
      }
    }
  }

  private rebuildMythArcs(): void {
    const mesh = this.mythArcsMesh;
    const st = this.mythArcState;
    if (!mesh || !st) return;
    const g = mesh.geometry;
    st.segIdx = 0;

    const charge = this.skinU.uMythCharge.value;
    const ab = this.skinU.uSkinAB.value;
    const ritual = this.skinU.uMythRitual.value;
    const pulseActive = this.skinU.uSkinPulseAge.value < 1.5;
    const highEnergy = Math.max(charge, ab, ritual);
    const dynFork = highEnergy > 0.58 ? 2 : 1;
    const jitBoost = 1.0 + highEnergy * 0.68;

    const isGripen = this.airframeId === 'gripen';
    const isKestrel = this.airframeId === 'kestrel';
    if (isGripen) {
      for (let s = -1; s <= 1; s += 2) {
        // Chin intake conduit
        this.pushMythChain(s * 0.46, -0.26, -4.65, s * 0.84, -0.22, -2.02, 16, 0.11 * jitBoost, 1.0, 1, 0, 0.22);
        // Canard-to-delta-tip storm forks scaling with charge & AB
        const tipX = s * (3.15 + highEnergy * 0.92);
        this.pushMythChain(s * 1.10, 0.18, -2.15, tipX, -0.06 + highEnergy * 0.08, 2.25, 20, 0.14 * jitBoost, 0.98, dynFork, 0, 0.34);
        if (highEnergy > 0.42) {
          // Wing trailing-edge storm whip
          this.pushMythChain(s * 1.15, 0.06, 1.92, s * (3.65 + highEnergy * 0.45), -0.10, 2.55, 16, 0.15 * jitBoost, 0.92, 1, 0, 0.28);
        }
      }
      // Single vertical fin climbing arc
      this.pushMythChain(0.0, 0.86, 2.25, (this.nextMythRand() - 0.5) * 0.08, 2.40, 4.45, 16, 0.11 * jitBoost, 0.96, dynFork, 0, 0.26);
      // Hangar floor grounding bolts (y = -1.62)
      if (this.mythGroundMode && (charge > 0.18 || ritual > 0.05 || pulseActive)) {
        this.pushMythChain(
          -1.25, -0.35, 0.55,
          -1.78 + (this.nextMythRand() - 0.5) * 0.55, -1.62, 0.92 + (this.nextMythRand() - 0.5) * 0.55,
          16, 0.22 * jitBoost, 0.94, 2, 0, 0.40,
        );
        this.pushMythChain(
          1.28, -0.35, 1.65,
          1.84 + (this.nextMythRand() - 0.5) * 0.55, -1.62, 1.95 + (this.nextMythRand() - 0.5) * 0.55,
          16, 0.22 * jitBoost, 0.94, 2, 0, 0.40,
        );
      }
    } else if (isKestrel) {
      for (let s = -1; s <= 1; s += 2) {
        this.pushMythChain(s * 1.35, 0.30, -2.1, s * (5.15 + highEnergy * 0.55), 0.14, 4.1, 18, 0.28 * jitBoost, 0.96, 2, 0, 0.36);
      }
      this.pushMythChain(-1.8, 2.4, 6.8, 1.8, 2.4, 6.8, 16, 0.28 * jitBoost, 0.92, 1, 0, 0.32);
      if (this.mythGroundMode && (charge > 0.18 || ritual > 0.05 || pulseActive)) {
        this.pushMythChain(-1.65, -0.30, 1.2, -2.15 + (this.nextMythRand() - 0.5) * 0.6, -1.62, 1.6, 16, 0.22 * jitBoost, 0.92, 1, 0, 0.36);
        this.pushMythChain(1.65, -0.30, 1.8, 2.18 + (this.nextMythRand() - 0.5) * 0.6, -1.62, 2.2, 16, 0.22 * jitBoost, 0.92, 1, 0, 0.36);
      }
    } else {
      // Su-30MKI anatomical storm arcs matching frame_1.5s, frame_5.2s, frame_7.6s & frame_8.6s
      for (let s = -1; s <= 1; s += 2) {
        // 1. Chin / forward cheek plasma conduit feeding aft toward intake lip (frame_1.5s)
        this.pushMythChain(s * 0.52, -0.32, -10.10, s * 1.28, -0.36, -5.50, 16, 0.10 * jitBoost, 0.96, 1, 0, 0.24);
        // 2. LERX shoulder -> roaring Lion brow & mane forks (frame_1.5s)
        this.pushMythChain(s * 0.86, 0.46, -4.75, s * 1.84, 0.32, -1.25, 18, 0.13 * jitBoost, 0.98, dynFork, 0, 0.36);
        // 3. Wing leading/mid-chord -> wingtip storm whips (dynamic reach scales to +-7.45 m wingtips with charge & AB! frame_7.6s & 8.6s)
        const wingEndX = s * (5.55 + highEnergy * 1.92);
        const wingEndY = 0.04 + highEnergy * 0.14;
        this.pushMythChain(s * 1.92, 0.22, 1.78, wingEndX, wingEndY, 2.52, 20, 0.16 * jitBoost, 0.96, dynFork, 0, 0.44);
        // 4. Twin vertical tail rudder climbing bolts (frame_5.2s)
        this.pushMythChain(s * 2.11, 0.92, 3.88, s * 2.15, 3.42, 5.42, 18, 0.11 * jitBoost, 0.96, dynFork, 0, 0.34);
      }
      // 5. High-charge cross-tail Tesla plasma bridge crackling BETWEEN left and right vertical tail tips!
      if (charge > 0.52 || ritual > 0.15 || ab > 0.42) {
        this.pushMythChain(-2.14, 3.35, 5.42, 2.14, 3.35, 5.42, 20, 0.34 * jitBoost, 0.94, 2, 0, 0.52);
      }
      // 6. Dorsal stinger plasma tail inside tailboom envelope
      this.pushMythChain(0.0, 0.06, 6.05, (this.nextMythRand() - 0.5) * 0.10, 0.14, 7.85, 14, 0.09 * jitBoost, 0.90, 1, 0, 0.24);
      // 7. Hangar floor grounding bolts snapping from ventral wing/intake roots down to y = -1.78 wet epoxy deck (frame_1.5s & frame_8.6s!)
      if (this.mythGroundMode && (charge > 0.18 || ritual > 0.05 || pulseActive)) {
        // Port forward intake/gear-bay grounding bolt (frame_1.5s)
        this.pushMythChain(
          -1.45, -0.66, -2.35,
          -1.92 + (this.nextMythRand() - 0.5) * 0.65, -1.78, -2.05 + (this.nextMythRand() - 0.5) * 0.65,
          16, 0.26 * jitBoost, 0.96, 2, 0, 0.46,
        );
        // Starboard aft wing/tail-root grounding bolt (frame_8.6s!)
        this.pushMythChain(
          2.18, -0.36, 3.35,
          2.68 + (this.nextMythRand() - 0.5) * 0.72, -1.78, 3.98 + (this.nextMythRand() - 0.5) * 0.72,
          16, 0.28 * jitBoost, 0.98, 2, 0, 0.48,
        );
        if (highEnergy > 0.58) {
          // Overload third grounding arc from port aft wing root
          this.pushMythChain(
            -2.18, -0.36, 3.12,
            -2.72 + (this.nextMythRand() - 0.5) * 0.72, -1.78, 3.74 + (this.nextMythRand() - 0.5) * 0.72,
            16, 0.28 * jitBoost, 0.94, 1, 0, 0.44,
          );
        }
      }
    }

    // 8. Localized click-strike bolts: 3 high-energy branched lightning bolts snapping straight into mythStrikePoint for 0.65 s!
    if (this.mythStrikeAge < 0.65) {
      const fade = 1 - this.mythStrikeAge / 0.65;
      const sx = this.mythStrikePoint.x;
      const sy = this.mythStrikePoint.y;
      const sz = this.mythStrikePoint.z;
      const sideSign = sx >= 0 ? 1 : -1;
      const finX = isGripen ? 0.0 : isKestrel ? sideSign * 1.6 : sideSign * 2.14;
      const finY = isGripen ? 2.35 : isKestrel ? 2.3 : 3.35;
      const finZ = isGripen ? 4.35 : isKestrel ? 6.5 : 5.35;
      const wingX = isGripen ? sideSign * 3.8 : isKestrel ? sideSign * 5.2 : sideSign * 6.8;
      const wingZ = isGripen ? 2.4 : isKestrel ? 4.0 : 2.5;
      this.pushMythChain(0.0, isGripen ? 0.85 : 1.35, isGripen ? -2.2 : -3.2, sx, sy, sz, 16, 0.28, fade, 2, 0, 0.42);
      this.pushMythChain(finX, finY, finZ, sx, sy, sz, 16, 0.30, fade * 0.95, 2, 0, 0.44);
      this.pushMythChain(wingX, 0.12, wingZ, sx, sy, sz, 16, 0.28, fade * 0.90, 1, 0, 0.40);
    }

    g.setDrawRange(0, st.segIdx * 6);
    (g.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (g.attributes.aTangent as THREE.BufferAttribute).needsUpdate = true;
    (g.attributes.aUv as THREE.BufferAttribute).needsUpdate = true;
    (g.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
    (g.attributes.aSeed as THREE.BufferAttribute).needsUpdate = true;
  }

  private nextEmberRand(): number {
    if (!this.emberState) return 0.5;
    this.emberState.rng = (this.emberState.rng * 16807) % 2147483647;
    return this.emberState.rng / 2147483647;
  }

  private respawnEmber(idx: number, staggerAge = false): void {
    const es = this.emberState;
    if (!es) return;
    const isGripen = this.airframeId === 'gripen';
    const isKestrel = this.airframeId === 'kestrel';
    const r1 = this.nextEmberRand();
    const r2 = this.nextEmberRand();
    const r3 = this.nextEmberRand();
    const r4 = this.nextEmberRand();
    const side = idx % 2 === 0 ? -1 : 1;

    let x = 0;
    let y = 0;
    let z = 0;
    if (isGripen) {
      if (r1 < 0.62) {
        const t = r2;
        x = side * (0.95 + t * 3.05);
        y = 0.05 + (r3 - 0.5) * 0.25;
        z = -1.2 + t * 3.6 + (r4 - 0.5) * 0.8;
      } else {
        x = side * (0.04 + r2 * 0.22);
        y = 0.55 + r3 * 1.85;
        z = 1.6 + r4 * 2.4;
      }
    } else if (isKestrel) {
      x = side * (1.2 + r2 * 4.1);
      y = 0.1 + r3 * 1.1;
      z = -0.6 + r4 * 5.2;
    } else {
      // Su-30MKI: trace subtly ONLY off the aft tailpipe cowls & rear dorsal/fin flame trailing edges (zero nose clutter)
      if (r1 < 0.45) {
        const t = r2;
        x = side * (2.6 + t * 4.4);
        y = 0.08 + (r3 - 0.5) * 0.22;
        z = 1.6 + t * 2.2 + (r4 - 0.5) * 0.5;
      } else if (r1 < 0.78) {
        x = side * (1.95 + (r2 - 0.5) * 0.24);
        y = 1.15 + r3 * 2.15;
        z = 3.2 + r3 * 2.4 + (r4 - 0.5) * 0.4;
      } else {
        x = side * (0.95 + (r2 - 0.5) * 0.45);
        y = -0.35 + (r3 - 0.5) * 0.42;
        z = 5.4 + r4 * 1.8;
      }
    }

    const o = idx * 3;
    es.pos[o] = x;
    es.pos[o + 1] = y;
    es.pos[o + 2] = z;
    es.vel[o] = side * (0.08 + r2 * 0.22);
    es.vel[o + 1] = 0.16 + r3 * 0.38;
    es.vel[o + 2] = 0.42 + r4 * 1.15;
    es.life[idx] = 0.95 + r4 * 1.45;
    es.age[idx] = staggerAge ? this.nextEmberRand() : 0;
    es.seed[idx] = r2;
    es.size[idx] = 0.09 + r3 * 0.11;
  }

  private repositionSkinFX(): void {
    const q = this.holoAuraQuads;
    if (q.length >= 3) {
      q[0].visible = false;
      q[1].visible = false;
      q[2].visible = true;
      if (this.airframeId === 'gripen') {
        q[0].position.set(-4.05, 0.06, 2.55);
        q[0].scale.setScalar(1.35);
        q[0].rotation.set(0, 0, 0.06);
        q[1].position.set(4.05, 0.06, 2.55);
        q[1].scale.setScalar(1.35);
        q[1].rotation.set(0, 0, -0.06);
        q[2].position.set(0, 1.25, 0.85);
        q[2].scale.setScalar(1.45);
        q[2].rotation.set(0, 0, 0);
      } else if (this.airframeId === 'kestrel') {
        q[0].position.set(-5.35, 0.14, 3.8);
        q[0].scale.setScalar(1.50);
        q[1].position.set(5.35, 0.14, 3.8);
        q[1].scale.setScalar(1.50);
        q[2].position.set(0, 1.45, 1.2);
        q[2].scale.setScalar(1.60);
      } else if (this.airframeId === 'b2') {
        q[0].position.set(-18.5, 0.35, 5.2);
        q[0].scale.setScalar(2.4);
        q[1].position.set(18.5, 0.35, 5.2);
        q[1].scale.setScalar(2.4);
        q[2].position.set(0, 3.15, 0.6);
        q[2].scale.setScalar(2.85);
        q[2].rotation.set(0, 0, 0);
      } else {
        // Su-30MKI: sleek restrained floating dorsal Roaring Lion / Storm-Rune halo above twin tails (zero bulky wingtip circles!)
        q[0].position.set(-7.15, 0.16, 2.55);
        q[0].scale.setScalar(1.55);
        q[0].rotation.set(0, 0, 0.05);
        q[1].position.set(7.15, 0.16, 2.55);
        q[1].scale.setScalar(1.55);
        q[1].rotation.set(0, 0, -0.05);
        q[2].position.set(0, 2.25, 2.55);
        q[2].scale.setScalar(2.05);
        q[2].rotation.set(0, 0, 0);
      }
    }
    if (this.mythShockwaveGroup) {
      if (this.airframeId === 'gripen') {
        this.mythShockwaveGroup.position.set(0, 0.15, 0.2);
      } else if (this.airframeId === 'kestrel') {
        this.mythShockwaveGroup.position.set(0, 0.20, 0.8);
      } else {
        this.mythShockwaveGroup.position.set(0, 0.25, -0.4);
      }
    }
    if (this.emberState) {
      for (let i = 0; i < this.emberState.age.length; i++) {
        this.respawnEmber(i, true);
      }
    }
    this.rebuildMythArcs();
  }

  private syncSkinFXPalette(): void {
    const spec = JET_SKIN_BY_ID[this.skinId] ?? JET_SKIN_BY_ID.flame_phantom;
    const isCustom = this.skinId !== 'stock' && !this.insideOn;
    const isMyth = this.skinId === 'myth_sovereign';
    if (this.holoAuraMat) {
      this.holoAuraMat.uniforms.uAccent.value.setHex(spec.accentHex);
      this.holoAuraMat.uniforms.uCore.value.setHex(spec.coreHex);
    }
    if (this.emberMat) {
      this.emberMat.uniforms.uAccent.value.setHex(spec.accentHex);
      this.emberMat.uniforms.uCore.value.setHex(spec.coreHex);
    }
    if (this.holoAuraGroup) {
      this.holoAuraGroup.visible = isMyth && this.holoAuraEnabled && !this.insideOn;
    }
    if (this.emberPoints) {
      this.emberPoints.visible = isCustom && this.holoAuraEnabled && !isMyth;
    }
    if (this.mythArcsMesh) {
      this.mythArcsMesh.visible = isMyth && this.holoAuraEnabled && !this.insideOn;
    }
    if (this.mythShockwaveGroup && (!isMyth || this.insideOn)) {
      this.mythShockwaveGroup.visible = false;
    }
    if (this.mythStormLight && (!isMyth || this.insideOn)) {
      this.mythStormLight.intensity = 0;
    }
    if (this.rig) {
      for (const rt of this.rig.turbineRotors) rt.visible = true;
      for (const vm of this.rig.mythVoidMeshes) vm.visible = false;
      for (const lm of this.rig.linerMats) lm.color.setHex(isMyth ? 0x4b3326 : 0x171a20);
      for (const fg of this.rig.flameholderGroups) fg.visible = !isMyth;
      for (const im of this.rig.mythIgniterMeshes) im.visible = isMyth;
    }
  }

  private updateSkinFX(dt: number, timeSec: number, abBoost: number, gLoad: number, speedNorm: number): void {
    const isCustom = this.skinId !== 'stock' && !this.insideOn;
    const isMyth = this.skinId === 'myth_sovereign';
    const mythActive = isMyth && this.holoAuraEnabled && !this.insideOn;
    const charge = this.skinU.uMythCharge.value;
    const ritual = this.skinU.uMythRitual.value;
    const ritualPhase = this.skinU.uMythRitualPhase.value;

    // Show Myth 3D holographic sprite crests ONLY on Myth × Machine (other painted skins stay 100% untouched!)
    if (this.holoAuraGroup) {
      this.holoAuraGroup.visible = mythActive;
    }
    if (this.emberPoints) {
      this.emberPoints.visible = isCustom && this.holoAuraEnabled && (!isMyth || abBoost > 0.15 || charge > 0.72);
    }
    if (this.mythArcsMesh) {
      this.mythArcsMesh.visible = mythActive;
    }

    // Update 3D Hollow Electric-Violet Shockwave Ring (tight 0.72 s: 0-0.11 s hollow implosion -> 0.11-0.72 s sleek expansion, visible=false when idle)
    if (this.mythShockwaveGroup && this.mythShockwaveMat) {
      if (isMyth && !this.insideOn && this.mythShockwaveAge < 0.72) {
        this.mythShockwaveAge += dt;
        const age = this.mythShockwaveAge;
        if (age >= 0.72) {
          this.mythShockwaveGroup.visible = false;
        } else {
          this.mythShockwaveGroup.visible = true;
          let radM: number;
          let implodeW: number;
          let expProg: number;
          let intensity: number;
          if (age < 0.11) {
            const tImp = age / 0.11;
            const easeImp = tImp * tImp * (3 - 2 * tImp);
            radM = 2.4 + (0.95 - 2.4) * easeImp;
            implodeW = 1.0 - easeImp * 0.25;
            expProg = 0;
            intensity = 0.24 + 0.28 * easeImp;
            this.mythShockwaveSpin += dt * 10.5;
          } else {
            const tExp = (age - 0.11) / 0.61;
            const springOut = 1 - Math.pow(1 - tExp, 3.0);
            radM = 0.95 + (13.5 - 0.95) * springOut;
            implodeW = 0;
            expProg = tExp;
            // Strict peak cap <= 0.55 so shockwave reads as a crisp electric-violet ring instead of a white-out cloud
            intensity = Math.pow(1 - tExp, 1.65) * 0.55;
            this.mythShockwaveSpin += dt * (4.0 * (1 - tExp * 0.55));
          }
          this.mythShockwaveGroup.scale.setScalar(radM);
          if (this.mythShockwaveDiscA) this.mythShockwaveDiscA.rotation.z = this.mythShockwaveSpin;
          if (this.mythShockwaveDiscB) this.mythShockwaveDiscB.rotation.z = -this.mythShockwaveSpin * 0.85;
          const swu = this.mythShockwaveMat.uniforms;
          swu.uTime.value = timeSec;
          swu.uAge.value = age;
          swu.uImplodeWeight.value = implodeW;
          swu.uExpandProgress.value = expProg;
          swu.uIntensity.value = intensity;
        }
      } else {
        this.mythShockwaveGroup.visible = false;
      }
    }

    // Compute live flickering purple lightning flash [0..1] & drive real violet PointLight onto marble wings + Hangar wet floor
    if (isMyth && !this.insideOn) {
      const swFlash = this.mythShockwaveAge < 0.72 ? Math.exp(-Math.max(0, this.mythShockwaveAge - 0.10) * 4.5) : 0;
      const ritClimax = ritualPhase < 2.6 ? Math.exp(-Math.pow((ritualPhase - 1.35) / 0.28, 2)) * ritual : 0;
      const strikeFlash = this.mythStrikeAge < 0.65 ? (1 - this.mythStrikeAge / 0.65) * 0.85 : 0;
      const strobe =
        0.55 +
        0.25 * Math.sin(timeSec * 31.0) * Math.cos(timeSec * 19.0) +
        0.20 * Math.pow(0.5 + 0.5 * Math.sin(timeSec * 53.0 + charge * 7.0), 3.0);
      const baseFlash = (0.14 + charge * 0.52 + abBoost * 0.28) * strobe;
      this.mythStormFlash = THREE.MathUtils.clamp(Math.max(baseFlash, swFlash, ritClimax, strikeFlash), 0, 1);

      if (this.mythStormLight) {
        this.mythStormLight.intensity = 1.2 + this.mythStormFlash * (9.5 + charge * 6.5 + ritClimax * 8.0);
        if (this.mythStrikeAge < 0.65) {
          this.mythStormLight.position.set(
            this.mythStrikePoint.x * 0.65,
            this.mythStrikePoint.y + 0.25,
            this.mythStrikePoint.z,
          );
        } else {
          const ly = this.mythGroundMode ? -0.35 : 0.45;
          const lz = this.airframeId === 'gripen' ? 0.4 : 1.2;
          this.mythStormLight.position.set(Math.sin(timeSec * 11.0) * 0.55, ly, lz + Math.cos(timeSec * 8.5) * 0.65);
        }
      }
    } else {
      this.mythStormFlash = 0;
      if (this.mythStormLight) {
        this.mythStormLight.intensity = 0;
      }
    }

    if (!isCustom || !this.holoAuraEnabled) return;

    if (mythActive && this.mythArcState && this.mythArcsMat) {
      const gNormArc = Math.max(0, (gLoad - 1) / 8);
      const pulseAge = this.skinU.uSkinPulseAge.value;
      const pulseBoost = pulseAge < 2.2 ? Math.exp(-pulseAge * 1.6) * 1.1 : 0;
      const stepPeriod = Math.max(0.026, 0.070 - abBoost * 0.024 - charge * 0.024 - gNormArc * 0.016 - ritual * 0.016);
      this.mythArcState.timer += dt;
      if (this.mythArcState.timer >= stepPeriod) {
        this.mythArcState.timer = 0;
        this.rebuildMythArcs();
      }
      this.mythArcsMat.uniforms.uTime.value = timeSec;
      this.mythArcsMat.uniforms.uHalfWidth.value = THREE.MathUtils.clamp(
        0.062 + charge * 0.022 + abBoost * 0.014 + pulseBoost * 0.012 + ritual * 0.014,
        0.062,
        0.105,
      );
      this.mythArcsMat.uniforms.uBoostGlow.value = THREE.MathUtils.clamp(
        0.85 + charge * 0.28 + abBoost * 0.16 + gNormArc * 0.10 + pulseBoost * 0.16 + ritual * 0.16,
        0.85,
        1.35,
      );
    }

    if (this.holoAuraMat) {
      const hu = this.holoAuraMat.uniforms;
      hu.uTime.value = timeSec;
      hu.uAB.value = abBoost;
      hu.uGLoad.value = gLoad;
      hu.uPulseAge.value = this.skinU.uSkinPulseAge.value;
      hu.uWorldTint.value.copy(this.skinU.uWorldTint.value);
    }
    for (let i = 0; i < this.holoAuraQuads.length; i++) {
      const bob = Math.sin(timeSec * 1.85 + i * 1.7) * 0.045;
      const baseY =
        this.airframeId === 'gripen'
          ? i === 2
            ? 1.25
            : 0.06
          : this.airframeId === 'kestrel'
            ? i === 2
              ? 1.45
              : 0.14
            : i === 2
              ? 2.25
              : 0.16;
      this.holoAuraQuads[i].position.y = baseY + bob;
    }

    const es = this.emberState;
    if (es && this.emberPoints && this.emberMat) {
      const eu = this.emberMat.uniforms;
      eu.uTime.value = timeSec;
      eu.uAB.value = abBoost;
      eu.uGLoad.value = gLoad;

      const gNorm = Math.max(0, (gLoad - 1) / 8);
      const speedMul = 1 + abBoost * 3.8 + speedNorm * 2.6 + gNorm * 1.8;
      const riseDamp = Math.max(0.25, 1 - speedNorm * 0.45);
      const n = es.age.length;
      for (let i = 0; i < n; i++) {
        const lifeS = Math.max(0.25, es.life[i] / (1 + abBoost * 0.65));
        es.age[i] += dt / lifeS;
        if (es.age[i] >= 1) {
          this.respawnEmber(i, false);
          continue;
        }
        const o = i * 3;
        const swirl = Math.sin(timeSec * 3.1 + es.seed[i] * 25.0) * (0.20 + abBoost * 0.65);
        es.pos[o] += (es.vel[o] + swirl) * dt;
        es.pos[o + 1] += es.vel[o + 1] * riseDamp * dt;
        es.pos[o + 2] += es.vel[o + 2] * speedMul * dt;
      }
      const geo = this.emberPoints.geometry;
      geo.attributes.position.needsUpdate = true;
      geo.attributes.aAgeNorm.needsUpdate = true;
    }
  }

  /** Diagnostic rig summary for flight-qualification verification & browser QA. */
  public getRigSummary(): {
    airframeId: JetAirframeId;
    turbineRotors: number;
    turbineAngleRad: number;
    irisPetalCount: number;
    canards: number;
    flaps: number;
    ailerons: number;
    slats: number;
    stabs: number;
    rudders: number;
    airbrakes: number;
  } {
    const r = this.rig;
    return {
      airframeId: this.airframeId,
      turbineRotors: r.turbineRotors.length,
      turbineAngleRad: r.turbineAngleRad,
      irisPetalCount: r.irisPetals[0].length + r.irisPetals[1].length,
      canards: r.canards.filter(Boolean).length,
      flaps: r.flaps.filter(Boolean).length,
      ailerons: r.ailerons.filter(Boolean).length,
      slats: r.slats.filter(Boolean).length,
      stabs: r.stabs.filter(Boolean).length,
      rudders: r.rudders.length,
      airbrakes: r.airbrakes.length,
    };
  }

  /** Engines, exhaust, lights, and articulated surfaces/gear/vapor for this frame. */
  public update(timeSec: number, throttle: number, boost: number, vacuum: number, visual?: JetVisualState): void {
    const abBoost = visual?.abStage !== undefined ? Math.max(boost, visual.boost ?? 0, visual.abStage / 3) : Math.max(boost, visual?.boost ?? 0);
    const dt = THREE.MathUtils.clamp(visual?.dt ?? 1 / 60, 0, 0.1);
    // Drive reactive 3D skin uniforms smoothly without recompilation
    const su = this.skinU;
    su.uSkinTime.value = timeSec;
    su.uSkinLightSweep.value = (su.uSkinLightSweep.value + dt * (0.28 + abBoost * 0.55)) % 1000;
    if (su.uSkinPulseAge.value < 50) {
      su.uSkinPulseAge.value += dt;
    }
    if (visual?.worldTintHex !== undefined) {
      su.uWorldTint.value.setHex(visual.worldTintHex);
    }
    const airspeedNorm = THREE.MathUtils.clamp((visual?.airspeedMps ?? 0) / 450, 0, 2.5);
    const kSmooth = dt > 0 ? 1 - Math.exp(-10 * dt) : 1;
    const rawMach = visual?.mach ?? 0;
    const rawGLoad = visual?.gLoad ?? 1;
    const rawJerk = THREE.MathUtils.clamp(visual?.maneuverJerk ?? 0, 0, 2);
    const rawAb = THREE.MathUtils.clamp(abBoost, 0, 1);
    su.uSkinAirspeed.value += (airspeedNorm - su.uSkinAirspeed.value) * kSmooth;
    su.uSkinMach.value += (rawMach - su.uSkinMach.value) * kSmooth;
    su.uSkinGLoad.value += (rawGLoad - su.uSkinGLoad.value) * kSmooth;
    su.uSkinAB.value += (rawAb - su.uSkinAB.value) * kSmooth;
    su.uSkinDarkness.value += (THREE.MathUtils.clamp(visual?.ambientDarkness ?? 0, 0, 1) - su.uSkinDarkness.value) * kSmooth;
    su.uSkinJerk.value += (rawJerk - su.uSkinJerk.value) * kSmooth;

    const isMyth = this.skinId === 'myth_sovereign';

    // Advance Myth × Machine click-strike timer, 2.6 s Awaken Ritual phase & kinetic Storm Charge [0..1]
    if (this.mythStrikeAge < 5) {
      this.mythStrikeAge += dt;
    }
    if (su.uMythRitualPhase.value < 2.6) {
      su.uMythRitualPhase.value += dt;
      const ph = su.uMythRitualPhase.value;
      if (ph >= 1.30 && !this.mythRitualClimaxFired) {
        this.mythRitualClimaxFired = true;
        if (isMyth) {
          this.triggerMythShockwave();
          if (this.mythArcState) this.rebuildMythArcs();
        }
      }
      if (ph < 0.08) {
        su.uMythRitual.value = 0.55 + 0.45 * (ph / 0.08);
      } else if (ph < 2.2) {
        su.uMythRitual.value = 1.0;
      } else if (ph < 2.6) {
        su.uMythRitual.value = Math.max(0, 1 - (ph - 2.2) / 0.4);
      } else {
        su.uMythRitual.value = 0;
      }
    } else {
      su.uMythRitual.value = 0;
    }

    // Trigger 3D Singularity Shockwave on Mach 1.0 transonic barrier crossing
    if (isMyth && this.mythPrevMach < 1.0 && rawMach >= 1.0) {
      this.triggerMythShockwave();
      su.uMythCharge.value = Math.min(1.0, su.uMythCharge.value + 0.35);
    }
    this.mythPrevMach = rawMach;

    // Smooth kinetic Storm Charge: builds from High-G (>2.2), AB (>0.25), Mach (>0.85), Jerk, Shockwave Pulse & Ritual; breathes gracefully to ~0.22 idle floor
    const idleFloor = 0.22 + 0.03 * Math.sin(timeSec * 1.85);
    const gExc = THREE.MathUtils.clamp((rawGLoad - 2.2) / 5.5, 0, 1);
    const abExc = THREE.MathUtils.clamp((rawAb - 0.25) / 0.75, 0, 1);
    const machExc = THREE.MathUtils.clamp((rawMach - 0.85) / 0.85, 0, 1);
    const jerkExc = THREE.MathUtils.clamp(rawJerk * 0.55, 0, 1);
    const pulseExc = su.uSkinPulseAge.value < 1.2 ? (1 - su.uSkinPulseAge.value / 1.2) * 0.88 : 0;
    const targetCharge = THREE.MathUtils.clamp(
      Math.max(
        idleFloor,
        idleFloor + abExc * 0.72 + gExc * 0.64 + machExc * 0.44 + jerkExc * 0.36,
        pulseExc,
        su.uMythRitual.value,
      ),
      0.18,
      1.0,
    );
    const chargeRate = targetCharge > su.uMythCharge.value ? 3.8 : 0.68;
    const kCharge = dt > 0 ? 1 - Math.exp(-chargeRate * dt) : 1;
    su.uMythCharge.value += (targetCharge - su.uMythCharge.value) * kCharge;

    this.updateSkinFX(dt, timeSec, su.uSkinAB.value, su.uSkinGLoad.value, su.uSkinAirspeed.value);

    const u = this.plumeMat.uniforms;
    u.uThrottle.value = throttle;
    u.uBoost.value = abBoost;
    u.uVacuum.value = vacuum;
    u.uTime.value = timeSec;
    // Subtle translucent blue heat shimmer in dry cruise expanding into a vivid 7-10 m Mach-diamond
    // flame jet under Afterburner Zones 1..3
    const dryVis = THREE.MathUtils.smoothstep(throttle, 0.08, 1.0);
    const len = (0.85 + dryVis * 1.75 + abBoost * 6.8 + vacuum * 2.5) * (isMyth ? 0.68 : 1.0);
    // Under-expanded in vacuum: a little wider, never a balloon
    const widen = 1 + vacuum * 0.45 * (0.3 + throttle);
    const r = widen * (0.82 + 0.16 * dryVis + abBoost * 0.34) * this.plumeScale;
    for (const p of this.plumes) p.scale.set(r, r, (len / 9) * Math.sqrt(this.plumeScale));
    // Natural recessed turbine glow deep behind spinning LP blades: dark metallic contrast at dry cruise
    // (18 spinning titanium blades read sharply!), exploding into incandescent gold-amber under AB1..3!
    this.nozzleGlowMat.opacity = (isMyth ? 0.022 : 0.015) + 0.045 * dryVis + (isMyth ? 0.34 : 0.68) * abBoost;
    if (isMyth) {
      this.nozzleGlowMat.color.setRGB(0.56 - 0.14 * abBoost, 0.42 + 0.42 * abBoost, 1.0);
    } else {
      this.nozzleGlowMat.color.setRGB(1.0, 0.44 + 0.42 * abBoost, 0.12 + 0.40 * abBoost);
    }

    // Spin LP turbine rotors & illuminate radial afterburner flameholder rings proportional to power
    const omegaRadS = 9.0 + throttle * 34.0 + abBoost * 26.0;
    this.rig.turbineAngleRad = (this.rig.turbineAngleRad + omegaRadS * dt) % (Math.PI * 200);
    for (let i = 0; i < this.rig.turbineRotors.length; i++) {
      // Twin-engine jets counter-rotate slightly for balanced visual sheen
      const dir = i % 2 === 0 ? 1 : -1;
      this.rig.turbineRotors[i].rotation.z = this.rig.turbineAngleRad * dir;
    }
    // Keep all spinning LP turbine rotors & front intake compressor fans visible on every livery
    for (const rt of this.rig.turbineRotors) rt.visible = true;
    for (const vm of this.rig.mythVoidMeshes) vm.visible = false;
    for (const lm of this.rig.linerMats) lm.color.setHex(isMyth ? 0x4b3326 : 0x171a20);
    for (const fg of this.rig.flameholderGroups) fg.visible = !isMyth;
    for (const im of this.rig.mythIgniterMeshes) im.visible = isMyth;
    for (const imMat of this.rig.mythIgniterMats) {
      imMat.uniforms.uTime.value = timeSec;
      imMat.uniforms.uBoost.value = abBoost;
    }
    const fhEmissive = 0.02 + 0.12 * dryVis + 2.8 * abBoost;
    for (const fm of this.rig.flameholderMats) {
      fm.emissiveIntensity = fhEmissive;
      fm.emissive.setRGB(1.0, 0.32 + 0.50 * abBoost, 0.05 + 0.42 * abBoost);
    }

    this.applyRigAnimation(dt, timeSec, visual);
    if (this.nocturneB2) {
      this.nocturneB2.update({
        dt,
        timeSec,
        throttle,
        boost: abBoost,
        darkness: visual?.ambientDarkness ?? 0,
        gear: this.rig.smooth.gear,
        cmdRoll: visual?.surfaces?.cmdRoll ?? 0,
        cmdPitch: visual?.surfaces?.cmdPitch ?? 0,
        cmdYaw: visual?.surfaces?.cmdYaw ?? 0,
        onGround: visual?.onGround ?? false,
        groundSpeedMs: visual?.groundSpeedMs ?? 0,
      });
    }

    // Anti-collision strobes active in flight (suppressed cleanly in parked Hangar bay; compact nav pinpoints stay refined)
    const ph = timeSec % 1.4;
    const on = this.crew.visible && (ph < 0.05 || (ph > 0.16 && ph < 0.21));
    for (const s of this.strobes) s.visible = on;
    for (const s of this.navLights) (s.material as THREE.SpriteMaterial).opacity = this.crew.visible ? 0.9 : 0.48;
  }

  public setPilotVisible(v: boolean, interiorWeight = v ? 0 : 1): void {
    this.pilot.visible = v;
    const w = THREE.MathUtils.clamp(interiorWeight, 0, 1);
    // Smoothly transition exterior canopy glass opacity across chase -> cockpit transitions
    this.canopyGlass.opacity = THREE.MathUtils.lerp(0.2, 0.06, w);
    this.canopyGlass.envMapIntensity = THREE.MathUtils.lerp(0.8, 0.35, w);
    this.applyCanopyMaterialProps();
  }

  public dispose(): void {
    this.disposed = true;
    this.clearLoadedAirframe();
    this.loadedExtras.clear();
    this.kestrelExtras.clear();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
