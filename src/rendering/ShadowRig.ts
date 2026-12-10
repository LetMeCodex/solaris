import * as THREE from 'three';

/**
 * 3-Cascade Texel-Snapped Cascaded Shadow Map (CSM) + 9-Tap Vogel-Disk PCSS Shadow Rig.
 *
 * Architecture inspired by StrandedKitty/three-csm, LearnOpenGL CSM/PCSS, and Google Filament:
 *  - Cascade 0 (0.2 – 24 m, 2048²): ultra-crisp aircraft self-shadowing (twin fins across wings/spine,
 *    canopy bow, intakes, landing gear, and Hangar turntable contact shadows at ~1.3 cm/texel).
 *  - Cascade 1 (24 – 160 m, 1024²): runway, tarmac, Hangar bay structure, and low-altitude ground shadow.
 *  - Cascade 2 (160 – 1200 m, 1024²): wide terrain and ridge shadow coverage.
 *  - World-space texel snapping along each cascade's orthonormal light-space grid eliminates shadow-edge
 *    swimming during rapid aircraft rolls, pitches, and camera orbits.
 *  - Normal-offset bias + slope-scaled depth bias eliminate self-shadow acne and peter-panning.
 *  - 9-tap Interleaved-Gradient-Noise-rotated Vogel-disk PCSS hardens shadows near contact points and
 *    softens smoothly with blocker-to-receiver distance, with smooth cross-cascade blending.
 */

export interface ShadowCascadeSpec {
  /** Near distance from camera (m). */
  near: number;
  /** Far distance from camera (m). */
  far: number;
  /** Square shadow map resolution (px). */
  mapSize: number;
  /** Maximum orthographic half-extent (m) to bound texel density. */
  maxHalfExtent: number;
  /** Depth bias in shadow NDC [0..1]. */
  bias: number;
  /** World-space normal-offset bias multiplier (in shadow texels). */
  normalBiasTexels: number;
  /** Base Vogel-disk PCSS filter radius (in shadow texels). */
  pcssRadiusTexels: number;
  /** Pullback distance behind focus center along +sunDirWorld (m). */
  pullBackM: number;
}

export interface ShadowRigOptions {
  /** Preset tuning profile (`'flight'` default, or `'hangar'` for studio bay scale). */
  mode?: 'flight' | 'hangar';
  /** Directional sunlight color (applied to primary Cascade 0 light). */
  color?: THREE.ColorRepresentation;
  /** Directional sunlight intensity (applied to primary Cascade 0 light). */
  intensity?: number;
  /** Shadow darkness strength [0..1] (1 = full occlusion, lower lifts shadow floor). */
  shadowIntensity?: number;
  /** Fraction of each cascade split used for smooth cross-cascade blending [0.02..0.35]. */
  blendFraction?: number;
  /** Optional custom cascade specs (must have length 3). */
  cascades?: [ShadowCascadeSpec, ShadowCascadeSpec, ShadowCascadeSpec];
  /** Optional shadow map resolution scale multiplier (e.g. 0.5 on medium tier). */
  resolutionScale?: number;
}

export interface ShadowCascadeState {
  readonly index: 0 | 1 | 2;
  readonly spec: ShadowCascadeSpec;
  readonly light: THREE.DirectionalLight;
  readonly snappedCenter: THREE.Vector3;
  halfExtent: number;
  texelWorldSize: number;
}

export interface ShadowRigUniforms {
  uShadowRigEnabled: { value: number };
  uShadowIntensity: { value: number };
  uShadowCascadeBlend: { value: number };
  uShadowSplits: { value: THREE.Vector4 };
  uShadowSunDir: { value: THREE.Vector3 };
  uShadowMap0: { value: THREE.Texture };
  uShadowMap1: { value: THREE.Texture };
  uShadowMap2: { value: THREE.Texture };
  uShadowMatrix0: { value: THREE.Matrix4 };
  uShadowMatrix1: { value: THREE.Matrix4 };
  uShadowMatrix2: { value: THREE.Matrix4 };
  /** Per-cascade params: (mapSize, texelWorldSize, depthBias, normalBiasWorld). */
  uShadowParams0: { value: THREE.Vector4 };
  uShadowParams1: { value: THREE.Vector4 };
  uShadowParams2: { value: THREE.Vector4 };
  /** Per-cascade PCSS filter radii in texels: (c0, c1, c2, penumbraScale). */
  uShadowPcssRadii: { value: THREE.Vector4 };
}

