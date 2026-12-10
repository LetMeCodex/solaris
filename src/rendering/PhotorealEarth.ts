import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { TilesRenderer } from '3d-tiles-renderer';
import { GoogleCloudAuthPlugin, GLTFExtensionsPlugin, TileCompressionPlugin, TilesFadePlugin, UnloadTilesPlugin } from '3d-tiles-renderer/plugins';
import { PhotorealResilience, PhotorealResiliencePlugin } from './PhotorealResilience';
import { SUN_WORLD } from './RenderOrigin';
import { perf } from './Performance';
import { bodyLatLonToLocal, bodyLocalToLatLon } from '../explorer/TileMath';
import {
  AERIAL_PERSPECTIVE_GLSL,
  CLOUD_SHADOW_ALT,
  CLOUD_SHADOW_DRIFT,
  CLOUD_SHADOW_EAST,
  CLOUD_SHADOW_NOISE,
  CLOUD_SHADOW_NORTH,
  CLOUD_SHADOW_ON,
  CLOUD_SHADOW_PARAMS,
  CLOUD_SHADOW_ROT,
  CLOUD_SHADOW_SAMPLER_GLSL,
  GROUND_SNOW,
  GROUND_WETNESS,
  MOON_DIR,
  MOON_LIGHT,
  NIGHT_AIR,
  SKY_AURORA,
  VALLEY_FOG,
} from './AerialPerspective';

/**
 * Google Photorealistic 3D Tiles on Solaris's Earth: real cities, mountains and coasts in 3D,
 * streamed as you come close (the same data as Google Earth).
 *
 * The tiles are in Earth-centred, Earth-fixed metres (WGS84). They are hung under Earth's surface
 * mesh, which is a unit sphere in the body's own frame (squashed at the poles by Earth's real
 * flattening), so they turn with the planet and sit exactly on the drawn globe:
 *  - axes: ECEF (x, y, z) is local (x, z, -y) (see latLonToLocal in TileMath)
 *  - scale: 1 / equatorial radius, with the polar axis pre-stretched to undo the mesh's squash
 *    (the tiles are already the real ellipsoid)
 *
 * The photographs are unlit (their light is baked in, at whatever hour they were flown), so the
 * real Sun's day and night are laid over them in their shader: a soft terminator, dark night side.
 *
 * Needs a Google Maps Platform key with the Map Tiles API enabled (VITE_GOOGLE_MAPS_API_KEY in
 * .env.local). Google's attribution is shown while tiles are on screen, as its terms require.
 */

const WGS84_A = 6378137;

/** Raycasts and the standing eye treat these meshes as the finest ground (their name parses as z 99). */
export const PHOTOREAL_TILE_NAME = 'tile_99/photoreal';


/** Declarations for the tile fragment shader (see PhotorealEarth.lightMaterial). */
const PHOTO_FRAGMENT_HEAD = /* glsl */ `
${AERIAL_PERSPECTIVE_GLSL}
${CLOUD_SHADOW_SAMPLER_GLSL}
uniform vec3 uEarthC;
uniform vec3 uSunW;
uniform vec3 uSunTint;
uniform float uDaylight;
uniform mat3 uEarthInv;
uniform float uKmPerUnit;
uniform float uCamAltKm;
uniform float uTime;
uniform float uDoy;
uniform sampler2D uDayMap;
uniform sampler2D uNightMap;
uniform float uHasMaps;
uniform float uHaze;
uniform float uCloudOn;
uniform float uCloudCover;
uniform float uCloudStratus;
uniform float uCloudBase;
uniform float uCloudTop;
uniform vec2 uCloudWind;
uniform mat3 uCloudRot;
uniform float uTreeShadowOn;
uniform sampler2D uTreeShadow;
uniform mat4 uTreeShadowM;
uniform float uGroundSnow;
uniform float uGroundWetness;
uniform float uAurora;
float phHashG(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
uniform vec3 uDetailP0;
uniform vec3 uDetailE;
uniform vec3 uDetailN;
varying vec3 vPhotoWorld;

// Close-up ground (see the body): value noise in metres, faded before it is finer than a pixel
// Every pattern repeats every 32 m exactly (the frame's anchor moves in 32 m steps: the pattern
// carries on seamlessly when it does), so wavelengths divide 32 m
float gdNp(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 i0 = mod(i, per), i1 = mod(i + 1.0, per);
  return mix(mix(phHashG(i0), phHashG(vec2(i1.x, i0.y)), f.x), mix(phHashG(vec2(i0.x, i1.y)), phHashG(i1), f.x), f.y);
}
float gdN(vec2 m, float waveM) { return gdNp(m / waveM, 32.0 / waveM); }
float gdD(vec2 m, float waveM, float pxM) { return (gdN(m, waveM) - 0.5) * (1.0 - smoothstep(0.3, 1.0, pxM / waveM)); }

// The volumetric clouds' coverage (rendering/VolumetricClouds.ts), the same noise in the same
// Earth-fixed km frame, so each shadow falls exactly under its cloud
float clH(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float clNoise(vec3 p) {
  vec3 i = floor(p); vec3 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(clH(i), clH(i + vec3(1,0,0)), f.x), mix(clH(i + vec3(0,1,0)), clH(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(clH(i + vec3(0,0,1)), clH(i + vec3(1,0,1)), f.x), mix(clH(i + vec3(0,1,1)), clH(i + vec3(1,1,1)), f.x), f.y), f.z);
}
float clCoverage(vec3 q) {
  float n = clNoise(q / 23.0) * 0.6 + clNoise(q / 9.0) * 0.3 + clNoise(q / 3.7) * 0.1;
  float c = mix(uCloudCover, 1.0, uCloudStratus * 0.6);
  float lo = 1.0 - c - 0.05;
  return clamp((n - lo) / 0.4, 0.0, 1.0) * step(0.01, uCloudCover);
}

float phHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
// Lamps on a grid of cellM-metre cells (q in cells): one in a cell lit with a chance set by the
// night map's glow, a disc a sixth of the cell across somewhere in it (half a pixel at least, so
// it never falls between pixels), from 0.6 to 1.4 bright
float phLamps(vec2 q, float glow, float cellM) {
  vec2 cell = floor(q);
  vec2 inCell = fract(q) - 0.5 - (vec2(phHash(cell + 1.3 + cellM), phHash(cell + 2.7 + cellM)) - 0.5) * 0.7;
  float on = step(1.0 - glow * 1.1, phHash(cell + cellM * 0.37));
  float r = max(0.16, 0.5 * length(fwidth(q)));
  return on * smoothstep(r, 0.0, length(inCell)) * (0.6 + 0.8 * phHash(cell + 7.1 + cellM)) * (0.16 / r) * (0.16 / r);
}
float phNoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(phHash(i), phHash(i + vec2(1.0, 0.0)), u.x), mix(phHash(i + vec2(0.0, 1.0)), phHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
// 3-cascade JONSWAP/Gerstner animated wave slope + crest elevation for lakes, rivers & oceans
vec3 phOceanWave(vec2 pm, float t, float pxM) {
  float fSwell = 1.0 - smoothstep(28.0, 180.0, pxM);
  float fChop = 1.0 - smoothstep(5.5, 42.0, pxM);
  float fCap = 1.0 - smoothstep(0.9, 8.0, pxM);
  vec2 sl = vec2(0.0);
  float crest = 0.0;
  // Cascade 1: 80 m swell
  if (fSwell > 0.01) {
    float p1 = dot(pm, vec2(0.072, 0.028)) + t * 0.98;
    float p2 = dot(pm, vec2(-0.026, 0.078)) + t * 1.18;
    sl += (vec2(0.072, 0.028) * cos(p1) * 0.56 + vec2(-0.026, 0.078) * cos(p2) * 0.44) * 0.62 * fSwell;
    crest += (sin(p1) * 0.56 + sin(p2) * 0.44) * 0.5 * fSwell;
  }
  // Cascade 2: 18 m wind chop
  if (fChop > 0.01) {
    float p3 = dot(pm, vec2(0.25, -0.19)) + t * 1.92;
    float p4 = dot(pm, vec2(-0.20, -0.27)) + t * 2.24;
    sl += (vec2(0.25, -0.19) * cos(p3) * 0.55 + vec2(-0.20, -0.27) * cos(p4) * 0.45) * 0.18 * fChop;
    crest += (sin(p3) + sin(p4)) * 0.25 * fChop;
  }
  // Cascade 3: 3.2 m capillary ripples
  if (fCap > 0.01) {
    float p5 = dot(pm, vec2(1.22, 0.88)) + t * 3.5;
    float p6 = dot(pm, vec2(-0.96, 1.28)) + t * 4.0;
    sl += (vec2(1.22, 0.88) * cos(p5) + vec2(-0.96, 1.28) * cos(p6)) * 0.030 * fCap;
  }
  return vec3(sl, clamp(crest * 0.5 + 0.5, 0.0, 1.0));
}
`;

/**
 * The tile fragment shader's body, run on the photograph's colour (outgoingLight):
 *  1. Time of day: the real Sun's light over the photograph, a warm low Sun, a dark night.
 *  2. Seasons: a snow line by latitude, height and date; autumn colour and bare winter trees in
 *     the mid-latitudes (the photographs are mostly summer).
 *  3. Water: where both Solaris's day map and the photograph say water, moving waves, the sky's
 *     reflection (Fresnel) and the Sun's glitter.
 *  4. City lights after dark, from the night map, brightest on the photograph's bright surfaces
 *     (roads, roofs), so they follow the streets.
 *  5. Aerial perspective: haze that thickens with distance and fades with height, coloured by the
 *     sky (blue by day, orange at sunset) and brightest towards the Sun.
 */
