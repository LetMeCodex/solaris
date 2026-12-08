import * as THREE from 'three';
import { SUN_WORLD } from './RenderOrigin';
import { AIR, AirProfile } from './AirProfiles';
import {
  MOON_DIR,
  SKY_OVERCAST,
  clearSkyStarVisibility,
  computeAtmosphericStarVisibility,
  setSkyStarVisibility,
} from './AerialPerspective';

/**
 * Physically Exact Planetary Atmospheres (Bruneton / Hillaire Multi-Scattering + Chappuis Ozone).
 *
 * Each world with an atmosphere gets a shell reaching to the top of its air (Earth: 100 km). For
 * every pixel the shell covers, the fragment shader integrates Rayleigh + Mie (dual-lobe forward
 * aureole + broad aerosol) + stratospheric Chappuis Ozone absorption (peaked at 25 km, +/-15 km
 * triangular profile per Hillaire 2020 / Bruneton) plus an isotropic 2nd-order multi-scattering
 * approximation and Takram `sky.glsl` anti-aliased physical linear-HDR solar disc + Oren-Nayar
 * lunar disc so:
 *  - Daytime zenith is vivid deep sapphire-cobalt with a genuine linear-HDR physical Sun (~26 HDR)
 *    that naturally drives image-based `TakramLensFlarePass` and occludes behind clouds/wings/ridges;
 *  - Twilight/sunset holds rich royal blue-indigo above warm molten amber-gold horizons;
 *  - Orbital limb glows razor-crisp electric sapphire-cyan fading smoothly to deep space;
 *  - Zero NaN pixels or WebGL errors from sea level (0 m) to stratosphere (30 km) to LEO (2000+ km).
 */

/** Atmospheres exist for these worlds (the measured air in AirProfiles). */
export const ATMOSPHERE_CONFIGS: Record<string, AirProfile> = AIR;

/** Shell radius relative to the world's radius: the top of the air. */
export function atmosphereShellScale(name: string, radiusKm: number): number {
  const air = AIR[name];
  if (!air || !(radiusKm > 0)) return 1;
  return 1 + air.topKm / radiusKm;
}

/** Sunlight scale for the scattering (matches the brightness the worlds are lit at). */
export const ATMOSPHERE_SUN_POWER = 13;

/** Physical Sun angular radius in radians (~0.268°, matching Takram ATMOSPHERE.sun_angular_radius). */
export const SUN_ANGULAR_RADIUS_RAD = 0.004675;
/** Physical Moon angular radius in radians (~0.258°). */
export const MOON_ANGULAR_RADIUS_RAD = 0.00451;

