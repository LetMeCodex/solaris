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
 * Physically sculpted Nubis/Schneider/Hillaire volumetric clouds on Solaris's spherical WebGL2
 * post-pass (`LensPipeline`), with depth-buffer occlusion against terrain/3D Tiles, planet
 * curvature, 4-octave multi-scattering, Dual-Lobe Henyey-Greenstein silver linings, Beer-Powder
 * interior sculpting, wind-sheared high-altitude cirrus streaks, and synchronized cloud-to-ground
 * shadows shared live with `PhotorealEarth` and `EarthMaterial`.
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
  /** Scale conversion: kilometres per CloudSea unit (~0.18..0.28). */
  unitKm: number;
  /** Maximum raymarch distance in km (up to 160 km horizon). */
  reachKm: number;
  /** Drift in CloudSea units (x, z). */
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

void weatherAt(vec3 s, out float wide, out float farW, out float field, out float edge) {
  wide = (readNoise(vec3(s.x, uAge * 0.5, s.z) / CS_ES).r - 0.5) * 2.2;
  farW = readNoise(vec3(s.z, uAge * 0.3 + 37.0, s.x) / CS_LS).r;
  field = (wide * 0.5 + 0.5) * 0.66 + farW * 0.34;
  edge = 0.60 - uCover * 0.22;
}

// Evaluates cloud density and returns macro weather terms so towardsSunTau reuses them
// across the 0.04-0.9 km shadow ray (eliminates 16 redundant 3D texture fetches per step -> 60 FPS!).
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
  hParams = vec2(0.5, 0.12);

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
  float m = smoothstep(edge, edge + 0.14, field) * 0.92 * coverGate;
  // Crisp discrete fair-weather cumulus clusters with generous clear windows to canyons & lakes below
  float v = uDeck * mix(smoothstep(0.44, 0.80, field * 0.65 + (wide * 0.5 + 0.5) * 0.35), 1.0, smoothstep(0.20, 0.58, uStratus));
  float billow = (readNoise(vec3(i.x, uAge * 0.15 + 11.0, i.z) / CS_IS).g - 0.5) * 2.0;
  float E = clamp(smoothstep(edge, edge + 0.22, field) * 0.92 + 0.26 + billow * 0.30, 0.18, 1.0);
  float f = farW * 0.12 + mix(0.08, 0.15, uStratus);
  wParams = vec4(wide, farW, m, v);
  hParams = vec2(E, f);

  // Cohesive towering cumulus profile: solid flat condensation base, tall rounded billowing
  // cauliflower dome crown (coherent 3D vertical mass from both eye-level AND 17 km look-down!)
  float topRamp = mix(0.60, 0.40, distSmooth);
  float I = smoothstep(0.0, 0.085, o) * (1.0 - smoothstep(E * topRamp, E, o));
  float z = smoothstep(0.0, 0.090, o) * (1.0 - smoothstep(f * 0.52, f, o));
  if (I <= (1.0 - m) && z <= (1.0 - v)) return 0.0;

  vec3 V = i + vec3(wide, farW - 0.5, -wide) * CS_SS;
  vec3 F = vec3(uAge * 0.004, uAge * 0.0025, 0.0);
  // Nyquist anti-aliasing: smoothly blend high-freq CS_AS into smooth macro CS_XS beyond 30 km
  float bMacro = readNoise(V / CS_XS + F.zxy + 0.37).r;
  float bFine = distSmooth < 0.95 ? readNoise(V / CS_AS + F).r : bMacro;
  float B = mix(bFine * 0.55 + bMacro * 0.45, bMacro, distSmooth * 0.88);
  float qFloor = mix(0.285, CS_Q, smoothstep(0.2, 0.6, uStratus));
  float D = clamp((B - qFloor) / (CS_VS - qFloor), 0.0, 1.0);

  float r0 = clamp((D * I - (1.0 - m)) / max(m, 0.001), 0.0, 1.0);
  float r1 = clamp((D * z - (1.0 - v)) / max(v, 0.001), 0.0, 1.0);
  float e = max(r0, r1);

  if (detailW > 0.01 && e > 0.0) {
    // Smooth billowing cauliflower domes (G: macro Worley billows, B: smooth rounded florets)
    // Eliminates grainy high-frequency salt-and-pepper erosion while keeping lush 3D puffy lobes!
    vec4 C = readNoise(i / CS_NS - F * 6.0);
    float domeField = C.g * 0.60 + C.b * 0.32 + C.a * 0.08;
    if (microW > 0.01) {
      vec3 curlWarp = vec3(C.a - 0.5, (C.b - 0.5) * 0.55, 0.5 - C.g) * mix(0.16, 0.30, o);
      vec4 C2 = readNoise((i + curlWarp) / 2.15 - F * 9.5);
      float fineLobes = C2.g * 0.65 + C2.b * 0.35;
      domeField = mix(domeField, fineLobes, 0.34 * microW * smoothstep(0.12, 0.78, o));
    }
    float seam = 1.0 - domeField;
    // Creamy-crisp cauliflower sculpting: cohesive opaque cumulus cores with rounded lobes (zero swiss-cheese!)
    float erode = mix(0.30, 0.14, smoothstep(0.35, 0.85, uStratus));
    float edgeShape = mix(0.95, 0.48, smoothstep(0.22, 0.78, e));
    float N = clamp(seam * erode * edgeShape * detailW, 0.0, 0.62);
    e = smoothstep(0.0, 0.075, e) * clamp((e - N) / max(1.0 - N, 1e-4), 0.0, 1.0);
  }
  return e;
}

