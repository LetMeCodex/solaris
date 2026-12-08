import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import {
  AERIAL_PERSPECTIVE_GLSL,
  CLOUD_SHADOW_ALT,
  CLOUD_SHADOW_DRIFT,
  CLOUD_SHADOW_EAST,
  CLOUD_SHADOW_NOISE,
  CLOUD_SHADOW_NORTH,
  CLOUD_SHADOW_ON,
  CLOUD_SHADOW_PARAMS,
  CLOUD_SHADOW_ROT,
  MOON_DIR,
  MOON_LIGHT,
  NIGHT_AIR,
  SKY_CIRRUS,
  SKY_OVERCAST,
  VALLEY_FOG,
} from './AerialPerspective';
import { createCloudNoiseFallback, loadCloudNoiseTexture } from './cloudNoiseLoader';

/**
 * Takram `three-geospatial`-grade spherical volumetric clouds & 3D crepuscular light shafts
 * for Solaris's linear-HDR WebGL2 post-pass (`LensPipeline`):
 *
 * - Dual stacked cumulus / towering-cumulus cloud structure (`shapeAlteringFunction`, curl
 *   turbulence, Takram height-dependent Worley detail modifier) + wind-sheared high cirrus.
 * - Physical Takram scattering: 8-octave Kulla-Conty multiple scattering (`a=0.5, b=0.5, c=0.5`)
 *   with precomputed Dual-Lobe Henyey-Greenstein (`g1=0.70, g2=-0.20, mix=0.50`), Beer-Powder
 *   interior carving, sunlit ground albedo bounce, and Frostbite energy-conserving analytical
 *   step integration.
 * - True 3D volumetric `shadowLength` crepuscular sun shafts + Takram exponential haze
 *   (`approximateHaze`) at half-resolution with 22 IGN-jittered perspective steps, Playdead/Salvi
 *   `clipAABB` temporal variance clipping, and depth-aware 9-tap bilateral upsampling.
 * - Exposes `getShadowLengthTexture()` so `GodRaysPass` fuses 2D solar-disc shafts seamlessly
 *   with the 3D volumetric cloud shadow field and cloud alpha occlusion.
 * - Synchronizes exact macro weather/drift uniforms 1:1 with `PhotorealEarth` and `EarthMaterial`.
 *
 * All distances inside shader uniforms are in kilometres (camera at the floating-origin).
 */

export interface CloudLayer {
  /** Fraction of the sky covered, 0..1. */
  cover: number;
  /** Continuous lower deck carpet fill, 0..1 (CloudSea default 0.84). */
  deck: number;
  /** Cloud base and top, km above sea level. */
  baseKm: number;
  /** Cloud top, km above sea level. */
  topKm: number;
  /** 0 fair-weather cumulus .. 1 flat stratus deck (used for ground shadows & light weighting). */
  stratus: number;
  /** Cloud extinction coefficient (default 1.5). */
  density: number;
  /** Scale conversion: kilometres per CloudSea unit (~0.16..0.28). */
  unitKm: number;
  /** Maximum raymarch distance in km (up to 160 km horizon). */
  reachKm: number;
  /** Drift in km (x, z). */
  windKm: THREE.Vector2;
  /** Continuous CloudSea drift (x, z) in CloudSea units. */
  drift: THREE.Vector2;
  /** Evolving CloudSea weather age (seconds). */
  evolveKm: number;
}

