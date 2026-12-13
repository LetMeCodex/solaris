import * as THREE from 'three';
import type { JetAirframeId } from './JetTelemetry';
import {
  computeRectangularLensParams,
  solvePreWarpFovDeg,
  warpSceneNdcToOutputNdc,
  type FlightLensStyle,
  type GoProLensMode,
  type LensModeWeights,
  type RectangularLensParams,
} from './LensOptics';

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

/** Input context for one chase camera framing solve step. */
export interface ChaseSolveContext {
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
  boosting: boolean;
  afterburnerStage: number;
  airbrakeActive: boolean;
  cobraT: number;
  fbwMode: 'norm' | 'high-g' | 'psm';
  shakeTotal?: number;
  jetPosition: THREE.Vector3;
  jetQuaternion: THREE.Quaternion;
  jetVelocity: THREE.Vector3;
  jetRates: THREE.Vector3;
  jetLengthM: number;
  nearestCenter: THREE.Vector3 | null;
  planetUp: THREE.Vector3;
  sampleSurfaceRadius: (worldPoint: THREE.Vector3) => number;
  lookTarget: THREE.Vector2;
  lookDragging: boolean;
  /** Whether orbit look offset applies (true when actively in chase view). */
  orbitActive?: boolean;
  chaseZoomScale?: number;
  airframeEnvelope?: AirframeEnvelope;
  gearDown?: boolean;
  flightLensStyle: FlightLensStyle;
  goproLensMode?: GoProLensMode;
  hudExclusions?: readonly HudSafeRect[];
  /** Optional external smoothed FOV boost multiplier (if omitted, computed internally). */
  fovBoostNow?: number;
  /** Optional external smoothed accel FOV delta in degrees (if omitted, computed internally). */
  accelFovSmooth?: number;
}

/** Output returned by `solveChaseCameraFrame` (reused on `ChaseFramingState`, zero allocations). */
export interface ChaseSolveResult {
  displayedFovDeg: number;
  preWarpFovDeg: number;
  chaseDistM: number;
  metrics: ChaseFramingMetrics;
  terrainSafe: boolean;
  lensK1: number;
  lensK2: number;
  fovKickDeg: number;
}

interface TerrainTargetScratch {
  liftM: number;
  sideM: number;
  armScale: number;
  fovBonus: number;
  hardFloorLiftM: number;
}

/** Persistent per-controller state & pre-allocated scratch buffers for zero-GC chase framing. */
export interface ChaseFramingState {
  initialized: boolean;
  lastAirframeId: JetAirframeId | null;

  // Filtered chase attitude frame
  chaseQuat: THREE.Quaternion;
  chaseTargetQuat: THREE.Quaternion;
  chaseVelQuat: THREE.Quaternion;
  chaseVelDir: THREE.Vector3;
  hasChaseQuat: boolean;

  // Orthogonal framing regulators (critically damped)
  safetyPull: number;
  safetyPullVel: number;
  aimUpOffsetM: number;
  aimUpOffsetVel: number;

  // Directional turn & pitch lead (critically damped)
  leadX: number;
  leadXVel: number;
  leadY: number;
  leadYVel: number;

  // Terrain-first low-flight clearance state
  terrainLiftM: number;
  terrainLiftVel: number;
  terrainSideM: number;
  terrainSideVel: number;
  terrainArmScale: number;
  terrainArmScaleVel: number;
  terrainFovBonus: number;
  terrainFovBonusVel: number;
  terrainSideSign: number;

  // Dynamic FOV cue filters (decoupled from base arm calculation)
  fovBoostNow: number;
  accelFovSmooth: number;
  brakeFovSmooth: number;
  maneuverFovSmooth: number;
  prevSpeedMps: number;
  hasPrevSpeed: boolean;

  // Scratch math buffers (reused every frame for strictly 0 heap allocations)
  readonly v1: THREE.Vector3;
  readonly v2: THREE.Vector3;
  readonly v3: THREE.Vector3;
  readonly v4: THREE.Vector3;
  readonly v5: THREE.Vector3;
  readonly v6: THREE.Vector3;
  readonly v7: THREE.Vector3;
  readonly q1: THREE.Quaternion;
  readonly q2: THREE.Quaternion;
  readonly q3: THREE.Quaternion;
  readonly q4: THREE.Quaternion;
  readonly qPred: THREE.Quaternion;
  readonly m1: THREE.Matrix4;
  readonly e1: THREE.Euler;
  readonly hullCenter: THREE.Vector3;
  readonly camLocalPos: THREE.Vector3;
  readonly camLocalQuat: THREE.Quaternion;
  readonly camLocalInvQuat: THREE.Quaternion;
  readonly scratchPair: [number, number];
  readonly springPair: [number, number];
  readonly fovPair: [number, number];
  readonly hudDirOut: [number, number]; // [lowerHudOverlap, upperHudOverlap]
  readonly ctrlHudDir: [number, number];
  readonly terrainTargets: TerrainTargetScratch;
  readonly lensWeights: LensModeWeights;
  readonly lensParams: RectangularLensParams;
  readonly metrics: ChaseFramingMetrics;
  readonly predMetrics: ChaseFramingMetrics;
  readonly result: ChaseSolveResult;
}

// Module-level zero-allocation scratch for standalone `evaluateChaseEnvelopeProjection` calls
const _standaloneVec = new THREE.Vector3();
const _standaloneVec2 = new THREE.Vector3();
const _standaloneQuat = new THREE.Quaternion();
const _standaloneEuler = new THREE.Euler(0, 0, 0, 'YXZ');
const _standalonePair: [number, number] = [0, 0];
const _standaloneHudDir: [number, number] = [0, 0];

const LOS_PROBE_FRACS: readonly number[] = [0.35, 0.65, 0.88];
const PREDICT_LOOKAHEAD_SEC = 0.16;
const PREDICT_MAX_ANGLE_RAD = 0.45;
const HUD_BREATHING_PAD = 0.016;
const LATERAL_HYSTERESIS_M = 3.5;

function localExpBlend(dt: number, tauSec: number): number {
  if (dt <= 0) return 0;
  return 1 - Math.exp(-dt / Math.max(1e-4, tauSec));
}

/** Zero-allocation Game Programming Gems 4 critically-damped spring step. */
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

function localComputeFovBoostFactor(
  airDensity: number,
  mach: number,
  speedMps: number,
  boosting: boolean,
  afterburnerStage: number,
): number {
  const airWeight = THREE.MathUtils.smoothstep(airDensity, 0.004, 0.12);
  const aeroMach = Math.max(0, mach);
  const machFactor = airWeight * THREE.MathUtils.clamp((aeroMach - 0.72) * 0.11, 0, 0.14);
  const abFactor = (boosting ? 0.085 : 0) + Math.max(0, afterburnerStage) * 0.015;
  const vacuumWeight = 1 - airWeight;
  const speedLog = speedMps > 400 ? Math.min(0.055, Math.log10(speedMps / 400) * 0.022) : 0;
  return 1 + machFactor + abFactor * (0.6 + 0.4 * airWeight) + vacuumWeight * (speedLog + (boosting ? 0.045 : 0));
}

function localComputeResponsiveFovDeg(baseDeg: number, aspect: number, maxDeg: number): number {
  const safeAspect = Math.max(0.35, Number.isFinite(aspect) ? aspect : 16 / 9);
  const clampedBase = THREE.MathUtils.clamp(baseDeg, 12, maxDeg);
  const baseTan = Math.tan(THREE.MathUtils.degToRad(clampedBase) * 0.5);
  const portraitScale = safeAspect < 1.15 ? 1 + Math.min(0.36, (1.15 - safeAspect) * 0.45) : 1;
  const ultraScale = safeAspect > 2.25 ? 1 - Math.min(0.10, (safeAspect - 2.25) * 0.055) : 1;
  const effTan = baseTan * portraitScale * ultraScale;
  return THREE.MathUtils.clamp(2 * THREE.MathUtils.radToDeg(Math.atan(effTan)), 14, maxDeg);
}