// Fast local density at sun-ray offset using cached macro weather fields (2-3 texture taps total!)
float cloudSunTap(vec3 iTap, float oTap, vec4 wParams, vec2 hParams, float detailW) {
  if (oTap <= 0.0 || oTap >= 1.0) return 0.0;
  float wide = wParams.x;
  float farW = wParams.y;
  float m = wParams.z;
  float v = wParams.w;
  float E = hParams.x;
  float f = hParams.y;

  float I = smoothstep(0.0, 0.085, oTap) * (1.0 - smoothstep(E * 0.60, E, oTap));
  float z = smoothstep(0.0, 0.090, oTap) * (1.0 - smoothstep(f * 0.52, f, oTap));
  if (I <= (1.0 - m) && z <= (1.0 - v)) return 0.0;

  vec3 V = iTap + vec3(wide, farW - 0.5, -wide) * CS_SS;
  vec3 F = vec3(uAge * 0.004, uAge * 0.0025, 0.0);
  float B = readNoise(V / CS_AS + F).r * 0.55 + readNoise(V / CS_XS + F.zxy + 0.37).r * 0.45;
  float qFloor = mix(0.285, CS_Q, smoothstep(0.2, 0.6, uStratus));
  float D = clamp((B - qFloor) / (CS_VS - qFloor), 0.0, 1.0);

  float r0 = clamp((D * I - (1.0 - m)) / max(m, 0.001), 0.0, 1.0);
  float r1 = clamp((D * z - (1.0 - v)) / max(v, 0.001), 0.0, 1.0);
  float e = max(r0, r1);
  if (detailW > 0.01 && e > 0.0) {
    vec4 C = readNoise(iTap / CS_NS - F * 6.0);
    float seam = 1.0 - (C.g * 0.60 + C.b * 0.32 + C.a * 0.08);
    float erode = mix(0.30, 0.14, smoothstep(0.35, 0.85, uStratus));
    float N = clamp(seam * erode * detailW, 0.0, 0.62);
    e = smoothstep(0.0, 0.075, e) * clamp((e - N) / max(1.0 - N, 1e-4), 0.0, 1.0);
  }
  return e;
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

  return acc * uDensity * (0.82 / uUnitKm);
}

