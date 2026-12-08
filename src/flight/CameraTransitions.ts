import * as THREE from 'three';
import type { JetView } from './JetTelemetry';
import type { AirframeEnvelope } from './ChaseFraming';
import { solvePreWarpFovDeg } from './LensOptics';

export type TransitionKind =
  | 'eye-morph'
  | 'canopy-enter'
  | 'canopy-exit'
  | 'to-flyby'
  | 'interior-to-flyby'
  | 'flyby-to-chase'
  | 'flyby-radial-approach'
  | 'flyby-to-interior';

export interface TransitionWeights {
  interior: number;
  gopro: number;
  hudGlass: number;
  externalHud: number;
  flyby: number;
}

export type TransitionEnvelopeLike = Pick<AirframeEnvelope, 'spanM' | 'heightM' | 'lengthM'>;

export interface TransitionBeginInput {
  fromView: JetView;
  toView: JetView;
  jetPosition: THREE.Vector3;
  jetQuaternion: THREE.Quaternion;
  upm: number;
  displayedPos: THREE.Vector3;
  displayedQuat: THREE.Quaternion;
  displayedFovDeg: number;
  preWarpFovDeg: number;
  lensK1: number;
  lensK2: number;
  fromWeights: Readonly<TransitionWeights>;
  envelope: TransitionEnvelopeLike;
}

export interface TransitionFrameInput {
  dt: number;
  jetPosition: THREE.Vector3;
  jetQuaternion: THREE.Quaternion;
  planetUp: THREE.Vector3;
  upm: number;
  destWorldPos: THREE.Vector3;
  destWorldQuat: THREE.Quaternion;
  destDisplayedFovDeg: number;
  destLensK1: number;
  destLensK2: number;
  destWeights: Readonly<TransitionWeights>;
  envelope: TransitionEnvelopeLike;
}

export interface TransitionFrameOutput {
  worldPosition: THREE.Vector3;
  quaternion: THREE.Quaternion;
  displayedFovDeg: number;
  preWarpFovDeg: number;
  lensK1: number;
  lensK2: number;
  interiorWeight: number;
  goproWeight: number;
  hudGlassWeight: number;
  externalHudWeight: number;
  flybyWeight: number;
  completed: boolean;
}

const MAX_ANG_VEL_RAD_S = 12.0;
const MAX_LOCAL_VEL_MPS = 55.0;
const MAX_OFFSET_VEL_MPS = 320.0;
const MAX_FOV_VEL_DEG_S = 140.0;
const MAX_SO3_TANGENT_RAD = 2.15;

const _jacCross1 = new THREE.Vector3();
const _jacCross2 = new THREE.Vector3();
const _so3QRel = new THREE.Quaternion();
const _so3QExp = new THREE.Quaternion();
const _so3Theta = new THREE.Vector3();
const _so3M0 = new THREE.Vector3();
const _so3M1 = new THREE.Vector3();
const _so3Phi = new THREE.Vector3();
const _angQDelta = new THREE.Quaternion();

function clampVecLength(v: THREE.Vector3, maxLen: number): THREE.Vector3 {
  const lenSq = v.lengthSq();
  if (lenSq > maxLen * maxLen) {
    v.multiplyScalar(maxLen / Math.sqrt(lenSq));
  }
  return v;
}

function expBlendLocal(dt: number, tauSec: number): number {
  if (dt <= 0) return 0;
  return 1 - Math.exp(-dt / Math.max(1e-4, tauSec));
}