const PHOTO_FRAGMENT_BODY = /* glsl */ `
{
  vec3 photo = outgoingLight;
  vec3 rel = vPhotoWorld - uEarthC;
  vec3 loc = uEarthInv * rel;
  float rl = length(loc);
  vec3 nl = loc / max(rl, 1e-9);
  float hKm = (rl - 1.0) * 6378.137;
  float latDeg = degrees(asin(clamp(nl.y, -1.0, 1.0)));
  vec2 uvG = vec2(fract(atan(nl.z, -nl.x) / 6.2831853), 1.0 - acos(clamp(nl.y, -1.0, 1.0)) / 3.14159265);
  // Seamless 2D ground-scale coordinates (avoids dateline atan jump and equator xz collapse)
  vec2 nlPlane = vec2(nl.x - nl.z * 0.65, nl.y + 0.55 * (nl.x + nl.z));

  float relLen = length(rel);
  vec3 upW = relLen > 1e-9 ? rel / relLen : vec3(0.0, 1.0, 0.0);
  vec3 sunRaw = uSunW - uEarthC;
  float sunLen = length(sunRaw);
  vec3 sunDir = sunLen > 1e-9 ? sunRaw / sunLen : vec3(1.0, 0.0, 0.0);
  float sunUp = dot(upW, sunDir);
  float day = smoothstep(-0.10, 0.16, sunUp);
  vec3 sunCol = mix(vec3(1.0, 0.70, 0.50), uSunTint, smoothstep(0.02, 0.32, sunUp));
  // Night: deep midnight-velvet silhouettes + moonlight (eliminates bright-grey-ground vs black-sky
  // horizon stripe and lets glowing amber city arteries & fjord aurora reflections pop dramatically!)
  vec3 nightFill = vec3(0.018, 0.025, 0.044) + uMoonLight * 0.75 * smoothstep(-0.04, 0.2, dot(upW, uMoonDir));
  float lum = dot(photo, vec3(0.2126, 0.7152, 0.0722));

  // --- Seasons
  float winterN = cos(6.2831853 * (uDoy - 15.0) / 365.25);
  float winterHere = latDeg >= 0.0 ? winterN : -winterN;
  float absLat = abs(latDeg);
  // The photographs already show the permanent snow (and are mostly summer): only the seasonal
  // snow is added, between the winter line and the summer line, and never on steep rock
  float summerLine = 5.4 * (1.0 - smoothstep(30.0, 72.0, absLat)) + 0.6;
  float snowLine = summerLine - 1.6 * max(winterHere, 0.0);
  vec3 fCr = cross(dFdx(vPhotoWorld), dFdy(vPhotoWorld));
  float fCrLen = length(fCr);
  vec3 fN = fCrLen > 1e-12 ? fCr / fCrLen : upW;
  float flatness = abs(dot(fN, upW));
  float green = smoothstep(0.0, 0.05, photo.g - max(photo.r, photo.b));
  float midLat = smoothstep(28.0, 40.0, absLat) * (1.0 - smoothstep(60.0, 68.0, absLat));
  float fallN = exp(-(((uDoy - 292.0) / 26.0) * ((uDoy - 292.0) / 26.0)));
  float fallS = exp(-(((uDoy - 110.0) / 26.0) * ((uDoy - 110.0) / 26.0)));
  float autumn = (latDeg >= 0.0 ? fallN : fallS) * midLat;
  // Autumn: a warm shift that varies from stand to stand (some trees turn, some stay green), never
  // a flat repaint: on a coarse tile, where a whole forest is one green, a strong tint made flat
  // olive slabs with hard edges against the sharper tiles beside it
  float stand = phNoise(nlPlane * 2.2e4) * 0.7 + phNoise(nlPlane * 9.0e4) * 0.3;
  vec3 turned = photo * vec3(1.22, 0.98, 0.72);
  photo = mix(photo, turned, green * autumn * 0.38 * smoothstep(0.3, 0.75, stand));
  float bare = clamp(winterHere, 0.0, 1.0) * midLat;
  // Bare deciduous woods are brown, not grey, and many trees are evergreen: a light touch
  photo = mix(photo, vec3(lum * 1.12, lum * 0.94, lum * 0.74), green * bare * 0.28);

  // --- Water: strict, zero-false-positive water mask!
  // 1) Coastal oceans & fjords: verified by Solaris's global ocean mask (uDayMap) at sea level (hKm < 95m).
  // 2) Inland lakes/rivers: ONLY genuinely blue-dominant pixels (b > r*1.28 AND b > g*1.10 AND r < 0.28)
  //    so dark pine forests (Kaibab Plateau), canyon shadows, and brown/red terrain are NEVER painted blue!
  float water = 0.0;
  float inlandLake = 0.0;
  {
    float blueOverRed = smoothstep(0.015, 0.055, photo.b - photo.r);
    float notGreenFoliage = 1.0 - smoothstep(0.012, 0.050, photo.g - photo.b);
    float darkEnough = smoothstep(0.24, 0.06, photo.r) * smoothstep(0.36, 0.10, lum);
    float flatWater = smoothstep(0.88, 0.96, flatness);
    float coastalWater = 0.0;
    if (uHasMaps > 0.5) {
      vec3 g = texture2D(uDayMap, uvG).rgb;
      float mapWater = smoothstep(0.30, 0.06, g.r) * smoothstep(0.09, 0.24, g.b);
      float colorWater = mix(blueOverRed, 1.0, smoothstep(0.62, 0.90, mapWater) * smoothstep(0.22, 0.05, lum));
      float photoWater = colorWater * notGreenFoliage * darkEnough * flatWater;
      coastalWater = mapWater * photoWater * smoothstep(0.095, 0.020, hKm);
    }
    // Strict true-blue inland water check: NEVER matches forests, plateau dirt, or rock shadows!
    float strictlyBlue = smoothstep(0.0, 0.028, photo.b - photo.r * 1.28 - 0.015)
                       * smoothstep(0.0, 0.020, photo.b - photo.g * 1.10 - 0.006);
    float validLakeAlbed = smoothstep(0.30, 0.14, photo.r) * smoothstep(0.018, 0.045, lum) * smoothstep(0.36, 0.18, lum);
    inlandLake = strictlyBlue * validLakeAlbed * smoothstep(0.94, 0.985, flatness) * smoothstep(4.5, 3.8, hKm);
    water = clamp(max(coastalWater, inlandLake), 0.0, 1.0);
  }
  float snowNoise = phNoise(nlPlane * 9000.0) * 0.6 + phNoise(nlPlane * 41000.0) * 0.4;
  float hN = hKm + (snowNoise - 0.5) * 0.5;
  float seasonalSnow = smoothstep(snowLine - 0.2, snowLine + 0.4, hN) * (1.0 - smoothstep(summerLine - 0.4, summerLine + 0.2, hN));
  // Live Open-Meteo snow_depth / snowfall accumulation (Lauterbrunnen-style slope-masked snow):
  // leaves steep vertical cliffs bare granite while blanketing valleys, terraces & rooftops!
  float liveSnow = uGroundSnow * smoothstep(0.22, 0.72, snowNoise + uGroundSnow * 0.45);
  float snow = clamp(max(seasonalSnow, liveSnow), 0.0, 1.0);
  snow *= smoothstep(0.55, 0.86, flatness) * (1.0 - water) * smoothstep(0.90, 0.58, lum);
  // Keep the photograph's shading and texture under the snow (crisp sunlit alpine white by day,
  // restrained moonlit silver at night so Arctic ridges never glow neon blue).
  vec3 snowCol = vec3(0.92, 0.96, 1.0) * (0.48 + 0.88 * lum) * mix(0.45, 1.0, day);
  photo = mix(photo, snowCol, snow * 0.78);
  // PBR Rain Wetness: damp roofs, asphalt & rock darken realistically when wet
  float wetSurface = uGroundWetness * (1.0 - water) * (1.0 - snow * 0.85) * smoothstep(0.45, 0.88, flatness);
  photo *= mix(1.0, 0.72, wetSurface * 0.85);

  // --- Close-up ground. Standing on it (or flying a few metres over it) the photographs are
  // magnified past their own ~10 cm a pixel and smear into streaks and blotches. There, on open
  // ground, the surface is made by rule from what the photograph says it is: grass (blades and
  // tufts, darker clumps, dry patches), paving and asphalt (grain, joints, small cracks), gravel and
  // bare earth (pebbles), in the photograph's own colour; the streaks are softened from a blurrier
  // read of the same photograph. On a frame anchored to the ground (it does not swim with the eye)
  #ifdef USE_MAP
  {
    vec3 dd = (vPhotoWorld - uDetailP0) * uKmPerUnit * 1000.0;
    vec2 gm = vec2(dot(dd, uDetailE), dot(dd, uDetailN));
    float pxG = max(length(fwidth(gm)), 1e-4);
    float flatK = smoothstep(0.7, 0.9, flatness) * (1.0 - water) * (1.0 - snow) * (1.0 - uDaylight);
    // Out to some tens of metres the photograph's own blotches (baked shadows, the streaks of
    // texels stretched over the ground) are flattened towards the local mean; within a few metres
    // the made-by-rule surface takes over
    float smearK = (1.0 - smoothstep(0.25, 2.5, pxG)) * flatK;
    float nearK = (1.0 - smoothstep(0.08, 0.4, pxG)) * flatK;
    vec3 rawMapPhoto = max(texture2D(map, vMapUv).rgb, vec3(0.01));
    if (smearK > 0.002) {
      // The bare photograph and its means (fixed mip levels: up close the photograph is magnified,
      // where a bias from the current level blurs nothing), brought to the photo's own grade
      // (seasons, snow) by their ratio: over about a metre for the hue, a couple of metres for the
      // brightness. No coarser: a tile's photograph is an atlas of patches (ground, walls, roofs),
      // and a coarser mean took in the others, so each tile's ground came out its own shade, in
      // polygons with straight seams between them
      vec3 grade = photo / rawMapPhoto;
      vec3 mean1 = textureLod(map, vMapUv, 3.0).rgb * grade;
      vec3 meanL = textureLod(map, vMapUv, 4.5).rgb * grade;
      float lumP = dot(photo, vec3(0.2126, 0.7152, 0.0722));
      float lum1 = max(dot(mean1, vec3(0.2126, 0.7152, 0.0722)), 0.01);
      float lumM = max(dot(meanL, vec3(0.2126, 0.7152, 0.0722)), 0.01);
      // Only what is darker than around it is lifted, the darkest most (shadows the photograph
      // baked in at its own hour, wrong under any other Sun; the dark streaks of stretched texels):
      // never darkened or brightened past itself otherwise. Where the means are unreliable (at the
      // edge of an atlas patch they take in its neighbour or the empty gutter) a two-way squeeze
      // drew every patch edge on the ground as a seam
      float rL = clamp(lumP / lumM, 0.02, 1.0);
      float lift = min(pow(rL, 0.35) / rL, 2.2);
      vec3 hue = photo / max(lumP, 0.005);
      vec3 squeezed = mix(hue, mean1 / lum1, 0.4 * (1.0 - rL)) * lumP * lift;
      photo = mix(photo, squeezed, smearK);
    }
    if (nearK > 0.002) {
      vec3 base = photo;
      float grassK = smoothstep(0.0, 0.04, base.g - max(base.r, base.b) * 0.97);
      float warmK = smoothstep(0.02, 0.1, base.r - base.b) * (1.0 - grassK);
      float paveK = (1.0 - grassK) * (1.0 - warmK);
      // Grass: blades at 1-4 cm, tufts at 10-20, clumps and dry patches over metres
      float blades = gdD(gm * vec2(1.0, 2.0), 0.0125, pxG) * 0.55 + gdD(gm * vec2(2.0, 1.0) + 3.1, 0.03125, pxG) * 0.45 + gdD(gm + 7.7, 0.125, pxG) * 0.35;
      float clump = gdN(gm, 1.0) * 0.6 + gdN(gm + 2.0, 4.0) * 0.4;
      float dry = smoothstep(0.55, 0.85, gdN(gm + 11.0, 8.0));
      vec3 grass = base * (0.72 + 1.1 * blades) * mix(0.72, 1.12, clump);
      grass = mix(grass, grass * vec3(1.25, 1.08, 0.62), dry * 0.45);
      // Stones, 2 cm cells: each its own tone, shaded at the edge (gravel: every cell; asphalt,
      // tarmac and compacted ground: a scattering of them, the aggregate showing through)
      vec2 pc = gm / 0.02;
      vec2 pi = mod(floor(pc), 1600.0);
      vec2 pf = fract(pc) - 0.5 - (vec2(phHashG(pi + 1.3), phHashG(pi + 4.1)) - 0.5) * 0.5;
      float stoneFade = 1.0 - smoothstep(0.3, 1.0, pxG / 0.02);
      float pebble = smoothstep(0.48, 0.2, length(pf)) * stoneFade;
      float stoneTone = phHashG(pi + 9.7);
      // Mottling over a hand to a few strides (wear, damp, dust), with no edges or pattern to it
      float mottle = gdD(gm, 0.25, pxG) * 0.5 + gdD(gm + 4.4, 1.0, pxG) * 0.35 + gdD(gm + 9.1, 4.0, pxG) * 0.3;
      // Hard ground (paving, asphalt, packed earth: the photograph cannot tell which, so no slabs
      // or joints are drawn): fine grain, the mottling, scattered aggregate
      float grain = gdD(gm, 0.0125, pxG) * 0.6 + gdD(gm + 1.7, 0.03125, pxG) * 0.4;
      float speck = pebble * step(0.82, phHashG(pi + 2.9));
      vec3 pave = base * (0.9 + 0.45 * grain + 0.5 * mottle) * mix(1.0, 0.7 + 0.6 * stoneTone, speck);
      vec3 gravel = base * mix(0.66, 0.82 + 0.5 * stoneTone, pebble) * (0.94 + 0.5 * mottle);
      vec3 nearCol = grass * grassK + gravel * warmK + pave * paveK;
      photo = mix(photo, nearCol, nearK);
    }
  }
  #endif

  // --- Moving Soft-Penumbra Cloud-to-Ground Shadows (evaluated once, shared by buildings, terrain & rivers/water)
  float cloudShadowCov = 0.0;
  float cloudStratusS = uCloudStratus;
  if ((uVolCloudShadowOn > 0.5 || uCloudOn > 0.5) && day > 0.01 && uDaylight < 0.5) {
    if (uVolCloudShadowOn > 0.5) {
      cloudShadowCov = volumetricCloudShadow(rel * uKmPerUnit, sunDir, max(hKm, 0.0));
      cloudStratusS = uVolCloudAlt.z;
    } else {
      vec3 qk = uCloudRot * (rel * uKmPerUnit);
      vec3 sl = uCloudRot * sunDir;
      float hMid = 0.5 * (uCloudBase + uCloudTop);
      float upK = max(dot(normalize(qk), sl), 0.08);
      vec3 qc = qk + sl * (max(hMid - hKm, 0.0) / upK);
      qc.xz += uCloudWind;
      cloudShadowCov = smoothstep(0.05, 0.6, clCoverage(qc));
    }
  }
  // Direct sunlight transmittance through volumetric clouds (deep cumulus cores block ~74-84% of
  // direct sun while leaving sky hemisphere fill intact -> unmistakable ~58-70% Tokyo/London shadows!)
  float cloudShadeStrength = mix(0.74, 0.84, cloudStratusS);
  float cloudTrans = clamp(1.0 - cloudShadowCov * cloudShadeStrength * day, 0.14, 1.0);

  vec3 col = photo;

  // --- Takram Bruneton Sun Irradiance + Sky Hemisphere Irradiance Split on Reconstructed Normals:
  // Reconstructed world normals (dFdx/dFdy) separate direct warm directional sunlight (modulated
  // by cloudTrans) from cool sky hemisphere fill (0.45 + 0.55 * dot(nF, upW)) so buildings, bridges
  // and mountain slopes pop with crisp Manhattan/London/Fuji 3D relief and ZERO neon-blue washout.
  {
    vec3 nF = fN * sign(dot(fN, cameraPosition - vPhotoWorld) + 1e-9);
    // Near the eye, nearly level ground is lit as level: there the mesh's facets are its small
    // bumps (noise in the survey, a few degrees either way), and a low Sun turned each into a lit
    // or a shaded patch, blotching open ground dark and light. Farther off a pixel spans metres
    // and its facet is the real lie of the land (hillsides), which keeps its light
    float pxW = length(fwidth(vPhotoWorld)) * uKmPerUnit * 1000.0;
    float levelK = smoothstep(0.8, 0.95, flatness) * (1.0 - smoothstep(0.6, 5.0, pxW));
    vec3 nFMix = mix(nF, upW, levelK);
    float nFLen = length(nFMix);
    nF = nFLen > 1e-9 ? nFMix / nFLen : upW;
    // Procedural Earth-fixed triplanar granite/rock/alpine micro-relief on mountain & canyon slopes (Nyquist-faded):
    // sharpens sunlit crags, canyon fissures & wind-scoured ridges with zero distant shimmer!
    float rockDistFade = 1.0 - smoothstep(14.0, 95.0, pxW);
    float slopeMask = (1.0 - smoothstep(0.45, 0.94, flatness)) * (1.0 - water) * rockDistFade;
    float strataMod = 1.0;
    if (slopeMask > 0.02 && uDaylight < 0.5) {
      vec3 kmP = loc * 6378.137;
      vec2 rockUv = kmP.xz * 22.0 + vec2(kmP.y * 30.0, -kmP.y * 16.0);
      float r0 = phNoise(rockUv) * 0.55 + phNoise(rockUv * 2.8 + 4.3) * 0.30 + phNoise(rockUv * 7.5 - 2.1) * 0.15;
      float rx = phNoise(rockUv + vec2(0.08, 0.0)) - phNoise(rockUv - vec2(0.08, 0.0));
      float ry = phNoise(rockUv + vec2(0.0, 0.08)) - phNoise(rockUv - vec2(0.0, 0.08));
      // Perturb surface normal with fine rock strata & ridge crevices
      vec3 tRef = abs(nF.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
      vec3 tU = normalize(cross(tRef, nF));
      vec3 tV = cross(nF, tU);
      nF = normalize(nF + (tU * rx + tV * ry) * 1.60 * slopeMask);
      strataMod = mix(1.0, 0.80 + 0.40 * r0, slopeMask * 0.62);
    }

    float facing = dot(nF, sunDir);
    float lowSun = 1.0 - smoothstep(0.05, 0.44, sunUp);
    float upHem = clamp(dot(nF, upW), 0.0, 1.0);
    float skyHemi = 0.45 + 0.55 * upHem;

    // Physical architectural Lambert response calibrated for Google 3D Tiles:
    // Sun-facing skyscrapers & ridges glow warm while opposite faces rest in cool sky-lit shadow.
    float horzRef = max(sunUp, 0.26);
    float facadeRelief = clamp(max(facing, 0.0) / mix(horzRef, 0.68, 0.45), 0.0, 1.46);
    float directMask = mix(smoothstep(-0.10, 0.62, facing), facadeRelief, 0.62 + 0.28 * lowSun);

    // Bruneton direct sun irradiance vs cool sky hemisphere irradiance (zero neon-blue wash!)
    vec3 alpenglowSun = mix(sunCol * 1.22, vec3(1.26, 0.56, 0.38), smoothstep(0.10, -0.01, sunUp) * (0.42 + 0.58 * snow));
    vec3 directSunCol = mix(uSunTint, alpenglowSun, lowSun);
    vec3 skyIrrDay = vec3(0.76, 0.84, 0.96);
    vec3 skyIrrLow = vec3(0.50, 0.60, 0.82);
    vec3 skyIrrTwi = vec3(0.26, 0.36, 0.62);
    vec3 skyIrrCol = mix(mix(skyIrrTwi, skyIrrLow, smoothstep(-0.04, 0.08, sunUp)), skyIrrDay, smoothstep(0.06, 0.38, sunUp));

    float directShare = mix(0.72, 0.88, lowSun);
    vec3 sunIrr = directSunCol * (directMask * directShare * cloudTrans);
    // Sky hemisphere fill + subtle urban/terrain multi-bounce on vertical shadowed walls
    vec3 skyIrr = skyIrrCol * (skyHemi * 0.40 * mix(0.84, 1.0, cloudTrans));
    vec3 bounceIrr = (directSunCol * 0.11 + skyIrrCol * 0.09) * (1.0 - upHem) * mix(0.40, 1.0, cloudTrans);
    vec3 dayIrr = sunIrr + skyIrr + bounceIrr;

    vec3 finalLight = mix(nightFill, dayIrr, day);
    col = photo * mix(finalLight, vec3(1.0), uDaylight) * strataMod;

    // Crisp snow crystal micro-glint under direct unshadowed sunlight
    if (snow > 0.05 && day > 0.05) {
      float litSnow = smoothstep(-0.08, 0.38, facing) * cloudTrans;
      vec3 toEyeS = normalize(cameraPosition - vPhotoWorld);
      vec3 halfS = normalize(toEyeS + sunDir);
      float snowSparkle = pow(max(dot(nF, halfS), 0.0), 48.0) * snow * litSnow * day * (1.0 - uDaylight);
      col += directSunCol * snowSparkle * 0.28;
    }
  }

  // --- The planted trees' shadows (soft: five taps of the forest's depth seen from the Sun)
  if (uTreeShadowOn > 0.5 && day > 0.01 && uDaylight < 0.5) {
    vec4 sp = uTreeShadowM * vec4(vPhotoWorld, 1.0);
    vec3 su = sp.xyz / sp.w;
    if (su.x > 0.0 && su.x < 1.0 && su.y > 0.0 && su.y < 1.0 && su.z < 1.0) {
      float px = 1.0 / 2048.0;
      float bias = 0.0004;
      float occ = 0.0;
      occ += step(textureLod(uTreeShadow, su.xy, 0.0).r + bias, su.z);
      occ += step(textureLod(uTreeShadow, su.xy + vec2(px, 0.0), 0.0).r + bias, su.z);
      occ += step(textureLod(uTreeShadow, su.xy - vec2(px, 0.0), 0.0).r + bias, su.z);
      occ += step(textureLod(uTreeShadow, su.xy + vec2(0.0, px), 0.0).r + bias, su.z);
      occ += step(textureLod(uTreeShadow, su.xy - vec2(0.0, px), 0.0).r + bias, su.z);
      // The sky still lights the shade: about half the light goes
      col *= 1.0 - 0.62 * (occ / 5.0) * day;
    }
  }

  vec3 toEye = cameraPosition - vPhotoWorld;
  float distKm = length(toEye) * uKmPerUnit;
  vec3 V = toEye / max(length(toEye), 1e-12);
  // Sky colour at this place and hour (natural crisp sky reflection, warm coral-amber low, deep indigo + aurora at night)
  vec3 skyDay = vec3(0.42, 0.62, 0.90);
  vec3 skyLow = vec3(1.00, 0.52, 0.30);
  vec3 skyCol = mix(vec3(0.012, 0.018, 0.04), mix(skyLow, skyDay, smoothstep(0.02, 0.32, sunUp)), smoothstep(-0.14, 0.04, sunUp));
  vec3 auroraReflect = vec3(0.08, 0.55, 0.28) * uAurora * (1.0 - day);

  if (water > 0.001) {
    vec2 pm = nlPlane * 6.378137e6;
    float pxWaterM = max(length(fwidth(pm)), 0.25);
    vec3 wv = phOceanWave(pm, uTime, pxWaterM);
    vec3 tRefW = abs(upW.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
    vec3 wEast = normalize(cross(tRefW, upW));
    vec3 wNorth = cross(upW, wEast);
    // Slightly calmer ripples on sheltered canyon lakes than open ocean swell
    float waveAmp = mix(1.05, 0.52, inlandLake);
    vec3 N = normalize(upW + (wEast * wv.x + wNorth * wv.y) * waveAmp);
    float NdV = clamp(dot(N, V), 0.0, 1.0);
    // Exact Schlick Fresnel (F0 = 0.02 for liquid water)
    float fres = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);

    // Natural deep navy-sapphire ocean & lake absorption modulated by overhead cloud shadows
    float waterSunVis = mix(1.0, cloudTrans, day * (1.0 - uDaylight));
    vec3 deepBody = mix(vec3(0.016, 0.072, 0.165), vec3(0.020, 0.095, 0.205), inlandLake);
    vec3 waterBody = mix(
      deepBody * (0.18 + 0.84 * day * mix(0.38, 1.0, waterSunVis)),
      col * vec3(0.75, 0.92, 1.10),
      mix(0.35, 0.45, inlandLake)
    );
    float crestSun = pow(max(dot(-V, sunDir), 0.0), 3.0) * smoothstep(0.35, 0.94, wv.z) * day * waterSunVis;
    vec3 sssEmerald = vec3(0.022, 0.30, 0.28) * crestSun * (1.0 - fres);

    // Dual-lobe GGX microfacet sun glint with Toksvig pixel-footprint anti-aliasing
    float waterFootprint = clamp(pxWaterM * 0.0018, 0.0, 0.20);
    float aSharp = clamp(0.038 + waterFootprint, 0.038, 0.22);
    float aWide = clamp(0.140 + waterFootprint, 0.140, 0.34);
    float aS2 = aSharp * aSharp;
    float aW2 = aWide * aWide;
    vec3 hSunRaw = V + sunDir;
    float hSunLen = length(hSunRaw);
    vec3 H = hSunLen > 1e-9 ? hSunRaw / hSunLen : N;
    float ndh = max(dot(N, H), 0.0);
    float dS = (ndh * ndh) * (aS2 - 1.0) + 1.0;
    float dW = (ndh * ndh) * (aW2 - 1.0) + 1.0;
    float ggxGlint = (aS2 / (3.14159265 * max(dS * dS, 1e-5))) * 0.32
                   + (aW2 / (3.14159265 * max(dW * dW, 1e-5))) * 0.15;
    float broadSheen = pow(ndh, 24.0) * 0.18;

    // Live Moving Overhead Cloud & Sky Reflections on Rivers, Lakes & Oceans (Schlick Fresnel)
    vec3 reflDir = reflect(-V, N);
    float reflUp = clamp(dot(reflDir, upW), 0.0, 1.0);
    vec3 reflSkyGrad = mix(apSky(sunUp) * 1.06, skyCol * 0.90, smoothstep(0.06, 0.68, reflUp));
    vec3 reflSky = reflSkyGrad * (0.30 + 0.76 * day) + auroraReflect * 0.95;
    if (uVolCloudShadowOn > 0.5 && uDaylight < 0.5) {
      vec4 cloudRefl = sampleSkyCloudReflection(rel * uKmPerUnit, reflDir, sunDir, max(hKm, 0.0));
      reflSky = mix(reflSky, cloudRefl.rgb, cloudRefl.a * smoothstep(-0.08, 0.10, sunUp));
    }
    // Moving cloud shadow visibly darkens river/ocean surface while suppressing direct sun glint
    reflSky *= mix(0.68, 1.0, waterSunVis);
    float reflMix = clamp(max(fres * 1.05, inlandLake * 0.14 * day), 0.0, 0.96);
    vec3 wcol = mix(waterBody + sssEmerald, reflSky, reflMix);
    wcol += sunCol * (ggxGlint * mix(0.30, 1.0, fres) + broadSheen) * day * (1.0 - snow) * waterSunVis;

    // The Moon's GGX path of light on water
    vec3 hMoonRaw = V + uMoonDir;
    float hMoonLen = length(hMoonRaw);
    vec3 Hm = hMoonLen > 1e-9 ? hMoonRaw / hMoonLen : N;
    float ndhm = max(dot(N, Hm), 0.0);
    float wDenM = (ndhm * ndhm) * (aW2 - 1.0) + 1.0;
    float mGlint = (aW2 / (3.14159265 * max(wDenM * wDenM, 1e-5))) * mix(0.22, 1.0, fres) * 0.15 + pow(ndhm, 22.0) * 0.08;
    wcol += uMoonLight * mGlint * (1.0 - day);
    wcol = mix(wcol, wcol + uNightAir * 0.6 + auroraReflect * 0.35, fres * (1.0 - day));
    col = mix(col, wcol, water);
  } else if (wetSurface > 0.02) {
    // PBR wet-pavement & wet-roof Fresnel reflections (glossy sky + sun specular sheen in rain/storms)
    float NdVw = clamp(dot(upW, V), 0.0, 1.0);
    float fresW = (0.04 + 0.85 * pow(1.0 - NdVw, 4.2)) * wetSurface;
    vec3 Hw = normalize(V + sunDir);
    float wetSpec = pow(max(dot(upW, Hw), 0.0), 96.0) * wetSurface * day * 0.75 * cloudTrans;
    col = mix(col, skyCol * (0.28 + 0.55 * day) + auroraReflect * 0.4, fresW * 0.48);
    col += sunCol * wetSpec;
  }

  // --- City lights after dark (dense golden-amber street arteries + crisp LED tower windows)
  if (uHasMaps > 0.5) {
    float night = (1.0 - smoothstep(-0.10, 0.05, sunUp)) * (1.0 - uDaylight);
    vec3 nm = texture2D(uNightMap, uvG).rgb;
    float glow = dot(nm, vec3(0.333));
    vec2 pmM = nlPlane * 6.378137e6;
    float pxM = length(fwidth(pmM));
    float lvl = clamp(log2(max(pxM, 1e-3) / 6.0) * 0.5, 0.0, 3.0);
    float l0 = floor(lvl);
    float lf = lvl - l0;
    float cellA = 10.0 * pow(4.0, l0);
    float lampsA = phLamps(pmM / cellA, glow, cellA);
    float lampsB = phLamps(pmM / (cellA * 4.0), glow, cellA * 4.0);
    float lamps = mix(lampsA, lampsB, lf) * smoothstep(0.45, 0.85, flatness);
    // Vertical building facade windows glow gently on non-flat city walls
    float wallWin = phLamps(vec2(pmM.x + pmM.y, hKm * 1000.0) / 14.0, glow, 14.0) * (1.0 - smoothstep(0.25, 0.65, flatness));
    float streets = smoothstep(0.26, 0.68, lum);
    float hueSeed = phHash(floor(pmM / cellA) + 3.3);
    vec3 warm = hueSeed > 0.82
      ? vec3(0.76, 0.88, 1.0)
      : mix(vec3(1.0, 0.64, 0.24), vec3(1.0, 0.84, 0.56), hueSeed);
    float wetBoost = 1.0 + wetSurface * 0.65;
    float wash = glow * glow * (0.022 + 0.032 * streets) + glow * 0.03 * (1.0 - flatness);
    col += warm * ((lamps * (2.6 + 2.4 * streets) + wallWin * 1.45) * wetBoost + wash) * night * (1.0 - water);
  }

  // Natural photographic desert/canyon micro-contrast BEFORE aerial perspective so atmospheric haze
  // NEVER gets over-saturated into neon blue over high-altitude Himalayan/Alpine peaks!
  {
    float lPre = dot(col, vec3(0.2126, 0.7152, 0.0722));
    vec3 lifted = pow(max(col, vec3(0.0)), vec3(0.96)) * 1.04;
    col = mix(vec3(lPre), lifted, 1.12);
  }

  // --- 3-point height-integrated Aerial Perspective (natural depth without washing landmarks blue)
  col = mix(aerialPerspectiveEx(col, distKm, uCamAltKm, max(hKm, 0.0), uHaze, V, sunDir, sunUp), col, uDaylight);
  outgoingLight = max(col, vec3(0.0));
}
`;

