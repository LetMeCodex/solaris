import { Avatar } from '../explorer/Avatar';
import { GroundCover } from '../flight/GroundCover';
import { ProceduralTerrain } from './ProceduralTerrain';
import {
  EverestProceduralRegion,
  EVEREST_ACTIVE_RADIUS_KM,
  EVEREST_PROCEDURAL_ID,
  EVEREST_VANTAGES,
} from '../explorer/EverestProceduralRegion';
import { MOON_DIR, MOON_LIGHT, NIGHT_AIR } from './AerialPerspective';
import { AtmosphereShader } from './AtmosphereShader';
import { emitVela } from '../companion/events';
import * as THREE from 'three';
import { installCompileGate, type CompileGate, type GateMode } from './CompileGate';
import { perf } from './Performance';
import { PhotorealEarth } from './PhotorealEarth';
import { prewarmPhotorealShader } from './PhotorealShaderWarmup';
import { SkyAtmosphere, atmosphereFor } from '../explorer/SkyAtmosphere';
import { EarthClouds } from '../flight/EarthClouds';
import { ProceduralCity } from '../explorer/ProceduralCity';
import { earthElevation } from '../explorer/Elevation';
import { bodyLatLonToLocal, bodyLocalToLatLon } from '../explorer/TileMath';
import type { Postcard } from '../data/Postcards';
import { settings, Settings } from '../ui/settings';
import { CatalogueManager } from '../data/CatalogueManager';
import { PlanetFactory, PlanetMeshBundle } from './PlanetFactory';
import { CameraRig } from '../navigation/CameraRig';
import { CelestialBodyDefinition, SelectedTargetInfo } from '../types/catalogue';
import { SimulationClock } from '../simulation/SimulationClock';
import { KeplerSolver, StateVector } from '../astronomy/KeplerSolver';
import { RenderSpaceTransform } from './RenderSpaceTransform';
import { SUN_WORLD } from './RenderOrigin';
import { COSMIC_SCALE, KM_PER_UNIT, UNITS_PER_AU } from './Scale';
import { NEBULAE } from './NebulaSky';
import { TexturePipeline } from './TexturePipeline';
import { JET_RESUME_KEY } from '../flight/worlds';
import { COMETS, Comet3D } from '../flight/Comets3D';
import { DEEP_TIME_SCENES, DeepTimeSky, type DeepTimeScene, type SkyLook } from '../explorer/DeepTime';
import { OrbitalTrails } from './OrbitalTrails';
import { Starfield } from './Starfield';
import { SmallBodies } from './SmallBodies';
import { BodyMarkers, MarkerBody } from './BodyMarkers';
import { Showcase, ShowcaseBody, ShowcaseSubject } from './Showcase';
import { LensPipeline, LensProfileName } from './LensPipeline';
import { HeatHazePass } from './HeatHazePass';
import { HorizonView } from './HorizonView';
import { NebulaStage } from './NebulaStage';
import { PlanetaryExplorer, ExplorerStatus } from '../explorer/PlanetaryExplorer';
import { SurfaceObserver, SurfaceStatus } from '../explorer/SurfaceObserver';
import { ScreenLabels } from '../explorer/ScreenLabels';
import { SkyBodySource } from '../explorer/SkyBodies';
import { TimeOfDay, sunElevationAt, findTimeOfDay, findMorningSun } from '../explorer/SkyAstronomy';
import { Landmark, getLandmark } from '../explorer/Landmarks';
import { localToLatLon } from '../explorer/TileMath';
import { CoordinateFrames } from '../astronomy/CoordinateFrames';
import { BodyFrame, getBodyFrame, getSynchronousFrame } from '../astronomy/BodyOrientation';
import { JetController } from '../flight/JetController';
import {
  HangarStudio,
  resolveHangarWorld,
  type HangarCameraPreset,
  type HangarLightingPreset,
  type HangarState,
} from '../flight/HangarStudio';
import { AIRFRAME_KEY, type AirframeId } from '../flight/JetModel';
import {
  setChosenAirshowSmoke,
  setChosenCanopyTint,
  setChosenJetSkin,
  type AirshowSmokeId,
  type CanopyTintId,
  type JetSkinId,
} from '../flight/JetSkins';
import { EarthMaterial } from './EarthMaterial';
import {
  ComparisonPropKind,
  createSpaceEnvironmentMap,
  GltfModelBank,
  SpacecraftLayerManager,
  SPACECRAFT_LAYER,
} from './SpacecraftFactory';
import { ParentResolver } from '../astronomy/DynamoTrajectory';
import { FullScreenQuad, type Pass } from 'three/examples/jsm/postprocessing/Pass.js';

/** Typed hook interface for optional Cascaded Shadow Map rigs (Phase B integration). */
export interface ShadowRigHandle {
  attach(scene: THREE.Scene): void;
  update(camera: THREE.Camera, sunDirWorld: THREE.Vector3, focusWorld: THREE.Vector3): void;
  setEnabled?(on: boolean): void;
  dispose?(): void;
}

/**
 * Real-time amortized 128x128 HalfFloatType Sky-Probe IBL (`CubeCamera` -> `PMREMGenerator`).
 * Captures 1 cube face per frame (full 360-degree refresh every 6 frames, with a 6-face cold
 * prime on frame 1) in linear HDR, augments NaN-clamped face radiance with physical solar
 * specular energy & live cloud-deck albedo, and feeds prefiltered PMREM reflections into the
 * jet overlay scene so the canopy, chrome struts, and Su-30MKI dorsal spine reflect live sky/sunset.
 */
// Takram SkyLightProbe.ts spherical-harmonic hemisphere basis weights: (1 + dot(n, up)) * 0.5
const SKY_SH_L0_COEFF = 1 / Math.sqrt(Math.PI);
const SKY_SH_L1_COEFF = Math.sqrt(3) / (2 * Math.sqrt(Math.PI));

export class SkyProbeIBL {
  public readonly resolution: number;
  public readonly facesPerCycle = 6;
  /** Takram SkyLightProbe-calibrated 2nd-order spherical harmonics (sky zenith + Earth bounce). */
  public readonly skySH = new THREE.SphericalHarmonics3();
  private readonly cubeTarget: THREE.WebGLCubeRenderTarget;
  private readonly faceTarget: THREE.WebGLRenderTarget;
  private readonly cubeCamera: THREE.CubeCamera;
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly cleanMat: THREE.ShaderMaterial;
  private readonly cleanQuad: FullScreenQuad;
  private pmremTarget: THREE.WebGLRenderTarget | null = null;
  private faceIndex = 0;
  private primed = false;
  private refreshCount = 0;

  // Scratch vectors/state (zero per-frame GC allocations)
  private readonly savedViewport = new THREE.Vector4();
  private readonly savedScissor = new THREE.Vector4();
  private readonly basisRight = new THREE.Vector3();
  private readonly basisUp = new THREE.Vector3();
  private readonly basisFwd = new THREE.Vector3();
  private readonly shSkyScratch = new THREE.Vector3();
  private readonly shGroundScratch = new THREE.Vector3();
  private readonly hiddenObjs: THREE.Object3D[] = [];

