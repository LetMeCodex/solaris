import * as THREE from 'three';
import {
  computeRectangularLensParams,
  solvePreWarpFovDeg,
  type FlightLensStyle,
  type GoProLensMode,
  type LensModeWeights,
  type RectangularLensParams,
} from './LensOptics';

export type FlybySituation =
  | 'low-pass'
  | 'canyon-turn'
  | 'roll-stunt'
  | 'cobra-high-aoa'
  | 'vertical-climb'
  | 'space-limb';

/**
 * Structural subset of `AirframeEnvelope` used by `FlybyDirector` so this module
 * stays completely decoupled from `FlightCamera.ts` / `ChaseFraming.ts`.
 */
export interface FlybyEnvelopeLike {
  lengthM: number;
  spanM: number;
  heightM: number;
  centerLocal?: readonly [number, number, number];
}

/**
 * Per-frame input context for `FlybyDirector.update()`.
 * Structurally compatible with `FlightCameraUpdateContext` (zero wrapper allocation).
 */
export interface FlybyUpdateContext {
  aspect: number;
  upm: number;
  kmPerUnit: number;
  airDensity: number;
  speedMps: number;
  gLoad: number;
  aoaDeg: number;
  cobraT: number;
  jetPosition: THREE.Vector3;
  jetQuaternion: THREE.Quaternion;
  jetVelocity: THREE.Vector3;
  jetRates: THREE.Vector3;
  jetLengthM: number;
  nearestCenter: THREE.Vector3 | null;
  hasHorizon: boolean;
  planetUp: THREE.Vector3;
  sampleSurfaceRadius: (worldPoint: THREE.Vector3) => number;
  airframeEnvelope?: FlybyEnvelopeLike;
  flightLensStyle?: FlightLensStyle;
  goproLensMode?: GoProLensMode;
  reducedMotion?: boolean;
}

/**
 * Per-frame diagnostics and optical outputs returned by `FlybyDirector.update()`.
 * Reused internally by the director instance (zero heap allocations per frame).
 */
export interface FlybyUpdateResult {
  situation: FlybySituation;
  beatName: string;
  beatTimerSec: number;
  shotIndex: number;
  sideSign: number;
  distanceM: number;
  displayedFovDeg: number;
  preWarpFovDeg: number;
  lensK1: number;
  lensK2: number;
  dutchRad: number;
  angularDemandRadPerSec: number;
  relativeSpeedMps: number;
  terrainClearanceM: number;
  /** Current camera-relative-to-jet velocity in world units/sec (for C1/C2 transitions out of flyby). */
  relativeVelocityWorld: THREE.Vector3;
}

interface BeatTargetParams {
  beatName: string;
  aheadM: number;
  sideM: number;
  upM: number;
  velRatio: number;
  aimLeadSec: number;
  desiredCenterFov: number;
  dutchRad: number;
  canopyFocusWeight: number;
}

const CYCLE_DURATION_SEC = 22.0;
const SITUATION_DWELL_SEC = 1.6;
const TARGET_OMEGA_MAX_RAD_S = 1.15;
const MAX_DUTCH_RAD = THREE.MathUtils.degToRad(13.0);
const MAX_SLEW_RATE_RAD_S = THREE.MathUtils.degToRad(145.0);
const MAX_SUBSTEP_SEC = 1 / 120;

const SWEPT_LOOKAHEAD_TIMES: readonly number[] = [0.35, 0.8, 1.35];
const SWEPT_LOOKAHEAD_WEIGHTS: readonly number[] = [1.0, 0.82, 0.58];
const LOS_SAMPLE_FRACTIONS: readonly number[] = [0.18, 0.36, 0.54, 0.72, 0.88];

const TERRAIN_SIDE_HYSTERESIS_M = 8.0;
const TERRAIN_SIDE_HOLD_SEC = 2.2;

function expBlend(dt: number, tauSec: number): number {
  if (dt <= 0) return 0;
  return 1 - Math.exp(-dt / Math.max(1e-4, tauSec));
}

