import * as THREE from 'three';
import type { JetHeadOffset, JetView } from './JetTelemetry';
import { PilotHeadMotion, type PilotHeadPose } from './PilotHeadMotion';
import {
  computeRectangularLensParams,
  loadSavedFlightLensStyle,
  saveFlightLensStyle,
  solvePreWarpFovDeg,
  type FlightLensStyle,
  type GoProLensMode,
  type LensModeWeights,
  type RectangularLensParams,
} from './LensOptics';
import {
  createChaseFramingState,
  defaultAirframeEnvelope,
  resetChaseFramingState,
  shiftChaseFramingOriginAndSpin,
  solveChaseCameraFrame,
  type AirframeEnvelope,
  type ChaseFramingMetrics,
  type ChaseFramingState,
  type ChaseSolveContext,
  type HudSafeRect,
} from './ChaseFraming';
import {
  FlybyDirector,
  type FlybySituation,
  type FlybyUpdateContext,
} from './FlybyDirector';
import {
  CameraTransitionBlender,
  type TransitionBeginInput,
  type TransitionFrameInput,
  type TransitionFrameOutput,
  type TransitionWeights,
} from './CameraTransitions';

export type { FlightLensStyle, GoProLensMode, RectangularLensParams } from './LensOptics';
export {
  buildAirframeEnvelope,
  defaultAirframeEnvelope,
  evaluateChaseEnvelopeProjection,
  type AirframeEnvelope,
  type ChaseFramingMetrics,
  type HudSafeRect,
} from './ChaseFraming';
export type { FlybySituation } from './FlybyDirector';
export type { TransitionKind } from './CameraTransitions';

export type GoProRollMode = 'fpv' | 'horizon-lock';

export const GOPRO_LENS_ORDER: readonly GoProLensMode[] = ['superview', 'wide', 'linear'];
export const FLIGHT_LENS_STYLE_ORDER: readonly FlightLensStyle[] = ['wide', 'subtle', 'linear'];

export interface EffectiveCameraState {
  view: JetView;
  worldPosition: THREE.Vector3;
  quaternion: THREE.Quaternion;
  preWarpFovDeg: number;
  displayedFovDeg: number;
  near: number;
  far: number;
  overlayNear: number;
  overlayFar: number;
  interiorWeight: number;
  goproWeight: number;
  goproProjectionWeight: number;
  helmetWeight: number;
  hudGlassWeight: number;
  externalHudWeight: number;
  flybyWeight: number;
  pilotBodyVisible: boolean;
  crewHeadVisible: boolean;
  canopyInsideWeight: number;
  exposureTargetBias: number;
  actionCamVibration: number;
  goproRollMode: GoProRollMode;
  goproLensMode: GoProLensMode;
  flightLensStyle: FlightLensStyle;
  lensK1: number;
  lensK2: number;
  chaseDistM: number;
  chaseZoomScale: number;
  flybySituation: FlybySituation;
  flybyBeatName: string;
  fovKickDeg: number;
  headOffset: JetHeadOffset;
  isCut: boolean;
}

export interface SphericalHorizonMetrics {
  horizonDistanceKm: number;
  dipAngleDeg: number;
  angularRadiusDeg: number;
  apparentDiameterFrac: number;
}

export interface FlightCameraUpdateContext {
  dt: number;
  timeSec: number;
  aspect: number;
  upm: number;
  kmPerUnit: number;
  airDensity: number;
  speedMps: number;
  mach: number;
  gLoad: number;
  aoaDeg: number;
  aosDeg: number;
  throttle: number;
  boosting: boolean;
  afterburnerStage: number;
  airbrakeActive: boolean;
  buffetFactor: number;
  cobraT: number;
  fbwMode: 'norm' | 'high-g' | 'psm';
  shakeInput: number;
  vibration: number;
  jetPosition: THREE.Vector3;
  jetQuaternion: THREE.Quaternion;
  jetVelocity: THREE.Vector3;
  jetRates: THREE.Vector3;
  jetLengthM: number;
  eyeLocal: THREE.Vector3;
  goproMountLocal: THREE.Vector3;
  nearestCenter: THREE.Vector3 | null;
  nearestRadius: number;
  hasHorizon: boolean;
  planetUp: THREE.Vector3;
  sampleSurfaceRadius: (worldPoint: THREE.Vector3) => number;
  lookTarget: THREE.Vector2;
  lookDragging: boolean;
  mouseHeadActive: boolean;
  lastHeadMoveMs: number;
  nowMs: number;
  insideFovTarget: number;
  chaseDistTarget: number;
  chaseZoomScale?: number;
  airframeEnvelope?: AirframeEnvelope;
  gearDown?: boolean;
  onGround?: boolean;
  cloudInside?: number;
  flightLensStyle?: FlightLensStyle;
  reducedMotion?: boolean;
  hudExclusions?: readonly HudSafeRect[];
  cutsceneActive: boolean;
  landingActive: boolean;
}

/** Smooth quintic Hermite S-curve with zero 1st & 2nd derivatives at endpoints. */
export function quinticEase(t: number): number {
  const x = THREE.MathUtils.clamp(t, 0, 1);
  return x * x * x * (10 + x * (-15 + x * 6));
}

/** Frame-rate-independent exponential smoothing factor for time constant `tauSec`. */
export function expBlend(dt: number, tauSec: number): number {
  if (dt <= 0) return 0;
  return 1 - Math.exp(-dt / Math.max(1e-4, tauSec));
}

/**
 * Exact Game Programming Gems 4 critically-damped spring stepper.
 * Unconditionally stable across 30/60/120 FPS and large frame hitches while preserving velocity.
 */
export function stepCriticallyDamped(
  current: number,
  velocity: number,
  target: number,
  smoothTimeSec: number,
  dt: number,
): [number, number] {
  if (dt <= 0) return [current, velocity];
  const tau = Math.max(1e-4, smoothTimeSec);
  const omega = 2.0 / tau;
  const x = omega * dt;
  const exp = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (velocity + omega * change) * dt;
  const nextVel = (velocity - omega * temp) * exp;
  const nextVal = target + (change + temp) * exp;
  return [nextVal, nextVel];
}

function stepSpringInto(
  current: number,
  velocity: number,
  target: number,
  smoothTimeSec: number,
  dt: number,
  out: [number, number],
): void {
  if (dt <= 0) {
    out[0] = current;
    out[1] = velocity;
    return;
  }
  const tau = Math.max(1e-4, smoothTimeSec);
  const omega = 2.0 / tau;
  const x = omega * dt;
  const exp = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (velocity + omega * change) * dt;
  out[1] = (velocity - omega * temp) * exp;
  out[0] = target + (change + temp) * exp;
}

/** Interpolate vertical FOV angles in focal / tan(FOV/2) space so linear scale feels consistent. */
export function lerpFocalFovDeg(fovADeg: number, fovBDeg: number, t: number): number {
  const alpha = THREE.MathUtils.clamp(t, 0, 1);
  const ta = Math.tan(THREE.MathUtils.degToRad(THREE.MathUtils.clamp(fovADeg, 5, 165)) * 0.5);
  const tb = Math.tan(THREE.MathUtils.degToRad(THREE.MathUtils.clamp(fovBDeg, 5, 165)) * 0.5);
  const tanHalf = ta + (tb - ta) * alpha;
  return THREE.MathUtils.clamp(2 * THREE.MathUtils.radToDeg(Math.atan(tanHalf)), 5, 165);
}