type PriorityTile = {
  geometricError?: number;
  boundingVolume?: { sphere?: number[]; box?: number[] };
  traversal?: { used?: boolean; inFrustum?: boolean; visible?: boolean; distanceFromCamera?: number; error?: number };
  internal?: { hasUnrenderableContent?: boolean; depthFromRenderedParent?: number };
  engineData?: {
    scene?: THREE.Object3D | null;
    boundingVolume?: { getSphere?: (target: THREE.Sphere) => void } | null;
  };
  /** Static ECEF bounding sphere cache (stamped once per tile lifetime; zero repeated getSphere calls). */
  _solarisCx?: number;
  _solarisCy?: number;
  _solarisCz?: number;
  _solarisR?: number;
  /** Per-frame foveated score & forward-ray angle stamp (stamped once per frame; O(1) numeric queue comparator reads). */
  _solarisScore?: number;
  _solarisAng?: number;
  _solarisScoreFrame?: number;
};

interface PendingTextureUpload {
  tile: PriorityTile;
  texture: THREE.Texture;
  cancelled: boolean;
}

export class PhotorealEarth {
  /** The layer currently in use (one Earth), for the ground raycasts of the surface view and the jet. */
  public static current: PhotorealEarth | null = null;
  /**
   * Cross-fade tile swaps (TilesFadePlugin): disabled by default because Bayer 4x4 discard
   * exposes sunken fallback geometry as checkerboard holes and recompiles shaders mid-flight.
   */
  public static fade = false;

