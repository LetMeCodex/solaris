import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * Physical camera EV100 metering and Troy Sobotka AgX filmic look grade for flight.
 *
 * AutoExposurePass meters the linear HDR world (before the cockpit overlay is drawn) via a
 * trimmed, center- and ground-weighted log2-luminance reduction:
 *  - Darkest (~5%) and brightest (~2% solar disc / specular spike) outliers are smoothly trimmed
 *    so looking near the Sun never crushes the terrain or cockpit into pitch black.
 *  - Computes physical EV100 = log2(L_avg * S / K) (ISO 100, K = 12.5, Filament / Frostbite model)
 *    with asymmetric iris adaptation: fast bright-adaptation (tauBright ~ 0.35 s) when turning
 *    into sunlight and slower dark-adaptation (tauDark ~ 1.4 s) when diving into canyon shadows.
 *
 * ColorGradeShader applies Troy Sobotka's AgX Punchy Filmic Look (AgX inset -> CDL contrast /
 * shadow anchor / chroma -> AgX outset) in display space after Three.js AgXToneMapping, killing
 * milky atmospheric washout while preserving silky highlight rolloff to crisp white and legible
 * dark cockpit instruments.
 */

/** Physical camera EV100 from scene-referred average luminance (cd/m^2, ISO S = 100, K = 12.5). */
export function computeEv100(avgLuminance: number, calibrationK = 12.5, isoS = 100): number {
  const safeLum = Number.isFinite(avgLuminance) ? Math.max(avgLuminance, 1e-5) : 0.18;
  return Math.log2((safeLum * isoS) / Math.max(calibrationK, 1e-4));
}

/** Convert EV100 into a clamped linear exposure multiplier calibrated around middle-grey `key`. */
export function ev100ToExposure(ev100: number, key = 0.235, minGain = 0.42, maxGain = 1.55, calibrationK = 12.5, isoS = 100): number {
  const safeEv = Number.isFinite(ev100) ? ev100 : 0;
  const avgLum = (Math.pow(2, safeEv) * calibrationK) / Math.max(isoS, 1e-4);
  const raw = key / Math.max(avgLum, 1e-4);
  return THREE.MathUtils.clamp(raw, minGain, maxGain);
}

/** Asymmetric physical eye/camera luminance adaptation step (fast into light, slow into dark). */
export function asymmetricAdapt(
  prevLuminance: number,
  targetLuminance: number,
  dtSec: number,
  tauBright = 0.35,
  tauDark = 1.4,
): number {
  const target = Number.isFinite(targetLuminance) ? Math.max(targetLuminance, 1e-4) : 0.18;
  if (!Number.isFinite(prevLuminance) || prevLuminance <= 0) return target;
  const dt = Math.max(0, Math.min(0.5, dtSec));
  const tau = target > prevLuminance ? Math.max(0.02, tauBright) : Math.max(0.02, tauDark);
  const blend = 1 - Math.exp(-dt / tau);
  return prevLuminance + (target - prevLuminance) * blend;
}

