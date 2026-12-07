import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  computeCondensationFactor,
  computeOleoGearResponse,
  dewPointFromVaporPressureK,
  pacejkaMagicFormula,
  saturationVaporPressurePa,
} from '../flight/Aerodynamics';
import {
  STEFAN_BOLTZMANN,
  SUTTON_GRAVES_K,
  computeSuttonGravesHeatFlux,
  sampleAtmosphere,
  sampleUpperAtmosphere,
} from '../flight/PlanetaryPhysics';
import {
  ExhaustSmoke,
  ShockEffects,
  SpeedField,
  VortexRig,
} from '../flight/SpeedEffects';
import { TravelParticles } from '../rendering/TravelParticles';
import { HeatHazePass } from '../rendering/HeatHazePass';

describe('Magnus-Tetens & Isentropic Condensation Solver', () => {
  it('matches Magnus-Tetens saturation vapor pressure and inverse dew point accurately', () => {
    expect(saturationVaporPressurePa(273.15)).toBeCloseTo(610.94, 1);
    expect(saturationVaporPressurePa(293.15)).toBeCloseTo(2338, -1); // ~2338 Pa at 20 C
    expect(saturationVaporPressurePa(253.15)).toBeCloseTo(103.2, 0); // over ice at -20 C

    const e20 = saturationVaporPressurePa(293.15) * 0.65;
    const td = dewPointFromVaporPressureK(e20);
    expect(td).toBeGreaterThan(285.5);
    expect(td).toBeLessThan(287.5);
  });

  it('triggers Prandtl-Glauert transonic vapor cone in humid air and stays silent in arid air', () => {
    const humid = computeCondensationFactor(0.99, 2.5, 288.15, 101325, 0.82);
    expect(humid.cpMin).toBeLessThan(-0.35);
    expect(humid.localTempK).toBeLessThan(humid.dewPointK);
    expect(humid.supersaturation).toBeGreaterThan(1.0);
    expect(humid.transonicConeFactor).toBeGreaterThan(0.55);
    expect(humid.factor).toBeGreaterThan(0.55);

    const arid = computeCondensationFactor(0.99, 2.5, 288.15, 101325, 0.08);
    expect(arid.transonicConeFactor).toBeLessThan(0.05);
    expect(arid.factor).toBeLessThan(0.05);
  });

  it('triggers high-AoA LERX vortex condensation and handles vacuum/low-speed safely', () => {
    const highG = computeCondensationFactor(0.72, 18.0, 283.15, 90000, 0.78);
    expect(highG.vortexFactor).toBeGreaterThan(0.45);
    expect(highG.localPressurePa).toBeLessThan(90000);

    const vac = computeCondensationFactor(1.0, 15.0, 200, 0, 0.8);
    expect(vac.factor).toBe(0);
    expect(Number.isFinite(vac.localTempK)).toBe(true);
  });
});

describe('Polytropic Oleo-Pneumatic Strut & Pacejka Tire Model', () => {
  it('returns zero reaction when airborne and computes exact polytropic gas spring + quadratic damper', () => {
    const airborne = computeOleoGearResponse({ compressionM: 0, compressionRateMps: 2.0 });
    expect(airborne.normalForceN).toBe(0);
    expect(airborne.springForceN).toBe(0);
    expect(airborne.tireSmokeIntensity).toBe(0);

    const p0 = 1.8e6;
    const area = 0.0085;
    const v0 = 0.0045;
    const gamma = 1.35;
    const cComp = 28_000;
    const x = 0.22;
    const v = 1.6;
    const res = computeOleoGearResponse({
      compressionM: x,
      compressionRateMps: v,
      params: {
        p0Pa: p0,
        pistonAreaM2: area,
        initialVolumeM3: v0,
        polytropicGamma: gamma,
        orificeDampCompNS2M2: cComp,
      },
    });

    const expectedSpring = p0 * area * Math.pow(v0 / (v0 - area * x), gamma);
    const expectedDamp = cComp * v * Math.abs(v);
    expect(res.springForceN).toBeCloseTo(expectedSpring, 2);
    expect(res.damperForceN).toBeCloseTo(expectedDamp, 2);
    expect(res.normalForceN).toBeCloseTo(expectedSpring + expectedDamp, 2);

    // Rapid rebound cannot pull downward on runway tarmac (unilateral contact)
    const rebound = computeOleoGearResponse({ compressionM: 0.04, compressionRateMps: -2.5 });
    expect(rebound.damperForceN).toBeLessThan(0);
    expect(rebound.normalForceN).toBeGreaterThanOrEqual(0);
  });

  it('respects Pacejka Magic Formula grip curve, traction circle, and touchdown tire smoke', () => {
    const muSmall = pacejkaMagicFormula(0.05, 0.85, 9.5, 1.35, -0.4);
    const muPeak = pacejkaMagicFormula(0.18, 0.85, 9.5, 1.35, -0.4);
    expect(muSmall).toBeGreaterThan(0.2);
    expect(muPeak).toBeGreaterThan(muSmall);
    expect(muPeak).toBeLessThanOrEqual(0.851);

    // Combined heavy braking + crosswind slip must respect traction circle <= muPeak * F_normal
    const combined = computeOleoGearResponse({
      compressionM: 0.20,
      compressionRateMps: 2.1,
      slipAngleRad: 0.22,
      longitudinalSlip: -0.35,
      groundSpeedMps: 72,
    });
    const totalTireF = Math.hypot(combined.lateralForceN, combined.longitudinalForceN);
    expect(totalTireF).toBeLessThanOrEqual(combined.normalForceN * 0.85 + 1e-3);
    expect(combined.lateralForceN).toBeLessThan(0); // opposes positive slip angle
    expect(combined.longitudinalForceN).toBeLessThan(0); // braking force
    expect(combined.tireSmokeIntensity).toBeGreaterThan(0.5);
  });
});