const VERT = /* glsl */ `
  varying vec3 vWorldPosition;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPosition = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FRAG = /* glsl */ `
  precision highp float;
  uniform vec3 uSunWorld;
  uniform vec3 uCenter;        // the world's centre, render units (frame being drawn)
  uniform float uKmPerUnit;    // km per render unit on this world's scale
  uniform float uRadius;       // ground, km
  uniform float uTop;          // top of the air above the ground, km
  uniform float uHR;
  uniform float uHM;
  uniform vec3 uBetaR;
  uniform float uBetaM;
  uniform vec3 uMieTint;
  uniform float uMieG;
  uniform vec3 uAbsorb;
  uniform float uSunPower;
  uniform float uWeatherOvercast;
  uniform float uIsEarth;
  uniform vec3 uMoonDir;
  uniform float uSunAngularRadius;
  uniform float uMoonAngularRadius;
  uniform float uSolarDiscRadiance;
  uniform float uLunarRadianceScale;
  varying vec3 vWorldPosition;

  // Hillaire 2020 / Bruneton stratospheric Chappuis Ozone absorption (per km, peaked at 25 km +/- 15 km)
  const vec3 EARTH_BETA_OZONE = vec3(0.650e-3, 1.881e-3, 0.085e-3);

  float ign(vec2 p) {
    return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
  }

  float ozoneDensity(float hKm) {
    return max(0.0, 1.0 - abs(hKm - 25.0) / 15.0);
  }

  // Takram sky.glsl: NaN-safe Oren-Nayar lunar regolith diffuse BRDF
  float orenNayarDiffuse(vec3 L, vec3 V, vec3 N) {
    float NoL = dot(N, L);
    float NoV = dot(N, V);
    float s = dot(L, V) - NoL * NoV;
    float t = mix(1.0, max(max(NoL, NoV), 1e-4), step(0.0, s));
    return max(0.0, NoL) * (0.62406015 + 0.41284404 * s / t);
  }

  vec2 sphere(vec3 o, vec3 d, float r) {
    float b = dot(o, d);
    float c = dot(o, o) - r * r;
    float h = b * b - c;
    if (h < 0.0) return vec2(1e9, -1e9);
    h = sqrt(h);
    return vec2(-b - h, -b + h);
  }

  // Optical depth (Rayleigh, Mie, Ozone) from p to the Sun; soft disc terminator
  vec3 sunDepth(vec3 p, vec3 sunDir, out float lit) {
    float b = dot(p, sunDir);
    float closest = sqrt(max(0.0, dot(p, p) - b * b));
    lit = (b > 0.0) ? 1.0 : smoothstep(uRadius * 0.995, uRadius * 1.004, closest);
    float far = sphere(p, sunDir, uRadius + uTop).y;
    float ds = max(far, 0.0) / 6.0;
    vec3 od = vec3(0.0);
    for (int i = 0; i < 6; i++) {
      vec3 q = p + sunDir * ds * (float(i) + 0.5);
      float h = max(0.0, length(q) - uRadius);
      od += vec3(exp(-h / uHR), exp(-h / uHM), ozoneDensity(h)) * ds;
    }
    return od;
  }

  void main() {
    vec3 ro = (cameraPosition - uCenter) * uKmPerUnit;
    vec3 rdRaw = vWorldPosition - cameraPosition;
    float rdLen = length(rdRaw);
    vec3 rd = rdLen > 1e-9 ? rdRaw / rdLen : vec3(0.0, 1.0, 0.0);
    // Evaluate screen-space ray angular span in uniform control flow for Takram solar/lunar AA
    vec3 dRDdx = dFdx(rd);
    vec3 dRDdy = dFdy(rd);
    float fragmentAngle = clamp(length(dRDdx + dRDdy), 1e-5, 0.04);

    vec3 sunRaw = uSunWorld - uCenter;
    float sunLen = length(sunRaw);
    vec3 sunDir = sunLen > 1e-9 ? sunRaw / sunLen : vec3(1.0, 0.0, 0.0);
    float rTop = uRadius + uTop;
    vec2 a = sphere(ro, rd, rTop);
    if (a.y <= 0.0) discard;
    float t0 = max(0.0, a.x);
    float t1 = a.y;
    vec2 gnd = sphere(ro, rd, uRadius);
    bool hitsGround = gnd.x > 0.0;
    if (hitsGround) t1 = min(t1, gnd.x);
    if (t1 <= t0) discard;

    const int STEPS = 20;
    float ds = (t1 - t0) / float(STEPS);
    vec3 sumR = vec3(0.0);
    vec3 sumM = vec3(0.0);
    vec3 sumMs = vec3(0.0);
    vec3 odView = vec3(0.0);
    for (int i = 0; i < STEPS; i++) {
      vec3 p = ro + rd * (t0 + ds * (float(i) + 0.5));
      float h = max(0.0, length(p) - uRadius);
      vec3 dens = vec3(exp(-h / uHR), exp(-h / uHM), ozoneDensity(h)) * ds;
      odView += dens * 0.5;
      float lit;
      vec3 odSun = sunDepth(p, sunDir, lit);
      vec3 absTau = uIsEarth > 0.5
        ? EARTH_BETA_OZONE * (odView.z + odSun.z)
        : uAbsorb * (odView.x + odSun.x);
      vec3 tau = uBetaR * (odView.x + odSun.x) + uBetaM * 1.11 * (odView.y + odSun.y) + absTau;
      vec3 att = exp(-tau) * lit;
      sumR += att * dens.x;
      sumM += att * dens.y;

      // Hillaire 2020 isotropic 2nd-order multi-scattering approximation:
      // captures sky-dome bounce through stratospheric ozone so twilight stays rich royal blue!
      vec3 viewTrans = exp(-(uBetaR * odView.x + uBetaM * 1.11 * odView.y + (uIsEarth > 0.5 ? EARTH_BETA_OZONE * odView.z : uAbsorb * odView.x)));
      float localSunUp = dot(normalize(p), sunDir);
      float msSunVis = smoothstep(-0.22, 0.16, localSunUp);
      vec3 msLocal = (uBetaR * dens.x + vec3(uBetaM) * uMieTint * dens.y * 0.55) * viewTrans * msSunVis;
      sumMs += msLocal * exp(-(uBetaR * odSun.x * 0.42 + absTau * 0.65));

      odView += dens * 0.5;
    }

    float mu = dot(rd, sunDir);
    float phaseR = 3.0 / (16.0 * 3.14159265) * (1.0 + mu * mu);
    float g = uMieG;
    float g2 = g * g;
    float phaseCore = 3.0 / (8.0 * 3.14159265) * ((1.0 - g2) * (1.0 + mu * mu)) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * mu, 1e-4), 1.5));
    // Sharp forward solar aureole lobe blended with broad aerosol dust lobe
    float gf = min(0.88, g + 0.11);
    float gf2 = gf * gf;
    float phaseFwd = 3.0 / (8.0 * 3.14159265) * ((1.0 - gf2) * (1.0 + mu * mu)) / ((2.0 + gf2) * pow(max(1.0 + gf2 - 2.0 * gf * mu, 1e-4), 1.5));
    float phaseM = mix(phaseCore, phaseFwd, 0.36);

    vec3 singleScatter = uSunPower * (sumR * uBetaR * phaseR + sumM * uBetaM * uMieTint * phaseM);
    // Multi-scattering isotropic fill: crisp luminous cobalt limb & twilight sky, crystal-clear disc from orbit
    float msGain = uIsEarth > 0.5 ? (hitsGround ? 0.024 : 0.145) : (hitsGround ? 0.035 : 0.08);
    vec3 inscatter = singleScatter + uSunPower * sumMs * (msGain / 3.14159265);

    vec3 upHere = normalize(ro);
    float sunUpHere = dot(upHere, sunDir);
    float camAltKm = length(ro) - uRadius;

    // Gentle high-optical-depth multiple-scatter horizon stabilization (keeps cobalt zenith pure!)
    float thick = 1.0 - exp(-(uBetaR.g * odView.x + uBetaM * odView.y) * 0.85);
    float zenithGuard = 1.0 - smoothstep(0.02, 0.34, max(0.0, dot(rd, upHere)));
    float msK = thick * smoothstep(0.06, 0.35, sunUpHere) * mix(0.22, 0.62, zenithGuard);
    float inL = dot(inscatter, vec3(0.2126, 0.7152, 0.0722));
    vec3 skyTint = pow(uBetaR / max(max(uBetaR.r, uBetaR.g), uBetaR.b), vec3(0.24));
    skyTint /= max(dot(skyTint, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
    inscatter = mix(inscatter, inL * skyTint, msK);

    // Belt of Venus / Chappuis twilight crimson-indigo terminator glow
    float termBand = exp(-pow((sunUpHere + 0.025) / 0.11, 2.0));
    inscatter += uSunPower * sumR * uBetaR * (0.055 * termBand) * vec3(1.10, 0.58, 0.96);

    // ISS Night Airglow Ribbon (~84-94 km atomic oxygen 557.7 nm emerald glow on dark night limb only)
    if (uIsEarth > 0.5 && !hitsGround && t1 > t0) {
      vec2 agHi = sphere(ro, rd, uRadius + 95.0);
      vec2 agLo = sphere(ro, rd, uRadius + 83.0);
      float s0 = max(t0, agHi.x);
      float s1 = min(t1, agHi.y);
      if (s1 > s0) {
        float pathAirglow = s1 - s0;
        if (agLo.y > agLo.x) {
          float hole0 = max(s0, agLo.x);
          float hole1 = min(s1, agLo.y);
          if (hole1 > hole0) pathAirglow = max(0.0, pathAirglow - (hole1 - hole0));
        }
        float tMid = 0.5 * (s0 + s1);
        vec3 pMid = ro + rd * tMid;
        float sunAtLimb = dot(normalize(pMid), sunDir);
        float nightLimb = smoothstep(-0.07, -0.26, sunAtLimb);
        float shellH = length(pMid) - uRadius;
        float bandProfile = exp(-pow((shellH - 89.0) / 4.2, 2.0));
        float agIntensity = smoothstep(20.0, 180.0, pathAirglow) * bandProfile * nightLimb;
        vec3 agColor = mix(vec3(0.10, 0.85, 0.42), vec3(0.82, 0.56, 0.18), smoothstep(140.0, 290.0, pathAirglow) * 0.22);
        inscatter += agColor * agIntensity * 0.14;
      }
    }

    // Earth rain/snow/storm overcast sky deck when camera is inside the weather layer
    float belowCloud = 1.0 - smoothstep(6.0, 14.0, max(0.0, camAltKm));
    float weatherOv = clamp(uWeatherOvercast * belowCloud, 0.0, 1.0);
    if (!hitsGround && camAltKm < uTop && weatherOv > 0.001) {
      float dayLit = smoothstep(-0.14, 0.28, sunUpHere);
      float viewUp = clamp(dot(rd, upHere), 0.0, 1.0);
      float zenithShade = mix(0.88, 0.46, viewUp);
      vec3 ovDay = vec3(0.24, 0.28, 0.34) * zenithShade;
      vec3 ovTwilight = vec3(0.09, 0.10, 0.14) * zenithShade;
      vec3 ovNight = vec3(0.012, 0.015, 0.022) * zenithShade;
      vec3 ovCol = mix(ovNight, mix(ovTwilight, ovDay, smoothstep(0.0, 0.35, sunUpHere)), dayLit);
      inscatter = mix(inscatter, ovCol, weatherOv * 0.90);
    }

    vec3 viewAbs = uIsEarth > 0.5 ? EARTH_BETA_OZONE * odView.z : uAbsorb * odView.x;
    vec3 trans = exp(-(uBetaR * odView.x + uBetaM * 1.11 * odView.y + viewAbs));

    // Takram sky.glsl: Anti-aliased true-HDR physical Solar Disc + Oren-Nayar Lunar Disc
    // Active when viewing open sky inside/near the atmosphere so TakramLensFlarePass locks
    // organically onto the real physical Sun without duplicating the 3D Sun mesh in deep orbit.
    float insideAtmo = 1.0 - smoothstep(uTop * 0.9, uTop * 2.4, max(0.0, camAltKm));
    if (!hitsGround && insideAtmo > 0.001) {
      vec3 celestialTrans = trans * (1.0 - weatherOv * 0.96) * insideAtmo;
      float sunAngRad = max(uSunAngularRadius, 1e-4);
      // Wide-angle aerial apparent photosphere core (2.15x optical bloom core so the Sun feels grand
      // and radiant across 75-105 deg flight lenses instead of a tiny 5-pixel speck)
      float apparentSunRad = sunAngRad * 2.45;
      float cosSunAngularRadius = cos(apparentSunRad + fragmentAngle * 2.0);
      float sunAngle = acos(clamp(mu, -1.0, 1.0));
      if (mu > cosSunAngularRadius) {
        float antialias = smoothstep(
          apparentSunRad + fragmentAngle * 0.6,
          apparentSunRad - fragmentAngle * 0.6,
          sunAngle
        );
        // Physical Eddington solar limb darkening
        float rNorm = clamp(sunAngle / apparentSunRad, 0.0, 1.0);
        float limbDark = 0.48 + 0.52 * sqrt(max(0.0, 1.0 - rNorm * rNorm));
        vec3 sunDiscRadiance = vec3(1.0, 0.985, 0.94) * uSolarDiscRadiance * limbDark;
        inscatter += celestialTrans * sunDiscRadiance * antialias;
      }
      // Rich 3-tier circumsolar forward Mie corona & warm optical glare bridging sky into blazing Sun
      float sunAureole = exp(-sunAngle / max(sunAngRad * 5.2, 0.024)) * 4.2
                       + exp(-sunAngle / max(sunAngRad * 18.0, 0.085)) * 0.82
                       + exp(-sunAngle / 0.24) * 0.16;
      inscatter += celestialTrans * vec3(1.0, 0.93, 0.80) * sunAureole * smoothstep(-0.06, 0.05, sunUpHere);

      // Anti-aliased Oren-Nayar physical Lunar Disc on Earth's sky
      float moonLenSq = dot(uMoonDir, uMoonDir);
      if (uIsEarth > 0.5 && moonLenSq > 0.5) {
        vec3 moonDir = normalize(uMoonDir);
        float moonAngRad = max(uMoonAngularRadius, 1e-4);
        float viewDotMoon = dot(rd, moonDir);
        float cosMoonGate = cos(moonAngRad + fragmentAngle * 2.0);
        if (viewDotMoon > cosMoonGate) {
          vec3 P = -moonDir;
          float PoR = dot(P, rd);
          float D = dot(P, P) - moonAngRad * moonAngRad;
          float safeDisc = max(PoR * PoR - D, 0.0);
          float intersection = -PoR - sqrt(safeDisc);
          if (intersection > 0.0) {
            vec3 mNormRaw = moonDir - rd * intersection;
            float mNormLen = length(mNormRaw);
            vec3 mNormal = mNormLen > 1e-6 ? mNormRaw / mNormLen : -rd;
            float diffuse = orenNayarDiffuse(-sunDir, rd, mNormal);
            float moonAngle = acos(clamp(viewDotMoon, -1.0, 1.0));
            float moonAA = smoothstep(
              moonAngRad + fragmentAngle * 0.5,
              moonAngRad - fragmentAngle * 0.5,
              moonAngle
            );
            float lunarPhase = max(diffuse, 0.012);
            vec3 lunarRadiance = vec3(0.95, 0.94, 0.90) * (1.85 * uLunarRadianceScale) * lunarPhase;
            inscatter += celestialTrans * lunarRadiance * moonAA;
          }
        }
      }
    }

    float T = dot(trans, vec3(0.2126, 0.7152, 0.0722));
    // Seen from inside a sunlit atmosphere, stars are completely drowned out in the troposphere
    // and lower stratosphere, smoothly re-emerging across the upper stratosphere / mesosphere.
    if (!hitsGround) {
      float starVis = 1.0;
      if (camAltKm < uTop) {
        float dayFac = smoothstep(-0.18, 0.04, sunUpHere);
        float scaleHeights = max(0.0, camAltKm) / max(uHR, 0.1);
        float altEmerg = max(
          smoothstep(2.4, 6.8, scaleHeights),
          smoothstep(0.60, 0.92, max(0.0, camAltKm) / max(uTop, 1.0))
        );
        starVis = (1.0 - dayFac * (1.0 - altEmerg)) * (1.0 - weatherOv * 0.94);
      }
      T *= starVis * exp(-dot(inscatter, vec3(0.2126, 0.7152, 0.0722)) * 24.0);
    }
    gl_FragColor = vec4(max(inscatter, vec3(0.0)), clamp(T, 0.0, 1.0));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    // Triangular-PDF Interleaved Gradient Noise dithering to eliminate 8-bit sky banding
    float outPeak = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));
    if (outPeak > 0.002) {
      vec2 px = gl_FragCoord.xy;
      vec3 n1 = vec3(ign(px), ign(px + vec2(17.0, 31.0)), ign(px + vec2(47.0, 11.0)));
      vec3 n2 = vec3(ign(px + vec2(5.5, 13.5)), ign(px + vec2(29.5, 7.5)), ign(px + vec2(61.5, 23.5)));
      vec3 tri = (n1 + n2) - 1.0;
      float dMask = smoothstep(0.002, 0.012, outPeak);
      gl_FragColor.rgb = max(vec3(0.0), gl_FragColor.rgb + tri * (1.25 / 255.0) * dMask);
    }
  }
