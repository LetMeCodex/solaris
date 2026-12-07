import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * Jet Exhaust Thermal Heat-Haze Refraction Pass.
 *
 * Projects 1 or 2 active jet nozzle exhaust plumes into screen space and refracts the
 * linear HDR scene buffer along animated divergence-free 2D curl-noise gradients
 * (+-1.5 to +-4.0 px scaled by throttle, afterburner stage, atmospheric density,
 * and camera-to-nozzle distance).
 *
 * Auto-disables cleanly (this.enabled = false -> 0 GPU cost) in vacuum, interior
 * cockpit views, idle engines, or when all nozzles are off-screen / behind the camera.
 *
 * Zero per-frame heap allocations inside updateNozzles() and render().
 *
 * Phase B 3-line integration into LensPipeline.ts:
 *   const heatHaze = new HeatHazePass();
 *   lens.setHeatHazePass(heatHaze);
 *   heatHaze.updateNozzles(overlayCamera, nozzlePositionsOverlayM, jetBackwardDir, params);
 */

export interface HeatHazeUpdateParams {
  /** Engine throttle [0..1]. */
  throttle: number;
  /** Afterburner stage [0..3] (0 = dry military, 1..3 = progressive wet AB). */
  abStage: number;
  /** Relative or absolute atmospheric density (0 = vacuum, ~1 = Earth sea level). */
  airDensity: number;
  /** Optional aircraft speed (m/s) for plume shear advection speed. */
  speedMps?: number;
  /** When true (interior cockpit / GoPro inside canopy), auto-disables pass at zero cost. */
  insideCockpit?: boolean;
  /** Base plume length in metres at full dry power (default 9.5 m, expands up to ~19 m in AB3). */
  plumeLengthM?: number;
  /** Nozzle exit plume half-radius in metres (default 0.56 m). */
  plumeRadiusM?: number;
  /** Frame delta time in seconds for advancing curl turbulence phase (default 1/60). */
  deltaSec?: number;
}

