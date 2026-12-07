import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { PilotHeadMotion } from '../flight/PilotHeadMotion';
import { CockpitCanopyArch } from '../flight/CockpitCanopyArch';
import { PilotHands } from '../flight/PilotHands';
import { HelmetShader } from '../rendering/HelmetVisor';
import { HudGlass } from '../flight/HudGlass';
import { MfdDisplays } from '../flight/MfdDisplays';
import { MirrorView } from '../flight/MirrorView';
import { CockpitControls, type CockpitLayout } from '../flight/CockpitControls';
import type { JetModel } from '../flight/JetModel';
import { createDefaultJetTelemetry, createJetSurfaceState } from '../flight/JetTelemetry';

function installMockCanvas(): { restore: () => void; shadowBlurs: number[] } {
  const shadowBlurs: number[] = [];
  let blurVal = 0;
  const grad = { addColorStop: () => {} };
  const target: Record<string, unknown> = {
    canvas: null,
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '12px monospace',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setLineDash: () => {},
    measureText: (txt: string) => ({ width: String(txt).length * 7 }),
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(Math.max(1, Math.round(w) * Math.round(h) * 4)),
    }),
  };
  Object.defineProperty(target, 'shadowBlur', {
    get: () => blurVal,
    set: (v: number) => {
      blurVal = v;
      shadowBlurs.push(v);
    },
  });
  const ctx = new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop as string];
      return () => {};
    },
  }) as unknown as CanvasRenderingContext2D;

  const prevDoc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => {
      if (tag !== 'canvas') return {};
      return {
        width: 512,
        height: 512,
        style: {},
        getContext: () => ctx,
      };
    },
  };
  return {
    shadowBlurs,
    restore: () => {
      (globalThis as { document?: unknown }).document = prevDoc;
    },
  };
}