  public readonly tiles: TilesRenderer;
  public readonly resilience: PhotorealResilience;
  private readonly holder = new THREE.Group();
  private readonly earthCentre = { value: new THREE.Vector3() };
  /** The close-up ground's frame: an anchor near the eye (as the draw sees it) and its east and north. */
  private readonly detailP0 = { value: new THREE.Vector3() };
  private readonly detailE = { value: new THREE.Vector3(1, 0, 0) };
  private readonly detailN = { value: new THREE.Vector3(0, 0, 1) };
  private readonly detailTmp = new THREE.Vector3();
  private readonly detailP0Tmp = new THREE.Vector3();
  private readonly scaleTmp = new THREE.Vector3();
  private readonly sunTint = { value: new THREE.Vector3(1, 1, 1) };
  private readonly daylight = { value: 0 };
  /** World to Earth's body frame (a unit sphere at the surface), for latitude, height and maps. */
  private readonly earthInv = { value: new THREE.Matrix3() };
  /** Kilometres per world unit at Earth (for distance haze). */
  private readonly kmPerUnit = { value: 1 };
  private readonly camAltKm = { value: 1 };
  private readonly timeS = { value: 0 };
  /** Day of the year (0..365): seasons. */
  private readonly dayOfYear = { value: 172 };
  private readonly dayMap: { value: THREE.Texture | null } = { value: null };
  private readonly nightMap: { value: THREE.Texture | null } = { value: null };
  private readonly hasMaps = { value: 0 };
  /** Haze thickness (1 = clear air; more when the real visibility is poor). */
  private readonly hazeScale = { value: 1 };
  private readonly invTmp = new THREE.Matrix4();
  private attributionEl: HTMLDivElement | null = null;
  private lastAttribution = 0;
  private enabled = false;
  private disposed = false;
  private authFailed = false;
  /** Passive legacy cooldown field (never triggered by transient 429s; kept 0 in live runtime). */
  private cooldownUntil = 0;
  private consecutiveErrors = 0;
  private failedCount = 0;
  private rootRecoveryAttempts = 0;
  private nextRootRetryAt = 0;
  private dracoLoader: DRACOLoader;
  private surface: THREE.Object3D | null = null;
  private static readonly TELEPORT_CANCEL_COOLDOWN_MS = 2000;

  private maxAnisotropy = 16;
  private baseError = 13;
  private smoothedErrorTarget = 13;
  private lastTeleportCancelAt = -Infinity;
  private readonly downloadMaxJobs: number;
  private downloadCapOverride: number | null = null;
  private readonly normalUploadBudgetMs: number;
  private readonly preloadUploadBudgetMs: number;
  private readonly normalParseMaxJobs: number;
  private preloading = false;
  /** Grace window (ms) after exiting preloader before off-screen helper cameras start prefetching. */
  private prefetchGraceUntil = 0;
  /** Focuses 100% of download slots on the main camera for ~1.2s after a global teleport. */
  private teleportBurstUntil = 0;
  private scoreFrameId = 0;

  constructor(apiKey: string, container: HTMLElement | null) {
    this.tiles = new TilesRenderer();
    const tier = perf.tier;
    this.downloadMaxJobs = tier === 'low' ? 8 : tier === 'medium' ? 10 : 12;
    const auth = new GoogleCloudAuthPlugin({
      apiToken: apiKey,
      // Disabled: autoRefreshToken refreshes root.json on *any* 4xx (including transient 429s).
      // PhotorealResiliencePlugin handles 429/503 per-tile backoff and coalesced session refresh cleanly.
      autoRefreshToken: false,
      // The detail target is set here by device tier (calibrated to NASA-AMMOS / Takram streaming targets)
      useRecommendedSettings: false,
    });
    const authTokenHost = auth as unknown as { auth?: { sessionToken: string | null } };
    this.resilience = new PhotorealResilience({
      apiToken: apiKey,
      maxConcurrent: this.downloadMaxJobs,
      requestTimeoutMs: 10_000,
      onSessionToken: (token) => {
        if (authTokenHost.auth) authTokenHost.auth.sessionToken = token;
      },
      onAuthFailure: (status, url) => {
        this.authFailed = true;
        console.warn(`[PhotorealEarth] Auth rejected (${status}) by Google 3D Tiles API for ${url}; falling back to planetary imagery.`);
      },
    });
    // Register resilience plugin (priority -10) BEFORE GoogleCloudAuthPlugin (priority 0) so all
    // TilesRenderer.fetchData calls drain full bodies inside the semaphore + 10s timeout.
    this.tiles.registerPlugin(new PhotorealResiliencePlugin(this.resilience) as unknown as Parameters<TilesRenderer['registerPlugin']>[0]);
    this.tiles.registerPlugin(auth);
    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    this.dracoLoader = new DRACOLoader().setDecoderPath(`${import.meta.env.BASE_URL}draco/`);
    // Cap Draco workers cleanly so parallel geometry decoding never starves the 60 Hz render loop
    this.dracoLoader.setWorkerLimit(tier === 'low' ? 2 : Math.min(4, Math.max(2, Math.floor(cores / 2))));
    this.tiles.registerPlugin(new GLTFExtensionsPlugin({ dracoLoader: this.dracoLoader }));
    // Compress index buffers for VRAM savings while keeping mipmaps enabled so trilinear/anisotropic
    // filtering eliminates mid-distance skyscraper window aliasing & sparkle.
    this.tiles.registerPlugin(
      new TileCompressionPlugin({
        disableMipmaps: false,
        compressIndex: true,
      }),
    );
    // Automatically free off-screen GPU tile VRAM after 8 s while preserving CPU cache for instant pan-back
    const mb = 1024 * 1024;
    this.tiles.registerPlugin(
      new UnloadTilesPlugin({
        delay: 8000,
        bytesTarget: (tier === 'high' ? 320 : tier === 'medium' ? 220 : 120) * mb,
      }),
    );
    // GPU texture uploads run in a dedicated center-screen-prioritized pump inside update()
    // (14-16 ms/frame while preloading, 4 ms/frame live, min 1 texture/frame) — NEVER blocking parseQueue!
    this.normalUploadBudgetMs = 4;
    this.preloadUploadBudgetMs = tier === 'high' ? 16 : tier === 'medium' ? 15 : 14;
    this.uploadBudgetMs = this.normalUploadBudgetMs;
    if (PhotorealEarth.fade) this.tiles.registerPlugin(new TilesFadePlugin({ fadeDuration: 220, fadeRootTiles: false, maximumFadeOutTiles: tier === 'low' ? 24 : 56 }));
    // Steady SSE targets calibrated per device tier (13 high, 17 med, 21 low) directly from Frame 0
    // so canTraverse() drills straight down to crisp 3D buildings with zero coarse-blanket stall.
    this.baseError = tier === 'high' ? 13 : tier === 'medium' ? 17 : 21;
    this.smoothedErrorTarget = this.baseError;
    this.tiles.errorTarget = this.baseError;
    // Generous LRUCache headroom prevents isFull() starvation across multi-continent flights
    this.tiles.lruCache.minSize = tier === 'low' ? 1400 : tier === 'medium' ? 2400 : 3600;
    this.tiles.lruCache.maxSize = tier === 'low' ? 2400 : tier === 'medium' ? 4200 : 6000;
    this.tiles.lruCache.minBytesSize = (tier === 'high' ? 450 : tier === 'medium' ? 320 : 180) * mb;
    this.tiles.lruCache.maxBytesSize = (tier === 'high' ? 850 : tier === 'medium' ? 600 : 320) * mb;
    this.tiles.lruCache.unloadPercent = 0.15;
    // Disciplined HTTP/2 download concurrency (12 high / 10 med / 8 low; capped to 6 while aircraft loads)
    // matched to PhotorealResilience's body-draining semaphore + unblocked parseQueue (12/8/6).
    this.normalParseMaxJobs = tier === 'high' ? 12 : tier === 'medium' ? 8 : 6;
    this.tiles.downloadQueue.maxJobs = this.downloadMaxJobs;
    this.tiles.parseQueue.maxJobs = this.normalParseMaxJobs;
    this.tiles.autoDisableRendererCulling = false;
    this.tiles.maxTilesProcessed = 120;
    // NASA-AMMOS Optimized Load Strategy (`loadAncestors = false`, `loadSiblings = false`):
    // In 3d-tiles-renderer@0.4.28, `loadAncestors = true` forces `recursivelyMarkUsed` on ALL
    // off-frustum siblings at every octree level AND halts `markVisibleTiles` at the shallowest
    // continent root tile until every off-frustum sibling loads (deadlocking `visibleTiles` behind
    // hundreds of MB of off-frustum siblings). Disabling both lets the octree drill straight down
    // in-frustum `.json`s to crisp city/canyon leaves in ~1-2s while already-loaded `err=32` blanket
    // parents stay rendered seamlessly via `wasSetActive && isChildReady` and `surroundCamera` warms 360°.
    this.tiles.loadAncestors = false;
    this.tiles.loadSiblings = false;
    // Steep Center-Screen Foveated Priority Callbacks (`+1` runs BEFORE `-1`) using O(1) per-frame
    // stamped scores (`getCachedFoveatedScore`) so sorting never repeats `getSphere()` allocations.
    // Foreground `.glb` city buildings immediately beat peripheral/horizon `.json` sub-tilesets.
    this.libraryOrder = this.tiles.downloadQueue.priorityCallback as unknown as (a: unknown, b: unknown) => number;
    const downloadOrder = (a: PriorityTile, b: PriorityTile): number => {
      const at = a.traversal;
      const bt = b.traversal;
      if (!at || !bt) return 0;
      if (!!at.used !== !!bt.used) return at.used ? 1 : -1;
      if (!!at.inFrustum !== !!bt.inFrustum) return at.inFrustum ? 1 : -1;
      const au = !!a.internal?.hasUnrenderableContent;
      const bu = !!b.internal?.hasUnrenderableContent;
      const baseSa = this.getCachedFoveatedScore(a);
      const baseSb = this.getCachedFoveatedScore(b);
      // Gentle 0.88x tie-breaker ONLY for `.json` tiles inside the forward center cone (ang < 0.45 rad):
      // the 5-6 center-ray ancestor `.json` hops drill down immediately, after which foreground city
      // `.glb` meshes win download slots ahead of distant/peripheral horizon `.json` files!
      const sa = baseSa * (au && (a._solarisAng ?? Infinity) < 0.45 ? 0.88 : 1.0);
      const sb = baseSb * (bu && (b._solarisAng ?? Infinity) < 0.45 ? 0.88 : 1.0);
      if (Math.abs(sa - sb) > 1e-2) return sa < sb ? 1 : -1;
      if (au !== bu) return au ? 1 : -1;
      const ea = at.error ?? 0;
      const eb = bt.error ?? 0;
      if (Math.abs(ea - eb) > 1e-3) return ea > eb ? 1 : -1;
      const da = a.internal?.depthFromRenderedParent ?? 0;
      const db = b.internal?.depthFromRenderedParent ?? 0;
      if (da !== db) return da < db ? 1 : -1;
      return 0;
    };
    const parseOrder = (a: PriorityTile, b: PriorityTile): number => {
      const at = a.traversal;
      const bt = b.traversal;
      if (!at || !bt) return 0;
      if (!!at.used !== !!bt.used) return at.used ? 1 : -1;
      if (!!at.inFrustum !== !!bt.inFrustum) return at.inFrustum ? 1 : -1;
      // Parse tiny 2 KB `.json` sub-tilesets immediately before Draco `.glb` decodes
      const au = !!a.internal?.hasUnrenderableContent;
      const bu = !!b.internal?.hasUnrenderableContent;
      if (au !== bu) return au ? 1 : -1;
      const sa = this.getCachedFoveatedScore(a);
      const sb = this.getCachedFoveatedScore(b);
      if (Math.abs(sa - sb) > 1e-2) return sa < sb ? 1 : -1;
      const ea = at.error ?? 0;
      const eb = bt.error ?? 0;
      if (Math.abs(ea - eb) > 1e-3) return ea > eb ? 1 : -1;
      const da = a.internal?.depthFromRenderedParent ?? 0;
      const db = b.internal?.depthFromRenderedParent ?? 0;
      if (da !== db) return da < db ? 1 : -1;
      return 0;
    };
    this.tiles.downloadQueue.priorityCallback = downloadOrder as unknown as typeof this.tiles.downloadQueue.priorityCallback;
    this.tiles.parseQueue.priorityCallback = parseOrder as unknown as typeof this.tiles.parseQueue.priorityCallback;
    // ECEF metres -> the surface mesh's unit frame
    const s = 1 / WGS84_A;
    this.baseMatrix.set(
      s, 0, 0, 0,
      0, 0, s, 0,
      0, -s, 0, 0,
      0, 0, 0, 1
    );
    this.holder.matrixAutoUpdate = false;
    this.holder.matrix.copy(this.baseMatrix);
    this.holder.name = 'photoreal_earth';
    this.holder.add(this.tiles.group);
    this.holder.visible = false;

    this.tiles.addEventListener('load-model', ({ scene, tile }: { scene: THREE.Object3D; tile: PriorityTile }) => {
      this.consecutiveErrors = 0;
      this.prepareModel(scene, tile);
    });
    this.tiles.addEventListener('load-tileset', () => {
      this.consecutiveErrors = 0;
      this.rootRecoveryAttempts = 0;
      this.nextRootRetryAt = 0;
    });
    this.tiles.addEventListener('dispose-model', ({ tile }: { tile: PriorityTile }) => {
      this.cancelPendingUploadsForTile(tile);
    });
    this.tiles.addEventListener('tile-visibility-change', ({ tile, scene, visible }: { tile: PriorityTile; scene?: THREE.Object3D | null; visible: boolean }) => {
      if (visible && scene) {
        this.enqueueTileTextures(tile, scene, true);
      }
    });
    this.tiles.addEventListener('load-error', (ev: unknown) => {
      this.failedCount++;
      this.consecutiveErrors++;
      const eventObj = ev as { tile?: unknown; error?: unknown };
      const msg = String(eventObj?.error ?? '');
      // Permanent 401/403 on root.json (or after resilience already verified auth failure) disables photoreal.
      if (eventObj?.tile === null && /\b(401|403)\b/.test(msg)) {
        this.authFailed = true;
        console.warn('[PhotorealEarth] Auth rejected by Google 3D Tiles API; falling back to planetary imagery:', msg);
        return;
      }
      // Transient 429/503 are retried per-tile inside PhotorealResilience — NEVER freeze globally or set isDegraded!
      // Only if root.json itself failed transiently (e.g. brief offline hiccup), schedule a gentle root retry.
      if (eventObj?.tile === null && !this.authFailed && this.rootRecoveryAttempts < 3) {
        this.rootRecoveryAttempts++;
        this.nextRootRetryAt = performance.now() + 3000 * this.rootRecoveryAttempts;
      }
    });

    if (container) {
      const el = document.createElement('div');
      el.className = 'photoreal-attribution';
      el.style.cssText =
        'position:absolute;right:8px;bottom:3px;z-index:60;pointer-events:none;max-width:60vw;text-align:right;' +
        'font:500 9px/1.3 Roboto,Arial,sans-serif;color:rgba(255,255,255,0.85);text-shadow:0 0 3px #000,0 0 6px #000;display:none;';
      container.appendChild(el);
      this.attributionEl = el;
    }
    PhotorealEarth.current = this;
  }

