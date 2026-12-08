/**
 * The air between the eye and the ground, shared by Google's 3D tiles (PhotorealEarth) and the
 * globe under them (EarthMaterial), so the two always match.
 *
 * Physically exact Rayleigh + Mie + Chappuis Ozone extinction with 3-point Simpson height
 * integration so mid-range canyons, mesas, and coastlines (5-60 km) stay razor-crisp and rich
 * while distant horizons (80-260 km) melt smoothly into deep sapphire atmospheric perspective.
 *
 * Also hosts shared cloud-shadow uniform references synchronized live from `VolumetricCloudPass`
 * so BOTH Google Photorealistic 3D Tiles and the fallback Earth globe receive pixel-accurate
 * cool-blue cumulus shadows matching the volumetric cloud clusters overhead.
 */
import * as THREE from 'three';

/**
 * The night's own light, shared by every material that draws the ground or the air (set once a
 * frame by the scene from where the Moon really is and how much of it is lit):
 *  - NIGHT_AIR: the glow of the air itself after dark (starlight, airglow and, above all, the
 *    Moon's light scattered in the haze);
 *  - MOON_LIGHT: the Moon's light on the ground (colour x strength, 0 with the Moon down or new);
 *  - MOON_DIR: towards the Moon (world), for its glitter on water.
 * Strengths are for the eye adapted to the dark (as a night photograph or a film's night is), not
 * the photometric 1/400,000 of sunlight: a full Moon lights the land enough to see it clearly.
 */
export const NIGHT_AIR = { value: new THREE.Vector3(0.02, 0.026, 0.045) };
export const MOON_LIGHT = { value: new THREE.Vector3(0, 0, 0) };
export const MOON_DIR = { value: new THREE.Vector3(0, 1, 0) };

/**
 * Shared star & Milky Way visibility multiplier (0 = fully drowned out by sunlit daytime sky,
 * 1 = full deep-space / night visibility). Bound by CatalogueStars, MilkyWayVolume, and
 * MilkyWayGalaxy; driven by JetController, SkyAtmosphere, and AtmosphereShader.
 */
export const SKY_STAR_VISIBILITY = { value: 1 };

/**
 * Shared Earth overcast / storm cloud cover (0 = clear blue sky, 1 = heavy storm deck).
 * Driven by Weather when precipitation is active so rain/snow never falls out of a bright sunny sky.
 */
export const SKY_OVERCAST = { value: 0 };

/** High-altitude 9-12 km cirrus & mountain banner cloud coverage (0..1), driven by live Open-Meteo. */
export const SKY_CIRRUS = { value: 0.34 };
/** Live geomagnetic Aurora Borealis / Australis intensity (0..1), driven by NOAA SWPC Kp oval. */
export const SKY_AURORA = { value: 0 };
/** Physically-based 42°/51° double rainbow strength (0..1) when sunlight meets active rain/showers. */
export const SKY_RAINBOW = { value: 0 };
/** Supercell hail-core teal-green storm horizon scatter tint (0..1) during severe thunderstorms. */
export const SKY_STORM_TINT = { value: 0 };
/** Monotonic sky/weather animation clock (seconds) for cirrus drift & aurora curtain shimmer. */
export const SKY_TIME = { value: 0 };
/** Live Open-Meteo + seasonal snow cover boost (0..1) for slope-masked snow accumulation on terrain. */
export const GROUND_SNOW = { value: 0 };
/** Live rain / storm / humidity PBR surface wetness (0..1) for reflective wet roofs & roads. */
export const GROUND_WETNESS = { value: 0 };
/** Exponential height-pooled valley fog density (0..1) for Yosemite-style mist & crepuscular glow. */
export const VALLEY_FOG = { value: 0 };

/**
 * Live Volumetric Cloud-to-Ground Shadow State shared automatically between `VolumetricCloudPass`,
 * `PhotorealEarth`, and `EarthMaterial` so ground shadows match every cumulus turret overhead 1:1.
 */