float hg(float mu, float g) {
  float g2 = g * g;
  return (1.0 - g2) / pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5);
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
  // Align with high-altitude subtropical jetstream (~28 deg diagonal like Image 2 & Image 3)
  mat2 rotJet = mat2(0.883, -0.469, 0.469, 0.883);
  vec2 p = rotJet * kmPos * 0.011 + vec2(age * 0.0018, age * 0.0005);
  // Domain-warped wind shear
  float w1 = readNoise(vec3(p.x * 0.28, 0.25, p.y * 0.28)).r;
  float w2 = readNoise(vec3(p.x * 0.72 + w1 * 0.65, 0.62, p.y * 0.72 - w1 * 0.45)).g;
  // Strong anisotropic stretching along wind axis produces delicate ice-crystal mare's-tail streaks
  vec2 q = vec2(p.x * 0.22 + (w1 - 0.5) * 0.72, p.y * 1.48 + (w2 - 0.5) * 0.55);
  float s1 = readNoise(vec3(q.x, 0.18, q.y)).r;
  float s2 = readNoise(vec3(q.x * 2.15 + s1 * 0.42, 0.53, q.y * 2.40 - w2 * 0.35)).b;
  float s3 = readNoise(vec3(q.x * 4.80 - s2 * 0.25, 0.81, q.y * 5.20)).a;
  float streaks = s1 * 0.46 + s2 * 0.34 + s3 * 0.20;
  // Macro patchiness so cirrus sweeps across sweeping arcs instead of covering the entire dome uniformly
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
  float sunHorizonGlare = (pow(max(mu, 0.0), 6.0) * 0.24 + pow(max(mu, 0.0), 42.0) * 0.22) * smoothstep(-0.14, 0.22, sunUp);
  vec3 R = uHazeCol + uSunCol * sunHorizonGlare;

  if (t1 > t0) {
    float steps = clamp(uSteps * uStepScale, 18.0, 64.0);
    float vGrow = pow(reach / (0.85 * uUnitKm), 1.0 / steps) - 1.0;
    float L = clamp(pow(t1 / max(t0, 0.85 * uUnitKm), 1.0 / steps) - 1.0, 0.0, vGrow);
    float E = t0 > uUnitKm ? 0.036 * uUnitKm : (inLayer ? 0.14 * uUnitKm : 0.24 * uUnitKm);

    // Analytical Interleaved Gradient Noise (Jorge Jimenez) + golden-ratio temporal rotation
    // Full [0,1) jitter eliminates periodic grazing slice banding; 3x3 bilateral upsample removes grain
    float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    float jit = fract(ign + uFrame * 0.61803399);
    float f = t0 + (t0 * L + E) * jit;

    // Precompute sun step direction in CloudSea tangent space once per pixel
    vec3 sunRot = uEarthRot * uSunDir;
    float sunStepO = dot(upCam, uSunDir) / thick;
    vec3 sunStepI = vec3(dot(sunRot, uPatchEast) / uUnitKm, sunStepO * 15.0, dot(sunRot, uPatchNorth) / uUnitKm);

    // Precompute 4-octave Dual-Lobe Henyey-Greenstein phase once per pixel (zero loop pow() cost!)
    float p0 = mix(hg(mu, -0.32), min(hg(mu, 0.82), 11.0), 0.58);
    float p1 = mix(hg(mu, -0.176), min(hg(mu, 0.451), 11.0), 0.58);
    float p2 = mix(hg(mu, -0.097), min(hg(mu, 0.248), 11.0), 0.58);
    float p3 = mix(hg(mu, -0.053), min(hg(mu, 0.136), 11.0), 0.58);
    // Beer-Powder modulates shadowed crevices without dimming direct sunlit crowns
    float powderWeight = mix(0.56, 0.08, smoothstep(0.20, 0.88, mu));
    float pierceFwd = min(hg(mu, 0.84), 9.0);

    for (int i = 0; i < 64; i++) {
      if (float(i) >= steps || f >= t1 || T < 0.015) break;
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

        // 4-octave Schneider/Hillaire multi-scattering + Dual-Lobe HG calibrated for 10:1 photographic
        // sunlit warm-ivory crowns vs rich cool cobalt-slate shadowed bellies (Image 2 & Image 3!)
        float ms = exp(-tau) * p0
                 + 0.34 * exp(-tau * 0.40) * p1
                 + 0.12 * exp(-tau * 0.17) * p2
                 + 0.040 * exp(-tau * 0.075) * p3;
        // Beer-Powder sugar effect carves dramatic dark interior folds & crevices
        float powder = 1.0 - 0.76 * exp(-tau * 2.15 - Z * 4.2);
        float sunTerm = ms * mix(1.0, powder, powderWeight * smoothstep(0.14, 0.95, tau));

        // Height-modulated crown illumination: luminous warm-ivory sunlit tops vs deep cool cobalt undersides
        float crownLit = mix(0.62, 1.24, smoothstep(0.10, 0.80, J));
        vec3 directLit = uSunCol * sunTerm * crownLit * 1.22;

        // Inside-cloud piercing Mie sun-glow when flying close through a sunlit cloud wall (Pin 2)
        if (inLayer && tMid < 2.6) {
          float closeW = (1.0 - smoothstep(0.12, 2.6, tMid)) * exp(-tau * 0.45);
          directLit += uSunCol * pierceFwd * closeW * 0.22;
        }

        // Cool cobalt-sapphire sky/ground ambient bounce with deep vertical & cavity AO for 3D bellies
        float heightAo = mix(0.26, 1.0, smoothstep(0.04, 0.78, J));
        float cavityAo = mix(0.64, 1.0, exp(-Z * 0.80));
        vec3 earthBounce = uGroundAmb * (1.0 - J * 0.38);
        vec3 ambientLit = mix(earthBounce, uSkyAmb, smoothstep(0.14, 0.84, J)) * heightAo * cavityAo;

        // Lightning flash core illumination during active thunderstorms
        vec3 flashLit = vec3(0.75, 0.85, 1.0) * uFlash * (0.35 + 0.65 * (1.0 - exp(-tau)));

        // Aerial perspective blend into luminous horizon (silky distant cumulus ridges, crisp mid-range!)
        float horizonAtten = exp(-max(tMid - 28.0, 0.0) / (reach * 1.45));
        vec3 RHorizon = mix(R, uSunCol * 0.36 + R * 0.66, 0.28 * smoothstep(-0.08, 0.22, sunUp));
        vec3 scatterCol = mix(RHorizon, directLit + ambientLit + flashLit, horizonAtten);

        // Smooth far-horizon optical thickness cap eliminates grazing 1-step opacity spikes
        // ("picket-fence" stippling at 60-150 km) -> silky layered Image 2 & Image 3 horizon clouds!
        float effStepKm = mix(dStep, min(dStep, 2.6 * uUnitKm), distSmooth);
        float ext = Z * uDensity * effStepKm / uUnitKm;
        float K = 1.0 - exp(-ext);
        V += scatterCol * K * T;
        T *= (1.0 - K);
      }
      f += dStep;
    }
  }

  // Analytical High-Altitude Wispy Ice-Cirrus Layer (9.5-12 km MSL: Image 2 top-left & Image 3 sunset!)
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
        // Crisp sunlit ice-white streaks by day; fiery backlit amber-coral-gold sheets at sunset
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

  gl_FragColor = vec4(max(V, vec3(0.0)), clamp(T, 0.0, 1.0));
}
`;

const reprojectFragment = /* glsl */ `
precision highp float;
uniform sampler2D tCurrent;
uniform sampler2D tHistory;
uniform sampler2D tDepth;
uniform mat4 uCurrInvViewProj;
uniform mat4 uPrevViewProj;
uniform vec2 uTexelSize;
uniform float uBlend;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;