  private readonly baseMatrix = new THREE.Matrix4();
  private readonly unsquashTmp = new THREE.Matrix4();

  /** Hang the tiles under Earth's surface mesh (unit sphere, scaled y by `polarScale`). */
  public attach(surfaceMesh: THREE.Object3D, polarScale: number): void {
    // Undo the mesh's polar squash: the tiles are the real ellipsoid already (idempotent)
    this.unsquashTmp.makeScale(1, 1 / Math.max(0.5, polarScale), 1);
    this.holder.matrix.multiplyMatrices(this.unsquashTmp, this.baseMatrix);
    surfaceMesh.add(this.holder);
    this.surface = surfaceMesh;
  }

  /** Today's day of the year (1-366), as the tiles' seasons use it. */
  public get dayOfYearNow(): number {
    return this.dayOfYear.value;
  }

  /** The air the tiles are drawn through: km per world unit, the eye's height, the haze factor. */
  public get air(): { kmPerUnit: number; camAltKm: number; haze: number } {
    return { kmPerUnit: this.kmPerUnit.value, camAltKm: this.camAltKm.value, haze: this.hazeScale.value };
  }

  /** Whether the photoreal Earth is drawn (and the imagery tiles should step aside). */
  public get showing(): boolean {
    return (
      this.enabled &&
      !this.disposed &&
      !this.authFailed &&
      this.tiles.visibleTiles.size > 0
    );
  }

  /** Error/cooldown diagnostics for fallback coordination. */
  public get isDegraded(): boolean {
    return this.authFailed || this.cooldownUntil > performance.now();
  }

  /** Root/continent tiles do not constitute a ready city. Count building-scale geometry. */
  public get detailedTilesVisible(): number {
    if (!this.showing) return 0;
    let count = 0;
    for (const tile of this.tiles.visibleTiles) {
      if (Number.isFinite(tile.geometricError) && tile.geometricError <= 36) count++;
    }
    return count;
  }

  /** Count of visible city/regional tiles (<= 256 m error) measuring solid viewport coverage. */
  public get localCoverageCount(): number {
    if (!this.showing) return 0;
    let count = 0;
    for (const tile of this.tiles.visibleTiles) {
      if (Number.isFinite(tile.geometricError) && tile.geometricError <= 256) count++;
    }
    return count;
  }

  /** True when at least one local/mountain-scale tile (<= 1024 m error) is actively visible. */
  public get hasLocalCoverage(): boolean {
    if (!this.showing) return false;
    for (const tile of this.tiles.visibleTiles) {
      if (Number.isFinite(tile.geometricError) && tile.geometricError <= 1024) return true;
    }
    return false;
  }

  /**
   * Start the single Google 3D Tiles `root.json` session bootstrap on demand before Earth enters
   * view. Idempotent: strictly a no-op if already loaded, in-flight, disposed, or auth-failed.
   */
  public prewarmSession(): void {
    if (this.disposed || this.authFailed) return;
    const rootState = (this.tiles as unknown as { rootLoadingState?: number }).rootLoadingState;
    // 0 === UNLOADED in 3d-tiles-renderer; never duplicate root.json once LOADING (2) or LOADED (4)
    if (this.tiles.root || (rootState !== undefined && rootState !== 0)) return;
    this.tiles.update();
  }

  /**
   * Returns the exact material patcher applied to every streamed 3D tile (assigns
   * `customProgramCacheKey = () => 'solaris-photoreal-earth-v4'` and binds shared uniforms) so
   * startup shader pre-warmers compile the exact shared WebGLProgram before tiles arrive.
   */
  public getLightMaterialHook(): (mat: THREE.Material) => void {
    return (mat: THREE.Material): void => {
      this.lightMaterial(mat);
    };
  }

  /** Effective download concurrency honoring both tier limit, optional override, and `resilience.setMaxConcurrent(...)`. */
  private getEffectiveDownloadMaxJobs(): number {
    const semaphoreCap = this.resilience.getMaxConcurrent();
    const baseCap =
      this.downloadCapOverride !== null
        ? Math.min(this.downloadMaxJobs, this.downloadCapOverride)
        : this.downloadMaxJobs;
    return Math.max(1, Math.min(baseCap, semaphoreCap));
  }

  /** Sync `downloadQueue.maxJobs` and wake queued downloads immediately whenever capacity expands. */
  private syncDownloadQueueMaxJobs(nextMaxJobs: number): void {
    const prevMaxJobs = this.tiles.downloadQueue.maxJobs;
    this.tiles.downloadQueue.maxJobs = nextMaxJobs;
    if (nextMaxJobs > prevMaxJobs) {
      const q = this.tiles.downloadQueue as unknown as { items?: unknown[]; scheduleJobRun?: () => void };
      if (q.items && q.items.length > 0) {
        q.scheduleJobRun?.();
      }
    }
  }

  /**
   * Optional explicit concurrency cap override (pass `6` while aircraft `.glb` is still loading,
   * `12` once aircraft is ready, or `null` to restore tier default `12` high / `10` med / `8` low).
   */
  public setDownloadConcurrencyCap(maxConcurrent: number | null): void {
    this.downloadCapOverride =
      maxConcurrent === null ? null : Math.max(1, Math.floor(Number.isFinite(maxConcurrent) ? maxConcurrent : this.downloadMaxJobs));
    const targetSemaphore =
      this.downloadCapOverride !== null ? Math.min(this.downloadMaxJobs, this.downloadCapOverride) : this.downloadMaxJobs;
    this.resilience.setMaxConcurrent(targetSemaphore);
    if (this.enabled && !this.authFailed) {
      this.syncDownloadQueueMaxJobs(this.getEffectiveDownloadMaxJobs());
    }
  }

  /**
   * Temporarily focuses 100% of download slots on the main camera by detaching off-screen
   * lookahead & surround helper cameras AND canceling stale off-continent in-flight downloads
   * (guarded by a 2,000 ms cooldown unless `options?.forceCancel === true` so orbital descents
   * never self-abort downloads frame-after-frame).
   */
  public triggerTeleportPriorityBurst(durationMs = 1200, options?: { forceCancel?: boolean }): void {
    const nowMs = performance.now();
    const ms = Math.max(0, Number.isFinite(durationMs) ? durationMs : 1200);
    this.teleportBurstUntil = Math.max(this.teleportBurstUntil, nowMs + ms);
    if (this.aheadOn && this.aheadCamera) {
      this.tiles.deleteCamera(this.aheadCamera);
      this.aheadOn = false;
    }
    if (this.surroundOn && this.surroundCamera) {
      this.tiles.deleteCamera(this.surroundCamera);
      this.surroundOn = false;
    }
    const forceCancel = options?.forceCancel === true;
    const cooldownElapsed = nowMs - this.lastTeleportCancelAt >= PhotorealEarth.TELEPORT_CANCEL_COOLDOWN_MS;
    if (forceCancel || cooldownElapsed) {
      this.lastTeleportCancelAt = nowMs;
      // Abort all stale off-continent QUEUED/LOADING/PARSING tiles immediately so the destination
      // continent claims 100% of clean HTTP/2 slots with zero wedged downloads from the prior city.
      this.cancelInFlightDownloads();
    }
    this.backlog = 1;
    this.smoothedErrorTarget = this.baseError;
    this.tiles.errorTarget = this.baseError;
  }

  /** Count of textures queued in the decoupled center-screen-prioritized GPU upload pump. */
  public get pendingTextureUploads(): number {
    return this.pendingTexUploads.length;
  }