export const DEFAULT_FLIGHT_CASCADES: readonly [ShadowCascadeSpec, ShadowCascadeSpec, ShadowCascadeSpec] = [
  {
    near: 0.2,
    far: 24,
    mapSize: 2048,
    maxHalfExtent: 12.2,
    bias: -0.00020,
    normalBiasTexels: 1.25,
    pcssRadiusTexels: 1.75,
    pullBackM: 48,
  },
  {
    near: 24,
    far: 160,
    mapSize: 1024,
    maxHalfExtent: 76,
    bias: -0.00042,
    normalBiasTexels: 1.65,
    pcssRadiusTexels: 1.9,
    pullBackM: 180,
  },
  {
    near: 160,
    far: 1200,
    mapSize: 1024,
    maxHalfExtent: 560,
    bias: -0.00080,
    normalBiasTexels: 2.0,
    pcssRadiusTexels: 1.7,
    pullBackM: 900,
  },
];

export const DEFAULT_HANGAR_CASCADES: readonly [ShadowCascadeSpec, ShadowCascadeSpec, ShadowCascadeSpec] = [
  {
    near: 0.2,
    far: 24,
    mapSize: 2048,
    maxHalfExtent: 13.5,
    bias: -0.00024,
    normalBiasTexels: 1.55,
    pcssRadiusTexels: 2.8,
    pullBackM: 34,
  },
  {
    near: 24,
    far: 160,
    mapSize: 1024,
    maxHalfExtent: 34,
    bias: -0.00042,
    normalBiasTexels: 1.75,
    pcssRadiusTexels: 2.4,
    pullBackM: 64,
  },
  {
    near: 160,
    far: 1200,
    mapSize: 1024,
    maxHalfExtent: 120,
    bias: -0.00075,
    normalBiasTexels: 2.0,
    pcssRadiusTexels: 2.0,
    pullBackM: 180,
  },
];

/**
 * Reusable GLSL chunk implementing 9-tap Interleaved-Gradient-Noise-rotated Vogel-disk PCF/PCSS
 * contact-hardening shadow filtering with world-space normal-offset bias and 3-cascade smooth blending.
 *
 * Works both inside patched Three.js PBR materials AND standalone custom `ShaderMaterial`s
 * (such as HangarStudio's wet-concrete reflective turntable).
 */
