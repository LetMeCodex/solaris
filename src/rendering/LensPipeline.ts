import * as THREE from 'three';
import { perf } from './Performance';
import { warpOutputNdcToSceneNdc, warpSceneNdcToOutputNdc } from '../flight/LensOptics';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { FullScreenQuad, Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { VolumetricCloudPass } from './VolumetricClouds';
import { AutoExposurePass, ColorGradeShader } from './AutoExposure';
import { HelmetShader } from './HelmetVisor';
import { DepthTapPass, GodRaysPass } from './GodRays';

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
 *  - bloom*:       glare from sources brighter than the sensor's white point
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
    chromatic: 0.00045,
    edgeBlur: 0.0,
    vignette: 0.14,
    grain: 0.0020,
    shutter: 0,
    bloomStrength: 0.22,
    bloomRadius: 0.34,
    bloomThreshold: 1.42,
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
    bloomStrength: 0.44,
    bloomRadius: 0.58,
    bloomThreshold: 0.95,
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
    bloomThreshold: 1,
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
      float r = texture2D(tDiffuse, uv + dir * amount).r;
      float g = texture2D(tDiffuse, uv).g;
      float b = texture2D(tDiffuse, uv - dir * amount).b;
      return vec3(r, g, b);
    }

    void main() {
      float aspect = uResolution.x / uResolution.y;
      vec2 p = (vUv - 0.5) * vec2(aspect, 1.0) * 2.0;
      float r2 = dot(p, p) / (aspect * aspect + 1.0);

      // 1. Projection. Either a barrel distortion (corners stay corners, the centre magnified), or
      //    an action camera's: rectilinear through the middle (straight lines, true proportions
      //    over the panel and the view ahead), then an angle-per-pixel that grows towards the
      //    edges, so the horizon bows harder and harder the further out it runs. The angle off
      //    axis is theta(rho) = atan(k rho) + a max(rho - r0, 0)^2; the scene was rendered
      //    rectilinear and wider, so its point for that angle is tan(theta) / tan(half fov).
      vec2 psBarrel;
      if (uFlightLens) {
        psBarrel = p * (1.0 + uLensK1 * r2 + uLensK2 * r2 * r2) / max(1e-4, 1.0 + uLensK1 + uLensK2);
      } else {
        psBarrel = p * (1.0 + uDistortion * r2) / (1.0 + uDistortion);
      }
      vec2 ps = psBarrel;
      if (uProj > 0.001) {
        float rho = length(p);
        float th = min(atan(uProjK * rho) + uProjA * pow(max(rho - uProjR0, 0.0), 2.0), 1.53);
        vec2 psProj = rho > 1e-5 ? p * (tan(th) / (uSrcTan * rho)) : p * (uProjK / uSrcTan);
        ps = mix(psBarrel, psProj, clamp(uProj, 0.0, 1.0));
      }
      vec2 uv = ps / (vec2(aspect, 1.0) * 2.0) + 0.5;

      vec2 radial = (uv - 0.5);
      float ca = uChromatic * r2;

      // 2. Rotational motion blur. Re-project this pixel's view ray with the previous frame's
      //    camera orientation: exact for the distant sky, and a tracked planet (which moves with
      //    the camera) is not smeared.
      vec2 ndc = uv * 2.0 - 1.0;
      vec4 world = uCurrInvViewProj * vec4(ndc, 1.0, 1.0);
      world /= world.w;
      vec4 prevClip = uPrevViewProj * vec4(world.xyz, 1.0);
      vec2 prevUv = (prevClip.w > 0.0) ? (prevClip.xy / prevClip.w) * 0.5 + 0.5 : uv;
      vec2 velocity = (uv - prevUv) * uShutter;
      float vLen = length(velocity);
      // Long true-scale flights swing the view fast: keep the smear short, or the taps separate
      // into visible copies (the dark Milky Way lanes turned into stepped blocks)
      if (vLen > 0.035) velocity *= 0.035 / vLen;

      vec3 color;
      if (length(velocity * uResolution) > 0.75) {
        color = vec3(0.0);
        const int STEPS = 14;
        // Per-pixel dither of the tap positions turns residual banding into fine grain
        float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
        for (int i = 0; i < STEPS; i++) {
          float t = (float(i) + 0.5 + jitter) / float(STEPS) - 0.5;
          color += sampleChromatic(uv + velocity * t, radial, ca);
        }
        color /= float(STEPS);
      } else {
        color = sampleChromatic(uv, radial, ca);
      }

      // 3. Off-axis softness: a small disc blur that grows towards the corners
      float blurPx = uEdgeBlur * smoothstep(0.25, 1.0, r2);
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

      // Samples outside the rendered frame are black (only reachable with strong distortion)
      if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) color = vec3(0.0);

      // 4. Natural vignetting (cos^4-like fall-off)
      float vig = 1.0 - uVignette * smoothstep(0.15, 1.05, r2);
      color *= vig;

      // 5. Circular image circle for the fisheye lens
      if (uFisheyeMask > 0.0) {
        float rho = length(p);
        color *= 1.0 - smoothstep(uFisheyeMask - 0.05, uFisheyeMask, rho);
      }

      // The pilot's eyes under signed G:
      //  - +G (> 0): grey-out peripheral desaturation followed by tunnel blackout
      //  - -G (< 0): arterial red-out blood wash creeping in from periphery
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

      // 6. Grain, triangular-PDF float-safe cinema response strongest in the mid-tones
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
 * Physical HDR optical lens flare: 9-tap depth+luminance occlusion around the Sun, 6-blade
 * aperture diffraction starburst, subtle horizontal anamorphic streak, and multi-coated iris
 * chromatic ghosts. Runs in linear HDR before Bloom & AgX OutputPass.
 */