/** Aspect-calibrated target silhouette width fraction for unobstructed level chase flight. */
function targetWidthFracForAspect(aspect: number): number {
  if (aspect < 1.15) {
    // Narrow / portrait viewports: allow slightly wider normalized span while preserving wingtip breathing room
    const t = THREE.MathUtils.clamp((aspect - 0.56) / (1.15 - 0.56), 0, 1);
    return THREE.MathUtils.lerp(0.60, 0.52, t);
  }
  if (aspect > 2.05) {
    // Ultrawide 21:9+: gently ease target width so vertical silhouette stays balanced
    const t = THREE.MathUtils.clamp((aspect - 2.05) / 0.55, 0, 1);
    return THREE.MathUtils.lerp(0.515, 0.47, t);
  }
  return 0.515;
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
  /** Optional measured solid extremal hull vertices (ventral fins, underwing pylons, stabilator tips). */
  extraHullPoints?: ReadonlyArray<readonly [number, number, number]>;
}): AirframeEnvelope {
  const len = Math.max(6, opts.lengthM);
  const wL = opts.wingtips[0];
  const wR = opts.wingtips[1];
  let minX = Math.min(opts.boxMin[0], wL[0], wR[0]);
  let maxX = Math.max(opts.boxMax[0], wL[0], wR[0]);
  let minY = opts.boxMin[1];
  let maxY = opts.boxMax[1];
  let minZ = opts.boxMin[2];
  let maxZ = Math.max(opts.boxMax[2], opts.tailLight[2]);

  for (const f of opts.finTips) {
    maxY = Math.max(maxY, f[1]);
    maxZ = Math.max(maxZ, f[2]);
  }
  for (const n of opts.nozzles) {
    minY = Math.min(minY, n[1] - 0.38);
    maxZ = Math.max(maxZ, n[2] + 0.35);
  }
  if (opts.extraHullPoints) {
    for (const ep of opts.extraHullPoints) {
      minX = Math.min(minX, ep[0]);
      maxX = Math.max(maxX, ep[0]);
      minY = Math.min(minY, ep[1]);
      maxY = Math.max(maxY, ep[1]);
      minZ = Math.min(minZ, ep[2]);
      maxZ = Math.max(maxZ, ep[2]);
    }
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

  // Core solid key points: nose, wingtips (incl. rails), stabilator tips, vertical fin tips,
  // lowest nozzle lips, aft stinger, canopy crown, belly, mid-wing/underwing outboard checks.
  const samplePointsLocal: Array<readonly [number, number, number]> = [
    [0, THREE.MathUtils.clamp(cy, -0.25, 0.25), minZ],
    [minX, wL[1], wL[2]],
    [maxX, wR[1], wR[2]],
    [-stabX, noz0[1] * 0.4, stabZ],
    [stabX, noz1[1] * 0.4, stabZ],
    [fin0[0], fin0[1], fin0[2]],
    [fin1[0], fin1[1], fin1[2]],
    [noz0[0], Math.min(minY, noz0[1] - 0.42), Math.max(noz0[2] + 0.28, maxZ * 0.92)],
    [noz1[0], Math.min(minY, noz1[1] - 0.42), Math.max(noz1[2] + 0.28, maxZ * 0.92)],
    [opts.tailLight[0], Math.min(opts.tailLight[1], cy), maxZ],
    [0, Math.max(maxY * 0.48, 1.35), minZ * 0.34],
    [0, minY, cz * 0.25],
    [minX * 0.56, Math.min(wL[1] - 0.22, minY * 0.45), 0.5 * (wL[2] + stabZ)],
    [maxX * 0.56, Math.min(wR[1] - 0.22, minY * 0.45), 0.5 * (wR[2] + stabZ)],
    [minX * 0.78, wL[1] - 0.14, wL[2]],
    [maxX * 0.78, wR[1] - 0.14, wR[2]],
  ];

  if (opts.extraHullPoints && opts.extraHullPoints.length > 0) {
    for (let i = 0; i < opts.extraHullPoints.length; i++) {
      const ep = opts.extraHullPoints[i];
      let covered = false;
      for (let j = 0; j < samplePointsLocal.length; j++) {
        const sp = samplePointsLocal[j];
        const dx = ep[0] - sp[0];
        const dy = ep[1] - sp[1];
        const dz = ep[2] - sp[2];
        if (dx * dx + dy * dy + dz * dz < 0.05) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        samplePointsLocal.push([ep[0], ep[1], ep[2]]);
      }
    }
  }

  const gearPointsLocal = opts.wheelAnchors
    ? opts.wheelAnchors.map((w) => [w[0], w[1], w[2]] as const)
    : [];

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
  boxMin: [-7.5, -1.78, -12.6],
  boxMax: [7.5, 3.85, 9.5],
  wingtips: [[-7.45, -0.11, 2.32], [7.45, -0.11, 2.32]],
  finTips: [[-2.15, 3.8, 6.2], [2.15, 3.8, 6.2]],
  nozzles: [[-1.2, -0.51, 6.84], [1.2, -0.51, 6.84]],
  tailLight: [0, 0.3, 8.75],
  wheelAnchors: [
    [0, -2.22, -7.2],
    [-2.16, -2.22, 1.15],
    [2.16, -2.22, 1.15],
    [-2.28, -1.75, 1.15],
    [2.28, -1.75, 1.15],
  ],
  extraHullPoints: [
    [-4.35, -1.18, 1.95], // port underwing Kh-59M / pylon belly
    [4.35, -1.18, 1.95],  // starboard underwing Kh-59M / pylon belly
    [-1.45, -1.65, 5.95], // port ventral fin bottom
    [1.45, -1.65, 5.95],  // starboard ventral fin bottom
  ],
});

const FALLBACK_GRIPEN_ENVELOPE = buildAirframeEnvelope({
  airframeId: 'gripen',
  lengthM: 14.1,
  boxMin: [-4.15, -1.25, -8.2],
  boxMax: [4.15, 2.52, 5.7],
  wingtips: [[-4.05, -0.19, 2.61], [4.05, -0.19, 2.61]],
  finTips: [[-0.05, 2.47, 4.57], [0.05, 2.47, 4.57]],
  nozzles: [[0, 0, 5.46]],
  tailLight: [0, 2.05, 4.94],
  wheelAnchors: [
    [0, -1.62, -4.38],
    [-1.22, -1.62, 0.88],
    [1.22, -1.62, 0.88],
  ],
  extraHullPoints: [
    [-2.25, 0.22, -1.85], // port canard tip
    [2.25, 0.22, -1.85],  // starboard canard tip
  ],
});

const FALLBACK_B2_ENVELOPE = buildAirframeEnvelope({
  airframeId: 'b2',
  lengthM: 21.04,
  boxMin: [-26.21, -1.17, -10.52],
  boxMax: [26.21, 2.75, 10.52],
  wingtips: [[-26.21, 0.0, 7.74], [26.21, 0.0, 7.74]],
  finTips: [[-22.75, 0.4, 10.42], [22.75, 0.4, 10.42]],
  nozzles: [[-3.85, 0.62, 5.65], [3.85, 0.62, 5.65]],
  tailLight: [0, 0.35, 10.52],
  wheelAnchors: [
    [0, -3.04, -6.23],
    [-4.27, -3.04, 0.55],
    [4.27, -3.04, 0.55],
  ],
  extraHullPoints: [
    [-26.21, 0.0, 7.74],
    [26.21, 0.0, 7.74],
    [-22.75, 0.0, 10.42],
    [22.75, 0.0, 10.42],
    [-7.35, 0.0, 9.6],
    [7.35, 0.0, 9.6],
    [0, 2.75, -4.0],
  ],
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
  wheelAnchors: [
    [0, -1.62, -4.4],
    [-1.55, -1.62, 1.35],
    [1.55, -1.62, 1.35],
  ],
});

/** Deterministic fallback envelope when a GLB airframe is still streaming or running headless unit tests. */
export function defaultAirframeEnvelope(airframeId: JetAirframeId = 'kestrel', lengthFallback = 14): AirframeEnvelope {
  if (airframeId === 'su30') return FALLBACK_SU30_ENVELOPE;
  if (airframeId === 'gripen') return FALLBACK_GRIPEN_ENVELOPE;
  if (airframeId === 'b2') return FALLBACK_B2_ENVELOPE;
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
    wheelAnchors: [
      [0, -1.62 * s, -4.4 * s],
      [-1.55 * s, -1.62 * s, 1.35 * s],
      [1.55 * s, -1.62 * s, 1.35 * s],
    ],
  });
}

/**
 * Internal zero-allocation envelope projection core.
 * Projects solid hull points (and deployed gear when `gearDown === true`) through the camera pose and
 * rectangular wide-angle warp into `[0..1]` screen coordinates, checking each individual `HudSafeRect`
 * locally (keeping the center-bottom corridor usable while protecting corners).
 */
