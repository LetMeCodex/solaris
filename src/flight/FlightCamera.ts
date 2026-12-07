import * as THREE from 'three';
import type { JetAirframeId, JetHeadOffset, JetView } from './JetTelemetry';
import { PilotHeadMotion, type PilotHeadPose } from './PilotHeadMotion';
import {
  computeRectangularLensParams,
  loadSavedFlightLensStyle,
  saveFlightLensStyle,
  solvePreWarpFovDeg,
  warpSceneNdcToOutputNdc,
  type FlightLensStyle,
  type GoProLensMode,
  type LensModeWeights,
  type RectangularLensParams,
} from './LensOptics';

export type { FlightLensStyle, GoProLensMode, RectangularLensParams } from './LensOptics';
export type GoProRollMode = 'fpv' | 'horizon-lock';
export type FlybySituation =
  | 'low-pass'
  | 'canyon-turn'
  | 'roll-stunt'
  | 'cobra-high-aoa'
  | 'vertical-climb'
  | 'space-limb';

export const GOPRO_LENS_ORDER: readonly GoProLensMode[] = ['superview', 'wide', 'linear'];
export const FLIGHT_LENS_STYLE_ORDER: readonly FlightLensStyle[] = ['wide', 'subtle', 'linear'];

/** Normalized `[0..1]` screen-space exclusion box (top-left origin: `y0=0` top, `y1=1` bottom). */
export interface HudSafeRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Precomputed solid airframe hull sample geometry in jet local frame (`-Z` nose, `+Y` up, `+X` right). */
export interface AirframeEnvelope {
  airframeId: JetAirframeId;
  lengthM: number;
  spanM: number;
  heightM: number;
  boxMin: readonly [number, number, number];
  boxMax: readonly [number, number, number];
  centerLocal: readonly [number, number, number];
  samplePointsLocal: ReadonlyArray<readonly [number, number, number]>;
  gearPointsLocal: ReadonlyArray<readonly [number, number, number]>;
}

/** Screen-space projection diagnostics of the solid airframe envelope. */
export interface ChaseFramingMetrics {
  minSx: number;
  maxSx: number;
  minSy: number;
  maxSy: number;
  widthFrac: number;
  heightFrac: number;
  centerSy: number;
  bottomClearanceFrac: number;
  topClearanceFrac: number;
  hudOverlap: number;
  behindCamera: boolean;
}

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

/** Build a zero-allocation cached solid airframe envelope from measured `Box3` bounds & anchors. */
export function buildAirframeEnvelope(opts: {
  airframeId: JetAirframeId;
  lengthM: number;
  boxMin: readonly [number, number, number];
  boxMax: readonly [number, number, number];
  wingtips: readonly [readonly [number, number, number], readonly [number, number, number]];
  finTips: ReadonlyArray<readonly [number, number, number]>;
  nozzles: ReadonlyArray<readonly [number, number, number]>;
  tailLight: readonly [number, number, number];
  wheelAnchors?: ReadonlyArray<readonly [number, number, number]>;
}): AirframeEnvelope {
  const len = Math.max(6, opts.lengthM);
  const wL = opts.wingtips[0];
  const wR = opts.wingtips[1];
  const minX = Math.min(opts.boxMin[0], wL[0], wR[0]);
  const maxX = Math.max(opts.boxMax[0], wL[0], wR[0]);
  let minY = opts.boxMin[1];
  let maxY = opts.boxMax[1];
  let minZ = opts.boxMin[2];
  let maxZ = Math.max(opts.boxMax[2], opts.tailLight[2]);

  for (const f of opts.finTips) {
    maxY = Math.max(maxY, f[1]);
    maxZ = Math.max(maxZ, f[2]);
  }
  for (const n of opts.nozzles) {
    minY = Math.min(minY, n[1] - 0.35);
    maxZ = Math.max(maxZ, n[2] + 0.3);
  }
  minZ = Math.min(minZ, -0.45 * len);
  const spanM = Math.max(4, maxX - minX);
  const heightM = Math.max(1.8, maxY - minY);
  const cy = 0.5 * (minY + maxY);
  const cz = 0.5 * (minZ + maxZ);

  const fin0 = opts.finTips[0] ?? ([0, maxY, maxZ * 0.72] as const);
  const fin1 = opts.finTips[1] ?? fin0;
  const noz0 = opts.nozzles[0] ?? ([-0.6, minY * 0.5, maxZ * 0.9] as const);
  const noz1 = opts.nozzles[opts.nozzles.length - 1] ?? noz0;
  const stabX = Math.max(spanM * 0.27, Math.abs(noz0[0]) + 1.4);
  const stabZ = Math.min(maxZ * 0.92, Math.max(wL[2], noz0[2]) + 0.5);

  // 14 solid key points + trailing/leading edge checks: nose, wingtips, tailplanes, fin tips, nozzles, sting, crown, belly
  const samplePointsLocal: Array<readonly [number, number, number]> = [
    [0, THREE.MathUtils.clamp(cy, -0.25, 0.25), minZ],
    [minX, wL[1], wL[2]],
    [maxX, wR[1], wR[2]],
    [-stabX, noz0[1] * 0.4, stabZ],
    [stabX, noz1[1] * 0.4, stabZ],
    [fin0[0], fin0[1], fin0[2]],
    [fin1[0], fin1[1], fin1[2]],
    [noz0[0], Math.min(minY, noz0[1] - 0.35), Math.max(noz0[2] + 0.2, maxZ * 0.92)],
    [noz1[0], Math.min(minY, noz1[1] - 0.35), Math.max(noz1[2] + 0.2, maxZ * 0.92)],
    [opts.tailLight[0], Math.min(opts.tailLight[1], cy), maxZ],
    [0, Math.max(maxY * 0.48, 1.35), minZ * 0.34],
    [0, minY, cz * 0.25],
    [minX * 0.52, wL[1] - 0.15, 0.5 * (wL[2] + stabZ)],
    [maxX * 0.52, wR[1] - 0.15, 0.5 * (wR[2] + stabZ)],
  ];

  const gearPointsLocal = opts.wheelAnchors ? opts.wheelAnchors.map((w) => [w[0], w[1], w[2]] as const) : [];

  return {
    airframeId: opts.airframeId,
    lengthM: len,
    spanM,
    heightM,
    boxMin: [minX, minY, minZ],
    boxMax: [maxX, maxY, maxZ],
    centerLocal: [0, cy, cz],
    samplePointsLocal,
    gearPointsLocal,
  };
}

const FALLBACK_SU30_ENVELOPE = buildAirframeEnvelope({
  airframeId: 'su30',
  lengthM: 22.6,
  boxMin: [-7.5, -1.75, -12.6],
  boxMax: [7.5, 3.85, 9.5],
  wingtips: [[-7.4, -0.11, 2.32], [7.4, -0.11, 2.32]],
  finTips: [[-2.15, 3.8, 6.2], [2.15, 3.8, 6.2]],
  nozzles: [[-1.2, -0.51, 6.84], [1.2, -0.51, 6.84]],
  tailLight: [0, 0.3, 8.75],
  wheelAnchors: [[0, -2.25, -7.65], [-2.05, -2.25, 0.85], [2.05, -2.25, 0.85]],
});

const FALLBACK_GRIPEN_ENVELOPE = buildAirframeEnvelope({
  airframeId: 'gripen',
  lengthM: 14.1,
  boxMin: [-4.15, -1.25, -8.2],
  boxMax: [4.15, 2.52, 5.7],
  wingtips: [[-4.01, -0.19, 2.61], [4.01, -0.19, 2.61]],
  finTips: [[-0.05, 2.47, 4.57], [0.05, 2.47, 4.57]],
  nozzles: [[0, 0, 5.46]],
  tailLight: [0, 2.05, 4.94],
  wheelAnchors: [[0, -1.55, -4.35], [-1.35, -1.55, 0.85], [1.35, -1.55, 0.85]],
});

const FALLBACK_KESTREL_ENVELOPE = buildAirframeEnvelope({
  airframeId: 'kestrel',
  lengthM: 14.0,
  boxMin: [-5.5, -1.1, -7.6],
  boxMax: [5.5, 2.4, 8.6],
  wingtips: [[-5.45, -0.02, 4.4], [5.45, -0.02, 4.4]],
  finTips: [[-1.1, 2.2, 6.4], [1.1, 2.2, 6.4]],
  nozzles: [[-0.56, 0, 8.2], [0.56, 0, 8.2]],
  tailLight: [0, 0.25, 8.5],
  wheelAnchors: [[0, -1.62, -4.4], [-1.55, -1.62, 1.35], [1.55, -1.62, 1.35]],
});

/** Deterministic fallback envelope when a GLB airframe is still streaming or running headless unit tests. */
export function defaultAirframeEnvelope(airframeId: JetAirframeId = 'kestrel', lengthFallback = 14): AirframeEnvelope {
  if (airframeId === 'su30') return FALLBACK_SU30_ENVELOPE;
  if (airframeId === 'gripen') return FALLBACK_GRIPEN_ENVELOPE;
  if (Math.abs(lengthFallback - 14) < 1) return FALLBACK_KESTREL_ENVELOPE;
  const s = Math.max(0.5, lengthFallback / 14);
  return buildAirframeEnvelope({
    airframeId,
    lengthM: lengthFallback,
    boxMin: [-5.5 * s, -1.1 * s, -7.6 * s],
    boxMax: [5.5 * s, 2.4 * s, 8.6 * s],
    wingtips: [[-5.45 * s, -0.02 * s, 4.4 * s], [5.45 * s, -0.02 * s, 4.4 * s]],
    finTips: [[-1.1 * s, 2.2 * s, 6.4 * s], [1.1 * s, 2.2 * s, 6.4 * s]],
    nozzles: [[-0.56 * s, 0, 8.2 * s], [0.56 * s, 0, 8.2 * s]],
    tailLight: [0, 0.25 * s, 8.5 * s],
  });
}

/**
 * Zero-allocation evaluator projecting the solid airframe envelope through `camLocalQuat` & `lens`
 * into output screen space `sx ∈ [0..1] (L..R), sy ∈ [0..1] (T..B)`.
 */