class OpticalFlarePass extends Pass {
  public depthSource: () => THREE.Texture | null = () => null;
  private quad: FullScreenQuad;
  private mat: THREE.ShaderMaterial;
  // Half-size depthless buffer avoids sampling tDepth while Composer's framebuffer holds it attached
  private flareTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private addMat: THREE.ShaderMaterial;
  private addQuad: FullScreenQuad;

  constructor() {
    super();
    this.enabled = false;
    this.needsSwap = true;
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null as THREE.Texture | null },
        tDepth: { value: null as THREE.Texture | null },
        uSun: { value: new THREE.Vector3(0.5, 0.5, 0) }, // uv, strength
        uAspect: { value: 1 },
        uAnamorphic: { value: 0.45 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tDepth;
        uniform vec3 uSun;
        uniform float uAspect;
        uniform float uAnamorphic;
        varying vec2 vUv;

        void main() {
          float strength = uSun.z;
          if (strength <= 0.002) {
            gl_FragColor = vec4(0.0);
            return;
          }

          vec2 sUv = uSun.xy;
          // 9-tap solar visibility: open sky depth (>= 0.999998) OR blinding HDR photosphere
          // counts as visible; planet limbs / mountain ridges / aircraft hulls block it cleanly.
          float vis = 0.0;
          for (int i = 0; i < 9; i++) {
            vec2 off = vec2(0.0);
            if (i > 0) {
              float a = float(i - 1) * 0.78539816;
              off = vec2(cos(a) / max(uAspect, 0.5), sin(a)) * 0.013;
            }
            vec2 q = sUv + off;
            if (q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0) {
              float d = textureLod(tDepth, q, 0.0).x;
              vec3 c = textureLod(tDiffuse, q, 0.0).rgb;
              float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
              float openSky = step(0.999998, d) * smoothstep(0.15, 1.2, lum);
              float hdrSun = smoothstep(2.0, 4.0, lum);
              vis += max(openSky, hdrSun);
            }
          }
          vis /= 9.0;
          if (vis <= 0.003) {
            gl_FragColor = vec4(0.0);
            return;
          }

          // Off-screen edge fade so the flare dies gracefully as the Sun leaves frame
          vec2 edgeD = max(vec2(0.0) - sUv, sUv - vec2(1.0));
          float onScreen = 1.0 - smoothstep(0.0, 0.25, max(edgeD.x, edgeD.y));
          float k = strength * vis * onScreen;

          vec2 asp = vec2(uAspect, 1.0);
          vec2 p = (vUv - 0.5) * asp;
          vec2 sp = (sUv - 0.5) * asp;
          vec2 d = p - sp;
          float r = length(d);
          float ang = atan(d.y, d.x);

          // 1. Tight optical veil + Mie aureole glow (kept tight so horizon clouds stay crisp and high-contrast)
          vec3 sunTint = vec3(1.0, 0.94, 0.84);
          vec3 flare = sunTint * (exp(-r * 10.0) * 0.11 + exp(-r * 3.8) * 0.015);

          // 2. Crisp 6-blade Hasselblad-style aperture diffraction starburst
          float hex = pow(abs(cos(ang * 3.0 + 0.26)), 38.0) * 0.85
                    + pow(abs(cos(ang * 6.0 + 0.26)), 88.0) * 0.35;
          float coreMask = smoothstep(0.004, 0.032, r) * exp(-r * 3.8);
          flare += mix(sunTint, vec3(0.92, 0.96, 1.0), clamp(r * 2.2, 0.0, 1.0)) * hex * coreMask * 0.38;

          // 3. Restrained horizontal anamorphic lens streak (thin & spectral, never cheesy)
          float streakY = exp(-abs(d.y) * 95.0);
          float streakX = exp(-abs(d.x) * 3.2) * (1.0 - smoothstep(0.0, 0.02, abs(d.x)) * 0.3);
          vec3 streakCol = mix(vec3(0.42, 0.72, 1.0), sunTint, exp(-abs(d.x) * 8.0));
          flare += streakCol * streakY * streakX * 0.24 * uAnamorphic;

          // 4. Multi-coated optical iris ghosts along axis opposite screen center
          vec2 axis = -sp;
          for (int i = 0; i < 4; i++) {
            float fi = float(i);
            float t = 0.62 + fi * 0.48;
            float sz = (0.022 + fi * 0.016) * (0.85 + 0.15 * sin(fi * 2.1));
            vec2 gp = sp + axis * t;
            float gd = length(p - gp);
            float disc = smoothstep(sz, sz * 0.68, gd);
            float rim = exp(-pow((gd - sz * 0.92) / max(sz * 0.14, 0.002), 2.0));
            vec3 gc = i == 0 ? vec3(0.32, 0.88, 0.72)
                    : i == 1 ? vec3(0.95, 0.62, 0.28)
                    : i == 2 ? vec3(0.45, 0.68, 1.0)
                    :          vec3(0.82, 0.42, 0.96);
            flare += gc * (disc * 0.018 + rim * 0.028);
          }

          gl_FragColor = vec4(max(flare * k, vec3(0.0)), 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.mat);
    this.addMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null as THREE.Texture | null },
        tFlare: { value: this.flareTarget.texture },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        uniform sampler2D tFlare;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(tDiffuse, vUv);
          gl_FragColor = vec4(c.rgb + texture2D(tFlare, vUv).rgb, c.a);
        }
      `,
      depthTest: false,
      depthWrite: false,
    });
    this.addQuad = new FullScreenQuad(this.addMat);
  }

  public setSize(width: number, height: number): void {
    this.flareTarget.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)));
  }

  public set(ndcX: number, ndcY: number, strength: number, aspect: number, anamorphic: number): void {
    this.mat.uniforms.uSun.value.set(ndcX * 0.5 + 0.5, ndcY * 0.5 + 0.5, Math.max(0, strength));
    this.mat.uniforms.uAspect.value = aspect;
    this.mat.uniforms.uAnamorphic.value = anamorphic;
  }

  public render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.mat.uniforms.tDiffuse.value = readBuffer.texture;
    this.mat.uniforms.tDepth.value = this.depthSource() ?? readBuffer.depthTexture;
    renderer.setRenderTarget(this.flareTarget);
    this.quad.render(renderer);
    this.addMat.uniforms.tDiffuse.value = readBuffer.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.addQuad.render(renderer);
  }

  public dispose(): void {
    this.mat.dispose();
    this.quad.dispose();
    this.addMat.dispose();
    this.addQuad.dispose();
    this.flareTarget.dispose();
  }
}

/**
 * Post-processing chain of the observation camera:
 *   scene (linear HDR) → bloom → tone mapping + sRGB (OutputPass) → lens (display space).
 * The "clean" profile bypasses the chain entirely and renders straight to the screen.
 */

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
        acc += texture2D(tDiffuse, vUv - d * k * t) * wi;
        w += wi;
      }
      gl_FragColor = acc / w;
    }
  `,
};