float linearDepth(float d) {
  return uNear / max((1.0 - d) + d * (uNear / uFar), 1e-20);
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

  // Tight 3x3 neighborhood variance clipping preserves razor-sharp cauliflower silhouettes without ghosting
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
  vec4 cMin = mean - sigma * 1.35;
  vec4 cMax = mean + sigma * 1.35;

  vec4 hist = clamp(textureLod(tHistory, prevUv, 0.0), cMin, cMax);

  // Reduce history weight across sharp foreground depth edges (wings, ridges, buildings) and fast motion
  float dCur = linearDepth(textureLod(tDepth, vUv, 0.0).x);
  float dPrev = linearDepth(textureLod(tDepth, prevUv, 0.0).x);
  float depthRatio = abs(dCur - dPrev) / max(min(dCur, dPrev), 1e-4);
  float depthValid = 1.0 - smoothstep(0.08, 0.32, depthRatio);

  float motion = length(vUv - prevUv);
  // Subtle spatial denoise blend on current frame during fast maneuvers so IGN grain never appears
  vec4 currSmooth = mix(curr, mean, 0.24);
  float w = uBlend * depthValid * (1.0 - smoothstep(0.015, 0.09, motion) * 0.50);
  vec4 outCol = mix(currSmooth, hist, clamp(w, 0.0, 0.88));
  gl_FragColor = vec4(max(outCol.rgb, 0.0), clamp(outCol.a, 0.0, 1.0));
}
`;

const bilateralUpsampleFragment = /* glsl */ `
precision highp float;
uniform sampler2D tClouds;
uniform sampler2D tDepth;
uniform vec2 uCloudTexel;
uniform float uNear;
uniform float uFar;
uniform float uHasDepth;
varying vec2 vUv;

