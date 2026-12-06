import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  FlightCameraController,
  computeContinuousTangentBasis,
  computeFovBoostFactor,
  computeResponsiveFovDeg,
  computeSphericalHorizonMetrics,
  lerpFocalFovDeg,
  stepCriticallyDamped,
  type FlightCameraUpdateContext,
} from '../flight/FlightCamera';

const KM_PER_UNIT_EARTH = 2657;
const UPM_EARTH = 1 / (KM_PER_UNIT_EARTH * 1000);
const EARTH_RADIUS_UNITS = 6378.137 / KM_PER_UNIT_EARTH;

function makeBaseContext(overrides: Partial<FlightCameraUpdateContext> = {}): FlightCameraUpdateContext {
  const jetPos = new THREE.Vector3(0, EARTH_RADIUS_UNITS + 0.012 / KM_PER_UNIT_EARTH * 1000, 0);
  // 12 km altitude above (0, R, 0) moving forward along -Z with +Y up
  jetPos.set(0, EARTH_RADIUS_UNITS + 12 / KM_PER_UNIT_EARTH, 0);
  return {
    dt: 1 / 60,
    timeSec: 1.0,
    aspect: 16 / 9,
    upm: UPM_EARTH,
    kmPerUnit: KM_PER_UNIT_EARTH,
    airDensity: 0.31,
    speedMps: 270,
    mach: 0.92,
    gLoad: 1.0,
    aoaDeg: 2.0,
    aosDeg: 0,
    throttle: 0.65,
    boosting: false,
    afterburnerStage: 0,
    airbrakeActive: false,
    buffetFactor: 0.05,
    cobraT: -1,
    fbwMode: 'norm',
    shakeInput: 0,
    vibration: 0.3,
    jetPosition: jetPos,
    jetQuaternion: new THREE.Quaternion(),
    jetVelocity: new THREE.Vector3(0, 0, -270 * UPM_EARTH),
    jetRates: new THREE.Vector3(0, 0, 0),
    jetLengthM: 14.1,
    eyeLocal: new THREE.Vector3(0, 0.56, -4.62),
    goproMountLocal: new THREE.Vector3(0.04, 0.68, -4.56),
    nearestCenter: new THREE.Vector3(0, 0, 0),
    nearestRadius: EARTH_RADIUS_UNITS,
    hasHorizon: true,
    planetUp: new THREE.Vector3(0, 1, 0),
    sampleSurfaceRadius: () => EARTH_RADIUS_UNITS,
    lookTarget: new THREE.Vector2(0, 0),
    lookDragging: false,
    mouseHeadActive: false,
    lastHeadMoveMs: 0,
    nowMs: 1000,
    insideFovTarget: 76,
    chaseDistTarget: 17,
    cutsceneActive: false,
    landingActive: false,
    ...overrides,
  };
}

