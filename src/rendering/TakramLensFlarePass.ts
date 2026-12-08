import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * Physically authentic image-based HDR Lens Flare ported from Takram `@takram/three-geospatial`
 * `LensFlareEffect` (Froyok UE4 2021 + John Chapman 2017 + Jorge Jimenez COD:AW 2014).
 *
 * Strictly image-based — ZERO hardcoded geometric hexagonal/octagonal SDFs, ZERO artificial
 * 6-point starburst spikes, and ZERO synthetic diagonal streaks.
 *
 * Four half-resolution (`0.5x`, `HalfFloatType` / RGBA16F) linear-HDR stages:
 *   1. `DownsampleThresholdPass`: 13-tap COD:AW tent-weighted downsample with ANGLE-safe NaN
 *      sanitization (no `isnan()`) and smooth luminance soft-threshold (`smoothstep`). Because
 *      this pass runs AFTER `OverlayPass` and `FinitePass`, the live linear HDR framebuffer
 *      already contains occlusion by aircraft wings, twin fins, clouds, and terrain.
 *   2. 2-Pass Kawase Pre-Blur (`offset = 0.5`, `1.5` texels) + lightweight quarter-res optical
 *      veiling glow: converts thresholded HDR highlights into silky out-of-focus bokeh.
 *   3. `LensFlareFeaturesPass` + 1-pass Kawase polish:
 *        - 9 inverted scene-sampled optical ghosts at Takram's exact offsets
 *          `[-5.0, -1.5, -0.4, -0.2, -0.1, 0.7, 1.0, 2.5, 10.0]` and exact coating weights,
 *          with `pow(1.0 - d, 3.0)` perimeter falloff.
 *        - Aspect-correct spectral chromatic halo ring (`sampleHalo(0.3)`) with smooth 5-tap
 *          white-balanced dispersion (violet -> blue -> green -> yellow -> red) masked by
 *          `cubicRingMask(d, 0.45, 0.25)`.
 *   4. Linear-HDR Additive Composite onto the main buffer right before `MipmapBloomPass` & AgX.
 */

export interface TakramLensFlareOptions {
  /** Scale of the internal HalfFloat working buffers relative to the composer (default `0.5`). */
  resolutionScale?: number;
  /** Overall linear-HDR composite intensity (default `0.45`). */
  intensity?: number;
  /** Linear luminance threshold where highlights begin entering the flare pipeline (default `1.35`). */
  thresholdLevel?: number;
  /** Smooth transition width above `thresholdLevel` (default `0.85`). */
  thresholdRange?: number;
  /** Weight of the 9 inverted scene-sampled optical bokeh ghosts (default `0.16`). */
  ghostAmount?: number;
  /** Weight of the aspect-correct spectral chromatic halo ring (default `0.22`). */
  haloAmount?: number;
  /** Weight of the soft wide optical veiling glow around true HDR peaks (default `0.075`). */
  veilAmount?: number;
  /** Radial spectral dispersion spread factor for the chromatic halo ring (default `10.0`). */
  chromaticAberration?: number;
  /** Render-target texture data type (`HalfFloatType` on WebGL2 HDR pipelines). */
  texType?: THREE.TextureDataType;
}

export const TAKRAM_LENS_FLARE_DEFAULTS = {
  resolutionScale: 0.5,
  intensity: 0.45,
  thresholdLevel: 1.35,
  thresholdRange: 0.85,
  ghostAmount: 0.16,
  haloAmount: 0.22,
  veilAmount: 0.075,
  chromaticAberration: 10.0,
} as const;

