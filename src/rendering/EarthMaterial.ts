import * as THREE from 'three';
import { SUN_WORLD } from './RenderOrigin';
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
  MOON_DIR,
  MOON_LIGHT,
  NIGHT_AIR,
  SKY_AURORA,
  SKY_TIME,
  VALLEY_FOG,
} from './AerialPerspective';

/**
 * Photorealistic Earth Surface Shader Material
 * - PBR-quality multi-layer synthesis:
 *   - Day albedo map (continents, vegetation, deserts)
 *   - Normal map for mountain and continental topography
 *   - Restrained ocean specular reflection (water mask derived from albedo reflectance)
 *   - Night city lights dynamically masked by solar terminator (strictly dark side only)
 *   - Twilight sunset reddening along the day/night boundary
 */
export class EarthMaterial {
  public static createSurfaceMaterial(
    dayMap: THREE.Texture,
    normalMap?: THREE.Texture,
    nightMap?: THREE.Texture,
    cloudsMap?: THREE.Texture
  ): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uSunWorld: SUN_WORLD,
        // Fraction of the radius the globe is drawn below sea level (see SolarSystemScene's
        // updatePhotoreal: it steps under Google's 3D tiles as their fallback)
        uSink: { value: 0 },
        // Low over Earth, under Google's tiles: the same aerial perspective and water as the tiles
        // (PhotorealEarth), so where the globe shows past them (the open sea to the horizon) it
        // does not stand out as a flat saturated blue. 0 from space: the globe as it always was
        uNearAir: { value: 0 },
        uAirKmPerUnit: { value: 1 },
        uAirCamAltKm: { value: 0 },
        uAirHaze: { value: 1 },
        uNightAir: NIGHT_AIR,
        uMoonLight: MOON_LIGHT,
        uMoonDir: MOON_DIR,
        uValleyFog: VALLEY_FOG,
        uAurora: SKY_AURORA,
        uTime: SKY_TIME,
        uVolCloudShadowOn: CLOUD_SHADOW_ON,
        tVolCloudNoise: CLOUD_SHADOW_NOISE,
        uVolCloudEast: CLOUD_SHADOW_EAST,
        uVolCloudNorth: CLOUD_SHADOW_NORTH,
        uVolCloudDrift: CLOUD_SHADOW_DRIFT,
        uVolCloudParams: CLOUD_SHADOW_PARAMS,
        uVolCloudAlt: CLOUD_SHADOW_ALT,
        uVolCloudRot: CLOUD_SHADOW_ROT,
        dayMap: { value: dayMap },
        normalMap: { value: normalMap || null },
        nightMap: { value: nightMap || null },
        cloudsMap: { value: cloudsMap || null },
        hasNormalMap: { value: normalMap ? 1.0 : 0.0 },
        hasNightMap: { value: nightMap ? 1.0 : 0.0 },
        hasCloudsMap: { value: cloudsMap ? 1.0 : 0.0 },
      },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPosition;
        varying vec3 vEarthRel;
        uniform float uSink;

        void main() {
          vUv = uv;
          vWorldNormal = normalize(mat3(modelMatrix) * normal);
          vec4 worldPos = modelMatrix * vec4(position * (1.0 - uSink), 1.0);
          vWorldPosition = worldPos.xyz;
          vEarthRel = worldPos.xyz - (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: `
        uniform vec3 uSunWorld;
        uniform sampler2D dayMap;
        uniform sampler2D normalMap;
        uniform sampler2D nightMap;
        uniform sampler2D cloudsMap;
        uniform float hasNormalMap;
        uniform float hasNightMap;
        uniform float hasCloudsMap;
        uniform float uNearAir;
        uniform float uAirKmPerUnit;
        uniform float uAirCamAltKm;
        uniform float uAirHaze;
        uniform float uAurora;
        uniform float uTime;
        ${AERIAL_PERSPECTIVE_GLSL}
        ${CLOUD_SHADOW_SAMPLER_GLSL}

        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPosition;
        varying vec3 vEarthRel;

        // 3-cascade JONSWAP/Gerstner ocean wave slope + crest height (swell 85m, wind chop 19m, capillary 3.5m)
        vec3 oceanWaveSlope(vec2 pm, float t, float pxM) {
          float fSwell = 1.0 - smoothstep(25.0, 160.0, pxM);
          float fChop = 1.0 - smoothstep(5.0, 38.0, pxM);
          float fCap = 1.0 - smoothstep(0.9, 7.5, pxM);
          vec2 sl = vec2(0.0);
          float crest = 0.0;
          // Cascade 1: 85 m directional ocean swell
          if (fSwell > 0.01) {
            float p1 = dot(pm, vec2(0.068, 0.026)) + t * 0.95;
            float p2 = dot(pm, vec2(-0.024, 0.074)) + t * 1.12;
            sl += (vec2(0.068, 0.026) * cos(p1) * 0.55 + vec2(-0.024, 0.074) * cos(p2) * 0.45) * 0.65 * fSwell;
            crest += (sin(p1) * 0.55 + sin(p2) * 0.45) * 0.5 * fSwell;
          }
          // Cascade 2: 19 m wind chop
          if (fChop > 0.01) {
            float p3 = dot(pm, vec2(0.24, -0.18)) + t * 1.85;
            float p4 = dot(pm, vec2(-0.19, -0.26)) + t * 2.15;
            sl += (vec2(0.24, -0.18) * cos(p3) * 0.55 + vec2(-0.19, -0.26) * cos(p4) * 0.45) * 0.19 * fChop;
            crest += (sin(p3) + sin(p4)) * 0.25 * fChop;
          }
          // Cascade 3: 3.5 m capillary ripples
          if (fCap > 0.01) {
            float p5 = dot(pm, vec2(1.15, 0.85)) + t * 3.4;
            float p6 = dot(pm, vec2(-0.92, 1.24)) + t * 3.9;
            sl += (vec2(1.15, 0.85) * cos(p5) + vec2(-0.92, 1.24) * cos(p6)) * 0.032 * fCap;
          }
          return vec3(sl, clamp(crest * 0.5 + 0.5, 0.0, 1.0));
        }

        void main() {
          vec3 geomNormal = dot(vWorldNormal, vWorldNormal) > 1e-10 ? normalize(vWorldNormal) : vec3(0.0, 1.0, 0.0);
          vec3 sunRaw = uSunWorld - vWorldPosition;
          vec3 sunDir = dot(sunRaw, sunRaw) > 1e-8 ? normalize(sunRaw) : vec3(1.0, 0.0, 0.0);
          vec3 viewRaw = cameraPosition - vWorldPosition;
          vec3 viewDir = dot(viewRaw, viewRaw) > 1e-10 ? normalize(viewRaw) : geomNormal;

          // Normal mapping perturbation
          vec3 normal = geomNormal;
          vec3 T = vec3(1.0, 0.0, 0.0);
          vec3 B = vec3(0.0, 1.0, 0.0);
          if (hasNormalMap > 0.5) {
            vec3 normalTex = texture2D(normalMap, vUv).xyz * 2.0 - 1.0;
            vec3 dpdx = dFdx(vWorldPosition);
            vec3 dpdy = dFdy(vWorldPosition);
            vec2 duvdx = dFdx(vUv);
            vec2 duvdy = dFdy(vUv);

            vec3 N = geomNormal;
            vec3 rawT = dpdx * duvdy.y - dpdy * duvdx.y;
            vec3 orthoT = rawT - N * dot(N, rawT);
            if (dot(orthoT, orthoT) > 1e-10) {
              T = normalize(orthoT);
              vec3 rawB = cross(N, T);
              if (dot(rawB, rawB) > 1e-10) {
                B = -normalize(rawB);
                mat3 TBN = mat3(T, B, N);
                vec3 perturbed = TBN * normalTex;
                normal = dot(perturbed, perturbed) > 1e-10 ? normalize(perturbed) : N;
              }
            }
          }

          vec4 dayColor = texture2D(dayMap, vUv);

          // 1. Water mask derivation:
          // Earth oceans have low red reflectance (r < 0.25) and dominant blue
          float waterMask = smoothstep(0.30, 0.08, dayColor.r) * smoothstep(0.08, 0.25, dayColor.b);
          // Polar ice caps have high albedo across all channels
          float iceMask = smoothstep(0.55, 0.85, (dayColor.r + dayColor.g + dayColor.b) / 3.0);
          waterMask = waterMask * (1.0 - iceMask); // Ice is matte, not liquid water specular

          // 2. Solar diffuse lighting:
          float NdotL = dot(normal, sunDir);
          float dayFactor = smoothstep(-0.06, 0.22, NdotL);

          // 3. Bruneton/GGX Slope-Variance Ocean Glint BRDF with Toksvig pixel-footprint anti-aliasing
          vec3 halfRaw = sunDir + viewDir;
          vec3 halfVec = dot(halfRaw, halfRaw) > 1e-8 ? normalize(halfRaw) : viewDir;
          float NdotH = max(0.0, dot(normal, halfVec));
          float NdotV = max(0.001, dot(normal, viewDir));
          // Expand effective wave roughness with screen UV footprint so far oceans never firefly
          float uvFootprint = clamp(length(fwidth(vUv)) * 520.0, 0.0, 0.24);
          float alpha = clamp(0.095 + uvFootprint, 0.095, 0.34);
          float a2 = alpha * alpha;
          float denom = (NdotH * NdotH) * (a2 - 1.0) + 1.0;
          float dGgx = a2 / (3.14159265 * max(denom * denom, 1e-5));
          float fresOcean = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);
          float oceanSpecular = dGgx * mix(0.28, 1.0, fresOcean) * waterMask * dayFactor * 0.24;

          // Subtle coastal bathymetric cyan-turquoise scatter around continental shelves
          float coastEdge = waterMask * smoothstep(0.06, 0.32, dayColor.r + dayColor.g * 0.45);
          vec3 coastWater = mix(dayColor.rgb, vec3(0.04, 0.28, 0.34), coastEdge * 0.38);

          // 4. Night-side city lights (strictly dark side only, slight sodium/LED spectral spread):
          float nightFactor = 1.0 - smoothstep(-0.12, 0.02, NdotL);
          vec3 cityLights = vec3(0.0);
          if (hasNightMap > 0.5) {
            vec4 nightTex = texture2D(nightMap, vUv);
            cityLights = nightTex.rgb * vec3(1.38, 1.08, 0.78) * nightFactor * 1.55;
          }

          // 5. Twilight sunset reddening + ozone limb tint along the terminator:
          float twilightBand = smoothstep(-0.07, 0.02, NdotL) * (1.0 - smoothstep(0.02, 0.22, NdotL));
          vec3 twilightGlow = vec3(0.92, 0.36, 0.14) * twilightBand * 0.38;

          // 6. Direct sunlight illumination with deep orbital space contrast + subtle grazing ocean limb sheen:
          vec3 sunlightColor = vec3(1.0, 0.98, 0.92) * 1.45;
          vec3 ambientColor = vec3(0.018, 0.022, 0.032); // Deep space starlight fill

          vec3 surfaceColor = coastWater * (sunlightColor * dayFactor + twilightGlow + ambientColor);
          surfaceColor += apSky(max(NdotL, -0.05)) * fresOcean * waterMask * (0.14 + 0.42 * dayFactor);

          // 7. Cloud shadows cast onto terrain & ocean:
          if (hasCloudsMap > 0.5) {
            vec2 cloudUVOffset = vec2(dot(T, sunDir), dot(B, sunDir)) * 0.0042;
            float cloudShadow = texture2D(cloudsMap, vUv + cloudUVOffset).r;
            float shadowFactor = 1.0 - smoothstep(0.10, 0.72, cloudShadow) * 0.48 * dayFactor;
            surfaceColor *= shadowFactor;
          }

          surfaceColor += vec3(1.0, 0.96, 0.88) * oceanSpecular; // Luminous orbital sun-glint track
          surfaceColor += cityLights; // Night cities

          // 8. Low over Earth: 3-cascade JONSWAP/Gerstner ocean waves, Schlick Fresnel, emerald SSS,
          // live moving volumetric cloud reflections, soft-penumbra cloud shadows, and crisp aerial perspective
          if (uNearAir > 0.001) {
            vec3 toEye = cameraPosition - vWorldPosition;
            float distKm = length(toEye) * uAirKmPerUnit;
            float sunUp = dot(geomNormal, sunDir);
            float dayK = smoothstep(-0.10, 0.16, sunUp);
            vec3 skyCol = apSky(sunUp);
            vec3 col = surfaceColor;

            // Project 2-layer IGN Vogel-Disk volumetric cloud shadows onto fallback terrain & oceans
            float cloudTrans = 1.0;
            if (uVolCloudShadowOn > 0.5 && dayK > 0.01) {
              float cShad = volumetricCloudShadow(vEarthRel * uAirKmPerUnit, sunDir, 0.0);
              float shade = cShad * mix(0.68, 0.80, uVolCloudAlt.z) * dayK;
              cloudTrans = clamp(1.0 - shade, 0.18, 1.0);
              // Bruneton sun/sky irradiance shadow fill (cool neutral sky fill, never neon blue)
              vec3 skyFill = mix(vec3(0.42, 0.48, 0.62), vec3(0.56, 0.62, 0.72), smoothstep(0.05, 0.35, sunUp));
              col *= mix(skyFill, vec3(1.0), cloudTrans);
            }
            // Subtle Bruneton sky hemisphere fill on near-air fallback landmasses so 3D Tiles edges blend seamlessly
            float skyHemiLand = 0.45 + 0.55 * clamp(dot(normal, geomNormal), 0.0, 1.0);
            col += dayColor.rgb * skyCol * skyHemiLand * 0.12 * dayK * (1.0 - waterMask) * mix(0.84, 1.0, cloudTrans);

            if (waterMask > 0.01) {
              vec3 tRef = abs(geomNormal.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
              vec3 wE = normalize(cross(tRef, geomNormal));
              vec3 wN = cross(geomNormal, wE);
              vec2 pm = vec2(dot(vEarthRel, wE), dot(vEarthRel, wN)) * uAirKmPerUnit * 1000.0;
              float pxM = max(length(fwidth(pm)), 0.25);
              vec3 wv = oceanWaveSlope(pm, uTime, pxM);
              vec3 wNorm = normalize(geomNormal + (wE * wv.x + wN * wv.y) * 1.15);

              float nv = clamp(dot(wNorm, viewDir), 0.0, 1.0);
              float fres = 0.02 + 0.98 * pow(1.0 - nv, 5.0);
              // Deep sapphire-teal ocean absorption + backlit emerald wave-crest SSS modulated by cloud shadows
              vec3 deepSapphire = mix(vec3(0.016, 0.075, 0.185), vec3(0.022, 0.145, 0.265), coastEdge)
                                * (0.16 + 0.88 * dayK * mix(0.38, 1.0, cloudTrans));
              float backLit = pow(max(dot(-viewDir, sunDir), 0.0), 3.0) * smoothstep(0.32, 0.94, wv.z) * dayK * cloudTrans;
              vec3 sssEmerald = vec3(0.025, 0.34, 0.32) * backLit * (1.0 - fres);

              // Dual-lobe GGX sun glint (extinguished cleanly inside cloud shadows!)
              vec3 hSun = normalize(viewDir + sunDir);
              float ndh = max(dot(wNorm, hSun), 0.0);
              float foot = clamp(pxM * 0.0020, 0.0, 0.18);
              float aSharp = clamp(0.038 + foot, 0.038, 0.22);
              float aWide = clamp(0.14 + foot, 0.14, 0.34);
              float aS2 = aSharp * aSharp;
              float aW2 = aWide * aWide;
              float dS = (ndh * ndh) * (aS2 - 1.0) + 1.0;
              float dW = (ndh * ndh) * (aW2 - 1.0) + 1.0;
              float glint = (aS2 / (3.14159265 * max(dS * dS, 1e-5))) * 0.34
                          + (aW2 / (3.14159265 * max(dW * dW, 1e-5))) * 0.16
                          + pow(ndh, 24.0) * 0.18;
              vec3 sunGlintCol = mix(vec3(1.0, 0.56, 0.26), vec3(1.0, 0.96, 0.88), smoothstep(0.02, 0.30, sunUp));

              // Live Moving Overhead Volumetric Cloud & Sky Reflections on Oceans (Schlick Fresnel)
              vec3 reflDir = reflect(-viewDir, wNorm);
              float reflUp = clamp(dot(reflDir, geomNormal), 0.0, 1.0);
              vec3 auroraSea = vec3(0.03, 0.20, 0.11) * uAurora * (1.0 - dayK);
              vec3 reflSky = mix(skyCol * 1.04, skyCol * 0.84, smoothstep(0.08, 0.72, reflUp)) * (0.32 + 0.82 * dayK) + auroraSea;
              if (uVolCloudShadowOn > 0.5) {
                vec4 cloudRefl = sampleSkyCloudReflection(vEarthRel * uAirKmPerUnit, reflDir, sunDir, 0.0);
                reflSky = mix(reflSky, cloudRefl.rgb, cloudRefl.a * smoothstep(-0.08, 0.10, sunUp));
              }
              reflSky *= mix(0.68, 1.0, cloudTrans);

              vec3 sea = mix(deepSapphire + sssEmerald, reflSky, fres);
              sea += sunGlintCol * glint * mix(0.32, 1.0, fres) * dayK * cloudTrans;
              col = mix(col, sea, waterMask);
            }
            col = aerialPerspectiveEx(col, distKm, max(0.0, uAirCamAltKm), 0.0, uAirHaze, viewDir, sunDir, sunUp);
            surfaceColor = mix(surfaceColor, col, uNearAir);
          }

          gl_FragColor = vec4(surfaceColor, 1.0);

          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
  }

  /**
   * Atmospheric Cloud Layer Shader
   * - Realistic alpha derivation
   * - Directional sunlight shading
   * - Soft daytime translucency
   */
  /**
   * Tropical cyclones in season, by basin (climatology: where and when they form), drifting west
   * and polewards through the month as real storms track. Up to four at once.
   */
  public static updateCyclones(mat: THREE.ShaderMaterial, utcMs: number, timeSec: number): void {
    const u = mat.uniforms;
    if (!u.uStorms) return;
    const d = new Date(utcMs);
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate() + d.getUTCHours() / 24;
    const basins: Array<{ lon: number; lat: number; months: number[]; r: number }> = [
      { lon: -62, lat: 21, months: [8, 9, 10], r: 4.5 },          // North Atlantic hurricanes
      { lon: -112, lat: 15, months: [7, 8, 9], r: 3.8 },          // eastern North Pacific
      { lon: 132, lat: 17, months: [7, 8, 9, 10, 11], r: 5.2 },   // western North Pacific typhoons
      { lon: 88, lat: 15, months: [5, 10, 11], r: 4.0 },          // Bay of Bengal cyclones
      { lon: 68, lat: -16, months: [1, 2, 3], r: 4.4 },           // south Indian Ocean
      { lon: 122, lat: -15, months: [1, 2, 3], r: 4.0 },          // Australian region
      { lon: 175, lat: -17, months: [1, 2, 3], r: 4.2 },          // South Pacific
    ];
    let n = 0;
    for (const b of basins) {
      if (n >= 4 || !b.months.includes(month)) continue;
      const v = (u.uStorms.value as THREE.Vector4[])[n++];
      const pole = b.lat >= 0 ? 1 : -1;
      v.set(b.lon - day * 0.55, b.lat + pole * day * 0.12, b.r, 0.9);
    }
    u.uStormCount.value = n;
    u.uTime.value = timeSec;
  }

  public static createCloudMaterial(cloudsMap: THREE.Texture): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uSunWorld: SUN_WORLD,
        cloudsMap: { value: cloudsMap },
        uFade: { value: 1.0 },
        uTime: { value: 0 },
        uStorms: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
        uStormCount: { value: 0 },
      },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPosition;

        void main() {
          vUv = uv;
          vWorldNormal = normalize(mat3(modelMatrix) * normal);
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPosition = worldPos.xyz;
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: `
        uniform vec3 uSunWorld;
        uniform sampler2D cloudsMap;
        uniform float uFade;
        uniform float uTime;
        uniform vec4 uStorms[4];   // (lon deg, lat deg, radius deg, strength)
        uniform int uStormCount;
        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPosition;

        // A tropical cyclone: spiral rain bands wound into a dense core around a clear eye,
        // turning anticlockwise in the north and clockwise in the south
        float cyclone(vec2 lonLat, vec4 s) {
          vec2 d = vec2((lonLat.x - s.x) * cos(radians(lonLat.y)), lonLat.y - s.y);
          if (abs(d.x) > 180.0) d.x -= sign(d.x) * 360.0;
          float r = length(d) / s.z;
          if (r > 1.8) return 0.0;
          float hemi = s.y >= 0.0 ? 1.0 : -1.0;
          float th = atan(d.y, d.x);
          float bands = 0.5 + 0.5 * sin(hemi * th * 2.0 - log(r + 0.04) * 6.5 + uTime * 0.12 * hemi);
          // Ragged convection: the bands break up into cells, borrowed from the cloud map's own detail
          float cells = texture2D(cloudsMap, vec2(th * 0.9 + r * 1.7, r * 2.3 - uTime * 0.01)).r;
          float core = smoothstep(0.5, 0.1, r) * (0.8 + 0.2 * cells);
          float body = smoothstep(1.7, 0.35, r) * mix(0.25, 1.0, bands) * (0.45 + 0.75 * cells);
          float eye = smoothstep(0.035, 0.085, r);
          return clamp(max(body, core) * eye, 0.0, 1.0) * s.w;
        }

        void main() {
          vec4 cloudTex = texture2D(cloudsMap, vUv);
          float cloudDensity = cloudTex.r * 0.92;
          vec2 lonLat = vec2(vUv.x * 360.0 - 180.0, vUv.y * 180.0 - 90.0);
          for (int i = 0; i < 4; i++) {
            if (i >= uStormCount) break;
            cloudDensity = max(cloudDensity, cyclone(lonLat, uStorms[i]) * 0.95);
          }
          if (cloudDensity < 0.025) discard;

          vec3 normal = dot(vWorldNormal, vWorldNormal) > 1e-10 ? normalize(vWorldNormal) : vec3(0.0, 1.0, 0.0);
          vec3 sunRaw = uSunWorld - vWorldPosition;
          vec3 sunDir = dot(sunRaw, sunRaw) > 1e-8 ? normalize(sunRaw) : vec3(1.0, 0.0, 0.0);
          vec3 viewDir = normalize(cameraPosition - vWorldPosition);

          // Relief self-shadowing across cloud tops & hurricane walls from finite-difference density slope
          float sunOffset = 0.0022;
          float cSun = texture2D(cloudsMap, vUv + vec2(0.7, 0.35) * sunOffset).r;
          float relief = clamp((cloudTex.r - cSun) * 2.4, -0.35, 0.45);
          float NdotL = dot(normal, sunDir);
          float dayFactor = smoothstep(-0.06, 0.24, NdotL);
          float selfShade = 1.0 + relief * dayFactor * 0.55;

          // Forward Mie cloud-rim silver lining when looking sunward across Earth's horizon
          float fwd = pow(max(dot(-viewDir, sunDir), 0.0), 6.0) * smoothstep(0.85, 0.15, cloudDensity);

          // Twilight sunset rim on high-altitude clouds
          float twilight = smoothstep(-0.07, 0.04, NdotL) * (1.0 - smoothstep(0.04, 0.24, NdotL));
          vec3 cloudSunColor = mix(vec3(1.0, 0.99, 0.96), vec3(1.0, 0.48, 0.24), twilight * 0.78);

          vec3 cloudColor = cloudSunColor * (dayFactor * 1.42 * selfShade + 0.028) + cloudSunColor * fwd * dayFactor * 0.55;

          gl_FragColor = vec4(cloudColor, cloudDensity * (0.36 + dayFactor * 0.58) * uFade);

          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
    });
  }
}
