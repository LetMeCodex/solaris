import * as THREE from 'three';
import type { JetHeadOffset, JetView } from './JetTelemetry';

export type GoProLensMode = 'superview' | 'wide' | 'linear';
export type GoProRollMode = 'fpv' | 'horizon-lock';

export const GOPRO_LENS_ORDER: readonly GoProLensMode[] = ['superview', 'wide', 'linear'];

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
  pilotBodyVisible: boolean;
  crewHeadVisible: boolean;
  canopyInsideWeight: number;
  exposureTargetBias: number;
  actionCamVibration: number;
  goproRollMode: GoProRollMode;
  goproLensMode: GoProLensMode;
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
  // Subtle vacuum velocity cue so orbiting planets retain awe-inspiring true scale instead of shrinking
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
  // Keep horizontal framing readable on narrow portrait phones without collapsing into tunnel vision
  const portraitScale = safeAspect < 1.15 ? 1 + Math.min(0.36, (1.15 - safeAspect) * 0.45) : 1;
  // Slightly tame vertical stretch on 21:9+ ultrawides while keeping full wing/instrument sightlines
  const ultraScale = safeAspect > 2.25 ? 1 - Math.min(0.10, (safeAspect - 2.25) * 0.055) : 1;
  const effTan = baseTan * portraitScale * ultraScale;
  return THREE.MathUtils.clamp(2 * THREE.MathUtils.radToDeg(Math.atan(effTan)), 14, maxDeg);
}

/** Compute effective horizontal/diagonal displayed GoPro FOV accounting for lens mode. */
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
  // Project world/body pole onto the tangent plane orthogonal to planetUp
  outNorth.copy(bodyPole).addScaledVector(planetUp, -bodyPole.dot(planetUp));
  const horizLen = outNorth.length();
  if (horizLen > 0.04) {
    outNorth.divideScalar(horizLen);
  } else {
    // Near poles, smoothly parallel-transport previous horizontal north across prevUp -> planetUp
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
      // Deterministic arbitrary orthonormal fallback when starting cleanly on exact pole
      const fallback = Math.abs(planetUp.z) < 0.9 ? outEast.set(0, 0, -1) : outEast.set(1, 0, 0);
      outNorth.copy(fallback).addScaledVector(planetUp, -fallback.dot(planetUp)).normalize();
    } else if (horizLen > 1e-4) {
      // C1 blend inside polar collar [1e-4 .. 0.04]
      const polarNorth = outEast.copy(bodyPole).addScaledVector(planetUp, -bodyPole.dot(planetUp)).normalize();
      const blend = THREE.MathUtils.smoothstep(horizLen, 1e-4, 0.04);
      outNorth.lerp(polarNorth, blend).normalize();
    }
  }
  outEast.crossVectors(outNorth, planetUp).normalize();
}

interface TransitionSnapshot {
  fromView: JetView;
  toView: JetView;
  elapsedSec: number;
  durationSec: number;
  aircraftRelative: boolean;
  fromLocalPos: THREE.Vector3;
  fromLocalQuat: THREE.Quaternion;
  fromWorldPos: THREE.Vector3;
  fromWorldQuat: THREE.Quaternion;
  fromPreWarpFov: number;
  fromDisplayedFov: number;
  fromInteriorWeight: number;
  fromGoproWeight: number;
  fromHudGlassWeight: number;
  fromExternalHudWeight: number;
}

export class FlightCameraController {
  public view: JetView = 'chase';
  public goproLensMode: GoProLensMode = 'superview';
  public goproRollMode: GoProRollMode = 'fpv';

  public readonly state: EffectiveCameraState = {
    view: 'chase',
    worldPosition: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    preWarpFovDeg: 48,
    displayedFovDeg: 48,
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
    pilotBodyVisible: true,
    crewHeadVisible: true,
    canopyInsideWeight: 0,
    exposureTargetBias: 0.98,
    actionCamVibration: 0,
    goproRollMode: 'fpv',
    goproLensMode: 'superview',
    fovKickDeg: 0,
    headOffset: { x: 0, y: 0, z: 0 },
    isCut: false,
  };

  // Persistent filter states (all frame-rate-independent!)
  private headQuat = new THREE.Quaternion();
  private head = new THREE.Vector2();
  private headVel = new THREE.Vector2();
  private headDrop = 0;
  private headDropVel = 0;
  private insideFovNow = 76;
  private fovBoostNow = 1;
  private lonShiftNow = 0;
  private aosSwayNow = 0;

  private goproStableUp = new THREE.Vector3(0, 1, 0);
  private goproStableUpValid = false;

  private chaseQuat = new THREE.Quaternion();
  private chaseTargetQuat = new THREE.Quaternion();
  private chaseVelQuat = new THREE.Quaternion();
  private chaseVelDir = new THREE.Vector3(0, 0, -1);
  private chasePullSmooth = 1;
  private chasePullVel = 0;
  private chaseLeadX = 0;
  private chaseLeadXVel = 0;
  private chaseLeadY = 0;
  private chaseLeadYVel = 0;
  private chaseArmClearanceScale = 1;

  // Fly-by director state (world-anchored pass points + rate-limited angular tracker)
  private flybyValid = false;
  private flybyPoint = new THREE.Vector3();
  private flybyTrackQuat = new THREE.Quaternion();
  private flybyTrackInit = false;
  private flybyCutPending = false;
  private shot = { kind: 0, t: 0, len: 8.5, seed: 0.42 };

  // Continuous polar/tangent tracking memory
  private prevTanUp = new THREE.Vector3(0, 1, 0);
  private prevTanNorth = new THREE.Vector3(0, 0, -1);
  private hasPrevTan = false;

  // Interruptible transition state
  private transition: TransitionSnapshot | null = null;
  private hasValidState = false;
  private pendingCutFrame = false;
  private readonly flybyLookUp = new THREE.Vector3(0, 1, 0);

