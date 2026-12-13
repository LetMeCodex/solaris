import * as THREE from 'three';
import { Reflector } from 'three/examples/jsm/objects/Reflector.js';
import { AIR } from '../rendering/AirProfiles';
import { enhanceJetMaterials, type JetMaterialEnhancer } from '../rendering/JetMaterials';
import { perf } from '../rendering/Performance';
import { ShadowRig, VOGEL_PCSS_SHADOW_GLSL } from '../rendering/ShadowRig';
import { assetUrl } from '../utils/assetUrl';
import {
  AIRFRAMES,
  AIRFRAME_KEY,
  B2_ANCHORS,
  GRIPEN_ANCHORS,
  SU30_ANCHORS,
  JetModel,
  type AirframeAnchors,
  type AirframeId,
  type JetVisualState,
} from './JetModel';
import {
  JET_SKIN_BY_ID,
  chosenAirshowSmoke,
  chosenCanopyTint,
  chosenHoloAura,
  chosenJetSkin,
  setChosenAirshowSmoke,
  setChosenCanopyTint,
  setChosenHoloAura,
  setChosenJetSkin,
  type AirshowSmokeId,
  type CanopyTintId,
  type JetSkinId,
} from './JetSkins';
import { createJetSurfaceState } from './JetTelemetry';
import { MythAudioSynth } from './MythAudio';

const MYTH_TIER_ROMAN = ['I', 'II', 'III', 'IV', 'V'] as const;

export type HangarLightingPreset = 'hero' | 'studio';

export type HangarCameraPreset =
  | 'three_quarter'
  | 'top_planform'
  | 'tails'
  | 'nozzle'
  | 'cockpit'
  | 'orbit';

export interface HangarWorldSpec {
  id: string;
  label: string;
  subtitle: string;
  badge: string;
}

export const HANGAR_WORLDS: ReadonlyArray<HangarWorldSpec> = [
  { id: 'Earth', label: 'Earth', subtitle: 'Orbital Blue Limb · Clouds & Rayleigh Scatter', badge: 'TERRESTRIAL' },
  { id: 'Mars', label: 'Mars', subtitle: 'Rust Ochre Horizon · Thin Dust Haze', badge: 'ARID WORLD' },
  { id: 'Venus', label: 'Venus', subtitle: 'Dense Sulfuric Gold · Amber Cloud Deck', badge: 'SUPER-ROTATING' },
  { id: 'Titan', label: 'Titan', subtitle: 'Nitrogen Smog Haze · Burnt Saffron Limb', badge: 'SATURNIAN MOON' },
  { id: 'Saturn', label: 'Saturn', subtitle: 'Golden Gas Giant · Translucent Ring System', badge: 'RINGED GIANT' },
  { id: 'Jupiter', label: 'Jupiter', subtitle: 'Banded Ammonia Belts · Great Storm Limb', badge: 'GAS GIANT' },
  { id: 'Uranus', label: 'Uranus', subtitle: 'Cyan Methane Shell · Tilted Ice World', badge: 'ICE GIANT' },
  { id: 'Neptune', label: 'Neptune', subtitle: 'Deep Cobalt Methane · Supersonic High Clouds', badge: 'ICE GIANT' },
  { id: 'Observatory', label: 'Observatory', subtitle: 'Deep Space · Milky Way & Starlight', badge: 'DEEP SPACE' },
];

export interface HangarState {
  active: boolean;
  world: string;
  airframe: AirframeId;
  skin: JetSkinId;
  canopyTint: CanopyTintId;
  smoke: AirshowSmokeId;
  holoAura: boolean;
  lighting: HangarLightingPreset;
  cameraPreset: HangarCameraPreset;
  afterburner: number;
  gLoad: number;
  loading: boolean;
  mythCharge?: number;
  mythEventSeq?: number;
  mythEventKind?: 'hitmarker' | 'ritual' | 'shockwave';
  mythEventLabel?: string;
  mythEventSub?: string;
  mythEventTier?: number;
  mythEventX?: number;
  mythEventY?: number;
}

interface WorldMood {
  rimColor: THREE.Color;
  mistColor: THREE.Color;
  accentColor: THREE.Color;
  floorTint: THREE.Color;
  mistOpacity: number;
  rimIntensity: number;
}

interface CameraTargetPose {
  theta: number;
  phi: number;
  dist: number;
  target: THREE.Vector3;
  fov: number;
}

