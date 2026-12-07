import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * Volumetric crepuscular sun shafts ("god rays") marched in linear HDR with Jorge Jimenez
 * Interleaved Gradient Noise (IGN) dithering and 9-tap tent smoothing.
 *
 * Marches 64 radial taps from each half-res pixel toward the screen-space Sun, sampling open-sky
 * depth and HDR solar aureole radiance so mountain ridges, cumulus cloud canyons, and aircraft
 * hulls carve crisp diagonal golden beams with zero radial banding or milky sky washout.
 */

const vert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const frag = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform vec2 uSun;
uniform float uK;
uniform vec3 uCol;
uniform float uAspect;
uniform float uThreshold;
uniform float uWarm;
uniform float uFramePhase;
varying vec2 vUv;

// Jorge Jimenez Interleaved Gradient Noise (IGN): high-frequency blue-like spatial distribution
float interleavedGradientNoise(vec2 px) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(px, magic.xy)));
}

void main() {
  if (uK <= 0.001) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  const int N = 64;
  // Clamp march ray length so far corners stay dense and band-free
  vec2 toSun = uSun - vUv;
  float distUv = length(toSun);
  float maxSpan = min(distUv, 0.92);
  vec2 dir = distUv > 1e-5 ? (toSun / distUv) * (maxSpan / float(N)) : vec2(0.0);

  // Golden-ratio temporal IGN phase melts 64-step sampling into completely smooth shafts
  float j = interleavedGradientNoise(gl_FragCoord.xy + vec2(uFramePhase * 5.588238, uFramePhase * 3.719231));
  vec2 p = vUv + dir * j;

  vec3 acc = vec3(0.0);
  float decay = 1.0;
  vec3 shaftCol = mix(uCol, vec3(1.0, 0.66, 0.28), clamp(uWarm, 0.0, 1.0) * 0.72);

  for (int i = 0; i < N; i++) {
    p += dir;
    if (p.x < 0.0 || p.y < 0.0 || p.x > 1.0 || p.y > 1.0) break;
    float dVal = textureLod(tDepth, p, 0.0).x;
    // Open sky OR very distant atmospheric horizon lets shafts stream cleanly between cloud towers
    float sky = smoothstep(0.999990, 0.999999, dVal);
    vec3 texel = textureLod(tDiffuse, p, 0.0).rgb;
    float l = dot(texel, vec3(0.2126, 0.7152, 0.0722));
    // Only true HDR solar core & bright cloud-edge silver linings feed the shafts (zero midtone veil)
    float excess = clamp(l - uThreshold, 0.0, 9.0);
    // Soft knee near threshold so cumulus gaps sculpt crisp volumetric beams
    float shaftEnergy = excess / (1.0 + excess * 0.18);
    vec3 spectral = mix(shaftCol, clamp(texel / max(l, 1e-4), vec3(0.55), vec3(1.45)), 0.32);
    acc += spectral * (sky * shaftEnergy * decay);
    decay *= 0.968;
  }

  float r = length((vUv - uSun) * vec2(uAspect, 1.0));
  // Smooth Mie forward-scatter angular falloff: dramatic golden shafts near sun, zero haze away from sun
  float radialFalloff = exp(-r * 2.15) * (0.45 + 0.55 * exp(-r * 0.85));
  vec3 rays = (acc / float(N)) * radialFalloff * uK;
  gl_FragColor = vec4(max(rays, vec3(0.0)), 1.0);
}`;

const addFrag = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tRays;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(tDiffuse, vUv);
  vec2 px = 1.0 / max(vec2(textureSize(tRays, 0)), vec2(1.0));
  // 9-tap tent filter melts IGN dither into silky, band-free crepuscular shafts
  vec3 r = texture2D(tRays, vUv).rgb * 0.25
         + (texture2D(tRays, vUv + vec2( px.x,  0.0 )).rgb
          + texture2D(tRays, vUv + vec2(-px.x,  0.0 )).rgb
          + texture2D(tRays, vUv + vec2( 0.0,   px.y)).rgb
          + texture2D(tRays, vUv + vec2( 0.0,  -px.y)).rgb) * 0.125
         + (texture2D(tRays, vUv + vec2( px.x,  px.y)).rgb
          + texture2D(tRays, vUv + vec2(-px.x,  px.y)).rgb
          + texture2D(tRays, vUv + vec2( px.x, -px.y)).rgb
          + texture2D(tRays, vUv + vec2(-px.x, -px.y)).rgb) * 0.0625;
  gl_FragColor = vec4(c.rgb + r, c.a);
}`;

/** Records the scene's depth right after it is drawn (later passes read buffers without it). */
export class DepthTapPass extends Pass {
  public depth: THREE.Texture | null = null;

  constructor() {
    super();
    this.needsSwap = false;
  }

  public render(_r: THREE.WebGLRenderer, _w: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.depth = readBuffer.depthTexture;
  }
}

export class GodRaysPass extends Pass {
  public depthSource: () => THREE.Texture | null = () => null;
  private quad: FullScreenQuad;
  private mat: THREE.ShaderMaterial;
  // Half-size depthless HDR buffer avoids read/write feedback against composer depth attachment
  private raysTarget = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  private addMat: THREE.ShaderMaterial;
  private addQuad: FullScreenQuad;
  private frameIndex = 0;

  constructor() {
    super();
    this.enabled = false;
    this.needsSwap = true;
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tDepth: { value: null },
        uSun: { value: new THREE.Vector2(0.5, 0.5) },
        uK: { value: 0 },
        uCol: { value: new THREE.Color(1.0, 0.88, 0.68) },
        uAspect: { value: 1 },
        uThreshold: { value: 1.85 },
        uWarm: { value: 0 },
        uFramePhase: { value: 0 },
      },
      vertexShader: vert,
      fragmentShader: frag,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.mat);
    this.addMat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, tRays: { value: this.raysTarget.texture } },
      vertexShader: vert,
      fragmentShader: addFrag,
      depthTest: false,
      depthWrite: false,
    });
    this.addQuad = new FullScreenQuad(this.addMat);
  }

  public setSize(width: number, height: number): void {
    this.raysTarget.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)));
  }

  /** The Sun in scene NDC (-1..1), its strength (0 off), the frame's aspect, and optional sunset warmth (0..1). */
  public set(ndcX: number, ndcY: number, k: number, aspect: number, warm = 0): void {
    this.mat.uniforms.uSun.value.set(ndcX * 0.5 + 0.5, ndcY * 0.5 + 0.5);
    const w = THREE.MathUtils.clamp(warm, 0, 1);
    // Stronger, warmer crepuscular shafts during golden hour; restrained clarity at high noon
    this.mat.uniforms.uK.value = Math.max(0, k) * THREE.MathUtils.lerp(0.22, 0.42, w);
    this.mat.uniforms.uThreshold.value = THREE.MathUtils.lerp(2.2, 1.35, w);
    this.mat.uniforms.uWarm.value = w;
    this.mat.uniforms.uAspect.value = Math.max(0.25, aspect);
  }

  public render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.frameIndex = (this.frameIndex + 1) % 64;
    this.mat.uniforms.uFramePhase.value = this.frameIndex;
    this.mat.uniforms.tDiffuse.value = readBuffer.texture;
    this.mat.uniforms.tDepth.value = this.depthSource() ?? readBuffer.depthTexture;
    renderer.setRenderTarget(this.raysTarget);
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
    this.raysTarget.dispose();
  }
}