const quadVert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const lumFrag = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform float uLowTrim;
uniform float uHighTrim;
varying vec2 vUv;
void main() {
  vec3 raw = texture2D(tDiffuse, vUv).rgb;
  // Guard NaN/Inf without isnan() (clean ANGLE D3D11 compilation)
  vec3 c = vec3(
    raw.r >= 0.0 ? (raw.r <= 1024.0 ? raw.r : 1024.0) : 0.0,
    raw.g >= 0.0 ? (raw.g <= 1024.0 ? raw.g : 1024.0) : 0.0,
    raw.b >= 0.0 ? (raw.b <= 1024.0 ? raw.b : 1024.0) : 0.0
  );
  float l = max(dot(c, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
  // Smooth histogram-equivalent outlier trimming: ignore deepest ~5% crushed shadows and top ~2% solar spikes
  float darkKeep = smoothstep(uLowTrim * 0.25, uLowTrim, l);
  float brightKeep = 1.0 - 0.88 * smoothstep(uHighTrim, uHighTrim * 4.0, l);
  float outlierW = mix(0.06, 1.0, darkKeep * brightKeep);
  // Center-weighted & ground-aware flight metering (open sky counted at 32%, lower horizon +28%)
  vec2 d = vUv - 0.5;
  float centerW = 0.72 + 0.56 * exp(-dot(d, d) * 3.2);
  float sky = step(0.9999999, texture2D(tDepth, vUv).x);
  float w = mix(1.0, 0.32, sky) * (1.0 + 0.28 * step(vUv.y, 0.46)) * centerW * outlierW;
  gl_FragColor = vec4(log2(l) * w, w, 0.0, 1.0);
}`;

const down8Frag = /* glsl */ `
uniform sampler2D tLum;
varying vec2 vUv;
void main() {
  vec2 texel = 1.0 / vec2(64.0, 64.0);
  vec2 base = (floor(vUv * 8.0) * 8.0 + 0.5) * texel;
  vec2 acc = vec2(0.0);
  for (int y = 0; y < 8; y += 2) {
    for (int x = 0; x < 8; x += 2) {
      acc += textureLod(tLum, base + vec2(float(x), float(y)) * texel, 0.0).rg;
    }
  }
  gl_FragColor = vec4(acc / 16.0, 0.0, 1.0);
}`;

const adaptFrag = /* glsl */ `
uniform sampler2D tLum;
uniform sampler2D tPrev;
uniform float uBlendBright;
uniform float uBlendDark;
uniform float uReset;
varying vec2 vUv;
void main() {
  vec2 texel = 1.0 / vec2(8.0, 8.0);
  vec2 acc = vec2(0.0);
  for (int y = 0; y < 8; y++) {
    for (int x = 0; x < 8; x++) {
      acc += textureLod(tLum, (vec2(float(x), float(y)) + 0.5) * texel, 0.0).rg;
    }
  }
  float avgLog2 = clamp(acc.x / max(acc.y, 1e-4), -12.0, 8.0);
  float avg = exp2(avgLog2);
  float prev = texture2D(tPrev, vec2(0.5)).r;
  float blend = (avg > prev) ? uBlendBright : uBlendDark;
  float a = (prev > 0.0 && uReset < 0.5) ? mix(prev, avg, blend) : avg;
  // Physical EV100 (ISO 100, K = 12.5) stored in .g for inspection
  float ev100 = log2(max(a * 8.0, 1e-5));
  gl_FragColor = vec4(a, ev100, 0.0, 1.0);
}`;

const applyFrag = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tAdapted;
uniform float uKey;
uniform float uMin;
uniform float uMax;
uniform float uAmount;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(tDiffuse, vUv);
  float avg = max(texture2D(tAdapted, vec2(0.5)).r, 1e-4);
  float k = clamp(uKey / avg, uMin, uMax);
  gl_FragColor = vec4(c.rgb * mix(1.0, k, uAmount), c.a);
}`;

export class AutoExposurePass extends Pass {
  /** 0 off .. 1 full metering. */
  public amount = 1;
  /** Target scene-referred key luminance (calibrated for crisp AgX daylight & golden hour). */
  public key = 0.23;
  /** Minimum exposure attenuation when staring into blinding sunlight / clouds. */
  public minGain = 0.42;
  /**
   * Maximum exposure lift: 1.55 by day and in space; elevated slightly at night low over Earth
   * so terrain remains readable without washing out velvet night skies.
   */
  public maxGain = 1.55;
  /** Fast physical bright-adaptation time constant (seconds) when pitching into sunlight. */
  public tauBright = 0.35;
  /** Slower physical dark-adaptation time constant (seconds) when diving into canyon shadows. */
  public tauDark = 1.4;
  /** Dark outlier trim luminance (~5% floor). */
  public lowTrimLum = 0.012;
  /** Bright outlier trim luminance (~2% solar highlight ceiling). */
  public highTrimLum = 4.5;
  /** Where the scene's depth is this frame, when an earlier pass has moved on from its buffer. */
  public depthSource: () => THREE.Texture | null = () => null;

  private lumTarget = new THREE.WebGLRenderTarget(64, 64, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  private midTarget = new THREE.WebGLRenderTarget(8, 8, {
    type: THREE.FloatType,
    depthBuffer: false,
    generateMipmaps: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  });
  private adapt = [
    new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.FloatType,
      depthBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    }),
    new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.FloatType,
      depthBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    }),
  ];
  private ping = 0;
  private needsReset = true;
  private lumQuad: FullScreenQuad;
  private down8Quad: FullScreenQuad;
  private adaptQuad: FullScreenQuad;
  private applyQuad: FullScreenQuad;
  private lumMat: THREE.ShaderMaterial;
  private down8Mat: THREE.ShaderMaterial;
  private adaptMat: THREE.ShaderMaterial;
  private applyMat: THREE.ShaderMaterial;
  private last = 0;

  constructor() {
    super();
    this.enabled = false;
    this.needsSwap = true;
    this.lumMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tDepth: { value: null },
        uLowTrim: { value: this.lowTrimLum },
        uHighTrim: { value: this.highTrimLum },
      },
      vertexShader: quadVert,
      fragmentShader: lumFrag,
      depthTest: false,
      depthWrite: false,
    });
    this.down8Mat = new THREE.ShaderMaterial({
      uniforms: { tLum: { value: this.lumTarget.texture } },
      vertexShader: quadVert,
      fragmentShader: down8Frag,
      depthTest: false,
      depthWrite: false,
    });
    this.adaptMat = new THREE.ShaderMaterial({
      uniforms: {
        tLum: { value: this.midTarget.texture },
        tPrev: { value: null },
        uBlendBright: { value: 1 },
        uBlendDark: { value: 1 },
        uReset: { value: 1 },
      },
      vertexShader: quadVert,
      fragmentShader: adaptFrag,
      depthTest: false,
      depthWrite: false,
    });
    this.applyMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tAdapted: { value: null },
        uKey: { value: this.key },
        uMin: { value: this.minGain },
        uMax: { value: this.maxGain },
        uAmount: { value: 1 },
      },
      vertexShader: quadVert,
      fragmentShader: applyFrag,
      depthTest: false,
      depthWrite: false,
    });
    this.lumQuad = new FullScreenQuad(this.lumMat);
    this.down8Quad = new FullScreenQuad(this.down8Mat);
    this.adaptQuad = new FullScreenQuad(this.adaptMat);
    this.applyQuad = new FullScreenQuad(this.applyMat);
  }

  /** Reset adapted luminance on instant camera teleport / hard cut so the first frame exposes cleanly. */
  public reset(): void {
    this.needsReset = true;
    this.last = 0;
  }

  public render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    const now = performance.now();
    const dt = this.last ? Math.min(0.25, Math.max(0.001, (now - this.last) / 1000)) : 1;
    this.last = now;
    const prev = renderer.getRenderTarget();

    // 1. Trimmed log2-luminance map (64x64) -> 8x8 -> 1x1 explicit downsample (zero glGenerateMipmap on HalfFloat)
    this.lumMat.uniforms.tDiffuse.value = readBuffer.texture;
    this.lumMat.uniforms.tDepth.value = this.depthSource() ?? readBuffer.depthTexture;
    this.lumMat.uniforms.uLowTrim.value = this.lowTrimLum;
    this.lumMat.uniforms.uHighTrim.value = this.highTrimLum;
    renderer.setRenderTarget(this.lumTarget);
    this.lumQuad.render(renderer);

    renderer.setRenderTarget(this.midTarget);
    this.down8Quad.render(renderer);

    // 2. Asymmetric EV100 physical adaptation (tauBright ~ 0.35s into sun, tauDark ~ 1.4s into shadow)
    const src = this.adapt[this.ping];
    const dst = this.adapt[1 - this.ping];
    this.adaptMat.uniforms.tPrev.value = src.texture;
    this.adaptMat.uniforms.uBlendBright.value = 1 - Math.exp(-dt / Math.max(0.02, this.tauBright));
    this.adaptMat.uniforms.uBlendDark.value = 1 - Math.exp(-dt / Math.max(0.02, this.tauDark));
    this.adaptMat.uniforms.uReset.value = this.needsReset ? 1 : 0;
    this.needsReset = false;
    renderer.setRenderTarget(dst);
    this.adaptQuad.render(renderer);
    this.ping = 1 - this.ping;

    // 3. Apply linear HDR exposure gain
    this.applyMat.uniforms.tDiffuse.value = readBuffer.texture;
    this.applyMat.uniforms.tAdapted.value = dst.texture;
    this.applyMat.uniforms.uKey.value = this.key;
    this.applyMat.uniforms.uMin.value = this.minGain;
    this.applyMat.uniforms.uMax.value = this.maxGain;
    this.applyMat.uniforms.uAmount.value = this.amount;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.applyQuad.render(renderer);
    renderer.setRenderTarget(prev);
  }

  public dispose(): void {
    this.lumTarget.dispose();
    this.midTarget.dispose();
    for (const t of this.adapt) t.dispose();
    this.lumMat.dispose();
    this.down8Mat.dispose();
    this.adaptMat.dispose();
    this.applyMat.dispose();
    this.lumQuad.dispose();
    this.down8Quad.dispose();
    this.adaptQuad.dispose();
    this.applyQuad.dispose();
  }
}