/** Compute bounded focal-length boost multiplier cleanly separating atmospheric Mach from vacuum flight. */
export function computeFovBoostFactor(params: {
  airDensity: number;
  mach: number;
  speedMps: number;
  boosting: boolean;
  afterburnerStage: number;
}): number {
  const airWeight = THREE.MathUtils.smoothstep(params.airDensity, 0.004, 0.12);
  const aeroMach = Math.max(0, params.mach);
  const machFactor = airWeight * THREE.MathUtils.clamp((aeroMach - 0.72) * 0.11, 0, 0.14);
  const abFactor = (params.boosting ? 0.085 : 0) + Math.max(0, params.afterburnerStage) * 0.015;
  const vacuumWeight = 1 - airWeight;
  const speedLog = params.speedMps > 400 ? Math.min(0.055, Math.log10(params.speedMps / 400) * 0.022) : 0;
  return 1 + machFactor + abFactor * (0.6 + 0.4 * airWeight) + vacuumWeight * (speedLog + (params.boosting ? 0.045 : 0));
}

/** Adjust vertical FOV in tan(FOV/2) space across portrait, 16:9, and ultrawide screens cleanly. */
export function computeResponsiveFovDeg(
  baseDeg: number,
  focalBoostFactor: number,
  aspect: number,
  maxDeg: number,
): number {
  const safeAspect = Math.max(0.35, Number.isFinite(aspect) ? aspect : 16 / 9);
  const clampedBase = THREE.MathUtils.clamp(baseDeg, 12, maxDeg);
  const baseTan = Math.tan(THREE.MathUtils.degToRad(clampedBase) * 0.5) * Math.max(0.75, focalBoostFactor);
  const portraitScale = safeAspect < 1.15 ? 1 + Math.min(0.36, (1.15 - safeAspect) * 0.45) : 1;
  const ultraScale = safeAspect > 2.25 ? 1 - Math.min(0.10, (safeAspect - 2.25) * 0.055) : 1;
  const effTan = baseTan * portraitScale * ultraScale;
  return THREE.MathUtils.clamp(2 * THREE.MathUtils.radToDeg(Math.atan(effTan)), 14, maxDeg);
}

/** Compute effective displayed GoPro FOV accounting for lens mode. */
export function goproDisplayedFovDeg(preWarpDeg: number, lensMode: GoProLensMode): number {
  if (lensMode === 'superview') return THREE.MathUtils.clamp(preWarpDeg * 1.24, preWarpDeg, 146);
  if (lensMode === 'wide') return THREE.MathUtils.clamp(preWarpDeg * 1.12, preWarpDeg, 134);
  return THREE.MathUtils.clamp(preWarpDeg, 20, 120);
}

/** Exact geometric spherical horizon distance sqrt(2Rh + h^2), dip angle, and limb framing diagnostics. */
export function computeSphericalHorizonMetrics(
  bodyRadiusKm: number,
  altitudeKm: number,
  cameraFovDeg: number,
): SphericalHorizonMetrics {
  const R = Math.max(1e-3, bodyRadiusKm);
  const h = Math.max(0, altitudeKm);
  const horizonDistanceKm = Math.sqrt(Math.max(0, 2 * R * h + h * h));
  const cosRatio = THREE.MathUtils.clamp(R / (R + h), 0, 1);
  const dipAngleDeg = THREE.MathUtils.radToDeg(Math.acos(cosRatio));
  const angularRadiusDeg = THREE.MathUtils.radToDeg(Math.asin(cosRatio));
  const halfFov = Math.max(1, cameraFovDeg * 0.5);
  const apparentDiameterFrac = (2 * angularRadiusDeg) / (2 * halfFov);
  return { horizonDistanceKm, dipAngleDeg, angularRadiusDeg, apparentDiameterFrac };
}

/**
 * Singularity-free tangent frame (`east`, `north`) around `planetUp`.
 * Uses parallel transport from `prevUp`/`prevNorth` whenever near north/south poles.
 */
export function computeContinuousTangentBasis(
  planetUp: THREE.Vector3,
  bodyPole: THREE.Vector3,
  prevUp: THREE.Vector3 | null,
  prevNorth: THREE.Vector3 | null,
  outNorth: THREE.Vector3,
  outEast: THREE.Vector3,
  tmpQuat = new THREE.Quaternion(),
): void {
  outNorth.copy(bodyPole).addScaledVector(planetUp, -bodyPole.dot(planetUp));
  const horizLen = outNorth.length();
  if (horizLen > 0.04) {
    outNorth.divideScalar(horizLen);
  } else {
    let transported = false;
    if (prevUp && prevNorth && prevNorth.lengthSq() > 0.25 && prevUp.lengthSq() > 0.25) {
      tmpQuat.setFromUnitVectors(prevUp, planetUp);
      outNorth.copy(prevNorth).applyQuaternion(tmpQuat);
      outNorth.addScaledVector(planetUp, -outNorth.dot(planetUp));
      if (outNorth.lengthSq() > 1e-6) {
        outNorth.normalize();
        transported = true;
      }
    }
    if (!transported) {
      const fallback = Math.abs(planetUp.z) < 0.9 ? outEast.set(0, 0, -1) : outEast.set(1, 0, 0);
      outNorth.copy(fallback).addScaledVector(planetUp, -fallback.dot(planetUp)).normalize();
    } else if (horizLen > 1e-4) {
      const polarNorth = outEast.copy(bodyPole).addScaledVector(planetUp, -bodyPole.dot(planetUp)).normalize();
      const blend = THREE.MathUtils.smoothstep(horizLen, 1e-4, 0.04);
      outNorth.lerp(polarNorth, blend).normalize();
    }
  }
  outEast.crossVectors(outNorth, planetUp).normalize();
}

const NOOP_SURFACE = (): number => 0;

export class FlightCameraController {
  public view: JetView = 'chase';
  public goproLensMode: GoProLensMode = 'superview';
  public goproRollMode: GoProRollMode = 'fpv';
  public flightLensStyle: FlightLensStyle = loadSavedFlightLensStyle();
  public flybySeed = 1337;

  public readonly state: EffectiveCameraState = {
    view: 'chase',
    worldPosition: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    preWarpFovDeg: 67,
    displayedFovDeg: 53.5,
    near: 0.02,
    far: 1.25e8,
    overlayNear: 0.2,
    overlayFar: 60000,
    interiorWeight: 0,
    goproWeight: 0,
    goproProjectionWeight: 0,
    helmetWeight: 0,
    hudGlassWeight: 0,
    externalHudWeight: 1,
    flybyWeight: 0,
    pilotBodyVisible: true,
    crewHeadVisible: true,
    canopyInsideWeight: 0,
    exposureTargetBias: 0.98,
    actionCamVibration: 0,
    goproRollMode: 'fpv',
    goproLensMode: 'superview',
    flightLensStyle: this.flightLensStyle,
    lensK1: 0,
    lensK2: 0,
    chaseDistM: 21,
    chaseZoomScale: 1,
    flybySituation: 'low-pass',
    flybyBeatName: 'front-quarter-cross',
    fovKickDeg: 0,
    headOffset: { x: 0, y: 0, z: 0 },
    isCut: false,
  };