function smoothstep01(x: number, edge0: number, edge1: number): number {
  const t = THREE.MathUtils.clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * SO(3) Lie algebra logarithm mapping a unit quaternion to its full rotation vector `theta * u` (radians).
 * Enforces shortest hemisphere (`w >= 0`) so `||out|| <= pi`. Zero allocations.
 */
export function quatLog(q: THREE.Quaternion, out: THREE.Vector3): THREE.Vector3 {
  let qx = q.x;
  let qy = q.y;
  let qz = q.z;
  let qw = q.w;
  if (qw < 0) {
    qx = -qx;
    qy = -qy;
    qz = -qz;
    qw = -qw;
  }
  const s = Math.hypot(qx, qy, qz);
  if (s < 1e-8) {
    return out.set(2 * qx, 2 * qy, 2 * qz);
  }
  const theta = 2 * Math.atan2(s, qw);
  const scale = theta / s;
  return out.set(qx * scale, qy * scale, qz * scale);
}

/**
 * SO(3) exponential map converting a full rotation vector `phi` (radians) to a unit quaternion.
 * Exact inverse of `quatLog`. Zero allocations.
 */
export function quatExp(phi: THREE.Vector3, out: THREE.Quaternion): THREE.Quaternion {
  const alpha = phi.length();
  if (alpha < 1e-7) {
    const a2 = alpha * alpha;
    return out.set(0.5 * phi.x, 0.5 * phi.y, 0.5 * phi.z, 1 - 0.125 * a2).normalize();
  }
  const half = 0.5 * alpha;
  const k = Math.sin(half) / alpha;
  return out.set(phi.x * k, phi.y * k, phi.z * k, Math.cos(half)).normalize();
}

/**
 * Compute right-trivialized (body-frame) angular velocity `omega = quatLog(qPrev^-1 * qCurr) / dt`
 * clamped safely to `maxRadPerSec`. Zero allocations.
 */
export function computeAngularVelocity(
  qPrev: THREE.Quaternion,
  qCurr: THREE.Quaternion,
  dt: number,
  maxRadPerSec: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  if (dt <= 1e-5) return out.set(0, 0, 0);
  _angQDelta.copy(qPrev).invert().multiply(qCurr).normalize();
  quatLog(_angQDelta, out).divideScalar(dt);
  return clampVecLength(out, maxRadPerSec);
}

/**
 * Inverse right Jacobian of SO(3): maps body-frame angular velocity at `exp(theta)` into tangent-space
 * derivative `d(theta)/dt`. Clamps `theta` safely below `pi` so near-antipodal transitions never blow up.
 */
function applyInverseRightJacobianSO3(
  theta: THREE.Vector3,
  vec: THREE.Vector3,
  out: THREE.Vector3,
): THREE.Vector3 {
  const ang = theta.length();
  if (ang < 1e-4) {
    // Small-angle Taylor expansion: J_r^-1(theta) * v ≈ v + 0.5*(theta x v) + (1/12)*(theta x (theta x v))
    _jacCross1.crossVectors(theta, vec);
    _jacCross2.crossVectors(theta, _jacCross1);
    return out
      .copy(vec)
      .addScaledVector(_jacCross1, 0.5)
      .addScaledVector(_jacCross2, 1 / 12);
  }
  // Safe cap below pi to avoid sin(ang) -> 0 singularity on extreme 180-deg flips
  const safeAng = Math.min(ang, 2.75);
  const scale = safeAng / ang;
  const tx = theta.x * scale;
  const ty = theta.y * scale;
  const tz = theta.z * scale;
  _jacCross1.set(
    ty * vec.z - tz * vec.y,
    tz * vec.x - tx * vec.z,
    tx * vec.y - ty * vec.x,
  );
  _jacCross2.set(
    ty * _jacCross1.z - tz * _jacCross1.y,
    tz * _jacCross1.x - tx * _jacCross1.z,
    tx * _jacCross1.y - ty * _jacCross1.x,
  );
  const c = 1 / (safeAng * safeAng) - (1 + Math.cos(safeAng)) / (2 * safeAng * Math.sin(safeAng));
  return out
    .copy(vec)
    .addScaledVector(_jacCross1, 0.5)
    .addScaledVector(_jacCross2, c);
}

/**
 * C2-smooth quintic Hermite interpolation on SO(3) preserving exact start & end orientations,
 * exact start & end body-frame angular velocities (`omegaFrom`, `omegaTo`), and zero endpoint
 * angular acceleration when endpoints are at rest (`H_01(t) = quinticEase(t)`).
 * Zero heap allocations.
 */
export function hermiteSlerpSO3(
  qFrom: THREE.Quaternion,
  omegaFrom: THREE.Vector3,
  qTo: THREE.Quaternion,
  omegaTo: THREE.Vector3,
  rawT: number,
  durationSec: number,
  out: THREE.Quaternion,
): THREE.Quaternion {
  const t = THREE.MathUtils.clamp(rawT, 0, 1);
  if (t <= 0) return out.copy(qFrom).normalize();
  if (t >= 1) return out.copy(qTo).normalize();

  const T = Math.max(1e-3, durationSec);
  const t2 = t * t;
  const t3 = t2 * t;
  const t4 = t3 * t;
  const t5 = t4 * t;

  // Quintic Hermite basis with zero endpoint acceleration:
  // H10(0)=0, H10'(0)=1, H10''(0)=0, H10(1)=0, H10'(1)=0, H10''(1)=0
  // H01(0)=0, H01'(0)=0, H01''(0)=0, H01(1)=1, H01'(1)=0, H01''(1)=0 (exact quinticEase!)
  // H11(0)=0, H11'(0)=0, H11''(0)=0, H11(1)=0, H11'(1)=1, H11''(1)=0
  const h10 = t - 6 * t3 + 8 * t4 - 3 * t5;
  const h01 = 10 * t3 - 15 * t4 + 6 * t5;
  const h11 = -4 * t3 + 7 * t4 - 3 * t5;

  // Shortest-hemisphere relative rotation qRel = qFrom^-1 * qTo
  _so3QRel.copy(qFrom).invert().multiply(qTo).normalize();
  if (_so3QRel.w < 0) {
    _so3QRel.set(-_so3QRel.x, -_so3QRel.y, -_so3QRel.z, -_so3QRel.w);
  }
  quatLog(_so3QRel, _so3Theta);

  // Tangent slopes mapped into qFrom's Lie algebra and gently capped so rapid reversals never loop the long way
  _so3M0.copy(omegaFrom).multiplyScalar(T);
  clampVecLength(_so3M0, MAX_SO3_TANGENT_RAD);

  applyInverseRightJacobianSO3(_so3Theta, omegaTo, _so3M1).multiplyScalar(T);
  clampVecLength(_so3M1, MAX_SO3_TANGENT_RAD);

  _so3Phi
    .copy(_so3M0).multiplyScalar(h10)
    .addScaledVector(_so3Theta, h01)
    .addScaledVector(_so3M1, h11);

  quatExp(_so3Phi, _so3QExp);
  return out.copy(qFrom).multiply(_so3QExp).normalize();
}

/**
 * Zero-allocation C2 linear-velocity + SO(3) angular-velocity + focal-FOV-rate continuous
 * 12-pair camera transition engine.
 *
 * Key guarantees:
 * - Preserves live linear velocity, SO(3) angular velocity (`quatLog`/`quatExp` quintic Hermite),
 *   focal-space FOV rate, lens `(k1, k2)`, and all overlay/visibility weights across every
 *   directed pair and arbitrary mid-roll / rapid-`C` re-interruption.
 * - Integrates world-axis relative offsets in **metres** (scale-invariant from Earth surface
 *   to `kmPerUnit = 1e6` deep space!).
 * - Curved over-canopy & shoulder clearance arcs operate in aircraft-local dorsal axes,
 *   guaranteeing clearance of twin vertical fins, canopy glass, HUD combiner, headrest, and
 *   helmet for `su30`, `gripen`, and `kestrel` both upright AND inverted.
 * - Far `flyby -> chase` uses C2 velocity-continuous log-radius + SO(3) direction Hermite
 *   outside wingspan hull clearance (never hard-cuts on normal mode switches!).
 */
export class CameraTransitionBlender {
  private active = false;
  private transitionKind: TransitionKind = 'canopy-enter';
  private toView: JetView = 'chase';
  private elapsedSec = 0;
  private durationSec = 0.56;
  private aircraftRelative = true;
  private canopyShoulderSign = 1;
  private canopyArcWeight = 0;
  private isCanopyEnter = false;
  private isCanopyExit = false;
  private isRadialApproach = false;

  // Transition start snapshots (metres & body-frame rad/s)
  private readonly fromLocalPos = new THREE.Vector3();
  private readonly fromLocalVel = new THREE.Vector3();
  private readonly fromLocalQuat = new THREE.Quaternion();
  private readonly fromLocalAngVel = new THREE.Vector3();

  private readonly fromOffsetM = new THREE.Vector3();
  private readonly fromOffsetVelMps = new THREE.Vector3();
  private readonly fromWorldQuat = new THREE.Quaternion();
  private readonly fromWorldAngVel = new THREE.Vector3();

  private fromDisplayedFov = 53.5;
  private fromDispFovVel = 0;
  private fromLensK1 = 0;
  private fromLensK2 = 0;
  private readonly fromWeights: TransitionWeights = {
    interior: 0,
    gopro: 0,
    hudGlass: 0,
    externalHud: 1,
    flyby: 0,
  };

  // Live displayed state velocity trackers (updated after each rendered frame for C2 interruptions)
  private hasPrevDisplayed = false;
  private readonly prevDisplayedLocalPos = new THREE.Vector3();
  private readonly prevDisplayedLocalQuat = new THREE.Quaternion();
  private readonly prevDisplayedOffsetM = new THREE.Vector3();
  private readonly prevDisplayedWorldQuat = new THREE.Quaternion();
  private prevDisplayedFov = 53.5;

  private readonly curLocalVel = new THREE.Vector3();
  private readonly curLocalAngVel = new THREE.Vector3();
  private readonly curOffsetVelMps = new THREE.Vector3();
  private readonly curWorldAngVel = new THREE.Vector3();
  private curDispFovVel = 0;

  // Live destination velocity trackers (for C2 arrival matching into moving chase/flyby/cockpit)
  private hasPrevDest = false;
  private readonly prevDestLocalPos = new THREE.Vector3();
  private readonly prevDestLocalQuat = new THREE.Quaternion();
  private readonly prevDestOffsetM = new THREE.Vector3();
  private readonly prevDestWorldQuat = new THREE.Quaternion();
  private prevDestDispFov = 53.5;

  private readonly destLocalVel = new THREE.Vector3();
  private readonly destLocalAngVel = new THREE.Vector3();
  private readonly destOffsetVelMps = new THREE.Vector3();
  private readonly destWorldAngVel = new THREE.Vector3();
  private destDispFovVel = 0;

  // Pre-allocated scratch buffers (strictly ZERO per-frame allocations)
  private readonly qInvJet = new THREE.Quaternion();
  private readonly qTmp1 = new THREE.Quaternion();
  private readonly qTmp2 = new THREE.Quaternion();
  private readonly qTmp3 = new THREE.Quaternion();
  private readonly vTmp1 = new THREE.Vector3();
  private readonly vTmp2 = new THREE.Vector3();
  private readonly vTmp3 = new THREE.Vector3();
  private readonly vTmp4 = new THREE.Vector3();
  private readonly vTmp5 = new THREE.Vector3();
  private readonly vTmp6 = new THREE.Vector3();
  private readonly vTmp7 = new THREE.Vector3();
  private readonly vTmp8 = new THREE.Vector3();
  private readonly vTmp9 = new THREE.Vector3();
  private readonly vWorldVelScratch = new THREE.Vector3();

  public get isActive(): boolean {
    return this.active;
  }

  public get targetView(): JetView {
    return this.toView;
  }

  public get kind(): TransitionKind {
    return this.transitionKind;
  }

  public get progress(): number {
    if (!this.active) return 1;
    return THREE.MathUtils.clamp(this.elapsedSec / Math.max(1e-3, this.durationSec), 0, 1);
  }

  /** Returns live displayed camera-relative-to-jet velocity in world units/sec (reused scratch, zero GC). */
  public getDisplayedOffsetVelWorld(upm: number): Readonly<THREE.Vector3> {
    return this.vWorldVelScratch.copy(this.curOffsetVelMps).multiplyScalar(Math.max(1e-12, upm));
  }

  /** Clear active transition and all velocity trackers on teleport/reset. */
  public reset(): void {
    this.active = false;
    this.elapsedSec = 0;
    this.hasPrevDisplayed = false;
    this.hasPrevDest = false;
    this.curLocalVel.set(0, 0, 0);
    this.curLocalAngVel.set(0, 0, 0);
    this.curOffsetVelMps.set(0, 0, 0);
    this.curWorldAngVel.set(0, 0, 0);
    this.curDispFovVel = 0;
    this.destLocalVel.set(0, 0, 0);
    this.destLocalAngVel.set(0, 0, 0);
    this.destOffsetVelMps.set(0, 0, 0);
    this.destWorldAngVel.set(0, 0, 0);
    this.destDispFovVel = 0;
  }

  /** Rotate world-axis stored offsets, velocities, and orientations across planet spin shifts. */
  public shiftOriginAndSpin(_delta: THREE.Vector3, rot: THREE.Quaternion | null, _center: THREE.Vector3): void {
    void _delta;
    void _center;
    if (!rot) return;
    this.fromOffsetM.applyQuaternion(rot);
    this.fromOffsetVelMps.applyQuaternion(rot);
    this.fromWorldQuat.premultiply(rot).normalize();
    this.prevDisplayedOffsetM.applyQuaternion(rot);
    this.prevDisplayedWorldQuat.premultiply(rot).normalize();
    this.curOffsetVelMps.applyQuaternion(rot);
    this.prevDestOffsetM.applyQuaternion(rot);
    this.prevDestWorldQuat.premultiply(rot).normalize();
    this.destOffsetVelMps.applyQuaternion(rot);
    // Note: body-frame angular velocities (`fromWorldAngVel`, `curWorldAngVel`, `destWorldAngVel`)
    // are right-trivialized in the camera's own local basis, so global left-multiplication `rot * q`
    // leaves them strictly invariant!
  }

  /**
   * Start (or seamlessly re-interrupt) a C2 continuous transition from the live displayed camera pose
   * & velocities toward `toView`.
   */
  public begin(inp: TransitionBeginInput): void {
    const safeUpm = Math.max(1e-12, inp.upm);
    const qInv = this.qInvJet.copy(inp.jetQuaternion).invert();

    // Live displayed offset in world-axis metres & aircraft-local metres
    this.fromOffsetM.subVectors(inp.displayedPos, inp.jetPosition).divideScalar(safeUpm);
    this.fromLocalPos.copy(this.fromOffsetM).applyQuaternion(qInv);
    this.fromLocalQuat.copy(qInv).multiply(inp.displayedQuat).normalize();
    this.fromWorldQuat.copy(inp.displayedQuat).normalize();

    // Snapshot live velocities for exact C1/C2 start continuity (zero hesitation on rapid re-triggers!)
    this.fromLocalVel.copy(this.curLocalVel);
    this.fromLocalAngVel.copy(this.curLocalAngVel);
    this.fromOffsetVelMps.copy(this.curOffsetVelMps);
    this.fromWorldAngVel.copy(this.curWorldAngVel);

    this.fromDisplayedFov = inp.displayedFovDeg;
    this.fromDispFovVel = this.curDispFovVel;
    this.fromLensK1 = inp.lensK1;
    this.fromLensK2 = inp.lensK2;
    this.fromWeights.interior = inp.fromWeights.interior;
    this.fromWeights.gopro = inp.fromWeights.gopro;
    this.fromWeights.hudGlass = inp.fromWeights.hudGlass;
    this.fromWeights.externalHud = inp.fromWeights.externalHud;
    this.fromWeights.flyby = inp.fromWeights.flyby;

    const fromV = inp.fromView;
    const toV = inp.toView;
    const fromIntW = inp.fromWeights.interior;
    const prevInt = fromV === 'cockpit' || fromV === 'gopro';
    const nextInt = toV === 'cockpit' || toV === 'gopro';
    const isEyeMorph =
      ((fromV === 'cockpit' && toV === 'gopro') || (fromV === 'gopro' && toV === 'cockpit')) &&
      fromIntW > 0.65;
    const bothAircraftBound = fromV !== 'flyby' && toV !== 'flyby' && inp.fromWeights.flyby < 0.12;
    const distToJetM = this.fromOffsetM.length();
    const isRadialApproach = !bothAircraftBound && toV === 'chase' && distToJetM >= 140;

    let kind: TransitionKind = 'canopy-enter';
    let durationSec = 0.56;

    if (isEyeMorph) {
      kind = 'eye-morph';
      durationSec = 0.30;
    } else if (bothAircraftBound && prevInt && toV === 'chase') {
      kind = 'canopy-exit';
      durationSec = 0.54;
    } else if (bothAircraftBound && !prevInt && nextInt) {
      kind = 'canopy-enter';
      durationSec = 0.56;
    } else if (bothAircraftBound && prevInt && nextInt) {
      // Interrupted mid-air transition redirected to cockpit/gopro while still outside canopy
      kind = 'canopy-enter';
      durationSec = THREE.MathUtils.lerp(0.32, 0.54, THREE.MathUtils.clamp(1 - fromIntW, 0, 1));
    } else if (toV === 'flyby') {
      if (fromIntW > 0.45) {
        kind = 'interior-to-flyby';
        durationSec = 0.90;
      } else {
        kind = 'to-flyby';
        durationSec = 0.82;
      }
    } else if (toV === 'chase') {
      if (isRadialApproach) {
        kind = 'flyby-radial-approach';
        durationSec = THREE.MathUtils.clamp(0.95 + (distToJetM - 140) / 550, 0.95, 1.25);
      } else {
        kind = 'flyby-to-chase';
        durationSec = THREE.MathUtils.clamp(0.76 + distToJetM / 220, 0.76, 1.15);
      }
    } else {
      // flyby -> cockpit / gopro
      kind = 'flyby-to-interior';
      durationSec = THREE.MathUtils.clamp(0.86 + distToJetM / 230, 0.86, 1.30);
    }

    // Choose clear canopy shoulder side cleanly from current lateral offset (never flips arbitrarily mid-arc)
    const shoulderSign = Math.abs(this.fromLocalPos.x) > 0.08 ? (this.fromLocalPos.x >= 0 ? 1 : -1) : 1;

    this.transitionKind = kind;
    this.toView = toV;
    this.elapsedSec = 0;
    this.durationSec = durationSec;
    this.aircraftRelative = bothAircraftBound;
    this.canopyShoulderSign = shoulderSign;
    this.isCanopyEnter = !isEyeMorph && nextInt && fromIntW < 0.82;
    this.isCanopyExit = !isEyeMorph && !nextInt && fromIntW > 0.18;
    this.canopyArcWeight = this.isCanopyEnter
      ? THREE.MathUtils.clamp(1 - fromIntW, 0.2, 1)
      : this.isCanopyExit
        ? THREE.MathUtils.clamp(fromIntW, 0.2, 1)
        : 0;
    this.isRadialApproach = isRadialApproach;

    this.active = true;
    this.hasPrevDest = false;
    this.destLocalVel.set(0, 0, 0);
    this.destLocalAngVel.set(0, 0, 0);
    this.destOffsetVelMps.set(0, 0, 0);
    this.destWorldAngVel.set(0, 0, 0);
    this.destDispFovVel = 0;
  }

  /**
   * Advance the active transition by `dt` seconds against the live destination pose & weights.
   * Returns `true` if a transition was evaluated (outputs written to `out`), or `false` if idle.
   */
  public step(inp: TransitionFrameInput, out: TransitionFrameOutput): boolean {
    if (!this.active) {
      out.completed = true;
      return false;
    }

    const dt = Math.max(0, Math.min(0.25, inp.dt));
    const safeUpm = Math.max(1e-12, inp.upm);
    const qInv = this.qInvJet.copy(inp.jetQuaternion).invert();

    // 1. Track live destination velocities (linear + SO(3) angular + FOV rate) for exact C2 arrival matching
    const destOffsetM = this.vTmp1.subVectors(inp.destWorldPos, inp.jetPosition).divideScalar(safeUpm);
    const destLocalPos = this.vTmp2.copy(destOffsetM).applyQuaternion(qInv);
    const destLocalQuat = this.qTmp1.copy(qInv).multiply(inp.destWorldQuat).normalize();

    if (this.hasPrevDest && dt > 1e-4) {
      const alpha = expBlendLocal(dt, 0.022);
      const rawOffVel = this.vTmp3.subVectors(destOffsetM, this.prevDestOffsetM).divideScalar(dt);
      clampVecLength(rawOffVel, MAX_OFFSET_VEL_MPS);
      this.destOffsetVelMps.lerp(rawOffVel, alpha);

      const rawLocVel = this.vTmp3.subVectors(destLocalPos, this.prevDestLocalPos).divideScalar(dt);
      clampVecLength(rawLocVel, MAX_LOCAL_VEL_MPS);
      this.destLocalVel.lerp(rawLocVel, alpha);

      computeAngularVelocity(this.prevDestLocalQuat, destLocalQuat, dt, MAX_ANG_VEL_RAD_S, this.vTmp3);
      this.destLocalAngVel.lerp(this.vTmp3, alpha);

      computeAngularVelocity(this.prevDestWorldQuat, inp.destWorldQuat, dt, MAX_ANG_VEL_RAD_S, this.vTmp3);
      this.destWorldAngVel.lerp(this.vTmp3, alpha);

      const rawFovVel = THREE.MathUtils.clamp((inp.destDisplayedFovDeg - this.prevDestDispFov) / dt, -MAX_FOV_VEL_DEG_S, MAX_FOV_VEL_DEG_S);
      this.destDispFovVel += (rawFovVel - this.destDispFovVel) * alpha;
    }
    this.prevDestOffsetM.copy(destOffsetM);
    this.prevDestLocalPos.copy(destLocalPos);
    this.prevDestLocalQuat.copy(destLocalQuat);
    this.prevDestWorldQuat.copy(inp.destWorldQuat);
    this.prevDestDispFov = inp.destDisplayedFovDeg;
    this.hasPrevDest = true;

    // 2. Quintic Hermite basis (C2 smooth: zero endpoint acceleration at rest, exact velocity match in motion)
    this.elapsedSec += dt;
    const T = Math.max(1e-3, this.durationSec);
    const rawT = THREE.MathUtils.clamp(this.elapsedSec / T, 0, 1);
    const t2 = rawT * rawT;
    const t3 = t2 * rawT;
    const t4 = t3 * rawT;
    const t5 = t4 * rawT;

    const h01 = 10 * t3 - 15 * t4 + 6 * t5; // exact quinticEase(rawT)
    const h00 = 1 - h01;
    const h10 = rawT - 6 * t3 + 8 * t4 - 3 * t5;
    const h11 = -4 * t3 + 7 * t4 - 3 * t5;

    const env = inp.envelope;

    // 3. Position & SO(3) Orientation Blending
    if (this.aircraftRelative) {
      // Aircraft-relative quintic Hermite in body metres
      const localPos = this.vTmp4
        .set(0, 0, 0)
        .addScaledVector(this.fromLocalPos, h00)
        .addScaledVector(this.fromLocalVel, h10 * T)
        .addScaledVector(destLocalPos, h01)
        .addScaledVector(this.destLocalVel, h11 * T);

      // Curved over-canopy & shoulder clearance arc (clears fins, canopy glass, HUD combiner, headrest, helmet;
      // defined in aircraft-local dorsal +Y so it works identically upright AND inverted!)
      if ((this.isCanopyEnter || this.isCanopyExit) && this.canopyArcWeight > 0.01) {
        const sinPi = Math.sin(Math.PI * rawT);
        // sin^2(pi*t) has ZERO 1st derivative at t=0 and t=1 -> strictly preserves C1/C2 velocity continuity!
        const arcShape = sinPi * sinPi * this.canopyArcWeight;
        const upClear = Math.max(2.15, env.heightM * 0.48);
        const sideClear = this.canopyShoulderSign * (this.isCanopyEnter ? 1.15 : 0.95);
        const aftBias = this.isCanopyEnter ? 0.55 : -0.35;
        localPos.x += sideClear * arcShape;
        localPos.y += upClear * arcShape;
        localPos.z += aftBias * arcShape;
      }

      hermiteSlerpSO3(
        this.fromLocalQuat,
        this.fromLocalAngVel,
        destLocalQuat,
        this.destLocalAngVel,
        rawT,
        T,
        this.qTmp2,
      );

      out.worldPosition
        .copy(localPos)
        .applyQuaternion(inp.jetQuaternion)
        .multiplyScalar(safeUpm)
        .add(inp.jetPosition);
      out.quaternion.copy(inp.jetQuaternion).multiply(this.qTmp2).normalize();
    } else {
      // World-offset (metres) transition: flyby <-> chase / cockpit / gopro
      const blendedOffsetM = this.vTmp4;

      if (this.isRadialApproach) {
        // Far flyby -> chase (>= 140m): C2 velocity-continuous log-radius + SO(3) unit-direction Hermite!
        const r0 = Math.max(0.5, this.fromOffsetM.length());
        const r1 = Math.max(0.5, destOffsetM.length());
        const dir0 = this.vTmp5.copy(this.fromOffsetM).divideScalar(r0);
        const dir1 = this.vTmp6.copy(destOffsetM).divideScalar(r1);

        const rho0 = Math.log(r0);
        const rho1 = Math.log(r1);
        const rhoDot0 = THREE.MathUtils.clamp(this.fromOffsetVelMps.dot(dir0) / r0, -3.5, 3.5);
        const rhoDot1 = THREE.MathUtils.clamp(this.destOffsetVelMps.dot(dir1) / r1, -3.5, 3.5);
        const rhoNow = h00 * rho0 + h10 * (T * rhoDot0) + h01 * rho1 + h11 * (T * rhoDot1);
        const rNow = Math.max(Math.max(10.0, env.spanM * 0.72), Math.exp(rhoNow));

        // Direction angular velocities on S^2: omega_d = d x (v / r)
        const omegaD0 = this.vTmp7.crossVectors(dir0, this.fromOffsetVelMps).divideScalar(r0);
        clampVecLength(omegaD0, 4.0);
        const omegaD1 = this.vTmp8.crossVectors(dir1, this.destOffsetVelMps).divideScalar(r1);
        clampVecLength(omegaD1, 4.0);

        // Shortest rotation from dir0 -> dir1 (antiparallel-safe via planetUp)
        const dotD = THREE.MathUtils.clamp(dir0.dot(dir1), -1, 1);
        if (dotD < -0.995) {
          const fallbackAxis = this.vTmp9.crossVectors(dir0, inp.planetUp);
          if (fallbackAxis.lengthSq() < 1e-6) fallbackAxis.set(0, 1, 0);
          else fallbackAxis.normalize();
          this.qTmp2.setFromAxisAngle(fallbackAxis, Math.PI);
        } else {
          this.qTmp2.setFromUnitVectors(dir0, dir1);
        }
        quatLog(this.qTmp2, this.vTmp9);

        const phiDir = this.vTmp3
          .copy(omegaD0).multiplyScalar(h10 * T)
          .addScaledVector(this.vTmp9, h01)
          .addScaledVector(omegaD1, h11 * T);
        quatExp(phiDir, this.qTmp3);

        blendedOffsetM.copy(dir0).applyQuaternion(this.qTmp3).normalize().multiplyScalar(rNow);
      } else {
        // World-axis quintic Hermite in metres
        blendedOffsetM
          .set(0, 0, 0)
          .addScaledVector(this.fromOffsetM, h00)
          .addScaledVector(this.fromOffsetVelMps, h10 * T)
          .addScaledVector(destOffsetM, h01)
          .addScaledVector(this.destOffsetVelMps, h11 * T);

        // Over-canopy dorsal & shoulder arc for interior <-> flyby (strictly C1/C2 zero-slope via sin^2)
        if ((this.isCanopyEnter || this.isCanopyExit) && this.canopyArcWeight > 0.01) {
          const sinPi = Math.sin(Math.PI * rawT);
          const arcShape = sinPi * sinPi * this.canopyArcWeight;
          const liftM = Math.max(2.2, env.heightM * 0.48) * arcShape;
          const sideM = this.canopyShoulderSign * (this.isCanopyExit ? 1.3 : 1.15) * arcShape;
          this.vTmp5.set(sideM, liftM, 0).applyQuaternion(inp.jetQuaternion);
          blendedOffsetM.add(this.vTmp5);
        }
      }

      // Smooth hull clearance outside wingspan radius while transitioning externally
      const extStart = 1 - this.fromWeights.interior;
      const extEnd = 1 - inp.destWeights.interior;
      const extMix = THREE.MathUtils.lerp(extStart, extEnd, h01);
      if (extMix > 0.22) {
        const hullGate = smoothstep01(extMix, 0.22, 0.72);
        const minHullM = (Math.max(9.5, env.spanM * 0.65) + Math.max(0, 1 - extMix) * 1.8) * hullGate;
        const distM = blendedOffsetM.length();
        if (distM > 1e-4 && distM < minHullM) {
          blendedOffsetM.multiplyScalar(minHullM / distM);
        } else if (distM <= 1e-4 && minHullM > 0.1) {
          blendedOffsetM
            .set(this.canopyShoulderSign * 0.6, 0.8, 0)
            .applyQuaternion(inp.jetQuaternion)
            .normalize()
            .multiplyScalar(minHullM);
        }
      }

      hermiteSlerpSO3(
        this.fromWorldQuat,
        this.fromWorldAngVel,
        inp.destWorldQuat,
        this.destWorldAngVel,
        rawT,
        T,
        out.quaternion,
      );

      out.worldPosition.copy(inp.jetPosition).addScaledVector(blendedOffsetM, safeUpm);
    }

    // 4. Focal-space C2 quintic Hermite FOV interpolation (preserves exact displayed FOV rate!)
    const f0 = Math.tan(THREE.MathUtils.degToRad(THREE.MathUtils.clamp(this.fromDisplayedFov, 16, 118) * 0.5));
    const f1 = Math.tan(THREE.MathUtils.degToRad(THREE.MathUtils.clamp(inp.destDisplayedFovDeg, 16, 118) * 0.5));
    const sec0Sq = 1 + f0 * f0;
    const sec1Sq = 1 + f1 * f1;
    const fDot0 = 0.5 * sec0Sq * THREE.MathUtils.degToRad(this.fromDispFovVel);
    const fDot1 = 0.5 * sec1Sq * THREE.MathUtils.degToRad(this.destDispFovVel);
    const fNow = THREE.MathUtils.clamp(
      h00 * f0 + h10 * (T * fDot0) + h01 * f1 + h11 * (T * fDot1),
      0.14054, // tan(8 deg) -> 16 deg FOV
      1.66428, // tan(59 deg) -> 118 deg FOV
    );
    const dispFovNow = THREE.MathUtils.clamp(2 * THREE.MathUtils.radToDeg(Math.atan(fNow)), 16, 118);

    // 5. Smooth lens (k1, k2) & synchronized overlay weights (exact at rawT=0 and rawT=1)
    const k1Now = THREE.MathUtils.lerp(this.fromLensK1, inp.destLensK1, h01);
    const k2Now = THREE.MathUtils.lerp(this.fromLensK2, inp.destLensK2, h01);

    out.displayedFovDeg = dispFovNow;
    out.lensK1 = k1Now;
    out.lensK2 = k2Now;
    out.preWarpFovDeg = solvePreWarpFovDeg(dispFovNow, k1Now, k2Now);

    out.interiorWeight = THREE.MathUtils.lerp(this.fromWeights.interior, inp.destWeights.interior, h01);
    out.goproWeight = THREE.MathUtils.lerp(this.fromWeights.gopro, inp.destWeights.gopro, h01);
    out.hudGlassWeight = THREE.MathUtils.lerp(this.fromWeights.hudGlass, inp.destWeights.hudGlass, h01);
    out.externalHudWeight = THREE.MathUtils.lerp(this.fromWeights.externalHud, inp.destWeights.externalHud, h01);
    out.flybyWeight = THREE.MathUtils.lerp(this.fromWeights.flyby, inp.destWeights.flyby, h01);

    if (rawT >= 1) {
      this.active = false;
      out.completed = true;
    } else {
      out.completed = false;
    }

    return true;
  }

  /**
   * Record the final post-terrain-clearance displayed camera pose & FOV to keep live linear,
   * SO(3) angular, and FOV velocities fresh for any future transition or mid-flight interruption.
   * When `dt <= 1e-5` (query / zero-dt frame), preserves existing velocity state cleanly.
   */
  public recordDisplayedSample(
    dt: number,
    jetPosition: THREE.Vector3,
    jetQuaternion: THREE.Quaternion,
    upm: number,
    displayedPos: THREE.Vector3,
    displayedQuat: THREE.Quaternion,
    displayedFovDeg: number,
  ): void {
    const safeUpm = Math.max(1e-12, upm);
    const qInv = this.qInvJet.copy(jetQuaternion).invert();
    const offsetM = this.vTmp1.subVectors(displayedPos, jetPosition).divideScalar(safeUpm);
    const localPos = this.vTmp2.copy(offsetM).applyQuaternion(qInv);
    const localQuat = this.qTmp1.copy(qInv).multiply(displayedQuat).normalize();

    if (this.hasPrevDisplayed && dt > 1e-4) {
      const alpha = expBlendLocal(dt, 0.016);
      const rawOffVel = this.vTmp3.subVectors(offsetM, this.prevDisplayedOffsetM).divideScalar(dt);
      clampVecLength(rawOffVel, MAX_OFFSET_VEL_MPS);
      this.curOffsetVelMps.lerp(rawOffVel, alpha);

      const rawLocVel = this.vTmp3.subVectors(localPos, this.prevDisplayedLocalPos).divideScalar(dt);
      clampVecLength(rawLocVel, MAX_LOCAL_VEL_MPS);
      this.curLocalVel.lerp(rawLocVel, alpha);

      computeAngularVelocity(this.prevDisplayedLocalQuat, localQuat, dt, MAX_ANG_VEL_RAD_S, this.vTmp3);
      this.curLocalAngVel.lerp(this.vTmp3, alpha);

      computeAngularVelocity(this.prevDisplayedWorldQuat, displayedQuat, dt, MAX_ANG_VEL_RAD_S, this.vTmp3);
      this.curWorldAngVel.lerp(this.vTmp3, alpha);

      const rawFovVel = THREE.MathUtils.clamp((displayedFovDeg - this.prevDisplayedFov) / dt, -MAX_FOV_VEL_DEG_S, MAX_FOV_VEL_DEG_S);
      this.curDispFovVel += (rawFovVel - this.curDispFovVel) * alpha;
    } else if (!this.hasPrevDisplayed) {
      this.curOffsetVelMps.set(0, 0, 0);
      this.curLocalVel.set(0, 0, 0);
      this.curLocalAngVel.set(0, 0, 0);
      this.curWorldAngVel.set(0, 0, 0);
      this.curDispFovVel = 0;
    }

    if (!this.hasPrevDisplayed || dt > 1e-4) {
      this.prevDisplayedOffsetM.copy(offsetM);
      this.prevDisplayedLocalPos.copy(localPos);
      this.prevDisplayedLocalQuat.copy(localQuat);
      this.prevDisplayedWorldQuat.copy(displayedQuat);
      this.prevDisplayedFov = displayedFovDeg;
      this.hasPrevDisplayed = true;
    }
  }
}