describe('Upper-Atmosphere Continuity & Sutton-Graves Reentry Heating', () => {
  it('bridges US Std Atmosphere 1976 (0-86 km) continuously into NRLMSISE-00 thermosphere (86-1000 km)', () => {
    // Existing sampleAtmosphere backward compatibility at 100 km stays untouched
    expect(sampleAtmosphere('Earth', 100).isVacuum).toBe(true);

    const h85 = sampleUpperAtmosphere('Earth', 85.9);
    const h86 = sampleUpperAtmosphere('Earth', 86.0);
    const h86p = sampleUpperAtmosphere('Earth', 86.1);

    expect(h86.regime).toBe('homosphere');
    expect(h86p.regime).toBe('thermosphere');
    expect(Math.abs(h86p.tempK - h86.tempK)).toBeLessThan(0.5);
    expect(Math.abs(h86p.densityKgM3 - h86.densityKgM3) / h86.densityKgM3).toBeLessThan(0.03);
    expect(h85.densityKgM3).toBeGreaterThan(h86.densityKgM3);

    // Thermospheric & orbital checkpoints (NRLMSISE-00 order of magnitude)
    const h100 = sampleUpperAtmosphere('Earth', 100);
    const h200 = sampleUpperAtmosphere('Earth', 200);
    const h400 = sampleUpperAtmosphere('Earth', 400);
    const h1000 = sampleUpperAtmosphere('Earth', 1000);

    expect(h100.isVacuum).toBe(false);
    expect(h100.densityKgM3).toBeGreaterThan(1e-7);
    expect(h100.densityKgM3).toBeLessThan(2e-6);

    expect(h200.densityKgM3).toBeGreaterThan(5e-11);
    expect(h200.densityKgM3).toBeLessThan(1e-9);
    expect(h200.densityKgM3).toBeLessThan(h100.densityKgM3);

    expect(h400.densityKgM3).toBeGreaterThan(2e-13);
    expect(h400.densityKgM3).toBeLessThan(5e-11);
    expect(h400.meanMolecularWeightGPerMol).toBeLessThan(20);

    expect(h1000.isVacuum).toBe(true);
    expect(h1000.densityKgM3).toBe(0);
  });

  it('computes exact Sutton-Graves convective reentry heat flux and wall temperature', () => {
    const rho = sampleUpperAtmosphere('Earth', 65).densityKgM3;
    const v = 7200; // LEO reentry m/s
    const rn = 0.35;
    const res = computeSuttonGravesHeatFlux(rho, v, rn, 'Earth', 0.85);

    const expectedQ = SUTTON_GRAVES_K.Earth * Math.sqrt(rho / rn) * v * v * v;
    expect(res.convectiveHeatFluxWM2).toBeCloseTo(expectedQ, 1);
    expect(res.wallTempK).toBeCloseTo(Math.pow(expectedQ / (0.85 * STEFAN_BOLTZMANN), 0.25), 2);
    expect(res.plasmaHeatFactor).toBeGreaterThan(0.5);

    const marsRes = computeSuttonGravesHeatFlux(0.001, 4500, 0.5, 'Mars');
    expect(marsRes.kConstant).toBe(SUTTON_GRAVES_K.Mars);
    expect(marsRes.convectiveHeatFluxWM2).toBeCloseTo(SUTTON_GRAVES_K.Mars * Math.sqrt(0.001 / 0.5) * 4500 ** 3, 1);

    const vacRes = computeSuttonGravesHeatFlux(0, 7800, 0.35, 'Earth');
    expect(vacRes.convectiveHeatFluxWM2).toBe(0);
    expect(vacRes.plasmaHeatFactor).toBe(0);
  });
});