  // Scratch objects (zero allocations per frame)
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();
  private readonly v4 = new THREE.Vector3();
  private readonly v5 = new THREE.Vector3();
  private readonly v6 = new THREE.Vector3();
  private readonly v7 = new THREE.Vector3();
  private readonly q1 = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly q3 = new THREE.Quaternion();
  private readonly q4 = new THREE.Quaternion();
  private readonly q5 = new THREE.Quaternion();
  private readonly m1 = new THREE.Matrix4();
  private readonly e1 = new THREE.Euler(0, 0, 0, 'YXZ');

  private readonly modePos = new THREE.Vector3();
  private readonly modeQuat = new THREE.Quaternion();
  private modePreFov = 48;
  private modeDispFov = 48;
  private readonly destLocalPos = new THREE.Vector3();
  private readonly destLocalQuat = new THREE.Quaternion();

  /** Immediately snap all camera history to `jetQuaternion` / `jetPosition` (spawn/teleport only). */
  public resetToPose(jetPos: THREE.Vector3, jetQuat: THREE.Quaternion, worldUp: THREE.Vector3): void {
    this.headQuat.copy(jetQuat);
    this.chaseQuat.copy(jetQuat);
    this.chaseTargetQuat.copy(jetQuat);
    this.chaseVelQuat.copy(jetQuat);
    this.chaseVelDir.set(0, 0, -1).applyQuaternion(jetQuat).normalize();
    this.head.set(0, 0);
    this.headVel.set(0, 0);
    this.headDrop = 0;
    this.headDropVel = 0;
    this.lonShiftNow = 0;
    this.aosSwayNow = 0;
    this.chasePullSmooth = 1;
    this.chasePullVel = 0;
    this.chaseLeadX = 0;
    this.chaseLeadXVel = 0;
    this.chaseLeadY = 0;
    this.chaseLeadYVel = 0;
    this.chaseArmClearanceScale = 1;
    this.fovBoostNow = 1;
    this.flybyValid = false;
    this.flybyTrackInit = false;
    this.goproStableUp.copy(worldUp).normalize();
    this.goproStableUpValid = true;
    this.transition = null;
    this.hasValidState = false;
    this.pendingCutFrame = true;
    this.state.worldPosition.copy(jetPos);
    this.state.quaternion.copy(jetQuat);
    this.syncStaticWeightsForView(this.view);
  }