function smootherstep(x: number, edge0: number, edge1: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = THREE.MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** C∞ smooth non-negative softplus ramp: ≈ 0 for x << 0, ≈ x for x >> 0, smooth width `k`. */
function smoothPositive(x: number, k: number): number {
  const safeK = Math.max(1e-4, k);
  const z = x / safeK;
  if (z > 20) return x;
  if (z < -20) return 0;
  return safeK * Math.log1p(Math.exp(z));
}

/** Stateless deterministic Mulberry32-style hash returning `[0, 1)` with zero closures. */
function seededUnitFloat(seed: number, salt: number): number {
  const a = ((seed >>> 0) + Math.imul(salt >>> 0, 0x9e3779b1) + 0x6d2b79f5) >>> 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Responsive vertical FOV adjustment in tan(FOV/2) space across portrait, 16:9, and ultrawide. */
function computeResponsiveFovDeg(baseDeg: number, focalBoostFactor: number, aspect: number, maxDeg: number): number {
  const safeAspect = Math.max(0.35, Number.isFinite(aspect) ? aspect : 16 / 9);
  const clampedBase = THREE.MathUtils.clamp(baseDeg, 12, maxDeg);
  const baseTan = Math.tan(THREE.MathUtils.degToRad(clampedBase) * 0.5) * Math.max(0.75, focalBoostFactor);
  const portraitScale = safeAspect < 1.15 ? 1 + Math.min(0.36, (1.15 - safeAspect) * 0.45) : 1;
  const ultraScale = safeAspect > 2.25 ? 1 - Math.min(0.1, (safeAspect - 2.25) * 0.055) : 1;
  const effTan = baseTan * portraitScale * ultraScale;
  return THREE.MathUtils.clamp(2 * THREE.MathUtils.radToDeg(Math.atan(effTan)), 14, maxDeg);
}

/**
 * CarX-inspired, maneuver-aware two-trajectory cinematic drone director.
 *
 * Key properties:
 * - Integrates drone position & aim trajectories in **jet-relative metres** for exact scale invariance
 *   from Earth surface flight (`kmPerUnit = 2657`) to deep-space orbital scales (`kmPerUnit = 1e6`).
 * - Position trajectory: substepped critically damped spring-damper with waypoint velocity feed-forward
 *   plus explicit acceleration & jerk bounds (unconditionally stable at 30/60/120 FPS & 0.25s hitches).
 * - Aiming trajectory: independent critically damped predictive gimbal with horizon-consistent up vector,
 *   zenith-safe overhead reveal framing, bounded Dutch roll (`<= 13°`), and smooth tanh slew limiter.
 * - Continuous angular tracking demand solver (`ω ≈ v_trans / d_miss`) prevents whip-pan blur before CPA.
 * - 3-point swept-path lookahead + 5-point camera-to-jet LOS terrain guard + lateral ridge-shoulder hysteresis.
 * - Zero-teleport entry from chase (`fromInterior=false`) and canopy-exit shoulder (`fromInterior=true`).
 * - Strictly ZERO per-frame heap allocations.
 */
export class FlybyDirector {
  private seed = 1337;
  private initialized = false;
  private trackInit = false;

  // Choreography & situation state
  private activeSituation: FlybySituation = 'low-pass';
  private sitDwellSec = 0;
  private sitBlendRemainingSec = 0;
  private beatTimerSec = 0;
  private shotIndex = 0;
  private sideSign = 1;
  private canyonTurnSign = 1;
  private terrainSideSign = 1;
  private terrainSideHoldSec = 0;
  private terrainLiftSmoothM = 0;

  // Filtered beat parameters (smoothly cross-faded across beats, situations, and cycle wraps)
  private smoothAheadM = 60;
  private smoothSideM = 26;
  private smoothUpM = 14;
  private smoothVelRatio = 0.72;
  private smoothAimLeadSec = 0.08;
  private smoothCenterFov = 54;
  private smoothDutchRad = 0;
  private smoothCanopyFocus = 0;

  // Two cleanly separated trajectories in jet-relative metres (scale-invariant!)
  private readonly relPosM = new THREE.Vector3();
  private readonly relVelMps = new THREE.Vector3();
  private readonly relAccelMps2 = new THREE.Vector3();

  private readonly aimRelPosM = new THREE.Vector3();
  private readonly aimRelVelMps = new THREE.Vector3();
  private readonly trackQuat = new THREE.Quaternion();

  // Smooth flight-path basis & waypoint velocity tracker
  private readonly smoothedFwd = new THREE.Vector3(0, 0, -1);
  private readonly prevRight = new THREE.Vector3(1, 0, 0);
  private basisInit = false;
  private readonly prevDesiredRelM = new THREE.Vector3();
  private readonly waypointVelMps = new THREE.Vector3();
  private hasPrevDesiredRel = false;

  // Optical state
  private centerFovDeg = 54;
  private distanceM = 48;
  private readonly flybyLensWeights: LensModeWeights = { chase: 0, cockpit: 0, gopro: 0, flyby: 1 };
  private readonly lensParams: RectangularLensParams = { k1: 0, k2: 0 };

  // Pre-allocated beat target & fallback envelope (zero GC)
  private readonly beatTarget: BeatTargetParams = {
    beatName: 'front-quarter-cross',
    aheadM: 60,
    sideM: 26,
    upM: 14,
    velRatio: 0.75,
    aimLeadSec: 0.08,
    desiredCenterFov: 54,
    dutchRad: 0,
    canopyFocusWeight: 0,
  };
  private readonly fallbackEnv: { lengthM: number; spanM: number; heightM: number } = {
    lengthM: 14,
    spanM: 11,
    heightM: 3.5,
  };

  // Pre-allocated public result object
  private readonly result: FlybyUpdateResult = {
    situation: 'low-pass',
    beatName: 'front-quarter-cross',
    beatTimerSec: 0,
    shotIndex: 0,
    sideSign: 1,
    distanceM: 48,
    displayedFovDeg: 54,
    preWarpFovDeg: 66,
    lensK1: 0,
    lensK2: 0,
    dutchRad: 0,
    angularDemandRadPerSec: 0,
    relativeSpeedMps: 0,
    terrainClearanceM: 1000,
    relativeVelocityWorld: new THREE.Vector3(),
  };

  // Zero-allocation scratch vectors, quaternions & matrices
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();
  private readonly v4 = new THREE.Vector3();
  private readonly v5 = new THREE.Vector3();
  private readonly v6 = new THREE.Vector3();
  private readonly v7 = new THREE.Vector3();
  private readonly v8 = new THREE.Vector3();
  private readonly v9 = new THREE.Vector3();
  private readonly v10 = new THREE.Vector3();
  private readonly v11 = new THREE.Vector3();
  private readonly v12 = new THREE.Vector3();
  private readonly v13 = new THREE.Vector3();
  private readonly v14 = new THREE.Vector3();
  private readonly v15 = new THREE.Vector3();
  private readonly q1 = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly m1 = new THREE.Matrix4();

  constructor(seed = 1337) {
    this.seed = seed >>> 0;
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get currentSeed(): number {
    return this.seed;
  }

  public get currentSituation(): FlybySituation {
    return this.activeSituation;
  }

  public get currentBeatName(): string {
    return this.result.beatName;
  }

  public get currentDistanceM(): number {
    return this.distanceM;
  }

  /** Set deterministic RNG seed and restart beat timeline cleanly. */
  public setSeed(seed: number): void {
    this.seed = seed >>> 0;
    this.shotIndex = 0;
    this.beatTimerSec = 0;
    this.sitDwellSec = 0;
  }

  /** Reset all trajectory, choreography, and hysteresis state for a fresh pass or teleport. */
  public reset(): void {
    this.initialized = false;
    this.trackInit = false;
    this.basisInit = false;
    this.hasPrevDesiredRel = false;
    this.activeSituation = 'low-pass';
    this.sitDwellSec = 0;
    this.sitBlendRemainingSec = 0;
    this.beatTimerSec = 0;
    this.shotIndex = 0;
    this.sideSign = 1;
    this.canyonTurnSign = 1;
    this.terrainSideSign = 1;
    this.terrainSideHoldSec = 0;
    this.terrainLiftSmoothM = 0;
    this.relPosM.set(0, 0, 0);
    this.relVelMps.set(0, 0, 0);
    this.relAccelMps2.set(0, 0, 0);
    this.aimRelPosM.set(0, 0, 0);
    this.aimRelVelMps.set(0, 0, 0);
    this.waypointVelMps.set(0, 0, 0);
    this.prevDesiredRelM.set(0, 0, 0);
    this.smoothedFwd.set(0, 0, -1);
    this.prevRight.set(1, 0, 0);
    this.trackQuat.identity();
    this.centerFovDeg = 54;
    this.distanceM = 48;
    this.result.relativeVelocityWorld.set(0, 0, 0);
  }

  /**
   * Transform all stored directions, relative offsets, velocities, and tracking orientations
   * across floating-origin shifts and rotating planet frames.
   * Because drone kinematics live in jet-relative metres, pure origin translation (`rot === null`)
   * introduces ZERO floating-point drift.
   */
  public shiftOriginAndSpin(_delta: THREE.Vector3, rot: THREE.Quaternion | null, _center: THREE.Vector3): void {
    void _delta;
    void _center;
    if (!rot) return;
    this.trackQuat.premultiply(rot).normalize();
    if (this.basisInit) {
      this.smoothedFwd.applyQuaternion(rot).normalize();
      this.prevRight.applyQuaternion(rot).normalize();
    }
    if (this.initialized) {
      this.relPosM.applyQuaternion(rot);
      this.relVelMps.applyQuaternion(rot);
      this.relAccelMps2.applyQuaternion(rot);
      this.aimRelPosM.applyQuaternion(rot);
      this.aimRelVelMps.applyQuaternion(rot);
      this.prevDesiredRelM.applyQuaternion(rot);
      this.waypointVelMps.applyQuaternion(rot);
      this.result.relativeVelocityWorld.applyQuaternion(rot);
    }
  }

  /**
   * Seed the drone director seamlessly from an active camera pose when switching into fly-by mode.
   *
   * - `fromInterior === false` (from `chase`): initializes drone directly at the current camera pose
   *   and velocity, preserving side sign and sweeping smoothly into Beat 0 with ZERO jump.
   * - `fromInterior === true` (from `cockpit` or `gopro`): places the drone cleanly outside the
   *   canopy-exit shoulder (`~max(14.5, env.spanM * 1.08)` laterally/upward-aft on the clear side)
   *   so `CameraTransitions` glides smoothly out over the canopy into the live drone with ZERO
   *   Frame-1 hull-clamp teleport!
   */
  public spawnFromCameraPose(
    camWorldPos: THREE.Vector3,
    camWorldQuat: THREE.Quaternion,
    jetPos: THREE.Vector3,
    jetQuat: THREE.Quaternion,
    planetUp: THREE.Vector3,
    env: FlybyEnvelopeLike,
    upm: number,
    fromInterior: boolean,
    initialRelVelWorld?: THREE.Vector3,
  ): void {
    const safeUpm = Math.max(1e-12, upm);
    const up = this.v1.copy(planetUp);
    if (up.lengthSq() > 1e-8) up.normalize();
    else up.set(0, 1, 0);

    const jetFwd = this.v2.set(0, 0, -1).applyQuaternion(jetQuat).normalize();
    const right = this.computeStableRight(jetFwd, up, jetQuat, this.v3);

    this.smoothedFwd.copy(jetFwd);
    this.prevRight.copy(right);
    this.basisInit = true;

    this.beatTimerSec = 0;
    this.sitDwellSec = 0;
    this.sitBlendRemainingSec = 0.75;
    this.shotIndex += 1;
    this.terrainLiftSmoothM = 0;
    this.terrainSideHoldSec = 0;
    this.hasPrevDesiredRel = false;
    this.waypointVelMps.set(0, 0, 0);
    this.relAccelMps2.set(0, 0, 0);
    this.aimRelPosM.set(0, 0, 0);
    this.aimRelVelMps.set(0, 0, 0);

    const curOffsetM = this.v4.subVectors(camWorldPos, jetPos).divideScalar(safeUpm);
    const curSideDot = curOffsetM.dot(right);
    const seededSide = seededUnitFloat(this.seed, this.shotIndex * 97 + 13) > 0.45 ? 1 : -1;
    this.sideSign = Math.abs(curSideDot) > 0.35 ? (curSideDot >= 0 ? 1 : -1) : seededSide;
    this.terrainSideSign = this.sideSign;
    this.canyonTurnSign = this.sideSign;

    const minHullClearM = Math.max(13.0, env.spanM * 0.95);

    if (!fromInterior) {
      // External spawn (e.g. chase -> flyby): stay right on the current camera pose!
      this.relPosM.copy(curOffsetM);
      const curDist = this.relPosM.length();
      if (curDist < minHullClearM) {
        // Rare defensive guard if an external camera was somehow closer than hull radius
        const dir = curDist > 1e-3
          ? this.v5.copy(this.relPosM).divideScalar(curDist)
          : this.v5.copy(right).multiplyScalar(this.sideSign * 0.72).addScaledVector(up, 0.54).addScaledVector(jetFwd, -0.42).normalize();
        this.relPosM.copy(dir).multiplyScalar(Math.max(14.5, env.spanM * 1.05));
      }
      if (initialRelVelWorld) {
        this.relVelMps.copy(initialRelVelWorld).divideScalar(safeUpm);
        const vLen = this.relVelMps.length();
        if (vLen > 85) this.relVelMps.multiplyScalar(85 / vLen);
      } else {
        this.relVelMps.set(0, 0, 0);
      }
      this.trackQuat.copy(camWorldQuat).normalize();
      this.trackInit = true;
    } else {
      // Interior spawn (cockpit / gopro -> flyby): place target cleanly outside the canopy-exit shoulder!
      const exitRadiusM = Math.max(14.5, env.spanM * 1.08);
      const sideExit = exitRadiusM * 0.78 * this.sideSign;
      const upExit = exitRadiusM * 0.56;
      const aheadExit = -exitRadiusM * 0.36;

      this.relPosM
        .copy(jetFwd).multiplyScalar(aheadExit)
        .addScaledVector(right, sideExit)
        .addScaledVector(up, upExit);

      // Give the drone gentle live forward-outward momentum along the opening CarX arc
      this.relVelMps
        .copy(jetFwd).multiplyScalar(14.0)
        .addScaledVector(right, 3.5 * this.sideSign)
        .addScaledVector(up, 2.0);

      // Aim cleanly from the canopy-exit shoulder directly onto the aircraft
      const lookFwd = this.v5.copy(this.aimRelPosM).sub(this.relPosM);
      if (lookFwd.lengthSq() > 1e-6) lookFwd.normalize();
      else lookFwd.copy(jetFwd);

      const orthoUp = this.computeZenithSafeUp(lookFwd, up, jetFwd, 0, this.v6);
      this.m1.lookAt(this.v7.set(0, 0, 0), lookFwd, orthoUp);
      this.trackQuat.setFromRotationMatrix(this.m1).normalize();
      this.trackInit = true;
    }

    // Seed smooth beat parameters directly from the spawned offset so the opening sweep is C1/C2 continuous
    this.smoothAheadM = this.relPosM.dot(jetFwd);
    this.smoothSideM = this.relPosM.dot(right);
    this.smoothUpM = this.relPosM.dot(up);
    this.smoothVelRatio = 0.85;
    this.smoothAimLeadSec = 0.06;
    this.smoothCenterFov = 54;
    this.smoothDutchRad = 0;
    this.smoothCanopyFocus = 0;
    this.centerFovDeg = 54;
    this.distanceM = this.relPosM.length();
    this.prevDesiredRelM.copy(this.relPosM);
    this.hasPrevDesiredRel = true;
    this.initialized = true;
  }

  /** Classify the active flight maneuver into one of the 6 cinematic drone situations (zero GC). */
  public classifySituation(ctx: FlybyUpdateContext): FlybySituation {
    if (!ctx.hasHorizon || ctx.airDensity < 0.025) return 'space-limb';
    if (ctx.cobraT >= 0 || Math.abs(ctx.aoaDeg) > 24) return 'cobra-high-aoa';

    const jetUp = this.v14.set(0, 1, 0).applyQuaternion(ctx.jetQuaternion);
    const jetFwd = this.v15.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion);
    const slope = Math.abs(jetFwd.dot(ctx.planetUp));
    if (slope > 0.62) return 'vertical-climb';

    const upright = jetUp.dot(ctx.planetUp);
    if (Math.abs(ctx.jetRates.z) > 0.65 || upright < 0.35) return 'roll-stunt';

    const aglM = ctx.nearestCenter
      ? Math.max(
          0,
          (ctx.jetPosition.distanceTo(ctx.nearestCenter) - ctx.sampleSurfaceRadius(ctx.jetPosition)) *
            Math.max(1e-9, ctx.kmPerUnit) *
            1000,
        )
      : 1000;
    if ((Math.abs(ctx.gLoad) > 1.75 || Math.abs(ctx.jetRates.y) > 0.22 || upright < 0.85) && aglM < 1800) {
      return 'canyon-turn';
    }
    return 'low-pass';
  }

  /**
   * Advance the two-trajectory CarX cinema drone director by `dt` seconds.
   * Writes camera world position to `outPos` and orientation to `outQuat`.
   */
  public update(
    rawDt: number,
    ctx: FlybyUpdateContext,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): FlybyUpdateResult {
    const dt = THREE.MathUtils.clamp(Number.isFinite(rawDt) ? rawDt : 0, 0, 0.25);
    const upm = Math.max(1e-12, ctx.upm);
    const env = this.resolveEnvelope(ctx);
    const spanScale = THREE.MathUtils.clamp(env.spanM / 12.0, 0.85, 1.75);
    const minHullClearM = Math.max(13.0, env.spanM * 0.95);
    const lensStyle: FlightLensStyle = ctx.flightLensStyle ?? (ctx.reducedMotion ? 'subtle' : 'wide');

    // 1. Flight-path orthonormal basis `(fwd, right, up)` with smooth low-speed blend & zenith safety
    const up = this.v1.copy(ctx.planetUp);
    if (up.lengthSq() > 1e-8) up.normalize();
    else up.set(0, 1, 0);

    const velWorldMps = this.v2.copy(ctx.jetVelocity).divideScalar(upm);
    const spdMps = velWorldMps.length();
    const effSpdMps = Math.min(Math.max(spdMps, ctx.speedMps), 440); // Atmospheric kinetic cap (keeps space-limb crisp)

    const noseDir = this.v3.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion).normalize();
    const rawFwd = this.v4;
    if (spdMps > 5) {
      const velBlend = THREE.MathUtils.smoothstep(spdMps, 5, 18);
      rawFwd.copy(velWorldMps).divideScalar(spdMps).multiplyScalar(velBlend).addScaledVector(noseDir, 1 - velBlend);
      if (rawFwd.lengthSq() > 1e-6) rawFwd.normalize();
      else rawFwd.copy(noseDir);
    } else {
      rawFwd.copy(noseDir);
    }

    if (!this.basisInit || dt <= 0) {
      this.smoothedFwd.copy(rawFwd);
      this.basisInit = true;
    } else {
      this.smoothedFwd.lerp(rawFwd, expBlend(dt, 0.14));
      if (this.smoothedFwd.lengthSq() > 1e-6) this.smoothedFwd.normalize();
      else this.smoothedFwd.copy(rawFwd);
    }
    const fwd = this.v4.copy(this.smoothedFwd);
    const right = this.computeStableRight(fwd, up, ctx.jetQuaternion, this.v5);
    this.prevRight.copy(right);

    // 2. Maneuver situation classification with hysteresis dwell (1.6s, immediate interrupt for Cobra/space)
    const candidateSit = this.classifySituation(ctx);
    const firstFrame = !this.initialized;

    if (firstFrame) {
      this.activeSituation = candidateSit;
      this.sitDwellSec = 0;
      this.beatTimerSec = 0;
      this.shotIndex += 1;
      this.sideSign = seededUnitFloat(this.seed, this.shotIndex * 97 + 7) > 0.45 ? 1 : -1;
      this.terrainSideSign = this.sideSign;
      this.canyonTurnSign = ctx.jetRates.z >= 0 ? -1 : 1;
    } else {
      this.sitDwellSec += dt;
      if (this.sitBlendRemainingSec > 0) {
        this.sitBlendRemainingSec = Math.max(0, this.sitBlendRemainingSec - dt);
      }
      const urgent = candidateSit === 'cobra-high-aoa' || candidateSit === 'space-limb';
      if (candidateSit !== this.activeSituation && (urgent || this.sitDwellSec >= SITUATION_DWELL_SEC)) {
        this.activeSituation = candidateSit;
        this.sitDwellSec = 0;
        this.sitBlendRemainingSec = urgent ? 0.55 : 0.95;
      }

      // Smooth turn-direction hysteresis for canyon-turn outer apex
      if (Math.abs(ctx.jetRates.z) > 0.25) {
        const wantTurnSide = ctx.jetRates.z >= 0 ? -1 : 1;
        if (wantTurnSide !== this.canyonTurnSign && this.sitDwellSec > 0.6) {
          this.canyonTurnSign = wantTurnSide;
        }
      }

      // Advance CarX 22s continuous choreography beat timeline (never hard-cuts!)
      this.beatTimerSec += dt;
      if (this.beatTimerSec >= CYCLE_DURATION_SEC) {
        this.beatTimerSec -= CYCLE_DURATION_SEC;
        this.shotIndex += 1;
        this.sideSign = seededUnitFloat(this.seed, this.shotIndex * 97 + 7) > 0.45 ? 1 : -1;
        this.sitBlendRemainingSec = 1.65;
      }
    }

    // 3. Evaluate desired choreography target parameters for active situation & beat
    this.evaluateBeatTarget(
      this.activeSituation,
      this.beatTimerSec,
      this.sideSign,
      spanScale,
      effSpdMps,
      this.beatTarget,
    );

    // 4. Lateral ridge-shoulder probe with strong hysteresis (before parameter smoothing!)
    if (ctx.nearestCenter && this.activeSituation !== 'space-limb') {
      this.terrainSideHoldSec += dt;
      const origSideSign = this.beatTarget.sideM >= 0 ? 1 : -1;
      const preferredSide = this.probeTerrainRidgeShoulder(
        ctx,
        fwd,
        right,
        up,
        this.beatTarget.aheadM,
        Math.abs(this.beatTarget.sideM),
        this.beatTarget.upM,
        upm,
      );
      if (preferredSide !== 0) {
        this.beatTarget.sideM = Math.abs(this.beatTarget.sideM) * preferredSide;
        if (preferredSide !== origSideSign) {
          this.beatTarget.dutchRad = -this.beatTarget.dutchRad;
        }
      }
    }

    // 5. Smoothly cross-fade beat target parameters across beat boundaries, situations & cycle wraps
    if (firstFrame) {
      this.smoothAheadM = this.beatTarget.aheadM;
      this.smoothSideM = this.beatTarget.sideM;
      this.smoothUpM = this.beatTarget.upM;
      this.smoothVelRatio = this.beatTarget.velRatio;
      this.smoothAimLeadSec = this.beatTarget.aimLeadSec;
      this.smoothCenterFov = this.beatTarget.desiredCenterFov;
      this.smoothDutchRad = this.beatTarget.dutchRad;
      this.smoothCanopyFocus = this.beatTarget.canopyFocusWeight;
    } else if (dt > 0) {
      const paramTau = this.sitBlendRemainingSec > 0 ? 0.68 : 0.22;
      const pAlpha = expBlend(dt, paramTau);
      this.smoothAheadM += (this.beatTarget.aheadM - this.smoothAheadM) * pAlpha;
      this.smoothSideM += (this.beatTarget.sideM - this.smoothSideM) * pAlpha;
      this.smoothUpM += (this.beatTarget.upM - this.smoothUpM) * pAlpha;
      this.smoothVelRatio += (this.beatTarget.velRatio - this.smoothVelRatio) * expBlend(dt, 0.28);
      this.smoothAimLeadSec += (this.beatTarget.aimLeadSec - this.smoothAimLeadSec) * expBlend(dt, 0.25);
      this.smoothCenterFov += (this.beatTarget.desiredCenterFov - this.smoothCenterFov) * expBlend(dt, 0.30);
      this.smoothDutchRad += (this.beatTarget.dutchRad - this.smoothDutchRad) * expBlend(dt, 0.32);
      this.smoothCanopyFocus += (this.beatTarget.canopyFocusWeight - this.smoothCanopyFocus) * expBlend(dt, 0.25);
    }

    const targetAheadM = this.smoothAheadM;
    let targetSideM = this.smoothSideM;
    let targetUpM = this.smoothUpM;

    // Dorsal crossover lift: if lateral target crosses near 0 while near aircraft longitude,
    // gracefully arc UP over the dorsal planform instead of slicing through the fuselage/wings.
    const crossLonFactor = Math.exp(-0.5 * (targetAheadM / Math.max(18, env.lengthM * 1.15)) ** 2);
    const crossLatFactor = Math.exp(-0.5 * (targetSideM / Math.max(10, env.spanM * 0.75)) ** 2);
    const dorsalLiftM = crossLonFactor * crossLatFactor * Math.max(15, env.spanM * 1.15);
    targetUpM += dorsalLiftM;

    // 6. Continuous Angular Tracking Demand Solver (ω ≈ v_transverse / d_miss)
    // Computes instantaneous AND predicted closest-approach angular demand, then C1-smoothly
    // widens miss distance & blends velocity matching BEFORE closest approach (ZERO ±12m step pop!).
    const desiredRelRaw = this.v6
      .copy(fwd).multiplyScalar(targetAheadM)
      .addScaledVector(right, targetSideM)
      .addScaledVector(up, targetUpM);

    // Estimate smooth waypoint velocity in jet-relative metres/sec
    if (!this.hasPrevDesiredRel || dt <= 1e-5) {
      this.prevDesiredRelM.copy(desiredRelRaw);
      this.waypointVelMps.set(0, 0, 0);
      this.hasPrevDesiredRel = true;
    } else {
      const instVel = this.v7.subVectors(desiredRelRaw, this.prevDesiredRelM).divideScalar(dt);
      const maxWaypointSpd = THREE.MathUtils.clamp(55 * spanScale + effSpdMps * 0.35, 65, 160);
      const instLen = instVel.length();
      if (instLen > maxWaypointSpd) instVel.multiplyScalar(maxWaypointSpd / instLen);
      this.waypointVelMps.lerp(instVel, expBlend(dt, 0.08));
      this.prevDesiredRelM.copy(desiredRelRaw);
    }

    // Effective relative velocity for angular-demand prediction (actual drone vel + planned beat vel)
    const evalPosM = firstFrame ? desiredRelRaw : this.relPosM;
    const evalVelMps = firstFrame ? this.waypointVelMps : this.v7.copy(this.relVelMps).lerp(this.waypointVelMps, 0.45);
    const curDistForOmega = Math.max(1.0, evalPosM.length());
    const rHatEval = this.v8.copy(evalPosM).divideScalar(curDistForOmega);
    const vRadEval = evalVelMps.dot(rHatEval);
    const vTransVec = this.v9.copy(evalVelMps).addScaledVector(rHatEval, -vRadEval);
    const vTransNow = vTransVec.length();
    const omegaNow = vTransNow / curDistForOmega;

    // Predictive time-to-closest-approach (CPA) angular demand
    const evalSpdSq = evalVelMps.lengthSq();
    const tCpa = evalSpdSq > 1.0 ? THREE.MathUtils.clamp(-evalPosM.dot(evalVelMps) / evalSpdSq, 0, 2.2) : 0;
    const pCpa = this.v10.copy(evalPosM).addScaledVector(evalVelMps, tCpa);
    const dMissCpa = Math.max(1.0, pCpa.length());
    const evalSpd = Math.sqrt(evalSpdSq);
    const omegaCpa = evalSpd / dMissCpa;
    const cpaProximity = 1.0 / (1.0 + (tCpa / 0.85) * (tCpa / 0.85));

    // Also include speed-scaled aerodynamic pass demand when velRatio deviates from 1 in atmosphere
    const aeroWeight = THREE.MathUtils.smoothstep(ctx.airDensity, 0.025, 0.15);
    const passDriftSpd = aeroWeight * Math.abs(1 - this.smoothVelRatio) * Math.min(effSpdMps, 340) * 0.45;
    const effectiveVTrans = Math.max(vTransNow, evalSpd * (0.35 + 0.65 * cpaProximity), passDriftSpd);

    const floorMissM = Math.max(minHullClearM * 1.12, env.lengthM * 0.92, 16.0);
    const reqMissForOmega = effectiveVTrans / (TARGET_OMEGA_MAX_RAD_S * 0.96);
    const targetMinMissM = Math.max(floorMissM, Math.min(72.0 * spanScale, reqMissForOmega));

    const curMissM = Math.hypot(targetSideM, targetUpM);
    const crossScaleM = Math.max(26.0, env.lengthM * 1.6 + effSpdMps * 0.09);
    const crossingProximity = Math.exp(-0.5 * (targetAheadM / crossScaleM) ** 2);
    const missDeficitM = targetMinMissM - curMissM;
    const expandM = smoothPositive(missDeficitM, 4.0) * (0.55 + 0.45 * crossingProximity);

    if (expandM > 1e-3) {
      const safeCurMiss = Math.max(1.0, curMissM);
      const sideSignNow = targetSideM >= 0 ? 1 : -1;
      const sideShare = Math.abs(targetSideM) > 1.0 ? Math.abs(targetSideM) / safeCurMiss : 0.86;
      const upShare = Math.abs(targetSideM) > 1.0 ? Math.max(0.2, targetUpM / safeCurMiss) : 0.50;
      const normShare = Math.hypot(sideShare, upShare);
      targetSideM += sideSignNow * expandM * (sideShare / normShare);
      targetUpM += expandM * (upShare / normShare) * 0.65;
    }

    // Smoothly blend longitudinal velocity match BEFORE closest approach if angular demand rises
    const peakOmegaDemand = Math.max(omegaNow, omegaCpa * cpaProximity);
    const velMatchAlpha = THREE.MathUtils.smoothstep(
      peakOmegaDemand,
      TARGET_OMEGA_MAX_RAD_S * 0.8,
      TARGET_OMEGA_MAX_RAD_S * 1.65,
    );

    // Recompute final desired relative waypoint in metres
    const desiredRelM = this.v6
      .copy(fwd).multiplyScalar(targetAheadM)
      .addScaledVector(right, targetSideM)
      .addScaledVector(up, targetUpM);

    // 7. Swept-Path (t + 0.35, 0.80, 1.35s) + 5-Point Camera-to-Jet LOS Terrain Guard
    if (ctx.nearestCenter) {
      const requiredLiftM = this.evaluateTerrainAndLosLiftM(
        ctx,
        desiredRelM,
        firstFrame ? desiredRelM : this.relPosM,
        firstFrame ? this.v11.set(0, 0, 0) : this.relVelMps,
        env,
        upm,
      );
      if (firstFrame) {
        this.terrainLiftSmoothM = requiredLiftM;
      } else if (dt > 0) {
        // Fast upward terrain protection, slow downward recovery -> zero ridge bounce!
        const liftTau = requiredLiftM > this.terrainLiftSmoothM ? 0.08 : 0.65;
        this.terrainLiftSmoothM += (requiredLiftM - this.terrainLiftSmoothM) * expBlend(dt, liftTau);
      }
      if (this.terrainLiftSmoothM > 1e-4) {
        desiredRelM.addScaledVector(up, this.terrainLiftSmoothM);
      }
    } else {
      this.terrainLiftSmoothM = 0;
    }

    // 8. Trajectory 1 — Position Trajectory (substepped critically damped + accel & jerk bounded + smooth hull repulsion)
    if (firstFrame) {
      // Ensure clean establishing distance outside hull on cold start
      const initDist = desiredRelM.length();
      const minInitDist = Math.max(env.spanM * 2.0, 34.0);
      if (initDist < minInitDist) {
        if (initDist > 1e-3) desiredRelM.multiplyScalar(minInitDist / initDist);
        else desiredRelM.copy(fwd).multiplyScalar(minInitDist * 0.85).addScaledVector(right, this.sideSign * minInitDist * 0.45).addScaledVector(up, minInitDist * 0.25);
      }
      this.relPosM.copy(desiredRelM);
      this.relVelMps.set(0, 0, 0);
      this.relAccelMps2.set(0, 0, 0);
      this.initialized = true;
    } else if (dt > 0) {
      // Feed-forward velocity = smoothed waypoint velocity attenuated cleanly by angular-demand velocity match
      const ffVelMps = this.v7.copy(this.waypointVelMps).multiplyScalar(1 - 0.55 * velMatchAlpha);
      const targetMissPlaneM = Math.max(minHullClearM, Math.hypot(targetSideM, targetUpM));

      const omegaPos = this.activeSituation === 'space-limb' ? 2.2 : 2.75;
      const maxAccelMps2 = THREE.MathUtils.clamp(42.0 * spanScale + effSpdMps * 0.24, 46.0, 140.0);
      const maxJerkMps3 = maxAccelMps2 * 7.0;
      const maxRelSpeedMps = THREE.MathUtils.clamp(55.0 * spanScale + effSpdMps * 0.38, 65.0, 185.0);
      const repulsionOuterM = minHullClearM * 1.42;

      const steps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP_SEC));
      const h = dt / steps;
      const accelFilterAlpha = expBlend(h, 0.045);

      for (let s = 0; s < steps; s++) {
        // Cascade critically-damped tracking controller with C∞ angular-demand shaping:
        // In the linear regime, vDes = ffVel + (ω/2)*(p_des - p) and aCmd = 2ω*(vDes - v) is
        // algebraically identical to ω²*(p_des - p) + 2ω*(ffVel - v) (exact ζ = 1.0 critical damping!).
        // Shaping BOTH instantaneous transverse speed AND approaching CPA speed against
        // TARGET_OMEGA_MAX_RAD_S guarantees ω = v_trans / d_miss stays smoothly <= ~1.15 rad/s
        // through Mach 0.83 front-quarter crosses, overtakes, and 22s cycle wraps!
        const curR = this.relPosM.length();
        const safeR = Math.max(curR, minHullClearM);
        const rHatStep = curR > 1e-3
          ? this.v10.copy(this.relPosM).divideScalar(curR)
          : this.v10.copy(right).multiplyScalar(this.sideSign * 0.75).addScaledVector(up, 0.66).normalize();

        const vDes = this.v9
          .subVectors(desiredRelM, this.relPosM)
          .multiplyScalar(0.5 * omegaPos)
          .add(ffVelMps);

        let vDesRad = vDes.dot(rHatStep);
        const vDesTrans = this.v12.copy(vDes).addScaledVector(rHatStep, -vDesRad);
        const vDesTransMag = vDesTrans.length();
        const maxVTransMps = TARGET_OMEGA_MAX_RAD_S * safeR;

        // Pre-CPA approach speed shaping: when closing inward toward the jet, limit approach
        // velocity smoothly so inertia doesn't convert into > 1.15 rad/s transverse speed at CPA!
        if (vDesRad < -1e-4) {
          const closingSpd = -vDesRad;
          const maxClosingForCpa = TARGET_OMEGA_MAX_RAD_S * Math.max(targetMissPlaneM, safeR * 0.55) * 1.12;
          vDesRad = -maxClosingForCpa * Math.tanh(closingSpd / maxClosingForCpa);
        }

        if (vDesTransMag > 1e-4) {
          const cappedTransMag = maxVTransMps * Math.tanh(vDesTransMag / maxVTransMps);
          // When transverse demand is high, bow smoothly outward along rHat to widen the miss arc before CPA
          const outwardBow = smoothPositive(vDesTransMag - maxVTransMps * 0.78, maxVTransMps * 0.25) * 0.28;
          vDes
            .copy(rHatStep)
            .multiplyScalar(vDesRad + outwardBow)
            .addScaledVector(vDesTrans, cappedTransMag / vDesTransMag);
        } else {
          vDes.copy(rHatStep).multiplyScalar(vDesRad);
        }

        const vDesMag = vDes.length();
        if (vDesMag > maxRelSpeedMps) {
          vDes.multiplyScalar(maxRelSpeedMps / vDesMag);
        }

        const aCmd = this.v8.subVectors(vDes, this.relVelMps).multiplyScalar(2.0 * omegaPos);

        // Smooth C2 repulsion field outside minimum hull radius (ZERO hard teleport!)
        const vRadStep = this.relVelMps.dot(rHatStep);
        if (curR < repulsionOuterM) {
          const pen = THREE.MathUtils.clamp((repulsionOuterM - curR) / Math.max(1.0, repulsionOuterM - minHullClearM), 0, 2.5);
          const repulseAccel = maxAccelMps2 * (0.45 * pen * pen + 1.15 * pen * pen * pen);
          aCmd.addScaledVector(rHatStep, repulseAccel);

          // Smoothly damp any inward radial velocity before touching minHullClearM
          const vInward = -vRadStep;
          if (vInward > 0) {
            aCmd.addScaledVector(rHatStep, vInward * (4.0 + 10.0 * pen));
          }
        }

        // Clamp desired acceleration magnitude
        const aCmdLen = aCmd.length();
        if (aCmdLen > maxAccelMps2) {
          aCmd.multiplyScalar(maxAccelMps2 / aCmdLen);
        }

        // Smoothly filter acceleration AND enforce explicit jerk bound |Δa| <= maxJerk * h
        const aFiltered = this.v9.copy(this.relAccelMps2).lerp(aCmd, accelFilterAlpha);
        const deltaA = this.v10.subVectors(aFiltered, this.relAccelMps2);
        const maxDeltaA = maxJerkMps3 * h;
        const deltaALen = deltaA.length();
        if (deltaALen > maxDeltaA) {
          deltaA.multiplyScalar(maxDeltaA / deltaALen);
        }
        this.relAccelMps2.add(deltaA);

        const aLen = this.relAccelMps2.length();
        if (aLen > maxAccelMps2) {
          this.relAccelMps2.multiplyScalar(maxAccelMps2 / aLen);
        }

        // Symplectic trapezoidal integration
        const vPrev = this.v11.copy(this.relVelMps);
        this.relVelMps.addScaledVector(this.relAccelMps2, h);
        const vLen = this.relVelMps.length();
        if (vLen > maxRelSpeedMps) {
          this.relVelMps.multiplyScalar(maxRelSpeedMps / vLen);
        }
        this.relPosM.addScaledVector(vPrev, 0.5 * h).addScaledVector(this.relVelMps, 0.5 * h);

        // Soft continuous hull barrier if extreme maneuver approaches minHullClearM
        const postR = this.relPosM.length();
        if (postR < minHullClearM) {
          const outDir = postR > 1e-3
            ? this.v10.copy(this.relPosM).divideScalar(postR)
            : this.v10.copy(right).multiplyScalar(this.sideSign * 0.75).addScaledVector(up, 0.66).normalize();
          const pushGap = minHullClearM - postR;
          this.relPosM.addScaledVector(outDir, pushGap * Math.min(1, h * 18.0));
          const vRad = this.relVelMps.dot(outDir);
          if (vRad < 0) {
            this.relVelMps.addScaledVector(outDir, -vRad * Math.min(1, h * 22.0));
          }
        }
      }
    }

    // Soft actual-position terrain floor guard (glides smoothly along ridges without popping or clipping)
    let terrainClearanceM = 1000;
    outPos.copy(ctx.jetPosition).addScaledVector(this.relPosM, upm);
    if (ctx.nearestCenter) {
      const metersPerUnit = Math.max(1e-9, ctx.kmPerUnit) * 1000;
      const surfR = ctx.sampleSurfaceRadius(outPos);
      const camDistU = outPos.distanceTo(ctx.nearestCenter);
      const curAglM = (camDistU - surfR) * metersPerUnit;
      const minHardClearM = Math.max(9.5, env.heightM * 1.45);
      if (curAglM < minHardClearM) {
        const liftNeededM = minHardClearM - curAglM;
        const radialUp = this.v8.subVectors(outPos, ctx.nearestCenter);
        if (radialUp.lengthSq() > 1e-12) radialUp.normalize();
        else radialUp.copy(up);

        this.relPosM.addScaledVector(radialUp, liftNeededM);
        const vDown = this.relVelMps.dot(radialUp);
        if (vDown < 0) {
          this.relVelMps.addScaledVector(radialUp, -vDown);
        }
        const aDown = this.relAccelMps2.dot(radialUp);
        if (aDown < 0) {
          this.relAccelMps2.addScaledVector(radialUp, -aDown);
        }
        outPos.copy(ctx.jetPosition).addScaledVector(this.relPosM, upm);
        terrainClearanceM = minHardClearM;
      } else {
        terrainClearanceM = curAglM;
      }
    }

    this.distanceM = this.relPosM.length();

    // 9. Trajectory 2 — Independent Predictive Aiming Trajectory
    // Opens generous lead room ahead of nose in front-quarter/trail shots;
    // centers cleanly on canopy/fuselage during wing-to-wing livery pace!
    const leadLimitM = Math.min(env.lengthM * 0.42, this.distanceM * 0.14);
    const leadM = THREE.MathUtils.clamp(effSpdMps * this.smoothAimLeadSec, -leadLimitM, leadLimitM);

    // Subtle canopy focus shift in aircraft local coordinates during tight wing-to-wing showcase
    const desiredAimRelM = this.v8.copy(fwd).multiplyScalar(leadM * (1 - 0.85 * this.smoothCanopyFocus));
    if (this.smoothCanopyFocus > 1e-3) {
      const canopyLocal = this.v9.set(0, env.heightM * 0.14, -env.lengthM * 0.14).applyQuaternion(ctx.jetQuaternion);
      desiredAimRelM.addScaledVector(canopyLocal, this.smoothCanopyFocus);
    }

    if (!this.trackInit || dt <= 0) {
      this.aimRelPosM.copy(desiredAimRelM);
      this.aimRelVelMps.set(0, 0, 0);
    } else {
      // Exact critically damped spring for aim point (Game Programming Gems 4)
      const aimTau = 0.15;
      const aimOmega = 2.0 / aimTau;
      const x = aimOmega * dt;
      const expFactor = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x);

      const dx = this.aimRelPosM.x - desiredAimRelM.x;
      const dy = this.aimRelPosM.y - desiredAimRelM.y;
      const dz = this.aimRelPosM.z - desiredAimRelM.z;

      const tx = (this.aimRelVelMps.x + aimOmega * dx) * dt;
      const ty = (this.aimRelVelMps.y + aimOmega * dy) * dt;
      const tz = (this.aimRelVelMps.z + aimOmega * dz) * dt;

      this.aimRelVelMps.set(
        (this.aimRelVelMps.x - aimOmega * tx) * expFactor,
        (this.aimRelVelMps.y - aimOmega * ty) * expFactor,
        (this.aimRelVelMps.z - aimOmega * tz) * expFactor,
      );
      this.aimRelPosM.set(
        desiredAimRelM.x + (dx + tx) * expFactor,
        desiredAimRelM.y + (dy + ty) * expFactor,
        desiredAimRelM.z + (dz + tz) * expFactor,
      );
    }

    // Scale-invariant look direction computed directly in jet-relative metres
    const lookFwd = this.v9.subVectors(this.aimRelPosM, this.relPosM);
    if (lookFwd.lengthSq() > 1e-6) lookFwd.normalize();
    else lookFwd.copy(fwd);

    // Horizon-consistent planetUp + zenith-safe overhead reveal + bounded Dutch roll (<= 13 deg)
    const dutchScale = ctx.reducedMotion ? 0.35 : 1.0;
    const boundedDutchRad = THREE.MathUtils.clamp(this.smoothDutchRad * dutchScale, -MAX_DUTCH_RAD, MAX_DUTCH_RAD);
    const orthoUp = this.computeZenithSafeUp(lookFwd, up, fwd, boundedDutchRad, this.v10);

    this.m1.lookAt(this.v11.set(0, 0, 0), lookFwd, orthoUp);
    this.q1.setFromRotationMatrix(this.m1).normalize();

    if (!this.trackInit) {
      this.trackQuat.copy(this.q1);
      this.trackInit = true;
    } else if (dt > 0) {
      const ang = this.trackQuat.angleTo(this.q1);
      if (ang > 1e-6) {
        const rawStep = ang * expBlend(dt, 0.062);
        const maxStep = MAX_SLEW_RATE_RAD_S * dt;
        const softStep = maxStep > 1e-6 ? maxStep * Math.tanh(rawStep / maxStep) : 0;
        const tSlerp = Math.min(1, softStep / ang);
        this.trackQuat.slerp(this.q1, tSlerp).normalize();
      }
    }

    outQuat.copy(this.trackQuat);

    // 10. Unified Rectangular Wide-Angle Lens & Responsive Center FOV
    computeRectangularLensParams(
      this.flybyLensWeights,
      ctx.goproLensMode ?? 'superview',
      lensStyle,
      this.distanceM,
      this.lensParams,
    );

    if (firstFrame || dt <= 0) {
      this.centerFovDeg = this.smoothCenterFov;
    } else {
      this.centerFovDeg += (this.smoothCenterFov - this.centerFovDeg) * expBlend(dt, 0.24);
    }
    const displayedFovDeg = computeResponsiveFovDeg(this.centerFovDeg, 1, ctx.aspect, 76);
    const preWarpFovDeg = solvePreWarpFovDeg(displayedFovDeg, this.lensParams.k1, this.lensParams.k2, 104);

    // Compute final instantaneous angular tracking demand for diagnostics & motion-blur coordination
    const finalDist = Math.max(1.0, this.distanceM);
    const finalRHat = this.v11.copy(this.relPosM).divideScalar(finalDist);
    const finalVRad = this.relVelMps.dot(finalRHat);
    const finalVTrans = this.v12.copy(this.relVelMps).addScaledVector(finalRHat, -finalVRad).length();
    const finalOmega = finalVTrans / finalDist;

    // Populate zero-GC result struct
    this.result.situation = this.activeSituation;
    this.result.beatName = this.beatTarget.beatName;
    this.result.beatTimerSec = this.beatTimerSec;
    this.result.shotIndex = this.shotIndex;
    this.result.sideSign = this.sideSign;
    this.result.distanceM = this.distanceM;
    this.result.displayedFovDeg = displayedFovDeg;
    this.result.preWarpFovDeg = preWarpFovDeg;
    this.result.lensK1 = this.lensParams.k1;
    this.result.lensK2 = this.lensParams.k2;
    this.result.dutchRad = boundedDutchRad;
    this.result.angularDemandRadPerSec = finalOmega;
    this.result.relativeSpeedMps = this.relVelMps.length();
    this.result.terrainClearanceM = terrainClearanceM;
    this.result.relativeVelocityWorld.copy(this.relVelMps).multiplyScalar(upm);

    return this.result;
  }

  /** Resolve airframe envelope without heap allocation even when caller omits `airframeEnvelope`. */
  private resolveEnvelope(ctx: FlybyUpdateContext): FlybyEnvelopeLike {
    if (ctx.airframeEnvelope) return ctx.airframeEnvelope;
    const len = Math.max(6, ctx.jetLengthM || 14);
    this.fallbackEnv.lengthM = len;
    this.fallbackEnv.spanM = len * 0.72;
    this.fallbackEnv.heightM = len * 0.25;
    return this.fallbackEnv;
  }

  /**
   * Compute a singularity-free lateral `right` axis orthogonal to `fwd` and `planetUp`.
   * Preserves continuity cleanly through vertical climbs/dives without 180-degree flips.
   */
  private computeStableRight(
    fwd: THREE.Vector3,
    up: THREE.Vector3,
    jetQuat: THREE.Quaternion,
    out: THREE.Vector3,
  ): THREE.Vector3 {
    out.crossVectors(fwd, up);
    const crossLen = out.length();
    if (crossLen > 0.12) {
      out.divideScalar(crossLen);
      return out;
    }

    // Near vertical flight: project previous right (or jet right) perpendicular to `fwd`
    const fallback = this.v13;
    if (this.basisInit && this.prevRight.lengthSq() > 0.25) {
      fallback.copy(this.prevRight);
    } else {
      fallback.set(1, 0, 0).applyQuaternion(jetQuat);
    }
    fallback.addScaledVector(fwd, -fallback.dot(fwd));
    if (fallback.lengthSq() < 1e-6) {
      fallback.set(1, 0, 0).applyQuaternion(jetQuat);
      fallback.addScaledVector(fwd, -fallback.dot(fwd));
    }
    if (fallback.lengthSq() < 1e-6) {
      fallback.set(0, 0, 1).cross(fwd);
    }
    fallback.normalize();

    if (crossLen > 1e-4) {
      out.divideScalar(crossLen);
      if (out.dot(fallback) < 0) fallback.negate();
      const blend = THREE.MathUtils.smoothstep(crossLen, 1e-4, 0.12);
      out.lerp(fallback, 1 - blend).normalize();
    } else {
      out.copy(fallback);
    }
    return out;
  }

  /**
   * Horizon-consistent up vector that blends smoothly with `fwd` when the camera looks nearly
   * straight down/up during overhead reveals, preventing zenith spin, plus tasteful bounded Dutch roll.
   */
  private computeZenithSafeUp(
    lookFwd: THREE.Vector3,
    planetUp: THREE.Vector3,
    fwd: THREE.Vector3,
    dutchRad: number,
    out: THREE.Vector3,
  ): THREE.Vector3 {
    const zenithDot = Math.abs(lookFwd.dot(planetUp));
    const zenithBlend = THREE.MathUtils.smoothstep(zenithDot, 0.82, 0.985);
    out.copy(planetUp).multiplyScalar(1 - zenithBlend).addScaledVector(fwd, zenithBlend);
    out.addScaledVector(lookFwd, -out.dot(lookFwd));
    if (out.lengthSq() > 1e-6) {
      out.normalize();
    } else {
      out.copy(this.prevRight).cross(lookFwd);
      if (out.lengthSq() > 1e-6) out.normalize();
      else out.set(0, 1, 0);
    }

    const effDutch = dutchRad * (1 - zenithBlend);
    if (Math.abs(effDutch) > 1e-4) {
      this.q2.setFromAxisAngle(lookFwd, THREE.MathUtils.clamp(effDutch, -MAX_DUTCH_RAD, MAX_DUTCH_RAD));
      out.applyQuaternion(this.q2).normalize();
    }
    return out;
  }

  /**
   * Evaluate the C1-continuous CarX 4-beat 22.0s choreography or specialized maneuver showcase.
   * Mutates `out` in-place (zero allocations).
   */
  private evaluateBeatTarget(
    sit: FlybySituation,
    t: number,
    side: number,
    spanScale: number,
    effSpdMps: number,
    out: BeatTargetParams,
  ): void {
    out.canopyFocusWeight = 0;

    if (sit === 'cobra-high-aoa') {
      // Wide oblique beam showcase outside pitch plane so high-AoA silhouette reads unmistakably
      out.beatName = 'cobra-showcase';
      const phase = t * 0.65;
      out.aheadM = Math.cos(phase) * 22.0 * spanScale;
      out.sideM = 34.0 * spanScale * side;
      out.upM = (16.0 + 6.0 * Math.sin(phase)) * spanScale;
      out.velRatio = 0.94;
      out.aimLeadSec = 0.02;
      out.desiredCenterFov = 57.0;
      out.dutchRad = -0.09 * side;
      return;
    }

    if (sit === 'roll-stunt') {
      // Climbs outside the roll maneuver plane so wing planform & twist read unmistakably
      out.beatName = 'roll-outside-plane';
      const sweep = Math.sin(t * 0.72);
      out.aheadM = sweep * 20.0 * spanScale;
      out.sideM = 30.0 * spanScale * side;
      out.upM = (22.0 + 6.0 * Math.cos(t * 0.58)) * spanScale;
      out.velRatio = 0.95;
      out.aimLeadSec = 0.05;
      out.desiredCenterFov = 55.5;
      out.dutchRad = 0.11 * side * sweep;
      return;
    }

    if (sit === 'vertical-climb') {
      // Dramatic climbing chase arc
      out.beatName = 'vertical-climb-arc';
      out.aheadM = (-18.0 + 8.0 * Math.sin(t * 0.52)) * spanScale;
      out.sideM = 30.0 * spanScale * side;
      out.upM = (8.0 + 6.0 * Math.cos(t * 0.52)) * spanScale;
      out.velRatio = 0.96;
      out.aimLeadSec = 0.09;
      out.desiredCenterFov = 56.0;
      out.dutchRad = 0.06 * side;
      return;
    }

    if (sit === 'space-limb') {
      // Orbital planet-limb showcase behind/beside sunlit fighter
      out.beatName = 'space-limb-pan';
      const theta = t * 0.26;
      out.aheadM = Math.sin(theta) * 28.0 * spanScale;
      out.sideM = Math.cos(theta) * 34.0 * spanScale * side;
      out.upM = 15.0 * spanScale;
      out.velRatio = 0.99;
      out.aimLeadSec = 0.02;
      out.desiredCenterFov = 52.0;
      out.dutchRad = 0;
      return;
    }

    if (sit === 'canyon-turn') {
      // Sweeping outer-apex CarX turn: reveals wing bank silhouette against rushing ground
      out.beatName = 'canyon-apex-sweep';
      const turnDir = this.canyonTurnSign;
      out.aheadM = -Math.cos(t * 0.78) * 24.0 * spanScale;
      out.sideM = 31.0 * spanScale * turnDir;
      out.upM = (13.5 + 5.0 * Math.sin(t * 0.7)) * spanScale;
      out.velRatio = 0.94;
      out.aimLeadSec = 0.10;
      out.desiredCenterFov = 55.0;
      out.dutchRad = 0.11 * turnDir;
      return;
    }

    // Default 'low-pass': Full 4-beat 22.0s CarX continuous choreography cycle
    if (t < 3.2) {
      // Beat 0 (0.0 - 3.2s): Strong front-quarter approach -> jet crosses revealing upper surfaces & livery ->
      // drone banks & smoothly reacquires from above/behind so any player stunt stays readable.
      out.beatName = 'front-quarter-cross';
      const u = smootherstep(t, 0, 3.2);
      const startAhead = THREE.MathUtils.clamp(effSpdMps * 0.25, 46.0, 72.0) * Math.min(1.22, spanScale);
      out.aheadM = THREE.MathUtils.lerp(startAhead, -20.0 * spanScale, u);
      out.sideM = THREE.MathUtils.lerp(26.0, 21.0, u) * spanScale * side;
      out.upM = (THREE.MathUtils.lerp(12.0, 15.0, u) + 4.5 * Math.sin(Math.PI * u)) * spanScale;
      out.velRatio = THREE.MathUtils.lerp(0.55, 0.90, u);
      out.aimLeadSec = THREE.MathUtils.lerp(0.09, 0.10, u);
      out.desiredCenterFov = THREE.MathUtils.lerp(53.0, 55.0, u);
      out.dutchRad = THREE.MathUtils.lerp(-0.10, 0.06, u) * side;
      return;
    }

    if (t < 7.8) {
      // Beat 1 (3.2 - 7.8s): Low trailing/quarter depth-layer pace -> terrain ridges, clouds, coastline,
      // or city rush dramatically at a second depth rate while the jet stays crisp and legible.
      out.beatName = 'depth-layer-trail';
      const u = smootherstep(t, 3.2, 7.8);
      out.aheadM = THREE.MathUtils.lerp(-20.0, -30.0, u) * spanScale;
      out.sideM = THREE.MathUtils.lerp(21.0, 17.5, u) * spanScale * side;
      out.upM = THREE.MathUtils.lerp(15.0, 7.2, smootherstep(t, 3.2, 6.4)) * spanScale;
      out.velRatio = 0.96;
      out.aimLeadSec = THREE.MathUtils.lerp(0.10, 0.11, u);
      out.desiredCenterFov = THREE.MathUtils.lerp(55.0, 56.0, u);
      out.dutchRad = THREE.MathUtils.lerp(0.06, 0.07, u) * side;
      return;
    }

    if (t < 14.2) {
      // Beat 2 (7.8 - 14.2s): Real CarX overtake!
      // Closes from trailing -> tight velocity-matched wing-to-wing canopy & livery pace (near-zero blur!) ->
      // smoothly accelerates ahead into front-quarter hero view with generous lead room.
      out.beatName = 'overtake-front-quarter';
      if (t < 10.0) {
        // 2a: Close smoothly from trailing into wing-to-wing formation
        const u = smootherstep(t, 7.8, 10.0);
        out.aheadM = THREE.MathUtils.lerp(-30.0, 1.0, u) * spanScale;
        out.sideM = THREE.MathUtils.lerp(17.5, 16.8, u) * spanScale * side;
        out.upM = THREE.MathUtils.lerp(7.2, 6.8, u) * spanScale;
        out.velRatio = THREE.MathUtils.lerp(1.06, 1.01, u);
        out.aimLeadSec = THREE.MathUtils.lerp(0.11, 0.0, u);
        out.desiredCenterFov = THREE.MathUtils.lerp(56.0, 50.5, u);
        out.dutchRad = THREE.MathUtils.lerp(0.07, 0.0, u) * side;
        out.canopyFocusWeight = u * 0.85;
      } else if (t < 11.8) {
        // 2b: Tight velocity-matched wing-to-wing livery & canopy showcase (near-zero relative angular blur!)
        const u = smootherstep(t, 10.0, 11.8);
        out.aheadM = THREE.MathUtils.lerp(1.0, 5.5, u) * spanScale;
        out.sideM = THREE.MathUtils.lerp(16.8, 17.5, u) * spanScale * side;
        out.upM = THREE.MathUtils.lerp(6.8, 7.4, u) * spanScale;
        out.velRatio = 1.0;
        out.aimLeadSec = 0.0;
        out.desiredCenterFov = THREE.MathUtils.lerp(50.5, 50.0, u);
        out.dutchRad = THREE.MathUtils.lerp(0.0, -0.02, u) * side;
        out.canopyFocusWeight = 0.85 + 0.15 * Math.sin(Math.PI * u);
      } else {
        // 2c: Smoothly accelerate ahead into commanding front-quarter view with generous lead room
        const u = smootherstep(t, 11.8, 14.2);
        out.aheadM = THREE.MathUtils.lerp(5.5, 36.0, u) * spanScale;
        out.sideM = THREE.MathUtils.lerp(17.5, 23.0, u) * spanScale * side;
        out.upM = THREE.MathUtils.lerp(7.4, 12.0, u) * spanScale;
        out.velRatio = THREE.MathUtils.lerp(1.03, 1.07, Math.sin(Math.PI * u));
        out.aimLeadSec = THREE.MathUtils.lerp(0.0, 0.05, u);
        out.desiredCenterFov = THREE.MathUtils.lerp(50.0, 51.5, u);
        out.dutchRad = THREE.MathUtils.lerp(-0.02, -0.09, u) * side;
        out.canopyFocusWeight = (1 - u) * 0.85;
      }
      return;
    }

    // Beat 3 (14.2 - 22.0s): Climbs outside maneuver plane toward overhead reveal ->
    // drops smoothly back beside the jet -> lets aircraft streak away into the world before next pass.
    out.beatName = 'overhead-wide-exit';
    if (t < 17.6) {
      // 3a: Overhead reveal climb (wing planform & bank/roll read unmistakably)
      const u = smootherstep(t, 14.2, 17.6);
      out.aheadM = THREE.MathUtils.lerp(36.0, 4.0, u) * spanScale;
      out.sideM = THREE.MathUtils.lerp(23.0, 16.0, u) * spanScale * side;
      out.upM = THREE.MathUtils.lerp(12.0, 38.0, u) * spanScale;
      out.velRatio = THREE.MathUtils.lerp(0.98, 0.94, u);
      out.aimLeadSec = THREE.MathUtils.lerp(0.05, 0.02, u);
      out.desiredCenterFov = THREE.MathUtils.lerp(51.5, 53.5, u);
      out.dutchRad = THREE.MathUtils.lerp(-0.09, 0.0, u) * side;
    } else if (t < 19.6) {
      // 3b: Drop smoothly back beside the jet
      const u = smootherstep(t, 17.6, 19.6);
      out.aheadM = THREE.MathUtils.lerp(4.0, -16.0, u) * spanScale;
      out.sideM = THREE.MathUtils.lerp(16.0, 26.0, u) * spanScale * side;
      out.upM = THREE.MathUtils.lerp(38.0, 13.0, u) * spanScale;
      out.velRatio = THREE.MathUtils.lerp(0.94, 0.84, u);
      out.aimLeadSec = THREE.MathUtils.lerp(0.02, 0.08, u);
      out.desiredCenterFov = THREE.MathUtils.lerp(53.5, 55.5, u);
      out.dutchRad = THREE.MathUtils.lerp(0.0, 0.06, u) * side;
    } else {
      // 3c: Wide streak-away exit into the vast surrounding world
      const u = smootherstep(t, 19.6, CYCLE_DURATION_SEC);
      out.aheadM = THREE.MathUtils.lerp(-16.0, -58.0, u) * spanScale;
      out.sideM = THREE.MathUtils.lerp(26.0, 34.0, u) * spanScale * side;
      out.upM = THREE.MathUtils.lerp(13.0, 16.0, u) * spanScale;
      out.velRatio = THREE.MathUtils.lerp(0.84, 0.65, u);
      out.aimLeadSec = THREE.MathUtils.lerp(0.08, 0.14, u);
      out.desiredCenterFov = THREE.MathUtils.lerp(55.5, 58.5, u);
      out.dutchRad = THREE.MathUtils.lerp(0.06, 0.02, u) * side;
    }
  }

  /**
   * Probe left vs right ridge shoulders ahead of the drone with strong hysteresis so the drone
   * glides cleanly to the lower-terrain side instead of scraping ridges or oscillating left-right.
   * Returns `+1`, `-1`, or `0` (no terrain override needed).
   */
  private probeTerrainRidgeShoulder(
    ctx: FlybyUpdateContext,
    fwd: THREE.Vector3,
    right: THREE.Vector3,
    up: THREE.Vector3,
    aheadM: number,
    absSideM: number,
    upM: number,
    upm: number,
  ): number {
    if (!ctx.nearestCenter || absSideM < 4.0) return 0;
    const metersPerUnit = Math.max(1e-9, ctx.kmPerUnit) * 1000;
    const lookForwardOffset = this.v11.copy(ctx.jetVelocity).multiplyScalar(0.55);

    const probeCur = this.v12
      .copy(ctx.jetPosition)
      .add(lookForwardOffset)
      .addScaledVector(fwd, aheadM * upm)
      .addScaledVector(right, absSideM * this.terrainSideSign * upm)
      .addScaledVector(up, upM * upm);

    const probeOpp = this.v13
      .copy(ctx.jetPosition)
      .add(lookForwardOffset)
      .addScaledVector(fwd, aheadM * upm)
      .addScaledVector(right, -absSideM * this.terrainSideSign * upm)
      .addScaledVector(up, upM * upm);

    const curSurfR = ctx.sampleSurfaceRadius(probeCur);
    const oppSurfR = ctx.sampleSurfaceRadius(probeOpp);
    const curAglM = (probeCur.distanceTo(ctx.nearestCenter) - curSurfR) * metersPerUnit;
    const oppAglM = (probeOpp.distanceTo(ctx.nearestCenter) - oppSurfR) * metersPerUnit;

    const threatThresholdM = 28.0;
    // Only consider switching side if current ridge shoulder is genuinely threatened AND opposite
    // side is clearer by at least TERRAIN_SIDE_HYSTERESIS_M AND hold cooldown has elapsed.
    if (
      curAglM < threatThresholdM &&
      oppAglM > curAglM + TERRAIN_SIDE_HYSTERESIS_M &&
      this.terrainSideHoldSec >= TERRAIN_SIDE_HOLD_SEC
    ) {
      this.terrainSideSign = -this.terrainSideSign;
      this.terrainSideHoldSec = 0;
      this.sitBlendRemainingSec = Math.max(this.sitBlendRemainingSec, 0.7);
      return this.terrainSideSign;
    }

    // Keep current terrain-cleared side while terrain remains tight
    if (curAglM < threatThresholdM + 16.0 || oppAglM < threatThresholdM) {
      return this.terrainSideSign;
    }

    // High above terrain: sync terrainSideSign passively with choreography sideSign
    this.terrainSideSign = this.sideSign;
    return 0;
  }

  /**
   * Evaluate required upward clearance (in metres) combining:
   * - Current desired waypoint terrain clearance
   * - 3-point swept future trajectory lookahead (`t + 0.35s, 0.80s, 1.35s`)
   * - 5-point camera-to-jet line-of-sight (LOS) terrain check (`0.18, 0.36, 0.54, 0.72, 0.88`)
   */
  private evaluateTerrainAndLosLiftM(
    ctx: FlybyUpdateContext,
    desiredRelM: THREE.Vector3,
    curRelM: THREE.Vector3,
    curRelVelMps: THREE.Vector3,
    env: FlybyEnvelopeLike,
    upm: number,
  ): number {
    if (!ctx.nearestCenter) return 0;
    const metersPerUnit = Math.max(1e-9, ctx.kmPerUnit) * 1000;
    const minDroneClearM = Math.max(12.5, env.heightM * 1.8);
    const minLosClearM = 6.0;

    let maxRequiredLiftM = 0;

    // A. Instantaneous desired waypoint terrain clearance
    const desiredWorld = this.v11.copy(ctx.jetPosition).addScaledVector(desiredRelM, upm);
    const surfNow = ctx.sampleSurfaceRadius(desiredWorld);
    const aglNowM = (desiredWorld.distanceTo(ctx.nearestCenter) - surfNow) * metersPerUnit;
    if (aglNowM < minDroneClearM) {
      maxRequiredLiftM = Math.max(maxRequiredLiftM, minDroneClearM - aglNowM);
    }

    // B. 3-point swept future trajectory lookahead (t + 0.35s, 0.80s, 1.35s)
    const samplePt = this.v12;
    for (let i = 0; i < SWEPT_LOOKAHEAD_TIMES.length; i++) {
      const tau = SWEPT_LOOKAHEAD_TIMES[i];
      const weight = SWEPT_LOOKAHEAD_WEIGHTS[i];

      // Sample along live swept drone trajectory
      samplePt
        .copy(ctx.jetPosition)
        .addScaledVector(ctx.jetVelocity, tau)
        .addScaledVector(curRelM, upm)
        .addScaledVector(curRelVelMps, tau * upm);

      const surfSwept = ctx.sampleSurfaceRadius(samplePt);
      const aglSweptM = (samplePt.distanceTo(ctx.nearestCenter) - surfSwept) * metersPerUnit;
      if (aglSweptM < minDroneClearM) {
        maxRequiredLiftM = Math.max(maxRequiredLiftM, (minDroneClearM - aglSweptM) * weight * 1.12);
      }

      // Also probe forward along desired waypoint path
      samplePt.copy(desiredWorld).addScaledVector(ctx.jetVelocity, tau);
      const surfDes = ctx.sampleSurfaceRadius(samplePt);
      const aglDesM = (samplePt.distanceTo(ctx.nearestCenter) - surfDes) * metersPerUnit;
      if (aglDesM < minDroneClearM) {
        maxRequiredLiftM = Math.max(maxRequiredLiftM, (minDroneClearM - aglDesM) * weight * 1.08);
      }
    }

    // C. 5-point camera-to-jet LOS terrain check (0.18, 0.36, 0.54, 0.72, 0.88)
    for (let i = 0; i < LOS_SAMPLE_FRACTIONS.length; i++) {
      const f = LOS_SAMPLE_FRACTIONS[i];
      samplePt.lerpVectors(desiredWorld, ctx.jetPosition, f);
      const midSurf = ctx.sampleSurfaceRadius(samplePt);
      const midAglM = (samplePt.distanceTo(ctx.nearestCenter) - midSurf) * metersPerUnit;
      if (midAglM < minLosClearM) {
        const deficitM = minLosClearM - midAglM;
        // Geometric lever arm: lifting camera by deficit / (1 - f) clears ridge at fraction f
        const lever = Math.min(2.15, 1.0 / Math.max(0.12, 1.0 - f));
        maxRequiredLiftM = Math.max(maxRequiredLiftM, deficitM * lever);
      }
    }

    return maxRequiredLiftM;
  }
}