  /**
   * Per frame, before the draw (world coordinates unshifted): stream and select tiles for the
   * camera when `enabled`, else hide and stop loading.
   */
  public update(camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, enabled: boolean, altKm?: number, speedKmS = 0): void {
    if (this.disposed) return;
    const nowMs = performance.now();
    // Gentle non-freezing root recovery ONLY if initial root.json failed transiently (not auth failure)
    if (this.nextRootRetryAt > 0 && nowMs >= this.nextRootRetryAt && !this.authFailed) {
      this.nextRootRetryAt = 0;
      const rootState = (this.tiles as unknown as { rootLoadingState?: number }).rootLoadingState;
      if (rootState === 5 /* FAILED */) {
        this.tiles.resetFailedTiles();
      }
    }
    const active = enabled && !this.authFailed;
    this.enabled = active;
    this.holder.visible = this.enabled && this.tiles.visibleTiles.size > 0;
    // Disciplined HTTP/2 download concurrency (12 high / 10 med / 8 low; honors live `resilience.setMaxConcurrent(6)`
    // while aircraft `.glb` loads without ever clobbering it) + unblocked parseQueue (12/8/6).
    const targetDownloads = this.getEffectiveDownloadMaxJobs();
    this.syncDownloadQueueMaxJobs(active ? targetDownloads : 0);
    this.tiles.parseQueue.maxJobs = this.normalParseMaxJobs;
    if (!this.enabled) {
      this.cancelInFlightDownloads();
      this.hasCamEcef = false;
    }
    if (active) {
      if (!this.tiles.hasCamera(camera)) this.tiles.setCamera(camera);
      this.maxAnisotropy = Math.min(perf.tier === 'low' ? 4 : perf.tier === 'medium' ? 8 : 12, renderer.capabilities.getMaxAnisotropy());
      this.renderer = renderer;
      const css = renderer.getSize(this.cssSize);
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const lodRatio = Math.min(dpr, perf.tier === 'high' ? 1.15 : 1.0);
      this.tiles.setResolution(camera, Math.max(1, css.x * lodRatio), Math.max(1, css.y * lodRatio));

      const alt = Math.max(0.2, altKm ?? 1);
      // Gentle motion scaling during fast low-altitude passes; never degrade stationary or cruise detail
      const rush = THREE.MathUtils.clamp((speedKmS / alt) * 0.14, 0, 0.75);
      const stats = (this.tiles as unknown as { stats: { queued: number; downloading: number; parsing: number } }).stats;
      const waiting = stats.queued;
      const want = speedKmS < 0.04 ? 1 : THREE.MathUtils.clamp(1 + (waiting - 240) / 380, 1, 1.3);
      const dtS = Math.min(0.25, Math.max(0, (nowMs - (this.backlogT || nowMs)) / 1000));
      this.backlogT = nowMs;
      this.backlog += (want - this.backlog) * (1 - Math.exp(-dtS / (want > this.backlog ? 1.5 : 0.6)));
      const lru = this.tiles.lruCache as unknown as { isFull(): boolean; cachedBytes: number; minBytesSize: number; maxBytesSize: number };
      if (lru.isFull()) this.memPressure = Math.min(1.6, this.memPressure + dtS * 0.35);
      else if (lru.cachedBytes < (lru.minBytesSize + lru.maxBytesSize) / 2) this.memPressure = Math.max(1, this.memPressure - dtS * 0.35);
      // Update only ancestors + surfaceMesh (never walk hundreds of child meshes every frame!)
      this.surface?.updateWorldMatrix(true, false);
      if (this.surface) {
        this.earthInv.value.setFromMatrix4(this.invTmp.copy(this.surface.matrixWorld).invert());
        const sx = this.scaleTmp.setFromMatrixColumn(this.surface.matrixWorld, 0).length();
        this.kmPerUnit.value = (WGS84_A / 1000) / Math.max(sx, 1e-12);
      }
      this.camAltKm.value = Math.max(0, altKm ?? 1);
      if (this.surface) this.earthCentre.value.setFromMatrixPosition(this.surface.matrixWorld).sub(camera.position);
      if (this.surface) this.updateDetailFrame(camera);

      // Update main camera pose in WGS84 ECEF metres for accurate center-screen foveated prioritization
      camera.updateMatrixWorld();
      this.tiles.group.updateWorldMatrix(true, false);
      this.camInvEcef.copy(this.tiles.group.matrixWorld).invert();
      camera.getWorldPosition(this.camWorldPosTmp);
      this.camPosEcef.copy(this.camWorldPosTmp).applyMatrix4(this.camInvEcef);
      const camR = this.camPosEcef.length();
      if (camR > 1e-3) {
        this.camUpEcef.copy(this.camPosEcef).divideScalar(camR);
      } else {
        this.camUpEcef.set(0, 0, 1);
      }
      camera.getWorldDirection(this.camWorldDirTmp);
      this.camFwdEcef.copy(this.camWorldDirTmp).transformDirection(this.camInvEcef).normalize();
      this.hasCamEcef = true;
      this.scoreFrameId++;

      // Steady, smoothly damped errorTarget from Frame 0 (zero 48-error traversal stall or blanketMult cliff!)
      const desiredError = THREE.MathUtils.clamp(
        this.baseError * (1 + rush) * this.backlog * this.memPressure,
        this.baseError,
        this.baseError * 2.2,
      );
      const tauS = desiredError < this.smoothedErrorTarget ? 0.55 : 0.35;
      this.smoothedErrorTarget += (desiredError - this.smoothedErrorTarget) * (1 - Math.exp(-dtS / tauS));
      this.tiles.errorTarget = this.smoothedErrorTarget;

      this.tiles.update();
      // Drain center-screen-prioritized GPU texture uploads within frame budget (decoupled from parseQueue)
      this.pumpTextureUploads(renderer);
      // Keep coarse (> 8192 m) orbital tiles smoothly visible whenever `localCoverageCount === 0` or `altKm >= 80`,
      // and hide giant continent skirts ONLY once real local <= 256 m tiles are on screen (`tilesVisibilityDrops = 0`!).
      const allowCoarse = this.localCoverageCount === 0 || (altKm ?? 100) >= 80;
      for (const tile of this.tiles.visibleTiles) {
        const scene = (tile as unknown as { engineData?: { scene?: THREE.Object3D } }).engineData?.scene;
        if (scene) scene.visible = tile.geometricError <= 8192 || allowCoarse;
      }
      this.holder.visible = this.tiles.visibleTiles.size > 0;
      // The library updates queue priorities during traversal; do not overwrite them here.
    } else if (this.aheadOn || this.surroundOn || this.probeOn) {
      this.setLookahead(null);
      this.setSurround(null);
      this.setGroundProbe(null);
    }
    this.updateAttribution();
  }

  /** Detail eased back while downloads are behind (1 = none; see update). */
  private backlog = 1;
  private backlogT = 0;
  /** Less detail asked for while the tile cache is full (see the update). */
  private memPressure = 1;
  private readonly camPosEcef = new THREE.Vector3();
  private readonly camUpEcef = new THREE.Vector3(0, 0, 1);
  private readonly camFwdEcef = new THREE.Vector3(0, 0, -1);
  private readonly camInvEcef = new THREE.Matrix4();
  private readonly camWorldPosTmp = new THREE.Vector3();
  private readonly camWorldDirTmp = new THREE.Vector3();
  private readonly prioritySphereTmp = new THREE.Sphere();
  private hasCamEcef = false;
  private readonly lookArcQuat = new THREE.Quaternion();
  private readonly lookPredDir = new THREE.Vector3();

  /**
   * Per-frame O(1) cached lookup of `computeFoveatedScore(t)` so `O(N log N)` queue sorts never
   * recompute tile bounding spheres or vector math repeatedly within the same frame.
   */
  private getCachedFoveatedScore(t: PriorityTile): number {
    if (this.hasCamEcef && t._solarisScoreFrame === this.scoreFrameId && t._solarisScore !== undefined) {
      return t._solarisScore;
    }
    return this.computeFoveatedScore(t);
  }

  /**
   * Computes center-screen foveated distance score in WGS84 ECEF metres using the tile's
   * transformed `TileBoundingVolume` (cached statically once per tile lifetime; zero repeated
   * `getSphere()` / matrix transforms). Lower score = higher priority.
   */
  public computeFoveatedScore(t: PriorityTile): number {
    const fallbackDist = Math.max(10, t.traversal?.distanceFromCamera ?? 1e8);
    if (!this.hasCamEcef) return fallbackDist;

    const frame = this.scoreFrameId;
    if (t._solarisScoreFrame === frame && t._solarisScore !== undefined) {
      return t._solarisScore;
    }

    let cx = t._solarisCx;
    let cy = t._solarisCy;
    let cz = t._solarisCz;
    let radiusM = t._solarisR;

    if (radiusM === undefined || cx === undefined || cy === undefined || cz === undefined) {
      const engBv = t.engineData?.boundingVolume;
      if (engBv && typeof engBv.getSphere === 'function') {
        engBv.getSphere(this.prioritySphereTmp);
        cx = this.prioritySphereTmp.center.x;
        cy = this.prioritySphereTmp.center.y;
        cz = this.prioritySphereTmp.center.z;
        radiusM = Math.max(0, this.prioritySphereTmp.radius);
      } else {
        const bv = t.boundingVolume;
        if (bv?.sphere && bv.sphere.length >= 3) {
          cx = bv.sphere[0];
          cy = bv.sphere[1];
          cz = bv.sphere[2];
          radiusM = bv.sphere.length >= 4 ? Math.max(0, bv.sphere[3]) : 0;
        } else if (bv?.box && bv.box.length >= 3) {
          cx = bv.box[0];
          cy = bv.box[1];
          cz = bv.box[2];
          if (bv.box.length >= 12) {
            const lx = Math.hypot(bv.box[3], bv.box[4], bv.box[5]);
            const ly = Math.hypot(bv.box[6], bv.box[7], bv.box[8]);
            const lz = Math.hypot(bv.box[9], bv.box[10], bv.box[11]);
            radiusM = Math.hypot(lx, ly, lz);
          } else {
            radiusM = 0;
          }
        } else {
          return fallbackDist;
        }
      }
      t._solarisCx = cx;
      t._solarisCy = cy;
      t._solarisCz = cz;
      t._solarisR = radiusM;
    }

    const dx = cx - this.camPosEcef.x;
    const dy = cy - this.camPosEcef.y;
    const dz = cz - this.camPosEcef.z;
    const centerDistM = Math.hypot(dx, dy, dz);
    const surfaceDistM = Math.max(10, centerDistM - radiusM);

    // Camera inside or touching tile bounding sphere: enclosing ancestor/ground gets top priority
    if (centerDistM <= radiusM + 1e-3) {
      t._solarisScore = surfaceDistM;
      t._solarisAng = 0;
      t._solarisScoreFrame = frame;
      return surfaceDistM;
    }

    const cosAlpha = Math.max(-1, Math.min(1, (dx * this.camFwdEcef.x + dy * this.camFwdEcef.y + dz * this.camFwdEcef.z) / centerDistM));
    const sinBeta = Math.min(1, radiusM / centerDistM);
    const cosBeta = Math.sqrt(Math.max(0, 1 - sinBeta * sinBeta));
    let angFwd: number;
    if (cosAlpha >= cosBeta) {
      angFwd = 0;
    } else {
      const sinAlpha = Math.sqrt(Math.max(0, 1 - cosAlpha * cosAlpha));
      const cosDiff = Math.max(-1, Math.min(1, cosAlpha * cosBeta + sinAlpha * sinBeta));
      angFwd = Math.acos(cosDiff);
    }

    // Keep tiles directly beneath the aircraft high-priority at low altitude while center-ray
    // landmarks stay #1, and steepen angular penalty aggressively outside 0.35 rad so peripheral
    // horizon tiles can NEVER starve dead-ahead buildings.
    let effectiveAng = angFwd;
    if (surfaceDistM < 2500) {
      const cosDown = Math.max(-1, Math.min(1, -(dx * this.camUpEcef.x + dy * this.camUpEcef.y + dz * this.camUpEcef.z) / centerDistM));
      if (cosDown > 0.35) {
        let angDown: number;
        if (cosDown >= cosBeta) {
          angDown = 0;
        } else {
          const sinDown = Math.sqrt(Math.max(0, 1 - cosDown * cosDown));
          const cosDownDiff = Math.max(-1, Math.min(1, cosDown * cosBeta + sinDown * sinBeta));
          angDown = Math.acos(cosDownDiff);
        }
        effectiveAng = Math.min(angFwd, angDown * 1.35 + 0.15);
      }
    }

    const excess = Math.max(0, effectiveAng - 0.35);
    const angPenalty = 1 + 8 * effectiveAng * effectiveAng + 12 * excess * excess;
    const score = surfaceDistM * angPenalty;
    t._solarisScore = score;
    t._solarisAng = angFwd;
    t._solarisScoreFrame = frame;
    return score;
  }

  /** The library's own download order (kept for comparison in development). */
  public libraryOrder: ((a: unknown, b: unknown) => number) | null = null;

  /**
   * The close-up ground's frame: a point on the ground snapped to a 0.02 degree grid near the eye
   * (so the generated grass and stones stay put as the eye moves, and jump only when the eye has
   * gone ~2 km, by which time they are far too small to see), its east and north, and where it is
   * as the draw will see it (the eye at the origin), worked out in double precision here.
   */
  private updateDetailFrame(camera: THREE.Camera): void {
    const surf = this.surface!;
    const local = surf.worldToLocal(this.detailTmp.copy(camera.position));
    const ll = bodyLocalToLatLon('Earth', local.x, local.y, local.z);
    const lat0 = Math.round(ll.lat / 0.02) * 0.02;
    const lon0 = Math.round(ll.lon / 0.02) * 0.02;
    const [x, y, z] = bodyLatLonToLocal('Earth', lat0, lon0);
    const p0 = this.detailP0Tmp.set(x, y, z).applyMatrix4(surf.matrixWorld);
    const la = (lat0 * Math.PI) / 180;
    const lo = (lon0 * Math.PI) / 180;
    const E = this.detailE.value.set(-Math.sin(lo), 0, -Math.cos(lo)).transformDirection(surf.matrixWorld);
    const N = this.detailN.value.set(-Math.sin(la) * Math.cos(lo), Math.cos(la), Math.sin(la) * Math.sin(lo)).transformDirection(surf.matrixWorld);
    // Then moved to within 32 m of the eye, in whole 32 m steps along those axes: the shader's
    // numbers stay small (32-bit floats at a km from the eye were good to only ~8 cm, too coarse
    // for grass), and its patterns, which repeat every 32 m, carry on unbroken
    const mPerUnit = this.kmPerUnit.value * 1000;
    const rel = this.detailTmp.subVectors(camera.position, p0);
    const sE = Math.floor((rel.dot(E) * mPerUnit) / 32) * 32;
    const sN = Math.floor((rel.dot(N) * mPerUnit) / 32) * 32;
    this.detailP0.value.copy(p0).addScaledVector(E, sE / mPerUnit).addScaledVector(N, sN / mPerUnit).sub(camera.position);
  }

  private cssSize = new THREE.Vector2();
  private aheadCamera: THREE.PerspectiveCamera | null = null;
  private aheadOn = false;

  /**
   * Fetch the ground before you get there: a second, invisible view placed `leadS` seconds ahead
   * along the flight path, looking the way the jet is going and a little down. The tiles it wants
   * are downloaded and kept; when the jet arrives they are already loaded (and only drawn by the
   * real camera, which culls them itself). It asks for one step less detail than the real view,
   * so it never competes with what is on screen. Pass null to stop.
   */
  private prefetchPaused = false;