const marchVertex = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const marchFragment = /* glsl */ `
precision highp float;
${AERIAL_PERSPECTIVE_GLSL}
precision highp sampler3D;
uniform sampler2D tDepth;
uniform sampler3D tNoise;
uniform mat4 uProjInv;
uniform float uNear;
uniform float uFar;
uniform mat3 uCamRot;
uniform mat3 uEarthRot;
uniform vec3 uEarthC;
uniform vec3 uPatchEast;
uniform vec3 uPatchNorth;
uniform float uKmPerUnit;
uniform float uR0;
uniform float uBase;
uniform float uTop;
uniform float uCover;
uniform float uDeck;
uniform float uStratus;
uniform float uDensity;
uniform float uUnitKm;
uniform float uReach;
uniform vec2 uDrift;
uniform float uAge;
uniform float uFrame;
uniform float uSteps;
uniform float uStepScale;
uniform float uSunSteps;
uniform float uDetail;
uniform float uCirrus;
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uSkyAmb;
uniform vec3 uGroundAmb;
uniform vec3 uHazeCol;
uniform float uHaze;
uniform float uFlash;
varying vec2 vUv;

const float TAKRAM_PI4 = 12.56637061436;
const float TAKRAM_RECIP_PI = 0.31830988618;
const float TAKRAM_RECIP_PI4 = 0.07957747155;

// CloudSea macro-scale constants synchronized 1:1 with CLOUD_SHADOW_SAMPLER_GLSL
const float CS_AS = 9.0;
const float CS_XS = 23.5;
const float CS_LS = 150.0;
const float CS_ES = 330.0;
const float CS_IS = 34.0;
const float CS_NS = 3.55;
const float CS_SS = 2.2;
const float CS_Q = 0.28;
const float CS_VS = 0.70;

vec4 readNoise(vec3 uvw) {
  return textureLod(tNoise, uvw, 0.0);
}

// Takram clouds.glsl shapeAlteringFunction: semi-circle cauliflower crown with crisp condensation base
float shapeAlteringFunction(float heightFraction, float bias) {
  float h = clamp(heightFraction, 0.0, 1.0);
  float biased = pow(max(h, 1e-6), bias);
  float x = clamp(biased * 2.0 - 1.0, -1.0, 1.0);
  return max(0.0, 1.0 - x * x) * smoothstep(0.0, 0.02, h);
}

void weatherAt(vec3 s, out float wide, out float farW, out float field, out float edge) {
  wide = (readNoise(vec3(s.x, uAge * 0.5, s.z) / CS_ES).r - 0.5) * 2.2;
  farW = readNoise(vec3(s.z, uAge * 0.3 + 37.0, s.x) / CS_LS).r;
  field = (wide * 0.5 + 0.5) * 0.66 + farW * 0.34;
  edge = 0.60 - uCover * 0.22;
}

// Dual-layer Takram cloud sampler (Layer 0: fair-weather lower cumulus/stratocumulus;
// Layer 1: towering convective cumulus/anvil billows) returning cached macro weather terms
// so towardsSunTau reuses them without redundant macro weather fetches.
float cloudSample(
  vec3 pKm,
  float detailW,
  float microW,
  float distSmooth,
  out float oOut,
  out vec3 iOut,
  out vec4 wParams,  // (wide, farW, m, v)
  out vec2 hParams   // (E, f)
) {
  oOut = 0.0;
  iOut = vec3(0.0);
  wParams = vec4(0.0);
  hParams = vec2(0.5, 0.14);

  float rb = uR0 + uBase;
  float thick = max(uTop - uBase, 0.2);
  float o = (length(pKm - uEarthC) - rb) / thick;
  if (o <= 0.0 || o >= 1.0) return 0.0;
  oOut = o;

  vec3 q = uEarthRot * (pKm - uEarthC);
  vec3 i = vec3(dot(q, uPatchEast) / uUnitKm + uDrift.x, o * 15.0, dot(q, uPatchNorth) / uUnitKm + uDrift.y);
  iOut = i;

  float wide, farW, field, edge;
  weatherAt(i, wide, farW, field, edge);

  float coverGate = smoothstep(0.0, 0.12, uCover);
  float m = smoothstep(edge, edge + 0.14, field) * 0.94 * coverGate;
  // Crisp discrete fair-weather cumulus clusters leaving wide sunlit sky windows for crepuscular shafts
  float v = uDeck * mix(
    smoothstep(0.42, 0.80, field * 0.65 + (wide * 0.5 + 0.5) * 0.35),
    1.0,
    smoothstep(0.20, 0.58, uStratus)
  );
  float billow = (readNoise(vec3(i.x, uAge * 0.15 + 11.0, i.z) / CS_IS).g - 0.5) * 2.0;
  float E = clamp(smoothstep(edge, edge + 0.22, field) * 0.90 + 0.28 + billow * 0.30, 0.22, 1.0);
  float f = clamp(farW * 0.18 + mix(0.36, 0.52, uStratus), 0.24, 0.64);
  wParams = vec4(wide, farW, m, v);
  hParams = vec2(E, f);

  // Layer 0 (lower fair-weather cumulus / stratocumulus) & Layer 1 (upper towering cumulus billows)
  float h0 = clamp(o / max(f, 0.18), 0.0, 1.0);
  float shape0 = (o < f) ? shapeAlteringFunction(h0, 0.35) : 0.0;

  float upperStart = mix(0.14, 0.24, uStratus);
  float h1 = clamp((o - upperStart) / max(E - upperStart, 0.18), 0.0, 1.0);
  float shape1 = (o > upperStart && o < E) ? shapeAlteringFunction(h1, 0.35) : 0.0;
  float mUpper = smoothstep(edge + 0.02, edge + 0.19, field) * 0.96 * coverGate;

  float lowMask = max(m * 0.92, v);
  if (shape0 <= (1.0 - lowMask) && shape1 <= (1.0 - mUpper)) return 0.0;

  vec3 V = i + vec3(wide, farW - 0.5, -wide) * CS_SS;
  vec3 F = vec3(uAge * 0.004, uAge * 0.0025, 0.0);
  // Nyquist anti-aliasing: smoothly blend high-freq CS_AS into smooth macro CS_XS beyond 28 km
  float bMacro = readNoise(V / CS_XS + F.zxy + 0.37).r;
  float bFine = distSmooth < 0.95 ? readNoise(V / CS_AS + F).r : bMacro;
  float B = mix(bFine * 0.55 + bMacro * 0.45, bMacro, distSmooth * 0.88);
  float qFloor = mix(0.285, CS_Q, smoothstep(0.2, 0.6, uStratus));
  float D = clamp((B - qFloor) / (CS_VS - qFloor), 0.0, 1.0);

  // Subtle vertical shear on Layer 1 so upper cauliflower turrets overhang lower cumulus bases
  float D1 = D;
  if (shape1 > 0.02 && distSmooth < 0.85) {
    vec3 V1 = V + vec3(0.55, 0.20, 0.32) * (h1 * CS_SS);
    float bUp = readNoise(V1 / CS_AS + F * 1.15 + vec3(0.17, 0.09, 0.23)).r;
    float B1 = mix(bUp * 0.52 + bMacro * 0.48, B, distSmooth);
    D1 = clamp((B1 - qFloor) / (CS_VS - qFloor), 0.0, 1.0);
  }

  // Takram linear height density profiles (0.28 + 0.72 * h) — fuller billowing crowns, airy bases
  float r0 = clamp((D * shape0 - (1.0 - lowMask)) / max(lowMask, 0.001), 0.0, 1.0) * (0.28 + 0.72 * h0);
  float r1 = clamp((D1 * shape1 - (1.0 - mUpper)) / max(mUpper, 0.001), 0.0, 1.0) * (0.30 + 0.70 * h1);
  float e = clamp(max(r0, r1) + 0.16 * min(r0, r1), 0.0, 1.0);

  if (detailW > 0.01 && e > 0.0) {
    vec4 C = readNoise(i / CS_NS - F * 6.0);
    // Takram base curl turbulence displacement swirls lower wisps organically
    float baseSwirl = smoothstep(0.34, 0.0, o);
    vec3 curlWarp = vec3(C.a - 0.5, (C.b - 0.5) * 0.55, 0.5 - C.g) * mix(0.18, 0.42, baseSwirl);
    float detail = C.g * 0.58 + C.b * 0.32 + C.a * 0.10;
    if (microW > 0.01) {
      vec4 C2 = readNoise((i + curlWarp) / 2.15 - F * 9.5);
      float fineLobes = C2.g * 0.62 + C2.b * 0.38;
      detail = mix(detail, fineLobes, 0.36 * microW * smoothstep(0.10, 0.78, o));
    }
    detail = clamp(detail, 0.0, 1.0);
    // Takram clouds.glsl height-dependent Worley detail modifier:
    // pow(detail, 6.0) whippy soft condensation bottoms -> (1.0 - detail) crisp billowing cauliflower tops!
    float modifier = mix(
      pow(max(detail, 1e-4), 6.0),
      1.0 - detail,
      smoothstep(0.20, 0.40, o)
    );
    float erodeAmt = mix(0.58, 0.24, smoothstep(0.35, 0.85, uStratus));
    float edgeShape = mix(0.96, 0.48, smoothstep(0.22, 0.80, e));
    float N = clamp(modifier * erodeAmt * edgeShape * detailW, 0.0, 0.66);
    e = smoothstep(0.0, 0.07, e) * clamp((e * 1.15 - N * 0.56) / max(1.0 - N * 0.56, 1e-4), 0.0, 1.0);
  }
  return clamp(e, 0.0, 1.0);
}

// Fast local density at sun-ray offset using cached macro weather fields (2-3 texture taps total)
float cloudSunTap(vec3 iTap, float oTap, vec4 wParams, vec2 hParams, float detailW) {
  if (oTap <= 0.0 || oTap >= 1.0) return 0.0;
  float wide = wParams.x;
  float farW = wParams.y;
  float m = wParams.z;
  float v = wParams.w;
  float E = hParams.x;
  float f = hParams.y;

  float h0 = clamp(oTap / max(f, 0.18), 0.0, 1.0);
  float shape0 = (oTap < f) ? shapeAlteringFunction(h0, 0.35) : 0.0;
  float upperStart = mix(0.14, 0.24, uStratus);
  float h1 = clamp((oTap - upperStart) / max(E - upperStart, 0.18), 0.0, 1.0);
  float shape1 = (oTap > upperStart && oTap < E) ? shapeAlteringFunction(h1, 0.35) : 0.0;

  float lowMask = max(m * 0.92, v);
  if (shape0 <= (1.0 - lowMask) && shape1 <= (1.0 - m)) return 0.0;

  vec3 V = iTap + vec3(wide, farW - 0.5, -wide) * CS_SS;
  vec3 F = vec3(uAge * 0.004, uAge * 0.0025, 0.0);
  float B = readNoise(V / CS_AS + F).r * 0.55 + readNoise(V / CS_XS + F.zxy + 0.37).r * 0.45;
  float qFloor = mix(0.285, CS_Q, smoothstep(0.2, 0.6, uStratus));
  float D = clamp((B - qFloor) / (CS_VS - qFloor), 0.0, 1.0);

  float r0 = clamp((D * shape0 - (1.0 - lowMask)) / max(lowMask, 0.001), 0.0, 1.0) * (0.28 + 0.72 * h0);
  float r1 = clamp((D * shape1 - (1.0 - m)) / max(m, 0.001), 0.0, 1.0) * (0.30 + 0.70 * h1);
  float e = clamp(max(r0, r1) + 0.16 * min(r0, r1), 0.0, 1.0);

  if (detailW > 0.01 && e > 0.0) {
    vec4 C = readNoise(iTap / CS_NS - F * 6.0);
    float detail = clamp(C.g * 0.58 + C.b * 0.32 + C.a * 0.10, 0.0, 1.0);
    float modifier = mix(pow(max(detail, 1e-4), 6.0), 1.0 - detail, smoothstep(0.20, 0.40, oTap));
    float erodeAmt = mix(0.58, 0.24, smoothstep(0.35, 0.85, uStratus));
    float N = clamp(modifier * erodeAmt * detailW, 0.0, 0.66);
    e = smoothstep(0.0, 0.07, e) * clamp((e * 1.15 - N * 0.56) / max(1.0 - N * 0.56, 1e-4), 0.0, 1.0);
  }
  return clamp(e, 0.0, 1.0);
}

// Fast 4-step directional optical depth tau towards the Sun with sharp cauliflower lobe self-shadowing
float towardsSunTau(vec3 iBase, float oBase, vec3 sunStepI, float sunStepO, vec4 wParams, vec2 hParams, float detailSun) {
  float acc = 0.0;
  float prev = 0.0;
  float s0 = 0.22 * uUnitKm;
  float s1 = 0.76 * uUnitKm;
  float s2 = 2.15 * uUnitKm;
  float s3 = 5.40 * uUnitKm;

  if (uSunSteps > 0.5) { acc += cloudSunTap(iBase + sunStepI * s0, oBase + sunStepO * s0, wParams, hParams, detailSun) * (s0 - prev); prev = s0; }
  if (uSunSteps > 1.5) { acc += cloudSunTap(iBase + sunStepI * s1, oBase + sunStepO * s1, wParams, hParams, detailSun * 0.72) * (s1 - prev); prev = s1; }
  if (uSunSteps > 2.5) { acc += cloudSunTap(iBase + sunStepI * s2, oBase + sunStepO * s2, wParams, hParams, 0.0) * (s2 - prev); prev = s2; }
  if (uSunSteps > 3.5) { acc += cloudSunTap(iBase + sunStepI * s3, oBase + sunStepO * s3, wParams, hParams, 0.0) * (s3 - prev); }

  return acc * uDensity * (0.86 / uUnitKm);
}

// Takram clouds.frag Dual-Lobe Henyey-Greenstein phase function (g1 = 0.70, g2 = -0.20, mix = 0.50)
vec2 henyeyGreenstein2(vec2 g, float cosTheta) {
  vec2 g2 = g * g;
  return TAKRAM_RECIP_PI4 * ((vec2(1.0) - g2) / max(vec2(1e-7), pow(max(vec2(1.0) + g2 - 2.0 * g * cosTheta, vec2(1e-5)), vec2(1.5))));
}

float takramPhase(float cosTheta, float attenuation) {
  const vec2 g = vec2(0.70, -0.20);
  const vec2 weights = vec2(0.50, 0.50);
  return dot(henyeyGreenstein2(g * attenuation, cosTheta), weights);
}

// Takram 8-Octave Kulla-Conty Multiple Scattering (a=0.5, b=0.5, c=0.5)
// Uses exact identity exp(-tau * 0.5^k) = sqrt(exp(-tau * 0.5^(k-1))) + SIMD dot() -> 1 exp() + 7 sqrt()!
float approximateMultipleScattering(float opticalDepth, vec4 pA, vec4 pB) {
  float e0 = exp(-max(opticalDepth, 0.0));
  float e1 = sqrt(e0);
  float e2 = sqrt(e1);
  float e3 = sqrt(e2);
  float e4 = sqrt(e3);
  float e5 = sqrt(e4);
  float e6 = sqrt(e5);
  float e7 = sqrt(e6);
  vec4 wA = vec4(1.0, 0.5, 0.25, 0.125) * vec4(e0, e1, e2, e3);
  vec4 wB = vec4(0.0625, 0.03125, 0.015625, 0.0078125) * vec4(e4, e5, e6, e7);
  return dot(wA, pA) + dot(wB, pB);
}

// Ray / sphere (centre c, radius r): near and far distances, or (-1,-1)
vec2 sphere(vec3 ro, vec3 rd, vec3 c, float r) {
  vec3 oc = ro - c;
  float b = dot(oc, rd);
  float h = b * b - (dot(oc, oc) - r * r);
  if (h < 0.0) return vec2(-1.0);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}

// Analytical domain-warped wind-sheared cirrus streak field (9.5-12 km MSL)
float cirrusStreaks(vec2 kmPos, float age) {
  mat2 rotJet = mat2(0.883, -0.469, 0.469, 0.883);
  vec2 p = rotJet * kmPos * 0.011 + vec2(age * 0.0018, age * 0.0005);
  float w1 = readNoise(vec3(p.x * 0.28, 0.25, p.y * 0.28)).r;
  float w2 = readNoise(vec3(p.x * 0.72 + w1 * 0.65, 0.62, p.y * 0.72 - w1 * 0.45)).g;
  vec2 q = vec2(p.x * 0.22 + (w1 - 0.5) * 0.72, p.y * 1.48 + (w2 - 0.5) * 0.55);
  float s1 = readNoise(vec3(q.x, 0.18, q.y)).r;
  float s2 = readNoise(vec3(q.x * 2.15 + s1 * 0.42, 0.53, q.y * 2.40 - w2 * 0.35)).b;
  float s3 = readNoise(vec3(q.x * 4.80 - s2 * 0.25, 0.81, q.y * 5.20)).a;
  float streaks = s1 * 0.46 + s2 * 0.34 + s3 * 0.20;
  float patchMask = smoothstep(0.36, 0.72, readNoise(vec3(p * 0.14 + vec2(3.1, -1.7), 0.37)).r);
  float thresh = mix(0.60, 0.42, clamp(uCirrus, 0.0, 1.0));
  return smoothstep(thresh, thresh + 0.24, streaks) * patchMask;
}

void main() {
  float depth = textureLod(tDepth, vUv, 0.0).x;
  vec4 vp = uProjInv * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
  vec3 dirV = normalize(vp.xyz / vp.w);
  vec3 rd = normalize(uCamRot * dirV);
  float viewZ = uNear / max((1.0 - depth) + depth * uNear / uFar, 1e-30);
  float sceneKm = depth >= 0.9999999 ? 1e9 : viewZ / max(-dirV.z, 1e-4) * uKmPerUnit;

  vec3 ro = vec3(0.0);
  float rb = uR0 + uBase;
  float rt = uR0 + uTop;
  float camR = length(uEarthC);
  vec2 tTop = sphere(ro, rd, uEarthC, rt);
  vec2 tBot = sphere(ro, rd, uEarthC, rb);

  bool inLayer = (camR >= rb && camR <= rt);
  float t0, t1;
  if (camR > rt) {
    if (tTop.y < 0.0) { t0 = 1.0; t1 = 0.0; }
    else {
      t0 = max(tTop.x, 0.0);
      t1 = tBot.x > 0.0 ? tBot.x : tTop.y;
    }
  } else if (camR < rb) {
    t0 = max(tBot.y, 0.0);
    t1 = tTop.y;
  } else {
    t0 = 0.0;
    t1 = tBot.x > 0.0 ? tBot.x : tTop.y;
  }

  float reach = max(uReach, 1.0);
  t1 = min(t1, min(sceneKm, reach));

  float T = 1.0;
  vec3 V = vec3(0.0);
  float thick = max(uTop - uBase, 0.2);

  float mu = dot(rd, uSunDir);
  vec3 upCam = normalize(-uEarthC);
  float sunUp = dot(upCam, uSunDir);
  float sunHorizonGlare = (pow(max(mu, 0.0), 6.0) * 0.22 + pow(max(mu, 0.0), 38.0) * 0.18) * smoothstep(-0.14, 0.22, sunUp);
  vec3 R = uHazeCol + uSunCol * sunHorizonGlare;

  if (t1 > t0) {
    float steps = clamp(uSteps * uStepScale, 18.0, 64.0);
    float vGrow = pow(reach / (0.85 * uUnitKm), 1.0 / steps) - 1.0;
    float L = clamp(pow(t1 / max(t0, 0.85 * uUnitKm), 1.0 / steps) - 1.0, 0.0, vGrow);
    float E = t0 > uUnitKm ? 0.036 * uUnitKm : (inLayer ? 0.14 * uUnitKm : 0.24 * uUnitKm);

    // Interleaved Gradient Noise (Jorge Jimenez) + golden-ratio temporal rotation
    float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    float jit = fract(ign + uFrame * 0.61803399);
    float f = t0 + (t0 * L + E) * jit;

    // Precompute sun step direction in CloudSea tangent space once per pixel
    vec3 sunRot = uEarthRot * uSunDir;
    float sunStepO = dot(upCam, uSunDir) / thick;
    vec3 sunStepI = vec3(dot(sunRot, uPatchEast) / uUnitKm, sunStepO * 15.0, dot(sunRot, uPatchNorth) / uUnitKm);

    // Precompute all 8 Kulla-Conty Dual-Lobe HG phase octaves ONCE per pixel (zero loop pow() cost!)
    vec4 msPhaseA = vec4(
      takramPhase(mu, 1.0),
      takramPhase(mu, 0.5),
      takramPhase(mu, 0.25),
      takramPhase(mu, 0.125)
    );
    vec4 msPhaseB = vec4(
      takramPhase(mu, 0.0625),
      takramPhase(mu, 0.03125),
      takramPhase(mu, 0.015625),
      takramPhase(mu, 0.0078125)
    );
    // Takram Beer-Powder weight: natural dark interior creases without dimming sunlit forward rims
    float powderScale = mix(0.33, 0.11, smoothstep(0.25, 0.90, mu));
    float pierceFwd = min(msPhaseA.x * TAKRAM_PI4, 7.5);
    float groundSunLit = max(sunUp, 0.0) * (1.0 - uCover * 0.72);
    float absorbFactor = mix(1.0, 1.035, smoothstep(0.55, 0.95, uStratus));

    for (int i = 0; i < 64; i++) {
      if (float(i) >= steps || f >= t1 || T < 0.012) break;
      float dStep = min(f * L + E, t1 - f);
      float tMid = f + dStep * 0.5;
      vec3 N = ro + rd * tMid;
      float dUnits = tMid / uUnitKm;
      float ss = uDetail > 0.5 ? (1.0 - smoothstep(22.0, 155.0, dUnits)) : 0.0;
      float microW = uDetail > 0.5 ? (1.0 - smoothstep(14.0, 82.0, dUnits)) : 0.0;
      float distSmooth = smoothstep(24.0, 82.0, tMid);
      float nearFade = inLayer ? smoothstep(0.0, 0.35, tMid) : (smoothstep(-1.0, 3.2, dUnits) * 0.82 + 0.18);
      float farFade = smoothstep(reach, reach * 0.78, tMid);

      float J;
      vec3 iCoord;
      vec4 wParams;
      vec2 hParams;
      float Z = cloudSample(N, ss, microW, distSmooth, J, iCoord, wParams, hParams) * nearFade * farFade;

      if (Z > 0.0025) {
        float tau = towardsSunTau(iCoord, J, sunStepI, sunStepO, wParams, hParams, ss);

        // 8-octave Takram Kulla-Conty Multiple Scattering with Dual-Lobe HG (0.70 / -0.20 / 0.50)
        float ms = approximateMultipleScattering(tau, msPhaseA, msPhaseB) * TAKRAM_PI4;
        float crownLit = mix(0.66, 1.14, smoothstep(0.08, 0.82, J));
        vec3 directLit = uSunCol * ms * crownLit * 0.82;

        // Inside-cloud piercing Mie sun-glow when flying close through a sunlit cloud wall
        if (inLayer && tMid < 2.6) {
          float closeW = (1.0 - smoothstep(0.12, 2.6, tMid)) * exp(-tau * 0.45);
          directLit += uSunCol * pierceFwd * closeW * 0.20;
        }

        // Takram Ground Albedo Bounce (0.3 / PI * groundIrradiance * exp(-opticalDepthToGround))
        float tauGround = J * (0.45 + 1.35 * Z) * uDensity;
        vec3 groundIrr = uGroundAmb * 1.12 + uSunCol * (0.14 * groundSunLit);
        vec3 groundBounce = groundIrr * (0.30 * TAKRAM_RECIP_PI) * exp(-tauGround) * 1.48;

        // Takram sky hemisphere gradient (cool sky ambient on shadowed undersides & cavities)
        float skyGradient = 0.5 * J + 0.5;
        float cavityAo = mix(0.68, 1.0, exp(-Z * 0.72));
        vec3 skyAmbLit = uSkyAmb * skyGradient * cavityAo * 0.96;

        // Lightning flash core illumination during active thunderstorms
        vec3 flashLit = vec3(0.75, 0.85, 1.0) * uFlash * (0.35 + 0.65 * (1.0 - exp(-tau)));

        vec3 localRadiance = directLit + skyAmbLit + groundBounce + flashLit;

        // Physical scattering & extinction coefficients (km^-1)
        float effStepKm = mix(dStep, min(dStep, 2.6 * uUnitKm), distSmooth);
        float mediaScattering = max(Z * uDensity / uUnitKm, 0.0);
        float mediaExtinction = mediaScattering * absorbFactor;

        // Takram Beer-Powder effect (1.0 - 0.33 * exp(-ext * 150.0) calibrated to Solaris km^-1 density)
        float powder = 1.0 - powderScale * exp(-mediaExtinction * 0.45 - tau * 0.95);
        localRadiance *= powder;

        // Aerial perspective blend into luminous horizon
        float horizonAtten = exp(-max(tMid - 28.0, 0.0) / (reach * 1.45));
        vec3 RHorizon = mix(R, uSunCol * 0.34 + R * 0.68, 0.26 * smoothstep(-0.08, 0.22, sunUp));
        vec3 scatterCol = mix(RHorizon, localRadiance, horizonAtten);

        // Frostbite 5.6.3 Energy-Conserving Analytical Step Integration (Takram clouds.frag:593-597)
        vec3 radiance = scatterCol * mediaScattering;
        float transmittance = exp(-mediaExtinction * effStepKm);
        vec3 scatteringIntegral = (radiance - radiance * transmittance) / max(mediaExtinction, 1e-7);
        V += T * scatteringIntegral;
        T *= transmittance;
      }
      f += dStep;
    }
  }

  // Analytical High-Altitude Wispy Ice-Cirrus Layer (9.5-12 km MSL)
  float rCirrus = uR0 + max(uTop + 4.4, 11.4);
  if (T > 0.04 && camR < rCirrus && uCirrus > 0.01) {
    vec2 tC = sphere(ro, rd, uEarthC, rCirrus);
    float dC = tC.y;
    float viewUp = dot(rd, upCam);
    if (dC > 0.0 && viewUp > 0.015 && dC < min(sceneKm, reach * 1.65)) {
      vec3 pC = ro + rd * dC;
      vec3 qC = uEarthRot * (pC - uEarthC);
      vec2 kmC = vec2(dot(qC, uPatchEast), dot(qC, uPatchNorth)) + uDrift * uUnitKm * 0.45;
      float wisp = cirrusStreaks(kmC, uAge);
      float distFade = smoothstep(reach * 1.65, reach * 0.35, dC) * smoothstep(0.015, 0.14, viewUp);
      float wispVis = wisp * distFade;
      if (wispVis > 0.008) {
        float golden = (1.0 - smoothstep(0.02, 0.30, sunUp)) * smoothstep(-0.12, 0.04, sunUp);
        float dayLit = smoothstep(-0.10, 0.12, sunUp);
        float fwdC = pow(max(mu, 0.0), 5.0);
        float haloC = pow(max(mu, 0.0), 22.0);
        vec3 cDay = uSunCol * (0.48 + 0.38 * fwdC) + uSkyAmb * 0.34;
        vec3 cSunset = mix(uSunCol * 0.56 + uSkyAmb * 0.26, uSunCol * (1.28 + 1.15 * haloC), clamp(fwdC * 1.3 + 0.22, 0.0, 1.0));
        vec3 cNight = uSkyAmb * 0.45;
        vec3 cCol = mix(cNight, mix(cDay, cSunset, golden), dayLit);
        float cStrength = clamp(0.24 + uCirrus * 0.42, 0.0, 0.62);
        float aC = wispVis * cStrength * T;
        V += mix(R, cCol, exp(-dC / (reach * 1.10))) * aC;
        T *= (1.0 - aC);
      }
    }
  }

  vec3 safeV = vec3(
    V.r >= 0.0 ? V.r : 0.0,
    V.g >= 0.0 ? V.g : 0.0,
    V.b >= 0.0 ? V.b : 0.0
  );
  float safeT = (T >= 0.0 && T <= 1.0) ? T : 1.0;
  gl_FragColor = vec4(safeV, safeT);
}
`;