export function evaluateChaseEnvelopeProjection(params: {
  envelope: AirframeEnvelope;
  gearDown: boolean;
  camLocalPos: THREE.Vector3;
  camLocalInvQuat: THREE.Quaternion;
  preWarpFovDeg: number;
  aspect: number;
  lensK1: number;
  lensK2: number;
  hudExclusions?: readonly HudSafeRect[];
  out: ChaseFramingMetrics;
  scratchVec?: THREE.Vector3;
  scratchPair?: [number, number];
}): ChaseFramingMetrics {
  const { envelope, gearDown, camLocalPos, camLocalInvQuat, preWarpFovDeg, aspect, lensK1, lensK2, hudExclusions, out } = params;
  const safeAspect = Math.max(0.25, aspect);
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(THREE.MathUtils.clamp(preWarpFovDeg, 10, 160) * 0.5));
  const v = params.scratchVec ?? new THREE.Vector3();
  const ndcOut = params.scratchPair ?? [0, 0];

  let minSx = 2;
  let maxSx = -1;
  let minSy = 2;
  let maxSy = -1;
  let hudOverlap = 0;
  let behindCamera = false;

  const inspectList = (pts: ReadonlyArray<readonly [number, number, number]>): void => {
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      v.set(p[0] - camLocalPos.x, p[1] - camLocalPos.y, p[2] - camLocalPos.z).applyQuaternion(camLocalInvQuat);
      const zDepth = -v.z;
      if (zDepth <= 0.4) {
        behindCamera = true;
      }
      const safeZ = Math.max(0.4, zDepth);
      const sceneX = v.x / (safeZ * tanHalf * safeAspect);
      const sceneY = v.y / (safeZ * tanHalf);
      warpSceneNdcToOutputNdc(sceneX, sceneY, safeAspect, lensK1, lensK2, ndcOut);
      const sx = 0.5 + 0.5 * ndcOut[0];
      const sy = 0.5 - 0.5 * ndcOut[1];
      if (sx < minSx) minSx = sx;
      if (sx > maxSx) maxSx = sx;
      if (sy < minSy) minSy = sy;
      if (sy > maxSy) maxSy = sy;

      if (hudExclusions && hudExclusions.length > 0) {
        for (let h = 0; h < hudExclusions.length; h++) {
          const box = hudExclusions[h];
          const pad = 0.014;
          if (sx > box.x0 - pad && sx < box.x1 + pad && sy > box.y0 - pad && sy < box.y1 + pad) {
            const dx = Math.min(sx - (box.x0 - pad), box.x1 + pad - sx);
            const dy = sy - (box.y0 - pad);
            hudOverlap = Math.max(hudOverlap, Math.min(dx, dy));
          }
        }
      }
    }
  };

  inspectList(envelope.samplePointsLocal);
  if (gearDown && envelope.gearPointsLocal.length > 0) {
    inspectList(envelope.gearPointsLocal);
  }

  out.minSx = minSx;
  out.maxSx = maxSx;
  out.minSy = minSy;
  out.maxSy = maxSy;
  out.widthFrac = Math.max(0, maxSx - minSx);
  out.heightFrac = Math.max(0, maxSy - minSy);
  out.centerSy = 0.5 * (minSy + maxSy);
  out.bottomClearanceFrac = 1 - maxSy;
  out.topClearanceFrac = minSy;
  out.hudOverlap = hudOverlap;
  out.behindCamera = behindCamera;
  return out;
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

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface TransitionSnapshot {
  fromFlybyWeight: number;
  toView: JetView;
  elapsedSec: number;
  durationSec: number;
  aircraftRelative: boolean;
  canopyShoulderSign: number;
  isCanopyEnter: boolean;
  isCanopyExit: boolean;
  isRadialApproach: boolean;
  fromLocalPos: THREE.Vector3;
  fromLocalVel: THREE.Vector3;
  fromLocalQuat: THREE.Quaternion;
  fromOffset: THREE.Vector3;
  fromOffsetVel: THREE.Vector3;
  fromWorldQuat: THREE.Quaternion;
  fromPreWarpFov: number;
  fromDisplayedFov: number;
  fromFovVel: number;
  fromLensK1: number;
  fromLensK2: number;
  fromInteriorWeight: number;
  fromGoproWeight: number;
  fromHudGlassWeight: number;
  fromExternalHudWeight: number;
}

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
    flybyBeatName: 'approach-cross',
    fovKickDeg: 0,
    headOffset: { x: 0, y: 0, z: 0 },
    isCut: false,
  };

  private transition: TransitionSnapshot | null = null;
  private readonly trSlot: TransitionSnapshot = {
    fromFlybyWeight: 0,
    toView: 'chase',
    elapsedSec: 0,
    durationSec: 0.5,
    aircraftRelative: true,
    canopyShoulderSign: 1,
    isCanopyEnter: false,
    isCanopyExit: false,
    isRadialApproach: false,
    fromLocalPos: new THREE.Vector3(),
    fromLocalVel: new THREE.Vector3(),
    fromLocalQuat: new THREE.Quaternion(),
    fromOffset: new THREE.Vector3(),
    fromOffsetVel: new THREE.Vector3(),
    fromWorldQuat: new THREE.Quaternion(),
    fromPreWarpFov: 67,
    fromDisplayedFov: 53.5,
    fromFovVel: 0,
    fromLensK1: 0,
    fromLensK2: 0,
    fromInteriorWeight: 0,
    fromGoproWeight: 0,
    fromHudGlassWeight: 0,
    fromExternalHudWeight: 1,
  };

  private hasValidState = false;
  private pendingCutFrame = false;

  // Continuous cockpit/head spring state
  private headQuat = new THREE.Quaternion();
  private head = new THREE.Vector2();
  private headVel = new THREE.Vector2();
  private headDrop = 0;
  private headDropVel = 0;
  private lonShiftNow = 0;
  private aosSwayNow = 0;
  private insideFovNow = 70;
  private goproStableUp = new THREE.Vector3(0, 1, 0);
  private goproStableUpValid = false;

  // Chase dynamic framing state
  private chaseQuat = new THREE.Quaternion();
  private chaseTargetQuat = new THREE.Quaternion();
  private chaseVelQuat = new THREE.Quaternion();
  private chaseVelDir = new THREE.Vector3(0, 0, -1);
  private chaseSafetyPullSmooth = 1.0;
  private chaseSafetyPullVel = 0;
  private chaseAimUpRadSmooth = -0.11;
  private chaseAimUpRadVel = 0;
  private chaseLeadX = 0;
  private chaseLeadXVel = 0;
  private chaseLeadY = 0;
  private chaseLeadYVel = 0;
  private chaseTerrainLiftM = 0;
  private chaseTerrainSideM = 0;
  private chaseTerrainArmScale = 1;
  private chaseTerrainFovBonus = 0;
  private chaseFramingInit = false;
  private prevSpeedMps = 0;
  private accelFovSmooth = 0;
  private fovBoostNow = 1;

  // Displayed velocity trackers for C1 interrupted transitions
  private prevDisplayedOffset = new THREE.Vector3();
  private prevDisplayedLocalPos = new THREE.Vector3();
  private prevDisplayedDispFov = 53.5;
  private hasPrevDisplayed = false;
  private curOffsetVel = new THREE.Vector3();
  private curLocalVel = new THREE.Vector3();
  private curDispFovVel = 0;
  private destOffsetVel = new THREE.Vector3();
  private destLocalVel = new THREE.Vector3();
  private prevDestOffset = new THREE.Vector3();
  private prevDestLocalPos = new THREE.Vector3();
  private hasPrevDest = false;

  // CarX-inspired maneuver-aware fly-by drone state
  private flybyActiveSit: FlybySituation = 'low-pass';
  private flybySitDwellSec = 0;
  private flybyBeatTimerSec = 0;
  private flybyShotIndex = 0;
  private flybySideSign = 1;
  private flybyBeatNameNow = 'front-quarter-cross';
  private flybyDesiredWorld = new THREE.Vector3();
  private flybyPosWorld = new THREE.Vector3();
  private flybyPreviousJet = new THREE.Vector3();
  private flybyRelativeVelocity = new THREE.Vector3();
  private flybyAimWorld = new THREE.Vector3();
  private flybyTrackQuat = new THREE.Quaternion();
  private flybyDistM = 48;
  private flybyCenterFov = 54;
  private flybyValid = false;
  private flybyTrackInit = false;
  private flybySpawnNearCurrent = false;
  private readonly flybySpawnOffset = new THREE.Vector3();
  private flybyTerrainSideSign = 1;

  // Continuous polar tangent tracking
  private prevTanUp = new THREE.Vector3(0, 1, 0);
  private prevTanNorth = new THREE.Vector3(0, 0, -1);
  private hasPrevTan = false;
  private readonly modePos = new THREE.Vector3();
  private readonly modeQuat = new THREE.Quaternion();
  private modeDispFov = 53.5;
  private modePreFov = 67;
  private readonly lensWeights: LensModeWeights = { chase: 1, cockpit: 0, gopro: 0, flyby: 0 };
  private readonly curLensParams: RectangularLensParams = { k1: 0, k2: 0 };

  // Zero-allocation scratch objects
  private readonly v1 = new THREE.Vector3();
  private readonly v2 = new THREE.Vector3();
  private readonly v3 = new THREE.Vector3();
  private readonly v4 = new THREE.Vector3();
  private readonly v5 = new THREE.Vector3();
  private readonly v6 = new THREE.Vector3();
  private readonly v7 = new THREE.Vector3();
  private readonly v8 = new THREE.Vector3();
  private readonly v9 = new THREE.Vector3();
  private readonly q1 = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly q3 = new THREE.Quaternion();
  private readonly q4 = new THREE.Quaternion();
  private readonly q5 = new THREE.Quaternion();
  private readonly m1 = new THREE.Matrix4();
  private readonly e1 = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly destLocalPos = new THREE.Vector3();
  private readonly destLocalQuat = new THREE.Quaternion();
  private readonly chaseHullCenter = new THREE.Vector3();
  private readonly camLocalPosTmp = new THREE.Vector3();
  private readonly camLocalQuatTmp = new THREE.Quaternion();
  private readonly camLocalInvQuatTmp = new THREE.Quaternion();
  private readonly chaseMetrics: ChaseFramingMetrics = {
    minSx: 0.25,
    maxSx: 0.75,
    minSy: 0.35,
    maxSy: 0.78,
    widthFrac: 0.5,
    heightFrac: 0.43,
    centerSy: 0.56,
    bottomClearanceFrac: 0.22,
    topClearanceFrac: 0.35,
    hudOverlap: 0,
    behindCamera: false,
  };
  private readonly scratchPair: [number, number] = [0, 0];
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
    this.pilotHead.reset();
    this.chaseSafetyPullSmooth = 1;
    this.chaseSafetyPullVel = 0;
    this.chaseAimUpRadSmooth = -0.105;
    this.chaseAimUpRadVel = 0;
    this.chaseLeadX = 0;
    this.chaseLeadXVel = 0;
    this.chaseLeadY = 0;
    this.chaseLeadYVel = 0;
    this.chaseTerrainLiftM = 0;
    this.chaseTerrainSideM = 0;
    this.chaseTerrainArmScale = 1;
    this.chaseTerrainFovBonus = 0;
    this.chaseFramingInit = false;
    this.prevSpeedMps = 0;
    this.accelFovSmooth = 0;
    this.fovBoostNow = 1;
    this.flybyValid = false;
    this.flybyTrackInit = false;
    this.flybyBeatTimerSec = 0;
    this.flybySitDwellSec = 0;
    this.flybyRelativeVelocity.set(0, 0, 0);
    this.flybySpawnNearCurrent = false;
    this.goproStableUp.copy(worldUp).normalize();
    this.goproStableUpValid = true;
    this.transition = null;
    this.hasValidState = false;
    this.hasPrevDisplayed = false;
    this.hasPrevDest = false;
    this.curOffsetVel.set(0, 0, 0);
    this.curLocalVel.set(0, 0, 0);
    this.curDispFovVel = 0;
    this.pendingCutFrame = true;
    this.state.worldPosition.copy(jetPos);
    this.state.quaternion.copy(jetQuat);
    this.syncStaticWeightsForView(this.view);
  }

  /** Transform all stored world-space positions, velocities & orientations across planet orbit/spin shifts. */
  public shiftOriginAndSpin(delta: THREE.Vector3, rot: THREE.Quaternion | null, center: THREE.Vector3): void {
    const xformPos = (p: THREE.Vector3): void => {
      if (rot) p.sub(center).applyQuaternion(rot).add(center);
      else p.add(delta);
    };
    const xformVec = (v: THREE.Vector3): void => {
      if (rot) v.applyQuaternion(rot);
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
    xformVec(this.prevDisplayedOffset);
    xformVec(this.prevDestOffset);
    xformVec(this.curOffsetVel);
    xformVec(this.destOffsetVel);
    xformVec(this.chaseVelDir);
    xformVec(this.goproStableUp);
    xformVec(this.prevTanUp);
    xformVec(this.prevTanNorth);
    if (this.hasPrevTan) {
      this.prevTanUp.normalize();
      this.prevTanNorth.normalize();
    }
    this.chaseVelDir.normalize();
    this.goproStableUp.normalize();
    if (this.flybyValid) {
      xformPos(this.flybyPosWorld);
      xformPos(this.flybyDesiredWorld);
      xformPos(this.flybyAimWorld);
      xformPos(this.flybyPreviousJet);
      xformVec(this.flybyRelativeVelocity);
    }
    if (this.flybySpawnNearCurrent) {
      xformVec(this.flybySpawnOffset);
    }
    if (this.transition) {
      xformVec(this.transition.fromOffset);
      xformVec(this.transition.fromOffsetVel);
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
    this.flybyShotIndex = 0;
    this.flybyBeatTimerSec = 0;
  }

  public setView(
    nextView: JetView,
    jetPos: THREE.Vector3,
    jetQuat: THREE.Quaternion,
    upm: number,
  ): void {
    if (nextView === this.view && !this.transition) return;

    const prevView = this.view;
    this.view = nextView;

    if (!this.hasValidState) {
      if (nextView === 'flyby') {
        this.flybyValid = false;
        this.flybyTrackInit = false;
      }
      this.transition = null;
      this.syncStaticWeightsForView(nextView);
      return;
    }

    const qInv = this.q5.copy(jetQuat).invert();
    const safeUpm = Math.max(1e-12, upm);
    const curLocalPos = this.v7.subVectors(this.state.worldPosition, jetPos).divideScalar(safeUpm).applyQuaternion(qInv);
    const curLocalQuat = qInv.clone().multiply(this.state.quaternion).normalize();

    if (nextView === 'flyby') {
      // Seed flyby near the active camera so any mode -> flyby is one continuous sweep, NEVER a teleport
      this.flybyValid = false;
      this.flybyTrackInit = false;
      this.flybyBeatTimerSec = 0;
      this.flybySpawnNearCurrent = true;
      this.flybySpawnOffset.subVectors(this.state.worldPosition, jetPos);
    }

    const isEyeMorph =
      (prevView === 'cockpit' && nextView === 'gopro') ||
      (prevView === 'gopro' && nextView === 'cockpit');

    const prevInt = prevView === 'cockpit' || prevView === 'gopro';
    const nextInt = nextView === 'cockpit' || nextView === 'gopro';
    const bothAircraftBound = prevView !== 'flyby' && nextView !== 'flyby';

    const distToJetM = this.state.worldPosition.distanceTo(jetPos) / safeUpm;
    const isRadialApproach = prevView === 'flyby' && nextView === 'chase' && distToJetM > 140;

    let durationSec = 0.58;
    if (isEyeMorph) durationSec = 0.30;
    else if (prevInt && nextView === 'chase') durationSec = 0.56;
    else if (prevView === 'chase' && nextInt) durationSec = 0.58;
    else if (nextView === 'flyby') durationSec = prevInt ? 0.92 : 0.84;
    else if (prevView === 'flyby' && nextInt) durationSec = THREE.MathUtils.clamp(0.85 + distToJetM / 220, 0.85, 1.35);
    else if (prevView === 'flyby' && nextView === 'chase') {
      durationSec = isRadialApproach ? 1.15 : THREE.MathUtils.clamp(0.75 + distToJetM / 200, 0.75, 1.25);
    }

    const prevSideSign = curLocalPos.x >= -0.05 ? 1 : -1;
    const tr = this.trSlot;
    tr.fromFlybyWeight = this.state.flybyWeight;
    tr.toView = nextView;
    tr.elapsedSec = 0;
    tr.durationSec = durationSec;
    tr.aircraftRelative = bothAircraftBound;
    tr.canopyShoulderSign = prevSideSign;
    tr.isCanopyEnter = !prevInt && nextInt;
    tr.isCanopyExit = prevInt && !nextInt;
    tr.isRadialApproach = isRadialApproach;
    tr.fromLocalPos.copy(curLocalPos);
    tr.fromLocalVel.copy(this.curLocalVel);
    tr.fromLocalQuat.copy(curLocalQuat);
    tr.fromOffset.subVectors(this.state.worldPosition, jetPos);
    tr.fromOffsetVel.copy(this.curOffsetVel);
    tr.fromWorldQuat.copy(this.state.quaternion);
    tr.fromPreWarpFov = this.state.preWarpFovDeg;
    tr.fromDisplayedFov = this.state.displayedFovDeg;
    tr.fromFovVel = this.curDispFovVel;
    tr.fromLensK1 = this.state.lensK1;
    tr.fromLensK2 = this.state.lensK2;
    tr.fromInteriorWeight = this.state.interiorWeight;
    tr.fromGoproWeight = this.state.goproWeight;
    tr.fromHudGlassWeight = this.state.hudGlassWeight;
    tr.fromExternalHudWeight = this.state.externalHudWeight;

    this.transition = tr;
    this.hasPrevDest = false;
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
    const lensStyle = this.activeLensStyle(ctx);
    this.state.view = this.view;
    this.state.goproLensMode = this.goproLensMode;
    this.state.goproRollMode = this.goproRollMode;
    this.state.flightLensStyle = lensStyle;
    this.state.chaseZoomScale = THREE.MathUtils.clamp(ctx.chaseZoomScale ?? 1, 0.55, 2.8);
    this.state.isCut = this.pendingCutFrame;
    this.pendingCutFrame = false;

    // 1. Frame-rate-independent aerodynamic & speed acceleration FOV cue + head spring
    const targetBoost = computeFovBoostFactor({
      airDensity: ctx.airDensity,
      mach: ctx.mach,
      speedMps: ctx.speedMps,
      boosting: ctx.boosting,
      afterburnerStage: ctx.afterburnerStage,
    });
    this.fovBoostNow += (targetBoost - this.fovBoostNow) * expBlend(dt, 0.28);
    this.state.fovKickDeg = (this.fovBoostNow - 1) * 55;

    const rawAccel = dt > 1e-4 ? THREE.MathUtils.clamp((ctx.speedMps - this.prevSpeedMps) / dt, -110, 110) : 0;
    this.prevSpeedMps = ctx.speedMps;
    this.accelFovSmooth += (THREE.MathUtils.clamp(rawAccel * 0.036, -2.5, 4.2) - this.accelFovSmooth) * expBlend(dt, 0.25);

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

    const atmosWeight = THREE.MathUtils.smoothstep(ctx.airDensity, 0.004, 0.14);
    const aeroBuffet = atmosWeight * Math.max(ctx.buffetFactor, ctx.airDensity > 0 ? Math.min(0.45, ctx.airDensity * (ctx.speedMps / 950) ** 2 * 0.35) : 0);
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

    this.stepChaseFilters(dt, ctx);

    // 2. Evaluate destination mode pose LIVE
    this.evaluateDestinationMode(this.view, dt, ctx, aeroBuffet, shakeTotal, lensStyle, this.modePos, this.modeQuat);

    // Track destination velocity for Hermite C1 match
    const qInv = this.q4.copy(ctx.jetQuaternion).invert();
    const safeUpm = Math.max(1e-12, ctx.upm);
    this.destLocalPos.subVectors(this.modePos, ctx.jetPosition).divideScalar(safeUpm).applyQuaternion(qInv);
    this.destLocalQuat.copy(qInv).multiply(this.modeQuat).normalize();
    const destOffset = this.v8.subVectors(this.modePos, ctx.jetPosition);
    if (this.hasPrevDest && dt > 1e-4) {
      this.destOffsetVel.subVectors(destOffset, this.prevDestOffset).divideScalar(dt);
      this.destLocalVel.subVectors(this.destLocalPos, this.prevDestLocalPos).divideScalar(dt);
      const maxLin = 2800 * ctx.upm;
      if (this.destOffsetVel.lengthSq() > maxLin * maxLin) this.destOffsetVel.setLength(maxLin);
      const maxLoc = 45;
      if (this.destLocalVel.lengthSq() > maxLoc * maxLoc) this.destLocalVel.setLength(maxLoc);
    } else {
      this.destOffsetVel.set(0, 0, 0);
      this.destLocalVel.set(0, 0, 0);
    }
    this.prevDestOffset.copy(destOffset);
    this.prevDestLocalPos.copy(this.destLocalPos);
    this.hasPrevDest = true;

    const env = ctx.airframeEnvelope ?? defaultAirframeEnvelope('kestrel', ctx.jetLengthM);

    // 3. Velocity-continuous interruptible 12-pair transitions (ZERO unrequested cuts!)
    if (this.transition) {
      const tr = this.transition;
      tr.elapsedSec += dt;
      const T = Math.max(1e-3, tr.durationSec);
      const rawT = THREE.MathUtils.clamp(tr.elapsedSec / T, 0, 1);
      const s = quinticEase(rawT);

      const destIntW = this.interiorWeightForView(tr.toView);
      const destGopW = this.goproWeightForView(tr.toView);
      const destHudW = this.hudGlassWeightForView(tr.toView);
      const destExtW = this.externalHudWeightForView(tr.toView);

      this.evalWeightsForView(tr.toView, this.lensWeights);
      computeRectangularLensParams(this.lensWeights, this.goproLensMode, lensStyle, this.flybyDistM, this.curLensParams);
      this.curLensParams.k1 = THREE.MathUtils.lerp(tr.fromLensK1, this.curLensParams.k1, s);
      this.curLensParams.k2 = THREE.MathUtils.lerp(tr.fromLensK2, this.curLensParams.k2, s);

      // Hermite scalar coefficients for C1 start + end velocity preservation
      const t2 = rawT * rawT;
      const t3 = t2 * rawT;
      const h00 = 2 * t3 - 3 * t2 + 1;
      const h10 = t3 - 2 * t2 + rawT;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;

      if (tr.aircraftRelative) {
        // Aircraft-relative Hermite blend in local body frame
        this.v5.set(0, 0, 0)
          .addScaledVector(tr.fromLocalPos, h00)
          .addScaledVector(tr.fromLocalVel, h10 * T)
          .addScaledVector(this.destLocalPos, h01)
          .addScaledVector(this.destLocalVel, h11 * T);

        // Over-canopy shoulder arc when entering/leaving interior so we never pierce fuselage/seat
        if (tr.isCanopyEnter || tr.isCanopyExit) {
          const arcShape = tr.isCanopyEnter ? Math.pow(Math.sin(Math.PI * rawT), 1.45) : Math.pow(Math.sin(Math.PI * rawT), 1.6);
          const upClear = Math.max(1.85, env.heightM * 0.42);
          const sideClear = tr.canopyShoulderSign * (tr.isCanopyEnter ? 1.15 : 0.9);
          this.v5.x += sideClear * arcShape;
          this.v5.y += upClear * arcShape;
          this.v5.z += (tr.isCanopyEnter ? 0.55 : -0.35) * arcShape;
        }

        this.q3.slerpQuaternions(tr.fromLocalQuat, this.destLocalQuat, s).normalize();
        this.state.worldPosition.copy(this.v5).applyQuaternion(ctx.jetQuaternion).multiplyScalar(safeUpm).add(ctx.jetPosition);
        this.state.quaternion.copy(ctx.jetQuaternion).multiply(this.q3).normalize();
      } else {
        // World-space Hermite sweep (flyby <-> chase / cockpit / gopro) with radial or hull clearance
        if (tr.isRadialApproach) {
          // Far flyby -> chase: smooth exponential radial approach sweeping outside wingspan radius
          const relStart = this.v6.copy(tr.fromOffset);
          const relEnd = this.v7.subVectors(this.modePos, ctx.jetPosition);
          const r0 = Math.max(0.1 * ctx.upm, relStart.length());
          const r1 = Math.max(0.1 * ctx.upm, relEnd.length());
          const dir0 = relStart.normalize();
          const dir1 = relEnd.normalize();
          const dirInterp = this.v8.copy(dir0).lerp(dir1, s);
          if (dirInterp.lengthSq() < 1e-6) {
            dirInterp.crossVectors(dir0, ctx.planetUp);
          }
          dirInterp.normalize();
          const rNow = r0 * Math.exp(s * Math.log(Math.max(1e-4, r1 / r0)));
          this.state.worldPosition.copy(ctx.jetPosition).addScaledVector(dirInterp, rNow);
        } else {
          this.state.worldPosition.copy(ctx.jetPosition)
            .addScaledVector(tr.fromOffset, h00)
            .addScaledVector(tr.fromOffsetVel, h10 * T)
            .addScaledVector(this.prevDestOffset, h01)
            .addScaledVector(this.destOffsetVel, h11 * T);

          if (tr.isCanopyEnter) {
            // Final approach arches cleanly over canopy glass/shoulder
            const liftM = Math.sin(Math.PI * rawT) * Math.max(2.1, env.heightM * 0.45);
            this.v9.set(tr.canopyShoulderSign * 1.1 * Math.sin(Math.PI * rawT), liftM, 0).applyQuaternion(ctx.jetQuaternion).multiplyScalar(safeUpm);
            this.state.worldPosition.add(this.v9);
          }
        }

        // Minimum hull avoidance radius whenever camera is transitioning externally
        const destExtWeight = 1 - destIntW;
        const extMix = THREE.MathUtils.lerp(1 - tr.fromInteriorWeight, destExtWeight, s);
        if (extMix > 0.25) {
          const minHullM = (Math.max(9.0, env.spanM * 0.62) + Math.max(0, 1 - extMix) * 2.0) * smoothStepSimple(extMix, 0.25, 0.75);
          const relJet = this.v6.subVectors(this.state.worldPosition, ctx.jetPosition);
          const distM = relJet.length() / safeUpm;
          if (distM > 1e-4 && distM < minHullM) {
            const pushDir = relJet.divideScalar(distM * safeUpm);
            this.state.worldPosition.copy(ctx.jetPosition).addScaledVector(pushDir, minHullM * safeUpm);
          }
        }

        this.state.quaternion.slerpQuaternions(tr.fromWorldQuat, this.modeQuat, s).normalize();
      }

      // Compute velocity-continuous displayed FOV + compute preWarpFov from blended lens curvature
      const dispFovHermite = THREE.MathUtils.clamp(
        h00 * tr.fromDisplayedFov + h10 * T * tr.fromFovVel + h01 * this.modeDispFov,
        16,
        118,
      );
      this.state.displayedFovDeg = lerpFocalFovDeg(dispFovHermite, this.modeDispFov, s * 0.25);
      this.state.preWarpFovDeg = solvePreWarpFovDeg(this.state.displayedFovDeg, this.curLensParams.k1, this.curLensParams.k2);
      this.state.interiorWeight = THREE.MathUtils.lerp(tr.fromInteriorWeight, destIntW, s);
      this.state.goproWeight = THREE.MathUtils.lerp(tr.fromGoproWeight, destGopW, s);
      this.state.hudGlassWeight = THREE.MathUtils.lerp(tr.fromHudGlassWeight, destHudW, s);
      this.state.externalHudWeight = THREE.MathUtils.lerp(tr.fromExternalHudWeight, destExtW, s);
      this.state.flybyWeight = THREE.MathUtils.lerp(tr.fromFlybyWeight, this.lensWeights.flyby, s);

      if (rawT >= 1) this.transition = null;
    } else {
      this.state.worldPosition.copy(this.modePos);
      this.state.quaternion.copy(this.modeQuat);
      this.evalWeightsForView(this.view, this.lensWeights);
      computeRectangularLensParams(this.lensWeights, this.goproLensMode, lensStyle, this.flybyDistM, this.curLensParams);
      this.finalizeCompletedStateWeights();
    }

    this.hasValidState = true;

    // 4. Exterior/transition vs interior terrain clearance (after blend so zero transitions dip underground!)
    this.enforceTerrainClearance(ctx, env);

    // Update current displayed velocities for any subsequent interruption
    const displayedOffset = this.v8.subVectors(this.state.worldPosition, ctx.jetPosition);
    const nowLocal = this.v7.copy(displayedOffset).divideScalar(safeUpm).applyQuaternion(qInv);
    if (this.hasPrevDisplayed && dt > 1e-4) {
      this.curOffsetVel.subVectors(displayedOffset, this.prevDisplayedOffset).divideScalar(dt);
      this.curLocalVel.subVectors(nowLocal, this.prevDisplayedLocalPos).divideScalar(dt);
      const maxW = 2800 * ctx.upm;
      if (this.curOffsetVel.lengthSq() > maxW * maxW) this.curOffsetVel.setLength(maxW);
      if (this.curLocalVel.lengthSq() > 2500) this.curLocalVel.setLength(50);
      this.curDispFovVel = THREE.MathUtils.clamp((this.state.displayedFovDeg - this.prevDisplayedDispFov) / dt, -140, 140);
    } else {
      this.curOffsetVel.set(0, 0, 0);
      this.curLocalVel.set(0, 0, 0);
      this.curDispFovVel = 0;
    }
    this.prevDisplayedOffset.copy(displayedOffset);
    this.prevDisplayedLocalPos.copy(nowLocal);
    this.prevDisplayedDispFov = this.state.displayedFovDeg;
    this.hasPrevDisplayed = true;

    // 5. Coordinate ALL dependent optical/overlay/visibility parameters on the SAME effective state
    const eyeWorld = this.v5.copy(ctx.eyeLocal).applyQuaternion(ctx.jetQuaternion).multiplyScalar(safeUpm).add(ctx.jetPosition);
    const camToEyeM = this.state.worldPosition.distanceTo(eyeWorld) / safeUpm;

    this.state.lensK1 = this.curLensParams.k1;
    this.state.lensK2 = this.curLensParams.k2;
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
    this.state.flybySituation = this.flybyActiveSit;
    this.state.flybyBeatName = this.flybyBeatNameNow;

    const camDistAboveGround = ctx.nearestCenter
      ? Math.max(0, this.state.worldPosition.distanceTo(ctx.nearestCenter) - ctx.sampleSurfaceRadius(this.state.worldPosition))
      : Math.max(1e-6, ctx.jetPosition.length() * 0.01);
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
    this.state.flybyWeight = this.view === 'flyby' ? 1 : 0;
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
      this.chaseVelDir.lerp(velDirNow, expBlend(dt, 0.05)).normalize();
      const dotFV = THREE.MathUtils.clamp(jetFwd.dot(this.chaseVelDir), -1, 1);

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

    const chaseRotTau = ctx.cobraT >= 0 ? 0.22 : 0.14;
    this.chaseQuat.slerp(this.chaseTargetQuat, expBlend(dt, chaseRotTau)).normalize();

    if (!ctx.lookDragging && this.view === 'chase') {
      ctx.lookTarget.multiplyScalar(Math.exp(-1.8 * dt));
    }

    // Directional lead during turns & pitch-G maneuvers (opens turning space ahead of nose)
    const env = ctx.airframeEnvelope ?? defaultAirframeEnvelope('kestrel', ctx.jetLengthM);
    const turnScale = THREE.MathUtils.clamp(env.spanM * 0.16, 1.0, 2.8);
    const leadTargetX = THREE.MathUtils.clamp((ctx.jetRates.z * 0.38 - ctx.jetRates.y * 0.72) * turnScale, -turnScale, turnScale);
    const leadTargetY = THREE.MathUtils.clamp((ctx.gLoad - 1) * 0.11 - ctx.jetRates.x * 0.45, -0.9, 1.3);
    [this.chaseLeadX, this.chaseLeadXVel] = stepCriticallyDamped(this.chaseLeadX, this.chaseLeadXVel, leadTargetX, 0.19, dt);
    [this.chaseLeadY, this.chaseLeadYVel] = stepCriticallyDamped(this.chaseLeadY, this.chaseLeadYVel, leadTargetY, 0.19, dt);
  }

  private evaluateDestinationMode(
    targetView: JetView,
    dt: number,
    ctx: FlightCameraUpdateContext,
    aeroBuffet: number,
    shakeTotal: number,
    lensStyle: FlightLensStyle,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): void {
    const env = ctx.airframeEnvelope ?? defaultAirframeEnvelope('kestrel', ctx.jetLengthM);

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
      this.state.headOffset = { x: lean.x, y: lean.y, z: lean.z };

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

      const cockpitBoost = 1 + (this.fovBoostNow - 1) * 0.42;
      this.modeDispFov = computeResponsiveFovDeg(this.insideFovNow * 0.94, cockpitBoost, ctx.aspect, 98);
      this.modePreFov = solvePreWarpFovDeg(this.modeDispFov, this.curLensParams.k1, this.curLensParams.k2, 118);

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
      this.state.headOffset = { x: lean.x, y: lean.y, z: lean.z };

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

      const goproBoost = 1 + (this.fovBoostNow - 1) * 0.35;
      const centerBase = this.goproLensMode === 'superview' ? 74 : this.goproLensMode === 'wide' ? 76 : 80;
      this.modeDispFov = computeResponsiveFovDeg(centerBase * (this.insideFovNow / 74), goproBoost, ctx.aspect, 96);
      this.modePreFov = solvePreWarpFovDeg(this.modeDispFov, this.curLensParams.k1, this.curLensParams.k2, 122);

      const goproShakeAmp = (shakeTotal * 0.45 + (ctx.boosting ? 0.08 : 0)) * 0.0018;
      if (goproShakeAmp > 1e-5) {
        const t = ctx.timeSec * 37;
        this.q2.setFromAxisAngle(this.v3.set(1, 0, 0), Math.sin(t) * Math.sin(t * 0.43) * goproShakeAmp);
        outQuat.multiply(this.q2);
      }
      return;
    }

    if (targetView === 'chase') {
      this.evaluateChase(dt, ctx, env, aeroBuffet, shakeTotal, lensStyle, outPos, outQuat);
      return;
    }

    this.state.headOffset = { x: 0, y: 0, z: 0 };
    this.evaluateFlyby(dt, ctx, env, lensStyle, outPos, outQuat);
  }

  private evaluateChase(
    dt: number,
    ctx: FlightCameraUpdateContext,
    env: AirframeEnvelope,
    _aeroBuffet: number,
    shakeTotal: number,
    lensStyle: FlightLensStyle,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): void {
    this.state.headOffset = { x: 0, y: 0, z: 0 };
    const safeAspect = Math.max(0.35, ctx.aspect);
    const absAoa = Math.abs(ctx.aoaDeg);
    const cobraFrac = ctx.cobraT >= 0 ? THREE.MathUtils.smoothstep(absAoa, 18, 65) : 0;
    const orbitYaw = this.view === 'chase' ? ctx.lookTarget.x : 0;
    const orbitPitch = this.view === 'chase' ? ctx.lookTarget.y * 0.8 : 0;

    this.evalWeightsForView('chase', this.lensWeights);
    computeRectangularLensParams(this.lensWeights, this.goproLensMode, lensStyle, 50, this.curLensParams);
    const k1 = this.curLensParams.k1;
    const k2 = this.curLensParams.k2;

    // 1. Dynamic FOV responds strictly to speed/accel/boost/braking, angular maneuver anticipation, & terrain relief
    const speedGlow = THREE.MathUtils.clamp((this.fovBoostNow - 1) * 28, -2, 8);
    const brakeTrim = ctx.airbrakeActive ? -2.8 : 0;
    const rateMag = Math.hypot(ctx.jetRates.x, ctx.jetRates.y, ctx.jetRates.z);
    const maneuverFov = THREE.MathUtils.clamp(
      Math.max(0, rateMag - 0.16) * 3.4 + Math.max(0, ctx.gLoad - 2.2) * 0.9 + cobraFrac * 5.2,
      0,
      8.0,
    );
    const rawCenterFov = 53.5 + speedGlow + this.accelFovSmooth + brakeTrim + maneuverFov + this.chaseTerrainFovBonus;
    const centerFovDeg = computeResponsiveFovDeg(rawCenterFov, 1, safeAspect, 78);
    const preWarpFovDeg = solvePreWarpFovDeg(centerFovDeg, k1, k2, 108);

    // 2. Analytic envelope-adapted base distance (scales identically across Su-30, Gripen, Kestrel & portrait/ultrawide)
    const userZoom = THREE.MathUtils.clamp(ctx.chaseZoomScale ?? 1, 0.55, 2.8);
    const tanCenterH = Math.tan(THREE.MathUtils.degToRad(centerFovDeg * 0.5)) * safeAspect;
    const targetSpanFrac = safeAspect < 1.1 ? 0.56 : 0.49;
    const wingCenterZ = env.samplePointsLocal[1]?.[2] ?? (env.centerLocal[2] + env.lengthM * 0.14);
    const spanFitDist = (0.5 * env.spanM) / Math.max(0.14, targetSpanFrac * tanCenterH) + Math.max(0, wingCenterZ - env.centerLocal[2]);
    const minTailDist = Math.max(env.boxMax[2] - env.centerLocal[2] + Math.max(4.4, env.heightM * 0.82), env.lengthM * 0.72);
    const baseArmM = THREE.MathUtils.clamp(Math.max(spanFitDist, minTailDist), 12.0, 68.0) * userZoom;

    const jetInvQuat = this.q3.copy(ctx.jetQuaternion).invert();
    const hullCenter = this.chaseHullCenter.fromArray(env.centerLocal).applyQuaternion(ctx.jetQuaternion)
      .multiplyScalar(ctx.upm).add(ctx.jetPosition);

    // Decoupled chase position (orbit around aircraft center in chase frame) + independent aim-target look
    // More positive aimUpM pitches camera up (lowering aircraft on screen); smaller/negative aimUpM lifts aircraft up.
    const composeLocalChasePose = (
      pullScale: number,
      aimUpOffsetM: number,
      sideShiftM: number,
      liftShiftM: number,
      armScale: number,
    ): void => {
      const armDist = baseArmM * pullScale * armScale;
      const elevOffsetM = armDist * 0.21;

      // Orbit yaw & pitch move the chase arm in the chase frame without fighting aim framing
      this.e1.set(orbitPitch - 0.04 * cobraFrac, orbitYaw, 0, 'YXZ');
      this.q1.setFromEuler(this.e1);
      const armFrame = this.q4.copy(this.chaseQuat).multiply(this.q1).normalize();

      const camOffsetWorld = this.v1
        .set(this.chaseLeadX + sideShiftM, elevOffsetM + this.chaseLeadY, armDist)
        .applyQuaternion(armFrame)
        .multiplyScalar(ctx.upm);
      outPos.copy(hullCenter).add(camOffsetWorld).addScaledVector(ctx.planetUp, liftShiftM * ctx.upm);

      const aimTargetWorld = this.v2
        .set(this.chaseLeadX, aimUpOffsetM + this.chaseLeadY, 0)
        .applyQuaternion(this.chaseQuat)
        .multiplyScalar(ctx.upm)
        .add(hullCenter);

      // Compute camera orientation looking from outPos -> aimTargetWorld while preserving armFrame's roll/up
      const camDir = this.v3.subVectors(aimTargetWorld, outPos);
      if (camDir.lengthSq() > (0.001 * ctx.upm) ** 2) camDir.normalize();
      else camDir.set(0, 0, -1).applyQuaternion(armFrame);
      const armUp = this.v5.set(0, 1, 0).applyQuaternion(armFrame).normalize();
      this.m1.lookAt(this.v6.set(0, 0, 0), camDir, armUp);
      outQuat.setFromRotationMatrix(this.m1);

      this.camLocalPosTmp.subVectors(outPos, ctx.jetPosition).divideScalar(Math.max(1e-12, ctx.upm)).applyQuaternion(jetInvQuat);
      this.camLocalQuatTmp.copy(jetInvQuat).multiply(outQuat).normalize();
      this.camLocalInvQuatTmp.copy(this.camLocalQuatTmp).invert();
    };

    // First-frame instantaneous fixed-point fit so frame 1 is immediately whole-aircraft safe!
    if (!this.chaseFramingInit) {
      let fitPull = 1.0;
      let fitAimUpM = THREE.MathUtils.clamp(env.heightM * 0.28, 1.0, 2.6);
      for (let iter = 0; iter < 5; iter++) {
        composeLocalChasePose(fitPull, fitAimUpM, 0, 0, 1);
        const m = evaluateChaseEnvelopeProjection({
          envelope: env,
          gearDown: !!ctx.gearDown,
          camLocalPos: this.camLocalPosTmp,
          camLocalInvQuat: this.camLocalInvQuatTmp,
          preWarpFovDeg,
          aspect: safeAspect,
          lensK1: k1,
          lensK2: k2,
          hudExclusions: ctx.hudExclusions,
          out: this.chaseMetrics,
          scratchVec: this.v4,
          scratchPair: this.scratchPair,
        });
        const desiredW = safeAspect < 1.1 ? 0.56 : 0.49;
        if (m.behindCamera || m.maxSy > 0.90 || m.hudOverlap > 0.005 || m.widthFrac > desiredW + 0.03) {
          const factor = Math.max(
            m.behindCamera ? 1.45 : 1.0,
            m.widthFrac / Math.max(0.25, desiredW),
            m.hudOverlap > 0.005 ? 1.09 : 1.0,
          );
          fitPull = THREE.MathUtils.clamp(fitPull * THREE.MathUtils.clamp(factor, 1.0, 1.35), 0.85, 2.2);
        } else if (m.maxSy < 0.82 && m.minSy > 0.18 && m.hudOverlap === 0 && m.widthFrac < desiredW - 0.04) {
          const shrink = THREE.MathUtils.clamp(m.widthFrac / Math.max(0.25, desiredW), 0.84, 1.0);
          fitPull = THREE.MathUtils.clamp(fitPull * shrink, 0.84, 2.2);
        }
        // Lower aimUpM (aim slightly lower) to lift aircraft up toward centerSy in [0.55, 0.59] & keep maxSy <= 0.87
        const errY = Math.max(m.centerSy - 0.57, m.maxSy - 0.86);
        if (Math.abs(errY) > 0.012) {
          fitAimUpM = THREE.MathUtils.clamp(fitAimUpM - errY * baseArmM * fitPull * 0.65, -4.5, 4.5);
        }
      }
      this.chaseSafetyPullSmooth = fitPull;
      this.chaseAimUpRadSmooth = fitAimUpM;
      this.chaseFramingInit = true;
    }

    // 3. Terrain-First Avoidance: (1) Lift along up FIRST -> (2) Ridge lateral clear SECOND -> (3) Arm compress + FOV last
    let desiredLiftM = 0;
    let desiredSideM = 0;
    let desiredArmScale = 1.0;
    let desiredTerrainFov = 0;

    if (ctx.nearestCenter) {
      const kmN = Math.max(1e-9, ctx.kmPerUnit);
      const minClearM = Math.max(12.0, env.heightM * 1.5);
      const minClearUnits = (minClearM / 1000) / kmN;

      composeLocalChasePose(this.chaseSafetyPullSmooth, this.chaseAimUpRadSmooth, 0, 0, 1);
      const camR = outPos.distanceTo(ctx.nearestCenter);
      const surfR = ctx.sampleSurfaceRadius(outPos);
      let midDeficitUnits = 0;
      for (const f of [0.4, 0.72]) {
        this.v2.lerpVectors(ctx.jetPosition, outPos, f);
        const mSurf = ctx.sampleSurfaceRadius(this.v2);
        const mClear = 0.0065 / kmN;
        midDeficitUnits = Math.max(midDeficitUnits, mSurf + mClear - this.v2.distanceTo(ctx.nearestCenter));
      }
      const deficitUnits = Math.max(surfR + minClearUnits - camR, midDeficitUnits);
      const deficitM = Math.max(0, deficitUnits * kmN * 1000);

      if (deficitM > 0.2) {
        const fullArm = baseArmM * this.chaseSafetyPullSmooth;
        const maxLift = fullArm * 0.58;
        desiredLiftM = Math.min(maxLift, deficitM * 1.15);

        if (deficitM > maxLift * 0.75) {
          const camRight = this.v4.set(1, 0, 0).applyQuaternion(outQuat).normalize();
          const probeDistUnits = (Math.min(14, env.spanM * 0.95) / 1000) / kmN;
          const rL = ctx.sampleSurfaceRadius(this.v2.copy(outPos).addScaledVector(camRight, -probeDistUnits));
          const rR = ctx.sampleSurfaceRadius(this.v3.copy(outPos).addScaledVector(camRight, probeDistUnits));
          const diffM = (rR - rL) * kmN * 1000;
          if (Math.abs(diffM) > 2.5) {
            this.flybyTerrainSideSign = diffM < 0 ? 1 : -1;
          }
          desiredSideM = this.flybyTerrainSideSign * Math.min(12, env.spanM * 0.75);
        }

        const remainingM = Math.max(0, deficitM - desiredLiftM * 0.85);
        if (remainingM > 2.5) {
          desiredArmScale = THREE.MathUtils.clamp(1 - remainingM / Math.max(8, fullArm), 0.54, 1.0);
          desiredTerrainFov = THREE.MathUtils.clamp((1 - desiredArmScale) * 32, 0, 18);
        }
      }
    }

    this.chaseTerrainLiftM += (desiredLiftM - this.chaseTerrainLiftM) * expBlend(dt, 0.14);
    this.chaseTerrainSideM += (desiredSideM - this.chaseTerrainSideM) * expBlend(dt, 0.20);
    this.chaseTerrainArmScale += (desiredArmScale - this.chaseTerrainArmScale) * expBlend(dt, 0.12);
    this.chaseTerrainFovBonus += (desiredTerrainFov - this.chaseTerrainFovBonus) * expBlend(dt, 0.14);

    // 4. Evaluate final screen-space envelope projection & smoothly adjust orthogonal safety guards (deadbanded)
    composeLocalChasePose(
      this.chaseSafetyPullSmooth,
      this.chaseAimUpRadSmooth,
      this.chaseTerrainSideM,
      this.chaseTerrainLiftM,
      this.chaseTerrainArmScale,
    );

    const metrics = evaluateChaseEnvelopeProjection({
      envelope: env,
      gearDown: !!ctx.gearDown,
      camLocalPos: this.camLocalPosTmp,
      camLocalInvQuat: this.camLocalInvQuatTmp,
      preWarpFovDeg,
      aspect: safeAspect,
      lensK1: k1,
      lensK2: k2,
      hudExclusions: ctx.hudExclusions,
      out: this.chaseMetrics,
      scratchVec: this.v4,
      scratchPair: this.scratchPair,
    });

    const maxSpanTarget = safeAspect < 1.1 ? 0.64 : 0.57;
    const minSpanTarget = safeAspect < 1.1 ? 0.44 : 0.45;
    const edgeViolation =
      metrics.behindCamera ||
      metrics.minSx < 0.06 ||
      metrics.maxSx > 0.94 ||
      metrics.minSy < 0.11 ||
      metrics.maxSy > 0.935 ||
      metrics.hudOverlap > 0.008;

    let targetPull = this.chaseSafetyPullSmooth;
    if (edgeViolation || metrics.widthFrac > maxSpanTarget) {
      const ratioW = metrics.widthFrac / Math.max(0.25, safeAspect < 1.1 ? 0.56 : 0.51);
      const hudBump = metrics.hudOverlap > 0.008 ? 1 + Math.min(0.22, metrics.hudOverlap * 2.2) : 1;
      const sideOrTopBump = 1 + 2 * Math.max(0, 0.06 - metrics.minSx, metrics.maxSx - 0.94, 0.11 - metrics.minSy);
      const bottomBump = metrics.maxSy > 0.925 ? 1 + (metrics.maxSy - 0.90) * 1.6 : 1;
      targetPull = THREE.MathUtils.clamp(
        this.chaseSafetyPullSmooth * Math.max(ratioW, hudBump, sideOrTopBump, bottomBump, metrics.behindCamera ? 1.35 : 1.0),
        0.85,
        2.2,
      );
    } else if (
      metrics.widthFrac < minSpanTarget &&
      metrics.maxSy < 0.83 &&
      metrics.hudOverlap === 0 &&
      this.chaseSafetyPullSmooth > 1.01
    ) {
      targetPull = THREE.MathUtils.clamp(
        this.chaseSafetyPullSmooth * (metrics.widthFrac / minSpanTarget),
        1.0,
        2.2,
      );
    }

    const pullTau = targetPull > this.chaseSafetyPullSmooth ? 0.075 : 0.85;
    [this.chaseSafetyPullSmooth, this.chaseSafetyPullVel] = stepCriticallyDamped(
      this.chaseSafetyPullSmooth,
      this.chaseSafetyPullVel,
      targetPull,
      pullTau,
      dt,
    );

    // Center Y & bottom clearance regulator (aimUpM controls target height cleanly)
    let aimTargetM = this.chaseAimUpRadSmooth;
    const stepGainM = Math.max(4, baseArmM * this.chaseSafetyPullSmooth * 0.55);
    if (metrics.maxSy > 0.91 || metrics.centerSy > 0.61) {
      const push = Math.max(metrics.maxSy - 0.89, metrics.centerSy - 0.58);
      aimTargetM = THREE.MathUtils.clamp(this.chaseAimUpRadSmooth - push * stepGainM, -5.0, 5.0);
    } else if (metrics.centerSy < 0.53 && metrics.maxSy < 0.82 && metrics.minSy > 0.16) {
      aimTargetM = THREE.MathUtils.clamp(this.chaseAimUpRadSmooth + (0.55 - metrics.centerSy) * stepGainM * 0.8, -5.0, 5.0);
    }
    const aimTau = aimTargetM < this.chaseAimUpRadSmooth ? 0.085 : 0.45;
    [this.chaseAimUpRadSmooth, this.chaseAimUpRadVel] = stepCriticallyDamped(
      this.chaseAimUpRadSmooth,
      this.chaseAimUpRadVel,
      aimTargetM,
      aimTau,
      dt,
    );

    this.modeDispFov = centerFovDeg;
    this.modePreFov = preWarpFovDeg;
    this.state.chaseDistM = baseArmM * this.chaseSafetyPullSmooth * this.chaseTerrainArmScale;

    const chaseShakeAmp = (shakeTotal * 0.72 + (ctx.boosting ? 0.14 : 0)) * 0.002;
    if (chaseShakeAmp > 1e-5) {
      const t = ctx.timeSec * 31;
      this.q2.setFromAxisAngle(this.v3.set(1, 0, 0), Math.sin(t) * Math.sin(t * 0.37) * chaseShakeAmp);
      outQuat.multiply(this.q2);
      this.q2.setFromAxisAngle(this.v3.set(0, 1, 0), Math.sin(t * 1.3 + 1) * Math.sin(t * 0.29) * chaseShakeAmp);
      outQuat.multiply(this.q2).normalize();
    }
  }

  private classifyFlybySituation(ctx: FlightCameraUpdateContext): FlybySituation {
    if (!ctx.hasHorizon || ctx.airDensity < 0.025) return 'space-limb';
    if (ctx.cobraT >= 0 || Math.abs(ctx.aoaDeg) > 24) return 'cobra-high-aoa';
    const jetUp = this.v8.set(0, 1, 0).applyQuaternion(ctx.jetQuaternion);
    const jetFwd = this.v9.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion);
    const slope = Math.abs(jetFwd.dot(ctx.planetUp));
    if (slope > 0.62) return 'vertical-climb';
    const upright = jetUp.dot(ctx.planetUp);
    if (Math.abs(ctx.jetRates.z) > 0.65 || upright < 0.35) return 'roll-stunt';
    const aglM = ctx.nearestCenter
      ? Math.max(0, (ctx.jetPosition.distanceTo(ctx.nearestCenter) - ctx.sampleSurfaceRadius(ctx.jetPosition)) * Math.max(1e-9, ctx.kmPerUnit) * 1000)
      : 1000;
    if ((Math.abs(ctx.gLoad) > 1.75 || Math.abs(ctx.jetRates.y) > 0.22 || upright < 0.85) && aglM < 1800) {
      return 'canyon-turn';
    }
    return 'low-pass';
  }

  private evaluateFlyby(
    dt: number,
    ctx: FlightCameraUpdateContext,
    env: AirframeEnvelope,
    lensStyle: FlightLensStyle,
    outPos: THREE.Vector3,
    outQuat: THREE.Quaternion,
  ): void {
    const upm = Math.max(1e-12, ctx.upm);
    const firstShotFrame = !this.flybyValid;
    // Carry the rig with the aircraft before springing toward the next shot offset.
    if (this.flybyValid) {
      const jetTravel = this.v6.subVectors(ctx.jetPosition, this.flybyPreviousJet);
      this.flybyPosWorld.add(jetTravel);
      this.flybyAimWorld.add(jetTravel);
    }
    this.flybyPreviousJet.copy(ctx.jetPosition);
    const velWorldMps = this.v1.copy(ctx.jetVelocity).divideScalar(upm);
    const spdMps = velWorldMps.length();
    const fwd = spdMps > 8
      ? this.v2.copy(velWorldMps).divideScalar(spdMps)
      : this.v3.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion).normalize();

    const up = this.v4.copy(ctx.planetUp).normalize();
    const right = this.v5.crossVectors(fwd, up);
    if (right.lengthSq() < 1e-6) {
      right.set(1, 0, 0).applyQuaternion(ctx.jetQuaternion);
      right.addScaledVector(up, -right.dot(up));
    }
    right.normalize();

    // 1. Situation classification with hysteresis dwell (1.6s, immediate interrupt for Cobra/space)
    const candidateSit = this.classifyFlybySituation(ctx);
    this.flybySitDwellSec += dt;
    const urgent = candidateSit === 'cobra-high-aoa' || candidateSit === 'space-limb';
    if (candidateSit !== this.flybyActiveSit && (urgent || this.flybySitDwellSec > 1.6)) {
      this.flybyActiveSit = candidateSit;
      this.flybySitDwellSec = 0;
    }

    // 2. Seeded CarX choreography beat timeline (~21.5s cycle without harsh cuts)
    this.flybyBeatTimerSec += dt;
    if (!this.flybyValid || this.flybyBeatTimerSec > 21.5) {
      this.flybyBeatTimerSec = 0;
      this.flybyShotIndex += 1;
      const rng = mulberry32(this.flybySeed + this.flybyShotIndex * 97);
      this.flybySideSign = rng() > 0.45 ? 1 : -1;

      if (!this.flybyValid && this.flybySpawnNearCurrent) {
        // Spawn initial drone position smoothly near active camera to keep mode transition continuous!
        this.flybyPosWorld.copy(ctx.jetPosition).add(this.flybySpawnOffset);
        const rel = this.v6.subVectors(this.flybyPosWorld, ctx.jetPosition);
        this.flybySideSign = rel.dot(right) >= 0 ? 1 : -1;
        this.flybyRelativeVelocity.set(0, 0, 0);
        this.flybySpawnNearCurrent = false;
        this.flybyValid = true;
      } else if (!this.flybyValid) {
        const initDistUnits = Math.max(env.spanM * 2.2, 42) * upm;
        this.flybyPosWorld.copy(ctx.jetPosition)
          .addScaledVector(fwd, initDistUnits * 1.15)
          .addScaledVector(right, this.flybySideSign * initDistUnits * 0.72)
          .addScaledVector(up, initDistUnits * 0.28);
        this.flybyRelativeVelocity.set(0, 0, 0);
        this.flybyValid = true;
      }
    }

    const t = this.flybyBeatTimerSec;
    const side = this.flybySideSign;
    const spanScale = Math.max(1.0, env.spanM / 12.0);
    const minMissForSlewM = Math.max(env.lengthM * 1.4, Math.min(72, spdMps / 2.8));

    // Desired beat offset `(aheadM, sideM, upM)` + drone travel speed fraction `velRatio` + FOV
    let aheadM = 0;
    let sideM = 28 * spanScale * side;
    let upM = 8;
    let velRatio = 0.85;
    let aimLeadSec = 0.08;
    let desiredCenterFov = 54;
    let dutchRad = 0;

    if (this.flybyActiveSit === 'cobra-high-aoa') {
      // Wide beam-quarter + slight upward oblique orbit outside pitch plane
      this.flybyBeatNameNow = 'cobra-showcase';
      const phase = (t % 7) / 7;
      aheadM = THREE.MathUtils.lerp(24, -14, phase) * spanScale;
      sideM = 34 * spanScale * side;
      upM = THREE.MathUtils.lerp(14, 22, Math.sin(Math.PI * phase));
      velRatio = 0.92;
      aimLeadSec = 0.02;
      desiredCenterFov = 58;
      dutchRad = -0.10 * side;
    } else if (this.flybyActiveSit === 'roll-stunt') {
      // Climbs outside maneuver plane so rolling wings & horizon twist read unmistakably
      this.flybyBeatNameNow = 'roll-outside-plane';
      const sweep = Math.sin(t * 0.75);
      aheadM = THREE.MathUtils.lerp(-22, 18, 0.5 + 0.5 * sweep) * spanScale;
      sideM = 30 * spanScale * side;
      upM = 20 + 6 * Math.cos(t * 0.6);
      velRatio = 0.94;
      aimLeadSec = 0.06;
      desiredCenterFov = 56;
      dutchRad = 0.14 * side * sweep;
    } else if (this.flybyActiveSit === 'vertical-climb') {
      this.flybyBeatNameNow = 'vertical-climb-arc';
      aheadM = -16 * spanScale;
      sideM = 32 * spanScale * side;
      upM = 6;
      velRatio = 0.96;
      aimLeadSec = 0.10;
      desiredCenterFov = 56;
    } else if (this.flybyActiveSit === 'space-limb') {
      // Orbit showcase: wide curved limb frame behind/beside sunlit fighter
      this.flybyBeatNameNow = 'space-limb-pan';
      const theta = t * 0.25;
      aheadM = Math.sin(theta) * 32 * spanScale;
      sideM = Math.cos(theta) * 38 * spanScale * side;
      upM = 16;
      velRatio = 0.985;
      aimLeadSec = 0.03;
      desiredCenterFov = 52;
    } else if (this.flybyActiveSit === 'canyon-turn') {
      // Sweeping outer apex CarX bend: reveals turn silhouette + rushing ridges underneath
      this.flybyBeatNameNow = 'canyon-apex-sweep';
      const turnDir = ctx.jetRates.z >= 0 ? -1 : 1;
      aheadM = THREE.MathUtils.lerp(-26, 22, (t % 8) / 8) * spanScale;
      sideM = 32 * spanScale * turnDir;
      upM = 14 + 5 * Math.sin(t * 0.7);
      velRatio = 0.94;
      aimLeadSec = 0.11;
      desiredCenterFov = 55;
      dutchRad = 0.12 * turnDir;
    } else {
      // 4-Beat CarX Choreography Cycle (~21.5 s continuous drone film!)
      if (t < 3.2) {
        // Beat 0 (0-3.2s): Strong front-quarter cross -> jet sweeps across lens exposing dorsal paint & wing planform
        this.flybyBeatNameNow = 'front-quarter-cross';
        const u = THREE.MathUtils.smoothstep(t, 0, 3.2);
        const startAhead = Math.max(48, Math.min(95, spdMps * 0.36));
        aheadM = THREE.MathUtils.lerp(startAhead, -18 * spanScale, u);
        sideM = THREE.MathUtils.lerp(24 * spanScale * side, 20 * spanScale * side, u);
        upM = THREE.MathUtils.lerp(13, 18, Math.sin(Math.PI * u));
        velRatio = THREE.MathUtils.lerp(0.45, 0.88, u);
        aimLeadSec = 0.08;
        desiredCenterFov = 54;
        dutchRad = -0.10 * side * (1 - u);
      } else if (t < 7.5) {
        // Beat 1 (3.2-7.5s): Trailing low depth-layer chase (ridges/clouds race by beneath wing)
        this.flybyBeatNameNow = 'depth-layer-trail';
        const u = (t - 3.2) / 4.3;
        aheadM = THREE.MathUtils.lerp(-22, -32, u) * spanScale;
        sideM = THREE.MathUtils.lerp(22, 16, u) * spanScale * side;
        upM = THREE.MathUtils.lerp(16, 7.5, THREE.MathUtils.smoothstep(u, 0, 0.7));
        velRatio = 0.96;
        aimLeadSec = 0.12;
        desiredCenterFov = 56;
        dutchRad = 0.08 * side;
      } else if (t < 13.8) {
        // Beat 2 (7.5-13.8s): Real overtake! Pulls wing-to-wing briefly showing canopy/livery, then moves ahead into front-quarter
        this.flybyBeatNameNow = 'overtake-front-quarter';
        const u = THREE.MathUtils.smoothstep(t, 7.5, 13.8);
        aheadM = THREE.MathUtils.lerp(-28, 34, u) * spanScale;
        sideM = THREE.MathUtils.lerp(18, 22, Math.sin(Math.PI * u * 0.6)) * spanScale * side;
        upM = THREE.MathUtils.lerp(7.5, 11.5, u);
        velRatio = 1.03; // Drone briefly outpaces to reveal canopy & nose cleanly!
        aimLeadSec = THREE.MathUtils.lerp(0.10, -0.02, u);
        desiredCenterFov = THREE.MathUtils.lerp(56, 51, u);
        dutchRad = -0.09 * side * u;
      } else {
        // Beat 3 (13.8-21.5s): Overhead crest reveal, drops beside, then lets jet streak away wide
        this.flybyBeatNameNow = 'overhead-wide-exit';
        const u = (t - 13.8) / 7.7;
        const arcU = THREE.MathUtils.smoothstep(u, 0, 0.55);
        const exitU = THREE.MathUtils.smoothstep(u, 0.45, 1.0);
        aheadM = THREE.MathUtils.lerp(28, -58, exitU) * spanScale;
        sideM = THREE.MathUtils.lerp(22, 34, u) * spanScale * side;
        upM = THREE.MathUtils.lerp(12, 38, Math.sin(Math.PI * arcU * 0.85)) - exitU * 14;
        velRatio = THREE.MathUtils.lerp(0.95, 0.62, exitU);
        aimLeadSec = THREE.MathUtils.lerp(0.02, 0.15, exitU);
        desiredCenterFov = THREE.MathUtils.lerp(51, 58, exitU);
        dutchRad = 0.07 * side * (1 - exitU);
      }
    }

    // Clamp lateral miss distance when slow drone pan risk rises: v_rel / miss <= 1.35 rad/s
    const vRelMps = Math.abs(1 - velRatio) * spdMps;
    const minSafeMiss = Math.max(minMissForSlewM * 0.72, Math.min(68, vRelMps / 1.35));
    if (Math.hypot(sideM, upM) < minSafeMiss && aheadM < 12 && aheadM > -12) {
      sideM = (Math.sign(sideM) || side) * Math.sqrt(Math.max(100, minSafeMiss * minSafeMiss - upM * upM));
    }

    // Compute desired world waypoint around live jet
    this.flybyDesiredWorld.copy(ctx.jetPosition)
      .addScaledVector(fwd, aheadM * upm)
      .addScaledVector(right, sideM * upm)
      .addScaledVector(up, upM * upm);

    // Multi-point terrain & camera-to-jet LOS obstacle recovery BEFORE moving drone
    if (ctx.nearestCenter) {
      const kmN = Math.max(1e-9, ctx.kmPerUnit);
      const minCamClearUnits = (Math.max(12, env.heightM * 1.6) / 1000) / kmN;
      const surfD = ctx.sampleSurfaceRadius(this.flybyDesiredWorld);
      const curD = this.flybyDesiredWorld.distanceTo(ctx.nearestCenter);
      if (curD < surfD + minCamClearUnits) {
        this.flybyDesiredWorld.addScaledVector(up, surfD + minCamClearUnits - curD);
      }
      // Line-of-sight 3-point terrain check from camera to jet
      const losClearUnits = (5.0 / 1000) / kmN;
      let maxLosDeficit = 0;
      for (const f of [0.25, 0.5, 0.75]) {
        this.v6.lerpVectors(this.flybyDesiredWorld, ctx.jetPosition, f);
        const midSurf = ctx.sampleSurfaceRadius(this.v6);
        maxLosDeficit = Math.max(maxLosDeficit, midSurf + losClearUnits - this.v6.distanceTo(ctx.nearestCenter));
      }
      if (maxLosDeficit > 0) {
        this.flybyDesiredWorld.addScaledVector(up, maxLosDeficit * 1.45);
      }
    }

    // Decoupled spring-damper drone motion with feed-forward velocity
    const driftMps = THREE.MathUtils.clamp((velRatio - 1) * spdMps, -18, 18);
    const ffVel = this.v6.copy(fwd).multiplyScalar(driftMps * upm);
    const posErr = this.v7.subVectors(this.flybyDesiredWorld, this.flybyPosWorld);
    const omegaPos = 3.2;
    const accel = posErr.multiplyScalar(omegaPos * omegaPos).addScaledVector(this.v8.subVectors(ffVel, this.flybyRelativeVelocity), 2 * omegaPos * 0.92);
    this.flybyRelativeVelocity.addScaledVector(accel, dt);
    this.flybyPosWorld.addScaledVector(this.flybyRelativeVelocity, dt);

    // Ensure final flybyPosWorld never dives inside wingspan hull radius of the jet itself
    const relJet = this.v7.subVectors(this.flybyPosWorld, ctx.jetPosition);
    const curJetDistM = relJet.length() / upm;
    const minHullClearM = Math.max(13, env.spanM * 0.95);
    if (curJetDistM > 1e-4 && curJetDistM < minHullClearM) {
      this.flybyPosWorld.copy(ctx.jetPosition).addScaledVector(relJet.divideScalar(curJetDistM * upm), minHullClearM * upm);
    }

    this.flybyDistM = this.flybyPosWorld.distanceTo(ctx.jetPosition) / upm;
    outPos.copy(this.flybyPosWorld);

    // Decoupled predictive aim point (gives leading space in frame + crisp tracking)
    const leadLimitM = Math.min(env.lengthM * 0.45, this.flybyDistM * 0.16);
    const leadM = THREE.MathUtils.clamp(spdMps * aimLeadSec, -leadLimitM, leadLimitM);
    const desiredAim = this.v6.copy(ctx.jetPosition).addScaledVector(fwd, leadM * upm);
    if (!this.flybyTrackInit) {
      this.flybyAimWorld.copy(desiredAim);
    } else {
      this.flybyAimWorld.lerp(desiredAim, expBlend(dt, 0.14));
    }

    const lookFwd = this.v7.subVectors(this.flybyAimWorld, outPos);
    if (lookFwd.lengthSq() > (0.001 * upm) ** 2) lookFwd.normalize();
    else lookFwd.copy(fwd);

    // Horizon-consistent planet up + tasteful <= 14° Dutch roll cant
    const orthoUp = this.v8.copy(up).addScaledVector(lookFwd, -up.dot(lookFwd));
    if (orthoUp.lengthSq() > 1e-6) orthoUp.normalize();
    else orthoUp.set(0, 1, 0).applyQuaternion(ctx.jetQuaternion);

    if (Math.abs(dutchRad) > 1e-4) {
      this.q2.setFromAxisAngle(lookFwd, THREE.MathUtils.clamp(dutchRad, -0.24, 0.24));
      orthoUp.applyQuaternion(this.q2).normalize();
    }

    this.m1.lookAt(this.v9.set(0, 0, 0), lookFwd, orthoUp);
    this.q1.setFromRotationMatrix(this.m1);

    if (!this.flybyTrackInit) {
      this.flybyTrackQuat.copy(this.q1);
      this.flybyTrackInit = true;
    } else {
      const ang = this.flybyTrackQuat.angleTo(this.q1);
      const maxSlew = THREE.MathUtils.degToRad(150) * dt;
      const frac = ang > 1e-5 ? Math.min(1, maxSlew / ang) : 1;
      this.flybyTrackQuat.slerp(this.q1, Math.min(frac, expBlend(dt, 0.06))).normalize();
    }

    outQuat.copy(this.flybyTrackQuat);
    this.evalWeightsForView('flyby', this.lensWeights);
    computeRectangularLensParams(this.lensWeights, this.goproLensMode, lensStyle, this.flybyDistM, this.curLensParams);

    this.flybyCenterFov = firstShotFrame ? desiredCenterFov :
      THREE.MathUtils.lerp(this.flybyCenterFov, desiredCenterFov, expBlend(dt, 0.22));
    this.modeDispFov = computeResponsiveFovDeg(this.flybyCenterFov, 1, ctx.aspect, 76);
    this.modePreFov = solvePreWarpFovDeg(this.modeDispFov, this.curLensParams.k1, this.curLensParams.k2, 104);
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
      this.v1.subVectors(this.state.worldPosition, ctx.nearestCenter).normalize();
      this.state.worldPosition.addScaledVector(this.v1, minAllowedDist - camDist);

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

function smoothStepSimple(x: number, edge0: number, edge1: number): number {
  const t = THREE.MathUtils.clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}