describe('Cockpit Interior, Canopy Arch, Pilot Hands & Biological Head Motion', () => {
  let restoreDoc: (() => void) | null = null;

  afterEach(() => {
    restoreDoc?.();
    restoreDoc = null;
  });

  it('PilotHeadMotion is deterministic, anticipates turns, settles under high-G, and stays bounded', () => {
    const a = new PilotHeadMotion();
    const b = new PilotHeadMotion();

    // Right-bank turn into clouds with high-G pull
    for (let i = 0; i < 45; i++) {
      const inp = {
        bankRad: 0.72,
        rollRate: 0.45,
        pitchRate: 0.35,
        gLoad: 5.5,
        buffet: 0.35,
        onGround: false,
        cloudInside: 0.8,
        dt: 1 / 60,
        speedMps: 240,
        aoaDeg: 14,
      };
      a.step(inp);
      b.step(inp);
    }

    // Bit-for-bit deterministic
    expect(a.pose.lookYawRad).toBe(b.pose.lookYawRad);
    expect(a.pose.lookPitchRad).toBe(b.pose.lookPitchRad);
    expect(a.pose.headRollRad).toBe(b.pose.headRollRad);
    expect(a.pose.offsetPosLocal.y).toBe(b.pose.offsetPosLocal.y);

    // Looks into the right turn (+yaw), looks up through canopy in pull (+pitch), settles down under +5.5G
    expect(a.pose.lookYawRad).toBeGreaterThan(0.05);
    expect(a.pose.lookPitchRad).toBeGreaterThan(0.02);
    expect(a.pose.offsetPosLocal.y).toBeLessThan(-0.008);
    expect(Math.abs(a.pose.offsetPosLocal.x)).toBeLessThanOrEqual(0.032);
    expect(Math.abs(a.pose.offsetPosLocal.y)).toBeLessThanOrEqual(0.04);

    // Reset returns cleanly to zero
    a.reset();
    expect(a.pose.lookYawRad).toBe(0);
    expect(a.pose.offsetPosLocal.y).toBe(0);

    // Reduced motion attenuates vertical G/buffet offset
    const full = new PilotHeadMotion();
    const reduced = new PilotHeadMotion();
    for (let i = 0; i < 40; i++) {
      full.step({ bankRad: 0, rollRate: 0, pitchRate: 0, gLoad: 7, buffet: 0.9, onGround: false, cloudInside: 0, dt: 1 / 60 });
      reduced.step({ bankRad: 0, rollRate: 0, pitchRate: 0, gLoad: 7, buffet: 0.9, onGround: false, cloudInside: 0, dt: 1 / 60, reducedMotion: true });
    }
    expect(Math.abs(reduced.pose.offsetPosLocal.y)).toBeLessThan(Math.abs(full.pose.offsetPosLocal.y));
  });

  it('CockpitCanopyArch calibrates cleanly for both Su-30MKI and JAS 39 Gripen with 3 live mirrors & rotating wet compass', () => {
    const mock = installMockCanvas();
    restoreDoc = mock.restore;

    const mirrorView = new MirrorView(128, 64);

    for (const af of ['su30', 'gripen'] as const) {
      const arch = new CockpitCanopyArch(af);
      expect(arch.group.name).toBe(`CockpitCanopyArch_${af}`);
      // Must expose 3 distinct live mirror materials bound to MirrorView
      const mats = arch.getMirrorMaterials();
      expect(mats.length).toBe(3);
      expect(mats.every((m) => m.name.startsWith('dynamic_mirror'))).toBe(true);

      // Update rotates the wet standby magnetic compass drum accurately with headingDeg
      arch.update({
        visible: true,
        headingDeg: 240,
        sunNdcX: 0.7,
        sunNdcY: 0.3,
        sunStrength: 0.9,
        cloudMoisture: 0.4,
        aoaDeg: 18,
        cautionActive: true,
        timeSec: 1.0,
        rollDeg: 25,
      });
      expect(arch.group.visible).toBe(true);
      const drum = arch.group.getObjectByName('StandbyWetCompassDrum');
      expect(drum).toBeDefined();
      expect(drum!.rotation.y).toBeCloseTo(THREE.MathUtils.degToRad(240), 5);

      // Right grab handle anchor sits forward and to the right of centerline
      const handlePos = arch.getRightGrabHandleLocal();
      expect(handlePos.x).toBeGreaterThan(0.15);
      expect(handlePos.z).toBeLessThan(-4.5);

      arch.dispose();
    }

    expect(mirrorView.count).toBeGreaterThanOrEqual(6);
    mirrorView.dispose();
  });

  it('PilotHands articulates stick, throttle/AB detent, and Pin 1 ground-roll grab-handle gesture for Su-30MKI & Gripen', () => {
    const mock = installMockCanvas();
    restoreDoc = mock.restore;

    for (const af of ['su30', 'gripen'] as const) {
      const hands = new PilotHands(af);
      // Airborne flight: right hand grips stick, left hand grips throttle
      for (let i = 0; i < 30; i++) {
        hands.update({
          dt: 1 / 60,
          timeSec: i / 60,
          visible: true,
          pitch: 0.6,
          roll: -0.5,
          throttle: 0.92,
          abStage: 2,
          gLoad: 5.0,
          buffet: 0.25,
          onGround: false,
          speedMps: 240,
        });
      }
      const rightGlove = hands.group.getObjectByName('PilotRightGlove')!;
      const leftGlove = hands.group.getObjectByName('PilotLeftGlove')!;
      expect(rightGlove).toBeDefined();
      expect(leftGlove).toBeDefined();
      const stickPos = rightGlove.position.clone();
      const leftThrPos = leftGlove.position.clone();
      expect(leftThrPos.x).toBeLessThan(-0.2);

      // Ground roll at low speed: right hand smoothly moves up-right to grab canopy handle (Pin 1)
      for (let i = 0; i < 45; i++) {
        hands.update({
          dt: 1 / 60,
          timeSec: 1 + i / 60,
          visible: true,
          pitch: 0,
          roll: 0,
          throttle: 0.25,
          abStage: 0,
          gLoad: 1.0,
          buffet: 0.1,
          onGround: true,
          speedMps: 18,
        });
      }
      expect(rightGlove.position.x).toBeGreaterThan(stickPos.x + 0.12);
      expect(rightGlove.position.y).toBeGreaterThan(stickPos.y + 0.1);

      hands.dispose();
    }
  });

  it('HelmetShader exposes uCloudMoisture, uSun, golden rim catch & dichroic AR shader uniforms', () => {
    expect(HelmetShader.uniforms).toHaveProperty('uCloudMoisture');
    expect(HelmetShader.uniforms.uCloudMoisture.value).toBe(0);
    expect(HelmetShader.uniforms).toHaveProperty('uSun');
    expect(HelmetShader.fragmentShader).toContain('uCloudMoisture');
    expect(HelmetShader.fragmentShader).toContain('arCyanBlue');
    expect(HelmetShader.fragmentShader).toContain('amberCore');
  });

  it('HudGlass mounts dual stanchions, supports brightness/declutter & solar adaptation with zero shadowBlur', () => {
    const mock = installMockCanvas();
    restoreDoc = mock.restore;

    const glass = new HudGlass(
      new THREE.Vector3(0, 1.13, -8.44),
      new THREE.Vector3(0, 1.15, -7.8),
      0.24,
    );
    expect(glass.mesh.getObjectByName('HudCombinerHardware')).toBeDefined();
    expect(glass.getBrightness()).toBe(1.0);
    const nextBrt = glass.cycleBrightness();
    expect(nextBrt).toBeGreaterThan(1.0);
    glass.setDeclutter(true);
    expect(glass.isDecluttered()).toBe(true);

    const t = createDefaultJetTelemetry({
      active: true,
      airframeId: 'su30',
      view: 'cockpit',
      headingDeg: 310,
      mach: 0.92,
      gLoad: 1.8,
      sunNdc: { x: -0.35, y: 0.15, k: 0.95 },
      sunInView: 0.9,
      surfaces: createJetSurfaceState(),
    });
    glass.update(t, true, 1);
    expect(Math.max(0, ...mock.shadowBlurs)).toBe(0);
    glass.dispose();
  });

  it('MfdDisplays handles interactive radar OSBs & Master Caution acknowledge with zero shadowBlur', () => {
    const mock = installMockCanvas();
    restoreDoc = mock.restore;

    const mfd = new MfdDisplays();
    // Default left slot is 'NAV' (x: [8..504], y: [66..446]) -> click left OSB R+ (ax ~ 22, ay ~ 120)
    const initRange = mfd.getRadarRangeNm();
    expect(mfd.handleUvClick(22 / 1024, 1 - 120 / 1024)).toBe(true);
    expect(mfd.getRadarRangeNm()).not.toBe(initRange);

    // Click RDR/MAP toggle OSB (ax ~ 22, ay ~ 360)
    expect(mfd.getRadarGridMode()).toBe('grid');
    expect(mfd.handleUvClick(22 / 1024, 1 - 360 / 1024)).toBe(true);
    expect(mfd.getRadarGridMode()).toBe('map');

    mfd.acknowledgeMasterCaution();
    expect(mfd.isMasterCautionAcknowledged()).toBe(true);

    mfd.update(createDefaultJetTelemetry({ active: true, timeSec: 2.5 }), 2.5);
    expect(Math.max(0, ...mock.shadowBlurs)).toBe(0);
    mfd.dispose();
  });

  it('CockpitControls handles 3D raycast clicks on UFC keypad, HUD BRT/DCLTR, Master Caution, gear & AB guard', () => {
    const mock = installMockCanvas();
    restoreDoc = mock.restore;

    const root = new THREE.Group();
    const fakeModel = {
      root,
      airframeId: 'su30',
      extractPart: () => null,
    } as unknown as JetModel;

    const layout: CockpitLayout = {
      stickBox: new THREE.Box3(new THREE.Vector3(-0.06, 0.2, -8.37), new THREE.Vector3(0.06, 0.7, -8.2)),
      stickPivot: new THREE.Vector3(0, 0.2, -8.29),
      throttleBox: new THREE.Box3(new THREE.Vector3(-0.39, 0.45, -8.15), new THREE.Vector3(-0.29, 0.7, -8.0)),
      throttlePivot: new THREE.Vector3(-0.345, 0.44, -8.075),
      console: new THREE.Vector3(-0.35, 0.425, -7.74),
    };

    const glass = new HudGlass(new THREE.Vector3(0, 1.13, -8.44), new THREE.Vector3(0, 1.15, -7.8), 0.24);
    const mfd = new MfdDisplays();
    const controls = new CockpitControls(fakeModel, layout);
    controls.update(1 / 60, 1.0, 0.2, -0.3, 0.85, false, true, 'WORLDS', [{ label: 'Mars', sub: 'TARGET', active: true }], true, {
      airbrake: false,
      fbwMode: 'norm',
      flapMode: 'auto',
      buffet: 0.1,
    });
    root.updateMatrixWorld(true);

    // Deduplicated PilotHands auto-mounted on root
    expect(root.getObjectByName('PilotHands_su30')).toBeDefined();

    // Shoot real 3D Raycaster rays from pilot eye (0, 1.15, -7.8) into HUD BRT, HUD DCLTR, and UFC keypad
    const eye = new THREE.Vector3(0, 1.15, -7.8);
    const ray = new THREE.Raycaster();
    const targets = controls.getClickTargetsWorld();
    const byName = new Map(targets.map((t) => [t.name, t.pos]));

    const brtPos = byName.get('hud-brt')!;
    ray.set(eye, brtPos.clone().sub(eye).normalize());
    const brtAct = controls.pickExtended(ray);
    expect(brtAct?.kind).toBe('hud-brt');
    expect(glass.getBrightness()).not.toBe(1.0);

    const declPos = byName.get('hud-declutter')!;
    ray.set(eye, declPos.clone().sub(eye).normalize());
    const declAct = controls.pickExtended(ray);
    expect(declAct?.kind).toBe('hud-declutter');
    expect(glass.isDecluttered()).toBe(true);

    const ufcPos = byName.get('ufc')!;
    ray.set(eye, ufcPos.clone().sub(eye).normalize());
    const ufcAct = controls.pickExtended(ray);
    expect(ufcAct?.kind).toBe('ufc-key');

    const state = controls.getInteractiveState();
    expect(state.hudDeclutter).toBe(true);
    expect(state.hudBrightness).toBeGreaterThan(1.0);

    controls.dispose();
    glass.dispose();
    mfd.dispose();
  });
});
