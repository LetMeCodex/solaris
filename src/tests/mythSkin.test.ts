import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import {
  AIRSHOW_SMOKES,
  AIRSHOW_SMOKE_BY_ID,
  JET_SKIN_BY_ID,
  isAirshowSmokeId,
  isJetSkinId,
  nextAirshowSmoke,
} from '../flight/JetSkins';
import { JetModel } from '../flight/JetModel';
import { createJetSurfaceState } from '../flight/JetTelemetry';
import { ExhaustSmoke, ShockEffects, VortexRig } from '../flight/SpeedEffects';
import { MythAudioSynth } from '../flight/MythAudio';
import { MythHudFx } from '../flight/MythHudFx';

function createMockCtx() {
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const shadowBlurs: number[] = [];
  let shadowBlurVal = 0;

  const grad = { addColorStop: () => {} };
  const target: Record<string, unknown> = {
    canvas: null,
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    lineDashOffset: 0,
    font: '12px monospace',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    letterSpacing: '0px',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowColor: 'transparent',
    setLineDash: () => {},
    measureText: (txt: string) => ({ width: String(txt).length * 7 }),
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(Math.max(1, Math.round(w) * Math.round(h) * 4)),
    }),
    fillText: (text: string, x: number, y: number) => {
      calls.push({ fn: 'fillText', args: [text, x, y] });
    },
  };

  Object.defineProperty(target, 'shadowBlur', {
    get: () => shadowBlurVal,
    set: (v: number) => {
      shadowBlurVal = v;
      shadowBlurs.push(v);
    },
  });

  const ctx = new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop as string];
      return (...args: unknown[]) => {
        calls.push({ fn: String(prop), args });
      };
    },
  }) as unknown as CanvasRenderingContext2D;

  return { ctx, calls, shadowBlurs };
}

function withMockDocument<T>(fn: () => T): T {
  const prevDoc = (globalThis as { document?: unknown }).document;
  const { ctx } = createMockCtx();
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ width: 64, height: 64, style: {}, getContext: () => ctx }),
  };
  try {
    return fn();
  } finally {
    (globalThis as { document?: unknown }).document = prevDoc;
  }
}

