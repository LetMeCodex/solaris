import * as THREE from 'three';
import { perf } from './Performance';
import { warpOutputNdcToSceneNdc, warpSceneNdcToOutputNdc } from '../flight/LensOptics';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { FullScreenQuad, Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { VolumetricCloudPass } from './VolumetricClouds';
import { AutoExposurePass, ColorGradeShader, applyFilmLookPreset, type FilmLookPreset } from './AutoExposure';
import { HelmetShader } from './HelmetVisor';
import { DepthTapPass, GodRaysPass } from './GodRays';
import { TakramLensFlarePass, type TakramLensFlareOptions } from './TakramLensFlarePass';

export { TakramLensFlarePass, TakramLensFlarePass as OpticalFlarePass };
export type { TakramLensFlareOptions, FilmLookPreset };

/** Number of progressive mip levels in the Jimenez / COD:AW bloom pyramid. */
export const BLOOM_MIP_LEVELS = 6;

const FULLSCREEN_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

/**
 * Physically-based 6-level Karis-averaged Mipmap Bloom (Jorge Jimenez / COD:AW SIGGRAPH 2014,
 * LearnOpenGL / pmndrs/postprocessing MipmapBlurPass architecture).
 *
 * - Operates strictly in linear `HalfFloatType` (RGBA16F) HDR before AgX tone mapping.
 * - Level 0 applies a physical soft-knee HDR threshold (>= 1.05) + 13-tap Karis average
 *   (`1 / (1 + luma)` per 2x2 sub-quad) to eliminate sub-pixel specular firefly shimmer.
 * - Levels 1..5 use exact 13-tap Jimenez tent-weighted downsampling.
 * - Upsampling uses a 9-tap 3x3 tent filter with energy-conserving mip scatter so ONLY true
 *   HDR peaks (Sun, golden spine speculars, afterburner plumes, lightning veins) bloom while
 *   blue skies, cumulus clouds, and canyon terrain remain razor-sharp with zero milky veil.
 */
export class MipmapBloomPass extends Pass {
  public strength: number;
  public radius: number;
  public threshold: number;
  public knee: number;
  public readonly levels: number = BLOOM_MIP_LEVELS;

  private readonly texType: THREE.TextureDataType;
  private downMips: THREE.WebGLRenderTarget[] = [];
  private upMips: THREE.WebGLRenderTarget[] = [];
  private prefilterMat: THREE.ShaderMaterial;
  private downsampleMat: THREE.ShaderMaterial;
  private upsampleMat: THREE.ShaderMaterial;
  private compositeMat: THREE.ShaderMaterial;
  private prefilterQuad: FullScreenQuad;
  private downsampleQuad: FullScreenQuad;
  private upsampleQuad: FullScreenQuad;
  private compositeQuad: FullScreenQuad;
  private mipWidths: number[] = [];
  private mipHeights: number[] = [];

  constructor(
    resolution: THREE.Vector2,
    strength = 0.24,
    radius = 0.56,
    threshold = 1.15,
    knee = 0.45,
    texType: THREE.TextureDataType = THREE.HalfFloatType,
  ) {
    super();
    this.needsSwap = true;
    this.strength = strength;
    this.radius = radius;
    this.threshold = threshold;
    this.knee = knee;
    this.texType = texType;

    const rtOpts: THREE.RenderTargetOptions = {
      type: this.texType,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    };

    for (let i = 0; i < this.levels; i++) {
      this.downMips.push(new THREE.WebGLRenderTarget(1, 1, rtOpts));
      if (i < this.levels - 1) {
        this.upMips.push(new THREE.WebGLRenderTarget(1, 1, rtOpts));
      }
      this.mipWidths.push(1);
      this.mipHeights.push(1);
    }

    this.prefilterMat = new THREE.ShaderMaterial({
      uniforms: {
        tSrc: { value: null as THREE.Texture | null },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
        uThreshold: { value: this.threshold },
        uKnee: { value: this.knee },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tSrc;
        uniform vec2 uTexelSize;
        uniform float uThreshold;
        uniform float uKnee;
        varying vec2 vUv;

        float luma(vec3 c) {
          return dot(c, vec3(0.2126, 0.7152, 0.0722));
        }

        // Physical soft-knee HDR prefilter: passes only peaks above uThreshold without harsh clipping steps
        vec3 prefilter(vec3 c) {
          vec3 safe = max(c, vec3(0.0));
          float br = max(safe.r, max(safe.g, safe.b));
          float k = max(uKnee, 1e-4);
          float soft = clamp(br - uThreshold + k, 0.0, 2.0 * k);
          soft = (soft * soft) / (4.0 * k);
          float contrib = max(soft, br - uThreshold) / max(br, 1e-5);
          return safe * max(contrib, 0.0);
        }

        vec3 karisGroup(vec3 c0, vec3 c1, vec3 c2, vec3 c3) {
          vec3 avg = (c0 + c1 + c2 + c3) * 0.25;
          float w = 1.0 / (1.0 + luma(avg));
          return avg * w;
        }

        float karisWeight(vec3 c0, vec3 c1, vec3 c2, vec3 c3) {
          vec3 avg = (c0 + c1 + c2 + c3) * 0.25;
          return 1.0 / (1.0 + luma(avg));
        }

        void main() {
          float x = uTexelSize.x;
          float y = uTexelSize.y;

          // 13-tap Jorge Jimenez / COD:AW pattern
          vec3 a = prefilter(texture2D(tSrc, vUv + vec2(-2.0 * x,  2.0 * y)).rgb);
          vec3 b = prefilter(texture2D(tSrc, vUv + vec2( 0.0,      2.0 * y)).rgb);
          vec3 c = prefilter(texture2D(tSrc, vUv + vec2( 2.0 * x,  2.0 * y)).rgb);

          vec3 d = prefilter(texture2D(tSrc, vUv + vec2(-2.0 * x,  0.0    )).rgb);
          vec3 e = prefilter(texture2D(tSrc, vUv).rgb);
          vec3 f = prefilter(texture2D(tSrc, vUv + vec2( 2.0 * x,  0.0    )).rgb);

          vec3 g = prefilter(texture2D(tSrc, vUv + vec2(-2.0 * x, -2.0 * y)).rgb);
          vec3 h = prefilter(texture2D(tSrc, vUv + vec2( 0.0,     -2.0 * y)).rgb);
          vec3 i = prefilter(texture2D(tSrc, vUv + vec2( 2.0 * x, -2.0 * y)).rgb);

          vec3 j = prefilter(texture2D(tSrc, vUv + vec2(-x,  y)).rgb);
          vec3 k = prefilter(texture2D(tSrc, vUv + vec2( x,  y)).rgb);
          vec3 l = prefilter(texture2D(tSrc, vUv + vec2(-x, -y)).rgb);
          vec3 m = prefilter(texture2D(tSrc, vUv + vec2( x, -y)).rgb);

          // 5 overlapping 2x2 sub-quads with Karis average (eliminates sub-pixel specular fireflies)
          vec3 g0 = karisGroup(j, k, l, m) * 0.5;
          vec3 g1 = karisGroup(a, b, d, e) * 0.125;
          vec3 g2 = karisGroup(b, c, e, f) * 0.125;
          vec3 g3 = karisGroup(d, e, g, h) * 0.125;
          vec3 g4 = karisGroup(e, f, h, i) * 0.125;

          float wSum = karisWeight(j, k, l, m) * 0.5
                     + karisWeight(a, b, d, e) * 0.125
                     + karisWeight(b, c, e, f) * 0.125
                     + karisWeight(d, e, g, h) * 0.125
                     + karisWeight(e, f, h, i) * 0.125;

          vec3 outCol = (g0 + g1 + g2 + g3 + g4) / max(wSum, 1e-5);
          gl_FragColor = vec4(max(outCol, vec3(0.0)), 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false,
    });

    this.downsampleMat = new THREE.ShaderMaterial({
      uniforms: {
        tSrc: { value: null as THREE.Texture | null },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tSrc;
        uniform vec2 uTexelSize;
        varying vec2 vUv;

        void main() {
          float x = uTexelSize.x;
          float y = uTexelSize.y;

          // 13-tap COD:AW tent-weighted downsample (weights sum to 1.0 exactly)
          vec3 a = texture2D(tSrc, vUv + vec2(-2.0 * x,  2.0 * y)).rgb;
          vec3 b = texture2D(tSrc, vUv + vec2( 0.0,      2.0 * y)).rgb;
          vec3 c = texture2D(tSrc, vUv + vec2( 2.0 * x,  2.0 * y)).rgb;

          vec3 d = texture2D(tSrc, vUv + vec2(-2.0 * x,  0.0    )).rgb;
          vec3 e = texture2D(tSrc, vUv).rgb;
          vec3 f = texture2D(tSrc, vUv + vec2( 2.0 * x,  0.0    )).rgb;

          vec3 g = texture2D(tSrc, vUv + vec2(-2.0 * x, -2.0 * y)).rgb;
          vec3 h = texture2D(tSrc, vUv + vec2( 0.0,     -2.0 * y)).rgb;
          vec3 i = texture2D(tSrc, vUv + vec2( 2.0 * x, -2.0 * y)).rgb;

          vec3 j = texture2D(tSrc, vUv + vec2(-x,  y)).rgb;
          vec3 k = texture2D(tSrc, vUv + vec2( x,  y)).rgb;
          vec3 l = texture2D(tSrc, vUv + vec2(-x, -y)).rgb;
          vec3 m = texture2D(tSrc, vUv + vec2( x, -y)).rgb;

          vec3 col = e * 0.125;
          col += (a + c + g + i) * 0.03125;
          col += (b + d + f + h) * 0.0625;
          col += (j + k + l + m) * 0.125;
          gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false,
    });

    this.upsampleMat = new THREE.ShaderMaterial({
      uniforms: {
        tLow: { value: null as THREE.Texture | null },
        tHigh: { value: null as THREE.Texture | null },
        uFilterRadius: { value: new THREE.Vector2(1, 1) },
        uScatter: { value: 0.62 },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tLow;
        uniform sampler2D tHigh;
        uniform vec2 uFilterRadius;
        uniform float uScatter;
        varying vec2 vUv;

        void main() {
          float x = uFilterRadius.x;
          float y = uFilterRadius.y;

          // 9-tap 3x3 tent filter: [1 2 1; 2 4 2; 1 2 1] / 16
          vec3 a = texture2D(tLow, vUv + vec2(-x,  y)).rgb;
          vec3 b = texture2D(tLow, vUv + vec2( 0., y)).rgb;
          vec3 c = texture2D(tLow, vUv + vec2( x,  y)).rgb;

          vec3 d = texture2D(tLow, vUv + vec2(-x,  0.)).rgb;
          vec3 e = texture2D(tLow, vUv).rgb;
          vec3 f = texture2D(tLow, vUv + vec2( x,  0.)).rgb;

          vec3 g = texture2D(tLow, vUv + vec2(-x, -y)).rgb;
          vec3 h = texture2D(tLow, vUv + vec2( 0.,-y)).rgb;
          vec3 i = texture2D(tLow, vUv + vec2( x, -y)).rgb;

          vec3 upsampled = (e * 4.0 + (b + d + f + h) * 2.0 + (a + c + g + i)) * (1.0 / 16.0);
          vec3 high = texture2D(tHigh, vUv).rgb;
          // Energy-conserving mip scatter blend (pmndrs/postprocessing MipmapBlurPass)
          vec3 outCol = mix(high, upsampled, uScatter);
          gl_FragColor = vec4(max(outCol, vec3(0.0)), 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false,
    });

    this.compositeMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null as THREE.Texture | null },
        tBloom: { value: null as THREE.Texture | null },
        uStrength: { value: this.strength },
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tBloom;
        uniform float uStrength;
        varying vec2 vUv;

        void main() {
          vec4 base = texture2D(tDiffuse, vUv);
          vec3 bloom = texture2D(tBloom, vUv).rgb;
          gl_FragColor = vec4(max(base.rgb + bloom * uStrength, vec3(0.0)), base.a);
        }
      `,
      depthTest: false,
      depthWrite: false,
    });

    this.prefilterQuad = new FullScreenQuad(this.prefilterMat);
    this.downsampleQuad = new FullScreenQuad(this.downsampleMat);
    this.upsampleQuad = new FullScreenQuad(this.upsampleMat);
    this.compositeQuad = new FullScreenQuad(this.compositeMat);

    this.setSize(resolution.x, resolution.y);
  }

  public setSize(width: number, height: number): void {
    let w = Math.max(2, Math.round(width));
    let h = Math.max(2, Math.round(height));
    for (let i = 0; i < this.levels; i++) {
      w = Math.max(1, Math.floor(w / 2));
      h = Math.max(1, Math.floor(h / 2));
      this.mipWidths[i] = w;
      this.mipHeights[i] = h;
      this.downMips[i].setSize(w, h);
      if (i < this.levels - 1) {
        this.upMips[i].setSize(w, h);
      }
    }
  }

  public render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    renderer.autoClear = false;

    const effStrength = Math.max(0, this.strength);
    if (effStrength <= 0.0005) {
      this.compositeMat.uniforms.tDiffuse.value = readBuffer.texture;
      this.compositeMat.uniforms.tBloom.value = this.upMips[0].texture;
      this.compositeMat.uniforms.uStrength.value = 0;
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this.compositeQuad.render(renderer);
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
      return;
    }

    // 1. Level 0: Soft-knee HDR prefilter + 13-tap Karis-averaged downsample
    this.prefilterMat.uniforms.tSrc.value = readBuffer.texture;
    this.prefilterMat.uniforms.uTexelSize.value.set(
      1 / Math.max(1, readBuffer.width),
      1 / Math.max(1, readBuffer.height),
    );
    this.prefilterMat.uniforms.uThreshold.value = Math.max(0.5, this.threshold);
    this.prefilterMat.uniforms.uKnee.value = Math.max(0.05, this.knee);
    renderer.setRenderTarget(this.downMips[0]);
    this.prefilterQuad.render(renderer);

    // 2. Levels 1..5: Progressive 13-tap COD:AW downsample
    for (let i = 1; i < this.levels; i++) {
      this.downsampleMat.uniforms.tSrc.value = this.downMips[i - 1].texture;
      this.downsampleMat.uniforms.uTexelSize.value.set(
        1 / Math.max(1, this.mipWidths[i - 1]),
        1 / Math.max(1, this.mipHeights[i - 1]),
      );
      renderer.setRenderTarget(this.downMips[i]);
      this.downsampleQuad.render(renderer);
    }

    // 3. Levels 4..0: Progressive 9-tap tent upsample with energy-conserving mip scatter
    const scatter = THREE.MathUtils.clamp(0.32 + this.radius * 0.56, 0.28, 0.84);
    const filterScale = THREE.MathUtils.clamp(0.75 + this.radius * 0.85, 0.65, 1.65);
    this.upsampleMat.uniforms.uScatter.value = scatter;

    for (let i = this.levels - 2; i >= 0; i--) {
      const lowTex = i === this.levels - 2 ? this.downMips[this.levels - 1].texture : this.upMips[i + 1].texture;
      this.upsampleMat.uniforms.tLow.value = lowTex;
      this.upsampleMat.uniforms.tHigh.value = this.downMips[i].texture;
      this.upsampleMat.uniforms.uFilterRadius.value.set(
        filterScale / Math.max(1, this.mipWidths[i + 1]),
        filterScale / Math.max(1, this.mipHeights[i + 1]),
      );
      renderer.setRenderTarget(this.upMips[i]);
      this.upsampleQuad.render(renderer);
    }

    // 4. Linear HDR additive composite (no midtone washout, preserves AgX highlight rolloff)
    this.compositeMat.uniforms.tDiffuse.value = readBuffer.texture;
    this.compositeMat.uniforms.tBloom.value = this.upMips[0].texture;
    this.compositeMat.uniforms.uStrength.value = effStrength;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.compositeQuad.render(renderer);

    renderer.autoClear = prevAutoClear;
    renderer.setRenderTarget(prevTarget);
  }

  public dispose(): void {
    for (const rt of this.downMips) rt.dispose();
    for (const rt of this.upMips) rt.dispose();
    this.prefilterMat.dispose();
    this.downsampleMat.dispose();
    this.upsampleMat.dispose();
    this.compositeMat.dispose();
    this.prefilterQuad.dispose();
    this.downsampleQuad.dispose();
    this.upsampleQuad.dispose();
    this.compositeQuad.dispose();
  }
}

/**
 * AMD FidelityFX Contrast Adaptive Sharpening (CAS) — final display-space clarity stage.
 * Uses the authentic 3x3 cross + diagonal luma neighborhood with soft-min/soft-max contrast
 * adaptation so flat/soft regions (terrain canyons, clouds, livery micro-relief) sharpen to
 * razor-crisp 8K clarity while high-contrast silhouettes (wing edges, HUD lines) get zero halos.
 */
export const CasSharpenShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uSharpness: { value: 0.52 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uSharpness;
    varying vec2 vUv;

    void main() {
      vec4 center = texture2D(tDiffuse, vUv);
      float sharp = clamp(uSharpness, 0.0, 1.0);
      if (sharp <= 0.001) {
        gl_FragColor = center;
        return;
      }

      vec2 px = 1.0 / max(uResolution, vec2(1.0));
      // 3x3 FidelityFX CAS neighborhood:
      // a b c
      // d e f
      // g h i
      vec3 e = center.rgb;
      vec3 b = texture2D(tDiffuse, vUv + vec2( 0.0,  px.y)).rgb;
      vec3 h = texture2D(tDiffuse, vUv + vec2( 0.0, -px.y)).rgb;
      vec3 d = texture2D(tDiffuse, vUv + vec2(-px.x,  0.0)).rgb;
      vec3 f = texture2D(tDiffuse, vUv + vec2( px.x,  0.0)).rgb;
      vec3 a = texture2D(tDiffuse, vUv + vec2(-px.x,  px.y)).rgb;
      vec3 c = texture2D(tDiffuse, vUv + vec2( px.x,  px.y)).rgb;
      vec3 g = texture2D(tDiffuse, vUv + vec2(-px.x, -px.y)).rgb;
      vec3 i = texture2D(tDiffuse, vUv + vec2( px.x, -px.y)).rgb;

      // Soft min and max (cross + full 3x3 average) — AMD FidelityFX CAS exact formulation
      vec3 mnCross = min(min(min(d, e), min(f, b)), h);
      vec3 mnFull = min(mnCross, min(min(a, c), min(g, i)));
      vec3 mn = mnCross + mnFull;

      vec3 mxCross = max(max(max(d, e), max(f, b)), h);
      vec3 mxFull = max(mxCross, max(max(a, c), max(g, i)));
      vec3 mx = mxCross + mxFull;

      // Adaptive contrast shaping: dampens strongly on already-hard edges (zero halos/ringing)
      vec3 rcpM = 1.0 / max(mx, vec3(1e-4));
      vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) * rcpM, 0.0, 1.0));

      // AMD CAS peak knob: -1 / mix(8.0, 5.0, sharpness)
      float peak = -1.0 / mix(8.0, 5.0, sharp);
      vec3 w = amp * peak;
      vec3 rcpWeight = 1.0 / (1.0 + 4.0 * w);

      vec3 sharpened = clamp((e + (b + d + f + h) * w) * rcpWeight, 0.0, 1.0);
      // Local min/max neighborhood clamp guarantees zero overshoot/ringing halos
      sharpened = clamp(sharpened, mnCross, mxCross);
      gl_FragColor = vec4(sharpened, center.a);
    }
  `,
};

/** Dedicated final display-space AMD FidelityFX CAS pass. */
export class CasSharpenPass extends ShaderPass {
  constructor(sharpness = 0.52) {
    super(CasSharpenShader);
    this.uniforms.uSharpness.value = THREE.MathUtils.clamp(sharpness, 0, 1);
  }

  public setSharpness(sharpness: number): void {
    this.uniforms.uSharpness.value = THREE.MathUtils.clamp(sharpness, 0, 1);
    this.enabled = this.uniforms.uSharpness.value > 0.001;
  }

  public getSharpness(): number {
    return this.uniforms.uSharpness.value as number;
  }

  public setSize(width: number, height: number): void {
    this.uniforms.uResolution.value.set(Math.max(1, width), Math.max(1, height));
  }
}

/**
 * Ground-truth ambient occlusion for the overlay (the jet and its cockpit): soft darkening where
 * surfaces crowd each other, the contact shading ray tracing would give. Only solid meshes count:
 * glass, flames, sprites and full-screen layers (userData.noAO) are hidden from its depth pass.
 */
class OverlayAOPass extends GTAOPass {
  private hidden: THREE.Object3D[] = [];
  private aoScene: THREE.Scene;

  constructor(scene: THREE.Scene, camera: THREE.Camera, width: number, height: number) {
    super(scene, camera, width, height);
    this.aoScene = scene;
  }

  public setTarget(scene: THREE.Scene, camera: THREE.Camera): void {
    this.aoScene = scene;
    this.scene = scene;
    this.camera = camera;
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget, deltaTime?: number, maskActive?: boolean): void {
    this.hidden.length = 0;
    this.aoScene.traverseVisible((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | undefined;
      if ((o as THREE.Sprite).isSprite || o.userData.noAO || ((o as THREE.Mesh).isMesh && m && (m.transparent || m.blending === THREE.AdditiveBlending))) {
        this.hidden.push(o);
      }
    });
    for (const o of this.hidden) o.visible = false;
    try {
      super.render(renderer, writeBuffer, readBuffer, deltaTime ?? 0, maskActive ?? false);
    } finally {
      for (const o of this.hidden) o.visible = true;
    }
  }
}

/**
 * A second scene drawn over the world before bloom and tone mapping, with its own camera and a
 * fresh depth buffer: the jet in metres beside worlds thousands of km across (see JetController).
 */
class OverlayPass extends Pass {
  public scene: THREE.Scene | null = null;
  public camera: THREE.Camera | null = null;

  constructor() {
    super();
    this.needsSwap = false;
    this.enabled = false;
  }

  render(renderer: THREE.WebGLRenderer, _writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    if (!this.scene || !this.camera) return;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.renderToScreen ? null : readBuffer);
    renderer.clearDepth();
    renderer.render(this.scene, this.camera);
    renderer.autoClear = autoClear;
  }
}

export type LensProfileName = 'cinematic' | 'fisheye' | 'clean';

/**
 * Optical character of the observation camera. Every effect here is a real-camera property:
 *  - distortion:   barrel distortion of a wide lens (k of r_src = r(1 + k r²)/(1 + k))
 *  - fisheyeMask:  radius of a circular image circle (vertical half-heights), 0 = full frame
 *  - chromatic:    lateral chromatic aberration growing with r²
 *  - edgeBlur:     off-axis softness (field curvature), in pixels at the corners
 *  - vignette:     natural light fall-off towards the corners
 *  - grain:        sensor / film grain amplitude in display space
 *  - shutter:      fraction of the frame time the shutter is open (motion blur of camera turns)
 *  - bloom*:       energy-conserving HDR glare from sources brighter than the sensor's white point
 */
export interface LensProfile {
  name: LensProfileName;
  label: string;
  distortion: number;
  fisheyeMask: number;
  chromatic: number;
  edgeBlur: number;
  vignette: number;
  grain: number;
  shutter: number;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
}

export const LENS_PROFILES: Record<LensProfileName, LensProfile> = {
  cinematic: {
    name: 'cinematic',
    label: 'Cinematic',
    distortion: 0.010,
    fisheyeMask: 0,
    chromatic: 0.00040,
    edgeBlur: 0.0,
    vignette: 0.12,
    grain: 0.0018,
    shutter: 0,
    bloomStrength: 0.24,
    bloomRadius: 0.56,
    bloomThreshold: 1.18,
  },
  fisheye: {
    name: 'fisheye',
    label: 'Fisheye',
    distortion: 0.52,
    fisheyeMask: 1.12,
    chromatic: 0.0055,
    edgeBlur: 3.6,
    vignette: 0.56,
    grain: 0.024,
    shutter: 0,
    bloomStrength: 0.40,
    bloomRadius: 0.65,
    bloomThreshold: 1.05,
  },
  clean: {
    name: 'clean',
    label: 'Clean',
    distortion: 0,
    fisheyeMask: 0,
    chromatic: 0,
    edgeBlur: 0,
    vignette: 0,
    grain: 0,
    shutter: 0,
    bloomStrength: 0,
    bloomRadius: 0,
    bloomThreshold: 1.15,
  },
};

export const LENS_ORDER: LensProfileName[] = ['cinematic', 'fisheye', 'clean'];

/**
 * Output pixel → source pixel mapping shared by the shader and by click picking.
 * `p` is in "vertical half-height" units: x ∈ [−aspect, aspect], y ∈ [−1, 1].
 */
export function lensSourcePoint(px: number, py: number, aspect: number, k: number): [number, number] {
  if (k === 0) return [px, py];
  const r2 = (px * px + py * py) / (aspect * aspect + 1.0); // 1 at the corners
  const s = (1.0 + k * r2) / (1.0 + k);
  return [px * s, py * s];
}

const LensShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uDistortion: { value: 0 },
    uFisheyeMask: { value: 0 },
    uChromatic: { value: 0 },
    uEdgeBlur: { value: 0 },
    uVignette: { value: 0 },
    uGrain: { value: 0 },
    uShutter: { value: 0 },
    uCurrInvViewProj: { value: new THREE.Matrix4() },
    uPrevViewProj: { value: new THREE.Matrix4() },
    uProj: { value: 0 },
    uProjK: { value: 1 },
    uProjR0: { value: 0.6 },
    uProjA: { value: 0 },
    uSrcTan: { value: 1 },
    uLensK1: { value: 0 },
    uFlightLens: { value: false },
    uLensK2: { value: 0 },
    uGrey: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uProj;
    uniform float uProjK;
    uniform float uProjR0;
    uniform float uProjA;
    uniform float uSrcTan;
    uniform float uLensK1;
    uniform bool uFlightLens;
    uniform float uLensK2;
    uniform float uGrey;
    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uDistortion;
    uniform float uFisheyeMask;
    uniform float uChromatic;
    uniform float uEdgeBlur;
    uniform float uVignette;
    uniform float uGrain;
    uniform float uShutter;
    uniform mat4 uCurrInvViewProj;
    uniform mat4 uPrevViewProj;
    varying vec2 vUv;

    float hash(vec2 p) {
      vec3 q = fract(vec3(p.xyx) * 0.1031);
      q += dot(q, q.yzx + 33.33);
      return fract((q.x + q.y) * q.z);
    }

    // Lateral chromatic aberration: red focuses slightly outside, blue slightly inside
    vec3 sampleChromatic(vec2 uv, vec2 dir, float amount) {
      float r = texture2D(tDiffuse, clamp(uv + dir * amount, vec2(0.0), vec2(1.0))).r;
      float g = texture2D(tDiffuse, uv).g;
      float b = texture2D(tDiffuse, clamp(uv - dir * amount, vec2(0.0), vec2(1.0))).b;
      return vec3(r, g, b);
    }

    void main() {
      float aspect = max(0.25, uResolution.x / max(1.0, uResolution.y));
      vec2 p = (vUv - 0.5) * vec2(aspect, 1.0) * 2.0;
      float r2 = dot(p, p) / (aspect * aspect + 1.0);

      // 1. Projection: unified rectangular polynomial in flight (exact 4-corner fill), or legacy profile warp
      vec2 ps;
      if (uFlightLens) {
        ps = p * (1.0 + uLensK1 * r2 + uLensK2 * r2 * r2) / max(1e-4, 1.0 + uLensK1 + uLensK2);
      } else {
        vec2 psBarrel = p * (1.0 + uDistortion * r2) / (1.0 + uDistortion);
        ps = psBarrel;
        if (uProj > 0.001) {
          float rho = length(p);
          float th = min(atan(uProjK * rho) + uProjA * pow(max(rho - uProjR0, 0.0), 2.0), 1.53);
          vec2 psProj = rho > 1e-5 ? p * (tan(th) / (uSrcTan * rho)) : p * (uProjK / uSrcTan);
          ps = mix(psBarrel, psProj, clamp(uProj, 0.0, 1.0));
        }
      }
      vec2 uv = ps / (vec2(aspect, 1.0) * 2.0) + 0.5;
      if (uFlightLens) {
        uv = clamp(uv, vec2(0.0), vec2(1.0));
      }

      vec2 radial = (uv - 0.5);
      float ca = uChromatic * r2;

      // 2. Rotational motion blur via view-ray re-projection (strictly bypassed when uShutter <= 0.001)
      vec3 color;
      if (uShutter > 0.001) {
        vec2 ndc = uv * 2.0 - 1.0;
        vec4 world = uCurrInvViewProj * vec4(ndc, 1.0, 1.0);
        world /= world.w;
        vec4 prevClip = uPrevViewProj * vec4(world.xyz, 1.0);
        vec2 prevUv = (prevClip.w > 0.0) ? (prevClip.xy / prevClip.w) * 0.5 + 0.5 : uv;
        vec2 velocity = (uv - prevUv) * uShutter;
        float vLen = length(velocity);
        if (vLen > 0.035) velocity *= 0.035 / vLen;

        if (length(velocity * uResolution) > 0.75) {
          color = vec3(0.0);
          const int STEPS = 14;
          float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
          for (int i = 0; i < STEPS; i++) {
            float t = (float(i) + 0.5 + jitter) / float(STEPS) - 0.5;
            color += sampleChromatic(clamp(uv + velocity * t, vec2(0.0), vec2(1.0)), radial, ca);
          }
          color /= float(STEPS);
        } else {
          color = sampleChromatic(uv, radial, ca);
        }
      } else {
        color = sampleChromatic(uv, radial, ca);
      }

      // 3. Off-axis softness: disabled in flight so all 4 corners stay razor-sharp
      float blurPx = uFlightLens ? 0.0 : uEdgeBlur * smoothstep(0.25, 1.0, r2);
      if (blurPx > 0.3) {
        vec2 texel = blurPx / uResolution;
        vec3 acc = color;
        acc += texture2D(tDiffuse, uv + vec2( 1.0,  0.0) * texel).rgb;
        acc += texture2D(tDiffuse, uv + vec2(-1.0,  0.0) * texel).rgb;
        acc += texture2D(tDiffuse, uv + vec2( 0.0,  1.0) * texel).rgb;
        acc += texture2D(tDiffuse, uv + vec2( 0.0, -1.0) * texel).rgb;
        acc += texture2D(tDiffuse, uv + vec2( 0.7,  0.7) * texel).rgb;
        acc += texture2D(tDiffuse, uv + vec2(-0.7, -0.7) * texel).rgb;
        color = acc / 7.0;
      }

      if (!uFlightLens && (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0)) color = vec3(0.0);

      // 4. Natural vignetting (cos^4-like fall-off)
      float vig = 1.0 - uVignette * smoothstep(0.15, 1.05, r2);
      color *= vig;

      // 5. Circular image circle for non-flight observatory fisheye lens only
      if (!uFlightLens && uFisheyeMask > 0.0) {
        float rho = length(p);
        color *= 1.0 - smoothstep(uFisheyeMask - 0.05, uFisheyeMask, rho);
      }

      // Signed G-effect (+G greyout/blackout, -G redout)
      if (uGrey > 0.001) {
        float rr = length(p) / aspect;
        float edge = smoothstep(mix(1.2, 0.18, uGrey), mix(1.6, 0.85, uGrey), rr);
        float l0 = dot(color, vec3(0.2126, 0.7152, 0.0722));
        color = mix(color, vec3(l0), clamp(edge * 1.6, 0.0, 1.0));
        color *= 1.0 - edge * smoothstep(0.35, 1.0, uGrey);
      } else if (uGrey < -0.001) {
        float red = clamp(-uGrey, 0.0, 1.0);
        float rr = length(p) / aspect;
        float edge = smoothstep(mix(1.15, 0.22, red), mix(1.55, 0.88, red), rr);
        color = mix(color, vec3(0.62, 0.03, 0.03), clamp(edge * red * 1.5, 0.0, 0.88));
        color *= 1.0 - edge * smoothstep(0.45, 1.0, red) * 0.45;
      }

      // 6. Subtle sensor micro-grain (triangular PDF)
      float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
      float n1 = hash(gl_FragCoord.xy + fract(uTime * 37.0) * 91.7);
      float n2 = hash(gl_FragCoord.xy + vec2(41.0, 19.0) + fract(uTime * 53.0) * 73.1);
      float n = (n1 + n2) - 1.0;
      color += n * uGrain * (0.35 + 0.65 * (1.0 - abs(luma * 2.0 - 1.0)));

      gl_FragColor = vec4(max(color, 0.0), 1.0);
    }
  `,
};

/**
 * Speed blur: a radial smear away from where the camera is heading, growing towards the edges of
 * the frame, as a fast-moving camera records the ground sweeping past (jet mode only).
 */
const SpeedBlurShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uCenter: { value: new THREE.Vector2(0.5, 0.5) },
    uStrength: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uCenter;
    uniform float uStrength;
    varying vec2 vUv;
    void main() {
      vec2 d = vUv - uCenter;
      float k = uStrength * smoothstep(0.06, 0.7, length(d));
      vec4 acc = vec4(0.0);
      float w = 0.0;
      for (int i = 0; i < 12; i++) {
        float t = float(i) / 11.0;
        float wi = 1.0 - t * 0.6;
        acc += texture2D(tDiffuse, clamp(vUv - d * k * t, vec2(0.0), vec2(1.0))) * wi;
        w += wi;
      }
      gl_FragColor = acc / w;
    }
  `,
};

/**
 * The look of an action camera (the jet's GoPro view): vivid profile, rolling-shutter jello.
 * Runs on the display-referred image, after tone mapping.
 */
const ActionCamShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uResolution: { value: new THREE.Vector2(1, 1) },
    uTime: { value: 0 },
    uVibration: { value: 0 },
    uAmount: { value: 1 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uVibration;
    uniform float uAmount;
    varying vec2 vUv;
    void main() {
      vec3 orig = texture2D(tDiffuse, vUv).rgb;
      if (uAmount < 0.001) { gl_FragColor = vec4(orig, 1.0); return; }
      vec2 uv = vUv;
      uv.x += uVibration * uAmount * 0.0018 * sin(uv.y * 14.0 + uTime * 61.0) * sin(uTime * 23.0);
      vec3 c = texture2D(tDiffuse, uv).rgb;
      // Vivid profile: gentle S-curve contrast and natural richness (final sharpening handled by AMD CAS)
      c = clamp(c, 0.0, 1.0);
      c = c * c * (3.0 - 2.0 * c) * 0.30 + c * 0.70;
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, 1.12);
      c += vec3(-0.008, 0.0, 0.012) * (1.0 - l) + vec3(0.014, 0.006, -0.008) * l;
      vec3 outCol = mix(orig, clamp(c, 0.0, 1.0), clamp(uAmount, 0.0, 1.0));
      gl_FragColor = vec4(outCol, 1.0);
    }
  `,
};

/**
 * The canopy glass, seen from inside (cockpit and GoPro views). Drawn over the world and under the
 * cockpit (which the overlay draws after), in screen space, so the glass has no mesh edges cutting
 * across the view.
 */
const CanopyShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uSun: { value: new THREE.Vector3(0.5, 0.5, 0) }, // uv, strength
    uAspect: { value: 1 },
    uSeed: { value: 0 },
    uInside: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec3 uSun;
    uniform float uAspect;
    uniform float uSeed;
    uniform float uInside;
    varying vec2 vUv;
    float h1(float n) { return fract(sin(n * 127.1 + uSeed) * 43758.5453); }
    float h2(vec2 q) { return fract(sin(dot(q, vec2(127.1, 311.7)) + uSeed) * 43758.5453); }
    float specks(vec2 q, float scale, float fill) {
      vec2 g = q * scale;
      vec2 cell = floor(g);
      vec2 f = fract(g) - 0.5;
      vec2 o = vec2(h2(cell), h2(cell + 3.1)) - 0.5;
      float rad = 0.03 + 0.07 * h2(cell + 7.7);
      float on = step(1.0 - fill, h2(cell + 11.3));
      float dist = length(f - o * 0.55);
      float disc = smoothstep(rad, rad * 0.35, dist);
      float rim = smoothstep(rad * 0.55, rad * 0.8, dist) * disc;
      return on * (disc * 0.45 + rim * 0.9);
    }
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      vec3 col = c.rgb;
      vec2 asp = vec2(uAspect, 1.0);
      vec2 p = (vUv - 0.5) * asp;
      float k = uSun.z;
      float centerClear = smoothstep(0.08, 0.52, length(p * vec2(0.75, 1.1)));
      float edge = smoothstep(0.35, 1.0, length(p * vec2(0.78, 1.18)));
      col *= mix(vec3(1.0), vec3(0.955, 0.98, 1.015), uInside);
      col += uInside * edge * vec3(0.032, 0.052, 0.085) * (0.40 + 0.60 * k);
      float arcR = length((p - vec2(0.0, -0.62)) * vec2(0.82, 1.0));
      col += uInside * exp(-(((arcR - 1.02) / 0.06) * ((arcR - 1.02) / 0.06))) * vec3(0.22, 0.32, 0.46) * 0.032;
      float dust = specks(p + 0.13, 34.0, 0.24) + 0.55 * specks(p * 1.7 + 0.71, 61.0, 0.18);
      col += uInside * dust * vec3(0.55, 0.62, 0.7) * 0.0025 * centerClear;
      if (k > 0.002) {
        vec3 sunCol = vec3(1.0, 0.90, 0.74);
        vec2 sp = (uSun.xy - 0.5) * asp;
        vec2 d = p - sp;
        float r = length(d);
        float ang = atan(d.y, d.x);
        // Subtle physical polycarbonate veiling glare localized around the Sun (real ghosts/halo
        // come from image-based TakramLensFlarePass after OverlayPass — zero synthetic rings here).
        col += sunCol * k * (exp(-r * 7.8) * 0.16 + exp(-r * 2.6) * 0.020);
        // Micro-polishing scratches localized tightly around sun glare
        float arcs = 0.0;
        for (int i = 0; i < 2; i++) {
          float freq = i == 0 ? 140.0 : 61.0;
          float band = floor(r * freq);
          float f = fract(r * freq);
          float line = 1.0 - smoothstep(0.0, 0.11, abs(f - 0.5));
          float on = step(0.76, h1(band + float(i) * 91.0));
          float centre = h1(band * 3.7 + 11.0 + float(i)) * 6.2831;
          float halfLen = 0.15 + 0.55 * h1(band * 7.1 + 5.0);
          float da = abs(mod(ang - centre + 3.14159, 6.28318) - 3.14159);
          float seg = 1.0 - smoothstep(halfLen * 0.7, halfLen, da);
          arcs += line * on * seg * (0.55 + 0.45 * h1(band + 3.0));
        }
        col += sunCol * k * arcs * (exp(-r * 9.0) + 0.14 * exp(-r * 3.2)) * 0.028;
        col += sunCol * k * dust * exp(-r * 3.5) * 0.16;
      }
      gl_FragColor = vec4(col, c.a);
    }
  `,
};

/**
 * Keeps the linear HDR picture finite before flare & mipmap bloom: NaN becomes 0 and anything
 * brighter than 30,000 is clamped so half-float arithmetic never overflows into black screens.
 */
const FiniteShader = {
  uniforms: { tDiffuse: { value: null as THREE.Texture | null } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      // Avoid isnan() (triggers ANGLE D3D11 X3577): NaN fails both >= 0 and <= 30000 comparisons
      vec3 rgb = vec3(
        c.r >= 0.0 ? (c.r <= 30000.0 ? c.r : 30000.0) : 0.0,
        c.g >= 0.0 ? (c.g <= 30000.0 ? c.g : 30000.0) : 0.0,
        c.b >= 0.0 ? (c.b <= 30000.0 ? c.b : 30000.0) : 0.0
      );
      float a = (c.a >= 0.0 && c.a <= 1.0) ? c.a : 1.0;
      gl_FragColor = vec4(rgb, a);
    }
  `,
};

/**
 * Clone Three.js FXAAShader with textureLod + single-return control flow so
 * ANGLE HLSL on Windows compiles without X3595 / X4000 shader warnings.
 */
function createCleanFxaaShader(): typeof FXAAShader {
  const frag = FXAAShader.fragmentShader
    .replace(
      'return texture( tex2D, uv );',
      'return textureLod( tex2D, uv, 0.0 );',
    )
    .replace(
      /if\s*\(\s*ShouldSkipPixel\(\s*luminance\s*\)\s*\)\s*\{\s*return Sample\(\s*tex2D,\s*uv\s*\);\s*\}([\s\S]*?)return Sample\(\s*tex2D,\s*uv\s*\);/,
      'vec4 fxaaOut = Sample( tex2D, uv );\n\t\t\tif ( !ShouldSkipPixel( luminance ) ) {\n$1\t\t\tfxaaOut = Sample( tex2D, uv );\n\t\t\t}\n\t\t\treturn fxaaOut;',
    );
  return {
    name: FXAAShader.name,
    uniforms: THREE.UniformsUtils.clone(FXAAShader.uniforms),
    vertexShader: FXAAShader.vertexShader,
    fragmentShader: frag,
  };
}

/**
 * End-to-end linear HDR (`RGBA16F` / `HalfFloatType`) optical post-processing pipeline:
 *   Scene (linear HDR) -> DepthTap -> VolumetricClouds -> AutoExposure (EV100) ->
 *   GodRays (IGN 64-tap + 3D volumetric shadowLength) -> SpeedBlur -> Canopy -> Overlay (Jet) ->
 *   OverlayAO -> [optional HeatHazePass] -> FiniteClamp -> TakramLensFlarePass (image-based HDR) ->
 *   6-Level Karis MipmapBloom -> OutputPass (AgXToneMapping + sRGB) -> Photographic AgX ColorGrade
 *   (with film look presets & anti-banding dither) -> ActionCam -> SMAA / FXAA -> LensShader ->
 *   AMD FidelityFX CAS (final 8K clarity) -> HelmetVisor.
 */
export class LensPipeline {
  public profile: LensProfile = LENS_PROFILES.cinematic;

  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private composer: EffectComposer;
  private bloomPass: MipmapBloomPass;
  private finitePass: ShaderPass;
  private lensPass: ShaderPass;
  private casPass: CasSharpenPass;
  private overlayPass = new OverlayPass();
  private fxaaPass = new ShaderPass(createCleanFxaaShader());
  /** Edge smoothing for the jet overlay: SMAA keeps single-pixel stars crisp, where FXAA smeared them. */
  private smaaPass: SMAAPass;
  private aoPass: OverlayAOPass | null = null;
  private heatHazePass: Pass | null = null;
  private actionCamPass = new ShaderPass(ActionCamShader);
  private speedBlurPass = new ShaderPass(SpeedBlurShader);
  private canopyPass = new ShaderPass(CanopyShader);
  /** The pilot's helmet and visor (GoPro view): after the lens & CAS, the closest thing to the eye. */
  private helmetPass = new ShaderPass(HelmetShader);
  /** Flight: physical EV100 auto-exposure and photographic AgX filmic grade (see AutoExposure.ts). */
  public readonly exposure = new AutoExposurePass();
  private depthTap = new DepthTapPass();
  private godRays = new GodRaysPass();
  private opticalFlare: TakramLensFlarePass;
  private gradePass = new ShaderPass(ColorGradeShader);
  private filmLook: FilmLookPreset = 'natural-agx';
  public readonly clouds = new VolumetricCloudPass(perf.cloudScale);
  private lastWarm = 0;

  private prevViewProj = new THREE.Matrix4();
  private hasPrev = false;
  private tmpView = new THREE.Matrix4();
  private tmpViewProj = new THREE.Matrix4();
  private tmpSize = new THREE.Vector2();
  private lastWidth = 0;
  private lastHeight = 0;
  private lastPixelRatio = 0;
  private lastRw = 0;
  private lastRh = 0;
  private lastAoWidth = 0;
  private lastAoHeight = 0;
  private contextLost = false;
  private readonly onContextLostBound: (e: Event) => void;
  private readonly onContextRestoredBound: () => void;
  private reducedMotion = false;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;

    const size = renderer.getSize(this.tmpSize);
    const initW = Math.max(1, Math.round(size.x));
    const initH = Math.max(1, Math.round(size.y));
    const isWebGL2 = renderer.capabilities?.isWebGL2 ?? false;
    const canHalfFloat = isWebGL2
      ? renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float')
      : renderer.extensions.has('EXT_color_buffer_half_float');
    const hdrType = canHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const target = new THREE.WebGLRenderTarget(initW, initH, {
      type: hdrType,
    });
    // The scene's depth, for volumetric clouds, EV100 metering, god rays, and optical flare occlusion
    target.depthTexture = new THREE.DepthTexture(initW, initH, isWebGL2 ? THREE.FloatType : THREE.UnsignedIntType);
    this.composer = new EffectComposer(renderer, target);
    const initPr = perf.pixelRatio(1.5, initW, initH);
    this.lastPixelRatio = initPr;
    this.composer.setPixelRatio(initPr);

    this.composer.addPass(new RenderPass(scene, camera));
    this.composer.addPass(this.depthTap);
    this.composer.addPass(this.clouds);
    // Metering sees the world and its clouds, never the cockpit (the overlay comes later)
    this.exposure.depthSource = () => this.depthTap.depth;
    this.composer.addPass(this.exposure);
    this.godRays.depthSource = () => this.depthTap.depth;
    // Wire 3D volumetric cloud shadow-length texture into GodRaysPass when VolumetricCloudPass provides it
    (this.godRays as GodRaysPass & { shadowLengthSource?: () => THREE.Texture | null }).shadowLengthSource = () =>
      (this.clouds as { getShadowLengthTexture?: () => THREE.Texture | null }).getShadowLengthTexture?.() ?? null;
    this.composer.addPass(this.godRays);
    // Speed blur smears the world only: it runs before the overlay (the jet stays sharp)
    this.speedBlurPass.enabled = false;
    this.composer.addPass(this.speedBlurPass);
    this.canopyPass.enabled = false;
    this.composer.addPass(this.canopyPass);
    this.composer.addPass(this.overlayPass);
    // Linear HDR stabilization -> Authentic Takram Image-Based HDR Lens Flare (after OverlayPass so
    // jet wings, twin vertical tails, clouds, and terrain naturally occlude and shape the optical bokeh
    // & spectral chromatic halo) -> 6-Level Karis Mipmap Bloom
    this.finitePass = new ShaderPass(FiniteShader);
    this.composer.addPass(this.finitePass);
    this.opticalFlare = new TakramLensFlarePass({ texType: hdrType });
    this.opticalFlare.depthSource = () => this.depthTap.depth;
    this.composer.addPass(this.opticalFlare);
    this.bloomPass = new MipmapBloomPass(
      new THREE.Vector2(initW, initH),
      LENS_PROFILES.cinematic.bloomStrength,
      LENS_PROFILES.cinematic.bloomRadius,
      LENS_PROFILES.cinematic.bloomThreshold,
      0.45,
      hdrType,
    );
    this.composer.addPass(this.bloomPass);
    // Tone mapping (THREE.AgXToneMapping) + linear-to-sRGB
    this.composer.addPass(new OutputPass());
    this.gradePass.enabled = false;
    this.composer.addPass(this.gradePass);
    this.actionCamPass.enabled = false;
    this.composer.addPass(this.actionCamPass);
    this.fxaaPass.enabled = false;
    this.composer.addPass(this.fxaaPass);
    this.smaaPass = new SMAAPass(initW, initH);
    this.smaaPass.enabled = false;
    this.composer.addPass(this.smaaPass);
    this.lensPass = new ShaderPass(LensShader);
    this.composer.addPass(this.lensPass);
    // Final display-space 8K clarity stage: AMD FidelityFX CAS runs AFTER SMAA & LensShader warp
    this.casPass = new CasSharpenPass(0.52);
    this.composer.addPass(this.casPass);
    this.helmetPass.enabled = false;
    this.composer.addPass(this.helmetPass);

    this.onContextLostBound = (e: Event): void => {
      e.preventDefault();
      this.contextLost = true;
      this.hasPrev = false;
    };
    this.onContextRestoredBound = (): void => {
      this.contextLost = false;
      this.hasPrev = false;
      this.lastWidth = 0;
      this.lastHeight = 0;
      this.clouds.onContextRestored();
      this.refreshResolution();
    };
    renderer.domElement?.addEventListener?.('webglcontextlost', this.onContextLostBound);
    renderer.domElement?.addEventListener?.('webglcontextrestored', this.onContextRestoredBound);

    if (typeof window !== 'undefined' && window.matchMedia) {
      this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    this.setSize(initW, initH);
    // First visit: cinematic optics on capable GPUs (clean fast-path on low tier), or saved choice.
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(LensPipeline.STORAGE_KEY);
    } catch {
      /* storage blocked */
    }
    const fallbackProfile: LensProfileName = perf.tier === 'low' ? 'clean' : 'cinematic';
    this.setProfile(saved && saved in LENS_PROFILES ? (saved as LensProfileName) : fallbackProfile);
  }

  /** Remembers the viewer's lens between visits. */
  public static readonly STORAGE_KEY = 'solaris.lens';

  /**
   * Optional linear-HDR exhaust heat-haze distortion pass hook (Phase B integration).
   * Inserts right after the jet overlay / AO and before optical flare & mipmap bloom so
   * mountains, clouds, and runways shimmer through exhaust plumes in full HDR.
   */
  public setHeatHazePass(pass: Pass | null): void {
    if (this.heatHazePass === pass) return;
    if (this.heatHazePass) {
      const oldIdx = this.composer.passes.indexOf(this.heatHazePass);
      if (oldIdx !== -1) this.composer.passes.splice(oldIdx, 1);
      this.heatHazePass = null;
    }
    if (pass) {
      const finiteIdx = this.composer.passes.indexOf(this.finitePass);
      const insertAt = finiteIdx !== -1 ? finiteIdx : this.composer.passes.indexOf(this.overlayPass) + 1;
      this.composer.insertPass(pass, Math.max(0, insertAt));
      this.heatHazePass = pass;
      if (this.lastWidth > 0 && this.lastHeight > 0) {
        const pr = Math.max(0.5, this.lastPixelRatio);
        pass.setSize?.(Math.max(1, Math.round(this.lastWidth * pr)), Math.max(1, Math.round(this.lastHeight * pr)));
      }
    }
  }

  public getHeatHazePass(): Pass | null {
    return this.heatHazePass;
  }

  /** Tune final-stage AMD FidelityFX CAS sharpness [0..1] (0 disables pass). */
  public setCasSharpness(sharpness: number): void {
    this.casPass.setSharpness(sharpness);
  }

  public getCasSharpness(): number {
    return this.casPass.getSharpness();
  }

  /** Access the 6-level Karis-averaged MipmapBloomPass instance (for telemetry/testing). */
  public getBloomPass(): MipmapBloomPass {
    return this.bloomPass;
  }

  /** Access the Takram image-based HDR lens flare pass instance (for tuning/telemetry). */
  public getOpticalFlarePass(): TakramLensFlarePass {
    return this.opticalFlare;
  }

  /** Select a photographic AgX film look preset (`natural-agx`, `agfa-precisa`, `fuji-provia`, `kodak-portra`, `golden-cinema`). */
  public setFilmLook(preset: FilmLookPreset): void {
    this.filmLook = preset;
    applyFilmLookPreset(this.gradePass.uniforms, preset);
  }

  public getFilmLook(): FilmLookPreset {
    return this.filmLook;
  }

  /** 0–1: how much of the lens character is applied (fades to a clean view over a map). */
  private effectScale = 1;

  public setEffectScale(k: number): void {
    const v = THREE.MathUtils.clamp(k, 0, 1);
    if (Math.abs(v - this.effectScale) < 1e-3) return;
    this.effectScale = v;
    this.applyProfileUniforms();
  }

  /** Optical values for a camera that brings its own lens (jet mode), or null. */
  private override: Partial<Pick<LensProfile, 'distortion' | 'fisheyeMask' | 'chromatic' | 'edgeBlur' | 'vignette' | 'grain'>> | null = null;
  private readonly effOptics = {
    distortion: 0,
    fisheyeMask: 0,
    chromatic: 0,
    edgeBlur: 0,
    vignette: 0,
    grain: 0,
  };
  private goproOpticsBlend = 0;
  private flightLensActive = false;
  private flightLensK1 = 0;
  private flightLensK2 = 0;

  private static overridesEqual(
    a: Partial<Pick<LensProfile, 'distortion' | 'fisheyeMask' | 'chromatic' | 'edgeBlur' | 'vignette' | 'grain'>> | null,
    b: Partial<Pick<LensProfile, 'distortion' | 'fisheyeMask' | 'chromatic' | 'edgeBlur' | 'vignette' | 'grain'>> | null,
  ): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
      a.distortion === b.distortion &&
      a.fisheyeMask === b.fisheyeMask &&
      a.chromatic === b.chromatic &&
      a.edgeBlur === b.edgeBlur &&
      a.vignette === b.vignette &&
      a.grain === b.grain
    );
  }

  /** Continuously blend GoPro optical signature [0..1] without frame-history resets. */
  public setGoProOpticsBlend(weight: number): void {
    const w = THREE.MathUtils.clamp(weight, 0, 1);
    if (Math.abs(w - this.goproOpticsBlend) < 1e-3) return;
    this.goproOpticsBlend = w;
    this.applyProfileUniforms();
  }

  /** Populate pre-allocated `effOptics` with zero per-frame heap allocations. */
  private resolveOptics(): typeof this.effOptics {
    const p = this.profile;
    const o = this.override;
    const e = this.effOptics;
    e.distortion = o?.distortion ?? p.distortion;
    e.fisheyeMask = o?.fisheyeMask ?? p.fisheyeMask;
    e.chromatic = o?.chromatic ?? p.chromatic;
    e.edgeBlur = o?.edgeBlur ?? p.edgeBlur;
    e.vignette = o?.vignette ?? p.vignette;
    e.grain = o?.grain ?? p.grain;
    const g = this.goproOpticsBlend;
    if (g > 0.001 && !o) {
      e.distortion = THREE.MathUtils.lerp(e.distortion, 0, g);
      e.fisheyeMask = THREE.MathUtils.lerp(e.fisheyeMask, 0, g);
      e.chromatic = THREE.MathUtils.lerp(e.chromatic, 0.00040, g);
      e.edgeBlur = THREE.MathUtils.lerp(e.edgeBlur, 0.0, g);
      e.vignette = THREE.MathUtils.lerp(e.vignette, 0.06, g);
      e.grain = THREE.MathUtils.lerp(e.grain, 0.0012, g);
    }
    return e;
  }

  /**
   * Fit a different lens for a while (null puts the chosen profile back). The composer runs
   * while an overlay is drawn, so this works with the clean profile too.
   */
  public setLensOverride(o: Partial<Pick<LensProfile, 'distortion' | 'fisheyeMask' | 'chromatic' | 'edgeBlur' | 'vignette' | 'grain'>> | null): void {
    if (LensPipeline.overridesEqual(o, this.override)) return;
    this.override = o;
    this.applyProfileUniforms();
    this.hasPrev = false;
  }

  private applyProfileUniforms(): void {
    const k = this.effectScale;
    const u = this.lensPass.uniforms;
    const opt = this.resolveOptics();
    if (this.flightLensActive) {
      // Unified flight optics: curvature comes strictly from (uLensK1, uLensK2); zero circular mask,
      // zero edge blur, zero heavy portrait vignette/grain across cinematic, clean, and fisheye profiles.
      const cleanProfile = this.profile.name === 'clean';
      u.uDistortion.value = 0;
      u.uFisheyeMask.value = 0;
      u.uEdgeBlur.value = 0;
      u.uChromatic.value = cleanProfile ? 0 : Math.min(opt.chromatic, 0.00040) * k;
      u.uVignette.value = cleanProfile ? 0 : Math.min(opt.vignette, 0.06) * (0.35 + 0.65 * k);
      u.uGrain.value = cleanProfile ? 0 : Math.min(opt.grain, 0.0012) * k;
    } else {
      u.uDistortion.value = opt.distortion * k;
      u.uFisheyeMask.value = k > 0.5 ? opt.fisheyeMask : 0;
      u.uChromatic.value = opt.chromatic * k;
      u.uEdgeBlur.value = opt.edgeBlur * k;
      u.uVignette.value = opt.vignette * (0.35 + 0.65 * k);
      u.uGrain.value = opt.grain * k;
    }
    // Physical HDR bloom threshold >= 1.05 keeps daylight sky & clouds razor-sharp with zero milky veil
    this.bloomPass.strength = this.profile.bloomStrength * k * this.bloomGain;
    this.bloomPass.threshold = Math.max(1.05, this.bloomThresholdOverride ?? this.profile.bloomThreshold);
    this.bloomPass.radius = this.profile.bloomRadius;

    if (this.hangarBloom) {
      this.bloomPass.strength = 0.20 * this.bloomGain;
      this.bloomPass.radius = 0.50;
      this.bloomPass.threshold = 1.95;
    } else if (this.overlayPass.enabled && this.profile.name === 'clean') {
      this.bloomPass.strength = 0.22 * this.bloomGain;
      this.bloomPass.radius = 0.54;
      this.bloomPass.threshold = 1.45;
    } else if (this.overlayPass.enabled && this.profile.name === 'cinematic') {
      this.bloomPass.strength = 0.26 * k * this.bloomGain;
      this.bloomPass.radius = 0.58;
      this.bloomPass.threshold = Math.max(1.05, this.bloomThresholdOverride ?? 1.18);
    }
    // Keep final AMD FidelityFX CAS active at optimal 8K clarity in flight & observatory views
    this.casPass.setSharpness(this.overlayPass.enabled ? 0.56 : 0.46 * k);
  }

  /** Enable balanced studio HDR bloom while inspecting aircraft inside Polaris Hangar. */
  private hangarBloom = false;

  public setHangarBloom(on: boolean): void {
    if (on === this.hangarBloom) return;
    this.hangarBloom = on;
    this.applyProfileUniforms();
  }

  /** User bloom control: multiplier on the profile's bloom strength (0 = off, 1 = as designed). */
  private bloomGain = 1;

  public setBloomGain(gain: number): void {
    const g = THREE.MathUtils.clamp(gain, 0, 3);
    if (g === this.bloomGain) return;
    this.bloomGain = g;
    this.applyProfileUniforms();
  }

  public getBloomGain(): number {
    return this.bloomGain;
  }

  /** Raise the bloom threshold (e.g. under a bright daytime sky) or null to use the profile's. */
  private bloomThresholdOverride: number | null = null;
  private shutterScale = 1;

  public setShutterScale(scale: number): void {
    const s = THREE.MathUtils.clamp(scale, 0, 1);
    if (Math.abs(s - this.shutterScale) < 1e-3) return;
    this.shutterScale = s;
    this.lensPass.uniforms.uShutter.value = this.reducedMotion ? 0 : this.profile.shutter * this.shutterScale;
  }

  public setBloomThreshold(t: number | null): void {
    if (t === this.bloomThresholdOverride) return;
    this.bloomThresholdOverride = t;
    this.applyProfileUniforms();
  }

  public setProfile(name: LensProfileName): void {
    this.profile = LENS_PROFILES[name];
    const u = this.lensPass.uniforms;
    u.uShutter.value = this.reducedMotion ? 0 : this.profile.shutter * this.shutterScale;
    this.applyProfileUniforms();
    this.hasPrev = false;
  }

  public cycleProfile(): LensProfileName {
    const next = LENS_ORDER[(LENS_ORDER.indexOf(this.profile.name) + 1) % LENS_ORDER.length];
    this.setProfile(next);
    return next;
  }

  public setSize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const pr = this.composerRatio(w, h);
    if (w !== this.lastWidth || h !== this.lastHeight || Math.abs(pr - this.lastPixelRatio) > 5e-3) {
      this.lastWidth = w;
      this.lastHeight = h;
      this.lastPixelRatio = pr;
      this.composer.setPixelRatio(pr);
      this.composer.setSize(w, h);
    }
    this.clouds.setAdaptiveQuality(perf.cloudScale, perf.cloudStepScale);
    this.syncAdaptivePasses();
    const rw = Math.max(1, Math.round(w * pr));
    const rh = Math.max(1, Math.round(h * pr));
    this.lensPass.uniforms.uResolution.value.set(rw, rh);
    this.casPass.setSize(rw, rh);
    this.fxaaPass.uniforms.resolution.value.set(1 / rw, 1 / rh);
    if (rw !== this.lastRw || rh !== this.lastRh) {
      this.lastRw = rw;
      this.lastRh = rh;
      this.heatHazePass?.setSize?.(rw, rh);
    }
    if (this.aoPass) {
      const aoPr = Math.min(1, pr);
      const aoW = Math.max(1, Math.round(w * aoPr));
      const aoH = Math.max(1, Math.round(h * aoPr));
      if (aoW !== this.lastAoWidth || aoH !== this.lastAoHeight) {
        this.lastAoWidth = aoW;
        this.lastAoHeight = aoH;
        this.aoPass.setSize(aoW, aoH);
      }
    }
  }

  /** Sync expensive overlay post-FX (GTAO / SMAA vs FXAA fallback) with current dynamic quality scale. */
  private syncAdaptivePasses(): void {
    const on = this.overlayPass.enabled;
    if (this.aoPass) this.aoPass.enabled = on && perf.aoEnabled;
    const useSmaa = on && perf.smaaEnabled;
    this.smaaPass.enabled = useSmaa;
    this.fxaaPass.enabled = on && !useSmaa;
  }

  /** Resolution of the composer's targets: the full screen while flying, a little less otherwise. */
  private composerRatio(width?: number, height?: number): number {
    const base = this.overlayPass.enabled ? perf.pixelRatio(2, width, height) : perf.pixelRatio(1.5, width, height);
    return base * this.supersample;
  }

  private supersample = 1;

  public setSupersample(k: number): void {
    const v = THREE.MathUtils.clamp(k, 1, 2);
    if (Math.abs(v - this.supersample) < 0.01) return;
    this.supersample = v;
    this.refreshResolution();
  }

  /** Re-apply the resolution (the performance governor changed its scale). */
  public refreshResolution(): void {
    const size = this.renderer.getSize(this.tmpSize);
    this.setSize(size.x, size.y);
  }

  private projWeight = 0;

  /**
   * Set unified rectangular wide-angle flight curvature `(k1, k2)` without disturbing temporal
   * reprojection history. Pass `active = false` when returning to non-flight observatory views.
   */
  public setFlightLens(k1: number, k2: number, active = true): void {
    const activeChanged = active !== this.flightLensActive;
    this.flightLensActive = active;
    this.flightLensK1 = active ? THREE.MathUtils.clamp(k1, 0, 0.65) : 0;
    this.flightLensK2 = active ? THREE.MathUtils.clamp(k2, 0, 0.85) : 0;
    const u = this.lensPass.uniforms;
    u.uLensK1.value = this.flightLensK1;
    u.uFlightLens.value = active;
    u.uLensK2.value = this.flightLensK2;
    if (active) {
      this.projWeight = 0;
      u.uProj.value = 0;
    }
    if (activeChanged) {
      this.applyProfileUniforms();
    }
  }

  private activeRadialPoly(kOut: [number, number]): void {
    if (this.flightLensActive) {
      kOut[0] = this.flightLensK1;
      kOut[1] = this.flightLensK2;
      return;
    }
    kOut[0] = this.resolveOptics().distortion * this.effectScale;
    kOut[1] = 0;
  }

  private readonly tmpPoly: [number, number] = [0, 0];
  private readonly tmpIterNdc: [number, number] = [0, 0];

  /** Map a click in output NDC to the NDC the scene was rendered at (inverse of continuous lens warp + projection). */
  public outputToSceneNdc(x: number, y: number, aspect: number, out?: [number, number]): [number, number] {
    const dest = out ?? [0, 0];
    this.activeRadialPoly(this.tmpPoly);
    const k1 = this.tmpPoly[0];
    const k2 = this.tmpPoly[1];
    warpOutputNdcToSceneNdc(x, y, aspect, k1, k2, dest);
    if (this.flightLensActive || this.projWeight <= 0.001) return dest;
    const safeAspect = Math.max(0.25, aspect);
    const px = x * safeAspect;
    const py = y;
    const bx = dest[0] * safeAspect;
    const by = dest[1];
    const u = this.lensPass.uniforms;
    const rho = Math.hypot(px, py);
    const k = u.uProjK.value;
    const r0 = u.uProjR0.value;
    const a = u.uProjA.value;
    const srcTan = Math.max(1e-4, u.uSrcTan.value);
    const th = Math.min(Math.atan(k * rho) + a * Math.pow(Math.max(rho - r0, 0), 2), 1.53);
    const sProj = rho > 1e-5 ? Math.tan(th) / (srcTan * rho) : k / srcTan;
    const sx = bx + (px * sProj - bx) * this.projWeight;
    const sy = by + (py * sProj - by) * this.projWeight;
    dest[0] = sx / safeAspect;
    dest[1] = sy;
    return dest;
  }

  /** Where a point rendered at scene NDC appears on screen after continuous lens warp + projection (for HUD markers). */
  public sceneToOutputNdc(x: number, y: number, aspect: number, out?: [number, number]): [number, number] {
    const dest = out ?? [0, 0];
    this.activeRadialPoly(this.tmpPoly);
    const k1 = this.tmpPoly[0];
    const k2 = this.tmpPoly[1];
    if (this.flightLensActive || this.projWeight <= 0.001) {
      return warpSceneNdcToOutputNdc(x, y, aspect, k1, k2, dest);
    }
    const safeAspect = Math.max(0.25, aspect);
    let ox = x * safeAspect;
    let oy = y;
    for (let i = 0; i < 6; i++) {
      this.outputToSceneNdc(ox / safeAspect, oy, safeAspect, this.tmpIterNdc);
      ox += x * safeAspect - this.tmpIterNdc[0] * safeAspect;
      oy += y - this.tmpIterNdc[1];
    }
    dest[0] = ox / safeAspect;
    dest[1] = oy;
    return dest;
  }

  public resetTemporalHistory(): void {
    this.hasPrev = false;
  }

  /** The off-screen target the scene itself is rendered into (for shader pre-compilation). */
  public sceneTarget(): THREE.WebGLRenderTarget {
    return this.composer.readBuffer;
  }

  /** True if the output NDC point lies outside the fisheye image circle. */
  public isMasked(x: number, y: number, aspect: number): boolean {
    if (this.flightLensActive) return false;
    const mask = this.resolveOptics().fisheyeMask;
    if (mask <= 0 || this.effectScale <= 0.5) return false;
    return Math.hypot(x * aspect, y) > mask;
  }

  /**
   * Draw `scene` through `camera` over the world each frame (null to stop).
   */
  public setOverlay(scene: THREE.Scene | null, camera: THREE.Camera | null): void {
    const on = !!scene && !!camera;
    this.overlayPass.scene = scene;
    this.overlayPass.camera = camera;
    this.exposure.enabled = on;
    this.gradePass.enabled = on;
    if (!on) {
      this.godRays.enabled = false;
      this.opticalFlare.enabled = false;
    }
    const size = this.renderer.getSize(this.tmpSize);
    if (on && scene && camera && !this.aoPass && perf.settings.ao) {
      const aoPr = Math.min(1, perf.pixelRatio(1, size.x, size.y));
      this.aoPass = new OverlayAOPass(scene, camera, Math.max(1, Math.round(size.x * aoPr)), Math.max(1, Math.round(size.y * aoPr)));
      this.aoPass.updateGtaoMaterial({ radius: 0.24, distanceExponent: 1.4, thickness: 1.0, scale: 1.0, samples: 12 });
      this.aoPass.updatePdMaterial({ radius: 4, rings: 2, samples: 8 });
      this.aoPass.blendIntensity = 0.46;
      this.composer.insertPass(this.aoPass, this.composer.passes.indexOf(this.overlayPass) + 1);
    } else if (on && scene && camera && this.aoPass) {
      this.aoPass.setTarget(scene, camera);
    }
    if (on === this.overlayPass.enabled) return;
    this.overlayPass.enabled = on;
    this.syncAdaptivePasses();
    this.setSize(size.x, size.y);
    if (!on) {
      this.speedBlurPass.enabled = false;
      this.canopyPass.enabled = false;
      this.lensPass.uniforms.uProj.value = 0;
      this.lensPass.uniforms.uLensK1.value = 0;
      this.lensPass.uniforms.uFlightLens.value = false;
      this.lensPass.uniforms.uLensK2.value = 0;
      this.flightLensActive = false;
      this.flightLensK1 = 0;
      this.flightLensK2 = 0;
      this.lensPass.uniforms.uGrey.value = 0;
      this.lastWarm = 0;
    }
    this.applyProfileUniforms();
    this.hasPrev = false;
  }

  /** The action-camera look (GoPro view): accepts continuous weight [0..1] or boolean; vibration 0..1 drives jello. */
  public setActionCam(weightOrOn: boolean | number, vibration: number, timeSec: number): void {
    const amt = typeof weightOrOn === 'boolean' ? (weightOrOn ? 1 : 0) : THREE.MathUtils.clamp(weightOrOn, 0, 1);
    this.actionCamPass.enabled = amt > 0.003 && this.overlayPass.enabled;
    const u = this.actionCamPass.uniforms;
    u.uAmount.value = amt;
    u.uVibration.value = this.reducedMotion ? 0 : vibration;
    u.uTime.value = timeSec;
    const size = this.renderer.getDrawingBufferSize(this.tmpSize);
    u.uResolution.value.copy(size);
  }

  /**
   * The action-camera projection (`weightOrOn` 0..1 or boolean). `aspect` is the frame's,
   * `srcHalfFovDeg` the rendering camera's vertical half angle.
   */
  public setProjection(weightOrOn: boolean | number, aspect = 1, srcHalfFovDeg = 60): void {
    const u = this.lensPass.uniforms;
    if (this.flightLensActive) {
      this.projWeight = 0;
      u.uProj.value = 0;
      return;
    }
    const w = typeof weightOrOn === 'boolean' ? (weightOrOn ? 1 : 0) : THREE.MathUtils.clamp(weightOrOn, 0, 1);
    this.projWeight = w;
    u.uProj.value = w;
    if (w <= 0.001) return;
    const d = THREE.MathUtils.degToRad;
    const safeAspect = Math.max(0.25, aspect);
    const srcTan = Math.tan(d(THREE.MathUtils.clamp(srcHalfFovDeg, 12, 82)));
    const k = Math.tan(d(40));
    const r0 = 0.6;
    const side = Math.max(1, safeAspect);
    const corner = Math.hypot(safeAspect, 1);
    const srcSide = Math.atan(side * srcTan);
    const srcCorner = Math.atan(corner * srcTan);
    let a = Math.max(0, (Math.min(d(70), srcSide - d(2)) - Math.atan(k * side)) / Math.max(1e-3, (side - r0) ** 2));
    const thCorner = Math.atan(k * corner) + a * (corner - r0) ** 2;
    if (thCorner > srcCorner - d(1)) a = Math.max(0, (srcCorner - d(1) - Math.atan(k * corner)) / Math.max(1e-3, (corner - r0) ** 2));
    u.uProjK.value = k;
    u.uProjR0.value = r0;
    u.uProjA.value = a;
    u.uSrcTan.value = srcTan;
  }

  /** Signed G-effect: 0..+1 positive-G greyout/blackout, 0..-1 negative-G redout. */
  public setGrey(level: number): void {
    const clamped = THREE.MathUtils.clamp(level, -1, 1);
    this.lensPass.uniforms.uGrey.value = this.reducedMotion
      ? Math.sign(clamped) * Math.min(Math.abs(clamped), 0.5)
      : clamped;
  }

  /** The film grade's warmth (0 noon, 1 with the Sun on the horizon) and the clock for its grain. */
  public setGrade(warm: number, timeSec: number): void {
    this.lastWarm = THREE.MathUtils.clamp(warm, 0, 1);
    this.gradePass.uniforms.uWarm.value = this.lastWarm;
    this.gradePass.uniforms.uTime.value = timeSec;
  }

  /** God rays from the Sun at scene NDC (x, y), strength 0..1 (0 off). */
  public setGodRays(x: number, y: number, k: number, warm?: number): void {
    const size = this.renderer.getSize(this.tmpSize);
    this.godRays.enabled = this.overlayPass.enabled && k > 0.003;
    this.godRays.set(x, y, k, size.x / Math.max(1, size.y), warm ?? this.lastWarm);
  }

  /**
   * Takram image-based HDR optical lens flare (9 inverted bokeh ghosts + aspect-correct spectral
   * chromatic halo ring) for space orbit, surface horizon, and flight cameras.
   */
  public setOpticalSun(ndcX: number, ndcY: number, strength: number, warm?: number): void {
    const allowed = !this.hangarBloom && (this.overlayPass.enabled || this.profile.name !== 'clean');
    const eff = strength * this.effectScale * (this.profile.name === 'clean' && !this.overlayPass.enabled ? 0 : 1);
    if (!allowed || eff <= 0.003) {
      this.opticalFlare.enabled = false;
      return;
    }
    const size = this.renderer.getSize(this.tmpSize);
    const aspect = size.x / Math.max(1, size.y);
    this.opticalFlare.enabled = true;
    this.opticalFlare.set(ndcX, ndcY, eff, aspect, 0, warm ?? this.lastWarm);
  }

  /**
   * The helmet round the eyes (0 off .. 1), with the Sun's position (output NDC), strength for
   * the visor's smudges, and optional cloud-pass moisture [0..1] for condensation arcs.
   */
  public setHelmet(
    k: number,
    sunNdcX: number,
    sunNdcY: number,
    sunK: number,
    timeSec: number,
    cloudMoisture = 0,
  ): void {
    this.helmetPass.enabled = k > 0.001 && this.overlayPass.enabled;
    const u = this.helmetPass.uniforms;
    u.uOn.value = k;
    u.uSun.value.set(sunNdcX * 0.5 + 0.5, sunNdcY * 0.5 + 0.5, sunK);
    u.uTime.value = timeSec;
    if (u.uCloudMoisture) {
      u.uCloudMoisture.value = THREE.MathUtils.clamp(cloudMoisture, 0, 1);
    }
    const size = this.renderer.getSize(this.tmpSize);
    u.uAspect.value = size.x / Math.max(1, size.y);
  }

  /** Sunlight on the canopy (from inside): the Sun's position (output NDC) and strength 0..1 (0 off). */
  public setCanopySun(ndcX: number, ndcY: number, strength: number, inside: boolean | number = false): void {
    const inW = typeof inside === 'boolean' ? (inside ? 1 : 0) : THREE.MathUtils.clamp(inside, 0, 1);
    this.canopyPass.enabled = this.overlayPass.enabled && (inW > 0.002 || strength > 0.002);
    this.canopyPass.uniforms.uInside.value = inW;
    const u = this.canopyPass.uniforms;
    u.uSun.value.set(ndcX * 0.5 + 0.5, ndcY * 0.5 + 0.5, strength);
    const size = this.renderer.getSize(this.tmpSize);
    u.uAspect.value = size.x / Math.max(1, size.y);
  }

  public setSpeedBlur(strength: number, ndcX: number, ndcY: number): void {
    const k = this.reducedMotion ? 0 : THREE.MathUtils.clamp(strength, 0, 0.12);
    this.speedBlurPass.enabled = this.overlayPass.enabled && k > 0.002;
    this.speedBlurPass.uniforms.uStrength.value = k;
    this.speedBlurPass.uniforms.uCenter.value.set(ndcX * 0.5 + 0.5, ndcY * 0.5 + 0.5);
  }

  public render(timeSec: number): void {
    if (this.contextLost || this.renderer.getContext?.()?.isContextLost?.()) return;
    if (this.clouds.enabled) this.clouds.setView(this.camera);
    if (this.profile.name === 'clean' && !this.overlayPass.enabled) {
      this.renderer.render(this.scene, this.camera);
      this.hasPrev = false;
      return;
    }

    // Rotation-only view-projection (translation removed) for sky re-projection
    this.camera.updateMatrixWorld();
    this.tmpView.copy(this.camera.matrixWorldInverse).setPosition(0, 0, 0);
    this.tmpViewProj.multiplyMatrices(this.camera.projectionMatrix, this.tmpView);

    const u = this.lensPass.uniforms;
    u.uCurrInvViewProj.value.copy(this.tmpViewProj).invert();
    u.uPrevViewProj.value.copy(this.hasPrev ? this.prevViewProj : this.tmpViewProj);
    u.uTime.value = timeSec;

    const rSize = this.renderer.getSize(this.tmpSize);
    this.renderer.setViewport(0, 0, rSize.x, rSize.y);
    this.renderer.setScissor(0, 0, rSize.x, rSize.y);
    this.composer.render();

    this.prevViewProj.copy(this.tmpViewProj);
    this.hasPrev = true;
  }

  public dispose(): void {
    this.renderer.domElement?.removeEventListener?.('webglcontextlost', this.onContextLostBound);
    this.renderer.domElement?.removeEventListener?.('webglcontextrestored', this.onContextRestoredBound);
    this.heatHazePass = null;
    this.composer.dispose();
    this.clouds.dispose();
    this.exposure.dispose();
    this.godRays.dispose();
    this.opticalFlare.dispose();
    this.bloomPass.dispose();
    this.casPass.dispose?.();
    this.finitePass.dispose?.();
    this.lensPass.dispose?.();
  }
}