  // Modular Wave 1 + Wave 2 camera subsystems (zero GC)
  private readonly chaseState: ChaseFramingState = createChaseFramingState();
  private readonly flybyDirector = new FlybyDirector(1337);
  private readonly transitions = new CameraTransitionBlender();

  private hasValidState = false;
  private pendingCutFrame = false;
  private lastChaseTerrainSafe = false;
  private lastEnvelope: AirframeEnvelope = defaultAirframeEnvelope('kestrel', 14);

  // Pending zero-teleport fly-by spawn snapshot (applied on first update after setView('flyby'))
  private pendingFlybySpawn = false;
  private pendingFlybyFromInterior = false;
  private readonly pendingFlybyOffsetM = new THREE.Vector3();
  private readonly pendingFlybyQuat = new THREE.Quaternion();
  private readonly pendingFlybyRelVelWorld = new THREE.Vector3();

  // Continuous cockpit/head spring state
  private readonly headQuat = new THREE.Quaternion();
  private readonly head = new THREE.Vector2();
  private readonly headVel = new THREE.Vector2();
  private headDrop = 0;
  private headDropVel = 0;
  private lonShiftNow = 0;
  private aosSwayNow = 0;
  private insideFovNow = 70;
  private readonly goproStableUp = new THREE.Vector3(0, 1, 0);
  private goproStableUpValid = false;

  // Global aerodynamic FOV cues
  private prevSpeedMps = 0;
  private hasPrevSpeed = false;
  private accelFovSmooth = 0;
  private fovBoostNow = 1;

  // Continuous polar tangent tracking
  private readonly prevTanUp = new THREE.Vector3(0, 1, 0);
  private readonly prevTanNorth = new THREE.Vector3(0, 0, -1);
  private hasPrevTan = false;

  // Live destination mode pose & optics
  private readonly modePos = new THREE.Vector3();
  private readonly modeQuat = new THREE.Quaternion();
  private modeDispFov = 53.5;
  private modePreFov = 67;
  private modeLensK1 = 0;
  private modeLensK2 = 0;
  private readonly lensWeights: LensModeWeights = { chase: 1, cockpit: 0, gopro: 0, flyby: 0 };
  private readonly curLensParams: RectangularLensParams = { k1: 0, k2: 0 };

  // Zero-allocation scratch objects & reusable subsystem contexts
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();
  private readonly v4 = new THREE.Vector3();
  private readonly v5 = new THREE.Vector3();
  private readonly q1 = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly m1 = new THREE.Matrix4();
  private readonly e1 = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly springScratch: [number, number] = [0, 0];

  private readonly pilotHead = new PilotHeadMotion();
  private pilotHeadPose: PilotHeadPose = this.pilotHead.step({
    bankRad: 0,
    rollRate: 0,
    pitchRate: 0,
    gLoad: 1,
    buffet: 0,
    onGround: false,
    cloudInside: 0,
    dt: 0,
  });
  private readonly pilotBankRight = new THREE.Vector3();
  private readonly pilotBankUp = new THREE.Vector3();

  private readonly fromWeightsScratch: TransitionWeights = {
    interior: 0,
    gopro: 0,
    hudGlass: 0,
    externalHud: 1,
    flyby: 0,
  };
  private readonly destWeightsScratch: TransitionWeights = {
    interior: 0,
    gopro: 0,
    hudGlass: 0,
    externalHud: 1,
    flyby: 0,
  };
  private readonly trBeginScratch: TransitionBeginInput = {
    fromView: 'chase',
    toView: 'chase',
    jetPosition: this.v1,
    jetQuaternion: this.q1,
    upm: 1,
    displayedPos: this.state.worldPosition,
    displayedQuat: this.state.quaternion,
    displayedFovDeg: 53.5,
    preWarpFovDeg: 67,
    lensK1: 0,
    lensK2: 0,
    fromWeights: this.fromWeightsScratch,
    envelope: this.lastEnvelope,
  };
  private readonly trFrameInScratch: TransitionFrameInput = {
    dt: 0,
    jetPosition: this.v1,
    jetQuaternion: this.q1,
    planetUp: this.v2,
    upm: 1,
    destWorldPos: this.modePos,
    destWorldQuat: this.modeQuat,
    destDisplayedFovDeg: 53.5,
    destLensK1: 0,
    destLensK2: 0,
    destWeights: this.destWeightsScratch,
    envelope: this.lastEnvelope,
  };
  private readonly trFrameOutScratch: TransitionFrameOutput = {
    worldPosition: this.state.worldPosition,
    quaternion: this.state.quaternion,
    displayedFovDeg: 53.5,
    preWarpFovDeg: 67,
    lensK1: 0,
    lensK2: 0,
    interiorWeight: 0,
    goproWeight: 0,
    hudGlassWeight: 0,
    externalHudWeight: 1,
    flybyWeight: 0,
    completed: true,
  };

  private readonly chaseSolveCtx: ChaseSolveContext = {
    dt: 0,
    timeSec: 0,
    aspect: 16 / 9,
    upm: 1,
    kmPerUnit: 2657,
    airDensity: 0,
    speedMps: 0,
    mach: 0,
    gLoad: 1,
    aoaDeg: 0,
    boosting: false,
    afterburnerStage: 0,
    airbrakeActive: false,
    cobraT: -1,
    fbwMode: 'norm',
    shakeTotal: 0,
    jetPosition: this.v1,
    jetQuaternion: this.q1,
    jetVelocity: this.v2,
    jetRates: this.v3,
    jetLengthM: 14,
    nearestCenter: null,
    planetUp: this.v4,
    sampleSurfaceRadius: NOOP_SURFACE,
    lookTarget: this.head,
    lookDragging: false,
    orbitActive: true,
    chaseZoomScale: 1,
    airframeEnvelope: this.lastEnvelope,
    gearDown: false,
    flightLensStyle: this.flightLensStyle,
    goproLensMode: this.goproLensMode,
    hudExclusions: undefined,
    fovBoostNow: 1,
    accelFovSmooth: 0,
  };

  private readonly flybyCtx: FlybyUpdateContext = {
    aspect: 16 / 9,
    upm: 1,
    kmPerUnit: 2657,
    airDensity: 0,
    speedMps: 0,
    gLoad: 1,
    aoaDeg: 0,
    cobraT: -1,
    jetPosition: this.v1,
    jetQuaternion: this.q1,
    jetVelocity: this.v2,
    jetRates: this.v3,
    jetLengthM: 14,
    nearestCenter: null,
    hasHorizon: true,
    planetUp: this.v4,
    sampleSurfaceRadius: NOOP_SURFACE,
    airframeEnvelope: this.lastEnvelope,
    flightLensStyle: this.flightLensStyle,
    goproLensMode: this.goproLensMode,
    reducedMotion: false,
  };

  /** Read-only access to the latest solved post-warp chase framing bounds for QA & diagnostics. */
  public getLastChaseMetrics(): Readonly<ChaseFramingMetrics> {
    return this.chaseState.metrics;
  }

  public get isTransitioning(): boolean {
    return this.transitions.isActive;
  }