/** Photographic film look presets modeled on Takram's clean AgX & HaldCLUT cinema emulsions. */
export type FilmLookPreset =
  | 'natural-agx'
  | 'agfa-precisa'
  | 'fuji-provia'
  | 'kodak-portra'
  | 'golden-cinema';

export interface FilmLookConfig {
  readonly id: FilmLookPreset;
  readonly label: string;
  readonly shadows: readonly [number, number, number];
  readonly highlights: readonly [number, number, number];
  readonly balance: readonly [number, number, number];
  readonly contrast: number;
  readonly saturation: number;
  readonly agxPunch: number;
  readonly dehaze: number;
  readonly vignette: number;
  readonly grain: number;
}

export const FILM_LOOK_PRESETS: Record<FilmLookPreset, FilmLookConfig> = {
  'natural-agx': {
    id: 'natural-agx',
    label: 'Natural AgX',
    shadows: [0.0, 0.0, 0.0],
    highlights: [0.004, 0.002, -0.003],
    balance: [1.0, 1.0, 1.0],
    contrast: 0.24,
    saturation: 1.12,
    agxPunch: 0.58,
    dehaze: 0.1,
    vignette: 0.07,
    grain: 0.0014,
  },
  'agfa-precisa': {
    id: 'agfa-precisa',
    label: 'Agfa Precisa 100',
    shadows: [-0.004, 0.001, 0.009],
    highlights: [0.006, 0.004, -0.002],
    balance: [0.99, 1.0, 1.02],
    contrast: 0.3,
    saturation: 1.18,
    agxPunch: 0.68,
    dehaze: 0.13,
    vignette: 0.09,
    grain: 0.0018,
  },
  'fuji-provia': {
    id: 'fuji-provia',
    label: 'Fuji Provia 100F',
    shadows: [-0.003, 0.002, 0.006],
    highlights: [0.002, 0.005, 0.004],
    balance: [0.985, 1.005, 1.015],
    contrast: 0.27,
    saturation: 1.16,
    agxPunch: 0.64,
    dehaze: 0.11,
    vignette: 0.08,
    grain: 0.0015,
  },
  'kodak-portra': {
    id: 'kodak-portra',
    label: 'Kodak Portra 400',
    shadows: [0.006, 0.003, -0.002],
    highlights: [0.012, 0.007, -0.008],
    balance: [1.015, 1.002, 0.982],
    contrast: 0.18,
    saturation: 1.05,
    agxPunch: 0.52,
    dehaze: 0.06,
    vignette: 0.06,
    grain: 0.0022,
  },
  'golden-cinema': {
    id: 'golden-cinema',
    label: 'Golden Cinema',
    shadows: [-0.007, -0.002, 0.011],
    highlights: [0.022, 0.01, -0.014],
    balance: [1.02, 1.0, 0.975],
    contrast: 0.32,
    saturation: 1.18,
    agxPunch: 0.72,
    dehaze: 0.14,
    vignette: 0.1,
    grain: 0.0018,
  },
};