describe('HeatHazePass Thermal Exhaust Shimmer', () => {
  it('projects twin nozzles into screen space and auto-disables cleanly in vacuum & interior views', () => {
    const pass = new HeatHazePass(1280, 720);
    const cam = new THREE.PerspectiveCamera(60, 1280 / 720, 0.1, 1000);
    cam.position.set(0, 2.5, 16);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();

    const nozzles = [new THREE.Vector3(-0.75, 0, 4.5), new THREE.Vector3(0.75, 0, 4.5)];
    const backDir = new THREE.Vector3(0, 0, 1);

    // Active full Stage-3 AB in dense air
    const active = pass.updateNozzles(cam, nozzles, backDir, {
      throttle: 1.0,
      abStage: 3,
      airDensity: 0.9,
      speedMps: 280,
      insideCockpit: false,
      deltaSec: 0.016,
    });
    expect(active).toBe(true);
    expect(pass.enabled).toBe(true);
    expect(pass.plumeCount).toBe(2);
    expect(pass.peakPixelAmplitude).toBeGreaterThanOrEqual(2.2);
    expect(pass.peakPixelAmplitude).toBeLessThanOrEqual(4.2);

    // Dry cruise should have gentler refraction than Stage-3 AB
    const abAmp = pass.peakPixelAmplitude;
    pass.updateNozzles(cam, nozzles, backDir, {
      throttle: 0.55,
      abStage: 0,
      airDensity: 0.9,
      insideCockpit: false,
      deltaSec: 0.016,
    });
    expect(pass.enabled).toBe(true);
    expect(pass.peakPixelAmplitude).toBeLessThan(abAmp);

    // Auto-disable in interior cockpit
    expect(
      pass.updateNozzles(cam, nozzles, backDir, {
        throttle: 1.0,
        abStage: 3,
        airDensity: 0.9,
        insideCockpit: true,
      }),
    ).toBe(false);
    expect(pass.enabled).toBe(false);

    // Auto-disable in vacuum
    expect(
      pass.updateNozzles(cam, nozzles, backDir, {
        throttle: 1.0,
        abStage: 3,
        airDensity: 0.0,
        insideCockpit: false,
      }),
    ).toBe(false);
    expect(pass.enabled).toBe(false);

    pass.setSize(1920, 1080);
    pass.dispose();
  });
});

describe('Sun-Lit Volumetric VFX Classes (SpeedEffects & TravelParticles)', () => {
  it('activates cloud-whip mist ribbons in SpeedField when cloudInside > 0 and stays zero-error', () => {
    const field = new SpeedField();
    const vel = new THREE.Vector3(0, 0, -290);
    field.update(0.016, vel, 0.85, 1.0, 0.92, true, 0.85, new THREE.Vector3(0.4, 0.3, -0.85));
    expect(field.mistMesh.visible).toBe(true);

    // Vacuum disables atmospheric cloud-whip mist cleanly
    field.update(0.016, vel, 0.0, 1.0, 0.0, false, 0.0);
    expect(field.mistMesh.visible).toBe(false);
    field.dispose();
  });

  it('populates cylindrical vortex ribbon attributes, thermodynamic shock cone, and 6-way lit smoke', () => {
    const vortex = new VortexRig();
    const camPos = new THREE.Vector3(0, 0, 0);
    const camFwd = new THREE.Vector3(0, 0, -1);
    vortex.setAirshowSmoke('cobalt');
    for (let i = 0; i < 6; i++) {
      const z = -10 - i * 2;
      vortex.update(
        0.03,
        {
          wingtips: [new THREE.Vector3(-6, 0, z), new THREE.Vector3(6, 0, z)],
          strakes: [new THREE.Vector3(-1.5, 0.2, z), new THREE.Vector3(1.5, 0.2, z)],
          nozzles: [new THREE.Vector3(-0.7, 0, z + 2), new THREE.Vector3(0.7, 0, z + 2)],
          wingtipStrength: 0.9,
          strakeStrength: 0.85,
          contrailStrength: 0.7,
          boost: 1.0,
        },
        camPos,
        1.0,
        camFwd,
      );
    }
    const wAttr = vortex.wingtips[0].mesh.geometry.attributes.aWidthDir as THREE.BufferAttribute;
    expect(wAttr).toBeDefined();
    expect(Math.hypot(wAttr.getX(0), wAttr.getY(0), wAttr.getZ(0))).toBeCloseTo(1.0, 3);
    vortex.dispose();

    const shock = new ShockEffects();
    shock.update(0.05, 1.0, 0.0, 0.99, 0.85, 6.0, 0.85, 286, 95000);
    shock.update(0.05, 1.05, 0.0, 0.99, 0.85, 6.0, 0.85, 286, 95000);
    shock.dispose();

    const smoke = new ExhaustSmoke();
    smoke.setAirshowSmoke('ember');
    smoke.emit(new THREE.Vector3(0, 0, -14), 1.2, 3.5, 2.5, 0.65, 0xff5518);
    smoke.update(0.03, camPos, 1.0, 620, 0.95, {
      sunDir: new THREE.Vector3(0.6, 0.35, -0.7),
      afterburnerIntensity: 1.0,
    });
    expect(smoke.getAirshowSmoke()).toBe('ember');
    smoke.dispose();

    const travel = new TravelParticles();
    travel.update(new THREE.Vector3(10, 20, 30), new THREE.Vector3(0, 0, -40), 0.2, 0.016, new THREE.Vector3(1, 0, 0), 0.4);
    expect(travel.mesh.geometry.attributes.aEnd).toBeDefined();
    travel.dispose();
  });
});