  public resetToPose(jetPos: THREE.Vector3, jetQuat: THREE.Quaternion, worldUp: THREE.Vector3): void {
    this.headQuat.copy(jetQuat);
    this.head.set(0, 0);
    this.headVel.set(0, 0);
    this.headDrop = 0;
    this.headDropVel = 0;
    this.lonShiftNow = 0;
    this.aosSwayNow = 0;
    this.pilotHead.reset();

    resetChaseFramingState(this.chaseState, this.lastEnvelope, jetQuat);
    this.flybyDirector.reset();
    this.transitions.reset();
    this.pendingFlybySpawn = false;
    this.lastChaseTerrainSafe = false;

    this.prevSpeedMps = 0;
    this.hasPrevSpeed = false;
    this.accelFovSmooth = 0;
    this.fovBoostNow = 1;

    this.goproStableUp.copy(worldUp);
    if (this.goproStableUp.lengthSq() > 1e-8) this.goproStableUp.normalize();
    else this.goproStableUp.set(0, 1, 0);
    this.goproStableUpValid = true;

    this.hasValidState = false;
    this.pendingCutFrame = true;
    this.state.worldPosition.copy(jetPos);
    this.state.quaternion.copy(jetQuat);
    this.state.headOffset.x = 0;
    this.state.headOffset.y = 0;
    this.state.headOffset.z = 0;
    this.syncStaticWeightsForView(this.view);
  }

  /** Transform all stored world-space positions, velocities & orientations across planet orbit/spin shifts. */
  public shiftOriginAndSpin(delta: THREE.Vector3, rot: THREE.Quaternion | null, center: THREE.Vector3): void {
    if (rot) {
      this.state.worldPosition.sub(center).applyQuaternion(rot).add(center);
      this.state.quaternion.premultiply(rot).normalize();
      this.headQuat.premultiply(rot).normalize();
      this.goproStableUp.applyQuaternion(rot).normalize();
      this.prevTanUp.applyQuaternion(rot);
      this.prevTanNorth.applyQuaternion(rot);
      if (this.hasPrevTan) {
        this.prevTanUp.normalize();
        this.prevTanNorth.normalize();
      }
      if (this.pendingFlybySpawn) {
        this.pendingFlybyOffsetM.applyQuaternion(rot);
        this.pendingFlybyQuat.premultiply(rot).normalize();
        this.pendingFlybyRelVelWorld.applyQuaternion(rot);
      }
    } else {
      this.state.worldPosition.add(delta);
    }

    shiftChaseFramingOriginAndSpin(this.chaseState, rot);
    this.flybyDirector.shiftOriginAndSpin(delta, rot, center);
    this.transitions.shiftOriginAndSpin(delta, rot, center);
  }

  public cycleGoProLens(): GoProLensMode {
    const i = GOPRO_LENS_ORDER.indexOf(this.goproLensMode);
    this.goproLensMode = GOPRO_LENS_ORDER[(i + 1) % GOPRO_LENS_ORDER.length];
    return this.goproLensMode;
  }

  public toggleGoProHorizonLock(): GoProRollMode {
    this.goproRollMode = this.goproRollMode === 'fpv' ? 'horizon-lock' : 'fpv';
    return this.goproRollMode;
  }

  public setFlightLensStyle(style: FlightLensStyle): void {
    this.flightLensStyle = style;
    saveFlightLensStyle(style);
  }

  public cycleFlightLensStyle(): FlightLensStyle {
    const i = FLIGHT_LENS_STYLE_ORDER.indexOf(this.flightLensStyle);
    this.flightLensStyle = FLIGHT_LENS_STYLE_ORDER[(i + 1) % FLIGHT_LENS_STYLE_ORDER.length];
    saveFlightLensStyle(this.flightLensStyle);
    return this.flightLensStyle;
  }

  public setFlybySeed(seed: number): void {
    this.flybySeed = seed >>> 0;
    this.flybyDirector.setSeed(this.flybySeed);
  }

  public setView(
    nextView: JetView,
    jetPos: THREE.Vector3,
    jetQuat: THREE.Quaternion,
    upm: number,
  ): void {
    if (nextView === this.view && !this.transitions.isActive) return;

    const prevView = this.view;
    this.view = nextView;

    if (!this.hasValidState) {
      if (nextView === 'flyby') {
        this.flybyDirector.reset();
        this.pendingFlybySpawn = false;
      }
      this.transitions.reset();
      this.syncStaticWeightsForView(nextView);
      return;
    }

    const safeUpm = Math.max(1e-12, upm);

    if (nextView === 'flyby') {
      // Seed FlybyDirector seamlessly from current pose (chase) or canopy-exit shoulder (cockpit/gopro) — ZERO teleport!
      this.pendingFlybySpawn = true;
      this.pendingFlybyFromInterior = this.state.interiorWeight > 0.45;
      this.pendingFlybyOffsetM.subVectors(this.state.worldPosition, jetPos).divideScalar(safeUpm);
      this.pendingFlybyQuat.copy(this.state.quaternion).normalize();
      this.pendingFlybyRelVelWorld.copy(this.transitions.getDisplayedOffsetVelWorld(safeUpm));
    } else {
      this.pendingFlybySpawn = false;
    }

    if (nextView === 'chase' && prevView !== 'chase') {
      // Re-sync chase attitude frame to live aircraft orientation so the destination chase pose is immediately framed
      this.chaseState.chaseQuat.copy(jetQuat);
      this.chaseState.chaseTargetQuat.copy(jetQuat);
      this.chaseState.chaseVelQuat.copy(jetQuat);
      this.chaseState.chaseVelDir.set(0, 0, -1).applyQuaternion(jetQuat).normalize();
      this.chaseState.hasChaseQuat = true;
      this.chaseState.initialized = false;
    }

    this.fromWeightsScratch.interior = this.state.interiorWeight;
    this.fromWeightsScratch.gopro = this.state.goproWeight;
    this.fromWeightsScratch.hudGlass = this.state.hudGlassWeight;
    this.fromWeightsScratch.externalHud = this.state.externalHudWeight;
    this.fromWeightsScratch.flyby = this.state.flybyWeight;

    const b = this.trBeginScratch;
    b.fromView = prevView;
    b.toView = nextView;
    b.jetPosition = jetPos;
    b.jetQuaternion = jetQuat;
    b.upm = safeUpm;
    b.displayedPos = this.state.worldPosition;
    b.displayedQuat = this.state.quaternion;
    b.displayedFovDeg = this.state.displayedFovDeg;
    b.preWarpFovDeg = this.state.preWarpFovDeg;
    b.lensK1 = this.state.lensK1;
    b.lensK2 = this.state.lensK2;
    b.fromWeights = this.fromWeightsScratch;
    b.envelope = this.lastEnvelope;

    this.transitions.begin(b);
  }

  private syncStaticWeightsForView(v: JetView): void {
    const isInterior = v === 'cockpit' || v === 'gopro';
    const isGoPro = v === 'gopro';
    this.state.view = v;
    this.state.interiorWeight = isInterior ? 1 : 0;
    this.state.goproWeight = isGoPro ? 1 : 0;
    this.state.goproProjectionWeight = 0;
    this.state.helmetWeight = isGoPro ? 1 : 0;
    this.state.hudGlassWeight = isInterior ? 1 : 0;
    this.state.externalHudWeight = v === 'chase' ? 1 : 0;
    this.state.flybyWeight = v === 'flyby' ? 1 : 0;
    this.state.pilotBodyVisible = !isInterior;
    this.state.crewHeadVisible = !isInterior;
    this.state.canopyInsideWeight = isInterior ? 1 : 0;
    this.state.overlayNear = isInterior ? 0.02 : 0.2;
  }

