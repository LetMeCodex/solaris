import * as THREE from 'three';
import {
  JET_SKIN_BY_ID,
  getJetSkinPbrProfile,
  type JetSkinId,
  type JetSkinPbrProfile,
} from '../flight/JetSkins';
import type { ShadowRig } from './ShadowRig';

/**
 * Photorealistic Physically-Based Aircraft Material Enhancer (Filament GGX Clearcoat,
 * 10x-20x Micro-Detail Rivet/Panel Maps, Thin-Film Titanium Heat Iridescence,
 * Brushed-Metal Anisotropy, Crevice AO, Belly Bounce & Shadow Calibration).
 *
 * Designed to wrap any loaded `JetModel` root (Su-30MKI, JAS 39 Gripen, Kestrel) without
 * breaking `JetModel`'s `fpEvalSkin` uniform contracts or mutating `JetModel.ts`.
 */

export type JetSurfaceRole = 'hull' | 'canopy' | 'nozzle' | 'brushed_metal' | 'skip';

export interface JetMicroDetailMaps {
  /** Tangent-space micro-detail normal map (recessed panel seams, countersunk rivets, micro-grain). */
  normalMap: THREE.DataTexture;
  /** Packed RGBA map: R = micro-roughness, G = micro-cavity AO, B = brushed aniso grain, A = bevel glint. */
  roughnessMap: THREE.DataTexture;
  dispose(): void;
}

export interface JetMaterialEnhanceOptions {
  /** Active livery id (drives clearcoat, specular boost, crevice AO & Myth lightning calibration). */
  skin?: JetSkinId;
  /** Active airframe archetype for structural crevice & nozzle heat-zone calibration. */
  airframe?: 'su30' | 'gripen' | 'b2' | 'kestrel';
  /** Optional ShadowRig to enable crisp 3-cascade Vogel-disk PCSS self-shadowing on the aircraft. */
  shadowRig?: ShadowRig | null;
  /** Initial world-space direction pointing toward the Sun / key light. */
  sunDirWorld?: THREE.Vector3;
  /** Initial sunlight / key light color. */
  sunColor?: THREE.ColorRepresentation;
  /** Initial sunlight / key intensity scale. */
  sunIntensity?: number;
  /** Initial upward terrain / cloud / hangar-floor bounce tint on belly. */
  bellyBounceColor?: THREE.ColorRepresentation;
  /** Enable/disable self-shadow reception on exterior hull meshes (default true). */
  enableSelfShadows?: boolean;
  /** Optional warm/cool rim-light separation tint & strength (ideal for Hangar studio silhouette). */
  rimColor?: THREE.ColorRepresentation;
  rimStrength?: number;
  /** Outdoor sky-dome clearcoat reflection strength [0..1] (1 in daytime flight, low in dark Hangar/space). */
  skyReflStrength?: number;
}

export interface JetMaterialUpdateParams {
  /** Normalized world-space direction pointing toward the Sun / primary key light. */
  sunDirWorld?: THREE.Vector3;
  /** Sunlight / key light color. */
  sunColor?: THREE.ColorRepresentation;
  /** Sunlight / key intensity multiplier. */
  sunIntensity?: number;
  /** Indirect terrain/cloud/floor hemisphere bounce tint on aircraft belly. */
  bellyBounceColor?: THREE.ColorRepresentation;
  /** Optional rim separation color & strength. */
  rimColor?: THREE.ColorRepresentation;
  rimStrength?: number;
  /** Outdoor sky-dome clearcoat reflection strength [0..1]. */
  skyReflStrength?: number;
  /** Elapsed time (s) for subtle electric lightning shimmer. */
  timeSec?: number;
}

export interface JetMaterialUniforms {
  uJmMicroNormalMap: { value: THREE.DataTexture };
  uJmMicroRoughMap: { value: THREE.DataTexture };
  uJmSunDirWorld: { value: THREE.Vector3 };
  uJmSunColor: { value: THREE.Color };
  uJmSunIntensity: { value: number };
  uJmBellyBounceColor: { value: THREE.Color };
  uJmBellyBounceStrength: { value: number };
  uJmRimColor: { value: THREE.Color };
  uJmRimStrength: { value: number };
  uJmSkyReflStrength: { value: number };
  uJmSkinMode: { value: number };
  uJmAirframeType: { value: number };
  uJmMicroTileScale: { value: number };
  uJmMicroNormalStrength: { value: number };
  uJmMicroRoughMin: { value: number };
  uJmMicroRoughMax: { value: number };
  uJmClearcoatBoost: { value: number };
  uJmClearcoatRoughness: { value: number };
  uJmSunSpecBoost: { value: number };
  uJmCreviceStrength: { value: number };
  uJmNozzleIridescence: { value: number };
  uJmEmissiveCoreBoost: { value: number };
  uJmReliefContrast: { value: number };
  uJmTime: { value: number };
}

export interface JetMaterialEnhancer {
  readonly uniforms: JetMaterialUniforms;
  readonly enhancedCount: number;
  readonly roleCounts: Readonly<Record<JetSurfaceRole, number>>;
  /** Update per-frame lighting / bounce uniforms with zero heap allocations. */
  update(params: JetMaterialUpdateParams): void;
  /** Sync PBR clearcoat, micro-roughness, envMapIntensity & shader uniforms after a skin switch. */
  syncSkin(skin: JetSkinId): void;
  /** Sync airframe archetype (`'su30'`, `'gripen'`, `'b2'`, or `'kestrel'`). */
  syncAirframe(airframe: 'su30' | 'gripen' | 'b2' | 'kestrel'): void;
  /** Re-scan `root` for newly attached meshes (e.g. after async GLB load). */
  refresh(): void;
  /** Dispose enhancer resources cleanly. */
  dispose(): void;
}

// ------------------------------------------------------------------ Deterministic Micro-Detail Generator

