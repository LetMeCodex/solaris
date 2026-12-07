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

// Evaluates exact volumetric cloud optical shadow (0 = clear sun, 1 = deep cumulus core)
// at ground point relKm (relative to Earth center in km) projected along world sunDir.
float volumetricCloudShadow(vec3 relKm, vec3 sunDir, float gndAltKm) {
  if (uVolCloudShadowOn < 0.5) return 0.0;
  float cover = uVolCloudParams.x;
  float deck = uVolCloudParams.y;
  if (cover < 0.02 && deck < 0.02) return 0.0;
  float unitKm = max(uVolCloudParams.z, 0.05);
  float age = uVolCloudParams.w;
  float baseKm = uVolCloudAlt.x;
  float topKm = uVolCloudAlt.y;
  float stratus = uVolCloudAlt.z;
  float hMid = mix(baseKm, topKm, 0.34);
  if (gndAltKm >= topKm) return 0.0;

  vec3 upLoc = normalize(relKm);
  float sunCos = max(dot(upLoc, sunDir), 0.12);
  float rayLen = max(hMid - gndAltKm, 0.0) / sunCos;
  // Cap shadow projection distance at low grazing sun to prevent stretched artifacts
  rayLen = min(rayLen, 42.0);
  vec3 hitKm = relKm + sunDir * rayLen;
  vec3 q = uVolCloudRot * hitKm;
  vec3 s = vec3(dot(q, uVolCloudEast) / unitKm + uVolCloudDrift.x, 4.8, dot(q, uVolCloudNorth) / unitKm + uVolCloudDrift.y);

  // Exact match to VolumetricClouds.ts weatherAt() + Perlin-Worley base shape
  float wide = (textureLod(tVolCloudNoise, vec3(s.x, age * 0.5, s.z) / 330.0, 0.0).r - 0.5) * 2.2;
  float farW = textureLod(tVolCloudNoise, vec3(s.z, age * 0.3 + 37.0, s.x) / 150.0, 0.0).r;
  float field = (wide * 0.5 + 0.5) * 0.66 + farW * 0.34;
  float edge = 0.60 - cover * 0.22;

  float coverGate = smoothstep(0.0, 0.12, cover);
  float m = smoothstep(edge, edge + 0.12, field) * 0.90 * coverGate;
  float v = deck * mix(smoothstep(0.32, 0.74, field * 0.65 + (wide * 0.5 + 0.5) * 0.35), 1.0, smoothstep(0.20, 0.58, stratus));
  float mask = max(m, v);
  if (mask <= 0.01) return 0.0;

  vec3 V = s + vec3(wide, farW - 0.5, -wide) * 2.2;
  vec3 F = vec3(age * 0.004, age * 0.0025, 0.0);
  float B = textureLod(tVolCloudNoise, V / 9.0 + F, 0.0).r * 0.55 + textureLod(tVolCloudNoise, V / 23.5 + F.zxy + 0.37, 0.0).r * 0.45;
  float qFloor = mix(0.295, 0.28, smoothstep(0.2, 0.6, stratus));
  float D = clamp((B - qFloor) / (0.70 - qFloor), 0.0, 1.0);
  float core = clamp((D - (1.0 - mask)) / max(mask, 0.001), 0.0, 1.0);
  // Crisp soft-penumbra cumulus shadow footprint on canyons, lakes & oceans (strictly localized under clouds)
  return smoothstep(0.18, 0.74, core);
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
// Simpson 3-point height-integrated Rayleigh + Mie + Chappuis Ozone optical density:
// preserves natural true-world canyon, forest & Himalayan snow colors from 0-20 km altitude!
vec3 aerialPerspectiveEx(vec3 col, float distKm, float hCamKm, float hGndKm, float haze, vec3 toEye, vec3 sunDir, float sunUp) {
  float low = 1.0 - smoothstep(0.04, 0.36, sunUp);
  float lit = smoothstep(-0.12, 0.06, sunUp);
  // Calibrated clear-air Rayleigh + Chappuis Ozone + subtle aerosol (zero blue washout from 5-20 km!)
  vec3 betaR = vec3(0.0020, 0.0052, 0.0138);
  vec3 betaO = vec3(0.00045, 0.00125, 0.00006);
  float betaM = (0.00050 + 0.00135 * haze) * (1.0 + 1.35 * low * lit);
  float hM = mix(1.25, 0.85, low);
  float h0 = max(hCamKm, 0.0);
  float h1 = max(hGndKm, 0.0);
  float hm = 0.5 * (h0 + h1);
  float wR = (exp(-h0 / 7.8) + 4.0 * exp(-hm / 7.8) + exp(-h1 / 7.8)) / 6.0;
  float wM = (exp(-h0 / hM) + 4.0 * exp(-hm / hM) + exp(-h1 / hM)) / 6.0;
  float wO = (max(0.0, 1.0 - abs(h0 - 25.0) / 15.0) + 4.0 * max(0.0, 1.0 - abs(hm - 25.0) / 15.0) + max(0.0, 1.0 - abs(h1 - 25.0) / 15.0)) / 6.0;
  float wF = (exp(-h0 / 0.85) + 4.0 * exp(-hm / 0.85) + exp(-h1 / 0.85)) / 6.0;
  // Keep near/mid terrain & landmarks crisp and true-colored even when looking down from 17 km MSL
  float clearScale = mix(0.45, 0.92, smoothstep(12.0, 110.0, distKm));
  vec3 odR = distKm * betaR * wR * mix(clearScale, 1.0, clamp((haze - 1.0) * 0.4, 0.0, 1.0));
  vec3 odO = distKm * betaO * wO;
  float odM = distKm * betaM * wM * mix(clearScale, 1.0, clamp((haze - 1.0) * 0.5, 0.0, 1.0));
  float odFog = distKm * uValleyFog * wF * 0.20;
  vec3 od = odR + odO + vec3(odM + odFog);
  // Cap maximum blue-channel extinction slightly in high-altitude lookdown so distant snow stays white
  vec3 trans = exp(-min(od, vec3(1.65)));
  float mu = dot(-toEye, sunDir);
  float g = 0.78;
  float hg = (1.0 - g * g) / (12.566 * pow(max(1.0 + g * g - 2.0 * g * mu, 1e-4), 1.5));
  vec3 sunC = mix(vec3(1.0, 0.54, 0.26), vec3(1.0, 0.95, 0.88), smoothstep(0.04, 0.40, sunUp));
  vec3 shareR = odR / max(od, vec3(1e-6));
  // Soft natural pale horizon air scatter (never hyper-saturated royal blue!)
  vec3 aerosol = mix(vec3(0.60, 0.69, 0.82), vec3(0.98, 0.64, 0.38), low) * lit + uNightAir;
  float fogPoolMid = uValleyFog * wF;
  float crepuscular = pow(max(mu, 0.0), 8.0) * (0.50 + 1.35 * fogPoolMid) * lit;
  vec3 inscat = mix(aerosol + sunC * (hg * 2.0 + crepuscular * 0.42) * lit, apSky(sunUp) * (0.78 + 0.22 * lit) + uNightAir * 0.8, shareR);
  return col * trans + inscat * (1.0 - trans);
}
vec3 aerialPerspective(vec3 col, float distKm, float hMeanKm, float haze, vec3 toEye, vec3 sunDir, float sunUp) {
  return aerialPerspectiveEx(col, distKm, hMeanKm, hMeanKm, haze, toEye, sunDir, sunUp);
}
`;