  private fillWeightsForView(v: JetView, out: TransitionWeights): void {
    const isInterior = v === 'cockpit' || v === 'gopro';
    out.interior = isInterior ? 1 : 0;
    out.gopro = v === 'gopro' ? 1 : 0;
    out.hudGlass = isInterior ? 1 : 0;
    out.externalHud = v === 'chase' ? 1 : 0;
    out.flyby = v === 'flyby' ? 1 : 0;
  }

  private activeLensStyle(ctx: FlightCameraUpdateContext): FlightLensStyle {
    if (ctx.flightLensStyle) return ctx.flightLensStyle;
    if (ctx.reducedMotion && this.flightLensStyle === 'wide') return 'subtle';
    return this.flightLensStyle;
  }

  private evalWeightsForView(v: JetView, out: LensModeWeights): void {
    out.chase = v === 'chase' ? 1 : 0;
    out.cockpit = v === 'cockpit' ? 1 : 0;
    out.gopro = v === 'gopro' ? 1 : 0;
    out.flyby = v === 'flyby' ? 1 : 0;
  }

  public update(ctx: FlightCameraUpdateContext): EffectiveCameraState {
    const dt = Math.max(0, Math.min(0.25, ctx.dt));
    const safeUpm = Math.max(1e-12, ctx.upm);
    const lensStyle = this.activeLensStyle(ctx);

    this.state.view = this.view;
    this.state.goproLensMode = this.goproLensMode;
    this.state.goproRollMode = this.goproRollMode;
    this.state.flightLensStyle = lensStyle;
    this.state.chaseZoomScale = THREE.MathUtils.clamp(ctx.chaseZoomScale ?? 1, 0.55, 2.8);
    this.state.isCut = this.pendingCutFrame;
    this.pendingCutFrame = false;

    const env = ctx.airframeEnvelope ?? defaultAirframeEnvelope('kestrel', ctx.jetLengthM);
    this.lastEnvelope = env;

    // 1. Frame-rate-independent aerodynamic & speed acceleration FOV cue + pilot head spring (zero GC)
    const targetBoost = computeFovBoostFactor({
      airDensity: ctx.airDensity,
      mach: ctx.mach,
      speedMps: ctx.speedMps,
      boosting: ctx.boosting,
      afterburnerStage: ctx.afterburnerStage,
    });
    if (!this.hasValidState) {
      this.fovBoostNow = targetBoost;
    } else {
      this.fovBoostNow += (targetBoost - this.fovBoostNow) * expBlend(dt, 0.28);
    }
    this.state.fovKickDeg = (this.fovBoostNow - 1) * 55;

    const rawAccel = this.hasPrevSpeed && dt > 1e-4
      ? THREE.MathUtils.clamp((ctx.speedMps - this.prevSpeedMps) / dt, -110, 110)
      : 0;
    this.prevSpeedMps = ctx.speedMps;
    this.hasPrevSpeed = true;
    this.accelFovSmooth += (THREE.MathUtils.clamp(rawAccel * 0.032, -2.2, 3.8) - this.accelFovSmooth) * expBlend(dt, 0.25);

    if (ctx.mouseHeadActive && !ctx.lookDragging && ctx.nowMs - ctx.lastHeadMoveMs > 3000) {
      ctx.lookTarget.multiplyScalar(Math.exp(-1.2 * Math.max(0, dt)));
    }
    const springTau = this.view === 'gopro' ? 0.055 : 0.072;
    stepSpringInto(this.head.x, this.headVel.x, ctx.lookTarget.x, springTau, dt, this.springScratch);
    this.head.x = this.springScratch[0];
    this.headVel.x = this.springScratch[1];

    stepSpringInto(this.head.y, this.headVel.y, ctx.lookTarget.y, springTau, dt, this.springScratch);
    this.head.y = this.springScratch[0];
    this.headVel.y = this.springScratch[1];

    this.insideFovNow += (ctx.insideFovTarget - this.insideFovNow) * expBlend(dt, 0.125);

    const gTarget = THREE.MathUtils.clamp((ctx.gLoad - 1) * 0.011, -0.025, 0.075);
    stepSpringInto(this.headDrop, this.headDropVel, gTarget, 0.14, dt, this.springScratch);
    this.headDrop = this.springScratch[0];
    this.headDropVel = this.springScratch[1];

    const targetLonShift = THREE.MathUtils.clamp(
      ctx.throttle * 0.012 - (ctx.boosting ? 0.022 : 0) + (ctx.airbrakeActive ? 0.018 : 0),
      -0.028,
      0.028,
    );
    this.lonShiftNow += (targetLonShift - this.lonShiftNow) * expBlend(dt, 0.16);
    const targetAosSway = THREE.MathUtils.clamp(-ctx.aosDeg * 0.0024, -0.038, 0.038);
    this.aosSwayNow += (targetAosSway - this.aosSwayNow) * expBlend(dt, 0.14);

    const atmosWeight = THREE.MathUtils.smoothstep(ctx.airDensity, 0.004, 0.14);
    const aeroBuffet = atmosWeight * Math.max(
      ctx.buffetFactor,
      ctx.airDensity > 0 ? Math.min(0.45, ctx.airDensity * (ctx.speedMps / 950) ** 2 * 0.35) : 0,
    );
    const shakeTotal = ctx.shakeInput + aeroBuffet;

    const rawLagRad = this.headQuat.angleTo(ctx.jetQuaternion);
    const lagStiffening = THREE.MathUtils.smoothstep(rawLagRad, 0.09, 0.28);
    const headTau = THREE.MathUtils.lerp(0.048, 0.014, lagStiffening);
    this.headQuat.slerp(ctx.jetQuaternion, expBlend(dt, headTau)).normalize();

    // Biological pilot eye & vestibular head kinematics for cockpit / GoPro views (zero GC)
    let bankRad = 0;
    if (ctx.hasHorizon) {
      this.pilotBankRight.set(1, 0, 0).applyQuaternion(ctx.jetQuaternion);
      this.pilotBankUp.set(0, 1, 0).applyQuaternion(ctx.jetQuaternion);
      bankRad = Math.atan2(-this.pilotBankRight.dot(ctx.planetUp), this.pilotBankUp.dot(ctx.planetUp));
    }
    this.pilotHeadPose = this.pilotHead.step({
      bankRad,
      rollRate: -ctx.jetRates.z,
      pitchRate: ctx.jetRates.x,
      gLoad: ctx.gLoad,
      buffet: aeroBuffet,
      onGround: !!ctx.onGround,
      cloudInside: ctx.cloudInside ?? 0,
      dt,
      speedMps: ctx.speedMps,
      aoaDeg: ctx.aoaDeg,
      reducedMotion: ctx.reducedMotion,
    });

    // 2. Evaluate live destination mode pose & optics via modular Wave 1 solvers
    this.lastChaseTerrainSafe = false;
    this.evaluateDestinationMode(this.view, dt, ctx, env, aeroBuffet, shakeTotal, lensStyle, this.modePos, this.modeQuat);

    // 3. C2 linear + SO(3) angular + FOV-rate continuous 12-pair transition blending (ZERO cuts!)
    if (this.transitions.isActive) {
      this.fillWeightsForView(this.view, this.destWeightsScratch);

      const trIn = this.trFrameInScratch;
      trIn.dt = dt;
      trIn.jetPosition = ctx.jetPosition;
      trIn.jetQuaternion = ctx.jetQuaternion;
      trIn.planetUp = ctx.planetUp;
      trIn.upm = safeUpm;
      trIn.destWorldPos = this.modePos;
      trIn.destWorldQuat = this.modeQuat;
      trIn.destDisplayedFovDeg = this.modeDispFov;
      trIn.destLensK1 = this.modeLensK1;
      trIn.destLensK2 = this.modeLensK2;
      trIn.destWeights = this.destWeightsScratch;
      trIn.envelope = env;

      this.transitions.step(trIn, this.trFrameOutScratch);

      this.state.displayedFovDeg = this.trFrameOutScratch.displayedFovDeg;
      this.state.preWarpFovDeg = this.trFrameOutScratch.preWarpFovDeg;
      this.state.lensK1 = this.trFrameOutScratch.lensK1;
      this.state.lensK2 = this.trFrameOutScratch.lensK2;
      this.state.interiorWeight = this.trFrameOutScratch.interiorWeight;
      this.state.goproWeight = this.trFrameOutScratch.goproWeight;
      this.state.hudGlassWeight = this.trFrameOutScratch.hudGlassWeight;
      this.state.externalHudWeight = this.trFrameOutScratch.externalHudWeight;
      this.state.flybyWeight = this.trFrameOutScratch.flybyWeight;
    } else {
      this.state.worldPosition.copy(this.modePos);
      this.state.quaternion.copy(this.modeQuat);
      this.state.displayedFovDeg = this.modeDispFov;
      this.state.preWarpFovDeg = this.modePreFov;
      this.state.lensK1 = this.modeLensK1;
      this.state.lensK2 = this.modeLensK2;
      this.finalizeCompletedStateWeights();
    }

    this.hasValidState = true;

    // 4. Terrain clearance:
    // Resting chase is ALREADY terrain-safe & post-avoidance whole-aircraft re-solved inside ChaseFraming.ts,
    // so NEVER overwrite resting chase orientation! Keep enforceTerrainClearance active for transitions & other views.
    if (this.transitions.isActive || this.view !== 'chase' || !this.lastChaseTerrainSafe) {
      this.enforceTerrainClearance(ctx, env);
    }

    // 5. Record final displayed pose & FOV for C2 velocity-continuous future transitions / mid-flight interruptions
    this.transitions.recordDisplayedSample(
      dt,
      ctx.jetPosition,
      ctx.jetQuaternion,
      safeUpm,
      this.state.worldPosition,
      this.state.quaternion,
      this.state.displayedFovDeg,
    );

    // 6. Synchronize ALL dependent optical/overlay/visibility parameters on the SAME EffectiveCameraState
    const eyeWorld = this.v5
      .copy(ctx.eyeLocal)
      .applyQuaternion(ctx.jetQuaternion)
      .multiplyScalar(safeUpm)
      .add(ctx.jetPosition);
    const camToEyeM = this.state.worldPosition.distanceTo(eyeWorld) / safeUpm;

    this.state.goproProjectionWeight = 0; // Unified under rectangular polynomial (lensK1, lensK2) across all 4 modes
    this.state.helmetWeight = this.state.goproWeight * THREE.MathUtils.smoothstep(this.state.interiorWeight, 0.72, 0.98);
    this.state.canopyInsideWeight = this.state.interiorWeight;

    this.state.pilotBodyVisible = this.state.interiorWeight < 0.78 && camToEyeM > 0.42;
    this.state.crewHeadVisible = this.state.interiorWeight < 0.45 && camToEyeM > 0.72;

    this.state.overlayNear = THREE.MathUtils.lerp(0.20, 0.02, this.state.interiorWeight);
    this.state.overlayFar = 60000;
    this.state.actionCamVibration = this.state.goproWeight * ctx.vibration;
    const gopBaseExp = ctx.airDensity > 0 ? 0.89 : 1.12;
    this.state.exposureTargetBias = THREE.MathUtils.lerp(0.98, gopBaseExp, this.state.goproWeight);
    this.state.flybySituation = this.flybyDirector.currentSituation;
    this.state.flybyBeatName = this.flybyDirector.currentBeatName;

    const camDistAboveGround = ctx.nearestCenter
      ? Math.max(0, this.state.worldPosition.distanceTo(ctx.nearestCenter) - ctx.sampleSurfaceRadius(this.state.worldPosition))
      : Math.max(1e-6, ctx.jetPosition.length() * 0.01);
    const nearFrac = camDistAboveGround > 5e-5 ? 0.22 : 0.14;
    this.state.near = Math.max(2e-6, Math.min(0.02, camDistAboveGround * nearFrac));
    this.state.far = Math.max(1.25e8, this.state.worldPosition.length() * 2.5);

    return this.state;
  }