  /** Transform all stored world-space positions & orientations across planet orbit/spin shifts. */
  public shiftOriginAndSpin(delta: THREE.Vector3, rot: THREE.Quaternion | null, center: THREE.Vector3): void {
    const xformPos = (p: THREE.Vector3): void => {
      if (rot) p.sub(center).applyQuaternion(rot).add(center);
      else p.add(delta);
    };
    const xformQuat = (q: THREE.Quaternion): void => {
      if (rot) q.premultiply(rot).normalize();
    };
    xformPos(this.state.worldPosition);
    xformQuat(this.state.quaternion);
    xformQuat(this.headQuat);
    xformQuat(this.chaseQuat);
    xformQuat(this.chaseTargetQuat);
    xformQuat(this.chaseVelQuat);
    xformQuat(this.flybyTrackQuat);
    if (rot) {
      this.chaseVelDir.applyQuaternion(rot).normalize();
      this.goproStableUp.applyQuaternion(rot).normalize();
      this.prevTanUp.applyQuaternion(rot).normalize();
      this.prevTanNorth.applyQuaternion(rot).normalize();
    }
    if (this.flybyValid) {
      xformPos(this.flybyPoint);
    }
    if (this.transition) {
      xformPos(this.transition.fromWorldPos);
      xformQuat(this.transition.fromWorldQuat);
    }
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

  /**
   * Switch cleanly to `nextView`.
   * Starts from the exact currently displayed camera pose/lens/weights so mid-transition
   * re-targets (`C` pressed repeatedly mid-roll) remain continuous with zero snap.
   */
  public setView(
    nextView: JetView,
    jetPos: THREE.Vector3,
    jetQuat: THREE.Quaternion,
    upm: number,
  ): void {
    if (nextView === this.view && !this.transition) return;

    const prevView = this.view;
    this.view = nextView;
    if (nextView === 'flyby') {
      this.flybyValid = false;
      this.flybyTrackInit = false;
    }

    if (!this.hasValidState) {
      this.transition = null;
      this.syncStaticWeightsForView(nextView);
      return;
    }

    const qInv = this.q5.copy(jetQuat).invert();
    const safeUpm = Math.max(1e-12, upm);
    const localPos = this.v7.subVectors(this.state.worldPosition, jetPos).divideScalar(safeUpm).applyQuaternion(qInv);
    const localQuat = qInv.clone().multiply(this.state.quaternion).normalize();

    const bothAircraftBound =
      (prevView === 'cockpit' || prevView === 'gopro' || prevView === 'chase') &&
      (nextView === 'cockpit' || nextView === 'gopro' || nextView === 'chase');

    // Shared eye point (cockpit <-> gopro): rapid optical morph; chase <-> interior: smooth orbital move
    const isEyeMorph =
      (prevView === 'cockpit' && nextView === 'gopro') ||
      (prevView === 'gopro' && nextView === 'cockpit');

    const durationSec = isEyeMorph ? 0.28 : bothAircraftBound ? 0.56 : 0.36;

    this.transition = {
      fromView: prevView,
      toView: nextView,
      elapsedSec: 0,
      durationSec,
      aircraftRelative: bothAircraftBound,
      fromLocalPos: localPos.clone(),
      fromLocalQuat: localQuat,
      fromWorldPos: this.state.worldPosition.clone(),
      fromWorldQuat: this.state.quaternion.clone(),
      fromPreWarpFov: this.state.preWarpFovDeg,
      fromDisplayedFov: this.state.displayedFovDeg,
      fromInteriorWeight: this.state.interiorWeight,
      fromGoproWeight: this.state.goproWeight,
      fromHudGlassWeight: this.state.hudGlassWeight,
      fromExternalHudWeight: this.state.externalHudWeight,
    };
  }

  public get isTransitioning(): boolean {
    return this.transition !== null;
  }

  private syncStaticWeightsForView(v: JetView): void {
    const isInterior = v === 'cockpit' || v === 'gopro';
    const isGoPro = v === 'gopro';
    this.state.view = v;
    this.state.interiorWeight = isInterior ? 1 : 0;
    this.state.goproWeight = isGoPro ? 1 : 0;
    this.state.goproProjectionWeight = isGoPro ? this.projectionScaleForLens(this.goproLensMode) : 0;
    this.state.helmetWeight = isGoPro ? 1 : 0;
    this.state.hudGlassWeight = isInterior ? 1 : 0;
    this.state.externalHudWeight = v === 'chase' ? 1 : 0;
    this.state.pilotBodyVisible = !isInterior;
    this.state.crewHeadVisible = !isInterior;
    this.state.canopyInsideWeight = isInterior ? 1 : 0;
    this.state.overlayNear = isInterior ? 0.02 : 0.2;
  }

  private projectionScaleForLens(lens: GoProLensMode): number {
    return lens === 'superview' ? 1.0 : lens === 'wide' ? 0.62 : 0.0;
  }

  private interiorWeightForView(v: JetView): number {
    return v === 'cockpit' || v === 'gopro' ? 1 : 0;
  }

  private goproWeightForView(v: JetView): number {
    return v === 'gopro' ? 1 : 0;
  }

  private hudGlassWeightForView(v: JetView): number {
    return v === 'cockpit' || v === 'gopro' ? 1 : 0;
  }

  private externalHudWeightForView(v: JetView): number {
    return v === 'chase' ? 1 : 0;
  }

  public update(ctx: FlightCameraUpdateContext): EffectiveCameraState {
    const dt = Math.max(0, Math.min(0.25, ctx.dt));
    this.state.view = this.view;
    this.state.goproLensMode = this.goproLensMode;
    this.state.goproRollMode = this.goproRollMode;
    this.state.isCut = this.pendingCutFrame;
    this.pendingCutFrame = false;

    // 1. Frame-rate-independent aerodynamic vs vacuum FOV boost & head spring
    const targetBoost = computeFovBoostFactor({
      airDensity: ctx.airDensity,
      mach: ctx.mach,
      speedMps: ctx.speedMps,
      boosting: ctx.boosting,
      afterburnerStage: ctx.afterburnerStage,
    });
    this.fovBoostNow += (targetBoost - this.fovBoostNow) * expBlend(dt, 0.28);
    this.state.fovKickDeg = (this.fovBoostNow - 1) * 55;

    // Critically damped pilot head / look spring
    if (ctx.mouseHeadActive && !ctx.lookDragging && ctx.nowMs - ctx.lastHeadMoveMs > 3000) {
      ctx.lookTarget.multiplyScalar(Math.exp(-1.2 * Math.max(0, dt)));
    }
    const springTau = this.view === 'gopro' ? 0.055 : 0.072;
    [this.head.x, this.headVel.x] = stepCriticallyDamped(this.head.x, this.headVel.x, ctx.lookTarget.x, springTau, dt);
    [this.head.y, this.headVel.y] = stepCriticallyDamped(this.head.y, this.headVel.y, ctx.lookTarget.y, springTau, dt);

    this.insideFovNow += (ctx.insideFovTarget - this.insideFovNow) * expBlend(dt, 0.125);

    const gTarget = THREE.MathUtils.clamp((ctx.gLoad - 1) * 0.011, -0.025, 0.075);
    [this.headDrop, this.headDropVel] = stepCriticallyDamped(this.headDrop, this.headDropVel, gTarget, 0.14, dt);

    const targetLonShift = THREE.MathUtils.clamp(
      ctx.throttle * 0.012 - (ctx.boosting ? 0.022 : 0) + (ctx.airbrakeActive ? 0.018 : 0),
      -0.028,
      0.028,
    );
    this.lonShiftNow += (targetLonShift - this.lonShiftNow) * expBlend(dt, 0.16);
    const targetAosSway = THREE.MathUtils.clamp(-ctx.aosDeg * 0.0024, -0.038, 0.038);
    this.aosSwayNow += (targetAosSway - this.aosSwayNow) * expBlend(dt, 0.14);

    // Atmosphere-gated buffet: fades smoothly to zero as aircraft climbs to vacuum
    const atmosWeight = THREE.MathUtils.smoothstep(ctx.airDensity, 0.004, 0.14);
    const aeroBuffet = atmosWeight * Math.max(ctx.buffetFactor, ctx.airDensity > 0 ? Math.min(0.45, ctx.airDensity * (ctx.speedMps / 950) ** 2 * 0.35) : 0);
    const shakeTotal = ctx.shakeInput + aeroBuffet;

    // Continuous head quaternion (ZERO 0.25 rad teleport snap!)
    // As angular lag increases under max roll rate, neck stiffness smoothly tightens instead of jumping.
    const rawLagRad = this.headQuat.angleTo(ctx.jetQuaternion);
    const lagStiffening = THREE.MathUtils.smoothstep(rawLagRad, 0.09, 0.28);
    const headTau = THREE.MathUtils.lerp(0.048, 0.014, lagStiffening);
    this.headQuat.slerp(ctx.jetQuaternion, expBlend(dt, headTau)).normalize();

    // Also advance continuous chase filter state even when inside cockpit so switching back mid-roll is alive!
    this.stepChaseFilters(dt, ctx);

    // 2. Evaluate destination mode pose LIVE against moving aircraft
    this.evaluateDestinationMode(this.view, dt, ctx, aeroBuffet, shakeTotal, this.modePos, this.modeQuat);

    // 3. Apply interruptible live transition (or immediate resolved pose)
    if (this.transition) {
      const tr = this.transition;
      tr.elapsedSec += dt;
      const rawT = THREE.MathUtils.clamp(tr.elapsedSec / Math.max(1e-3, tr.durationSec), 0, 1);
      const s = quinticEase(rawT);

      const destIntW = this.interiorWeightForView(tr.toView);
      const destGopW = this.goproWeightForView(tr.toView);
      const destHudW = this.hudGlassWeightForView(tr.toView);
      const destExtW = this.externalHudWeightForView(tr.toView);

      if (tr.aircraftRelative) {
        // Compute live destination pose relative to current aircraft frame so continuous roll never stales!
        const qInv = this.q4.copy(ctx.jetQuaternion).invert();
        const safeUpm = Math.max(1e-12, ctx.upm);
        this.destLocalPos.subVectors(this.modePos, ctx.jetPosition).divideScalar(safeUpm).applyQuaternion(qInv);
        this.destLocalQuat.copy(qInv).multiply(this.modeQuat).normalize();

        // Blend local offset & normalized quaternion slerp inside rotating aircraft frame
        this.v5.lerpVectors(tr.fromLocalPos, this.destLocalPos, s);
        this.q3.slerpQuaternions(tr.fromLocalQuat, this.destLocalQuat, s).normalize();

        this.state.worldPosition.copy(this.v5).applyQuaternion(ctx.jetQuaternion).multiplyScalar(safeUpm).add(ctx.jetPosition);
        this.state.quaternion.copy(ctx.jetQuaternion).multiply(this.q3).normalize();
      } else {
        // Fly-by involvement: check whether distance & terrain justify smooth blend vs intentional cinematic handoff cut
        const spanUnits = tr.fromWorldPos.distanceTo(this.modePos);
        const spanM = spanUnits / Math.max(1e-12, ctx.upm);
        let terrainBlocked = false;
        if (ctx.nearestCenter && spanM < 180) {
          this.v5.lerpVectors(tr.fromWorldPos, this.modePos, 0.5);
          const midSurfR = ctx.sampleSurfaceRadius(this.v5);
          const kmN = Math.max(1e-9, ctx.kmPerUnit);
          const clearUnits = 0.004 / kmN;
          if (this.v5.distanceTo(ctx.nearestCenter) < midSurfR + clearUnits) terrainBlocked = true;
        }
        if (spanM >= 140 || terrainBlocked) {
          // Intentional cinematic handoff: snap immediately cleanly with synced cut flag
          this.state.worldPosition.copy(this.modePos);
          this.state.quaternion.copy(this.modeQuat);
          this.state.isCut = true;
          this.transition = null;
        } else {
          this.state.worldPosition.lerpVectors(tr.fromWorldPos, this.modePos, s);
          this.state.quaternion.slerpQuaternions(tr.fromWorldQuat, this.modeQuat, s).normalize();
        }
      }

      if (this.transition) {
        this.state.preWarpFovDeg = lerpFocalFovDeg(tr.fromPreWarpFov, this.modePreFov, s);
        this.state.displayedFovDeg = lerpFocalFovDeg(tr.fromDisplayedFov, this.modeDispFov, s);
        this.state.interiorWeight = THREE.MathUtils.lerp(tr.fromInteriorWeight, destIntW, s);
        this.state.goproWeight = THREE.MathUtils.lerp(tr.fromGoproWeight, destGopW, s);
        this.state.hudGlassWeight = THREE.MathUtils.lerp(tr.fromHudGlassWeight, destHudW, s);
        this.state.externalHudWeight = THREE.MathUtils.lerp(tr.fromExternalHudWeight, destExtW, s);
        if (rawT >= 1) this.transition = null;
      } else {
        this.finalizeCompletedStateWeights();
      }
    } else {
      this.state.worldPosition.copy(this.modePos);
      this.state.quaternion.copy(this.modeQuat);
      this.finalizeCompletedStateWeights();
    }

    // Check internal flyby director shot cut flag
    if (this.flybyCutPending) {
      this.state.isCut = true;
      this.flybyCutPending = false;
    }

    this.hasValidState = true;

    // 4. Exterior vs interior terrain protection (NEVER push interior cockpit eye up out of the canopy!)
    this.enforceTerrainClearance(ctx);

    // 5. Coordinate ALL dependent optical/overlay/visibility parameters on the SAME frame state
    const eyeWorld = this.v5.copy(ctx.eyeLocal).applyQuaternion(ctx.jetQuaternion).multiplyScalar(ctx.upm).add(ctx.jetPosition);
    const camToEyeM = this.state.worldPosition.distanceTo(eyeWorld) / Math.max(1e-12, ctx.upm);

    this.state.goproProjectionWeight = this.state.goproWeight * this.projectionScaleForLens(this.goproLensMode);
    this.state.helmetWeight = this.state.goproWeight * THREE.MathUtils.smoothstep(this.state.interiorWeight, 0.72, 0.98);
    this.state.canopyInsideWeight = this.state.interiorWeight;

    // Pilot geometry visibility strictly governed by proximity to cockpit eye + interiorWeight
    this.state.pilotBodyVisible = this.state.interiorWeight < 0.78 && camToEyeM > 0.42;
    // Never render pilot helmet when camera sits inside head sphere (0.72 m clearance)
    this.state.crewHeadVisible = this.state.interiorWeight < 0.45 && camToEyeM > 0.72;

    this.state.overlayNear = THREE.MathUtils.lerp(0.20, 0.02, this.state.interiorWeight);
    this.state.overlayFar = 60000;
    this.state.actionCamVibration = this.state.goproWeight * ctx.vibration;
    const gopBaseExp = ctx.airDensity > 0 ? 0.89 : 1.12;
    this.state.exposureTargetBias = THREE.MathUtils.lerp(0.98, gopBaseExp, this.state.goproWeight);

    // Authoritative world depth range
    const camDistAboveGround = ctx.nearestCenter
      ? Math.max(0, this.state.worldPosition.distanceTo(ctx.nearestCenter) - ctx.sampleSurfaceRadius(this.state.worldPosition))
      : Math.max(1e-6, (ctx.jetPosition.distanceTo(ctx.nearestCenter ?? ctx.jetPosition)) * 0.01);
    const nearFrac = camDistAboveGround > 5e-5 ? 0.22 : 0.14;
    this.state.near = Math.max(2e-6, Math.min(0.02, camDistAboveGround * nearFrac));
    this.state.far = Math.max(1.25e8, this.state.worldPosition.length() * 2.5);

    return this.state;
  }

  private finalizeCompletedStateWeights(): void {
    this.state.preWarpFovDeg = this.modePreFov;
    this.state.displayedFovDeg = this.modeDispFov;
    this.state.interiorWeight = this.interiorWeightForView(this.view);
    this.state.goproWeight = this.goproWeightForView(this.view);
    this.state.hudGlassWeight = this.hudGlassWeightForView(this.view);
    this.state.externalHudWeight = this.externalHudWeightForView(this.view);
  }

  private stepChaseFilters(dt: number, ctx: FlightCameraUpdateContext): void {
    const absAoa = Math.abs(ctx.aoaDeg);
    const velLenSq = ctx.jetVelocity.lengthSq();
    const velBlendBase =
      ctx.airDensity > 0.02 && ctx.speedMps > 25 && velLenSq > 1e-12
        ? THREE.MathUtils.smoothstep(absAoa, 8, 34) * (ctx.cobraT >= 0 ? 0.80 : ctx.fbwMode === 'psm' ? 0.65 : 0.45)
        : 0;

    this.chaseTargetQuat.copy(ctx.jetQuaternion);
    if (velBlendBase > 0.005 && velLenSq > 1e-12) {
      const jetFwd = this.v1.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion);
      const velDirNow = this.v2.copy(ctx.jetVelocity).normalize();
      // Smooth velocity direction slightly so zero-crossing tailslides never jitter
      this.chaseVelDir.lerp(velDirNow, expBlend(dt, 0.05)).normalize();
      const dotFV = THREE.MathUtils.clamp(jetFwd.dot(this.chaseVelDir), -1, 1);

      // Continuous fade near exact -180° tailslide using aircraft pitch axis tie-breaker (no snap!)
      const antiparallelFade = THREE.MathUtils.smoothstep(dotFV, -0.99, -0.78);
      const effBlend = velBlendBase * antiparallelFade;
      if (effBlend > 0.002) {
        if (dotFV < -0.985) {
          const rightAxis = this.v3.set(1, 0, 0).applyQuaternion(ctx.jetQuaternion).normalize();
          this.q1.setFromAxisAngle(rightAxis, Math.PI * 0.96);
        } else {
          this.q1.setFromUnitVectors(jetFwd, this.chaseVelDir);
        }
        this.chaseVelQuat.copy(this.q1).multiply(ctx.jetQuaternion).normalize();
        this.chaseTargetQuat.slerp(this.chaseVelQuat, effBlend);
      }
    }

    const chaseRotTau = ctx.cobraT >= 0 ? 0.23 : 0.16;
    this.chaseQuat.slerp(this.chaseTargetQuat, expBlend(dt, chaseRotTau)).normalize();

    if (!ctx.lookDragging && this.view === 'chase') {
      ctx.lookTarget.multiplyScalar(Math.exp(-1.8 * dt));
    }

    const cobraFrac = ctx.cobraT >= 0 ? THREE.MathUtils.smoothstep(absAoa, 18, 65) : 0;
    const pullTarget =
      0.78 *
      (1 +
        THREE.MathUtils.clamp((ctx.mach - 0.9) * 0.018, 0, 0.18) +
        (ctx.boosting ? 0.095 : 0) -
        (ctx.airbrakeActive ? 0.065 : 0) +
        (ctx.cobraT >= 0 ? 0.26 * Math.max(0.45, cobraFrac) : 0));
    [this.chasePullSmooth, this.chasePullVel] = stepCriticallyDamped(this.chasePullSmooth, this.chasePullVel, pullTarget, 0.22, dt);

    const leadTargetX = THREE.MathUtils.clamp(ctx.jetRates.z * 0.24 - ctx.jetRates.y * 0.35, -0.75, 0.75);
    const leadTargetY = THREE.MathUtils.clamp((ctx.gLoad - 1) * 0.055, -0.35, 0.45);
    [this.chaseLeadX, this.chaseLeadXVel] = stepCriticallyDamped(this.chaseLeadX, this.chaseLeadXVel, leadTargetX, 0.18, dt);
    [this.chaseLeadY, this.chaseLeadYVel] = stepCriticallyDamped(this.chaseLeadY, this.chaseLeadYVel, leadTargetY, 0.18, dt);
  }

