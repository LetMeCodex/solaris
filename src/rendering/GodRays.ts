import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * Hybrid 2D + 3D volumetric crepuscular sun shafts ("god rays") marched in linear HDR
 * with Jorge Jimenez Interleaved Gradient Noise (IGN) dithering and 9-tap tent smoothing.
 *
 * Marches 64 radial taps from each half-res pixel toward the screen-space Sun, sampling BOTH
 * terrain/3D Tiles depth (`tDepth`) AND Takram volumetric cloud transmittance + 3D `shadowLength`
 * (`shadowLengthSource` from `VolumetricCloudPass`), so cumulus clouds, mountain ridges, and
 * aircraft hulls carve crisp golden beams through cloud gaps with zero milky sky washout.
 */

const vert = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const frag = /* glsl */ `
precision highp float;
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform sampler2D tShadowLength;
uniform float uHasShadowLength;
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
    // Open sky OR very distant atmospheric horizon lets shafts stream cleanly between ridges
    float sky = smoothstep(0.999990, 0.999999, dVal);
    // Volumetric cloud alpha occlusion: opaque cumulus cores block shafts, sunlit gaps & rims let beams pour through!
    if (uHasShadowLength > 0.5) {
      float cloudOpen = smoothstep(0.06, 0.58, textureLod(tShadowLength, p, 0.0).a);
      sky *= cloudOpen;
    }
    vec3 texel = textureLod(tDiffuse, p, 0.0).rgb;
    float l = dot(texel, vec3(0.2126, 0.7152, 0.0722));
    // Only true HDR solar core & bright cloud-edge silver linings feed the shafts (zero midtone veil)
    float excess = clamp(l - uThreshold, 0.0, 9.0);
    float shaftEnergy = excess / (1.0 + excess * 0.20);
    vec3 spectral = mix(shaftCol, clamp(texel / max(l, 1e-4), vec3(0.55), vec3(1.45)), 0.32);
    acc += spectral * (sky * shaftEnergy * decay);
    decay *= 0.968;
  }

  float r = length((vUv - uSun) * vec2(uAspect, 1.0));
  // Smooth Mie forward-scatter angular falloff: dramatic golden shafts near sun, zero haze away from sun
  float radialFalloff = exp(-r * 2.25) * (0.45 + 0.55 * exp(-r * 0.90));
  vec3 rays = (acc / float(N)) * radialFalloff * uK;

  // Fuse smoothly with 3D volumetric shadowLength field (R=shadowLenNorm, G=sunlitScatter, B=hazeTrans, A=cloudT):
  // amplifies beams in sunlit 3D columns and carves dark shadow gaps under cumulus clouds with zero sky washout!
  if (uHasShadowLength > 0.5) {
    vec4 sl = textureLod(tShadowLength, vUv, 0.0);
    float shadowLenNorm = clamp(sl.r, 0.0, 1.0);
    float sunlitScatter = clamp(sl.g, 0.0, 1.0);
    float hazeTrans = clamp(sl.b, 0.0, 1.0);
    float cloudT = clamp(sl.a, 0.0, 1.0);

    float litFrac = hazeTrans > 0.002 ? clamp(sunlitScatter / hazeTrans, 0.0, 1.0) : 1.0;
    float shadowCut = 1.0 - 0.50 * smoothstep(0.03, 0.36, shadowLenNorm);
    float volBeamMask = clamp((0.36 + 0.84 * litFrac) * shadowCut, 0.14, 1.15);
    float volFusion = mix(1.0, volBeamMask, smoothstep(0.012, 0.09, hazeTrans));
    rays *= volFusion * (0.44 + 0.56 * cloudT);
  }

  vec3 safeRays = vec3(
    rays.r >= 0.0 ? rays.r : 0.0,
    rays.g >= 0.0 ? rays.g : 0.0,
    rays.b >= 0.0 ? rays.b : 0.0
  );
  gl_FragColor = vec4(safeRays, 1.0);
}`;

const addFrag = /* glsl */ `
precision highp float;
uniform sampler2D tDiffuse;
uniform sampler2D tRays;
uniform vec2 uRaysTexel;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(tDiffuse, vUv);
  vec2 px = uRaysTexel;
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
  gl_FragColor = vec4(c.rgb + max(r, vec3(0.0)), c.a);
}`;

function createFallbackShadowTex(): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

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
  /** Optional 3D volumetric `shadowLength` texture source from `VolumetricCloudPass`. */
  public shadowLengthSource: () => THREE.Texture | null = () => null;
  private quad: FullScreenQuad;
  private mat: THREE.ShaderMaterial;
  private fallbackShadowTex: THREE.DataTexture;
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
    this.fallbackShadowTex = createFallbackShadowTex();
    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        tDepth: { value: null },
        tShadowLength: { value: this.fallbackShadowTex },
        uHasShadowLength: { value: 0 },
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
      uniforms: {
        tDiffuse: { value: null },
        tRays: { value: this.raysTarget.texture },
        uRaysTexel: { value: new THREE.Vector2(1, 1) },
      },
      vertexShader: vert,
      fragmentShader: addFrag,
      depthTest: false,
      depthWrite: false,
    });
    this.addQuad = new FullScreenQuad(this.addMat);
  }

  public setSize(width: number, height: number): void {
    const rw = Math.max(1, Math.round(width / 2));
    const rh = Math.max(1, Math.round(height / 2));
    this.raysTarget.setSize(rw, rh);
    this.addMat.uniforms.uRaysTexel.value.set(1 / rw, 1 / rh);
  }

  /** The Sun in scene NDC (-1..1), its strength (0 off), the frame's aspect, and optional sunset warmth (0..1). */
  public set(ndcX: number, ndcY: number, k: number, aspect: number, warm = 0): void {
    this.mat.uniforms.uSun.value.set(ndcX * 0.5 + 0.5, ndcY * 0.5 + 0.5);
    const w = THREE.MathUtils.clamp(warm, 0, 1);
    // Stronger, warmer crepuscular shafts during golden hour; restrained clarity at high noon (zero washout)
    this.mat.uniforms.uK.value = Math.max(0, k) * THREE.MathUtils.lerp(0.20, 0.38, w);
    this.mat.uniforms.uThreshold.value = THREE.MathUtils.lerp(2.25, 1.40, w);
    this.mat.uniforms.uWarm.value = w;
    this.mat.uniforms.uAspect.value = Math.max(0.25, aspect);
  }

  public render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget): void {
    this.frameIndex = (this.frameIndex + 1) % 64;
    const u = this.mat.uniforms;
    u.uFramePhase.value = this.frameIndex;
    u.tDiffuse.value = readBuffer.texture;
    u.tDepth.value = this.depthSource() ?? readBuffer.depthTexture;
    const slTex = this.shadowLengthSource();
    u.tShadowLength.value = slTex ?? this.fallbackShadowTex;
    u.uHasShadowLength.value = slTex ? 1 : 0;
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
    this.fallbackShadowTex.dispose();
  }
}