function projectEnvelopeCore(
  envelope: AirframeEnvelope,
  gearDown: boolean,
  camLocalPos: THREE.Vector3,
  camLocalInvQuat: THREE.Quaternion,
  preWarpFovDeg: number,
  aspect: number,
  lensK1: number,
  lensK2: number,
  hudExclusions: readonly HudSafeRect[] | undefined,
  hudMarginFrac: number,
  predQuat: THREE.Quaternion | null,
  out: ChaseFramingMetrics,
  outHudDir: [number, number],
  scratchVec: THREE.Vector3,
  scratchVec2: THREE.Vector3,
  scratchPair: [number, number],
): ChaseFramingMetrics {
  const safeAspect = Math.max(0.25, aspect);
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(THREE.MathUtils.clamp(preWarpFovDeg, 10, 160) * 0.5));
  const invTanHalf = 1 / Math.max(1e-5, tanHalf);
  const invTanHalfAspect = invTanHalf / safeAspect;

  const cx = envelope.centerLocal[0];
  const cy = envelope.centerLocal[1];
  const cz = envelope.centerLocal[2];
  const pad = Math.max(0, hudMarginFrac);
  const hasHud = !!(hudExclusions && hudExclusions.length > 0);
  const hudCount = hasHud ? hudExclusions!.length : 0;

  let minSx = 2;
  let maxSx = -1;
  let minSy = 2;
  let maxSy = -1;
  let hudOverlap = 0;
  let lowerHudOverlap = 0;
  let upperHudOverlap = 0;
  let behindCamera = false;

  const passCount = gearDown && envelope.gearPointsLocal.length > 0 ? 2 : 1;
  for (let pass = 0; pass < passCount; pass++) {
    const pts = pass === 0 ? envelope.samplePointsLocal : envelope.gearPointsLocal;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (predQuat) {
        scratchVec2.set(p[0] - cx, p[1] - cy, p[2] - cz).applyQuaternion(predQuat);
        scratchVec.set(
          scratchVec2.x + cx - camLocalPos.x,
          scratchVec2.y + cy - camLocalPos.y,
          scratchVec2.z + cz - camLocalPos.z,
        );
      } else {
        scratchVec.set(p[0] - camLocalPos.x, p[1] - camLocalPos.y, p[2] - camLocalPos.z);
      }
      scratchVec.applyQuaternion(camLocalInvQuat);

      const zDepth = -scratchVec.z;
      if (zDepth <= 0.4) {
        behindCamera = true;
      }
      const safeZ = Math.max(0.4, zDepth);
      const sceneX = (scratchVec.x / safeZ) * invTanHalfAspect;
      const sceneY = (scratchVec.y / safeZ) * invTanHalf;
      warpSceneNdcToOutputNdc(sceneX, sceneY, safeAspect, lensK1, lensK2, scratchPair);
      const sx = 0.5 + 0.5 * scratchPair[0];
      const sy = 0.5 - 0.5 * scratchPair[1];

      if (sx < minSx) minSx = sx;
      if (sx > maxSx) maxSx = sx;
      if (sy < minSy) minSy = sy;
      if (sy > maxSy) maxSy = sy;

      if (hasHud) {
        for (let h = 0; h < hudCount; h++) {
          const box = hudExclusions![h];
          if (box.x1 <= box.x0 + 1e-4 || box.y1 <= box.y0 + 1e-4) continue;
          const bx0 = box.x0 - pad;
          const bx1 = box.x1 + pad;
          const by0 = box.y0 - pad;
          const by1 = box.y1 + pad;
          if (sx > bx0 && sx < bx1 && sy > by0 && sy < by1) {
            const dx = Math.min(sx - bx0, bx1 - sx);
            const dy = Math.min(sy - by0, by1 - sy);
            const depth = Math.min(dx, dy);
            if (depth > hudOverlap) hudOverlap = depth;
            const boxMidY = 0.5 * (box.y0 + box.y1);
            if (boxMidY >= 0.5) {
              if (depth > lowerHudOverlap) lowerHudOverlap = depth;
            } else if (depth > upperHudOverlap) {
              upperHudOverlap = depth;
            }
          }
        }
      }
    }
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
  outHudDir[0] = lowerHudOverlap;
  outHudDir[1] = upperHudOverlap;
  return out;
}

/**
 * Zero-allocation evaluator projecting the solid airframe envelope through `camLocalInvQuat` & lens warp
 * into displayed output screen space `sx in [0..1] (L..R), sy in [0..1] (T..B)`.
 * Supports optional predictive angular-rate lookahead (`jetRates`, `predictLookaheadSec`).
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
  jetRates?: THREE.Vector3;
  predictLookaheadSec?: number;
  hudMarginFrac?: number;
  scratchVec2?: THREE.Vector3;
  scratchQuat?: THREE.Quaternion;
}): ChaseFramingMetrics {
  const sv = params.scratchVec ?? _standaloneVec;
  const sv2 = params.scratchVec2 ?? _standaloneVec2;
  const sp = params.scratchPair ?? _standalonePair;
  const margin = params.hudMarginFrac ?? HUD_BREATHING_PAD;

  let predQ: THREE.Quaternion | null = null;
  if (params.jetRates) {
    const dtLook = params.predictLookaheadSec ?? PREDICT_LOOKAHEAD_SEC;
    if (dtLook > 1e-4) {
      const rx = THREE.MathUtils.clamp(params.jetRates.x * dtLook, -PREDICT_MAX_ANGLE_RAD, PREDICT_MAX_ANGLE_RAD);
      const ry = THREE.MathUtils.clamp(params.jetRates.y * dtLook, -PREDICT_MAX_ANGLE_RAD, PREDICT_MAX_ANGLE_RAD);
      const rz = THREE.MathUtils.clamp(params.jetRates.z * dtLook, -PREDICT_MAX_ANGLE_RAD, PREDICT_MAX_ANGLE_RAD);
      if (Math.abs(rx) + Math.abs(ry) + Math.abs(rz) > 1e-4) {
        predQ = params.scratchQuat ?? _standaloneQuat;
        _standaloneEuler.set(rx, ry, rz, 'YXZ');
        predQ.setFromEuler(_standaloneEuler);
      }
    }
  }

  return projectEnvelopeCore(
    params.envelope,
    params.gearDown,
    params.camLocalPos,
    params.camLocalInvQuat,
    params.preWarpFovDeg,
    params.aspect,
    params.lensK1,
    params.lensK2,
    params.hudExclusions,
    margin,
    predQ,
    params.out,
    _standaloneHudDir,
    sv,
    sv2,
    sp,
  );
}

function makeEmptyMetrics(): ChaseFramingMetrics {
  return {
    minSx: 0.25,
    maxSx: 0.75,
    minSy: 0.35,
    maxSy: 0.78,
    widthFrac: 0.5,
    heightFrac: 0.43,
    centerSy: 0.565,
    bottomClearanceFrac: 0.22,
    topClearanceFrac: 0.35,
    hudOverlap: 0,
    behindCamera: false,
  };
}

/** Allocate a fresh persistent `ChaseFramingState` with all zero-GC scratch buffers. */
export function createChaseFramingState(): ChaseFramingState {
  const metrics = makeEmptyMetrics();
  return {
    initialized: false,
    lastAirframeId: null,

    chaseQuat: new THREE.Quaternion(),
    chaseTargetQuat: new THREE.Quaternion(),
    chaseVelQuat: new THREE.Quaternion(),
    chaseVelDir: new THREE.Vector3(0, 0, -1),
    hasChaseQuat: false,

    safetyPull: 1.0,
    safetyPullVel: 0,
    aimUpOffsetM: 1.0,
    aimUpOffsetVel: 0,

    leadX: 0,
    leadXVel: 0,
    leadY: 0,
    leadYVel: 0,

    terrainLiftM: 0,
    terrainLiftVel: 0,
    terrainSideM: 0,
    terrainSideVel: 0,
    terrainArmScale: 1.0,
    terrainArmScaleVel: 0,
    terrainFovBonus: 0,
    terrainFovBonusVel: 0,
    terrainSideSign: 1,

    fovBoostNow: 1.0,
    accelFovSmooth: 0,
    brakeFovSmooth: 0,
    maneuverFovSmooth: 0,
    prevSpeedMps: 0,
    hasPrevSpeed: false,

    v1: new THREE.Vector3(),
    v2: new THREE.Vector3(),
    v3: new THREE.Vector3(),
    v4: new THREE.Vector3(),
    v5: new THREE.Vector3(),
    v6: new THREE.Vector3(),
    v7: new THREE.Vector3(),
    q1: new THREE.Quaternion(),
    q2: new THREE.Quaternion(),
    q3: new THREE.Quaternion(),
    q4: new THREE.Quaternion(),
    qPred: new THREE.Quaternion(),
    m1: new THREE.Matrix4(),
    e1: new THREE.Euler(0, 0, 0, 'YXZ'),
    hullCenter: new THREE.Vector3(),
    camLocalPos: new THREE.Vector3(),
    camLocalQuat: new THREE.Quaternion(),
    camLocalInvQuat: new THREE.Quaternion(),
    scratchPair: [0, 0],
    springPair: [0, 0],
    fovPair: [53.5, 67],
    hudDirOut: [0, 0],
    ctrlHudDir: [0, 0],
    terrainTargets: { liftM: 0, sideM: 0, armScale: 1, fovBonus: 0, hardFloorLiftM: 0 },
    lensWeights: { chase: 1, cockpit: 0, gopro: 0, flyby: 0 },
    lensParams: { k1: 0, k2: 0 },
    metrics,
    predMetrics: makeEmptyMetrics(),
    result: {
      displayedFovDeg: 53.5,
      preWarpFovDeg: 67,
      chaseDistM: 21,
      metrics,
      terrainSafe: true,
      lensK1: 0,
      lensK2: 0,
      fovKickDeg: 0,
    },
  };
}

/**
 * Reset chase framing state cleanly to neutral (units-correct `aimUpOffsetM` in metres).
 * Pass `env` and/or `jetQuat` when known so even pre-update state is physically accurate.
 */