const FULLSCREEN_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// Stage 1 vertex shader: precomputes the 13-tap COD:AW downsample UVs packed into 7 varying slots
const DOWNSAMPLE_THRESHOLD_VERT = /* glsl */ `
  uniform vec2 texelSize;
  varying vec2 vUv;
  varying vec4 vCenterUv12;
  varying vec4 vCenterUv34;
  varying vec4 vRowUv13;
  varying vec4 vRowUv79;
  varying vec4 vRowUv28;
  varying vec4 vRowUv46;

  void main() {
    vec2 baseUv = uv;
    vUv = baseUv;
    vCenterUv12 = vec4(
      baseUv + texelSize * vec2(-1.0,  1.0),
      baseUv + texelSize * vec2( 1.0,  1.0)
    );
    vCenterUv34 = vec4(
      baseUv + texelSize * vec2(-1.0, -1.0),
      baseUv + texelSize * vec2( 1.0, -1.0)
    );
    vRowUv13 = vec4(
      baseUv + texelSize * vec2(-2.0,  2.0),
      baseUv + texelSize * vec2( 2.0,  2.0)
    );
    vRowUv79 = vec4(
      baseUv + texelSize * vec2(-2.0, -2.0),
      baseUv + texelSize * vec2( 2.0, -2.0)
    );
    vRowUv28 = vec4(
      baseUv + texelSize * vec2( 0.0,  2.0),
      baseUv + texelSize * vec2( 0.0, -2.0)
    );
    vRowUv46 = vec4(
      baseUv + texelSize * vec2(-2.0,  0.0),
      baseUv + texelSize * vec2( 2.0,  0.0)
    );
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// Stage 1 fragment shader: exact 13-tap COD:AW downsample + ANGLE-safe NaN guard + soft threshold
const DOWNSAMPLE_THRESHOLD_FRAG = /* glsl */ `
  uniform sampler2D inputBuffer;
  uniform sampler2D tDepth;
  uniform float uHasDepth;
  uniform float thresholdLevel;
  uniform float thresholdRange;
  uniform vec3 uSun;
  uniform float uAspect;
  uniform float uWarm;

  varying vec2 vUv;
  varying vec4 vCenterUv12;
  varying vec4 vCenterUv34;
  varying vec4 vRowUv13;
  varying vec4 vRowUv79;
  varying vec4 vRowUv28;
  varying vec4 vRowUv46;

  float clampToBorder(const vec2 p) {
    return (p.x >= 0.0 && p.x <= 1.0 && p.y >= 0.0 && p.y <= 1.0) ? 1.0 : 0.0;
  }

  // ANGLE D3D11 safe finite/non-negative guard without isnan() (avoids X3577 warnings)
  vec3 sanitizeHdr(const vec3 c) {
    return vec3(
      (c.r >= 0.0 && c.r <= 65000.0) ? c.r : 0.0,
      (c.g >= 0.0 && c.g <= 65000.0) ? c.g : 0.0,
      (c.b >= 0.0 && c.b <= 65000.0) ? c.b : 0.0
    );
  }

  vec3 sampleSafe(const vec2 p) {
    return sanitizeHdr(texture2D(inputBuffer, clamp(p, vec2(0.0), vec2(1.0))).rgb);
  }

  float hdrLuminance(const vec3 c) {
    return dot(c, vec3(0.2126, 0.7152, 0.0722));
  }

  void main() {
    vec3 centerCol = sampleSafe(vUv);
    vec3 color = 0.125 * centerCol;
    float totalW = 0.125;

    vec4 wOuter = 0.03125 * vec4(
      clampToBorder(vRowUv13.xy),
      clampToBorder(vRowUv13.zw),
      clampToBorder(vRowUv79.xy),
      clampToBorder(vRowUv79.zw)
    );
    color += wOuter.x * sampleSafe(vRowUv13.xy);
    color += wOuter.y * sampleSafe(vRowUv13.zw);
    color += wOuter.z * sampleSafe(vRowUv79.xy);
    color += wOuter.w * sampleSafe(vRowUv79.zw);
    totalW += wOuter.x + wOuter.y + wOuter.z + wOuter.w;

    vec4 wEdge = 0.0625 * vec4(
      clampToBorder(vRowUv28.xy),
      clampToBorder(vRowUv46.xy),
      clampToBorder(vRowUv46.zw),
      clampToBorder(vRowUv28.zw)
    );
    color += wEdge.x * sampleSafe(vRowUv28.xy);
    color += wEdge.y * sampleSafe(vRowUv46.xy);
    color += wEdge.z * sampleSafe(vRowUv46.zw);
    color += wEdge.w * sampleSafe(vRowUv28.zw);
    totalW += wEdge.x + wEdge.y + wEdge.z + wEdge.w;

    vec4 wInner = 0.125 * vec4(
      clampToBorder(vCenterUv12.xy),
      clampToBorder(vCenterUv12.zw),
      clampToBorder(vCenterUv34.xy),
      clampToBorder(vCenterUv34.zw)
    );
    color += wInner.x * sampleSafe(vCenterUv12.xy);
    color += wInner.y * sampleSafe(vCenterUv12.zw);
    color += wInner.z * sampleSafe(vCenterUv34.xy);
    color += wInner.w * sampleSafe(vCenterUv34.zw);
    totalW += wInner.x + wInner.y + wInner.z + wInner.w;

    color = sanitizeHdr(color / max(totalW, 1e-4));

    float l = hdrLuminance(color);
    float scale = clamp(
      smoothstep(thresholdLevel, thresholdLevel + max(thresholdRange, 1e-4), l),
      0.0,
      1.0
    );
    // Gentle HDR highlight knee keeps extreme physical solar peaks velvety and bounded in RGBA16F
    float compressedL = l / (1.0 + l * 0.065);
    vec3 extracted = color * (scale * (compressedL / max(l, 1e-5)));

    // Subtle physically-occluded HDR solar-core floor: ONLY triggers where world depth is open sky
    // (> 0.996) AND the post-overlay framebuffer pixel itself is already sunlit sky/aureole (so
    // jet wings, twin tail fins, mountains, and thick clouds naturally carve the exact bokeh shape).
    if (uSun.z > 0.002) {
      vec2 asp = vec2(max(uAspect, 0.25), 1.0);
      float rSun = length((vUv - uSun.xy) * asp);
      float disc = exp(-(rSun * rSun) / (2.0 * 0.0155 * 0.0155));
      if (disc > 0.002) {
        float openSky = uHasDepth > 0.5
          ? smoothstep(0.9960, 0.9995, texture2D(tDepth, vUv).x)
          : 1.0;
        float centerL = hdrLuminance(centerCol);
        float unoccludedGate = smoothstep(0.55, 1.15, centerL);
        vec2 edgeD = max(vec2(0.0) - uSun.xy, uSun.xy - vec2(1.0));
        float onScreen = 1.0 - smoothstep(0.0, 0.24, max(edgeD.x, edgeD.y));
        float targetPeak = mix(5.4, 7.2, clamp(uWarm, 0.0, 1.0)) * clamp(uSun.z, 0.0, 1.25) * onScreen;
        float existingL = hdrLuminance(extracted);
        float deficit = max(0.0, targetPeak * disc - existingL);
        vec3 sunTint = mix(vec3(1.0, 0.96, 0.88), vec3(1.0, 0.66, 0.24), clamp(uWarm, 0.0, 1.0));
        extracted += sunTint * (deficit * openSky * unoccludedGate);
      }
    }

    gl_FragColor = vec4(sanitizeHdr(extracted), 1.0);
  }
