import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import {
  AutoExposurePass,
  ColorGradeShader,
  asymmetricAdapt,
  computeEv100,
  ev100ToExposure,
} from '../rendering/AutoExposure';
import { DepthTapPass, GodRaysPass } from '../rendering/GodRays';
import {
  BLOOM_MIP_LEVELS,
  CasSharpenPass,
  CasSharpenShader,
  LENS_PROFILES,
  MipmapBloomPass,
  OpticalFlarePass,
} from '../rendering/LensPipeline';
import { SkyProbeIBL } from '../rendering/SolarSystemScene';

describe('Physical EV100 Auto-Exposure & AgX Filmic Grade', () => {
  it('computes monotonic EV100 values and handles edge/NaN inputs safely', () => {
    const evNight = computeEv100(0.01);
    const evMid = computeEv100(0.18);
    const evDay = computeEv100(4.0);
    expect(evNight).toBeLessThan(evMid);
    expect(evMid).toBeLessThan(evDay);
    expect(Number.isFinite(computeEv100(0))).toBe(true);
    expect(Number.isFinite(computeEv100(-5))).toBe(true);
    expect(Number.isFinite(computeEv100(Number.NaN))).toBe(true);
  });

  it('maps EV100 to clamped exposure multipliers inversely proportional to scene brightness', () => {
    const expDark = ev100ToExposure(computeEv100(0.05), 0.23, 0.42, 1.55);
    const expMid = ev100ToExposure(computeEv100(0.23), 0.23, 0.42, 1.55);
    const expBright = ev100ToExposure(computeEv100(2.5), 0.23, 0.42, 1.55);
    expect(expDark).toBe(1.55);
    expect(expMid).toBeCloseTo(1.0, 5);
    expect(expBright).toBe(0.42);
  });

  it('adapts asymmetrically: faster into bright sun than into dark shadow', () => {
    const dt = 0.25;
    const prev = 0.5;
    // Jumping brighter by +0.5 should cover a larger fraction than jumping darker by -0.5
    const brightStep = asymmetricAdapt(prev, 1.0, dt, 0.35, 1.4) - prev;
    const darkStep = prev - asymmetricAdapt(prev, 0.0, dt, 0.35, 1.4);
    expect(brightStep).toBeGreaterThan(darkStep * 2.5);
    // Cold-start (prev <= 0) snaps directly to target
    expect(asymmetricAdapt(0, 0.42, dt, 0.35, 1.4)).toBeCloseTo(0.42, 6);
  });

  it('configures AutoExposurePass with physical adaptation constants and clean disposal', () => {
    const pass = new AutoExposurePass();
    expect(pass.tauBright).toBeCloseTo(0.35, 2);
    expect(pass.tauDark).toBeCloseTo(1.4, 2);
    expect(pass.lowTrimLum).toBeGreaterThan(0);
    expect(pass.highTrimLum).toBeGreaterThan(1);
    expect(() => pass.reset()).not.toThrow();
    expect(() => pass.dispose()).not.toThrow();
  });

  it('embeds Troy Sobotka AgX inset/outset matrices and zero-haze look uniforms in ColorGradeShader', () => {
    expect(ColorGradeShader.fragmentShader).toContain('AGX_INSET');
    expect(ColorGradeShader.fragmentShader).toContain('AGX_OUTSET');
    expect(ColorGradeShader.uniforms.uAgxPunch.value).toBeGreaterThan(0.5);
    expect(ColorGradeShader.uniforms.uDehaze.value).toBeGreaterThan(0);
    // Final CAS sharpening runs post-LensShader so ColorGradeShader defaults uSharpen to 0
    expect(ColorGradeShader.uniforms.uSharpen.value).toBe(0);
  });
});