/** Apply a photographic film look preset onto `ColorGradeShader` uniforms with zero allocations. */
export function applyFilmLookPreset(
  uniforms: Record<string, THREE.IUniform>,
  preset: FilmLookPreset,
): FilmLookConfig {
  const cfg = FILM_LOOK_PRESETS[preset] ?? FILM_LOOK_PRESETS['natural-agx'];
  if (uniforms.uShadows?.value instanceof THREE.Vector3) {
    uniforms.uShadows.value.set(cfg.shadows[0], cfg.shadows[1], cfg.shadows[2]);
  }
  if (uniforms.uHighlights?.value instanceof THREE.Vector3) {
    uniforms.uHighlights.value.set(cfg.highlights[0], cfg.highlights[1], cfg.highlights[2]);
  }
  if (uniforms.uBalance?.value instanceof THREE.Vector3) {
    uniforms.uBalance.value.set(cfg.balance[0], cfg.balance[1], cfg.balance[2]);
  }
  if (uniforms.uContrast) uniforms.uContrast.value = cfg.contrast;
  if (uniforms.uSaturation) uniforms.uSaturation.value = cfg.saturation;
  if (uniforms.uAgxPunch) uniforms.uAgxPunch.value = cfg.agxPunch;
  if (uniforms.uDehaze) uniforms.uDehaze.value = cfg.dehaze;
  if (uniforms.uVignette) uniforms.uVignette.value = cfg.vignette;
  if (uniforms.uGrain) uniforms.uGrain.value = cfg.grain;
  return cfg;
}