  private evaluateDestinationMode(
    targetView: JetView,
    dt: number,
    ctx: FlightCameraUpdateContext,
    aeroBuffet: number,
    shakeTotal: number,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): void {
    if (targetView === 'cockpit') {
      const turn = Math.abs(Math.sin(this.head.x));
      const back = Math.max(0, -Math.cos(this.head.x));
      const dampScale = 1;
      const tremorX = aeroBuffet > 0.04 ? Math.sin(ctx.timeSec * 51) * aeroBuffet * 0.005 * dampScale : 0;
      const tremorY = aeroBuffet > 0.04 ? Math.cos(ctx.timeSec * 59) * aeroBuffet * 0.004 * dampScale : 0;

      const lean = this.v1.set(
        -Math.sin(this.head.x) * 0.095 + this.aosSwayNow + tremorX,
        -this.headDrop + 0.045 * back + 0.025 * Math.max(0, this.head.y) + tremorY,
        0.045 * turn - 0.035 * Math.max(0, this.head.y) + this.lonShiftNow,
      );
      this.state.headOffset = { x: lean.x, y: lean.y, z: lean.z };

      const eyeWorld = this.v2.copy(ctx.eyeLocal).add(lean).applyQuaternion(ctx.jetQuaternion).multiplyScalar(ctx.upm);
      outPos.copy(ctx.jetPosition).add(eyeWorld);

      // Pure cockpit-local rotation: keeps aircraft up continuous through 90/180/270/360 rolls & climbs
      this.e1.set(this.head.y - this.headDrop * 0.45, this.head.x, -Math.sin(this.head.x) * 0.055, 'YXZ');
      this.q1.setFromEuler(this.e1);
      outQuat.copy(this.headQuat).multiply(this.q1).normalize();

      const cockpitBoost = 1 + (this.fovBoostNow - 1) * 0.42;
      this.modePreFov = computeResponsiveFovDeg(this.insideFovNow, cockpitBoost, ctx.aspect, 108);
      this.modeDispFov = this.modePreFov;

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
      // Wide eye-level perspective inside the pilot's helmet: gently blended toward crown mount
      // while keeping the central HUD combiner crystal-clear in the rectilinear core.
      const mountDeltaX = THREE.MathUtils.clamp((ctx.goproMountLocal.x - ctx.eyeLocal.x) * 0.35, -0.02, 0.02);
      const mountDeltaY = THREE.MathUtils.clamp((ctx.goproMountLocal.y - ctx.eyeLocal.y) * 0.22, 0, 0.032);
      const mountDeltaZ = THREE.MathUtils.clamp((ctx.goproMountLocal.z - ctx.eyeLocal.z) * 0.45, 0, 0.035);
      const turn = Math.abs(Math.sin(this.head.x));
      const back = Math.max(0, -Math.cos(this.head.x));

      // Head absorbs 72% of high-frequency buzz so clouds & HUD stay super readable
      const tremorX = aeroBuffet > 0.04 ? Math.sin(ctx.timeSec * 51) * aeroBuffet * 0.0022 : 0;
      const tremorY = aeroBuffet > 0.04 ? Math.cos(ctx.timeSec * 59) * aeroBuffet * 0.0018 : 0;
      const lean = this.v1.set(
        mountDeltaX - Math.sin(this.head.x) * 0.08 + this.aosSwayNow * 0.65 + tremorX,
        mountDeltaY - this.headDrop * 0.75 + 0.035 * back + 0.02 * Math.max(0, this.head.y) + tremorY,
        mountDeltaZ + 0.035 * turn - 0.03 * Math.max(0, this.head.y) + this.lonShiftNow * 0.75,
      );
      this.state.headOffset = { x: lean.x, y: lean.y, z: lean.z };

      const eyeWorld = this.v2.copy(ctx.eyeLocal).add(lean).applyQuaternion(ctx.jetQuaternion).multiplyScalar(ctx.upm);
      outPos.copy(ctx.jetPosition).add(eyeWorld);

      // Intentional roll mode: 'fpv' follows aircraft 360/inverted seamlessly; 'horizon-lock' stabilizes roll horizon
      this.e1.set(this.head.y - this.headDrop * 0.35, this.head.x, -Math.sin(this.head.x) * 0.04, 'YXZ');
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
          // Near vertical climb/dive: smoothly keep transported stable up orthogonal to forward
          this.goproStableUp.addScaledVector(camFwd, -this.goproStableUp.dot(camFwd));
          if (this.goproStableUp.lengthSq() > 1e-6) this.goproStableUp.normalize();
        }
        this.m1.lookAt(this.v5.set(0, 0, 0), camFwd, this.goproStableUp);
        this.q2.setFromRotationMatrix(this.m1);
        outQuat.copy(this.q2).multiply(this.q1).normalize();
      } else {
        outQuat.copy(this.headQuat).multiply(this.q1).normalize();
      }