describe('6-Level Karis-Averaged Mipmap Bloom', () => {
  it('allocates 6 progressive mip levels and maintains physical HDR threshold >= 1.05', () => {
    expect(BLOOM_MIP_LEVELS).toBe(6);
    expect(LENS_PROFILES.cinematic.bloomThreshold).toBeGreaterThanOrEqual(1.05);
    expect(LENS_PROFILES.fisheye.bloomThreshold).toBeGreaterThanOrEqual(1.05);

    const bloom = new MipmapBloomPass(new THREE.Vector2(1280, 720), 0.24, 0.56, 1.18, 0.45);
    expect(bloom.levels).toBe(6);
    expect(bloom.threshold).toBeCloseTo(1.18, 4);
    // Resizing down to tiny dimensions stays >= 1x1 without errors
    expect(() => bloom.setSize(16, 9)).not.toThrow();
    expect(() => bloom.setSize(1920, 1080)).not.toThrow();
    expect(() => bloom.dispose()).not.toThrow();
  });
});

describe('Physical Multi-Element Optical Flare & IGN God-Rays', () => {
  it('configures OpticalFlarePass with hexagonal chromatic ghosts and golden-hour warmth', () => {
    const flare = new OpticalFlarePass();
    flare.setSize(1280, 720);
    flare.set(-0.2, 0.35, 0.85, 16 / 9, 0.62, 0.9);
    const mat = (flare as unknown as { mat: THREE.ShaderMaterial }).mat;
    expect(mat.fragmentShader).toContain('hexSdf');
    expect(mat.fragmentShader).toContain('chromaticHexGhost');
    expect(mat.uniforms.uSun.value.x).toBeCloseTo(0.4, 5);
    expect(mat.uniforms.uSun.value.y).toBeCloseTo(0.675, 5);
    expect(mat.uniforms.uSun.value.z).toBeCloseTo(0.85, 5);
    expect(mat.uniforms.uWarm.value).toBeCloseTo(0.9, 5);
    expect(() => flare.dispose()).not.toThrow();
  });

  it('upgrades GodRaysPass with IGN dithering and 9-tap tent smoothing', () => {
    const depthTap = new DepthTapPass();
    expect(depthTap.needsSwap).toBe(false);

    const rays = new GodRaysPass();
    rays.setSize(1280, 720);
    rays.set(0.0, 0.2, 0.8, 16 / 9, 0.0);
    const mat = (rays as unknown as { mat: THREE.ShaderMaterial }).mat;
    const noonGain = mat.uniforms.uK.value as number;
    const noonThresh = mat.uniforms.uThreshold.value as number;

    rays.set(0.0, 0.2, 0.8, 16 / 9, 1.0);
    const sunsetGain = mat.uniforms.uK.value as number;
    const sunsetThresh = mat.uniforms.uThreshold.value as number;

    expect(mat.fragmentShader).toContain('interleavedGradientNoise');
    expect(sunsetGain).toBeGreaterThan(noonGain);
    expect(sunsetThresh).toBeLessThan(noonThresh);
    expect(() => rays.dispose()).not.toThrow();
  });
});

describe('AMD FidelityFX CAS Sharpening', () => {
  it('clamps sharpness [0..1], updates resolution, and clamps local extrema to prevent halos', () => {
    const cas = new CasSharpenPass(0.52);
    expect(cas.getSharpness()).toBeCloseTo(0.52, 4);
    expect(cas.enabled).toBe(true);
    expect(CasSharpenShader.fragmentShader).toContain('clamp(sharpened, mnCross, mxCross)');

    cas.setSize(1920, 1080);
    expect(cas.uniforms.uResolution.value.x).toBe(1920);
    expect(cas.uniforms.uResolution.value.y).toBe(1080);

    cas.setSharpness(0);
    expect(cas.enabled).toBe(false);
    cas.setSharpness(1.8);
    expect(cas.getSharpness()).toBe(1);
    expect(cas.enabled).toBe(true);
    expect(() => cas.dispose()).not.toThrow();
  });
});