/**
 * The look of an action camera (the jet's GoPro view): a vivid profile (strong mid-tone contrast,
 * richer colour), the crisp edges of in-camera sharpening, and rolling-shutter "jello": a small
 * sideways shear down the frame, because a CMOS sensor reads its rows one after another while the
 * airframe vibrates. Runs on the display-referred image, after tone mapping.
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
      // Rolling shutter: each row was read a little later, so vibration shears the frame
      vec2 uv = vUv;
      uv.x += uVibration * uAmount * 0.0018 * sin(uv.y * 14.0 + uTime * 61.0) * sin(uTime * 23.0);
      vec2 px = 1.0 / uResolution;
      vec3 c = texture2D(tDiffuse, uv).rgb;
      // In-camera sharpening (unsharp mask)
      vec3 blur = (texture2D(tDiffuse, uv + vec2(px.x, 0.0)).rgb + texture2D(tDiffuse, uv - vec2(px.x, 0.0)).rgb +
                   texture2D(tDiffuse, uv + vec2(0.0, px.y)).rgb + texture2D(tDiffuse, uv - vec2(0.0, px.y)).rgb) * 0.25;
      c += (c - blur) * 0.48;
      // Vivid profile: S-curve contrast and saturation, slightly cool shadows and warm highlights
      c = clamp(c, 0.0, 1.0);
      c = c * c * (3.0 - 2.0 * c) * 0.45 + c * 0.55;
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = mix(vec3(l), c, 1.18);
      c += vec3(-0.010, 0.0, 0.014) * (1.0 - l) + vec3(0.018, 0.007, -0.010) * l;
      vec3 outCol = mix(orig, clamp(c, 0.0, 1.0), clamp(uAmount, 0.0, 1.0));
      gl_FragColor = vec4(outCol, 1.0);
    }
  `,
};

/**
 * Sunlight on the canopy, seen from inside. Real transparencies carry fine polishing scratches:
 * a groove scatters light only across itself, so around the Sun the ones lying tangential to it
 * light up as thin concentric arcs, bright within ~10 degrees and fading out past 30. Dust and
 * smudges scatter forward too: a soft warm haze around the Sun. Runs on the world before the
 * cockpit overlay, so the panel, the frame and the pilot are in front of the glass, as they are.
 */