// Half-res 3D Volumetric Crepuscular Shadow-Length March (Takram clouds.frag:622-697 physics):
// Evaluates 22 IGN-jittered perspective-scaled steps from camera to min(sceneKm, cloudFrontKm, 65 km),
// projecting each step along uSunDir through the EXACT same cloud weather/shape field as cloudSample!
// Output RGBA (all [0..1] for HalfFloat & UnsignedByte safety):
//   R: normalized shadowLengthKm / 65.0
//   G: sunlitScatter = 1 - exp(-sunlitOpticalDepth)  (Takram shadowTransmittance)
//   B: hazeAlpha     = 1 - exp(-totalOpticalDepth)   (Takram transmittance)
//   A: cloudTransmittance T (1 = open sky/terrain gap, 0 = opaque cloud core)
const shadowLengthFragment = /* glsl */ `
precision highp float;
precision highp sampler3D;
uniform sampler2D tDepth;
uniform sampler2D tClouds;
uniform sampler3D tNoise;
uniform mat4 uProjInv;
uniform float uNear;
uniform float uFar;
uniform mat3 uCamRot;
uniform mat3 uEarthRot;
uniform vec3 uEarthC;
uniform vec3 uPatchEast;
uniform vec3 uPatchNorth;
uniform float uKmPerUnit;
uniform float uR0;
uniform float uBase;
uniform float uTop;
uniform float uCover;
uniform float uDeck;
uniform float uStratus;
uniform float uDensity;
uniform float uUnitKm;
uniform vec2 uDrift;
uniform float uAge;
uniform float uFrame;
uniform vec3 uSunDir;
uniform float uHaze;
varying vec2 vUv;

const float CS_AS = 9.0;
const float CS_XS = 23.5;
const float CS_LS = 150.0;
const float CS_ES = 330.0;
const float CS_SS = 2.2;
const float CS_Q = 0.28;
const float CS_VS = 0.70;
const float MAX_SHAFT_KM = 65.0;

vec2 sphere(vec3 ro, vec3 rd, vec3 c, float r) {
  vec3 oc = ro - c;
  float b = dot(oc, rd);
  float h = b * b - (dot(oc, oc) - r * r);
  if (h < 0.0) return vec2(-1.0);
  h = sqrt(h);
  return vec2(-b - h, -b + h);
}

// Evaluates exact 3D cloud optical shadow opacity [0..1] at atmospheric point pKm along uSunDir
float cloudShadowAt(vec3 pKm, vec3 sunDir, float hKm, float distKm) {
  if (hKm >= uTop) return 0.0;
  vec3 rel = pKm - uEarthC;
  vec3 upLoc = normalize(rel);
  float sunCos = max(dot(upLoc, sunDir), 0.08);
  float hHit = max(hKm + 0.06, mix(uBase, uTop, 0.30));
  float rayLen = min(max(hHit - hKm, 0.0) / sunCos, 46.0);
  vec3 hitKm = pKm + sunDir * rayLen;

  vec3 q = uEarthRot * (hitKm - uEarthC);
  float oHit = clamp((hHit - uBase) / max(uTop - uBase, 0.2), 0.0, 1.0);
  vec3 s = vec3(dot(q, uPatchEast) / uUnitKm + uDrift.x, oHit * 15.0, dot(q, uPatchNorth) / uUnitKm + uDrift.y);

  float wide = (textureLod(tNoise, vec3(s.x, uAge * 0.5, s.z) / CS_ES, 0.0).r - 0.5) * 2.2;
  float farW = textureLod(tNoise, vec3(s.z, uAge * 0.3 + 37.0, s.x) / CS_LS, 0.0).r;
  float field = (wide * 0.5 + 0.5) * 0.66 + farW * 0.34;
  float edge = 0.60 - uCover * 0.22;

  float coverGate = smoothstep(0.0, 0.12, uCover);
  float m = smoothstep(edge, edge + 0.14, field) * 0.94 * coverGate;
  float v = uDeck * mix(
    smoothstep(0.42, 0.80, field * 0.65 + (wide * 0.5 + 0.5) * 0.35),
    1.0,
    smoothstep(0.20, 0.58, uStratus)
  );
  float mask = max(m, v);
  if (mask <= 0.015) return 0.0;

  vec3 V = s + vec3(wide, farW - 0.5, -wide) * CS_SS;
  vec3 F = vec3(uAge * 0.004, uAge * 0.0025, 0.0);
  float bMacro = textureLod(tNoise, V / CS_XS + F.zxy + 0.37, 0.0).r;
  float B = distKm < 38.0
    ? (textureLod(tNoise, V / CS_AS + F, 0.0).r * 0.55 + bMacro * 0.45)
    : bMacro;
  float qFloor = mix(0.285, CS_Q, smoothstep(0.2, 0.6, uStratus));
  float D = clamp((B - qFloor) / (CS_VS - qFloor), 0.0, 1.0);
  float core = clamp((D - (1.0 - mask)) / max(mask, 0.001), 0.0, 1.0);
  float tauCloud = smoothstep(0.08, 0.72, core) * (1.85 + 0.85 * uDensity);
  return 1.0 - exp(-tauCloud);
}

void main() {
  float cloudT = clamp(textureLod(tClouds, vUv, 0.0).a, 0.0, 1.0);
  float cloudAlpha = 1.0 - cloudT;

  float camR = length(uEarthC);
  vec3 upCam = camR > 1e-4 ? (-uEarthC / camR) : vec3(0.0, 1.0, 0.0);
  float sunUp = dot(upCam, uSunDir);
  float camAlt = camR - uR0;
  float modulation = smoothstep(0.08, 0.34, max(uCover, uDeck));

  if (sunUp < -0.06 || camAlt > 42.0 || modulation <= 0.001) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, cloudT);
    return;
  }

  float depth = textureLod(tDepth, vUv, 0.0).x;
  vec4 vp = uProjInv * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
  vec3 dirV = normalize(vp.xyz / vp.w);
  vec3 rd = normalize(uCamRot * dirV);
  float viewZ = uNear / max((1.0 - depth) + depth * uNear / uFar, 1e-30);
  float sceneKm = depth >= 0.9999999 ? 1e9 : viewZ / max(-dirV.z, 1e-4) * uKmPerUnit;

  vec3 ro = vec3(0.0);
  float rb = uR0 + uBase;
  float rt = uR0 + uTop;
  vec2 tTop = sphere(ro, rd, uEarthC, rt);
  vec2 tBot = sphere(ro, rd, uEarthC, rb);
  vec2 tGnd = sphere(ro, rd, uEarthC, uR0);

  float tStart = 0.0;
  float tEnd = 0.0;
  if (camAlt < uTop) {
    tStart = 0.0;
    tEnd = (tGnd.x > 0.0) ? min(tGnd.x, MAX_SHAFT_KM) : min(max(tTop.y, 0.0), MAX_SHAFT_KM);
  } else {
    if (tTop.y > 0.0) {
      tStart = max(tTop.x, 0.0);
      float rawEnd = (tGnd.x > 0.0) ? tGnd.x : tTop.y;
      tEnd = min(rawEnd, tStart + MAX_SHAFT_KM);
    }
  }

  tEnd = min(tEnd, sceneKm);

  // Smoothly clamp shadow-length march at cloud front (Takram clouds.frag:914-918)
  if (cloudAlpha > 0.02) {
    float tCloudFront = tEnd;
    if (camR < rb) {
      float bExit = max(tBot.y, 0.0);
      tCloudFront = bExit + 0.22 * max(tTop.y - bExit, 0.0);
    } else if (camR <= rt) {
      float layerEnd = tBot.x > 0.0 ? tBot.x : tTop.y;
      tCloudFront = 0.25 * max(layerEnd, 0.0);
    } else {
      float tEnter = max(tTop.x, 0.0);
      float layerEnd = tBot.x > 0.0 ? tBot.x : tTop.y;
      tCloudFront = tEnter + 0.16 * max(layerEnd - tEnter, 0.0);
    }
    tEnd = mix(tEnd, min(tEnd, tCloudFront), cloudAlpha);
  }

  float span = tEnd - tStart;
  if (span <= 0.03) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, cloudT);
    return;
  }

  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  float jit = fract(ign + uFrame * 0.61803399);

  const int S_STEPS = 22;
  float totalOpt = 0.0;
  float litOpt = 0.0;
  float shadowLenKm = 0.0;

  for (int i = 0; i < S_STEPS; i++) {
    float u0 = float(i) / float(S_STEPS);
    float u1 = float(i + 1) / float(S_STEPS);
    float f0 = u0 * u0 * 0.62 + u0 * 0.38;
    float f1 = u1 * u1 * 0.62 + u1 * 0.38;
    float dStep = (f1 - f0) * span;
    float uMid = mix(u0, u1, jit);
    float fMid = uMid * uMid * 0.62 + uMid * 0.38;
    float tMid = tStart + fMid * span;

    vec3 pKm = ro + rd * tMid;
    float hKm = length(pKm - uEarthC) - uR0;
    // Height-exponential boundary-layer aerosol profile exp(-hKm / 1.4)
    float aero = exp(-max(hKm, 0.0) / 1.4);
    float occ = (hKm < uTop) ? cloudShadowAt(pKm, uSunDir, hKm, tMid) : 0.0;

    float wStep = dStep * aero;
    totalOpt += wStep;
    litOpt += (1.0 - occ) * wStep;
    shadowLenKm += occ * dStep;
  }

  // Low-to-mid sun aerosol scattering calibration (dramatic London/golden-hour shafts, crisp noon air)
  float dayGate = smoothstep(-0.05, 0.09, sunUp);
  float lowSunBoost = 1.0 + 0.90 * (1.0 - smoothstep(0.06, 0.42, sunUp));
  float hazeSigma = 0.0122 * modulation * lowSunBoost * clamp(uHaze, 0.65, 2.4) * dayGate;

  float totalOD = totalOpt * hazeSigma;
  float sunlitOD = litOpt * hazeSigma;

  float shadowNorm = clamp(shadowLenKm / MAX_SHAFT_KM, 0.0, 1.0);
  float sunlitScatter = clamp(1.0 - exp(-sunlitOD), 0.0, 1.0);
  float hazeTrans = clamp(1.0 - exp(-totalOD), 0.0, 1.0);

  gl_FragColor = vec4(shadowNorm, sunlitScatter, hazeTrans, cloudT);
}
`;

