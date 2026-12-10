import * as THREE from 'three';
import { AIRSHOW_SMOKE_BY_ID, type AirshowSmokeId } from './JetSkins';
import { computeCondensationFactor, type CondensationResult } from './Aerodynamics';

/**
 * Near-field photorealistic volumetric VFX in the jet's metre-scale overlay space.
 *
 * Every particle, ribbon, vapor cone, cloud-whip streak, and smoke puff dynamically catches:
 *  - Directional sunlight (crisp ivory-white midday -> blazing golden-amber sunset)
 *  - Forward Henyey-Greenstein Mie backlit silver-lining toward uSunDir
 *  - Deep cool cobalt-slate sky ambient + warm earth ground bounce on shadowed faces
 *  - Warm amber afterburner bounce light when boost / AB is active
 *  - GPU Gems 3 soft depth-buffered particle fade (when depth texture is bound) + analytical soft fade
 *
 * Zero per-frame heap allocations inside update() and onBeforeRender().
 */

export interface VfxLightingState {
  /** Normalized world-space direction pointing TOWARD the Sun. */
  sunDir?: THREE.Vector3;
  /** Direct directional sunlight color (linear HDR). */
  sunColor?: THREE.Color;
  /** Sky hemisphere zenith ambient color (linear). */
  skyColor?: THREE.Color;
  /** Ground / terrain hemisphere bounce color (linear). */
  groundColor?: THREE.Color;
  /** Active afterburner bounce glow intensity [0..1]. */
  afterburnerIntensity?: number;
  /** Nozzle position in camera-relative overlay metres for afterburner bounce falloff. */
  nozzlePos?: THREE.Vector3;
}

/**
 * Zero-GC scene lighting synchronizer shared by SpeedField, Trail, ShockEffects, and ExhaustSmoke.
 * Automatically discovers the live DirectionalLight (sun) and HemisphereLight (sky/ground) from
 * the Three.js scene during onBeforeRender unless explicitly overridden via setLighting().
 */
class SceneLightSync {
  public readonly sunDir = new THREE.Vector3(0.56, 0.48, -0.67).normalize();
  public readonly sunColor = new THREE.Color(1.08, 0.99, 0.90);
  public readonly skyColor = new THREE.Color(0.24, 0.44, 0.78);
  public readonly groundColor = new THREE.Color(0.30, 0.24, 0.19);
  public readonly bodyUp = new THREE.Vector3(0, 1, 0);
  public readonly camRight = new THREE.Vector3(1, 0, 0);
  public readonly camUp = new THREE.Vector3(0, 1, 0);
  public readonly camFwd = new THREE.Vector3(0, 0, -1);

  private hasManualSunDir = false;
  private hasManualPalette = false;
  private cachedScene: THREE.Scene | null = null;
  private cachedDirLight: THREE.DirectionalLight | null = null;
  private cachedHemiLight: THREE.HemisphereLight | null = null;

  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpDaySun = new THREE.Color(1.12, 1.03, 0.92);
  private readonly tmpGoldSun = new THREE.Color(1.34, 0.76, 0.34);
  private readonly tmpSunsetSun = new THREE.Color(1.42, 0.48, 0.16);
  private readonly tmpNightSun = new THREE.Color(0.14, 0.20, 0.30);
  private readonly tmpDaySky = new THREE.Color(0.24, 0.45, 0.80);
  private readonly tmpSunsetSky = new THREE.Color(0.18, 0.27, 0.56);
  private readonly tmpNightSky = new THREE.Color(0.05, 0.08, 0.15);

  public setManual(state: VfxLightingState): void {
    if (state.sunDir) {
      this.sunDir.copy(state.sunDir).normalize();
      this.hasManualSunDir = true;
    }
    if (state.sunColor) {
      this.sunColor.copy(state.sunColor);
      this.hasManualPalette = true;
    }
    if (state.skyColor) {
      this.skyColor.copy(state.skyColor);
      this.hasManualPalette = true;
    }
    if (state.groundColor) {
      this.groundColor.copy(state.groundColor);
      this.hasManualPalette = true;
    }
  }

  public clearManual(): void {
    this.hasManualSunDir = false;
    this.hasManualPalette = false;
  }

  public syncFromRender(scene: THREE.Scene, camera: THREE.Camera): void {
    // Extract live camera orthonormal basis directly from matrixWorld (zero allocations)
    const e = camera.matrixWorld.elements;
    this.camRight.set(e[0], e[1], e[2]).normalize();
    this.camUp.set(e[4], e[5], e[6]).normalize();
    this.camFwd.set(-e[8], -e[9], -e[10]).normalize();

    if (this.cachedScene !== scene) {
      this.cachedScene = scene;
      this.cachedDirLight = null;
      this.cachedHemiLight = null;
      const children = scene.children;
      for (let i = 0; i < children.length; i++) {
        const c = children[i];
        if (!this.cachedDirLight && (c as THREE.DirectionalLight).isDirectionalLight) {
          this.cachedDirLight = c as THREE.DirectionalLight;
        } else if (!this.cachedHemiLight && (c as THREE.HemisphereLight).isHemisphereLight) {
          this.cachedHemiLight = c as THREE.HemisphereLight;
        }
        if (this.cachedDirLight && this.cachedHemiLight) break;
      }
    }

    const hemi = this.cachedHemiLight;
    if (hemi) {
      if (hemi.position.lengthSq() > 1e-6) {
        this.bodyUp.copy(hemi.position).normalize();
      } else {
        this.bodyUp.set(0, 1, 0);
      }
    }

    const dir = this.cachedDirLight;
    let sunGain = 1.0;
    if (dir && !this.hasManualSunDir) {
      this.tmpDir.subVectors(dir.position, dir.target.position);
      if (this.tmpDir.lengthSq() > 1e-6) {
        this.sunDir.copy(this.tmpDir).normalize();
      }
      sunGain = THREE.MathUtils.clamp(dir.intensity / 3.1, 0.12, 1.35);
    }

    if (!this.hasManualPalette) {
      const elev = this.sunDir.dot(this.bodyUp);
      const dayW = THREE.MathUtils.smoothstep(elev, 0.10, 0.42);
      const goldW = THREE.MathUtils.smoothstep(elev, -0.06, 0.18);
      const nightW = 1 - THREE.MathUtils.smoothstep(elev, -0.18, 0.04);

      this.sunColor.copy(this.tmpSunsetSun).lerp(this.tmpGoldSun, goldW).lerp(this.tmpDaySun, dayW);
      this.sunColor.lerp(this.tmpNightSun, nightW).multiplyScalar(sunGain);

      this.skyColor.copy(this.tmpSunsetSky).lerp(this.tmpDaySky, dayW).lerp(this.tmpNightSky, nightW);
      if (hemi) {
        this.groundColor.copy(hemi.groundColor).multiplyScalar(0.32 + 0.42 * (1 - nightW));
      } else {
        this.groundColor.setRGB(0.28, 0.22, 0.17).multiplyScalar(0.35 + 0.45 * (1 - nightW));
      }
    }
  }
}

/** Shared GLSL Mie Henyey-Greenstein phase + soft depth-fade utilities. */
const GLSL_VFX_COMMON = /* glsl */ `
  float hgPhase(float cosTheta, float g) {
    float g2 = g * g;
    float denom = max(0.08, 1.0 + g2 - 2.0 * g * cosTheta);
    return (1.0 - g2) / (4.0 * 3.14159265 * pow(denom, 1.5));
  }

  float linearizeDepth(float depthSample, float nearZ, float farZ) {
    float zNdc = depthSample * 2.0 - 1.0;
    return (2.0 * nearZ * farZ) / max(1e-4, farZ + nearZ - zNdc * (farZ - nearZ));
  }

  float computeSoftDepthFade(
    sampler2D depthTex,
    float hasDepth,
    vec2 resolution,
    vec2 nearFar,
    float fragViewDepth,
    float softness
  ) {
    if (hasDepth < 0.5) return 1.0;
    vec2 uv = clamp(gl_FragCoord.xy / max(resolution, vec2(1.0)), vec2(0.001), vec2(0.999));
    float dSample = texture2D(depthTex, uv).x;
    if (dSample >= 0.99999) return 1.0;
    float sceneDepth = linearizeDepth(dSample, nearFar.x, nearFar.y);
    return smoothstep(0.0, max(0.05, softness), sceneDepth - fragViewDepth);
  }
`;

// ============================================================================
// 1. SpeedField — Sun-Lit Motes + Cloud-Piercing Backlit Mist Whip Ribbons
// ============================================================================

const COUNT = 1800;
const BOX = 520;
const MIST_COUNT = 160;
const MIST_BOX = 115;

export class SpeedField {
  public readonly mesh: THREE.LineSegments;
  public readonly mistMesh: THREE.Mesh;

  private pts = new Float32Array(COUNT * 3);
  private positions: Float32Array;
  private colors: Float32Array;
  private ends: Float32Array;
  private material: THREE.ShaderMaterial;

  // Cloud-piercing backlit translucent mist whip ribbons (child of this.mesh)
  private mistPts = new Float32Array(MIST_COUNT * 3);
  private mistSeeds = new Float32Array(MIST_COUNT);
  private mistPositions = new Float32Array(MIST_COUNT * 4 * 3);
  private mistUvs = new Float32Array(MIST_COUNT * 4 * 2);
  private mistAlphas = new Float32Array(MIST_COUNT * 4);
  private mistSeedAttr = new Float32Array(MIST_COUNT * 4);
  private mistMaterial: THREE.ShaderMaterial;

  private readonly lightSync = new SceneLightSync();
  private seed = 11;
  private timeSec = 0;