function hash2d(x: number, y: number): number {
  const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function tileableValueNoise(u: number, v: number, period: number): number {
  const fx = u * period;
  const fy = v * period;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = fx - ix;
  const ty = fy - iy;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const x0 = ((ix % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y0 = ((iy % period) + period) % period;
  const y1 = (y0 + 1) % period;
  const a = hash2d(x0, y0);
  const b = hash2d(x1, y0);
  const c = hash2d(x0, y1);
  const d = hash2d(x1, y1);
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
}

let sharedMicroMaps: JetMicroDetailMaps | null = null;

/**
 * Synthesize seamless, tileable procedural aerospace micro-detail Normal + Roughness/Cavity/Aniso
 * `DataTexture`s (`size × size`, default `512 × 512`).
 *
 * Pure typed-array synthesis works identically in WebGL browsers and headless Node/Vitest.
 */
export function createJetMicroDetailMaps(size = 512): JetMicroDetailMaps {
  const S = Math.max(64, size);
  const height = new Float32Array(S * S);
  const rough = new Float32Array(S * S);
  const cavity = new Float32Array(S * S);
  const aniso = new Float32Array(S * S);
  const bevel = new Float32Array(S * S);

  const panelRows = 4;
  const panelCols = 4;
  const rowH = S / panelRows;
  const colW = S / panelCols;

  for (let y = 0; y < S; y++) {
    const v = y / S;
    const rowIdx = Math.floor(y / rowH);
    const localY = y - rowIdx * rowH;
    const distYSeam = Math.min(localY, rowH - localY);

    for (let x = 0; x < S; x++) {
      const u = x / S;
      const stagger = rowIdx % 2 === 1 ? colW * 0.5 : 0;
      const sxCoord = (x + stagger) % S;
      const colIdx = Math.floor(sxCoord / colW);
      const localX = sxCoord - colIdx * colW;
      const distXSeam = Math.min(localX, colW - localX);
      const idx = y * S + x;

      // Subtle per-panel tone & micro-grain roughness variance
      const panelSeed = hash2d(colIdx * 17 + 3, rowIdx * 29 + 7);
      const grainA = tileableValueNoise(u, v, 32);
      const grainB = tileableValueNoise(u + 0.37, v + 0.61, 96);
      const microGrain = grainA * 0.58 + grainB * 0.42;

      // Directional brushed metallic micro-streaks (high frequency across V, stretched along U)
      const brushed =
        tileableValueNoise(u, v, 16) * 0.35 +
        tileableValueNoise(u * 0.25, v, 128) * 0.65;

      let h = 0.52 + (panelSeed - 0.5) * 0.010 + (microGrain - 0.5) * 0.008;
      let r = 0.18 + (panelSeed - 0.5) * 0.045 + (microGrain - 0.5) * 0.045;
      let ao = 1.0;
      let bev = 0.0;

      // Primary recessed aerospace panel seams with crisp hairline beveled shoulders (spotless factory finish!)
      const minSeam = Math.min(distXSeam, distYSeam);
      if (minSeam < 1.8) {
        const t = minSeam / 1.8;
        const grooveDepth = (1 - t * t) * 0.32;
        h -= grooveDepth;
        r = Math.max(r, 0.54 * (1 - t) + r * t);
        ao = Math.min(ao, 0.52 + 0.48 * t);
      } else if (minSeam < 3.6) {
        // Subtle sunlit chamfer edge right beside panel seam
        const edge = 1 - Math.abs(minSeam - 2.6) / 1.0;
        h += Math.max(0, edge) * 0.038;
        bev = Math.max(bev, Math.max(0, edge));
      }

      // Secondary recessed inspection hatch inside alternating panels
      if ((rowIdx + colIdx) % 2 === 0) {
        const hx0 = colW * 0.22;
        const hx1 = colW * 0.66;
        const hy0 = rowH * 0.26;
        const hy1 = rowH * 0.70;
        const inHatchX = localX >= hx0 - 2 && localX <= hx1 + 2;
        const inHatchY = localY >= hy0 - 2 && localY <= hy1 + 2;
        if (inHatchX && inHatchY) {
          const dHx = Math.min(Math.abs(localX - hx0), Math.abs(localX - hx1));
          const dHy = Math.min(Math.abs(localY - hy0), Math.abs(localY - hy1));
          const dH = Math.min(dHx, dHy);
          if (dH < 1.5 && localX >= hx0 - 1.5 && localX <= hx1 + 1.5 && localY >= hy0 - 1.5 && localY <= hy1 + 1.5) {
            const t = dH / 1.5;
            h -= (1 - t * t) * 0.30;
            ao = Math.min(ao, 0.48 + 0.52 * t);
            r = Math.max(r, 0.62 * (1 - t) + r * t);
          }
        }
      }

      // Countersunk flush aerospace rivet rows running parallel to horizontal & vertical panel seams
      const rivetOffset = 7.5;
      const rivetSpacing = 12.0;
      const nearHRow = Math.abs(distYSeam - rivetOffset) < 2.6 && distXSeam > 4.0;
      const nearVRow = Math.abs(distXSeam - rivetOffset) < 2.6 && distYSeam > 4.0;
      if (nearHRow || nearVRow) {
        let dr = 99.0;
        if (nearHRow) {
          const rx = ((localX % rivetSpacing) + rivetSpacing) % rivetSpacing - rivetSpacing * 0.5;
          const ry = distYSeam - rivetOffset;
          dr = Math.min(dr, Math.hypot(rx, ry));
        }
        if (nearVRow) {
          const ry = ((localY % rivetSpacing) + rivetSpacing) % rivetSpacing - rivetSpacing * 0.5;
          const rx = distXSeam - rivetOffset;
          dr = Math.min(dr, Math.hypot(rx, ry));
        }
        if (dr < 2.2) {
          if (dr < 1.15) {
            // Burnished slightly domed countersunk rivet head
            const cap = 1 - (dr / 1.15) * (dr / 1.15);
            h += cap * 0.08;
            r = Math.min(r, 0.14 + 0.10 * (1 - cap));
            bev = Math.max(bev, cap * 0.85);
          } else {
            // Countersunk perimeter micro-ring groove
            const ring = 1 - Math.abs(dr - 1.65) / 0.55;
            const ringClamp = Math.max(0, ring);
            h -= ringClamp * 0.22;
            ao = Math.min(ao, 1 - ringClamp * 0.46);
            r = Math.max(r, 0.54 * ringClamp + r * (1 - ringClamp));
          }
        }
      }

      height[idx] = THREE.MathUtils.clamp(h, 0, 1);
      rough[idx] = THREE.MathUtils.clamp(r, 0, 1);
      cavity[idx] = THREE.MathUtils.clamp(ao, 0, 1);
      aniso[idx] = THREE.MathUtils.clamp(brushed, 0, 1);
      bevel[idx] = THREE.MathUtils.clamp(bev, 0, 1);
    }
  }

  // Convert analytic heightfield to seamless tangent-space normal map via wrap-around Sobel filter
  const normalBytes = new Uint8Array(S * S * 4);
  const roughBytes = new Uint8Array(S * S * 4);
  const sampleH = (x: number, y: number): number => {
    const wx = ((x % S) + S) % S;
    const wy = ((y % S) + S) % S;
    return height[wy * S + wx];
  };

  const normalGain = 2.4;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const idx = y * S + x;
      const o = idx * 4;

      const tl = sampleH(x - 1, y - 1);
      const tc = sampleH(x, y - 1);
      const tr = sampleH(x + 1, y - 1);
      const ml = sampleH(x - 1, y);
      const mr = sampleH(x + 1, y);
      const bl = sampleH(x - 1, y + 1);
      const bc = sampleH(x, y + 1);
      const br = sampleH(x + 1, y + 1);

      const dX = (tr + 2 * mr + br - (tl + 2 * ml + bl)) * normalGain;
      const dY = (bl + 2 * bc + br - (tl + 2 * tc + tr)) * normalGain;
      const invLen = 1 / Math.hypot(-dX, -dY, 1.0);

      normalBytes[o] = Math.round((-dX * invLen * 0.5 + 0.5) * 255);
      normalBytes[o + 1] = Math.round((-dY * invLen * 0.5 + 0.5) * 255);
      normalBytes[o + 2] = Math.round((1.0 * invLen * 0.5 + 0.5) * 255);
      normalBytes[o + 3] = 255;

      roughBytes[o] = Math.round(rough[idx] * 255);
      roughBytes[o + 1] = Math.round(cavity[idx] * 255);
      roughBytes[o + 2] = Math.round(aniso[idx] * 255);
      roughBytes[o + 3] = Math.round(bevel[idx] * 255);
    }
  }

  const configureTex = (data: Uint8Array): THREE.DataTexture => {
    const tex = new THREE.DataTexture(data, S, S, THREE.RGBAFormat);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = 16;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    return tex;
  };

  const normalMap = configureTex(normalBytes);
  const roughnessMap = configureTex(roughBytes);

  return {
    normalMap,
    roughnessMap,
    dispose() {
      normalMap.dispose();
      roughnessMap.dispose();
    },
  };
}

/** Lazily obtain the shared cached 512² procedural micro-detail normal & roughness map pair. */
export function getSharedJetMicroDetailMaps(): JetMicroDetailMaps {
  if (!sharedMicroMaps) {
    sharedMicroMaps = createJetMicroDetailMaps(512);
  }
  return sharedMicroMaps;
}

// ------------------------------------------------------------------ PBR Math & Role Classification

/**
 * Evaluate Schlick Fresnel reflectance (`F0 + (1 - F0) * (1 - cosTheta)^5`).
 * Exported for physically-based calibration tests (dielectric clearcoat `F0 = 0.04`).
 */
export function schlickFresnel(cosTheta: number, f0 = 0.04): number {
  const c = THREE.MathUtils.clamp(1 - THREE.MathUtils.clamp(cosTheta, 0, 1), 0, 1);
  const c2 = c * c;
  return f0 + (1 - f0) * (c2 * c2 * c);
}

/**
 * Physically inspired thin-film titanium heat-temper iridescence curve (Airy optical path shift
 * across straw-gold -> bronze -> temper-violet -> heat-blue). Exported for unit verification.
 */
export function titaniumHeatIridescenceRGB(
  cosTheta: number,
  tempNorm: number,
  out = new THREE.Color(),
): THREE.Color {
  const ndv = THREE.MathUtils.clamp(cosTheta, 0, 1);
  const t = THREE.MathUtils.clamp(tempNorm, 0, 1);
  // Optical path difference in nanometers (260 nm straw -> 420 nm bronze/violet -> 580 nm heat-blue)
  const opd = (260 + 340 * t) * (0.65 + 0.35 * ndv);
  const phaseR = (opd / 650) * Math.PI * 2;
  const phaseG = (opd / 530) * Math.PI * 2;
  const phaseB = (opd / 455) * Math.PI * 2;
  const r = THREE.MathUtils.clamp(0.42 + 0.38 * Math.cos(phaseR - 0.3), 0.08, 1);
  const g = THREE.MathUtils.clamp(0.36 + 0.34 * Math.cos(phaseG - 0.1), 0.06, 1);
  const b = THREE.MathUtils.clamp(0.38 + 0.42 * Math.cos(phaseB + 0.35), 0.08, 1);
  return out.setRGB(r, g, b);
}

/** Classify a mesh & material into its physically-based enhancement role. */
export function classifyJetMaterialRole(mesh: THREE.Mesh, mat: THREE.Material): JetSurfaceRole {
  if (!(mat instanceof THREE.MeshStandardMaterial)) return 'skip';
  if (mat.userData.solarisB2Native) return 'skip';
  if (mat.blending === THREE.AdditiveBlending) return 'skip';
  if (mat.userData.solarisCanopyPatched) return 'canopy';
  if (mat.userData.solarisSkinPatched) return 'hull';

  // Walk up short ancestor path to detect named mechanical subsystems (nozzles, turbines, gear)
  let path = `${mesh.name} ${mat.name}`.toLowerCase();
  let cur: THREE.Object3D | null = mesh.parent;
  let hops = 0;
  while (cur && hops < 4) {
    if (cur.name) path += ` ${cur.name.toLowerCase()}`;
    cur = cur.parent;
    hops++;
  }

  if (/mfd|hud|lamp|beacon|strobe|nav|flame|plume|vapor|aura|arc|igniter|cockpit|seat|gauge|sight|label|interior/.test(path)) {
    return 'skip';
  }
  if (mat.transparent && mat.opacity < 0.72) {
    if (/glass|canopy|bubble|acrylic/.test(path)) return 'canopy';
    return 'skip';
  }
  if (/nozzle|petal|iris|shroud|exhaust|tvc|liner|flameholder/.test(path)) {
    return 'nozzle';
  }
  if (/fan|turbine|rotor|compressor|wheel|hub|rim|brake|chrome|oleo|strut|gear/.test(path)) {
    return 'brushed_metal';
  }
  if (mat.metalness >= 0.74 && mat.roughness <= 0.48) {
    return 'brushed_metal';
  }
  return 'hull';
}

// ------------------------------------------------------------------ GLSL Shader Chunks

const JET_PBR_COMMON_GLSL = /* glsl */ `
#ifndef SOLARIS_JET_PBR_INCLUDED
#define SOLARIS_JET_PBR_INCLUDED

uniform sampler2D uJmMicroNormalMap;
uniform sampler2D uJmMicroRoughMap;
uniform vec3 uJmSunDirWorld;
uniform vec3 uJmSunColor;
uniform float uJmSunIntensity;
uniform vec3 uJmBellyBounceColor;
uniform float uJmBellyBounceStrength;
uniform vec3 uJmRimColor;
uniform float uJmRimStrength;
uniform float uJmSkyReflStrength;
uniform float uJmSkinMode;
uniform float uJmAirframeType;
uniform float uJmMicroTileScale;
uniform float uJmMicroNormalStrength;
uniform float uJmMicroRoughMin;
uniform float uJmMicroRoughMax;
uniform float uJmClearcoatBoost;
uniform float uJmClearcoatRoughness;
uniform float uJmSunSpecBoost;
uniform float uJmCreviceStrength;
uniform float uJmNozzleIridescence;
uniform float uJmEmissiveCoreBoost;
uniform float uJmReliefContrast;
uniform float uJmTime;

varying vec3 vJmWorldPos;
varying vec3 vJmWorldNormal;
varying vec3 vJmLocalPos;
varying vec3 vJmLocalNormal;

// Filament GGX NDF & Smith Visibility for crisp directional sun clearcoat highlight
float jmDistributionGGX(float ndh, float roughness) {
  float a = max(roughness * roughness, 0.0025);
  float a2 = a * a;
  float denom = ndh * ndh * (a2 - 1.0) + 1.0;
  return a2 / max(3.14159265 * denom * denom, 1e-5);
}

float jmSchlickFresnel(float cosTheta, float f0) {
  float c = clamp(1.0 - clamp(cosTheta, 0.0, 1.0), 0.0, 1.0);
  float c2 = c * c;
  return f0 + (1.0 - f0) * (c2 * c2 * c);
}

// Triplanar micro-detail normal & packed roughness/cavity/aniso/bevel lookup (zero UV seams!)
struct JmMicroSample {
  vec3 worldNormalOffset;
  float microRough;
  float microCavity;
  float anisoGrain;
  float bevelGlint;
};

JmMicroSample jmSampleMicroDetail(vec3 localPos, vec3 localN, float tileScale) {
  JmMicroSample res;
  vec3 an = pow(abs(normalize(localN)), vec3(4.0));
  vec3 w = an / max(an.x + an.y + an.z, 1e-4);

  vec2 uvX = localPos.zy * tileScale;
  vec2 uvY = localPos.xz * tileScale;
  vec2 uvZ = localPos.xy * tileScale;

  vec3 nX = texture2D(uJmMicroNormalMap, uvX).xyz * 2.0 - 1.0;
  vec3 nY = texture2D(uJmMicroNormalMap, uvY).xyz * 2.0 - 1.0;
  vec3 nZ = texture2D(uJmMicroNormalMap, uvZ).xyz * 2.0 - 1.0;

  vec4 rX = texture2D(uJmMicroRoughMap, uvX);
  vec4 rY = texture2D(uJmMicroRoughMap, uvY);
  vec4 rZ = texture2D(uJmMicroRoughMap, uvZ);
  vec4 rPack = rX * w.x + rY * w.y + rZ * w.z;

  // Distance anti-aliasing fade: razor-sharp at 10 cm, zero shimmer at 100 m
  float pxSpan = length(fwidth(localPos));
  float aaFade = 1.0 / (1.0 + pxSpan * 24.0);

  vec3 tX = vec3(0.0, nX.y, nX.x);
  vec3 tY = vec3(nY.x, 0.0, nY.y);
  vec3 tZ = vec3(nZ.x, nZ.y, 0.0);
  res.worldNormalOffset = (tX * w.x + tY * w.y + tZ * w.z) * aaFade;
  res.microRough = mix(0.35, rPack.r, aaFade);
  res.microCavity = mix(1.0, rPack.g, aaFade);
  res.anisoGrain = rPack.b;
  res.bevelGlint = rPack.a * aaFade;
  return res;
}

// Thin-film titanium heat-temper spectral interference (straw -> amber -> bronze -> violet -> heat-blue)
vec3 jmTitaniumIridescence(float ndv, float tempNorm) {
  float opd = (260.0 + 340.0 * clamp(tempNorm, 0.0, 1.0)) * (0.65 + 0.35 * clamp(ndv, 0.0, 1.0));
  vec3 phase = (opd / vec3(650.0, 530.0, 455.0)) * 6.283185307;
  return clamp(vec3(
    0.42 + 0.38 * cos(phase.r - 0.30),
    0.36 + 0.34 * cos(phase.g - 0.10),
    0.38 + 0.42 * cos(phase.b + 0.35)
  ), vec3(0.08), vec3(1.0));
}

// Analytical aircraft structural crevice ambient occlusion (wing roots, engine valley, tail bases, hinge seams)
float jmStructuralCreviceAO(vec3 lp, vec3 ln, float airframeType) {
  float ax = abs(lp.x);
  float isSu30 = 1.0 - step(0.5, airframeType);
  float occ = 0.0;

  if (isSu30 > 0.5) {
    // Twin-engine dorsal valley between AL-31FP nacelles
    float valley = (1.0 - smoothstep(0.18, 0.88, ax)) * smoothstep(0.9, 2.4, lp.z) * (1.0 - smoothstep(6.0, 7.2, lp.z)) * smoothstep(-0.2, 0.45, lp.y);
    occ = max(occ, valley * 0.58);
    // Wing-to-fuselage & LERX root crease
    float wingRoot = exp(-pow((ax - 1.92) / 0.42, 2.0)) * smoothstep(-3.8, -1.6, lp.z) * (1.0 - smoothstep(3.2, 4.8, lp.z)) * (1.0 - smoothstep(0.15, 0.65, abs(lp.y)));
    occ = max(occ, wingRoot * 0.48);
    // Vertical twin-fin base roots
    float finRoot = exp(-pow((ax - 1.78) / 0.34, 2.0)) * smoothstep(1.3, 2.4, lp.z) * (1.0 - smoothstep(5.4, 6.4, lp.z)) * exp(-pow((lp.y - 0.34) / 0.34, 2.0));
    occ = max(occ, finRoot * 0.62);
    // Under-LERX intake lip cavity
    float intakeCave = exp(-pow((ax - 1.15) / 0.42, 2.0)) * smoothstep(-5.8, -4.6, lp.z) * (1.0 - smoothstep(-1.4, -0.4, lp.z)) * (1.0 - smoothstep(-0.12, 0.16, lp.y));
    occ = max(occ, intakeCave * 0.68);
  } else {
    // JAS 39 Gripen / Kestrel delta wing root, canard root & single tail fin base
    float wingRoot = exp(-pow((ax - 0.92) / 0.28, 2.0)) * smoothstep(-2.4, -0.8, lp.z) * (1.0 - smoothstep(2.6, 3.8, lp.z)) * (1.0 - smoothstep(0.10, 0.45, abs(lp.y)));
    occ = max(occ, wingRoot * 0.52);
    float finRoot = (1.0 - smoothstep(0.10, 0.36, ax)) * smoothstep(1.6, 2.5, lp.z) * (1.0 - smoothstep(4.6, 5.4, lp.z)) * exp(-pow((lp.y - 0.55) / 0.30, 2.0));
    occ = max(occ, finRoot * 0.58);
    float canardRoot = exp(-pow((ax - 0.68) / 0.22, 2.0)) * smoothstep(-3.8, -3.1, lp.z) * (1.0 - smoothstep(-1.9, -1.3, lp.z));
    occ = max(occ, canardRoot * 0.45);
  }

  // Subtle concavity darkening on inward-facing creases & underside pockets
  float undersideCrease = smoothstep(0.05, -0.65, ln.y) * 0.24;
  occ = clamp(max(occ, undersideCrease), 0.0, 0.82);
  return 1.0 - occ * clamp(uJmCreviceStrength, 0.0, 1.0);
}
#endif
`;

// ------------------------------------------------------------------ Material Patchers

function patchHullMaterial(
  mat: THREE.MeshStandardMaterial,
  uniforms: JetMaterialUniforms,
  shadowRig: ShadowRig | null,
): void {
  if (mat.userData.solarisJetMaterialsPatched) return;
  mat.userData.solarisJetMaterialsPatched = true;
  mat.userData.solarisJetRole = 'hull';

  // Patch ShadowRig FIRST so SOLARIS_VOGEL_PCSS_INCLUDED is defined for our clearcoat sun specular occlusion!
  if (shadowRig) {
    shadowRig.patchMaterial(mat);
  }

  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  const hasRestPose = Boolean(mat.userData.solarisSkinPatched);
  const localPosExpr = hasRestPose ? 'vRestPos' : 'vJmLocalPos';
  const localNormExpr = hasRestPose ? 'normalize(vRestNormal)' : 'normalize(vJmLocalNormal)';

  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile?.call(mat, shader, renderer);
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vJmWorldPos;
varying vec3 vJmWorldNormal;
varying vec3 vJmLocalPos;
varying vec3 vJmLocalNormal;
varying vec3 vJmAxisX;
varying vec3 vJmAxisY;
varying vec3 vJmAxisZ;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
vec4 jmWp = vec4(transformed, 1.0);
mat3 jmModelMat3 = mat3(modelMatrix);
#ifdef USE_INSTANCING
  jmWp = instanceMatrix * jmWp;
  jmModelMat3 = jmModelMat3 * mat3(instanceMatrix);
#endif
jmWp = modelMatrix * jmWp;
vJmWorldPos = jmWp.xyz;
vJmWorldNormal = normalize(jmModelMat3 * objectNormal);
vJmLocalPos = position;
vJmLocalNormal = normalize(objectNormal);
vJmAxisX = normalize(jmModelMat3[0]);
vJmAxisY = normalize(jmModelMat3[1]);
vJmAxisZ = normalize(jmModelMat3[2]);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vJmAxisX;
varying vec3 vJmAxisY;
varying vec3 vJmAxisZ;
${JET_PBR_COMMON_GLSL}`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
JmMicroSample jmMicro = jmSampleMicroDetail(${localPosExpr}, ${localNormExpr}, uJmMicroTileScale);
vec3 jmMicroWorldOff = vJmAxisX * jmMicro.worldNormalOffset.x + vJmAxisY * jmMicro.worldNormalOffset.y + vJmAxisZ * jmMicro.worldNormalOffset.z;`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
vec3 jmViewMicroDelta = (viewMatrix * vec4(jmMicroWorldOff, 0.0)).xyz;
normal = normalize(normal + jmViewMicroDelta * uJmMicroNormalStrength);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
if (uJmSkinMode > 4.5) {
  // Myth x Machine: blazing white-hot lightning vein core + vivid electric-violet corona
  float jmEmMax = max(totalEmissiveRadiance.r, max(totalEmissiveRadiance.g, totalEmissiveRadiance.b));
  float jmVioletMask = smoothstep(0.10, 0.62, totalEmissiveRadiance.b - totalEmissiveRadiance.g * 0.42);
  float jmCoreHot = pow(smoothstep(0.22, 1.05, jmEmMax), 1.6) * jmVioletMask;
  float jmPulse = 0.94 + 0.06 * sin(uJmTime * 8.5 + ${localPosExpr}.z * 3.2);
  vec3 jmVioletCorona = vec3(0.74, 0.20, 1.0) * smoothstep(0.05, 0.38, jmEmMax) * jmVioletMask * 0.58;
  vec3 jmWhiteCore = vec3(1.0, 0.96, 1.0) * jmCoreHot * 1.15 * uJmEmissiveCoreBoost;
  totalEmissiveRadiance = totalEmissiveRadiance * (1.0 + 0.45 * jmVioletMask * (uJmEmissiveCoreBoost - 1.0)) + (jmVioletCorona + jmWhiteCore) * jmPulse;
}`,
      )
      .replace(
        '#include <lights_physical_fragment>',
        `#include <lights_physical_fragment>
{
  float jmBaseLumaPre = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float jmCarbonGate = smoothstep(0.015, 0.22, jmBaseLumaPre);
  float jmTargetRough = mix(uJmMicroRoughMin, uJmMicroRoughMax, jmMicro.microRough);
  // Spotless factory-fresh aerospace satin-gloss finish (no gritty surface dulling!)
  material.roughness = clamp(mix(material.roughness, jmTargetRough, 0.58), 0.07, 0.88);
#ifdef USE_CLEARCOAT
  float jmDesiredCoat = mix(uJmClearcoatBoost * 0.68, uJmClearcoatBoost, jmCarbonGate);
  material.clearcoat = clamp(max(material.clearcoat, jmDesiredCoat), 0.0, 1.0);
  material.clearcoatRoughness = clamp(mix(uJmClearcoatRoughness * 0.85, uJmClearcoatRoughness + 0.06, jmMicro.microRough), 0.045, 0.22);
#endif
}`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
{
  vec3 jmLp = ${localPosExpr};
  vec3 jmLn = ${localNormExpr};
  vec3 jmN = normalize(vJmWorldNormal + jmMicroWorldOff * (uJmMicroNormalStrength * 0.65));
  vec3 jmV = normalize(cameraPosition - vJmWorldPos);
  vec3 jmL = normalize(uJmSunDirWorld);
  vec3 jmH = normalize(jmL + jmV);
  vec3 jmR = reflect(-jmV, jmN);

  float jmNdl = clamp(dot(jmN, jmL), 0.0, 1.0);
  float jmNdv = clamp(dot(jmN, jmV), 0.001, 1.0);
  float jmNdh = clamp(dot(jmN, jmH), 0.0, 1.0);
  float jmVdh = clamp(dot(jmV, jmH), 0.0, 1.0);
  float jmBaseLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float jmCarbonPreserve = smoothstep(0.012, 0.18, jmBaseLuma);

  // Reuse pre-evaluated CSM visibility from ShadowRig (ZERO duplicate shadow fetches!)
  float jmSunVis = 1.0;
  #if defined(SOLARIS_VOGEL_PCSS_INCLUDED) && defined(USE_SHADOWMAP)
    jmSunVis = solarisCsmVis;
  #endif

  // 1. Clean localized structural crevice AO + prevent HDR daytime sky cube from washing black carbon into baby-blue!
  float jmStructAO = jmStructuralCreviceAO(jmLp, jmLn, uJmAirframeType);
  float jmCavityAO = mix(1.0, jmMicro.microCavity, 0.32) * jmStructAO;
  reflectedLight.indirectDiffuse *= jmCavityAO;
  // In daytime outdoor flight (uJmSkyReflStrength ~ 1), damp flat blue-sky IBL on dark obsidian carbon so blacks stay deep jet-black!
  float jmObsidianIblDamp = mix(0.20, 0.68, jmCarbonPreserve);
  reflectedLight.indirectSpecular *= mix(1.0, jmObsidianIblDamp, clamp(uJmSkyReflStrength, 0.0, 1.0)) * mix(1.0, jmCavityAO, 0.45);
  // Desaturate any residual sky-blue cast in indirectSpecular on dark carbon panels
  float jmIndSpecLuma = dot(reflectedLight.indirectSpecular, vec3(0.299, 0.587, 0.114));
  reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, vec3(jmIndSpecLuma), (1.0 - jmCarbonPreserve) * 0.65 * clamp(uJmSkyReflStrength, 0.0, 1.0));

  // 2. Spotless high-clarity sunlit color lift (warm sunlit alabaster highlights + pure ink-black obsidian!)
  vec3 jmSunlitTint = mix(vec3(1.0), vec3(1.24, 1.20, 1.13), smoothstep(0.06, 0.42, jmBaseLuma));
  reflectedLight.directDiffuse *= jmSunlitTint;

  // 3. Blazing golden directional sun clearcoat specular streak (dual-lobe Filament GGX + F0=0.04, strictly shadowed!)
  float jmCoatRough = clamp(uJmClearcoatRoughness * 0.78 + jmMicro.microRough * 0.045, 0.065, 0.18);
  float jmD = jmDistributionGGX(jmNdh, jmCoatRough);
  float jmF = jmSchlickFresnel(jmVdh, 0.04);
  float jmBroadD = jmDistributionGGX(jmNdh, clamp(jmCoatRough * 2.4, 0.17, 0.36));
  float jmBevelBoost = 1.0 + jmMicro.bevelGlint * 0.75;
  vec3 jmGoldSunCol = mix(uJmSunColor, vec3(1.0, 0.86, 0.54), 0.50);
  float jmSunSpecEnergy = (jmD * jmF * 1.15 + jmBroadD * jmF * 0.26) * jmNdl * jmSunVis * jmBevelBoost * uJmSunSpecBoost * uJmSunIntensity;
  reflectedLight.directSpecular += jmGoldSunCol * clamp(jmSunSpecEnergy, 0.0, 5.0) * mix(0.72, 1.0, jmCarbonPreserve);

  // 4. Crisp grazing silver-horizon + blazing golden sun-disk mirror reflection (ZERO baby-blue wash on black carbon!)
  float jmGrazingF = (0.015 + 0.38 * pow(1.0 - jmNdv, 4.2)) * clamp(uJmClearcoatBoost, 0.25, 1.0);
  float jmSkyUp = clamp(jmR.y, 0.0, 1.0);
  float jmHorizonBand = exp(-abs(jmR.y - 0.03) * 12.0);
  vec3 jmSkyDome = mix(vec3(0.72, 0.78, 0.88), vec3(0.28, 0.40, 0.60), pow(jmSkyUp, 0.85));
  vec3 jmCloudHorizon = vec3(1.0, 0.97, 0.92) * jmHorizonBand * 0.52;
  vec3 jmGroundRefl = mix(uJmBellyBounceColor * 0.30, vec3(0.09, 0.10, 0.12), 0.60);
  vec3 jmEnvCol = jmR.y >= 0.0 ? (jmSkyDome + jmCloudHorizon) : mix(jmGroundRefl, jmCloudHorizon + jmSkyDome * 0.25, smoothstep(-0.18, 0.0, jmR.y));
  float jmSunMirror = pow(max(dot(jmR, jmL), 0.0), 180.0) * 2.15 * jmSunVis + pow(max(dot(jmR, jmL), 0.0), 28.0) * 0.36 * jmSunVis;
  vec3 jmClearcoatRefl = (jmEnvCol * (0.12 + 0.10 * jmSunVis) * uJmSkyReflStrength + jmGoldSunCol * jmSunMirror) * jmGrazingF * clamp(uJmSunIntensity, 0.22, 1.65);
  reflectedLight.indirectSpecular += jmClearcoatRefl * mix(0.22, 1.0, jmCarbonPreserve) * (0.76 + 0.24 * jmCavityAO);

  // 5. Radially-gated Thin-Film Titanium Heat-Temper Iridescence strictly on exhaust shrouds & nozzle petals
  float jmIsSu30 = 1.0 - step(0.5, uJmAirframeType);
  float jmNozStart = jmIsSu30 > 0.5 ? 5.20 : 4.45;
  float jmNozRad = jmIsSu30 > 0.5
    ? length(vec2(abs(jmLp.x) - 1.20, jmLp.y + 0.51))
    : length(jmLp.xy);
  float jmNozRadMax = jmIsSu30 > 0.5 ? 0.68 : 0.52;
  float jmNozMask = smoothstep(jmNozStart, jmNozStart + 0.38, jmLp.z) * (1.0 - smoothstep(jmNozRadMax - 0.10, jmNozRadMax + 0.04, jmNozRad));
  if (jmNozMask > 0.01 && uJmNozzleIridescence > 0.01) {
    float jmHeatTemp = clamp((jmLp.z - jmNozStart) / 1.65, 0.0, 1.0);
    vec3 jmIrid = jmTitaniumIridescence(jmNdv, jmHeatTemp);
    float jmAnisoStretch = 0.72 + 0.56 * jmMicro.anisoGrain;
    float jmNozFres = jmSchlickFresnel(jmNdv, 0.28);
    reflectedLight.indirectSpecular += jmIrid * jmNozMask * uJmNozzleIridescence * jmNozFres * jmAnisoStretch * 0.48;
    reflectedLight.directSpecular += jmIrid * jmNozMask * uJmNozzleIridescence * jmNdl * jmSunVis * jmAnisoStretch * 0.38;
  }

  // 6. Subtle upward terrain / cloud / floor hemisphere bounce onto aircraft belly & lower intake flanks
  float jmBellyMask = smoothstep(0.16, -0.78, jmN.y);
  reflectedLight.indirectDiffuse += diffuseColor.rgb * uJmBellyBounceColor * (jmBellyMask * uJmBellyBounceStrength * jmCavityAO);

  // 7. Crisp grazing Fresnel rim separation
  float jmRimF = pow(1.0 - jmNdv, 4.2) * (0.35 + 0.65 * smoothstep(-0.15, 0.72, jmN.y));
  reflectedLight.indirectSpecular += uJmRimColor * (jmRimF * uJmRimStrength * mix(0.45, 1.0, jmCarbonPreserve));

  // 8. Clean high-clarity Myth x Machine carved bas-relief contrast (pure white crests, ink-black lines, zero grey mud!)
  if (uJmSkinMode > 4.5 && uJmReliefContrast > 1.01) {
    float jmLuma = dot(reflectedLight.directDiffuse + reflectedLight.indirectDiffuse, vec3(0.299, 0.587, 0.114));
    float jmCurve = smoothstep(0.05, 0.48, jmLuma);
    float jmContrast = (uJmReliefContrast - 1.0);
    float jmBoost = mix(1.0 - jmContrast * 0.22, 1.0 + jmContrast * 0.42, jmCurve);
    reflectedLight.directDiffuse *= jmBoost;
  }
}`,
      );
  };

  mat.customProgramCacheKey = () =>
    `${prevKey ? `${prevKey.call(mat)}|` : ''}solaris-jet-materials-hull-v1-${hasRestPose ? 1 : 0}`;
  mat.needsUpdate = true;
}

