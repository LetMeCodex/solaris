import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { AIRFRAME_SPECS, computeEngineThrust, getAirframeSpec, resolveAirframeSpecId } from '../flight/AirframeSpecs';
import { defaultAirframeEnvelope } from '../flight/ChaseFraming';
import { AIRFRAMES, B2_ANCHORS, B2_URL } from '../flight/JetModel';
import { JET_SKINS } from '../flight/JetSkins';
import { AIRFRAME_FBW_SPECS, getFbwAirframeParams } from '../flight/ManeuversAndFBW';
import { NocturneB2Controller } from '../flight/NocturneB2Module';
import { classifyJetMaterialRole } from '../rendering/JetMaterials';

describe('B-2 Spirit · Nocturne R9 integration', () => {
  it('registers B-2 Spirit airframe spec, FBW parameters, and catalog anchors', () => {
    expect(resolveAirframeSpecId('b2')).toBe('b2');
    const spec = getAirframeSpec('b2');
    expect(spec).toBe(AIRFRAME_SPECS.b2);
    expect(spec.spanM).toBeCloseTo(52.42, 2);
    expect(spec.wingAreaM2).toBeGreaterThan(400);
    expect(spec.hasTvc).toBe(false);
    expect(spec.hasCanards).toBe(false);

    const fbw = getFbwAirframeParams('b2');
    expect(fbw).toBe(AIRFRAME_FBW_SPECS.b2);
    expect(fbw.gLimitPos).toBeGreaterThanOrEqual(4.5);

    expect(AIRFRAMES.b2.url).toBe(B2_URL);
    expect(AIRFRAMES.b2.anchors).toBe(B2_ANCHORS);
    expect(B2_ANCHORS.noseAlongPositiveZ).toBe(true);
    expect(B2_ANCHORS.hasInterior).toBe(true);
    expect(B2_ANCHORS.noHudGlass).toBe(true);
    expect(B2_ANCHORS.eye.x).toBeCloseTo(-0.56, 2);
    expect(B2_ANCHORS.wingtips[0].x).toBeCloseTo(-26.21, 2);
    expect(B2_ANCHORS.wingtips[1].x).toBeCloseTo(26.21, 2);
  });

  it('produces positive sea-level thrust and full 52.4 m framing envelope', () => {
    const spec = getAirframeSpec('b2');
    const thrust = computeEngineThrust(spec, {
      throttle: 1.0,
      afterburner: false,
      mach: 0.45,
      pressurePa: 101325,
      tempK: 288.15,
    });
    expect(thrust.thrustN).toBeGreaterThan(250_000);
    expect(thrust.thrustToWeight).toBeGreaterThan(0.2);

    const env = defaultAirframeEnvelope('b2');
    expect(env.airframeId).toBe('b2');
    expect(env.spanM).toBeCloseTo(52.42, 1);
    expect(env.boxMin[0]).toBeCloseTo(-26.21, 1);
    expect(env.boxMax[0]).toBeCloseTo(26.21, 1);
    expect(env.gearPointsLocal.length).toBe(3);

    for (const skin of JET_SKINS) {
      expect(skin.airframes).toContain('b2');
    }
  });

  it('initializes NocturneB2Controller, marks native materials, and steps animations without throwing', () => {
    const root = new THREE.Group();
    const upperMat = new THREE.MeshStandardMaterial({ name: 'Graphite • upper' });
    const glassMat = new THREE.MeshStandardMaterial({ name: 'Canopy • smoked glazing' });
    const trimMat = new THREE.MeshStandardMaterial({ name: 'Marquetry • pale gold' });
    const hullMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), upperMat);
    const glassMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), glassMat);
    const trimMesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), trimMat);
    const scKnob = new THREE.Group();
    scKnob.name = 'SC_BRIGHT';
    const throttle = new THREE.Group();
    throttle.name = 'SC_THROTTLE';
    root.add(hullMesh, glassMesh, trimMesh, scKnob, throttle);

    const ctrl = new NocturneB2Controller(root, []);
    expect(upperMat.userData.solarisB2Native).toBe(true);
    expect(classifyJetMaterialRole(hullMesh, upperMat)).toBe('skip');
    expect(scKnob.visible).toBe(false);

    ctrl.setInsideView(true, 1);
    expect(scKnob.visible).toBe(true);

    ctrl.setSkin('plasma_ion');
    ctrl.setSkin('myth_sovereign');
    ctrl.setCanopyTint('gold');
    ctrl.pulse(new THREE.Vector3(-12, 0.2, 3));
    ctrl.update({
      dt: 1 / 60,
      timeSec: 1.5,
      throttle: 0.8,
      boost: 0.5,
      darkness: 0.2,
      gear: 0,
      cmdRoll: 0.35,
      cmdPitch: 0.12,
      cmdYaw: -0.1,
      onGround: false,
      groundSpeedMs: 0,
    });
    ctrl.dispose();
  });
});