  private finalizeCompletedStateWeights(): void {
    const isInterior = this.view === 'cockpit' || this.view === 'gopro';
    this.state.interiorWeight = isInterior ? 1 : 0;
    this.state.goproWeight = this.view === 'gopro' ? 1 : 0;
    this.state.hudGlassWeight = isInterior ? 1 : 0;
    this.state.externalHudWeight = this.view === 'chase' ? 1 : 0;
    this.state.flybyWeight = this.view === 'flyby' ? 1 : 0;
  }

  private evaluateDestinationMode(
    targetView: JetView,
    dt: number,
    ctx: FlightCameraUpdateContext,
    env: AirframeEnvelope,
    aeroBuffet: number,
    shakeTotal: number,
    lensStyle: FlightLensStyle,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): void {
    if (targetView === 'cockpit') {
      const turn = Math.abs(Math.sin(this.head.x));
      const back = Math.max(0, -Math.cos(this.head.x));
      const tremorX = aeroBuffet > 0.04 ? Math.sin(ctx.timeSec * 51) * aeroBuffet * 0.005 : 0;
      const tremorY = aeroBuffet > 0.04 ? Math.cos(ctx.timeSec * 59) * aeroBuffet * 0.004 : 0;
      const bio = this.pilotHeadPose;
      const freeLookActive = ctx.lookDragging || ctx.mouseHeadActive || Math.hypot(ctx.lookTarget.x, ctx.lookTarget.y) > 0.08;
      const bioGazeScale = freeLookActive ? 0.15 : 1.0;

      const lean = this.v1.set(
        -Math.sin(this.head.x) * 0.095 + this.aosSwayNow * 0.6 + bio.offsetPosLocal.x + tremorX,
        -this.headDrop * 0.55 + bio.offsetPosLocal.y + 0.045 * back + 0.025 * Math.max(0, this.head.y) + tremorY,
        0.045 * turn - 0.035 * Math.max(0, this.head.y) + this.lonShiftNow * 0.7 + bio.offsetPosLocal.z,
      );
      this.state.headOffset.x = lean.x;
      this.state.headOffset.y = lean.y;
      this.state.headOffset.z = lean.z;

      const eyeWorld = this.v2.copy(ctx.eyeLocal).add(lean).applyQuaternion(ctx.jetQuaternion).multiplyScalar(ctx.upm);
      outPos.copy(ctx.jetPosition).add(eyeWorld);

      const bioYaw = -bio.lookYawRad * bioGazeScale;
      const bioPitch = bio.lookPitchRad * bioGazeScale;
      const bioRoll = -bio.headRollRad * bioGazeScale;
      this.e1.set(this.head.y - this.headDrop * 0.32 + bioPitch, this.head.x + bioYaw, -Math.sin(this.head.x) * 0.055 + bioRoll, 'YXZ');
      this.q1.setFromEuler(this.e1);
      outQuat.copy(this.headQuat).multiply(this.q1).normalize();

      this.evalWeightsForView('cockpit', this.lensWeights);
      computeRectangularLensParams(this.lensWeights, this.goproLensMode, lensStyle, 50, this.curLensParams);
      this.modeLensK1 = this.curLensParams.k1;
      this.modeLensK2 = this.curLensParams.k2;

      const cockpitBoost = 1 + (this.fovBoostNow - 1) * 0.42;
      this.modeDispFov = computeResponsiveFovDeg(this.insideFovNow * 0.94, cockpitBoost, ctx.aspect, 98);
      this.modePreFov = solvePreWarpFovDeg(this.modeDispFov, this.modeLensK1, this.modeLensK2, 118);

      const rotShakeAmp = shakeTotal * 0.0028;
      if (rotShakeAmp > 1e-5) {
        const t = ctx.timeSec * 31;
        this.q2.setFromAxisAngle(this.v3.set(1, 0, 0), Math.sin(t) * Math.sin(t * 0.37) * rotShakeAmp);
        outQuat.multiply(this.q2);
        this.q2.setFromAxisAngle(this.v3.set(0, 1, 0), Math.sin(t * 1.3 + 1) * Math.sin(t * 0.29) * rotShakeAmp);
        outQuat.multiply(this.q2).normalize();
      }
      return;
    }

    if (targetView === 'gopro') {
      const mountDeltaX = THREE.MathUtils.clamp((ctx.goproMountLocal.x - ctx.eyeLocal.x) * 0.35, -0.02, 0.02);
      const mountDeltaY = THREE.MathUtils.clamp((ctx.goproMountLocal.y - ctx.eyeLocal.y) * 0.22, 0, 0.032);
      const mountDeltaZ = THREE.MathUtils.clamp((ctx.goproMountLocal.z - ctx.eyeLocal.z) * 0.45, 0, 0.035);
      const turn = Math.abs(Math.sin(this.head.x));
      const back = Math.max(0, -Math.cos(this.head.x));

      const tremorX = aeroBuffet > 0.04 ? Math.sin(ctx.timeSec * 51) * aeroBuffet * 0.0022 : 0;
      const tremorY = aeroBuffet > 0.04 ? Math.cos(ctx.timeSec * 59) * aeroBuffet * 0.0018 : 0;
      const bio = this.pilotHeadPose;
      const freeLookActive = ctx.lookDragging || ctx.mouseHeadActive || Math.hypot(ctx.lookTarget.x, ctx.lookTarget.y) > 0.08;
      const bioGazeScale = freeLookActive ? 0.12 : 0.72;

      const lean = this.v1.set(
        mountDeltaX - Math.sin(this.head.x) * 0.08 + this.aosSwayNow * 0.45 + bio.offsetPosLocal.x * 0.7 + tremorX,
        mountDeltaY - this.headDrop * 0.45 + bio.offsetPosLocal.y * 0.7 + 0.035 * back + 0.02 * Math.max(0, this.head.y) + tremorY,
        mountDeltaZ + 0.035 * turn - 0.03 * Math.max(0, this.head.y) + this.lonShiftNow * 0.55 + bio.offsetPosLocal.z * 0.7,
      );
      this.state.headOffset.x = lean.x;
      this.state.headOffset.y = lean.y;
      this.state.headOffset.z = lean.z;

      const eyeWorld = this.v2.copy(ctx.eyeLocal).add(lean).applyQuaternion(ctx.jetQuaternion).multiplyScalar(ctx.upm);
      outPos.copy(ctx.jetPosition).add(eyeWorld);

      const bioYaw = -bio.lookYawRad * bioGazeScale;
      const bioPitch = bio.lookPitchRad * bioGazeScale;
      const bioRoll = this.goproRollMode === 'horizon-lock' ? 0 : -bio.headRollRad * bioGazeScale;
      this.e1.set(this.head.y - this.headDrop * 0.25 + bioPitch, this.head.x + bioYaw, -Math.sin(this.head.x) * 0.04 + bioRoll, 'YXZ');
      this.q1.setFromEuler(this.e1);
      if (this.goproRollMode === 'horizon-lock' && ctx.hasHorizon) {
        const camFwd = this.v3.set(0, 0, -1).applyQuaternion(this.headQuat).normalize();
        const rawUp = this.v4.copy(ctx.planetUp).addScaledVector(camFwd, -ctx.planetUp.dot(camFwd));
        const alignLen = rawUp.length();
        if (!this.goproStableUpValid) {
          this.goproStableUp.copy(alignLen > 1e-4 ? rawUp.normalize() : ctx.planetUp);
          this.goproStableUpValid = true;
        }
        if (alignLen > 0.08) {
          rawUp.divideScalar(alignLen);
          this.goproStableUp.lerp(rawUp, expBlend(dt, 0.06)).normalize();
        } else {
          this.goproStableUp.addScaledVector(camFwd, -this.goproStableUp.dot(camFwd));
          if (this.goproStableUp.lengthSq() > 1e-6) this.goproStableUp.normalize();
        }
        this.m1.lookAt(this.v5.set(0, 0, 0), camFwd, this.goproStableUp);
        this.q2.setFromRotationMatrix(this.m1);
        outQuat.copy(this.q2).multiply(this.q1).normalize();
      } else {
        outQuat.copy(this.headQuat).multiply(this.q1).normalize();
      }

      this.evalWeightsForView('gopro', this.lensWeights);
      computeRectangularLensParams(this.lensWeights, this.goproLensMode, lensStyle, 50, this.curLensParams);
      this.modeLensK1 = this.curLensParams.k1;
      this.modeLensK2 = this.curLensParams.k2;

      const goproBoost = 1 + (this.fovBoostNow - 1) * 0.35;
      const centerBase = this.goproLensMode === 'superview' ? 74 : this.goproLensMode === 'wide' ? 76 : 80;
      this.modeDispFov = computeResponsiveFovDeg(centerBase * (this.insideFovNow / 74), goproBoost, ctx.aspect, 96);
      this.modePreFov = solvePreWarpFovDeg(this.modeDispFov, this.modeLensK1, this.modeLensK2, 122);

      const goproShakeAmp = (shakeTotal * 0.45 + (ctx.boosting ? 0.08 : 0)) * 0.0018;
      if (goproShakeAmp > 1e-5) {
        const t = ctx.timeSec * 37;
        this.q2.setFromAxisAngle(this.v3.set(1, 0, 0), Math.sin(t) * Math.sin(t * 0.43) * goproShakeAmp);
        outQuat.multiply(this.q2);
      }
      return;
    }

    if (targetView === 'chase') {
      this.state.headOffset.x = 0;
      this.state.headOffset.y = 0;
      this.state.headOffset.z = 0;

      const c = this.chaseSolveCtx;
      c.dt = dt;
      c.timeSec = ctx.timeSec;
      c.aspect = ctx.aspect;
      c.upm = ctx.upm;
      c.kmPerUnit = ctx.kmPerUnit;
      c.airDensity = ctx.airDensity;
      c.speedMps = ctx.speedMps;
      c.mach = ctx.mach;
      c.gLoad = ctx.gLoad;
      c.aoaDeg = ctx.aoaDeg;
      c.boosting = ctx.boosting;
      c.afterburnerStage = ctx.afterburnerStage;
      c.airbrakeActive = ctx.airbrakeActive;
      c.cobraT = ctx.cobraT;
      c.fbwMode = ctx.fbwMode;
      c.shakeTotal = shakeTotal;
      c.jetPosition = ctx.jetPosition;
      c.jetQuaternion = ctx.jetQuaternion;
      c.jetVelocity = ctx.jetVelocity;
      c.jetRates = ctx.jetRates;
      c.jetLengthM = ctx.jetLengthM;
      c.nearestCenter = ctx.nearestCenter;
      c.planetUp = ctx.planetUp;
      c.sampleSurfaceRadius = ctx.sampleSurfaceRadius;
      c.lookTarget = ctx.lookTarget;
      c.lookDragging = ctx.lookDragging;
      c.orbitActive = this.view === 'chase';
      c.chaseZoomScale = this.state.chaseZoomScale;
      c.airframeEnvelope = env;
      c.gearDown = ctx.gearDown;
      c.flightLensStyle = lensStyle;
      c.goproLensMode = this.goproLensMode;
      c.hudExclusions = ctx.hudExclusions;
      c.fovBoostNow = this.fovBoostNow;
      c.accelFovSmooth = this.accelFovSmooth;

      const res = solveChaseCameraFrame(this.chaseState, c, outPos, outQuat);
      this.modeDispFov = res.displayedFovDeg;
      this.modePreFov = res.preWarpFovDeg;
      this.modeLensK1 = res.lensK1;
      this.modeLensK2 = res.lensK2;
      this.state.chaseDistM = res.chaseDistM;
      this.lastChaseTerrainSafe = res.terrainSafe;
      return;
    }

    // targetView === 'flyby': delegate directly to CarX two-trajectory FlybyDirector
    this.state.headOffset.x = 0;
    this.state.headOffset.y = 0;
    this.state.headOffset.z = 0;

    if (this.pendingFlybySpawn) {
      const safeUpm = Math.max(1e-12, ctx.upm);
      const spawnWorldPos = this.v1.copy(ctx.jetPosition).addScaledVector(this.pendingFlybyOffsetM, safeUpm);
      this.flybyDirector.spawnFromCameraPose(
        spawnWorldPos,
        this.pendingFlybyQuat,
        ctx.jetPosition,
        ctx.jetQuaternion,
        ctx.planetUp,
        env,
        safeUpm,
        this.pendingFlybyFromInterior,
        this.pendingFlybyRelVelWorld,
      );
      this.pendingFlybySpawn = false;
    }

    const fc = this.flybyCtx;
    fc.aspect = ctx.aspect;
    fc.upm = ctx.upm;
    fc.kmPerUnit = ctx.kmPerUnit;
    fc.airDensity = ctx.airDensity;
    fc.speedMps = ctx.speedMps;
    fc.gLoad = ctx.gLoad;
    fc.aoaDeg = ctx.aoaDeg;
    fc.cobraT = ctx.cobraT;
    fc.jetPosition = ctx.jetPosition;
    fc.jetQuaternion = ctx.jetQuaternion;
    fc.jetVelocity = ctx.jetVelocity;
    fc.jetRates = ctx.jetRates;
    fc.jetLengthM = ctx.jetLengthM;
    fc.nearestCenter = ctx.nearestCenter;
    fc.hasHorizon = ctx.hasHorizon;
    fc.planetUp = ctx.planetUp;
    fc.sampleSurfaceRadius = ctx.sampleSurfaceRadius;
    fc.airframeEnvelope = env;
    fc.flightLensStyle = lensStyle;
    fc.goproLensMode = this.goproLensMode;
    fc.reducedMotion = ctx.reducedMotion;

    const flyRes = this.flybyDirector.update(dt, fc, outPos, outQuat);
    this.modeDispFov = flyRes.displayedFovDeg;
    this.modePreFov = flyRes.preWarpFovDeg;
    this.modeLensK1 = flyRes.lensK1;
    this.modeLensK2 = flyRes.lensK2;
  }