      const lensMult = this.goproLensMode === 'superview' ? 1.24 : this.goproLensMode === 'wide' ? 1.15 : 1.04;
      const goproBoost = 1 + (this.fovBoostNow - 1) * 0.35;
      this.modePreFov = computeResponsiveFovDeg(Math.min(106, this.insideFovNow * lensMult), goproBoost, ctx.aspect, 118);
      this.modeDispFov = goproDisplayedFovDeg(this.modePreFov, this.goproLensMode);

      // Gentle pilot-stabilized helmet texture
      const goproShakeAmp = (shakeTotal * 0.45 + (ctx.boosting ? 0.08 : 0)) * 0.0018;
      if (goproShakeAmp > 1e-5) {
        const t = ctx.timeSec * 37;
        this.q2.setFromAxisAngle(this.v3.set(1, 0, 0), Math.sin(t) * Math.sin(t * 0.43) * goproShakeAmp);
        outQuat.multiply(this.q2);
      }
      return;
    }

    if (targetView === 'chase') {
      this.state.headOffset = { x: 0, y: 0, z: 0 };
      const absAoa = Math.abs(ctx.aoaDeg);
      const cobraFrac = ctx.cobraT >= 0 ? THREE.MathUtils.smoothstep(absAoa, 18, 65) : 0;
      const orbitYaw = this.view === 'chase' ? ctx.lookTarget.x : 0;
      const orbitPitch = this.view === 'chase' ? ctx.lookTarget.y * 0.8 : 0;

      this.e1.set(orbitPitch - 0.14 + cobraFrac * 0.085, orbitYaw, 0, 'YXZ');
      this.q1.setFromEuler(this.e1);
      outQuat.copy(this.chaseQuat).multiply(this.q1).normalize();

      const desiredDistM = ctx.chaseDistTarget * this.chasePullSmooth;
      // Spring-arm LOS check along multiple stations from jet to chase camera
      let targetArmScale = 1;
      if (ctx.nearestCenter) {
        const kmN = Math.max(1e-9, ctx.kmPerUnit);
        const minClearUnits = 0.0045 / kmN;
        const fullOff = this.v1
          .set(this.chaseLeadX, desiredDistM * 0.275 + this.chaseLeadY, desiredDistM)
          .applyQuaternion(outQuat)
          .multiplyScalar(ctx.upm);
        for (const frac of [0.35, 0.65, 0.9]) {
          this.v2.copy(ctx.jetPosition).addScaledVector(fullOff, frac);
          const sr = ctx.sampleSurfaceRadius(this.v2);
          const d = this.v2.distanceTo(ctx.nearestCenter);
          if (d < sr + minClearUnits) {
            targetArmScale = Math.min(targetArmScale, Math.max(0.32, frac * 0.85));
          }
        }
      }
      this.chaseArmClearanceScale += (targetArmScale - this.chaseArmClearanceScale) * expBlend(dt, 0.10);

      const armDist = desiredDistM * this.chaseArmClearanceScale;
      const off = this.v1
        .set(this.chaseLeadX, armDist * 0.275 + this.chaseLeadY, armDist)
        .applyQuaternion(outQuat)
        .multiplyScalar(ctx.upm);
      outPos.copy(ctx.jetPosition).add(off);

      const chaseBoost = 1 + (this.fovBoostNow - 1) * 0.58;
      this.modePreFov = computeResponsiveFovDeg(48, chaseBoost, ctx.aspect, 78);
      this.modeDispFov = this.modePreFov;

      const chaseShakeAmp = (shakeTotal * 0.8 + (ctx.boosting ? 0.16 : 0)) * 0.0024;
      if (chaseShakeAmp > 1e-5) {
        const t = ctx.timeSec * 31;
        this.q2.setFromAxisAngle(this.v3.set(1, 0, 0), Math.sin(t) * Math.sin(t * 0.37) * chaseShakeAmp);
        outQuat.multiply(this.q2);
        this.q2.setFromAxisAngle(this.v3.set(0, 1, 0), Math.sin(t * 1.3 + 1) * Math.sin(t * 0.29) * chaseShakeAmp);
        outQuat.multiply(this.q2).normalize();
      }
      return;
    }

    // Fly-by director view
    this.state.headOffset = { x: 0, y: 0, z: 0 };
    this.evaluateFlyby(dt, ctx, outPos, outQuat);
  }

  private evaluateFlyby(
    dt: number,
    ctx: FlightCameraUpdateContext,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): void {
    const sh = this.shot;
    sh.t += dt;
    if (sh.t > sh.len || !this.flybyValid) {
      const next = (sh.kind + 1 + Math.floor(Math.random() * 4)) % 5;
      sh.kind = this.flybyValid ? next : 0; // start with deliberate planet-anchored pass (0) on entry
      sh.t = 0;
      sh.len = sh.kind === 0 ? 7.5 : 8.0 + Math.random() * 3.0;
      sh.seed = Math.random();
      this.flybyCutPending = this.flybyValid;
      this.flybyValid = true;
      this.flybyTrackInit = false;
      this.flybyPoint.set(0, 0, 0);
    }

    const up = ctx.hasHorizon
      ? this.v1.copy(ctx.planetUp).normalize()
      : this.v1.set(0, 1, 0).applyQuaternion(ctx.jetQuaternion).normalize();
    const velDir =
      ctx.jetVelocity.lengthSq() > 1e-12
        ? this.v2.copy(ctx.jetVelocity).normalize()
        : this.v2.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion);
    const fwdH = this.v3.copy(velDir).addScaledVector(up, -velDir.dot(up));
    if (fwdH.lengthSq() < 1e-8) {
      // Pure vertical flight: derive stable tangent side
      const right = this.v4.set(1, 0, 0).applyQuaternion(ctx.jetQuaternion);
      fwdH.crossVectors(up, right).normalize();
    } else {
      fwdH.normalize();
    }
    const side = this.v4.crossVectors(fwdH, up).normalize();
    const m = ctx.upm;
    const k = THREE.MathUtils.clamp(sh.t / Math.max(0.1, sh.len), 0, 1);
    const L = Math.max(12, ctx.jetLengthM) * (1 + 0.25 * sh.seed);
    let desiredFov = 42;
    const lookPoint = this.v5.copy(ctx.jetPosition);

    switch (sh.kind) {
      case 0: {
        // World-anchored pass (approach -> closest pass -> departure) with safe lateral miss distance
        if (this.flybyPoint.lengthSq() === 0) {
          const leadSec = THREE.MathUtils.clamp(ctx.speedMps > 40 ? 2.4 : 3.2, 1.5, 4.0);
          const spanM = THREE.MathUtils.clamp(ctx.speedMps * leadSec, 90, 2200);
          const latMissM = Math.max(28, L * 2.2) * (sh.seed >= 0.5 ? 1 : -1);
          const vertOffM = Math.min(45, L * 0.8 + spanM * 0.02);
          this.flybyPoint
            .copy(ctx.jetPosition)
            .addScaledVector(velDir, spanM * m)
            .addScaledVector(side, latMissM * m)
            .addScaledVector(up, vertOffM * m);
          if (ctx.nearestCenter) {
            const sr = ctx.sampleSurfaceRadius(this.flybyPoint);
            const kmN = Math.max(1e-9, ctx.kmPerUnit);
            const minPassDist = sr + 0.014 / kmN; // >= 14m above local terrain
            const dNow = this.flybyPoint.distanceTo(ctx.nearestCenter);
            if (dNow < minPassDist) {
              const pUp = this.v6.subVectors(this.flybyPoint, ctx.nearestCenter).normalize();
              this.flybyPoint.addScaledVector(pUp, minPassDist - dNow);
            }
          }
        }
        outPos.copy(this.flybyPoint);
        const distM = Math.max(18, outPos.distanceTo(ctx.jetPosition) / Math.max(1e-12, m));
        desiredFov = THREE.MathUtils.clamp(2 * THREE.MathUtils.radToDeg(Math.atan(32 / distM)), 24, 52);
        break;
      }
      case 1: {
        // Wingman tracking orbit arc around jet
        const a = sh.seed * 6.28 + sh.t * 0.20;
        const r = L * 3.0;
        outPos
          .copy(ctx.jetPosition)
          .addScaledVector(fwdH, Math.cos(a) * r * m)
          .addScaledVector(side, Math.sin(a) * r * m)
          .addScaledVector(up, L * 0.52 * m);
        desiredFov = 42;
        break;
      }
      case 2: {
        // Telephoto off-wing pace track
        const sgn = sh.seed > 0.5 ? 1 : -1;
        outPos
          .copy(ctx.jetPosition)
          .addScaledVector(side, sgn * L * 6.2 * m)
          .addScaledVector(fwdH, L * (1.4 - 2.0 * k) * m)
          .addScaledVector(up, L * 0.38 * m);
        desiredFov = 28;
        break;
      }
      case 3: {
        // Elevated pursuit reveal
        const e = quinticEase(k);
        outPos
          .copy(ctx.jetPosition)
          .addScaledVector(fwdH, L * (1.2 - 5.2 * e) * m)
          .addScaledVector(side, L * (1.1 + 1.8 * e) * m)
          .addScaledVector(up, L * (0.28 + 3.4 * e) * m);
        lookPoint.copy(ctx.jetPosition).addScaledVector(fwdH, L * 16 * e * m);
        desiredFov = 46 + 10 * e;
        break;
      }
      default: {
        // Low aft formation chase looking forward past wings
        outPos
          .copy(ctx.jetPosition)
          .addScaledVector(fwdH, -L * 1.9 * m)
          .addScaledVector(up, -L * 0.28 * m)
          .addScaledVector(side, (sh.seed - 0.5) * L * 0.9 * m);
        desiredFov = 58;
        break;
      }
    }

    // Gentle camera operator float
    const w = ctx.timeSec + sh.seed * 100;
    outPos
      .addScaledVector(side, Math.sin(w * 0.65) * 0.45 * m)
      .addScaledVector(up, Math.sin(w * 0.48 + 1) * 0.35 * m);

    const rayDir = this.v6.subVectors(lookPoint, outPos);
    const rayLen = rayDir.length();
    if (rayLen > 1e-8) {
      rayDir.divideScalar(rayLen);
      const upDot = Math.abs(rayDir.dot(up));
      if (upDot < 0.96) {
        this.flybyLookUp.copy(up);
      } else {
        this.flybyLookUp.copy(fwdH).lerp(up, THREE.MathUtils.smoothstep(1 - upDot, 0, 0.04)).normalize();
      }
    } else {
      this.flybyLookUp.copy(fwdH);
    }
    this.m1.lookAt(outPos, lookPoint, this.flybyLookUp);
    this.q1.setFromRotationMatrix(this.m1).normalize();

    // Bound closest-approach angular pan speed so camera never whips 180 deg in 1 frame
    if (!this.flybyTrackInit) {
      this.flybyTrackQuat.copy(this.q1);
      this.flybyTrackInit = true;
    } else {
      const ang = this.flybyTrackQuat.angleTo(this.q1);
      const maxSlewRad = 2.6 * Math.max(0.001, dt);
      const frac = ang > 1e-5 ? Math.min(1, maxSlewRad / ang) : 1;
      const smoothFrac = Math.min(frac, expBlend(dt, 0.045));
      this.flybyTrackQuat.slerp(this.q1, smoothFrac).normalize();
    }

    outQuat.copy(this.flybyTrackQuat);
    this.modePreFov = computeResponsiveFovDeg(desiredFov, 1, ctx.aspect, 78);
    this.modeDispFov = this.modePreFov;
  }

  private enforceTerrainClearance(ctx: FlightCameraUpdateContext): void {
    if (!ctx.nearestCenter) return;
    const kmN = Math.max(1e-9, ctx.kmPerUnit);
    const camSurfR = ctx.sampleSurfaceRadius(this.state.worldPosition);
    const camDist = this.state.worldPosition.distanceTo(ctx.nearestCenter);

    // Interior views (cockpit/GoPro) allow wheel-on-ground heights (~1.6–2.8m AGL), only clamping strictly underground!
    const isPrimarilyInterior = this.state.interiorWeight > 0.55;
    const clearanceM = isPrimarilyInterior ? 0.35 : 4.2;
    const minClearUnits = (clearanceM / 1000) / kmN;
    const minAllowedDist = camSurfR + minClearUnits;

    if (camDist < minAllowedDist) {
      this.v1.subVectors(this.state.worldPosition, ctx.nearestCenter).normalize();
      this.state.worldPosition.addScaledVector(this.v1, minAllowedDist - camDist);

      // Exterior chase/flyby: minimally tilt look ray up toward aircraft using minimal-arc rotation
      // (PRESERVES roll attitude cleanly during inverted low ridge passes!)
      if (!isPrimarilyInterior && this.state.worldPosition.distanceToSquared(ctx.jetPosition) > 1e-8) {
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