const HEAT_HAZE_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const HEAT_HAZE_FRAG = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform vec2 uResolution;
  uniform float uTime;
  uniform float uAspect;
  uniform int uPlumeCount;
  // Plume 0 & 1 screen-space endpoints: (startU, startV, endU, endV)
  uniform vec4 uPlume0;
  uniform vec4 uPlume1;
  // Plume 0 & 1 parameters: (startRadiusUvY, endRadiusUvY, pixelAmp, flowSpeed)
  uniform vec4 uParams0;
  uniform vec4 uParams1;
  uniform float uChromaticPx;

  varying vec2 vUv;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }

  // Two-octave streamfunction for divergence-free 2D curl turbulence
  float streamFbm(vec2 p) {
    return vnoise(p) * 0.64 + vnoise(p * 2.18 + vec2(5.2, -3.7)) * 0.36;
  }

  vec2 curlNoise2D(vec2 p) {
    const float eps = 0.045;
    float nY1 = streamFbm(p + vec2(0.0, eps));
    float nY0 = streamFbm(p - vec2(0.0, eps));
    float nX1 = streamFbm(p + vec2(eps, 0.0));
    float nX0 = streamFbm(p - vec2(eps, 0.0));
    return vec2(nY1 - nY0, -(nX1 - nX0)) / (2.0 * eps);
  }

  vec2 evalPlumeRefraction(vec2 uv, vec4 seg, vec4 prm, float seedOffset, out float maskOut) {
    maskOut = 0.0;
    float pxAmp = prm.z;
    if (pxAmp <= 0.01) return vec2(0.0);

    vec2 aspectScale = vec2(uAspect, 1.0);
    vec2 p = uv * aspectScale;
    vec2 a = seg.xy * aspectScale;
    vec2 b = seg.zw * aspectScale;
    vec2 ab = b - a;
    float segLen = length(ab);
    if (segLen < 1e-4) return vec2(0.0);

    vec2 dir = ab / segLen;
    vec2 perp = vec2(-dir.y, dir.x);
    vec2 ap = p - a;

    float along = dot(ap, dir);
    float t = along / segLen;
    if (t < -0.05 || t > 1.15) return vec2(0.0);

    float across = dot(ap, perp);
    float tClamped = clamp(t, 0.0, 1.0);
    // Smooth thermal expansion cone widening downstream
    float radius = mix(prm.x, prm.y, pow(tClamped, 0.78));
    float rNorm = across / max(radius, 0.0025);
    float r2 = rNorm * rNorm;
    if (r2 > 4.2) return vec2(0.0);

    // Keep solid nozzle lip crisp (zero warp at t=0), peak shimmer 12..55% downstream, soft dissipation
    float axialEnv = smoothstep(0.015, 0.16, t) * (1.0 - smoothstep(0.42, 1.04, t));
    float radialEnv = exp(-r2 * 1.95);
    float envelope = axialEnv * radialEnv;
    if (envelope < 0.002) return vec2(0.0);

    // Advect curl turbulence rapidly downstream along plume axis
    float flowSpeed = prm.w;
    vec2 flowCoord = vec2(
      t * 9.5 - uTime * flowSpeed + seedOffset,
      rNorm * 2.15 + sin(t * 7.0 - uTime * flowSpeed * 0.7) * 0.35 + seedOffset * 1.7
    );
    vec2 curl = curlNoise2D(flowCoord);
    // High-frequency thermal convection shimmer layer
    vec2 fineCurl = curlNoise2D(flowCoord * 2.35 + vec2(-uTime * flowSpeed * 0.65, 3.1));
    vec2 turb = curl * 0.68 + fineCurl * 0.32;

    // Project turbulence back into screen basis (aligned with plume axis + cross shear)
    vec2 screenVec = dir * (turb.x * 0.45) + perp * (turb.y * 1.15);
    maskOut = envelope;
    return screenVec * (pxAmp * envelope);
  }

  void main() {
    float mask0 = 0.0;
    float mask1 = 0.0;
    vec2 pxShift = vec2(0.0);

    if (uPlumeCount >= 1) {
      pxShift += evalPlumeRefraction(vUv, uPlume0, uParams0, 0.0, mask0);
    }
    if (uPlumeCount >= 2) {
      pxShift += evalPlumeRefraction(vUv, uPlume1, uParams1, 11.37, mask1);
    }

    float totalMask = clamp(mask0 + mask1, 0.0, 1.0);
    if (totalMask < 0.002) {
      gl_FragColor = texture2D(tDiffuse, vUv);
      return;
    }

    // Clamp max refraction displacement cleanly to prevent screen-edge tearing
    float shiftLen = length(pxShift);
    if (shiftLen > 5.0) {
      pxShift *= 5.0 / shiftLen;
    }

    vec2 uvOffset = pxShift / max(uResolution, vec2(1.0));
    vec2 refrUv = clamp(vUv + uvOffset, vec2(0.001), vec2(0.999));

    if (uChromaticPx > 0.02 && totalMask > 0.08) {
      // Subtle physical refractive index dispersion through superheated exhaust gas
      vec2 disp = normalize(pxShift + vec2(1e-5)) * (uChromaticPx * totalMask) / max(uResolution, vec2(1.0));
      vec2 uvR = clamp(refrUv + disp, vec2(0.001), vec2(0.999));
      vec2 uvB = clamp(refrUv - disp, vec2(0.001), vec2(0.999));
      float r = texture2D(tDiffuse, uvR).r;
      vec4 gA = texture2D(tDiffuse, refrUv);
      float b = texture2D(tDiffuse, uvB).b;
      gl_FragColor = vec4(r, gA.g, b, gA.a);
    } else {
      gl_FragColor = texture2D(tDiffuse, refrUv);
    }
  }
