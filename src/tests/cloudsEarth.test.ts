import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { CLOUD_NOISE_SIZE, generateCloudNoise } from '../rendering/cloudNoiseGenerator';
import { VolumetricCloudPass } from '../rendering/VolumetricClouds';
import {
  AtmosphereShader,
  ATMOSPHERE_CONFIGS,
  ATMOSPHERE_SUN_POWER,
  MOON_ANGULAR_RADIUS_RAD,
  SUN_ANGULAR_RADIUS_RAD,
  atmosphereShellScale,
} from '../rendering/AtmosphereShader';
import {
  AERIAL_PERSPECTIVE_GLSL,
  CLOUD_SHADOW_ALT,
  CLOUD_SHADOW_NOISE,
  CLOUD_SHADOW_ON,
  CLOUD_SHADOW_PARAMS,
  CLOUD_SHADOW_SAMPLER_GLSL,
  SKY_CIRRUS,
  computeAtmosphericStarVisibility,
} from '../rendering/AerialPerspective';
import { EarthMaterial } from '../rendering/EarthMaterial';
import { EarthClouds } from '../flight/EarthClouds';
import { earthElevation } from '../explorer/Elevation';

async function waitForNoise(pass: VolumetricCloudPass, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pass.isNoiseReady() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('Sculpted Volumetric Clouds, Chappuis Ozone Atmosphere & Photoreal Earth Surface', () => {
  const passes: VolumetricCloudPass[] = [];
  const prevDisabled = earthElevation.disabled;

  afterEach(() => {
    earthElevation.disabled = prevDisabled;
    while (passes.length > 0) passes.pop()?.dispose();
    CLOUD_SHADOW_ON.value = 0;
  });

  it('packs Perlin-Worley base, multi-octave cauliflower Worley, and 3D curl turbulence rapidly', () => {
    expect(CLOUD_NOISE_SIZE).toBe(64);
    const t0 = performance.now();
    const vol = generateCloudNoise(32);
    const elapsedMs = performance.now() - t0;

    expect(vol.data.length).toBe(32 * 32 * 32 * 4);
    expect(vol.mean).toBeGreaterThan(0.38);
    expect(vol.mean).toBeLessThan(0.62);
    expect(elapsedMs).toBeLessThan(2000);

    // Every channel must carry strong dynamic range for crisp Worley cauliflower & curl carving
    for (let ch = 0; ch < 4; ch++) {
      let min = 255;
      let max = 0;
      for (let i = ch; i < vol.data.length; i += 4) {
        if (vol.data[i] < min) min = vol.data[i];
        if (vol.data[i] > max) max = vol.data[i];
      }
      expect(max - min).toBeGreaterThan(100);
    }
  });

  it('synchronizes volumetric cloud shadows into shared AerialPerspective uniforms and cleans up on hide/dispose', async () => {
    earthElevation.disabled = true;
    const pass = new VolumetricCloudPass(0.66);
    passes.push(pass);
    const clouds = new EarthClouds(pass);
    await waitForNoise(pass);

    const surface = new THREE.Mesh(new THREE.SphereGeometry(1, 8, 8));
    surface.updateWorldMatrix(true, false);
    const centre = new THREE.Vector3(0, 0, 0);
    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.001, 10000);
    const kmPerUnit = 6378.137;
    cam.position.set(1 + 7.5 / kmPerUnit, 0, 0);

    // Daytime high sun -> warm ivory sun color vs cool blue shadow bounce
    const daySun = new THREE.Vector3(0.82, 0.45, 0.35).normalize();
    clouds.update(true, surface, centre, cam, 35.974, -111.929, 5.4, kmPerUnit, daySun, 'auto', 0);
    expect(pass.enabled).toBe(true);
    expect(CLOUD_SHADOW_ON.value).toBe(1);
    expect(CLOUD_SHADOW_NOISE.value).toBeInstanceOf(THREE.Data3DTexture);
    expect(CLOUD_SHADOW_NOISE.value.image.width).toBe(64);
    expect(CLOUD_SHADOW_PARAMS.value.x).toBeGreaterThan(0.3);
    expect(CLOUD_SHADOW_ALT.value.y).toBeGreaterThan(CLOUD_SHADOW_ALT.value.x);
    expect(SKY_CIRRUS.value).toBeGreaterThan(0.2);
    // Warm sunlit crests vs cool cobalt shadow undersides
    expect(pass.u.uSunCol.value.r).toBeGreaterThan(pass.u.uSunCol.value.b);
    expect(pass.u.uGroundAmb.value.b).toBeGreaterThan(pass.u.uGroundAmb.value.r);

    // Low sunset sun -> rich amber-orange forward scatter sun palette
    const sunsetSun = new THREE.Vector3(0.05, 0.99, 0.0).normalize();
    clouds.update(true, surface, centre, cam, 35.974, -111.929, 5.4, kmPerUnit, sunsetSun, 'auto', 0);
    expect(pass.u.uSunCol.value.r).toBeGreaterThan(pass.u.uSunCol.value.b * 1.6);

    clouds.hide();
    expect(pass.enabled).toBe(false);
    expect(CLOUD_SHADOW_ON.value).toBe(0);
    clouds.dispose();
  });

  it('includes Chappuis Ozone 25 km absorption and multi-scattering in AtmosphereShader', () => {
    expect(ATMOSPHERE_CONFIGS.Earth).toBeDefined();
    expect(ATMOSPHERE_SUN_POWER).toBeGreaterThan(0);
    expect(atmosphereShellScale('Earth', 6371)).toBeCloseTo(1 + 100 / 6371, 5);

    const earthAtmo = AtmosphereShader.createAtmosphereMaterial('Earth', 6371);
    expect(earthAtmo).not.toBeNull();
    const frag = earthAtmo!.fragmentShader;
    expect(frag).toContain('EARTH_BETA_OZONE');
    expect(frag).toContain('ozoneDensity');
    expect(frag).toContain('sumMs');
    expect(earthAtmo!.uniforms.uIsEarth.value).toBe(1);
    earthAtmo!.dispose();

    // Star visibility transitions smoothly from drowned in daytime troposphere to clear in space
    expect(computeAtmosphericStarVisibility({ altKm: 2, scaleHeightKm: 8.5, topKm: 100, sunUp: 0.5 })).toBeLessThan(0.01);
    expect(computeAtmosphericStarVisibility({ altKm: 120, scaleHeightKm: 8.5, topKm: 100, sunUp: 0.5 })).toBe(1);
  });

  it('wires Chappuis Ozone aerial perspective, shared cloud shadow sampler, and 3-cascade ocean waves on EarthMaterial', () => {
    expect(AERIAL_PERSPECTIVE_GLSL).toContain('betaO');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('volumetricCloudShadow');
    expect(CLOUD_SHADOW_NOISE.value).toBeInstanceOf(THREE.Data3DTexture);

    const dummyTex = new THREE.DataTexture(new Uint8Array([20, 40, 120, 255]), 1, 1);
    const mat = EarthMaterial.createSurfaceMaterial(dummyTex);
    expect(mat.uniforms.uVolCloudShadowOn).toBe(CLOUD_SHADOW_ON);
    expect(mat.uniforms.tVolCloudNoise).toBe(CLOUD_SHADOW_NOISE);
    expect(mat.uniforms.uTime).toBeDefined();
    expect(mat.fragmentShader).toContain('oceanWaveSlope');
    expect(mat.fragmentShader).toContain('volumetricCloudShadow');
    expect(mat.fragmentShader).toContain('sssEmerald');
    mat.dispose();
    dummyTex.dispose();
  });

  it('enforces anti-pixelation cloud scale floor (>=0.62) and natural non-blue-washed aerial haze', () => {
    const pass = new VolumetricCloudPass(0.74);
    passes.push(pass);
    pass.setSize(1280, 720);
    // Adaptive quality must never drop clouds below 0.62x resolution (eliminates half-res blocky pixels)
    pass.setAdaptiveQuality(0.4, 0.8);
    expect(pass.u.uStepScale.value).toBeCloseTo(0.8, 3);
    // Natural pale daylight sky haze in AERIAL_PERSPECTIVE_GLSL (no electric blue washout on Nepal/Everest)
    expect(AERIAL_PERSPECTIVE_GLSL).toContain('vec3(0.46, 0.62, 0.84)');
    expect(AERIAL_PERSPECTIVE_GLSL).not.toContain('vec3(0.18, 0.44, 0.88)');
  });

  it('implements Takram dual-layer clouds, 3D volumetric shadowLength crepuscular shafts, and Playdead clipAABB temporal resolve', () => {
    const pass = new VolumetricCloudPass(0.74);
    passes.push(pass);
    pass.setSize(1280, 720);

    // Shadow-length texture stays safely null until enabled & rendered with valid noise
    expect(pass.getShadowLengthTexture()).toBeNull();

    const internal = pass as unknown as {
      march: { material: THREE.ShaderMaterial };
      shadowMarchMat: THREE.ShaderMaterial;
      reprojectMat: THREE.ShaderMaterial;
      upsampleMat: THREE.ShaderMaterial;
    };
    const marchFrag = internal.march.material.fragmentShader;
    const shadowFrag = internal.shadowMarchMat.fragmentShader;
    const reprojFrag = internal.reprojectMat.fragmentShader;
    const upFrag = internal.upsampleMat.fragmentShader;

    // Dual-layer Takram clouds + 8-oct Kulla-Conty MS + Frostbite energy-conserving step integration
    expect(marchFrag).toContain('shapeAlteringFunction');
    expect(marchFrag).toContain('approximateMultipleScattering');
    expect(marchFrag).toContain('takramPhase');
    expect(marchFrag).toContain('scatteringIntegral');
    expect(marchFrag).not.toContain('isnan(');

    // Half-res 3D volumetric shadowLength crepuscular sun shafts + exponential haze
    expect(shadowFrag).toContain('cloudShadowAt');
    expect(shadowFrag).toContain('MAX_SHAFT_KM');
    expect(shadowFrag).toContain('sunlitScatter');
    expect(shadowFrag).toContain('hazeTrans');
    expect(upFrag).toContain('tShadowLength');
    expect(upFrag).toContain('HAZE_ALBEDO');

    // Playdead / Salvi clipAABB temporal variance clipping
    expect(reprojFrag).toContain('clipAABB');
    expect(reprojFrag).not.toContain('isnan(');
  });

  it('supports 2-layer Beer-Lambert + 4-tap IGN Vogel-Disk PCF cloud shadows, live water cloud reflections, and Takram anti-aliased HDR solar disc', () => {
    // Shared AerialPerspective shadow & reflection helpers
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('csIgn');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('csVogelDisk');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('csShapeAltering');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('csLayerDensity');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('hLow');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('hHigh');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).toContain('sampleSkyCloudReflection');
    expect(CLOUD_SHADOW_SAMPLER_GLSL).not.toContain('isnan(');

    // EarthMaterial wires moving cloud reflections on ocean water
    const dummyTex = new THREE.DataTexture(new Uint8Array([20, 40, 120, 255]), 1, 1);
    const earthMat = EarthMaterial.createSurfaceMaterial(dummyTex);
    expect(earthMat.fragmentShader).toContain('sampleSkyCloudReflection');
    expect(earthMat.fragmentShader).toContain('volumetricCloudShadow');
    earthMat.dispose();
    dummyTex.dispose();

    // Takram anti-aliased linear-HDR physical solar disc & Oren-Nayar lunar disc
    expect(SUN_ANGULAR_RADIUS_RAD).toBeCloseTo(0.004675, 5);
    expect(MOON_ANGULAR_RADIUS_RAD).toBeCloseTo(0.00451, 5);

    const earthAtmo = AtmosphereShader.createAtmosphereMaterial('Earth', 6371);
    expect(earthAtmo).not.toBeNull();
    const frag = earthAtmo!.fragmentShader;
    expect(frag).toContain('cosSunAngularRadius');
    expect(frag).toContain('fragmentAngle');
    expect(frag).toContain('orenNayarDiffuse');
    expect(earthAtmo!.uniforms.uSolarDiscRadiance.value).toBeGreaterThanOrEqual(18);
    earthAtmo!.dispose();

    // Depth-tested low-altitude HDR solar disc overlay mesh
    const discOverlay = AtmosphereShader.createSolarDiscOverlay();
    expect(discOverlay.name).toBe('earth_hdr_solar_disc');
    expect(discOverlay.material.depthTest).toBe(true);
    expect(discOverlay.material.uniforms.uSolarDiscRadiance.value).toBeGreaterThanOrEqual(18);
    expect(discOverlay.material.fragmentShader).toContain('cosSunAngularRadius');
    discOverlay.geometry.dispose();
    discOverlay.material.dispose();
  });
});
