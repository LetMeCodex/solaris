/**
 * Deterministic, critically-damped biological pilot eye & head kinematics model.
 *
 * Models natural human vestibular and ocular anticipation in fighter flight:
 *  - Smooth look-into-turn anticipation (head yaw leads bank angle & roll rate into cloud walls/turns).
 *  - Buoyant horizon-weighted counter-roll on gentle banks transitioning to natural head lean on steep banks.
 *  - High-G spinal compression & helmet settle (+G drops head smoothly, -G lifts slightly) with strict
 *    cockpit/HUD clearance bounds.
 *  - Subtle living respiratory micro-sway (attenuated under high G, disabled under reduced-motion).
 *  - Damped organic neck aero-buffet / runway rumble (never harsh high-frequency robotic jitter).
 *
 * Zero per-frame heap allocations; bit-for-bit deterministic for identical input sequences.
 */

export interface PilotHeadMotionInput {
  /** Current aircraft bank angle in radians (+ right wing down). */
  bankRad: number;
  /** Roll angular velocity in rad/s (+ rolling right). */
  rollRate: number;
  /** Pitch angular velocity in rad/s (+ pitching nose up). */
  pitchRate: number;
  /** Normal load factor in G (1.0 = level 1G flight). */
  gLoad: number;
  /** Normalized aerodynamic stall/transonic buffet or runway rumble [0..1]. */
  buffet: number;
  /** Weight-on-wheels flag (switches to subtle runway scan & ground roll suspension feel). */
  onGround: boolean;
  /** Volumetric cloud immersion factor [0..1] (enhances subtle cloud-wall lean & soft turbulence). */
  cloudInside: number;
  /** Frame step in seconds. */
  dt: number;
  /** Optional forward speed in m/s (modulates ground-roll suspension frequency). */
  speedMps?: number;
  /** Optional angle of attack in degrees (adds gentle nose-high look-over-glareshield bias). */
  aoaDeg?: number;
  /** Accessibility flag: attenuates breathing & buffet motion cleanly while preserving turn anticipation. */
  reducedMotion?: boolean;
}

export interface PilotHeadOffsetLocal {
  /** Lateral shift in metres (+X right). */
  x: number;
  /** Vertical shift in metres (+Y up). */
  y: number;
  /** Longitudinal shift in metres (+Z aft / -Z forward). */
  z: number;
}

export interface PilotHeadPose {
  /** Local-frame head translation offset relative to nominal eyepoint (metres). */
  readonly offsetPosLocal: Readonly<PilotHeadOffsetLocal>;
  /** Biological gaze anticipation yaw in radians (+ looking right into a right turn). */
  readonly lookYawRad: number;
  /** Biological gaze anticipation pitch in radians (+ looking up through top of canopy in a pull). */
  readonly lookPitchRad: number;
  /** Buoyant vestibular head roll in radians (+ tilting right). */
  readonly headRollRad: number;
}