export function resetChaseFramingState(
  st: ChaseFramingState,
  env?: AirframeEnvelope,
  jetQuat?: THREE.Quaternion,
): void {
  st.initialized = false;
  st.lastAirframeId = env ? env.airframeId : null;
  st.safetyPull = 1.0;
  st.safetyPullVel = 0;
  st.aimUpOffsetM = env ? THREE.MathUtils.clamp(env.heightM * 0.28, 0.65, 2.4) : 1.0;
  st.aimUpOffsetVel = 0;

  st.leadX = 0;
  st.leadXVel = 0;
  st.leadY = 0;
  st.leadYVel = 0;

  st.terrainLiftM = 0;
  st.terrainLiftVel = 0;
  st.terrainSideM = 0;
  st.terrainSideVel = 0;
  st.terrainArmScale = 1.0;
  st.terrainArmScaleVel = 0;
  st.terrainFovBonus = 0;
  st.terrainFovBonusVel = 0;
  st.terrainSideSign = 1;

  st.fovBoostNow = 1.0;
  st.accelFovSmooth = 0;
  st.brakeFovSmooth = 0;
  st.maneuverFovSmooth = 0;
  st.prevSpeedMps = 0;
  st.hasPrevSpeed = false;

  if (jetQuat) {
    st.chaseQuat.copy(jetQuat);
    st.chaseTargetQuat.copy(jetQuat);
    st.chaseVelQuat.copy(jetQuat);
    st.chaseVelDir.set(0, 0, -1).applyQuaternion(jetQuat).normalize();
    st.hasChaseQuat = true;
  } else {
    st.hasChaseQuat = false;
  }
}

/** Rotate stored world-frame chase quaternions & velocity direction across planet spin / floating-origin shifts. */
export function shiftChaseFramingOriginAndSpin(st: ChaseFramingState, rot: THREE.Quaternion | null): void {
  if (!rot) return;
  st.chaseQuat.premultiply(rot).normalize();
  st.chaseTargetQuat.premultiply(rot).normalize();
  st.chaseVelQuat.premultiply(rot).normalize();
  st.chaseVelDir.applyQuaternion(rot).normalize();
}

/**
 * Step the filtered chase attitude frame (`chaseQuat`) and directional turn lead (`leadX`, `leadY`).
 * Safe across 360-deg rolls, sustained inverted flight, and -180 deg tailslides.
 */
function stepChaseAttitudeAndLead(st: ChaseFramingState, dt: number, ctx: ChaseSolveContext, env: AirframeEnvelope): void {
  if (!st.hasChaseQuat) {
    st.chaseQuat.copy(ctx.jetQuaternion);
    st.chaseTargetQuat.copy(ctx.jetQuaternion);
    st.chaseVelQuat.copy(ctx.jetQuaternion);
    st.chaseVelDir.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion).normalize();
    st.hasChaseQuat = true;
  }

  const absAoa = Math.abs(ctx.aoaDeg);
  const velLenSq = ctx.jetVelocity.lengthSq();
  const velBlendBase =
    ctx.airDensity > 0.02 && ctx.speedMps > 25 && velLenSq > 1e-12
      ? THREE.MathUtils.smoothstep(absAoa, 8, 34) * (ctx.cobraT >= 0 ? 0.80 : ctx.fbwMode === 'psm' ? 0.65 : 0.45)
      : 0;

  st.chaseTargetQuat.copy(ctx.jetQuaternion);
  if (velBlendBase > 0.005 && velLenSq > 1e-12) {
    const jetFwd = st.v1.set(0, 0, -1).applyQuaternion(ctx.jetQuaternion);
    const velDirNow = st.v2.copy(ctx.jetVelocity).normalize();
    st.chaseVelDir.lerp(velDirNow, localExpBlend(dt, 0.05)).normalize();
    const dotFV = THREE.MathUtils.clamp(jetFwd.dot(st.chaseVelDir), -1, 1);

    // Smoothly fade velocity alignment near exact -180 deg tailslides so orientation never jumps or produces NaN
    const antiparallelFade = THREE.MathUtils.smoothstep(dotFV, -0.99, -0.78);
    const effBlend = velBlendBase * antiparallelFade;
    if (effBlend > 0.002) {
      if (dotFV < -0.985) {
        const rightAxis = st.v3.set(1, 0, 0).applyQuaternion(ctx.jetQuaternion).normalize();
        st.q1.setFromAxisAngle(rightAxis, Math.PI * 0.96);
      } else {
        st.q1.setFromUnitVectors(jetFwd, st.chaseVelDir);
      }
      st.chaseVelQuat.copy(st.q1).multiply(ctx.jetQuaternion).normalize();
      st.chaseTargetQuat.slerp(st.chaseVelQuat, effBlend);
    }
  }

  const chaseRotTau = ctx.cobraT >= 0 ? 0.22 : 0.14;
  st.chaseQuat.slerp(st.chaseTargetQuat, localExpBlend(dt, chaseRotTau)).normalize();

  const orbitActive = ctx.orbitActive ?? true;
  if (!ctx.lookDragging && orbitActive) {
    ctx.lookTarget.multiplyScalar(Math.exp(-1.8 * dt));
  }

  // Directional turn lead: opens space in the direction of turn and settles smoothly back to 0 when level
  const maxLeadX = THREE.MathUtils.clamp(env.spanM * 0.125, 0.75, 1.85);
  // Right bank (jetRates.z < 0) and right yaw (jetRates.y < 0) both produce positive leadX -> more space on right
  const leadTargetX = THREE.MathUtils.clamp(
    (-ctx.jetRates.z * 0.34 - ctx.jetRates.y * 0.68) * maxLeadX,
    -maxLeadX,
    maxLeadX,
  );
  const leadTargetY = THREE.MathUtils.clamp(
    (ctx.gLoad - 1) * 0.085 + ctx.jetRates.x * 0.28,
    -0.55,
    0.72,
  );

  stepSpringInto(st.leadX, st.leadXVel, leadTargetX, 0.20, dt, st.springPair);
  st.leadX = st.springPair[0];
  st.leadXVel = st.springPair[1];

  stepSpringInto(st.leadY, st.leadYVel, leadTargetY, 0.20, dt, st.springPair);
  st.leadY = st.springPair[0];
  st.leadYVel = st.springPair[1];
}

/** Zero-allocation pose composer in chase frame + world terrain lift + independent aim target. */
function composeChasePoseInto(
  st: ChaseFramingState,
  ctx: ChaseSolveContext,
  baseArmM: number,
  safeUpm: number,
  orbitPitch: number,
  orbitYaw: number,
  cobraFrac: number,
  pullScale: number,
  aimUpM: number,
  sideShiftM: number,
  liftShiftM: number,
  armScale: number,
  outPos: THREE.Vector3,
  outQuat: THREE.Quaternion,
): void {
  const armDist = baseArmM * pullScale * armScale;
  const elevOffsetM = armDist * 0.215;

  st.e1.set(orbitPitch - 0.04 * cobraFrac, orbitYaw, 0, 'YXZ');
  st.q1.setFromEuler(st.e1);
  const armFrame = st.q4.copy(st.chaseQuat).multiply(st.q1).normalize();

  const camOffsetWorld = st.v1
    .set(st.leadX + sideShiftM, elevOffsetM + st.leadY, armDist)
    .applyQuaternion(armFrame)
    .multiplyScalar(safeUpm);
  outPos.copy(st.hullCenter).add(camOffsetWorld).addScaledVector(ctx.planetUp, liftShiftM * safeUpm);

  const aimTargetWorld = st.v2
    .set(st.leadX, aimUpM + st.leadY, 0)
    .applyQuaternion(st.chaseQuat)
    .multiplyScalar(safeUpm)
    .add(st.hullCenter);

  const camDir = st.v3.subVectors(aimTargetWorld, outPos);
  const minDirSq = (0.001 * safeUpm) * (0.001 * safeUpm);
  if (camDir.lengthSq() > minDirSq) camDir.normalize();
  else camDir.set(0, 0, -1).applyQuaternion(armFrame);

  // Preserve armFrame's up vector (keeps inverted flight roll cleanly without upright snap!)
  const armUp = st.v5.set(0, 1, 0).applyQuaternion(armFrame).normalize();
  st.m1.lookAt(st.v6.set(0, 0, 0), camDir, armUp);
  outQuat.setFromRotationMatrix(st.m1);

  st.camLocalPos
    .subVectors(outPos, ctx.jetPosition)
    .divideScalar(safeUpm)
    .applyQuaternion(st.q3); // st.q3 holds jetInvQuat
  st.camLocalQuat.copy(st.q3).multiply(outQuat).normalize();
  st.camLocalInvQuat.copy(st.camLocalQuat).invert();
}