`;

export class HeatHazePass extends Pass {
  private readonly material: THREE.ShaderMaterial;
  private readonly fsQuad: FullScreenQuad;
  private readonly resolution = new THREE.Vector2(1280, 720);

  // Pre-allocated scratch vectors for zero-GC projection
  private readonly tmpStart = new THREE.Vector3();
  private readonly tmpEnd = new THREE.Vector3();
  private readonly tmpStartView = new THREE.Vector3();
  private readonly tmpEndView = new THREE.Vector3();
  private readonly tmpNdcA = new THREE.Vector3();
  private readonly tmpNdcB = new THREE.Vector3();
  private readonly tmpBackDir = new THREE.Vector3();

  private activePlumeCount = 0;
  private timeSec = 0;

  constructor(width = 1280, height = 720) {
    super();
    this.enabled = false;
    this.needsSwap = true;
    this.resolution.set(Math.max(1, width), Math.max(1, height));

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        uResolution: { value: this.resolution.clone() },
        uTime: { value: 0 },
        uAspect: { value: this.resolution.x / this.resolution.y },
        uPlumeCount: { value: 0 },
        uPlume0: { value: new THREE.Vector4(0.5, 0.5, 0.5, 0.5) },
        uPlume1: { value: new THREE.Vector4(0.5, 0.5, 0.5, 0.5) },
        uParams0: { value: new THREE.Vector4(0, 0, 0, 10) },
        uParams1: { value: new THREE.Vector4(0, 0, 0, 10) },
        uChromaticPx: { value: 0 },
      },
      vertexShader: HEAT_HAZE_VERT,
      fragmentShader: HEAT_HAZE_FRAG,
      depthTest: false,
      depthWrite: false,
    });

    this.fsQuad = new FullScreenQuad(this.material);
  }

  /** Number of currently active projected nozzle plumes (0, 1, or 2). */
  public get plumeCount(): number {
    return this.activePlumeCount;
  }

  /** Current maximum pixel refraction amplitude across active plumes (useful for diagnostics/tests). */
  public get peakPixelAmplitude(): number {
    if (!this.enabled || this.activePlumeCount === 0) return 0;
    const p0 = (this.material.uniforms.uParams0.value as THREE.Vector4).z;
    const p1 = this.activePlumeCount > 1 ? (this.material.uniforms.uParams1.value as THREE.Vector4).z : 0;
    return Math.max(p0, p1);
  }

  public setSize(width: number, height: number): void {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    this.resolution.set(w, h);
    (this.material.uniforms.uResolution.value as THREE.Vector2).set(w, h);
    this.material.uniforms.uAspect.value = w / h;
  }

  /**
   * Projects 1 or 2 active engine nozzles into screen space and updates refraction uniforms.
   * Automatically sets `this.enabled = false` (0 GPU cost) in vacuum, interior cockpit views,
   * idle thrust, or when nozzles are outside/behind the camera frustum.
   */
  public updateNozzles(
    camera: THREE.Camera,
    nozzles: readonly THREE.Vector3[],
    jetBackwardDir: THREE.Vector3,
    params: HeatHazeUpdateParams,
  ): boolean {
    const dt = params.deltaSec ?? 1 / 60;
    this.timeSec += Math.min(0.1, Math.max(0, dt));
    this.material.uniforms.uTime.value = this.timeSec;

    const air = Math.max(0, params.airDensity);
    const throttle = THREE.MathUtils.clamp(params.throttle, 0, 1);
    const abStage = THREE.MathUtils.clamp(params.abStage, 0, 3);
    const power = Math.max(throttle * 0.55, abStage > 0 ? 0.58 + 0.14 * abStage : 0);

    // Auto-disable cleanly in vacuum, interior cockpit, idle engine, or empty nozzle list
    if (params.insideCockpit || air < 0.005 || (throttle < 0.04 && abStage <= 0) || nozzles.length === 0) {
      this.activePlumeCount = 0;
      this.material.uniforms.uPlumeCount.value = 0;
      this.enabled = false;
      return false;
    }

    // Ensure camera matrices are fresh without allocating
    camera.updateMatrixWorld();
    const invCam = camera.matrixWorldInverse;
    const proj = camera.projectionMatrix;
    const fovRad =
      camera instanceof THREE.PerspectiveCamera
        ? THREE.MathUtils.degToRad(camera.fov)
        : THREE.MathUtils.degToRad(60);
    const focalScaleY = 0.5 / Math.max(0.05, Math.tan(fovRad * 0.5));

    const airFactor = THREE.MathUtils.smoothstep(air, 0.005, 0.35);
    const baseLen = (params.plumeLengthM ?? 9.5) * (0.65 + 0.45 * throttle + 0.28 * abStage);
    const baseRad = (params.plumeRadiusM ?? 0.56) * (0.9 + 0.14 * abStage);
    const speedAdvect = 9.5 + 4.8 * throttle + 3.4 * abStage + Math.min(8, (params.speedMps ?? 0) * 0.015);

    this.tmpBackDir.copy(jetBackwardDir);
    if (this.tmpBackDir.lengthSq() < 1e-6) {
      this.tmpBackDir.set(0, 0, 1);
    } else {
      this.tmpBackDir.normalize();
    }

    const maxNozzles = Math.min(2, nozzles.length);
    let written = 0;

    for (let i = 0; i < maxNozzles; i++) {
      this.tmpStart.copy(nozzles[i]);
      this.tmpEnd.copy(this.tmpStart).addScaledVector(this.tmpBackDir, baseLen);

      this.tmpStartView.copy(this.tmpStart).applyMatrix4(invCam);
      this.tmpEndView.copy(this.tmpEnd).applyMatrix4(invCam);

      // Clip segment cleanly against near plane (view-space -z > 0.25)
      const nearZ = 0.25;
      let zA = -this.tmpStartView.z;
      let zB = -this.tmpEndView.z;
      if (zA <= nearZ && zB <= nearZ) continue;

      if (zA <= nearZ && zB > nearZ) {
        const frac = (nearZ - zA) / Math.max(1e-4, zB - zA);
        this.tmpStartView.lerp(this.tmpEndView, frac);
        zA = nearZ;
      } else if (zB <= nearZ && zA > nearZ) {
        const frac = (nearZ - zB) / Math.max(1e-4, zA - zB);
        this.tmpEndView.lerp(this.tmpStartView, frac);
        zB = nearZ;
      }

      this.tmpNdcA.copy(this.tmpStartView).applyMatrix4(proj);
      this.tmpNdcB.copy(this.tmpEndView).applyMatrix4(proj);

      const uA = this.tmpNdcA.x * 0.5 + 0.5;
      const vA = this.tmpNdcA.y * 0.5 + 0.5;
      const uB = this.tmpNdcB.x * 0.5 + 0.5;
      const vB = this.tmpNdcB.y * 0.5 + 0.5;

      // Skip plumes completely outside padded viewport bounds
      const minU = Math.min(uA, uB);
      const maxU = Math.max(uA, uB);
      const minV = Math.min(vA, vB);
      const maxV = Math.max(vA, vB);
      if (maxU < -0.25 || minU > 1.25 || maxV < -0.25 || minV > 1.25) continue;

      // Perspective screen-space plume cone widths (UV-Y units)
      const radStartUv = THREE.MathUtils.clamp((baseRad * focalScaleY) / Math.max(1.2, zA), 0.008, 0.16);
      const radEndUv = THREE.MathUtils.clamp(
        (baseRad * (2.5 + 0.48 * abStage) * focalScaleY) / Math.max(1.2, zB),
        0.018,
        0.30,
      );

      // Distance attenuation: full shimmer within ~28 m, tapering cleanly by 110 m
      const camDist = Math.max(1.5, zA);
      const distGain = (1 - THREE.MathUtils.smoothstep(camDist, 24, 115)) * THREE.MathUtils.smoothstep(camDist, 1.2, 4.0);
      // Refraction amplitude: +-1.5 px (dry cruise) to +-4.0 px (full Stage-3 AB up close)
      const pixelAmp = (1.5 + 2.5 * THREE.MathUtils.clamp(power, 0, 1)) * airFactor * distGain;
      if (pixelAmp < 0.08) continue;

      const plumeUniform = (written === 0 ? this.material.uniforms.uPlume0.value : this.material.uniforms.uPlume1.value) as THREE.Vector4;
      const paramUniform = (written === 0 ? this.material.uniforms.uParams0.value : this.material.uniforms.uParams1.value) as THREE.Vector4;

      plumeUniform.set(uA, vA, uB, vB);
      paramUniform.set(radStartUv, radEndUv, pixelAmp, speedAdvect);
      written++;
    }

    this.activePlumeCount = written;
    this.material.uniforms.uPlumeCount.value = written;
    this.material.uniforms.uChromaticPx.value = abStage >= 1 ? (0.14 + 0.08 * abStage) * airFactor : 0;
    this.enabled = written > 0;
    return this.enabled;
  }

  public render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.material.uniforms.tDiffuse.value = readBuffer.texture;
    if (this.renderToScreen) {
      renderer.setRenderTarget(null);
    } else {
      renderer.setRenderTarget(writeBuffer);
      if (this.clear) renderer.clear();
    }
    this.fsQuad.render(renderer);
  }

  public dispose(): void {
    this.material.dispose();
    this.fsQuad.dispose();
  }
}