function patchCanopyMaterial(
  mat: THREE.MeshStandardMaterial,
  uniforms: JetMaterialUniforms,
): void {
  if (mat.userData.solarisJetMaterialsPatched) return;
  mat.userData.solarisJetMaterialsPatched = true;
  mat.userData.solarisJetRole = 'canopy';

  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;

  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile?.call(mat, shader, renderer);
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vJmWorldPos;
varying vec3 vJmWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
vJmWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vJmWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uJmSunDirWorld;
uniform vec3 uJmSunColor;
uniform float uJmSunIntensity;
uniform vec3 uJmRimColor;
uniform float uJmRimStrength;
uniform float uJmSkyReflStrength;
varying vec3 vJmWorldPos;
varying vec3 vJmWorldNormal;

float jmCanopyGGX(float ndh, float r) {
  float a = max(r * r, 0.0004);
  float a2 = a * a;
  float d = ndh * ndh * (a2 - 1.0) + 1.0;
  return a2 / max(3.14159265 * d * d, 1e-5);
}`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
{
  vec3 cN = normalize(vJmWorldNormal);
  vec3 cV = normalize(cameraPosition - vJmWorldPos);
  vec3 cL = normalize(uJmSunDirWorld);
  vec3 cH = normalize(cL + cV);
  vec3 cR = reflect(-cV, cN);
  float ndv = clamp(abs(dot(cN, cV)), 0.001, 1.0);
  float ndh = clamp(abs(dot(cN, cH)), 0.0, 1.0);
  float ndl = clamp(dot(cN, cL), 0.0, 1.0);
  // Schlick acrylic Fresnel (F0 = 0.04) + blazing razor-tight golden solar canopy arc + crisp sky dome reflection
  float f = 0.04 + 0.96 * pow(1.0 - ndv, 4.2);
  vec3 cGold = mix(uJmSunColor, vec3(1.0, 0.86, 0.52), 0.48);
  float tightSun = jmCanopyGGX(ndh, 0.045) * 0.095;
  float sheenSun = jmCanopyGGX(ndh, 0.15) * 0.24;
  float skyHorizon = exp(-abs(cR.y - 0.04) * 8.0);
  vec3 skyRefl = mix(vec3(0.45, 0.68, 0.96), vec3(0.10, 0.30, 0.74), clamp(cR.y, 0.0, 1.0)) + vec3(0.95, 0.96, 1.0) * skyHorizon * 0.65;
  reflectedLight.directSpecular += cGold * (tightSun + sheenSun) * (0.35 + 0.65 * f) * (0.28 + 0.72 * ndl) * uJmSunIntensity;
  reflectedLight.indirectSpecular += (skyRefl * f * 0.85 * uJmSkyReflStrength + uJmRimColor * pow(1.0 - ndv, 2.8) * (0.26 + uJmRimStrength * 0.5)) * clamp(uJmSunIntensity, 0.2, 1.8);
}`,
      );
  };

  mat.customProgramCacheKey = () =>
    `${prevKey ? `${prevKey.call(mat)}|` : ''}solaris-jet-materials-canopy-v1`;
  mat.needsUpdate = true;
}