export const VOGEL_PCSS_SHADOW_GLSL = /* glsl */ `
#ifndef SOLARIS_VOGEL_PCSS_INCLUDED
#define SOLARIS_VOGEL_PCSS_INCLUDED

uniform float uShadowRigEnabled;
uniform float uShadowIntensity;
uniform float uShadowCascadeBlend;
uniform vec4 uShadowSplits;
uniform vec3 uShadowSunDir;
#if defined( SOLARIS_USE_THREE_SHADOWMAPS ) && defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS >= 3
  #define SOLARIS_SM0 directionalShadowMap[ 0 ]
  #define SOLARIS_SM1 directionalShadowMap[ 1 ]
  #define SOLARIS_SM2 directionalShadowMap[ 2 ]
#else
  uniform sampler2D uShadowMap0;
  uniform sampler2D uShadowMap1;
  uniform sampler2D uShadowMap2;
  #define SOLARIS_SM0 uShadowMap0
  #define SOLARIS_SM1 uShadowMap1
  #define SOLARIS_SM2 uShadowMap2
#endif
uniform mat4 uShadowMatrix0;
uniform mat4 uShadowMatrix1;
uniform mat4 uShadowMatrix2;
uniform vec4 uShadowParams0;
uniform vec4 uShadowParams1;
uniform vec4 uShadowParams2;
uniform vec4 uShadowPcssRadii;

float solarisUnpackDepthRGBA(const in vec4 v) {
  const vec4 bitShift = vec4(1.0 / (256.0 * 256.0 * 256.0), 1.0 / (256.0 * 256.0), 1.0 / 256.0, 1.0);
  return dot(v, bitShift);
}

float solarisIGN(vec2 fragCoord) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(fragCoord, magic.xy)));
}

vec2 solarisVogelDisk(int idx, int sampleCount, float phi) {
  float r = sqrt((float(idx) + 0.5) / float(sampleCount));
  float theta = float(idx) * 2.399963229728653 + phi;
  return vec2(cos(theta), sin(theta)) * r;
}

float solarisTapDepth(sampler2D sm, vec2 uv) {
  return solarisUnpackDepthRGBA(texture2D(sm, clamp(uv, vec2(0.001), vec2(0.999))));
}

/**
 * Unrolled, branch-safe 9-tap Vogel-disk PCSS contact-hardening shadow sample for Cascade 0
 * (0.2–24 m aircraft & Hangar). Precomputed Vogel spiral rotated per-pixel via IGN mat2 for
 * instant D3D11/GLSL compilation and zero banding at 60 FPS.
 */
float solarisSampleCascade0VogelPCSS(
  sampler2D shadowMap,
  mat4 shadowMatrix,
  vec4 params,
  float baseRadiusTexels,
  float penumbraScale,
  vec3 worldPos,
  vec3 worldNormal,
  vec3 sunDir
) {
  float mapSize = max(params.x, 1.0);
  float depthBias = params.z;
  float normalBiasWorld = params.w;

  float ndl = clamp(dot(worldNormal, sunDir), 0.0, 1.0);
  float slopeScale = clamp(1.0 - ndl, 0.0, 1.0);
  vec3 biasedPos = worldPos + worldNormal * (normalBiasWorld * (0.45 + 1.15 * slopeScale));

  vec4 sc = shadowMatrix * vec4(biasedPos, 1.0);
  vec3 proj = sc.xyz / max(sc.w, 0.0001);
  float inBounds =
    step(0.001, proj.x) * step(proj.x, 0.999) *
    step(0.001, proj.y) * step(proj.y, 0.999) *
    step(0.0, proj.z) * step(proj.z, 1.0) * step(0.0001, sc.w);

  float receiverDepth = proj.z + depthBias * (1.0 + 1.4 * slopeScale);
  vec2 texelSize = vec2(1.0 / mapSize);
  float rotAngle = solarisIGN(gl_FragCoord.xy) * 6.28318530718;
  float ca = cos(rotAngle);
  float sa = sin(rotAngle);
  mat2 rotM = mat2(ca, -sa, sa, ca);

  // 4-tap unrolled blocker search for physical PCSS contact-hardening penumbra
  vec2 sr = texelSize * (baseRadiusTexels * 1.40);
  float dB0 = solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.3536,  0.0000)) * sr);
  float dB1 = solarisTapDepth(shadowMap, proj.xy + (rotM * vec2(-0.4515,  0.4136)) * sr);
  float dB2 = solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.0692, -0.7875)) * sr);
  float dB3 = solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.5688,  0.7425)) * sr);

  float o0 = step(dB0, receiverDepth);
  float o1 = step(dB1, receiverDepth);
  float o2 = step(dB2, receiverDepth);
  float o3 = step(dB3, receiverDepth);
  float bCount = o0 + o1 + o2 + o3;
  float avgBlocker = (dB0 * o0 + dB1 * o1 + dB2 * o2 + dB3 * o3) / max(bCount, 1.0);
  float blockerDist = max(receiverDepth - avgBlocker, 0.0) * step(0.5, bCount);
  float penumbraFactor = clamp(0.36 + blockerDist * penumbraScale, 0.36, 2.20);
  vec2 fr = texelSize * (baseRadiusTexels * penumbraFactor);

  // 9-tap unrolled IGN-rotated Vogel-disk PCF integration
  float lit = 0.0;
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.2357,  0.0000)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2(-0.3010,  0.2758)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.0461, -0.5250)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.3792,  0.4950)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2(-0.6962, -0.1232)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.6600, -0.4193)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2(-0.2233,  0.8200)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2(-0.4227, -0.8091)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.8797,  0.4131)) * fr));

  return mix(1.0, lit / 9.0, inBounds);
}

/**
 * Unrolled 5-tap IGN-rotated Vogel-disk PCF for mid/far cascades (Cascades 1 & 2).
 */
float solarisSampleCascadeVogelPCF5(
  sampler2D shadowMap,
  mat4 shadowMatrix,
  vec4 params,
  float baseRadiusTexels,
  vec3 worldPos,
  vec3 worldNormal,
  vec3 sunDir
) {
  float mapSize = max(params.x, 1.0);
  float depthBias = params.z;
  float normalBiasWorld = params.w;
  float slopeScale = clamp(1.0 - clamp(dot(worldNormal, sunDir), 0.0, 1.0), 0.0, 1.0);
  vec3 biasedPos = worldPos + worldNormal * (normalBiasWorld * (0.45 + 1.15 * slopeScale));

  vec4 sc = shadowMatrix * vec4(biasedPos, 1.0);
  vec3 proj = sc.xyz / max(sc.w, 0.0001);
  float inBounds =
    step(0.001, proj.x) * step(proj.x, 0.999) *
    step(0.001, proj.y) * step(proj.y, 0.999) *
    step(0.0, proj.z) * step(proj.z, 1.0) * step(0.0001, sc.w);

  float receiverDepth = proj.z + depthBias * (1.0 + 1.4 * slopeScale);
  vec2 fr = vec2(1.0 / mapSize) * baseRadiusTexels;
  float rotAngle = solarisIGN(gl_FragCoord.xy) * 6.28318530718;
  float ca = cos(rotAngle);
  float sa = sin(rotAngle);
  mat2 rotM = mat2(ca, -sa, sa, ca);

  float lit = 0.0;
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.3162,  0.0000)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2(-0.4038,  0.3700)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.0619, -0.7044)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2( 0.5088,  0.6641)) * fr));
  lit += step(receiverDepth, solarisTapDepth(shadowMap, proj.xy + (rotM * vec2(-0.9341, -0.1653)) * fr));

  return mix(1.0, lit * 0.2, inBounds);
}

/**
 * Evaluate 3-cascade texel-snapped CSM visibility with smooth cross-cascade blending.
 * Returns visibility in [1.0 - uShadowIntensity, 1.0].
 */
float solarisSampleCSM(vec3 worldPos, vec3 worldNormal, float viewDepth) {
  if (uShadowRigEnabled < 0.5) return 1.0;
  vec3 sunDir = normalize(uShadowSunDir);
  float s0 = uShadowSplits.x;
  float s1 = uShadowSplits.y;
  float s2 = uShadowSplits.z;
  float blendFrac = clamp(uShadowCascadeBlend, 0.02, 0.35);

  float vis = 1.0;
  float c0BlendStart = s0 * (1.0 - blendFrac);
  float c1BlendStart = s1 - (s1 - s0) * blendFrac;

  if (viewDepth < s0) {
    vis = solarisSampleCascade0VogelPCSS(
      SOLARIS_SM0, uShadowMatrix0, uShadowParams0, uShadowPcssRadii.x, uShadowPcssRadii.w, worldPos, worldNormal, sunDir
    );
    if (viewDepth > c0BlendStart) {
      float v1 = solarisSampleCascadeVogelPCF5(
        SOLARIS_SM1, uShadowMatrix1, uShadowParams1, uShadowPcssRadii.y, worldPos, worldNormal, sunDir
      );
      vis = mix(vis, v1, smoothstep(c0BlendStart, s0, viewDepth));
    }
  } else if (viewDepth < s1) {
    vis = solarisSampleCascadeVogelPCF5(
      SOLARIS_SM1, uShadowMatrix1, uShadowParams1, uShadowPcssRadii.y, worldPos, worldNormal, sunDir
    );
    if (viewDepth > c1BlendStart) {
      float v2 = solarisSampleCascadeVogelPCF5(
        SOLARIS_SM2, uShadowMatrix2, uShadowParams2, uShadowPcssRadii.z, worldPos, worldNormal, sunDir
      );
      vis = mix(vis, v2, smoothstep(c1BlendStart, s1, viewDepth));
    }
  } else if (viewDepth < s2) {
    float v2 = solarisSampleCascadeVogelPCF5(
      SOLARIS_SM2, uShadowMatrix2, uShadowParams2, uShadowPcssRadii.z, worldPos, worldNormal, sunDir
    );
    vis = mix(v2, 1.0, smoothstep(s2 * 0.85, s2, viewDepth));
  }

  return mix(1.0, vis, clamp(uShadowIntensity, 0.0, 1.0));
}
#endif
`;