interface SpringState {
  value: number;
  velocity: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Exact Game Programming Gems 4 critically-damped spring integrator.
 * Unconditionally stable across 30/60/120+ FPS without overshoot or ringing.
 */
function stepSpring(s: SpringState, target: number, smoothTimeSec: number, dt: number): number {
  if (dt <= 0) return s.value;
  const tau = Math.max(1e-4, smoothTimeSec);
  const omega = 2.0 / tau;
  const x = omega * dt;
  const exp = 1.0 / (1.0 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = s.value - target;
  const temp = (s.velocity + omega * change) * dt;
  s.velocity = (s.velocity - omega * temp) * exp;
  s.value = target + (change + temp) * exp;
  return s.value;
}

export class PilotHeadMotion {
  private readonly posX: SpringState = { value: 0, velocity: 0 };
  private readonly posY: SpringState = { value: 0, velocity: 0 };
  private readonly posZ: SpringState = { value: 0, velocity: 0 };
  private readonly yaw: SpringState = { value: 0, velocity: 0 };
  private readonly pitch: SpringState = { value: 0, velocity: 0 };
  private readonly roll: SpringState = { value: 0, velocity: 0 };
  private readonly buffetEnv: SpringState = { value: 0, velocity: 0 };

  private phaseSec = 0;

  // Pre-allocated mutable backing object exposed as Readonly<PilotHeadPose> (zero GC per frame)
  private readonly offsetBacking: PilotHeadOffsetLocal = { x: 0, y: 0, z: 0 };
  private readonly poseBacking: {
    offsetPosLocal: PilotHeadOffsetLocal;
    lookYawRad: number;
    lookPitchRad: number;
    headRollRad: number;
  } = {
    offsetPosLocal: this.offsetBacking,
    lookYawRad: 0,
    lookPitchRad: 0,
    headRollRad: 0,
  };

  /** Reset all spring states and breathing phase to neutral rest pose. */
  public reset(): void {
    this.posX.value = 0;
    this.posX.velocity = 0;
    this.posY.value = 0;
    this.posY.velocity = 0;
    this.posZ.value = 0;
    this.posZ.velocity = 0;
    this.yaw.value = 0;
    this.yaw.velocity = 0;
    this.pitch.value = 0;
    this.pitch.velocity = 0;
    this.roll.value = 0;
    this.roll.velocity = 0;
    this.buffetEnv.value = 0;
    this.buffetEnv.velocity = 0;
    this.phaseSec = 0;
    this.offsetBacking.x = 0;
    this.offsetBacking.y = 0;
    this.offsetBacking.z = 0;
    this.poseBacking.lookYawRad = 0;
    this.poseBacking.lookPitchRad = 0;
    this.poseBacking.headRollRad = 0;
  }

  /** Advance the biological head/eye model by `input.dt` seconds and return the updated pose. */
  public step(input: PilotHeadMotionInput): PilotHeadPose {
    const dt = clamp(Number.isFinite(input.dt) ? input.dt : 0, 0, 0.1);
    const bankRad = Number.isFinite(input.bankRad) ? input.bankRad : 0;
    const rollRate = clamp(Number.isFinite(input.rollRate) ? input.rollRate : 0, -6, 6);
    const pitchRate = clamp(Number.isFinite(input.pitchRate) ? input.pitchRate : 0, -4, 4);
    const gLoad = clamp(Number.isFinite(input.gLoad) ? input.gLoad : 1, -4, 12);
    const buffet = clamp(Number.isFinite(input.buffet) ? input.buffet : 0, 0, 1);
    const cloudInside = clamp(Number.isFinite(input.cloudInside) ? input.cloudInside : 0, 0, 1);
    const aoaDeg = clamp(Number.isFinite(input.aoaDeg ?? 0) ? (input.aoaDeg ?? 0) : 0, -25, 90);
    const speedMps = Math.max(0, Number.isFinite(input.speedMps ?? 0) ? (input.speedMps ?? 0) : 0);
    const motionScale = input.reducedMotion ? 0.25 : 1.0;

    this.phaseSec += dt;

    // 1. Look-into-turn anticipation (smoothly leads roll rate & sustained bank into cloud walls/turns)
    const sinBank = Math.sin(clamp(bankRad, -Math.PI * 0.5, Math.PI * 0.5));
    const groundFactor = input.onGround ? 0.18 : 1.0;
    const cloudLeanBoost = 1.0 + 0.18 * cloudInside;
    const targetYaw =
      clamp(sinBank * 0.145 + rollRate * 0.068, -0.24, 0.24) * groundFactor * cloudLeanBoost;

    // 2. Pitch anticipation: look subtly "up through the canopy" in high-G pulls & high-AoA approaches
    const gExcess = Math.max(0, gLoad - 1.35);
    const aoaLift = input.onGround ? 0 : clamp((aoaDeg - 8) * 0.0024, 0, 0.045);
    const targetPitch =
      clamp(pitchRate * 0.095 + gExcess * 0.011 + aoaLift, -0.09, 0.14) * groundFactor;

    // 3. Buoyant vestibular head roll:
    //    Gentle banks -> soft horizon-stabilizing counter-roll (~-18% of bank);
    //    Steep cloud-skimming banks -> gentle compliant lean with roll-rate lag so motion feels liquid.
    const counterRoll = -sinBank * 0.115 * (1.0 - 0.35 * Math.abs(sinBank));
    const rollLag = -clamp(rollRate * 0.032, -0.065, 0.065);
    const targetRoll = clamp((counterRoll + rollLag) * groundFactor, -0.14, 0.14);

    // 4. Head translation in cockpit local frame (strictly bounded to avoid canopy/HUD clipping)
    //    - Lateral lean subtly shifts toward the inside of a turn / resists roll inertia
    const targetX = clamp(
      (-sinBank * 0.014 - rollRate * 0.008) * groundFactor * motionScale,
      -0.024,
      0.024,
    );
    //    - G-load spinal compression: +G settles pilot smoothly down; -G lifts gently
    const gDelta = gLoad - 1.0;
    const gVertical =
      gDelta >= 0
        ? -Math.min(0.032, gDelta * 0.0038 + gDelta * gDelta * 0.00018)
        : Math.min(0.014, -gDelta * 0.0045);
    const targetY = clamp(gVertical * motionScale, -0.034, 0.016);
    //    - Longitudinal settle: mild aft press under high G / slight lean-forward scanning clouds
    const targetZ = clamp(
      (Math.max(0, gDelta) * 0.0022 - cloudInside * 0.006) * motionScale,
      -0.014,
      0.02,
    );

    // Critically damped spring response (natural human neck time constants ~0.22–0.38 s)
    const sx = stepSpring(this.posX, targetX, 0.28, dt);
    const sy = stepSpring(this.posY, targetY, 0.24, dt);
    const sz = stepSpring(this.posZ, targetZ, 0.32, dt);
    const sYaw = stepSpring(this.yaw, targetYaw, 0.30, dt);
    const sPitch = stepSpring(this.pitch, targetPitch, 0.26, dt);
    const sRoll = stepSpring(this.roll, targetRoll, 0.34, dt);

    // 5. Natural breathing micro-sway (0.22 Hz chest cycle, fades out under high G or reduced motion)
    const breathAmp = input.reducedMotion ? 0 : clamp(1 - gExcess * 0.22, 0.15, 1.0);
    const breathY = Math.sin(this.phaseSec * 1.38) * 0.0022 * breathAmp;
    const breathX = Math.sin(this.phaseSec * 0.82 + 0.9) * 0.0012 * breathAmp;
    const breathPitch = Math.cos(this.phaseSec * 1.38) * 0.0022 * breathAmp;

    // 6. Damped organic neck aero-buffet / cloud turbulence / runway suspension rumble
    const groundRoll = input.onGround ? clamp(speedMps / 75, 0, 1) * 0.38 : 0;
    const cloudTurb = cloudInside * 0.22;
    const rawBuffet = clamp(buffet + groundRoll + cloudTurb, 0, 1);
    const smoothBuf = stepSpring(this.buffetEnv, rawBuffet, 0.14, dt);
    const bufScale = input.reducedMotion ? 0 : smoothBuf;

    // Low-frequency damped neck harmonics (~5.2 Hz & ~8.7 Hz, never harsh 40+ Hz buzz)
    const t = this.phaseSec;
    const nY = (Math.sin(t * 32.7) * 0.62 + Math.sin(t * 54.3 + 1.1) * 0.38) * 0.0042 * bufScale;
    const nX = (Math.cos(t * 27.1 + 0.4) * 0.65 + Math.sin(t * 47.9) * 0.35) * 0.0030 * bufScale;
    const nRoll = (Math.sin(t * 23.4 + 2.0) * 0.7 + Math.cos(t * 41.2) * 0.3) * 0.0055 * bufScale;
    const nPitch = (Math.cos(t * 29.8) * 0.65 + Math.sin(t * 51.1) * 0.35) * 0.0045 * bufScale;

    this.offsetBacking.x = clamp(sx + breathX + nX, -0.032, 0.032);
    this.offsetBacking.y = clamp(sy + breathY + nY, -0.040, 0.022);
    this.offsetBacking.z = clamp(sz, -0.018, 0.024);
    this.poseBacking.lookYawRad = clamp(sYaw, -0.28, 0.28);
    this.poseBacking.lookPitchRad = clamp(sPitch + breathPitch + nPitch, -0.14, 0.18);
    this.poseBacking.headRollRad = clamp(sRoll + nRoll, -0.18, 0.18);

    return this.poseBacking;
  }

  /** Current pose without advancing time. */
  public get pose(): PilotHeadPose {
    return this.poseBacking;
  }
}