  /** Pause off-screen helper cameras during preflight hold so all slots stream the launch view. */
  public setPrefetchPaused(paused: boolean): void {
    this.prefetchPaused = paused;
    if (paused) {
      if (this.aheadOn && this.aheadCamera) this.tiles.deleteCamera(this.aheadCamera);
      this.aheadOn = false;
      if (this.surroundOn && this.surroundCamera) this.tiles.deleteCamera(this.surroundCamera);
      this.surroundOn = false;
    }
  }

  /**
   * Turbo GPU-upload budget (14-16 ms/frame) while hidden behind FlyPreloader so the entire launch
   * landmark uploads onto the GPU rapidly before ENGAGE unlocks; drops to 4 ms/frame live.
   */
  public setPreloading(active: boolean): void {
    if (this.preloading === active) return;
    if (this.preloading && !active) {
      // Give the live flight camera a 2.5s grace window after ENGAGE before off-screen helper cameras start prefetching
      this.prefetchGraceUntil = performance.now() + 2500;
    }
    this.preloading = active;
    this.uploadBudgetMs = active ? this.preloadUploadBudgetMs : this.normalUploadBudgetMs;
    if (this.enabled && !this.authFailed) {
      this.syncDownloadQueueMaxJobs(this.getEffectiveDownloadMaxJobs());
    }
    this.tiles.parseQueue.maxJobs = this.normalParseMaxJobs;
  }

  public setLookahead(
    point: THREE.Vector3 | null,
    velocity?: THREE.Vector3,
    earthCentre?: THREE.Vector3,
    leadS = 4,
    turnRateRadS = 0,
  ): void {
    const nowMs = performance.now();
    const inGrace = nowMs < this.prefetchGraceUntil || nowMs < this.teleportBurstUntil;
    if (!point || !velocity || !earthCentre || !this.enabled || this.prefetchPaused || inGrace || this.tiles.visibleTiles.size === 0 || velocity.lengthSq() < 1e-20) {
      if (this.aheadOn && this.aheadCamera) this.tiles.deleteCamera(this.aheadCamera);
      this.aheadOn = false;
      return;
    }
    const cam = (this.aheadCamera ??= new THREE.PerspectiveCamera(72, 1.6, 1e-6, 50));
    const up = this.probeUp.subVectors(point, earthCentre).normalize();
    const speed = velocity.length();
    // Predict curved flight path using current pilot turn-rate (bank + yaw input anticipation!)
    // so banking left/right pre-streams the exact buildings & mountains in the turn direction.
    const halfTurn = THREE.MathUtils.clamp(turnRateRadS * leadS * 0.5, -1.1, 1.1);
    const fullTurn = THREE.MathUtils.clamp(turnRateRadS * leadS, -1.45, 1.45);
    this.lookArcQuat.setFromAxisAngle(up, halfTurn);
    this.lookPredDir.copy(velocity).divideScalar(speed).applyQuaternion(this.lookArcQuat);
    cam.position.copy(point).addScaledVector(this.lookPredDir, speed * leadS);
    this.lookArcQuat.setFromAxisAngle(up, fullTurn);
    const fwd = this.lookPredDir.copy(velocity).divideScalar(speed).applyQuaternion(this.lookArcQuat);
    // Look along the predicted curved path, tipped 20 degrees down so upcoming city blocks arrive sharp
    const look = fwd.addScaledVector(up, -0.36).normalize();
    cam.up.copy(up);
    cam.lookAt(cam.position.clone().add(look));
    cam.updateMatrixWorld();
    cam.updateProjectionMatrix();
    if (!this.aheadOn) {
      this.tiles.setCamera(cam);
      this.tiles.setResolution(cam, 320, 200);
      this.aheadOn = true;
    }
  }

  private surroundCamera: THREE.PerspectiveCamera | null = null;
  private surroundOn = false;

  /**
   * Keep a coarse level of tiles loaded all the way round the jet. The renderer only loads what
   * some camera sees; turn hard, look back or roll inverted and the ground there had never been
   * fetched at any level, so for a second or more there was nothing (and the fallback globe showed
   * through as flat blue-green slabs). This view hangs at the jet looking straight down with a
   * wide field at a low resolution (200x140), so it asks only for coarse tiles; whatever the real
   * camera turns to already has ground, which then sharpens. Pass null to stop.
   */
  public setSurround(point: THREE.Vector3 | null, earthCentre?: THREE.Vector3): void {
    const nowMs = performance.now();
    const inGrace = nowMs < this.prefetchGraceUntil || nowMs < this.teleportBurstUntil;
    if (!point || !earthCentre || !this.enabled || this.prefetchPaused || inGrace || this.tiles.visibleTiles.size < 12) {
      if (this.surroundOn && this.surroundCamera) this.tiles.deleteCamera(this.surroundCamera);
      this.surroundOn = false;
      return;
    }
    // Lightweight wide-angle mid-LOD blanket camera centered slightly above the jet looking down:
    // keeps surrounding 360-degree city blocks warm in LRU cache so sudden banks & 180-deg turns
    // NEVER expose empty voids, while staying low-res (200x140) so foreground 4K never starves.
    const cam = (this.surroundCamera ??= new THREE.PerspectiveCamera(125, 1.5, 1e-6, 30));
    const up = this.probeUp.subVectors(point, earthCentre).normalize();
    const unitsPerKm = point.distanceTo(earthCentre) / (WGS84_A / 1000);
    cam.up.set(up.y, up.z, up.x);
    cam.position.copy(point).addScaledVector(up, 0.85 * unitsPerKm);
    cam.lookAt(earthCentre);
    cam.updateMatrixWorld();
    cam.updateProjectionMatrix();
    if (!this.surroundOn) {
      this.tiles.setCamera(cam);
      this.tiles.setResolution(cam, 200, 140);
      this.surroundOn = true;
    }
  }

  private probeCamera: THREE.PerspectiveCamera | null = null;
  private probeOn = false;
  private probeUp = new THREE.Vector3();

  /**
   * Keep the ground under a point loaded (the jet, for its collisions). The renderer only holds
   * tiles that some camera sees, and the ground straight under the jet is below the bottom of the
   * screen: this is a second, small view looking straight down from 150 m above the point.
   * Pass null to stop.
   */
  public setGroundProbe(point: THREE.Vector3 | null, earthCentre?: THREE.Vector3): void {
    if (!point || !earthCentre || !this.enabled) {
      if (this.probeOn && this.probeCamera) this.tiles.deleteCamera(this.probeCamera);
      this.probeOn = false;
      return;
    }
    const cam = (this.probeCamera ??= new THREE.PerspectiveCamera(100, 1, 1e-6, 10));
    const up = this.probeUp.subVectors(point, earthCentre).normalize();
    const unitsPerKm = point.distanceTo(earthCentre) / (WGS84_A / 1000);
    // Any axis not along the view will do for "up"
    cam.up.set(up.y, up.z, up.x);
    cam.position.copy(point).addScaledVector(up, 0.15 * unitsPerKm);
    cam.lookAt(earthCentre);
    cam.updateMatrixWorld();
    if (!this.probeOn) {
      this.tiles.setCamera(cam);
      this.tiles.setResolution(cam, 256, 256);
      this.probeOn = true;
    }
  }

  /** The tiles as one raycast target (with world matrices synced to the current frame's Earth transform). */
  public raycastTarget(): THREE.Object3D | null {
    if (!this.showing) return null;
    this.surface?.updateWorldMatrix(true, true);
    return this.tiles.group;
  }

  /**
   * Solaris's own day and night maps of Earth: the day map tells water from land (for waves and
   * glitter), the night map places city lights over the photographs after dark.
   */
  public setGlobeMaps(day: THREE.Texture | null, night: THREE.Texture | null): void {
    this.dayMap.value = day;
    this.nightMap.value = night;
    this.hasMaps.value = day && night ? 1 : 0;
  }

  /** The real visibility where the jet is, km: thicker haze when it is poor (fog, overcast). */
  private readonly cloudU = {
    uCloudOn: { value: 0 },
    uCloudCover: { value: 0 },
    uCloudStratus: { value: 0 },
    uCloudBase: { value: 1.5 },
    uCloudTop: { value: 3 },
    uCloudWind: { value: new THREE.Vector2() },
    uCloudRot: { value: new THREE.Matrix3() },
  };

  /** The trees' shadows (GroundCover): the forest's depth seen from the Sun, and world -> its texture. */
  private readonly treeShadowU = {
    uTreeShadowOn: { value: 0 },
    uTreeShadow: { value: null as THREE.Texture | null },
    uTreeShadowM: { value: new THREE.Matrix4() },
  };

  /** Shadows of the planted trees on the ground (null: none). */
  public setTreeShadow(depth: THREE.Texture | null, worldToShadow: THREE.Matrix4 | null): void {
    const u = this.treeShadowU;
    u.uTreeShadowOn.value = depth && worldToShadow ? 1 : 0;
    if (!depth || !worldToShadow) return;
    u.uTreeShadow.value = depth;
    u.uTreeShadowM.value.copy(worldToShadow);
  }

  /** Shadows of the volumetric clouds on the ground (null: none). */
  public setCloudShadows(c: { enabled: boolean; layer: { cover: number; stratus: number; baseKm: number; topKm: number; windKm: THREE.Vector2 }; earthRot: THREE.Matrix3 } | null): void {
    const u = this.cloudU;
    u.uCloudOn.value = c && c.enabled ? 1 : 0;
    if (!c || !c.enabled) return;
    u.uCloudCover.value = c.layer.cover;
    u.uCloudStratus.value = c.layer.stratus;
    u.uCloudBase.value = c.layer.baseKm;
    u.uCloudTop.value = c.layer.topKm;
    u.uCloudWind.value.copy(c.layer.windKm);
    u.uCloudRot.value.copy(c.earthRot);
  }

  public setVisibility(km: number): void {
    this.hazeScale.value = THREE.MathUtils.clamp(30 / Math.max(km, 0.5), 1, 4.5);
  }

  /** The date and the hour, for seasons and the moving water. */
  public setTime(utcMs: number, seconds: number): void {
    const d = new Date(utcMs);
    const start = Date.UTC(d.getUTCFullYear(), 0, 1);
    this.dayOfYear.value = (utcMs - start) / 86400000;
    this.timeS.value = seconds;
  }

  /** Blend factor [0..1] toward even daylight when inspecting night-side cities in Explorer mode. */
  public setDaylight(factor: number): void {
    this.daylight.value = THREE.MathUtils.clamp(factor, 0, 1);
  }

  /**
   * Run `fn` with the tiles in plain light (even daylight, no haze, no cloud shade): for reading
   * the photographs' own colours (GroundCover), then put back.
   */
  public withNeutralLight(fn: () => void): void {
    const d = this.daylight.value;
    const h = this.hazeScale.value;
    const c = this.cloudU.uCloudOn.value;
    this.daylight.value = 1;
    this.hazeScale.value = 0;
    this.cloudU.uCloudOn.value = 0;
    try {
      fn();
    } finally {
      this.daylight.value = d;
      this.hazeScale.value = h;
      this.cloudU.uCloudOn.value = c;
    }
  }