`;

// Stage 2 & 3b: 4-tap bilinear diagonal Kawase blur kernel (Masaki Kawase GDC 2003)
const KAWASE_BLUR_FRAG = /* glsl */ `
  uniform sampler2D inputBuffer;
  uniform vec2 texelSize;
  uniform float uOffset;
  varying vec2 vUv;

  void main() {
    vec2 off = texelSize * uOffset;
    vec3 acc = texture2D(inputBuffer, clamp(vUv + vec2(-off.x,  off.y), vec2(0.0), vec2(1.0))).rgb;
    acc     += texture2D(inputBuffer, clamp(vUv + vec2( off.x,  off.y), vec2(0.0), vec2(1.0))).rgb;
    acc     += texture2D(inputBuffer, clamp(vUv + vec2(-off.x, -off.y), vec2(0.0), vec2(1.0))).rgb;
    acc     += texture2D(inputBuffer, clamp(vUv + vec2( off.x, -off.y), vec2(0.0), vec2(1.0))).rgb;
    gl_FragColor = vec4(max(acc * 0.25, vec3(0.0)), 1.0);
  }
`;

// Stage 3 vertex shader: exact Takram aspect-ratio vector for isotropic optical halo math
const LENS_FLARE_FEATURES_VERT = /* glsl */ `
  uniform vec2 texelSize;
  varying vec2 vUv;
  varying vec2 vAspectRatio;

  void main() {
    vUv = uv;
    vAspectRatio = vec2(texelSize.x / max(texelSize.y, 1e-6), 1.0);
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// Stage 3 fragment shader: faithful Takram 9 inverted ghosts + 5-tap spectral chromatic halo ring
const LENS_FLARE_FEATURES_FRAG = /* glsl */ `
  #define INV_SQRT_2 0.7071067811865476

  uniform sampler2D inputBuffer;
  uniform vec2 texelSize;
  uniform float ghostAmount;
  uniform float haloAmount;
  uniform float chromaticAberration;

  varying vec2 vUv;
  varying vec2 vAspectRatio;

  float borderFade(const vec2 uv) {
    vec2 lo = smoothstep(vec2(0.0), vec2(0.035), uv);
    vec2 hi = 1.0 - smoothstep(vec2(0.965), vec2(1.0), uv);
    return lo.x * lo.y * hi.x * hi.y;
  }

  vec3 sampleGhost(const vec2 direction, const vec3 color, const float offset) {
    vec2 rawSuv = 1.0 - vUv + direction * offset;
    float inBounds = borderFade(rawSuv);
    if (inBounds <= 0.0001) return vec3(0.0);

    vec2 suv = clamp(rawSuv, vec2(0.0), vec2(1.0));
    vec3 result = texture2D(inputBuffer, suv).rgb * color * inBounds;

    // Exact Takram perimeter falloff pow(1.0 - d, 3.0) normalized across center-to-corner radius
    float d = clamp(length(0.5 - suv) / INV_SQRT_2, 0.0, 1.0);
    result *= pow(1.0 - d, 3.0);

    // At offset == 1.0, suv collapses onto screen center (0.5, 0.5); softly shape it radially
    // so an on-axis Sun creates a natural central lens bloom instead of a flat screen wash.
    if (abs(offset - 1.0) < 0.02) {
      float screenD = clamp(length(vUv - 0.5) / INV_SQRT_2, 0.0, 1.0);
      result *= pow(1.0 - screenD, 2.2) * 0.45;
    }
    return result;
  }

  vec3 sampleGhosts(const float amount) {
    if (amount <= 0.0001) return vec3(0.0);
    vec3 color = vec3(0.0);
    vec2 direction = vUv - 0.5;
    // Exact Takram 9 inverted ghost offsets & multi-coating spectral weights
    color += sampleGhost(direction, vec3(0.8, 0.8, 1.0), -5.0);
    color += sampleGhost(direction, vec3(1.0, 0.8, 0.4), -1.5);
    color += sampleGhost(direction, vec3(0.9, 1.0, 0.8), -0.4);
    color += sampleGhost(direction, vec3(1.0, 0.8, 0.4), -0.2);
    color += sampleGhost(direction, vec3(0.9, 0.7, 0.7), -0.1);
    color += sampleGhost(direction, vec3(0.5, 1.0, 0.4),  0.7);
    color += sampleGhost(direction, vec3(0.5, 0.5, 0.5),  1.0);
    color += sampleGhost(direction, vec3(1.0, 1.0, 0.6),  2.5);
    color += sampleGhost(direction, vec3(0.5, 0.8, 1.0), 10.0);
    return color * amount;
  }

  // Reference: https://john-chapman.github.io/2017/11/05/pseudo-lens-flare.html
  float cubicRingMask(const float x, const float radius, const float thickness) {
    float v = min(abs(x - radius) / max(thickness, 1e-4), 1.0);
    return 1.0 - v * v * (3.0 - 2.0 * v);
  }

  vec3 sampleHaloTap(const vec2 uv) {
    float inBounds = borderFade(uv);
    if (inBounds <= 0.0001) return vec3(0.0);
    return texture2D(inputBuffer, clamp(uv, vec2(0.0), vec2(1.0))).rgb * inBounds;
  }

  vec3 sampleSpectralArc(const vec2 suv, const vec2 disp) {
    // White-balanced 5-tap prismatic dispersion (violet outer -> blue -> green -> yellow -> red inner,
    // matching Takram's exact physical dispersion ordering; each R/G/B column sums to 1.000).
    vec3 result = vec3(0.0);
    result += sampleHaloTap(suv + disp * 1.0) * vec3(0.163, 0.031, 0.414);
    result += sampleHaloTap(suv + disp * 0.5) * vec3(0.023, 0.214, 0.448);
    result += sampleHaloTap(suv)              * vec3(0.081, 0.408, 0.092);
    result += sampleHaloTap(suv - disp * 0.5) * vec3(0.353, 0.286, 0.023);
    result += sampleHaloTap(suv - disp * 1.0) * vec3(0.380, 0.061, 0.023);

    float srcDist = clamp(length(0.5 - clamp(suv, vec2(0.0), vec2(1.0))) / 0.78, 0.0, 1.0);
    float srcFalloff = pow(1.0 - srcDist, 1.45);
    return result * srcFalloff;
  }

  vec3 sampleHalo(const float radius) {
    vec2 centeredIso = (vUv - 0.5) / vAspectRatio;
    float centeredLen = length(centeredIso);
    if (centeredLen <= 1e-5) return vec3(0.0);

    // Exact Takram aspect-corrected radial direction
    vec2 direction = (centeredIso / centeredLen) * vAspectRatio;

    // Resolution-independent radial chromatic dispersion (violet -> blue -> green -> yellow -> red)
    float spread = max(0.0, chromaticAberration) * 0.0024;
    vec2 disp = direction * spread;

    // Primary Takram halo branch (center & mid-frame lights) + inner widescreen crescent branch
    // (keeps the organic rainbow halo visible when the Sun sits near the corner of a 16:9 frame).
    vec2 suvOuter = 1.0 - vUv + direction * radius;
    vec2 suvInner = 1.0 - vUv - direction * radius;
    vec3 result = sampleSpectralArc(suvOuter, disp) + sampleSpectralArc(suvInner, -disp) * 0.72;

    // Exact Takram aspect-correct center & perimeter ring mask
    vec2 wuv = (vUv - vec2(0.5, 0.0)) / vAspectRatio + vec2(0.5, 0.0);
    float dRing = clamp(distance(wuv, vec2(0.5)), 0.0, 1.0);
    float mask = cubicRingMask(dRing, 0.45, 0.25);
    return result * mask;
  }

  vec3 sampleHalos(const float amount) {
    if (amount <= 0.0001) return vec3(0.0);
    return sampleHalo(0.3) * amount;
  }

  void main() {
    vec3 features = sampleGhosts(ghostAmount) + sampleHalos(haloAmount);
    gl_FragColor = vec4(max(features, vec3(0.0)), 1.0);
  }
`;

// Stage 4: Linear-HDR additive composite before MipmapBloomPass & AgX OutputPass
const COMPOSITE_FRAG = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D featuresBuffer;
  uniform sampler2D veilBuffer;
  uniform float intensity;
  uniform float veilAmount;
  varying vec2 vUv;

  void main() {
    vec4 base = texture2D(tDiffuse, vUv);
    vec3 features = texture2D(featuresBuffer, vUv).rgb;
    vec3 veil = texture2D(veilBuffer, vUv).rgb * veilAmount;
    vec3 outCol = max(base.rgb + (veil + features) * intensity, vec3(0.0));
    gl_FragColor = vec4(outCol, base.a);
  }
`;

export class TakramLensFlarePass extends Pass {
  /** World depth texture source (from `DepthTapPass`) used solely to gate open-sky solar boost. */
  public depthSource: () => THREE.Texture | null = () => null;
  public readonly resolutionScale: number;

  public readonly thresholdMaterial: THREE.ShaderMaterial;
  public readonly kawaseMaterial: THREE.ShaderMaterial;
  public readonly featuresMaterial: THREE.ShaderMaterial;
  public readonly compositeMaterial: THREE.ShaderMaterial;

  private readonly rtA: THREE.WebGLRenderTarget;
  private readonly rtB: THREE.WebGLRenderTarget;
  private readonly rtVeil: THREE.WebGLRenderTarget;

  private readonly thresholdQuad: FullScreenQuad;
  private readonly kawaseQuad: FullScreenQuad;
  private readonly featuresQuad: FullScreenQuad;
  private readonly compositeQuad: FullScreenQuad;

  private halfWidth = 1;
  private halfHeight = 1;
  private veilWidth = 1;
  private veilHeight = 1;
  private baseIntensity: number;
  private sunDriven = false;
  private sunStrength = 1;
  private sunWarm = 0;

  constructor(options?: TakramLensFlareOptions) {
    super();
    this.enabled = false;
    this.needsSwap = true;

    const resolutionScale = THREE.MathUtils.clamp(
      options?.resolutionScale ?? TAKRAM_LENS_FLARE_DEFAULTS.resolutionScale,
      0.25,
      1.0,
    );
    const texType = options?.texType ?? THREE.HalfFloatType;
    this.resolutionScale = resolutionScale;
    this.baseIntensity = Math.max(0, options?.intensity ?? TAKRAM_LENS_FLARE_DEFAULTS.intensity);

    const rtOpts: THREE.RenderTargetOptions = {
      type: texType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    };

    this.rtA = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this.rtA.texture.name = 'TakramLensFlare.TargetA';
    this.rtB = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this.rtB.texture.name = 'TakramLensFlare.TargetB';
    this.rtVeil = new THREE.WebGLRenderTarget(1, 1, rtOpts);
    this.rtVeil.texture.name = 'TakramLensFlare.Veil';

    this.thresholdMaterial = new THREE.ShaderMaterial({
      name: 'TakramDownsampleThresholdMaterial',
      uniforms: {
        inputBuffer: { value: null as THREE.Texture | null },
        tDepth: { value: null as THREE.Texture | null },
        uHasDepth: { value: 0 },
        texelSize: { value: new THREE.Vector2(1, 1) },
        thresholdLevel: { value: options?.thresholdLevel ?? TAKRAM_LENS_FLARE_DEFAULTS.thresholdLevel },
        thresholdRange: { value: options?.thresholdRange ?? TAKRAM_LENS_FLARE_DEFAULTS.thresholdRange },
        uSun: { value: new THREE.Vector3(0.5, 0.5, 0) },
        uAspect: { value: 1 },
        uWarm: { value: 0 },
      },
      vertexShader: DOWNSAMPLE_THRESHOLD_VERT,
      fragmentShader: DOWNSAMPLE_THRESHOLD_FRAG,
      blending: THREE.NoBlending,
      toneMapped: false,
      depthTest: false,
      depthWrite: false,
    });

    this.kawaseMaterial = new THREE.ShaderMaterial({
      name: 'TakramKawaseBlurMaterial',
      uniforms: {
        inputBuffer: { value: null as THREE.Texture | null },
        texelSize: { value: new THREE.Vector2(1, 1) },
        uOffset: { value: 0.5 },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: KAWASE_BLUR_FRAG,
      blending: THREE.NoBlending,
      toneMapped: false,
      depthTest: false,
      depthWrite: false,
    });

    this.featuresMaterial = new THREE.ShaderMaterial({
      name: 'TakramLensFlareFeaturesMaterial',
      uniforms: {
        inputBuffer: { value: null as THREE.Texture | null },
        texelSize: { value: new THREE.Vector2(1, 1) },
        ghostAmount: { value: options?.ghostAmount ?? TAKRAM_LENS_FLARE_DEFAULTS.ghostAmount },
        haloAmount: { value: options?.haloAmount ?? TAKRAM_LENS_FLARE_DEFAULTS.haloAmount },
        chromaticAberration: {
          value: options?.chromaticAberration ?? TAKRAM_LENS_FLARE_DEFAULTS.chromaticAberration,
        },
      },
      vertexShader: LENS_FLARE_FEATURES_VERT,
      fragmentShader: LENS_FLARE_FEATURES_FRAG,
      blending: THREE.NoBlending,
      toneMapped: false,
      depthTest: false,
      depthWrite: false,
    });

    this.compositeMaterial = new THREE.ShaderMaterial({
      name: 'TakramLensFlareCompositeMaterial',
      uniforms: {
        tDiffuse: { value: null as THREE.Texture | null },
        featuresBuffer: { value: this.rtA.texture },
        veilBuffer: { value: this.rtVeil.texture },
        intensity: { value: this.baseIntensity },
        veilAmount: { value: options?.veilAmount ?? TAKRAM_LENS_FLARE_DEFAULTS.veilAmount },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: COMPOSITE_FRAG,
      blending: THREE.NoBlending,
      toneMapped: false,
      depthTest: false,
      depthWrite: false,
    });

    this.thresholdQuad = new FullScreenQuad(this.thresholdMaterial);
    this.kawaseQuad = new FullScreenQuad(this.kawaseMaterial);
    this.featuresQuad = new FullScreenQuad(this.featuresMaterial);
    this.compositeQuad = new FullScreenQuad(this.compositeMaterial);
  }

  public get intensity(): number {
    return this.baseIntensity;
  }

  public set intensity(value: number) {
    this.baseIntensity = Math.max(0, value);
    this.compositeMaterial.uniforms.intensity.value = this.effectiveIntensity();
  }

  public get thresholdLevel(): number {
    return this.thresholdMaterial.uniforms.thresholdLevel.value as number;
  }

  public set thresholdLevel(value: number) {
    this.thresholdMaterial.uniforms.thresholdLevel.value = Math.max(0, value);
  }

  public get thresholdRange(): number {
    return this.thresholdMaterial.uniforms.thresholdRange.value as number;
  }

  public set thresholdRange(value: number) {
    this.thresholdMaterial.uniforms.thresholdRange.value = Math.max(1e-4, value);
  }

  public get ghostAmount(): number {
    return this.featuresMaterial.uniforms.ghostAmount.value as number;
  }

  public set ghostAmount(value: number) {
    this.featuresMaterial.uniforms.ghostAmount.value = Math.max(0, value);
  }

  public get haloAmount(): number {
    return this.featuresMaterial.uniforms.haloAmount.value as number;
  }

  public set haloAmount(value: number) {
    this.featuresMaterial.uniforms.haloAmount.value = Math.max(0, value);
  }

  public get veilAmount(): number {
    return this.compositeMaterial.uniforms.veilAmount.value as number;
  }

  public set veilAmount(value: number) {
    this.compositeMaterial.uniforms.veilAmount.value = Math.max(0, value);
  }

  public get chromaticAberration(): number {
    return this.featuresMaterial.uniforms.chromaticAberration.value as number;
  }

  public set chromaticAberration(value: number) {
    this.featuresMaterial.uniforms.chromaticAberration.value = Math.max(0, value);
  }

  private effectiveIntensity(): number {
    if (!this.sunDriven) return this.baseIntensity;
    const strengthGain = THREE.MathUtils.clamp(this.sunStrength, 0, 1.25);
    const warmBoost = 1 + 0.18 * this.sunWarm;
    return this.baseIntensity * strengthGain * warmBoost;
  }

  public setSize(width: number, height: number): void {
    const hw = Math.max(1, Math.round(width * this.resolutionScale));
    const hh = Math.max(1, Math.round(height * this.resolutionScale));
    const vw = Math.max(1, Math.round(hw * 0.5));
    const vh = Math.max(1, Math.round(hh * 0.5));

    if (hw !== this.halfWidth || hh !== this.halfHeight) {
      this.halfWidth = hw;
      this.halfHeight = hh;
      this.rtA.setSize(hw, hh);
      this.rtB.setSize(hw, hh);
      this.featuresMaterial.uniforms.texelSize.value.set(1 / hw, 1 / hh);
    }
    if (vw !== this.veilWidth || vh !== this.veilHeight) {
      this.veilWidth = vw;
      this.veilHeight = vh;
      this.rtVeil.setSize(vw, vh);
    }
  }

  /** Backwards-compatible alias for `thresholdMaterial` (exposes `uSun`, `uAspect`, `uWarm`). */
  public get mat(): THREE.ShaderMaterial {
    return this.thresholdMaterial;
  }

  /**
   * Backwards-compatible optical Sun update from `LensPipeline.setOpticalSun`.
   * `_anamorphic` is retained for signature compatibility only (zero synthetic streaks).
   */
  public set(
    ndcX: number,
    ndcY: number,
    strength: number,
    aspect: number,
    _anamorphic = 0,
    warm = 0,
  ): void {
    void _anamorphic;
    this.sunDriven = true;
    this.sunStrength = Math.max(0, strength);
    this.sunWarm = THREE.MathUtils.clamp(warm, 0, 1);
    (this.thresholdMaterial.uniforms.uSun.value as THREE.Vector3).set(
      ndcX * 0.5 + 0.5,
      ndcY * 0.5 + 0.5,
      this.sunStrength,
    );
    this.thresholdMaterial.uniforms.uAspect.value = Math.max(0.25, aspect);
    this.thresholdMaterial.uniforms.uWarm.value = this.sunWarm;
    this.compositeMaterial.uniforms.intensity.value = this.effectiveIntensity();
  }

  public render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    const effIntensity = this.effectiveIntensity();
    if (effIntensity <= 0.0005) {
      this.compositeMaterial.uniforms.tDiffuse.value = readBuffer.texture;
      this.compositeMaterial.uniforms.intensity.value = 0;
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this.compositeQuad.render(renderer);
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
      return;
    }

    const srcW = Math.max(1, readBuffer.width);
    const srcH = Math.max(1, readBuffer.height);
    const invHalfX = 1 / Math.max(1, this.halfWidth);
    const invHalfY = 1 / Math.max(1, this.halfHeight);

    // Stage 1: 13-tap COD:AW downsample + NaN-safe soft HDR luminance threshold (readBuffer -> rtA)
    const depthTex = this.depthSource() ?? readBuffer.depthTexture ?? null;
    this.thresholdMaterial.uniforms.inputBuffer.value = readBuffer.texture;
    this.thresholdMaterial.uniforms.tDepth.value = depthTex;
    this.thresholdMaterial.uniforms.uHasDepth.value = depthTex ? 1 : 0;
    (this.thresholdMaterial.uniforms.texelSize.value as THREE.Vector2).set(1 / srcW, 1 / srcH);
    renderer.setRenderTarget(this.rtA);
    this.thresholdQuad.render(renderer);

    // Stage 2: 2-pass Kawase Pre-Blur (0.5 then 1.5 texels) -> silky organic bokeh in rtA
    (this.kawaseMaterial.uniforms.texelSize.value as THREE.Vector2).set(invHalfX, invHalfY);
    this.kawaseMaterial.uniforms.inputBuffer.value = this.rtA.texture;
    this.kawaseMaterial.uniforms.uOffset.value = 0.5;
    renderer.setRenderTarget(this.rtB);
    this.kawaseQuad.render(renderer);

    this.kawaseMaterial.uniforms.inputBuffer.value = this.rtB.texture;
    this.kawaseMaterial.uniforms.uOffset.value = 1.5;
    renderer.setRenderTarget(this.rtA);
    this.kawaseQuad.render(renderer);

    // Lightweight quarter-res wide optical veil glow (rtA -> rtVeil)
    this.kawaseMaterial.uniforms.inputBuffer.value = this.rtA.texture;
    this.kawaseMaterial.uniforms.uOffset.value = 2.5;
    renderer.setRenderTarget(this.rtVeil);
    this.kawaseQuad.render(renderer);

    // Stage 3: Takram LensFlareFeaturesPass (9 inverted scene-sampled ghosts + 5-tap spectral halo: rtA -> rtB)
    this.featuresMaterial.uniforms.inputBuffer.value = this.rtA.texture;
    (this.featuresMaterial.uniforms.texelSize.value as THREE.Vector2).set(invHalfX, invHalfY);
    renderer.setRenderTarget(this.rtB);
    this.featuresQuad.render(renderer);

    // Stage 3b: 1-pass post-features soft Kawase polish (rtB -> rtA) for band-free halo & bokeh
    this.kawaseMaterial.uniforms.inputBuffer.value = this.rtB.texture;
    this.kawaseMaterial.uniforms.uOffset.value = 0.75;
    renderer.setRenderTarget(this.rtA);
    this.kawaseQuad.render(renderer);

    // Stage 4: Linear-HDR additive composite before MipmapBloomPass & AgX OutputPass
    this.compositeMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    this.compositeMaterial.uniforms.featuresBuffer.value = this.rtA.texture;
    this.compositeMaterial.uniforms.veilBuffer.value = this.rtVeil.texture;
    this.compositeMaterial.uniforms.intensity.value = effIntensity;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.compositeQuad.render(renderer);

    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
  }

  public dispose(): void {
    this.rtA.dispose();
    this.rtB.dispose();
    this.rtVeil.dispose();
    this.thresholdMaterial.dispose();
    this.kawaseMaterial.dispose();
    this.featuresMaterial.dispose();
    this.compositeMaterial.dispose();
    this.thresholdQuad.dispose();
    this.kawaseQuad.dispose();
    this.featuresQuad.dispose();
    this.compositeQuad.dispose();
  }
}