/** Zero-allocation evaluator computing both current (`st.metrics`) and worst-case predictive (`st.predMetrics`) bounds. */
function evaluateCurrentAndPredictiveInto(
  st: ChaseFramingState,
  env: AirframeEnvelope,
  gearDown: boolean,
  preFovDeg: number,
  safeAspect: number,
  k1: number,
  k2: number,
  hudExclusions: readonly HudSafeRect[] | undefined,
  activePredQuat: THREE.Quaternion | null,
  predWeight: number,
): void {
  projectEnvelopeCore(
    env,
    gearDown,
    st.camLocalPos,
    st.camLocalInvQuat,
    preFovDeg,
    safeAspect,
    k1,
    k2,
    hudExclusions,
    HUD_BREATHING_PAD,
    null,
    st.metrics,
    st.hudDirOut,
    st.v4,
    st.v7,
    st.scratchPair,
  );
  st.ctrlHudDir[0] = st.hudDirOut[0];
  st.ctrlHudDir[1] = st.hudDirOut[1];

  const cm = st.metrics;
  const pm = st.predMetrics;
  pm.minSx = cm.minSx;
  pm.maxSx = cm.maxSx;
  pm.minSy = cm.minSy;
  pm.maxSy = cm.maxSy;
  pm.widthFrac = cm.widthFrac;
  pm.heightFrac = cm.heightFrac;
  pm.centerSy = cm.centerSy;
  pm.bottomClearanceFrac = cm.bottomClearanceFrac;
  pm.topClearanceFrac = cm.topClearanceFrac;
  pm.hudOverlap = cm.hudOverlap;
  pm.behindCamera = cm.behindCamera;

  if (activePredQuat && predWeight > 0.01) {
    projectEnvelopeCore(
      env,
      gearDown,
      st.camLocalPos,
      st.camLocalInvQuat,
      preFovDeg,
      safeAspect,
      k1,
      k2,
      hudExclusions,
      HUD_BREATHING_PAD,
      activePredQuat,
      pm,
      st.hudDirOut,
      st.v4,
      st.v7,
      st.scratchPair,
    );
    const predMinSx = THREE.MathUtils.lerp(cm.minSx, pm.minSx, predWeight);
    const predMaxSx = THREE.MathUtils.lerp(cm.maxSx, pm.maxSx, predWeight);
    const predMinSy = THREE.MathUtils.lerp(cm.minSy, pm.minSy, predWeight);
    const predMaxSy = THREE.MathUtils.lerp(cm.maxSy, pm.maxSy, predWeight);

    pm.minSx = Math.min(cm.minSx, predMinSx);
    pm.maxSx = Math.max(cm.maxSx, predMaxSx);
    pm.minSy = Math.min(cm.minSy, predMinSy);
    pm.maxSy = Math.max(cm.maxSy, predMaxSy);
    pm.widthFrac = Math.max(0, pm.maxSx - pm.minSx);
    pm.heightFrac = Math.max(0, pm.maxSy - pm.minSy);
    pm.centerSy = 0.5 * (pm.minSy + pm.maxSy);
    pm.bottomClearanceFrac = 1 - pm.maxSy;
    pm.topClearanceFrac = pm.minSy;
    pm.hudOverlap = Math.max(cm.hudOverlap, pm.hudOverlap * predWeight);
    pm.behindCamera = cm.behindCamera || (predWeight > 0.15 && pm.behindCamera);
    st.ctrlHudDir[0] = Math.max(st.ctrlHudDir[0], st.hudDirOut[0] * predWeight);
    st.ctrlHudDir[1] = Math.max(st.ctrlHudDir[1], st.hudDirOut[1] * predWeight);
  }
}

/**
 * Zero-allocation terrain-first probe across camera position + 3 camera-to-jet LOS points (0.35, 0.65, 0.88).
 * Writes lift, lateral ridge shoulder (with > 3.5 m hysteresis), arm compression, and FOV relief into `st.terrainTargets`.
 */
function computeTerrainTargetsInto(
  st: ChaseFramingState,
  ctx: ChaseSolveContext,
  env: AirframeEnvelope,
  baseArmM: number,
  safeUpm: number,
  orbitPitch: number,
  orbitYaw: number,
  cobraFrac: number,
  pullScale: number,
  aimUpM: number,
  outPos: THREE.Vector3,
  outQuat: THREE.Quaternion,
): void {
  const tt = st.terrainTargets;
  tt.liftM = 0;
  tt.sideM = 0;
  tt.armScale = 1.0;
  tt.fovBonus = 0;
  tt.hardFloorLiftM = 0;

  if (!ctx.nearestCenter) return;

  const kmN = Math.max(1e-9, ctx.kmPerUnit);
  const mToUnits = 1 / (kmN * 1000);
  const unitsToM = kmN * 1000;

  const minClearM = THREE.MathUtils.clamp(env.heightM * 1.55, 6.5, 11.5);
  const hardFloorM = 4.6;

  composeChasePoseInto(
    st,
    ctx,
    baseArmM,
    safeUpm,
    orbitPitch,
    orbitYaw,
    cobraFrac,
    pullScale,
    aimUpM,
    0,
    0,
    1,
    outPos,
    outQuat,
  );

  const camR = outPos.distanceTo(ctx.nearestCenter);
  const surfR = ctx.sampleSurfaceRadius(outPos);
  const camDeficitM = (surfR + minClearM * mToUnits - camR) * unitsToM;
  let hardFloorLiftM = Math.max(0, (surfR + hardFloorM * mToUnits - camR) * unitsToM);

  let losDeficitM = 0;
  for (let i = 0; i < LOS_PROBE_FRACS.length; i++) {
    const f = LOS_PROBE_FRACS[i];
    st.v2.lerpVectors(ctx.jetPosition, outPos, f);
    const mSurf = ctx.sampleSurfaceRadius(st.v2);
    const mR = st.v2.distanceTo(ctx.nearestCenter);
    // Scale LOS clearance gently with fraction f so flat runway touchdown doesn't crane-lift while ridges are caught
    const losClearM = Math.min(5.5, 1.8 + 4.5 * f);
    const dM = (mSurf + losClearM * mToUnits - mR) * unitsToM;
    if (dM > losDeficitM) losDeficitM = dM;
    const hardLosClearM = 1.5 + 2.5 * f;
    const hardLosM = (mSurf + hardLosClearM * mToUnits - mR) * unitsToM;
    if (hardLosM > 0) {
      hardFloorLiftM = Math.max(hardFloorLiftM, hardLosM / Math.max(0.35, f));
    }
  }

  tt.hardFloorLiftM = hardFloorLiftM;
  const deficitM = Math.max(0, camDeficitM, losDeficitM);
  if (deficitM > 0.15) {
    const fullArm = baseArmM * pullScale;
    const maxLiftM = fullArm * 0.60;

    // Step 1: Lift smoothly along planetUp FIRST (up to 0.60 * fullArm)
    tt.liftM = Math.min(maxLiftM, Math.max(deficitM * 1.12, hardFloorLiftM));

    // Step 2: Probe left/right lateral ridge shoulders with > 3.5 m hysteresis
    if (deficitM > maxLiftM * 0.68) {
      const camRight = st.v4.set(1, 0, 0).applyQuaternion(outQuat).normalize();
      const probeDistM = THREE.MathUtils.clamp(env.spanM * 0.95, 8.0, 15.0);
      const probeDistU = probeDistM * mToUnits;
      const rL = ctx.sampleSurfaceRadius(st.v2.copy(outPos).addScaledVector(camRight, -probeDistU));
      const rR = ctx.sampleSurfaceRadius(st.v3.copy(outPos).addScaledVector(camRight, probeDistU));
      const diffM = (rR - rL) * unitsToM;
      if (Math.abs(diffM) > LATERAL_HYSTERESIS_M) {
        st.terrainSideSign = diffM < 0 ? 1 : -1;
      }
      const sideStrength = THREE.MathUtils.smoothstep(deficitM, maxLiftM * 0.68, maxLiftM * 1.15);
      tt.sideM = st.terrainSideSign * Math.min(12.0, env.spanM * 0.72) * sideStrength;
    }

    // Step 3: Only if still constrained after lift + lateral shoulder, compress arm (>= 0.56) + widen FOV (<= 16 deg)
    const remainingM = Math.max(0, deficitM - tt.liftM * 0.88);
    if (remainingM > 2.0) {
      tt.armScale = THREE.MathUtils.clamp(1 - remainingM / Math.max(8, fullArm), 0.56, 1.0);
      tt.fovBonus = THREE.MathUtils.clamp((1 - tt.armScale) * 36.0, 0, 16.0);
    }
  }
}

function computeActiveFovsInto(
  speedGlow: number,
  accelFovSmooth: number,
  brakeFovSmooth: number,
  maneuverFovSmooth: number,
  terrainFovBonusDeg: number,
  safeAspect: number,
  k1: number,
  k2: number,
  outPair: [number, number],
): void {
  const rawCenterFov =
    53.5 +
    speedGlow +
    accelFovSmooth +
    brakeFovSmooth +
    maneuverFovSmooth +
    THREE.MathUtils.clamp(terrainFovBonusDeg, 0, 16);
  const dispFov = localComputeResponsiveFovDeg(rawCenterFov, safeAspect, 80);
  const preFov = solvePreWarpFovDeg(dispFov, k1, k2, 108);
  outPair[0] = dispFov;
  outPair[1] = preFov;
}

/**
 * Solve one frame of the screen-space, predictive-roll, terrain-first chase camera.
 *
 * Guarantees:
 * - Zero per-frame heap allocations.
 * - Unconditional stability across 30/60/120 FPS and 0.25 s hitches.
 * - Whole solid aircraft (nose, wingtips, stabilators, twin fins, aft nozzles/stinger, deployed gear)
 *   remains inside screen bounds with clean breathing room and zero local HUD corner competition.
 * - Terrain-first avoidance (lift -> lateral shoulder with hysteresis -> arm compress + FOV) followed
 *   by post-avoidance whole-aircraft framing re-solve so low flight never clips aft nozzles.
 */