describe('FlightCameraController overhaul invariants', () => {
  it('rolls continuously through 90, 180, 270, and 360 deg without 0.25-rad head snap and holds inverted attitude', () => {
    const cam = new FlightCameraController();
    cam.view = 'cockpit';
    const ctx = makeBaseContext();
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
    cam.update(ctx);

    const rollRateRadPerSec = 3.8; // Exceeds old 0.25 rad threshold against 14/s lag
    const dt = 1 / 60;
    const prevQ = new THREE.Quaternion().copy(cam.state.quaternion);
    let maxFrameStepDeg = 0;

    // Roll full 360 degrees cleanly
    const totalSteps = Math.round((Math.PI * 2) / (rollRateRadPerSec * dt));
    const qStep = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, -1), rollRateRadPerSec * dt);
    for (let i = 0; i < totalSteps; i++) {
      ctx.timeSec += dt;
      ctx.jetQuaternion.multiply(qStep).normalize();
      cam.update({ ...ctx, dt });
      const stepDeg = THREE.MathUtils.radToDeg(prevQ.angleTo(cam.state.quaternion));
      maxFrameStepDeg = Math.max(maxFrameStepDeg, stepDeg);
      prevQ.copy(cam.state.quaternion);
    }

    // Old 0.25-rad snap produced >20 deg jumps; continuous neck spring must stay close to theoretical 3.8 rad/s * dt = 3.63 deg/frame
    expect(maxFrameStepDeg).toBeLessThan(5.0);

    // Hold sustained 180-deg inverted flight for 2 seconds and confirm Earth stays above canopy (camUp · planetUp < -0.9)
    ctx.jetQuaternion.setFromAxisAngle(new THREE.Vector3(0, 0, -1), Math.PI);
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
    for (let i = 0; i < 120; i++) {
      ctx.timeSec += dt;
      const st = cam.update({ ...ctx, dt });
      const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(st.quaternion);
      expect(camUp.dot(ctx.planetUp)).toBeLessThan(-0.9);
    }
  });

  it('supports GoPro horizon lock leveling horizon while FPV mode preserves full inversion', () => {
    const cam = new FlightCameraController();
    cam.view = 'gopro';
    const ctx = makeBaseContext();
    ctx.jetQuaternion.setFromAxisAngle(new THREE.Vector3(0, 0, -1), Math.PI * 0.75); // 135 deg bank
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);

    // FPV roll follows aircraft bank cleanly
    cam.goproRollMode = 'fpv';
    let st = cam.update(ctx);
    const camUpFpv = new THREE.Vector3(0, 1, 0).applyQuaternion(st.quaternion);
    expect(camUpFpv.dot(ctx.planetUp)).toBeLessThan(-0.5);

    // Horizon lock levels camera up toward planetUp continuously
    cam.toggleGoProHorizonLock();
    for (let i = 0; i < 60; i++) {
      st = cam.update({ ...ctx, timeSec: ctx.timeSec + 1 / 60 });
    }
    const camUpHl = new THREE.Vector3(0, 1, 0).applyQuaternion(st.quaternion);
    expect(camUpHl.dot(ctx.planetUp)).toBeGreaterThan(0.92);
  });

  it('never pushes cockpit camera out above the canopy when resting on landing gear (runway clearance)', () => {
    const cam = new FlightCameraController();
    cam.view = 'cockpit';
    const ctx = makeBaseContext({
      speedMps: 0,
      mach: 0,
      airDensity: 1.225,
      jetVelocity: new THREE.Vector3(0, 0, 0),
    });
    // Place jet root 2.25 m above surface (gear-down touchdown), eye is 0.56 m above root = 2.81 m AGL (< 5 m exterior floor!)
    ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + (0.00225 / KM_PER_UNIT_EARTH), 0);
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);

    const st = cam.update(ctx);
    const expectedEyeM = ctx.eyeLocal.length();
    const actualDistM = st.worldPosition.distanceTo(ctx.jetPosition) / ctx.upm;
    expect(actualDistM).toBeCloseTo(expectedEyeM, 1);

    const camAglM = (st.worldPosition.length() - EARTH_RADIUS_UNITS) * KM_PER_UNIT_EARTH * 1000;
    expect(camAglM).toBeGreaterThan(2.5);
    expect(camAglM).toBeLessThan(3.1);
  });

  it('preserves inverted roll when chase camera avoids ridges and handles tailslide (-180 deg velocity)', () => {
    const cam = new FlightCameraController();
    cam.view = 'chase';
    const ctx = makeBaseContext({
      // High ridge directly beneath aircraft while inverted
      sampleSurfaceRadius: () => EARTH_RADIUS_UNITS + (0.011 / KM_PER_UNIT_EARTH),
    });
    ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + (0.014 / KM_PER_UNIT_EARTH), 0);
    ctx.jetQuaternion.setFromAxisAngle(new THREE.Vector3(0, 0, -1), Math.PI); // upside down
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);

    let st = cam.update(ctx);
    const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(st.quaternion);
    // Inverted chase avoids ground collision WITHOUT flipping upright!
    expect(camUp.dot(ctx.planetUp)).toBeLessThan(-0.7);
    const surfR = ctx.sampleSurfaceRadius(st.worldPosition);
    expect(st.worldPosition.length()).toBeGreaterThanOrEqual(surfR + (0.004 / KM_PER_UNIT_EARTH));

    // Extreme high-AoA / -180 deg opposite velocity vector (tailslide) produces zero NaNs or jumps
    st = cam.update({
      ...ctx,
      aoaDeg: 179,
      jetVelocity: new THREE.Vector3(0, 0, 180 * UPM_EARTH),
    });
    expect(Number.isFinite(st.quaternion.x)).toBe(true);
    expect(Number.isFinite(st.worldPosition.y)).toBe(true);
  });

  it('keeps mode transitions live against rolling aircraft, interruptible mid-way, and free of helmet-on-chase glitches', () => {
    const cam = new FlightCameraController();
    cam.view = 'cockpit';
    const ctx = makeBaseContext();
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
    cam.update(ctx);

    // Switch cockpit -> chase while banking continuously
    const dt = 1 / 60;
    const rollStep = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, -1), 1.6 * dt);
    cam.setView('chase', ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
    expect(cam.isTransitioning).toBe(true);

    let midState = cam.update(ctx);
    for (let i = 0; i < 14; i++) {
      ctx.timeSec += dt;
      ctx.jetQuaternion.multiply(rollStep).normalize();
      midState = cam.update({ ...ctx, dt });
      // Helmet NEVER leaks onto cockpit->chase transition!
      expect(midState.helmetWeight).toBe(0);
    }

    // Re-target mid-transition cleanly toward GoPro with zero orientation jump
    const prevQ = midState.quaternion.clone();
    cam.setView('gopro', ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
    const afterRetarget = cam.update({ ...ctx, dt });
    expect(THREE.MathUtils.radToDeg(prevQ.angleTo(afterRetarget.quaternion))).toBeLessThan(3.0);

    // Finish GoPro transition (0.56s > 36 frames at 60 FPS) and confirm helmet + projection settle to 1
    for (let i = 0; i < 36; i++) {
      ctx.timeSec += dt;
      ctx.jetQuaternion.multiply(rollStep).normalize();
      midState = cam.update({ ...ctx, dt });
    }
    expect(midState.goproWeight).toBeCloseTo(1, 3);
    expect(midState.helmetWeight).toBeCloseTo(1, 3);
    expect(midState.crewHeadVisible).toBe(false);
    expect(midState.pilotBodyVisible).toBe(false);
    expect(midState.overlayNear).toBeCloseTo(0.02, 4);

    // Far flyby handoff triggers clean intentional cut rather than flying through terrain
    ctx.jetPosition.add(new THREE.Vector3(0, 0, -10)); // normal movement
    cam.setView('flyby', ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
    const cutFrame = cam.update({ ...ctx, dt });
    expect(cutFrame.isCut).toBe(true);
    expect(cutFrame.helmetWeight).toBe(0);
    expect(cutFrame.pilotBodyVisible).toBe(true);
  });

  it('bounds tan-space FOV without vacuum Mach blowup and remains consistent across 30/60/120 FPS & hitches', () => {
    // Vacuum Mach safety: 7,800 m/s in space with zero air must NOT trigger Mach=23 FOV explosion!
    const boostVac = computeFovBoostFactor({
      airDensity: 0,
      mach: 0,
      speedMps: 7800,
      boosting: true,
      afterburnerStage: 0,
    });
    expect(boostVac).toBeLessThan(1.14);

    const orbFov = computeResponsiveFovDeg(76, boostVac, 16 / 9, 108);
    expect(orbFov).toBeLessThan(88);

    // Focal-space interpolation halfway between 50 deg and 100 deg uses tan(half), not average degrees (75)
    const midFocal = lerpFocalFovDeg(50, 100, 0.5);
    expect(midFocal).toBeGreaterThan(75);
    expect(midFocal).toBeLessThan(85);

    // Spherical horizon math sanity check at 100 km LEO over Earth
    const hDiag = computeSphericalHorizonMetrics(6371, 100, 76);
    expect(hDiag.horizonDistanceKm).toBeCloseTo(Math.sqrt(2 * 6371 * 100 + 100 * 100), 3);
    expect(hDiag.dipAngleDeg).toBeGreaterThan(9.5);
    expect(hDiag.dipAngleDeg).toBeLessThan(10.5);

    // Analytical spring invariance across 30 FPS vs 120 FPS & long-frame resilience
    const stepTotal = (dt: number, steps: number): number => {
      let x = 0;
      let v = 0;
      for (let i = 0; i < steps; i++) [x, v] = stepCriticallyDamped(x, v, 1.0, 0.08, dt);
      return x;
    };
    const at30 = stepTotal(1 / 30, 6); // 0.2s
    const at120 = stepTotal(1 / 120, 24); // 0.2s
    expect(Math.abs(at30 - at120)).toBeLessThan(0.02);

    const [afterHitch, velHitch] = stepCriticallyDamped(0, 0, 1.0, 0.08, 0.25);
    expect(afterHitch).toBeLessThanOrEqual(1.01);
    expect(afterHitch).toBeGreaterThan(0.85);
    expect(Number.isFinite(velHitch)).toBe(true);
  });

  it('maintains continuous tangent basis near poles and rotates flyby anchors during planet spin', () => {
    const prevUp = new THREE.Vector3(0, 1, 0.05).normalize();
    const pole = new THREE.Vector3(0, 1, 0);
    const north = new THREE.Vector3();
    const east = new THREE.Vector3();
    const prevNorth = new THREE.Vector3(0, 0, -1);

    // Cross almost exact north pole cleanly without degenerate zero vector
    const nearPoleUp = new THREE.Vector3(0, 1, 1e-6).normalize();
    computeContinuousTangentBasis(nearPoleUp, pole, prevUp, prevNorth, north, east);
    expect(north.length()).toBeCloseTo(1, 5);
    expect(east.length()).toBeCloseTo(1, 5);
    expect(Math.abs(north.dot(nearPoleUp))).toBeLessThan(1e-5);

    // Verify shiftOriginAndSpin translates and rotates active flyby anchor cleanly
    const cam = new FlightCameraController();
    cam.view = 'flyby';
    const ctx = makeBaseContext();
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
    const before = cam.update(ctx).worldPosition.clone();
    const rot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.1);
    const center = new THREE.Vector3(0, 0, 0);
    cam.shiftOriginAndSpin(new THREE.Vector3(0, 0, 0), rot, center);
    const expected = before.clone().applyQuaternion(rot);
    expect(cam.state.worldPosition.distanceTo(expected)).toBeLessThan(1e-6);
  });
});