function patchNozzleOrBrushedMetalMaterial(
  mat: THREE.MeshStandardMaterial,
  uniforms: JetMaterialUniforms,
  shadowRig: ShadowRig | null,
  isNozzle: boolean,
): void {
  if (mat.userData.solarisJetMaterialsPatched) return;
  mat.userData.solarisJetMaterialsPatched = true;
  mat.userData.solarisJetRole = isNozzle ? 'nozzle' : 'brushed_metal';

  // Boost native Three.js Physical anisotropy & iridescence when available
  if (mat instanceof THREE.MeshPhysicalMaterial) {
    mat.anisotropy = isNozzle ? 0.74 : 0.82;
    mat.anisotropyRotation = isNozzle ? 0.0 : Math.PI * 0.5;
    if (isNozzle) {
      mat.iridescence = Math.max(mat.iridescence, 0.72);
      mat.iridescenceIOR = 1.78;
      mat.iridescenceThicknessRange = [240, 560];
    }
  }
  mat.metalness = Math.max(mat.metalness, isNozzle ? 0.88 : 0.84);
  mat.roughness = THREE.MathUtils.clamp(mat.roughness, isNozzle ? 0.18 : 0.14, isNozzle ? 0.36 : 0.32);
  mat.envMapIntensity = Math.max(mat.envMapIntensity, 1.05);

  if (shadowRig) {
    shadowRig.patchMaterial(mat);
  }

  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  const roleFlag = isNozzle ? 1.0 : 0.0;

  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile?.call(mat, shader, renderer);
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vJmWorldPos;
varying vec3 vJmWorldNormal;
varying vec3 vJmLocalPos;
varying vec3 vJmLocalNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
vJmWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vJmWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
vJmLocalPos = position;
vJmLocalNormal = normalize(objectNormal);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
${JET_PBR_COMMON_GLSL}`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
{
  vec3 mN = normalize(vJmWorldNormal);
  vec3 mV = normalize(cameraPosition - vJmWorldPos);
  vec3 mL = normalize(uJmSunDirWorld);
  vec3 mH = normalize(mL + mV);
  float ndv = clamp(dot(mN, mV), 0.001, 1.0);
  float ndl = clamp(dot(mN, mL), 0.0, 1.0);

  // Anisotropic brushed metal tangent highlight (radial on wheels/turbines, axial on titanium petals)
  vec3 brushAxis = ${roleFlag > 0.5 ? 'normalize(vec3(0.0, 0.0, 1.0))' : 'normalize(cross(mN, vec3(0.0, 1.0, 0.0)) + vec3(0.001, 0.0, 0.0))'};
  vec3 tDir = normalize(brushAxis - mN * dot(brushAxis, mN));
  vec3 bDir = normalize(cross(mN, tDir));
  float tdh = dot(tDir, mH);
  float bdh = dot(bDir, mH);
  float ndh = clamp(dot(mN, mH), 0.0, 1.0);
  // Elliptical GGX anisotropy (ax tight across brush lines, ay stretched along brush lines)
  float ax = 0.14;
  float ay = 0.44;
  float anisoDenom = (tdh * tdh) / (ax * ax) + (bdh * bdh) / (ay * ay) + ndh * ndh;
  float anisoSpec = (1.0 / max(3.14159265 * ax * ay * anisoDenom * anisoDenom, 1e-4)) * ndl;

  float grain = texture2D(uJmMicroRoughMap, vJmLocalPos.xz * (uJmMicroTileScale * 1.4)).b;
  float anisoMask = 0.65 + 0.70 * grain;

  float jmSunVis = 1.0;
  #if defined(SOLARIS_VOGEL_PCSS_INCLUDED) && defined(USE_SHADOWMAP)
    jmSunVis = solarisCsmVis;
  #endif

  if (${roleFlag > 0.5 ? 'true' : 'false'}) {
    // Titanium heat-temper thin-film iridescence on exhaust shroud & 20-petal AL-31FP/RM12 iris
    float tempGrad = clamp(fract(abs(vJmLocalPos.z) * 0.48 + abs(vJmLocalPos.x) * 0.22), 0.0, 1.0);
    vec3 iridCol = jmTitaniumIridescence(ndv, tempGrad);
    float fres = jmSchlickFresnel(ndv, 0.26);
    reflectedLight.directSpecular += iridCol * clamp(anisoSpec * 0.18, 0.0, 1.8) * uJmSunColor * jmSunVis * uJmNozzleIridescence * anisoMask;
    reflectedLight.indirectSpecular += iridCol * fres * 0.34 * uJmNozzleIridescence * anisoMask;
  } else {
    // Brushed aluminum/titanium anisotropic sheen on spinning turbines, compressor fans & machined wheel rims
    reflectedLight.directSpecular += uJmSunColor * clamp(anisoSpec * 0.16, 0.0, 1.6) * jmSunVis * anisoMask * uJmSunIntensity;
    reflectedLight.indirectSpecular += uJmRimColor * pow(1.0 - ndv, 2.6) * 0.22 * anisoMask;
  }
}`,
      );
  };

  mat.customProgramCacheKey = () =>
    `${prevKey ? `${prevKey.call(mat)}|` : ''}solaris-jet-materials-${isNozzle ? 'nozzle' : 'aniso'}-v1`;
  mat.needsUpdate = true;
}