// Temporal Reprojection + Takram Playdead/Salvi AABB Variance Clipping (varianceClipping.glsl)
// Shared by BOTH the cloud history pass and the half-res volumetric shadow-length history pass!
const reprojectFragment = /* glsl */ `
precision highp float;
uniform sampler2D tCurrent;
uniform sampler2D tHistory;
uniform sampler2D tDepth;
uniform mat4 uCurrInvViewProj;
uniform mat4 uPrevViewProj;
uniform vec2 uTexelSize;
uniform float uBlend;
uniform float uGamma;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;

float linearDepth(float d) {
  return uNear / max((1.0 - d) + d * (uNear / uFar), 1e-20);
}

// Reference: https://github.com/playdeadgames/temporal (Takram varianceClipping.glsl:19-30)
vec4 clipAABB(vec4 current, vec4 history, vec4 minColor, vec4 maxColor) {
  vec3 pClip = 0.5 * (maxColor.rgb + minColor.rgb);
  vec3 eClip = 0.5 * (maxColor.rgb - minColor.rgb) + 1e-7;
  vec4 vClip = history - vec4(pClip, current.a);
  vec3 vUnit = vClip.xyz / eClip;
  vec3 aUnit = abs(vUnit);
  float maUnit = max(aUnit.x, max(aUnit.y, aUnit.z));
  vec4 clipped = maUnit > 1.0 ? (vec4(pClip, current.a) + vClip / maUnit) : history;
  clipped.a = clamp(clipped.a, minColor.a, maxColor.a);
  return clipped;
}

void main() {
  vec4 curr = textureLod(tCurrent, vUv, 0.0);
  if (uBlend <= 0.001) {
    gl_FragColor = curr;
    return;
  }

  // Reproject view ray via rotation-only inverse current -> previous VP (exact at floating origin)
  vec2 ndc = vUv * 2.0 - 1.0;
  vec4 viewWorld = uCurrInvViewProj * vec4(ndc, 1.0, 1.0);
  viewWorld /= max(abs(viewWorld.w), 1e-6);
  vec4 prevClip = uPrevViewProj * vec4(viewWorld.xyz, 1.0);
  vec2 prevUv = prevClip.w > 0.0 ? (prevClip.xy / prevClip.w) * 0.5 + 0.5 : vec2(-1.0);

  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    gl_FragColor = curr;
    return;
  }

  // 3x3 Salvi variance moments -> Playdead clipAABB keeps clouds & sunbeams crisp with zero ghosting
  vec4 m1 = vec4(0.0);
  vec4 m2 = vec4(0.0);
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec4 s = textureLod(tCurrent, vUv + vec2(float(x), float(y)) * uTexelSize, 0.0);
      m1 += s;
      m2 += s * s;
    }
  }
  vec4 mean = m1 / 9.0;
  vec4 sigma = sqrt(max(m2 / 9.0 - mean * mean, vec4(0.0)));
  vec4 cMin = mean - sigma * uGamma;
  vec4 cMax = mean + sigma * uGamma;

  vec4 rawHist = textureLod(tHistory, prevUv, 0.0);
  vec4 hist = clipAABB(clamp(mean, cMin, cMax), rawHist, cMin, cMax);

  // Reduce history weight across sharp foreground depth edges (wings, ridges, buildings) and fast motion
  float dCur = linearDepth(textureLod(tDepth, vUv, 0.0).x);
  float dPrev = linearDepth(textureLod(tDepth, prevUv, 0.0).x);
  float depthRatio = abs(dCur - dPrev) / max(min(dCur, dPrev), 1e-4);
  float depthValid = 1.0 - smoothstep(0.08, 0.32, depthRatio);

  float motion = length(vUv - prevUv);
  vec4 currSmooth = mix(curr, mean, 0.22);
  float w = uBlend * depthValid * (1.0 - smoothstep(0.015, 0.09, motion) * 0.50);
  vec4 outCol = mix(currSmooth, hist, clamp(w, 0.0, 0.88));
  vec3 safeRgb = vec3(
    outCol.r >= 0.0 ? outCol.r : 0.0,
    outCol.g >= 0.0 ? outCol.g : 0.0,
    outCol.b >= 0.0 ? outCol.b : 0.0
  );
  float safeA = (outCol.a >= 0.0 && outCol.a <= 1.0) ? outCol.a : clamp(curr.a, 0.0, 1.0);
  gl_FragColor = vec4(safeRgb, safeA);
}
`;