/**
 * The canopy glass, seen from inside (cockpit and GoPro views). Drawn over the world and under the
 * cockpit (which the overlay draws after), in screen space, so the glass has no mesh edges cutting
 * across the view. Modelled on cockpit footage: a cool tint and a curved sheen at the edges where
 * the canopy bends, and when the Sun is in front: veiling glare, a starburst, the fine arcs of
 * polishing scratches, dust and dried droplets lit from behind, ghost reflections along the line
 * through the centre (orange, teal, violet) and a wide halo ring.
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
    // Soft specks on a grid: dust and dried droplets (one per cell, some cells empty)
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
      // The glass itself: a crisp tint, subtle sheen at curved edges, and clear center sightline
      float edge = smoothstep(0.35, 1.0, length(p * vec2(0.78, 1.18)));
      col *= mix(vec3(1.0), vec3(0.955, 0.98, 1.015), uInside);
      col += uInside * edge * vec3(0.04, 0.065, 0.10) * (0.45 + 0.55 * k);
      float arcR = length((p - vec2(0.0, -0.62)) * vec2(0.82, 1.0));
      col += uInside * exp(-(((arcR - 1.02) / 0.06) * ((arcR - 1.02) / 0.06))) * vec3(0.22, 0.32, 0.46) * 0.038;
      // Very subtle outer dust only (forward HUD window stays razor-clear)
      float dust = specks(p + 0.13, 34.0, 0.24) + 0.55 * specks(p * 1.7 + 0.71, 61.0, 0.18);
      col += uInside * dust * vec3(0.55, 0.62, 0.7) * 0.003 * centerClear;
      if (k > 0.002) {
        vec3 sunCol = vec3(1.0, 0.93, 0.82);
        vec2 sp = (uSun.xy - 0.5) * asp;
        vec2 d = p - sp;
        float r = length(d);
        float ang = atan(d.y, d.x);
        // Veiling glare: the glass scatters a little of the Sun over everything near it
        col += sunCol * k * (exp(-r * 6.0) * 0.26 + exp(-r * 1.8) * 0.045);
        // Starburst: long rays and fine streaks
        float rays = pow(abs(cos(ang * 6.0 + 0.3)), 70.0) * 0.8 + pow(abs(cos(ang * 17.0 + 1.1)), 140.0) * 0.45;
        rays *= exp(-r * 4.6) * (0.55 + 0.45 * h2(vec2(floor(ang * 36.0), 2.0)));
        col += sunCol * k * rays * 0.11;
        // Polishing scratches localized tightly round sun glare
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
        col += sunCol * k * arcs * (exp(-r * 9.0) + 0.14 * exp(-r * 3.2)) * 0.036;
        // Dust and droplets lit from behind strictly near sun cone
        col += sunCol * k * dust * exp(-r * 3.2) * 0.22;
        // Ghosts: reflections between the glass layers, along the line through the centre
        vec2 axis = -sp;
        for (int i = 0; i < 5; i++) {
          float fi = float(i);
          float t = 0.55 + fi * 0.42 + 0.15 * h1(fi + 2.0);
          float sz = 0.025 + 0.06 * h1(fi + 9.0);
          vec2 gp = sp + axis * t * 1.15;
          float gd = length(p - gp);
          float disc = smoothstep(sz, sz * 0.7, gd);
          float ring = exp(-(((gd - sz) / (sz * 0.12)) * ((gd - sz) / (sz * 0.12))));
          vec3 gc = i == 0 ? vec3(1.0, 0.55, 0.2) : i == 1 ? vec3(0.3, 0.85, 0.95) : i == 2 ? vec3(0.75, 0.45, 1.0) : i == 3 ? vec3(1.0, 0.75, 0.35) : vec3(0.4, 1.0, 0.7);
          col += gc * k * (disc * 0.025 + ring * 0.04);
        }
        // A wide halo ring round the Sun, faintly coloured at its edge
        float halo = exp(-(((r - 0.46) / 0.03) * ((r - 0.46) / 0.03)));
        col += mix(vec3(0.5, 0.75, 1.0), vec3(1.0, 0.7, 0.45), smoothstep(0.43, 0.49, r)) * halo * k * 0.02;
      }
      gl_FragColor = vec4(col, c.a);
    }
  `,
};

/**
 * Keeps the HDR picture finite before bloom. The scene renders into a half-float buffer (largest
 * value ~65,000): enough stacked additive light (the Sun, a solar flare, its glow and halo) can
 * overflow it to infinity, and bloom's blur turns one such pixel into NaN that spreads over the
 * whole frame, a black screen. Here NaN becomes 0 and anything brighter than 30,000 is clamped.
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

export class LensPipeline {
  public profile: LensProfile = LENS_PROFILES.cinematic;

  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;
  private lensPass: ShaderPass;
  private overlayPass = new OverlayPass();
  private fxaaPass = new ShaderPass(createCleanFxaaShader());
  /** Edge smoothing for the jet overlay: SMAA keeps single-pixel stars crisp, where FXAA smeared them. */
  private smaaPass: SMAAPass;
  private aoPass: OverlayAOPass | null = null;
  private actionCamPass = new ShaderPass(ActionCamShader);
  private speedBlurPass = new ShaderPass(SpeedBlurShader);
  private canopyPass = new ShaderPass(CanopyShader);
  /** The pilot's helmet and visor (GoPro view): after the lens, the closest thing to the eye. */
  private helmetPass = new ShaderPass(HelmetShader);
  /** Volumetric clouds over Earth in jet mode (off elsewhere): reads the scene's depth. */
  /** Flight: the world metered like an action camera, and the film grade (see AutoExposure.ts). */
  public readonly exposure = new AutoExposurePass();
  private depthTap = new DepthTapPass();
  private godRays = new GodRaysPass();
  private opticalFlare = new OpticalFlarePass();
  private gradePass = new ShaderPass(ColorGradeShader);
  public readonly clouds = new VolumetricCloudPass(perf.cloudScale);

  private prevViewProj = new THREE.Matrix4();
  private hasPrev = false;
  private tmpView = new THREE.Matrix4();
  private tmpViewProj = new THREE.Matrix4();
  private tmpSize = new THREE.Vector2();
  private lastWidth = 0;
  private lastHeight = 0;
  private lastPixelRatio = 0;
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
    const target = new THREE.WebGLRenderTarget(initW, initH, {
      type: canHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    });
    // The scene's depth, for the volumetric clouds (each composer buffer gets its own copy)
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
    this.composer.addPass(this.godRays);
    this.opticalFlare.depthSource = () => this.depthTap.depth;
    this.composer.addPass(this.opticalFlare);
    // Speed blur smears the world only: it runs before the overlay (the jet stays sharp)
    this.speedBlurPass.enabled = false;
    this.composer.addPass(this.speedBlurPass);
    this.canopyPass.enabled = false;
    this.composer.addPass(this.canopyPass);
    this.composer.addPass(this.overlayPass);
    this.composer.addPass(new ShaderPass(FiniteShader));
    this.bloomPass = new UnrealBloomPass(new THREE.Vector2(initW, initH), 0.4, 0.5, 0.85);
    this.composer.addPass(this.bloomPass);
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

  /** 0–1: how much of the lens character is applied (fades to a clean view over a map). */
  private effectScale = 1;

  public setEffectScale(k: number): void {
    const v = THREE.MathUtils.clamp(k, 0, 1);
    if (Math.abs(v - this.effectScale) < 1e-3) return;
    this.effectScale = v;
    this.applyProfileUniforms();
  }

  /** Optical values for a camera that brings its own lens (jet mode's GoPro), or null. */
  private override: Partial<Pick<LensProfile, 'distortion' | 'fisheyeMask' | 'chromatic' | 'edgeBlur' | 'vignette' | 'grain'>> | null = null;
  private goproOpticsBlend = 0;
  private flightLensActive = false;
  private flightLensK1 = 0;
  private flightLensK2 = 0;

  /** Continuously blend GoPro optical signature [0..1] without frame-history resets. */
  public setGoProOpticsBlend(weight: number): void {
    const w = THREE.MathUtils.clamp(weight, 0, 1);
    if (Math.abs(w - this.goproOpticsBlend) < 1e-3) return;
    this.goproOpticsBlend = w;
    this.applyProfileUniforms();
  }

  /** The profile's optics with any camera override or continuous GoPro blend applied. */
  private optics(): LensProfile {
    const base = this.override ? { ...this.profile, ...this.override } : this.profile;
    const g = this.goproOpticsBlend;
    if (g <= 0.001 || this.override) return base;
    return {
      ...base,
      distortion: THREE.MathUtils.lerp(base.distortion, 0, g),
      fisheyeMask: THREE.MathUtils.lerp(base.fisheyeMask, 0, g),
      chromatic: THREE.MathUtils.lerp(base.chromatic, 0.00045, g),
      edgeBlur: THREE.MathUtils.lerp(base.edgeBlur, 0.0, g),
      vignette: THREE.MathUtils.lerp(base.vignette, 0.06, g),
      grain: THREE.MathUtils.lerp(base.grain, 0.0012, g),
    };
  }

  /**
   * Fit a different lens for a while (null puts the chosen profile back). The composer runs
   * while an overlay is drawn, so this works with the clean profile too.
   */
  public setLensOverride(o: Partial<Pick<LensProfile, 'distortion' | 'fisheyeMask' | 'chromatic' | 'edgeBlur' | 'vignette' | 'grain'>> | null): void {
    const same = JSON.stringify(o) === JSON.stringify(this.override);
    if (same) return;
    this.override = o;
    this.applyProfileUniforms();
    this.hasPrev = false;
  }

  private applyProfileUniforms(): void {
    const k = this.effectScale;
    const u = this.lensPass.uniforms;
    u.uDistortion.value = this.optics().distortion * k;
    u.uFisheyeMask.value = k > 0.5 ? this.optics().fisheyeMask : 0;
    u.uChromatic.value = this.optics().chromatic * k;
    u.uEdgeBlur.value = this.optics().edgeBlur * k;
    u.uVignette.value = this.optics().vignette * (0.35 + 0.65 * k);
    u.uGrain.value = this.optics().grain * k;
    // No glow over a map (bright snow and desert would bloom into haze)
    this.bloomPass.strength = this.profile.bloomStrength * k * this.bloomGain;
    this.bloomPass.threshold = this.bloomThresholdOverride ?? this.profile.bloomThreshold;
    // Over a map the terrain keeps threshold high; in Hangar or Jet Space mode, selective HDR sparks & veins shimmer
    if (this.hangarBloom) {
      this.bloomPass.strength = 0.16 * this.bloomGain;
      this.bloomPass.radius = 0.36;
      this.bloomPass.threshold = 2.38;
    } else if (this.overlayPass.enabled && this.profile.name === 'clean') {
      this.bloomPass.strength = 0.19 * this.bloomGain;
      this.bloomPass.radius = 0.38;
      this.bloomPass.threshold = 2.10; // preserve fiery crimson-gold saturation without highlight bleach
    } else if (this.overlayPass.enabled && this.profile.name === 'cinematic') {
      this.bloomPass.strength = 0.19 * k * this.bloomGain;
      this.bloomPass.radius = 0.30;
      this.bloomPass.threshold = this.bloomThresholdOverride ?? 1.56;
    }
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
    this.applyProfileUniforms();
    u.uShutter.value = this.reducedMotion ? 0 : this.profile.shutter * this.shutterScale;
    this.bloomPass.radius = this.profile.bloomRadius;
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
    this.lensPass.uniforms.uResolution.value.set(w * pr, h * pr);
    this.fxaaPass.uniforms.resolution.value.set(1 / Math.max(1, w * pr), 1 / Math.max(1, h * pr));
    if (this.aoPass) {
      const aoPr = Math.min(1, pr);
      this.aoPass.setSize(Math.max(1, Math.round(w * aoPr)), Math.max(1, Math.round(h * aoPr)));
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

  /**
   * Render the scene at more pixels than the screen has (k > 1). The GoPro needs it: its lens
   * folds a ~100 degree render into a fisheye that magnifies the centre about 1.6x, so at screen
   * resolution every pixel in the middle was stretched (soft, blocky). Supersampled, the fold
   * samples real detail.
   */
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
    this.flightLensActive = active;
    this.flightLensK1 = active ? THREE.MathUtils.clamp(k1, 0, 0.65) : 0;
    this.flightLensK2 = active ? THREE.MathUtils.clamp(k2, 0, 0.85) : 0;
    const u = this.lensPass.uniforms;
    u.uLensK1.value = this.flightLensK1;
    u.uFlightLens.value = active;
    u.uLensK2.value = this.flightLensK2;
  }

  private activeRadialPoly(kOut: [number, number]): void {
    if (this.flightLensActive) {
      kOut[0] = this.flightLensK1;
      kOut[1] = this.flightLensK2;
      return;
    }
    kOut[0] = this.optics().distortion * this.effectScale;
    kOut[1] = 0;
  }

  private readonly tmpPoly: [number, number] = [0, 0];

  /** Map a click in output NDC to the NDC the scene was rendered at (inverse of continuous lens warp + projection). */
  public outputToSceneNdc(x: number, y: number, aspect: number): [number, number] {
    this.activeRadialPoly(this.tmpPoly);
    const k1 = this.tmpPoly[0];
    const k2 = this.tmpPoly[1];
    const [sbx, sby] = warpOutputNdcToSceneNdc(x, y, aspect, k1, k2);
    if (this.projWeight <= 0.001) return [sbx, sby];
    const safeAspect = Math.max(0.25, aspect);
    const px = x * safeAspect;
    const py = y;
    const bx = sbx * safeAspect;
    const by = sby;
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
    return [sx / safeAspect, sy];
  }

  /** Where a point rendered at scene NDC appears on screen after continuous lens warp + projection (for HUD markers). */
  public sceneToOutputNdc(x: number, y: number, aspect: number): [number, number] {
    this.activeRadialPoly(this.tmpPoly);
    const k1 = this.tmpPoly[0];
    const k2 = this.tmpPoly[1];
    if (this.projWeight <= 0.001) {
      return warpSceneNdcToOutputNdc(x, y, aspect, k1, k2);
    }
    const safeAspect = Math.max(0.25, aspect);
    let ox = x * safeAspect;
    let oy = y;
    for (let i = 0; i < 6; i++) {
      const [sx, sy] = this.outputToSceneNdc(ox / safeAspect, oy, safeAspect);
      ox += x * safeAspect - sx * safeAspect;
      oy += y - sy;
    }
    return [ox / safeAspect, oy];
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
    if (this.optics().fisheyeMask <= 0 || this.effectScale <= 0.5) return false;
    return Math.hypot(x * aspect, y) > this.optics().fisheyeMask;
  }

  /**
   * Draw `scene` through `camera` over the world each frame (null to stop). While it is on, an
   * FXAA pass smooths the overlay's edges (the composer's targets can't be multisampled: the
   * bloom pass leaves a stale viewport on an MSAA target and blacks out part of the frame).
   */
  public setOverlay(scene: THREE.Scene | null, camera: THREE.Camera | null): void {
    const on = !!scene && !!camera;
    this.overlayPass.scene = scene;
    this.overlayPass.camera = camera;
    // Flight is filmed: metered exposure and the grade (the observatory keeps its own look)
    this.exposure.enabled = on;
    this.gradePass.enabled = on;
    if (!on) {
      this.godRays.enabled = false;
      this.opticalFlare.enabled = false;
    }
    // Ambient occlusion on the jet: only where the GPU has room for it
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
    // Flying, the sky is drawn at the screen's full sharpness (as the clean lens draws it), not the
    // 1.5x the observatory's lens effects run at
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
    }
    if (this.profile.name === 'clean') this.bloomPass.radius = this.profile.bloomRadius;
    this.applyProfileUniforms();
    this.hasPrev = false;
  }

  /**
   * Radial speed blur while flying (0 = off), centred on the heading in output NDC (-1..1).
   * Respects reduced-motion preferences.
   */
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
    const w = typeof weightOrOn === 'boolean' ? (weightOrOn ? 1 : 0) : THREE.MathUtils.clamp(weightOrOn, 0, 1);
    this.projWeight = w;
    const u = this.lensPass.uniforms;
    u.uProj.value = w;
    if (w <= 0.001) return;
    const d = THREE.MathUtils.degToRad;
    const safeAspect = Math.max(0.25, aspect);
    const srcTan = Math.tan(d(THREE.MathUtils.clamp(srcHalfFovDeg, 12, 82)));
    // Rectilinear core: 40 degrees at the top edge's height; the bending starts 0.6 half-heights out
    const k = Math.tan(d(40));
    const r0 = 0.6;
    // On portrait viewports aspect < 1 (around r0=0.6), use max(1, aspect) so (side - r0) never vanishes
    const side = Math.max(1, safeAspect);
    const corner = Math.hypot(safeAspect, 1);
    const srcSide = Math.atan(side * srcTan);
    const srcCorner = Math.atan(corner * srcTan);
    // Wide at the sides (the horizon's ends), never past what was rendered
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

  /** God rays from the Sun at scene NDC (x, y), strength 0..1 (0 off). */
  /** The film grade's warmth (0 noon, 1 with the Sun on the horizon) and the clock for its grain. */
  public setGrade(warm: number, timeSec: number): void {
    this.gradePass.uniforms.uWarm.value = warm;
    this.gradePass.uniforms.uTime.value = timeSec;
  }

  public setGodRays(x: number, y: number, k: number): void {
    const size = this.renderer.getSize(this.tmpSize);
    this.godRays.enabled = this.overlayPass.enabled && k > 0.003;
    this.godRays.set(x, y, k, size.x / Math.max(1, size.y));
  }

  /**
   * Optical solar diffraction starburst & anamorphic lens flare for space orbit, surface horizon
   * and external flight cameras (automatically masked off in Hangar / Clean / low-weight map views).
   */
  public setOpticalSun(ndcX: number, ndcY: number, strength: number): void {
    const allowed = !this.hangarBloom && (this.overlayPass.enabled || this.profile.name !== 'clean');
    const eff = strength * this.effectScale * (this.profile.name === 'clean' && !this.overlayPass.enabled ? 0 : 1);
    if (!allowed || eff <= 0.003) {
      this.opticalFlare.enabled = false;
      return;
    }
    const size = this.renderer.getSize(this.tmpSize);
    const aspect = size.x / Math.max(1, size.y);
    const anamorphic = this.profile.name === 'fisheye' ? 0.25 : 0.48;
    this.opticalFlare.enabled = true;
    this.opticalFlare.set(ndcX, ndcY, eff, aspect, anamorphic);
  }

  /**
   * The helmet round the eyes (0 off .. 1), with the Sun's position (output NDC) and strength for
   * the visor's smudges.
   */
  public setHelmet(k: number, sunNdcX: number, sunNdcY: number, sunK: number, timeSec: number): void {
    this.helmetPass.enabled = k > 0.001 && this.overlayPass.enabled;
    const u = this.helmetPass.uniforms;
    u.uOn.value = k;
    u.uSun.value.set(sunNdcX * 0.5 + 0.5, sunNdcY * 0.5 + 0.5, sunK);
    u.uTime.value = timeSec;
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
    this.composer.dispose();
    this.clouds.dispose();
    this.exposure.dispose();
    this.godRays.dispose();
    this.opticalFlare.dispose();
    this.bloomPass.dispose();
    this.lensPass.dispose?.();
  }
}