  constructor() {
    this.positions = new Float32Array(COUNT * 6);
    this.colors = new Float32Array(COUNT * 6);
    this.ends = new Float32Array(COUNT * 2);

    for (let i = 0; i < COUNT; i++) {
      this.pts[i * 3] = (this.rand() - 0.5) * BOX * 2;
      this.pts[i * 3 + 1] = (this.rand() - 0.5) * BOX * 2;
      this.pts[i * 3 + 2] = (this.rand() - 0.5) * BOX * 2;
      this.ends[i * 2] = 0;
      this.ends[i * 2 + 1] = 1;
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aEnd', new THREE.BufferAttribute(this.ends, 1));

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uSunDir: { value: this.lightSync.sunDir.clone() },
        uSunColor: { value: this.lightSync.sunColor.clone() },
        uSkyColor: { value: this.lightSync.skyColor.clone() },
        uAir: { value: 1.0 },
        uCloudInside: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        attribute vec3 color;
        attribute float aEnd;
        varying vec3 vColor;
        varying float vEnd;
        varying vec3 vWorldPos;
        void main() {
          vColor = color;
          vEnd = aEnd;
          vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        uniform float uAir;
        uniform float uCloudInside;
        varying vec3 vColor;
        varying float vEnd;
        varying vec3 vWorldPos;
        ${GLSL_VFX_COMMON}
        void main() {
          float taper = smoothstep(0.0, 0.25, vEnd) * (1.0 - smoothstep(0.86, 1.0, vEnd));
          vec3 viewDir = normalize(vWorldPos);
          float cosTheta = dot(viewDir, normalize(uSunDir));
          float mie = hgPhase(cosTheta, 0.72);
          // Warm golden-white forward Mie scatter toward sun, cool silver-cobalt in shadow
          vec3 airLight = mix(uSkyColor * 1.15 + vec3(0.32), uSunColor * (0.95 + 0.55 * min(mie, 2.2)), clamp(0.35 + mie * 0.42, 0.0, 1.0));
          vec3 spaceTint = mix(vec3(0.82, 0.90, 1.0), uSunColor, 0.25);
          vec3 litCol = mix(spaceTint, airLight, smoothstep(0.01, 0.18, uAir));
          float cloudBoost = 1.0 + uCloudInside * 0.65;
          vec3 finalCol = vColor * litCol * taper * cloudBoost;
          float lum = max(finalCol.r, max(finalCol.g, finalCol.b));
          if (lum < 0.002) discard;
          gl_FragColor = vec4(finalCol, clamp(lum, 0.0, 0.85));
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    this.mesh = new THREE.LineSegments(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.userData.noAO = true;

    // --- Cloud-Piercing Translucent Mist Whip Ribbons (Pin 2 aesthetic) ---
    const mistIndices: number[] = [];
    for (let i = 0; i < MIST_COUNT; i++) {
      this.mistPts[i * 3] = (this.rand() - 0.5) * MIST_BOX * 2;
      this.mistPts[i * 3 + 1] = (this.rand() - 0.5) * MIST_BOX * 2;
      this.mistPts[i * 3 + 2] = (this.rand() - 0.5) * MIST_BOX * 2;
      const s = this.rand();
      this.mistSeeds[i] = s;

      const v0 = i * 4;
      this.mistUvs[v0 * 2] = 0;
      this.mistUvs[v0 * 2 + 1] = 0;
      this.mistUvs[(v0 + 1) * 2] = 0;
      this.mistUvs[(v0 + 1) * 2 + 1] = 1;
      this.mistUvs[(v0 + 2) * 2] = 1;
      this.mistUvs[(v0 + 2) * 2 + 1] = 0;
      this.mistUvs[(v0 + 3) * 2] = 1;
      this.mistUvs[(v0 + 3) * 2 + 1] = 1;

      this.mistSeedAttr[v0] = s;
      this.mistSeedAttr[v0 + 1] = s;
      this.mistSeedAttr[v0 + 2] = s;
      this.mistSeedAttr[v0 + 3] = s;

      mistIndices.push(v0, v0 + 1, v0 + 2, v0 + 1, v0 + 3, v0 + 2);
    }

    const mistGeo = new THREE.BufferGeometry();
    mistGeo.setAttribute('position', new THREE.BufferAttribute(this.mistPositions, 3).setUsage(THREE.DynamicDrawUsage));
    mistGeo.setAttribute('uv', new THREE.BufferAttribute(this.mistUvs, 2));
    mistGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.mistAlphas, 1).setUsage(THREE.DynamicDrawUsage));
    mistGeo.setAttribute('aSeed', new THREE.BufferAttribute(this.mistSeedAttr, 1));
    mistGeo.setIndex(mistIndices);

    this.mistMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uSunDir: { value: this.lightSync.sunDir.clone() },
        uSunColor: { value: this.lightSync.sunColor.clone() },
        uSkyColor: { value: this.lightSync.skyColor.clone() },
        uGroundColor: { value: this.lightSync.groundColor.clone() },
      },
      vertexShader: /* glsl */ `
        attribute float aAlpha;
        attribute float aSeed;
        varying vec2 vUv;
        varying float vAlpha;
        varying float vSeed;
        varying vec3 vWorldPos;
        void main() {
          vUv = uv;
          vAlpha = aAlpha;
          vSeed = aSeed;
          vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        uniform vec3 uGroundColor;
        varying vec2 vUv;
        varying float vAlpha;
        varying float vSeed;
        varying vec3 vWorldPos;

        float hash21(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float noise2(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
            mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }
        float fbm2(vec2 p) {
          return noise2(p) * 0.58 + noise2(p * 2.17 + vec2(4.1, -2.7)) * 0.29 + noise2(p * 4.43 - vec2(1.8, 3.2)) * 0.13;
        }
        ${GLSL_VFX_COMMON}

        void main() {
          if (vAlpha < 0.002) discard;
          // Exact zero-at-boundary cigar-shaped moisture wisp profile (zero quad seams possible)
          float along = pow(max(0.0, sin(vUv.x * 3.14159265)), 1.25);
          float across = vUv.y * 2.0 - 1.0;
          float radMask = pow(max(0.0, 1.0 - across * across), 1.85);
          vec2 flow = vec2(vUv.x * 3.6 - uTime * 3.1 + vSeed * 19.0, across * 2.1 + vSeed * 7.3);
          float wisp = fbm2(flow + vec2(0.0, sin(vUv.x * 5.5 + vSeed * 12.0) * 0.38));
          float density = along * radMask * smoothstep(0.18, 0.84, wisp);
          float a = clamp(vAlpha * density, 0.0, 0.64);
          if (a < 0.003) discard;

          vec3 viewDir = normalize(vWorldPos);
          vec3 sunD = normalize(uSunDir);
          float cosTheta = dot(viewDir, sunD);
          // Dual-lobe Henyey-Greenstein Mie scatter: blazing golden-white forward silver lining + soft back scatter
          float mieFwd = hgPhase(cosTheta, 0.78);
          float mieBack = hgPhase(cosTheta, -0.24);
          float phase = 0.76 * mieFwd + 0.24 * mieBack;
          // Sculpted sunlit crest vs deep cool cobalt-slate shadow underside
          float topShade = clamp(0.52 - across * 0.46 + 0.26 * (wisp - 0.48), 0.0, 1.0);
          vec3 ambient = mix(uGroundColor * 0.75 + uSkyColor * 0.55, uSkyColor * 1.28 + vec3(0.24, 0.30, 0.40), topShade);
          vec3 direct = uSunColor * (0.58 + 0.62 * topShade + min(phase * 1.85, 2.8));
          vec3 col = mix(ambient, direct, clamp(0.36 + 0.46 * topShade + min(mieFwd * 0.68, 0.72), 0.0, 1.0));
          gl_FragColor = vec4(col, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
    });

    this.mistMesh = new THREE.Mesh(mistGeo, this.mistMaterial);
    this.mistMesh.frustumCulled = false;
    this.mistMesh.renderOrder = 3;
    this.mistMesh.userData.noAO = true;
    this.mistMesh.visible = false;
    this.mesh.add(this.mistMesh);

    // Zero-GC auto-sync of live sun/sky/ground lighting from scene
    this.mesh.onBeforeRender = (_renderer, scene, camera) => {
      this.lightSync.syncFromRender(scene, camera);
      (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
      (this.material.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
      (this.material.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
    };
    this.mistMesh.onBeforeRender = (_renderer, scene, camera) => {
      this.lightSync.syncFromRender(scene, camera);
      (this.mistMaterial.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
      (this.mistMaterial.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
      (this.mistMaterial.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
      (this.mistMaterial.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
    };
  }

  public setLighting(state: VfxLightingState): void {
    this.lightSync.setManual(state);
    (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
    (this.material.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
    (this.material.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
    (this.mistMaterial.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
    (this.mistMaterial.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
    (this.mistMaterial.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
    (this.mistMaterial.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
  }

  private rand(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  /**
   * @param velMps velocity of the air/space relative to the jet's frame, m/s (world axes)
   * @param air 0 vacuum .. 1 dense air
   * @param brightness overall gain (sunlit vs night)
   * @param mach current Mach number
   * @param boosting true when afterburner / drive boost is active
   * @param cloudInside optional 0..1 local cloud / moisture density (triggers Pin 2 backlit cloud-whip wisps)
   * @param sunDir optional explicit sun direction override
   */
  public update(
    dt: number,
    velMps: THREE.Vector3,
    air: number,
    brightness: number,
    mach = 0,
    boosting = false,
    cloudInside = 0,
    sunDir?: THREE.Vector3,
  ): void {
    this.timeSec += dt;
    this.material.uniforms.uAir.value = air;
    this.material.uniforms.uCloudInside.value = THREE.MathUtils.clamp(cloudInside, 0, 1);
    this.mistMaterial.uniforms.uTime.value = this.timeSec;
    if (sunDir) {
      this.lightSync.setManual({ sunDir });
    }

    const speed = velMps.length();
    const shown = Math.min(speed, 2600);
    const k = speed > 1e-6 ? shown / speed : 0;
    const vx = velMps.x * k;
    const vy = velMps.y * k;
    const vz = velMps.z * k;

    const drive = air < 0.05 ? Math.min(0.5, Math.log10(1 + speed / 2600) * 0.09) : 0;
    const boostStretch = boosting ? 0.22 : 0;
    const machStretch = mach > 1 ? Math.min(0.12, (mach / 22) * 0.12) : 0;
    const stretch = 1 / 30 + Math.min(0.18, Math.log10(1 + speed / 300) * 0.06) + drive + boostStretch + machStretch;
    const active = Math.round(COUNT * (0.25 + 0.75 * air));
    const inAir = air > 0.008;
    const cloudClamped = THREE.MathUtils.clamp(cloudInside, 0, 1);

    // Keep clear-air motes delicate and cinematic; lift smoothly when slicing through humid cloud walls
    const base = inAir
      ? (0.048 + 0.12 * cloudClamped) * brightness * THREE.MathUtils.smoothstep(shown, 45, 340) * (boosting ? 1.25 : 1)
      : (0.20 + 0.18 * air) * brightness * THREE.MathUtils.smoothstep(shown, 45, 380) * (1 + (mach > 1 ? 0.35 : 0) + (boosting ? 0.45 : 0));

    const tintR = mach > 2 ? 0.96 : mach >= 0.95 ? 0.92 : air > 0.05 ? 0.90 : 0.78;
    const tintG = mach > 2 ? 0.98 : mach >= 0.95 ? 0.96 : air > 0.05 ? 0.94 : 0.85;
    const tintB = 1.0;

    for (let i = 0; i < COUNT; i++) {
      let x = this.pts[i * 3] - vx * dt;
      let y = this.pts[i * 3 + 1] - vy * dt;
      let z = this.pts[i * 3 + 2] - vz * dt;
      if (x < -BOX) x += BOX * 2; else if (x > BOX) x -= BOX * 2;
      if (y < -BOX) y += BOX * 2; else if (y > BOX) y -= BOX * 2;
      if (z < -BOX) z += BOX * 2; else if (z > BOX) z -= BOX * 2;
      this.pts[i * 3] = x;
      this.pts[i * 3 + 1] = y;
      this.pts[i * 3 + 2] = z;

      const o = i * 6;
      this.positions[o] = x;
      this.positions[o + 1] = y;
      this.positions[o + 2] = z;
      this.positions[o + 3] = x + vx * stretch;
      this.positions[o + 4] = y + vy * stretch;
      this.positions[o + 5] = z + vz * stretch;

      const d = Math.sqrt(x * x + y * y + z * z);
      const near = (1 - THREE.MathUtils.smoothstep(d, BOX * 0.25, BOX)) * THREE.MathUtils.smoothstep(d, 8, 28);
      const a = i < active ? base * near * (0.4 + 0.6 * ((i * 7919) % 97) / 97) : 0;
      this.colors[o] = tintR * a * 0.12;
      this.colors[o + 1] = tintG * a * 0.12;
      this.colors[o + 2] = tintB * a * 0.12;
      this.colors[o + 3] = tintR * a;
      this.colors[o + 4] = tintG * a;
      this.colors[o + 5] = tintB * a;
    }
    this.mesh.geometry.attributes.position.needsUpdate = true;
    this.mesh.geometry.attributes.color.needsUpdate = true;

    // --- Update cloud-piercing backlit translucent mist whip ribbons ---
    const speedGate = THREE.MathUtils.smoothstep(shown, 65, 250);
    // Subtle translucent moisture wisps in fast humid mid/low-altitude air; vivid Pin 2 whip ribbons inside/near clouds
    const mistStrength = inAir
      ? (cloudClamped * 0.95 + air * 0.12 * THREE.MathUtils.smoothstep(shown, 185, 360)) * speedGate * (0.45 + 0.55 * brightness)
      : 0;

    if (mistStrength <= 0.015 || speed < 1) {
      this.mistMesh.visible = false;
      return;
    }

    this.mistMesh.visible = true;
    const invS = 1 / Math.max(1e-4, shown);
    const dx = vx * invS;
    const dy = vy * invS;
    const dz = vz * invS;
    const ribbonLen = Math.min(54, 9.5 + shown * 0.085 + cloudClamped * 18.0);
    const ribbonHalfW = 0.85 + cloudClamped * 2.15;
    const mistVelScale = 0.94;

    for (let i = 0; i < MIST_COUNT; i++) {
      const m3 = i * 3;
      let mx = this.mistPts[m3] - vx * dt * mistVelScale;
      let my = this.mistPts[m3 + 1] - vy * dt * mistVelScale;
      let mz = this.mistPts[m3 + 2] - vz * dt * mistVelScale;
      if (mx < -MIST_BOX) mx += MIST_BOX * 2; else if (mx > MIST_BOX) mx -= MIST_BOX * 2;
      if (my < -MIST_BOX) my += MIST_BOX * 2; else if (my > MIST_BOX) my -= MIST_BOX * 2;
      if (mz < -MIST_BOX) mz += MIST_BOX * 2; else if (mz > MIST_BOX) mz -= MIST_BOX * 2;
      this.mistPts[m3] = mx;
      this.mistPts[m3 + 1] = my;
      this.mistPts[m3 + 2] = mz;

      const dist = Math.hypot(mx, my, mz);
      // Camera-facing ribbon width vector: normalize(cross(velDir, posFromCam))
      let wx = dy * mz - dz * my;
      let wy = dz * mx - dx * mz;
      let wz = dx * my - dy * mx;
      const wl = Math.hypot(wx, wy, wz);
      if (wl > 1e-4) {
        const sc = (ribbonHalfW * (0.65 + 0.7 * this.mistSeeds[i])) / wl;
        wx *= sc;
        wy *= sc;
        wz *= sc;
      } else {
        wx = ribbonHalfW;
        wy = 0;
        wz = 0;
      }

      const len = ribbonLen * (0.55 + 0.9 * this.mistSeeds[i]);
      const ex = mx + dx * len;
      const ey = my + dy * len;
      const ez = mz + dz * len;

      const v0 = i * 4;
      const p0 = v0 * 3;
      this.mistPositions[p0] = mx - wx;
      this.mistPositions[p0 + 1] = my - wy;
      this.mistPositions[p0 + 2] = mz - wz;
      this.mistPositions[p0 + 3] = mx + wx;
      this.mistPositions[p0 + 4] = my + wy;
      this.mistPositions[p0 + 5] = mz + wz;
      this.mistPositions[p0 + 6] = ex - wx * 1.35;
      this.mistPositions[p0 + 7] = ey - wy * 1.35;
      this.mistPositions[p0 + 8] = ez - wz * 1.35;
      this.mistPositions[p0 + 9] = ex + wx * 1.35;
      this.mistPositions[p0 + 10] = ey + wy * 1.35;
      this.mistPositions[p0 + 11] = ez + wz * 1.35;

      // Keep a clear corridor right around the cockpit/chase camera so HUD & airframe stay razor sharp
      const nearFade = THREE.MathUtils.smoothstep(dist, 6.8, 22.0);
      const farFade = 1 - THREE.MathUtils.smoothstep(dist, MIST_BOX * 0.45, MIST_BOX * 0.96);
      const alpha = mistStrength * nearFade * farFade * (0.52 + 0.48 * this.mistSeeds[i]);
      this.mistAlphas[v0] = alpha;
      this.mistAlphas[v0 + 1] = alpha;
      this.mistAlphas[v0 + 2] = alpha;
      this.mistAlphas[v0 + 3] = alpha;
    }

    this.mistMesh.geometry.attributes.position.needsUpdate = true;
    this.mistMesh.geometry.attributes.aAlpha.needsUpdate = true;
  }

  public dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mistMesh.geometry.dispose();
    this.mistMaterial.dispose();
  }
}

// ============================================================================
// 2. Trail & VortexRig — Analytical Cylindrical-Normal 3D Sun-Lit Vortex Ribbons
// ============================================================================

const TRAIL_POINTS = 90;

export class Trail {
  public readonly mesh: THREE.Mesh;
  private world: Float64Array = new Float64Array(TRAIL_POINTS * 3);
  private age: Float32Array = new Float32Array(TRAIL_POINTS);
  private strength: Float32Array = new Float32Array(TRAIL_POINTS);
  private count = 0;
  private head = 0;
  private sinceSample = 0;
  private positions = new Float32Array(TRAIL_POINTS * 2 * 3);
  private widthDirs = new Float32Array(TRAIL_POINTS * 2 * 3);
  private faceDirs = new Float32Array(TRAIL_POINTS * 2 * 3);
  private alphas = new Float32Array(TRAIL_POINTS * 2);
  private axialAge = new Float32Array(TRAIL_POINTS * 2);
  private material: THREE.ShaderMaterial;
  private readonly lightSync = new SceneLightSync();
  private readonly tmpShift = new THREE.Vector3();

  constructor(private width: number, private lifetime: number, color: THREE.ColorRepresentation, coreTightness = 1.0) {
    const g = new THREE.BufferGeometry();
    const across = new Float32Array(TRAIL_POINTS * 2);
    for (let i = 0; i < TRAIL_POINTS; i++) {
      across[i * 2] = -1;
      across[i * 2 + 1] = 1;
    }
    g.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aWidthDir', new THREE.BufferAttribute(this.widthDirs, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aFaceDir', new THREE.BufferAttribute(this.faceDirs, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('alpha', new THREE.BufferAttribute(this.alphas, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAcross', new THREE.BufferAttribute(across, 1));
    g.setAttribute('aAge', new THREE.BufferAttribute(this.axialAge, 1).setUsage(THREE.DynamicDrawUsage));

    const idx: number[] = [];
    for (let i = 0; i < TRAIL_POINTS - 1; i++) {
      const a = i * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    g.setIndex(idx);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(color) },
        uTime: { value: 0 },
        uTightness: { value: coreTightness },
        uOpacityGain: { value: 1.0 },
        uAirshowOn: { value: 0.0 },
        uEmberOn: { value: 0.0 },
        uMythMode: { value: 0.0 },
        uMythCharge: { value: 0.35 },
        uSunDir: { value: this.lightSync.sunDir.clone() },
        uSunColor: { value: this.lightSync.sunColor.clone() },
        uSkyColor: { value: this.lightSync.skyColor.clone() },
        uGroundColor: { value: this.lightSync.groundColor.clone() },
        uAfterburner: { value: 0.0 },
        uNozzlePos: { value: new THREE.Vector3(0, 0, -14) },
        tDepth: { value: null },
        uHasDepth: { value: 0.0 },
        uResolution: { value: new THREE.Vector2(1280, 720) },
        uCamNearFar: { value: new THREE.Vector2(0.1, 2000) },
        uSoftness: { value: 2.2 },
      },
      vertexShader: /* glsl */ `
        attribute vec3 aWidthDir;
        attribute vec3 aFaceDir;
        attribute float alpha;
        attribute float aAcross;
        attribute float aAge;
        varying float vA;
        varying float vAcross;
        varying float vAge;
        varying vec3 vWidthDir;
        varying vec3 vFaceDir;
        varying vec3 vCamRelPos;
        varying float vViewDepth;
        void main() {
          vA = alpha;
          vAcross = aAcross;
          vAge = aAge;
          vWidthDir = aWidthDir;
          vFaceDir = aFaceDir;
          vCamRelPos = position;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vViewDepth = max(0.05, -mv.z);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uTime;
        uniform float uTightness;
        uniform float uOpacityGain;
        uniform float uAirshowOn;
        uniform float uEmberOn;
        uniform float uMythMode;
        uniform float uMythCharge;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        uniform vec3 uGroundColor;
        uniform float uAfterburner;
        uniform vec3 uNozzlePos;
        uniform sampler2D tDepth;
        uniform float uHasDepth;
        uniform vec2 uResolution;
        uniform vec2 uCamNearFar;
        uniform float uSoftness;

        varying float vA;
        varying float vAcross;
        varying float vAge;
        varying vec3 vWidthDir;
        varying vec3 vFaceDir;
        varying vec3 vCamRelPos;
        varying float vViewDepth;

        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float fbm(vec2 p) {
          return noise(p) * 0.56 + noise(p * 2.15 + vec2(2.7, -3.1)) * 0.29 + noise(p * 4.35 - vec2(1.9, 2.4)) * 0.15;
        }
        ${GLSL_VFX_COMMON}

        void main() {
          float u = clamp(vAcross, -1.0, 1.0);
          // Razor-clean narrow laminar core near wingtip/strake/nozzle, gently curling into wispy filaments downstream
          float focus = mix(2.25 * uTightness, 0.95, clamp(vAge * 1.25, 0.0, 1.0));
          float core = exp(-u * u * focus) * smoothstep(1.0, 0.65, abs(u));
          // Curl-turbulence trailing eddies
          vec2 flowUv = vec2(vAge * 16.0 - uTime * 4.2, u * 2.4 + sin(vAge * 9.5 + uTime * 1.4) * 0.45);
          float n1 = fbm(flowUv);
          float n2 = fbm(flowUv * 2.25 + vec2(4.3, -2.9));
          float curlDissolve = mix(0.84 + 0.16 * n1, smoothstep(0.16, 0.88, n1 * 0.62 + n2 * 0.38), smoothstep(0.08, 0.78, vAge));
          float nearCamFade = smoothstep(2.2, 6.5, vViewDepth);
          float depthFade = computeSoftDepthFade(tDepth, uHasDepth, uResolution, uCamNearFar, vViewDepth, uSoftness);

          float a = clamp(vA * core * curlDissolve * uOpacityGain * nearCamFade * depthFade, 0.0, 0.62);
          if (a < 0.0025) discard;

          // Analytical 3D cylindrical cross-section normal + downstream curl normal perturbation
          vec3 wDir = normalize(vWidthDir + vec3(1e-5, 0.0, 0.0));
          vec3 fDir = normalize(vFaceDir + vec3(0.0, 0.0, 1e-5));
          vec3 cylN = normalize(wDir * u + fDir * sqrt(max(0.04, 1.0 - u * u)));
          vec3 turbN = wDir * ((n1 - 0.5) * 0.88) + fDir * ((n2 - 0.5) * 0.48);
          vec3 N = normalize(cylN + turbN * (0.12 + 0.50 * vAge));

          vec3 sunD = normalize(uSunDir);
          vec3 viewDir = normalize(vCamRelPos + vec3(0.0, 0.0, -1e-5));

          // Crisp ice-white sunlit crest vs pale silver-blue shadow side (2-octave multiple scattering)
          float ndl = dot(N, sunD);
          float wrapSun = smoothstep(-0.32, 0.90, ndl);
          float crestSpec = pow(max(0.0, ndl), 2.4) * 0.32;
          float singleScat = wrapSun * (0.52 + 0.48 * (1.0 - exp(-core * 3.0)));
          float multiScat = 0.28 + 0.26 * clamp(0.5 + 0.5 * ndl, 0.0, 1.0);
          vec3 coolSky = mix(vec3(0.58, 0.72, 0.92), uSkyColor * 1.15 + vec3(0.28, 0.36, 0.48), 0.55);
          vec3 hemiAmb = mix(coolSky * 0.85, coolSky * 1.15, clamp(0.5 + 0.5 * N.y, 0.0, 1.0));
          // Keep daytime condensation crisp ice-white/silver-blue rather than muddy orange-brown
          vec3 sunClean = mix(vec3(1.02, 1.01, 0.99), uSunColor, 0.45);
          vec3 directLight = sunClean * (singleScat * 0.95 + multiScat * 0.42 + crestSpec);

          // Delicate forward Henyey-Greenstein Mie silver-lining toward sun
          float cosTheta = dot(viewDir, sunD);
          float mie = hgPhase(cosTheta, 0.74);
          vec3 silverRim = sunClean * (min(mie * 1.15, 1.65) * (0.28 + 0.72 * (1.0 - core * 0.55)));

          // Ultra-localized subtle warm afterburner shimmer strictly right at nozzle lip (never muddy downstream!)
          float distNoz = length(vCamRelPos - uNozzlePos);
          float abBounce = uAfterburner * exp(-distNoz * 0.36) * (0.80 + 0.20 * sin(uTime * 28.0 + vAge * 14.0));
          vec3 abLight = vec3(1.05, 0.56, 0.22) * (abBounce * 0.28);

          vec3 lighting = hemiAmb * 0.56 + directLight + silverRim * 0.40 + abLight;
          // Sleek, luminous airshow vapor dye (lightened cleanly toward sunlit mist so it never looks muddy brown)
          vec3 dyeSoft = mix(pow(max(uColor, vec3(0.02)), vec3(0.75)), vec3(0.96, 0.97, 1.0), 0.34);
          vec3 baseAlbedo = uAirshowOn > 0.5
            ? mix(dyeSoft * 0.72, dyeSoft * 1.18, wrapSun * 0.72 + core * 0.28)
            : uColor;

          vec3 col = baseAlbedo * lighting;
          if (uEmberOn > 0.5) {
            // Subtle warm sunset-copper rim shimmer near the nozzle only (no opaque orange stripe)
            float emberRim = core * (1.0 - vAge * 0.85) * exp(-distNoz * 0.14);
            col += vec3(0.95, 0.46, 0.18) * (emberRim * 0.22);
          }
          if (uMythMode > 0.5) {
            // Ionized electric-violet wingtip/LERX plasma luminescence (#7C3AED -> #E9D5FF)
            float freshFade = 1.0 - smoothstep(0.08, 0.90, vAge);
            float edgeBand = smoothstep(0.18, 0.84, abs(u)) * smoothstep(1.0, 0.68, abs(u));
            float viewFres = pow(1.0 - abs(dot(N, -viewDir)), 1.65);
            float iridWave = 0.5 + 0.5 * sin(vAge * 16.0 - uTime * 8.5 + u * 3.4);
            vec3 violetDeep = vec3(0.486, 0.227, 0.929); // #7C3AED
            vec3 violetHot = vec3(0.914, 0.835, 1.0);    // #E9D5FF
            vec3 iridCol = mix(violetDeep, violetHot, clamp(viewFres * 0.68 + iridWave * 0.38, 0.0, 1.0));
            float rimStrength = (edgeBand * 0.72 + viewFres * 0.35) * freshFade * (0.48 + 0.52 * uMythCharge);
            col = mix(col, col * vec3(0.76, 0.58, 1.12) + iridCol * 1.15, clamp(rimStrength, 0.0, 0.88));

            // Crackling high-G plasma arc filaments pulsing along the vortex ribbon core
            float arcWarp1 = (noise(vec2(vAge * 26.0 - uTime * 15.5, 3.7)) - 0.5) * 0.58;
            float arcWarp2 = (noise(vec2(vAge * 62.0 - uTime * 29.0, 9.1)) - 0.5) * 0.20;
            float arcDist = abs(u - (arcWarp1 + arcWarp2));
            float arcCore = exp(-arcDist * 28.0);
            float arcHalo = exp(-arcDist * 8.5);
            float burstGate = smoothstep(0.32 - 0.16 * uMythCharge, 0.86, noise(vec2(vAge * 9.5 - uTime * 7.8, 1.9)));
            float chargeBoost = (0.24 + 1.18 * uMythCharge) * freshFade * burstGate;
            col += violetDeep * (arcHalo * chargeBoost * 0.72);
            col += mix(violetDeep, vec3(0.98, 0.94, 1.0), arcCore) * (arcCore * chargeBoost * 1.55);
            a = clamp(a + (arcCore * 0.24 + edgeBand * 0.08) * chargeBoost * vA, 0.0, 0.78);
          }
          gl_FragColor = vec4(col, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
    });

    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.userData.noAO = true;

    this.mesh.onBeforeRender = (renderer, scene, camera) => {
      this.lightSync.syncFromRender(scene, camera);
      (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
      (this.material.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
      (this.material.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
      (this.material.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
      if (camera instanceof THREE.PerspectiveCamera) {
        (this.material.uniforms.uCamNearFar.value as THREE.Vector2).set(camera.near, camera.far);
      }
      const db = renderer.getDrawingBufferSize(this.material.uniforms.uResolution.value as THREE.Vector2);
      if (db.x < 1 || db.y < 1) (this.material.uniforms.uResolution.value as THREE.Vector2).set(1280, 720);
    };
  }

  public setLighting(state: VfxLightingState): void {
    this.lightSync.setManual(state);
    (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
    (this.material.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
    (this.material.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
    (this.material.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
    if (state.afterburnerIntensity !== undefined) {
      this.material.uniforms.uAfterburner.value = THREE.MathUtils.clamp(state.afterburnerIntensity, 0, 1.5);
    }
    if (state.nozzlePos) {
      (this.material.uniforms.uNozzlePos.value as THREE.Vector3).copy(state.nozzlePos);
    }
  }

  public setAfterburner(intensity: number, nozzlePos?: THREE.Vector3): void {
    this.material.uniforms.uAfterburner.value = THREE.MathUtils.clamp(intensity, 0, 1.5);
    if (nozzlePos) {
      (this.material.uniforms.uNozzlePos.value as THREE.Vector3).copy(nozzlePos);
    }
  }

  public setDepthTexture(depthTexture: THREE.Texture | null, softnessM = 2.2): void {
    this.material.uniforms.tDepth.value = depthTexture;
    this.material.uniforms.uHasDepth.value = depthTexture ? 1.0 : 0.0;
    this.material.uniforms.uSoftness.value = softnessM;
  }

  public setAppearance(color: THREE.ColorRepresentation, opacityGain = 1.0, airshowOn = false, emberOn = false): void {
    (this.material.uniforms.uColor.value as THREE.Color).set(color);
    this.material.uniforms.uOpacityGain.value = opacityGain;
    this.material.uniforms.uAirshowOn.value = airshowOn ? 1.0 : 0.0;
    this.material.uniforms.uEmberOn.value = emberOn ? 1.0 : 0.0;
  }

  public setMythMode(active: boolean, charge = 0.35): void {
    this.material.uniforms.uMythMode.value = active ? 1.0 : 0.0;
    this.material.uniforms.uMythCharge.value = THREE.MathUtils.clamp(charge, 0, 1);
  }

  public clear(): void {
    this.count = 0;
    this.head = 0;
  }

  /** Carry the trail with the world the jet rides (zero-GC). */
  public shift(delta: THREE.Vector3, rot: THREE.Quaternion | null, centre: THREE.Vector3): void {
    const v = this.tmpShift;
    for (let i = 0; i < TRAIL_POINTS; i++) {
      const o = i * 3;
      if (rot) {
        v.set(this.world[o] - centre.x, this.world[o + 1] - centre.y, this.world[o + 2] - centre.z).applyQuaternion(rot);
        this.world[o] = centre.x + v.x;
        this.world[o + 1] = centre.y + v.y;
        this.world[o + 2] = centre.z + v.z;
      } else {
        this.world[o] += delta.x;
        this.world[o + 1] += delta.y;
        this.world[o + 2] += delta.z;
      }
    }
  }

  /**
   * @param emitWorld emission point in world render units
   * @param strength 0..1 how much vapour is being made right now
   * @param camWorld camera position, render units
   * @param metresPerUnit conversion to the overlay's metres
   * @param camForward camera forward vector
   */
  public update(
    dt: number,
    emitWorld: THREE.Vector3,
    strength: number,
    camWorld: THREE.Vector3,
    metresPerUnit: number,
    camForward: THREE.Vector3,
  ): void {
    this.material.uniforms.uTime.value += dt;
    for (let i = 0; i < this.count; i++) this.age[(this.head - 1 - i + TRAIL_POINTS) % TRAIL_POINTS] += dt;
    this.sinceSample += dt;
    if (this.sinceSample > 1 / 40) {
      this.sinceSample = 0;
      const h = this.head;
      this.world[h * 3] = emitWorld.x;
      this.world[h * 3 + 1] = emitWorld.y;
      this.world[h * 3 + 2] = emitWorld.z;
      this.age[h] = 0;
      this.strength[h] = strength;
      this.head = (h + 1) % TRAIL_POINTS;
      this.count = Math.min(TRAIL_POINTS, this.count + 1);
    }

    // Build ribbon newest -> oldest in camera-relative metres with analytical cylindrical basis (W, F)
    let px = 0;
    let py = 0;
    let pz = 0;
    for (let i = 0; i < TRAIL_POINTS; i++) {
      const o = i * 6;
      if (i >= this.count) {
        this.positions.fill(0, o, o + 6);
        this.alphas[i * 2] = this.alphas[i * 2 + 1] = 0;
        this.axialAge[i * 2] = this.axialAge[i * 2 + 1] = 1;
        continue;
      }
      const j = (this.head - 1 - i + TRAIL_POINTS) % TRAIL_POINTS;
      const x = (this.world[j * 3] - camWorld.x) * metresPerUnit;
      const y = (this.world[j * 3 + 1] - camWorld.y) * metresPerUnit;
      const z = (this.world[j * 3 + 2] - camWorld.z) * metresPerUnit;

      let tx: number;
      let ty: number;
      let tz: number;
      if (i > 0) {
        tx = px - x;
        ty = py - y;
        tz = pz - z;
      } else if (this.count > 1) {
        const jNext = (this.head - 2 + TRAIL_POINTS) % TRAIL_POINTS;
        tx = x - (this.world[jNext * 3] - camWorld.x) * metresPerUnit;
        ty = y - (this.world[jNext * 3 + 1] - camWorld.y) * metresPerUnit;
        tz = z - (this.world[jNext * 3 + 2] - camWorld.z) * metresPerUnit;
      } else {
        tx = 0;
        ty = 0;
        tz = 1;
      }
      const tl = Math.hypot(tx, ty, tz);
      if (tl > 1e-6) {
        tx /= tl;
        ty /= tl;
        tz /= tl;
      } else {
        tx = 0;
        ty = 0;
        tz = 1;
      }

      // Unit width direction W perpendicular to trail tangent T and view vector (with collinearity fallback)
      let wx = ty * camForward.z - tz * camForward.y;
      let wy = tz * camForward.x - tx * camForward.z;
      let wz = tx * camForward.y - ty * camForward.x;
      let wl = Math.hypot(wx, wy, wz);
      if (wl < 1e-4) {
        // Tangent nearly parallel to camForward: fall back to world-up or world-right cross product
        if (Math.abs(ty) < 0.9) {
          wx = -tz;
          wy = 0;
          wz = tx;
        } else {
          wx = 0;
          wy = tz;
          wz = -ty;
        }
        wl = Math.hypot(wx, wy, wz) || 1;
      }
      const uwx = wx / wl;
      const uwy = wy / wl;
      const uwz = wz / wl;

      // Unit face-forward normal F = cross(W, T), flipped to face camera (-camForward)
      let fx = uwy * tz - uwz * ty;
      let fy = uwz * tx - uwx * tz;
      let fz = uwx * ty - uwy * tx;
      const fl = Math.hypot(fx, fy, fz) || 1;
      fx /= fl;
      fy /= fl;
      fz /= fl;
      if (fx * camForward.x + fy * camForward.y + fz * camForward.z > 0) {
        fx = -fx;
        fy = -fy;
        fz = -fz;
      }

      const t = Math.min(1, this.age[j] / this.lifetime);
      const w = this.width * (1 + t * 2.2) * 0.5;
      const sx = uwx * w;
      const sy = uwy * w;
      const sz = uwz * w;

      this.positions[o] = x - sx;
      this.positions[o + 1] = y - sy;
      this.positions[o + 2] = z - sz;
      this.positions[o + 3] = x + sx;
      this.positions[o + 4] = y + sy;
      this.positions[o + 5] = z + sz;

      this.widthDirs[o] = uwx;
      this.widthDirs[o + 1] = uwy;
      this.widthDirs[o + 2] = uwz;
      this.widthDirs[o + 3] = uwx;
      this.widthDirs[o + 4] = uwy;
      this.widthDirs[o + 5] = uwz;

      this.faceDirs[o] = fx;
      this.faceDirs[o + 1] = fy;
      this.faceDirs[o + 2] = fz;
      this.faceDirs[o + 3] = fx;
      this.faceDirs[o + 4] = fy;
      this.faceDirs[o + 5] = fz;

      const a = Math.max(0, 1 - t) * this.strength[j] * 0.58 * Math.min(1, i / 2);
      this.alphas[i * 2] = this.alphas[i * 2 + 1] = a;
      this.axialAge[i * 2] = this.axialAge[i * 2 + 1] = t;
      px = x;
      py = y;
      pz = z;
    }

    const geo = this.mesh.geometry;
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aWidthDir.needsUpdate = true;
    geo.attributes.aFaceDir.needsUpdate = true;
    geo.attributes.alpha.needsUpdate = true;
    geo.attributes.aAge.needsUpdate = true;
  }

  public dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}

export interface VortexRigInputs {
  wingtips: [THREE.Vector3, THREE.Vector3];
  strakes: [THREE.Vector3, THREE.Vector3];
  nozzles: [THREE.Vector3, THREE.Vector3];
  wingtipStrength: number;
  strakeStrength: number;
  contrailStrength: number;
  /** Optional afterburner boost glow [0..1] for warm amber nozzle bounce on nearby vortices/contrails. */
  boost?: number;
  /** Optional explicit sun direction override. */
  sunDir?: THREE.Vector3;
}

/**
 * Bundled wingtip, LERX/canard strake, and high-altitude contrail vortex emitters.
 * Stores all world points in double precision so shifting across orbital boundaries stays exact.
 */
export class VortexRig {
  public readonly wingtips: [Trail, Trail] = [new Trail(0.36, 2.2, 0xf6faff, 1.55), new Trail(0.36, 2.2, 0xf6faff, 1.55)];
  public readonly strakes: [Trail, Trail] = [new Trail(0.28, 1.25, 0xf4f9ff, 1.85), new Trail(0.28, 1.25, 0xf4f9ff, 1.85)];
  public readonly contrails: [Trail, Trail] = [new Trail(0.56, 5.2, 0xf2f7ff, 1.35), new Trail(0.56, 5.2, 0xf2f7ff, 1.35)];
  public readonly all: Trail[];

  private readonly tmpColA = new THREE.Color();
  private readonly tmpColB = new THREE.Color();
  private readonly tmpNozMid = new THREE.Vector3();

  constructor() {
    this.all = [...this.wingtips, ...this.strakes, ...this.contrails];
  }

  public setLighting(state: VfxLightingState): void {
    for (const t of this.all) t.setLighting(state);
  }

  public setDepthTexture(depthTexture: THREE.Texture | null, softnessM = 2.2): void {
    for (const t of this.all) t.setDepthTexture(depthTexture, softnessM);
  }

  public setAirshowSmoke(mode: AirshowSmokeId): void {
    if (mode === 'off') {
      this.wingtips[0].setAppearance(0xf6faff, 1.0, false, false);
      this.wingtips[1].setAppearance(0xf6faff, 1.0, false, false);
      this.contrails[0].setAppearance(0xf2f7ff, 1.0, false, false);
      this.contrails[1].setAppearance(0xf2f7ff, 1.0, false, false);
      return;
    }
    const isMythStorm = (mode as string) === 'myth_storm';
    const spec = AIRSHOW_SMOKE_BY_ID[mode];
    const colorHex = spec ? spec.colorHex : isMythStorm ? 0x6d28d9 : 0xd8dce4;
    const accentHex = spec ? spec.accentHex : isMythStorm ? 0xc084fc : 0xd8dce4;
    const isEmber = mode === 'ember';
    // Sleek, airy sunlit airshow tint (never muddy orange-brown opaque stripes)
    this.tmpColA.set(0xf6faff).lerp(this.tmpColB.set(accentHex), 0.56);
    this.wingtips[0].setAppearance(this.tmpColA, 0.88, true, isEmber);
    this.wingtips[1].setAppearance(this.tmpColA, 0.88, true, isEmber);

    this.tmpColA.set(colorHex).lerp(this.tmpColB.set(0xf4f8ff), isMythStorm ? 0.28 : 0.44);
    this.contrails[0].setAppearance(this.tmpColA, 0.82, true, isEmber);
    this.contrails[1].setAppearance(this.tmpColA, 0.82, true, isEmber);
  }

  public setMythMode(active: boolean, charge = 0.35): void {
    const clamped = THREE.MathUtils.clamp(charge, 0, 1);
    for (let i = 0; i < this.all.length; i++) {
      this.all[i].setMythMode(active, clamped);
    }
  }

  public addTo(parent: THREE.Object3D): void {
    for (const t of this.all) parent.add(t.mesh);
  }

  public clear(): void {
    for (const t of this.all) t.clear();
  }

  public shift(delta: THREE.Vector3, rot: THREE.Quaternion | null, centre: THREE.Vector3): void {
    for (const t of this.all) t.shift(delta, rot, centre);
  }

  public update(
    dt: number,
    input: VortexRigInputs,
    camWorld: THREE.Vector3,
    metresPerUnit: number,
    camForward: THREE.Vector3,
    lighting?: VfxLightingState,
  ): void {
    // Compute midpoint nozzle position in camera-relative metres for afterburner bounce light
    this.tmpNozMid
      .set(
        (0.5 * (input.nozzles[0].x + input.nozzles[1].x) - camWorld.x) * metresPerUnit,
        (0.5 * (input.nozzles[0].y + input.nozzles[1].y) - camWorld.y) * metresPerUnit,
        (0.5 * (input.nozzles[0].z + input.nozzles[1].z) - camWorld.z) * metresPerUnit,
      );

    const abIntensity = lighting?.afterburnerIntensity ?? input.boost ?? 0;
    for (let i = 0; i < this.all.length; i++) {
      this.all[i].setAfterburner(abIntensity, lighting?.nozzlePos ?? this.tmpNozMid);
      if (lighting) {
        this.all[i].setLighting(lighting);
      } else if (input.sunDir) {
        this.all[i].setLighting({ sunDir: input.sunDir });
      }
    }

    this.wingtips[0].update(dt, input.wingtips[0], input.wingtipStrength, camWorld, metresPerUnit, camForward);
    this.wingtips[1].update(dt, input.wingtips[1], input.wingtipStrength, camWorld, metresPerUnit, camForward);
    this.strakes[0].update(dt, input.strakes[0], input.strakeStrength, camWorld, metresPerUnit, camForward);
    this.strakes[1].update(dt, input.strakes[1], input.strakeStrength, camWorld, metresPerUnit, camForward);
    this.contrails[0].update(dt, input.nozzles[0], input.contrailStrength, camWorld, metresPerUnit, camForward);
    this.contrails[1].update(dt, input.nozzles[1], input.contrailStrength, camWorld, metresPerUnit, camForward);
  }

  public dispose(): void {
    for (const t of this.all) t.dispose();
  }
}

// ============================================================================
// 3. ShockEffects — Sun-Lit Prandtl-Glauert Vapor Cone & Thermodynamic Coupling
// ============================================================================

export class ShockEffects {
  public readonly group = new THREE.Group();
  private plasmaMat: THREE.ShaderMaterial;
  private coneMat: THREE.ShaderMaterial;
  private cone: THREE.Mesh;
  private coneDiscMat: THREE.ShaderMaterial;
  private coneDisc: THREE.Mesh;
  private collarMat: THREE.ShaderMaterial;
  private collar: THREE.Mesh;
  private conePulse = 0;
  private collarLife = 0;
  private coneOpacity = 0;
  private hypersonicConeMat: THREE.ShaderMaterial;
  private hypersonicCone: THREE.Mesh;
  private hypersonicOpacity = 0;

  private readonly lightSync = new SceneLightSync();
  private readonly condScratch: CondensationResult = {
    factor: 0,
    transonicConeFactor: 0,
    vortexFactor: 0,
    cpMin: 0,
    localPressurePa: 101325,
    localTempK: 288.15,
    dewPointK: 278,
    supersaturation: 0,
  };

  constructor() {
    this.plasmaMat = new THREE.ShaderMaterial({
      uniforms: { uHeat: { value: 0 }, uTime: { value: 0 } },
      vertexShader: `varying vec3 vN; varying vec3 vV; varying vec3 vP; void main(){ vP = position; vec4 mv = modelViewMatrix*vec4(position,1.0); vN = normalize(normalMatrix*normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix*mv; }`,
      fragmentShader: `uniform float uHeat; uniform float uTime; varying vec3 vN; varying vec3 vV; varying vec3 vP;
        void main(){
          float fres = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 4.8);
          float front = smoothstep(-0.18, -0.92, vP.z);
          float flick = 0.85 + 0.15 * sin(uTime * 37.0 + vP.z * 3.0) * sin(uTime * 23.0 + vP.x * 5.0);
          vec3 col = mix(vec3(1.0, 0.38, 0.10), vec3(1.0, 0.84, 0.62), front);
          float a = clamp(uHeat, 0.0, 1.0) * fres * front * flick * 0.48;
          gl_FragColor = vec4(col * a * 1.45, 1.0);
        }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const shell = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 24), this.plasmaMat);
    shell.scale.set(3.6, 1.6, 9.8);
    shell.position.z = -0.6;
    shell.renderOrder = 7;
    this.group.add(shell);

    // Sun-lit, Mie-scattered Prandtl-Glauert transonic condensation vapor cone
    const CONE_LEN = 3.8;
    const CONE_RAD = 2.75;
    this.coneMat = new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0 },
        uTime: { value: 0 },
        uMach: { value: 1 },
        uMythMode: { value: 0 },
        uSunDir: { value: this.lightSync.sunDir.clone() },
        uSunColor: { value: this.lightSync.sunColor.clone() },
        uSkyColor: { value: this.lightSync.skyColor.clone() },
        uGroundColor: { value: this.lightSync.groundColor.clone() },
      },
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uMach;
        varying float vAxial;
        varying float vAng;
        varying vec3 vN;
        varying vec3 vV;
        varying vec3 vWorldN;
        varying vec3 vWorldPos;
        varying float vLocalRad;
        void main() {
          vec3 p = position;
          vAxial = clamp(p.z / 3.8 + 0.5, 0.0, 1.0);
          vAng = atan(p.y, p.x);
          float pinch = pow(vAxial, 0.85);
          float wave = (sin(vAng * 5.0 + uTime * 24.0) + 0.45 * cos(vAng * 8.0 - uTime * 36.0)) * 0.045 * smoothstep(0.3, 0.95, vAxial);
          p.xy *= (0.86 + 0.14 * pinch) * (1.0 + wave);
          vLocalRad = length(p.xy) / 2.75;
          vec4 worldPos = modelMatrix * vec4(p, 1.0);
          vWorldPos = worldPos.xyz;
          vWorldN = normalize(mat3(modelMatrix) * normal);
          vec4 mv = viewMatrix * worldPos;
          vN = normalize(normalMatrix * normal);
          vV = normalize(-mv.xyz);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform float uTime;
        uniform float uMythMode;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        uniform vec3 uGroundColor;
        varying float vAxial;
        varying float vAng;
        varying vec3 vN;
        varying vec3 vV;
        varying vec3 vWorldN;
        varying vec3 vWorldPos;
        varying float vLocalRad;

        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float fbm(vec2 p) {
          return noise(p) * 0.55 + noise(p * 2.13 + 3.7) * 0.30 + noise(p * 4.41 - 1.9) * 0.15;
        }
        ${GLSL_VFX_COMMON}

        void main() {
          float coreClear = smoothstep(0.16, 0.44, vLocalRad);
          float front = smoothstep(0.08, 0.50, vAxial);
          float shockWall = exp(-pow((vAxial - 0.88) / 0.085, 2.0)) * 0.88;
          float rearCut = 1.0 - smoothstep(0.91, 1.0, vAxial);
          vec2 flowUv = vec2(vAng * 2.8, vAxial * 5.0 - uTime * 9.0);
          float fbmVal = fbm(flowUv);
          float cloud = smoothstep(0.26, 0.86, fbmVal * 0.82 + 0.24 * smoothstep(0.55, 0.92, vAxial));
          float ndv = abs(dot(normalize(vN), normalize(vV)));
          float rimLift = mix(0.96, 0.42, pow(ndv, 0.85));
          float dens = (front * cloud * 0.64 + shockWall * (0.44 + 0.45 * cloud)) * rearCut * coreClear * rimLift;
          float a = clamp(uOpacity * dens * 0.56, 0.0, 0.46);
          if (a < 0.004) discard;

          vec3 N = normalize(vWorldN);
          vec3 sunD = normalize(uSunDir);
          vec3 viewDir = normalize(vWorldPos);
          float wrapSun = smoothstep(-0.35, 0.92, dot(N, sunD));
          float powder = 0.62 + 0.38 * (1.0 - exp(-dens * 3.0));
          float mie = hgPhase(dot(viewDir, sunD), 0.74);

          vec3 hemiAmb = mix(uGroundColor * 0.85 + uSkyColor * 0.35, uSkyColor * 1.15 + vec3(0.20, 0.26, 0.35), clamp(0.5 + 0.5 * N.y, 0.0, 1.0));
          vec3 litCol = hemiAmb * 0.62 + uSunColor * (wrapSun * powder * 1.12) + uSunColor * min(mie * 1.25, 2.0) * (0.35 + 0.65 * (1.0 - ndv));
          vec3 shockTint = mix(vec3(0.90, 0.95, 1.0), vec3(1.0), clamp(shockWall * 0.65, 0.0, 1.0));
          vec3 finalCol = litCol * shockTint;
          if (uMythMode > 0.5) {
            // Electric-violet Singularity Mach Vapor Cone with crisp rippling ultraviolet shockwave rings
            float ringPhase1 = fract(vAxial * 4.4 - uTime * 4.4);
            float ringPhase2 = fract(vAxial * 8.8 - uTime * 7.2 + 0.35);
            float shockRing1 = exp(-pow((ringPhase1 - 0.5) / 0.072, 2.0));
            float shockRing2 = exp(-pow((ringPhase2 - 0.5) / 0.055, 2.0)) * 0.60;
            float ringMask = (shockRing1 + shockRing2) * smoothstep(0.10, 0.36, vAxial) * rearCut * coreClear;
            float plasmaRibs = pow(max(0.0, sin(vAng * 10.0 + vAxial * 9.0 - uTime * 14.0)), 5.0) * 0.45 * front;
            vec3 voidBase = vec3(0.18, 0.06, 0.38);
            vec3 uvElectric = vec3(0.56, 0.26, 1.0);
            vec3 uvCore = vec3(0.95, 0.89, 1.0);
            vec3 singCol = mix(voidBase, uvElectric, clamp(0.32 + 0.52 * (1.0 - ndv) + 0.36 * wrapSun, 0.0, 1.0));
            singCol = mix(singCol, uvCore, clamp(shockWall * 0.72 + ringMask * 0.65, 0.0, 1.0));
            singCol += uvElectric * (min(mie * 1.1, 1.8) * (1.0 - ndv) * 0.55 + plasmaRibs);
            singCol += uvCore * (ringMask * 1.25 + shockWall * 0.65);
            finalCol = singCol;
            a = clamp(a * 1.16 + uOpacity * ringMask * 0.24, 0.0, 0.64);
          }
          gl_FragColor = vec4(finalCol, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
    });
    const coneGeo = new THREE.ConeGeometry(CONE_RAD, CONE_LEN, 64, 24, true);
    coneGeo.rotateX(-Math.PI / 2);
    this.cone = new THREE.Mesh(coneGeo, this.coneMat);
    this.cone.position.z = 1.9;
    this.cone.renderOrder = 7;
    this.cone.visible = false;
    this.group.add(this.cone);

    this.coneDiscMat = new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0 },
        uTime: { value: 0 },
        uMythMode: { value: 0 },
        uSunDir: { value: this.lightSync.sunDir.clone() },
        uSunColor: { value: this.lightSync.sunColor.clone() },
        uSkyColor: { value: this.lightSync.skyColor.clone() },
      },
      vertexShader: `varying vec2 vP; varying vec3 vWorldPos; void main(){ vP = position.xy / 2.75; vec4 wp = modelMatrix * vec4(position, 1.0); vWorldPos = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }`,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform float uTime;
        uniform float uMythMode;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        varying vec2 vP;
        varying vec3 vWorldPos;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        ${GLSL_VFX_COMMON}
        void main() {
          float r = length(vP);
          float ang = atan(vP.y, vP.x);
          float n = 0.52 + 0.48 * noise(vec2(ang * 3.5 + uTime * 4.5, r * 6.5));
          // Turbulent soft-feathered inner & outer annulus bounds (zero geometric ring outline)
          float inner = smoothstep(0.42, 0.72, r + (n - 0.5) * 0.16);
          float outer = 1.0 - smoothstep(0.56, 0.93, r + (n - 0.5) * 0.16);
          float a = uOpacity * inner * outer * n * 0.14;
          if (a < 0.003) discard;
          float mie = hgPhase(dot(normalize(vWorldPos), normalize(uSunDir)), 0.72);
          vec3 col = uSkyColor * 0.68 + uSunColor * (0.76 + min(mie * 0.85, 1.5));
          if (uMythMode > 0.5) {
            float ringWave = exp(-pow((fract(r * 5.0 - uTime * 3.2) - 0.5) / 0.11, 2.0));
            col = mix(vec3(0.42, 0.16, 0.88), vec3(0.94, 0.86, 1.0), clamp(0.35 + ringWave * 0.65, 0.0, 1.0));
            a = clamp(a * (1.35 + ringWave * 0.8), 0.0, 0.34);
          }
          gl_FragColor = vec4(col, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
    });
    this.coneDisc = new THREE.Mesh(new THREE.RingGeometry(1.15, CONE_RAD, 56), this.coneDiscMat);
    this.coneDisc.position.z = 1.9 + CONE_LEN * 0.46;
    this.coneDisc.renderOrder = 7;
    this.coneDisc.visible = false;
    this.group.add(this.coneDisc);

    this.cone.onBeforeRender = (_renderer, scene, camera) => {
      this.lightSync.syncFromRender(scene, camera);
      (this.coneMat.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
      (this.coneMat.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
      (this.coneMat.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
      (this.coneMat.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
    };
    this.coneDisc.onBeforeRender = (_renderer, scene, camera) => {
      this.lightSync.syncFromRender(scene, camera);
      (this.coneDiscMat.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
      (this.coneDiscMat.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
      (this.coneDiscMat.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
    };

    this.collarMat = new THREE.ShaderMaterial({
      uniforms: { uOpacity: { value: 0 }, uMythMode: { value: 0 } },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform float uOpacity; uniform float uMythMode; varying vec2 vUv; void main(){
        float ring = pow(sin(vUv.y * 3.14159265), 1.6);
        vec3 baseCol = vec3(0.84, 0.93, 1.0);
        vec3 mythCol = mix(vec3(0.58, 0.24, 1.0), vec3(0.96, 0.90, 1.0), ring * 0.65);
        vec3 col = mix(baseCol, mythCol * 1.25, step(0.5, uMythMode));
        gl_FragColor = vec4(col * ring * uOpacity, 1.0);
      }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.collar = new THREE.Mesh(new THREE.TorusGeometry(2.1, 0.14, 12, 56), this.collarMat);
    this.collar.renderOrder = 8;
    this.collar.visible = false;
    this.group.add(this.collar);

    this.hypersonicConeMat = new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0 },
        uMach: { value: 1 },
        uTime: { value: 0 },
        uMythMode: { value: 0 },
      },
      vertexShader: `
        varying vec3 vN;
        varying vec3 vV;
        varying vec2 vUv;
        void main() {
          vUv = uv;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vN = normalize(normalMatrix * normal);
          vV = normalize(-mv.xyz);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        uniform float uOpacity;
        uniform float uMach;
        uniform float uTime;
        uniform float uMythMode;
        varying vec3 vN;
        varying vec3 vV;
        varying vec2 vUv;
        void main() {
          float fres = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 2.2);
          float rings = 0.82 + 0.18 * sin(vUv.y * 42.0 - uTime * 24.0);
          float lengthFade = smoothstep(1.0, 0.2, vUv.y) * smoothstep(0.0, 0.08, vUv.y);
          vec3 core = mix(vec3(0.92, 0.98, 1.0), vec3(0.96, 0.90, 1.0), step(0.5, uMythMode));
          vec3 rim = mix(vec3(0.25, 0.75, 1.0), vec3(0.56, 0.24, 1.0), step(0.5, uMythMode));
          vec3 col = mix(rim, core, fres);
          float a = uOpacity * pow(fres, 3.0) * rings * lengthFade;
          gl_FragColor = vec4(col * a * 0.9, 1.0);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const hConeGeo = new THREE.ConeGeometry(5.2, 22.0, 64, 1, true);
    hConeGeo.rotateX(-Math.PI / 2);
    this.hypersonicCone = new THREE.Mesh(hConeGeo, this.hypersonicConeMat);
    this.hypersonicCone.position.z = 2.5;
    this.hypersonicCone.renderOrder = 6;
    this.group.add(this.hypersonicCone);
    this.group.traverse((o) => {
      o.frustumCulled = false;
      o.userData.noAO = true;
    });
  }

  public setLighting(state: VfxLightingState): void {
    this.lightSync.setManual(state);
    (this.coneMat.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
    (this.coneMat.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
    (this.coneMat.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
    (this.coneMat.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
    (this.coneDiscMat.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
    (this.coneDiscMat.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
    (this.coneDiscMat.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
  }

  public setMythMode(active: boolean): void {
    const v = active ? 1.0 : 0.0;
    this.coneMat.uniforms.uMythMode.value = v;
    this.coneDiscMat.uniforms.uMythMode.value = v;
    this.collarMat.uniforms.uMythMode.value = v;
    this.hypersonicConeMat.uniforms.uMythMode.value = v;
  }

  public triggerVapourCone(): void {
    this.conePulse = 1;
    this.collarLife = 1;
  }

  public triggerShockCollar(): void {
    this.collarLife = Math.max(this.collarLife, 0.75);
  }

  public update(
    dt: number,
    timeSec: number,
    heat: number,
    mach = 0,
    airDensity = 0,
    aoaDeg = 0,
    relativeHumidity?: number,
    tempK?: number,
    pressurePa?: number,
  ): void {
    this.plasmaMat.uniforms.uHeat.value = heat;
    this.plasmaMat.uniforms.uTime.value = timeSec;
    this.conePulse = Math.max(0, this.conePulse - dt * 1.45);
    this.collarLife = Math.max(0, this.collarLife - dt * 2.8);

    const airFactor = THREE.MathUtils.smoothstep(airDensity, 0.08, 0.45);
    let sustained: number;
    if (relativeHumidity !== undefined) {
      // Exact Magnus-Tetens / isentropic dew-point thermodynamic condensation coupling
      const tAmb = tempK ?? THREE.MathUtils.lerp(220, 288.15, THREE.MathUtils.clamp(airDensity, 0, 1));
      const pAmb = pressurePa ?? Math.max(1000, airDensity * 101325);
      const cond = computeCondensationFactor(mach, aoaDeg, tAmb, pAmb, relativeHumidity, 1.4, this.condScratch);
      sustained = cond.transonicConeFactor * airFactor;
    } else {
      const transonicRise = THREE.MathUtils.smoothstep(mach, 0.96, 0.995);
      const transonicFall = 1 - THREE.MathUtils.smoothstep(mach, 1.005, 1.04);
      sustained = transonicRise * transonicFall * airFactor * (0.72 + 0.2 * THREE.MathUtils.clamp(Math.abs(aoaDeg) / 14, 0, 1));
    }

    const pulse = Math.pow(this.conePulse, 1.45) * 0.65 * Math.min(1, airFactor * 1.4 + 0.1);
    const targetCone = Math.min(0.85, Math.max(sustained, pulse));
    this.coneOpacity += (targetCone - this.coneOpacity) * (1 - Math.exp(-10 * dt));

    const coneRadScale = THREE.MathUtils.clamp(1.10 - (mach - 0.96) * 2.2, 0.72, 1.12);
    this.cone.scale.set(coneRadScale, coneRadScale, 1 + (1 - Math.max(this.conePulse, sustained * 0.5)) * 0.08);
    this.cone.position.z = 1.85 + THREE.MathUtils.clamp((mach - 0.97) * 5.0, -0.35, 1.25);
    this.coneMat.uniforms.uOpacity.value = this.coneOpacity;
    this.coneMat.uniforms.uTime.value = timeSec;
    this.coneMat.uniforms.uMach.value = mach;
    this.cone.visible = this.coneOpacity > 0.01;

    this.coneDisc.scale.setScalar(coneRadScale);
    this.coneDisc.position.z = this.cone.position.z + 1.75;
    this.coneDiscMat.uniforms.uOpacity.value = this.coneOpacity;
    this.coneDiscMat.uniforms.uTime.value = timeSec;
    this.coneDisc.visible = this.coneOpacity > 0.01;

    const cT = 1 - this.collarLife;
    this.collar.visible = this.collarLife > 0.01;
    if (this.collar.visible) {
      this.collar.position.z = 0.5 + cT * 9.5;
      this.collar.scale.setScalar(0.85 + cT * 1.35);
      this.collarMat.uniforms.uOpacity.value = Math.pow(this.collarLife, 1.6) * 0.28 * Math.max(0.2, airFactor);
    }

    if (mach > 1.15) {
      const radiusScale = THREE.MathUtils.clamp(1.5 / Math.sqrt(Math.max(0.01, mach * mach - 1)), 0.26, 2.2);
      this.hypersonicCone.scale.set(radiusScale, radiusScale, 1.0);
      const machFactor = THREE.MathUtils.smoothstep(mach, 1.15, 3.2);
      const densityFactor = Math.min(1, airDensity * 8 + 0.18);
      const targetOpacity = machFactor * densityFactor * 0.3;
      this.hypersonicOpacity += (targetOpacity - this.hypersonicOpacity) * (1 - Math.exp(-6.0 * dt));
      this.hypersonicConeMat.uniforms.uOpacity.value = this.hypersonicOpacity;
      this.hypersonicConeMat.uniforms.uMach.value = mach;
      this.hypersonicConeMat.uniforms.uTime.value = timeSec;
      this.hypersonicCone.visible = this.hypersonicOpacity > 0.01;
    } else {
      this.hypersonicOpacity = Math.max(0, this.hypersonicOpacity - dt * 4);
      this.hypersonicConeMat.uniforms.uOpacity.value = this.hypersonicOpacity;
      this.hypersonicCone.visible = this.hypersonicOpacity > 0.01;
    }
  }

  public dispose(): void {
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh) o.geometry.dispose();
    });
    this.plasmaMat.dispose();
    this.coneMat.dispose();
    this.coneDiscMat.dispose();
    this.collarMat.dispose();
    this.hypersonicConeMat.dispose();
  }
}

// ============================================================================
// 4. ExhaustSmoke — 6-Way Volumetric Sun-Lit Tire, Exhaust & Airshow Smoke
// ============================================================================

const SMOKE_MAX = 900;

export class ExhaustSmoke {
  public readonly mesh: THREE.Points;
  private world = new Float64Array(SMOKE_MAX * 3);
  private age = new Float32Array(SMOKE_MAX).fill(1e9);
  private life = new Float32Array(SMOKE_MAX).fill(1);
  private size0 = new Float32Array(SMOKE_MAX);
  private grow = new Float32Array(SMOKE_MAX);
  private alpha0 = new Float32Array(SMOKE_MAX);
  private rot0 = new Float32Array(SMOKE_MAX);
  private head = 0;
  private positions = new Float32Array(SMOKE_MAX * 3);
  private sizes = new Float32Array(SMOKE_MAX);
  private alphas = new Float32Array(SMOKE_MAX);
  private ageNorms = new Float32Array(SMOKE_MAX);
  private rotations = new Float32Array(SMOKE_MAX);
  private colors = new Float32Array(SMOKE_MAX * 3);
  private material: THREE.ShaderMaterial;
  private readonly lightSync = new SceneLightSync();
  private readonly tmp = new THREE.Vector3();
  private readonly tmpCol = new THREE.Color();
  private airshowMode: AirshowSmokeId = 'off';
  private mythCharge = 0.35;
  private rngSeed = 73;

  constructor() {
    this.colors.fill(1);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAlpha', new THREE.BufferAttribute(this.alphas, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aAgeNorm', new THREE.BufferAttribute(this.ageNorms, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aRot', new THREE.BufferAttribute(this.rotations, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aColor', new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage));

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uScale: { value: 500 },
        uColor: { value: new THREE.Color(0.86, 0.87, 0.90) },
        uTime: { value: 0 },
        uLight: { value: 1.0 },
        uAirshowOn: { value: 0 },
        uEmberGlow: { value: 0 },
        uMythSmoke: { value: 0.0 },
        uMythCharge: { value: 0.35 },
        uSunDir: { value: this.lightSync.sunDir.clone() },
        uSunColor: { value: this.lightSync.sunColor.clone() },
        uSkyColor: { value: this.lightSync.skyColor.clone() },
        uGroundColor: { value: this.lightSync.groundColor.clone() },
        uCamRight: { value: this.lightSync.camRight.clone() },
        uCamUp: { value: this.lightSync.camUp.clone() },
        uCamFwd: { value: this.lightSync.camFwd.clone() },
        uAfterburner: { value: 0.0 },
        uNozzlePos: { value: new THREE.Vector3(0, 0, -14) },
        tDepth: { value: null },
        uHasDepth: { value: 0.0 },
        uResolution: { value: new THREE.Vector2(1280, 720) },
        uCamNearFar: { value: new THREE.Vector2(0.1, 2000) },
        uSoftness: { value: 2.8 },
      },
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute float aAlpha;
        attribute float aAgeNorm;
        attribute float aRot;
        attribute vec3 aColor;
        uniform float uScale;
        varying float vAlpha;
        varying float vSeed;
        varying float vAge;
        varying float vRot;
        varying vec3 vTint;
        varying vec3 vCamRelPos;
        varying float vViewDepth;
        void main() {
          vCamRelPos = position;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          float camDist = max(0.1, -mv.z);
          vViewDepth = camDist;
          gl_PointSize = clamp(aSize * uScale / camDist, 0.0, 92.0);
          // Aggressive near-lens dissolve so puffs never balloon across the lower chase viewport
          vAlpha = aAlpha * smoothstep(5.5, 16.5, camDist);
          vAge = aAgeNorm;
          vRot = aRot;
          vTint = aColor;
          vSeed = fract(sin(aRot * 91.73 + dot(aColor, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uTime;
        uniform float uLight;
        uniform float uAirshowOn;
        uniform float uEmberGlow;
        uniform float uMythSmoke;
        uniform float uMythCharge;
        uniform vec3 uSunDir;
        uniform vec3 uSunColor;
        uniform vec3 uSkyColor;
        uniform vec3 uGroundColor;
        uniform vec3 uCamRight;
        uniform vec3 uCamUp;
        uniform vec3 uCamFwd;
        uniform float uAfterburner;
        uniform vec3 uNozzlePos;
        uniform sampler2D tDepth;
        uniform float uHasDepth;
        uniform vec2 uResolution;
        uniform vec2 uCamNearFar;
        uniform float uSoftness;

        varying float vAlpha;
        varying float vSeed;
        varying float vAge;
        varying float vRot;
        varying vec3 vTint;
        varying vec3 vCamRelPos;
        varying float vViewDepth;

        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        float billowFbm(vec2 p) {
          float a = noise(p * 2.4);
          float b = noise(p * 5.1 + vec2(3.7, -2.1));
          float c = noise(p * 9.8 - vec2(1.4, 4.6));
          return a * 0.54 + b * 0.31 + c * 0.15;
        }
        ${GLSL_VFX_COMMON}

        // Aerodynamic curl-wisped vapor filament density (sleek translucent jet wash, never a solid cotton ball)
        float samplePuffDensity(vec2 q, float seed, float ageNorm) {
          float r2 = dot(q, q);
          if (r2 >= 1.0) return 0.0;
          // Vortex-curled filamentous shear evolving with puff age
          vec2 warp = vec2(
            noise(q * 3.1 + vec2(seed * 17.0, ageNorm * 1.8)) - 0.5,
            noise(q * 3.1 + vec2(-seed * 13.0, ageNorm * 1.8 + 5.2)) - 0.5
          ) * (0.32 + 0.42 * ageNorm);
          float n = billowFbm(q * 1.15 + warp + vec2(seed * 11.3, -seed * 7.9));
          float erosion = mix(0.24, 0.60, ageNorm);
          float radial = pow(max(0.0, 1.0 - r2), 1.45);
          float raw = clamp(smoothstep(erosion, 0.96, radial + (n - 0.46) * 0.54), 0.0, 1.0);
          return raw * smoothstep(1.0, 0.62, r2);
        }

        void main() {
          if (vAlpha < 0.002) discard;
          vec2 p = gl_PointCoord * 2.0 - 1.0;
          // Billboard screen Y points up in world space (gl_PointCoord.y is top-down)
          vec2 pUp = vec2(p.x, -p.y);
          float r2 = dot(pUp, pUp);
          if (r2 > 1.0) discard;

          // Per-puff rotation + gentle turbulent roll over lifetime
          float ang = vRot + (vSeed - 0.5) * vAge * 1.55;
          float ca = cos(ang);
          float sa = sin(ang);
          vec2 q = vec2(pUp.x * ca - pUp.y * sa, pUp.x * sa + pUp.y * ca);

          float d0 = samplePuffDensity(q, vSeed, vAge);
          if (d0 < 0.01) discard;

          // Soft GPU Gems 3 depth-buffer fade (eliminates hard clipping into runways/wings/mountains)
          float depthFade = computeSoftDepthFade(tDepth, uHasDepth, uResolution, uCamNearFar, vViewDepth, uSoftness);
          float effDensity = uMythSmoke > 0.5 ? pow(d0, 0.80) : d0;
          float maxAlpha = uMythSmoke > 0.5 ? 0.78 : (uAirshowOn > 0.5 ? 0.54 : 0.36);
          float gain = uMythSmoke > 0.5 ? 1.32 : (uAirshowOn > 0.5 ? 0.88 : 0.72);
          float alpha = clamp(effDensity * vAlpha * gain * depthFade, 0.0, maxAlpha);
          if (alpha < 0.003) discard;

          // Synthesize 6-way volumetric surface normal in billboard space -> world space
          const float eps = 0.085;
          float dRx = samplePuffDensity(q + vec2(eps, 0.0), vSeed, vAge);
          float dLx = samplePuffDensity(q - vec2(eps, 0.0), vSeed, vAge);
          float dUy = samplePuffDensity(q + vec2(0.0, eps), vSeed, vAge);
          float dDy = samplePuffDensity(q - vec2(0.0, eps), vSeed, vAge);
          vec2 gradQ = vec2(dLx - dRx, dDy - dUy) * 1.45;
          vec2 gradScreen = vec2(gradQ.x * ca + gradQ.y * sa, -gradQ.x * sa + gradQ.y * ca);
          float sphZ = sqrt(max(0.10, 1.0 - r2));
          vec3 localN = normalize(vec3(pUp * 0.68 + gradScreen * 0.62, sphZ));
          vec3 worldN = normalize(uCamRight * localN.x + uCamUp * localN.y - uCamFwd * localN.z);

          // 2-tap directional self-shadowing + 2-octave multiple scattering (crisp sunlit crests, soft pale-blue shadows)
          vec3 sunD = normalize(uSunDir);
          vec2 sunScreen = vec2(dot(sunD, uCamRight), dot(sunD, uCamUp));
          vec2 sunQ = vec2(sunScreen.x * ca - sunScreen.y * sa, sunScreen.x * sa + sunScreen.y * ca);
          float occ1 = samplePuffDensity(q + sunQ * 0.18, vSeed, vAge);
          float occ2 = samplePuffDensity(q + sunQ * 0.38, vSeed, vAge);
          float shadowDepth = (occ1 * 0.62 + occ2 * 0.38) * (1.0 - 0.32 * max(0.0, dot(sunD, -uCamFwd)));
          float singleScatter = exp(-shadowDepth * 1.35);
          float multiScatter = exp(-shadowDepth * 0.35) * 0.58;
          float sunTrans = clamp(singleScatter * 0.72 + multiScatter, 0.0, 1.22);
          float powder = 0.54 + 0.46 * (1.0 - exp(-d0 * 3.0));
          float ndl = dot(worldN, sunD);
          float wrapNdl = smoothstep(-0.34, 0.88, ndl);
          float crestPop = pow(max(0.0, ndl), 2.2) * 0.28;

          // Delicate forward Henyey-Greenstein Mie backlit edge glow
          vec3 viewDir = normalize(vCamRelPos + vec3(0.0, 0.0, -1e-5));
          float cosTheta = dot(viewDir, sunD);
          float mieFwd = hgPhase(cosTheta, 0.74);
          float edgeTrans = clamp(1.0 - d0 * 0.55, 0.28, 1.0);
          vec3 sunClean = mix(vec3(1.02, 1.01, 0.99), uSunColor, 0.48);
          vec3 rimGlow = sunClean * (min(mieFwd * 1.25, 1.75) * edgeTrans * 0.42);

          // Cool silver-blue sky ambient on shadowed folds
          float skyW = clamp(0.5 + 0.5 * worldN.y, 0.0, 1.0);
          vec3 coolSky = mix(vec3(0.54, 0.68, 0.90), uSkyColor * 1.15 + vec3(0.24, 0.32, 0.44), 0.55);
          vec3 hemiAmb = mix(uGroundColor * 0.55 + coolSky * 0.52, coolSky * 1.12, skyW);

          // Ultra-localized subtle warm afterburner shimmer strictly right at nozzle exit (never an orange bomb!)
          float distNoz = length(vCamRelPos - uNozzlePos);
          float abBounce = uAfterburner * exp(-distNoz * 0.38) * (1.0 - smoothstep(0.05, 0.45, vAge));
          vec3 abLight = vec3(1.05, 0.54, 0.20) * (abBounce * 0.26);

          float litGain = mix(0.26, 1.0, uLight);
          vec3 directSun = sunClean * ((sunTrans * wrapNdl * powder * 1.08 + crestPop * sunTrans) * litGain);
          vec3 totalLight = hemiAmb * (0.50 + 0.32 * litGain) + directSun + rimGlow * litGain + abLight;

          // Sleek, airy sunlit airshow dye (blended gently with translucent white mist; zero muddy fireball or white confetti!)
          vec3 dyeSoft = mix(pow(max(vTint, vec3(0.02)), vec3(0.74)), vec3(0.95, 0.96, 1.0), 0.36);
          vec3 albedo = uAirshowOn > 0.5
            ? mix(dyeSoft * 0.74, dyeSoft * 1.16, wrapNdl * 0.72 + 0.28)
            : uColor * vTint;

          vec3 col = albedo * totalLight;
          if (uMythSmoke > 0.5) {
            // High-contrast daylight-readable Storm Veil: deep obsidian-violet core + vivid electric amethyst rim
            vec3 stormCore = vec3(0.10, 0.04, 0.20);
            vec3 stormMid = vec3(0.28, 0.10, 0.54);
            vec3 uvRim = vec3(0.65, 0.28, 1.0);
            vec3 silverViolet = vec3(0.95, 0.88, 1.0);

            float coreDensity = smoothstep(0.10, 0.78, d0);
            float billowShade = clamp(wrapNdl * sunTrans * 0.72 + 0.28 * skyW, 0.0, 1.0);
            // Preserve deep obsidian-violet silhouette contrast even over bright sunlit clouds & skyline
            vec3 stormCloud = mix(stormMid * (0.72 + 0.38 * litGain), stormCore * (0.76 + 0.24 * litGain), coreDensity * (1.0 - billowShade * 0.48));
            float outerRim = clamp((1.0 - d0 * 0.68) * smoothstep(0.04, 0.38, d0), 0.0, 1.0);
            float mieLift = clamp(min(mieFwd * 1.10, 1.45) + wrapNdl * 0.42 + crestPop * 1.25, 0.0, 1.35);
            float rimMask = clamp(outerRim * (0.58 + 0.62 * mieLift) + (1.0 - coreDensity) * 0.24, 0.0, 1.0);
            stormCloud += mix(uvRim, silverViolet, clamp(min(mieFwd * 0.50, 0.72) + crestPop * 1.3, 0.0, 1.0)) * (rimMask * (0.88 + 0.46 * litGain));
            stormCloud += vec3(0.62, 0.26, 1.0) * (abBounce * 0.48);

            // Brief bright white-violet jagged micro-lightning arcs & flickering sparks inside the plume behind nozzles
            float ageFade = (1.0 - smoothstep(0.04, 0.86, vAge)) * smoothstep(0.0, 0.025, vAge + 0.025);
            float freshNozzleBoost = 1.0 + 0.75 * (1.0 - smoothstep(0.0, 0.42, vAge));
            float rate = 8.2 + uMythCharge * 9.0;
            float phase = uTime * rate + vSeed * 47.0;
            float tCell = floor(phase);
            float subT = fract(phase);
            float flashRoll = hash(vec2(tCell, vSeed * 131.7));
            float flashGate = step(mix(0.48, 0.22, uMythCharge), flashRoll) * exp(-subT * 3.8) * ageFade;

            // Random orientation per lightning discharge inside the rotated puff plane
            float arcAng = hash(vec2(tCell * 1.73, vSeed * 59.3)) * 6.2831853;
            float ac = cos(arcAng);
            float as = sin(arcAng);
            vec2 lq = vec2(q.x * ac - q.y * as, q.x * as + q.y * ac);
            float jag =
              (noise(vec2(lq.x * 6.2 + tCell * 3.1, vSeed * 19.3)) - 0.5) * 0.44 +
              (noise(vec2(lq.x * 15.5 - tCell * 5.7, vSeed * 37.1)) - 0.5) * 0.16;
            float dMain = abs(lq.y - jag);
            float spanMask = smoothstep(0.88, 0.12, abs(lq.x)) * smoothstep(0.95, 0.24, r2);
            float arcCore = exp(-dMain * 23.0) * spanMask;
            float arcHalo = exp(-dMain * 6.8) * spanMask;

            // Secondary forked lightning branch
            float bJag = (noise(vec2(lq.x * 12.5 + tCell * 2.3, vSeed * 29.7)) - 0.5) * 0.15;
            float dBranch = abs((lq.y - jag * 0.52) - lq.x * 0.54 - bJag);
            float branchCore = exp(-dBranch * 25.0) * smoothstep(0.0, 0.10, lq.x) * smoothstep(0.78, 0.18, lq.x);

            // Crisp flickering white-violet micro-sparks suspended in the billowing plume
            vec2 spGrid = q * 4.9 + vec2(vSeed * 17.3 + uTime * 0.55, -vSeed * 11.7 + uTime * 1.35);
            vec2 spCell = floor(spGrid);
            vec2 spLocal = fract(spGrid) - 0.5;
            float spRnd = hash(spCell + vec2(vSeed * 71.0, 4.3));
            float spFlick = pow(0.5 + 0.5 * sin(uTime * 28.0 + spRnd * 48.0), 1.6);
            float spDot = smoothstep(0.25, 0.03, length(spLocal)) * step(0.73 - uMythCharge * 0.18, spRnd) * spFlick * ageFade * smoothstep(0.10, 0.46, d0);

            float flashPower = flashGate * (0.85 + 0.85 * uMythCharge) * freshNozzleBoost;
            // Internal amethyst illumination scatter inside the dark storm billow
            stormCloud += vec3(0.56, 0.22, 1.05) * (arcHalo * flashPower * 1.45 * smoothstep(0.06, 0.48, d0));
            // HDR white-violet jagged bolt + forked branch + bright sparks
            vec3 boltCol = mix(vec3(0.76, 0.42, 1.15), vec3(1.18, 0.98, 1.35), clamp(arcCore, 0.0, 1.0));
            stormCloud += boltCol * ((arcCore * 2.35 + branchCore * 1.55) * flashPower);
            stormCloud += vec3(1.12, 0.94, 1.32) * (spDot * (1.05 + 0.95 * uMythCharge) * freshNozzleBoost);

            col = stormCloud;
            alpha = clamp(alpha + ((arcCore + branchCore * 0.55) * flashPower * 0.42 + spDot * 0.30 * freshNozzleBoost) * vAlpha * depthFade, 0.0, 0.94);
          } else if (uEmberGlow > 0.5) {
            // Refined warm backlit copper-amber sheen strictly on fresh wispy core (zero orange bomb, zero white confetti dots)
            float coreSheen = exp(-r2 * 3.8) * (1.0 - smoothstep(0.05, 0.55, vAge));
            col += vec3(0.85, 0.40, 0.16) * (coreSheen * 0.18);
          }

          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.mesh = new THREE.Points(g, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.mesh.userData.noAO = true;

    this.mesh.onBeforeRender = (renderer, scene, camera) => {
      this.lightSync.syncFromRender(scene, camera);
      (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
      (this.material.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
      (this.material.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
      (this.material.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
      (this.material.uniforms.uCamRight.value as THREE.Vector3).copy(this.lightSync.camRight);
      (this.material.uniforms.uCamUp.value as THREE.Vector3).copy(this.lightSync.camUp);
      (this.material.uniforms.uCamFwd.value as THREE.Vector3).copy(this.lightSync.camFwd);
      if (camera instanceof THREE.PerspectiveCamera) {
        (this.material.uniforms.uCamNearFar.value as THREE.Vector2).set(camera.near, camera.far);
      }
      const db = renderer.getDrawingBufferSize(this.material.uniforms.uResolution.value as THREE.Vector2);
      if (db.x < 1 || db.y < 1) (this.material.uniforms.uResolution.value as THREE.Vector2).set(1280, 720);
    };
  }

  private nextRand(): number {
    this.rngSeed = (this.rngSeed * 16807) % 2147483647;
    return this.rngSeed / 2147483647;
  }

  public setLighting(state: VfxLightingState): void {
    this.lightSync.setManual(state);
    (this.material.uniforms.uSunDir.value as THREE.Vector3).copy(this.lightSync.sunDir);
    (this.material.uniforms.uSunColor.value as THREE.Color).copy(this.lightSync.sunColor);
    (this.material.uniforms.uSkyColor.value as THREE.Color).copy(this.lightSync.skyColor);
    (this.material.uniforms.uGroundColor.value as THREE.Color).copy(this.lightSync.groundColor);
    if (state.afterburnerIntensity !== undefined) {
      this.material.uniforms.uAfterburner.value = THREE.MathUtils.clamp(state.afterburnerIntensity, 0, 1.5);
    }
    if (state.nozzlePos) {
      (this.material.uniforms.uNozzlePos.value as THREE.Vector3).copy(state.nozzlePos);
    }
  }

  public setDepthTexture(depthTexture: THREE.Texture | null, softnessM = 2.8): void {
    this.material.uniforms.tDepth.value = depthTexture;
    this.material.uniforms.uHasDepth.value = depthTexture ? 1.0 : 0.0;
    this.material.uniforms.uSoftness.value = softnessM;
  }

  public setAirshowSmoke(mode: AirshowSmokeId): void {
    this.airshowMode = mode;
    const isMythStorm = (mode as string) === 'myth_storm';
    this.material.uniforms.uAirshowOn.value = mode === 'off' ? 0 : 1;
    this.material.uniforms.uEmberGlow.value = mode === 'ember' ? 1 : 0;
    this.material.uniforms.uMythSmoke.value = isMythStorm ? 1.0 : 0.0;
  }

  public setMythMode(active: boolean, charge?: number): void {
    if (charge !== undefined) {
      this.mythCharge = THREE.MathUtils.clamp(charge, 0, 1);
    }
    this.material.uniforms.uMythCharge.value = active ? this.mythCharge : 0.35;
    if ((this.airshowMode as string) === 'myth_storm') {
      this.material.uniforms.uMythSmoke.value = 1.0;
    }
  }

  public getAirshowSmoke(): AirshowSmokeId {
    return this.airshowMode;
  }

  public clear(): void {
    this.age.fill(1e9);
  }

  /** Release one puff at a world position (render units), optionally tinted (e.g. touchdown tire smoke). */
  public emit(world: THREE.Vector3, sizeM: number, growMps: number, lifeS: number, alpha: number, tint?: THREE.ColorRepresentation): void {
    const i = this.head;
    this.head = (this.head + 1) % SMOKE_MAX;
    this.world[i * 3] = world.x;
    this.world[i * 3 + 1] = world.y;
    this.world[i * 3 + 2] = world.z;
    this.age[i] = 0;
    this.life[i] = lifeS;
    this.size0[i] = sizeM;
    this.grow[i] = growMps;
    this.alpha0[i] = alpha;
    this.rot0[i] = this.nextRand() * Math.PI * 2;
    if (tint !== undefined) {
      this.tmpCol.set(tint);
      this.colors[i * 3] = this.tmpCol.r;
      this.colors[i * 3 + 1] = this.tmpCol.g;
      this.colors[i * 3 + 2] = this.tmpCol.b;
    } else {
      this.colors[i * 3] = this.colors[i * 3 + 1] = this.colors[i * 3 + 2] = 1;
    }
  }

  /** Carry the puffs with the world the jet rides (its orbit, and close in its spin). */
  public shift(delta: THREE.Vector3, rot: THREE.Quaternion | null, centre: THREE.Vector3): void {
    for (let i = 0; i < SMOKE_MAX; i++) {
      if (this.age[i] >= this.life[i]) continue;
      const o = i * 3;
      if (rot) {
        this.tmp.set(this.world[o] - centre.x, this.world[o + 1] - centre.y, this.world[o + 2] - centre.z).applyQuaternion(rot);
        this.world[o] = centre.x + this.tmp.x;
        this.world[o + 1] = centre.y + this.tmp.y;
        this.world[o + 2] = centre.z + this.tmp.z;
      } else {
        this.world[o] += delta.x;
        this.world[o + 1] += delta.y;
        this.world[o + 2] += delta.z;
      }
    }
  }

  /**
   * @param camWorld camera position, render units
   * @param metresPerUnit conversion to the overlay's metres
   * @param pxScale viewport height / (2 tan(fov/2)), for point sizes
   * @param light 0 (shadow / night) .. 1 (sunlit)
   * @param lighting optional explicit directional sun/sky/afterburner lighting overrides
   */
  public update(
    dt: number,
    camWorld: THREE.Vector3,
    metresPerUnit: number,
    pxScale: number,
    light: number,
    lighting?: VfxLightingState,
  ): void {
    this.material.uniforms.uScale.value = pxScale;
    this.material.uniforms.uTime.value += dt;
    const airshowLight = this.airshowMode === 'off' ? light : Math.max(light, 0.58);
    this.material.uniforms.uLight.value = THREE.MathUtils.clamp(airshowLight, 0, 1);
    (this.material.uniforms.uColor.value as THREE.Color).setRGB(0.93, 0.96, 1.0);

    if (lighting) {
      this.setLighting(lighting);
    }

    const mythScale = (this.airshowMode as string) === 'myth_storm' ? 1.18 : 1.0;

    for (let i = 0; i < SMOKE_MAX; i++) {
      const o = i * 3;
      const a = this.age[i];
      if (a >= this.life[i]) {
        this.alphas[i] = 0;
        this.sizes[i] = 0;
        this.ageNorms[i] = 1;
        continue;
      }
      this.age[i] = a + dt;
      const t = a / this.life[i];
      this.positions[o] = (this.world[o] - camWorld.x) * metresPerUnit;
      this.positions[o + 1] = (this.world[o + 1] - camWorld.y) * metresPerUnit;
      this.positions[o + 2] = (this.world[o + 2] - camWorld.z) * metresPerUnit;
      // Sleek aerodynamic jet-wash sizing: starts tightly matched to nozzle diameter (~0.42..0.58m),
      // expanding gradually downstream into wispy filaments instead of a giant round cotton-ball balloon
      const baseRadius = Math.min(this.size0[i], 0.58);
      const growRate = Math.min(this.grow[i], 1.45);
      this.sizes[i] = (baseRadius + growRate * Math.pow(a, 0.78)) * mythScale;
      const fadeIn = Math.min(1, a / 0.08);
      const fadeOut = (1 - t) * (1 - t);
      this.alphas[i] = this.alpha0[i] * fadeIn * fadeOut;
      this.ageNorms[i] = t;
      this.rotations[i] = this.rot0[i];
    }

    const geo = this.mesh.geometry;
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aSize.needsUpdate = true;
    geo.attributes.aAlpha.needsUpdate = true;
    geo.attributes.aAgeNorm.needsUpdate = true;
    geo.attributes.aRot.needsUpdate = true;
    geo.attributes.aColor.needsUpdate = true;
  }

  public dispose(): void {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