// Full-res 9-tap depth-aware bilateral upsample for BOTH volumetric clouds AND 3D crepuscular sun shafts.
// Evaluates Takram approximateHaze volumetric shaft radiance (sunlit warm Mie beams vs cool shadow columns)
// and analytically folds (shaftCol, hazeAtten) into the depthless upsampleTarget -> ZERO WebGL2 depth feedback!
const bilateralUpsampleFragment = /* glsl */ `
precision highp float;
uniform sampler2D tClouds;
uniform sampler2D tShadowLength;
uniform sampler2D tDepth;
uniform vec2 uCloudTexel;
uniform vec2 uShadowTexel;
uniform mat4 uProjInv;
uniform mat3 uCamRot;
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uSkyAmb;
uniform vec3 uEarthC;
uniform float uNear;
uniform float uFar;
uniform float uHasDepth;
uniform float uHasShadow;
varying vec2 vUv;

const float TAKRAM_RECIP_PI4 = 0.07957747155;

float linearDepth(float d) {
  return uNear / max((1.0 - d) + d * (uNear / uFar), 1e-20);
}

float hgPhase(float mu, float g) {
  float g2 = g * g;
  return TAKRAM_RECIP_PI4 * ((1.0 - g2) / max(1e-7, pow(max(1.0 + g2 - 2.0 * g * mu, 1e-5), 1.5)));
}

void main() {
  vec4 c;
  vec4 sl = vec4(0.0, 0.0, 0.0, 1.0);

  if (uHasDepth > 0.5) {
    float dHi = linearDepth(textureLod(tDepth, vUv, 0.0).x);
    float invScale = 1.0 / max(dHi * 0.14, 1e-4);
    vec4 accC = vec4(0.0);
    float wSumC = 0.0;
    vec4 accS = vec4(0.0);
    float wSumS = 0.0;

    for (int dy = -1; dy <= 1; dy++) {
      for (int dx = -1; dx <= 1; dx++) {
        float wSpatial = (dx == 0 && dy == 0) ? 4.0 : ((dx == 0 || dy == 0) ? 2.0 : 1.0);

        vec2 suvC = clamp(vUv + vec2(float(dx), float(dy)) * uCloudTexel, uCloudTexel * 0.5, 1.0 - uCloudTexel * 0.5);
        float dTapC = linearDepth(textureLod(tDepth, suvC, 0.0).x);
        float wC = wSpatial * exp(-abs(dHi - dTapC) * invScale);
        accC += textureLod(tClouds, suvC, 0.0) * wC;
        wSumC += wC;

        if (uHasShadow > 0.5) {
          vec2 suvS = clamp(vUv + vec2(float(dx), float(dy)) * uShadowTexel, uShadowTexel * 0.5, 1.0 - uShadowTexel * 0.5);
          float dTapS = linearDepth(textureLod(tDepth, suvS, 0.0).x);
          float wS = wSpatial * exp(-abs(dHi - dTapS) * invScale);
          accS += textureLod(tShadowLength, suvS, 0.0) * wS;
          wSumS += wS;
        }
      }
    }
    c = wSumC > 1e-4 ? (accC / wSumC) : textureLod(tClouds, vUv, 0.0);
    if (uHasShadow > 0.5) {
      sl = wSumS > 1e-4 ? (accS / wSumS) : textureLod(tShadowLength, vUv, 0.0);
    }
  } else {
    c = textureLod(tClouds, vUv, 0.0);
    if (uHasShadow > 0.5) {
      // 9-tap tent filter melts IGN dither into silky crepuscular shafts
      vec4 accS = vec4(0.0);
      for (int dy = -1; dy <= 1; dy++) {
        for (int dx = -1; dx <= 1; dx++) {
          float wSpatial = (dx == 0 && dy == 0) ? 0.25 : ((dx == 0 || dy == 0) ? 0.125 : 0.0625);
          vec2 suvS = clamp(vUv + vec2(float(dx), float(dy)) * uShadowTexel, uShadowTexel * 0.5, 1.0 - uShadowTexel * 0.5);
          accS += textureLod(tShadowLength, suvS, 0.0) * wSpatial;
        }
      }
      sl = accS;
    }
  }

  vec3 outRgb = max(c.rgb, vec3(0.0));
  float outA = clamp(c.a, 0.0, 1.0);

  // Takram approximateHaze volumetric crepuscular sun shafts (sunlit warm Mie beams vs cool shadow columns)
  if (uHasShadow > 0.5 && sl.b > 0.0005) {
    vec4 vp = uProjInv * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
    vec3 dirV = normalize(vp.xyz / vp.w);
    vec3 rd = normalize(uCamRot * dirV);
    float mu = dot(rd, uSunDir);
    float camLen = length(uEarthC);
    vec3 upCam = camLen > 1e-4 ? (-uEarthC / camLen) : vec3(0.0, 1.0, 0.0);
    float sunUp = dot(upCam, uSunDir);
    float dayVis = smoothstep(-0.05, 0.10, sunUp);

    float sunlitScatter = clamp(sl.g, 0.0, 0.72);
    float hazeTrans = clamp(sl.b, 0.0, 0.72);

    // Directional Mie forward-scattering (strong golden beams looking toward Sun, subtle side columns off-axis)
    // Clamped peak at mu->1 prevents sky over-bleaching near the solar disc while keeping 10-45 deg beams vivid
    float phaseFwd = min(hgPhase(mu, 0.76), 0.78);
    float phaseSide = hgPhase(mu, 0.24);
    float phaseShaft = mix(phaseSide, phaseFwd, 0.74);

    // Takram haze albedo = hazeScattering / (hazeAbsorption + hazeScattering) = 0.9 / 1.4
    const float HAZE_ALBEDO = 0.642857;
    vec3 inscatterSun = uSunCol * (phaseShaft * 2.15) * sunlitScatter;
    vec3 inscatterSky = uSkyAmb * (0.20 * hazeTrans);
    vec3 shaftRgb = (inscatterSun + inscatterSky) * HAZE_ALBEDO * dayVis;

    // Slightly stronger atmospheric shadow extinction in cloud-shaded columns amplifies beam-vs-shadow
    // contrast (London Screenshot 4!) while keeping sunlit foreground buildings & rivers crisp
    float shadowFrac = clamp(1.0 - sunlitScatter / max(hazeTrans, 1e-4), 0.0, 1.0);
    float hazeAtten = clamp(hazeTrans * mix(0.28, 0.50, shadowFrac) * dayVis, 0.0, 0.48);
    outRgb = outRgb * (1.0 - hazeAtten) + shaftRgb;
    outA = outA * (1.0 - hazeAtten);
  }

  gl_FragColor = vec4(max(outRgb, vec3(0.0)), clamp(outA, 0.0, 1.0));
}
`;