/**
 * Construct a stable orthonormal light-space basis `(right, up, forward)` where `forward` points
 * toward the light (`normalize(sunDir)`). Handles zenith alignment smoothly without NaNs.
 */
export function computeLightBasis(
  sunDir: THREE.Vector3,
  outRight: THREE.Vector3,
  outUp: THREE.Vector3,
  outForward: THREE.Vector3,
): void {
  const lenSq = sunDir.lengthSq();
  if (lenSq < 1e-10) {
    outForward.set(0, 1, 0);
  } else {
    outForward.copy(sunDir).multiplyScalar(1 / Math.sqrt(lenSq));
  }
  // Pick a reference up vector that is never collinear with outForward
  if (Math.abs(outForward.y) > 0.985) {
    outUp.set(0, 0, 1);
  } else {
    outUp.set(0, 1, 0);
  }
  outRight.crossVectors(outUp, outForward).normalize();
  outUp.crossVectors(outForward, outRight).normalize();
}

/**
 * Quantize a world-space cascade center onto the exact shadow-map texel grid in light space.
 * Eliminates shadow-edge swimming/shimmering during camera orbits and aircraft rolls.
 */
export function snapCenterToTexelGrid(
  center: THREE.Vector3,
  right: THREE.Vector3,
  up: THREE.Vector3,
  forward: THREE.Vector3,
  halfExtent: number,
  mapSize: number,
  out: THREE.Vector3,
): number {
  const texelWorldSize = (2 * Math.max(halfExtent, 0.1)) / Math.max(mapSize, 1);
  const lx = center.dot(right);
  const ly = center.dot(up);
  const lz = center.dot(forward);

  const snappedLx = Math.round(lx / texelWorldSize) * texelWorldSize;
  const snappedLy = Math.round(ly / texelWorldSize) * texelWorldSize;

  out
    .set(0, 0, 0)
    .addScaledVector(right, snappedLx)
    .addScaledVector(up, snappedLy)
    .addScaledVector(forward, lz);

  return texelWorldSize;
}