  constructor(renderer: THREE.WebGLRenderer, resolution = 128) {
    this.resolution = Math.max(32, resolution);
    const isWebGL2 = renderer.capabilities?.isWebGL2 ?? false;
    const canHalfFloat = isWebGL2
      ? renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float')
      : renderer.extensions.has('EXT_color_buffer_half_float');
    const hdrType = canHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;

    this.cubeTarget = new THREE.WebGLCubeRenderTarget(this.resolution, {
      type: hdrType,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.faceTarget = new THREE.WebGLRenderTarget(this.resolution, this.resolution, {
      type: hdrType,
      depthBuffer: true,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.cubeCamera = new THREE.CubeCamera(0.01, 1.25e8, this.cubeTarget);
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.pmrem.compileCubemapShader();

    this.cleanMat = new THREE.ShaderMaterial({
      uniforms: {
        tFace: { value: this.faceTarget.texture },
        uRight: { value: new THREE.Vector3(1, 0, 0) },
        uUp: { value: new THREE.Vector3(0, 1, 0) },
        uFwd: { value: new THREE.Vector3(0, 0, -1) },
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uLocalUp: { value: new THREE.Vector3(0, 1, 0) },
        uSunElev: { value: 0.5 },
        uInAir: { value: 0 },
        uCloudCover: { value: 0.35 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D tFace;
        uniform vec3 uRight;
        uniform vec3 uUp;
        uniform vec3 uFwd;
        uniform vec3 uSunDir;
        uniform vec3 uLocalUp;
        uniform float uSunElev;
        uniform float uInAir;
        uniform float uCloudCover;
        varying vec2 vUv;

        void main() {
          vec3 raw = texture2D(tFace, vUv).rgb;
          // Sanitize NaN / Inf so PMREM convolution never darkens or explodes
          vec3 col = vec3(
            raw.r >= 0.0 ? (raw.r <= 48.0 ? raw.r : 48.0) : 0.0,
            raw.g >= 0.0 ? (raw.g <= 48.0 ? raw.g : 48.0) : 0.0,
            raw.b >= 0.0 ? (raw.b <= 48.0 ? raw.b : 48.0) : 0.0
          );

          vec2 ndc = vUv * 2.0 - 1.0;
          vec3 dir = normalize(uFwd + uRight * ndc.x + uUp * ndc.y);
          float sunDot = max(dot(dir, uSunDir), 0.0);
          float upDot = dot(dir, uLocalUp);
          float day = smoothstep(-0.08, 0.14, uSunElev);
          float sunset = (1.0 - smoothstep(0.04, 0.36, uSunElev)) * smoothstep(-0.06, 0.04, uSunElev);

          // Crisp physical solar specular disk & circumsolar aureole calibrated for AgX + metallic clearcoat
          // (matches Takram Sky > Environment Map crisp pinpoint specular reflection; occluded below Earth horizon)
          vec3 sunCoreCol = mix(vec3(1.0, 0.97, 0.90), vec3(1.0, 0.66, 0.26), sunset);
          vec3 sunHaloCol = mix(vec3(1.0, 0.92, 0.78), vec3(1.0, 0.56, 0.22), sunset);
          float aboveGroundVis = mix(1.0, smoothstep(-0.04, 0.03, upDot), uInAir);
          float sunDiscPinpoint = smoothstep(0.9965, 0.9996, sunDot) * 24.0 + pow(sunDot, 320.0) * 14.0;
          float sunAureole = pow(sunDot, 28.0) * 2.4 + pow(sunDot, 5.0) * 0.26;
          col += (sunCoreCol * sunDiscPinpoint + sunHaloCol * sunAureole) * mix(0.65, 1.0, day) * aboveGroundVis;

          // Takram Sky Environment Map hemisphere calibration in Earth's air:
          // Smooth Bruneton steel-cobalt zenith, warm pearlescent horizon band, sunlit cloud-deck bounce,
          // and realistic lower-hemisphere Earth ground-bounce albedo for jet bellies & wings.
          if (uInAir > 0.01) {
            float skyHem = smoothstep(-0.04, 0.14, upDot);
            float zenith = smoothstep(0.08, 0.85, upDot);
            // Smooth luminous Bruneton upper-hemisphere zenith & warm pearl horizon band at wing level
            vec3 zenithFill = mix(vec3(0.08, 0.18, 0.42), vec3(0.09, 0.13, 0.30), sunset);
            vec3 horizonCol = mix(vec3(0.68, 0.72, 0.78), vec3(0.96, 0.68, 0.42), sunset);
            float horizonBand = exp(-pow(upDot / 0.16, 2.0));
            col += zenithFill * zenith * day * 0.24 * uInAir;
            col += horizonCol * horizonBand * (0.20 + 0.18 * pow(sunDot, 2.0)) * day * uInAir;

            // Sunlit cumulus cloud-deck band near/above horizon reflects warm-white light on fuselage flanks
            float cloudBand = exp(-pow((upDot - 0.02) / 0.20, 2.0)) * clamp(uCloudCover, 0.0, 1.0) * skyHem;
            float forwardScatter = 0.55 + 0.45 * pow(sunDot, 3.0);
            col += sunHaloCol * cloudBand * forwardScatter * day * 0.44 * uInAir;

            // Lower-hemisphere Earth ground-bounce albedo (upDot < 0.0):
            // Realistic sunlit terrain & horizon scatter (~0.30/pi albedo bounce) so aircraft bellies
            // reflect natural grounded terrain fill instead of harsh dark voids.
            float groundMask = smoothstep(0.05, -0.16, upDot);
            float nadirT = clamp(-upDot, 0.0, 1.0);
            vec3 earthAlbedo = mix(vec3(0.19, 0.21, 0.25), vec3(0.25, 0.21, 0.18), sunset);
            float sunBounceIrr = 0.22 + 0.82 * clamp(uSunElev, 0.0, 1.0);
            vec3 groundNadir = earthAlbedo * (sunBounceIrr * day + 0.018) + vec3(0.05, 0.07, 0.11) * day;
            vec3 groundHz = mix(vec3(0.38, 0.44, 0.54), vec3(0.56, 0.42, 0.34), sunset) * (0.35 + 0.65 * sunBounceIrr) * day;
            vec3 groundBounce = mix(groundHz, groundNadir, smoothstep(0.0, 0.72, nadirT));
            // Blend live globe capture with calibrated Earth ground-bounce so ocean/desert hues persist cleanly
            vec3 grounded = mix(col * 0.52 + groundBounce * 0.68, groundBounce, 0.38);
            col = mix(col, grounded, groundMask * uInAir);
          }

          gl_FragColor = vec4(min(col, vec3(64.0)), 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false,
    });
    this.cleanQuad = new FullScreenQuad(this.cleanMat);
  }

  /** Force a full 6-face prime on the next frame (e.g. entering jet mode or teleporting). */
  public invalidate(): void {
    this.primed = false;
    this.faceIndex = 0;
  }

  public isPrimed(): boolean {
    return this.primed;
  }

  public getEnvironmentTexture(): THREE.Texture | null {
    return this.pmremTarget?.texture ?? null;
  }

  public getCurrentFaceIndex(): number {
    return this.faceIndex;
  }

  public getRefreshCount(): number {
    return this.refreshCount;
  }

  /**
   * Capture 1 cube face per frame (6 faces on cold prime), and refresh `PMREMGenerator`
   * whenever a full 360-degree 6-face cycle finishes.
   */
  public update(
    renderer: THREE.WebGLRenderer,
    worldScene: THREE.Scene,
    targetScene: THREE.Scene,
    altUnits: number,
    sunDirWorld: THREE.Vector3,
    localUpWorld: THREE.Vector3,
    sunElev: number,
    inAir: boolean,
    cloudCover: number,
    exclude?: ReadonlyArray<THREE.Object3D | null | undefined>,
  ): boolean {
    if (renderer.getContext?.()?.isContextLost?.()) return false;

    const near = Math.max(2e-6, Math.max(1e-6, altUnits) * 0.02);
    const cams = this.cubeCamera.children as THREE.PerspectiveCamera[];
    for (let i = 0; i < cams.length; i++) {
      cams[i].near = near;
      cams[i].far = 1.25e8;
      cams[i].updateProjectionMatrix();
    }
    this.cubeCamera.position.set(0, 0, 0);
    this.cubeCamera.updateMatrixWorld(true);

    // Exclude heavy high-poly 3D Tiles / city meshes during 128x128 Sky-Probe capture:
    // Sky dome, Sun, Earth globe albedo, and stars remain visible (< 0.3 ms/face -> locked 60 FPS!)
    this.hiddenObjs.length = 0;
    if (exclude) {
      for (let i = 0; i < exclude.length; i++) {
        const obj = exclude[i];
        if (obj && obj.visible) {
          obj.visible = false;
          this.hiddenObjs.push(obj);
        }
      }
    }

    const savedTarget = renderer.getRenderTarget();
    const savedAutoClear = renderer.autoClear;
    const savedShadowAuto = renderer.shadowMap.autoUpdate;
    const savedToneMapping = renderer.toneMapping;
    const savedScissorTest = renderer.getScissorTest();
    renderer.getViewport(this.savedViewport);
    renderer.getScissor(this.savedScissor);

    let refreshed = false;
    try {
      renderer.autoClear = true;
      renderer.shadowMap.autoUpdate = false;
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.setScissorTest(false);
      if (this.cubeCamera.coordinateSystem !== renderer.coordinateSystem) {
        this.cubeCamera.coordinateSystem = renderer.coordinateSystem;
        this.cubeCamera.updateCoordinateSystem();
      }

      const u = this.cleanMat.uniforms;
      u.uSunDir.value.copy(sunDirWorld).normalize();
      u.uLocalUp.value.copy(localUpWorld).normalize();
      u.uSunElev.value = sunElev;
      u.uInAir.value = inAir ? 1 : 0;
      u.uCloudCover.value = THREE.MathUtils.clamp(cloudCover, 0, 1);

      // Update Takram SkyLightProbe-calibrated SH coefficients (upper sky + lower Earth bounce, zero GC)
      const daySH = THREE.MathUtils.smoothstep(sunElev, -0.08, 0.14);
      const sunsetSH = (1 - THREE.MathUtils.smoothstep(sunElev, 0.04, 0.36)) * THREE.MathUtils.smoothstep(sunElev, -0.06, 0.04);
      const upN = u.uLocalUp.value as THREE.Vector3;
      if (inAir) {
        this.shSkyScratch
          .set(
            THREE.MathUtils.lerp(0.32, 0.52, sunsetSH),
            THREE.MathUtils.lerp(0.46, 0.40, sunsetSH),
            THREE.MathUtils.lerp(0.74, 0.46, sunsetSH),
          )
          .multiplyScalar(0.04 + 0.96 * daySH);
        this.shGroundScratch
          .set(
            THREE.MathUtils.lerp(0.18, 0.24, sunsetSH),
            THREE.MathUtils.lerp(0.20, 0.20, sunsetSH),
            THREE.MathUtils.lerp(0.24, 0.17, sunsetSH),
          )
          .multiplyScalar((0.24 + 0.76 * Math.max(0, sunElev)) * daySH + 0.015);
      } else {
        this.shSkyScratch.set(0.04, 0.05, 0.07);
        this.shGroundScratch.set(0.02, 0.025, 0.035);
      }
      const cSH = this.skySH.coefficients;
      // L0: average of sky + ground hemispheres; L1: directional sky-minus-ground gradient along localUp
      cSH[0].addVectors(this.shSkyScratch, this.shGroundScratch).multiplyScalar(0.5 * SKY_SH_L0_COEFF);
      const dx = (this.shSkyScratch.x - this.shGroundScratch.x) * SKY_SH_L1_COEFF;
      const dy = (this.shSkyScratch.y - this.shGroundScratch.y) * SKY_SH_L1_COEFF;
      const dz = (this.shSkyScratch.z - this.shGroundScratch.z) * SKY_SH_L1_COEFF;
      cSH[1].set(dx * upN.y, dy * upN.y, dz * upN.y);
      cSH[2].set(dx * upN.z, dy * upN.z, dz * upN.z);
      cSH[3].set(dx * upN.x, dy * upN.x, dz * upN.x);

      const facesToRender = this.primed ? 1 : 6;
      for (let step = 0; step < facesToRender; step++) {
        const face = this.faceIndex;
        const faceCam = cams[face];
        faceCam.updateMatrixWorld();
        // Extract face camera right (+X), up (+Y), forward (-Z) for exact world-ray reconstruction
        faceCam.matrixWorld.extractBasis(this.basisRight, this.basisUp, this.basisFwd);
        this.basisFwd.negate();
        u.uRight.value.copy(this.basisRight);
        u.uUp.value.copy(this.basisUp);
        u.uFwd.value.copy(this.basisFwd);

        renderer.setRenderTarget(this.faceTarget);
        renderer.render(worldScene, faceCam);

        renderer.setRenderTarget(this.cubeTarget, face);
        this.cleanQuad.render(renderer);

        this.faceIndex = (face + 1) % 6;
      }

      this.primed = true;
      if (this.faceIndex === 0) {
        const nextPmrem = this.pmrem.fromCubemap(this.cubeTarget.texture);
        const prevPmrem = this.pmremTarget;
        this.pmremTarget = nextPmrem;
        targetScene.environment = nextPmrem.texture;
        targetScene.environmentIntensity = inAir ? 1.46 : 1.12;
        if (prevPmrem) prevPmrem.dispose();
        this.refreshCount++;
        refreshed = true;
      }
    } finally {
      for (let i = 0; i < this.hiddenObjs.length; i++) {
        this.hiddenObjs[i].visible = true;
      }
      this.hiddenObjs.length = 0;
      renderer.toneMapping = savedToneMapping;
      renderer.shadowMap.autoUpdate = savedShadowAuto;
      renderer.setRenderTarget(savedTarget);
      renderer.setViewport(this.savedViewport);
      renderer.setScissor(this.savedScissor);
      renderer.setScissorTest(savedScissorTest);
      renderer.autoClear = savedAutoClear;
    }
    return refreshed;
  }

  public dispose(): void {
    this.pmremTarget?.dispose();
    this.pmremTarget = null;
    this.pmrem.dispose();
    this.cubeTarget.dispose();
    this.faceTarget.dispose();
    this.cleanMat.dispose();
    this.cleanQuad.dispose();
  }
}

const FLIGHT_LENS_OVERRIDE = Object.freeze({
  distortion: 0,
  fisheyeMask: 0,
  edgeBlur: 0,
  chromatic: 0.00028,
  vignette: 0.06,
  grain: 0.0012,
});
const EMPTY_LABELS: never[] = [];

export interface TelemetryData {
  speedKmS: number;
  lookAzimuthDeg: number;
  lookElevationDeg: number;
  activeTarget: SelectedTargetInfo | null;
  timeScale: number;
  julianDate: number;
  utcIso: string;
  isPaused: boolean;
  constellationsVisible: boolean;
  asteroidBeltVisible: boolean;
  orbitsVisible: boolean;
  observerScaleMetric: string;
  observerDomain: 'planetary' | 'inner_system' | 'outer_system' | 'interstellar' | 'galactic';
  travelSpeed: number;
  cameraDistance: number;
  lensProfile: LensProfileName;
  bloomGain: number;
  explorer: ExplorerStatus;
  surface: SurfaceStatus | null;
  /** Standing on the hypothetical ocean world beside Sgr A*. */
  horizonView: boolean;
  /** Visiting a nebula: which one, and a line about it. */
  nebula: { name: string; title: string; blurb: string } | null;
  /** In the horizon view: distance from the hole (r_s) and whether still on the shore. */
  horizon: { rRs: number; onShore: boolean; timelapse?: boolean } | null;
  /** One-way light time Earth → selected body, seconds (null for Earth itself). */
  lightFromEarthSec: number | null;
  route: FlightRoute | null;
}

export interface HudViewState {
  /** Camera orientation in the ecliptic render frame (+Y = ecliptic north). */
  quaternion: THREE.Quaternion;
  /** Camera velocity, render units per second. */
  velocity: THREE.Vector3;
  /** Vector from the camera to the Sun. */
  toSun: THREE.Vector3;
  /** Focused body on screen: centre (CSS px) and apparent radius (CSS px). */
  target: { x: number; y: number; r: number; visible: boolean };
  transit: { progress: number; target: string } | null;
  /** The last flight that was ordered (kept after arrival). */
  route: FlightRoute | null;
  /** Where the observer is, heliocentric ecliptic km (follows the route during a flight). */
  shipKm: [number, number, number];
  /** Look direction projected onto the ecliptic plane (x, y), not normalised. */
  heading: [number, number];
  /** Planets and dwarf planets: heliocentric ecliptic km and orbit size in AU. */
  bodies: Array<{ name: string; x: number; y: number; aAU: number; color: string }>;
}

export interface FlightRoute {
  id: number;
  from: string;
  to: string;
  distanceKm: number;
  fromKm: [number, number, number];
  toKm: [number, number, number];
}

/** Sgr A* in heliocentric ecliptic km: 8.277 kpc towards ecliptic longitude 266.8°, latitude −5.6°. */
const SGR_A_ECLIPTIC_KM: [number, number, number] = (() => {
  const d = 2.553e17;
  const lon = (266.84 * Math.PI) / 180;
  const lat = (-5.61 * Math.PI) / 180;
  return [d * Math.cos(lat) * Math.cos(lon), d * Math.cos(lat) * Math.sin(lon), d * Math.sin(lat)];
})();

export class SolarSystemScene {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  public cameraRig: CameraRig;

  // Simulation Clock & Physical-to-Render Transforms
  public clock: SimulationClock = new SimulationClock();
  public transform: RenderSpaceTransform = new RenderSpaceTransform();

  // Celestial Bodies, Moons & Minor Bodies
  private planetBundles: Map<string, PlanetMeshBundle> = new Map();
  private hiResCheckMs = 0;
  private hiResTmp = new THREE.Vector3();
  private orbitLinesGroup: THREE.Group = new THREE.Group();
  private moonOrbitLines: Map<string, THREE.Line> = new Map();
  private latestPhysicalStates: Map<string, StateVector> = new Map();
  /** A surface view requested for a body that is not focused yet (entered once the explorer has it). */
  private pendingSkyView: { body: string; lat: number; lon: number; place: string } | null = null;
  /** A deep-time scene to show once standing on its world (src/explorer/DeepTime). */
  private pendingDeepTime: DeepTimeScene | null = null;
  /** The star field and Milky Way as the deep-time scene wants them, or null. */
  private deepLook: SkyLook | null = null;
  /** The deep-time sky while flying the jet (its era), and which era it shows. */
  private jetDeep = new DeepTimeSky();
  private jetDeepId: string | null = null;
  /** Comets to fly to (jet mode only), built the first time the jet flies. */
  private comets: Comet3D[] = [];
  private jetFrame = { east: new THREE.Vector3(), north: new THREE.Vector3(), up: new THREE.Vector3() };
  private pendingPostcard: Postcard | null = null;
  private pendingHorizonPostcard = false;
  private unsubscribeSettings: (() => void) | null = null;
  private unsubscribePerf: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private lastViewportW = 0;
  private lastViewportH = 0;
  private lastPixelRatio = 0;
  private nebulaStages = new Map<string, NebulaStage>();
  private jetNebulaShown = false;
  private visiting: NebulaStage | null = null;
  /** How far out the nebulae you can visit stand (the same size to the eye as on the sky). */
  public static readonly NEBULA_DISTANCE = 4000 * COSMIC_SCALE;
  private orbitLinesEpochDays: number = 0;

  // Scratch objects reused every frame
  private tmpMatrix = new THREE.Matrix4();
  private tmpX = new THREE.Vector3();
  private tmpY = new THREE.Vector3();
  private tmpZ = new THREE.Vector3();

  // GPU Background & Asteroid Belt
  public starfield: Starfield;
  public asteroidBelt: SmallBodies;

  private raycaster: THREE.Raycaster = new THREE.Raycaster();
  private mouse: THREE.Vector2 = new THREE.Vector2();

  private isRunning: boolean = true;
  private animationFrameId: number | null = null;
  private lastFrameTime: number = performance.now();

  // Observation-camera optics (bloom, lens, grain, motion blur)
  public lens: LensPipeline;
  private readonly maxAnisotropy: number;
  private jetAnisoApplied = false;
  private skyProbe: SkyProbeIBL;
  private shadowRig: ShadowRigHandle | null = null;
  private heatHaze = new HeatHazePass();
  private readonly heatHazeNozzles: [THREE.Vector3, THREE.Vector3] = [new THREE.Vector3(), new THREE.Vector3()];
  private readonly heatHazeSingleNozzle: [THREE.Vector3] = [this.heatHazeNozzles[0]];
  private readonly heatHazeBackDir = new THREE.Vector3(0, 0, 1);
  private readonly heatHazeOpts = {
    throttle: 0,
    abStage: 0 as 0 | 1 | 2 | 3,
    airDensity: 0,
    speedMps: 0,
    insideCockpit: false,
    deltaSec: 0,
  };
  private readonly tmpNdcOut: [number, number] = [0, 0];
  private readonly skyProbeSunDir = new THREE.Vector3();
  private readonly skyProbeUp = new THREE.Vector3();
  private readonly shadowFocusTmp = new THREE.Vector3();
  private readonly skyProbeExclude: Array<THREE.Object3D | null | undefined> = [];
  private readonly skyProbeNonEarthGroups: THREE.Object3D[] = [];
  private skyProbePlanetBundleCount = -1;
  private skyProbeFrameCounter = 0;
  private flightShadowFrame = 0;
  private readonly lastRenderedC0Matrix = new THREE.Matrix4();
  private lastRenderedC0Valid = false;
  private readonly lastShadowCenter = new THREE.Vector3();
  private lastShadowRollDeg = 0;
  private lastShadowPitchDeg = 0;
  private lastShadowHeadingDeg = 0;
  private botPoolMeshSig = -1;
  private flightDistantBodiesHidden = false;
  private flightHiddenKey = '';
  private readonly flightHiddenBodies: THREE.Object3D[] = [];
  private static readonly FLIGHT_VISIBLE_PLANETS = new Set([
    'Sun',
    'Mercury',
    'Venus',
    'Earth',
    'Mars',
    'Jupiter',
    'Saturn',
    'Uranus',
    'Neptune',
  ]);
  private jetEnvFrame = 0;
  private jetHadCockpitEnv = false;
  private readonly jetGroundLight: { sunTint: [number, number, number]; ambient: number } = {
    sunTint: [1, 1, 1],
    ambient: 0.07,
  };
  private readonly jetGroundHaze: { color: THREE.Color; density: number } = {
    color: new THREE.Color(0.52, 0.66, 0.84),
    density: 0,
  };
  private jetTransitionActive = false;
  private pendingPerfResize = false;

  // Google Maps–style surface imagery streaming and landmark navigation
  public explorer: PlanetaryExplorer;
  /** Google Photorealistic 3D Tiles on Earth (when a Maps key is configured). */
  private photoreal: PhotorealEarth | null = null;
  /**
   * The sky while flying in Earth's air: the same physical (Rayleigh and Mie) dome as the ground
   * view, so the jet sees real twilight, a blue sky over a hazy horizon and stars only at night.
   * The orbit-scale atmosphere shell takes over higher up.
   */
  private jetSky: SkyAtmosphere | null = null;
  private jetSunDisc: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial> | null = null;
  private jetSkyFrame = { east: new THREE.Vector3(), north: new THREE.Vector3(), up: new THREE.Vector3() };
  private readonly jetSkyCentreTmp = new THREE.Vector3();
  private readonly jetSkyPoleTmp = new THREE.Vector3();
  private readonly jetSkyQuatTmp = new THREE.Quaternion();
  private readonly jetSkySunTmp = new THREE.Vector3();
  /** Clouds from the live weather, over Earth while flying low (see EarthClouds). */
  private earthClouds: EarthClouds | null = null;
  /** OpenStreetMap buildings where Google has no 3D (pilot regions; see ProceduralCity). */
  private city: ProceduralCity | null = null;
  public surface: SurfaceObserver;
  /** Jet mode: fly the SX-1 through the system (src/flight). */
  public jet: JetController = new JetController();
  private jetSaved: { rate: number; paused: boolean; fov: number; orbits: boolean; constellations: boolean } | null = null;
  private jetLastCam = new THREE.Vector3();
  private hangarStudio!: HangarStudio;
  private hangarSaved: {
    rate: number;
    paused: boolean;
    fov: number;
    orbits: boolean;
    constellations: boolean;
    bodyName: string;
    moonOrbits: boolean[];
  } | null = null;
  private hangarFromJet = false;
  private hangarReturnWorld: string | null = null;
  private hangarQWorld = new THREE.Quaternion();
  private hangarMat4 = new THREE.Matrix4();
  private hangarV1 = new THREE.Vector3();
  private hangarV2 = new THREE.Vector3();
  private hangarV3 = new THREE.Vector3();
  private hangarV4 = new THREE.Vector3();
  private hangarV5 = new THREE.Vector3();
  private labels: ScreenLabels;
  /** Rings and names for worlds too small to see at true scale. */
  private markers: BodyMarkers;
  /** From Settings: world labels and markers on/off. */
  private userMarkers = true;
  private markerBodies: MarkerBody[] = [];
  private tmpMarker = new THREE.Vector3();
  private perceivedVelocity = new THREE.Vector3();
  /**
   * The Sun as a point of light. From the outer system its true disk is under a pixel wide, but
   * it is still by far the brightest thing in the sky: a glint takes over as the disk shrinks.
   */
  private sunGlint = (() => {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0], 3));
    const mat = new THREE.ShaderMaterial({
      uniforms: { uSize: { value: 20 }, uAlpha: { value: 0 } },
      vertexShader: `
        uniform float uSize;
        void main() {
          gl_PointSize = uSize;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float uAlpha;
        void main() {
          vec2 c = gl_PointCoord - 0.5;
          float r = length(c);
          float core = exp(-r * r * 160.0) * 3.0;
          float halo = exp(-r * r * 18.0) * 0.5;
          float spikes = (exp(-abs(c.x) * 70.0) + exp(-abs(c.y) * 70.0)) * smoothstep(0.5, 0.0, r) * 0.35;
          vec3 col = vec3(1.0, 0.93, 0.8) * (core + halo + spikes);
          gl_FragColor = vec4(col * uAlpha, 1.0);
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
    });
    const pts = new THREE.Points(geo, mat);
    pts.name = 'sun_glint';
    pts.frustumCulled = false;
    pts.renderOrder = 5;
    return pts;
  })();
  private surfaceSaved: Array<[THREE.Object3D, boolean]> = [];

  // Selection
  public selectedBody: CelestialBodyDefinition;
  /** Camera distance of the opening view (14 AU: Mercury out to Saturn). */
  public static readonly OPENING_DISTANCE = 14 * UNITS_PER_AU;
  private readonly flyMode: boolean;
  /**
   * When true (behind FlyPreloader during `/fly/` boot), keeps 60 Hz pose, tile streaming, GPU
   * texture upload pumping, and paced background shader warmup active while avoiding full 60 FPS
   * hidden post-processing draws.
   */
  public preloaderStreamingOnly = false;
  private wasPreloaderStreamingOnly = false;
  private preloaderWarmupTicks = 0;
  private preloaderLastWarmTick = -10;
  private preloaderWorldWarmed = false;
  private preloaderSkyProbeWarmed = false;
  private preloaderSkyProbeClean = false;
  private preloaderJetTexturesUploaded = false;
  private preloaderTexUploadTicks = 0;
  private preloaderJetQueueBuilt = false;
  private preloaderJetCompileQueue: THREE.Object3D[] = [];
  private preloaderJetCompileDoneTick = -1;
  private preloaderJetShaderWarmed = false;
  private preloaderLensWarmupCount = 0;
  private photorealShaderWarmed = false;
  private flySpawnStartedAt = 0;
  private flyCrispSince = 0;
  private flyFallbackSettledSince = 0;
  private readonly earthCamLocalTmp = new THREE.Vector3();
  private readonly lastEarthCamLocal = new THREE.Vector3();
  private lastEarthCamValid = false;
  private lastEarthAltKm = Infinity;
  private wasJetInTransit = false;
  private earthSinkBlend = 0;
  private photoHasRenderedTiles = false;
  private deepSpaceHydrated = false;
  private deepSpaceUnlockTimer: number | null = null;
  /** True only when SurfaceObserver's deep-time landscape explicitly hides planetary ground. */
  private deepTimeHideGround = false;
  private spacecraftLayer!: SpacecraftLayerManager;
  private jetRendezvousToken = 0;
  private onTelemetryUpdate?: (telemetry: TelemetryData) => void;
  private lastTelemetryTime: number = 0;
  private static readonly TELEMETRY_INTERVAL_MS = 100;

  constructor(
    container: HTMLElement,
    onTelemetryUpdate?: (telemetry: TelemetryData) => void,
    options?: { mode?: 'site' | 'fly' },
  ) {
    this.container = container;
    this.onTelemetryUpdate = onTelemetryUpdate;
    const isFlyPath = typeof window !== 'undefined' && /\/fly\/?(?:index\.html)?$/i.test(window.location.pathname);
    this.flyMode = (options?.mode ?? (isFlyPath ? 'fly' : 'site')) === 'fly';
    this.preloaderStreamingOnly = this.flyMode;

    // Default target: Mercury (reference opens with cinematic horizon view of Mercury)
    this.selectedBody = CatalogueManager.getBody('Mercury') || CatalogueManager.getAllBodies()[0];

    // 1. Scene
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x020105);

    // 2. Renderer
    // Loading progress for the preloader (all TextureLoader requests use the default manager)
    THREE.DefaultLoadingManager.onProgress = (_url, loaded, total) => {
      this.textureFraction = total > 0 ? loaded / total : 0;
    };
    this.renderer = new THREE.WebGLRenderer({
      // Edge smoothing of the canvas itself: costly on weak GPUs (the picture is drawn through the
      // lens pipeline's own targets anyway)
      antialias: perf.tier === 'high',
      powerPreference: 'high-performance',
    });
    const initialWidth = Math.max(1, container.clientWidth || window.innerWidth);
    const initialHeight = Math.max(1, container.clientHeight || window.innerHeight);
    const initialDpr = perf.pixelRatio(2, initialWidth, initialHeight);
    this.lastViewportW = initialWidth;
    this.lastViewportH = initialHeight;
    this.lastPixelRatio = initialDpr;
    this.renderer.setSize(initialWidth, initialHeight);
    this.renderer.setPixelRatio(initialDpr);
    // A lost GPU context leaves the canvas black while the HUD runs on: say so in the console
    // (three.js restores the context and re-uploads everything when the browser allows it)
    this.renderer.domElement.addEventListener('webglcontextlost', () => {
      this.photorealShaderWarmed = false;
      this.resetPreloaderWarmup();
      console.warn('[Solaris] WebGL context lost: the GPU reset or ran out of memory');
    });
    this.renderer.domElement.addEventListener('webglcontextrestored', () => console.warn('[Solaris] WebGL context restored'));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = 1.10;
    // Only the jet's sunlight casts shadows (its own scene); on from the start so every shader
    // is compiled once, in the warm-up, with the same settings
    this.renderer.shadowMap.enabled = perf.settings.shadowMap > 0;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.gate = installCompileGate(this.renderer);

    this.renderer.domElement.style.position = 'absolute';
    this.renderer.domElement.style.top = '0';
    this.renderer.domElement.style.left = '0';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.renderer.domElement.style.display = 'block';
    container.appendChild(this.renderer.domElement);

    // 3. Camera Rig
    this.cameraRig = new CameraRig(container);
    this.lens = new LensPipeline(this.renderer, this.scene, this.cameraRig.camera);
    this.skyProbe = new SkyProbeIBL(this.renderer, 128);
    this.hangarStudio = new HangarStudio(this.renderer);

    // 4. Lighting, 16x Hardware Anisotropy & Deferred Deep-Space Asset Streaming
    this.setupLighting();
    const maxAniso = Math.min(16, Math.max(1, this.renderer.capabilities.getMaxAnisotropy()));
    this.maxAnisotropy = maxAniso;
    const texPipeline = TexturePipeline.getInstance();
    texPipeline.setMaxAnisotropy(maxAniso);
    texPipeline.setBudgetedUploads(true);
    // In `/fly/`, only Earth + Sun maps load during cold start; other planets & moons hydrate lazily in orbit.
    texPipeline.setDeferredNonEssential(this.flyMode);
    // Defer background asteroid/comet/spacecraft glTF downloads during startup so they never stall cold start.
    GltfModelBank.setBackgroundDeferred(true);
    GltfModelBank.init(this.renderer);
    this.scene.environment = createSpaceEnvironmentMap(this.renderer);

    // 5. Starfield background (41,394 real Hipparcos stars + IAU Constellations)
    this.starfield = new Starfield();
    this.scene.add(this.starfield.group);

    // 6. Real small bodies: asteroids, Trojans, Kuiper belt, comets and meteoroid streams
    // Deferred in `/fly/` until orbital altitude so `small-bodies.json` never competes with Earth boot.
    this.asteroidBelt = new SmallBodies({ deferLoad: this.flyMode });
    this.scene.add(this.asteroidBelt.mesh);

    // 7. Build Celestial Bodies & Keplerian Orbit Trails
    this.orbitLinesGroup.visible = true; // Every layer starts on; the user can switch them off
    this.scene.add(this.orbitLinesGroup);
    this.setupBodies();
    this.explorer = new PlanetaryExplorer(this.cameraRig, (name) => {
      const b = this.planetBundles.get(name);
      if (!b) return null;
      return {
        name,
        bodyGroup: b.bodyGroup,
        surfaceMesh: b.surfaceMesh,
        cloudMesh: b.cloudMesh,
        atmosphereMesh: b.atmosphereMesh,
        baseMap: (() => {
          const u = (b.surfaceMesh.material as THREE.ShaderMaterial).uniforms;
          return (u?.map?.value ?? u?.dayMap?.value ?? null) as THREE.Texture | null;
        })(),
        visualRadius: b.visualRadius,
        radiusKm: b.definition.physical.meanRadiusKm,
      };
    });
    this.explorer.setMaxAnisotropy(maxAniso);
    this.applyMaxAnisotropy(this.scene);
    // 8K maps only on capable GPUs (each is ~170 MB of video memory and a long upload)
    texPipeline.setMaxTextureSize(perf.settings.hiRes8k ? this.renderer.capabilities.maxTextureSize : 4096);
    // The adaptive resolution: redraw the targets at the new size when the governor steps
    // (deferred during active flight camera transitions to guarantee zero mid-transition RT reallocation stalls)
    this.unsubscribePerf = perf.onChange(() => {
      if (this.disposed || !this.container) return;
      if (this.jet.active && this.jetTransitionActive) {
        this.pendingPerfResize = true;
        return;
      }
      this.applyPerfResolution();
    });
    this.planetBundles.get('Sun')?.bodyGroup.add(this.sunGlint);
    // Real 3D Earth: Google's photorealistic tiles, where a key is configured (.env.local)
    // The key comes from .env.local only (gitignored): never write it into source
    const mapsKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY as string | undefined;
    const earthBundle = this.planetBundles.get('Earth');
    if (mapsKey && earthBundle) {
      this.photoreal = new PhotorealEarth(mapsKey, this.container);
      this.photoreal.attach(earthBundle.surfaceMesh, 1 - (earthBundle.definition.physical.flattening ?? 0));
      const u = (earthBundle.surfaceMesh.material as THREE.ShaderMaterial).uniforms;
      this.photoreal.setGlobeMaps((u?.dayMap?.value as THREE.Texture) ?? null, (u?.nightMap?.value as THREE.Texture) ?? null);
    }
    this.markers = new BodyMarkers(container, (name) => this.selectBody(name));
    for (const b of this.planetBundles.values()) {
      this.markerBodies.push({ definition: b.definition, object: b.bodyGroup, radius: b.visualRadius });
    }
    if (!this.flyMode) {
      this.ensureCometsSpawned();
    }
    this.spacecraftLayer = new SpacecraftLayerManager({
      scene: this.scene,
      renderer: this.renderer,
      container,
      onPickSpacecraft: (name) => this.selectBody(name),
    });
    // The spacecraft's own layer: seen by the main camera (and clicks), not by the jet's
    // reflection cube, displays or mirrors (see SPACECRAFT_LAYER)
    this.cameraRig.camera.layers.enable(SPACECRAFT_LAYER);
    this.raycaster.layers.enable(SPACECRAFT_LAYER);
    this.labels = new ScreenLabels(container, (id) => {
      if (id.startsWith('sky:')) this.surface.lookAt(id.slice(4));
      else this.flyToLandmark(id);
    });
    this.scene.add(this.jetDeep.group);
    this.surface = new SurfaceObserver({
      camera: this.cameraRig.camera,
      dom: container,
      scene: this.scene,
      getBody: (name) => {
        const b = this.planetBundles.get(name);
        if (!b) return null;
        return {
          name,
          bodyGroup: b.bodyGroup,
          surfaceMesh: b.surfaceMesh,
          visualRadius: b.visualRadius,
          radiusKm: b.definition.physical.meanRadiusKm,
        };
      },
      getSources: () => this.skySources(),
      getPositionKm: (name) => {
        if (name === 'Sun') return [0, 0, 0];
        const st = this.latestPhysicalStates.get(name);
        return st ? (st.positionKm as [number, number, number]) : null;
      },
      getDays: () => this.clock.getJulianDateTDB() - SimulationClock.J2000_JD,
      setDays: (d) => {
        // TDB → UTC (TT − UTC = 69.184 s) → Unix ms
        const jdUtc = d + SimulationClock.J2000_JD - 69.184 / 86400;
        this.clock.setUtcMs((jdUtc - 2440587.5) * 86400000);
        this.propagateAll(d);
      },
      setSceneMode: (on, body, skyRadius) => this.setSurfaceSceneMode(on, body, skyRadius),
      setGround: (light, haze) => {
        this.explorer.groundLight = light;
        this.explorer.groundHaze = haze;
      },
      setLandscape: (on) => {
        this.deepTimeHideGround = on;
        this.explorer.hideGround = on;
      },
      setSkyLook: (look) => {
        this.deepLook = look;
        this.starfield.milkyWay.group.visible = look ? look.milkyWay : true;
      },
    });
    this.orbitLinesEpochDays = this.clock.getJulianDateTDB() - SimulationClock.J2000_JD;
    this.rebuildOrbitLines();

    // Initial propagation at the clock's current time so the opening camera vantage is computed
    // against where the bodies actually are (not where they were at J2000)
    this.propagateAll(this.clock.getJulianDateTDB() - SimulationClock.J2000_JD);
    this.scene.updateMatrixWorld(true);
    // The opening shot: the inner Solar System out to Saturn, nothing selected (you choose)
    this.selectedBody = CatalogueManager.getBody('Sun') || this.selectedBody;
    this.cameraRig.resetToOverview(120, SolarSystemScene.OPENING_DISTANCE);
    this.cameraRig.focusedPhysicalRadiusKm = this.selectedBody.physical.meanRadiusKm;

    // 8. Interaction
    this.setupInteraction();

    // Settings that live in the scene (labels, nebulae, idle motion)
    const apply = (st: Settings) => {
      this.userMarkers = st.markers;
      this.starfield.nebulae.setUserGain(st.nebulae);
      this.cameraRig.enableIdleDrift = st.idleMotion;
      this.surface.idleEnabled = st.idleMotion;
      HorizonView.idleEnabled = st.idleMotion;
    };
    apply(settings.get());
    this.unsubscribeSettings = settings.subscribe(apply);

    // 9. Start loop
    this.animate();
    // Development handle for inspecting the scene from the console
    if (import.meta.env.DEV) (window as unknown as { __solaris?: SolarSystemScene }).__solaris = this;
  }

  private setupLighting(): void {
    // Primary solar omnidirectional point light at the Sun (zero decay for crisp interplanetary sunlight)
    const sunLight = new THREE.PointLight(0xfffaed, 2.4, 0, 0);
    sunLight.position.set(0, 0, 0);
    sunLight.castShadow = false;
    this.scene.add(sunLight);

    // Subtle cosmic ambient light for night-side planetary visibility
    const ambientLight = new THREE.AmbientLight(0x222638, 0.25);
    this.scene.add(ambientLight);
  }

  private setupBodies(): void {
    const bodies = CatalogueManager.getSceneBodies();
    for (const def of bodies) {
      const bundle = PlanetFactory.createPlanet(def);
      this.scene.add(bundle.bodyGroup);
      this.planetBundles.set(def.name, bundle);
    }
  }

  public rebuildOrbitLines(): void {
    // Clear existing orbit lines
    while (this.orbitLinesGroup.children.length > 0) {
      const child = this.orbitLinesGroup.children[0];
      this.orbitLinesGroup.remove(child);
      if (child instanceof THREE.Line) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    this.moonOrbitLines.clear();

    const bodies = CatalogueManager.getSceneBodies();

    // 1. Heliocentric orbit lines (Planets, Dwarf Planets, Asteroids)
    for (const def of bodies) {
      if (def.category !== 'moon' && def.orderFromSun > 0) {
        const line = OrbitalTrails.createOrbitLine(def, this.transform, this.orbitLinesEpochDays);
        if (line) {
          this.orbitLinesGroup.add(line);
        }
      }
    }

    // 2. Parent-relative moon orbit lines
    for (const def of bodies) {
      if (def.category === 'moon' && def.parentId) {
        const parentDef = CatalogueManager.getParent(def);
        if (parentDef) {
          const line = OrbitalTrails.createMoonOrbitLine(def, this.transform, this.orbitLinesEpochDays, def.minor ? 160 : 256, def.minor ? 0.12 : 0.22);
          if (line) {
            this.orbitLinesGroup.add(line);
            this.moonOrbitLines.set(def.name, line);
          }
        }
      }
    }
  }

  // --- Surface view ("stand here and look up") ---

  private skySourceCache = new Map<string, SkyBodySource>();

  /** Sun, planets and moons with their true heliocentric positions for the surface sky. */
  private skySources(): SkyBodySource[] {
    const out: SkyBodySource[] = [];
    for (const def of CatalogueManager.getAllBodies()) {
      const isSun = def.orderFromSun === 0 || def.category === 'star';
      const st = this.latestPhysicalStates.get(def.name);
      if (!isSun && !st) continue;
      const bundle = this.planetBundles.get(def.name);
      let src = this.skySourceCache.get(def.name);
      if (!src) {
        const u = bundle ? (bundle.surfaceMesh.material as THREE.ShaderMaterial).uniforms : undefined;
        const ringU = bundle?.ringMesh ? (bundle.ringMesh.material as THREE.ShaderMaterial).uniforms : undefined;
        src = {
          name: def.name,
          radiusKm: def.physical.meanRadiusKm,
          positionKm: [0, 0, 0],
          map: (u?.map?.value ?? u?.dayMap?.value ?? null) as THREE.Texture | null,
          ringMap: (ringU?.ringMap?.value ?? null) as THREE.Texture | null,
          orientation: new THREE.Quaternion(),
          colorHex: def.physical.colorHex,
        };
        this.skySourceCache.set(def.name, src);
      }
      src.positionKm = isSun ? [0, 0, 0] : (st!.positionKm as [number, number, number]);
      if (bundle && src.orientation) bundle.surfaceMesh.getWorldQuaternion(src.orientation);
      out.push(src);
    }
    return out;
  }

  /** Hide everything that is not part of a surface sky (other globes are drawn by SkyBodies). */
  private setSurfaceSceneMode(on: boolean, body: string, skyRadius: number): void {
    if (on) {
      this.restoreFlightHiddenBodies();
      this.surfaceSaved = [];
      const hide = (o: THREE.Object3D | undefined) => {
        if (!o) return;
        this.surfaceSaved.push([o, o.visible]);
        o.visible = false;
      };
      for (const [name, b] of this.planetBundles) {
        if (name === body) {
          hide(b.atmosphereMesh);
          hide(b.cloudMesh);
        } else {
          hide(b.bodyGroup);
        }
      }
      hide(this.orbitLinesGroup);
      for (const l of this.moonOrbitLines.values()) hide(l);
      hide(this.asteroidBelt.mesh);
      // Stars twinkle only where there is air above you
      this.starfield.catalogueStars?.setScintillation(['Earth', 'Mars', 'Venus', 'Titan'].includes(body ?? '') ? 0.5 : 0.06);
      this.starfield.setGroundMode(true, skyRadius);
    } else {
      for (const [o, v] of this.surfaceSaved) o.visible = v;
      this.surfaceSaved = [];
      this.starfield.catalogueStars?.setScintillation(0.06);
      this.starfield.setGroundMode(false);
    }
  }

  /** Stand on the focused body (at the landmark if one is active, else below the camera). */
  public enterSurface(
    lat?: number,
    lon?: number,
    place?: string,
    altKm?: number,
    headingDeg?: number,
    pitchDeg?: number,
    preserveRealTime = false
  ): boolean {
    const st = this.explorer.getStatus();
    const sel = this.selectedBody?.name;
    const body = (sel && sel !== 'Sun' && sel !== 'Sagittarius A*' ? sel : null) ?? st.body;
    if (!body) return false;
    const curLm = this.explorer.getLandmark();
    const lm = (curLm && curLm.body === body ? curLm : null) ?? (st.landmark && st.landmark.body === body ? st.landmark : null);
    const la = lat ?? lm?.vantageLat ?? lm?.lat ?? st.subCamera?.lat;
    const lo = lon ?? lm?.vantageLon ?? lm?.lon ?? st.subCamera?.lon;
    if (la === undefined || lo === undefined) return false;
    if (body === 'Earth' && !this.pendingPostcard && !this.pendingDeepTime && !preserveRealTime && !this.flyMode) {
      const d0 = this.clock.getJulianDateTDB() - SimulationClock.J2000_JD;
      const sunAlt = sunElevationAt('Earth', la, lo, d0);
      if (sunAlt !== null && sunAlt < 22) {
        const dNoon = findTimeOfDay('Earth', la, lo, d0, 'noon');
        if (dNoon !== null) {
          const dDay = dNoon - 0.06;
          // Shift by integer solar days so Earth landmark hops stay on the current UTC calendar date
          // instead of creeping days forward on successive dark-side landings.
          const currentUtcMs = this.clock.getUtcMs();
          const startOfUtcDayMs = Math.floor(currentUtcMs / 86400000) * 86400000;
          const rawTargetMs = (dDay + SimulationClock.J2000_JD - 69.184 / 86400 - 2440587.5) * 86400000;
          const timeOfDayMs = ((rawTargetMs % 86400000) + 86400000) % 86400000;
          this.clock.setUtcMs(startOfUtcDayMs + timeOfDayMs);
          this.propagateAll(this.clock.getJulianDateTDB() - SimulationClock.J2000_JD);
        }
      }
    } else if (body !== 'Earth' && lm && !this.pendingPostcard && !this.pendingDeepTime && Math.abs(la - (lm.vantageLat ?? lm.lat)) < 0.01 && Math.abs(lo - (lm.vantageLon ?? lm.lon)) < 0.01) {
      // Landing at a landmark on another world: in the dark there is nothing to see of the ground,
      // so the clock moves on to that place's next morning, the Sun ~25° up (long shadows show the
      // relief). The sky is still the real one for that moment
      const d0 = this.clock.getJulianDateTDB() - SimulationClock.J2000_JD;
      const sunAlt = sunElevationAt(body, la, lo, d0);
      if (sunAlt !== null && sunAlt < 12) {
        const dDay = findMorningSun(body, la, lo, d0, lm.sunAltitudeDeg ?? 25);
        if (dDay !== null) {
          const jdUtc = dDay + SimulationClock.J2000_JD - 69.184 / 86400;
          this.clock.setUtcMs((jdUtc - 2440587.5) * 86400000);
          this.propagateAll(dDay);
        }
      }
    }
    this.cameraRig.suspended = true;
    this.lens.setEffectScale(0.3);
    // A daylit sky is near white in HDR terms; only the Sun itself should bloom
    this.lens.setBloomThreshold(2.5);
    const prevEarthLateralKm = body === 'Earth' ? this.earthLateralDistanceKm(la, lo) : Infinity;
    const ok = this.surface.enter(
      body,
      la,
      lo,
      place ?? lm?.name ?? null,
      altKm ?? lm?.vantageAltKm,
      headingDeg ?? lm?.viewHeadingDeg,
      pitchDeg ?? lm?.viewPitchDeg
    );
    if (ok && body === 'Earth' && !this.proceduralEverestMode) {
      this.prewarmPhotoreal();
      if (prevEarthLateralKm > 80) {
        this.triggerPhotorealTeleportBurst(1200, true);
      }
    }
    return ok;
  }

  /**
   * Stand on any solid body. With `facing`, the standing point is chosen so that body hangs about
   * 40° above the horizon, on the side the Sun lights (e.g. Saturn from Enceladus, Earth from the
   * Moon); it is computed from the real positions and the body's IAU orientation at this moment.
   */
  public enterSkyView(body: string, facing?: string): boolean {
    this.endNebulaVisit();
    const b = this.planetBundles.get(body);
    if (!b || body === 'Sun') return false;
    if (this.surface.isActive()) this.exitSurface(false);
    const spot = this.standingPointFacing(body, facing) ?? { lat: 0, lon: 0 };
    this.selectedBody = b.definition;
    this.explorer.clearLandmark();
    this.cameraRig.surfaceMinAltitude = null;
    this.cameraRig.focusCinematic(b.bodyGroup, b.visualRadius, body, 150, undefined, b.definition.physical.meanRadiusKm);
    this.pendingSkyView = { body, lat: spot.lat, lon: spot.lon, place: facing ? `${facing} in the sky` : body };
    return true;
  }

  /**
   * Fly out to a nebula: the 3D version standing where its picture hangs on the sky. Returns false
   * until its picture has loaded.
   */
  /** The 3D stage of a nebula, built the first time it is wanted (null until its picture loads). */
  private nebulaStage(name: string): NebulaStage | null {
    let stage = this.nebulaStages.get(name);
    if (stage) return stage;
    const pic = this.starfield.nebulae.picture(name);
    if (!pic) return null;
    stage = new NebulaStage(name, pic.tex, pic.aspect, SolarSystemScene.NEBULA_DISTANCE);
    this.scene.add(stage.group);
    this.nebulaStages.set(name, stage);
    return stage;
  }

  public visitNebula(name: string): boolean {
    const pic = this.starfield.nebulae.picture(name);
    if (!pic) return false;
    if (this.hangarStudio.isActive()) this.exitHangar(false);
    if (this.surface.isActive()) this.exitSurface(false);
    this.exitHorizonView(false);
    if (this.showcase.active) this.stopShowcase();
    let stage = this.nebulaStages.get(name);
    if (!stage) {
      stage = new NebulaStage(name, pic.tex, pic.aspect, SolarSystemScene.NEBULA_DISTANCE);
      this.scene.add(stage.group);
      this.nebulaStages.set(name, stage);
    }
    if (this.visiting && this.visiting !== stage) this.visiting.setVisible(false);
    this.visiting = stage;
    stage.setVisible(true);
    emitVela('nebula', name);
    this.starfield.nebulae.hide(name);
    this.explorer.clearLandmark();
    this.cameraRig.focusCinematic(stage.group, stage.radius * (stage.spec.frame ?? 1), `nebula:${stage.spec.name}`, 3600);
    return true;
  }

  private endNebulaVisit(): void {
    if (!this.visiting) return;
    this.visiting.setVisible(false);
    this.visiting = null;
    emitVela('nebula', null);
    this.starfield.nebulae.hide(null);
  }

  /** Stand under the sky of a future era (src/explorer/DeepTime): fly to its world, then show it. */
  public enterDeepTime(id: string): boolean {
    const d = DEEP_TIME_SCENES.find((x) => x.id === id);
    if (!d) return false;
    if (this.hangarStudio.isActive()) this.exitHangar(false);
    // The last scene is the black hole: stand on the shore of the world beside it
    if (d.body === 'Sagittarius A*') {
      if (this.surface.isActive()) this.exitSurface(false);
      if (this.showcase.active) this.stopShowcase();
      if (this.horizon?.active) return true;
      if (this.selectedBody.name !== 'Sagittarius A*') this.jumpToScale('sgr_a');
      this.pendingHorizonPostcard = true;
      return true;
    }
    const b = this.planetBundles.get(d.body);
    if (!b) return false;
    this.endNebulaVisit();
    if (this.horizon?.active) this.exitHorizonView(false);
    if (this.showcase.active) this.stopShowcase();
    // Already standing on that world: change the sky in place
    if (this.surface.isActive() && this.surface.getLocation()?.body === d.body && !d.facing && d.lat !== undefined) {
      this.exitSurface(false);
    } else if (this.surface.isActive()) {
      this.exitSurface(false);
    }
    const spot = d.facing ? this.standingPointFacing(d.body, d.facing) ?? { lat: 0, lon: 0 } : { lat: d.lat ?? 0, lon: d.lon ?? 0 };
    this.selectedBody = b.definition;
    this.explorer.clearLandmark();
    this.cameraRig.surfaceMinAltitude = null;
    this.cameraRig.focusCinematic(b.bodyGroup, b.visualRadius, d.body, 150, undefined, b.definition.physical.meanRadiusKm);
    this.pendingSkyView = { body: d.body, lat: spot.lat, lon: spot.lon, place: d.place };
    this.pendingDeepTime = d;
    return true;
  }

  /** Flying under another era's sky: its phenomena around the jet, the star field and Sun to match. */
  private updateJetEra(dt: number): void {
    const id = this.jet.active ? this.jet.era : null;
    if (id !== this.jetDeepId) {
      this.jetDeepId = id;
      // An era is a view from the ground of one world (the look-up view), not a sky over open
      // space: in flight it is a destination; landing there shows it (see onLookUp)
      this.jetDeep.setScene(null);
      const look = this.jetDeep.look();
      this.deepLook = look;
      this.starfield.milkyWay.group.visible = look ? look.milkyWay : true;
      const sun = this.planetBundles.get('Sun');
      if (sun) sun.bodyGroup.visible = !(look?.hideSun);
      const saturn = this.planetBundles.get('Saturn');
      if (saturn?.ringMesh) saturn.ringMesh.visible = !(look?.hideRings);
      this.jet.setCometStorm(false);
    }
    if (!id) return;
    const cam = this.cameraRig.camera;
    const f = this.jetFrame;
    const sunDir = cam.position.clone().negate().normalize();
    // Far beyond the world you fly at, well inside the camera's far plane: planets in front cover it
    this.jetDeep.update(dt, cam, f, sunDir, 1.1e6);
  }

  /** Back to today's sky where you stand. */
  public exitDeepTime(): void {
    if (!this.surface.deepTimeScene()) return;
    this.surface.setDeepTime(null);
    this.surface.setAtmosphere(true);
    this.clock.setUtcMs(Date.now());
  }

  /** Go into a postcard: the same world, place, moment and framing as its picture. */
  public openPostcard(c: Postcard): boolean {
    if (this.hangarStudio.isActive()) this.exitHangar(false);
    this.endNebulaVisit();
    // The black hole: fly out and stand on the shore of the world beside it
    if (c.body === 'Sagittarius A*') {
      if (this.surface.isActive()) this.exitSurface(false);
      if (this.showcase.active) this.stopShowcase();
      if (this.horizon?.active) return true;
      if (this.selectedBody.name !== 'Sagittarius A*') this.jumpToScale('sgr_a');
      this.pendingHorizonPostcard = true;
      return true;
    }
    const b = this.planetBundles.get(c.body);
    if (!b) return false;
    if (this.horizon?.active) this.exitHorizonView(false);
    if (this.surface.isActive()) this.exitSurface(false);
    if (this.showcase.active) this.stopShowcase();
    this.clock.setUtcMs(Date.parse(c.utc));
    this.selectedBody = b.definition;
    this.explorer.clearLandmark();
    this.cameraRig.surfaceMinAltitude = null;
    this.cameraRig.focusCinematic(b.bodyGroup, b.visualRadius, c.body, 150, undefined, b.definition.physical.meanRadiusKm);
    this.pendingSkyView = { body: c.body, lat: c.lat, lon: c.lon, place: c.place };
    this.pendingPostcard = c;
    if (c.body === 'Earth') {
      this.prewarmPhotoreal();
      if (this.earthLateralDistanceKm(c.lat, c.lon) > 80) {
        this.triggerPhotorealTeleportBurst(1200, true);
      }
    }
    emitVela('postcard', c.id);
    return true;
  }

  public selectedBodyName(): string {
    return this.selectedBody.name;
  }

  /** Where you are, as a postcard you could return to (standing on a world, or at the black hole). */
  public currentPostcardView(): Postcard | null {
    const utc = new Date(this.clock.getUtcMs()).toISOString();
    if (this.horizon?.active) {
      return { id: 'mine', title: 'Sagittarius A*', place: 'Beside the black hole', caption: '', body: 'Sagittarius A*', lat: 0, lon: 0, utc, heading: 0, pitch: 0, fov: 52, magnification: 1 };
    }
    const s = this.surface.getStatus();
    if (!s) return null;
    return {
      id: 'mine', title: s.place ?? s.body, place: s.body, caption: '', body: s.body, lat: s.lat, lon: s.lon, utc,
      heading: s.headingDeg, pitch: s.pitchDeg, fov: s.fovDeg, magnification: s.magnification, atmosphere: s.atmosphereOn,
    };
  }

  /** The frame as it is on screen now (no interface), as a JPEG. */
  public captureShot(quality = 0.92): Promise<Blob | null> {
    this.renderFrame(performance.now() * 0.001);
    return new Promise((resolve) => this.renderer.domElement.toBlob((b) => resolve(b), 'image/jpeg', quality));
  }

  /** Body-fixed point from which `facing` stands ~40° above the horizon, towards the Sun's side. */
  private standingPointFacing(body: string, facing?: string): { lat: number; lon: number } | null {
    const b = this.planetBundles.get(body);
    const me = this.latestPhysicalStates.get(body);
    if (!b || !me) return null;
    const toLocal = b.surfaceMesh.getWorldQuaternion(new THREE.Quaternion()).invert();
    const dirTo = (km: number[]): THREE.Vector3 => {
      const rel: [number, number, number] = [km[0] - me.positionKm[0], km[1] - me.positionKm[1], km[2] - me.positionKm[2]];
      const t = CoordinateFrames.eclipticToThree(rel);
      return new THREE.Vector3(t[0], t[1], t[2]).normalize().applyQuaternion(toLocal);
    };
    const sun = dirTo([0, 0, 0]);
    const target = facing ? this.latestPhysicalStates.get(facing) : null;
    // Without a target, stand where the Sun is ~40° up (morning light, long shadows, sky colour)
    const t = target ? dirTo(target.positionKm as number[]) : sun.clone();
    let u = target
      ? sun.clone().sub(t.clone().multiplyScalar(sun.dot(t)))
      : new THREE.Vector3(0, 1, 0).cross(t).negate();
    if (u.lengthSq() < 1e-6) u = new THREE.Vector3(0, 1, 0).cross(t);
    u.normalize();
    const away = THREE.MathUtils.degToRad(50); // target at ~40° altitude
    const p = t.multiplyScalar(Math.cos(away)).add(u.multiplyScalar(Math.sin(away)));
    const ll = localToLatLon(p.x, p.y, p.z);
    return { lat: ll.lat, lon: ll.lon };
  }

  /** Leave the surface and rise back above it. */
  public exitSurface(fly: boolean = true): void {
    if (!this.surface.isActive()) return;
    if (this.landedFrom) {
      this.landedFrom = null;
      this.onJetLanding?.(null);
    }
    const loc = this.surface.getLocation();
    this.surface.exit();
    this.lens.setBloomThreshold(null);
    this.cameraRig.suspended = false;
    this.cameraRig.syncFromCamera();
    if (fly && loc) {
      const b = this.planetBundles.get(loc.body);
      if (b) {
        const dir = this.explorer.surfaceDirection(
          { name: loc.body, bodyGroup: b.bodyGroup, surfaceMesh: b.surfaceMesh, visualRadius: b.visualRadius, radiusKm: b.definition.physical.meanRadiusKm },
          loc.lat,
          loc.lon
        );
        this.cameraRig.focusSurfacePoint(b.bodyGroup, b.visualRadius, dir, b.visualRadius * 0.12, 1800);
      }
    }
  }

  public setSurfaceMagnification(m: number): void {
    this.surface.setMagnification(m);
  }

  public setSurfaceAtmosphere(on: boolean): void {
    this.surface.setAtmosphere(on);
  }

  public setSurfaceTimeOfDay(what: TimeOfDay): boolean {
    return this.surface.setTimeOfDay(what);
  }

  public surfaceLookAt(name: string): void {
    this.surface.lookAt(name);
  }

  public resetSurfaceZoom(): void {
    this.surface.resetZoom();
  }

  /** Fly to a curated landmark (selects its body). */
  public flyToLandmark(id: string): Landmark | null {
    const isProcEverest = id === EVEREST_PROCEDURAL_ID;
    this.setProceduralEverestMode(isProcEverest);
    if (this.surface.isActive()) this.exitSurface(false);
    const lm = this.explorer.flyToLandmark(id);
    if (lm) {
      const def = this.planetBundles.get(lm.body)?.definition;
      if (def) this.selectedBody = def;
      if (lm.body === 'Earth' && !isProcEverest) {
        this.prewarmPhotoreal();
        const lateralKm = this.earthLateralDistanceKm(lm.vantageLat ?? lm.lat, lm.vantageLon ?? lm.lon);
        // Preserve already-loaded city octree/tiles during same-city vertical orbital descents (<= 80 km)
        if (lateralKm > 80) {
          this.triggerPhotorealTeleportBurst(1200, true);
        }
      }
    }
    return lm;
  }

  /** Activate/deactivate the standalone Zero-API 1:1 Procedural Mount Everest landmark without touching `earth-everest`. */
  public setProceduralEverestMode(on: boolean): void {
    this.proceduralEverestMode = on;
    earthElevation.suppressedBox = on
      ? { south: 27.3, west: 86.2, north: 28.7, east: 87.7 }
      : null;
    if (on) {
      this.everestProcedural ??= new EverestProceduralRegion();
      this.everestProcedural.active = true;
      const earth = this.planetBundles.get('Earth');
      if (earth) this.everestProcedural.attach(earth.surfaceMesh);
      void this.everestProcedural.ensureLoaded();
      if (this.photoreal) this.photoreal.tiles.group.visible = false;
    } else if (this.everestProcedural) {
      this.everestProcedural.active = false;
      this.everestProcedural.group.visible = false;
    }
  }

  public setExplorerDaylight(on: boolean): void {
    this.explorer.setDaylight(on);
  }

  public getExplorerStatus(): ExplorerStatus {
    return this.explorer.getStatus();
  }

  public setLensProfile(name: LensProfileName): void {
    this.lens.setProfile(name);
    this.rememberLens();
  }

  private rememberLens(): void {
    try {
      localStorage.setItem(LensPipeline.STORAGE_KEY, this.lens.profile.name);
    } catch {
      /* storage blocked */
    }
  }

  public setBloomGain(gain: number): void {
    this.lens.setBloomGain(gain);
  }

  public cycleLensProfile(): LensProfileName {
    const name = this.lens.cycleProfile();
    this.rememberLens();
    return name;
  }

  public resetLook(): void {
    this.cameraRig.resetLook();
  }

  public toggleConstellations(): boolean {
    return this.starfield.toggleConstellations();
  }

  public toggleAsteroidBelt(): boolean {
    const next = !this.asteroidBelt.isVisible();
    this.asteroidBelt.setVisible(next);
    return next;
  }

  public toggleOrbits(): boolean {
    if (this.surface.isActive() || this.jet.active) return false;
    this.orbitLinesGroup.visible = !this.orbitLinesGroup.visible;
    return this.orbitLinesGroup.visible;
  }

  private pointerDownPos = { x: 0, y: 0 };
  private onPointerDown = (e: MouseEvent): void => {
    this.pointerDownPos = { x: e.clientX, y: e.clientY };
  };

  private onCanvasMouseMove = (e: MouseEvent): void => {
    if (e.target !== this.renderer.domElement) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const my = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    // Check if hovering near Galactic Center / Sagittarius A*
    if (this.starfield?.externalGalaxy?.sagittariusAStar) {
      const gcWorldPos = this.starfield.externalGalaxy.getGalacticCenterWorldPosition();
      const screenPos = gcWorldPos.clone().project(this.cameraRig.camera);

      // Visible in front of camera
      if (screenPos.z >= -1.0 && screenPos.z <= 1.0) {
        const aspect = rect.width / Math.max(1, rect.height);
        const dx = (mx - screenPos.x) * aspect;
        const dy = (my - screenPos.y);
        const distNdc = Math.hypot(dx, dy);

        const camDistToGc = this.cameraRig.camera.position.distanceTo(gcWorldPos);
        const hoverThreshold = camDistToGc > 12000.0 * COSMIC_SCALE ? 0.18 : 0.25;

        if (distNdc < hoverThreshold) {
          this.renderer.domElement.style.cursor = 'pointer';
          return;
        }
      }
    }

    if (this.renderer.domElement.style.cursor === 'pointer') {
      this.renderer.domElement.style.cursor = '';
    }
  };

  private onCanvasClick = (e: MouseEvent): void => {
    // Only handle clicks directly on the WebGL canvas
    if (e.target !== this.renderer.domElement) return;
    if (this.surface.isActive() || this.horizon?.active || this.showcase.active || this.jet.active || this.hangarStudio.isActive()) return;

    // Ignore drags
    const dist = Math.hypot(e.clientX - this.pointerDownPos.x, e.clientY - this.pointerDownPos.y);
    if (dist > 6) return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

    // Undo the lens warp so picking hits what is drawn under the cursor
    const aspect = rect.width / Math.max(1, rect.height);
    if (this.lens.isMasked(this.mouse.x, this.mouse.y, aspect)) return;
    const [sx, sy] = this.lens.outputToSceneNdc(this.mouse.x, this.mouse.y, aspect);
    this.mouse.set(sx, sy);

    // 1. Direct screen-space proximity click for Galactic Center / Sagittarius A*
    if (this.starfield?.externalGalaxy?.sagittariusAStar) {
      const gcWorldPos = this.starfield.externalGalaxy.getGalacticCenterWorldPosition();
      const screenPos = gcWorldPos.clone().project(this.cameraRig.camera);

      // If Galactic Center is within camera frustum in front of camera
      if (screenPos.z >= -1.0 && screenPos.z <= 1.0) {
        const aspect = rect.width / Math.max(1, rect.height);
        const dx = (this.mouse.x - screenPos.x) * aspect;
        const dy = (this.mouse.y - screenPos.y);
        const distNdc = Math.hypot(dx, dy);

        // At galactic or interstellar scales, clicking the central black hole or core navigates to it!
        const camDistToGc = this.cameraRig.camera.position.distanceTo(gcWorldPos);
        const clickThreshold = camDistToGc > 12000.0 * COSMIC_SCALE ? 0.18 : 0.25;

        if (distNdc < clickThreshold) {
          this.selectBody('Sagittarius A*', 2200);
          return;
        }
      }
    }

    this.raycaster.setFromCamera(this.mouse, this.cameraRig.camera);

    const interactiveMeshes: THREE.Object3D[] = [];
    this.planetBundles.forEach((bundle) => {
      interactiveMeshes.push(bundle.surfaceMesh);
    });
    const scMeshOwner = new Map<THREE.Object3D, string>();
    if (this.spacecraftLayer) {
      for (const sc of this.spacecraftLayer.getBundles()) {
        if (sc.lodTier <= 2 && sc.bodyGroup.visible) {
          sc.modelRoot.traverse((obj) => {
            if ((obj as THREE.Mesh).isMesh) {
              interactiveMeshes.push(obj);
              scMeshOwner.set(obj, sc.entry.name);
            }
          });
        }
      }
    }

    // Also include Sagittarius A* hit mesh and lensing volume
    if (this.starfield?.externalGalaxy?.sagittariusAStar) {
      if (this.starfield.externalGalaxy.sagittariusAStar.hitMesh) {
        interactiveMeshes.push(this.starfield.externalGalaxy.sagittariusAStar.hitMesh);
      }
      if (this.starfield.externalGalaxy.sagittariusAStar.boundingMesh) {
        interactiveMeshes.push(this.starfield.externalGalaxy.sagittariusAStar.boundingMesh);
      }
    }

    const intersects = this.raycaster.intersectObjects(interactiveMeshes, false);
    if (intersects.length > 0) {
      const hit = intersects[0].object;

      // Check if Sagittarius A* was intersected
      if (
        hit === this.starfield?.externalGalaxy?.sagittariusAStar?.hitMesh ||
        hit === this.starfield?.externalGalaxy?.sagittariusAStar?.boundingMesh ||
        hit.name.includes('sagittarius')
      ) {
        this.selectBody('Sagittarius A*', 2200);
        return;
      }

      const scPicked = scMeshOwner.get(hit);
      if (scPicked) {
        this.selectBody(scPicked);
        return;
      }

      for (const bundle of this.planetBundles.values()) {
        if (bundle.surfaceMesh === hit) {
          // Clicking the globe you are exploring must not yank the camera back to orbit
          if (bundle.definition.name === this.selectedBody.name && this.cameraRig.altitudeInRadii() < 4) break;
          this.selectBody(bundle.definition.name);
          break;
        }
      }
    }
  };

  private setupInteraction(): void {
    this.renderer.domElement.addEventListener('mousedown', this.onPointerDown);
    this.renderer.domElement.addEventListener('mousemove', this.onCanvasMouseMove);
    this.renderer.domElement.addEventListener('click', this.onCanvasClick);
    window.addEventListener('resize', this.onResize);
    window.visualViewport?.addEventListener('resize', this.onResize);
    window.addEventListener('orientationchange', this.onResize);
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.container);
    }
  }

  /** Heliocentric ecliptic position of a body by name, km. */
  public bodyPositionKm(name: string): [number, number, number] {
    if (name === 'Sagittarius A*') return SGR_A_ECLIPTIC_KM;
    const core = this.latestPhysicalStates.get(name)?.positionKm;
    if (core) return core;
    const sc = this.spacecraftLayer?.getBundle(name);
    if (sc?.lastEval) {
      const p = sc.bodyGroup.position;
      return CoordinateFrames.threeToEcliptic([p.x * KM_PER_UNIT, p.y * KM_PER_UNIT, p.z * KM_PER_UNIT]);
    }
    return [0, 0, 0];
  }

  private recordRoute(to: string): void {
    const from = this.selectedBody?.name ?? 'Sun';
    if (from === to && this.route) return;
    const fromKm = [...this.bodyPositionKm(from)] as [number, number, number];
    const toKm = [...this.bodyPositionKm(to)] as [number, number, number];
    this.route = {
      id: (this.route?.id ?? 0) + 1,
      from,
      to,
      fromKm,
      toKm,
      distanceKm: Math.hypot(toKm[0] - fromKm[0], toKm[1] - fromKm[1], toKm[2] - fromKm[2]),
    };
  }

  public selectBody(name: string, durationMs: number = 1800): void {
    if (name !== 'Earth') this.hydrateDeepSpace();
    if (this.hangarStudio.isActive()) this.exitHangar(false);
    if (this.showcase.active) this.stopShowcase();
    this.endNebulaVisit();
    if (this.surface?.isActive()) this.exitSurface(false);
    this.exitHorizonView(false);
    this.recordRoute(name === 'Sgr A*' || name === 'sagittarius_a_star' ? 'Sagittarius A*' : name);
    // The real distance sets the length of the journey: ~2.4 s to the Moon, ~5 s to Mars,
    // ~7 s to Neptune, 9 s to the galactic centre
    if (this.route && durationMs >= 1000) {
      durationMs = Math.max(durationMs, Math.min(9000, 2200 + 1400 * Math.log10(1 + this.route.distanceKm / 1e6)));
    }
    if (name === 'Sagittarius A*' || name === 'Sgr A*' || name === 'sagittarius_a_star') {
      const sgrDef = CatalogueManager.getSagittariusAStar();
      if (sgrDef) {
        this.selectedBody = sgrDef;
        const sgrGroup = this.starfield.externalGalaxy.sagittariusAStar.group;
        this.cameraRig.focusCinematic(sgrGroup, 180.0, sgrDef.name, durationMs);
        return;
      }
    }

    const bundle = this.planetBundles.get(name);
    if (!bundle) {
      const sc = this.spacecraftLayer?.getBundle(name);
      if (sc) {
        this.selectedBody = sc.definition;
        this.explorer.clearLandmark();
        this.cameraRig.surfaceMinAltitude = null;
        this.updateSpacecraftAndComets(0);
        this.cameraRig.focusCinematic(
          sc.bodyGroup,
          sc.visualRadius,
          sc.entry.name,
          durationMs,
          undefined,
          sc.definition.physical.meanRadiusKm
        );
        return;
      }
      const comet = this.comets.find((c) => c.spec.name.toLowerCase() === name.toLowerCase());
      const def = CatalogueManager.getSagittariusAStar();
      if (comet && def) {
        comet.group.visible = true;
        comet.update(0, this.cameraRig.camera);
        this.selectedBody = { ...def, id: `comet:${comet.spec.name}`, name: comet.spec.name, category: 'asteroid' };
        this.explorer.clearLandmark();
        this.cameraRig.surfaceMinAltitude = null;
        this.cameraRig.focusCinematic(comet.group, Math.max(0.08, comet.radius * 0.08), comet.spec.name, durationMs);
      }
      return;
    }

    this.selectedBody = bundle.definition;
    this.explorer.clearLandmark();
    // The previous body's zoom floor must not clamp the new approach; the explorer sets the new one
    this.cameraRig.surfaceMinAltitude = null;
    this.cameraRig.focusCinematic(
      bundle.bodyGroup,
      bundle.visualRadius,
      bundle.definition.name,
      durationMs,
      undefined,
      bundle.definition.physical.meanRadiusKm
    );
  }

  public resetView(): void {
    if (this.hangarStudio.isActive()) this.exitHangar(false);
    this.endNebulaVisit();
    if (this.surface?.isActive()) this.exitSurface(false);
    this.exitHorizonView(false);
    this.recordRoute('Sun');
    this.selectedBody = CatalogueManager.getBody('Sun') || CatalogueManager.getAllBodies()[0];
    this.explorer.clearLandmark();
    this.cameraRig.resetToOverview();
    this.cameraRig.focusedPhysicalRadiusKm = this.selectedBody.physical.meanRadiusKm;
  }

  private onResize = (): void => {
    if (this.disposed || !this.container) return;
    const w = Math.max(1, this.container.clientWidth || window.innerWidth);
    const h = Math.max(1, this.container.clientHeight || window.innerHeight);
    const dpr = perf.pixelRatio(2, w, h);
    if (w === this.lastViewportW && h === this.lastViewportH && dpr === this.lastPixelRatio) return;
    this.lastViewportW = w;
    this.lastViewportH = h;
    this.lastPixelRatio = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h);
    this.cameraRig.handleResize(w, h);
    this.lens.setSize(w, h);
    this.hangarStudio?.resize(w, h);
  };

  /** Orient a body group to a body-fixed frame and spin its surface layers by W. */
  private applyBodyFrame(bundle: PlanetMeshBundle, frame: BodyFrame, cloudDriftRad: number = 0): void {
    this.tmpMatrix.makeBasis(
      this.tmpX.set(frame.xAxis[0], frame.xAxis[1], frame.xAxis[2]),
      this.tmpY.set(frame.yAxis[0], frame.yAxis[1], frame.yAxis[2]),
      this.tmpZ.set(frame.zAxis[0], frame.zAxis[1], frame.zAxis[2])
    );
    bundle.bodyGroup.quaternion.setFromRotationMatrix(this.tmpMatrix);
    bundle.surfaceMesh.rotation.y = frame.spinRad;
    if (bundle.nightMesh) bundle.nightMesh.rotation.y = frame.spinRad;
    if (bundle.cloudMesh) bundle.cloudMesh.rotation.y = frame.spinRad + cloudDriftRad;
  }

  /**
   * Fallback orientation for bodies without a published pole: tilt the spin axis away from
   * ecliptic north by the catalogue obliquity and spin with the catalogue rotation period.
   */
  private applyFallbackSpin(bundle: PlanetMeshBundle, days: number): void {
    const def = bundle.definition;
    bundle.bodyGroup.rotation.set(0, 0, THREE.MathUtils.degToRad(def.physical.axialTiltDeg || 0));
    const periodHours = def.physical.rotationPeriodHours || def.orbit.orbitalPeriodDays * 24.0 || 24.0;
    bundle.surfaceMesh.rotation.y = ((days * 24.0) / periodHours) * Math.PI * 2;
  }

  public propagateAll(elapsedDaysSinceJ2000: number): void {
    const bodies = CatalogueManager.getSceneBodies();
    const parentPositionsRender: Map<string, [number, number, number]> = new Map();
    const d = elapsedDaysSinceJ2000;

    // Heliocentric bodies (Sun, Planets, Dwarf Planets, Asteroids)
    for (const body of bodies) {
      if (body.category === 'moon') continue; // Handled in second pass

      const bundle = this.planetBundles.get(body.name);
      if (!bundle) continue;

      if (body.orderFromSun === 0) {
        // Sun sits at center (0, 0, 0)
        bundle.bodyGroup.position.set(0, 0, 0);
        parentPositionsRender.set(body.id, [0, 0, 0]);
      } else {
        // Keplerian physical state propagation
        const state = KeplerSolver.propagate(body.orbit, d);
        this.latestPhysicalStates.set(body.name, state);

        // Transform physical position (km) to active render scale position
        const renderPos = this.transform.toRenderPosition(state.positionKm);
        bundle.bodyGroup.position.set(renderPos[0], renderPos[1], renderPos[2]);
        parentPositionsRender.set(body.id, renderPos);

      }

      // IAU pole + prime meridian orientation (falls back to obliquity + period)
      const frame = getBodyFrame(body.name, d);
      if (frame) {
        // Earth's clouds drift slowly relative to the surface (~1 revolution per 40 days)
        this.applyBodyFrame(bundle, frame, body.name === 'Earth' ? (d / 40.0) * Math.PI * 2 : 0);
      } else {
        this.applyFallbackSpin(bundle, d);
      }
    }

    // Natural satellites (Moons) relative to parent bodies
    for (const moon of bodies) {
      if (moon.category !== 'moon' || !moon.parentId) continue;

      const moonBundle = this.planetBundles.get(moon.name);
      if (!moonBundle) continue;

      const parentDef = CatalogueManager.getParent(moon);
      if (!parentDef) continue;

      const parentState = this.latestPhysicalStates.get(parentDef.name);
      const parentRenderPos = parentPositionsRender.get(parentDef.id) || [0, 0, 0];

      const parentGm = parentDef.physical.gmKm3S2 ??
        (parentDef.physical.massKg ? parentDef.physical.massKg * 6.6743e-20 : undefined);
      const moonGm = moon.physical.gmKm3S2 ??
        (moon.physical.massKg ? moon.physical.massKg * 6.6743e-20 : 0);
      const mu = (parentGm !== undefined) ? (parentGm + moonGm) : KeplerSolver.GM_SUN;

      const moonRelState = KeplerSolver.propagate(moon.orbit, d, mu);

      const parentPosKm = parentState?.positionKm || [0, 0, 0];
      const parentVelKmS = parentState?.velocityKmPerSec || [0, 0, 0];

      const moonHeliocentricPosKm: [number, number, number] = [
        parentPosKm[0] + moonRelState.positionKm[0],
        parentPosKm[1] + moonRelState.positionKm[1],
        parentPosKm[2] + moonRelState.positionKm[2],
      ];

      const moonHeliocentricVelKmS: [number, number, number] = [
        parentVelKmS[0] + moonRelState.velocityKmPerSec[0],
        parentVelKmS[1] + moonRelState.velocityKmPerSec[1],
        parentVelKmS[2] + moonRelState.velocityKmPerSec[2],
      ];

      this.latestPhysicalStates.set(moon.name, {
        positionKm: moonHeliocentricPosKm,
        velocityKmPerSec: moonHeliocentricVelKmS,
        distanceKm: Math.hypot(...moonHeliocentricPosKm),
        speedKmPerSec: Math.hypot(...moonHeliocentricVelKmS),
        trueAnomalyDeg: moonRelState.trueAnomalyDeg,
        eccentricAnomalyDeg: moonRelState.eccentricAnomalyDeg,
      });

      const renderPos = this.transform.toMoonRenderPosition(moonRelState.positionKm, parentRenderPos, parentDef.physical.meanRadiusKm);
      moonBundle.bodyGroup.position.set(renderPos[0], renderPos[1], renderPos[2]);

      const moonOrbitLine = this.moonOrbitLines.get(moon.name);
      if (moonOrbitLine) {
        moonOrbitLine.position.set(parentRenderPos[0], parentRenderPos[1], parentRenderPos[2]);
      }

      // Tidally locked satellites keep longitude 0 facing the parent; Hyperion tumbles chaotically.
      if (moon.name === 'Hyperion') {
        this.applyFallbackSpin(moonBundle, d);
      } else {
        this.applyBodyFrame(moonBundle, getSynchronousFrame(moonRelState.positionKm, moonRelState.velocityKmPerSec));
      }
    }

    // Instanced Asteroid Belt
    this.asteroidBelt.updatePositions(d);

    // Osculating orbits drift slowly (secular rates, precession): refresh the guide lines when the
    // simulated date has moved far enough for the change to be visible.
    if (Math.abs(d - this.orbitLinesEpochDays) > 365.0) {
      this.orbitLinesEpochDays = d;
      this.rebuildOrbitLines();
    }
  }

  private animate = (): void => {
    if (!this.isRunning) return;
    this.animationFrameId = requestAnimationFrame(this.animate);

    const now = performance.now();
    const deltaSec = Math.min(Math.max((now - this.lastFrameTime) * 0.001, 0.001), 0.1);
    if (!document.hidden) perf.frame(now - this.lastFrameTime);
    this.lastFrameTime = now;
    this.clock.update(now);

    // Ephemerides take TDB; the clock keeps UTC
    const elapsedDaysSinceJ2000 = this.clock.getJulianDateTDB() - SimulationClock.J2000_JD;

    this.propagateAll(elapsedDaysSinceJ2000);

    // Hurricanes and typhoons in season on Earth's cloud layer
    const earthClouds = this.planetBundles.get('Earth')?.cloudMesh;
    if (earthClouds) EarthMaterial.updateCyclones(earthClouds.material as THREE.ShaderMaterial, this.clock.getUtcMs(), now * 0.001);

    // Dynamic solar shader time propagation (photosphere convection, corona streamers, magnetic loops)
    const sunBundle = this.planetBundles.get('Sun');
    if (sunBundle) {
      const timeSec = now * 0.001;
      const sunMat = sunBundle.surfaceMesh.material as THREE.ShaderMaterial;
      if (sunMat.uniforms?.time) {
        sunMat.uniforms.time.value = timeSec;
      }
      if (sunBundle.glowMeshes) {
        for (const glow of sunBundle.glowMeshes) {
          const gMat = glow.material as THREE.ShaderMaterial;
          if (gMat.uniforms?.time) {
            gMat.uniforms.time.value = timeSec;
          }
        }
      }
      if (sunBundle.prominencesGroup) {
        for (const child of sunBundle.prominencesGroup.children) {
          if (child instanceof THREE.Mesh) {
            const pMat = child.material as THREE.ShaderMaterial;
            if (pMat.uniforms?.time) {
              pMat.uniforms.time.value = timeSec;
            }
          }
        }
      }
    }

    if (this.jet.active) {
      if (!this.jetAnisoApplied && this.jet.aircraftReady) {
        this.applyMaxAnisotropy(this.jet.overlayScene);
        this.jetAnisoApplied = true;
      }
      const w = this.container.clientWidth;
      const h = this.container.clientHeight;
      const jetLow = this.jet.telemetry.altKm < 120;
      const jetNearEarth = this.jet.telemetry.nearest === 'Earth';
      // Lazy-stream deep-space asteroids, comets, outer planets & orbital spacecraft only after
      // take-off once climbing to orbital altitude or leaving Earth.
      if (this.flyMode && !this.deepSpaceHydrated && !this.jet.hold && (!jetNearEarth || this.jet.telemetry.altKm >= 80)) {
        this.hydrateDeepSpace();
      }
      for (const c of this.comets) {
        const showComet = !jetLow || this.jet.target === c.spec.name;
        c.group.visible = showComet;
        if (showComet) c.update(deltaSec, this.cameraRig.camera);
      }
      // Update spacecraft transforms to current frame's jdTDB before jet.step() so station-keeping has zero frame lag
      this.updateSpacecraftAndComets(deltaSec, false, jetLow);
      this.jet.update(deltaSec, now * 0.001, this.cameraRig.camera, w, h, this.jetToScreen);
      this.syncFlightBodyVisibility();
      this.updateJetEra(deltaSec);
      const jt = this.jet.telemetry;
      const goproW = this.jet.landing ? 0 : (jt.goproWeight ?? (jt.lens === 'gopro' ? 1 : 0));
      const projW = this.jet.landing ? 0 : (jt.goproProjectionWeight ?? 0);
      const interiorW = this.jet.landing ? 0 : (jt.interiorWeight ?? ((jt.view === 'cockpit' || jt.view === 'gopro') ? 1 : 0));
      const helmetW = this.jet.landing ? 0 : (jt.helmetWeight ?? goproW);
      const k1 = this.jet.landing ? 0 : (jt.lensK1 ?? 0);
      const k2 = this.jet.landing ? 0 : (jt.lensK2 ?? 0);
      const flybyW = this.jet.landing ? 0 : (jt.flybyWeight ?? (jt.view === 'flyby' ? 1 : 0));
      const midInterior = 4 * interiorW * (1 - interiorW);
      const midGoPro = 4 * goproW * (1 - goproW);
      const midFlyby = 4 * flybyW * (1 - flybyW);
      const transitionMid = Math.min(1, Math.max(midInterior, midGoPro, midFlyby));
      this.jetTransitionActive = transitionMid > 0.02;
      if (!this.jetTransitionActive && this.pendingPerfResize) {
        this.pendingPerfResize = false;
        this.applyPerfResolution();
      }
      const cam = this.cameraRig.camera;
      if (jt.isCameraCut) this.lens.resetTemporalHistory();
      this.lens.setFlightLens(k1, k2, !this.jet.landing);
      // Suppress rotational motion blur on cuts, during fly-by close passes, and mid-transition
      const flybyShutterGate = Math.max(0, 1 - flybyW * 1.15);
      this.lens.setShutterScale(jt.isCameraCut ? 0 : flybyShutterGate * (1 - transitionMid));
      this.lens.setProjection(projW, cam.aspect, (jt.preWarpFovDeg ?? cam.fov) * 0.5);
      // Speed blur runs BEFORE OverlayPass (world only): suppress on cuts, fly-by, and rapid transitions
      const speedBlurGate = jt.isCameraCut ? 0 : Math.max(0, 1 - flybyW * 1.25) * (1 - 0.75 * transitionMid);
      this.lens.setSpeedBlur(jt.blur * speedBlurGate, jt.blurNdc.x, jt.blurNdc.y);
      // Clean optical grade in flight (zero-GC frozen constant): corners stay bright and crisp without
      // circular mask or portrait grain/vignette across cinematic, clean, and fisheye profiles
      this.lens.setLensOverride(
        this.lens.profile.name === 'clean' ? null : FLIGHT_LENS_OVERRIDE,
      );
      this.lens.setGoProOpticsBlend(goproW);
      // Keep flight supersample constant (1.0) across all 4 modes so mode switches NEVER reallocate
      // composer/bloom/SMAA/GTAO/cloud render targets mid-transition (eliminates 100–200 ms GPU stalls).
      this.lens.setActionCam(goproW, jt.vibration, now * 0.001);
      this.lens.setCanopySun(jt.canopySun.x, jt.canopySun.y, jt.canopySun.k, interiorW);
      // Helmet pass runs AFTER LensShader, so map the sun smudge into post-warp output NDC (zero GC)
      const [hSunX, hSunY] = this.lens.sceneToOutputNdc(
        jt.canopySun.x,
        jt.canopySun.y,
        w / Math.max(1, h),
        this.tmpNdcOut,
      );
      this.lens.setHelmet(helmetW, hSunX, hSunY, jt.canopySun.k, now * 0.001, this.jet.weather.cloudInside);
      // Exhaust thermal heat-haze refraction behind active jet nozzles (zero GC allocations)
      const nozCount = this.jet.fillNozzleOverlayPositions(this.heatHazeNozzles, this.heatHazeBackDir);
      if (nozCount > 0) {
        this.heatHazeOpts.throttle = jt.throttle;
        this.heatHazeOpts.abStage = jt.abStage ?? 0;
        this.heatHazeOpts.airDensity = jt.airDensity;
        this.heatHazeOpts.speedMps = jt.speedMps;
        this.heatHazeOpts.insideCockpit = interiorW > 0.35;
        this.heatHazeOpts.deltaSec = deltaSec;
        this.heatHaze.updateNozzles(
          this.jet.overlayCamera,
          nozCount === 1 ? this.heatHazeSingleNozzle : this.heatHazeNozzles,
          this.heatHazeBackDir,
          this.heatHazeOpts,
        );
      } else {
        this.heatHaze.enabled = false;
      }
      // Golden hour: compute warmth first so GodRays, OpticalFlare, and AgX ColorGrade all sync seamlessly
      const sunUp = this.jet.sunElevation;
      const warm = jt.airDensity > 0.05 ? (1 - THREE.MathUtils.smoothstep(sunUp, 0.04, 0.4)) * THREE.MathUtils.smoothstep(sunUp, -0.08, 0.02) : 0;
      this.lens.setGrade(warm, performance.now() / 1000);
      const airRayK = Math.min(1, jt.airDensity * 6);
      this.lens.setGodRays(jt.sunNdc.x, jt.sunNdc.y, jt.sunNdc.k * airRayK, warm);
      // Takram optical lens flare stays radiant in BOTH crisp daylight air AND vacuum space!
      const opticalSunK = Math.max(jt.sunNdc.k, jt.sunInView * 0.92) * THREE.MathUtils.lerp(1.15, 0.96, interiorW);
      this.lens.setOpticalSun(jt.sunNdc.x, jt.sunNdc.y, opticalSunK, warm);
      this.lens.setGrey(jt.greyOut);
      // Optional Phase B Cascaded Shadow Rig update (zero GC allocations)
      if (this.shadowRig) {
        this.skyProbeSunDir.copy(cam.position).negate();
        if (this.skyProbeSunDir.lengthSq() > 1e-8) this.skyProbeSunDir.normalize();
        else this.skyProbeSunDir.set(0, 1, 0);
        this.shadowFocusTmp.set(0, 0, 0);
        this.shadowRig.update(this.jet.overlayCamera, this.skyProbeSunDir, this.shadowFocusTmp);
      }
      // Smooth continuous exposure across interior/exterior transitions (no 1-frame exposure flash on C)
      const baseExp = jt.exposureTargetBias ?? THREE.MathUtils.lerp(0.98, jt.airDensity > 0 ? 0.89 : 1.12, goproW);
      const sunDuck = THREE.MathUtils.lerp(0.18, 0.40, goproW) * jt.sunInView;
      const wantExposure = baseExp - sunDuck;
      this.renderer.toneMappingExposure += (wantExposure - this.renderer.toneMappingExposure) * Math.min(1, deltaSec * 2.8);
    } else if (this.hangarStudio.isActive()) {
      this.hangarStudio.update(deltaSec, now * 0.001);
      this.updateHangarBackdrop();
      this.lens.setOpticalSun(0, 0, 0);
      const wantExposure = this.hangarStudio.getState().lighting === 'studio' ? 1.12 : 1.08;
      this.renderer.toneMappingExposure += (wantExposure - this.renderer.toneMappingExposure) * Math.min(1, deltaSec * 4.0);
    } else {
      if (this.flightDistantBodiesHidden) this.restoreFlightHiddenBodies();
      this.cameraRig.update();
    }
    if (this.showcase.active) {
      const bodies: ShowcaseBody[] = [];
      for (const b of this.planetBundles.values()) bodies.push({ name: b.definition.name, object: b.bodyGroup, radius: b.visualRadius });
      this.showcase.update(this.cameraRig.camera, now * 0.001, bodies);
    }
    this.surface.update();
    if (this.jet.active || this.jetNebulaShown) {
      this.updateJetNebula();
      this.jetNebulaShown = this.jet.active;
    }
    for (const st of this.nebulaStages.values()) st.update(deltaSec, this.starfield.nebulae.userBrightness || 0.6);
    if (this.pendingHorizonPostcard && this.selectedBody.name === 'Sagittarius A*' && !this.cameraRig.getTransit()) {
      this.pendingHorizonPostcard = false;
      this.enterHorizonView();
    }
    const hangarActive = this.hangarStudio.isActive();
    // Nebulae show only in a dark sky: always in space and on airless worlds, after twilight under air
    const sky = this.surface.getStatus();
    const airy = !!sky && sky.atmosphereOn && sky.atmosphereKind !== 'none';
    // Flying in Earth's air: the coloured nebula pictures are not a naked-eye sight from here
    const jetLowOverEarth = this.jet.active && this.jet.telemetry.nearest === 'Earth' && this.jet.telemetry.altKm < 60;
    this.starfield.nebulae.setSkyDarkness(
      hangarActive ? 1 : jetLowOverEarth ? 0 : !sky || !airy ? 1 : sky.atmosphereKind === 'overcast' ? 0 : 1 - THREE.MathUtils.smoothstep(sky.sunAltDeg, -16, -7)
    );
    if (this.horizon?.active) this.horizon.update(this.cameraRig.camera, now * 0.001);

    const isBlackHole = this.selectedBody.name === 'Sagittarius A*';
    // In the jet, the world under it streams its real surface imagery
    const jetWorld = this.jet.active && this.jet.telemetry.nearest && this.jet.telemetry.nearest !== 'Sun' ? this.jet.telemetry.nearest : null;
    const focusedName = hangarActive ? null : this.jet.active ? jetWorld : this.cameraRig.focusedObject && !isBlackHole && !this.showcase.active ? this.selectedBody.name : null;
    this.explorer.update(focusedName, this.cameraRig.camera, this.renderer.domElement.height);
    if (this.pendingSkyView && this.explorer.getStatus().body === this.pendingSkyView.body) {
      const p = this.pendingSkyView;
      this.pendingSkyView = null;
      const entered = this.enterSurface(p.lat, p.lon, p.place);
      if (entered && this.pendingDeepTime) {
        // The future sky: the time of day it is built for, then its phenomena
        const d = this.pendingDeepTime;
        this.pendingDeepTime = null;
        this.surface.setTimeOfDay(d.time);
        if (d.hours) this.clock.setUtcMs(this.clock.getUtcMs() + d.hours * 3600000);
        this.surface.setDeepTime(d);
      }
      if (entered && this.pendingPostcard) {
        const c = this.pendingPostcard;
        this.pendingPostcard = null;
        this.surface.setView(c.heading, c.pitch, c.fov);
        this.surface.setMagnification(c.magnification);
        this.surface.setAtmosphere(c.atmosphere ?? true);
      }
    }

    const explorerStatus = this.explorer.getStatus();
    const explorerAltRadii = explorerStatus.altitudeRadii;
    const selectedIsSpacecraft = this.selectedBody.category === 'spacecraft';
    const jetLowOnPlanet = this.jet.active && this.jet.telemetry.altKm < 120;
    const nearPlanetarySurface =
      this.surface.isActive() ||
      jetLowOnPlanet ||
      (!this.jet.active && !selectedIsSpacecraft && Number.isFinite(explorerAltRadii) && explorerAltRadii < 0.35);

    // Suppress deep-space small-body clouds whenever landed or zoomed close onto a planetary surface
    this.asteroidBelt.setSurfaceSuppressed(
      nearPlanetarySurface || (hangarActive && this.hangarStudio.getState().world !== 'Observatory'),
    );

    // Over a map the lens character steps aside (clean, web-map look); it returns in space
    if (this.jet.active || hangarActive) {
      this.lens.setEffectScale(1);
    } else if (!this.surface.isActive()) {
      const alt = this.cameraRig.altitudeInRadii();
      this.lens.setEffectScale(isFinite(alt) ? THREE.MathUtils.smoothstep(alt, 0.3, 1.5) : 1);
    }
    (this.labels as ScreenLabels & { setSurfaceProximity?: (closeOrLanded: boolean) => void }).setSurfaceProximity?.(nearPlanetarySurface);
    this.labels.update(
      this.jet.active || hangarActive ? EMPTY_LABELS : this.surface.isActive() ? this.surface.labelItems() : this.explorer.featureLabels(this.cameraRig.camera),
      this.cameraRig.camera,
      this.container.clientWidth,
      this.container.clientHeight
    );

    // The Sun's glint: fades in as its disk drops below ~8 px across
    {
      const cam = this.cameraRig.camera;
      const d = cam.position.length();
      const pxPerRad = this.container.clientHeight / 2 / Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
      const diskPx = (262.2 / Math.max(1, d)) * pxPerRad;
      const u = (this.sunGlint.material as THREE.ShaderMaterial).uniforms;
      u.uAlpha.value = (1 - THREE.MathUtils.smoothstep(diskPx, 2.5, 9)) * (this.surface.isActive() || hangarActive ? 0 : 1);
      u.uSize.value = THREE.MathUtils.clamp(40 / Math.pow(Math.max(1, d / UNITS_PER_AU), 0.3), 12, 40) * this.renderer.getPixelRatio();
    }

    // Markers for worlds too small to see (hidden on/near planetary surfaces, at the black hole and in the galaxy)
    const markersOn =
      this.userMarkers &&
      !this.jet.active &&
      !hangarActive &&
      !nearPlanetarySurface &&
      !this.horizon?.active &&
      !isBlackHole &&
      !this.showcase.active &&
      this.cameraRig.camera.position.length() < 3500.0 * COSMIC_SCALE;
    this.markers.setVisible(markersOn);
    if (hangarActive) {
      this.updateSpacecraftAndComets(0, false, true, 0, true);
    } else if (!this.jet.active) {
      this.updateSpacecraftAndComets(deltaSec, markersOn, nearPlanetarySurface, explorerAltRadii);
    }
    if (markersOn) {
      const w = this.container.clientWidth;
      const h = this.container.clientHeight;
      const cam = this.cameraRig.camera;
      cam.updateMatrixWorld();
      const aspect = w / Math.max(1, h);
      this.markers.update(this.markerBodies, cam, this.cameraRig.focusedObject ? this.selectedBody.name : null, h, (world) => {
        const p = this.tmpMarker.copy(world).project(cam);
        if (p.z > 1 || p.z < -1) return null;
        const [ox, oy] = this.lens.sceneToOutputNdc(p.x, p.y, aspect);
        if (Math.abs(ox) > 1.02 || Math.abs(oy) > 1.02) return null;
        return { x: (ox * 0.5 + 0.5) * w, y: (-oy * 0.5 + 0.5) * h };
      });
    }

    // Exposure: a sunlit world filling the frame washes the faint stars out, as on a real camera
    if (this.deepLook) {
      this.starfield.catalogueStars?.setExposure(this.deepLook.stars);
    } else if (hangarActive) {
      this.starfield.catalogueStars?.setExposure(this.hangarStudio.getState().world === 'Observatory' ? 1.35 : 0.65);
    } else if (this.starfield.catalogueStars && !this.jet.active) {
      const rig = this.cameraRig;
      let fill = 0;
      if (rig.focusedObject && !this.surface.isActive()) {
        const d = rig.camera.position.distanceTo(rig.subjectAnchor);
        const ang = d > rig.focusedRadius ? Math.asin(rig.focusedRadius / d) : Math.PI / 2;
        fill = ang / THREE.MathUtils.degToRad(rig.camera.fov / 2);
      }
      const bh = this.selectedBody.name === 'Sagittarius A*';
      this.starfield.catalogueStars.setExposure(bh ? 1 : 1 - 0.7 * THREE.MathUtils.smoothstep(fill, 0.25, 1.1));
    }
    // Speed as the eye judges it: relative to the scale of the view. A slow drift around the whole
    // system covers 20,000 units a second; crossing it in a flight close to a planet reads as fast
    if (hangarActive) {
      this.perceivedVelocity.set(0, 0, 0);
    } else if (this.jet.active) {
      // The jet draws its own speed field (src/flight/SpeedEffects); the observatory's travel
      // streaks around the camera read as a swirling tunnel from the cockpit, so they rest
      // In open space the observatory's travel motes streak with the jet's speed (in air the jet's
      // own speed field takes over)
      const jt0 = this.jet.telemetry;
      // Out of the air the sky opens up: a dark-adapted eye sees more stars than the observatory shows
      this.starfield.catalogueStars?.setExposure(jt0.airDensity > 0 ? 1 : 1.35);
      if (jt0.airDensity > 0) this.perceivedVelocity.set(0, 0, 0);
      else this.jet.perceivedVelocity(this.perceivedVelocity);
      this.jetLastCam.copy(this.cameraRig.camera.position);
    } else {
      const viewR = Math.max(40, this.cameraRig.camera.position.distanceTo(this.cameraRig.orbitPivot));
      this.perceivedVelocity.copy(this.cameraRig.getVelocity()).multiplyScalar(40 / viewR);
    }
    this.starfield.update(
      this.cameraRig.camera.position,
      deltaSec,
      this.perceivedVelocity,
      this.cameraRig.getZoomVelocity(),
      this.cameraRig.camera,
      this.renderer.domElement.height
    );

    // Sharper maps for the worlds you come close to (swapped in place; see TexturePipeline.HIRES).
    // Skip Earth's 8K/4K base-globe swap while flying low over Earth (high-res surface tiles cover
    // the ground directly, avoiding a 170 MB VRAM / upload spike during low flight).
    if (now - this.hiResCheckMs > 1000) {
      this.hiResCheckMs = now;
      const pipeline = TexturePipeline.getInstance();
      const cam = this.cameraRig.camera.position;
      const skipEarthHiRes =
        (this.flyMode && !this.deepSpaceHydrated) ||
        (this.jet.active && this.jet.telemetry.nearest === 'Earth' && this.jet.telemetry.altKm < 80);
      for (const [name, b] of this.planetBundles) {
        if (!pipeline.hasHiRes(name)) continue;
        if (name === 'Earth' && skipEarthHiRes) continue;
        if (b.bodyGroup.getWorldPosition(this.hiResTmp).distanceTo(cam) < b.visualRadius * 25) pipeline.upgradeToHiRes(name);
      }
    }
    this.updatePhotoreal();
    // Behind the fly page's opening the world still updates and streams every frame, but is drawn
    // only every few (the opening film has the GPU; nothing of this shows yet)
    if (this.drawEvery <= 1 || this.drawCount++ % this.drawEvery === 0) this.renderFrame(now * 0.001);

    // React only needs ~10 updates/s for the HUD readouts; re-rendering the HUD every few frames
    // at 120–144 Hz is wasted work
    if (this.onTelemetryUpdate && now - this.lastTelemetryTime >= SolarSystemScene.TELEMETRY_INTERVAL_MS) {
      this.lastTelemetryTime = now;
      this.dispatchTelemetry();
    }
  };

  private renderOrigin = new THREE.Vector3();

  // --- Catalogue showcase: a cinematic reel of a planet system behind the catalogue ---
  private showcase = new Showcase();
  private showcaseSaved: { rate: number; paused: boolean; body: string; constellations: boolean } | null = null;

  /** While filming a planet: only its moons' orbits and no star-chart lines, like a clean plate. */
  private setShowcaseClean(on: boolean, planetSystem: boolean): void {
    for (const child of this.orbitLinesGroup.children) {
      if (child.name.startsWith('kepler_orbit_')) child.visible = !(on && planetSystem);
    }
    if (this.showcaseSaved) this.starfield.setConstellationsVisible(on ? false : this.showcaseSaved.constellations);
  }

  private showcaseBody(name: string): ShowcaseBody | null {
    const b = this.planetBundles.get(name);
    return b ? { name, object: b.bodyGroup, radius: b.visualRadius } : null;
  }

  /** The subject for a world (its moons, the region to frame), or the whole inner system for null. */
  private showcaseSubject(name: string | null, hero?: string | null): ShowcaseSubject | null {
    if (!name || name === 'Sun') {
      const sun = this.showcaseBody('Sun');
      if (!sun) return null;
      // The Sun with the inner planets out to the asteroid belt
      return { ...sun, moons: ['Mercury', 'Venus', 'Earth', 'Mars'].map((n) => this.showcaseBody(n)).filter((b): b is ShowcaseBody => !!b), extent: name ? sun.radius * 6 : 2.6 * 56355, star: true };
    }
    const subj = this.showcaseBody(name);
    if (!subj) return null;
    const moons = CatalogueManager.getMoonsOf(name)
      .filter((m) => !m.minor)
      .sort((a, b) => b.physical.meanRadiusKm - a.physical.meanRadiusKm)
      .map((m) => this.showcaseBody(m.name))
      .filter((b): b is ShowcaseBody => !!b);
    const outer = CatalogueManager.getMoonsOf(name).filter((m) => !m.minor).reduce((a, m) => Math.max(a, m.orbit.semiMajorAxisKm), 0) / (6371 / 2.4);
    const extent = Math.max(subj.radius * 8, Math.min(outer * 1.1 || subj.radius * 8, subj.radius * 30));
    const heroBody = hero ? this.showcaseBody(hero) : null;
    return { ...subj, moons, extent, hero: heroBody };
  }

  /** Start (or switch) the catalogue's background reel. `name` null films the inner Solar System. */
  public startShowcase(name: string | null, hero?: string | null): boolean {
    const subject = this.showcaseSubject(name, hero);
    if (!subject) return false;
    if (this.hangarStudio.isActive()) this.exitHangar(false);
    if (this.surface.isActive()) this.exitSurface(false);
    this.exitHorizonView(false);
    const now = performance.now() * 0.001;
    if (!this.showcase.active) {
      this.showcaseSaved = { rate: this.clock.timeMultiplier, paused: this.clock.isPaused, body: this.selectedBody.name, constellations: this.starfield.areConstellationsVisible() };
      // An hour every second: the moons visibly sweep round while the camera moves
      this.clock.timeMultiplier = 3600;
      this.clock.isPaused = false;
      this.cameraRig.suspended = true;
      this.showcase.start(subject, this.cameraRig.camera, now);
    } else {
      this.showcase.retarget(subject, this.cameraRig.camera, now);
    }
    this.setShowcaseClean(true, !!name && name !== 'Sun');
    return true;
  }

  /** Leave the reel and fly back to where the viewer was. */
  public stopShowcase(): void {
    if (!this.showcase.active) return;
    this.showcase.stop();
    this.setShowcaseClean(false, true);
    const saved = this.showcaseSaved;
    this.showcaseSaved = null;
    if (saved) {
      this.clock.timeMultiplier = saved.rate;
      this.clock.isPaused = saved.paused;
    }
    this.cameraRig.suspended = false;
    this.cameraRig.syncFromCamera();
    if (saved) this.selectBody(saved.body, 1600);
  }

  public showcaseCaption(): string {
    return this.showcase.active ? this.showcase.caption() : '';
  }

  public isShowcasing(): boolean {
    return this.showcase.active;
  }

  // --- Jet mode ---

  /** Apply performance-governor DPR and composer target sizes cleanly. */
  private applyPerfResolution(): void {
    if (this.disposed || !this.container) return;
    const w = Math.max(1, this.container.clientWidth || window.innerWidth);
    const h = Math.max(1, this.container.clientHeight || window.innerHeight);
    const dpr = perf.pixelRatio(2, w, h);
    if (dpr !== this.lastPixelRatio) {
      this.lastPixelRatio = dpr;
      this.renderer.setPixelRatio(dpr);
    }
    this.lens.refreshResolution();
  }

  /** Scene NDC → screen pixels through the lens, for the jet's HUD. */
  private jetToScreen = (x: number, y: number): { x: number; y: number } | null => {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const aspect = w / Math.max(1, h);
    const [ox, oy] = this.lens.sceneToOutputNdc(x, y, aspect, this.tmpNdcOut);
    if (this.lens.isMasked(ox, oy, aspect)) return null;
    return { x: (ox * 0.5 + 0.5) * w, y: (-oy * 0.5 + 0.5) * h };
  };

  /**
   * Take off: the jet starts over the selected world (Earth if none, or the Sun/black hole is
   * selected) and the Solar System runs in real time, so every world is where it really is.
   */
  public enterJet(takeOffFrom?: Landmark): void {
    if (this.jet.active) return;
    if (this.hangarStudio.isActive()) this.exitHangar(false);
    this.landedFrom = null;
    this.onJetLanding?.(null);
    if (this.surface.isActive()) this.exitSurface(false);
    if (this.showcase.active) this.stopShowcase();
    this.exitHorizonView(false);
    if (this.visiting) this.endNebulaVisit();
    const cam = this.cameraRig.camera;
    this.jetSaved = {
      rate: this.clock.timeMultiplier, paused: this.clock.isPaused, fov: cam.fov,
      orbits: this.orbitLinesGroup.visible, constellations: this.starfield.areConstellationsVisible(),
    };
    // A clear sky from the cockpit: no orbit lines or constellation figures drawn across it
    this.orbitLinesGroup.visible = false;
    for (const l of this.moonOrbitLines.values()) l.visible = false;
    this.starfield.travelParticles.mesh.visible = false;
    this.starfield.setConstellationsVisible(false);
    this.clock.timeMultiplier = 1;
    this.clock.isPaused = false;
    this.cameraRig.suspended = true;
    this.lens.setOverlay(this.jet.overlayScene, this.jet.overlayCamera);
    this.lens.setSupersample(1);
    this.lens.setHeatHazePass(this.heatHaze);
    this.skyProbe.invalidate();
    this.skyProbeFrameCounter = 0;
    this.flightShadowFrame = 0;
    this.lastRenderedC0Valid = false;
    this.botPoolMeshSig = -1;
    this.jetEnvFrame = 0;
    this.jetHadCockpitEnv = false;
    this.resetPreloaderWarmup();
    this.jetTransitionActive = false;
    this.pendingPerfResize = false;
    this.jetAnisoApplied = false;
    this.applyMaxAnisotropy(this.jet.overlayScene);
    if (this.shadowRig) {
      this.shadowRig.attach(this.jet.overlayScene);
      this.shadowRig.setEnabled?.(true);
    }
    this.jet.onCameraPlaced = (eff, aspect) => {
      this.lens.setFlightLens(this.jet.landing ? 0 : eff.lensK1, this.jet.landing ? 0 : eff.lensK2, !this.jet.landing);
      this.lens.setProjection(this.jet.landing ? 0 : eff.goproProjectionWeight, aspect, eff.preWarpFovDeg * 0.5);
    };
    // The landing cutscene waits for the ground at the landmark to stream in
    this.jet.groundReady = () => {
      const st = this.explorer.getStatus();
      return !st.layer || (st.layer.inFlight === 0 && st.layer.queued === 0);
    };
    // Arrived at an era's world: land and stand under that era's sky
    this.jet.onLookUp = (id) => {
      this.exitJet(false);
      this.enterDeepTime(id);
    };
    this.jet.onLandmarkSelected = (lm) => {
      const isProcEverest = lm.id === EVEREST_PROCEDURAL_ID;
      this.setProceduralEverestMode(isProcEverest);
      if (lm.body === 'Earth' && !isProcEverest) {
        this.syncPhotorealConcurrency();
        this.prewarmPhotoreal();
        const lateralKm = this.earthLateralDistanceKm(lm.vantageLat ?? lm.lat, lm.vantageLon ?? lm.lon);
        if (lateralKm > 80) {
          this.triggerPhotorealTeleportBurst(1200, true);
        }
      }
    };
    this.jet.onEverestVantage = (idx, hold = false) => {
      const v = EVEREST_VANTAGES[Math.max(0, Math.min(EVEREST_VANTAGES.length - 1, idx))];
      this.setProceduralEverestMode(true);
      // Keep crisp raking afternoon Himalayan sunlight (~14:15 NPT = 08:30 UTC) if currently outside daylight
      const curNow = new Date(this.clock.getUtcMs());
      const nepalLocalH = ((curNow.getUTCHours() + curNow.getUTCMinutes() / 60) + 5.75) % 24;
      if (nepalLocalH < 8.5 || nepalLocalH > 16.5) {
        this.clock.setUtcMs(Date.UTC(curNow.getUTCFullYear(), curNow.getUTCMonth(), curNow.getUTCDate(), 8, 30, 0));
      }
      this.jet.teleportToPose(v.lat, v.lon, v.mslKm, v.headingDeg, v.pitchDeg, v.speedMps ?? 200, hold);
      this.jet.radio(`VANTAGE · ${v.label.toUpperCase()}`, 2.6);
    };
    this.jet.onEverestCompareOriginal = () => {
      this.setProceduralEverestMode(false);
      const orig = getLandmark('earth-everest');
      if (orig) this.jet.flyNowToLandmark(orig);
    };
    if (takeOffFrom) {
      this.setProceduralEverestMode(takeOffFrom.id === EVEREST_PROCEDURAL_ID);
    }
    if (this.spacecraftLayer) {
      // Ensure every spacecraft has an evaluated world position before JetController indexes targets
      this.updateSpacecraftAndComets(0, false);
    }
    const scSelected =
      !takeOffFrom && this.selectedBody.category === 'spacecraft'
        ? this.spacecraftLayer?.ensureTargetPrepared(
            this.selectedBody.name,
            this.clock.getJulianDateTDB(),
            this.getParentResolver()
          ) ?? this.spacecraftLayer?.getBundle(this.selectedBody.name)
        : undefined;
    const rawHost = scSelected?.lastEval?.parentName ?? this.selectedBody.parentName ?? 'Earth';
    const spawnHost = this.planetBundles.has(rawHost) ? rawHost : 'Earth';
    const jetStartBody = takeOffFrom?.body ?? (scSelected ? spawnHost : this.selectedBody.name);
    const resolvedJetStartBody =
      jetStartBody && !/sun|sagittarius/i.test(jetStartBody) && this.planetBundles.has(jetStartBody)
        ? jetStartBody
        : 'Earth';
    if (resolvedJetStartBody === 'Earth' && !this.proceduralEverestMode) {
      this.syncPhotorealConcurrency();
      this.prewarmPhotoreal();
      this.triggerPhotorealTeleportBurst(1200, true);
    }

    this.jetLastCam.copy(cam.position);
    this.jet.enter(cam, this.planetBundles, jetStartBody, this.container, () => this.exitJet(), (n) => this.bodyPositionKm(n), {
      onLand: (lm) => this.landJetAt(lm),
      takeOffFrom,
      extraTargets: this.jetExtraTargets(),
      shiftHours: (h) => this.clock.setUtcMs(this.clock.getUtcMs() + h * 3600000),
      timePreset: () => this.nextJetTimeOfDay(),
      onRendezvousSpacecraft: (id) => {
        this.rendezvousJetToSpacecraft(id);
      },
      // Clicks in the cockpit go through the lens: map screen NDC back to the scene's
      toSceneNdc: (x, y) => this.lens.outputToSceneNdc(x, y, this.container.clientWidth / Math.max(1, this.container.clientHeight)),
    });
    if (scSelected) {
      this.jet.placeFormationBeside(scSelected);
      this.syncJetAfterDynHydration(scSelected.definition.name);
    }
    this.syncFlightBodyVisibility();
    this.jetLastCam.copy(cam.position);
  }

  /** Land back in the observatory, looking at the world the jet was nearest (or, after a landing, nowhere: the surface view takes over). */
  public exitJet(flyToWorld = true): void {
    if (!this.jet.active) return;
    const world = this.jet.nearestWorld();
    this.jet.exit();
    this.restoreFlightHiddenBodies();
    const jetShadowRig = this.jet.getShadowRig();
    if (jetShadowRig) {
      const cascades = jetShadowRig.getCascades();
      for (const c of cascades) {
        c.light.shadow.autoUpdate = true;
      }
      if (cascades[0]) {
        jetShadowRig.getUniforms().uShadowSplits.value.x = cascades[0].spec.far;
      }
    }
    this.lastRenderedC0Valid = false;
    this.botPoolMeshSig = -1;
    this.jetHadCockpitEnv = false;
    this.photoreal?.setDownloadConcurrencyCap(null);
    if (!this.surface.isActive()) {
      this.explorer.groundLight = null;
      this.explorer.groundHaze = null;
    }
    for (const c of this.comets) {
      if (!c.spec.modelPath) c.group.visible = false;
    }
    // Back under today's sky
    this.jet.era = null;
    this.updateJetEra(0);
    this.jet.onCameraPlaced = null;
    this.lens.setOverlay(null, null);
    this.lens.setHeatHazePass(null);
    this.shadowRig?.setEnabled?.(false);
    this.lens.setLensOverride(null);
    this.lens.setGoProOpticsBlend(0);
    this.lens.setSupersample(1);
    this.lens.setActionCam(false, 0, 0);
    this.lens.setFlightLens(0, 0, false);
    this.lens.setProjection(false);
    this.lens.setHelmet(0, 0, 0, 0, 0, 0);
    this.lens.setCanopySun(0, 0, 0, false);
    this.lens.resetTemporalHistory();
    this.renderer.toneMappingExposure = 1.05;
    const cam = this.cameraRig.camera;
    const saved = this.jetSaved;
    this.jetSaved = null;
    if (saved) {
      this.clock.timeMultiplier = saved.rate;
      this.clock.isPaused = saved.paused;
      cam.fov = saved.fov;
      cam.updateProjectionMatrix();
      if (flyToWorld) {
        this.orbitLinesGroup.visible = saved.orbits;
        this.starfield.setConstellationsVisible(saved.constellations);
      }
    }
    this.cameraRig.suspended = false;
    this.cameraRig.syncFromCamera();
    if (flyToWorld) {
      this.hydrateDeepSpace();
      this.selectBody(world, 1600);
    }
  }

  // --- 3D Hangar Studio mode ---

  public enterHangar(worldName?: string): void {
    const targetWorld = resolveHangarWorld(
      worldName ?? (this.jet.active ? this.jet.nearestWorld() : this.selectedBody?.name),
    );
    const fromJet = this.jet.active;
    const returnWorld = fromJet ? this.jet.nearestWorld() : null;

    if (this.surface.isActive()) this.exitSurface(false);
    if (this.showcase.active) this.stopShowcase();
    this.exitHorizonView(false);
    if (this.visiting) this.endNebulaVisit();
    if (targetWorld !== 'Earth') this.hydrateDeepSpace();

    this.hangarFromJet = fromJet;
    this.hangarReturnWorld = returnWorld;
    // Enter Hangar BEFORE exitJet so React subscribers (e.g. App.tsx in /fly/) see hangarState.active === true first
    this.hangarStudio.enter(this.container, targetWorld);

    if (fromJet) this.exitJet(false);

    const cam = this.cameraRig.camera;
    if (!this.hangarSaved) {
      this.hangarSaved = {
        rate: this.clock.timeMultiplier,
        paused: this.clock.isPaused,
        fov: cam.fov,
        orbits: this.orbitLinesGroup.visible,
        constellations: this.starfield.areConstellationsVisible(),
        bodyName: this.selectedBody.name,
        moonOrbits: Array.from(this.moonOrbitLines.values()).map((l) => l.visible),
      };
    }

    this.orbitLinesGroup.visible = false;
    for (const l of this.moonOrbitLines.values()) l.visible = false;
    this.starfield.travelParticles.mesh.visible = false;
    this.starfield.setConstellationsVisible(false);
    if (this.photoreal) this.photoreal.tiles.group.visible = false;
    this.clock.timeMultiplier = 1;
    this.clock.isPaused = false;
    this.cameraRig.suspended = true;

    this.lens.setLensOverride(null);
    this.lens.setActionCam(false, 0, 0);
    this.lens.setFlightLens(0, 0, false);
    this.lens.setProjection(false);
    this.lens.setHelmet(0, 0, 0, 0, 0, 0);
    this.lens.setCanopySun(0, 0, 0, false);
    this.lens.setGodRays(0, 0, 0);
    this.lens.setSpeedBlur(0, 0, 0);
    this.lens.setGrey(0);
    this.lens.setEffectScale(1);
    this.lens.setBloomThreshold(null);
    this.lens.setHangarBloom(true);
    this.lens.setOverlay(this.hangarStudio.scene, this.hangarStudio.camera);
    this.renderer.toneMappingExposure = this.hangarStudio.getState().lighting === 'studio' ? 1.1 : 1.05;

    this.hangarStudio.update(0.016, performance.now() * 0.001);
    this.updateHangarBackdrop();
    this.updateSpacecraftAndComets(0, false, true, 0, true);
  }

  public exitHangar(restoreView = true): void {
    if (!this.hangarStudio.isActive()) return;
    const hangarState = this.hangarStudio.getState();
    const fromJet = this.hangarFromJet;
    const returnWorld = this.hangarReturnWorld;
    this.hangarFromJet = false;
    this.hangarReturnWorld = null;

    this.hangarStudio.exit();
    if (this.starfield.milkyWay?.group) this.starfield.milkyWay.group.visible = true;
    this.lens.setHangarBloom(false);
    this.lens.setOverlay(null, null);
    this.lens.setHeatHazePass(null);
    this.shadowRig?.setEnabled?.(false);
    this.renderer.toneMappingExposure = 1.05;

    const cam = this.cameraRig.camera;
    const saved = this.hangarSaved;
    this.hangarSaved = null;
    if (saved) {
      this.clock.timeMultiplier = saved.rate;
      this.clock.isPaused = saved.paused;
      cam.fov = saved.fov;
      cam.updateProjectionMatrix();
      this.orbitLinesGroup.visible = saved.orbits;
      let idx = 0;
      for (const l of this.moonOrbitLines.values()) {
        l.visible = saved.moonOrbits[idx++] ?? saved.orbits;
      }
      this.starfield.setConstellationsVisible(saved.constellations);
    }
    this.cameraRig.suspended = false;
    this.cameraRig.syncFromCamera();

    if (!restoreView) return;
    if (fromJet) {
      this.launchWorldInJet(returnWorld ?? hangarState.world, hangarState);
      return;
    }
    if (hangarState.world !== 'Observatory' && this.planetBundles.has(hangarState.world)) {
      if (hangarState.world !== 'Earth') this.hydrateDeepSpace();
      this.selectBody(hangarState.world, 1400);
    } else if (saved?.bodyName) {
      this.selectBody(saved.bodyName, 1400);
    }
  }

  public isHangarActive(): boolean {
    return this.hangarStudio.isActive();
  }

  public setHangarWorld(w: string): void {
    if (resolveHangarWorld(w) !== 'Earth') this.hydrateDeepSpace();
    this.hangarStudio.setWorld(w);
  }

  public setHangarAirframe(a: 'su30' | 'gripen' | 'b2'): void {
    this.hangarStudio.setAirframe(a);
  }

  public setHangarSkin(s: JetSkinId): void {
    this.hangarStudio.setSkin(s);
  }

  public setHangarCanopyTint(t: CanopyTintId): void {
    this.hangarStudio.setCanopyTint(t);
  }

  public setHangarSmoke(s: AirshowSmokeId): void {
    this.hangarStudio.setSmoke(s);
  }

  public setHangarLighting(l: HangarLightingPreset): void {
    this.hangarStudio.setLighting(l);
  }

  public setHangarCameraPreset(c: HangarCameraPreset): void {
    this.hangarStudio.setCameraPreset(c);
  }

  public setHangarAfterburner(ab: number): void {
    this.hangarStudio.setAfterburner(ab);
  }

  public setHangarGLoad(g: number): void {
    this.hangarStudio.setGLoad(g);
  }

  public setHangarHoloAura(on: boolean): void {
    this.hangarStudio.setHoloAura(on);
  }

  public triggerHangarPulse(): void {
    this.hangarStudio.triggerPulse();
  }

  public triggerHangarAwaken(): void {
    this.hangarStudio.triggerAwaken();
  }

  public getHangarState(): HangarState {
    return this.hangarStudio.getState();
  }

  public subscribeHangar(fn: (s: HangarState) => void): () => void {
    return this.hangarStudio.subscribe(fn);
  }

  public deployFromHangar(): void {
    const st = this.hangarStudio.getState();
    try {
      globalThis.localStorage?.setItem(AIRFRAME_KEY, st.airframe);
    } catch {
      /* ignore storage errors */
    }
    setChosenJetSkin(st.skin);
    setChosenCanopyTint(st.canopyTint);
    setChosenAirshowSmoke(st.smoke);
    this.hangarFromJet = false;
    this.hangarReturnWorld = null;
    this.exitHangar(false);
    this.launchWorldInJet(st.world, st);
  }

  private launchWorldInJet(worldName: string, st: HangarState): void {
    let takeOffLm: Landmark | undefined;
    if (worldName !== 'Observatory') {
      const b = this.planetBundles.get(worldName);
      if (b) {
        if (worldName !== 'Earth') this.hydrateDeepSpace();
        this.selectedBody = b.definition;
      }
      if (worldName === 'Earth') {
        takeOffLm = getLandmark('earth-grand-canyon') ?? getLandmark('earth-cuernos-del-paine') ?? getLandmark('earth-everest');
        if (takeOffLm) {
          const la = takeOffLm.vantageLat ?? takeOffLm.lat;
          const lo = takeOffLm.vantageLon ?? takeOffLm.lon;
          const d0 = this.clock.getJulianDateTDB() - SimulationClock.J2000_JD;
          const sunAlt = sunElevationAt('Earth', la, lo, d0);
          if (sunAlt !== null && sunAlt < 22) {
            const dDay = findMorningSun('Earth', la, lo, d0, 32);
            if (dDay !== null) {
              const jdUtc = dDay + SimulationClock.J2000_JD - 69.184 / 86400;
              this.clock.setUtcMs((jdUtc - 2440587.5) * 86400000);
              this.propagateAll(dDay);
            }
          }
        }
      }
    } else if (this.selectedBody.category === 'star' || this.selectedBody.category === 'black_hole') {
      const earth = this.planetBundles.get('Earth');
      if (earth) this.selectedBody = earth.definition;
    }
    this.enterJet(takeOffLm);
    void this.jet.setAirframe(st.airframe as AirframeId);
    this.jet.setSkin(st.skin);
    this.jet.setCanopyTint(st.canopyTint);
    this.jet.setAirshowSmoke(st.smoke);
    this.jet.setHoloAuraEnabled(st.holoAura);
    this.jet.syncCosmetics();
  }

  private updateHangarBackdrop(): void {
    const cam = this.cameraRig.camera;
    const hCam = this.hangarStudio.camera;
    const world = this.hangarStudio.getState().world;

    if (world === 'Observatory') {
      if (this.starfield.milkyWay?.group) this.starfield.milkyWay.group.visible = true;
      const backdropPos = this.hangarV1.set(0, 2200, 16000);
      const gcRaw = this.starfield?.externalGalaxy?.getGalacticCenterWorldPosition?.() ?? this.hangarV2.set(-9000, -1400, 40000);
      const gc = this.hangarV2.copy(gcRaw);
      gc.y += 5200;
      const windowDir = this.hangarV3.subVectors(gc, backdropPos).normalize();
      const upRef = this.hangarV4.set(0.14, 0.99, 0).normalize();
      const windowUp = upRef.addScaledVector(windowDir, -upRef.dot(windowDir)).normalize();
      const windowRight = this.hangarV5.crossVectors(windowUp, windowDir).normalize();
      this.hangarMat4.makeBasis(windowRight, windowUp, windowDir);
      this.hangarQWorld.setFromRotationMatrix(this.hangarMat4);

      cam.position.copy(backdropPos);
      cam.quaternion.copy(this.hangarQWorld).multiply(hCam.quaternion);
      cam.fov = hCam.fov;
      cam.aspect = hCam.aspect;
      cam.near = 1;
      cam.far = 1.2e8;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      return;
    }

    // Keep Earth Hangar bay dark nocturnal twilight without distracting tan Milky Way dust behind white twin tails
    if (this.starfield.milkyWay?.group) this.starfield.milkyWay.group.visible = world !== 'Earth';

    const bundle = this.planetBundles.get(world) ?? this.planetBundles.get('Earth');
    if (!bundle) return;
    if (bundle.atmosphereMesh) bundle.atmosphereMesh.visible = true;
    if (bundle.cloudMesh) bundle.cloudMesh.visible = true;
    if (bundle.ringMesh) bundle.ringMesh.visible = true;

    const planetPos = bundle.bodyGroup.getWorldPosition(this.hangarV1);
    const R = Math.max(0.5, bundle.visualRadius);
    const toSun = this.hangarV2.copy(planetPos);
    if (toSun.lengthSq() > 1e-6) toSun.negate().normalize();
    else toSun.set(0, 0, 1);

    const pole = this.hangarV3.set(0, 1, 0).applyQuaternion(bundle.bodyGroup.quaternion).normalize();
    const eastSun = this.hangarV4.crossVectors(pole, toSun);
    if (eastSun.lengthSq() < 1e-6) eastSun.crossVectors(new THREE.Vector3(1, 0, 0), toSun);
    eastSun.normalize();

    const isSaturn = world === 'Saturn';
    const elev = isSaturn ? 0.38 : 0.2;
    const dist = R * (isSaturn ? 3.45 : 1.98);
    const fromPlanet = this.hangarV5
      .copy(toSun)
      .multiplyScalar(isSaturn ? 0.68 : 0.72)
      .addScaledVector(eastSun, isSaturn ? 0.62 : 0.66)
      .addScaledVector(pole, elev)
      .normalize();

    const backdropPos = planetPos.clone().addScaledVector(fromPlanet, dist);
    const aimPoint = planetPos
      .clone()
      .addScaledVector(pole, R * (isSaturn ? 0.14 : 0.36))
      .addScaledVector(eastSun, -R * 0.14);
    const windowDir = aimPoint.sub(backdropPos).normalize();
    const windowUp = pole.clone().addScaledVector(windowDir, -pole.dot(windowDir));
    if (windowUp.lengthSq() < 1e-6) windowUp.set(0, 1, 0);
    windowUp.normalize();
    const windowRight = new THREE.Vector3().crossVectors(windowUp, windowDir).normalize();

    this.hangarMat4.makeBasis(windowRight, windowUp, windowDir);
    this.hangarQWorld.setFromRotationMatrix(this.hangarMat4);

    cam.position.copy(backdropPos);
    cam.quaternion.copy(this.hangarQWorld).multiply(hCam.quaternion);
    cam.fov = hCam.fov;
    cam.aspect = hCam.aspect;
    cam.near = Math.max(0.05, R * 0.02);
    cam.far = Math.max(1.25e8, backdropPos.length() * 2.5);
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
  }

  /** Sgr A* as a jet target: it lives in the galaxy, not among the planet bundles. */
  private jetExtraTargets(): PlanetMeshBundle[] {
    const out: PlanetMeshBundle[] = [];
    const def = CatalogueManager.getSagittariusAStar();
    const group = this.starfield.externalGalaxy?.sagittariusAStar?.group;
    if (def && group) out.push({ definition: def, bodyGroup: group, surfaceMesh: group as unknown as THREE.Mesh, visualRadius: 180 });
    // Comets: real 3D objects (nucleus, coma, ion and dust tails) to fly to and through
    if (def) {
      this.ensureCometsSpawned();
      for (const c of this.comets) {
        out.push({
          definition: { ...def, id: `comet:${c.spec.name}`, name: c.spec.name, physical: { ...def.physical, meanRadiusKm: c.radius * KM_PER_UNIT, colorHex: '#bff7ea' } },
          bodyGroup: c.group, surfaceMesh: c.group as unknown as THREE.Mesh, visualRadius: c.radius,
        });
      }
    }
    // Register all 174 NASA Eyes spacecraft in Jet Mode targeting & OBB hull collision tracking
    if (this.spacecraftLayer) {
      for (const sc of this.spacecraftLayer.getBundles()) {
        out.push(sc);
      }
    }
    // The nebulae: their 3D stages, where their pictures hang on the sky, to fly out to and into
    if (def) {
      for (const spec of NEBULAE) {
        const stage = this.nebulaStage(spec.name);
        if (!stage) continue;
        out.push({
          definition: { ...def, id: `nebula:${spec.name}`, name: spec.title, description: spec.blurb, physical: { ...def.physical, meanRadiusKm: stage.radius * KM_PER_UNIT, colorHex: '#c89cff' } },
          bodyGroup: stage.group, surfaceMesh: stage.group as unknown as THREE.Mesh, visualRadius: stage.radius,
        });
      }
    }
    return out;
  }

  /** In the jet the nebula you are heading for (or are inside) stands in 3D in place of its picture. */
  private updateJetNebula(): void {
    const target = this.jet.target;
    let shown: string | null = null;
    for (const [name, stage] of this.nebulaStages) {
      const on = this.jet.active && stage.spec.title === target;
      if (stage === this.visiting) continue;
      stage.setVisible(on);
      if (on) shown = name;
    }
    if (!this.visiting) this.starfield.nebulae.hide(shown);
  }

  private gateBeforeLanding: GateMode | null = null;
  /** The landmark the jet landed at (shown with a Take off button), or null. */
  public landedFrom: Landmark | null = null;
  /** The UI hears about landings and take-offs here. */
  public onJetLanding: ((lm: Landmark | null) => void) | null = null;

  /**
   * Touchdown: leave the jet and stand at the landmark, in the surface view with the real sky,
   * facing the landmark's view. Falls back to the explorer's fly-to where a surface view can't open.
   */
  private landJetAt(lm: Landmark): void {
    this.exitJet(false);
    // Standing on the ground the page draws as three.js does: the look-up view needs no shader
    // gate, and a gate left on there once kept its sky hidden (a black sky by day)
    if (this.gate.mode !== 'off') {
      this.gateBeforeLanding = this.gate.mode;
      this.gate.mode = 'off';
    }
    this.selectBody(lm.body, 1);
    const ok = this.enterSurface(
      lm.vantageLat ?? lm.lat,
      lm.vantageLon ?? lm.lon,
      lm.name,
      lm.vantageAltKm,
      lm.viewHeadingDeg,
      lm.viewPitchDeg,
      true
    );
    if (!ok) {
      this.flyToLandmark(lm.id);
      return;
    }
    this.surface.setView(lm.viewHeadingDeg ?? 0, lm.viewPitchDeg ?? 10);
    this.landedFrom = lm;
    this.onJetLanding?.(lm);
  }

  /** Back into the jet from where it landed, climbing away towards the landmark's view. */
  public takeOffFromLanding(): void {
    const lm = this.landedFrom;
    if (!lm) return;
    if (this.gateBeforeLanding) {
      this.gate.mode = this.gateBeforeLanding;
      this.gateBeforeLanding = null;
    }
    this.enterJet(lm);
  }

  /**
   * The fly page: straight into the jet over a Tier-1 ultra-dense 3D city where it is currently
   * crisp daylight / golden hour, held still until the page reveals it.
   */
  public startFlyPage(): { name: string; lat: number; lon: number } | null {
    // Tier-1 ultra-dense 3D photogrammetry showcase cities/canyons for default random /fly/ spawns.
    // Mountains (Everest, Fuji, Matterhorn, etc.) and all other landmarks remain 100% selectable
    // in the destination menu and via explicit `?landmark=` URL parameter.
    const picks = [
      'earth-manhattan',
      'earth-golden-gate',
      'earth-eiffel-tower',
      'earth-tokyo-tower',
      'earth-sydney-opera',
      'earth-hong-kong',
      'earth-london-tower-bridge',
      'earth-colosseum',
      'earth-venice',
      'earth-grand-canyon',
    ];
    const now = new Date(this.clock.getUtcMs());
    const doy = (Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - Date.UTC(now.getUTCFullYear(), 0, 0)) / 86400000;
    const decl = THREE.MathUtils.degToRad(23.44 * Math.sin((2 * Math.PI * (doy - 81)) / 365));
    const subLon = (12 - (now.getUTCHours() + now.getUTCMinutes() / 60)) * 15;
    const scored: Array<{ lm: Landmark; score: number; elev: number }> = [];
    for (const id of picks) {
      const lm = getLandmark(id);
      if (!lm) continue;
      const la = THREE.MathUtils.degToRad(lm.lat);
      const dl = THREE.MathUtils.degToRad(lm.lon - subLon);
      // Sun's elevation there; crisp golden/morning/afternoon light (~8°..55°) reveals 3D depth best
      const elev = THREE.MathUtils.radToDeg(Math.asin(Math.sin(la) * Math.sin(decl) + Math.cos(la) * Math.cos(decl) * Math.cos(dl)));
      const score = elev >= 8 ? 70 - Math.abs(elev - 32) : elev;
      scored.push({ lm, score, elev });
    }
    scored.sort((a, b) => b.score - a.score);
    // Pick randomly among the top sunlit / golden-hour Tier-1 cities (never repeating back-to-back)
    const sunlitPool = scored.filter((s) => s.elev >= 8).slice(0, 5);
    const pool = sunlitPool.length > 0 ? sunlitPool : scored.slice(0, 3);
    let lastId = '';
    try {
      lastId = sessionStorage.getItem('solaris.lastFlySpawn') ?? '';
    } catch {
      /* ignore storage errors */
    }
    const filtered = pool.length > 1 ? pool.filter((s) => s.lm.id !== lastId) : pool;
    const chosen = filtered[Math.floor(Math.random() * filtered.length)] ?? pool[0];
    // Optional direct landmark URL parameter (e.g. /fly/?landmark=earth-everest-procedural or ?landmark=earth-everest)
    let paramLm: Landmark | undefined;
    try {
      const qId = new URLSearchParams(window.location.search).get('landmark');
      if (qId) paramLm = getLandmark(qId);
    } catch {
      /* ignore URL parsing errors */
    }
    const best = paramLm ?? chosen?.lm;
    if (best?.id === EVEREST_PROCEDURAL_ID) {
      this.setProceduralEverestMode(true);
      // Crisp National Geographic raking afternoon Himalayan sunlight (~14:15 NPT = 08:30 UTC):
      // illuminates SW Face, Yellow Band, Khumbu Icefall & North Face with zero glare behind the jet!
      const curNow = new Date(this.clock.getUtcMs());
      const hUtc = curNow.getUTCHours() + curNow.getUTCMinutes() / 60;
      const nepalLocalH = (hUtc + 5.75) % 24;
      if (nepalLocalH < 8.5 || nepalLocalH > 16.5) {
        const dayStart = Date.UTC(curNow.getUTCFullYear(), curNow.getUTCMonth(), curNow.getUTCDate(), 8, 30, 0);
        this.clock.setUtcMs(dayStart);
      }
    }
    if (best && !paramLm) {
      try {
        sessionStorage.setItem('solaris.lastFlySpawn', best.id);
      } catch {
        /* ignore storage errors */
      }
    }
    this.flySpawnStartedAt = performance.now();
    this.flyCrispSince = 0;
    this.flyFallbackSettledSince = 0;
    if ((!best || best.body === 'Earth') && !this.proceduralEverestMode) {
      this.syncPhotorealConcurrency();
      this.prewarmPhotoreal();
    }
    this.enterJet(best);
    this.jet.hold = true;
    // Kick off spawn-region DEM only when NOT in standalone zero-API Procedural Everest mode
    if (best && !this.proceduralEverestMode) {
      void earthElevation.ensure(best.lat - 0.04, best.lon - 0.04, best.lat + 0.04, best.lon + 0.04, 13, -60);
      void earthElevation.ensure(best.lat - 0.18, best.lon - 0.18, best.lat + 0.18, best.lon + 0.18, 10, 0);
    }
    // Dev-mode deterministic Everest vantage & comparison helper (fast scripted QA without manual flight)
    if (import.meta.env.DEV) {
      (window as unknown as Record<string, unknown>).__solarisEverest = {
        vantages: EVEREST_VANTAGES,
        ready: () => ({
          ready: Boolean(this.everestProcedural?.ready),
          active: Boolean(this.everestProcedural?.active),
          proceduralMode: this.proceduralEverestMode,
          jetActive: this.jet.active,
        }),
        setProcedural: (on: boolean) => {
          this.setProceduralEverestMode(on);
          const lm = getLandmark(on ? EVEREST_PROCEDURAL_ID : 'earth-everest');
          if (lm && this.jet.active) this.jet.flyNowToLandmark(lm);
          this.updatePhotoreal();
          return { proceduralMode: this.proceduralEverestMode, ready: Boolean(this.everestProcedural?.ready) };
        },
        vantage: (idx: number, view: 'chase' | 'cockpit' | 'flyby' = 'chase', sunHourUtc = 8.5) => {
          const v = EVEREST_VANTAGES[Math.max(0, Math.min(EVEREST_VANTAGES.length - 1, idx))];
          const d = new Date(this.clock.getUtcMs());
          const h = Math.floor(sunHourUtc);
          const m = Math.round((sunHourUtc - h) * 60);
          this.clock.setUtcMs(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m, 0));
          this.jet.view = view;
          this.jet.teleportToPose(v.lat, v.lon, v.mslKm, v.headingDeg, v.pitchDeg, v.speedMps ?? 200, true);
          this.jet.update(0.001, performance.now() * 0.001, this.cameraRig.camera, this.container.clientWidth, this.container.clientHeight, this.jetToScreen);
          this.updatePhotoreal();
          return { vantage: v.id, label: v.label, view, proceduralMode: this.proceduralEverestMode, ready: Boolean(this.everestProcedural?.ready) };
        },
      };
    }
    this.jet.update(0.001, performance.now() * 0.001, this.cameraRig.camera, this.container.clientWidth, this.container.clientHeight, this.jetToScreen);
    this.syncFlightBodyVisibility();
    this.explorer.update(best?.body ?? 'Earth', this.cameraRig.camera, this.renderer.domElement.height);
    this.updatePhotoreal();
    return best ? { name: best.name, lat: best.lat, lon: best.lon } : null;
  }

  /** How far the fly page's loading has got: the aircraft, and Earth tiles (Google 3D or ArcGIS/EOX SurfaceTileLayer). */
  public flyReadiness(): {
    jet: boolean;
    aircraft: boolean;
    tilesPending: number;
    tilesVisible: number;
    detailedTiles: number;
    source: 'photoreal' | 'surface' | 'none';
    spawnTilesReady: boolean;
    warmupDone: boolean;
  } {
    const warmupDone =
      !this.flyMode ||
      !this.preloaderStreamingOnly ||
      (this.preloaderWorldWarmed &&
        this.preloaderSkyProbeWarmed &&
        this.preloaderJetShaderWarmed &&
        this.preloaderLensWarmupCount >= 2);
    // Standalone Zero-API 1:1 Procedural Everest readiness: zero Google API dependency!
    if (this.proceduralEverestMode) {
      const ready = Boolean(this.everestProcedural?.ready);
      return {
        jet: this.jet.active,
        aircraft: this.jet.aircraftReady,
        tilesPending: ready ? 0 : 1,
        tilesVisible: ready ? 36 : 0,
        detailedTiles: ready ? 24 : 0,
        source: 'surface',
        spawnTilesReady: ready,
        warmupDone,
      };
    }
    const onEarth =
      !this.jet.active ||
      !this.jet.telemetry.nearest ||
      this.jet.telemetry.nearest === 'Earth';
    const hasPhotoreal = onEarth && !!this.photoreal && !this.photoreal.isDegraded;
    if (hasPhotoreal) {
      const p = this.photoreal!;
      const st = (p.tiles as unknown as { stats?: object } | undefined)?.stats as
        | { queued?: number; downloading?: number; parsing?: number; visible?: number }
        | undefined;
      const networkPending = st ? (st.queued ?? 0) + (st.downloading ?? 0) + (st.parsing ?? 0) : 0;
      const pendingUploads = p.pendingTextureUploads;
      const tilesPending = networkPending + pendingUploads;

      let visibleCount = 0;
      let solidCityTiles = 0;
      let mountainCoverage = 0;
      let minVisibleGeomErr = Infinity;
      for (const tile of p.tiles.visibleTiles as Set<{ geometricError?: number; engineData?: { scene?: THREE.Object3D } }>) {
        const tileScene = tile.engineData?.scene;
        if (tileScene && !tileScene.visible) continue;
        visibleCount++;
        if (Number.isFinite(tile.geometricError)) {
          const err = tile.geometricError!;
          if (err < minVisibleGeomErr) minVisibleGeomErr = err;
          if (err <= 64) solidCityTiles++;
          if (err <= 1024) mountainCoverage++;
        }
      }
      const tilesVisible = Math.max(st?.visible ?? 0, visibleCount);
      const rawDetailedTiles = p.detailedTilesVisible;
      const localCoverage = p.localCoverageCount;
      const now = performance.now();
      const elapsedMs = this.flySpawnStartedAt > 0 ? now - this.flySpawnStartedAt : 0;
      const isCompact =
        typeof window !== 'undefined' && (window.innerWidth < 820 || window.innerHeight < 480);

      const targetVisible = isCompact ? 10 : 12;
      const targetLocal = isCompact ? 6 : 8;
      const targetDetailed = isCompact ? 4 : 6;
      const targetMinErr = isCompact ? 56 : 48;
      const uploadsDrained = pendingUploads <= 6;

      // Primary crisp skyline gate aligned with PhotorealEarth's progressive blanket ramp:
      // unlocks ENGAGE in ~3-4s once a solid 3D foreground skyline blankets the viewport
      // while finer 16 m building passes continue sharpening seamlessly over the next second.
      const skylineCrisp =
        tilesVisible >= targetVisible &&
        localCoverage >= targetLocal &&
        (rawDetailedTiles >= targetDetailed || solidCityTiles >= targetDetailed + 2) &&
        minVisibleGeomErr <= targetMinErr &&
        uploadsDrained;

      if (skylineCrisp) {
        this.flyCrispSince ||= now;
      } else {
        this.flyCrispSince = 0;
      }

      const crispReady =
        skylineCrisp &&
        ((rawDetailedTiles >= targetDetailed + 4 && pendingUploads <= 3) ||
          (networkPending <= 8 && pendingUploads <= 3) ||
          now - this.flyCrispSince >= 120);

      // Non-dense Earth fallback (mountains like Everest/Fuji/Matterhorn, deserts, rural terrain
      // where Google serves terrain meshes without dense <= 36 m city photogrammetry):
      // unlocks cleanly once the tileset converges or after a 2.4 s + 250 ms regional settle.
      const regionalCovered =
        tilesVisible >= (isCompact ? 8 : 10) &&
        mountainCoverage >= (isCompact ? 5 : 6) &&
        minVisibleGeomErr <= 512 &&
        uploadsDrained;

      if (regionalCovered && (networkPending <= 10 || elapsedMs >= 2200)) {
        this.flyFallbackSettledSince ||= now;
      } else {
        this.flyFallbackSettledSince = 0;
      }

      const tilesetConverged =
        tilesVisible >= 8 &&
        networkPending === 0 &&
        pendingUploads === 0 &&
        (mountainCoverage >= 4 || elapsedMs >= 1400);

      const nonDenseReady =
        tilesetConverged ||
        (regionalCovered && elapsedMs >= 2400 && now - this.flyFallbackSettledSince >= 250);

      const spawnTilesReady = crispReady || nonDenseReady;
      // Reflect GPU-uploaded readiness in reported detailedTiles so App.tsx never reveals
      // before decoded tile textures finish draining to the GPU.
      const detailedTiles = uploadsDrained
        ? rawDetailedTiles
        : Math.max(0, rawDetailedTiles - Math.ceil(pendingUploads / 2));

      return {
        jet: this.jet.active,
        aircraft: this.jet.aircraftReady,
        tilesPending,
        tilesVisible,
        detailedTiles,
        source: 'photoreal',
        spawnTilesReady,
        warmupDone,
      };
    }
    const layer = this.explorer.getStatus().layer;
    if (layer) {
      const tilesPending = layer.inFlight + layer.queued;
      const tilesVisible = layer.drawn;
      const detailedTiles = layer.deepestLevel >= 8 ? Math.max(layer.drawn, 8) : layer.drawn;
      const spawnTilesReady =
        (layer.drawn >= 4 && layer.deepestLevel >= 8) ||
        (layer.drawn > 0 && tilesPending === 0) ||
        layer.state === 'ready' ||
        layer.state === 'unavailable';
      return {
        jet: this.jet.active,
        aircraft: this.jet.aircraftReady,
        tilesPending,
        tilesVisible,
        detailedTiles,
        source: 'surface',
        spawnTilesReady,
        warmupDone,
      };
    }
    return {
      jet: this.jet.active,
      aircraft: this.jet.aircraftReady,
      tilesPending: 0,
      tilesVisible: 0,
      detailedTiles: 0,
      source: 'none',
      spawnTilesReady: false,
      warmupDone,
    };
  }

  public isJetActive(): boolean {
    return this.jet.active;
  }

  private resetPreloaderWarmup(): void {
    this.preloaderWarmupTicks = 0;
    this.preloaderLastWarmTick = -10;
    this.preloaderWorldWarmed = false;
    this.preloaderSkyProbeWarmed = false;
    this.preloaderSkyProbeClean = false;
    this.preloaderJetTexturesUploaded = false;
    this.preloaderTexUploadTicks = 0;
    this.preloaderJetQueueBuilt = false;
    this.preloaderJetCompileQueue.length = 0;
    this.preloaderJetCompileDoneTick = -1;
    this.preloaderJetShaderWarmed = false;
    this.preloaderLensWarmupCount = 0;
  }

  /**
   * True only when `tex` has backed pixel data ready for GPU upload (never null/loading images
   * or WebGLRenderTarget textures, preventing Three.js "no image data found" warnings).
   */
  private static hasReadyTextureImage(tex: THREE.Texture | null | undefined): tex is THREE.Texture {
    if (!tex) return false;
    if ((tex as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture === true) return false;
    if ((tex as THREE.CompressedTexture).isCompressedTexture) {
      return Array.isArray(tex.mipmaps) && tex.mipmaps.length > 0;
    }
    const img = tex.image as
      | {
          width?: number;
          height?: number;
          naturalWidth?: number;
          naturalHeight?: number;
          complete?: boolean;
          data?: ArrayLike<number> | null;
        }
      | Array<
          | {
              width?: number;
              height?: number;
              naturalWidth?: number;
              naturalHeight?: number;
              complete?: boolean;
              data?: ArrayLike<number> | null;
            }
          | null
          | undefined
        >
      | null
      | undefined;
    if (!img) return false;
    if (Array.isArray(img)) {
      if (img.length === 0) return false;
      return img.every((face) => {
        if (!face) return false;
        if ('complete' in face && face.complete === false) return false;
        if ('data' in face) {
          if (!face.data || (typeof face.data.length === 'number' && face.data.length === 0)) return false;
          return (face.width ?? 0) > 0 && (face.height ?? 0) > 0;
        }
        const w = face.naturalWidth ?? face.width;
        const h = face.naturalHeight ?? face.height;
        return (w === undefined || w > 0) && (h === undefined || h > 0);
      });
    }
    if ('complete' in img && img.complete === false) return false;
    if ('data' in img) {
      if (!img.data || (typeof img.data.length === 'number' && img.data.length === 0)) return false;
      return (img.width ?? 0) > 0 && (img.height ?? 0) > 0;
    }
    if (typeof img.naturalWidth === 'number') {
      return img.naturalWidth > 0 && (img.naturalHeight ?? 0) > 0;
    }
    if (typeof img.width === 'number' || typeof img.height === 'number') {
      return (img.width ?? 0) > 0 && (img.height ?? 0) > 0;
    }
    return true;
  }

  /**
   * Idempotently bootstrap Google 3D Tiles (`root.json`) and pre-compile `solaris-photoreal-earth-v4`
   * against LensPipeline's active HDR render target. Strictly invoked ONLY when entering Earth flight
   * or approaching Earth below 3500 km — NEVER on `/` Observatory startup or non-Earth worlds.
   */
  private prewarmPhotoreal(): void {
    const p = this.photoreal;
    if (!p || this.disposed || this.proceduralEverestMode) return;
    p.prewarmSession();
    if (!this.photorealShaderWarmed) {
      const prevTarget = this.renderer.getRenderTarget();
      let kickedOff = false;
      try {
        this.renderer.setRenderTarget(this.lens.sceneTarget());
        const warmupPromise = prewarmPhotorealShader(
          this.renderer,
          this.cameraRig.camera,
          this.scene,
          p.getLightMaterialHook(),
          this.gate,
        );
        kickedOff = true;
        this.photorealShaderWarmed = true;
        void warmupPromise
          .then((ok) => {
            if (!ok && !this.disposed) this.photorealShaderWarmed = false;
          })
          .catch(() => {
            if (!this.disposed) this.photorealShaderWarmed = false;
          });
      } catch {
        if (!this.disposed) this.photorealShaderWarmed = false;
      } finally {
        this.renderer.setRenderTarget(prevTarget);
      }
      if (!kickedOff && !this.disposed) this.photorealShaderWarmed = false;
    }
  }

  private withFloatingOrigin(fn: () => void): void {
    const cam = this.cameraRig.camera;
    const o = this.renderOrigin.copy(cam.position);
    this.scene.position.copy(o).negate();
    SUN_WORLD.value.copy(this.scene.position);
    cam.position.set(0, 0, 0);
    cam.updateMatrixWorld();
    try {
      fn();
    } finally {
      this.scene.position.set(0, 0, 0);
      SUN_WORLD.value.set(0, 0, 0);
      cam.position.copy(o);
      cam.updateMatrixWorld();
      // Picking and HUD projections between frames read world matrices: restore them unshifted
      this.scene.updateMatrixWorld();
    }
  }

  /** Capture 1 face (or 6 on cold prime) of the 128x128 Sky-Probe PMREM IBL inside floating origin. */
  private updateSkyProbeOnce(forceExcludeAllExtra = false): void {
    const jt = this.jet.telemetry;
    const earthBundle = this.planetBundles.get('Earth');
    const kmPerUnit = earthBundle
      ? earthBundle.definition.physical.meanRadiusKm / Math.max(1e-4, earthBundle.visualRadius)
      : KM_PER_UNIT;
    const altUnits = Math.max(1e-5, jt.altKm / Math.max(1e-4, kmPerUnit));
    this.skyProbeSunDir.copy(SUN_WORLD.value);
    if (this.skyProbeSunDir.lengthSq() > 1e-8) this.skyProbeSunDir.normalize();
    else this.skyProbeSunDir.set(0, 1, 0);
    if (jt.nearest === 'Earth' && earthBundle) {
      earthBundle.bodyGroup.getWorldPosition(this.skyProbeUp).negate();
      if (this.skyProbeUp.lengthSq() > 1e-8) this.skyProbeUp.normalize();
      else this.skyProbeUp.set(0, 1, 0);
    } else {
      this.skyProbeUp.set(0, 1, 0);
    }
    const inAir = jt.airDensity > 0.02;
    const cloudCover = this.lens.clouds.enabled ? Math.min(1, Math.max(0.25, this.lens.clouds.layer?.cover ?? 0.45)) : 0;
    this.skyProbeExclude.length = 0;
    this.skyProbeExclude.push(
      this.photoreal?.tiles.group,
      this.terrain?.group,
      this.city?.group,
      this.surfaceCover?.group,
      this.explorer.getActiveLayerGroup(),
      this.everestProcedural?.group,
      this.jetSunDisc,
      this.asteroidBelt.mesh,
      this.orbitLinesGroup,
    );
    // Exclude 41k Hipparcos stars, Sgr A* / external galaxy, and distant non-Earth/non-Sun planets
    // during daylight capture or preloader warmup so outer-system shaders never compile during /fly/ boot.
    if (forceExcludeAllExtra || (inAir && this.jet.sunElevation > -0.02)) {
      this.skyProbeExclude.push(this.starfield.group);
      if (this.skyProbePlanetBundleCount !== this.planetBundles.size) {
        this.skyProbeNonEarthGroups.length = 0;
        for (const [name, bundle] of this.planetBundles) {
          if (name !== 'Earth' && name !== 'Sun') this.skyProbeNonEarthGroups.push(bundle.bodyGroup);
        }
        this.skyProbePlanetBundleCount = this.planetBundles.size;
      }
      for (let i = 0; i < this.skyProbeNonEarthGroups.length; i++) {
        this.skyProbeExclude.push(this.skyProbeNonEarthGroups[i]);
      }
    }
    // Temporarily swap Earth's 590k-tri fineGlobe back to coarseGlobe during 128x128 cube capture (50x faster!)
    const swappedFine = Boolean(earthBundle && this.coarseGlobe && earthBundle.surfaceMesh.geometry === this.fineGlobe);
    if (swappedFine && earthBundle && this.coarseGlobe) {
      earthBundle.surfaceMesh.geometry = this.coarseGlobe;
    }
    try {
      this.skyProbe.update(
        this.renderer,
        this.scene,
        this.jet.overlayScene,
        altUnits,
        this.skyProbeSunDir,
        this.skyProbeUp,
        this.jet.sunElevation,
        inAir,
        cloudCover,
        this.skyProbeExclude,
      );
    } finally {
      if (swappedFine && earthBundle && this.fineGlobe) {
        earthBundle.surfaceMesh.geometry = this.fineGlobe;
      }
    }
  }

  /**
   * Incremental, crash-proof background shader & texture warmup while hidden behind FlyPreloader
   * (`preloaderStreamingOnly === true`):
   *  - Stage 0: Active visible Earth/Sun/JetSky world meshes (never outer planets or Sgr A*)
   *  - Stage 1: SkyProbeIBL prime ONCE so `overlayScene.environment` becomes final CubeUV PMREM
   *  - Stage 2: Visible chase-view jet meshes in tiny 3-mesh slices (compiled ONCE against PMREM!)
   *  - Stage 3: 4 paced `LensPipeline` warmup ticks (spaced 4 frames apart under `gate.mode = 'hide'`)
   *             followed by clean post-compile PMREM capture, then 0 post-processing until reveal.
   */
  private pumpPreloaderWarmup(timeSec: number): void {
    this.preloaderWarmupTicks++;
    if (this.renderer.getContext?.()?.isContextLost?.()) return;

    // Upload decoded airframe textures quickly within preloader's generous upload budget (8 tex/tick)
    // BEFORE Stage 2/3 run so CompileGate never hides 265 jet meshes waiting on unuploaded maps.
    if (this.jet.active && this.jet.aircraftReady && !this.preloaderJetTexturesUploaded) {
      this.preloaderTexUploadTicks++;
      let pendingCount = 0;
      const seen = new Set<THREE.Texture>();
      const tryTex = (v: unknown): void => {
        if (!(v instanceof THREE.Texture) || seen.has(v)) return;
        seen.add(v);
        if (!SolarSystemScene.hasReadyTextureImage(v) || v.version === 0) return;
        const props = this.renderer.properties.get(v) as { __version?: number } | undefined;
        if (props?.__version !== undefined) return;
        if (!this.gate.tryUploadTexture(v)) pendingCount++;
      };
      const botPoolRoot = this.jet.bots?.pool.root ?? null;
      const walkTex = (o: THREE.Object3D): void => {
        if (o === botPoolRoot || o.name === 'solaris-bot-traffic-pool') return;
        const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
        const mats = !m ? [] : Array.isArray(m) ? m : [m];
        for (const mat of mats) {
          const rec = mat as unknown as Record<string, unknown>;
          for (const key in rec) tryTex(rec[key]);
          const uniforms = (mat as THREE.ShaderMaterial).uniforms;
          if (uniforms) {
            for (const u of Object.values(uniforms)) {
              const val = u?.value as unknown;
              if (val instanceof THREE.Texture) tryTex(val);
              else if (Array.isArray(val)) for (const x of val) tryTex(x);
            }
          }
        }
        for (let i = 0; i < o.children.length; i++) walkTex(o.children[i]);
      };
      walkTex(this.jet.overlayScene);
      if (pendingCount === 0 || this.preloaderTexUploadTicks >= 12) {
        this.preloaderJetTexturesUploaded = true;
      }
    }

    if (!this.jet.active) return;

    // Stage 0: Compile ONLY active visible Earth-flight world essentials (never hidden outer worlds)
    if (!this.preloaderWorldWarmed && this.preloaderWarmupTicks >= 2) {
      const earth = this.planetBundles.get('Earth');
      const sun = this.planetBundles.get('Sun');
      const targets = [
        earth?.surfaceMesh,
        earth?.cloudMesh,
        earth?.atmosphereMesh,
        sun?.surfaceMesh,
        this.jetSky?.mesh,
        this.jetSunDisc,
      ];
      const prevTarget = this.renderer.getRenderTarget();
      try {
        this.renderer.setRenderTarget(this.lens.sceneTarget());
        for (const obj of targets) {
          if (!obj || !obj.visible) continue;
          try {
            this.renderer.compile(obj, this.cameraRig.camera, this.scene);
          } catch {
            /* non-fatal: CompileGate handles any material that requires live draw state */
          }
        }
        this.preloaderWorldWarmed = true;
      } catch {
        /* retry on a subsequent tick */
      } finally {
        this.renderer.setRenderTarget(prevTarget);
      }
      this.preloaderLastWarmTick = this.preloaderWarmupTicks;
      return;
    }

    // Stage 1: Prime SkyProbeIBL ONCE (2 ticks after Stage 0 so Earth + JetSky shaders have linked)
    // so overlayScene.environment holds the final clean CubeUV PMREM BEFORE Stage 2 compiles jet PBR.
    if (
      this.preloaderWorldWarmed &&
      !this.preloaderSkyProbeWarmed &&
      this.preloaderWarmupTicks >= this.preloaderLastWarmTick + 2
    ) {
      const prevGateMode = this.gate.mode;
      if (prevGateMode === 'hold') this.gate.mode = 'hide';
      try {
        this.withFloatingOrigin(() => {
          this.updateSkyProbeOnce(true);
        });
        this.preloaderSkyProbeWarmed = this.skyProbe.isPrimed();
        this.preloaderSkyProbeClean = this.preloaderSkyProbeWarmed;
      } catch {
        /* retry cleanly if GPU context was transiently busy */
      } finally {
        this.gate.mode = prevGateMode;
      }
      this.preloaderLastWarmTick = this.preloaderWarmupTicks;
      return;
    }

    // Stage 2: Compile unique visible chase-view jet material variants (8/tick) once airframe
    // textures are uploaded, then yield 2 ticks for KHR_parallel_shader_compile link completion.
    if (
      this.preloaderSkyProbeWarmed &&
      this.jet.aircraftReady &&
      this.preloaderJetTexturesUploaded &&
      !this.preloaderJetShaderWarmed
    ) {
      if (!this.preloaderJetQueueBuilt) {
        this.preloaderJetQueueBuilt = true;
        this.preloaderJetCompileQueue.length = 0;
        const botPoolRoot = this.jet.bots?.pool.root ?? null;
        const seenVariants = new Set<string>();
        const walkJet = (o: THREE.Object3D): void => {
          if (!o.visible || o === botPoolRoot || o.name === 'solaris-bot-traffic-pool') return;
          const mesh = o as THREE.Mesh;
          if (mesh.isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || (o as THREE.Sprite).isSprite) {
            const mat = mesh.material as THREE.Material | THREE.Material[] | undefined;
            if (mat) {
              const mats = Array.isArray(mat) ? mat : [mat];
              const g = mesh.geometry;
              const geoSig = g
                ? `${g.getAttribute('normal') ? 1 : 0}${g.getAttribute('tangent') ? 1 : 0}${g.getAttribute('uv') ? 1 : 0}${g.getAttribute('color') ? 1 : 0}`
                : '0';
              const objSig = `${geoSig}|${o.receiveShadow ? 1 : 0}|${(o as THREE.InstancedMesh).isInstancedMesh ? 1 : 0}`;
              let hasNew = false;
              for (const m of mats) {
                if (this.gate.hasCompiledProgramKey(m, o)) continue;
                const vKey = `${m.id}|${objSig}`;
                if (!seenVariants.has(vKey)) {
                  seenVariants.add(vKey);
                  hasNew = true;
                }
              }
              if (hasNew) this.preloaderJetCompileQueue.push(o);
            }
          }
          for (let i = 0; i < o.children.length; i++) walkJet(o.children[i]);
        };
        walkJet(this.jet.overlayScene);
      }
      if (this.preloaderJetCompileQueue.length > 0) {
        const prevTarget = this.renderer.getRenderTarget();
        try {
          this.renderer.setRenderTarget(this.lens.sceneTarget());
          let compiled = 0;
          while (compiled < 8 && this.preloaderJetCompileQueue.length > 0) {
            const obj = this.preloaderJetCompileQueue.shift()!;
            try {
              this.renderer.compile(obj, this.jet.overlayCamera, this.jet.overlayScene);
            } catch {
              /* CompileGate safely defers any individual mesh that cannot pre-compile */
            }
            compiled++;
          }
        } catch {
          /* non-fatal */
        } finally {
          this.renderer.setRenderTarget(prevTarget);
        }
        if (this.preloaderJetCompileQueue.length === 0) {
          this.preloaderJetCompileDoneTick = this.preloaderWarmupTicks;
        }
        this.preloaderLastWarmTick = this.preloaderWarmupTicks;
        return;
      }
      // Give KHR_parallel_shader_compile 2 ticks to finish worker-thread linking before Stage 3 draw
      if (this.preloaderJetCompileDoneTick < 0) {
        this.preloaderJetCompileDoneTick = this.preloaderWarmupTicks;
      }
      if (this.preloaderWarmupTicks >= this.preloaderJetCompileDoneTick + 2) {
        this.preloaderJetShaderWarmed = true;
      }
      this.preloaderLastWarmTick = this.preloaderWarmupTicks;
      return;
    }

    // Stage 3: Run 2 paced LensPipeline warmup ticks under gate='hide' so CloudSea, Bloom,
    // Exposure, Grade, Lens, CAS, and ShadowRig depth shaders warm cleanly before ENGAGE unlock.
    if (
      this.preloaderJetShaderWarmed &&
      this.preloaderLensWarmupCount < 2 &&
      this.preloaderWarmupTicks >= this.preloaderLastWarmTick + 1
    ) {
      this.orbitLinesGroup.visible = false;
      for (const l of this.moonOrbitLines.values()) l.visible = false;
      this.starfield.setConstellationsVisible(false);
      const prevGateMode = this.gate.mode;
      this.gate.mode = 'hide';
      try {
        this.withFloatingOrigin(() => {
          this.renderLensWithPacedShadows(timeSec);
        });
      } catch {
        /* non-fatal: reveal frames will retry safely under CompileGate */
      } finally {
        this.gate.mode = prevGateMode;
      }
      this.preloaderLensWarmupCount++;
      this.preloaderLastWarmTick = this.preloaderWarmupTicks;
    }
  }

  /**
   * Lateral surface distance (km) along Earth between the current camera sub-point and
   * `(targetLat, targetLon)`. Returns `Infinity` when far from Earth (> 4000 km) or unavailable.
   */
  private earthLateralDistanceKm(targetLat: number, targetLon: number): number {
    const earth = this.planetBundles.get('Earth');
    if (!earth) return Infinity;
    const cam = this.cameraRig.camera;
    const centre = earth.bodyGroup.getWorldPosition(this.hiResTmp);
    const kmPerUnit = earth.definition.physical.meanRadiusKm / Math.max(1e-6, earth.visualRadius);
    const altKm = (cam.position.distanceTo(centre) - earth.visualRadius) * kmPerUnit;
    if (altKm > 4000) return Infinity;
    earth.surfaceMesh.updateWorldMatrix(true, false);
    const local = earth.surfaceMesh.worldToLocal(this.earthCamLocalTmp.copy(cam.position));
    const cur = bodyLocalToLatLon('Earth', local.x, local.y, local.z);
    const lat1 = THREE.MathUtils.degToRad(cur.lat);
    const lat2 = THREE.MathUtils.degToRad(targetLat);
    const dLat = lat2 - lat1;
    const dLon = THREE.MathUtils.degToRad(targetLon - cur.lon);
    const a =
      Math.sin(dLat * 0.5) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon * 0.5) ** 2;
    return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(Math.max(0, a))));
  }

  /**
   * Forward discrete teleport priority bursts cleanly to `PhotorealEarth.triggerTeleportPriorityBurst`,
   * passing `{ forceCancel }` so smooth orbital descents never self-abort in-flight tiles.
   */
  private triggerPhotorealTeleportBurst(durationMs = 1200, forceCancel = true): void {
    const p = this.photoreal;
    if (!p) return;
    const fn = p.triggerTeleportPriorityBurst as (
      durationMs?: number,
      opts?: { forceCancel?: boolean },
    ) => void;
    fn.call(p, durationMs, { forceCancel });
  }

  /**
   * Balance active airframe `.glb` download (separate `solaris-assets.pages.dev` HTTP/2 origin) with
   * Google 3D Tiles (`tile.googleapis.com`): run 8 concurrent tile streams while `!aircraftReady`,
   * then unlock to 12 immediately once `jet.aircraftReady` flips true.
   */
  private syncPhotorealConcurrency(): void {
    const p = this.photoreal;
    if (!p) return;
    const maxConcurrent = this.jet?.aircraftReady ? 12 : 8;
    p.resilience.setMaxConcurrent(maxConcurrent);
    p.setDownloadConcurrencyCap(maxConcurrent);
  }

  private static angleDeltaDeg(a: number, b: number): number {
    let d = (a - b) % 360;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    return Math.abs(d);
  }

  /**
   * Hide ~490 sub-pixel outer Solar System moons and distant dwarf bodies during low atmospheric
   * jet flight (`altKm < 1500`) so `worldScene` and `CompileGate` never track hundreds of invisible
   * distant globes; restored cleanly when climbing into space or exiting jet mode.
   */
  private syncFlightBodyVisibility(): void {
    const shouldHide =
      this.jet.active &&
      !this.surface.isActive() &&
      !this.hangarStudio.isActive() &&
      this.jet.telemetry.altKm < 1500;
    if (!shouldHide) {
      if (this.flightDistantBodiesHidden) this.restoreFlightHiddenBodies();
      return;
    }
    const nearestBody = this.jet.telemetry.nearest || 'Earth';
    const targetBody = this.jet.target || '';
    const keepKey = `${nearestBody}|${targetBody}`;
    if (this.flightDistantBodiesHidden && this.flightHiddenKey === keepKey) return;

    this.restoreFlightHiddenBodies();
    const nearestParent = this.planetBundles.get(nearestBody)?.definition.parentName ?? null;
    for (const [name, bundle] of this.planetBundles) {
      const def = bundle.definition;
      const keep =
        name === nearestBody ||
        name === targetBody ||
        SolarSystemScene.FLIGHT_VISIBLE_PLANETS.has(name) ||
        (nearestBody === 'Earth' && name === 'Moon') ||
        (def.parentName === nearestBody && !def.minor) ||
        (nearestParent !== null &&
          (name === nearestParent || (def.parentName === nearestParent && !def.minor)));
      if (!keep && bundle.bodyGroup.visible) {
        bundle.bodyGroup.visible = false;
        this.flightHiddenBodies.push(bundle.bodyGroup);
      }
    }
    this.flightDistantBodiesHidden = true;
    this.flightHiddenKey = keepKey;
  }

  /** Restore every outer moon / distant body hidden during low atmospheric flight. */
  private restoreFlightHiddenBodies(): void {
    if (this.flightHiddenBodies.length > 0) {
      for (let i = 0; i < this.flightHiddenBodies.length; i++) {
        this.flightHiddenBodies[i].visible = true;
      }
      this.flightHiddenBodies.length = 0;
    }
    this.flightDistantBodiesHidden = false;
    this.flightHiddenKey = '';
  }

  /**
   * Optimize `solaris-bot-traffic-pool` meshes inside `jet.overlayScene`:
   * - Enforce `castShadow = false` & `receiveShadow = false` on all bot aircraft meshes so distant
   *   bots never enter the player jet's 48 m Cascade 0 shadow pass.
   * - Enable `frustumCulled = true` (with valid bounding spheres) on full-poly GLB bot meshes so
   *   off-screen/behind-camera bots never burn vertex/draw-call budget.
   * - Distance LOD: show sculpted full-poly GLB within 450 m (formation/dogfight); beyond 450 m
   *   swap cleanly to the matching Solaris livery procedural airframe (`~1K` tris vs `200K–560K`).
   */
  private syncBotTrafficOverlayPerf(): void {
    const poolRoot =
      this.jet.bots?.pool.root ?? this.jet.overlayScene.getObjectByName('solaris-bot-traffic-pool');
    if (!poolRoot) return;

    let glbMeshSig = poolRoot.children.length;
    for (let i = 1; i < poolRoot.children.length; i++) {
      const container = poolRoot.children[i];
      if (!container || container.children.length < 2) continue;
      const glbGroup = container.children[0]?.children[1];
      if (glbGroup) glbMeshSig += glbGroup.children.length * 17;
    }
    if (glbMeshSig !== this.botPoolMeshSig) {
      this.botPoolMeshSig = glbMeshSig;
      poolRoot.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
      });
      for (let i = 1; i < poolRoot.children.length; i++) {
        const container = poolRoot.children[i];
        if (!container || container.children.length < 2) continue;
        const glbGroup = container.children[0]?.children[1];
        if (!glbGroup) continue;
        for (const child of glbGroup.children) {
          const mesh = child as THREE.Mesh;
          if (!mesh.isMesh) continue;
          if (mesh.geometry) {
            if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
            const bs = mesh.geometry.boundingSphere;
            if (bs && Number.isFinite(bs.radius) && bs.radius > 0) {
              mesh.frustumCulled = true;
            }
          }
        }
      }
    }

    const maxGlbDistSq = 450 * 450;
    for (let i = 1; i < poolRoot.children.length; i++) {
      const container = poolRoot.children[i];
      if (!container || !container.visible || container.children.length < 2) continue;
      const rigGroup = container.children[0];
      if (!rigGroup || rigGroup.children.length < 2) continue;
      const procGroup = rigGroup.children[0];
      const glbGroup = rigGroup.children[1];
      if (glbGroup.children.length === 0) continue;
      const useHighPolyGlb = container.position.lengthSq() <= maxGlbDistSq;
      glbGroup.visible = useHighPolyGlb;
      procGroup.visible = !useHighPolyGlb;
    }
  }

  /**
   * Tune overlay AO, bot traffic LOD, and Cascaded Shadow Map update cadence for >= 55 FPS flight:
   * - Exterior chase/flyby (`interiorW <= 0.15`): disable `OverlayAOPass` (GTAO), eliminating the
   *   duplicate overlayScene render + full-screen 12-tap GTAO / 8-tap denoise while preserving
   *   2048² Vogel-Disk PCSS shadows and baked PBR cavity AO on the airframe.
   * - Cockpit/GoPro (`interiorW > 0.15`) & Hangar: keep `OverlayAOPass` enabled per `perf.aoEnabled`.
   * - Flight ShadowRig: keep all 3 cascades `castShadow = true` (zero shader recompiles), extend
   *   Cascade 0 split to 48 m so 100% of the aircraft stays in razor-sharp 2048² Cascade 0, pace
   *   Cascade 0 to 30 Hz during steady exterior chase (60 Hz on sharp turns/cockpit, locking
   *   `uShadowMatrix0` on skipped frames for zero shadow swim), gate Cascade 1 to wide fly-by, and
   *   render Cascade 2 once on allocation (0 ms thereafter in flight).
   */
  private syncFlightOverlayPerf(): boolean {
    const aoPass = (this.lens as unknown as { aoPass?: { enabled: boolean } | null }).aoPass;
    if (this.hangarStudio.isActive()) {
      if (aoPass) aoPass.enabled = perf.aoEnabled;
      return true;
    }
    if (!this.jet.active) {
      return Boolean(this.shadowRig);
    }
    this.syncBotTrafficOverlayPerf();

    const jt = this.jet.telemetry;
    const interiorW = this.jet.landing ? 0 : (jt.interiorWeight ?? ((jt.view === 'cockpit' || jt.view === 'gopro') ? 1 : 0));
    if (aoPass) {
      aoPass.enabled = interiorW > 0.15 && perf.aoEnabled;
    }

    const jetRig = this.jet.getShadowRig();
    if (!jetRig || !jetRig.isEnabled()) {
      return Boolean(this.shadowRig);
    }

    // Keep 100% of the player aircraft in tight 2048² Cascade 0 (centered on jetRel, 28 m box)
    // across cockpit, GoPro, and chase views so Cascade 1 only activates on wide fly-by shots (> 30 m).
    const uniforms = jetRig.getUniforms();
    const splits = uniforms.uShadowSplits.value;
    if (splits.x < 48) splits.x = 48;

    const cascades = jetRig.getCascades();
    const c0 = cascades[0];
    const c1 = cascades[1];
    const c2 = cascades[2];

    this.flightShadowFrame++;
    const sharpTurn =
      SolarSystemScene.angleDeltaDeg(jt.rollDeg, this.lastShadowRollDeg) > 1.8 ||
      SolarSystemScene.angleDeltaDeg(jt.pitchDeg, this.lastShadowPitchDeg) > 1.8 ||
      SolarSystemScene.angleDeltaDeg(jt.headingDeg, this.lastShadowHeadingDeg) > 1.8 ||
      c0.snappedCenter.distanceToSquared(this.lastShadowCenter) > 0.35 * 0.35;

    const c0Need =
      !c0.light.shadow.map ||
      !this.lastRenderedC0Valid ||
      (this.jet.hold
        ? this.flightShadowFrame % 8 === 0
        : interiorW > 0.15 || sharpTurn || this.flightShadowFrame % 2 === 0);

    // Cascade 0 blend starts at 48 * (1 - 0.14) = 41.28 m; only update Cascade 1 when aircraft nose can reach it
    const jetDistM = c0.snappedCenter.length();
    const c1Need =
      !c1.light.shadow.map ||
      (!this.jet.hold &&
        interiorW <= 0.35 &&
        jetDistM + 11 >= 40.5 &&
        (sharpTurn || this.flightShadowFrame % 2 === 0));
    // Flight overlayScene has no terrain at 160–1200 m: allocate Cascade 2 once, then 0 ms/frame forever
    const c2Need = !c2.light.shadow.map;

    if (c0Need) {
      this.lastRenderedC0Matrix.copy(uniforms.uShadowMatrix0.value);
      this.lastRenderedC0Valid = true;
      this.lastShadowCenter.copy(c0.snappedCenter);
      this.lastShadowRollDeg = jt.rollDeg;
      this.lastShadowPitchDeg = jt.pitchDeg;
      this.lastShadowHeadingDeg = jt.headingDeg;
    } else if (this.lastRenderedC0Valid) {
      uniforms.uShadowMatrix0.value.copy(this.lastRenderedC0Matrix);
      c0.light.shadow.matrix.copy(this.lastRenderedC0Matrix);
    }

    c0.light.shadow.autoUpdate = false;
    c1.light.shadow.autoUpdate = false;
    c2.light.shadow.autoUpdate = false;
    c0.light.shadow.needsUpdate = c0Need;
    c1.light.shadow.needsUpdate = c1Need;
    c2.light.shadow.needsUpdate = c2Need;

    return c0Need || c1Need || c2Need || Boolean(this.shadowRig);
  }

  /**
   * Render `LensPipeline` with single-shot shadow map updates per frame so `OverlayAOPass`
   * (`GTAOPass.renderOverride`) NEVER re-renders shadow cascades a second time per frame.
   */
  private renderLensWithPacedShadows(timeSec: number): void {
    if (!this.jet.active && !this.hangarStudio.isActive()) {
      this.lens.render(timeSec);
      return;
    }
    const needShadows = this.syncFlightOverlayPerf();
    const savedShadowAuto = this.renderer.shadowMap.autoUpdate;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = needShadows;
    try {
      this.lens.render(timeSec);
    } finally {
      this.renderer.shadowMap.autoUpdate = savedShadowAuto;
    }
  }

  /**
   * Draw with a floating origin (see RenderOrigin.ts): the camera is moved to (0, 0, 0) and the
   * scene shifted the other way for the duration of the draw, then everything is put back.
   */
  private renderFrame(timeSec: number): void {
    if (this.preloaderStreamingOnly) {
      this.wasPreloaderStreamingOnly = true;
      // Keep CompileGate texture uploads (generous 8 tex / 34M px budget while hidden behind
      // FlyPreloader so airframe PBR maps upload in 2-3 frames instead of choking at hide's 2/frame)
      // & staggered shader warmup running while skipping full 60 FPS hidden post-processing draws.
      this.gate.beginFrame(10, 8, 34_000_000);
      TexturePipeline.getInstance().flushPendingUploads(this.renderer, (tex) => this.gate.tryUploadTexture(tex));
      this.pumpPreloaderWarmup(timeSec);
      return;
    }
    if (this.wasPreloaderStreamingOnly) {
      this.wasPreloaderStreamingOnly = false;
      this.lens.resetTemporalHistory();
      if (!this.preloaderSkyProbeClean || !this.skyProbe.isPrimed()) {
        this.skyProbe.invalidate();
        this.skyProbeFrameCounter = 0;
      }
    }
    this.gate.beginFrame(this.gate.mode === 'hold' ? 8 : 2.5);
    // Commit at most one queued hi-res/deferred texture swap per frame within the shared GPU budget.
    if (this.gate.mode !== 'hold') {
      TexturePipeline.getInstance().flushPendingUploads(this.renderer, (tex) => this.gate.tryUploadTexture(tex));
    }
    if (this.jet.active || this.surface.isActive() || this.hangarStudio.isActive()) {
      this.orbitLinesGroup.visible = false;
      for (const l of this.moonOrbitLines.values()) l.visible = false;
      this.starfield.setConstellationsVisible(false);
    }
    const cam = this.cameraRig.camera;
    this.withFloatingOrigin(() => {
      // Optical Sun projection for space orbit / surface view (jet & hangar handle their own above)
      if (!this.jet.active && !this.hangarStudio.isActive()) {
        const lenSq = SUN_WORLD.value.lengthSq();
        if (lenSq > 0.01 && this.selectedBody.name !== 'Sagittarius A*') {
          cam.getWorldDirection(this.tmpZ);
          this.tmpY.copy(SUN_WORLD.value).normalize();
          const sunFwd = this.tmpZ.dot(this.tmpY);
          if (sunFwd > 0.15) {
            this.tmpX.copy(SUN_WORLD.value).project(cam);
            const strength = THREE.MathUtils.smoothstep(sunFwd, 0.15, 0.55) * (this.selectedBody.name === 'Sun' ? 0.95 : 0.80);
            this.lens.setOpticalSun(this.tmpX.x, this.tmpX.y, strength);
          } else {
            this.lens.setOpticalSun(0, 0, 0);
          }
        } else {
          this.lens.setOpticalSun(0, 0, 0);
        }
      }
      // The jet's reflections: paced 128x128 HalfFloat Sky-Probe PMREM IBL drives overlayScene.environment;
      // only run jet.captureEnvironment() when cockpit/GoPro interior is visible (live mirrors & MFDs),
      // avoiding redundant full-world cubemap captures + GroundCover readPixels during exterior flight.
      if (this.jet.active) {
        const jt = this.jet.telemetry;
        const interiorW = this.jet.landing ? 0 : (jt.interiorWeight ?? ((jt.view === 'cockpit' || jt.view === 'gopro') ? 1 : 0));
        if (!this.jetTransitionActive && interiorW > 0.12) {
          if (this.jetEnvFrame++ % 2 === 0) {
            this.jet.captureEnvironment(this.renderer, this.scene);
          }
          this.jetHadCockpitEnv = true;
        } else if (this.jetHadCockpitEnv) {
          this.jetHadCockpitEnv = false;
          this.photoreal?.setTreeShadow(null, null);
        }
        const needPrime = !this.skyProbe.isPrimed();
        const skyProbeStride = perf.tier === 'high' ? 6 : perf.tier === 'medium' ? 8 : 12;
        const dueForFace = needPrime || (!this.jetTransitionActive && (this.skyProbeFrameCounter % skyProbeStride === 0));
        this.skyProbeFrameCounter++;
        if (dueForFace) {
          this.updateSkyProbeOnce(false);
        }
      } else if (this.surface.isActive()) this.updateSurfaceCover();
      else this.surfaceCover?.setVisible(false);
      this.renderLensWithPacedShadows(timeSec);
    });
  }

  private viewState: HudViewState = {
    quaternion: new THREE.Quaternion(),
    velocity: new THREE.Vector3(),
    toSun: new THREE.Vector3(),
    target: { x: 0, y: 0, r: 0, visible: false },
    transit: null,
    route: null,
    shipKm: [0, 0, 0],
    heading: [1, 0],
    bodies: [],
  };
  private route: FlightRoute | null = null;
  private horizon: HorizonView | null = null;

  /** Lazily unlock deep-space assets (outer planets, asteroids, comets, nebulae, spacecraft glTFs). */
  private hydrateDeepSpace(): void {
    if (this.deepSpaceHydrated || this.disposed) return;
    this.deepSpaceHydrated = true;
    TexturePipeline.getInstance().setDeferredNonEssential(false);
    GltfModelBank.setBackgroundDeferred(false);
    this.asteroidBelt.ensureLoaded();
    this.starfield.nebulae.load(this.renderer);
  }

  /**
   * Pay first-use costs before the user moves.
   * In `/fly/` mode, ONLY critical flight essentials (active jet preload + Earth/Sun maps + active
   * shaders) block cold start; deep-space asteroids, comets, nebulae, outer planets, and orbital
   * spacecraft hydrate lazily after take-off / orbital climb so `/fly/` starts in under 5 seconds.
   */
  public async warmUp(onProgress: (fraction: number, stage: string) => void): Promise<void> {
    if (this.flyMode) {
      // Kick off the active airframe glTF download immediately in parallel with Earth's 2K textures
      this.jet.preload();
      onProgress(0.12, 'Loading Earth maps & airframe');

      const earthBundle = this.planetBundles.get('Earth');
      const earthUniforms = (earthBundle?.surfaceMesh.material as THREE.ShaderMaterial | undefined)?.uniforms;
      const earthDay = (earthUniforms?.dayMap?.value ?? null) as THREE.Texture | null;
      const earthReady = () => Boolean(earthDay?.image);

      // 1. Wait briefly for Earth's day map (capped at 300 ms) so startFlyPage() begins streaming
      // Google 3D Tiles and the airframe glTF IMMEDIATELY instead of stalling 15-20s on shaders!
      await new Promise<void>((resolve) => {
        const started = performance.now();
        const tick = () => {
          const t = Math.min(1, (performance.now() - started) / 300);
          if (earthReady() || t >= 1 || this.disposed) return resolve();
          onProgress(0.15 + 0.55 * Math.max(t, this.textureFraction), 'Loading Earth surface maps');
          setTimeout(tick, 30);
        };
        tick();
      });
      if (this.disposed) return;

      // 2. Skip blocking full-Solar-System `compileAsync` in `/fly/`: CompileGate compiles only
      // the active Earth + Jet + 3D Tile shaders smoothly behind FlyPreloader while tiles stream!
      onProgress(0.88, 'Uploading Earth textures');
      const toUpload = new Set<THREE.Texture>();
      for (const name of ['Earth', 'Sun']) {
        const b = this.planetBundles.get(name);
        if (!b) continue;
        b.bodyGroup.traverse((o) => {
          const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
          const mats = Array.isArray(m) ? m : m ? [m] : [];
          for (const mat of mats) {
            const rec = mat as unknown as Record<string, unknown>;
            for (const key of ['map', 'normalMap', 'emissiveMap']) {
              const t = rec[key];
              if (t instanceof THREE.Texture && SolarSystemScene.hasReadyTextureImage(t)) toUpload.add(t);
            }
            const uniforms = (mat as THREE.ShaderMaterial).uniforms;
            if (uniforms) {
              for (const u of Object.values(uniforms)) {
                if (u && u.value instanceof THREE.Texture && SolarSystemScene.hasReadyTextureImage(u.value)) {
                  toUpload.add(u.value);
                }
              }
            }
          }
        });
      }
      let frameStart = performance.now();
      for (const t of toUpload) {
        if (this.disposed) return;
        if (SolarSystemScene.hasReadyTextureImage(t)) this.renderer.initTexture(t);
        if (performance.now() - frameStart >= 6) {
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
          frameStart = performance.now();
        }
      }
      onProgress(1, 'Ready');
      return;
    }

    const bh = this.starfield.externalGalaxy.sagittariusAStar;
    const diskTex = this.starfield.externalGalaxy.prepareAssets();
    this.horizon ??= new HorizonView(bh);

    // 1. Textures (0 → 70 %): follow the default loading manager until it drains (or 10 s cap)
    onProgress(0.02, 'Reading JPL ephemerides');
    await new Promise<void>((resolve) => {
      const started = performance.now();
      const tick = () => {
        const t = Math.min(1, (performance.now() - started) / 10000);
        if ((diskTex.image && this.textureFraction >= 0.999) || t >= 1 || this.disposed) return resolve();
        onProgress(0.05 + 0.6 * Math.max(t, this.textureFraction), 'Loading NASA surface maps');
        setTimeout(tick, 100);
      };
      tick();
    });

    if (this.disposed) return;
    // 2. Shaders (70 → 95 %)
    onProgress(0.72, 'Compiling the relativistic ray tracer');
    const galaxy = this.starfield.externalGalaxy.group;
    const hidden: THREE.Object3D[] = [];
    const reveal = (o: THREE.Object3D | null | undefined) => {
      o?.traverse((c) => {
        if (!c.visible) {
          c.visible = true;
          hidden.push(c);
        }
      });
    };
    reveal(galaxy);
    reveal(bh.group);
    reveal(this.starfield.milkyWay?.group);
    const camera = this.cameraRig.camera;
    // Programs depend on the output target (colour space, float type): compile for the half-float
    // target the lens pipeline renders the scene into, and for the screen (the clean lens)
    const previous = this.renderer.getRenderTarget();
    for (const target of [this.lens.sceneTarget(), null]) {
      this.renderer.setRenderTarget(target);
      try {
        await this.renderer.compileAsync(this.scene, camera);
      } catch {
        try {
          this.renderer.compile(this.scene, camera);
        } catch {
          /* ignore non-fatal warmup fallback errors */
        }
      }
    }
    this.renderer.setRenderTarget(previous);
    for (const o of hidden) o.visible = false;

    // 3. Upload the large textures now in budgeted slices (6 ms/frame) rather than on first sight
    onProgress(0.96, 'Resolving the Milky Way');
    const toUpload = new Set<THREE.Texture>();
    this.scene.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      const mats = Array.isArray(m) ? m : m ? [m] : [];
      for (const mat of mats) {
        const rec = mat as unknown as Record<string, unknown>;
        for (const key of ['map', 'normalMap', 'emissiveMap']) {
          const t = rec[key];
          if (t instanceof THREE.Texture && SolarSystemScene.hasReadyTextureImage(t)) toUpload.add(t);
        }
        const uniforms = (mat as THREE.ShaderMaterial).uniforms;
        if (uniforms) {
          for (const u of Object.values(uniforms)) {
            if (u && u.value instanceof THREE.Texture && SolarSystemScene.hasReadyTextureImage(u.value)) {
              toUpload.add(u.value);
            }
          }
        }
      }
    });
    let uploaded = 0;
    let sliceStart = performance.now();
    for (const t of toUpload) {
      // A scene thrown away while loading (React's development double mount) stops here
      if (this.disposed) return;
      if (SolarSystemScene.hasReadyTextureImage(t)) this.renderer.initTexture(t);
      uploaded++;
      if (performance.now() - sliceStart >= 6) {
        onProgress(0.96 + 0.04 * (uploaded / Math.max(1, toUpload.size)), 'Resolving the Milky Way');
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        sliceStart = performance.now();
      }
    }
    onProgress(1, 'Ready');
    // The nebulae and background small-body glTFs load asynchronously after the opening settles
    this.starfield.nebulae.load(this.renderer);
    this.deepSpaceUnlockTimer = window.setTimeout(() => {
      this.deepSpaceUnlockTimer = null;
      if (!this.disposed) {
        this.deepSpaceHydrated = true;
        GltfModelBank.setBackgroundDeferred(false);
      }
    }, 1500);
    // The jet's airframe loads in the background so it is ready if the user enters Jet Mode
    this.jet.preload();
    // Back in the cockpit after a reload for a new world scale (the jet HUD's Scale button)
    let resume: string | null = null;
    try {
      resume = sessionStorage.getItem(JET_RESUME_KEY);
      sessionStorage.removeItem(JET_RESUME_KEY);
    } catch {
      resume = null;
    }
    if (resume !== null) {
      window.setTimeout(() => {
        this.enterJet();
        if (resume) this.jet.setTarget(resume);
      }, 1500);
    }
  }

  private textureFraction = 0;

  /** Stand on a world beside Sgr A* and watch it over the horizon (only from the black hole). */
  public enterHorizonView(): boolean {
    if (this.selectedBody.name !== 'Sagittarius A*' || this.cameraRig.getTransit()) return false;
    if (this.surface.isActive()) this.exitSurface(false);
    const bh = this.starfield.externalGalaxy.sagittariusAStar;
    this.horizon ??= new HorizonView(bh);
    this.cameraRig.suspended = true;
    this.horizon.enter(this.cameraRig.camera, this.renderer.domElement);
    return true;
  }

  public exitHorizonView(fly: boolean = true): void {
    if (!this.horizon?.active) return;
    this.horizon.exit();
    this.cameraRig.suspended = false;
    this.cameraRig.syncFromCamera();
    if (fly) this.cameraRig.focusCinematic(this.starfield.externalGalaxy.sagittariusAStar.group, 180.0, 'Sagittarius A*', 2600);
  }
  private tmpProject = new THREE.Vector3();
  private tmpLook = new THREE.Vector3();

  /**
   * Per-frame camera state for HUD instruments that animate at display rate (attitude scope,
   * target lock, transit bar). Returns the same object every call; read it, don't keep it.
   */
  public getViewState(): HudViewState {
    const cam = this.cameraRig.camera;
    const v = this.viewState;
    v.quaternion.copy(cam.quaternion);
    v.velocity.copy(this.cameraRig.getVelocity());
    v.toSun.copy(cam.position).negate();
    v.transit = this.cameraRig.getTransit();
    v.route = this.route;

    // Where the observer is in the real system: on the route during a flight, else at the subject
    const here = this.bodyPositionKm(this.selectedBody.name);
    if (v.transit && this.route && this.route.to === this.selectedBody.name) {
      const p = v.transit.progress;
      const e = p * p * p * (p * (p * 6 - 15) + 10);
      for (let i = 0; i < 3; i++) v.shipKm[i] = this.route.fromKm[i] + (here[i] - this.route.fromKm[i]) * e;
    } else {
      v.shipKm[0] = here[0];
      v.shipKm[1] = here[1];
      v.shipKm[2] = here[2];
    }
    cam.getWorldDirection(this.tmpLook);
    v.heading[0] = this.tmpLook.x;
    v.heading[1] = -this.tmpLook.z;

    if (v.bodies.length === 0) {
      for (const b of CatalogueManager.getAllBodies()) {
        if (b.category !== 'planet' && b.category !== 'dwarf_planet') continue;
        v.bodies.push({ name: b.name, x: 0, y: 0, aAU: b.orbit.semiMajorAxisAU, color: b.physical.colorHex || '#ffffff' });
      }
    }
    for (const b of v.bodies) {
      const st = this.latestPhysicalStates.get(b.name);
      if (st) {
        b.x = st.positionKm[0];
        b.y = st.positionKm[1];
      }
    }

    // Screen footprint of the focused body, for the lock brackets
    const anchor = this.cameraRig.subjectAnchor;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const dist = cam.position.distanceTo(anchor);
    this.tmpProject.copy(anchor).project(cam);
    const inFront = this.tmpProject.z < 1 && this.tmpProject.z > -1;
    const radius = this.cameraRig.focusedRadius;
    const angular = dist > radius ? Math.asin(Math.min(1, radius / dist)) : Math.PI / 2;
    const pxPerRad = h / 2 / Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    v.target.x = (this.tmpProject.x * 0.5 + 0.5) * w;
    v.target.y = (-this.tmpProject.y * 0.5 + 0.5) * h;
    v.target.r = Math.tan(angular) * pxPerRad;
    v.target.visible = inFront && !this.surface.isActive() && this.cameraRig.focusedObject !== null;
    return v;
  }

  public jumpToScale(domain: 'planetary' | 'inner_system' | 'outer_system' | 'interstellar' | 'galactic' | 'sgr_a'): void {
    this.endNebulaVisit();
    if (domain === 'sgr_a') {
      this.selectBody('Sagittarius A*');
      return;
    }
    this.cameraRig.jumpToScale(domain);
  }

  private dispatchTelemetry(): void {
    const selectedState = this.latestPhysicalStates.get(this.selectedBody.name);

    // Physical distance and speed directly from authoritative state
    let physicalDistKm = selectedState?.distanceKm || this.selectedBody.orbit.semiMajorAxisKm;
    let physicalSpeedKmS = selectedState?.speedKmPerSec || 0;

    // Authoritative black hole parameters for Sgr A*
    if (this.selectedBody.id === 'sagittarius_a_star' || this.selectedBody.name === 'Sagittarius A*') {
      physicalDistKm = 2.553e17; // ~26,990 ly (8.277 kpc) from Sun
      physicalSpeedKmS = 122400; // ~0.408 c at ISCO (innermost stable circular orbit)
    }

    // Camera look bearings
    const lookDir = new THREE.Vector3();
    this.cameraRig.camera.getWorldDirection(lookDir);
    const azimuth = Math.atan2(lookDir.x, lookDir.z) * THREE.MathUtils.RAD2DEG;
    const elevation = Math.asin(lookDir.y) * THREE.MathUtils.RAD2DEG;

    const scaleMetric = this.cameraRig.getObserverScaleMetric();
    const travelSpeed = this.cameraRig.getTravelSpeed();

    const targetInfo: SelectedTargetInfo = {
      id: this.selectedBody.id,
      name: this.selectedBody.name,
      category: this.selectedBody.category,
      parentId: this.selectedBody.parentId,
      parentName: this.selectedBody.parentName,
      distanceKm: physicalDistKm,
      apparentSpeedKmS: physicalSpeedKmS,
      radiusKm: this.selectedBody.physical.meanRadiusKm,
      orbitalPeriodDays: this.selectedBody.orbit.orbitalPeriodDays,
      axialTiltDeg: this.selectedBody.physical.axialTiltDeg || 0,
      colorHex: this.selectedBody.physical.colorHex || '#ffffff',
    };

    this.onTelemetryUpdate!({
      speedKmS: physicalSpeedKmS,
      lookAzimuthDeg: Math.round(azimuth),
      lookElevationDeg: Math.round(elevation),
      activeTarget: targetInfo,
      timeScale: this.clock.timeMultiplier,
      julianDate: this.clock.getJulianDate(),
      utcIso: this.clock.getIsoString(),
      isPaused: this.clock.isPaused,
      constellationsVisible: this.starfield.areConstellationsVisible(),
      asteroidBeltVisible: this.asteroidBelt.isVisible(),
      orbitsVisible: this.orbitLinesGroup.visible,
      observerScaleMetric: this.surface.isActive()
        ? (() => {
            const km = this.surface.getStatus()?.eyeHeightKm ?? 0;
            return `ON SURFACE · EYE ${km >= 1 ? `${km.toFixed(0)} KM` : `${(km * 1000).toFixed(0)} M`}`;
          })()
        : scaleMetric.formatted,
      observerDomain: scaleMetric.domain,
      travelSpeed: Math.round(travelSpeed),
      cameraDistance: Math.round(scaleMetric.distance),
      lensProfile: this.lens.profile.name,
      bloomGain: this.lens.getBloomGain(),
      explorer: this.explorer.getStatus(),
      surface: this.surface.getStatus(),
      horizonView: !!this.horizon?.active,
      nebula: this.visiting ? { name: this.visiting.spec.name, title: this.visiting.spec.title, blurb: this.visiting.spec.blurb } : null,
      horizon: this.horizon?.active ? this.horizon.getStatus() : null,
      lightFromEarthSec: (() => {
        if (this.selectedBody.name === 'Earth') return null;
        const a = this.bodyPositionKm('Earth');
        const b = this.bodyPositionKm(this.selectedBody.name);
        return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) / 299792.458;
      })(),
      route: this.route,
    });
  }

  /**
   * Low-altitude Earth pipeline: runs 3D cities, physical Rayleigh sky, volumetric clouds,
   * night illumination, fine fallback globe, and standing avatar whenever near Earth — even when
   * Google Photorealistic 3D Tiles (`VITE_GOOGLE_MAPS_API_KEY`) is absent (`this.photoreal === null`).
   */
  private updatePhotoreal(): void {
    const p = this.photoreal;
    const earth = this.planetBundles.get('Earth');
    if (!earth) return;
    const cam = this.cameraRig.camera;
    const centre = earth.bodyGroup.getWorldPosition(this.hiResTmp);
    if (this.hangarStudio.isActive()) {
      if (p) p.tiles.group.visible = false;
      if (this.city) this.city.group.visible = false;
      if (this.jetSky) this.jetSky.mesh.visible = false;
      if (this.jetSunDisc) this.jetSunDisc.visible = false;
      this.earthClouds?.hide();
      this.setFineGlobe(earth, false);
      if (earth.atmosphereMesh) earth.atmosphereMesh.visible = true;
      this.updateNightLight(earth, cam.position, centre);
      return;
    }
    const kmPerUnit = earth.definition.physical.meanRadiusKm / earth.visualRadius;
    const altKm = (cam.position.distanceTo(centre) - earth.visualRadius) * kmPerUnit;
    const deepLand = this.surface.isActive() && !!this.surface.getStatus()?.deepTime;
    const speedKmS = this.jet.active ? this.jet.telemetry.speedMps / 1000 : 0;
    const utcMs = this.clock.getUtcMs();
    const nowDate = new Date(utcMs);
    const startOfYearMs = Date.UTC(nowDate.getUTCFullYear(), 0, 0);
    const dayOfYearNow = p ? p.dayOfYearNow : Math.max(1, Math.min(366, (utcMs - startOfYearMs) / 86400000));

    if (p) {
      p.setTime(utcMs, performance.now() * 0.001);
      // Flying or standing on the ground, Earth is lit by the real Sun (the explorer's even daylight
      // is for inspecting the night side from orbit; it left night lit like noon in the jet)
      if (this.jet.active || this.surface.isActive()) p.setDaylight(0);
      const preloading = this.jet.active && this.jet.hold;
      p.setPrefetchPaused(preloading);
      p.setPreloading(preloading);
      if (this.jet.active) this.syncPhotorealConcurrency();
    }

    this.updateJetSky(earth, altKm);

    // Standalone Zero-API 1:1 Procedural Mount Everest mode (strictly isolated from untouched `earth-everest`)
    const camLocalEarth = earth.surfaceMesh.worldToLocal(this.earthCamLocalTmp.copy(cam.position));
    const camLl = bodyLocalToLatLon('Earth', camLocalEarth.x, camLocalEarth.y, camLocalEarth.z);
    if (
      this.proceduralEverestMode &&
      altKm < 120 &&
      EverestProceduralRegion.distanceFromSummitKm(camLl.lat, camLl.lon) > EVEREST_ACTIVE_RADIUS_KM
    ) {
      this.setProceduralEverestMode(false);
    }
    const everestProcOn = this.proceduralEverestMode && altKm < 120 && !deepLand && !this.deepTimeHideGround;
    if (everestProcOn || this.everestProcedural) {
      if (everestProcOn) {
        this.everestProcedural ??= new EverestProceduralRegion();
        this.everestProcedural.attach(earth.surfaceMesh);
      }
      const kmTrueEv = 6378.137 / earth.visualRadius;
      const sunLocalEv = earth.surfaceMesh.worldToLocal(this.nightTmp.sun.set(0, 0, 0));
      this.everestProcedural!.update(
        everestProcOn,
        kmTrueEv,
        Math.max(0, altKm),
        p?.air.haze ?? 1,
        dayOfYearNow,
        sunLocalEv,
        performance.now() * 0.001,
      );
    }

    // Suppress flat pale-grey ProceduralCity placeholder boxes whenever Google 3D Tiles are active
    // and healthy on Earth (only fall back to ProceduralCity if PhotorealEarth is absent/degraded).
    const photorealHealthy = Boolean(p && !p.isDegraded);
    if (everestProcOn || this.proceduralEverestMode || photorealHealthy) {
      if (this.city) this.city.group.visible = false;
    } else {
      this.updateCity(earth, altKm);
    }

    // Begin Earth 3D tile warm-up on orbital approach below 3500 km (never burning root.json in deep space)
    const onEarthSurface = this.surface.isActive() ? this.surface.getLocation()?.body === 'Earth' : altKm < 3500;
    const photorealEnabled = onEarthSurface && !deepLand && !this.deepTimeHideGround && !everestProcOn;
    if (p) {
      if (photorealEnabled) {
        this.prewarmPhotoreal();
      }
      // Safety net: catch ONLY true sudden low-altitude lateral surface teleports (> 40 km
      // single-frame lateral hop while already below 40 km) and NEVER self-abort smooth animated
      // orbital descents (`focusSurfacePoint` / `flyToLandmark` / `cameraRig.getTransit()`).
      const cameraInTransit = !this.jet.active && Boolean(this.cameraRig.getTransit());
      const inTransit = this.jet.active && this.jet.telemetry.transitKm > 0;
      if (photorealEnabled && !cameraInTransit && !inTransit && altKm < 40) {
        if (this.lastEarthCamValid && this.lastEarthAltKm < 40) {
          const jumpKm = camLocalEarth.distanceTo(this.lastEarthCamLocal) * 6378.137;
          if (jumpKm > 40) {
            this.triggerPhotorealTeleportBurst(1200, true);
          }
        }
        this.lastEarthCamLocal.copy(camLocalEarth);
        this.lastEarthAltKm = altKm;
        this.lastEarthCamValid = true;
      } else {
        this.lastEarthCamValid = false;
        this.lastEarthAltKm = altKm;
      }
      if (this.wasJetInTransit && !inTransit && photorealEnabled) {
        this.triggerPhotorealTeleportBurst(1200, true);
      }
      this.wasJetInTransit = inTransit;

      p.update(cam, this.renderer, photorealEnabled, altKm, speedKmS);
      // Never pop p.tiles.group.visible off/on across orbital descent altitudes (zero 60 km flash);
      // PhotorealEarth.holder.visible tracks active tiles and suppresses giant >8192 m skirts below 20 km.
      p.tiles.group.visible = !everestProcOn;
    }

    let renderedPhotoTiles = 0;
    if (p && p.showing && !everestProcOn) {
      for (const tile of p.tiles.visibleTiles as Set<{ geometricError?: number; engineData?: { scene?: THREE.Object3D } }>) {
        const tileScene = tile.engineData?.scene;
        if (!tileScene || tileScene.visible) renderedPhotoTiles++;
      }
    }
    const photoShowingActive = renderedPhotoTiles > 0;
    const earthUnderlayActive =
      photoShowingActive || (photorealEnabled && p !== null && !p.isDegraded && altKm < 400);
    this.photoHasRenderedTiles = photoShowingActive;

    // Coordinate PlanetaryExplorer + SurfaceTileLayer seamlessly:
    // Keep SurfaceTileLayer active in -80 m depth-biased (+2, +4 polygonOffset) satellite underlay
    // mode beneath Google 3D Tiles so peripheral / mid-distance / teleport gaps ALWAYS show real
    // ArcGIS/EOX satellite imagery instead of bare blurry 2K base-globe void.
    this.explorer.photorealEarth = earthUnderlayActive;
    // Sync real-Sun lighting and atmospheric aerial haze onto Earth SurfaceTileLayer during jet flight
    // so the satellite safety floor matches Google 3D Tiles seamlessly across day/golden-hour/night.
    if (this.jet.active && !this.surface.isActive()) {
      const jetOverEarth = this.jet.telemetry.nearest === 'Earth' && altKm < 80;
      if (jetOverEarth) {
        const sunElev = this.jet.sunElevation;
        const sunUp = THREE.MathUtils.smoothstep(sunElev, -0.10, 0.14);
        const warm =
          (1 - THREE.MathUtils.smoothstep(sunElev, 0.04, 0.35)) *
          THREE.MathUtils.smoothstep(sunElev, -0.08, 0.04);
        this.jetGroundLight.sunTint[0] = 1.0;
        this.jetGroundLight.sunTint[1] = 1.0 - 0.18 * warm;
        this.jetGroundLight.sunTint[2] = 1.0 - 0.38 * warm;
        this.jetGroundLight.ambient = 0.03 + 0.22 * sunUp;
        const airFade = 1 - THREE.MathUtils.smoothstep(altKm, 25, 70);
        const dayK = 0.03 + 0.97 * sunUp;
        this.jetGroundHaze.color.setRGB(
          THREE.MathUtils.lerp(0.50, 0.88, warm) * dayK,
          THREE.MathUtils.lerp(0.66, 0.56, warm) * dayK,
          THREE.MathUtils.lerp(0.86, 0.34, warm) * dayK,
        );
        this.jetGroundHaze.density = (1 / 65) * (p?.air.haze ?? 1) * kmPerUnit * airFade;
        this.explorer.groundLight = this.jetGroundLight;
        this.explorer.groundHaze = this.jetGroundHaze;
      } else {
        this.explorer.groundLight = null;
        this.explorer.groundHaze = null;
      }
    }
    // The globe stays drawn under tiles as fallback. When Google 3D Tiles are active, smoothly sink
    // 300 m so sea level tiles and the -80 m satellite underlay never z-fight the ellipsoid.
    const meshMat = earth.surfaceMesh.material as THREE.ShaderMaterial;
    meshMat.visible = true;
    meshMat.depthWrite = true;
    // Under tiles, a 384x192 fine sphere stands in for the coarse 96x64 globe (4x lighter than 768x384).
    this.setFineGlobe(earth, (earthUnderlayActive || this.jet.active || this.surface.isActive() || altKm < 250) && altKm < 400);
    const targetSink = earthUnderlayActive ? 1 : 0;
    this.earthSinkBlend += (targetSink - this.earthSinkBlend) * (targetSink > this.earthSinkBlend ? 0.25 : 0.15);
    if (Math.abs(targetSink - this.earthSinkBlend) < 0.005) this.earthSinkBlend = targetSink;
    if (meshMat.uniforms?.uSink) {
      meshMat.uniforms.uSink.value = this.earthSinkBlend * (0.3 / earth.definition.physical.meanRadiusKm);
    }
    if (meshMat.uniforms?.uNearAir) {
      const air = p?.air;
      meshMat.uniforms.uNearAir.value = earthUnderlayActive ? 1 - THREE.MathUtils.smoothstep(altKm, 40, 80) : 0;
      if (air) {
        meshMat.uniforms.uAirKmPerUnit.value = air.kmPerUnit;
        meshMat.uniforms.uAirCamAltKm.value = air.camAltKm;
        meshMat.uniforms.uAirHaze.value = air.haze;
      }
    }
    this.updateNightLight(earth, cam.position, centre);
    // You, standing a few steps ahead in the look-up view (see Avatar)
    {
      const st = this.surface.isActive() ? this.surface.getStatus() : null;
      const on = !!st && st.body === 'Earth' && this.avatarOn && st.eyeHeightKm < 0.01;
      if (on || this.avatar) {
        this.avatar ??= new Avatar();
        const up = this.coverTmp.up.subVectors(cam.position, centre).normalize();
        const sunUp = -cam.position.clone().normalize().dot(up);
        this.avatar.update(on, earth.surfaceMesh, cam.position, cam.getWorldDirection(this.coverTmp.sun), st?.eyeHeightKm ?? 0.0017, sunUp, performance.now() / 1000);
      }
    }
    // Keep SurfaceTileLayer's -80 m depth-biased satellite safety floor VISIBLE beneath Google 3D
    // Tiles whenever satellite imagery is available (eliminating floating skyscrapers over blurry 2K
    // void and bare olive-green ProceduralTerrain patches). Only fall back to ProceduralTerrain when
    // SurfaceTileLayer is explicitly 'unavailable'.
    {
      const layerState = this.explorer.getStatus().layer?.state;
      const surfaceUnavailable = layerState === 'unavailable';
      const on =
        !everestProcOn &&
        photoShowingActive &&
        surfaceUnavailable &&
        (this.jet.active || (this.surface.isActive() ? this.surface.getLocation()?.body === 'Earth' : true)) &&
        altKm < 400 &&
        !deepLand &&
        !this.deepTimeHideGround;
      if (on || this.terrain) {
        this.terrain ??= new ProceduralTerrain();
        this.terrain.attach(earth.surfaceMesh);
        const dayMap = (meshMat.uniforms?.dayMap?.value ?? null) as THREE.Texture | null;
        this.terrain.setMaps(dayMap);
        this.terrain.setTileOffset(this.jet.active ? this.jet.tileGroundOffsetKm : null);
        const kmTrue = 6378.137 / earth.visualRadius;
        const sunLocal = earth.surfaceMesh.worldToLocal(this.nightTmp.sun.set(0, 0, 0));
        this.terrain.update(
          on,
          camLl.lat,
          camLl.lon,
          Math.max(0.05, altKm),
          { kmPerUnit: kmTrue, camAltKm: Math.max(0, altKm), haze: p?.air.haze ?? 1 },
          dayOfYearNow,
          sunLocal,
        );
      }
      const proceduralActive = (on && altKm < 45) || everestProcOn;
      this.explorer.proceduralGround = proceduralActive;
      const viewingEarth =
        this.explorer.getStatus().body === 'Earth' ||
        (this.jet.active && this.jet.telemetry.nearest === 'Earth') ||
        (this.surface.isActive() && this.surface.getLocation()?.body === 'Earth');
      this.explorer.hideGround = this.deepTimeHideGround || (viewingEarth && proceduralActive);
    }
    if (earth.atmosphereMesh) {
      const lowPhoto = (photoShowingActive || everestProcOn) && altKm < 60;
      earth.atmosphereMesh.renderOrder = lowPhoto ? 0.95 : 3;
      (earth.atmosphereMesh.material as THREE.Material).transparent = true;
    }
  }

  private terrain: ProceduralTerrain | null = null;
  private everestProcedural: EverestProceduralRegion | null = null;
  public proceduralEverestMode = false;
  private avatar: Avatar | null = null;
  /** Whether the person stands in front in the look-up view (on by default). */
  public avatarOn = true;
  /** Trees and their shadows round you, standing on Earth (the jet keeps its own set). */
  private surfaceCover: GroundCover | null = null;
  private readonly coverTmp = { up: new THREE.Vector3(), centre: new THREE.Vector3(), sun: new THREE.Vector3() };

  /**
   * Standing on Earth over Google's tiles: the same planted trees as low in the jet (GroundCover:
   * real 3D conifers and broadleaves where the photographs show woods and parks, in the season of
   * the place, swaying, casting their shadows), so the ground round you is a park or a wood and
   * not the photographs' melted blobs. Run inside the floating-origin draw (camera at the origin),
   * where metre-sized work keeps its precision.
   */
  private updateSurfaceCover(): void {
    const st = this.surface.getStatus();
    const earth = this.planetBundles.get('Earth');
    const photo = this.photoreal;
    if (!st || st.body !== 'Earth' || !earth || !photo?.showing || perf.tier === 'low' || st.eyeHeightKm > 1.2) {
      this.surfaceCover?.setVisible(false);
      photo?.setTreeShadow(null, null);
      return;
    }
    const t = this.coverTmp;
    earth.bodyGroup.getWorldPosition(t.centre);
    t.up.copy(t.centre).negate().normalize();
    const gc = (this.surfaceCover ??= new GroundCover());
    const surf = earth.surfaceMesh;
    gc.attach(surf);
    gc.setVisible(true);
    gc.setSeason(photo.dayOfYearNow, st.lat, performance.now() / 1000);
    const unitsPerKm = earth.visualRadius / 6378.137;
    gc.setArea(unitsPerKm);
    if (gc.captureDue) {
      const tileErrors = new Map<THREE.Object3D, number>();
      for (const tile of photo.tiles.visibleTiles as Set<{ geometricError?: number; engineData?: { scene?: THREE.Object3D } }>) {
        const sc = tile.engineData?.scene;
        if (sc && typeof tile.geometricError === 'number') tileErrors.set(sc, tile.geometricError);
      }
      photo.withNeutralLight(() => gc.capture(this.renderer, photo.tiles.group, surf, t.up, unitsPerKm, Math.max(0.0015, st.eyeHeightKm), tileErrors));
    }
    t.sun.copy(SUN_WORLD.value).normalize();
    gc.renderShadow(this.renderer, surf, t.sun, t.up, unitsPerKm, t.sun.dot(t.up));
    gc.setSky(t.sun.dot(t.up));
    photo.setTreeShadow(gc.shadowTexture, gc.shadowMatrix);
  }
  private readonly nightTmp = { moon: new THREE.Vector3(), up: new THREE.Vector3(), sun: new THREE.Vector3() };

  /**
   * The night's light over Earth (see AerialPerspective's NIGHT_AIR, MOON_LIGHT, MOON_DIR): where
   * the Moon really is, how much of it is lit (its phase, from the true positions), how high it
   * stands over the camera, and how dark it is (the Sun's height there).
   */
  private updateNightLight(earth: PlanetMeshBundle, cam: THREE.Vector3, centre: THREE.Vector3): void {
    const t = this.nightTmp;
    const moonB = this.planetBundles.get('Moon');
    const mp = this.latestPhysicalStates.get('Moon')?.positionKm;
    const ep = this.latestPhysicalStates.get('Earth')?.positionKm;
    let illum = 0;
    if (moonB) {
      moonB.bodyGroup.getWorldPosition(t.moon);
      MOON_DIR.value.subVectors(t.moon, centre).normalize();
    }
    if (mp && ep) {
      // Phase: the angle at the Moon between the Sun (at the origin) and Earth
      const toSun = new THREE.Vector3(-mp[0], -mp[1], -mp[2]).normalize();
      const toEarth = new THREE.Vector3(ep[0] - mp[0], ep[1] - mp[1], ep[2] - mp[2]).normalize();
      illum = (1 + toSun.dot(toEarth)) / 2;
    }
    t.up.subVectors(cam, centre).normalize();
    const moonUp = moonB ? t.up.dot(MOON_DIR.value) : -1;
    const moonHigh = THREE.MathUtils.smoothstep(moonUp, -0.04, 0.2);
    // The Sun at the origin: how dark it is here
    t.sun.copy(cam).negate().normalize();
    const night = 1 - THREE.MathUtils.smoothstep(t.up.dot(t.sun), -0.12, 0.05);
    // A crescent gives far less than its share of light (the full Moon's surge): about phase^1.5
    const moon = Math.pow(illum, 1.5);
    // Calibrated linear-HDR midnight lighting: matches SkyAtmosphere's seamless night horizon airglow
    // so full-moon Arctic snow & ocean never glow bright baby-blue against a dark starry sky.
    MOON_LIGHT.value.set(0.036, 0.048, 0.076).multiplyScalar(moon * night);
    NIGHT_AIR.value.set(0.010, 0.016, 0.032).addScaledVector(new THREE.Vector3(0.012, 0.018, 0.032), moon * moonHigh).multiplyScalar(night);
    // The eye adapts to the dark: low over Earth at night the meter may brighten up to ~2.8x
    // (the land stays readable on a moonless night; by day and in space it is held to 1.6x)
    const kmTrue = 6378.137 / earth.visualRadius;
    const altKm = cam.distanceTo(centre) * kmTrue - 6371;
    const low = 1 - THREE.MathUtils.smoothstep(altKm, 60, 150);
    // Keep night skies deep velvet black (never over-amplifying night clouds or clipping auroras)
    this.lens.exposure.maxGain = 1.55 + 0.35 * night * low;
  }

  /** Draw one frame in this many (the fly page's opening sets 4; 1 is every frame). */
  public drawEvery = 1;
  private drawCount = 0;

  /**
   * While on (the fly page's loading, behind its film), a draw is only made once its shaders are
   * compiled and its images uploaded, and skipped until then (see CompileGate): the ~120 programs
   * and the big maps that froze the film for 0.3-1 s at a time cost the page nothing.
   */
  private gate!: CompileGate;
  /** 'hold' behind a loading screen, 'hide' live (see CompileGate); 'off' draws as three.js does. */
  public get compileGate(): GateMode {
    return this.gate.mode;
  }
  public set compileGate(mode: GateMode) {
    this.gate.mode = mode;
  }
  /** Draws skipped and objects held back by the gate (diagnostics). */
  public get gateStats(): { skips: number; hidden: number } {
    return { skips: this.gate.skips, hidden: this.gate.hidden };
  }

  private coarseGlobe: THREE.BufferGeometry | null = null;
  private fineGlobe: THREE.BufferGeometry | null = null;

  /** Swap Earth's globe between its usual sphere and a fine one (see updatePhotoreal). */
  private setFineGlobe(earth: PlanetMeshBundle, on: boolean): void {
    const mesh = earth.surfaceMesh;
    if (on) {
      if (!this.fineGlobe) {
        this.coarseGlobe = mesh.geometry;
        const g = new THREE.SphereGeometry(1, 384, 192);
        if (this.coarseGlobe.getAttribute('tangent')) g.computeTangents();
        this.fineGlobe = g;
      }
      if (mesh.geometry !== this.fineGlobe) mesh.geometry = this.fineGlobe;
    } else if (this.coarseGlobe && mesh.geometry !== this.coarseGlobe) {
      mesh.geometry = this.coarseGlobe;
    }
  }

  private timePresetIndex = -1;
  private static readonly TIME_PRESETS: Array<{ label: string; kind: 'rise' | 'set' | 'noon' | 'night'; elev: number }> = [
    { label: 'Sunrise', kind: 'rise', elev: -0.833 },
    { label: 'Morning', kind: 'rise', elev: 22 },
    { label: 'Noon', kind: 'noon', elev: 0 },
    { label: 'Golden hour', kind: 'set', elev: 6 },
    { label: 'Sunset', kind: 'set', elev: -0.833 },
    { label: 'Blue hour', kind: 'set', elev: -5 },
    { label: 'Night', kind: 'night', elev: 0 },
  ];

  /**
   * O in the jet: the next named time of day where the jet is (sunrise, morning, noon, golden hour,
   * sunset, blue hour, night), found from the real Sun over that place within the coming day.
   */
  private nextJetTimeOfDay(): string | null {
    const jt = this.jet.telemetry;
    const body = jt.nearest;
    if (jt.lat === undefined || jt.lon === undefined || !body) return null;
    const lat = jt.lat;
    const lon = jt.lon;
    const d0 = this.clock.getJulianDateTDB() - SimulationClock.J2000_JD;
    const presets = SolarSystemScene.TIME_PRESETS;
    for (let tries = 0; tries < presets.length; tries++) {
      this.timePresetIndex = (this.timePresetIndex + 1) % presets.length;
      const p = presets[this.timePresetIndex];
      let d: number | null = null;
      if (p.kind === 'noon' || p.kind === 'night') {
        d = findTimeOfDay(body, lat, lon, d0 + 1 / 1440, p.kind);
      } else {
        // Scan the next day in 3-minute steps for the Sun crossing this height, rising or setting
        const step = 3 / 1440;
        let prev = sunElevationAt(body, lat, lon, d0);
        for (let i = 1; i <= 480 && prev !== null; i++) {
          const t = d0 + i * step;
          const e = sunElevationAt(body, lat, lon, t);
          if (e === null) break;
          const up = p.kind === 'rise' ? prev < p.elev && e >= p.elev : prev > p.elev && e <= p.elev;
          if (up) {
            d = t;
            break;
          }
          prev = e;
        }
      }
      if (d === null) continue;
      const jdUtc = d + SimulationClock.J2000_JD - 69.184 / 86400;
      const ms = (jdUtc - 2440587.5) * 86400000;
      this.clock.setUtcMs(ms);
      this.propagateAll(d);
      const utcH = (ms / 3600000) % 24;
      const local = (((utcH + lon / 15) % 24) + 24) % 24;
      const hh = Math.floor(local);
      const mm = Math.floor((local - hh) * 60);
      return `${p.label} · ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }
    return null;
  }

  /** Procedural buildings & landmarks under the jet, the standing eye, or close `/` Earth zoom. */
  private updateCity(earth: PlanetMeshBundle, roughAltKm = 100): void {
    if (this.proceduralEverestMode || (this.photoreal && !this.photoreal.isDegraded)) {
      if (this.city) this.city.group.visible = false;
      return;
    }
    const jt = this.jet.telemetry;
    const st = this.surface.isActive() ? this.surface.getStatus() : null;
    const ex = this.explorer.getStatus();
    const closeExplorerEarth = !this.jet.active && !st && ex.body === 'Earth' && ex.subCamera && roughAltKm < 12;
    const lat = this.jet.active
      ? jt.lat
      : st?.body === 'Earth'
        ? st.lat
        : closeExplorerEarth
          ? ex.subCamera!.lat
          : undefined;
    const lon = this.jet.active
      ? jt.lon
      : st?.body === 'Earth'
        ? st.lon
        : closeExplorerEarth
          ? ex.subCamera!.lon
          : undefined;
    if (lat === undefined || lon === undefined) {
      if (this.city) this.city.group.visible = false;
      return;
    }
    const photoShowing = Boolean(this.photoreal?.showing && this.photoreal.tiles.group.visible && this.photoHasRenderedTiles);
    if (!this.city && !ProceduralCity.regionAt(lat, lon) && (photoShowing || roughAltKm >= 16)) return;
    // On globally when PhotorealEarth is absent, or in curated pilot regions; localStorage solaris.proceduralCity = 0
    // turns it off
    let enabled = true;
    try {
      enabled = localStorage.getItem('solaris.proceduralCity') !== '0';
    } catch {
      enabled = true;
    }
    if (!enabled) {
      if (this.city) this.city.group.visible = false;
      return;
    }
    if (!this.city) {
      const city = new ProceduralCity();
      city.dataGroundKm = (la, lo) => earthElevation.heightKm(la, lo, 13);
      city.prepareGround = (s, w, n, e) => earthElevation.ensure(s, w, n, e, 12);
      const ray = new THREE.Raycaster();
      const rayFrom = new THREE.Vector3();
      const rayCentre = new THREE.Vector3();
      const rayDir = new THREE.Vector3();
      const rayLoc = new THREE.Vector3();
      const rayInvWorld = new THREE.Matrix4();
      city.drawnGroundKm = (la, lo) => {
        const target = PhotorealEarth.current?.raycastTarget();
        if (!target || !target.visible) return null;
        const mesh = earth.surfaceMesh;
        mesh.updateWorldMatrix(true, false);
        const [x, y, z] = bodyLatLonToLocal('Earth', la, lo);
        rayFrom.set(x, y, z).multiplyScalar(1 + 12 / 6378.137).applyMatrix4(mesh.matrixWorld);
        earth.bodyGroup.getWorldPosition(rayCentre);
        rayDir.subVectors(rayCentre, rayFrom);
        if (rayDir.lengthSq() < 1e-12) return null;
        ray.set(rayFrom, rayDir.normalize());
        const hit = ray.intersectObject(target, true)[0];
        if (!hit) return null;
        rayInvWorld.copy(mesh.matrixWorld).invert();
        rayLoc.copy(hit.point).applyMatrix4(rayInvWorld);
        return (rayLoc.length() - 1) * 6378.137;
      };
      this.city = city;
    }
    const kmPerUnit = 6378.137 / earth.visualRadius;
    const altKm = this.jet.active ? jt.altKm : st?.body === 'Earth' ? 0.002 : Math.max(0.05, roughAltKm);
    this.city.haze.value = this.photoreal?.air.haze ?? 1;
    // SurfaceTileLayer sits at exact DEM elevation (0 offset); only apply Google tile offset when PhotorealEarth is showing.
    this.city.offsetHintKm = photoShowing
      ? (this.jet.active ? this.jet.tileGroundOffsetKm : this.city.offsetHintKm)
      : 0;
    this.city.fallbackOffsetKm = photoShowing
      ? (this.terrain && Number.isFinite(this.terrain.surfaceOffsetKm) ? this.terrain.surfaceOffsetKm : null)
      : 0;
    this.city.update(earth.surfaceMesh, this.cameraRig.camera.position, lat, lon, altKm, kmPerUnit);
    // Pre-warm destination city's OpenFreeMap 3D buildings during Earth landmark hops so buildings
    // are already built in RAM by the time the jet arrives!
    const dest = this.jet.active ? this.jet.landingTarget : null;
    if (!photoShowing && dest && dest.body === 'Earth') {
      this.city.prefetch(dest.vantageLat ?? dest.lat, dest.vantageLon ?? dest.lon);
    }
  }

  /** The physical sky dome around the jet in Earth's air (see jetSky). */
  private updateJetSky(earth: PlanetMeshBundle, roughAltKm: number): void {
    // The jet's own height over the ground (the rough one is over a mean-radius sphere, which reads
    // kilometres below zero near the equator, where Earth bulges)
    const jt = this.jet.telemetry;
    const altKm = this.jet.active && jt.nearest === 'Earth' ? jt.altKm : roughAltKm;
    const on = this.jet.active && jt.nearest === 'Earth' && altKm < 60;
    if (!this.jetSky && on) {
      this.jetSky = new SkyAtmosphere();
      this.jetSky.setModel(atmosphereFor('Earth'));
      this.scene.add(this.jetSky.mesh);
    }
    if (!this.jetSunDisc && on) {
      this.jetSunDisc = AtmosphereShader.createSolarDiscOverlay();
      this.scene.add(this.jetSunDisc);
    }
    const sky = this.jetSky;
    if (!sky) return;
    if (!on) {
      sky.mesh.visible = false;
      if (this.jetSunDisc) this.jetSunDisc.visible = false;
      if (earth.atmosphereMesh && this.jet.active) earth.atmosphereMesh.visible = true;
      this.earthClouds?.hide();
      this.photoreal?.setCloudShadows(null);
      return;
    }
    const cam = this.cameraRig.camera.position;
    const centre = earth.bodyGroup.getWorldPosition(this.jetSkyCentreTmp);
    const f = this.jetSkyFrame;
    f.up.subVectors(cam, centre).normalize();
    const pole = this.jetSkyPoleTmp.set(0, 1, 0).applyQuaternion(earth.surfaceMesh.getWorldQuaternion(this.jetSkyQuatTmp));
    f.north.copy(pole).addScaledVector(f.up, -pole.dot(f.up));
    if (f.north.lengthSq() < 1e-10) f.north.set(1, 0, 0);
    f.north.normalize();
    f.east.crossVectors(f.north, f.up).normalize();
    // The Sun is at the scene origin (world coordinates, before the floating origin shifts them)
    const sunDir = this.jetSkySunTmp.copy(cam).negate().normalize();
    const kmPerUnit = earth.definition.physical.meanRadiusKm / earth.visualRadius;
    const horizonKm = Math.sqrt(2 * 6371 * Math.max(altKm, 0.05));
    const radius = Math.max(60, horizonKm * 3) / kmPerUnit;
    // The sky's air is measured from sea level (the jet's own height is over the ground: in a
    // Himalayan valley 3.3 km lower, which put the dome's horizon at eye level)
    const kmTrueSky = 6378.137 / earth.visualRadius;
    const latR = ((jt.lat ?? 0) * Math.PI) / 180;
    const seaKm = 6378.137 * (1 - Math.sin(latR) ** 2 / 298.257);
    const aslKm = jt.lat !== undefined ? cam.distanceTo(centre) * kmTrueSky - seaKm : altKm;
    const eyeKm = Math.max(aslKm, altKm, 0.002);
    sky.update(cam, radius, f, sunDir, eyeKm * 1000, true);
    // Sync Takram anti-aliased linear-HDR physical solar disc when jetSky replaces earth.atmosphereMesh
    if (this.jetSunDisc) {
      const showDisc = sky.mesh.visible && altKm <= 45;
      this.jetSunDisc.visible = showDisc;
      if (showDisc) {
        this.jetSunDisc.position.copy(cam);
        this.jetSunDisc.scale.setScalar(radius * 0.992);
        const du = this.jetSunDisc.material.uniforms;
        (du.uSunDir.value as THREE.Vector3).copy(sunDir);
        (du.uUpDir.value as THREE.Vector3).copy(f.up);
        du.uEyeKm.value = eyeKm;
      }
    }
    // Clouds from the real weather where the jet is
    if (jt.lat !== undefined && jt.lon !== undefined) {
      this.earthClouds ??= new EarthClouds(this.lens.clouds);
      const kmTrue = 6378.137 / earth.visualRadius;
      this.earthClouds.update(
        altKm < 45,
        earth.surfaceMesh,
        centre,
        this.cameraRig.camera,
        jt.lat,
        jt.lon,
        altKm,
        kmTrue,
        sunDir,
        this.jet.weather.mode,
        this.jet.weather.state.flash,
      );
      const live = this.earthClouds.weather.current;
      this.jet.weather.live = live ? { kind: live.kind, strength: live.strength, label: live.label } : null;
      // CloudSea volumetric rays fog the view themselves: keep only a touch of canopy white-out on top
      this.jet.weather.cloudInside = this.earthClouds.inside * 0.32;
      if (live) this.photoreal?.setVisibility(live.visibilityKm);
      const cp = this.lens.clouds;
      this.photoreal?.setCloudShadows({ enabled: cp.enabled, layer: cp.layer, earthRot: cp.u.uEarthRot.value });
    }
    // The orbit-scale shell would add its own scattering on top: it steps aside low down
    if (earth.atmosphereMesh) earth.atmosphereMesh.visible = altKm > 45;
  }

  private disposed = false;

  private cachedParentResolver: ParentResolver | null = null;
  private bundleLowerLookup = new Map<string, PlanetMeshBundle>();

  private ensureCometsSpawned(): void {
    if (this.comets.length > 0) return;
    this.comets = COMETS.map((c) => new Comet3D(c));
    for (const c of this.comets) {
      c.group.visible = Boolean(c.spec.modelPath);
      this.scene.add(c.group);
    }
  }

  private resolvePlanetBundle(nameOrId: string): PlanetMeshBundle | undefined {
    const direct = this.planetBundles.get(nameOrId);
    if (direct) return direct;
    if (this.bundleLowerLookup.size === 0 && this.planetBundles.size > 0) {
      for (const [k, b] of this.planetBundles) {
        this.bundleLowerLookup.set(k.toLowerCase(), b);
        this.bundleLowerLookup.set(b.definition.id.toLowerCase(), b);
      }
    }
    return this.bundleLowerLookup.get(nameOrId.toLowerCase());
  }

  private resolveComet(nameOrId: string) {
    const targetLower = nameOrId.toLowerCase();
    const targetNorm = targetLower.replace(/[^a-z0-9]/g, '');
    return this.comets.find((c) => {
      const nLower = c.spec.name.toLowerCase();
      if (nLower === targetLower) return true;
      const nNorm = nLower.replace(/[^a-z0-9]/g, '');
      return nNorm === targetNorm || (targetNorm.length >= 2 && nNorm.startsWith(targetNorm));
    });
  }

  private getParentResolver(): ParentResolver {
    if (this.cachedParentResolver) return this.cachedParentResolver;
    this.cachedParentResolver = {
      getWorldPosition: (nameOrId, out = new THREE.Vector3()) => {
        const b = this.resolvePlanetBundle(nameOrId);
        if (b) return out.copy(b.bodyGroup.position);
        const comet = this.resolveComet(nameOrId);
        if (comet) return out.copy(comet.group.position);
        return null;
      },
      getPhysicalRadiusKm: (nameOrId) => {
        const b = this.resolvePlanetBundle(nameOrId);
        if (b) return b.definition.physical.meanRadiusKm;
        const comet = this.resolveComet(nameOrId);
        if (comet) return comet.spec.nucleusKm;
        return 6371;
      },
      getVisualRadius: (nameOrId) => {
        const b = this.resolvePlanetBundle(nameOrId);
        if (b) return b.visualRadius;
        const comet = this.resolveComet(nameOrId);
        if (comet) return Math.max(0.05, comet.spec.nucleusKm / KM_PER_UNIT);
        return 1;
      },
      getSurfaceObject: (nameOrId) => {
        const b = this.resolvePlanetBundle(nameOrId);
        return b ? b.surfaceMesh : null;
      },
      getGravitationalParameterKm3S2: (nameOrId) => {
        const b = this.resolvePlanetBundle(nameOrId);
        if (!b) return null;
        return (
          b.definition.physical.gmKm3S2 ??
          (b.definition.physical.massKg ? b.definition.physical.massKg * 6.6743e-20 : null)
        );
      },
    };
    return this.cachedParentResolver;
  }

  private tmpFocusedPos = new THREE.Vector3();
  private cachedHeaderH = 64;
  private cachedHeaderAt = 0;

  private getTopNavbarSafeY(): number {
    const now = performance.now();
    if (now - this.cachedHeaderAt > 500 && typeof document !== 'undefined') {
      this.cachedHeaderAt = now;
      const cssVar = getComputedStyle(document.documentElement).getPropertyValue('--hud-header-h');
      const parsed = parseFloat(cssVar);
      if (Number.isFinite(parsed) && parsed > 0) {
        this.cachedHeaderH = parsed;
      } else {
        const hdr = document.querySelector<HTMLElement>('.hud-root header');
        if (hdr) this.cachedHeaderH = hdr.getBoundingClientRect().height || 64;
      }
    }
    return Math.max(76, Math.ceil(this.cachedHeaderH + 10));
  }

  private updateSpacecraftAndComets(
    deltaSec: number,
    showReticles = true,
    suppressForSurface = false,
    focusedBodyAltitudeRadii = Infinity,
    hideAll = false,
  ): void {
    if (!this.spacecraftLayer) return;
    const cam = this.cameraRig.camera;
    cam.updateMatrixWorld();
    if (!this.jet.active) {
      for (const c of this.comets) {
        if (c.spec.modelPath) {
          const visible = !hideAll && (!suppressForSurface || this.selectedBody.id === `comet:${c.spec.name}`);
          c.group.visible = visible;
          if (visible) c.update(deltaSec, cam);
        }
      }
    }
    const focusedBundle = !hideAll && this.selectedBody ? this.planetBundles.get(this.selectedBody.name) : undefined;
    const focusedBodyPos = focusedBundle ? focusedBundle.bodyGroup.getWorldPosition(this.tmpFocusedPos) : null;
    const focusedBodyRadius = focusedBundle?.visualRadius ?? 0;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const aspect = w / Math.max(1, h);
    this.spacecraftLayer.update({
      jdTDB: this.clock.getJulianDateTDB(),
      camera: cam,
      resolver: this.getParentResolver(),
      focusedName: hideAll ? null : (this.selectedBody?.name ?? null),
      jetLockedName: hideAll ? null : (this.jet.active ? this.jet.target : null),
      jetActive: this.jet.active,
      deltaSec,
      suppressForSurface: hideAll || suppressForSurface,
      deferStreaming: hideAll || (this.flyMode && !this.deepSpaceHydrated),
      focusedBodyPos: hideAll ? null : focusedBodyPos,
      focusedBodyRadius: hideAll ? 0 : focusedBodyRadius,
      focusedBodyAltitudeRadii,
      topSafeY: this.getTopNavbarSafeY(),
      projectWorldToScreen:
        showReticles && !hideAll
          ? (world) => {
              const p = this.tmpMarker.copy(world).project(cam);
              if (p.z > 1 || p.z < -1) return null;
              const [ox, oy] = this.lens.sceneToOutputNdc(p.x, p.y, aspect);
              if (Math.abs(ox) > 1.02 || Math.abs(oy) > 1.02) return null;
              return { x: (ox * 0.5 + 0.5) * w, y: (-oy * 0.5 + 0.5) * h };
            }
          : () => null,
    });
  }

  /** Selects a NASA Eyes spacecraft, optionally jumping the clock to its signature mission epoch. */
  public selectSpacecraft(nameOrId: string, featuredEpochUtc?: string | null): void {
    if (featuredEpochUtc) {
      const ms = Date.parse(featuredEpochUtc);
      if (Number.isFinite(ms)) {
        this.clock.setUtcMs(ms);
        this.propagateAll(this.clock.getJulianDateTDB() - SimulationClock.J2000_JD);
      }
    }
    const sc = this.spacecraftLayer?.getBundle(nameOrId);
    this.selectBody(sc ? sc.entry.name : nameOrId);
  }

  /** Re-anchors the jet cleanly once an uncached `.dyn` binary finishes downloading after rendezvous. */
  private syncJetAfterDynHydration(nameOrId: string): void {
    if (!this.spacecraftLayer) return;
    const token = ++this.jetRendezvousToken;
    void this.spacecraftLayer
      .awaitTargetPrepared(nameOrId, this.clock.getJulianDateTDB(), this.getParentResolver())
      .then((hydrated) => {
        if (!hydrated || !this.jet.active || token !== this.jetRendezvousToken) return;
        if (this.jet.target !== hydrated.definition.name) return;
        this.updateSpacecraftAndComets(0, false);
        this.jet.placeFormationBeside(hydrated, true);
      });
  }

  /** Evaluates a NASA spacecraft immediately and places the active jet in sunlit close formation beside it. */
  public rendezvousJetToSpacecraft(nameOrId: string, featuredEpochUtc?: string | null): boolean {
    if (!this.spacecraftLayer) return false;
    if (featuredEpochUtc) {
      const ms = Date.parse(featuredEpochUtc);
      if (Number.isFinite(ms)) {
        this.clock.setUtcMs(ms);
        this.propagateAll(this.clock.getJulianDateTDB() - SimulationClock.J2000_JD);
      }
    }
    const prepared = this.spacecraftLayer.ensureTargetPrepared(
      nameOrId,
      this.clock.getJulianDateTDB(),
      this.getParentResolver()
    );
    if (!prepared) return false;
    this.updateSpacecraftAndComets(0, false);
    this.jet.placeFormationBeside(prepared);
    this.syncJetAfterDynHydration(prepared.definition.name);
    return true;
  }

  /** Enters Jet Mode (or warps the active jet) directly into formation beside any NASA spacecraft. */
  public enterJetBesideSpacecraft(nameOrId: string, featuredEpochUtc?: string | null): void {
    if (this.jet.active) {
      this.rendezvousJetToSpacecraft(nameOrId, featuredEpochUtc);
      return;
    }
    // End showcase/surface/horizon/nebula BEFORE selecting the target spacecraft so stopShowcase()
    // cannot revert selectedBody back to the saved planet/Sun inside enterJet().
    if (this.surface.isActive()) this.exitSurface(false);
    if (this.showcase.active) this.stopShowcase();
    this.exitHorizonView(false);
    if (this.visiting) this.endNebulaVisit();
    if (featuredEpochUtc) {
      const ms = Date.parse(featuredEpochUtc);
      if (Number.isFinite(ms)) {
        this.clock.setUtcMs(ms);
        this.propagateAll(this.clock.getJulianDateTDB() - SimulationClock.J2000_JD);
      }
    }
    const prepared = this.spacecraftLayer?.ensureTargetPrepared(
      nameOrId,
      this.clock.getJulianDateTDB(),
      this.getParentResolver()
    );
    if (prepared) {
      this.selectedBody = prepared.definition;
    }
    this.enterJet();
  }

  /** Jumps time + focuses the signature body/spacecraft of a NASA historic mission event. */
  public jumpToMissionEvent(dateUtc: string | null, target: string): void {
    const ms = dateUtc ? Date.parse(dateUtc) : Date.now();
    if (Number.isFinite(ms)) {
      this.clock.setUtcMs(ms);
      this.propagateAll(this.clock.getJulianDateTDB() - SimulationClock.J2000_JD);
    }
    this.selectBody(target);
  }

  public setComparisonProp(kind: ComparisonPropKind): void {
    this.spacecraftLayer?.setComparisonProp(kind);
  }

  public getComparisonProp(): ComparisonPropKind {
    return this.spacecraftLayer?.getComparisonProp() ?? 'none';
  }

  public setScienceOverlaysVisible(visible: boolean): void {
    this.spacecraftLayer?.setScienceOverlaysVisible(visible);
  }

  public getScienceOverlaysVisible(): boolean {
    return this.spacecraftLayer?.getScienceOverlaysVisible() ?? false;
  }

  /**
   * Apply maximum hardware anisotropic filtering (up to 16x) across all textures under `root`
   * (defaults to both the world scene and jet overlay scene).
   */
  public applyMaxAnisotropy(root?: THREE.Object3D): number {
    const aniso = this.maxAnisotropy;
    const applyTex = (tex: unknown): void => {
      if (tex instanceof THREE.Texture && tex.anisotropy < aniso) {
        tex.anisotropy = aniso;
        // Only mark needsUpdate when pixel data is already backed on CPU; pending/deferred textures
        // will upload with this anisotropy automatically once their image finishes loading.
        if (SolarSystemScene.hasReadyTextureImage(tex)) {
          tex.needsUpdate = true;
        }
      }
    };
    const visit = (node: THREE.Object3D | null | undefined): void => {
      if (!node) return;
      node.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
        const mats = Array.isArray(m) ? m : m ? [m] : [];
        for (const mat of mats) {
          const rec = mat as unknown as Record<string, unknown>;
          for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'bumpMap', 'clearcoatNormalMap']) {
            applyTex(rec[key]);
          }
          const uniforms = (mat as THREE.ShaderMaterial).uniforms;
          if (uniforms) {
            for (const u of Object.values(uniforms)) {
              if (u) applyTex(u.value);
            }
          }
        }
      });
    };
    if (root) {
      visit(root);
    } else {
      visit(this.scene);
      visit(this.jet.overlayScene);
    }
    return aniso;
  }

  /** Register an optional Cascaded Shadow Map rig (Phase B hook). */
  public registerShadowRig(rig: ShadowRigHandle | null): void {
    if (this.shadowRig === rig) return;
    if (this.shadowRig) {
      this.shadowRig.setEnabled?.(false);
    }
    this.shadowRig = rig;
    if (rig && this.jet.active) {
      rig.attach(this.jet.overlayScene);
      rig.setEnabled?.(true);
    }
  }

  /** Alias for `registerShadowRig` (Phase B compatibility). */
  public attachShadowRig(rig: ShadowRigHandle | null): void {
    this.registerShadowRig(rig);
  }

  public getShadowRig(): ShadowRigHandle | null {
    return this.shadowRig;
  }

  /** Register an optional linear-HDR exhaust heat-haze pass on `LensPipeline` (Phase B hook). */
  public setHeatHazePass(pass: Pass | null): void {
    this.lens.setHeatHazePass(pass);
  }

  /** Access the live amortized Sky-Probe IBL controller (for diagnostics/tests). */
  public getSkyProbe(): SkyProbeIBL {
    return this.skyProbe;
  }

  public dispose(): void {
    this.disposed = true;
    if (this.deepSpaceUnlockTimer !== null) {
      window.clearTimeout(this.deepSpaceUnlockTimer);
      this.deepSpaceUnlockTimer = null;
    }
    TexturePipeline.getInstance().setDeferredNonEssential(false);
    TexturePipeline.getInstance().setBudgetedUploads(false);
    GltfModelBank.setBackgroundDeferred(false);
    this.photoreal?.dispose();
    this.terrain?.dispose();
    this.jetSky?.dispose();
    this.earthClouds?.dispose();
    this.city?.dispose();
    this.spacecraftLayer?.dispose();
    if (this.scene.environment) {
      this.scene.environment.dispose();
      this.scene.environment = null;
    }
    this.isRunning = false;
    this.horizon?.dispose();
    this.hangarStudio?.dispose();
    this.jet.dispose();
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener('resize', this.onResize);
    window.visualViewport?.removeEventListener('resize', this.onResize);
    window.removeEventListener('orientationchange', this.onResize);
    this.renderer.domElement.removeEventListener('mousedown', this.onPointerDown);
    this.renderer.domElement.removeEventListener('mousemove', this.onCanvasMouseMove);
    this.renderer.domElement.removeEventListener('click', this.onCanvasClick);
    this.surface.dispose();
    this.labels.dispose();
    this.markers.dispose();
    this.unsubscribeSettings?.();
    this.unsubscribePerf?.();
    this.unsubscribePerf = null;
    this.cameraRig.dispose();
    this.explorer.dispose();
    this.lens.dispose();
    this.heatHaze.dispose();
    this.skyProbe.dispose();
    if (this.jetSunDisc) {
      this.jetSunDisc.geometry.dispose();
      this.jetSunDisc.material.dispose();
      this.jetSunDisc.removeFromParent();
      this.jetSunDisc = null;
    }
    this.shadowRig?.dispose?.();
    this.shadowRig = null;
    this.starfield.dispose();
    this.asteroidBelt.dispose();

    const earthBundle = this.planetBundles.get('Earth');
    if (earthBundle) this.setFineGlobe(earthBundle, false);
    this.fineGlobe?.dispose();
    this.fineGlobe = null;
    this.coarseGlobe = null;

    // Dispose all planetary geometries and materials
    this.planetBundles.forEach((bundle) => {
      bundle.surfaceMesh.geometry.dispose();
      (bundle.surfaceMesh.material as THREE.Material).dispose();
      if (bundle.nightMesh) {
        bundle.nightMesh.geometry.dispose();
        (bundle.nightMesh.material as THREE.Material).dispose();
      }
      if (bundle.cloudMesh) {
        bundle.cloudMesh.geometry.dispose();
        (bundle.cloudMesh.material as THREE.Material).dispose();
      }
      if (bundle.atmosphereMesh) {
        bundle.atmosphereMesh.geometry.dispose();
        (bundle.atmosphereMesh.material as THREE.Material).dispose();
      }
      if (bundle.ringMesh) {
        bundle.ringMesh.geometry.dispose();
        (bundle.ringMesh.material as THREE.Material).dispose();
      }
      if (bundle.glowMeshes) {
        bundle.glowMeshes.forEach((g) => {
          g.geometry.dispose();
          (g.material as THREE.Material).dispose();
        });
      }
      if (bundle.prominencesGroup) {
        bundle.prominencesGroup.children.forEach((c) => {
          if (c instanceof THREE.Mesh) {
            c.geometry.dispose();
            (c.material as THREE.Material).dispose();
          }
        });
      }
    });

    this.renderer.dispose();
    if (this.renderer.domElement.parentElement) {
      this.renderer.domElement.parentElement.removeChild(this.renderer.domElement);
    }
  }
}
