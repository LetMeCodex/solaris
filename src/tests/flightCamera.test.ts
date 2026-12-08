import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  FlightCameraController,
  computeContinuousTangentBasis,
  computeFovBoostFactor,
  computeResponsiveFovDeg,
  computeSphericalHorizonMetrics,
  defaultAirframeEnvelope,
  evaluateChaseEnvelopeProjection,
  lerpFocalFovDeg,
  stepCriticallyDamped,
  type ChaseFramingMetrics,
  type FlightCameraUpdateContext,
  type HudSafeRect,
} from '../flight/FlightCamera';
import {
  checkLensMonotonicityAndParity,
  computeRectangularLensParams,
  solveDisplayedCenterFovDeg,
  solvePreWarpFovDeg,
  warpOutputNdcToSceneNdc,
  warpSceneNdcToOutputNdc,
  type FlightLensStyle,
  type GoProLensMode,
} from '../flight/LensOptics';
import { tacticalExclusionZones } from '../flight/TacticalHud';
import type { JetAirframeId, JetView } from '../flight/JetTelemetry';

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

    // * -> flyby transition sweeps continuously without unrequested cut, staying outside hull & above terrain
    ctx.jetPosition.add(new THREE.Vector3(0, 0, -10));
    cam.setView('flyby', ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
    const firstFlyby = cam.update({ ...ctx, dt });
    expect(firstFlyby.isCut).toBe(false);
    expect(firstFlyby.helmetWeight).toBeLessThan(1.0);
    for (let i = 0; i < 65; i++) {
      ctx.timeSec += dt;
      ctx.jetPosition.add(new THREE.Vector3(0, 0, -4));
      cam.update({ ...ctx, dt });
    }
    expect(cam.isTransitioning).toBe(false);
    expect(cam.state.helmetWeight).toBe(0);
    expect(cam.state.pilotBodyVisible).toBe(true);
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

  it('frames full Su-30MKK silhouette without bottom clipping or HUD corner overlap across 16:9, 21:9, and 9:16', () => {
    const hudZones1280: readonly HudSafeRect[] = [
      { x0: 0.002, y0: 0.755, x1: 0.295, y1: 0.967 },
      { x0: 0.708, y0: 0.675, x1: 1.0, y1: 0.967 },
    ];
    const su30Env = defaultAirframeEnvelope('su30', 22.6);
    const gripenEnv = defaultAirframeEnvelope('gripen', 14.1);

    for (const aspect of [16 / 9, 21 / 9, 9 / 16]) {
      const cam = new FlightCameraController();
      cam.view = 'chase';
      const ctx = makeBaseContext({
        aspect,
        mach: 0.83,
        speedMps: 244,
        airframeEnvelope: su30Env,
        jetLengthM: su30Env.lengthM,
        hudExclusions: hudZones1280,
      });
      cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
      let st = cam.update({ ...ctx, dt: 1 / 60 });
      for (let i = 0; i < 45; i++) {
        ctx.timeSec += 1 / 60;
        st = cam.update({ ...ctx, dt: 1 / 60 });
      }

      const qInv = ctx.jetQuaternion.clone().invert();
      const camLocalPos = st.worldPosition.clone().sub(ctx.jetPosition).divideScalar(ctx.upm).applyQuaternion(qInv);
      const camLocalInvQuat = qInv.clone().multiply(st.quaternion).invert();
      const metrics: ChaseFramingMetrics = {
        minSx: 0, maxSx: 0, minSy: 0, maxSy: 0,
        widthFrac: 0, heightFrac: 0, centerSy: 0,
        bottomClearanceFrac: 0, topClearanceFrac: 0, hudOverlap: 0, behindCamera: false,
      };
      evaluateChaseEnvelopeProjection({
        envelope: su30Env,
        gearDown: false,
        camLocalPos,
        camLocalInvQuat,
        preWarpFovDeg: st.preWarpFovDeg,
        aspect,
        lensK1: st.lensK1,
        lensK2: st.lensK2,
        hudExclusions: hudZones1280,
        out: metrics,
      });

      expect(metrics.behindCamera).toBe(false);
      expect(metrics.minSx).toBeGreaterThan(0.04);
      expect(metrics.maxSx).toBeLessThan(0.96);
      expect(metrics.minSy).toBeGreaterThan(0.08);
      expect(metrics.bottomClearanceFrac).toBeGreaterThanOrEqual(0.065);
      expect(metrics.centerSy).toBeGreaterThan(0.46);
      expect(metrics.centerSy).toBeLessThan(0.65);
      expect(metrics.hudOverlap).toBeLessThan(0.015);
      if (aspect >= 1.3) {
        expect(metrics.widthFrac).toBeGreaterThanOrEqual(0.40);
        expect(metrics.widthFrac).toBeLessThanOrEqual(0.62);
      }
    }

    // Airframe switch Su-30 -> Gripen preserves chaseZoomScale=1 while adapting camera arm proportionally
    const camSu = new FlightCameraController();
    const ctxSu = makeBaseContext({ airframeEnvelope: su30Env, jetLengthM: su30Env.lengthM });
    camSu.resetToPose(ctxSu.jetPosition, ctxSu.jetQuaternion, ctxSu.planetUp);
    const stSu = camSu.update(ctxSu);

    const camGr = new FlightCameraController();
    const ctxGr = makeBaseContext({ airframeEnvelope: gripenEnv, jetLengthM: gripenEnv.lengthM });
    camGr.resetToPose(ctxGr.jetPosition, ctxGr.jetQuaternion, ctxGr.planetUp);
    const stGr = camGr.update(ctxGr);
    expect(stSu.chaseDistM).toBeGreaterThan(stGr.chaseDistM * 1.25);
  });

  it('delivers rectangular wide-angle corner curvature across all 4 modes, 16:9/21:9/9:16 aspects, & linear opt-out', () => {
    const modes: readonly JetView[] = ['chase', 'cockpit', 'gopro', 'flyby'];
    const aspects = [16 / 9, 21 / 9, 9 / 16];

    for (const view of modes) {
      for (const aspect of aspects) {
        const w = { chase: 0, cockpit: 0, gopro: 0, flyby: 0, [view]: 1 };
        const p = computeRectangularLensParams(w, 'superview', 'wide', 35);
        expect(p.k1).toBeGreaterThan(0);
        expect(p.k2).toBeGreaterThan(0);

        // Corners map strictly to scene corners (100% canvas fill, zero black border)
        const cornerScene = warpOutputNdcToSceneNdc(1, 1, aspect, p.k1, p.k2);
        expect(cornerScene[0]).toBeCloseTo(1, 6);
        expect(cornerScene[1]).toBeCloseTo(1, 6);

        // Straight horizontal top-quarter line (sceneY = 0.60) bows toward perimeter vs center
        const midOut = warpSceneNdcToOutputNdc(0, 0.6, aspect, p.k1, p.k2);
        const edgeOut = warpSceneNdcToOutputNdc(0.85, 0.6, aspect, p.k1, p.k2);
        expect(midOut[1] - edgeOut[1]).toBeGreaterThan(0.03);

        // CPU <-> GPU polynomial inverse roundtrip accurate to < 1e-6 everywhere
        for (const [ox, oy] of [[0.3, -0.4], [-0.82, 0.74], [0.95, -0.92]]) {
          const s = warpOutputNdcToSceneNdc(ox, oy, aspect, p.k1, p.k2);
          const round = warpSceneNdcToOutputNdc(s[0], s[1], aspect, p.k1, p.k2);
          expect(round[0]).toBeCloseTo(ox, 6);
          expect(round[1]).toBeCloseTo(oy, 6);
        }

        // PreWarp & DisplayedCenter FOV inversion matches
        const pre = solvePreWarpFovDeg(54, p.k1, p.k2);
        expect(solveDisplayedCenterFovDeg(pre, p.k1, p.k2)).toBeCloseTo(54, 4);
      }
    }

    // Rectilinear 'linear' comfort mode yields exact identity warp across all views
    const lin = computeRectangularLensParams({ chase: 1, cockpit: 0, gopro: 0, flyby: 0 }, 'superview', 'linear', 50);
    expect(lin.k1).toBe(0);
    expect(lin.k2).toBe(0);
    expect(warpOutputNdcToSceneNdc(0.5, -0.7, 16 / 9, lin.k1, lin.k2)).toEqual([0.5, -0.7]);
  });

  it('keeps all 12 directed mode transitions velocity-continuous, hull-clear, & terrain-safe', () => {
    const views: readonly JetView[] = ['chase', 'cockpit', 'gopro', 'flyby'];
    const dt = 1 / 60;
    const su30Env = defaultAirframeEnvelope('su30', 22.6);

    for (const fromV of views) {
      for (const toV of views) {
        if (fromV === toV) continue;
        const cam = new FlightCameraController();
        cam.view = fromV;
        const ctx = makeBaseContext({
          airframeEnvelope: su30Env,
          jetLengthM: su30Env.lengthM,
          speedMps: 240,
        });
        ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + 0.08 / KM_PER_UNIT_EARTH, 0);
        ctx.jetVelocity.set(0, 0, -240 * UPM_EARTH);
        cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
        for (let i = 0; i < 20; i++) {
          ctx.timeSec += dt;
          ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
          cam.update({ ...ctx, dt });
        }

        const before = cam.state.worldPosition.clone();
        cam.setView(toV, ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
        for (let i = 0; i < 85; i++) {
          ctx.timeSec += dt;
          ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
          const st = cam.update({ ...ctx, dt });
          expect(st.isCut).toBe(false);
          expect(Number.isFinite(st.worldPosition.x)).toBe(true);
          expect(Number.isFinite(st.quaternion.x)).toBe(true);
          expect(Number.isFinite(st.preWarpFovDeg)).toBe(true);
          // External phase must stay outside cockpit seat / fuselage minimum clearance
          if (st.interiorWeight < 0.2) {
            expect(st.worldPosition.distanceTo(ctx.jetPosition) / ctx.upm).toBeGreaterThan(7.5);
          }
          // Immediate step check on frame 1 (no multi-km jump!)
          if (i === 0) {
            const stepM = st.worldPosition.distanceTo(before) / ctx.upm;
            expect(stepM).toBeLessThan(12);
          }
        }
        expect(cam.view).toBe(toV);
      }
    }
  });

  it('keeps a moving orbital jet in shot at multiple world scales and during fly-by entry and exit', () => {
    for (const kmPerUnit of [KM_PER_UNIT_EARTH, 1e6]) {
      const upm = 0.001 / kmPerUnit;
      const ctx = makeBaseContext({
        kmPerUnit, upm, airDensity: 0, speedMps: 7800, nearestCenter: null, hasHorizon: false,
        jetVelocity: new THREE.Vector3(0, 0, -7800 * upm),
      });
      const cam = new FlightCameraController();
      cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
      cam.update(ctx);
      const sight = new THREE.Vector3();
      const inverse = new THREE.Quaternion();
      for (const view of ['flyby', 'chase'] as const) {
        cam.setView(view, ctx.jetPosition, ctx.jetQuaternion, upm);
        for (let i = 0; i < 240; i++) {
          ctx.jetPosition.addScaledVector(ctx.jetVelocity, ctx.dt);
          ctx.timeSec += ctx.dt;
          const st = cam.update(ctx);
          sight.subVectors(ctx.jetPosition, st.worldPosition).divideScalar(upm);
          expect(sight.length()).toBeLessThan(150);
          if (view === 'flyby' && !cam.isTransitioning) {
            sight.applyQuaternion(inverse.copy(st.quaternion).invert());
            const halfHeight = -sight.z * Math.tan(THREE.MathUtils.degToRad(st.displayedFovDeg / 2));
            expect(Math.abs(sight.x)).toBeLessThan(halfHeight * ctx.aspect * 0.65);
            expect(Math.abs(sight.y)).toBeLessThan(halfHeight * 0.65);
          }
        }
      }
    }
  });

  it('starts interrupted blends from the displayed lens and fly-by weight', () => {
    const ctx = makeBaseContext();
    const cam = new FlightCameraController();
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
    cam.update(ctx);
    for (const view of ['flyby', 'gopro', 'cockpit', 'chase'] as const) {
      const { lensK1, lensK2, flybyWeight } = cam.state;
      cam.setView(view, ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
      const next = cam.update({ ...ctx, dt: 0 });
      expect(next.lensK1).toBeCloseTo(lensK1, 9);
      expect(next.lensK2).toBeCloseTo(lensK2, 9);
      expect(next.flybyWeight).toBeCloseTo(flybyWeight, 9);
      for (let i = 0; i < 12; i++) cam.update(ctx);
    }
  });

  it('classifies CarX fly-by maneuver situations deterministically & preserves LOS terrain clearance', () => {
    const dt = 1 / 60;
    const runPass = (cobraT: number, ratesZ: number): { sit: string; minAglM: number; maxStepDeg: number } => {
      const cam = new FlightCameraController();
      cam.view = 'flyby';
      cam.setFlybySeed(1337);
      const ridgeSurface = EARTH_RADIUS_UNITS + 0.05 / KM_PER_UNIT_EARTH;
      const ctx = makeBaseContext({
        cobraT,
        aoaDeg: cobraT >= 0 ? 58 : 4,
        jetRates: new THREE.Vector3(0, 0, ratesZ),
        sampleSurfaceRadius: () => ridgeSurface,
      });
      ctx.jetPosition.set(0, ridgeSurface + 0.08 / KM_PER_UNIT_EARTH, 0);
      cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
      const prevQ = cam.update({ ...ctx, dt }).quaternion.clone();
      let minAglM = Infinity;
      let maxStepDeg = 0;
      for (let i = 0; i < 180; i++) {
        ctx.timeSec += dt;
        ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
        const st = cam.update({ ...ctx, dt });
        const aglM = (st.worldPosition.length() - ridgeSurface) * KM_PER_UNIT_EARTH * 1000;
        minAglM = Math.min(minAglM, aglM);
        maxStepDeg = Math.max(maxStepDeg, THREE.MathUtils.radToDeg(prevQ.angleTo(st.quaternion)));
        prevQ.copy(st.quaternion);
      }
      return { sit: cam.state.flybySituation, minAglM, maxStepDeg };
    };

    const cobraRes = runPass(0.5, 0);
    expect(cobraRes.sit).toBe('cobra-high-aoa');
    expect(cobraRes.minAglM).toBeGreaterThan(8);
    expect(cobraRes.maxStepDeg).toBeLessThan(3.5);

    const rollRes = runPass(-1, 1.4);
    expect(rollRes.sit).toBe('roll-stunt');
    expect(rollRes.minAglM).toBeGreaterThan(8);
  });

  it('frames su30, gripen, and kestrel with ordinary default HUD exclusions across 16:9, 21:9, and portrait (gear up & down)', () => {
    const viewports: ReadonlyArray<{ name: string; w: number; h: number }> = [
      { name: '16:9', w: 1280, h: 720 },
      { name: '21:9', w: 1680, h: 720 },
      { name: 'portrait-0.56', w: 540, h: 960 },
    ];
    const airframes: ReadonlyArray<{ id: JetAirframeId; len: number }> = [
      { id: 'su30', len: 22.6 },
      { id: 'gripen', len: 14.1 },
      { id: 'kestrel', len: 14.0 },
    ];
    const dt = 1 / 60;

    for (const vp of viewports) {
      const aspect = vp.w / vp.h;
      const rawZones = tacticalExclusionZones(vp.w, vp.h, 24, 0, false);
      const hudExclusions: HudSafeRect[] = rawZones.slice(0, 2).map((z) => ({
        x0: THREE.MathUtils.clamp(z.l / vp.w, 0, 1),
        y0: THREE.MathUtils.clamp(z.t / vp.h, 0, 1),
        x1: THREE.MathUtils.clamp(z.r / vp.w, 0, 1),
        y1: THREE.MathUtils.clamp(z.b / vp.h, 0, 1),
      }));

      for (const af of airframes) {
        const env = defaultAirframeEnvelope(af.id, af.len);
        for (const gearDown of [false, true]) {
          const cam = new FlightCameraController();
          cam.view = 'chase';
          const ctx = makeBaseContext({
            aspect,
            mach: 0.83,
            speedMps: 244,
            airframeEnvelope: env,
            jetLengthM: env.lengthM,
            gearDown,
            hudExclusions,
          });
          cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
          let st = cam.update({ ...ctx, dt });
          for (let i = 0; i < 65; i++) {
            ctx.timeSec += dt;
            st = cam.update({ ...ctx, dt });
          }

          const qInv = ctx.jetQuaternion.clone().invert();
          const camLocalPos = st.worldPosition.clone().sub(ctx.jetPosition).divideScalar(ctx.upm).applyQuaternion(qInv);
          const camLocalInvQuat = qInv.clone().multiply(st.quaternion).invert();
          const metrics: ChaseFramingMetrics = {
            minSx: 0, maxSx: 0, minSy: 0, maxSy: 0,
            widthFrac: 0, heightFrac: 0, centerSy: 0,
            bottomClearanceFrac: 0, topClearanceFrac: 0, hudOverlap: 0, behindCamera: false,
          };
          // Exact raw panel overlap check (hudMarginFrac = 0)
          evaluateChaseEnvelopeProjection({
            envelope: env,
            gearDown,
            camLocalPos,
            camLocalInvQuat,
            preWarpFovDeg: st.preWarpFovDeg,
            aspect,
            lensK1: st.lensK1,
            lensK2: st.lensK2,
            hudExclusions,
            hudMarginFrac: 0,
            out: metrics,
          });

          expect(metrics.behindCamera, `${vp.name} ${af.id} gear=${gearDown}`).toBe(false);
          expect(metrics.minSx, `${vp.name} ${af.id} gear=${gearDown}`).toBeGreaterThanOrEqual(0.04);
          expect(metrics.maxSx, `${vp.name} ${af.id} gear=${gearDown}`).toBeLessThanOrEqual(0.96);
          expect(metrics.maxSy, `${vp.name} ${af.id} gear=${gearDown}`).toBeLessThanOrEqual(0.935);
          expect(metrics.centerSy, `${vp.name} ${af.id} gear=${gearDown}`).toBeGreaterThanOrEqual(0.42);
          expect(metrics.centerSy, `${vp.name} ${af.id} gear=${gearDown}`).toBeLessThanOrEqual(0.68);
          expect(metrics.hudOverlap, `${vp.name} ${af.id} gear=${gearDown}`).toBe(0);
          if (aspect >= 1.3) {
            expect(metrics.widthFrac, `${vp.name} ${af.id} gear=${gearDown}`).toBeGreaterThanOrEqual(0.32);
            expect(metrics.widthFrac, `${vp.name} ${af.id} gear=${gearDown}`).toBeLessThanOrEqual(0.66);
          } else {
            expect(metrics.widthFrac, `${vp.name} ${af.id} gear=${gearDown}`).toBeGreaterThanOrEqual(0.30);
            expect(metrics.widthFrac, `${vp.name} ${af.id} gear=${gearDown}`).toBeLessThanOrEqual(0.76);
          }
        }
      }
    }
  });

  it('predictively frames rapid roll (2.8 rad/s) without wingtip clipping, HUD overlap, or zoom pumping', () => {
    const dt = 1 / 60;
    const rawZones = tacticalExclusionZones(1280, 720, 24, 0, false);
    const hudExclusions: HudSafeRect[] = rawZones.slice(0, 2).map((z) => ({
      x0: THREE.MathUtils.clamp(z.l / 1280, 0, 1),
      y0: THREE.MathUtils.clamp(z.t / 720, 0, 1),
      x1: THREE.MathUtils.clamp(z.r / 1280, 0, 1),
      y1: THREE.MathUtils.clamp(z.b / 720, 0, 1),
    }));
    const su30Env = defaultAirframeEnvelope('su30', 22.6);
    const cam = new FlightCameraController();
    cam.view = 'chase';
    const ctx = makeBaseContext({
      aspect: 16 / 9,
      mach: 0.83,
      speedMps: 244,
      airframeEnvelope: su30Env,
      jetLengthM: su30Env.lengthM,
      hudExclusions,
    });
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
    for (let i = 0; i < 45; i++) {
      ctx.timeSec += dt;
      cam.update({ ...ctx, dt });
    }

    const rollRate = 2.8;
    const rollStep = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), rollRate * dt);
    const distHistory: number[] = [];
    let maxFrameDistDelta = 0;
    let prevDist = cam.state.chaseDistM;
    const qInv = new THREE.Quaternion();
    const camLocalPos = new THREE.Vector3();
    const camLocalInvQuat = new THREE.Quaternion();
    const metrics: ChaseFramingMetrics = {
      minSx: 0, maxSx: 0, minSy: 0, maxSy: 0,
      widthFrac: 0, heightFrac: 0, centerSy: 0,
      bottomClearanceFrac: 0, topClearanceFrac: 0, hudOverlap: 0, behindCamera: false,
    };

    for (let i = 0; i < 90; i++) {
      ctx.timeSec += dt;
      ctx.jetQuaternion.multiply(rollStep).normalize();
      ctx.jetRates.set(0, 0, rollRate);
      const st = cam.update({ ...ctx, dt });

      qInv.copy(ctx.jetQuaternion).invert();
      camLocalPos.copy(st.worldPosition).sub(ctx.jetPosition).divideScalar(ctx.upm).applyQuaternion(qInv);
      camLocalInvQuat.copy(qInv).multiply(st.quaternion).invert();
      evaluateChaseEnvelopeProjection({
        envelope: su30Env,
        gearDown: false,
        camLocalPos,
        camLocalInvQuat,
        preWarpFovDeg: st.preWarpFovDeg,
        aspect: ctx.aspect,
        lensK1: st.lensK1,
        lensK2: st.lensK2,
        hudExclusions,
        hudMarginFrac: 0,
        out: metrics,
      });

      expect(metrics.behindCamera).toBe(false);
      expect(metrics.minSx).toBeGreaterThan(0.02);
      expect(metrics.maxSx).toBeLessThan(0.98);
      expect(metrics.maxSy).toBeLessThan(0.95);
      expect(metrics.hudOverlap).toBeLessThan(0.02);

      const dDelta = Math.abs(st.chaseDistM - prevDist);
      maxFrameDistDelta = Math.max(maxFrameDistDelta, dDelta);
      prevDist = st.chaseDistM;
      distHistory.push(st.chaseDistM);
    }

    // No violent zoom pumping or runaway overshoot during sustained roll
    expect(maxFrameDistDelta).toBeLessThan(1.5);
    let signFlips = 0;
    let prevSlope = 0;
    for (let i = 1; i < distHistory.length; i++) {
      const slope = distHistory[i] - distHistory[i - 1];
      if (Math.abs(slope) > 0.08) {
        if (prevSlope !== 0 && Math.sign(slope) !== Math.sign(prevSlope)) signFlips++;
        prevSlope = slope;
      }
    }
    expect(signFlips).toBeLessThanOrEqual(4);
  });

  it('holds Williams 43 m AGL ridge terrain clearance, keeps aft nozzles in frame, and recovers without bounce', () => {
    const dt = 1 / 60;
    const su30Env = defaultAirframeEnvelope('su30', 22.6);
    const baseTerrainM = 2050; // ~Williams, AZ plateau elevation
    const ridgePeakM = 2088; // rising ridge right under the 43 m AGL corridor

    // Jet moves along -Z at 244 m/s: flat -> rising ridge -> descending ridge -> flat
    const ridgeHeightAtZ = (zUnits: number): number => {
      const distM = -zUnits / UPM_EARTH;
      if (distM < 200 || distM > 1400) return baseTerrainM;
      const u = (distM - 200) / 1200;
      const bump = Math.sin(Math.PI * u);
      return baseTerrainM + (ridgePeakM - baseTerrainM) * bump * bump;
    };

    const cam = new FlightCameraController();
    cam.view = 'chase';
    const rawZones = tacticalExclusionZones(1280, 720, 24, 0, false);
    const hudExclusions: HudSafeRect[] = rawZones.slice(0, 2).map((z) => ({
      x0: THREE.MathUtils.clamp(z.l / 1280, 0, 1),
      y0: THREE.MathUtils.clamp(z.t / 720, 0, 1),
      x1: THREE.MathUtils.clamp(z.r / 1280, 0, 1),
      y1: THREE.MathUtils.clamp(z.b / 720, 0, 1),
    }));

    const ctx = makeBaseContext({
      aspect: 16 / 9,
      mach: 0.83,
      speedMps: 244,
      airframeEnvelope: su30Env,
      jetLengthM: su30Env.lengthM,
      hudExclusions,
      sampleSurfaceRadius: (pt) => EARTH_RADIUS_UNITS + (ridgeHeightAtZ(pt.z) / 1000) / KM_PER_UNIT_EARTH,
    });
    // Start at ~43 m AGL above base plateau
    ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + ((baseTerrainM + 43) / 1000) / KM_PER_UNIT_EARTH, 0);
    ctx.jetVelocity.set(0, 0, -244 * UPM_EARTH);
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);

    let minCamAglM = Infinity;
    let maxNozzleSy = 0;
    const postRidgeClearances: number[] = [];

    // Fly 10 seconds: 0..0.8s flat, 0.8..5.7s ridge climb/crest/descent, 5.7..10s flat recovery
    for (let i = 0; i < 600; i++) {
      ctx.timeSec += dt;
      ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
      const localGroundM = ridgeHeightAtZ(ctx.jetPosition.z);
      // Maintain 43 m AGL terrain-following contour over the ridge
      ctx.jetPosition.y = EARTH_RADIUS_UNITS + ((localGroundM + 43) / 1000) / KM_PER_UNIT_EARTH;

      const st = cam.update({ ...ctx, dt });
      const camSurfR = ctx.sampleSurfaceRadius(st.worldPosition);
      const camAglM = (st.worldPosition.length() - camSurfR) * KM_PER_UNIT_EARTH * 1000;
      minCamAglM = Math.min(minCamAglM, camAglM);

      const m = cam.getLastChaseMetrics();
      expect(m.behindCamera).toBe(false);
      maxNozzleSy = Math.max(maxNozzleSy, m.maxSy);

      if (i >= 360) {
        postRidgeClearances.push(camAglM);
      }
    }

    expect(minCamAglM).toBeGreaterThanOrEqual(4.2);
    expect(maxNozzleSy).toBeLessThanOrEqual(0.94);

    // Recovery after clearing ridge must settle smoothly with zero bounce/oscillation
    const settledSlice = postRidgeClearances.slice(-90);
    const minSettled = Math.min(...settledSlice);
    const maxSettled = Math.max(...settledSlice);
    expect(maxSettled - minSettled).toBeLessThan(1.2);
  });

  it('verifies 4-corner rectangular lens monotonicity, corner fidelity, and CPU/GLSL parity across styles, modes, aspects, & blends', () => {
    const aspects = [16 / 9, 21 / 9, 9 / 16];
    const styles: readonly FlightLensStyle[] = ['wide', 'subtle', 'linear'];
    const goproModes: readonly GoProLensMode[] = ['superview', 'wide', 'linear'];
    const weightSets = [
      { chase: 1, cockpit: 0, gopro: 0, flyby: 0 },
      { chase: 0, cockpit: 1, gopro: 0, flyby: 0 },
      { chase: 0, cockpit: 0, gopro: 1, flyby: 0 },
      { chase: 0, cockpit: 0, gopro: 0, flyby: 1 },
      { chase: 0.5, cockpit: 0.5, gopro: 0, flyby: 0 },
      { chase: 0, cockpit: 0.35, gopro: 0.65, flyby: 0 },
      { chase: 0.25, cockpit: 0, gopro: 0.25, flyby: 0.5 },
    ];

    for (const aspect of aspects) {
      for (const style of styles) {
        for (const gm of goproModes) {
          for (const w of weightSets) {
            for (const flybyDist of [25, 180]) {
              const p = computeRectangularLensParams(w, gm, style, flybyDist);
              const report = checkLensMonotonicityAndParity(aspect, p.k1, p.k2);
              expect(report.monotonic).toBe(true);
              expect(report.minRadialSlope).toBeGreaterThan(0);
              expect(report.allInBounds).toBe(true);
              expect(report.maxCornerErr).toBeLessThan(1e-6);
              expect(report.maxRoundTripErr).toBeLessThan(1e-5);
              expect(report.maxGlslFormulaErr).toBeLessThan(1e-12);
            }
          }
        }
      }
    }
  });

  it('keeps all 12 directed transitions continuous under mid-roll, inverted, low-AGL, and rapid C interruptions', () => {
    const views: readonly JetView[] = ['chase', 'cockpit', 'gopro', 'flyby'];
    const dt = 1 / 60;
    const su30Env = defaultAirframeEnvelope('su30', 22.6);

    const scenarios: ReadonlyArray<{ name: string; initRollRad: number; rollRate: number; aglM: number }> = [
      { name: 'steady', initRollRad: 0, rollRate: 0, aglM: 80 },
      { name: 'mid-roll', initRollRad: 0.8, rollRate: 1.8, aglM: 90 },
      { name: 'inverted', initRollRad: Math.PI, rollRate: 0, aglM: 120 },
      { name: 'low-agl', initRollRad: 0.25, rollRate: 0.5, aglM: 32 },
    ];

    for (const sc of scenarios) {
      const rollStep = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, -1), sc.rollRate * dt);
      for (const fromV of views) {
        for (const toV of views) {
          if (fromV === toV) continue;
          const cam = new FlightCameraController();
          cam.view = fromV;
          const ctx = makeBaseContext({
            airframeEnvelope: su30Env,
            jetLengthM: su30Env.lengthM,
            speedMps: 244,
            mach: 0.83,
          });
          ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + (sc.aglM / 1000) / KM_PER_UNIT_EARTH, 0);
          ctx.jetQuaternion.setFromAxisAngle(new THREE.Vector3(0, 0, -1), sc.initRollRad);
          ctx.jetVelocity.set(0, 0, -244 * UPM_EARTH);
          ctx.jetRates.set(0, 0, sc.rollRate);
          cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);

          for (let i = 0; i < 18; i++) {
            ctx.timeSec += dt;
            ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
            if (sc.rollRate !== 0) ctx.jetQuaternion.multiply(rollStep).normalize();
            cam.update({ ...ctx, dt });
          }

          const prevPos = cam.state.worldPosition.clone();
          const prevQuat = cam.state.quaternion.clone();
          cam.setView(toV, ctx.jetPosition, ctx.jetQuaternion, ctx.upm);

          for (let i = 0; i < 75; i++) {
            ctx.timeSec += dt;
            ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
            if (sc.rollRate !== 0) ctx.jetQuaternion.multiply(rollStep).normalize();
            const st = cam.update({ ...ctx, dt });

            expect(st.isCut, `${sc.name} ${fromV}->${toV} f=${i}`).toBe(false);
            expect(Number.isFinite(st.worldPosition.x)).toBe(true);
            expect(Number.isFinite(st.quaternion.x)).toBe(true);

            // Frame-1 continuity: zero teleport in position or orientation
            if (i === 0) {
              const stepM = st.worldPosition.distanceTo(prevPos) / ctx.upm;
              const angDeg = THREE.MathUtils.radToDeg(prevQuat.angleTo(st.quaternion));
              expect(stepM, `${sc.name} ${fromV}->${toV} frame1 stepM`).toBeLessThan(12);
              expect(angDeg, `${sc.name} ${fromV}->${toV} frame1 angDeg`).toBeLessThan(8.5);
            }
            // Zero underground dip
            const camAglM = (st.worldPosition.length() - EARTH_RADIUS_UNITS) * KM_PER_UNIT_EARTH * 1000;
            expect(camAglM, `${sc.name} ${fromV}->${toV} f=${i} underground`).toBeGreaterThan(0.25);

            // Hull clearance when exterior
            if (st.interiorWeight < 0.15) {
              expect(st.worldPosition.distanceTo(ctx.jetPosition) / ctx.upm).toBeGreaterThan(6.5);
            }
            prevPos.copy(st.worldPosition);
            prevQuat.copy(st.quaternion);
          }
          expect(cam.view).toBe(toV);
        }
      }
    }

    // Rapid repeated `C` interruptions at t = 0.08 s, 0.16 s, 0.25 s
    const cam = new FlightCameraController();
    cam.view = 'chase';
    const ctx = makeBaseContext({
      airframeEnvelope: su30Env,
      jetLengthM: su30Env.lengthM,
      speedMps: 244,
    });
    ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + 0.08 / KM_PER_UNIT_EARTH, 0);
    ctx.jetVelocity.set(0, 0, -244 * UPM_EARTH);
    cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
    for (let i = 0; i < 15; i++) {
      ctx.timeSec += dt;
      ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
      cam.update({ ...ctx, dt });
    }

    const interruptSchedule: ReadonlyArray<{ frame: number; view: JetView }> = [
      { frame: 0, view: 'cockpit' },
      { frame: Math.round(0.08 / dt), view: 'gopro' },
      { frame: Math.round(0.16 / dt), view: 'flyby' },
      { frame: Math.round(0.25 / dt), view: 'chase' },
    ];
    let prevPos = cam.state.worldPosition.clone();
    let prevQuat = cam.state.quaternion.clone();
    for (let f = 0; f < 90; f++) {
      for (const ev of interruptSchedule) {
        if (ev.frame === f) {
          cam.setView(ev.view, ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
        }
      }
      ctx.timeSec += dt;
      ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
      const st = cam.update({ ...ctx, dt });
      expect(st.isCut).toBe(false);
      const stepM = st.worldPosition.distanceTo(prevPos) / ctx.upm;
      const angDeg = THREE.MathUtils.radToDeg(prevQuat.angleTo(st.quaternion));
      expect(stepM, `rapid C frame ${f}`).toBeLessThan(15);
      expect(angDeg, `rapid C frame ${f}`).toBeLessThan(12);
      prevPos = st.worldPosition.clone();
      prevQuat = st.quaternion.clone();
    }
    expect(cam.view).toBe('chase');
    expect(cam.isTransitioning).toBe(false);
  });

  it('proves CarX fly-by seeded determinism, 22s 4-beat progression, bounded Mach 0.83 slew, swept-path LOS terrain guard, and zero Frame-1 interior teleport', () => {
    const dt = 1 / 60;
    const su30Env = defaultAirframeEnvelope('su30', 22.6);

    const simulate22s = (seed: number) => {
      const cam = new FlightCameraController();
      cam.view = 'flyby';
      cam.setFlybySeed(seed);
      const ctx = makeBaseContext({
        airframeEnvelope: su30Env,
        jetLengthM: su30Env.lengthM,
        speedMps: 244,
        mach: 0.83,
      });
      ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + 0.12 / KM_PER_UNIT_EARTH, 0);
      ctx.jetVelocity.set(0, 0, -244 * UPM_EARTH);
      cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
      const prevQ = cam.update({ ...ctx, dt }).quaternion.clone();

      const beats = new Set<string>();
      const samplePositions: THREE.Vector3[] = [];
      let maxFrameAngDeg = 0;

      for (let i = 0; i < 22 * 60; i++) {
        ctx.timeSec += dt;
        ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
        const st = cam.update({ ...ctx, dt });
        beats.add(st.flybyBeatName);
        const stepDeg = THREE.MathUtils.radToDeg(prevQ.angleTo(st.quaternion));
        maxFrameAngDeg = Math.max(maxFrameAngDeg, stepDeg);
        prevQ.copy(st.quaternion);
        if (i % 120 === 0) samplePositions.push(st.worldPosition.clone());
      }
      return { beats: [...beats], maxFrameAngDeg, samplePositions };
    };

    const runA = simulate22s(2026);
    const runB = simulate22s(2026);

    // Seeded determinism
    expect(runA.beats).toEqual(runB.beats);
    expect(runA.samplePositions.length).toBe(runB.samplePositions.length);
    for (let i = 0; i < runA.samplePositions.length; i++) {
      expect(runA.samplePositions[i].distanceTo(runB.samplePositions[i])).toBeLessThan(1e-9);
    }

    // CarX 4-beat progression over 22 s
    expect(runA.beats.length).toBeGreaterThanOrEqual(4);

    // Peak angular slew bounded cleanly at Mach 0.83 closest approach (<= 145 deg/s = 2.42 deg/frame)
    expect(runA.maxFrameAngDeg).toBeLessThan(3.0);

    // Swept-path + 5-pt LOS terrain clearance over rising ridge
    const ridgeCam = new FlightCameraController();
    ridgeCam.view = 'flyby';
    ridgeCam.setFlybySeed(1337);
    const ridgeHeightAtZ = (zUnits: number): number => {
      const distM = -zUnits / UPM_EARTH;
      if (distM < 150 || distM > 1200) return 0;
      const u = (distM - 150) / 1050;
      return 65 * Math.sin(Math.PI * u);
    };
    const ridgeCtx = makeBaseContext({
      airframeEnvelope: su30Env,
      jetLengthM: su30Env.lengthM,
      speedMps: 244,
      mach: 0.83,
      sampleSurfaceRadius: (pt) => EARTH_RADIUS_UNITS + (ridgeHeightAtZ(pt.z) / 1000) / KM_PER_UNIT_EARTH,
    });
    ridgeCtx.jetPosition.set(0, EARTH_RADIUS_UNITS + 0.095 / KM_PER_UNIT_EARTH, 0);
    ridgeCtx.jetVelocity.set(0, 0, -244 * UPM_EARTH);
    ridgeCam.resetToPose(ridgeCtx.jetPosition, ridgeCtx.jetQuaternion, ridgeCtx.planetUp);
    let minFlybyAglM = Infinity;
    for (let i = 0; i < 300; i++) {
      ridgeCtx.timeSec += dt;
      ridgeCtx.jetPosition.addScaledVector(ridgeCtx.jetVelocity, dt);
      const localRidgeM = ridgeHeightAtZ(ridgeCtx.jetPosition.z);
      ridgeCtx.jetPosition.y = EARTH_RADIUS_UNITS + ((localRidgeM + 48) / 1000) / KM_PER_UNIT_EARTH;
      const st = ridgeCam.update({ ...ridgeCtx, dt });
      const surfR = ridgeCtx.sampleSurfaceRadius(st.worldPosition);
      const aglM = (st.worldPosition.length() - surfR) * KM_PER_UNIT_EARTH * 1000;
      minFlybyAglM = Math.min(minFlybyAglM, aglM);
    }
    expect(minFlybyAglM).toBeGreaterThan(5.0);

    // ZERO Frame-1 teleport on cockpit -> flyby and gopro -> flyby
    for (const startView of ['cockpit', 'gopro'] as const) {
      const cam = new FlightCameraController();
      cam.view = startView;
      const ctx = makeBaseContext({
        airframeEnvelope: su30Env,
        jetLengthM: su30Env.lengthM,
        speedMps: 244,
        mach: 0.83,
      });
      ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + 0.12 / KM_PER_UNIT_EARTH, 0);
      ctx.jetVelocity.set(0, 0, -244 * UPM_EARTH);
      cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);
      for (let i = 0; i < 15; i++) {
        ctx.timeSec += dt;
        ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
        cam.update({ ...ctx, dt });
      }
      const beforePos = cam.state.worldPosition.clone();
      const beforeQuat = cam.state.quaternion.clone();
      cam.setView('flyby', ctx.jetPosition, ctx.jetQuaternion, ctx.upm);
      ctx.timeSec += dt;
      ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
      const st1 = cam.update({ ...ctx, dt });
      expect(st1.isCut).toBe(false);
      const stepM = st1.worldPosition.distanceTo(beforePos) / ctx.upm;
      const angDeg = THREE.MathUtils.radToDeg(beforeQuat.angleTo(st1.quaternion));
      expect(stepM, `${startView}->flyby Frame-1 stepM`).toBeLessThan(10.0);
      expect(angDeg, `${startView}->flyby Frame-1 angDeg`).toBeLessThan(8.0);
    }
  });

  it('remains stable and consistent across 30/60/120 FPS and survives a 0.20 s hitch spike across all 4 modes', () => {
    const su30Env = defaultAirframeEnvelope('su30', 22.6);
    const views: readonly JetView[] = ['chase', 'cockpit', 'gopro', 'flyby'];

    for (const view of views) {
      const resultsByFps: Array<{ distM: number; fov: number }> = [];
      for (const fps of [30, 60, 120]) {
        const dt = 1 / fps;
        const cam = new FlightCameraController();
        cam.view = view;
        cam.setFlybySeed(4242);
        const ctx = makeBaseContext({
          airframeEnvelope: su30Env,
          jetLengthM: su30Env.lengthM,
          speedMps: 244,
          mach: 0.83,
        });
        ctx.jetPosition.set(0, EARTH_RADIUS_UNITS + 0.15 / KM_PER_UNIT_EARTH, 0);
        ctx.jetVelocity.set(0, 0, -244 * UPM_EARTH);
        cam.resetToPose(ctx.jetPosition, ctx.jetQuaternion, ctx.planetUp);

        // Simulate 1.5 s at target FPS
        const steps = Math.round(1.5 * fps);
        for (let i = 0; i < steps; i++) {
          ctx.timeSec += dt;
          ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
          const st = cam.update({ ...ctx, dt });
          expect(Number.isFinite(st.worldPosition.x)).toBe(true);
          expect(Number.isFinite(st.quaternion.w)).toBe(true);
          expect(Number.isFinite(st.displayedFovDeg)).toBe(true);
        }

        // Inject a 0.20 s hitch spike
        ctx.timeSec += 0.20;
        ctx.jetPosition.addScaledVector(ctx.jetVelocity, 0.20);
        const afterHitch = cam.update({ ...ctx, dt: 0.20 });
        expect(Number.isFinite(afterHitch.worldPosition.x)).toBe(true);
        expect(Number.isFinite(afterHitch.quaternion.w)).toBe(true);
        expect(afterHitch.displayedFovDeg).toBeGreaterThan(20);
        expect(afterHitch.displayedFovDeg).toBeLessThan(125);

        // Settle 0.5 s more
        const settleSteps = Math.round(0.5 * fps);
        let lastSt = afterHitch;
        for (let i = 0; i < settleSteps; i++) {
          ctx.timeSec += dt;
          ctx.jetPosition.addScaledVector(ctx.jetVelocity, dt);
          lastSt = cam.update({ ...ctx, dt });
        }
        const distM = lastSt.worldPosition.distanceTo(ctx.jetPosition) / ctx.upm;
        resultsByFps.push({ distM, fov: lastSt.displayedFovDeg });
      }

      // 30 FPS vs 120 FPS consistency
      expect(Math.abs(resultsByFps[0].fov - resultsByFps[2].fov), `${view} FOV 30vs120`).toBeLessThan(2.5);
      if (view !== 'flyby') {
        expect(Math.abs(resultsByFps[0].distM - resultsByFps[2].distM), `${view} dist 30vs120`).toBeLessThan(1.5);
      } else {
        expect(Math.abs(resultsByFps[0].distM - resultsByFps[2].distM), `flyby dist 30vs120`).toBeLessThan(12.0);
      }
    }
  });
});