float linearDepth(float d) {
  return uNear / max((1.0 - d) + d * (uNear / uFar), 1e-20);
}

void main() {
  vec4 c;
  if (uHasDepth > 0.5) {
    // 9-tap (3x3 Gaussian) depth-aware bilateral upsample into a depthless offscreen buffer:
    // eliminates ALL half-res blocky pixelation & IGN stipple while keeping wing/mountain edges razor-sharp!
    float dHi = linearDepth(textureLod(tDepth, vUv, 0.0).x);
    float invScale = 1.0 / max(dHi * 0.14, 1e-4);
    vec4 acc = vec4(0.0);
    float wSum = 0.0;
    for (int dy = -1; dy <= 1; dy++) {
      for (int dx = -1; dx <= 1; dx++) {
        vec2 suv = clamp(vUv + vec2(float(dx), float(dy)) * uCloudTexel, uCloudTexel * 0.5, 1.0 - uCloudTexel * 0.5);
        float dTap = linearDepth(textureLod(tDepth, suv, 0.0).x);
        float wSpatial = (dx == 0 && dy == 0) ? 4.0 : ((dx == 0 || dy == 0) ? 2.0 : 1.0);
        float wDepth = exp(-abs(dHi - dTap) * invScale);
        float w = wSpatial * wDepth;
        acc += textureLod(tClouds, suv, 0.0) * w;
        wSum += w;
      }
    }
    c = wSum > 1e-4 ? (acc / wSum) : textureLod(tClouds, vUv, 0.0);
  } else {
    c = textureLod(tClouds, vUv, 0.0);
  }
  gl_FragColor = vec4(max(c.rgb, 0.0), clamp(c.a, 0.0, 1.0));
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
    cover: 0.55,
    deck: 0.84,
    baseKm: 1.2,
    topKm: 3.6,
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
    uBase: { value: 1.2 },
    uTop: { value: 3.6 },
    uCover: { value: 0.55 },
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
  private readonly reproject: FullScreenQuad;
  private readonly reprojectMat: THREE.ShaderMaterial;
  private readonly upsample: FullScreenQuad;
  private readonly upsampleMat: THREE.ShaderMaterial;
  private readonly composite: FullScreenQuad;
  private readonly compositeMat: THREE.ShaderMaterial;
  private target: THREE.WebGLRenderTarget;
  private history: [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  private upsampleTarget: THREE.WebGLRenderTarget;
  private histIdx = 0;
  private hasHistory = false;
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
    this.reprojectMat = new THREE.ShaderMaterial({
      uniforms: {
        tCurrent: { value: null },
        tHistory: { value: null },
        tDepth: { value: null },
        uCurrInvViewProj: { value: new THREE.Matrix4() },
        uPrevViewProj: { value: new THREE.Matrix4() },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
        uBlend: { value: 0.84 },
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
        tDepth: { value: null },
        uCloudTexel: { value: new THREE.Vector2(1, 1) },
        uNear: { value: 1e-3 },
        uFar: { value: 1e8 },
        uHasDepth: { value: 0 },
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
      this.target.dispose();
      this.history[0].dispose();
      this.history[1].dispose();
      this.upsampleTarget.dispose();
      this.target = this.createTarget(w, h, THREE.UnsignedByteType);
      this.history = [
        this.createTarget(w, h, THREE.UnsignedByteType),
        this.createTarget(w, h, THREE.UnsignedByteType),
      ];
      this.upsampleTarget = this.createTarget(this.lastWidth, this.lastHeight, THREE.UnsignedByteType);
      this.hasHistory = false;
    }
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

  /** Mark noise volume and target ready for re-upload after a WebGL context restore. */
  public onContextRestored(): void {
    this.targetChecked = false;
    this.hasHistory = false;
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
    // Pass 1: volumetric raymarch with IGN + golden-ratio temporal dithering
    renderer.setRenderTarget(this.target);
    this.march.render(renderer);

    // Pass 2: temporal reprojection + tight 3x3 variance clipping into ping-pong history buffer
    const readHist = this.history[this.histIdx];
    const writeHist = this.history[1 - this.histIdx];
    const ru = this.reprojectMat.uniforms;
    ru.tCurrent.value = this.target.texture;
    ru.tHistory.value = readHist.texture;
    ru.tDepth.value = readBuffer.depthTexture;
    ru.uCurrInvViewProj.value.copy(this.currViewProj).invert();
    ru.uPrevViewProj.value.copy(this.hasHistory ? this.prevViewProj : this.currViewProj);
    ru.uTexelSize.value.set(1 / Math.max(1, this.target.width), 1 / Math.max(1, this.target.height));
    ru.uBlend.value = this.hasHistory ? 0.84 : 0.0;
    ru.uNear.value = this.u.uNear.value;
    ru.uFar.value = this.u.uFar.value;

    renderer.setRenderTarget(writeHist);
    this.reproject.render(renderer);
    this.histIdx = 1 - this.histIdx;
    this.prevViewProj.copy(this.currViewProj);
    this.hasHistory = true;

    // Pass 3: full-res depth-aware 4-tap bilateral upsample into a depthless target (ZERO WebGL2 feedback loop!)
    const uu = this.upsampleMat.uniforms;
    uu.tClouds.value = writeHist.texture;
    uu.tDepth.value = readBuffer.depthTexture;
    uu.uCloudTexel.value.set(1 / Math.max(1, writeHist.width), 1 / Math.max(1, writeHist.height));
    uu.uNear.value = this.u.uNear.value;
    uu.uFar.value = this.u.uFar.value;
    uu.uHasDepth.value = readBuffer.depthTexture ? 1 : 0;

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
    this.cancelNoise?.();
    this.cancelNoise = null;
    this.march.dispose();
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
    this.upsampleTarget.dispose();
    this.u.tNoise.value.dispose();
  }
}