function createDefaultShadowNoise3D(): THREE.Data3DTexture {
  const tex = new THREE.Data3DTexture(new Uint8Array([128, 128, 128, 128]), 1, 1, 1);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.wrapR = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

export const CLOUD_SHADOW_ON = { value: 0 };
export const CLOUD_SHADOW_NOISE: { value: THREE.Data3DTexture } = { value: createDefaultShadowNoise3D() };
export const CLOUD_SHADOW_EAST = { value: new THREE.Vector3(1, 0, 0) };
export const CLOUD_SHADOW_NORTH = { value: new THREE.Vector3(0, 0, 1) };
export const CLOUD_SHADOW_DRIFT = { value: new THREE.Vector2(0, 0) };
/** (cover, deck, unitKm, age) */
export const CLOUD_SHADOW_PARAMS = { value: new THREE.Vector4(0.55, 0.26, 0.18, 0) };
/** (baseKm, topKm, stratus, r0Km) */
export const CLOUD_SHADOW_ALT = { value: new THREE.Vector4(1.8, 4.2, 0, 6378.137) };
export const CLOUD_SHADOW_ROT = { value: new THREE.Matrix3() };

interface StarVisSource {
  value: number;
  isActive: () => boolean;
}

const starVisSources = new Map<string, StarVisSource>();

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Physical atmospheric star & Milky Way visibility from observer altitude, atmospheric scale height,
 * local solar elevation (sin of altitude above horizon), and optional cloud overcast (0..1).
 */
export function computeAtmosphericStarVisibility(params: {
  altKm: number;
  scaleHeightKm: number;
  topKm: number;
  sunUp: number;
  overcast?: number;
}): number {
  const { altKm, scaleHeightKm, topKm, sunUp, overcast = 0 } = params;
  if (scaleHeightKm <= 0 || topKm <= 0) return 1;
  if (altKm >= topKm) return 1;
  const clampedAlt = Math.max(0, altKm);
  // Smooth fade across nautical/civil twilight (-10° to +2.5° solar elevation).
  const daylight = smoothstep(-0.18, 0.04, sunUp);
  // Stars stay drowned out through troposphere & lower stratosphere (~0-20 km on Earth),
  // smoothly emerging through upper stratosphere & mesosphere (~22-60 km on Earth) to space.
  const scaleHeights = clampedAlt / scaleHeightKm;
  const altEmergence = Math.max(
    smoothstep(2.4, 6.8, scaleHeights),
    smoothstep(0.60, 0.92, clampedAlt / topKm),
  );
  let vis = 1 - daylight * (1 - altEmergence);
  if (overcast > 0.001) {
    const belowClouds = 1 - smoothstep(6, 14, clampedAlt);
    vis *= 1 - Math.min(1, overcast) * belowClouds * 0.92;
  }
  return Math.max(0, Math.min(1, vis));
}

/** Recompute SKY_STAR_VISIBILITY from all currently active atmosphere sources. */
export function refreshSkyStarVisibility(): number {
  let vis = 1;
  for (const src of starVisSources.values()) {
    if (src.isActive()) {
      vis = Math.min(vis, src.value);
    }
  }
  SKY_STAR_VISIBILITY.value = vis;
  return vis;
}

/**
 * Register or update a sky-extinction source ('jet', 'surface', 'atmosphere').
 * `isActive` guards against stale values when that renderer or flight mode is disabled.
 */
export function setSkyStarVisibility(
  source: string,
  visibility: number,
  isActive: () => boolean = () => true,
): number {
  const clamped = Math.max(0, Math.min(1, visibility));
  starVisSources.set(source, { value: clamped, isActive });
  return refreshSkyStarVisibility();
}

/** Clear a sky-extinction source (e.g. on dispose or mode exit). */
export function clearSkyStarVisibility(source: string): number {
  starVisSources.delete(source);
  return refreshSkyStarVisibility();
}

/** Set shared Earth sky overcast factor (0 = clear sky, 1 = heavy storm cloud deck). */
export function setSkyOvercast(amount: number): void {
  SKY_OVERCAST.value = Math.max(0, Math.min(1, amount));
}

/**
 * Shared GLSL helper that projects exact volumetric cloud transmittance shadows onto
 * Google Photorealistic 3D Tiles and the fallback Earth globe using the exact same 3D
 * Perlin-Worley texture, tangent basis, drift, and weather field as `VolumetricClouds.ts`.
 *
 * Uses 2-height vertical Beer-Lambert optical-depth integration (`hLow` + `hHigh`) with
 * 4-tap IGN-rotated Vogel-Disk soft PCF penumbra (ported from Takram `aerialPerspectiveEffect.frag`),
 * plus `sampleSkyCloudReflection()` for live moving cloud reflections on rivers, lakes, and oceans.
 */
export const CLOUD_SHADOW_SAMPLER_GLSL = /* glsl */ `
precision highp sampler3D;
uniform float uVolCloudShadowOn;
uniform sampler3D tVolCloudNoise;
uniform vec3 uVolCloudEast;
uniform vec3 uVolCloudNorth;
uniform vec2 uVolCloudDrift;
uniform vec4 uVolCloudParams; // (cover, deck, unitKm, age)
uniform vec4 uVolCloudAlt;    // (baseKm, topKm, stratus, r0Km)
uniform mat3 uVolCloudRot;

float csIgn(vec2 coord) {
  return fract(52.9829189 * fract(dot(coord, vec2(0.06711056, 0.00583715))));
}

vec2 csVogelDisk(int idx, int count, float phi) {
  float fi = float(idx);
  float r = sqrt(fi + 0.5) / sqrt(float(count));
  float theta = fi * 2.39996323 + phi;
  return r * vec2(cos(theta), sin(theta));
}

// Matches VolumetricClouds.ts Takram shapeAlteringFunction 1:1 for pixel-locked shadows & reflections
float csShapeAltering(float heightFraction, float bias) {
  float h = clamp(heightFraction, 0.0, 1.0);
  float biased = pow(max(h, 1e-6), bias);
  float x = clamp(biased * 2.0 - 1.0, -1.0, 1.0);
  return max(0.0, 1.0 - x * x) * smoothstep(0.0, 0.02, h);
}

float csLayerDensity(
  vec3 s,
  float oNorm,
  float wide,
  float farW,
  float m,
  float v,
  float mUpper,
  float E,
  float f,
  float stratus,
  float age
) {
  float result = 0.0;
  float h0 = clamp(oNorm / max(f, 0.18), 0.0, 1.0);
  float shape0 = (oNorm < f) ? csShapeAltering(h0, 0.35) : 0.0;
  float upperStart = mix(0.14, 0.24, stratus);
  float h1 = clamp((oNorm - upperStart) / max(E - upperStart, 0.18), 0.0, 1.0);
  float shape1 = (oNorm > upperStart && oNorm < E) ? csShapeAltering(h1, 0.35) : 0.0;
  float lowMask = max(m * 0.92, v);
  if (shape0 > (1.0 - lowMask) || shape1 > (1.0 - mUpper)) {
    vec3 V = s + vec3(wide, farW - 0.5, -wide) * 2.2;
    vec3 F = vec3(age * 0.004, age * 0.0025, 0.0);
    float B = textureLod(tVolCloudNoise, V / 9.0 + F, 0.0).r * 0.55
            + textureLod(tVolCloudNoise, V / 23.5 + F.zxy + 0.37, 0.0).r * 0.45;
    float qFloor = mix(0.285, 0.28, smoothstep(0.2, 0.6, stratus));
    float D = clamp((B - qFloor) / (0.70 - qFloor), 0.0, 1.0);
    float r0 = clamp((D * shape0 - (1.0 - lowMask)) / max(lowMask, 0.001), 0.0, 1.0) * (0.28 + 0.72 * h0);
    float r1 = clamp((D * shape1 - (1.0 - mUpper)) / max(mUpper, 0.001), 0.0, 1.0) * (0.30 + 0.70 * h1);
    result = clamp(max(r0, r1) + 0.16 * min(r0, r1), 0.0, 1.0);
  }
  return result;
}

// Evaluates 2-height Beer-Lambert volumetric cloud optical shadow with 4-tap IGN-rotated
// Vogel-Disk soft PCF penumbra (0 = clear sun, ~0.85-0.96 = deep towering cumulus core).
// Strictly single-return structured flow for ANGLE D3D11 FXC compatibility.
float volumetricCloudShadow(vec3 relKm, vec3 sunDir, float gndAltKm) {
  float outShadow = 0.0;
  float cover = uVolCloudParams.x;
  float deck = uVolCloudParams.y;
  float baseKm = uVolCloudAlt.x;
  float topKm = uVolCloudAlt.y;
  if (uVolCloudShadowOn > 0.5 && (cover >= 0.02 || deck >= 0.02) && gndAltKm < topKm) {
    vec3 upLoc = normalize(relKm);
    float sunElevCos = dot(upLoc, sunDir);
    float sunVis = smoothstep(-0.02, 0.10, sunElevCos);
    if (sunVis > 0.001) {
      float unitKm = max(uVolCloudParams.z, 0.05);
      float age = uVolCloudParams.w;
      float stratus = uVolCloudAlt.z;
      float sunCos = max(sunElevCos, 0.14);

      // Two vertical integration heights: Layer 0 cumulus base (0.24) + Layer 1 towering turret crown (0.62)
      float hLow = mix(baseKm, topKm, 0.24);
      float hHigh = mix(baseKm, topKm, 0.62);
      float lenLow = min(max(hLow - gndAltKm, 0.0) / sunCos, 42.0);
      float lenHigh = min(max(hHigh - gndAltKm, 0.0) / sunCos, 42.0);
      float lenMid = 0.5 * (lenLow + lenHigh);

      vec3 qMid = uVolCloudRot * (relKm + sunDir * lenMid);
      vec3 sMid = vec3(
        dot(qMid, uVolCloudEast) / unitKm + uVolCloudDrift.x,
        6.45,
        dot(qMid, uVolCloudNorth) / unitKm + uVolCloudDrift.y
      );

      // Macro weather envelope (synchronized 1:1 with VolumetricClouds.ts weatherAt + dual-layer masks)
      float wide = (textureLod(tVolCloudNoise, vec3(sMid.x, age * 0.5, sMid.z) / 330.0, 0.0).r - 0.5) * 2.2;
      float farW = textureLod(tVolCloudNoise, vec3(sMid.z, age * 0.3 + 37.0, sMid.x) / 150.0, 0.0).r;
      float field = (wide * 0.5 + 0.5) * 0.66 + farW * 0.34;
      float edge = 0.60 - cover * 0.22;

      float coverGate = smoothstep(0.0, 0.12, cover);
      float m = smoothstep(edge, edge + 0.14, field) * 0.94 * coverGate;
      float mUpper = smoothstep(edge + 0.02, edge + 0.19, field) * 0.96 * coverGate;
      float v = deck * mix(
        smoothstep(0.42, 0.80, field * 0.65 + (wide * 0.5 + 0.5) * 0.35),
        1.0,
        smoothstep(0.20, 0.58, stratus)
      );
      if (max(max(m, mUpper), v) > 0.008) {
        float billow = (textureLod(tVolCloudNoise, vec3(sMid.x, age * 0.15 + 11.0, sMid.z) / 34.0, 0.0).g - 0.5) * 2.0;
        float E = clamp(smoothstep(edge, edge + 0.22, field) * 0.90 + 0.28 + billow * 0.30, 0.22, 1.0);
        float f = clamp(farW * 0.18 + mix(0.36, 0.52, stratus), 0.24, 0.64);

        vec3 qLow = uVolCloudRot * (relKm + sunDir * lenLow);
        vec3 qHigh = uVolCloudRot * (relKm + sunDir * lenHigh);
        vec3 sLow0 = vec3(
          dot(qLow, uVolCloudEast) / unitKm + uVolCloudDrift.x,
          3.6,
          dot(qLow, uVolCloudNorth) / unitKm + uVolCloudDrift.y
        );
        vec3 sHigh0 = vec3(
          dot(qHigh, uVolCloudEast) / unitKm + uVolCloudDrift.x,
          9.3,
          dot(qHigh, uVolCloudNorth) / unitKm + uVolCloudDrift.y
        );

        // Soft physical penumbra radius scaled by cloud height above terrain & sun slant
        float penumbraKm = clamp((max(hLow - gndAltKm, 0.2) * 0.075 + 0.16) / max(sunCos, 0.38), 0.18, 1.25);
        float penumbraU = penumbraKm / unitKm;
        float phi = csIgn(gl_FragCoord.xy) * 6.2831853;

        float thickKm = max(topKm - baseKm, 0.25);
        float pathKm = clamp(thickKm / max(sunCos, 0.28), 0.9, 5.2);
        float optDepthSum = 0.0;
        for (int i = 0; i < 4; i++) {
          vec2 disk = csVogelDisk(i, 4, phi) * penumbraU;
          float dLow = csLayerDensity(sLow0 + vec3(disk.x, 0.0, disk.y), 0.24, wide, farW, m, v, mUpper, E, f, stratus, age);
          float dHigh = csLayerDensity(sHigh0 + vec3(disk.x * 1.18, 0.0, disk.y * 1.18), 0.62, wide, farW, m, v, mUpper, E, f, stratus, age);
          optDepthSum += (dLow * 0.60 + dHigh * 0.40) * pathKm * 1.15;
        }
        float optDepth = optDepthSum * 0.25;
        // Beer-Lambert optical shadow opacity with soft threshold keeping sunny clearings crisp
        float shadowAbsorb = 1.0 - exp(-max(optDepth - 0.045, 0.0) * 1.42);
        outShadow = clamp(shadowAbsorb * sunVis, 0.0, 1.0);
      }
    }
  }
  return outShadow;
}

// Projects water reflection ray reflDir upward to the live moving volumetric cloud base plane
// (hBase = mix(baseKm, topKm, 0.20), clamped <= 45 km), returning (cloudRgb, cloudAlpha)
// with directional sunlit-top vs shaded-belly luminance for rivers, lakes, and oceans.
// Strictly single-return structured flow without nested helper inlining (ANGLE D3D11 FXC safe).
vec4 sampleSkyCloudReflection(vec3 relKm, vec3 reflDir, vec3 sunDir, float gndAltKm) {
  vec4 outRefl = vec4(0.0);
  float cover = uVolCloudParams.x;
  float deck = uVolCloudParams.y;
  float baseKm = uVolCloudAlt.x;
  float topKm = uVolCloudAlt.y;
  if (uVolCloudShadowOn > 0.5 && (cover >= 0.02 || deck >= 0.02) && gndAltKm < topKm) {
    vec3 upLoc = normalize(relKm);
    float reflUp = dot(reflDir, upLoc);
    float hBase = mix(baseKm, topKm, 0.20);
    float rawRayLen = max(hBase - gndAltKm, 0.05) / max(reflUp, 0.04);
    float distFade = 1.0 - smoothstep(24.0, 45.0, rawRayLen);
    if (reflUp > 0.015 && distFade > 0.005) {
      float unitKm = max(uVolCloudParams.z, 0.05);
      float age = uVolCloudParams.w;
      float stratus = uVolCloudAlt.z;
      float rayLen = min(rawRayLen, 45.0);

      vec3 q = uVolCloudRot * (relKm + reflDir * rayLen);
      vec3 s = vec3(
        dot(q, uVolCloudEast) / unitKm + uVolCloudDrift.x,
        3.0,
        dot(q, uVolCloudNorth) / unitKm + uVolCloudDrift.y
      );

      float wide = (textureLod(tVolCloudNoise, vec3(s.x, age * 0.5, s.z) / 330.0, 0.0).r - 0.5) * 2.2;
      float farW = textureLod(tVolCloudNoise, vec3(s.z, age * 0.3 + 37.0, s.x) / 150.0, 0.0).r;
      float field = (wide * 0.5 + 0.5) * 0.66 + farW * 0.34;
      float edge = 0.60 - cover * 0.22;
      float coverGate = smoothstep(0.0, 0.12, cover);
      float m = smoothstep(edge, edge + 0.14, field) * 0.94 * coverGate;
      float v = deck * mix(
        smoothstep(0.42, 0.80, field * 0.65 + (wide * 0.5 + 0.5) * 0.35),
        1.0,
        smoothstep(0.20, 0.58, stratus)
      );
      float mask = max(m, v);
      if (mask > 0.008) {
        vec3 V = s + vec3(wide, farW - 0.5, -wide) * 2.2;
        vec3 F = vec3(age * 0.004, age * 0.0025, 0.0);
        float bFine = textureLod(tVolCloudNoise, V / 9.0 + F, 0.0).r;
        float bMacro = textureLod(tVolCloudNoise, V / 23.5 + F.zxy + 0.37, 0.0).r;
        float B = bFine * 0.55 + bMacro * 0.45;
        float qFloor = mix(0.285, 0.28, smoothstep(0.2, 0.6, stratus));
        float D = clamp((B - qFloor) / (0.70 - qFloor), 0.0, 1.0);
        float cov = clamp((D - (1.0 - mask)) / max(mask, 0.001), 0.0, 1.0);
        float alpha = clamp((1.0 - exp(-cov * 2.45)) * distFade * smoothstep(0.015, 0.12, reflUp), 0.0, 0.90);
        if (alpha > 0.005) {
          // Single directional sun-offset tap for warm sunlit rims vs cool shaded bellies
          vec3 sunRot = uVolCloudRot * sunDir;
          vec3 Vsun = V + vec3(dot(sunRot, uVolCloudEast) / unitKm, 3.0, dot(sunRot, uVolCloudNorth) / unitKm) * 1.45;
          float bSun = textureLod(tVolCloudNoise, Vsun / 9.0 + F, 0.0).r * 0.55 + bMacro * 0.45;
          float dSun = clamp((clamp((bSun - qFloor) / (0.70 - qFloor), 0.0, 1.0) - (1.0 - mask)) / max(mask, 0.001), 0.0, 1.0);
          float sunTrans = exp(-(cov * 0.72 + dSun * 1.35));

          float sunUp = dot(upLoc, sunDir);
          float dayLit = smoothstep(-0.10, 0.16, sunUp);
          float golden = (1.0 - smoothstep(0.03, 0.36, sunUp)) * smoothstep(-0.08, 0.04, sunUp);
          float muRefl = dot(reflDir, sunDir);
          float silverRim = (pow(max(muRefl, 0.0), 5.0) * 0.42 + pow(max(muRefl, 0.0), 22.0) * 0.36) * (1.0 - 0.55 * cov);

          vec3 sunlitCol = mix(vec3(1.02, 1.00, 0.96), vec3(1.18, 0.68, 0.38), golden);
          vec3 bellyCol = mix(vec3(0.40, 0.47, 0.60), vec3(0.46, 0.35, 0.44), golden);
          vec3 cloudDay = mix(bellyCol, sunlitCol, clamp(sunTrans * 0.85 + silverRim, 0.0, 1.0)) * (0.68 + 0.36 * dayLit);
          cloudDay += sunlitCol * silverRim * 0.40;
          vec3 cloudRgb = mix(vec3(0.014, 0.020, 0.036), cloudDay, dayLit);
          outRefl = vec4(max(cloudRgb, vec3(0.0)), alpha);
        }
      }
    }
  }
  return outRefl;
}
`;

export const AERIAL_PERSPECTIVE_GLSL = /* glsl */ `
uniform vec3 uNightAir;
uniform vec3 uMoonLight;
uniform vec3 uMoonDir;
uniform float uValleyFog;
vec3 apSky(float sunUp) {
  // Natural photographic clear-day sky haze (never electric blue paint on high-altitude landmarks!)
  vec3 skyDay = vec3(0.46, 0.62, 0.84);
  vec3 skyLow = vec3(0.98, 0.56, 0.30);
  vec3 skyTwilight = vec3(0.14, 0.22, 0.44);
  float dayT = smoothstep(0.04, 0.34, sunUp);
  float twiT = smoothstep(-0.14, 0.04, sunUp);
  vec3 litSky = mix(mix(skyTwilight, skyLow, smoothstep(-0.08, 0.08, sunUp)), skyDay, dayT);
  return mix(vec3(0.010, 0.016, 0.036), litSky, twiT);
}
// col: the surface as lit; distKm: to the eye; hCamKm/hGndKm: eye & ground altitude in km;
// haze: 1 clear air up to ~4.5 in poor visibility; toEye: unit vector from point to eye;
// sunDir: unit vector to Sun; sunUp: sin(solar elevation).
// Simpson 3-point height-integrated Rayleigh + Mie + Chappuis Ozone aerial perspective calibrated
// to Takram Manhattan/London clarity: warm forward-scattering Mie haze toward the Sun, smooth
// neutral-cool horizon fade away from the Sun, zero electric-blue washout on mid-range landmarks.
vec3 aerialPerspectiveEx(vec3 col, float distKm, float hCamKm, float hGndKm, float haze, vec3 toEye, vec3 sunDir, float sunUp) {
  float low = 1.0 - smoothstep(0.04, 0.38, sunUp);
  float lit = smoothstep(-0.12, 0.06, sunUp);
  // Calibrated clear-air Rayleigh + Chappuis Ozone + aerosol (Takram Manhattan/London clarity)
  vec3 betaR = vec3(0.00185, 0.00485, 0.0124);
  vec3 betaO = vec3(0.00045, 0.00125, 0.00006);
  float betaM = (0.00055 + 0.00140 * haze) * (1.0 + 1.45 * low * lit);
  float hM = mix(1.30, 0.90, low);
  float h0 = max(hCamKm, 0.0);
  float h1 = max(hGndKm, 0.0);
  float hm = 0.5 * (h0 + h1);
  float wR = (exp(-h0 / 7.8) + 4.0 * exp(-hm / 7.8) + exp(-h1 / 7.8)) / 6.0;
  float wM = (exp(-h0 / hM) + 4.0 * exp(-hm / hM) + exp(-h1 / hM)) / 6.0;
  float wO = (max(0.0, 1.0 - abs(h0 - 25.0) / 15.0) + 4.0 * max(0.0, 1.0 - abs(hm - 25.0) / 15.0) + max(0.0, 1.0 - abs(h1 - 25.0) / 15.0)) / 6.0;
  float wF = (exp(-h0 / 0.85) + 4.0 * exp(-hm / 0.85) + exp(-h1 / 0.85)) / 6.0;
  // Preserve razor-sharp true-colored landmarks across 0-45 km while melting distant horizons smoothly
  float clearScale = mix(0.42, 0.94, smoothstep(10.0, 95.0, distKm));
  float hazeMix = clamp((haze - 1.0) * 0.45, 0.0, 1.0);
  vec3 odR = distKm * betaR * wR * mix(clearScale, 1.0, hazeMix);
  vec3 odO = distKm * betaO * wO;
  float odM = distKm * betaM * wM * mix(clearScale, 1.0, clamp((haze - 1.0) * 0.55, 0.0, 1.0));
  float odFog = distKm * uValleyFog * wF * 0.20;
  vec3 od = odR + odO + vec3(odM + odFog);
  // Cap maximum blue-channel extinction so mid-range cities & snow peaks never shift neon blue
  vec3 trans = exp(-min(od, vec3(1.60)));

  float mu = dot(-toEye, sunDir);
  // Dual-lobe Henyey-Greenstein Mie phase: broad aerosol veil + tight warm sunward London/Manhattan mist
  float g1 = 0.76;
  float g2 = 0.90;
  float hg1 = (1.0 - g1 * g1) / (12.566 * pow(max(1.0 + g1 * g1 - 2.0 * g1 * mu, 1e-4), 1.5));
  float hg2 = (1.0 - g2 * g2) / (12.566 * pow(max(1.0 + g2 * g2 - 2.0 * g2 * mu, 1e-4), 1.5));
  float miePhase = mix(hg1, min(hg2, 2.2), 0.28);

  vec3 sunC = mix(vec3(1.0, 0.56, 0.28), vec3(1.0, 0.95, 0.88), smoothstep(0.04, 0.42, sunUp));
  vec3 shareR = odR / max(od, vec3(1e-6));

  // Neutral-cool photographic horizon Rayleigh veil away from Sun (zero electric-blue wash!)
  vec3 rawSky = apSky(sunUp);
  float skyLuma = dot(rawSky, vec3(0.2126, 0.7152, 0.0722));
  vec3 neutralHorizonSky = mix(rawSky, vec3(skyLuma) * vec3(0.94, 0.98, 1.06), 0.34 * (1.0 - low));

  // Warm sunward forward-scatter aerosol vs calm cool-neutral anti-solar aerosol
  vec3 aerosolBase = mix(vec3(0.64, 0.70, 0.78), vec3(0.96, 0.66, 0.44), low) * lit + uNightAir;
  float fogPoolMid = uValleyFog * wF;
  float fwdSunMask = smoothstep(0.05, 0.92, mu);
  float crepuscular = pow(max(mu, 0.0), 7.0) * (0.48 + 1.35 * fogPoolMid) * lit;
  vec3 warmMie = aerosolBase + sunC * (miePhase * (1.85 + 0.95 * low) + crepuscular * 0.45) * lit;
  vec3 coolRayleigh = neutralHorizonSky * (0.76 + 0.22 * lit) + sunC * fwdSunMask * low * 0.28 * lit + uNightAir * 0.8;

  // Weight toward warm forward Mie scatter when looking sunward (London/Manhattan golden mist!)
  vec3 mieBias = shareR * (1.0 - 0.52 * fwdSunMask * (0.55 + 0.45 * low));
  vec3 inscat = mix(warmMie, coolRayleigh, mieBias);
  return col * trans + inscat * (1.0 - trans);
}
vec3 aerialPerspective(vec3 col, float distKm, float hMeanKm, float haze, vec3 toEye, vec3 sunDir, float sunUp) {
  return aerialPerspectiveEx(col, distKm, hMeanKm, hMeanKm, haze, toEye, sunDir, sunUp);
}
`;