export function solveChaseCameraFrame(
  st: ChaseFramingState,
  ctx: ChaseSolveContext,
  outPos: THREE.Vector3,
  outQuat: THREE.Quaternion,
): ChaseSolveResult {
  const dt = Math.max(0, Math.min(0.25, ctx.dt));
  const safeAspect = Math.max(0.35, Number.isFinite(ctx.aspect) ? ctx.aspect : 16 / 9);
  const safeUpm = Math.max(1e-12, ctx.upm);
  const env = ctx.airframeEnvelope ?? defaultAirframeEnvelope('kestrel', ctx.jetLengthM);
  const gearDown = !!ctx.gearDown;

  // Detect airframe swap (e.g. Kestrel fallback -> streamed Su-30MKI / Gripen) for instant clean refit
  if (st.lastAirframeId !== null && st.lastAirframeId !== env.airframeId) {
    st.initialized = false;
  }
  st.lastAirframeId = env.airframeId;

  // 1. Update filtered chase orientation and directional turn lead
  stepChaseAttitudeAndLead(st, dt, ctx, env);

  const absAoa = Math.abs(ctx.aoaDeg);
  const cobraFrac = ctx.cobraT >= 0 ? THREE.MathUtils.smoothstep(absAoa, 18, 65) : 0;
  const orbitActive = ctx.orbitActive ?? true;
  const orbitYaw = orbitActive ? ctx.lookTarget.x : 0;
  const orbitPitch = orbitActive ? ctx.lookTarget.y * 0.8 : 0;

  // 2. Unified rectangular wide-angle lens parameters for chase view
  st.lensWeights.chase = 1;
  st.lensWeights.cockpit = 0;
  st.lensWeights.gopro = 0;
  st.lensWeights.flyby = 0;
  computeRectangularLensParams(
    st.lensWeights,
    ctx.goproLensMode ?? 'superview',
    ctx.flightLensStyle,
    50,
    st.lensParams,
  );
  const k1 = st.lensParams.k1;
  const k2 = st.lensParams.k2;

  // 3. Dynamic FOV cues (settled nominal FOV is kept strictly orthogonal from base arm distance!)
  let fovBoostNow: number;
  if (ctx.fovBoostNow !== undefined) {
    fovBoostNow = ctx.fovBoostNow;
    st.fovBoostNow = fovBoostNow;
  } else {
    const targetBoost = localComputeFovBoostFactor(
      ctx.airDensity,
      ctx.mach,
      ctx.speedMps,
      ctx.boosting,
      ctx.afterburnerStage,
    );
    if (!st.initialized) {
      st.fovBoostNow = targetBoost;
    } else {
      st.fovBoostNow += (targetBoost - st.fovBoostNow) * localExpBlend(dt, 0.28);
    }
    fovBoostNow = st.fovBoostNow;
  }

  let accelFovSmooth: number;
  if (ctx.accelFovSmooth !== undefined) {
    accelFovSmooth = ctx.accelFovSmooth;
    st.accelFovSmooth = accelFovSmooth;
  } else {
    const rawAccel =
      st.hasPrevSpeed && dt > 1e-4
        ? THREE.MathUtils.clamp((ctx.speedMps - st.prevSpeedMps) / dt, -110, 110)
        : 0;
    st.prevSpeedMps = ctx.speedMps;
    st.hasPrevSpeed = true;
    const accelTarget = THREE.MathUtils.clamp(rawAccel * 0.032, -2.2, 3.8);
    st.accelFovSmooth += (accelTarget - st.accelFovSmooth) * localExpBlend(dt, 0.25);
    accelFovSmooth = st.accelFovSmooth;
  }

  const brakeTarget = ctx.airbrakeActive ? -2.6 : 0;
  if (!st.initialized) st.brakeFovSmooth = brakeTarget;
  else st.brakeFovSmooth += (brakeTarget - st.brakeFovSmooth) * localExpBlend(dt, 0.22);

  const rateMag = Math.hypot(ctx.jetRates.x, ctx.jetRates.y, ctx.jetRates.z);
  const maneuverFovTarget = THREE.MathUtils.clamp(
    Math.max(0, rateMag - 0.18) * 3.0 + Math.max(0, ctx.gLoad - 2.2) * 0.85 + cobraFrac * 4.8,
    0,
    7.5,
  );
  if (!st.initialized) st.maneuverFovSmooth = maneuverFovTarget;
  else st.maneuverFovSmooth += (maneuverFovTarget - st.maneuverFovSmooth) * localExpBlend(dt, 0.18);

  const speedGlow = THREE.MathUtils.clamp((fovBoostNow - 1) * 24, -2, 6.8);

  // Settled nominal FOV (depends ONLY on aspect) drives baseArmM so dynamic FOV kicks NEVER pump zoom!
  const nominalCenterFovDeg = localComputeResponsiveFovDeg(53.5, safeAspect, 78);
  const targetW = targetWidthFracForAspect(safeAspect);
  const tanNomH = Math.tan(THREE.MathUtils.degToRad(nominalCenterFovDeg * 0.5)) * safeAspect;

  const wingCenterZ = env.samplePointsLocal[1]?.[2] ?? (env.centerLocal[2] + env.lengthM * 0.14);
  const spanFitDist =
    (0.5 * env.spanM) / Math.max(0.14, targetW * tanNomH) +
    Math.max(0, wingCenterZ - env.centerLocal[2]);
  const minTailDist = Math.max(
    env.boxMax[2] - env.centerLocal[2] + Math.max(4.4, env.heightM * 0.82),
    env.lengthM * 0.71,
  );
  const userZoom = THREE.MathUtils.clamp(ctx.chaseZoomScale ?? 1, 0.55, 2.8);
  const isDefaultZoom = Math.abs(userZoom - 1.0) < 0.02;
  const baseArmM = THREE.MathUtils.clamp(Math.max(spanFitDist, minTailDist), 12.0, 68.0) * userZoom;

  // Cache jetInvQuat in st.q3 and world-space hullCenter in st.hullCenter for composeChasePoseInto
  st.q3.copy(ctx.jetQuaternion).invert();
  st.hullCenter
    .set(env.centerLocal[0], env.centerLocal[1], env.centerLocal[2])
    .applyQuaternion(ctx.jetQuaternion)
    .multiplyScalar(safeUpm)
    .add(ctx.jetPosition);

  // Predictive roll/maneuver lookahead quaternion (active when rotating; 0 impact when level)
  const rollWeightedRate = Math.hypot(ctx.jetRates.x * 0.85, ctx.jetRates.y * 0.75, ctx.jetRates.z * 1.15);
  const predWeight = THREE.MathUtils.smoothstep(rollWeightedRate, 0.12, 0.80);
  let activePredQuat: THREE.Quaternion | null = null;
  if (predWeight > 0.01) {
    const rx = THREE.MathUtils.clamp(ctx.jetRates.x * PREDICT_LOOKAHEAD_SEC, -PREDICT_MAX_ANGLE_RAD, PREDICT_MAX_ANGLE_RAD);
    const ry = THREE.MathUtils.clamp(ctx.jetRates.y * PREDICT_LOOKAHEAD_SEC, -PREDICT_MAX_ANGLE_RAD, PREDICT_MAX_ANGLE_RAD);
    const rz = THREE.MathUtils.clamp(ctx.jetRates.z * PREDICT_LOOKAHEAD_SEC, -PREDICT_MAX_ANGLE_RAD, PREDICT_MAX_ANGLE_RAD);
    st.e1.set(rx, ry, rz, 'YXZ');
    st.qPred.setFromEuler(st.e1);
    activePredQuat = st.qPred;
  }

  // 4. First-frame instantaneous fixed-point fit (INCLUDING terrain clearance!) so Frame 1 is immediately airtight
  if (!st.initialized) {
    let fitPull = 1.0;
    let fitAimUpM = THREE.MathUtils.clamp(env.heightM * 0.28, 0.65, 2.4);

    computeTerrainTargetsInto(
      st,
      ctx,
      env,
      baseArmM,
      safeUpm,
      orbitPitch,
      orbitYaw,
      cobraFrac,
      fitPull,
      fitAimUpM,
      outPos,
      outQuat,
    );
    st.terrainLiftM = st.terrainTargets.liftM;
    st.terrainLiftVel = 0;
    st.terrainSideM = st.terrainTargets.sideM;
    st.terrainSideVel = 0;
    st.terrainArmScale = st.terrainTargets.armScale;
    st.terrainArmScaleVel = 0;
    st.terrainFovBonus = st.terrainTargets.fovBonus;
    st.terrainFovBonusVel = 0;

    computeActiveFovsInto(
      speedGlow,
      accelFovSmooth,
      st.brakeFovSmooth,
      st.maneuverFovSmooth,
      st.terrainFovBonus,
      safeAspect,
      k1,
      k2,
      st.fovPair,
    );
    const initPreFov = st.fovPair[1];
    const maxPullAllowed = isDefaultZoom ? 2.2 : 2.5;
    const minPullAllowed = isDefaultZoom ? 0.84 : 1.0;

    for (let iter = 0; iter < 7; iter++) {
      composeChasePoseInto(
        st,
        ctx,
        baseArmM,
        safeUpm,
        orbitPitch,
        orbitYaw,
        cobraFrac,
        fitPull,
        fitAimUpM,
        st.terrainSideM,
        st.terrainLiftM,
        st.terrainArmScale,
        outPos,
        outQuat,
      );
      evaluateCurrentAndPredictiveInto(
        st,
        env,
        gearDown,
        initPreFov,
        safeAspect,
        k1,
        k2,
        ctx.hudExclusions,
        activePredQuat,
        predWeight,
      );
      const m = st.predMetrics;
      const lowerHudOv = st.ctrlHudDir[0];

      // Vertical aim target: keep centerSy around 0.57, bottom clearance >= 10% (maxSy <= 0.90),
      // and clear lower corner HUD panels cleanly by lifting jet upward within [0.55..0.60] first
      const hudLiftErr = lowerHudOv > 0.001 ? Math.min(0.06, lowerHudOv * 1.8 + 0.012) : 0;
      const desiredCenterSy = hudLiftErr > 0 ? 0.56 : 0.575;
      const bottomErr = m.maxSy - 0.88;
      const centerErr = m.centerSy - desiredCenterSy;
      const vertErr = Math.max(centerErr, bottomErr, hudLiftErr);

      if (vertErr > 0.008 && m.minSy > 0.14) {
        const gainM = Math.max(3.5, baseArmM * fitPull * st.terrainArmScale * 0.68);
        fitAimUpM = THREE.MathUtils.clamp(fitAimUpM - vertErr * gainM, -5.5, 5.5);
      } else if (m.centerSy < 0.555 && m.maxSy < 0.85 && lowerHudOv === 0 && m.minSy > 0.14) {
        const gainM = Math.max(3.5, baseArmM * fitPull * st.terrainArmScale * 0.62);
        fitAimUpM = THREE.MathUtils.clamp(fitAimUpM + (0.57 - m.centerSy) * gainM, -5.5, 5.5);
      } else if (m.minSy < 0.12 && m.maxSy < 0.86) {
        const gainM = Math.max(3.5, baseArmM * fitPull * st.terrainArmScale * 0.65);
        fitAimUpM = THREE.MathUtils.clamp(fitAimUpM + (0.14 - m.minSy) * gainM, -5.5, 5.5);
      }

      // Let vertical aim settle on iter 0 before adjusting distance for bottom clearance (prevents unnecessary pull-out)
      if (iter === 0 && !m.behindCamera) continue;

      // Distance safetyPull: keep width near targetW, wingtips in [0.075, 0.925], and zero HUD overlap
      const maxWidthFit = isDefaultZoom
        ? targetW + 0.035
        : Math.min(0.84, (targetW + 0.06) / Math.max(0.55, userZoom));
      const edgeIntrusion = Math.max(0, 0.075 - m.minSx, m.maxSx - 0.925, 0.11 - m.minSy);
      if (
        m.behindCamera ||
        m.maxSy > 0.915 ||
        m.hudOverlap > 0.002 ||
        edgeIntrusion > 0 ||
        m.widthFrac > maxWidthFit
      ) {
        const wFactor = m.widthFrac > maxWidthFit ? m.widthFrac / Math.max(0.25, targetW) : 1.0;
        const hudFactor = m.hudOverlap > 0.002 ? 1 + Math.min(0.24, m.hudOverlap * 2.8) : 1.0;
        const edgeFactor = edgeIntrusion > 0 ? 1 + edgeIntrusion * 2.2 : 1.0;
        const botFactor = m.maxSy > 0.915 ? 1 + (m.maxSy - 0.895) * 1.6 : 1.0;
        const factor = Math.max(m.behindCamera ? 1.45 : 1.0, wFactor, hudFactor, edgeFactor, botFactor);
        fitPull = THREE.MathUtils.clamp(fitPull * THREE.MathUtils.clamp(factor, 1.0, 1.32), minPullAllowed, maxPullAllowed);
      } else if (
        isDefaultZoom &&
        m.maxSy < 0.88 &&
        m.minSy > 0.15 &&
        m.hudOverlap === 0 &&
        m.widthFrac < targetW - 0.035
      ) {
        const shrink = THREE.MathUtils.clamp(m.widthFrac / Math.max(0.25, targetW), 0.85, 1.0);
        fitPull = THREE.MathUtils.clamp(fitPull * shrink, minPullAllowed, maxPullAllowed);
      }
    }

    st.safetyPull = fitPull;
    st.safetyPullVel = 0;
    st.aimUpOffsetM = fitAimUpM;
    st.aimUpOffsetVel = 0;
    st.initialized = true;
  }

  // 5. Terrain-First Low-Flight Avoidance (lift -> lateral shoulder with hysteresis -> arm/FOV)
  computeTerrainTargetsInto(
    st,
    ctx,
    env,
    baseArmM,
    safeUpm,
    orbitPitch,
    orbitYaw,
    cobraFrac,
    st.safetyPull,
    st.aimUpOffsetM,
    outPos,
    outQuat,
  );
  const terrain = st.terrainTargets;

  // Asymmetric bounce-free smoothing: fast upward escape, smooth critically-damped recovery
  const liftTau = terrain.liftM > st.terrainLiftM ? 0.065 : 0.42;
  stepSpringInto(st.terrainLiftM, st.terrainLiftVel, terrain.liftM, liftTau, dt, st.springPair);
  st.terrainLiftM = Math.max(0, st.springPair[0]);
  st.terrainLiftVel = st.springPair[1];
  if (st.terrainLiftM < terrain.hardFloorLiftM) {
    st.terrainLiftM = terrain.hardFloorLiftM;
    if (st.terrainLiftVel < 0) st.terrainLiftVel = 0;
  }

  const sideTau = Math.abs(terrain.sideM) > Math.abs(st.terrainSideM) ? 0.18 : 0.45;
  stepSpringInto(st.terrainSideM, st.terrainSideVel, terrain.sideM, sideTau, dt, st.springPair);
  st.terrainSideM = st.springPair[0];
  st.terrainSideVel = st.springPair[1];

  const armTau = terrain.armScale < st.terrainArmScale ? 0.09 : 0.45;
  stepSpringInto(st.terrainArmScale, st.terrainArmScaleVel, terrain.armScale, armTau, dt, st.springPair);
  st.terrainArmScale = THREE.MathUtils.clamp(st.springPair[0], 0.56, 1.0);
  st.terrainArmScaleVel = st.springPair[1];

  const tFovTau = terrain.fovBonus > st.terrainFovBonus ? 0.10 : 0.45;
  stepSpringInto(st.terrainFovBonus, st.terrainFovBonusVel, terrain.fovBonus, tFovTau, dt, st.springPair);
  st.terrainFovBonus = THREE.MathUtils.clamp(st.springPair[0], 0, 16.0);
  st.terrainFovBonusVel = st.springPair[1];

  computeActiveFovsInto(
    speedGlow,
    accelFovSmooth,
    st.brakeFovSmooth,
    st.maneuverFovSmooth,
    st.terrainFovBonus,
    safeAspect,
    k1,
    k2,
    st.fovPair,
  );
  const centerFovDeg = st.fovPair[0];
  const preWarpFovDeg = st.fovPair[1];

  // 6. Post-Avoidance Screen-Space & Predictive Roll Framing Evaluation AT the exact terrain-clear pose
  composeChasePoseInto(
    st,
    ctx,
    baseArmM,
    safeUpm,
    orbitPitch,
    orbitYaw,
    cobraFrac,
    st.safetyPull,
    st.aimUpOffsetM,
    st.terrainSideM,
    st.terrainLiftM,
    st.terrainArmScale,
    outPos,
    outQuat,
  );
  evaluateCurrentAndPredictiveInto(
    st,
    env,
    gearDown,
    preWarpFovDeg,
    safeAspect,
    k1,
    k2,
    ctx.hudExclusions,
    activePredQuat,
    predWeight,
  );
  const pm = st.predMetrics;
  const ctrlLowerHudOverlap = st.ctrlHudDir[0];
  const ctrlUpperHudOverlap = st.ctrlHudDir[1];

  // 7. Orthogonal Framing Regulators (deadbanded, asymmetric fast-protect / slow-recover -> zero pumping!)
  // 7a. Vertical placement regulator -> drives critically damped `aimUpOffsetM`
  let aimTargetM = st.aimUpOffsetM;
  const effArmM = baseArmM * st.safetyPull * st.terrainArmScale;
  const stepGainM = Math.max(3.6, effArmM * 0.56);

  const needLiftJet =
    pm.maxSy > 0.905 ||
    pm.centerSy > 0.605 ||
    (ctrlLowerHudOverlap > 0.002 && pm.minSy > 0.15 && pm.centerSy > 0.53);

  const needLowerJet =
    !needLiftJet &&
    ((pm.minSy < 0.12 && pm.maxSy < 0.86) ||
      (ctrlUpperHudOverlap > 0.002 && pm.maxSy < 0.85) ||
      (pm.centerSy < 0.555 && pm.maxSy < 0.85 && ctrlLowerHudOverlap === 0 && pm.minSy > 0.15));

  if (needLiftJet) {
    const hudLift = ctrlLowerHudOverlap > 0.002 ? Math.min(0.055, ctrlLowerHudOverlap * 1.6 + 0.01) : 0;
    const push = Math.max(pm.maxSy - 0.885, pm.centerSy - 0.58, hudLift);
    if (push > 0.004) {
      aimTargetM = THREE.MathUtils.clamp(st.aimUpOffsetM - push * stepGainM, -5.8, 5.8);
    }
  } else if (needLowerJet) {
    const topPush = pm.minSy < 0.12 ? 0.135 - pm.minSy : 0;
    const upperHudPush = ctrlUpperHudOverlap > 0.002 ? Math.min(0.05, ctrlUpperHudOverlap * 1.5 + 0.01) : 0;
    const centerPush = pm.centerSy < 0.555 ? (0.57 - pm.centerSy) * 0.75 : 0;
    const drop = Math.max(topPush, upperHudPush, centerPush);
    if (drop > 0.004) {
      aimTargetM = THREE.MathUtils.clamp(st.aimUpOffsetM + drop * stepGainM, -5.8, 5.8);
    }
  }

  const aimTau = aimTargetM < st.aimUpOffsetM ? 0.078 : 0.44;
  stepSpringInto(st.aimUpOffsetM, st.aimUpOffsetVel, aimTargetM, aimTau, dt, st.springPair);
  st.aimUpOffsetM = st.springPair[0];
  st.aimUpOffsetVel = st.springPair[1];

  // 7b. Width / edge / near-tail / HUD corner regulator -> drives critically damped `safetyPull`
  const maxSpanTarget = isDefaultZoom
    ? (safeAspect < 1.15 ? 0.64 : 0.58)
    : Math.min(0.86, (safeAspect < 1.15 ? 0.68 : 0.62) / Math.max(0.55, userZoom));
  const minSpanTarget = safeAspect < 1.15 ? 0.45 : 0.455;
  const edgeMarginX = isDefaultZoom ? 0.07 : 0.04;
  const edgeMarginTop = isDefaultZoom ? 0.11 : 0.06;
  const maxBottomSy = isDefaultZoom ? 0.925 : 0.95;

  const sideOrTopExcess = Math.max(
    0,
    edgeMarginX - pm.minSx,
    pm.maxSx - (1 - edgeMarginX),
    edgeMarginTop - pm.minSy,
  );
  const hudViolation = pm.hudOverlap > (isDefaultZoom ? 0.003 : 0.015);
  const edgeViolation =
    pm.behindCamera ||
    sideOrTopExcess > 0 ||
    pm.maxSy > maxBottomSy ||
    hudViolation;

  let targetPull = st.safetyPull;
  if (edgeViolation || pm.widthFrac > maxSpanTarget) {
    const ratioW = pm.widthFrac > maxSpanTarget ? pm.widthFrac / Math.max(0.25, targetW) : 1.0;
    const hudBump = hudViolation ? 1 + Math.min(0.24, pm.hudOverlap * 3.0) : 1.0;
    const sideTopBump = sideOrTopExcess > 0 ? 1 + sideOrTopExcess * 2.1 : 1.0;
    const bottomBump = pm.maxSy > maxBottomSy ? 1 + (pm.maxSy - (maxBottomSy - 0.025)) * 1.65 : 1.0;
    const pullFactor = Math.max(pm.behindCamera ? 1.38 : 1.0, ratioW, hudBump, sideTopBump, bottomBump);
    targetPull = THREE.MathUtils.clamp(st.safetyPull * pullFactor, isDefaultZoom ? 0.84 : 1.0, 2.35);
  } else if (
    pm.maxSy < 0.88 &&
    pm.minSy > 0.14 &&
    pm.minSx > 0.10 &&
    pm.maxSx < 0.90 &&
    pm.hudOverlap === 0
  ) {
    // Clear deadband prevents distance hunting; smoothly recover back toward neutral zoom / target span
    if (isDefaultZoom && pm.widthFrac < minSpanTarget && st.safetyPull > 0.88) {
      targetPull = THREE.MathUtils.clamp(
        st.safetyPull * (pm.widthFrac / Math.max(0.25, targetW - 0.02)),
        0.86,
        2.35,
      );
    } else if (!isDefaultZoom && st.safetyPull > 1.01) {
      targetPull = 1.0;
    } else if (isDefaultZoom && st.safetyPull > 1.02 && pm.widthFrac < targetW - 0.015) {
      targetPull = Math.max(1.0, st.safetyPull * (pm.widthFrac / Math.max(0.25, targetW)));
    }
  }

  // Fast-protect (tau ~ 0.08 s), slow-recover (tau ~ 0.85 s)
  const pullTau = targetPull > st.safetyPull ? 0.08 : 0.85;
  stepSpringInto(st.safetyPull, st.safetyPullVel, targetPull, pullTau, dt, st.springPair);
  st.safetyPull = THREE.MathUtils.clamp(st.springPair[0], isDefaultZoom ? 0.84 : 1.0, 2.35);
  st.safetyPullVel = st.springPair[1];

  // 8. POST-AVOIDANCE SAME-FRAME RE-COMPOSE + HARD TERRAIN & ANTI-CLIPPING GUARANTEE
  composeChasePoseInto(
    st,
    ctx,
    baseArmM,
    safeUpm,
    orbitPitch,
    orbitYaw,
    cobraFrac,
    st.safetyPull,
    st.aimUpOffsetM,
    st.terrainSideM,
    st.terrainLiftM,
    st.terrainArmScale,
    outPos,
    outQuat,
  );

  // Verify final outPos did not back into a slope after safetyPull updated; if so, lift minimally along planetUp
  // and re-solve camera orientation cleanly around our solved aimTarget (NEVER raw jetPosition!)
  if (ctx.nearestCenter) {
    const kmN = Math.max(1e-9, ctx.kmPerUnit);
    const mToUnits = 1 / (kmN * 1000);
    const unitsToM = kmN * 1000;
    const finalSurfR = ctx.sampleSurfaceRadius(outPos);
    const finalCamR = outPos.distanceTo(ctx.nearestCenter);
    const finalHardDeficitM = (finalSurfR + 4.5 * mToUnits - finalCamR) * unitsToM;
    if (finalHardDeficitM > 0.05) {
      st.terrainLiftM += finalHardDeficitM;
      composeChasePoseInto(
        st,
        ctx,
        baseArmM,
        safeUpm,
        orbitPitch,
        orbitYaw,
        cobraFrac,
        st.safetyPull,
        st.aimUpOffsetM,
        st.terrainSideM,
        st.terrainLiftM,
        st.terrainArmScale,
        outPos,
        outQuat,
      );
    }
  }

  // Measure actual on-screen metrics at the final terrain-clear pose
  projectEnvelopeCore(
    env,
    gearDown,
    st.camLocalPos,
    st.camLocalInvQuat,
    preWarpFovDeg,
    safeAspect,
    k1,
    k2,
    ctx.hudExclusions,
    HUD_BREATHING_PAD,
    null,
    st.metrics,
    st.hudDirOut,
    st.v4,
    st.v7,
    st.scratchPair,
  );

  // Same-frame emergency aim polish: if a sudden ridge lift pushed nozzles past maxSy = 0.932 (< 6.8% clearance),
  // immediately rotate aim pitch (zero camera movement -> preserves 100% terrain safety!) so aft nozzles stay framed!
  if (st.metrics.maxSy > 0.932 && st.metrics.minSy > 0.12) {
    const emergencyExcess = st.metrics.maxSy - 0.915;
    const emergencyDeltaM = Math.min(
      2.4,
      emergencyExcess * Math.max(4.0, baseArmM * st.safetyPull * st.terrainArmScale * 0.72),
    );
    st.aimUpOffsetM = THREE.MathUtils.clamp(st.aimUpOffsetM - emergencyDeltaM, -6.2, 6.2);
    composeChasePoseInto(
      st,
      ctx,
      baseArmM,
      safeUpm,
      orbitPitch,
      orbitYaw,
      cobraFrac,
      st.safetyPull,
      st.aimUpOffsetM,
      st.terrainSideM,
      st.terrainLiftM,
      st.terrainArmScale,
      outPos,
      outQuat,
    );
    projectEnvelopeCore(
      env,
      gearDown,
      st.camLocalPos,
      st.camLocalInvQuat,
      preWarpFovDeg,
      safeAspect,
      k1,
      k2,
      ctx.hudExclusions,
      HUD_BREATHING_PAD,
      null,
      st.metrics,
      st.hudDirOut,
      st.v4,
      st.v7,
      st.scratchPair,
    );
  }

  // 9. Subtle bounded camera shake (scaled safely so silhouette never kisses screen edges)
  const shakeTotal = ctx.shakeTotal ?? 0;
  const chaseShakeAmp = (shakeTotal * 0.68 + (ctx.boosting ? 0.12 : 0)) * 0.0018;
  if (chaseShakeAmp > 1e-5) {
    const t = ctx.timeSec * 31;
    st.q2.setFromAxisAngle(st.v3.set(1, 0, 0), Math.sin(t) * Math.sin(t * 0.37) * chaseShakeAmp);
    outQuat.multiply(st.q2);
    st.q2.setFromAxisAngle(st.v3.set(0, 1, 0), Math.sin(t * 1.3 + 1) * Math.sin(t * 0.29) * chaseShakeAmp);
    outQuat.multiply(st.q2).normalize();
  }

  // Populate zero-GC result struct
  const res = st.result;
  res.displayedFovDeg = centerFovDeg;
  res.preWarpFovDeg = preWarpFovDeg;
  res.chaseDistM = baseArmM * st.safetyPull * st.terrainArmScale;
  res.metrics = st.metrics;
  res.terrainSafe = true;
  res.lensK1 = k1;
  res.lensK2 = k2;
  res.fovKickDeg = (fovBoostNow - 1) * 55;
  return res;
}