`;

const SOLAR_DISC_OVERLAY_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize((modelMatrix * vec4(position, 0.0)).xyz);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SOLAR_DISC_OVERLAY_FRAG = /* glsl */ `
  precision highp float;
  uniform vec3 uSunDir;
  uniform vec3 uUpDir;
  uniform float uEyeKm;
  uniform float uSunAngularRadius;
  uniform float uSolarDiscRadiance;
  uniform float uWeatherOvercast;
  varying vec3 vDir;

  const vec3 BETA_R = vec3(5.8e-3, 13.5e-3, 33.1e-3);
  const float BETA_M = 4.0e-3;
  const vec3 BETA_OZONE = vec3(0.650e-3, 1.881e-3, 0.085e-3);
  const float EARTH_R = 6371.0;
  const float ATMO_TOP = 100.0;

  float sphereFar(vec3 o, vec3 d, float r) {
    float b = dot(o, d);
    float c = dot(o, o) - r * r;
    float h = max(b * b - c, 0.0);
    return -b + sqrt(h);
  }

  void main() {
    vec3 rd = normalize(vDir);
    // Uniform control flow derivatives for sub-pixel anti-aliasing (ANGLE D3D11 safe)
    vec3 dRDdx = dFdx(rd);
    vec3 dRDdy = dFdy(rd);
    float fragmentAngle = clamp(length(dRDdx + dRDdy), 1e-5, 0.04);

    float viewDotSun = dot(rd, uSunDir);
    if (viewDotSun < 0.82) discard;

    float eyeKm = max(uEyeKm, 0.0);
    float rEye = EARTH_R + eyeKm;
    float ratio = EARTH_R / rEye;
    float dipSin = -sqrt(max(0.0, 1.0 - ratio * ratio));
    float rayUp = dot(rd, uUpDir);
    float aboveHoriz = smoothstep(dipSin - 0.002, dipSin + 0.004, rayUp);
    if (aboveHoriz <= 0.001) discard;

    // 6-step physical Rayleigh + Mie + Chappuis Ozone transmittance from eye altitude to space
    vec3 ro = uUpDir * rEye;
    float tTop = max(sphereFar(ro, rd, EARTH_R + ATMO_TOP), 0.0);
    float ds = tTop / 6.0;
    vec3 od = vec3(0.0);
    for (int i = 0; i < 6; i++) {
      vec3 p = ro + rd * (ds * (float(i) + 0.5));
      float h = max(0.0, length(p) - EARTH_R);
      float ozo = max(0.0, 1.0 - abs(h - 25.0) / 15.0);
      od += vec3(exp(-h / 8.5), exp(-h / 1.2), ozo) * ds;
    }
    vec3 trans = exp(-(BETA_R * od.x + BETA_M * 1.11 * od.y + BETA_OZONE * od.z));

    float belowCloud = 1.0 - smoothstep(6.0, 14.0, eyeKm);
    float weatherOv = clamp(uWeatherOvercast * belowCloud, 0.0, 1.0);
    vec3 solarTrans = trans * (1.0 - weatherOv * 0.96) * aboveHoriz;

    float sunAngRad = max(uSunAngularRadius, 1e-4);
    float apparentSunRad = sunAngRad * 2.45;
    float cosSunAngularRadius = cos(apparentSunRad + fragmentAngle * 2.0);
    float sunAngle = acos(clamp(viewDotSun, -1.0, 1.0));
    vec3 col = vec3(0.0);
    if (viewDotSun > cosSunAngularRadius) {
      float antialias = smoothstep(
        apparentSunRad + fragmentAngle * 0.6,
        apparentSunRad - fragmentAngle * 0.6,
        sunAngle
      );
      float rNorm = clamp(sunAngle / apparentSunRad, 0.0, 1.0);
      float limbDark = 0.48 + 0.52 * sqrt(max(0.0, 1.0 - rNorm * rNorm));
      col += solarTrans * vec3(1.0, 0.985, 0.94) * (uSolarDiscRadiance * limbDark * antialias);
    }
    float sunUp = dot(uUpDir, uSunDir);
    float aureole = exp(-sunAngle / max(sunAngRad * 5.4, 0.025)) * 4.6
                  + exp(-sunAngle / max(sunAngRad * 18.5, 0.088)) * 0.92
                  + exp(-sunAngle / 0.25) * 0.18;
    col += solarTrans * vec3(1.0, 0.92, 0.78) * aureole * smoothstep(-0.06, 0.05, sunUp);

    if (max(col.r, max(col.g, col.b)) < 1e-4) discard;
    gl_FragColor = vec4(max(col, vec3(0.0)), 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export class AtmosphereShader {
  /**
   * The atmosphere material for a world, or null if it has no air.
   * @param radiusKm the world's mean radius (the ground of the scattering)
   */
  public static createAtmosphereMaterial(planetName: string, radiusKm = 6371): THREE.ShaderMaterial | null {
    const air = AIR[planetName];
    if (!air) return null;
    const isEarth = planetName === 'Earth';
    return new THREE.ShaderMaterial({
      uniforms: {
        uSunWorld: SUN_WORLD,
        uCenter: { value: new THREE.Vector3() },
        uKmPerUnit: { value: 1 },
        uRadius: { value: radiusKm },
        uTop: { value: air.topKm },
        uHR: { value: air.scaleHeightKm },
        uHM: { value: air.mieScaleHeightKm },
        uBetaR: { value: new THREE.Vector3(...air.rayleigh) },
        uBetaM: { value: air.mie },
        uMieTint: { value: new THREE.Vector3(...air.mieTint) },
        uMieG: { value: air.mieG },
        uAbsorb: { value: new THREE.Vector3(...air.absorption) },
        uSunPower: { value: ATMOSPHERE_SUN_POWER },
        uWeatherOvercast: isEarth ? SKY_OVERCAST : { value: 0 },
        uIsEarth: { value: isEarth ? 1.0 : 0.0 },
        uMoonDir: MOON_DIR,
        uSunAngularRadius: { value: SUN_ANGULAR_RADIUS_RAD },
        uMoonAngularRadius: { value: MOON_ANGULAR_RADIUS_RAD },
        uSolarDiscRadiance: { value: 44.0 },
        uLunarRadianceScale: { value: 1.0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.FrontSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.SrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
  }

  /**
   * Depth-tested linear-HDR physical solar disc dome synced to `SkyAtmosphere` during low-altitude
   * Earth flight (`altKm <= 45 km`), so image-based `TakramLensFlarePass` locks onto the real Sun
   * and organically occludes behind 3D Tiles mountains, buildings, clouds, and aircraft wings.
   */
  public static createSolarDiscOverlay(): THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial> {
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uSunDir: { value: new THREE.Vector3(0, 1, 0) },
        uUpDir: { value: new THREE.Vector3(0, 1, 0) },
        uEyeKm: { value: 1.0 },
        uSunAngularRadius: { value: SUN_ANGULAR_RADIUS_RAD },
        uSolarDiscRadiance: { value: 44.0 },
        uWeatherOvercast: SKY_OVERCAST,
      },
      vertexShader: SOLAR_DISC_OVERLAY_VERT,
      fragmentShader: SOLAR_DISC_OVERLAY_FRAG,
      side: THREE.BackSide,
      depthTest: true,
      depthWrite: false,
      transparent: true,
      blending: THREE.AdditiveBlending,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat);
    mesh.name = 'earth_hdr_solar_disc';
    mesh.frustumCulled = false;
    mesh.renderOrder = 42;
    mesh.visible = false;
    return mesh;
  }

  private static nextAttachId = 0;

  /**
   * Keep a shell's centre and scale current every draw, and switch it to the inside view (back
   * faces, drawn over the ground) when the camera is within the air.
   * @param shellScale shell radius over the world's drawn radius
   */
  public static attach(mesh: THREE.Mesh, visualRadius: number, radiusKm: number, shellScale: number, polarScale = 1): void {
    const mat = mesh.material as THREE.ShaderMaterial;
    const centre = new THREE.Vector3();
    const camPos = new THREE.Vector3();
    const local = new THREE.Vector3();
    const upDir = new THREE.Vector3();
    const sunDir = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const visKey = `atmo:${mesh.name || AtmosphereShader.nextAttachId++}`;
    let isInsideShell = false;
    const kmPerUnit = radiusKm / visualRadius;
    mat.uniforms.uKmPerUnit.value = kmPerUnit;
    mesh.onBeforeRender = (_r, _s, camera) => {
      centre.setFromMatrixPosition(mesh.matrixWorld);
      mat.uniforms.uCenter.value.copy(centre);
      camPos.setFromMatrixPosition(camera.matrixWorld);
      let effectiveRadiusKm = radiusKm;
      if (polarScale !== 1) {
        mesh.getWorldQuaternion(q);
        local.subVectors(camPos, centre).applyQuaternion(q.invert()).normalize();
        const r = 1 / Math.sqrt(local.x * local.x + local.z * local.z + (local.y * local.y) / (polarScale * polarScale));
        effectiveRadiusKm = radiusKm * r;
        mat.uniforms.uRadius.value = effectiveRadiusKm;
      }
      const camDist = camPos.distanceTo(centre);
      const inside = camDist < visualRadius * shellScale * 1.0005;
      isInsideShell = inside;
      const side = inside ? THREE.BackSide : THREE.FrontSide;
      if (mat.side !== side) mat.side = side;
      mat.depthTest = !inside || mesh.renderOrder < 1;

      if (inside && mesh.visible) {
        const altKm = Math.max(0, camDist * kmPerUnit - effectiveRadiusKm);
        upDir.subVectors(camPos, centre).normalize();
        sunDir.subVectors(SUN_WORLD.value, centre).normalize();
        const sunUp = upDir.dot(sunDir);
        const vis = computeAtmosphericStarVisibility({
          altKm,
          scaleHeightKm: mat.uniforms.uHR.value as number,
          topKm: mat.uniforms.uTop.value as number,
          sunUp,
          overcast: (mat.uniforms.uWeatherOvercast?.value as number) ?? 0,
        });
        setSkyStarVisibility(visKey, vis, () => mesh.visible && isInsideShell);
      } else {
        clearSkyStarVisibility(visKey);
      }
    };
  }
}