  private prepareModel(scene: THREE.Object3D, tile?: PriorityTile): void {
    scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.name = PHOTOREAL_TILE_NAME;
      mesh.userData.solarisKeepCoverage = true;
      // Drawn after the atmosphere shell when close (it has no depth test, and would lay the haze
      // of the whole path to the horizon over nearby ground); see PlanetaryExplorer
      mesh.renderOrder = 1.2;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      let hasUnreadyMap = false;
      for (const mat of mats) {
        // Apply trilinear + anisotropic filtering when mipmaps are enabled (TileCompressionPlugin
        // keeps `disableMipmaps: false` to avoid mid-distance skyscraper window aliasing & sparkle).
        const map = (mat as THREE.MeshBasicMaterial).map;
        if (map) {
          const rawImg = map.image as { complete?: boolean; addEventListener?: (t: string, cb: () => void, o?: AddEventListenerOptions) => void } | null | undefined;
          if (!PhotorealEarth.isTextureImageReady(map)) {
            hasUnreadyMap = true;
            // If an HTMLImageElement is still loading asynchronously, restore visibility & enqueue once ready
            if (tile && rawImg && rawImg.complete === false && typeof rawImg.addEventListener === 'function') {
              rawImg.addEventListener(
                'load',
                () => {
                  if (!this.disposed) this.enqueueTileTextures(tile, scene, true);
                },
                { once: true },
              );
            }
          }
          map.magFilter = THREE.LinearFilter;
          if (map.generateMipmaps) {
            map.anisotropy = this.maxAnisotropy;
            map.minFilter = THREE.LinearMipmapLinearFilter;
          } else {
            map.minFilter = THREE.LinearFilter;
          }
        }
        this.lightMaterial(mat);
      }
      // Keep meshes safely clean without untextured black flashes if a map image failed/isn't ready
      if (hasUnreadyMap) {
        mesh.visible = false;
        mesh.userData.solarisAwaitingTex = true;
      } else if (mesh.userData.solarisAwaitingTex) {
        mesh.visible = true;
        mesh.userData.solarisAwaitingTex = false;
      }
    });
    if (tile) {
      this.enqueueTileTextures(tile, scene, true);
    }
  }

  /** The real Sun over the baked photographs: day side crisp true-colour, night side softly lit (or evenly lit when uDaylight > 0). */
  private lightMaterial(mat: THREE.Material): void {
    // 3D tiles are solid opaque photogrammetry meshes; must be opaque with depth write
    mat.transparent = false;
    mat.depthWrite = true;
    mat.customProgramCacheKey = () => 'solaris-photoreal-earth-v4';
    const centre = this.earthCentre;
    const tint = this.sunTint;
    const daylight = this.daylight;
    // Chain onto any hook already there (the fade plugin wraps the material with its own)
    const previous = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, renderer) => {
      previous?.call(mat, shader, renderer);
      Object.assign(shader.uniforms, {
        uEarthC: centre, uSunW: SUN_WORLD, uSunTint: tint, uDaylight: daylight, uEarthInv: this.earthInv,
        uKmPerUnit: this.kmPerUnit, uCamAltKm: this.camAltKm, uTime: this.timeS, uDoy: this.dayOfYear,
        uDayMap: this.dayMap, uNightMap: this.nightMap, uHasMaps: this.hasMaps, uHaze: this.hazeScale,
        uNightAir: NIGHT_AIR, uMoonLight: MOON_LIGHT, uMoonDir: MOON_DIR, uValleyFog: VALLEY_FOG,
        uGroundSnow: GROUND_SNOW, uGroundWetness: GROUND_WETNESS, uAurora: SKY_AURORA,
        uDetailP0: this.detailP0, uDetailE: this.detailE, uDetailN: this.detailN,
        uVolCloudShadowOn: CLOUD_SHADOW_ON,
        tVolCloudNoise: CLOUD_SHADOW_NOISE,
        uVolCloudEast: CLOUD_SHADOW_EAST,
        uVolCloudNorth: CLOUD_SHADOW_NORTH,
        uVolCloudDrift: CLOUD_SHADOW_DRIFT,
        uVolCloudParams: CLOUD_SHADOW_PARAMS,
        uVolCloudAlt: CLOUD_SHADOW_ALT,
        uVolCloudRot: CLOUD_SHADOW_ROT,
        ...this.cloudU,
        ...this.treeShadowU,
      });
      // Google's tiles carry positions and photo coordinates only, no normals: their light and
      // shadows are already in the photographs. What is laid over them here comes from where the
      // ground is (its latitude, height and place on the globe), the date and the hour.
      shader.vertexShader = shader.vertexShader
        .replace(/void\s+main\s*\(\s*\)\s*\{/, 'varying vec3 vPhotoWorld;\nvoid main() {')
        .replace('#include <project_vertex>', '#include <project_vertex>\n  vPhotoWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace(/void\s+main\s*\(\s*\)\s*\{/, PHOTO_FRAGMENT_HEAD + '\nvoid main() {')
        .replace('#include <opaque_fragment>', PHOTO_FRAGMENT_BODY + '\n#include <opaque_fragment>');
    };
    mat.needsUpdate = true;
  }

  private updateAttribution(): void {
    const el = this.attributionEl;
    if (!el) return;
    const now = performance.now();
    if (now - this.lastAttribution < 1000) return;
    this.lastAttribution = now;
    if (!this.showing) {
      el.style.display = 'none';
      return;
    }
    const parts = this.tiles.getAttributions().filter((a) => a.type === 'string').map((a) => String(a.value)).filter(Boolean);
    el.textContent = `Google${parts.length ? ` · ${parts.join(' · ')}` : ''} · Places © OpenStreetMap · Weather Open-Meteo`;
    el.style.display = 'block';
  }

  private renderer: THREE.WebGLRenderer | null = null;
  private uploadBudgetMs = 4;
  private readonly pendingTexUploads: PendingTextureUpload[] = [];
  private readonly pendingTexSet = new Set<THREE.Texture>();
  private readonly pendingByTile = new Map<object, PendingTextureUpload[]>();
  /** Legacy rAF upload queue retained solely for direct unit tests; never registered on TilesRenderer. */
  private uploadQueue: Array<() => void> = [];
  private uploadPump = 0;

  private static isTextureUploaded(renderer: THREE.WebGLRenderer, tex: THREE.Texture): boolean {
    const props = (renderer as unknown as { properties?: { get?: (o: object) => { __version?: number } | undefined } }).properties;
    if (!props || typeof props.get !== 'function') return false;
    return props.get(tex)?.__version !== undefined;
  }

  private static isTextureImageReady(tex: THREE.Texture | null | undefined): tex is THREE.Texture {
    if (!tex || (tex as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture) return false;
    if ((tex as THREE.CompressedTexture).isCompressedTexture) {
      return Array.isArray(tex.mipmaps) && tex.mipmaps.length > 0;
    }
    const img = tex.image as
      | { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number; complete?: boolean; data?: unknown }
      | null
      | undefined;
    if (!img || typeof img !== 'object') return false;
    if ('complete' in img && img.complete === false) return false;
    if ('naturalWidth' in img && typeof img.naturalWidth === 'number') {
      return img.naturalWidth > 0 && (img.naturalHeight ?? 0) > 0;
    }
    if ('data' in img) {
      return ArrayBuffer.isView(img.data) && img.data.byteLength > 0 && (img.width ?? 0) > 0 && (img.height ?? 0) > 0;
    }
    if (typeof img.width === 'number' && typeof img.height === 'number') {
      return img.width > 0 && img.height > 0;
    }
    return false;
  }

  private enqueueTileTextures(tile: PriorityTile, scene: THREE.Object3D, skipAlreadyUploaded = false): void {
    if (this.disposed) return;
    const maps = new Set<THREE.Texture>();
    scene.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      const rawMat = mesh.material as THREE.Material | THREE.Material[] | undefined;
      const mats = !rawMat ? [] : Array.isArray(rawMat) ? rawMat : [rawMat];
      let allReady = true;
      for (const mat of mats) {
        const map = (mat as THREE.MeshBasicMaterial).map;
        if (!map) continue;
        if (!PhotorealEarth.isTextureImageReady(map)) {
          allReady = false;
          continue;
        }
        if (skipAlreadyUploaded && this.renderer && PhotorealEarth.isTextureUploaded(this.renderer, map)) continue;
        maps.add(map);
      }
      if (allReady && mesh.userData.solarisAwaitingTex) {
        mesh.visible = true;
        mesh.userData.solarisAwaitingTex = false;
      }
    });
    if (maps.size === 0) return;

    let tileEntries = this.pendingByTile.get(tile);
    if (!tileEntries) {
      tileEntries = [];
      this.pendingByTile.set(tile, tileEntries);
    }
    for (const texture of maps) {
      if (this.pendingTexSet.has(texture)) continue;
      const entry: PendingTextureUpload = { tile, texture, cancelled: false };
      this.pendingTexSet.add(texture);
      this.pendingTexUploads.push(entry);
      tileEntries.push(entry);
    }
  }

  private cancelPendingUploadsForTile(tile: object): void {
    const entries = this.pendingByTile.get(tile);
    if (!entries) return;
    for (const entry of entries) {
      entry.cancelled = true;
      this.pendingTexSet.delete(entry.texture);
    }
    this.pendingByTile.delete(tile);
  }

  /**
   * Center-screen-prioritized GPU texture upload pump driven inside `update()`.
   * Uploads pending decoded tile textures within the frame budget (14-16 ms preloading, 4 ms live,
   * guaranteed minimum 1 texture/frame) without ever blocking `parseQueue`.
   */
  public pumpTextureUploads(renderer: THREE.WebGLRenderer): number {
    if (this.disposed || this.pendingTexUploads.length === 0) return 0;
    if (renderer.getContext?.()?.isContextLost?.()) return 0;

    // Compact cancelled entries before sorting
    let writeIdx = 0;
    for (let i = 0; i < this.pendingTexUploads.length; i++) {
      const entry = this.pendingTexUploads[i];
      if (!entry.cancelled) {
        this.pendingTexUploads[writeIdx++] = entry;
      }
    }
    this.pendingTexUploads.length = writeIdx;
    if (writeIdx === 0) return 0;

    // Highest priority at the end of array for O(1) pop():
    // visible -> in-frustum -> lowest ECEF center-screen foveatedScore
    const visibleTiles = this.tiles.visibleTiles as unknown as Set<PriorityTile>;
    this.pendingTexUploads.sort((a, b) => {
      const av = visibleTiles.has(a.tile) || !!a.tile.traversal?.visible;
      const bv = visibleTiles.has(b.tile) || !!b.tile.traversal?.visible;
      if (av !== bv) return av ? 1 : -1;
      const af = !!a.tile.traversal?.inFrustum;
      const bf = !!b.tile.traversal?.inFrustum;
      if (af !== bf) return af ? 1 : -1;
      const sa = this.getCachedFoveatedScore(a.tile);
      const sb = this.getCachedFoveatedScore(b.tile);
      if (Math.abs(sa - sb) > 1e-2) return sa < sb ? 1 : -1;
      return 0;
    });

    const startMs = performance.now();
    const budgetMs = this.uploadBudgetMs;
    let uploaded = 0;

    while (this.pendingTexUploads.length > 0) {
      // Guaranteed minimum 1 texture upload per frame even on slow GPUs
      if (uploaded > 0 && performance.now() - startMs >= budgetMs) break;
      const entry = this.pendingTexUploads.pop()!;
      this.pendingTexSet.delete(entry.texture);
      if (entry.cancelled) continue;

      const list = this.pendingByTile.get(entry.tile);
      if (list) {
        const idx = list.indexOf(entry);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) this.pendingByTile.delete(entry.tile);
      }

      if (PhotorealEarth.isTextureUploaded(renderer, entry.texture)) continue;
      if (!PhotorealEarth.isTextureImageReady(entry.texture)) continue;

      try {
        renderer.initTexture(entry.texture);
        uploaded++;
      } catch {
        // Never allow one bad texture upload to strand subsequent tiles.
      }
    }
    return uploaded;
  }

  /**
   * @internal Legacy per-scene texture upload helper retained for backwards-compatible unit tests.
   * Live 3D Tiles streaming NEVER registers this on `processTileModel`/`parseQueue` — all runtime
   * uploads drain through the decoupled center-screen-prioritized `pumpTextureUploads` in `update()`.
   */
  public uploadInTurn(scene: THREE.Object3D): Promise<void> {
    const maps = new Set<THREE.Texture>();
    scene.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      for (const mat of !m ? [] : Array.isArray(m) ? m : [m]) {
        const map = (mat as THREE.MeshBasicMaterial).map;
        if (PhotorealEarth.isTextureImageReady(map)) {
          map.magFilter = THREE.LinearFilter;
          if (map.generateMipmaps) {
            map.anisotropy = this.maxAnisotropy;
            map.minFilter = THREE.LinearMipmapLinearFilter;
          } else {
            map.minFilter = THREE.LinearFilter;
          }
          maps.add(map);
        }
      }
    });
    if (maps.size === 0 || !this.renderer || this.disposed || this.renderer.getContext()?.isContextLost?.() || typeof requestAnimationFrame === 'undefined') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let remaining = maps.size;
      for (const texture of maps) this.uploadQueue.push(() => {
        try {
          if (!this.disposed && !this.renderer?.getContext()?.isContextLost?.() && PhotorealEarth.isTextureImageReady(texture)) {
            this.renderer?.initTexture(texture);
          }
          if (--remaining === 0) resolve();
        } catch (error) {
          reject(error);
        }
      });
      if (this.uploadPump === 0) this.uploadPump = requestAnimationFrame(this.pumpUploads);
    });
  }

  private pumpUploads = (): void => {
    const start = performance.now();
    do this.uploadQueue.shift()?.();
    while (this.uploadQueue.length > 0 && performance.now() - start < this.uploadBudgetMs);
    this.uploadPump = this.uploadQueue.length > 0 && !this.disposed ? requestAnimationFrame(this.pumpUploads) : 0;
  };

  /** Abort queued/downloading/parsing Earth tile requests on Earth exit or global teleport so sockets free immediately. */
  private cancelInFlightDownloads(): void {
    const tilesRenderer = this.tiles as unknown as {
      loadingTiles?: Set<unknown>;
      lruCache: { remove: (t: unknown) => boolean };
      downloadQueue?: { remove: (t: unknown) => void };
      parseQueue?: { remove: (t: unknown) => void };
      processNodeQueue?: { removeByFilter?: (fn: (t: unknown) => boolean) => void };
    };
    tilesRenderer.processNodeQueue?.removeByFilter?.(() => true);
    if (!tilesRenderer.loadingTiles || tilesRenderer.loadingTiles.size === 0) return;
    for (const t of [...tilesRenderer.loadingTiles]) {
      const tileObj = t as { internal?: { loadingState?: number } };
      const state = tileObj.internal?.loadingState;
      if (state !== 4 /* LOADED */) {
        const removed = tilesRenderer.lruCache.remove(t);
        if (!removed) {
          tilesRenderer.downloadQueue?.remove(t);
          tilesRenderer.parseQueue?.remove(t);
          tilesRenderer.loadingTiles.delete(t);
          if (tileObj.internal) tileObj.internal.loadingState = 0; /* UNLOADED */
        }
      }
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.setLookahead(null);
    this.setSurround(null);
    this.setGroundProbe(null);
    for (const entry of this.pendingTexUploads) entry.cancelled = true;
    this.pendingTexUploads.length = 0;
    this.pendingTexSet.clear();
    this.pendingByTile.clear();
    if (this.uploadPump) cancelAnimationFrame(this.uploadPump);
    this.uploadPump = 0;
    for (const job of this.uploadQueue.splice(0)) job();
    this.resilience.dispose();
    this.holder.removeFromParent();
    this.tiles.dispose();
    this.dracoLoader.dispose();
    this.attributionEl?.remove();
    if (PhotorealEarth.current === this) PhotorealEarth.current = null;
  }
}