  private enforceTerrainClearance(ctx: FlightCameraUpdateContext, env: AirframeEnvelope): void {
    if (!ctx.nearestCenter) return;
    const kmN = Math.max(1e-9, ctx.kmPerUnit);
    const camSurfR = ctx.sampleSurfaceRadius(this.state.worldPosition);
    const camDist = this.state.worldPosition.distanceTo(ctx.nearestCenter);

    const isPrimarilyInterior = this.state.interiorWeight > 0.55;
    const clearanceM = isPrimarilyInterior ? 0.35 : Math.max(5.0, env.heightM * 0.9);
    const minClearUnits = (clearanceM / 1000) / kmN;
    const minAllowedDist = camSurfR + minClearUnits;

    if (camDist < minAllowedDist) {
      this.v1.subVectors(this.state.worldPosition, ctx.nearestCenter);
      if (this.v1.lengthSq() > 1e-12) this.v1.normalize();
      else this.v1.copy(ctx.planetUp);
      this.state.worldPosition.addScaledVector(this.v1, minAllowedDist - camDist);

      const safeUpm = Math.max(1e-12, ctx.upm);
      const distToJetM = this.state.worldPosition.distanceTo(ctx.jetPosition) / safeUpm;
      if (!isPrimarilyInterior && distToJetM > 1.0) {
        const curFwd = this.v2.set(0, 0, -1).applyQuaternion(this.state.quaternion).normalize();
        const desiredFwd = this.v3.subVectors(ctx.jetPosition, this.state.worldPosition).normalize();
        if (curFwd.dot(desiredFwd) > -0.9) {
          this.q1.setFromUnitVectors(curFwd, desiredFwd);
          this.state.quaternion.premultiply(this.q1).normalize();
        }
      }
    }
  }

  /** Helper exposing current continuous tangent north/east around active planet normal. */
  public getContinuousNorthEast(
    planetUp: THREE.Vector3,
    bodyPole: THREE.Vector3,
    outNorth: THREE.Vector3,
    outEast: THREE.Vector3,
  ): void {
    computeContinuousTangentBasis(
      planetUp,
      bodyPole,
      this.hasPrevTan ? this.prevTanUp : null,
      this.hasPrevTan ? this.prevTanNorth : null,
      outNorth,
      outEast,
      this.q1,
    );
    this.prevTanUp.copy(planetUp);
    this.prevTanNorth.copy(outNorth);
    this.hasPrevTan = true;
  }
}
