import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { GRIPEN_ANCHORS, JetModel, SU30_ANCHORS } from '../flight/JetModel';

function withMockDocument<T>(fn: () => T): T {
  const prevDoc = globalThis.document;
  const mockCtx = new Proxy(
    {
      createLinearGradient: () => ({ addColorStop: () => {} }),
      createRadialGradient: () => ({ addColorStop: () => {} }),
      getImageData: () => ({ data: new Uint8ClampedArray(16) }),
      measureText: () => ({ width: 10 }),
    },
    { get: (t, p) => (p in t ? (t as Record<PropertyKey, unknown>)[p] : () => {}) },
  );
  (globalThis as unknown as { document: unknown }).document = {
    createElement: () => ({ width: 64, height: 64, getContext: () => mockCtx }),
  };
  try {
    return fn();
  } finally {
    (globalThis as unknown as { document: unknown }).document = prevDoc;
  }
}

describe('JetModel photorealistic mechanical rig & bug regressions', () => {
  it('seats Su-30MKI and JAS 39 Gripen landing gear flush to per-leg belly heights with coplanar tires', () => {
    const su = SU30_ANCHORS.wheelAnchors!;
    expect(su.noseBayY).toBeGreaterThan(-0.55); // Seated inside nose belly (-0.51 m), never floating at -1.18 m
    expect(su.nose.y).toBeCloseTo(su.mainL.y, 4);
    expect(su.mainL.y).toBeCloseTo(su.mainR.y, 4);
    expect(su.noseDual).toBe(true);

    const gr = GRIPEN_ANCHORS.wheelAnchors!;
    expect(gr.noseBayY).toBeGreaterThan(-0.62);
    expect(gr.mainMountX).toBeLessThan(Math.abs(gr.mainL.x)); // Outward-splaying Gripen sponson main legs
    expect(gr.nose.y).toBeCloseTo(gr.mainL.y, 4);
    expect(gr.mainL.y).toBeCloseTo(gr.mainR.y, 4);
  });

  it('prunes Gripen stray outlier triangles (y = -4.04 m / z = -11.35 m black lines) and updates boundingBox', () => {
    const bounds = GRIPEN_ANCHORS.pruneOutlierBounds!;
    expect(bounds).toBeDefined();
    expect(bounds.containsPoint(new THREE.Vector3(0, -4.04, -11.35))).toBe(false);
    expect(bounds.containsPoint(new THREE.Vector3(0, -0.5, -8.63))).toBe(true);
    expect(bounds.containsPoint(new THREE.Vector3(3.9, -0.2, 2.5))).toBe(true);

    withMockDocument(() => {
      const jm = new JetModel();
      const group = new THREE.Group();
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute(
          [
            // Valid cockpit triangle inside bounds
            0, 0.2, -4.5,
            0.2, 0.2, -4.5,
            0, 0.4, -4.5,
            // Stray black-line outlier triangle outside bounds
            -0.5, -4.04, -11.35,
            0.5, -4.04, -11.35,
            0.0, -3.9, -10.0,
          ],
          3,
        ),
      );
      geo.setIndex([0, 1, 2, 3, 4, 5]);
      const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial());
      group.add(mesh);
      jm.root.add(group);

      (jm as unknown as { pruneOutlierTriangles: (m: THREE.Object3D, b: THREE.Box3) => void }).pruneOutlierTriangles(
        group,
        bounds,
      );

      expect(mesh.geometry.getIndex()?.count).toBe(3);
      expect(mesh.geometry.boundingBox?.min.y).toBeGreaterThan(-1.0);
      expect(mesh.geometry.boundingBox?.min.z).toBeGreaterThan(-5.0);
      jm.dispose();
    });
  });

  it('drives staged gear retraction, oleo V-scissor compression, wheel spin & spin-down, and intake/turbine rotors on all skins', () => {
    withMockDocument(() => {
      const jm = new JetModel();
      const rig = (jm as unknown as {
        rig: {
          turbineRotors: THREE.Object3D[];
          mythVoidMeshes: THREE.Object3D[];
          smoothOleoM: number;
          gear: Array<{
            isNose: boolean;
            strut: THREE.Object3D;
            piston: THREE.Object3D;
            torqueUpper?: THREE.Object3D;
            wheelSpinRad: number;
            wheelSpinVel: number;
          }>;
        };
      }).rig;

      // Built-in Kestrel has 2 rear LP turbines + 2 front intake compressor fans = 4 spinning rotors
      expect(rig.turbineRotors.length).toBe(4);
      expect(rig.gear.length).toBe(3);

      // Switching to myth_sovereign must keep all spinning rotors visible
      jm.setSkin('myth_sovereign');
      for (const rt of rig.turbineRotors) expect(rt.visible).toBe(true);
      for (const vm of rig.mythVoidMeshes) expect(vm.visible).toBe(false);

      // Deploy gear to 100% and roll on runway at 45 m/s with rudder steering
      const baseSurfaces = {
        canardRad: 0.2,
        elevonLeftRad: 0.25,
        elevonRightRad: -0.25,
        flapLeftRad: 0.2,
        flapRightRad: 0.2,
        rudderRad: 0.35,
        tvcPitchLeftRad: 0.1,
        tvcPitchRightRad: -0.1,
        tvcYawLeftRad: 0.05,
        tvcYawRightRad: 0.05,
        slat: 0.8,
        airbrake: 0.9,
        gear: 1,
        nozzleIris: 0.6,
        cmdPitch: 0.2,
        cmdRoll: 0.3,
        cmdYaw: 0.35,
      };
      for (let i = 0; i < 60; i++) {
        jm.update(i * 0.02, 0.7, 0, 0, {
          dt: 0.02,
          surfaces: baseSurfaces,
          onGround: true,
          groundSpeedMs: 45,
          airspeedMps: 45,
        });
      }
      const nose = rig.gear[0];
      expect(jm.surfaceState.gear).toBeGreaterThan(0.98);
      expect(rig.smoothOleoM).toBeGreaterThan(0.05);
      expect(nose.wheelSpinRad).toBeGreaterThan(20);
      expect(nose.wheelSpinVel).toBeGreaterThan(100);
      expect(Math.abs(nose.piston.rotation.y)).toBeGreaterThan(0.1);
      expect(nose.torqueUpper?.rotation.x ?? 0).toBeGreaterThan(0.6);

      // Liftoff: oleo extends and wheels spin down cleanly via brake damping
      const spinVelOnGround = nose.wheelSpinVel;
      for (let i = 0; i < 40; i++) {
        jm.update(2 + i * 0.02, 0.85, 0, 0, {
          dt: 0.02,
          surfaces: baseSurfaces,
          onGround: false,
          groundSpeedMs: 90,
          airspeedMps: 90,
        });
      }
      expect(nose.wheelSpinVel).toBeLessThan(spinVelOnGround * 0.35);
      expect(rig.smoothOleoM).toBeLessThan(0.01);

      // Retract gear to 0: struts hide cleanly
      for (let i = 0; i < 80; i++) {
        jm.update(4 + i * 0.02, 0.85, 0, 0, {
          dt: 0.02,
          surfaces: { ...baseSurfaces, gear: 0 },
          onGround: false,
          airspeedMps: 150,
        });
      }
      expect(jm.surfaceState.gear).toBeLessThan(0.02);
      expect(nose.strut.visible).toBe(false);
      jm.dispose();
    });
  });
});