function createEpoxyReflectorShader(shadowUniforms: Record<string, THREE.IUniform>): {
  name: string;
  uniforms: Record<string, THREE.IUniform>;
  vertexShader: string;
  fragmentShader: string;
} {
  return {
    name: 'SolarisHangarEpoxyReflector',
    uniforms: {
      ...shadowUniforms,
      color: { value: new THREE.Color(0x8891a0) },
      tDiffuse: { value: null as THREE.Texture | null },
      textureMatrix: { value: new THREE.Matrix4() },
      uFloorBase: { value: new THREE.Color(0x05060a) },
      uWorldTint: { value: new THREE.Color(0x4ea8ff) },
      uSkinAccent: { value: new THREE.Color(0xff6218) },
      uFresnelMin: { value: 0.24 },
      uFresnelMax: { value: 0.78 },
      uStudioBoost: { value: 0.0 },
      uBlurRadius: { value: 0.0024 },
      uTime: { value: 0 },
      uAfterburner: { value: 0 },
      uGLoad: { value: 1 },
      uPulseAge: { value: 99 },
      uPulseOriginXZ: { value: new THREE.Vector2(0, 0) },
      // World XZ footprints of nose & main tires for razor-sharp contact occlusion on concrete
      uWheelNoseXZ: { value: new THREE.Vector2(0, -7.2) },
      uWheelMainLXZ: { value: new THREE.Vector2(-2.16, 1.15) },
      uWheelMainRXZ: { value: new THREE.Vector2(2.16, 1.15) },
      uWheelRadii: { value: new THREE.Vector4(0.28, 0.42, 0.36, 0.56) },
    },
    vertexShader: /* glsl */ `
      uniform mat4 textureMatrix;
      varying vec4 vProjUv;
      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying float vViewDepth;
      void main() {
        vLocalPos = position;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vProjUv = textureMatrix * vec4(position, 1.0);
        vec4 mvPos = viewMatrix * wp;
        vViewDepth = max(-mvPos.z, 0.0);
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform vec3 color;
      uniform vec3 uFloorBase;
      uniform vec3 uWorldTint;
      uniform vec3 uSkinAccent;
      uniform float uFresnelMin;
      uniform float uFresnelMax;
      uniform float uStudioBoost;
      uniform float uBlurRadius;
      uniform float uTime;
      uniform float uAfterburner;
      uniform float uGLoad;
      uniform float uPulseAge;
      uniform vec2 uPulseOriginXZ;
      uniform vec2 uWheelNoseXZ;
      uniform vec2 uWheelMainLXZ;
      uniform vec2 uWheelMainRXZ;
      uniform vec4 uWheelRadii;
      varying vec4 vProjUv;
      varying vec3 vWorldPos;
      varying vec3 vLocalPos;
      varying float vViewDepth;

      ${VOGEL_PCSS_SHADOW_GLSL}

      float floorHash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      float floorNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(floorHash(i), floorHash(i + vec2(1.0, 0.0)), u.x),
          mix(floorHash(i + vec2(0.0, 1.0)), floorHash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      float floorFbm(vec2 p) {
        return floorNoise(p) * 0.56 + floorNoise(p * 2.17 + vec2(4.1, 2.7)) * 0.29 + floorNoise(p * 4.53 + vec2(1.3, 8.2)) * 0.15;
      }

      vec3 sampleClean(vec4 pUv, vec2 offset) {
        vec4 q = pUv;
        q.xy += offset * pUv.w;
        vec3 c = texture2DProj(tDiffuse, q).rgb;
        return clamp(vec3(
          c.r >= 0.0 ? c.r : 0.0,
          c.g >= 0.0 ? c.g : 0.0,
          c.b >= 0.0 ? c.b : 0.0
        ), 0.0, 24.0);
      }

      // Razor-sharp elliptical tire + fore/aft wheel-chock contact occlusion on the concrete deck
      float tireContactOcc(vec2 xz, vec2 center, float rx, float rz) {
        vec2 d = (xz - center) / vec2(max(rx, 0.05), max(rz, 0.05));
        float dist2 = dot(d, d);
        float tightCore = exp(-dist2 * 3.8);
        float penumbra = exp(-dist2 * 1.15) * 0.54;
        // Fore/aft rubber chock pads flush against the tire contact patch
        vec2 dFore = (xz - (center + vec2(0.0, -rz * 0.85))) / vec2(rx * 0.95, rz * 0.34);
        vec2 dAft = (xz - (center + vec2(0.0, rz * 0.85))) / vec2(rx * 0.95, rz * 0.34);
        float chockOcc = (exp(-dot(dFore, dFore) * 3.2) + exp(-dot(dAft, dAft) * 3.2)) * 0.72;
        return clamp(max(tightCore, penumbra) + chockOcc * 0.45, 0.0, 0.96);
      }

      void main() {
        // Wet-concrete slab grid (4.8m poured panels) + expansion-joint roughness & damp puddle variation
        vec2 slabCell = floor((vWorldPos.xz + vec2(2.4, 2.0)) / 4.8);
        float slabTone = 0.91 + 0.14 * floorHash(slabCell * 3.17);
        vec2 slabGrid = abs(fract((vWorldPos.xz + vec2(2.4, 2.0)) / 4.8) - 0.5);
        float slabEdge = max(slabGrid.x, slabGrid.y);
        float slabSeam = smoothstep(0.491, 0.4975, slabEdge);
        float slabBevel = smoothstep(0.484, 0.491, slabEdge) * (1.0 - slabSeam);

        float microGrain = floorFbm(vWorldPos.xz * 7.5);
        float trowelSweep = floorFbm(vec2(vWorldPos.x * 1.35, vWorldPos.z * 0.55) + slabCell * 1.9);
        float puddleField = floorFbm(vWorldPos.xz * 0.28 + vec2(2.4, -1.3));
        // Expansion joints trap moisture while slab centers vary cleanly from damp-gloss to satin troweled concrete
        float wetMask = clamp(smoothstep(0.36, 0.72, puddleField) * 0.78 + slabBevel * 0.35 + (trowelSweep - 0.5) * 0.24, 0.08, 1.0);
        wetMask *= (1.0 - slabSeam * 0.85);

        // Variable-roughness multi-tap planar reflection (razor-crisp in wet puddles, softly diffused on dry concrete)
        float effBlur = mix(uBlurRadius * 1.95, uBlurRadius * 0.32, wetMask);
        vec2 normalJitter = vec2(microGrain - 0.5, trowelSweep - 0.5) * mix(0.0022, 0.00035, wetMask);
        vec4 jitterUv = vProjUv;
        jitterUv.xy += normalJitter * vProjUv.w;

        vec3 refl = sampleClean(jitterUv, vec2(0.0)) * 0.34;
        refl += sampleClean(jitterUv, vec2( effBlur,  effBlur * 0.62)) * 0.165;
        refl += sampleClean(jitterUv, vec2(-effBlur,  effBlur * 0.62)) * 0.165;
        refl += sampleClean(jitterUv, vec2( effBlur * 0.62, -effBlur)) * 0.165;
        refl += sampleClean(jitterUv, vec2(-effBlur * 0.62, -effBlur)) * 0.165;

        vec3 V = normalize(cameraPosition - vWorldPos);
        float ndv = clamp(abs(V.y), 0.0, 1.0);
        // Physical Schlick Fresnel modulated by concrete wetness & expansion-joint micro-roughness
        float fresnel = mix(uFresnelMin, uFresnelMax, pow(1.0 - ndv, 2.35)) * mix(0.62, 1.22, wetMask);

        // Real 3-cascade Vogel-disk PCSS directional shadow from the aircraft + razor-sharp tire contact AO
        float csmVis = solarisSampleCSM(vWorldPos, vec3(0.0, 1.0, 0.0), vViewDepth);
        float occNose = tireContactOcc(vWorldPos.xz, uWheelNoseXZ, uWheelRadii.x, uWheelRadii.y);
        float occMainL = tireContactOcc(vWorldPos.xz, uWheelMainLXZ, uWheelRadii.z, uWheelRadii.w);
        float occMainR = tireContactOcc(vWorldPos.xz, uWheelMainRXZ, uWheelRadii.z, uWheelRadii.w);
        float tireContact = clamp(max(occNose, max(occMainL, occMainR)), 0.0, 0.96);

        float r = length(vLocalPos.xy);
        float poolGlow = exp(-(r * r) / (11.5 * 11.5));
        float turntableBand = smoothstep(11.35, 11.0, r);
        float outerFade = 1.0 - smoothstep(15.2, 18.0, r);

        float gNorm = clamp((uGLoad - 1.0) / 8.0, 0.0, 1.0);
        float ringHarmonic = exp(-pow((r - 11.12) / 0.28, 2.0)) * (0.14 + 0.14 * sin(uTime * 1.8 - atan(vLocalPos.y, vLocalPos.x) * 2.0) + 0.55 * uAfterburner + 0.35 * gNorm);
        float jetBlastWave = smoothstep(4.5, 13.5, vWorldPos.z) * exp(-(vWorldPos.x * vWorldPos.x) / 9.5) * uAfterburner * (0.65 + 0.35 * sin(vWorldPos.z * 2.2 - uTime * 14.0));
        float dPulse = length(vWorldPos.xz - uPulseOriginXZ) - uPulseAge * 20.0;
        float pulseRing = exp(-dPulse * dPulse * 1.6) * exp(-uPulseAge * 1.35) * step(uPulseAge, 3.0);

        float concreteMicro = (0.86 + 0.16 * microGrain) * slabTone;
        float underJetPool = exp(-(vWorldPos.x * vWorldPos.x) / 9.5 - ((vWorldPos.z - 2.2) * (vWorldPos.z - 2.2)) / 24.0);
        float centerLine = smoothstep(0.085, 0.032, abs(vWorldPos.x)) * smoothstep(13.5, 5.0, abs(vWorldPos.z)) * (1.0 - smoothstep(0.015, 0.032, abs(vWorldPos.x)) * 0.15);

        vec3 base = uFloorBase * (0.72 + 0.62 * poolGlow + 0.36 * uStudioBoost) * concreteMicro;
        base *= 1.0 - slabSeam * 0.52;
        base += vec3(0.022, 0.024, 0.028) * poolGlow * turntableBand * concreteMicro * mix(0.45, 1.0, csmVis);
        // Subtle warm key specular sheen along expansion-joint bevels
        base += vec3(0.032, 0.029, 0.024) * slabBevel * poolGlow * csmVis;
        base += vec3(0.075, 0.048, 0.012) * centerLine * (0.42 + 0.35 * turntableBand) * mix(0.48, 1.0, csmVis);
        base += uWorldTint * (0.002 + 0.006 * poolGlow) * turntableBand;
        base += uSkinAccent * underJetPool * (0.022 + 0.065 * uAfterburner);
        base += mix(uWorldTint, uSkinAccent, 0.85) * (ringHarmonic * 0.035 + jetBlastWave * 0.28 + pulseRing * 0.42);

        // Shadow & razor-sharp tire contact grounding darken both diffuse concrete & occluded sky bounce cleanly
        float floorShadowVis = mix(0.22, 1.0, csmVis) * (1.0 - tireContact * 0.92);
        vec3 reflContrib = refl * fresnel * color * mix(1.04, 1.18, uStudioBoost) * mix(0.46, 1.0, csmVis) * (1.0 - tireContact * 0.84);
        vec3 col = base * floorShadowVis + reflContrib;
        col *= mix(0.76, 1.0, outerFade);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  };
}

const WORLD_PALETTE_ACCENT: Record<string, { hex: number; mist: number; mistOp: number; rim: number }> = {
  Earth: { hex: 0x62b6ff, mist: 0x263242, mistOp: 0.055, rim: 2.3 },
  Mars: { hex: 0xff8d52, mist: 0xd96b38, mistOp: 0.18, rim: 2.5 },
  Venus: { hex: 0xffd070, mist: 0xe8af4a, mistOp: 0.22, rim: 2.7 },
  Titan: { hex: 0xff9a38, mist: 0xd97324, mistOp: 0.24, rim: 2.5 },
  Saturn: { hex: 0xf7d794, mist: 0xd9b873, mistOp: 0.13, rim: 2.4 },
  Jupiter: { hex: 0xf0ad78, mist: 0xc98455, mistOp: 0.14, rim: 2.5 },
  Uranus: { hex: 0x72ebe4, mist: 0x4bc2bd, mistOp: 0.16, rim: 2.5 },
  Neptune: { hex: 0x5292ff, mist: 0x346cd6, mistOp: 0.16, rim: 2.6 },
  Observatory: { hex: 0x99b8ff, mist: 0x161d2b, mistOp: 0.025, rim: 2.0 },
};

function computeWorldMood(worldId: string): WorldMood {
  const pal = WORLD_PALETTE_ACCENT[worldId] ?? WORLD_PALETTE_ACCENT.Earth;
  const air = AIR[worldId];
  const rim = new THREE.Color(pal.hex);
  if (air) {
    // Blend measured Rayleigh/Mie chromaticity from AirProfiles into the palette rim
    const rSum = air.rayleigh[0] + air.rayleigh[1] + air.rayleigh[2];
    const rayCol =
      rSum > 1e-6
        ? new THREE.Color(air.rayleigh[0] / rSum, air.rayleigh[1] / rSum, air.rayleigh[2] / rSum).multiplyScalar(1.6)
        : new THREE.Color(pal.hex);
    const mieCol = new THREE.Color(air.mieTint[0], air.mieTint[1], air.mieTint[2]);
    const atmoCol = rayCol.lerp(mieCol, 0.55);
    rim.lerp(atmoCol, 0.35);
  }
  const mist = new THREE.Color(pal.mist);
  const accent = rim.clone().lerp(new THREE.Color(0xffffff), 0.18);
  const floorTint = rim.clone().lerp(new THREE.Color(0x3a404c), 0.82);
  return {
    rimColor: rim,
    mistColor: mist,
    accentColor: accent,
    floorTint,
    mistOpacity: pal.mistOp,
    rimIntensity: pal.rim,
  };
}

function initialHangarAirframe(): AirframeId {
  try {
    const v = globalThis.localStorage?.getItem(AIRFRAME_KEY);
    if (v === 'gripen' || v === 'su30' || v === 'b2') return v;
  } catch {
    /* ignore storage error */
  }
  return 'su30';
}

export function resolveHangarWorld(name?: string | null): string {
  if (!name) return 'Earth';
  const low = name.trim().toLowerCase();
  const hit = HANGAR_WORLDS.find((w) => w.id.toLowerCase() === low);
  return hit ? hit.id : 'Earth';
}

/**
 * Dedicated 3D Aerospace Hangar Studio rendered through LensPipeline's overlay pass while the
 * live 3D Solaris world shines outside the panoramic airlock behind the jet.
 */
export class HangarStudio {
  public readonly scene = new THREE.Scene();
  public readonly camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 320);

  private state: HangarState = {
    active: false,
    world: 'Earth',
    airframe: initialHangarAirframe(),
    skin: chosenJetSkin(),
    canopyTint: chosenCanopyTint(),
    smoke: chosenAirshowSmoke(),
    holoAura: chosenHoloAura(),
    lighting: 'hero',
    cameraPreset: 'three_quarter',
    afterburner: 0,
    gLoad: 1,
    loading: false,
  };

  private listeners = new Set<(s: HangarState) => void>();
  private disposables: Array<{ dispose(): void }> = [];
  private disposed = false;

  // Aircraft & ground rigs
  private jetMount = new THREE.Group();
  private hangarBayGroup = new THREE.Group();
  private chockRigGroup = new THREE.Group();
  private modelCache: Partial<Record<AirframeId, JetModel>> = {};
  private enhancerCache: Partial<Record<AirframeId, JetMaterialEnhancer>> = {};
  private activeModel: JetModel | null = null;
  private activeEnhancer: JetMaterialEnhancer | null = null;
  private loadToken = 0;
  private snapGearOnNextUpdate = false;
  private groundShadowMat!: THREE.MeshBasicMaterial;
  private groundShadowMesh!: THREE.Mesh;

  // Hangar architecture groups
  private reflector!: Reflector;
  private reflectionBackdrop!: THREE.Mesh;
  private reflectionBackdropMat!: THREE.MeshBasicMaterial;
  private fwdStormBackdrop!: THREE.Group;
  private overheadRoofGroup = new THREE.Group();
  private softboxMats: THREE.MeshBasicMaterial[] = [];
  private worldAccentMats: THREE.MeshBasicMaterial[] = [];
  private airlockTrimMats: THREE.MeshBasicMaterial[] = [];
  private deckMistMat!: THREE.MeshBasicMaterial;
  private airlockGlassMat!: THREE.MeshPhysicalMaterial;

  // Studio Lights, 3-Cascade CSM ShadowRig & Per-World PMREM Reflections
  private shadowRig!: ShadowRig;
  private keyLight!: THREE.DirectionalLight;
  private rimLight!: THREE.DirectionalLight;
  private warmEdgeRimL!: THREE.DirectionalLight;
  private warmEdgeRimR!: THREE.DirectionalLight;
  private fillHemi!: THREE.HemisphereLight;
  private underFillL!: THREE.PointLight;
  private underFillR!: THREE.PointLight;
  private abGlowLight!: THREE.PointLight;
  private worldEnvCache = new Map<string, THREE.WebGLRenderTarget>();
  private floorPulseAge = 99;
  private readonly keyDirScratch = new THREE.Vector3(-0.34, 0.86, -0.38).normalize();
  private readonly focusOriginScratch = new THREE.Vector3(0, 1.6, -0.6);
  private readonly bellyBounceScratch = new THREE.Color(0x3a4352);
  private readonly warmRimScratch = new THREE.Color(0xffdfa8);
  private readonly raycaster = new THREE.Raycaster();
  private readonly ptrNdc = new THREE.Vector2();
  private pointerDownClient = new Map<number, { x: number; y: number }>();

  // Myth × Machine · Legend interactive audio, combo & dynamic storm lighting
  private mythAudio = new MythAudioSynth();
  private mythEventSeq = 0;
  private mythClickCombo = 0;
  private mythLastClickMs = 0;
  private wasMythLighting = false;
  private readonly mythProjTmp = new THREE.Vector3();
  private readonly mythStormColor = new THREE.Color(0x9d4edd);
  private readonly mythFillBaseColor = new THREE.Color(0xdbe4f2);

  // Camera & pointer interaction state
  private dom: HTMLElement | null = null;
  private activePointers = new Map<number, { x: number; y: number }>();
  private pinchDist = 0;
  private curTheta = -Math.PI * 0.85;
  private curPhi = THREE.MathUtils.degToRad(84.5);
  private curDist = 16.6;
  private curTarget = new THREE.Vector3(0, 2.3, -1.0);
  private curFov = 42;
  private targetTheta = -Math.PI * 0.85;
  private targetPhi = THREE.MathUtils.degToRad(84.5);
  private targetDist = 16.6;
  private targetAim = new THREE.Vector3(0, 2.3, -1.0);
  private targetFov = 42;
  private readonly surfacesScratch = createJetSurfaceState();
  private readonly rendererRef: THREE.WebGLRenderer | null;
  private eqChockMat!: THREE.MeshStandardMaterial;
  private eqChockStripeMat!: THREE.MeshStandardMaterial;
  private eqRubberMat!: THREE.MeshStandardMaterial;
  private eqSteelMat!: THREE.MeshStandardMaterial;
  private eqCartMat!: THREE.MeshStandardMaterial;
  private eqScreenMat!: THREE.MeshBasicMaterial;

  constructor(renderer?: THREE.WebGLRenderer) {
    this.rendererRef = renderer ?? null;
    this.scene.add(this.jetMount);
    this.scene.add(this.chockRigGroup);
    this.buildLights();
    this.buildArchitecture();
    this.applyWorldMood(this.state.world);
    this.applyLightingPreset(this.state.lighting);
    this.snapCameraToPreset('three_quarter', true);
  }

  // ------------------------------------------------------------------ public API

  public getState(): HangarState {
    return { ...this.state };
  }

  public subscribe(fn: (s: HangarState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const fn of this.listeners) fn(snapshot);
  }

  public isActive(): boolean {
    return this.state.active;
  }

  public ensureEnvironment(renderer: THREE.WebGLRenderer, worldId = this.state.world, lighting = this.state.lighting): void {
    const key = `${worldId}|${lighting}`;
    const existing = this.worldEnvCache.get(key);
    if (existing) {
      this.scene.environment = existing.texture;
      return;
    }

    const mood = computeWorldMood(worldId);
    const hero = lighting === 'hero';
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();

    const es = new THREE.Scene();
    const bgCol = hero
      ? new THREE.Color(0x05070c)
      : new THREE.Color(0x1e2128);
    es.background = bgCol;

    // HDR Studio Softbox & Automotive Atelier PMREM Sphere: continuous soft-edged light-formers
    // wrap cleanly across sculpted intakes, spine curves, & gold-iridescent canopy with zero hard seams.
    const hdrDomeGeo = new THREE.SphereGeometry(24, 48, 32);
    const hdrDomeMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      uniforms: {
        uHero: { value: hero ? 1.0 : 0.0 },
        uObservatory: { value: worldId === 'Observatory' ? 1.0 : 0.0 },
        uAccent: { value: mood.accentColor.clone() },
        uRim: { value: mood.rimColor.clone() },
      },
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uHero;
        uniform float uObservatory;
        uniform vec3 uAccent;
        uniform vec3 uRim;
        varying vec3 vDir;
        void main() {
          vec3 d = normalize(vDir);
          float h = d.y;
          // Studio backdrop base gradient (rich obsidian floor bounce -> satin dark ceiling)
          vec3 studioBase = mix(
            mix(vec3(0.06, 0.07, 0.09), vec3(0.025, 0.03, 0.045), smoothstep(-0.3, 0.4, h)),
            mix(vec3(0.18, 0.20, 0.24), vec3(0.12, 0.14, 0.18), smoothstep(-0.3, 0.5, h)),
            1.0 - uHero
          );
          // 3 soft-feathered overhead linear studio softboxes (sculpt fuselage chines cleanly!)
          float topMask = smoothstep(0.35, 0.88, h);
          float stripC = exp(-pow(d.x / 0.14, 2.0)) * exp(-pow((h - 0.82) / 0.22, 2.0));
          float stripL = exp(-pow((d.x + 0.54) / 0.13, 2.0)) * exp(-pow((h - 0.68) / 0.25, 2.0));
          float stripR = exp(-pow((d.x - 0.54) / 0.13, 2.0)) * exp(-pow((h - 0.68) / 0.25, 2.0));
          float softboxes = (stripC * 1.45 + (stripL + stripR) * 1.10) * topMask * mix(1.22, 1.08, uHero);
          vec3 boxCol = mix(vec3(1.0, 0.98, 0.95), vec3(0.96, 0.98, 1.0), 0.35) * softboxes * 2.2;

          // Broad side rim cyclorama scrims + faint world-mood horizon scatter
          float sideScrim = exp(-pow((abs(d.x) - 0.92) / 0.24, 2.0)) * exp(-pow((h - 0.14) / 0.28, 2.0));
          vec3 sideCol = mix(vec3(0.85, 0.88, 0.94), uAccent, 0.08) * sideScrim * mix(1.35, 0.55, uHero);

          // Grazing world-tinted horizon ribbon + aft silhouette kicker
          float hz = exp(-pow((h - 0.04) / 0.16, 2.0));
          vec3 rimTint = mix(vec3(0.18, 0.22, 0.28), uRim, 0.28);
          vec3 aftRim = rimTint * hz * (0.28 + 0.45 * smoothstep(0.2, 0.95, d.z));

          // Observatory starlight micro-specks for crisp diamond canopy & metallic sheen
          vec3 obsStars = vec3(0.0);
          if (uObservatory > 0.5 && h > -0.1) {
            vec2 sp = floor(d.xz / max(abs(d.y) + 0.25, 0.25) * 32.0);
            float sh = fract(sin(dot(sp, vec2(127.1, 311.7))) * 43758.5453);
            if (sh > 0.978) obsStars = vec3(0.95, 0.97, 1.0) * (sh - 0.978) * 110.0;
          }

          vec3 col = studioBase + boxCol + sideCol + aftRim + obsStars;
          gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
        }
      `,
    });
    es.add(new THREE.Mesh(hdrDomeGeo, hdrDomeMat));

    const rt = pmrem.fromScene(es, 0.032);
    hdrDomeGeo.dispose();
    hdrDomeMat.dispose();
    pmrem.dispose();

    this.worldEnvCache.set(key, rt);
    this.scene.environment = rt.texture;
  }

  public enter(dom: HTMLElement, worldName?: string): void {
    const resolvedWorld = resolveHangarWorld(worldName ?? this.state.world);
    this.state.active = true;
    this.state.world = resolvedWorld;
    // Sync persisted cosmetics cleanly on entry
    this.state.skin = chosenJetSkin();
    this.state.canopyTint = chosenCanopyTint();
    this.state.smoke = chosenAirshowSmoke();
    this.state.holoAura = chosenHoloAura();

    this.applyWorldMood(resolvedWorld);
    this.applyLightingPreset(this.state.lighting);
    if (this.rendererRef) this.ensureEnvironment(this.rendererRef, resolvedWorld, this.state.lighting);
    this.attachDom(dom);
    this.resize(dom.clientWidth || window.innerWidth, dom.clientHeight || window.innerHeight);
    this.snapCameraToPreset(this.state.cameraPreset, true);
    void this.ensureAirframe(this.state.airframe);
    this.emit();
  }

  public exit(): void {
    if (!this.state.active) return;
    this.state.active = false;
    this.detachDom();
    this.emit();
  }

  public setWorld(worldName: string): void {
    const w = resolveHangarWorld(worldName);
    if (w === this.state.world) return;
    this.state.world = w;
    this.applyWorldMood(w);
    this.triggerPulse(undefined, true);
    this.emit();
  }

  public setAirframe(airframe: AirframeId): void {
    if (airframe !== 'su30' && airframe !== 'gripen' && airframe !== 'b2') return;
    if (this.state.airframe === airframe && this.activeModel) return;
    this.state.airframe = airframe;
    try {
      globalThis.localStorage?.setItem(AIRFRAME_KEY, airframe);
    } catch {
      /* ignore storage errors */
    }
    this.snapCameraToPreset(this.state.cameraPreset, false);
    void this.ensureAirframe(airframe);
    this.emit();
  }

  private emitMythEvent(
    kind: 'hitmarker' | 'ritual' | 'shockwave',
    label: string,
    sub: string,
    tier: number,
    x?: number,
    y?: number,
  ): void {
    this.mythEventSeq += 1;
    this.state.mythEventSeq = this.mythEventSeq;
    this.state.mythEventKind = kind;
    this.state.mythEventLabel = label;
    this.state.mythEventSub = sub;
    this.state.mythEventTier = tier;
    this.state.mythEventX = x;
    this.state.mythEventY = y;
  }

  /** Trigger the choreographed Valorant-tier Myth × Machine Awaken Ritual in the 3D Hangar. */
  public triggerAwaken(): void {
    this.floorPulseAge = 0;
    const reflMat = this.reflector.material as THREE.ShaderMaterial;
    if (reflMat.uniforms?.uPulseOriginXZ) {
      reflMat.uniforms.uPulseOriginXZ.value.set(0, -1.5);
    }
    this.activeModel?.triggerMythRitual();
    this.mythAudio.playAwakenRitual();
    this.state.mythCharge = this.activeModel?.getMythCharge() ?? 1.0;
    this.emitMythEvent('ritual', 'AWAKENED', 'MYTH × MACHINE · ULTRA PARALLAX', 5);
    this.emit();
  }

  public setSkin(skin: JetSkinId): void {
    const wasMyth = this.state.skin === 'myth_sovereign';
    this.state.skin = skin;
    setChosenJetSkin(skin);
    this.activeModel?.setSkin(skin);
    this.activeEnhancer?.syncSkin(skin);
    this.syncReflectorAccent();
    if (skin === 'myth_sovereign') {
      this.triggerAwaken();
      return;
    }
    if (wasMyth) {
      this.wasMythLighting = false;
      this.state.mythCharge = 0;
      this.applyLightingPreset(this.state.lighting);
    }
    this.triggerPulse(undefined, true);
    this.emit();
  }

  public setHoloAura(on: boolean): void {
    this.state.holoAura = on;
    setChosenHoloAura(on);
    this.activeModel?.setHoloAuraEnabled(on);
    if (on) this.triggerPulse(undefined, true);
    this.emit();
  }

  public triggerPulse(worldPoint?: THREE.Vector3, silentMyth = false): void {
    this.floorPulseAge = 0;
    const reflMat = this.reflector.material as THREE.ShaderMaterial;
    if (reflMat.uniforms?.uPulseOriginXZ) {
      reflMat.uniforms.uPulseOriginXZ.value.set(worldPoint?.x ?? 0, worldPoint?.z ?? -1.5);
    }
    this.activeModel?.triggerSkinPulse(worldPoint, Boolean(worldPoint));

    if (!silentMyth && this.state.skin === 'myth_sovereign') {
      this.state.mythCharge = this.activeModel?.getMythCharge() ?? this.state.mythCharge ?? 0.5;
      if (worldPoint) {
        const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (nowMs - this.mythLastClickMs > 3500) {
          this.mythClickCombo = 0;
        }
        this.mythLastClickMs = nowMs;
        this.mythClickCombo = Math.min(5, this.mythClickCombo + 1);
        const comboTier = this.mythClickCombo;

        this.camera.updateMatrixWorld();
        this.mythProjTmp.copy(worldPoint).project(this.camera);
        const rect = this.dom?.getBoundingClientRect();
        const viewW = rect?.width || (typeof window !== 'undefined' ? window.innerWidth : 1280);
        const viewH = rect?.height || (typeof window !== 'undefined' ? window.innerHeight : 720);
        const sx = (this.mythProjTmp.x * 0.5 + 0.5) * viewW + (rect?.left ?? 0);
        const sy = (-this.mythProjTmp.y * 0.5 + 0.5) * viewH + (rect?.top ?? 0);
        const pan = THREE.MathUtils.clamp(this.mythProjTmp.x * 0.8, -0.85, 0.85);

        this.mythAudio.playHitmarker(comboTier);
        this.mythAudio.playArcCrackle(0.9, pan);
        this.emitMythEvent(
          'hitmarker',
          comboTier >= 5 ? 'OVERLOAD STRIKE' : 'ARC STRIKE',
          `TIER ${MYTH_TIER_ROMAN[comboTier - 1]}`,
          comboTier,
          sx,
          sy,
        );
        this.emit();
      } else {
        this.mythAudio.playShockwave();
        this.mythAudio.playHitmarker(5);
        this.emitMythEvent('shockwave', 'VOID SHOCKWAVE', 'SINGULARITY DISCHARGE', 5);
        this.emit();
      }
    }
  }

  private syncReflectorAccent(): void {
    const spec = JET_SKIN_BY_ID[this.state.skin] ?? JET_SKIN_BY_ID.flame_phantom;
    const reflMat = this.reflector.material as THREE.ShaderMaterial;
    if (reflMat.uniforms?.uSkinAccent) {
      reflMat.uniforms.uSkinAccent.value.setHex(spec.accentHex);
    }
  }

  public setCanopyTint(tint: CanopyTintId): void {
    this.state.canopyTint = tint;
    setChosenCanopyTint(tint);
    this.activeModel?.setCanopyTint(tint);
    this.emit();
  }

  public setSmoke(smoke: AirshowSmokeId): void {
    this.state.smoke = smoke;
    setChosenAirshowSmoke(smoke);
    this.triggerPulse(undefined, true);
    this.emit();
  }

  public setLighting(lighting: HangarLightingPreset): void {
    if (lighting !== 'hero' && lighting !== 'studio') return;
    this.state.lighting = lighting;
    this.applyLightingPreset(lighting);
    this.emit();
  }

  public setCameraPreset(preset: HangarCameraPreset): void {
    this.state.cameraPreset = preset;
    this.snapCameraToPreset(preset, false);
    this.emit();
  }

  public setAfterburner(ab: number): void {
    const prev = this.state.afterburner;
    const next = THREE.MathUtils.clamp(Number.isFinite(ab) ? ab : 0, 0, 1);
    this.state.afterburner = next;
    if (next >= 0.5 && prev < 0.5) this.triggerPulse(undefined, true);
    this.emit();
  }

  public setGLoad(g: number): void {
    const prev = this.state.gLoad;
    const next = THREE.MathUtils.clamp(Number.isFinite(g) ? g : 1, 1, 9);
    this.state.gLoad = next;
    if (next >= 6.0 && prev < 6.0) this.triggerPulse(undefined, true);
    this.emit();
  }

  public resize(width: number, height: number): void {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const aspect = w / h;
    if (Math.abs(this.camera.aspect - aspect) > 1e-4) {
      this.camera.aspect = aspect;
      this.camera.updateProjectionMatrix();
    }
  }

  public update(dt: number, timeSec: number): void {
    if (!this.state.active) return;
    const clampedDt = Math.min(Math.max(dt, 0), 0.1);
    if (this.floorPulseAge < 50) this.floorPulseAge += clampedDt;

    // Gentle orbit motion when Orbit preset is active and user isn't dragging
    if (this.state.cameraPreset === 'orbit' && this.activePointers.size === 0) {
      this.targetTheta += clampedDt * 0.18;
    }

    const damp = 1 - Math.exp(-8.5 * clampedDt);
    this.curTheta += (this.targetTheta - this.curTheta) * damp;
    this.curPhi += (this.targetPhi - this.curPhi) * damp;
    this.curDist += (this.targetDist - this.curDist) * damp;
    this.curTarget.lerp(this.targetAim, damp);
    this.curFov += (this.targetFov - this.curFov) * damp;

    const sinPhi = Math.sin(this.curPhi);
    const cosPhi = Math.cos(this.curPhi);
    const camX = this.curTarget.x + this.curDist * sinPhi * Math.sin(this.curTheta);
    const camY = Math.max(0.42, this.curTarget.y + this.curDist * cosPhi);
    const camZ = this.curTarget.z + this.curDist * sinPhi * Math.cos(this.curTheta);

    this.camera.position.set(camX, camY, camZ);
    this.camera.lookAt(this.curTarget);
    if (Math.abs(this.camera.fov - this.curFov) > 0.02) {
      this.camera.fov = this.curFov;
      this.camera.updateProjectionMatrix();
    }
    this.camera.updateMatrixWorld();

    // Hide overhead ceiling baffles and side roof haunches during high-angle or top-planform inspection
    this.overheadRoofGroup.visible = camY < 9.2;

    // Sculpted gallery key angle + 3-cascade texel-snapped ShadowRig update (casts crisp angled twin-fin & floor shadows!)
    const sweepWave = Math.sin(timeSec * 0.42);
    const isHero = this.state.lighting === 'hero';
    const keyX = (isHero ? -10.4 : -4.2) + sweepWave * (isHero ? 1.2 : 0.5);
    const keyY = isHero ? 13.8 : 18.2;
    const keyZ = isHero ? -6.8 : -4.8;
    this.keyDirScratch.set(keyX, keyY, keyZ).normalize();
    const isB2 = this.state.airframe === 'b2';
    this.focusOriginScratch.set(0, isB2 ? 2.4 : this.state.airframe === 'su30' ? 1.8 : 1.4, -0.5);
    this.shadowRig.update(this.camera, this.keyDirScratch, this.focusOriginScratch);

    for (let i = 0; i < this.softboxMats.length; i++) {
      const stripPulse = 0.94 + 0.06 * Math.sin(timeSec * 0.9 - i * 0.85);
      const baseMul = isHero ? 1.32 : 1.40;
      this.softboxMats[i].color.setRGB(baseMul * stripPulse, baseMul * 0.98 * stripPulse, baseMul * 0.95 * stripPulse);
    }

    // Update live aircraft preview + epoxy reflector deck uniforms
    const ab = this.state.afterburner;
    const g = this.state.gLoad;
    const mood = computeWorldMood(this.state.world);
    const reflMat = this.reflector.material as THREE.ShaderMaterial;
    if (reflMat.uniforms) {
      reflMat.uniforms.uTime.value = timeSec;
      reflMat.uniforms.uAfterburner.value = ab;
      reflMat.uniforms.uGLoad.value = g;
      reflMat.uniforms.uPulseAge.value = this.floorPulseAge;
    }

    if (this.activeEnhancer) {
      this.bellyBounceScratch.copy(mood.floorTint).multiplyScalar(isHero ? 0.38 : 0.58);
      this.warmRimScratch.setHex(this.state.world === 'Observatory' ? 0xd2e6ff : 0xffe8c6);
      this.activeEnhancer.update({
        sunDirWorld: this.keyDirScratch,
        sunColor: isHero ? 0xfff0cc : 0xfff8eb,
        sunIntensity: isHero ? 1.28 : 1.05,
        bellyBounceColor: this.bellyBounceScratch,
        rimColor: this.warmRimScratch,
        rimStrength: isHero ? 0.22 : 0.16,
        skyReflStrength: 0.12,
        timeSec,
      });
    }

    if (this.activeModel) {
      const s = this.surfacesScratch;
      s.gear = 1;
      s.nozzleIris = 0.16 + 0.84 * ab;
      s.flapLeftRad = 0.08 + ab * 0.03 * Math.sin(timeSec * 3.2);
      s.flapRightRad = 0.08 + ab * 0.03 * Math.sin(timeSec * 3.2);
      s.elevonLeftRad = 0.04;
      s.elevonRightRad = 0.04;
      s.canardRad = -0.05;
      s.slat = 0.15;
      s.airbrake = 0;

      const throttle = ab > 0.01 ? 0.28 + 0.72 * ab : 0.06;
      const airspeedMps = 210 * (0.28 + 0.72 * ab) + (g - 1) * 32;
      this.activeModel.setSkinCameraWorld(this.camera.position);
      this.activeModel.setWorldTint(mood.rimColor);
      this.activeModel.setMythGroundMode(true);
      const visual: JetVisualState = {
        dt: this.snapGearOnNextUpdate ? 0 : clampedDt,
        surfaces: s,
        aoaDeg: 0,
        mach: 0.32 + 1.15 * ab,
        gLoad: g,
        airDensity: 1,
        qPa: 0,
        abStage: ab >= 0.75 ? 3 : ab >= 0.4 ? 2 : ab >= 0.12 ? 1 : 0,
        boost: ab,
        airspeedMps,
        ambientDarkness: this.state.lighting === 'hero' ? 0.52 : 0.15,
        maneuverJerk: ab * 0.35 + Math.max(0, g - 1) * 0.08,
        onGround: true,
        groundSpeedMs: 0,
      };
      this.snapGearOnNextUpdate = false;
      this.activeModel.update(timeSec, throttle, ab, 0, visual);
      this.activeModel.setInsideView(false);
      this.activeModel.setPilotVisible(true);
      this.activeModel.crew.visible = false;
      if (this.activeModel.crewHead) this.activeModel.crewHead.visible = false;
    }

    const isMyth = this.state.skin === 'myth_sovereign';
    const baseFillHex = isHero ? 0xdbe4f2 : 0xeef2f8;
    const baseFillInt = isHero ? 0.44 : 0.56;
    if (isMyth) {
      const flash = this.activeModel ? this.activeModel.getMythStormFlash() : 0;
      const stormFlicker = flash * (0.78 + 0.22 * Math.sin(timeSec * 47.0));
      this.state.mythCharge = this.activeModel ? this.activeModel.getMythCharge() : (this.state.mythCharge ?? 0.25);

      this.abGlowLight.intensity = ab > 0.02
        ? 3.5 + ab * 26.0 + stormFlicker * 18.0
        : 3.4 + stormFlicker * 16.0;
      this.abGlowLight.color.setRGB(
        THREE.MathUtils.clamp(0.48 + 0.14 * ab + stormFlicker * 0.24, 0, 1),
        THREE.MathUtils.clamp(0.22 + 0.18 * ab + stormFlicker * 0.12, 0, 1),
        1.0,
      );

      const flashMix = THREE.MathUtils.clamp(0.22 + stormFlicker * 0.78, 0, 1);
      this.mythFillBaseColor.setHex(baseFillHex);
      this.underFillL.color.copy(this.mythFillBaseColor).lerp(this.mythStormColor, flashMix);
      this.underFillR.color.copy(this.mythFillBaseColor).lerp(this.mythStormColor, flashMix);
      const leftPulse = 0.85 + 0.15 * Math.sin(timeSec * 31.0);
      const rightPulse = 0.85 + 0.15 * Math.cos(timeSec * 29.0 + 1.4);
      this.underFillL.intensity = baseFillInt + stormFlicker * 4.2 * leftPulse;
      this.underFillR.intensity = baseFillInt + stormFlicker * 4.2 * rightPulse;

      if (reflMat.uniforms?.uSkinAccent) {
        const spec = JET_SKIN_BY_ID.myth_sovereign;
        reflMat.uniforms.uSkinAccent.value.setHex(spec.accentHex);
        if (stormFlicker > 0.01) {
          reflMat.uniforms.uSkinAccent.value.lerp(this.mythStormColor, Math.min(1, stormFlicker * 0.55));
          reflMat.uniforms.uSkinAccent.value.multiplyScalar(1.0 + stormFlicker * 0.95);
        }
      }
      this.wasMythLighting = true;
    } else {
      this.abGlowLight.intensity = ab > 0.02 ? 2.5 + ab * 26.0 : 0.25;
      this.abGlowLight.color.setRGB(1.0, 0.42 + 0.34 * ab, 0.1 + 0.25 * ab);
      if (this.wasMythLighting) {
        this.underFillL.color.setHex(baseFillHex);
        this.underFillR.color.setHex(baseFillHex);
        this.underFillL.intensity = baseFillInt;
        this.underFillR.intensity = baseFillInt;
        this.syncReflectorAccent();
        this.wasMythLighting = false;
      }
    }
    const isB2Air = this.state.airframe === 'b2';
    const abPosZ = isMyth && ab <= 0.02
      ? (isB2Air ? 2.2 : this.state.airframe === 'su30' ? 1.6 : 0.8)
      : (isB2Air ? 8.0 : this.state.airframe === 'su30' ? 8.2 : 6.4);
    this.abGlowLight.position.set(0, isMyth && ab <= 0.02 ? 0.55 : (isB2Air ? 2.2 : this.state.airframe === 'su30' ? 1.7 : 1.4), abPosZ);
  }

  // ------------------------------------------------------------------ airframe & chocks

  private async ensureAirframe(id: AirframeId): Promise<void> {
    const token = ++this.loadToken;
    const anchors: AirframeAnchors = id === 'su30' ? SU30_ANCHORS : id === 'b2' ? B2_ANCHORS : GRIPEN_ANCHORS;
    const cached = this.modelCache[id];
    if (cached) {
      this.activateModel(id, cached, anchors);
      this.state.loading = false;
      this.emit();
      return;
    }

    this.state.loading = true;
    this.emit();

    const model = new JetModel();
    model.setSkin(this.state.skin);
    model.setMythGroundMode(true);
    model.setCanopyTint(this.state.canopyTint);
    model.setHoloAuraEnabled(this.state.holoAura);

    const url = assetUrl(AIRFRAMES[id].url);
    try {
      await model.loadAirframe(url, anchors);
    } catch (err) {
      console.warn('[Solaris Hangar] airframe load failed, using built-in fallback:', err);
      model.showBuiltIn();
    }

    if (this.disposed) {
      model.dispose();
      return;
    }

    this.modelCache[id] = model;
    if (token !== this.loadToken) return;

    this.activateModel(id, model, anchors);
    this.state.loading = false;
    this.emit();
  }

  private activateModel(id: AirframeId, model: JetModel, anchors: AirframeAnchors): void {
    for (const [key, m] of Object.entries(this.modelCache)) {
      if (m && key !== id) m.root.visible = false;
    }
    if (model.root.parent !== this.jetMount) {
      this.jetMount.add(model.root);
    }
    model.root.visible = true;
    model.setSkin(this.state.skin);
    model.setMythGroundMode(true);
    model.setCanopyTint(this.state.canopyTint);
    model.setHoloAuraEnabled(this.state.holoAura);
    model.setInsideView(false);
    model.setPilotVisible(true);
    model.crew.visible = false;
    this.syncReflectorAccent();

    // Scale Hangar cathedral bay cleanly when showcasing the 52.4 m B-2 Spirit flying wing
    const isB2 = id === 'b2';
    this.hangarBayGroup.scale.set(isB2 ? 1.72 : 1, isB2 ? 1.35 : 1, isB2 ? 1.55 : 1);
    this.reflector.scale.set(isB2 ? 1.72 : 1, isB2 ? 1.72 : 1, 1);

    // Ground the extended wheels flush onto y = 0 turntable (B-2 apron rests at exact -3.04 m)
    const wheelY = anchors.wheelAnchors?.nose.y ?? -2.25;
    const squatOffset = isB2 ? 0 : 0.06;
    this.jetMount.position.set(0, -wheelY - squatOffset, 0);
    this.jetMount.updateMatrixWorld(true);

    // Fit ambient grounding shadow footprint to the airframe & sync razor-sharp tire contact coordinates to reflector
    if (isB2) {
      this.groundShadowMesh.scale.set(52.0, 23.0, 1);
      this.groundShadowMesh.position.set(0, 0.006, 0.4);
    } else if (id === 'su30') {
      this.groundShadowMesh.scale.set(16.2, 22.8, 1);
      this.groundShadowMesh.position.set(0, 0.006, 0.3);
    } else {
      this.groundShadowMesh.scale.set(9.4, 15.0, 1);
      this.groundShadowMesh.position.set(0, 0.006, 0.5);
    }
    const reflMat = this.reflector.material as THREE.ShaderMaterial;
    if (anchors.wheelAnchors && reflMat.uniforms) {
      const wa = anchors.wheelAnchors;
      reflMat.uniforms.uWheelNoseXZ?.value.set(wa.nose.x, wa.nose.z);
      reflMat.uniforms.uWheelMainLXZ?.value.set(wa.mainL.x, wa.mainL.z);
      reflMat.uniforms.uWheelMainRXZ?.value.set(wa.mainR.x, wa.mainR.z);
      reflMat.uniforms.uWheelRadii?.value.set(
        isB2 ? 0.55 : id === 'su30' ? 0.32 : 0.25,
        isB2 ? 0.78 : id === 'su30' ? 0.48 : 0.38,
        isB2 ? 0.76 : id === 'su30' ? 0.38 : 0.30,
        isB2 ? 1.05 : id === 'su30' ? 0.62 : 0.48,
      );
    }

    // Enhance aircraft PBR materials & wire 3-cascade ShadowRig self-shadowing directly onto the airframe
    let enhancer = this.enhancerCache[id];
    if (!enhancer) {
      enhancer = enhanceJetMaterials(model.root, {
        skin: this.state.skin,
        airframe: id,
        shadowRig: this.shadowRig,
        sunDirWorld: this.keyDirScratch,
        sunColor: this.keyLight.color,
        sunIntensity: this.state.lighting === 'hero' ? 1.18 : 1.04,
        bellyBounceColor: this.bellyBounceScratch,
        rimColor: this.warmRimScratch,
        rimStrength: this.state.lighting === 'hero' ? 0.36 : 0.24,
        skyReflStrength: 0.12,
        enableSelfShadows: perf.settings.shadowMap > 0,
      });
      this.enhancerCache[id] = enhancer;
    } else {
      enhancer.refresh();
      enhancer.syncAirframe(id);
      enhancer.syncSkin(this.state.skin);
    }
    this.activeEnhancer = enhancer;

    this.rebuildGroundEquipment(anchors);
    this.activeModel = model;
    this.snapGearOnNextUpdate = true;
  }

  private rebuildGroundEquipment(anchors: AirframeAnchors): void {
    while (this.chockRigGroup.children.length > 0) {
      const ch = this.chockRigGroup.children[0];
      this.chockRigGroup.remove(ch);
      ch.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) {
          (o as THREE.Mesh).geometry.dispose();
        }
      });
    }

    const chockMat = this.eqChockMat;
    const chockStripeMat = this.eqChockStripeMat;
    const rubberMat = this.eqRubberMat;
    const steelMat = this.eqSteelMat;
    const cartMat = this.eqCartMat;
    const screenMat = this.eqScreenMat;

    const wa = anchors.wheelAnchors;
    if (wa) {
      const wheelSpots: Array<{ pos: THREE.Vector3; rad: number; width: number }> = [
        { pos: wa.nose, rad: 0.22, width: 0.32 },
        { pos: wa.mainL, rad: 0.34, width: 0.36 },
        { pos: wa.mainR, rad: 0.34, width: 0.36 },
      ];
      for (const ws of wheelSpots) {
        for (const dir of [-1, 1] as const) {
          // Beveled tactical chock prism with amber visibility end-cap strips flush against tire patch
          const chockGeo = new THREE.CylinderGeometry(0.095, 0.095, ws.width, 3);
          chockGeo.rotateZ(Math.PI / 2);
          const wedge = new THREE.Mesh(chockGeo, chockMat);
          wedge.position.set(ws.pos.x, 0.062, ws.pos.z + dir * (ws.rad + 0.068));
          wedge.rotation.x = dir * 0.18;
          wedge.castShadow = true;
          wedge.receiveShadow = true;
          this.chockRigGroup.add(wedge);

          const stripeGeo = new THREE.BoxGeometry(ws.width * 0.22, 0.025, 0.048);
          for (const sx of [-ws.width * 0.34, ws.width * 0.34]) {
            const stripe = new THREE.Mesh(stripeGeo, chockStripeMat);
            stripe.position.set(ws.pos.x + sx, 0.115, ws.pos.z + dir * (ws.rad + 0.068));
            this.chockRigGroup.add(stripe);
          }

          const pad = new THREE.Mesh(new THREE.BoxGeometry(ws.width * 1.04, 0.018, 0.19), rubberMat);
          pad.position.set(ws.pos.x, 0.009, ws.pos.z + dir * (ws.rad + 0.07));
          this.chockRigGroup.add(pad);
        }
      }
    }

    // Ground Power Unit (GPU) & maintenance prop omitted from showroom floor so jet sculpture reads museum-pure
    void cartMat;
    void steelMat;
    void screenMat;
  }

  // ------------------------------------------------------------------ 3D Hangar architecture

  private buildLights(): void {
    const resScale = perf.tier === 'high' ? 1.0 : perf.tier === 'medium' ? 0.5 : 0.5;
    this.shadowRig = new ShadowRig({
      mode: 'hangar',
      color: 0xfff8eb,
      intensity: 1.88,
      shadowIntensity: 0.88,
      resolutionScale: resScale,
    });
    this.shadowRig.attach(this.scene);
    this.shadowRig.setEnabled(perf.settings.shadowMap > 0);
    this.keyLight = this.shadowRig.getPrimaryLight();
    this.shadowRig.update(this.camera, this.keyDirScratch, this.focusOriginScratch);

    this.rimLight = new THREE.DirectionalLight(0x62b6ff, 0.52);
    this.rimLight.position.set(10, 12, 24);
    this.scene.add(this.rimLight);

    // Crisp champagne-gold aft silhouette rims + nozzle kicker (high key-to-fill cinema contrast keeps obsidian ink-black!)
    this.warmEdgeRimL = new THREE.DirectionalLight(0xffe8c6, 0.68);
    this.warmEdgeRimL.position.set(-15.5, 9.2, 20.5);
    this.warmEdgeRimR = new THREE.DirectionalLight(0xffebd0, 0.58);
    this.warmEdgeRimR.position.set(14.5, 8.0, 21.0);
    const lowNozzleRim = new THREE.DirectionalLight(0xffeed6, 0.78);
    lowNozzleRim.position.set(-3.4, 2.4, 22.5);
    this.scene.add(this.warmEdgeRimL, this.warmEdgeRimR, lowNozzleRim);

    this.fillHemi = new THREE.HemisphereLight(0xd4e2f8, 0x161a22, 0.42);
    this.scene.add(this.fillHemi);

    // Restrained cool-neutral under-intake bounce lights (preserves deep directional shadow contrast)
    this.underFillL = new THREE.PointLight(0xdbe4f2, 0.44, 42, 1.65);
    this.underFillL.position.set(-11.5, 1.6, -3.8);
    this.underFillR = new THREE.PointLight(0xdbe4f2, 0.44, 42, 1.65);
    this.underFillR.position.set(11.5, 1.6, -3.8);
    this.abGlowLight = new THREE.PointLight(0xff7a2a, 0.20, 22, 1.5);
    this.abGlowLight.position.set(0, 1.7, 8.2);
    this.scene.add(this.underFillL, this.underFillR, this.abGlowLight);
  }

  private buildArchitecture(): void {
    const wallMat = new THREE.MeshStandardMaterial({ color: 0x0b0e14, roughness: 0.72, metalness: 0.48 });
    const ribMat = new THREE.MeshStandardMaterial({ color: 0x1a1f29, roughness: 0.46, metalness: 0.76 });
    const trimMat = new THREE.MeshStandardMaterial({ color: 0x252c38, roughness: 0.42, metalness: 0.74 });
    // Muted architectural anodized bronze trim (no loud yellow stripes bleeding behind right HUD dock)
    const cautionMat = new THREE.MeshStandardMaterial({ color: 0x2b2824, roughness: 0.52, metalness: 0.55 });
    const grilleMat = new THREE.MeshStandardMaterial({ color: 0x090c11, roughness: 0.78, metalness: 0.45 });
    // Graphite-steel aerospace wheel chocks with muted safety amber end-cap trim for clear wheel contact framing
    this.eqChockMat = new THREE.MeshStandardMaterial({ color: 0x353944, roughness: 0.44, metalness: 0.55 });
    this.eqChockStripeMat = new THREE.MeshStandardMaterial({ color: 0xc28a2e, roughness: 0.38, metalness: 0.35 });
    this.eqRubberMat = new THREE.MeshStandardMaterial({ color: 0x181a1f, roughness: 0.85, metalness: 0.10 });
    this.eqSteelMat = new THREE.MeshStandardMaterial({ color: 0x3b424d, roughness: 0.48, metalness: 0.72 });
    this.eqCartMat = new THREE.MeshStandardMaterial({ color: 0x1c222c, roughness: 0.55, metalness: 0.58 });
    this.eqScreenMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.25, 1.5, 2.2) });
    this.disposables.push(
      wallMat,
      ribMat,
      trimMat,
      cautionMat,
      grilleMat,
      this.eqChockMat,
      this.eqChockStripeMat,
      this.eqRubberMat,
      this.eqSteelMat,
      this.eqCartMat,
      this.eqScreenMat,
    );

    const track = <T extends THREE.BufferGeometry | THREE.Material | THREE.Texture>(obj: T): T => {
      this.disposables.push(obj);
      return obj;
    };

    this.scene.add(this.hangarBayGroup);
    // 1. Outer structural deck floor (below reflector outer perimeter — deep matte slate apron catching CSM shadows)
    const apronMat = track(
      new THREE.MeshStandardMaterial({ color: 0x07090f, roughness: 0.90, metalness: 0.12 }),
    );
    this.shadowRig.patchMaterial(apronMat);
    const outerDeck = new THREE.Mesh(track(new THREE.BoxGeometry(52, 0.2, 54)), apronMat);
    outerDeck.position.set(0, -0.125, 0);
    outerDeck.receiveShadow = true;
    this.hangarBayGroup.add(outerDeck);

    // 2. Wet-Concrete & Epoxy Reflective Circular Turntable (with live 3-cascade ShadowRig + tire contact grounding)
    const reflRes = perf.tier === 'high' ? 1024 : perf.tier === 'medium' ? 768 : 512;
    const reflGeo = track(new THREE.CircleGeometry(18.0, 96));
    const reflShader = createEpoxyReflectorShader(
      this.shadowRig.getUniforms() as unknown as Record<string, THREE.IUniform>,
    );
    this.reflector = new Reflector(reflGeo, {
      textureWidth: reflRes,
      textureHeight: reflRes,
      clipBias: 0.003,
      color: 0x8891a0,
      multisample: 0,
      shader: reflShader,
    });
    this.reflector.rotation.x = -Math.PI / 2;
    this.reflector.position.set(0, 0, -0.5);
    this.reflector.userData.noAO = true;
    this.scene.add(this.reflector);

    // Hidden world-glow strip rendered ONLY inside Reflector pass so outside planet atmosphere mirrors onto epoxy floor
    this.reflectionBackdropMat = track(
      new THREE.MeshBasicMaterial({ color: 0x181c24, side: THREE.DoubleSide }),
    );
    this.reflectionBackdrop = new THREE.Mesh(
      track(new THREE.PlaneGeometry(42, 16)),
      this.reflectionBackdropMat,
    );
    this.reflectionBackdrop.position.set(0, 6.2, 27.5);
    this.reflectionBackdrop.visible = false;
    this.reflectionBackdrop.userData.noAO = true;
    this.scene.add(this.reflectionBackdrop);

    const origBeforeRender = this.reflector.onBeforeRender;
    this.reflector.onBeforeRender = (renderer, scene, camera, geometry, material, group) => {
      if (scene.overrideMaterial) return;
      this.reflectionBackdrop.visible = true;
      try {
        origBeforeRender.call(this.reflector, renderer, scene, camera, geometry, material, group);
      } finally {
        this.reflectionBackdrop.visible = false;
      }
    };

    // 3. Tactical Turntable Markings Texture Overlay
    const deckTex = track(this.createTurntableDeckTexture());
    const deckOverlay = new THREE.Mesh(
      track(new THREE.CircleGeometry(18.0, 96)),
      track(
        new THREE.MeshBasicMaterial({
          map: deckTex,
          transparent: true,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -1,
        }),
      ),
    );
    deckOverlay.rotation.x = -Math.PI / 2;
    deckOverlay.position.set(0, 0.004, -0.5);
    deckOverlay.userData.noAO = true;
    this.hangarBayGroup.add(deckOverlay);

    // 4. Soft Ambient Contact Grounding Shadow Disc beneath aircraft
    const shadowTex = track(this.createShadowDiscTexture());
    this.groundShadowMat = track(
      new THREE.MeshBasicMaterial({
        map: shadowTex,
        transparent: true,
        opacity: 0.56,
        depthWrite: false,
      }),
    );
    this.groundShadowMesh = new THREE.Mesh(track(new THREE.PlaneGeometry(1, 1)), this.groundShadowMat);
    this.groundShadowMesh.rotation.x = -Math.PI / 2;
    this.groundShadowMesh.position.set(0, 0.006, 0.3);
    this.groundShadowMesh.userData.noAO = true;
    this.scene.add(this.groundShadowMesh);

    // 5. Recessed Turntable Perimeter Curb Ring & 12 Flush Deck LED Pucks
    const curbRing = new THREE.Mesh(track(new THREE.RingGeometry(11.15, 11.45, 96)), trimMat);
    curbRing.rotation.x = -Math.PI / 2;
    curbRing.position.set(0, 0.008, -0.5);
    curbRing.userData.noAO = true;
    this.hangarBayGroup.add(curbRing);

    const ledPuckGeo = track(new THREE.BoxGeometry(0.48, 0.025, 0.14));
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const mat = track(new THREE.MeshBasicMaterial({ color: new THREE.Color(0.5, 1.5, 2.5) }));
      this.worldAccentMats.push(mat);
      const puck = new THREE.Mesh(ledPuckGeo, mat);
      puck.position.set(Math.sin(a) * 11.3, 0.014, -0.5 + Math.cos(a) * 11.3);
      puck.rotation.y = a;
      puck.userData.noAO = true;
      this.hangarBayGroup.add(puck);
    }

    // 6. Aft Exhaust Blast Trench Grate omitted so circular museum turntable reads seamless from top & Mars views
    void grilleMat;
    void cautionMat;

    // 7. Vaulted Aerospace Rib Trusses, Side Acoustic Walls & Recessed Vent Grilles
    const bayHalfW = 24.5;
    const zStations = [-20, -13.5, -7, -0.5, 6, 12.5, 19];
    const colGeo = track(new THREE.BoxGeometry(0.95, 8.6, 0.9));
    const haunchGeo = track(new THREE.BoxGeometry(0.82, 7.8, 0.8));
    const topBeamGeo = track(new THREE.BoxGeometry(22.5, 0.78, 0.82));

    for (const z of zStations) {
      for (const side of [-1, 1] as const) {
        const col = new THREE.Mesh(colGeo, ribMat);
        col.position.set(side * (bayHalfW - 0.5), 4.3, z);
        col.receiveShadow = true;
        this.hangarBayGroup.add(col);

        const haunch = new THREE.Mesh(haunchGeo, ribMat);
        haunch.position.set(side * (bayHalfW - 3.8), 11.4, z);
        haunch.rotation.z = side * 0.68;
        this.hangarBayGroup.add(haunch);
      }
      // Overhead cross-span beam (hidden automatically when viewing top_planform)
      const beam = new THREE.Mesh(topBeamGeo, ribMat);
      beam.position.set(0, 14.5, z);
      this.overheadRoofGroup.add(beam);
    }

    // Side knee-walls, upper wall cladding & recessed ventilation grilles (tall upper wall seals corner slit cleanly)
    const lowerWallGeo = track(new THREE.BoxGeometry(0.6, 2.2, 49));
    const upperWallGeo = track(new THREE.BoxGeometry(0.55, 8.8, 49));
    const stripeGeo = track(new THREE.BoxGeometry(0.68, 0.16, 49));
    const ventFrameGeo = track(new THREE.BoxGeometry(0.3, 2.1, 4.6));
    const ventSlatGeo = track(new THREE.BoxGeometry(0.36, 0.08, 4.3));

    for (const side of [-1, 1] as const) {
      const xWall = side * bayHalfW;
      const lw = new THREE.Mesh(lowerWallGeo, wallMat);
      lw.position.set(xWall, 1.1, 0);
      lw.receiveShadow = true;
      const uw = new THREE.Mesh(upperWallGeo, wallMat);
      uw.position.set(xWall, 6.6, 0);
      const stripe = new THREE.Mesh(stripeGeo, cautionMat);
      stripe.position.set(xWall - side * 0.06, 2.25, 0);
      this.hangarBayGroup.add(lw, uw, stripe);

      // Side longitudinal purlin beams
      const purlin = new THREE.Mesh(track(new THREE.BoxGeometry(0.7, 0.55, 49)), trimMat);
      purlin.position.set(xWall - side * 0.6, 9.0, 0);
      this.hangarBayGroup.add(purlin);

      // Muted architectural wall louver bays (zero distracting white horizontal blinds behind canopy)
      const mutedSlatMat = track(new THREE.MeshStandardMaterial({ color: 0x0e1116, roughness: 0.82, metalness: 0.35 }));
      for (const vz of [-10.2, 2.8, 15.8]) {
        const ventBg = new THREE.Mesh(ventFrameGeo, grilleMat);
        ventBg.position.set(xWall - side * 0.25, 4.4, vz);
        this.hangarBayGroup.add(ventBg);

        const glowMat = track(new THREE.MeshBasicMaterial({ color: new THREE.Color(0.08, 0.14, 0.22) }));
        const ventStrip = new THREE.Mesh(track(new THREE.BoxGeometry(0.12, 0.06, 4.3)), glowMat);
        ventStrip.position.set(xWall - side * 0.34, 5.55, vz);
        ventStrip.userData.noAO = true;
        this.hangarBayGroup.add(ventStrip);

        for (let k = -3; k <= 3; k++) {
          const slat = new THREE.Mesh(ventSlatGeo, mutedSlatMat);
          slat.position.set(xWall - side * 0.35, 4.4 + k * 0.24, vz);
          slat.rotation.z = side * 0.32;
          this.hangarBayGroup.add(slat);
        }
      }
    }

    // Side roof haunch baffles + overhead Linear LED Softbox Strips
    const sideRoofGeo = track(new THREE.BoxGeometry(11.2, 0.35, 49));
    for (const side of [-1, 1] as const) {
      const sr = new THREE.Mesh(sideRoofGeo, wallMat);
      sr.position.set(side * 18.0, 12.4, 0);
      sr.rotation.z = side * 0.58;
      this.overheadRoofGroup.add(sr);
    }

    const centerBaffle = new THREE.Mesh(track(new THREE.BoxGeometry(22, 0.35, 49)), wallMat);
    centerBaffle.position.set(0, 14.9, 0);
    this.overheadRoofGroup.add(centerBaffle);

    // Broad diffused Pagani-atelier overhead softbox skylights — ALL inside overheadRoofGroup so Top Planform stays pure!
    const housingGeo = track(new THREE.BoxGeometry(1.85, 0.20, 22));
    const diffuserGeo = track(new THREE.PlaneGeometry(1.65, 21.4));
    for (const sx of [-7.5, 0, 7.5]) {
      const housing = new THREE.Mesh(housingGeo, trimMat);
      housing.position.set(sx, 12.8, -0.5);
      const sm = track(new THREE.MeshBasicMaterial({ color: new THREE.Color(1.38, 1.35, 1.30) }));
      this.softboxMats.push(sm);
      const diffuser = new THREE.Mesh(diffuserGeo, sm);
      diffuser.rotation.x = Math.PI / 2;
      diffuser.position.set(sx, 12.68, -0.5);
      diffuser.userData.noAO = true;
      this.overheadRoofGroup.add(housing, diffuser);
    }
    this.hangarBayGroup.add(this.overheadRoofGroup);

    // 8. Massive Panoramic Airlock Aperture at +Z (z = +24.8 m)
    const aftZ = 24.8;
    const pierGeo = track(new THREE.BoxGeometry(3.4, 13.6, 2.0));
    for (const side of [-1, 1] as const) {
      const pier = new THREE.Mesh(pierGeo, ribMat);
      pier.position.set(side * 23.0, 6.8, aftZ);
      this.hangarBayGroup.add(pier);

      // Angled armoured corner gusset mullions at outer viewport frame
      const strut = new THREE.Mesh(track(new THREE.BoxGeometry(0.55, 6.8, 0.9)), trimMat);
      strut.position.set(side * 19.6, 10.6, aftZ);
      strut.rotation.z = side * 0.68;
      this.hangarBayGroup.add(strut);

      // Recessed architectural airlock perimeter accent strip (kept subtle so it never blooms into a vertical pole)
      const airlockLedMat = track(new THREE.MeshBasicMaterial({ color: new THREE.Color(0.24, 0.48, 0.78) }));
      this.airlockTrimMats.push(airlockLedMat);
      const ledBar = new THREE.Mesh(track(new THREE.BoxGeometry(0.06, 11.4, 0.08)), airlockLedMat);
      ledBar.position.set(side * 21.38, 6.2, aftZ - 0.55);
      ledBar.userData.noAO = true;
      this.hangarBayGroup.add(ledBar);
    }
    const aftSill = new THREE.Mesh(track(new THREE.BoxGeometry(44, 0.56, 1.8)), ribMat);
    aftSill.position.set(0, 0.28, aftZ);
    const aftLintel = new THREE.Mesh(track(new THREE.BoxGeometry(48, 2.4, 2.2)), ribMat);
    aftLintel.position.set(0, 14.2, aftZ);
    this.hangarBayGroup.add(aftSill, aftLintel);

    // Open panoramic airlock aperture (no translucent screen across stars/planet to prevent env/noise streaking)
    this.airlockGlassMat = track(
      new THREE.MeshPhysicalMaterial({
        color: 0xaad4ff,
        transparent: true,
        opacity: 0.0,
        roughness: 0.06,
        metalness: 0.1,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );

    // 9. Forward Launch Aperture at -Z (z = -24.8 m) with retracted blast-gate leaves & Earth stormy bay sky portal
    const fwdZ = -24.8;
    const leafGeo = track(new THREE.BoxGeometry(7.2, 12.4, 1.8));
    for (const side of [-1, 1] as const) {
      const leaf = new THREE.Mesh(leafGeo, wallMat);
      leaf.position.set(side * 21.0, 6.2, fwdZ);
      this.hangarBayGroup.add(leaf);

      const stripMat = track(new THREE.MeshBasicMaterial({ color: new THREE.Color(0.5, 1.5, 2.4) }));
      this.worldAccentMats.push(stripMat);
      const gateGlow = new THREE.Mesh(track(new THREE.BoxGeometry(0.14, 10.8, 0.14)), stripMat);
      gateGlow.position.set(side * 17.3, 5.8, fwdZ + 0.9);
      gateGlow.userData.noAO = true;
      this.hangarBayGroup.add(gateGlow);
    }

    const fwdLintel = new THREE.Mesh(track(new THREE.BoxGeometry(48, 3.2, 2.2)), ribMat);
    fwdLintel.position.set(0, 13.8, fwdZ);
    this.hangarBayGroup.add(fwdLintel);

    // Overcast dusk sky & tarmac horizon framing the open Earth hangar bay door in aft views (frame_8.6s)
    this.fwdStormBackdrop = new THREE.Group();
    this.fwdStormBackdrop.position.set(0, 0, fwdZ - 2.6);
    const stormSkyMat = track(
      new THREE.ShaderMaterial({
        uniforms: {},
        vertexShader: `varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `
          varying vec2 vUv;
          float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
          float vnoise(vec2 p) {
            vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), u.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), u.x), u.y);
          }
          void main() {
            float y = vUv.y;
            float cloud = vnoise(vec2(vUv.x * 5.2, y * 3.8)) * 0.62 + vnoise(vec2(vUv.x * 11.5 + 1.7, y * 8.4)) * 0.38;
            vec3 horizon = vec3(0.068, 0.082, 0.108);
            vec3 overcast = vec3(0.038, 0.046, 0.064);
            vec3 cloudHighlight = vec3(0.11, 0.128, 0.160);
            vec3 col = mix(horizon, overcast, smoothstep(0.15, 0.85, y));
            col = mix(col, cloudHighlight, smoothstep(0.45, 0.88, cloud) * smoothstep(0.12, 0.72, y) * 0.55);
            float groundFog = 1.0 - smoothstep(0.0, 0.14, y);
            col = mix(col, vec3(0.025, 0.030, 0.042), groundFog * 0.75);
            gl_FragColor = vec4(col, 1.0);
          }
        `,
        depthWrite: false,
      }),
    );
    const stormSkyMesh = new THREE.Mesh(track(new THREE.PlaneGeometry(36, 15)), stormSkyMat);
    stormSkyMesh.position.set(0, 6.4, 0);
    stormSkyMesh.userData.noAO = true;
    const bayWindowRowGeo = track(new THREE.BoxGeometry(36, 0.18, 0.25));
    const mullion = new THREE.Mesh(bayWindowRowGeo, wallMat);
    mullion.position.set(0, 1.6, 0.2);
    this.fwdStormBackdrop.visible = this.state.world.toLowerCase() === 'earth';
    this.fwdStormBackdrop.add(stormSkyMesh, mullion);
    this.hangarBayGroup.add(this.fwdStormBackdrop);

    // 10. World-Adaptive Atmospheric Deck Mist Ring
    const mistTex = track(this.createMistRingTexture());
    this.deckMistMat = track(
      new THREE.MeshBasicMaterial({
        map: mistTex,
        color: 0x3b86d6,
        transparent: true,
        opacity: 0.14,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    const mistRing = new THREE.Mesh(track(new THREE.PlaneGeometry(40, 40)), this.deckMistMat);
    mistRing.rotation.x = -Math.PI / 2;
    mistRing.position.set(0, 0.03, 1.5);
    mistRing.userData.noAO = true;
    this.hangarBayGroup.add(mistRing);
  }

  private createTurntableDeckTexture(): THREE.CanvasTexture {
    const S = 2048;
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    const cx = S / 2;
    const cy = S / 2;
    const pxPerM = S / 36; // 18 m radius => 36 m diameter
    ctx.clearRect(0, 0, S, S);

    // Subtle radial seam rings
    const ring = (rM: number, stroke: string, widthPx: number, dash: number[] = []): void => {
      ctx.save();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = widthPx;
      ctx.setLineDash(dash);
      ctx.beginPath();
      ctx.arc(cx, cy, rM * pxPerM, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    };

    // Minimalist Haute-Horlogerie single hairline dial ring + cardinal micro-ticks + subtle centerline nose taxi guide
    ring(11.12, 'rgba(218, 178, 108, 0.26)', 2.2);

    ctx.save();
    ctx.strokeStyle = 'rgba(205, 152, 62, 0.32)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(cx, cy - 10.9 * pxPerM);
    ctx.lineTo(cx, cy + 10.9 * pxPerM);
    ctx.stroke();
    ctx.restore();

    for (let deg = 0; deg < 360; deg += 15) {
      const a = (deg * Math.PI) / 180;
      const major = deg % 45 === 0;
      const r0 = (major ? 10.72 : 10.88) * pxPerM;
      const r1 = 11.02 * pxPerM;
      ctx.strokeStyle = major ? 'rgba(240, 236, 226, 0.34)' : 'rgba(180, 185, 196, 0.16)';
      ctx.lineWidth = major ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(cx + Math.sin(a) * r0, cy + Math.cos(a) * r0);
      ctx.lineTo(cx + Math.sin(a) * r1, cy + Math.cos(a) * r1);
      ctx.stroke();
    }

    // Minimalist Swiss compass ring ticks cleanly framing the turntable (zero overlapping floor typography!)

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  }

  private createShadowDiscTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    const g = ctx.createRadialGradient(128, 128, 18, 128, 128, 124);
    g.addColorStop(0, 'rgba(0, 0, 0, 0.82)');
    g.addColorStop(0.42, 'rgba(0, 0, 0, 0.52)');
    g.addColorStop(0.75, 'rgba(0, 0, 0, 0.16)');
    g.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    return new THREE.CanvasTexture(c);
  }

  private createMistRingTexture(): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const ctx = c.getContext('2d') as CanvasRenderingContext2D;
    const g = ctx.createRadialGradient(128, 128, 42, 128, 128, 126);
    g.addColorStop(0, 'rgba(255, 255, 255, 0)');
    g.addColorStop(0.55, 'rgba(255, 255, 255, 0.35)');
    g.addColorStop(0.82, 'rgba(255, 255, 255, 0.72)');
    g.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    return new THREE.CanvasTexture(c);
  }

  // ------------------------------------------------------------------ mood & lighting

  private applyWorldMood(worldId: string): void {
    const mood = computeWorldMood(worldId);
    // Keep rim light champagne-neutral (cool silver on Observatory) so Mars never flares wings or washes obsidian brown
    const rimNeutral = worldId === 'observatory' ? 0xbdd6ff : 0xf4ede4;
    this.rimLight.color.copy(mood.rimColor).lerp(new THREE.Color(rimNeutral), 0.78);
    this.rimLight.intensity =
      this.state.lighting === 'hero' ? mood.rimIntensity * 0.14 : mood.rimIntensity * 0.12;

    this.deckMistMat.color.copy(mood.mistColor);
    this.deckMistMat.opacity =
      this.state.lighting === 'hero' ? mood.mistOpacity * 0.24 : mood.mistOpacity * 0.16;

    this.airlockGlassMat.color.copy(mood.accentColor);
    this.reflectionBackdropMat.color.copy(mood.rimColor).multiplyScalar(0.14).lerp(new THREE.Color(0x0b0e14), 0.55);
    if (this.fwdStormBackdrop) {
      this.fwdStormBackdrop.visible = worldId.toLowerCase() === 'earth';
    }

    for (const m of this.worldAccentMats) {
      m.color.copy(mood.accentColor).multiplyScalar(0.55);
    }
    for (const m of this.airlockTrimMats) {
      m.color.copy(mood.accentColor).multiplyScalar(0.24);
    }

    const reflMat = this.reflector.material as THREE.ShaderMaterial;
    if (reflMat.uniforms?.uWorldTint) {
      reflMat.uniforms.uWorldTint.value.copy(mood.floorTint);
    }
    this.syncReflectorAccent();
    this.activeModel?.setWorldTint(mood.rimColor);
    if (this.rendererRef && this.state.active) {
      this.ensureEnvironment(this.rendererRef, worldId, this.state.lighting);
    }
    this.applyLightingPreset(this.state.lighting);
  }

  private applyLightingPreset(preset: HangarLightingPreset): void {
    const mood = computeWorldMood(this.state.world);
    const isObs = this.state.world === 'observatory';
    const isMars = this.state.world === 'mars';
    const reflMat = this.reflector.material as THREE.ShaderMaterial;
    if (preset === 'hero') {
      // High-contrast sunlit museum key + crisp ShadowRig self-shadowing + cool sky fill & restrained gold rim separation
      this.shadowRig.setLightStyle(0xfff8eb, isMars ? 1.76 : isObs ? 1.68 : 1.88);
      this.shadowRig.setShadowIntensity(0.88);
      this.warmEdgeRimL.color.setHex(isObs ? 0xcce0ff : 0xffe8c6);
      this.warmEdgeRimR.color.setHex(isObs ? 0xc8deff : 0xffebd0);
      this.warmEdgeRimL.intensity = isObs ? 0.62 : 0.68;
      this.warmEdgeRimR.intensity = isObs ? 0.54 : 0.58;
      this.rimLight.color.copy(mood.rimColor).lerp(new THREE.Color(isObs ? 0xcce2ff : 0xdfe9f8), 0.72);
      this.rimLight.intensity = mood.rimIntensity * (isObs ? 0.20 : isMars ? 0.10 : 0.14);
      this.fillHemi.color.copy(mood.rimColor).lerp(new THREE.Color(0xd4e2f8), 0.88);
      this.fillHemi.groundColor.setHex(0x161a22);
      this.fillHemi.intensity = 0.42;
      this.underFillL.color.setHex(0xdbe4f2);
      this.underFillR.color.setHex(0xdbe4f2);
      this.underFillL.intensity = 0.44;
      this.underFillR.intensity = 0.44;
      for (const sm of this.softboxMats) sm.color.setRGB(1.06, 1.04, 1.01);
      if (reflMat.uniforms?.uStudioBoost) reflMat.uniforms.uStudioBoost.value = 0.0;
    } else {
      // Centered overhead Studio lighting keeps TOP PLANFORM evenly lit left-to-right & alabaster never clips
      this.shadowRig.setLightStyle(0xfffcf5, 1.54);
      this.shadowRig.setShadowIntensity(0.70);
      this.warmEdgeRimL.color.setHex(0xfff2dc);
      this.warmEdgeRimR.color.setHex(0xfff4e2);
      this.warmEdgeRimL.intensity = 0.60;
      this.warmEdgeRimR.intensity = 0.54;
      this.rimLight.color.copy(mood.rimColor).lerp(new THREE.Color(isObs ? 0xcce2ff : 0xe4edf8), 0.78);
      this.rimLight.intensity = mood.rimIntensity * (isObs ? 0.18 : 0.12);
      this.fillHemi.color.setHex(0xe8eef8);
      this.fillHemi.groundColor.setHex(0x242830);
      this.fillHemi.intensity = 0.54;
      this.underFillL.color.setHex(0xeef2f8);
      this.underFillR.color.setHex(0xeef2f8);
      this.underFillL.intensity = 0.56;
      this.underFillR.intensity = 0.56;
      for (const sm of this.softboxMats) sm.color.setRGB(1.12, 1.10, 1.06);
      if (reflMat.uniforms?.uStudioBoost) reflMat.uniforms.uStudioBoost.value = 1.0;
    }
    if (this.rendererRef && this.state.active) {
      this.ensureEnvironment(this.rendererRef, this.state.world, preset);
    }
  }

  // ------------------------------------------------------------------ camera presets & pointer controls

  private presetPose(preset: HangarCameraPreset): CameraTargetPose {
    const b2 = this.state.airframe === 'b2';
    const su = this.state.airframe === 'su30';
    if (b2) {
      switch (preset) {
        case 'top_planform':
          return {
            theta: 0,
            phi: 0.035,
            dist: 52.0,
            target: new THREE.Vector3(2.8, 2.4, 0.2),
            fov: 48,
          };
        case 'tails':
          return {
            theta: Math.PI * 0.18,
            phi: THREE.MathUtils.degToRad(56),
            dist: 30.0,
            target: new THREE.Vector3(0, 3.4, 1.4),
            fov: 42,
          };
        case 'nozzle':
          return {
            theta: -Math.PI * 0.16,
            phi: THREE.MathUtils.degToRad(58),
            dist: 24.5,
            target: new THREE.Vector3(-1.2, 3.2, 4.2),
            fov: 44,
          };
        case 'cockpit':
          return {
            theta: -Math.PI * 0.78,
            phi: THREE.MathUtils.degToRad(74),
            dist: 14.5,
            target: new THREE.Vector3(-0.4, 4.4, -5.8),
            fov: 40,
          };
        case 'orbit':
          return {
            theta: this.curTheta,
            phi: THREE.MathUtils.degToRad(72),
            dist: 48.0,
            target: new THREE.Vector3(0, 2.6, 0.2),
            fov: 44,
          };
        case 'three_quarter':
        default: {
          const st = this.state.lighting === 'studio';
          return {
            theta: st ? -Math.PI * 0.74 : -Math.PI * 0.79,
            phi: THREE.MathUtils.degToRad(st ? 52.0 : 65.0),
            dist: st ? 48.0 : 51.0,
            target: new THREE.Vector3(2.2, 2.1, -0.3),
            fov: 44,
          };
        }
      }
    }
    switch (preset) {
      case 'top_planform':
        return {
          theta: -Math.PI * 0.5,
          phi: 0.04,
          dist: su ? 26.2 : 18.4,
          target: new THREE.Vector3(0, su ? 1.85 : 1.35, su ? -1.7 : -0.1),
          fov: 48,
        };
      case 'tails':
        return {
          theta: Math.PI * 0.24,
          phi: THREE.MathUtils.degToRad(72),
          dist: su ? 14.4 : 10.6,
          target: new THREE.Vector3(0, su ? 2.45 : 1.8, su ? 3.2 : 2.1),
          fov: 42,
        };
      case 'nozzle':
        return {
          theta: -Math.PI * 0.20,
          phi: THREE.MathUtils.degToRad(74),
          dist: su ? 10.4 : 7.4,
          target: new THREE.Vector3(su ? -1.05 : -0.35, su ? 1.50 : 1.35, su ? 6.25 : 4.75),
          fov: 45,
        };
      case 'cockpit':
        return {
          theta: -Math.PI * 0.73,
          phi: THREE.MathUtils.degToRad(77.5),
          dist: su ? 8.8 : 6.6,
          target: new THREE.Vector3(0, su ? 2.15 : 1.65, su ? -7.4 : -5.0),
          fov: 40,
        };
      case 'orbit':
        return {
          theta: this.curTheta,
          phi: THREE.MathUtils.degToRad(83.5),
          dist: su ? 18.4 : 13.4,
          target: new THREE.Vector3(0, su ? 1.75 : 1.4, su ? -1.8 : -0.4),
          fov: 43,
        };
      case 'three_quarter':
      default: {
        const st = this.state.lighting === 'studio';
        return {
          theta: st ? -Math.PI * 0.68 : -Math.PI * 0.77,
          phi: THREE.MathUtils.degToRad(st ? 58.0 : 76.5),
          dist: su ? (st ? 22.0 : 23.8) : (st ? 15.8 : 16.8),
          target: new THREE.Vector3(su ? -0.15 : -0.10, su ? 0.68 : 0.65, su ? -2.35 : -0.75),
          fov: 42,
        };
      }
    }
  }

  private snapCameraToPreset(preset: HangarCameraPreset, immediate: boolean): void {
    const p = this.presetPose(preset);
    let nextTheta = p.theta;
    if (!immediate) {
      while (nextTheta - this.curTheta > Math.PI) nextTheta -= Math.PI * 2;
      while (nextTheta - this.curTheta < -Math.PI) nextTheta += Math.PI * 2;
    }
    this.targetTheta = nextTheta;
    this.targetPhi = p.phi;
    this.targetDist = p.dist;
    this.targetAim.copy(p.target);
    this.targetFov = p.fov;
    if (immediate) {
      this.curTheta = p.theta;
      this.curPhi = p.phi;
      this.curDist = p.dist;
      this.curTarget.copy(p.target);
      this.curFov = p.fov;
      this.camera.fov = p.fov;
      this.camera.updateProjectionMatrix();
    }
  }

  private isCanvasHit(target: EventTarget | null): boolean {
    if (!target || !this.dom) return false;
    return target === this.dom || (target instanceof HTMLCanvasElement && this.dom.contains(target));
  }

  private attachDom(dom: HTMLElement): void {
    if (this.dom === dom) return;
    this.detachDom();
    this.dom = dom;
    dom.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    dom.addEventListener('wheel', this.onWheel, { passive: false });
  }

  private detachDom(): void {
    if (!this.dom) return;
    this.dom.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    this.dom.removeEventListener('wheel', this.onWheel);
    this.activePointers.clear();
    this.pointerDownClient.clear();
    this.pinchDist = 0;
    this.dom = null;
  }

  private onPointerDown = (e: PointerEvent): void => {
    if (!this.state.active || !this.isCanvasHit(e.target)) return;
    if (e.button !== 0 && e.button !== 2 && e.pointerType === 'mouse') return;
    this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.pointerDownClient.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.activePointers.size === 2) {
      const pts = Array.from(this.activePointers.values());
      this.pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (!this.state.active || !this.activePointers.has(e.pointerId)) return;
    const prev = this.activePointers.get(e.pointerId)!;
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    prev.x = e.clientX;
    prev.y = e.clientY;

    if (this.activePointers.size === 1) {
      this.targetTheta -= dx * 0.0065;
      this.targetPhi = THREE.MathUtils.clamp(this.targetPhi - dy * 0.0055, 0.035, Math.PI * 0.478);
    } else if (this.activePointers.size >= 2) {
      const pts = Array.from(this.activePointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (this.pinchDist > 8 && dist > 8) {
        const maxD = this.state.airframe === 'b2' ? 72.0 : 28.0;
        this.targetDist = THREE.MathUtils.clamp(this.targetDist * (this.pinchDist / dist), 4.2, maxD);
      }
      this.pinchDist = dist;
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    const start = this.pointerDownClient.get(e.pointerId);
    this.pointerDownClient.delete(e.pointerId);
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size < 2) this.pinchDist = 0;

    // Clean click on aircraft triggers an interactive 3D radial shockwave from that exact hit point!
    if (start && this.dom && this.activeModel && e.button === 0) {
      const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y);
      if (moved < 6) {
        const rect = this.dom.getBoundingClientRect();
        this.ptrNdc.set(
          ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
          -(((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1),
        );
        this.raycaster.setFromCamera(this.ptrNdc, this.camera);
        const hits = this.raycaster.intersectObject(this.jetMount, true);
        if (hits.length > 0) {
          this.triggerPulse(hits[0].point);
        } else {
          this.triggerPulse(undefined, true);
        }
      }
    }
  };

  private onWheel = (e: WheelEvent): void => {
    if (!this.state.active) return;
    e.preventDefault();
    const maxD = this.state.airframe === 'b2' ? 72.0 : 28.0;
    this.targetDist = THREE.MathUtils.clamp(this.targetDist * Math.exp(e.deltaY * 0.001), 4.2, maxD);
  };

  public dispose(): void {
    this.disposed = true;
    this.detachDom();
    this.mythAudio.dispose();
    this.shadowRig?.dispose();
    for (const enh of Object.values(this.enhancerCache)) {
      enh?.dispose();
    }
    this.enhancerCache = {};
    this.activeEnhancer = null;
    this.reflector.dispose();
    for (const m of Object.values(this.modelCache)) {
      m?.dispose();
    }
    this.modelCache = {};
    this.activeModel = null;
    for (const rt of this.worldEnvCache.values()) {
      rt.dispose();
    }
    this.worldEnvCache.clear();
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
    this.listeners.clear();
  }
}