// ------------------------------------------------------------------ Public Enhancer Entry Point

/**
 * Enhance all aircraft PBR materials under `root` with 10x–20x micro-detail rivet/panel maps,
 * Filament GGX clearcoat golden sun specular, thin-film titanium iridescence, brushed-metal
 * anisotropy, structural crevice AO, upward belly hemisphere bounce, and 3-cascade self-shadowing.
 */
export function enhanceJetMaterials(
  root: THREE.Object3D,
  options: JetMaterialEnhanceOptions = {},
): JetMaterialEnhancer {
  const microMaps = getSharedJetMicroDetailMaps();
  const initialSkin: JetSkinId = options.skin ?? 'myth_sovereign';
  const initialAirframe = options.airframe ?? 'su30';
  const shadowRig = options.shadowRig ?? null;
  const enableSelfShadows = options.enableSelfShadows ?? true;

  const skinSpec = JET_SKIN_BY_ID[initialSkin] ?? JET_SKIN_BY_ID.myth_sovereign;
  const pbr = getJetSkinPbrProfile(initialSkin);

  const uniforms: JetMaterialUniforms = {
    uJmMicroNormalMap: { value: microMaps.normalMap },
    uJmMicroRoughMap: { value: microMaps.roughnessMap },
    uJmSunDirWorld: {
      value: (options.sunDirWorld?.clone() ?? new THREE.Vector3(-0.32, 0.86, -0.40)).normalize(),
    },
    uJmSunColor: {
      value: new THREE.Color(options.sunColor ?? pbr.sunSpecularTintHex),
    },
    uJmSunIntensity: { value: options.sunIntensity ?? 1.0 },
    uJmBellyBounceColor: {
      value: new THREE.Color(options.bellyBounceColor ?? 0xc89a6c),
    },
    uJmBellyBounceStrength: { value: pbr.bellyBounceStrength },
    uJmRimColor: { value: new THREE.Color(options.rimColor ?? 0xffe6c4) },
    uJmRimStrength: { value: options.rimStrength ?? 0.24 },
    uJmSkyReflStrength: { value: options.skyReflStrength ?? 1.0 },
    uJmSkinMode: { value: skinSpec.shaderMode },
    uJmAirframeType: {
      value: initialAirframe === 'gripen' ? 1 : initialAirframe === 'kestrel' ? 2 : 0,
    },
    uJmMicroTileScale: { value: pbr.microDetailScale / 9.0 },
    uJmMicroNormalStrength: { value: pbr.microNormalStrength },
    uJmMicroRoughMin: { value: pbr.microRoughnessRange[0] },
    uJmMicroRoughMax: { value: pbr.microRoughnessRange[1] },
    uJmClearcoatBoost: { value: pbr.clearcoat },
    uJmClearcoatRoughness: { value: pbr.clearcoatRoughness },
    uJmSunSpecBoost: { value: pbr.sunSpecularBoost },
    uJmCreviceStrength: { value: pbr.creviceAoStrength },
    uJmNozzleIridescence: { value: pbr.nozzleIridescence },
    uJmEmissiveCoreBoost: { value: pbr.emissiveCoreBoost },
    uJmReliefContrast: { value: pbr.reliefContrast },
    uJmTime: { value: 0 },
  };

  const trackedHullMats = new Set<THREE.MeshStandardMaterial>();
  const roleCounts: Record<JetSurfaceRole, number> = {
    hull: 0,
    canopy: 0,
    nozzle: 0,
    brushed_metal: 0,
    skip: 0,
  };
  let enhancedCount = 0;
  let activeSkin: JetSkinId = initialSkin;

  const applyHullPbrCalibration = (mat: THREE.MeshStandardMaterial, profile: JetSkinPbrProfile): void => {
    const isRivet = Boolean(mat.userData.isRivetLayer);
    mat.envMapIntensity = Math.max(mat.envMapIntensity, isRivet ? profile.envMapIntensity * 0.72 : profile.envMapIntensity);
    if (mat instanceof THREE.MeshPhysicalMaterial) {
      mat.clearcoat = isRivet ? Math.max(mat.clearcoat, 0.24) : Math.max(mat.clearcoat, profile.clearcoat);
      mat.clearcoatRoughness = isRivet
        ? Math.min(mat.clearcoatRoughness, 0.24)
        : Math.min(mat.clearcoatRoughness, profile.clearcoatRoughness);
    }
  };

  const scanAndPatch = (): void => {
    const activeProfile = getJetSkinPbrProfile(activeSkin);
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      let hasOpaqueCaster = false;
      let hasReceiver = false;

      for (const m of mats) {
        const role = classifyJetMaterialRole(mesh, m);
        if (!m.userData.solarisJetMaterialsCounted) {
          m.userData.solarisJetMaterialsCounted = true;
          roleCounts[role] += 1;
        }
        if (role === 'skip') continue;

        const sm = m as THREE.MeshStandardMaterial;
        if (role === 'hull') {
          patchHullMaterial(sm, uniforms, shadowRig);
          trackedHullMats.add(sm);
          applyHullPbrCalibration(sm, activeProfile);
          hasOpaqueCaster = true;
          hasReceiver = true;
        } else if (role === 'canopy') {
          patchCanopyMaterial(sm, uniforms);
          // Canopy glass does not cast opaque shadow onto cockpit, receives subtle light
        } else if (role === 'nozzle') {
          patchNozzleOrBrushedMetalMaterial(sm, uniforms, shadowRig, true);
          hasOpaqueCaster = true;
          hasReceiver = true;
        } else if (role === 'brushed_metal') {
          patchNozzleOrBrushedMetalMaterial(sm, uniforms, shadowRig, false);
          hasOpaqueCaster = true;
          hasReceiver = true;
        }
      }

      if (enableSelfShadows) {
        if (hasOpaqueCaster) mesh.castShadow = true;
        if (hasReceiver) mesh.receiveShadow = true;
      }
    });

    enhancedCount =
      roleCounts.hull + roleCounts.canopy + roleCounts.nozzle + roleCounts.brushed_metal;
  };

  scanAndPatch();

  const syncSkin = (skin: JetSkinId): void => {
    activeSkin = skin;
    const spec = JET_SKIN_BY_ID[skin] ?? JET_SKIN_BY_ID.flame_phantom;
    const profile = getJetSkinPbrProfile(skin);
    uniforms.uJmSkinMode.value = spec.shaderMode;
    uniforms.uJmMicroTileScale.value = profile.microDetailScale / 9.0;
    uniforms.uJmMicroNormalStrength.value = profile.microNormalStrength;
    uniforms.uJmMicroRoughMin.value = profile.microRoughnessRange[0];
    uniforms.uJmMicroRoughMax.value = profile.microRoughnessRange[1];
    uniforms.uJmClearcoatBoost.value = profile.clearcoat;
    uniforms.uJmClearcoatRoughness.value = profile.clearcoatRoughness;
    uniforms.uJmSunSpecBoost.value = profile.sunSpecularBoost;
    uniforms.uJmCreviceStrength.value = profile.creviceAoStrength;
    uniforms.uJmBellyBounceStrength.value = profile.bellyBounceStrength;
    uniforms.uJmNozzleIridescence.value = profile.nozzleIridescence;
    uniforms.uJmEmissiveCoreBoost.value = profile.emissiveCoreBoost;
    uniforms.uJmReliefContrast.value = profile.reliefContrast;
    for (const mat of trackedHullMats) {
      applyHullPbrCalibration(mat, profile);
    }
  };

  const syncAirframe = (airframe: 'su30' | 'gripen' | 'b2' | 'kestrel'): void => {
    uniforms.uJmAirframeType.value = airframe === 'gripen' ? 1 : airframe === 'kestrel' ? 2 : airframe === 'b2' ? 3 : 0;
  };

  const update = (params: JetMaterialUpdateParams): void => {
    if (params.sunDirWorld && params.sunDirWorld.lengthSq() > 1e-10) {
      uniforms.uJmSunDirWorld.value.copy(params.sunDirWorld).normalize();
    }
    if (params.sunColor !== undefined) {
      uniforms.uJmSunColor.value.set(params.sunColor);
    }
    if (params.sunIntensity !== undefined) {
      uniforms.uJmSunIntensity.value = params.sunIntensity;
    }
    if (params.bellyBounceColor !== undefined) {
      uniforms.uJmBellyBounceColor.value.set(params.bellyBounceColor);
    }
    if (params.rimColor !== undefined) {
      uniforms.uJmRimColor.value.set(params.rimColor);
    }
    if (params.rimStrength !== undefined) {
      uniforms.uJmRimStrength.value = params.rimStrength;
    }
    if (params.skyReflStrength !== undefined) {
      uniforms.uJmSkyReflStrength.value = params.skyReflStrength;
    }
    if (params.timeSec !== undefined) {
      uniforms.uJmTime.value = params.timeSec;
    }
  };

  return {
    uniforms,
    get enhancedCount() {
      return enhancedCount;
    },
    roleCounts,
    update,
    syncSkin,
    syncAirframe,
    refresh: scanAndPatch,
    dispose() {
      trackedHullMats.clear();
    },
  };
}