describe('Myth × Machine · Legend (`myth_sovereign`) integration suite', () => {
  afterEach(() => {
    // Keep global state clean between tests
  });

  it('registers `myth_storm` ("Storm Veil") smoke and cycles cleanly through nextAirshowSmoke()', () => {
    expect(isJetSkinId('myth_sovereign')).toBe(true);
    expect(JET_SKIN_BY_ID.myth_sovereign.shaderMode).toBe(5);

    expect(isAirshowSmokeId('myth_storm')).toBe(true);
    expect(isAirshowSmokeId('not_a_smoke')).toBe(false);
    expect(AIRSHOW_SMOKE_BY_ID.myth_storm.name).toBe('Storm Veil');
    expect(AIRSHOW_SMOKES.some((s) => s.id === 'myth_storm')).toBe(true);

    // Cycle through every airshow smoke mode and confirm wrap-around
    const seen: string[] = [];
    let cur = nextAirshowSmoke('off');
    for (let i = 0; i < AIRSHOW_SMOKES.length; i++) {
      seen.push(cur);
      cur = nextAirshowSmoke(cur);
    }
    expect(seen).toContain('myth_storm');
    expect(nextAirshowSmoke('gold')).toBe('myth_storm');
    expect(nextAirshowSmoke('myth_storm')).toBe('off');
  });

  it('drives JetModel Myth charge, tiers, Awaken ritual, ground mode, storm flash, and localized strike pulses', () => {
    withMockDocument(() => {
      const model = new JetModel();
      model.setSkin('myth_sovereign');
      model.setMythGroundMode(true);

      const surfaces = createJetSurfaceState();
      // Idle flight update keeps charge within [0..1] and valid discrete tier 0..5
      model.update(1.0, 0.1, 0, 0, {
        dt: 0.05,
        surfaces,
        aoaDeg: 2,
        airspeedMps: 140,
        mach: 0.4,
        gLoad: 1.0,
        airDensity: 1.2,
        qPa: 12000,
        abStage: 0,
        boost: 0,
        ambientDarkness: 0.2,
        maneuverJerk: 0,
        onGround: true,
        groundSpeedMs: 0,
      });

      const idleCharge = model.getMythCharge();
      const idleTier = model.getMythChargeTier();
      expect(idleCharge).toBeGreaterThanOrEqual(0);
      expect(idleCharge).toBeLessThanOrEqual(1);
      expect(idleTier).toBeGreaterThanOrEqual(0);
      expect(idleTier).toBeLessThanOrEqual(5);

      // Trigger Awaken Ritual -> immediately peaks Storm Charge to Tier 5 and flashes storm intensity
      model.triggerMythRitual();
      expect(model.getMythCharge()).toBeCloseTo(1.0, 2);
      expect(model.getMythChargeTier()).toBe(5);
      expect(model.getMythStormFlash()).toBeGreaterThan(0.5);

      // Advance through ritual climax (> 1.35s) and verify flash stays finite in [0..1]
      for (let i = 1; i <= 35; i++) {
        model.update(1.0 + i * 0.05, 0.9, 1, 0, {
          dt: 0.05,
          surfaces,
          aoaDeg: 18,
          airspeedMps: 420,
          mach: 1.15,
          gLoad: 8.5,
          airDensity: 0.9,
          qPa: 55000,
          abStage: 3,
          boost: 1,
          ambientDarkness: 0.4,
          maneuverJerk: 0.8,
          onGround: false,
          groundSpeedMs: 0,
        });
      }
      const flashAfter = model.getMythStormFlash();
      expect(Number.isFinite(flashAfter)).toBe(true);
      expect(flashAfter).toBeGreaterThanOrEqual(0);
      expect(flashAfter).toBeLessThanOrEqual(1);

      // Localized click-strike pulse (local & world space) and toggle ground mode cleanly
      model.setMythGroundMode(false);
      expect(() => model.triggerSkinPulse(new THREE.Vector3(1.2, 0.4, -2.5), false)).not.toThrow();
      expect(() => model.triggerSkinPulse(new THREE.Vector3(-1.5, 1.8, 0.6), true)).not.toThrow();
      expect(model.getMythCharge()).toBeGreaterThan(0.5);

      model.dispose();
    });
  });

  it('updates SpeedEffects ExhaustSmoke, VortexRig, and ShockEffects Myth uniforms cleanly with zero throws', () => {
    withMockDocument(() => {
      const smoke = new ExhaustSmoke();
      const vortex = new VortexRig();
      const shock = new ShockEffects();

      expect(() => smoke.setAirshowSmoke('myth_storm')).not.toThrow();
      expect(smoke.getAirshowSmoke()).toBe('myth_storm');
      expect(() => smoke.setMythMode(true, 0.88)).not.toThrow();
      const smokeUniforms = (smoke.mesh.material as THREE.ShaderMaterial).uniforms;
      expect(smokeUniforms.uMythSmoke.value).toBe(1.0);
      expect(smokeUniforms.uMythCharge.value).toBeCloseTo(0.88, 3);

      expect(() => smoke.setMythMode(false)).not.toThrow();
      expect(smokeUniforms.uMythCharge.value).toBeCloseTo(0.35, 3);

      expect(() => vortex.setAirshowSmoke('myth_storm')).not.toThrow();
      expect(() => vortex.setMythMode(true, 0.92)).not.toThrow();
      const trails = (vortex as unknown as { all: Array<{ mesh: THREE.Mesh }> }).all;
      expect(trails.length).toBeGreaterThan(0);
      for (const tr of trails) {
        const u = (tr.mesh.material as THREE.ShaderMaterial).uniforms;
        expect(u.uMythMode.value).toBe(1.0);
        expect(u.uMythCharge.value).toBeCloseTo(0.92, 3);
      }
      expect(() => vortex.setMythMode(false)).not.toThrow();
      for (const tr of trails) {
        const u = (tr.mesh.material as THREE.ShaderMaterial).uniforms;
        expect(u.uMythMode.value).toBe(0.0);
      }

      expect(() => shock.setMythMode(true)).not.toThrow();
      const shockInternals = shock as unknown as {
        coneMat: THREE.ShaderMaterial;
        coneDiscMat: THREE.ShaderMaterial;
        collarMat: THREE.ShaderMaterial;
        hypersonicConeMat: THREE.ShaderMaterial;
      };
      expect(shockInternals.coneMat.uniforms.uMythMode.value).toBe(1.0);
      expect(shockInternals.coneDiscMat.uniforms.uMythMode.value).toBe(1.0);
      expect(shockInternals.collarMat.uniforms.uMythMode.value).toBe(1.0);
      expect(shockInternals.hypersonicConeMat.uniforms.uMythMode.value).toBe(1.0);

      expect(() => shock.setMythMode(false)).not.toThrow();
      expect(shockInternals.coneMat.uniforms.uMythMode.value).toBe(0.0);

      smoke.dispose();
      vortex.dispose();
      shock.dispose();
    });
  });

  it('runs MythAudioSynth playback safely in headless Node and when muted (zero throws)', () => {
    const synth = new MythAudioSynth();

    // Unmuted headless Node (no window.AudioContext) must never throw
    expect(() => synth.playAwakenRitual()).not.toThrow();
    for (let tier = 1; tier <= 5; tier++) {
      expect(() => synth.playHitmarker(tier)).not.toThrow();
    }
    expect(() => synth.playShockwave()).not.toThrow();
    expect(() => synth.playArcCrackle(0.95, -0.5)).not.toThrow();
    expect(() => synth.playArcCrackle(1.0, 0.5)).not.toThrow();

    // Muted playback must also cleanly no-op without throwing
    synth.setMuted(true);
    expect(synth.muted).toBe(true);
    expect(() => synth.playAwakenRitual()).not.toThrow();
    expect(() => synth.playHitmarker(5)).not.toThrow();
    expect(() => synth.playShockwave()).not.toThrow();
    expect(() => synth.playArcCrackle(0.8, 0)).not.toThrow();

    expect(() => synth.dispose()).not.toThrow();
  });

  it('renders MythHudFx hitmarker pool, crest banner, and ritual overlay cleanly with zero shadowBlur', () => {
    const fx = new MythHudFx();
    const { ctx, calls, shadowBlurs } = createMockCtx();

    // Exercise circular hitmarker pool (5 concurrent triggers over 4-slot pool)
    fx.triggerHitmarker('MACH BREAK', 4, 640, 360);
    fx.triggerHitmarker('6G SURGE', 2, 520, 310);
    fx.triggerHitmarker('COBRA PSM', 4);
    fx.triggerHitmarker('FLY-BY ACE', 3, 710, 290);
    fx.triggerHitmarker('OVERLOAD STRIKE', 5, 660, 340);

    // Trigger Crest Banner + Awaken Ritual overlay
    fx.triggerCrestBanner('OVERLOAD · TIER V', 'SOVEREIGN STORM PEAK', 5);
    fx.triggerRitualOverlay();

    // Render across active animation timeline (entrance -> peak -> decay -> expiry)
    for (const tSec of [10.0, 10.12, 10.6, 11.45, 13.5]) {
      expect(() =>
        fx.render(ctx, {
          width: 1280,
          height: 720,
          dpr: 2,
          timeSec: tSec,
          active: true,
          charge: 0.96,
          tier: 5,
          ritualPhase: 0,
          ab: 1,
          gLoad: 8.5,
          mach: 1.25,
          reticleX: 640,
          reticleY: 360,
          showReticle: true,
        }),
      ).not.toThrow();
    }

    // Strict zero shadowBlur invariant (Valorant performance contract)
    expect(Math.max(0, ...shadowBlurs)).toBe(0);
    const texts = calls.filter((c) => c.fn === 'fillText').map((c) => String(c.args[0]));
    expect(texts.some((s) => s.includes('STORM'))).toBe(true);
    expect(texts.some((s) => s.includes('OVERLOAD · TIER V'))).toBe(true);
    expect(texts.some((s) => s.includes('OVERLOAD STRIKE'))).toBe(true);

    // Inactive render & reset must safely no-op
    fx.reset();
    const beforeInactive = calls.length;
    fx.render(ctx, {
      width: 1280,
      height: 720,
      dpr: 1,
      timeSec: 15.0,
      active: false,
      charge: 0,
      tier: 0,
      ritualPhase: 0,
      ab: 0,
      gLoad: 1,
      mach: 0,
      reticleX: 640,
      reticleY: 360,
      showReticle: false,
    });
    expect(calls.length).toBe(beforeInactive);
  });
});