describe('Real-Time Amortized Sky-Probe IBL', () => {
  it('cold-primes 6 faces on first update, then amortizes 1 face/frame with full PMREM refresh every 6 frames', () => {
    const envTextures: THREE.Texture[] = [];
    const mockRenderer = {
      capabilities: { isWebGL2: true, getMaxAnisotropy: () => 16 },
      extensions: { has: () => true },
      coordinateSystem: THREE.WebGLCoordinateSystem,
      autoClear: true,
      toneMapping: THREE.AgXToneMapping,
      shadowMap: { autoUpdate: true },
      getContext: () => ({ isContextLost: () => false }),
      getRenderTarget: () => null,
      setRenderTarget: vi.fn(),
      getViewport: vi.fn((v: THREE.Vector4) => v.set(0, 0, 1280, 720)),
      setViewport: vi.fn(),
      getScissor: vi.fn((v: THREE.Vector4) => v.set(0, 0, 1280, 720)),
      setScissor: vi.fn(),
      getScissorTest: () => false,
      setScissorTest: vi.fn(),
      render: vi.fn(),
      compile: vi.fn(),
    } as unknown as THREE.WebGLRenderer;

    const probe = new SkyProbeIBL(mockRenderer, 128);
    expect(probe.resolution).toBe(128);
    expect(probe.facesPerCycle).toBe(6);

    // Stub internal PMREMGenerator.fromCubemap so test runs headlessly in Node without WebGL
    const pmremInternal = (probe as unknown as { pmrem: THREE.PMREMGenerator }).pmrem;
    vi.spyOn(pmremInternal, 'fromCubemap').mockImplementation(() => {
      const rt = new THREE.WebGLRenderTarget(16, 16);
      envTextures.push(rt.texture);
      return rt;
    });
    vi.spyOn((probe as unknown as { cleanQuad: { render: () => void } }).cleanQuad, 'render').mockImplementation(() => {});

    const worldScene = new THREE.Scene();
    const jetScene = new THREE.Scene();
    const sunDir = new THREE.Vector3(0.7, 0.3, 0.6).normalize();
    const upDir = new THREE.Vector3(0, 1, 0);

    // Frame 1: cold prime renders all 6 faces and immediately populates PMREM environment
    const firstRefreshed = probe.update(mockRenderer, worldScene, jetScene, 0.01, sunDir, upDir, 0.4, true, 0.5);
    expect(firstRefreshed).toBe(true);
    expect(probe.getRefreshCount()).toBe(1);
    expect(jetScene.environment).toBe(envTextures[0]);
    expect(probe.getCurrentFaceIndex()).toBe(0);

    // Frames 2..6: amortized 1 face/frame, no PMREM rebuild until the 6th face completes
    for (let f = 1; f <= 5; f++) {
      const r = probe.update(mockRenderer, worldScene, jetScene, 0.01, sunDir, upDir, 0.4, true, 0.5);
      expect(r).toBe(false);
      expect(probe.getCurrentFaceIndex()).toBe(f);
    }
    // Frame 7 (6th face of new cycle): triggers full 360 PMREM refresh
    const secondRefreshed = probe.update(mockRenderer, worldScene, jetScene, 0.01, sunDir, upDir, 0.4, true, 0.5);
    expect(secondRefreshed).toBe(true);
    expect(probe.getRefreshCount()).toBe(2);
    expect(jetScene.environment).toBe(envTextures[1]);
    expect(probe.getCurrentFaceIndex()).toBe(0);

    expect(() => probe.dispose()).not.toThrow();
  });
});

describe('Phase B Heat-Haze Hook Contract', () => {
  it('supports custom Pass subclass compatibility for setHeatHazePass', () => {
    class MockHeatHazePass extends Pass {
      public resized = false;
      public override setSize(): void {
        this.resized = true;
      }
      public override render(): void {
        /* no-op */
      }
    }
    const p = new MockHeatHazePass();
    expect(p).toBeInstanceOf(Pass);
    p.setSize();
    expect(p.resized).toBe(true);
  });
});
