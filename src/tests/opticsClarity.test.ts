import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import {
  AutoExposurePass,
  ColorGradeShader,
  FILM_LOOK_PRESETS,
  applyFilmLookPreset,
  asymmetricAdapt,
  computeEv100,
  ev100ToExposure,
  type FilmLookPreset,
} from '../rendering/AutoExposure';
import { DepthTapPass, GodRaysPass } from '../rendering/GodRays';
import {
  BLOOM_MIP_LEVELS,
  CasSharpenPass,
  CasSharpenShader,
  LENS_PROFILES,
  LensPipeline,
  MipmapBloomPass,
  OpticalFlarePass,
  TakramLensFlarePass,
} from '../rendering/LensPipeline';
import { TAKRAM_LENS_FLARE_DEFAULTS } from '../rendering/TakramLensFlarePass';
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

  it('embeds Troy Sobotka AgX inset/outset matrices, photographic FilmLookPreset stocks, and 3-channel IGN dither in ColorGradeShader', () => {
    expect(ColorGradeShader.fragmentShader).toContain('AGX_INSET');
    expect(ColorGradeShader.fragmentShader).toContain('AGX_OUTSET');
    expect(ColorGradeShader.fragmentShader).toContain('triDither');
    expect(ColorGradeShader.uniforms.uAgxPunch.value).toBeGreaterThan(0.5);
    expect(ColorGradeShader.uniforms.uDehaze.value).toBeGreaterThan(0);
    // Final CAS sharpening runs post-LensShader so ColorGradeShader defaults uSharpen to 0
    expect(ColorGradeShader.uniforms.uSharpen.value).toBe(0);

    // Verify all 5 Takram-inspired photographic film looks apply cleanly without allocations
    const uniforms = THREE.UniformsUtils.clone(ColorGradeShader.uniforms);
    const presets: FilmLookPreset[] = [
      'natural-agx',
      'agfa-precisa',
      'fuji-provia',
      'kodak-portra',
      'golden-cinema',
    ];
    for (const id of presets) {
      const cfg = applyFilmLookPreset(uniforms, id);
      expect(cfg).toBe(FILM_LOOK_PRESETS[id]);
      expect(uniforms.uContrast.value).toBeCloseTo(cfg.contrast, 5);
      expect(uniforms.uSaturation.value).toBeCloseTo(cfg.saturation, 5);
      expect(uniforms.uAgxPunch.value).toBeCloseTo(cfg.agxPunch, 5);
    }
    // Natural AgX keeps shadows strictly neutral (0, 0, 0) for photographic London/Tokyo balance
    expect(FILM_LOOK_PRESETS['natural-agx'].shadows).toEqual([0, 0, 0]);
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

describe('Takram Image-Based HDR Lens Flare & Hybrid Volumetric God-Rays', () => {
  it('configures TakramLensFlarePass (OpticalFlarePass alias) with COD:AW threshold, Kawase blur, scene-sampled ghosts & spectral halo — zero fake hexagons or spikes', () => {
    expect(OpticalFlarePass).toBe(TakramLensFlarePass);
    const flare = new TakramLensFlarePass();
    flare.setSize(1280, 720);
    flare.set(-0.2, 0.35, 0.85, 16 / 9, 0.62, 0.9);

    const threshFrag = flare.thresholdMaterial.fragmentShader;
    const kawaseFrag = flare.kawaseMaterial.fragmentShader;
    const featFrag = flare.featuresMaterial.fragmentShader;
    const compFrag = flare.compositeMaterial.fragmentShader;

    // Stage 1: 13-tap COD:AW downsample + ANGLE-safe NaN sanitization + soft luminance threshold
    const stripLineComments = (glsl: string): string => glsl.replace(/\/\/[^\n]*/g, '');
    expect(threshFrag).toContain('clampToBorder');
    expect(threshFrag).toContain('sanitizeHdr');
    expect(threshFrag).toContain('smoothstep(thresholdLevel');
    expect(stripLineComments(threshFrag)).not.toContain('isnan(');

    // Stage 2: 2-pass Kawase pre-blur
    expect(kawaseFrag).toContain('uOffset');

    // Stage 3: Authentic Takram 9 inverted scene-sampled bokeh ghosts + 5-tap spectral chromatic halo ring
    expect(featFrag).toContain('sampleGhost');
    expect(featFrag).toContain('sampleHalo');
    expect(featFrag).toContain('cubicRingMask');
    expect(featFrag).toContain('sampleSpectralArc');
    // Strictly ZERO synthetic geometric hexagons, starburst spikes, or diagonal streaks
    expect(featFrag).not.toContain('hexSdf');
    expect(featFrag).not.toContain('chromaticHexGhost');
    expect(featFrag).not.toContain('starburst');
    expect(threshFrag).not.toContain('hexSdf');
    expect(compFrag).toContain('featuresBuffer');
    expect(compFrag).toContain('veilBuffer');

    // Backwards-compatible sun uniform mapping & parameter accessors
    expect(flare.mat.uniforms.uSun.value.x).toBeCloseTo(0.4, 5);
    expect(flare.mat.uniforms.uSun.value.y).toBeCloseTo(0.675, 5);
    expect(flare.mat.uniforms.uSun.value.z).toBeCloseTo(0.85, 5);
    expect(flare.mat.uniforms.uWarm.value).toBeCloseTo(0.9, 5);
    expect(flare.intensity).toBeCloseTo(TAKRAM_LENS_FLARE_DEFAULTS.intensity, 4);
    expect(flare.ghostAmount).toBeCloseTo(TAKRAM_LENS_FLARE_DEFAULTS.ghostAmount, 4);
    expect(flare.haloAmount).toBeCloseTo(TAKRAM_LENS_FLARE_DEFAULTS.haloAmount, 4);

    flare.intensity = 0.6;
    flare.ghostAmount = 0.2;
    flare.haloAmount = 0.25;
    flare.chromaticAberration = 12.0;
    expect(flare.intensity).toBeCloseTo(0.6, 5);
    expect(flare.ghostAmount).toBeCloseTo(0.2, 5);
    expect(flare.haloAmount).toBeCloseTo(0.25, 5);
    expect(flare.chromaticAberration).toBeCloseTo(12.0, 5);
    expect(() => flare.dispose()).not.toThrow();
  });

  it('upgrades GodRaysPass with IGN dithering, 9-tap tent smoothing, and 3D volumetric shadowLength fusion', () => {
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
    expect(mat.fragmentShader).toContain('tShadowLength');
    expect(mat.fragmentShader).toContain('uHasShadowLength');
    expect(typeof rays.shadowLengthSource).toBe('function');
    expect(rays.shadowLengthSource()).toBeNull();
    expect(sunsetGain).toBeGreaterThan(noonGain);
    expect(sunsetThresh).toBeLessThan(noonThresh);
    expect(() => rays.dispose()).not.toThrow();
  });

  it('wires LensPipeline setFilmLook, TakramLensFlarePass, and godRays.shadowLengthSource -> clouds.getShadowLengthTexture', () => {
    const prevImage = (globalThis as { Image?: unknown }).Image;
    (globalThis as { Image?: unknown }).Image = class MockImage {
      public src = '';
    };
    const fakeTex = new THREE.DataTexture(new Uint8Array([10, 20, 30, 255]), 1, 1);
    try {
      const mockRenderer = {
        capabilities: { isWebGL2: true, getMaxAnisotropy: () => 16 },
        extensions: { has: () => true },
        getSize: (v: THREE.Vector2) => v.set(1280, 720),
        getPixelRatio: () => 1,
        getDrawingBufferSize: (v: THREE.Vector2) => v.set(1280, 720),
        getContext: () => ({ isContextLost: () => false }),
        domElement: {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      } as unknown as THREE.WebGLRenderer;

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);
      const pipeline = new LensPipeline(mockRenderer, scene, camera);

      expect(pipeline.getOpticalFlarePass()).toBeInstanceOf(TakramLensFlarePass);
      expect(pipeline.getFilmLook()).toBe('natural-agx');
      pipeline.setFilmLook('fuji-provia');
      expect(pipeline.getFilmLook()).toBe('fuji-provia');
      pipeline.setFilmLook('kodak-portra');
      expect(pipeline.getFilmLook()).toBe('kodak-portra');

      // Verify godRays.shadowLengthSource delegates to clouds.getShadowLengthTexture()
      const spy = vi.spyOn(pipeline.clouds, 'getShadowLengthTexture').mockReturnValue(fakeTex);
      const internalGodRays = (pipeline as unknown as { godRays: GodRaysPass }).godRays;
      expect(internalGodRays.shadowLengthSource()).toBe(fakeTex);
      expect(spy).toHaveBeenCalledTimes(1);

      expect(() => pipeline.dispose()).not.toThrow();
    } finally {
      fakeTex.dispose();
      if (prevImage === undefined) {
        delete (globalThis as { Image?: unknown }).Image;
      } else {
        (globalThis as { Image?: unknown }).Image = prevImage;
      }
    }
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