/** Quantize radius upward to 1/16 m increments so rotation-invariant ortho extents never breathe. */
function quantizeExtent(r: number, maxHalfExtent: number): number {
  const clamped = Math.min(Math.max(r, 1.5), maxHalfExtent);
  return Math.ceil(clamped * 16) / 16;
}

function createFallbackDepthTexture(): THREE.DataTexture {
  // Depth = 1.0 (fully lit) packed in Three.js RGBA depth packing (255, 255, 255, 255)
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

export class ShadowRig {
  private readonly cascades: [ShadowCascadeState, ShadowCascadeState, ShadowCascadeState];
  private readonly fallbackDepthTex: THREE.DataTexture;
  private readonly uniforms: ShadowRigUniforms;
  private readonly blendFraction: number;
  private readonly mode: 'flight' | 'hangar';

  private attachedScene: THREE.Scene | null = null;
  private enabled = true;
  private primaryIntensity: number;
  private disposed = false;

  // Pre-allocated scratch math objects (zero per-frame GC allocations)
  private readonly basisRight = new THREE.Vector3();
  private readonly basisUp = new THREE.Vector3();
  private readonly basisForward = new THREE.Vector3();
  private readonly camPos = new THREE.Vector3();
  private readonly camFwd = new THREE.Vector3();
  private readonly camRight = new THREE.Vector3();
  private readonly camUp = new THREE.Vector3();
  private readonly sliceCenter = new THREE.Vector3();
  private readonly frustumCorner = new THREE.Vector3();
  private readonly tmpVec = new THREE.Vector3();
  private readonly fallbackSunDir = new THREE.Vector3(-0.35, 0.85, -0.38).normalize();

  constructor(options: ShadowRigOptions = {}) {
    this.mode = options.mode ?? 'flight';
    const baseSpecs =
      options.cascades ?? (this.mode === 'hangar' ? DEFAULT_HANGAR_CASCADES : DEFAULT_FLIGHT_CASCADES);
    const resScale = THREE.MathUtils.clamp(options.resolutionScale ?? 1, 0.25, 2);
    this.blendFraction = THREE.MathUtils.clamp(options.blendFraction ?? 0.14, 0.02, 0.35);
    this.primaryIntensity = options.intensity ?? (this.mode === 'hangar' ? 0.92 : 3.2);

    this.fallbackDepthTex = createFallbackDepthTexture();

    const makeCascade = (idx: 0 | 1 | 2, rawSpec: ShadowCascadeSpec): ShadowCascadeState => {
      const scaledMap = Math.max(256, Math.round(rawSpec.mapSize * resScale));
      const spec: ShadowCascadeSpec = { ...rawSpec, mapSize: scaledMap };
      // Only Cascade 0 illuminates the scene; Cascades 1 & 2 are shadow-only casters (intensity = 0)
      const light = new THREE.DirectionalLight(
        idx === 0 ? (options.color ?? 0xfff6e8) : 0xffffff,
        idx === 0 ? this.primaryIntensity : 0,
      );
      light.name = `solaris_csm_cascade_${idx}`;
      light.castShadow = true;
      light.shadow.mapSize.set(spec.mapSize, spec.mapSize);
      light.shadow.bias = spec.bias;
      light.shadow.normalBias = (2 * spec.maxHalfExtent / spec.mapSize) * spec.normalBiasTexels;
      light.shadow.radius = spec.pcssRadiusTexels;
      light.shadow.autoUpdate = true;

      const sc = light.shadow.camera;
      sc.left = -spec.maxHalfExtent;
      sc.right = spec.maxHalfExtent;
      sc.top = spec.maxHalfExtent;
      sc.bottom = -spec.maxHalfExtent;
      sc.near = 0.5;
      sc.far = spec.pullBackM + spec.maxHalfExtent * 2.5;
      sc.updateProjectionMatrix();

      return {
        index: idx,
        spec,
        light,
        snappedCenter: new THREE.Vector3(),
        halfExtent: spec.maxHalfExtent,
        texelWorldSize: (2 * spec.maxHalfExtent) / spec.mapSize,
      };
    };

    this.cascades = [
      makeCascade(0, baseSpecs[0]),
      makeCascade(1, baseSpecs[1]),
      makeCascade(2, baseSpecs[2]),
    ];

    const penumbraScale = this.mode === 'hangar' ? 58.0 : 44.0;
    this.uniforms = {
      uShadowRigEnabled: { value: 1 },
      uShadowIntensity: { value: THREE.MathUtils.clamp(options.shadowIntensity ?? (this.mode === 'hangar' ? 0.80 : 0.94), 0, 1) },
      uShadowCascadeBlend: { value: this.blendFraction },
      uShadowSplits: {
        value: new THREE.Vector4(
          this.cascades[0].spec.far,
          this.cascades[1].spec.far,
          this.cascades[2].spec.far,
          this.cascades[0].spec.near,
        ),
      },
      uShadowSunDir: { value: this.fallbackSunDir.clone() },
      uShadowMap0: { value: this.fallbackDepthTex },
      uShadowMap1: { value: this.fallbackDepthTex },
      uShadowMap2: { value: this.fallbackDepthTex },
      uShadowMatrix0: { value: new THREE.Matrix4() },
      uShadowMatrix1: { value: new THREE.Matrix4() },
      uShadowMatrix2: { value: new THREE.Matrix4() },
      uShadowParams0: { value: new THREE.Vector4(this.cascades[0].spec.mapSize, this.cascades[0].texelWorldSize, this.cascades[0].spec.bias, this.cascades[0].texelWorldSize * this.cascades[0].spec.normalBiasTexels) },
      uShadowParams1: { value: new THREE.Vector4(this.cascades[1].spec.mapSize, this.cascades[1].texelWorldSize, this.cascades[1].spec.bias, this.cascades[1].texelWorldSize * this.cascades[1].spec.normalBiasTexels) },
      uShadowParams2: { value: new THREE.Vector4(this.cascades[2].spec.mapSize, this.cascades[2].texelWorldSize, this.cascades[2].spec.bias, this.cascades[2].texelWorldSize * this.cascades[2].spec.normalBiasTexels) },
      uShadowPcssRadii: {
        value: new THREE.Vector4(
          this.cascades[0].spec.pcssRadiusTexels,
          this.cascades[1].spec.pcssRadiusTexels,
          this.cascades[2].spec.pcssRadiusTexels,
          penumbraScale,
        ),
      },
    };
  }

  /** Attach all 3 cascade directional lights and targets to `scene`. */
  public attach(scene: THREE.Scene): void {
    if (this.disposed) return;
    if (this.attachedScene === scene) return;
    if (this.attachedScene) {
      for (const c of this.cascades) {
        this.attachedScene.remove(c.light);
        this.attachedScene.remove(c.light.target);
      }
    }
    this.attachedScene = scene;
    for (const c of this.cascades) {
      scene.add(c.light);
      scene.add(c.light.target);
    }
  }

  /**
   * Update all 3 cascade frustums, world-space texel-snapped light transforms, and shader uniforms.
   * Zero per-frame heap allocations.
   */
  public update(camera: THREE.Camera, sunDirWorld: THREE.Vector3, focusWorld: THREE.Vector3): void {
    if (this.disposed) return;

    const sunDir = sunDirWorld.lengthSq() > 1e-10 ? sunDirWorld : this.fallbackSunDir;
    computeLightBasis(sunDir, this.basisRight, this.basisUp, this.basisForward);
    this.uniforms.uShadowSunDir.value.copy(this.basisForward);

    // Extract camera frame for frustum-aware Cascade 1 & 2 centering
    camera.updateMatrixWorld();
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    this.camRight.setFromMatrixColumn(camera.matrixWorld, 0).normalize();
    this.camUp.setFromMatrixColumn(camera.matrixWorld, 1).normalize();
    this.camFwd.setFromMatrixColumn(camera.matrixWorld, 2).negate().normalize();

    const persp = (camera as THREE.PerspectiveCamera).isPerspectiveCamera
      ? (camera as THREE.PerspectiveCamera)
      : null;
    const tanHalfFov = persp ? Math.tan(THREE.MathUtils.degToRad(persp.fov * 0.5)) : 0.42;
    const aspect = persp ? Math.max(persp.aspect, 0.5) : 16 / 9;

    const mapUniforms = [this.uniforms.uShadowMap0, this.uniforms.uShadowMap1, this.uniforms.uShadowMap2] as const;
    const matUniforms = [this.uniforms.uShadowMatrix0, this.uniforms.uShadowMatrix1, this.uniforms.uShadowMatrix2] as const;
    const paramUniforms = [this.uniforms.uShadowParams0, this.uniforms.uShadowParams1, this.uniforms.uShadowParams2] as const;

    for (let i = 0; i < 3; i++) {
      const c = this.cascades[i];
      const spec = c.spec;

      if (i === 0) {
        // Cascade 0 tightly locks onto the focus (aircraft) for razor-sharp ~1.3 cm/texel self-shadowing
        this.sliceCenter.copy(focusWorld);
        c.halfExtent = quantizeExtent(spec.maxHalfExtent, spec.maxHalfExtent);
      } else {
        // Cascades 1 & 2 center on the view frustum slice [near, far] biased toward focusWorld
        const zNear = spec.near;
        const zFar = spec.far;
        const zMid = 0.5 * (zNear + zFar);
        if (this.mode === 'hangar') {
          this.sliceCenter.copy(focusWorld);
          c.halfExtent = quantizeExtent(spec.maxHalfExtent, spec.maxHalfExtent);
        } else {
          // Compute rotation-invariant bounding sphere radius of frustum slice [zNear, zFar]
          const hFar = tanHalfFov * zFar;
          const wFar = hFar * aspect;
          const halfLen = 0.5 * (zFar - zNear);
          const diagRadius = Math.hypot(halfLen, wFar, hFar);
          c.halfExtent = quantizeExtent(diagRadius, spec.maxHalfExtent);
          // Blend center smoothly between focusWorld and camera frustum slice midpoint
          this.sliceCenter.copy(this.camPos).addScaledVector(this.camFwd, Math.min(zMid, spec.maxHalfExtent));
          const focusPull = i === 1 ? 0.35 : 0.15;
          this.sliceCenter.lerp(focusWorld, focusPull);
        }
      }

      // World-space texel grid snapping (prevents shadow swimming on turns/rolls)
      const texelSize = snapCenterToTexelGrid(
        this.sliceCenter,
        this.basisRight,
        this.basisUp,
        this.basisForward,
        c.halfExtent,
        spec.mapSize,
        c.snappedCenter,
      );
      c.texelWorldSize = texelSize;

      // Position directional light and align its shadow camera up-axis to basisUp for 1:1 grid lock
      c.light.target.position.copy(c.snappedCenter);
      c.light.position.copy(c.snappedCenter).addScaledVector(this.basisForward, spec.pullBackM);
      c.light.updateMatrixWorld();
      c.light.target.updateMatrixWorld();

      const sc = c.light.shadow.camera;
      sc.up.copy(this.basisUp);
      const extentChanged =
        Math.abs(sc.right - c.halfExtent) > 1e-4 ||
        Math.abs(sc.far - (spec.pullBackM + c.halfExtent * 2.5)) > 1e-3;
      if (extentChanged) {
        sc.left = -c.halfExtent;
        sc.right = c.halfExtent;
        sc.top = c.halfExtent;
        sc.bottom = -c.halfExtent;
        sc.near = 0.5;
        sc.far = spec.pullBackM + c.halfExtent * 2.5;
        sc.updateProjectionMatrix();
      }
      sc.position.copy(c.light.position);
      sc.lookAt(c.snappedCenter);
      sc.updateMatrixWorld();

      // Update light shadow normalBias & bias for built-in Three.js fallback path
      c.light.shadow.bias = spec.bias;
      c.light.shadow.normalBias = texelSize * spec.normalBiasTexels;

      // Refresh shadow matrix directly (equivalent to Three.js WebGLShadowMap bias * proj * viewInv)
      c.light.shadow.updateMatrices(c.light);

      // Sync shared CSM uniforms (always bind fallback depth texture on frame 0 before map exists)
      const mapTex = c.light.shadow.map?.texture ?? this.fallbackDepthTex;
      mapUniforms[i].value = mapTex;
      matUniforms[i].value.copy(c.light.shadow.matrix);
      paramUniforms[i].value.set(
        spec.mapSize,
        texelSize,
        spec.bias,
        texelSize * spec.normalBiasTexels,
      );
    }

    // Keep scratch vector referenced cleanly (for potential future frustum corner projections)
    void this.frustumCorner;
    void this.tmpVec;
  }

  /** Enable or disable shadow casting and CSM sampling cleanly. */
  public setEnabled(on: boolean): void {
    this.enabled = on;
    this.uniforms.uShadowRigEnabled.value = on ? 1 : 0;
    for (const c of this.cascades) {
      c.light.castShadow = on;
    }
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  /** Update primary directional sunlight color & intensity without affecting shadow-only cascades 1 & 2. */
  public setLightStyle(color: THREE.ColorRepresentation, intensity: number): void {
    this.primaryIntensity = intensity;
    const primary = this.cascades[0].light;
    primary.color.set(color);
    primary.intensity = intensity;
  }

  /** Set CSM shadow darkness [0..1]. */
  public setShadowIntensity(intensity: number): void {
    this.uniforms.uShadowIntensity.value = THREE.MathUtils.clamp(intensity, 0, 1);
  }

  /** Return the primary Cascade 0 directional light (useful for syncing legacy callers). */
  public getPrimaryLight(): THREE.DirectionalLight {
    return this.cascades[0].light;
  }

  /** Return read-only cascade states for inspection and unit testing. */
  public getCascades(): ReadonlyArray<ShadowCascadeState> {
    return this.cascades;
  }

  /** Return shared CSM + Vogel-disk PCSS uniform block for custom shaders (e.g. Hangar wet concrete floor). */
  public getUniforms(): ShadowRigUniforms {
    return this.uniforms;
  }

  /**
   * Patch any Three.js MeshStandardMaterial / MeshPhysicalMaterial to evaluate 3-cascade
   * texel-snapped Vogel-disk PCSS shadows cleanly while chaining any existing `onBeforeCompile`
   * (such as JetModel's `fpEvalSkin` shader).
   */
  public patchMaterial(material: THREE.Material): void {
    if (material.userData.solarisShadowRigPatched) return;
    material.userData.solarisShadowRigPatched = true;

    const prevCompile = material.onBeforeCompile;
    const prevKey = material.customProgramCacheKey;
    const shadowUniforms = this.uniforms;

    material.onBeforeCompile = (shader, renderer) => {
      prevCompile?.call(material, shader, renderer);
      Object.assign(shader.uniforms, shadowUniforms);

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
varying vec3 vShadowRigWorldPos;
varying vec3 vShadowRigWorldNormal;
varying float vShadowRigViewDepth;`,
        )
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
vec4 srWorldPos = vec4(transformed, 1.0);
vec3 srWorldNorm = objectNormal;
#ifdef USE_INSTANCING
  srWorldPos = instanceMatrix * srWorldPos;
  srWorldNorm = mat3(instanceMatrix) * srWorldNorm;
#endif
srWorldPos = modelMatrix * srWorldPos;
vShadowRigWorldPos = srWorldPos.xyz;
vShadowRigWorldNormal = normalize(mat3(modelMatrix) * srWorldNorm);
vShadowRigViewDepth = max(-mvPosition.z, 0.0);`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <shadowmap_pars_fragment>',
          `#include <shadowmap_pars_fragment>
#define SOLARIS_USE_THREE_SHADOWMAPS
varying vec3 vShadowRigWorldPos;
varying vec3 vShadowRigWorldNormal;
varying float vShadowRigViewDepth;
${VOGEL_PCSS_SHADOW_GLSL}`,
        )
        .replace(
          '#include <lights_fragment_begin>',
          `float solarisCsmVis = 1.0;
#if defined( USE_SHADOWMAP )
if ( receiveShadow && uShadowRigEnabled > 0.5 ) {
  solarisCsmVis = solarisSampleCSM( vShadowRigWorldPos, normalize( vShadowRigWorldNormal ), vShadowRigViewDepth );
}
#endif
${THREE.ShaderChunk.lights_fragment_begin.replace(
  'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;',
  'directLight.color *= ( directLight.visible && receiveShadow ) ? ( ( UNROLLED_LOOP_INDEX == 0 && uShadowRigEnabled > 0.5 ) ? solarisCsmVis : getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) ) : 1.0;',
)}`,
        );
    };

    material.customProgramCacheKey = () =>
      `${prevKey ? `${prevKey.call(material)}|` : ''}solaris-shadow-rig-csm-v1`;
    material.needsUpdate = true;
  }

  /** Dispose shadow maps, fallback depth texture, and detach all lights from the scene. */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const c of this.cascades) {
      if (this.attachedScene) {
        this.attachedScene.remove(c.light);
        this.attachedScene.remove(c.light.target);
      }
      c.light.shadow.map?.dispose();
      c.light.shadow.mapPass?.dispose();
      c.light.dispose();
    }
    this.attachedScene = null;
    this.fallbackDepthTex.dispose();
  }
}