const compositeFragment = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tClouds;
varying vec2 vUv;
void main() {
  vec4 s = texture2D(tDiffuse, vUv);
  vec4 c = texture2D(tClouds, vUv);
  gl_FragColor = vec4(s.rgb * c.a + c.rgb, s.a);
}
`;

export class VolumetricCloudPass extends Pass {
  public layer: CloudLayer = {
    cover: 0.42,
    deck: 0.84,
    baseKm: 1.15,
    topKm: 3.4,
    stratus: 0,
    density: 1.5,
    unitKm: 0.18,
    reachKm: 160,
    windKm: new THREE.Vector2(),
    drift: new THREE.Vector2(),
    evolveKm: 0,
  };

  public readonly u = {
    tDepth: { value: null as THREE.Texture | null },
    tNoise: { value: createCloudNoiseFallback() as THREE.Data3DTexture },
    uProjInv: { value: new THREE.Matrix4() },
    uNear: { value: 1e-3 },
    uFar: { value: 1e8 },
    uCamRot: { value: new THREE.Matrix3() },
    uEarthRot: { value: new THREE.Matrix3() },
    uEarthC: { value: new THREE.Vector3() },
    uPatchEast: { value: new THREE.Vector3(1, 0, 0) },
    uPatchNorth: { value: new THREE.Vector3(0, 0, 1) },
    uKmPerUnit: { value: 1 },
    uR0: { value: 6378 },
    uBase: { value: 1.15 },
    uTop: { value: 3.4 },
    uCover: { value: 0.42 },
    uDeck: { value: 0.84 },
    uStratus: { value: 0 },
    uDensity: { value: 1.5 },
    uUnitKm: { value: 0.18 },
    uReach: { value: 160 },
    uDrift: { value: new THREE.Vector2() },
    uAge: { value: 0 },
    uFrame: { value: 0 },
    uSteps: { value: 60 },
    uStepScale: { value: 1 },
    uSunSteps: { value: 4 },
    uDetail: { value: 1 },
    uCirrus: SKY_CIRRUS,
    uNightAir: NIGHT_AIR,
    uMoonLight: MOON_LIGHT,
    uMoonDir: MOON_DIR,
    uValleyFog: VALLEY_FOG,
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunCol: { value: new THREE.Color('#fff2dc').multiplyScalar(3.95) },
    uSkyAmb: { value: new THREE.Color('#3e74cc').multiplyScalar(0.72) },
    uGroundAmb: { value: new THREE.Color('#385075').multiplyScalar(0.54) },
    uHazeCol: { value: new THREE.Color('#7bb4ec').multiplyScalar(1.08) },
    uHaze: { value: 1 },
    uFlash: { value: 0 },
  };

  private readonly march: FullScreenQuad;
  private readonly shadowMarchMat: THREE.ShaderMaterial;
  private readonly shadowMarch: FullScreenQuad;
  private readonly reproject: FullScreenQuad;
  private readonly reprojectMat: THREE.ShaderMaterial;
  private readonly upsample: FullScreenQuad;
  private readonly upsampleMat: THREE.ShaderMaterial;
  private readonly composite: FullScreenQuad;
  private readonly compositeMat: THREE.ShaderMaterial;
  private target: THREE.WebGLRenderTarget;
  private history: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private shadowTarget: THREE.WebGLRenderTarget;
  private shadowHistory: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private upsampleTarget: THREE.WebGLRenderTarget;
  private histIdx = 0;
  private hasHistory = false;
  private shadowValid = false;
  private readonly currViewProj = new THREE.Matrix4();
  private readonly prevViewProj = new THREE.Matrix4();
  private readonly tmpRotView = new THREE.Matrix4();
  private readonly lastEarthC = new THREE.Vector3();
  private scale: number;
  private lastWidth = 1;
  private lastHeight = 1;
  private targetChecked = false;
  private readonly tmpClearColor = new THREE.Color();
  private cancelNoise: (() => void) | null = null;
  private noiseLoaded = false;

  constructor(scale = 0.74) {
    super();
    this.scale = scale;
    this.enabled = false;
    this.needsSwap = true;
    this.march = new FullScreenQuad(
      new THREE.ShaderMaterial({
        uniforms: this.u,
        vertexShader: marchVertex,
        fragmentShader: marchFragment,
        depthTest: false,
        depthWrite: false,
      }),
    );
    this.shadowMarchMat = new THREE.ShaderMaterial({
      uniforms: {
        tDepth: this.u.tDepth,
        tClouds: { value: null as THREE.Texture | null },
        tNoise: this.u.tNoise,
        uProjInv: this.u.uProjInv,
        uNear: this.u.uNear,
        uFar: this.u.uFar,
        uCamRot: this.u.uCamRot,
        uEarthRot: this.u.uEarthRot,
        uEarthC: this.u.uEarthC,
        uPatchEast: this.u.uPatchEast,
        uPatchNorth: this.u.uPatchNorth,
        uKmPerUnit: this.u.uKmPerUnit,
        uR0: this.u.uR0,
        uBase: this.u.uBase,
        uTop: this.u.uTop,
        uCover: this.u.uCover,
        uDeck: this.u.uDeck,
        uStratus: this.u.uStratus,
        uDensity: this.u.uDensity,
        uUnitKm: this.u.uUnitKm,
        uDrift: this.u.uDrift,
        uAge: this.u.uAge,
        uFrame: this.u.uFrame,
        uSunDir: this.u.uSunDir,
        uHaze: this.u.uHaze,
      },
      vertexShader: marchVertex,
      fragmentShader: shadowLengthFragment,
      depthTest: false,
      depthWrite: false,
    });
    this.shadowMarch = new FullScreenQuad(this.shadowMarchMat);
    this.reprojectMat = new THREE.ShaderMaterial({
      uniforms: {
        tCurrent: { value: null },
        tHistory: { value: null },
        tDepth: { value: null },
        uCurrInvViewProj: { value: new THREE.Matrix4() },
        uPrevViewProj: { value: new THREE.Matrix4() },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
        uBlend: { value: 0.84 },
        uGamma: { value: 1.35 },
        uNear: { value: 1e-3 },
        uFar: { value: 1e8 },
      },
      vertexShader: marchVertex,
      fragmentShader: reprojectFragment,
      depthTest: false,
      depthWrite: false,
    });
    this.reproject = new FullScreenQuad(this.reprojectMat);
    this.upsampleMat = new THREE.ShaderMaterial({
      uniforms: {
        tClouds: { value: null },
        tShadowLength: { value: null },
        tDepth: { value: null },
        uCloudTexel: { value: new THREE.Vector2(1, 1) },
        uShadowTexel: { value: new THREE.Vector2(1, 1) },
        uProjInv: this.u.uProjInv,
        uCamRot: this.u.uCamRot,
        uSunDir: this.u.uSunDir,
        uSunCol: this.u.uSunCol,
        uSkyAmb: this.u.uSkyAmb,
        uEarthC: this.u.uEarthC,
        uNear: { value: 1e-3 },
        uFar: { value: 1e8 },
        uHasDepth: { value: 0 },
        uHasShadow: { value: 0 },
      },
      vertexShader: marchVertex,
      fragmentShader: bilateralUpsampleFragment,
      depthTest: false,
      depthWrite: false,
    });
    this.upsample = new FullScreenQuad(this.upsampleMat);
    this.compositeMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tClouds: { value: null },
      },
      vertexShader: marchVertex,
      fragmentShader: compositeFragment,
      depthTest: false,
      depthWrite: false,
    });
    this.composite = new FullScreenQuad(this.compositeMat);
    this.target = this.createTarget(1, 1, THREE.HalfFloatType);
    this.history = [
      this.createTarget(1, 1, THREE.HalfFloatType),
      this.createTarget(1, 1, THREE.HalfFloatType),
    ];
    this.shadowTarget = this.createTarget(1, 1, THREE.HalfFloatType);
    this.shadowHistory = [
      this.createTarget(1, 1, THREE.HalfFloatType),
      this.createTarget(1, 1, THREE.HalfFloatType),
    ];
    this.upsampleTarget = this.createTarget(1, 1, THREE.HalfFloatType);
  }

  private createTarget(w: number, h: number, type: THREE.TextureDataType): THREE.WebGLRenderTarget {
    const rt = new THREE.WebGLRenderTarget(w, h, { type, depthBuffer: false });
    rt.texture.minFilter = rt.texture.magFilter = THREE.LinearFilter;
    return rt;
  }

  private resizeTargets(w: number, h: number): void {
    if (w !== this.target.width || h !== this.target.height) {
      this.target.setSize(w, h);
      this.history[0].setSize(w, h);
      this.history[1].setSize(w, h);
      this.hasHistory = false;
    }
    const sw = Math.max(1, Math.round(this.lastWidth * 0.5));
    const sh = Math.max(1, Math.round(this.lastHeight * 0.5));
    if (sw !== this.shadowTarget.width || sh !== this.shadowTarget.height) {
      this.shadowTarget.setSize(sw, sh);
      this.shadowHistory[0].setSize(sw, sh);
      this.shadowHistory[1].setSize(sw, sh);
      this.hasHistory = false;
      this.shadowValid = false;
    }
    if (this.lastWidth !== this.upsampleTarget.width || this.lastHeight !== this.upsampleTarget.height) {
      this.upsampleTarget.setSize(this.lastWidth, this.lastHeight);
    }
  }

  private ensureTargetCompatibility(renderer: THREE.WebGLRenderer): void {
    if (this.targetChecked) return;
    this.targetChecked = true;
    const isWebGL2 = renderer.capabilities?.isWebGL2 ?? false;
    const canHalfFloat = isWebGL2
      ? renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float')
      : renderer.extensions.has('EXT_color_buffer_half_float');
    if (!canHalfFloat && this.target.texture.type !== THREE.UnsignedByteType) {
      const w = Math.max(1, Math.round(this.lastWidth * this.scale));
      const h = Math.max(1, Math.round(this.lastHeight * this.scale));
      const sw = Math.max(1, Math.round(this.lastWidth * 0.5));
      const sh = Math.max(1, Math.round(this.lastHeight * 0.5));
      this.target.dispose();
      this.history[0].dispose();
      this.history[1].dispose();
      this.shadowTarget.dispose();
      this.shadowHistory[0].dispose();
      this.shadowHistory[1].dispose();
      this.upsampleTarget.dispose();
      this.target = this.createTarget(w, h, THREE.UnsignedByteType);
      this.history = [
        this.createTarget(w, h, THREE.UnsignedByteType),
        this.createTarget(w, h, THREE.UnsignedByteType),
      ];
      this.shadowTarget = this.createTarget(sw, sh, THREE.UnsignedByteType);
      this.shadowHistory = [
        this.createTarget(sw, sh, THREE.UnsignedByteType),
        this.createTarget(sw, sh, THREE.UnsignedByteType),
      ];
      this.upsampleTarget = this.createTarget(this.lastWidth, this.lastHeight, THREE.UnsignedByteType);
      this.hasHistory = false;
      this.shadowValid = false;
    }
  }

  /**
   * Returns the temporally stabilized half-res 3D volumetric `shadowLength` texture for `GodRaysPass`:
   *   R = shadowLengthKm / 65.0
   *   G = sunlitScatter (1 - exp(-sunlitOpticalDepth))
   *   B = hazeTransmittance (1 - exp(-totalOpticalDepth))
   *   A = cloudTransmittance (1 = open sky/terrain gap, 0 = opaque cloud core)
   */
  public getShadowLengthTexture(): THREE.Texture | null {
    if (!this.enabled || !this.noiseLoaded || !this.shadowValid) return null;
    return this.shadowHistory[this.histIdx].texture;
  }

  /** Adaptively update CloudSea target resolution and raymarch step scale (floor 0.62 prevents pixelation). */
  public setAdaptiveQuality(scale: number, stepScale = 1): void {
    const nextScale = Math.max(0.62, Math.min(0.95, scale));
    this.u.uStepScale.value = Math.max(0.55, Math.min(1, stepScale));
    this.scale = nextScale;
    const nextW = Math.max(1, Math.round(this.lastWidth * this.scale));
    const nextH = Math.max(1, Math.round(this.lastHeight * this.scale));
    this.resizeTargets(nextW, nextH);
  }

  /** Mark noise volume and targets ready for re-upload after a WebGL context restore. */
  public onContextRestored(): void {
    this.targetChecked = false;
    this.hasHistory = false;
    this.shadowValid = false;
    this.u.tNoise.value.needsUpdate = true;
  }

  public setSize(width: number, height: number): void {
    this.lastWidth = Math.max(1, width);
    this.lastHeight = Math.max(1, height);
    const w = Math.max(1, Math.round(this.lastWidth * this.scale));
    const h = Math.max(1, Math.round(this.lastHeight * this.scale));
    this.resizeTargets(w, h);
  }

  /** Per frame, before the draw (camera at the floating origin's place). */
  public setView(camera: THREE.PerspectiveCamera): void {
    this.u.uProjInv.value.copy(camera.projectionMatrixInverse);
    this.u.uNear.value = camera.near;
    this.u.uFar.value = camera.far;
    this.u.uCamRot.value.setFromMatrix4(camera.matrixWorld);

    camera.updateMatrixWorld();
    this.tmpRotView.copy(camera.matrixWorldInverse).setPosition(0, 0, 0);
    this.currViewProj.multiplyMatrices(camera.projectionMatrix, this.tmpRotView);
  }

  /** Whether the 64^3 worker cloud volume has replaced the initial placeholder texture. */
  public isNoiseReady(): boolean {
    return this.noiseLoaded;
  }

  /** The scene's depth this frame (the passes after this one read a buffer without it). */
  public lastDepth: THREE.Texture | null = null;

  /** Start generating the 64x64x64 RGBA Perlin-Worley + Curl volume asynchronously in a Web Worker. */
  public warm(): void {
    if (this.noiseLoaded || this.cancelNoise) return;
    this.cancelNoise = loadCloudNoiseTexture((tex) => {
      this.cancelNoise = null;
      this.u.tNoise.value.dispose();
      this.u.tNoise.value = tex;
      CLOUD_SHADOW_NOISE.value = tex;
      this.noiseLoaded = true;
    });
  }

  /** Sync exact cloud-to-ground shadow state for PhotorealEarth & EarthMaterial. */
  public syncGroundShadows(): void {
    if (!this.enabled || !this.noiseLoaded) {
      CLOUD_SHADOW_ON.value = 0;
      return;
    }
    const L = this.layer;
    const ov = SKY_OVERCAST.value;
    const effCover = Math.max(L.cover, ov * 0.92);
    const effStratus = Math.max(L.stratus, ov * 0.85);
    CLOUD_SHADOW_NOISE.value = this.u.tNoise.value;
    CLOUD_SHADOW_EAST.value.copy(this.u.uPatchEast.value);
    CLOUD_SHADOW_NORTH.value.copy(this.u.uPatchNorth.value);
    CLOUD_SHADOW_DRIFT.value.copy(L.drift);
    CLOUD_SHADOW_PARAMS.value.set(effCover, L.deck, Math.max(0.05, L.unitKm), L.evolveKm % 1024);
    CLOUD_SHADOW_ALT.value.set(L.baseKm, L.topKm, effStratus, this.u.uR0.value);
    CLOUD_SHADOW_ROT.value.copy(this.u.uEarthRot.value);
    CLOUD_SHADOW_ON.value = 1;
  }

  public render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    if (renderer.getContext?.()?.isContextLost?.()) return;
    this.ensureTargetCompatibility(renderer);
    if (!this.noiseLoaded) {
      CLOUD_SHADOW_ON.value = 0;
      this.shadowValid = false;
      this.warm();
      const prev = renderer.getRenderTarget();
      renderer.setRenderTarget(this.target);
      const clear = renderer.getClearColor(this.tmpClearColor);
      const clearA = renderer.getClearAlpha();
      renderer.setClearColor(0x000000, 1);
      renderer.clear(true, false, false);
      renderer.setClearColor(clear, clearA);
      this.compositeMat.uniforms.tDiffuse.value = readBuffer.texture;
      this.compositeMat.uniforms.tClouds.value = this.target.texture;
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this.composite.render(renderer);
      renderer.setRenderTarget(prev);
      this.hasHistory = false;
      return;
    }

    this.u.tDepth.value = readBuffer.depthTexture;
    this.lastDepth = readBuffer.depthTexture;
    const L = this.layer;
    const ov = SKY_OVERCAST.value;
    this.u.uBase.value = L.baseKm;
    this.u.uTop.value = L.topKm;
    this.u.uCover.value = Math.max(L.cover, ov * 0.92);
    this.u.uDeck.value = L.deck;
    this.u.uStratus.value = Math.max(L.stratus, ov * 0.85);
    this.u.uDensity.value = Math.max(L.density, ov * 0.9);
    this.u.uUnitKm.value = Math.max(0.05, L.unitKm);
    this.u.uReach.value = Math.max(10, L.reachKm);
    this.u.uDrift.value.copy(L.drift);
    this.u.uAge.value = L.evolveKm % 1024;
    this.u.uFrame.value = (this.u.uFrame.value + 1) % 1024;
    this.syncGroundShadows();

    // Reset temporal history cleanly if camera teleported (e.g. landmark hop > 2 km in one frame)
    if (this.hasHistory && this.u.uEarthC.value.distanceToSquared(this.lastEarthC) > 4.0) {
      this.hasHistory = false;
    }
    this.lastEarthC.copy(this.u.uEarthC.value);

    const prev = renderer.getRenderTarget();

    // Pass 1A: dual-layer Takram volumetric cloud raymarch with IGN + golden-ratio temporal dithering
    renderer.setRenderTarget(this.target);
    this.march.render(renderer);

    // Pass 1B: half-res 3D volumetric shadow-length raymarch (22 IGN-jittered perspective steps)
    this.shadowMarchMat.uniforms.tClouds.value = this.target.texture;
    renderer.setRenderTarget(this.shadowTarget);
    this.shadowMarch.render(renderer);

    // Shared temporal reprojection matrices for Playdead/Salvi clipAABB resolve
    const ru = this.reprojectMat.uniforms;
    ru.tDepth.value = readBuffer.depthTexture;
    ru.uCurrInvViewProj.value.copy(this.currViewProj).invert();
    ru.uPrevViewProj.value.copy(this.hasHistory ? this.prevViewProj : this.currViewProj);
    ru.uNear.value = this.u.uNear.value;
    ru.uFar.value = this.u.uFar.value;

    // Pass 2A: temporal reprojection + Playdead clipAABB variance clipping for clouds
    const readHist = this.history[this.histIdx];
    const writeHist = this.history[1 - this.histIdx];
    ru.tCurrent.value = this.target.texture;
    ru.tHistory.value = readHist.texture;
    ru.uTexelSize.value.set(1 / Math.max(1, this.target.width), 1 / Math.max(1, this.target.height));
    ru.uBlend.value = this.hasHistory ? 0.84 : 0.0;
    ru.uGamma.value = 1.35;
    renderer.setRenderTarget(writeHist);
    this.reproject.render(renderer);

    // Pass 2B: temporal reprojection + Playdead clipAABB variance clipping for 3D volumetric sun shafts
    const readShadowHist = this.shadowHistory[this.histIdx];
    const writeShadowHist = this.shadowHistory[1 - this.histIdx];
    ru.tCurrent.value = this.shadowTarget.texture;
    ru.tHistory.value = readShadowHist.texture;
    ru.uTexelSize.value.set(1 / Math.max(1, this.shadowTarget.width), 1 / Math.max(1, this.shadowTarget.height));
    ru.uBlend.value = this.hasHistory && this.shadowValid ? 0.86 : 0.0;
    ru.uGamma.value = 1.25;
    renderer.setRenderTarget(writeShadowHist);
    this.reproject.render(renderer);

    this.histIdx = 1 - this.histIdx;
    this.prevViewProj.copy(this.currViewProj);
    this.hasHistory = true;
    this.shadowValid = true;

    // Pass 3: full-res 9-tap depth-aware bilateral upsample of clouds + 3D volumetric crepuscular shafts
    const uu = this.upsampleMat.uniforms;
    uu.tClouds.value = writeHist.texture;
    uu.tShadowLength.value = writeShadowHist.texture;
    uu.tDepth.value = readBuffer.depthTexture;
    uu.uCloudTexel.value.set(1 / Math.max(1, writeHist.width), 1 / Math.max(1, writeHist.height));
    uu.uShadowTexel.value.set(1 / Math.max(1, writeShadowHist.width), 1 / Math.max(1, writeShadowHist.height));
    uu.uNear.value = this.u.uNear.value;
    uu.uFar.value = this.u.uFar.value;
    uu.uHasDepth.value = readBuffer.depthTexture ? 1 : 0;
    uu.uHasShadow.value = 1;

    renderer.setRenderTarget(this.upsampleTarget);
    this.upsample.render(renderer);

    // Pass 4: pure color composite onto writeBuffer (never binds tDepth while writing writeBuffer!)
    const cu = this.compositeMat.uniforms;
    cu.tDiffuse.value = readBuffer.texture;
    cu.tClouds.value = this.upsampleTarget.texture;

    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.composite.render(renderer);
    renderer.setRenderTarget(prev);
  }

  public dispose(): void {
    CLOUD_SHADOW_ON.value = 0;
    this.shadowValid = false;
    this.cancelNoise?.();
    this.cancelNoise = null;
    this.march.dispose();
    this.shadowMarch.dispose();
    this.shadowMarchMat.dispose();
    this.reproject.dispose();
    this.reprojectMat.dispose();
    this.upsample.dispose();
    this.upsampleMat.dispose();
    this.composite.dispose();
    this.compositeMat.dispose();
    (this.march.material as THREE.Material).dispose();
    this.target.dispose();
    this.history[0].dispose();
    this.history[1].dispose();
    this.shadowTarget.dispose();
    this.shadowHistory[0].dispose();
    this.shadowHistory[1].dispose();
    this.upsampleTarget.dispose();
    this.u.tNoise.value.dispose();
  }
}