/**
 * Photographic Troy Sobotka AgX Filmic Look & Anti-Banding Dither Grade (display space after OutputPass).
 *
 * Calibrated to Takram `three-geospatial`'s clean photographic AgX neutral-filmic balance:
 *  - Applies canonical AgX Inset -> restrained ASC CDL clarity/rolloff -> film balance -> AgX Outset
 *    so cities (Tokyo/London), red-rock canyons, and clouds read like 35mm cinema photography without
 *    cartoon saturation or harsh blue/orange shadow casts.
 *  - Supports selectable photographic film looks (`natural-agx`, `agfa-precisa`, `fuji-provia`,
 *    `kodak-portra`, `golden-cinema`) via `applyFilmLookPreset`.
 *  - Finishes with dedicated 3-channel triangular-PDF Interleaved Gradient Noise anti-banding
 *    dithering (`DitheringEffect` equivalent) so AgX skies and light shafts exhibit zero 8-bit banding.
 *
 * Note: Final-stage AMD FidelityFX CAS runs AFTER SMAA & LensShader inside LensPipeline so lens
 * warping never softens sharpened edges (`uSharpen` stays 0 by default here, kept for API compat).
 */
export const ColorGradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAmount: { value: 1 },
    uShadows: { value: new THREE.Vector3(0.0, 0.0, 0.0) },
    uHighlights: { value: new THREE.Vector3(0.004, 0.002, -0.003) },
    uBalance: { value: new THREE.Vector3(1.0, 1.0, 1.0) },
    uContrast: { value: 0.24 },
    uSaturation: { value: 1.12 },
    uAgxPunch: { value: 0.58 },
    uDehaze: { value: 0.1 },
    uWarm: { value: 0 },
    uVignette: { value: 0.07 },
    uGrain: { value: 0.0014 },
    uTime: { value: 0 },
    uSharpen: { value: 0.0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uAmount;
    uniform float uSharpen;
    uniform vec3 uShadows;
    uniform vec3 uHighlights;
    uniform vec3 uBalance;
    uniform float uContrast;
    uniform float uSaturation;
    uniform float uAgxPunch;
    uniform float uDehaze;
    uniform float uWarm;
    uniform float uVignette;
    uniform float uGrain;
    uniform float uTime;
    varying vec2 vUv;

    // Canonical Troy Sobotka AgX Rec.709 inset & outset matrices (column-major GLSL, matches lygia / Blender AgX)
    const mat3 AGX_INSET = mat3(
      vec3(0.842479062253094,  0.0423282422610123, 0.0423756549057051),
      vec3(0.0784335999999992, 0.878468636469772,  0.0784336),
      vec3(0.0792237451477643, 0.0791661274605434, 0.879142973793104)
    );
    const mat3 AGX_OUTSET = mat3(
      vec3( 1.19687900512017,  -0.0528968517574562, -0.0529716355144438),
      vec3(-0.0980208811401368, 1.15190312990417,   -0.0980434501171241),
      vec3(-0.0990297440797205,-0.0989611768448433,  1.15107367264116)
    );

    float ign(vec2 p) {
      return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
    }

    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec3 col = clamp(c.rgb, 0.0, 1.0);

      // Optional legacy local CAS hook (final display-space AMD CAS runs post-LensShader in LensPipeline)
      if (uSharpen > 0.001) {
        vec2 px = 1.0 / max(vec2(textureSize(tDiffuse, 0)), vec2(1.0));
        vec3 n = texture2D(tDiffuse, vUv + vec2(0.0, px.y)).rgb;
        vec3 s = texture2D(tDiffuse, vUv - vec2(0.0, px.y)).rgb;
        vec3 e = texture2D(tDiffuse, vUv + vec2(px.x, 0.0)).rgb;
        vec3 w = texture2D(tDiffuse, vUv - vec2(px.x, 0.0)).rgb;
        vec3 mn = min(min(min(n, s), min(e, w)), col);
        vec3 mx = max(max(max(n, s), max(e, w)), col);
        vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
        vec3 wt = amp * (-1.0 / mix(8.0, 5.0, clamp(uSharpen, 0.0, 1.0)));
        col = clamp((col + (n + s + e + w) * wt) / (1.0 + 4.0 * wt), 0.0, 1.0);
      }

      // 1. Photographic AgX Filmic Look (sRGB -> linear -> AgX Inset -> restrained CDL -> AgX Outset -> sRGB)
      vec3 lin = pow(max(col, vec3(0.0)), vec3(2.2));
      vec3 agx = max(AGX_INSET * lin, vec3(0.0));
      // Subtle dark-floor clarity anchor: lifts hazy mid-shadows cleanly while protecting cockpit blacks
      float agxL = dot(agx, vec3(0.2126, 0.7152, 0.0722));
      float dehazeToe = uDehaze * smoothstep(0.014, 0.16, agxL) * (1.0 - smoothstep(0.42, 0.85, agxL));
      agx = max(agx - vec3(dehazeToe * 0.052), vec3(0.0));
      // Refined ASC CDL power (1.0..1.12) + gentle highlight-preserving AgX chromatic balance
      vec3 punched = pow(max(agx, vec3(0.0)), vec3(mix(1.0, 1.12, uAgxPunch)));
      float pL = dot(punched, vec3(0.2126, 0.7152, 0.0722));
      float agxSat = mix(1.0, 1.10, uAgxPunch) * mix(1.0, 0.55, smoothstep(0.68, 0.98, pL));
      punched = max(mix(vec3(pL), punched, max(1.0, agxSat)), vec3(0.0));
      vec3 linOut = max((AGX_OUTSET * punched) * uBalance, vec3(0.0));
      col = pow(clamp(linOut, 0.0, 1.0), vec3(1.0 / 2.2));

      // 2. Neutral-filmic split-tone & restrained golden-hour atmospheric balance
      float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float warmHueMask = smoothstep(-0.14, 0.20, col.r - col.b);
      vec3 hi = uHighlights * (0.45 + 0.55 * warmHueMask) + vec3(0.048, 0.016, -0.030) * uWarm * warmHueMask;
      vec3 twilightCobalt = vec3(-0.008, -0.002, 0.016) * uWarm * (1.0 - warmHueMask) * smoothstep(0.08, 0.65, l);
      float shadowMask = smoothstep(0.025, 0.24, l) * (1.0 - smoothstep(0.24, 0.60, l));
      float hiMask = smoothstep(0.42, 0.96, l) * (1.0 - 0.55 * smoothstep(0.92, 1.0, l));
      col += uShadows * shadowMask + hi * hiMask + twilightCobalt;

      // 3. Controlled photographic S-curve contrast (protects dark cockpit instruments & highlight rolloff)
      vec3 sCurve = col * col * (3.0 - 2.0 * col);
      float curveMask = smoothstep(0.015, 0.08, l) * (1.0 - 0.35 * smoothstep(0.88, 1.0, l));
      col = mix(col, sCurve, uContrast * curveMask);

      // 4. True-to-life photographic saturation (desaturates cleanly into white on AgX specular peaks)
      float l2 = dot(col, vec3(0.2126, 0.7152, 0.0722));
      float satBoost = mix(uSaturation, 1.0 + (uSaturation - 1.0) * 0.28, smoothstep(0.62, 0.96, l2));
      col = mix(vec3(l2), col, satBoost);

      // 5. Restrained cos^4 optical corner vignette
      vec2 d = vUv - 0.5;
      col *= 1.0 - uVignette * smoothstep(0.32, 0.94, dot(d, d) * 2.0);

      // 6. Dedicated 3-channel triangular-PDF IGN anti-banding dithering (Takram DitheringEffect equivalent)
      //    plus subtle optional film micro-grain so AgX skies and light shafts have zero 8-bit contour bands.
      float peak = max(col.r, max(col.g, col.b));
      float ditherMask = smoothstep(0.001, 0.012, peak);
      vec2 px = gl_FragCoord.xy;
      vec3 d1 = vec3(ign(px), ign(px + vec2(17.0, 31.0)), ign(px + vec2(47.0, 11.0)));
      vec3 d2 = vec3(ign(px + vec2(5.5, 13.5)), ign(px + vec2(29.5, 7.5)), ign(px + vec2(61.5, 23.5)));
      vec3 triDither = (d1 + d2) - 1.0;
      col += triDither * (1.0 / 255.0) * ditherMask;

      if (uGrain > 0.00005) {
        float tOff = fract(uTime * 0.6180339) * 64.0;
        float g1 = ign(px + vec2(tOff, tOff * 1.37));
        float g2 = ign(px + vec2(17.3 - tOff, 31.7 + tOff * 0.73));
        col += ((g1 + g2) - 1.0) * uGrain * (0.55 + 0.45 * (1.0 - l2)) * ditherMask;
      }

      gl_FragColor = vec4(mix(c.rgb, clamp(col, 0.0, 1.0), uAmount), c.a);
    }`,
};
