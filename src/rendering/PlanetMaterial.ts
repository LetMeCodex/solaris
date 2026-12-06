import * as THREE from 'three';
import { SUN_WORLD } from './RenderOrigin';

/**
 * Tailored Planetary Shaders for Terrestrial Worlds, Gas Giants, and Icy Moons
 * - Implements physical illumination from the central Sun at (0, 0, 0)
 * - Calibrated true-color science responses (natural ochre/basalt Mars, airless Moon/Mercury)
 * - Gas giant atmospheric limb darkening (Minnaert / Lommel-Seeliger law)
 * - Analytical bilateral Saturn ring shadow cast onto cloud tops
 * - Restrained frost specular for ocean icy worlds (Europa, Enceladus)
 * - Three.js filmic tonemapping and sRGB output color-space integration
 */

export interface PlanetMaterialOptions {
  name: string;
  category: string;
  map: THREE.Texture;
  normalMap?: THREE.Texture;
  roughness?: number;
  metalness?: number;
}

export class PlanetMaterial {
  public static createMaterial(options: PlanetMaterialOptions): THREE.ShaderMaterial {
    const { name, category, map, normalMap } = options;

    const isGasGiant = name === 'Jupiter' || name === 'Saturn' || name === 'Uranus' || name === 'Neptune';
    const isIcyMoon = name === 'Europa' || name === 'Enceladus';
    const isAirlessRocky = name === 'Mercury' || name === 'Moon' || category === 'asteroid';
    const isMars = name === 'Mars';
    const isVenus = name === 'Venus';
    const isSaturn = name === 'Saturn';

    return new THREE.ShaderMaterial({
      uniforms: {
        uSunWorld: SUN_WORLD,
        map: { value: map },
        normalMap: { value: normalMap || null },
        hasNormalMap: { value: normalMap ? 1.0 : 0.0 },
        isGasGiant: { value: isGasGiant ? 1.0 : 0.0 },
        isIcyMoon: { value: isIcyMoon ? 1.0 : 0.0 },
        isAirlessRocky: { value: isAirlessRocky ? 1.0 : 0.0 },
        isMars: { value: isMars ? 1.0 : 0.0 },
        isVenus: { value: isVenus ? 1.0 : 0.0 },
        isSaturn: { value: isSaturn ? 1.0 : 0.0 },
      },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPosition;
        varying vec3 vLocalPosition;
        uniform vec3 uSunWorld;
        varying vec3 vLocalSunDir;

        void main() {
          vUv = uv;
          vLocalPosition = position;
          vWorldNormal = normalize(mat3(modelMatrix) * normal);
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPosition = worldPos.xyz;

          // Local direction toward Sun (Sun sits at 0,0,0 in world space)
          vec3 worldSun = normalize(uSunWorld - worldPos.xyz);
          mat3 normalMat = mat3(modelMatrix);
          vLocalSunDir = vec3(
            dot(worldSun, normalMat[0]),
            dot(worldSun, normalMat[1]),
            dot(worldSun, normalMat[2])
          );

          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: `
        uniform sampler2D map;
        uniform sampler2D normalMap;
        uniform float hasNormalMap;
        uniform float isGasGiant;
        uniform float isIcyMoon;
        uniform float isAirlessRocky;
        uniform float isMars;
        uniform float isVenus;
        uniform float isSaturn;

        varying vec2 vUv;
        varying vec3 vWorldNormal;
        varying vec3 vWorldPosition;
        varying vec3 vLocalPosition;
        uniform vec3 uSunWorld;
        varying vec3 vLocalSunDir;

          float pHash(vec3 p) {
            p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
            p *= 17.0;
            return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
          }
          float pNoise(vec3 x) {
            vec3 i = floor(x), f = fract(x);
            f = f * f * (3.0 - 2.0 * f);
            return mix(
              mix(mix(pHash(i), pHash(i + vec3(1,0,0)), f.x), mix(pHash(i + vec3(0,1,0)), pHash(i + vec3(1,1,0)), f.x), f.y),
              mix(mix(pHash(i + vec3(0,0,1)), pHash(i + vec3(1,0,1)), f.x), mix(pHash(i + vec3(0,1,1)), pHash(i + vec3(1,1,1)), f.x), f.y),
              f.z
            );
          }

          void main() {
          vec3 geomNormal = normalize(vWorldNormal);
          vec3 sunDir = normalize(uSunWorld - vWorldPosition);
          vec3 viewDir = normalize(cameraPosition - vWorldPosition);

          vec3 normal = geomNormal;
          vec3 refT = abs(geomNormal.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
          vec3 T = normalize(cross(refT, geomNormal));
          vec3 B = cross(geomNormal, T);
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
                normal = normalize(TBN * normalTex);
              }
            }
          }

          // Smooth Nyquist-filtered procedural rock/crater relief (chain-rule normalized, zero sub-pixel static)
          float pxS = max(length(fwidth(vLocalPosition)), 1e-5);
          if ((isAirlessRocky + isMars) > 0.5) {
            vec3 sp = normalize(vLocalPosition);
            float f1 = 90.0;
            float f2 = 280.0;
            float w1 = 1.0 - smoothstep(0.16, 0.36, pxS * f1);
            float w2 = 1.0 - smoothstep(0.16, 0.36, pxS * f2);
            if ((w1 + w2) > 0.01) {
              float dx = 0.0;
              float dy = 0.0;
              if (w1 > 0.01) {
                float e1 = 0.14 / f1;
                float a0 = pNoise(sp * f1);
                dx += (pNoise(normalize(sp + T * e1) * f1) - a0) * w1 * 0.65;
                dy += (pNoise(normalize(sp + B * e1) * f1) - a0) * w1 * 0.65;
              }
              if (w2 > 0.01) {
                float e2 = 0.14 / f2;
                float b0 = pNoise(sp * f2);
                dx += (pNoise(normalize(sp + T * e2) * f2) - b0) * w2 * 0.35;
                dy += (pNoise(normalize(sp + B * e2) * f2) - b0) * w2 * 0.35;
              }
              normal = normalize(normal - (T * dx + B * dy) * 0.85);
            }
          }

          vec4 texColor = texture2D(map, vUv);
          vec3 albedo = texColor.rgb;

          // 1. Natural Planetary Color Calibration:
          if (isMars > 0.5) {
            // Mars true color: Convert oversaturated crimson asset to natural NASA Viking/Curiosity
            // oxidized ferric ochre, dusty tan, and dark grey-brown basaltic lowlands
            float lum = dot(albedo, vec3(0.299, 0.587, 0.114));
            // Balance red saturation with natural rock tones
            vec3 naturalMars = mix(vec3(lum * 1.08), albedo, 0.64) * vec3(0.96, 0.90, 0.82);
            // Protect polar ice caps (bright white CO2/H2O ice) from discoloration
            float isIce = smoothstep(0.60, 0.82, (albedo.r + albedo.g + albedo.b) / 3.0);
            albedo = mix(naturalMars, albedo * 1.02, isIce);
          } else if (isVenus > 0.5) {
            // Venus: soft creamy pale-yellow sulfuric acid cloud deck
            float lum = dot(albedo, vec3(0.299, 0.587, 0.114));
            albedo = mix(vec3(lum), albedo, 0.82) * vec3(1.0, 0.97, 0.90);
          } else if (isIcyMoon > 0.5) {
            // Europa / Enceladus: preserve red-brown fracture lineae while preventing blown-out ice highlights
            albedo = albedo * 0.92;
          } else if (isGasGiant > 0.5) {
            // Crisp band definition & true-color storm richness under AgX highlight compression
            float gLum = dot(albedo, vec3(0.2126, 0.7152, 0.0722));
            vec3 satGiant = mix(vec3(gLum), albedo, 1.16);
            albedo = pow(max(satGiant, vec3(0.0)), vec3(1.18)) * 0.84;
          }

          float NdotL = dot(normal, sunDir);
          float gNdotL = dot(geomNormal, sunDir);
          float NdotV = max(0.001, dot(normal, viewDir));
          float VdotS = dot(viewDir, sunDir);

          // 2. Physically Based Planetary BRDF Models:
          float diffuse = 0.0;
          if (isGasGiant > 0.5) {
            // Minnaert atmospheric limb darkening + subtle forward atmospheric crescent halo
            float k = 0.88;
            float minnaert = pow(max(0.0, NdotL), k) * pow(NdotV, k - 1.0);
            float fwdHalo = pow(max(0.0, -VdotS), 5.0) * pow(1.0 - NdotV, 3.0) * 0.12;
            diffuse = smoothstep(-0.06, 0.28, NdotL) * min(minnaert, 1.15) + fwdHalo * smoothstep(-0.12, 0.15, gNdotL);
          } else if (isAirlessRocky > 0.5) {
            // Hapke / Lommel-Seeliger lunar regolith model + gentle opposition surge + crisp terminator relief
            float mu0 = max(0.0, NdotL);
            float lommel = (2.0 * mu0) / max(mu0 + NdotV, 0.14);
            float grazingCut = smoothstep(-0.03, 0.16, NdotL) * smoothstep(-0.04, 0.08, gNdotL);
            float oppSurge = 1.0 + 0.12 * pow(smoothstep(0.76, 1.0, VdotS), 2.0);
            diffuse = mix(mu0, lommel * 0.68, 0.56) * grazingCut * oppSurge;
          } else if (isMars > 0.5) {
            // Dusty regolith + thin-atmosphere soft terminator blend
            float mu0 = max(0.0, NdotL);
            float lommel = (2.0 * mu0) / max(mu0 + NdotV, 0.12);
            diffuse = mix(mu0, lommel * 0.66, 0.38) * smoothstep(-0.05, 0.24, NdotL);
          } else if (isVenus > 0.5) {
            // Venus thick sulfuric cloud scattering: smooth forward & limb diffuse
            diffuse = smoothstep(-0.08, 0.34, NdotL) * 1.05;
          } else {
            diffuse = smoothstep(-0.06, 0.25, NdotL);
          }

          // 3. Analytical Saturn Ring Shadow Cast on Globe:
          // Ring extends in local equatorial plane (Y=0) from R=1.32 to R=2.65
          if (isSaturn > 0.5) {
            vec3 l = normalize(vLocalSunDir);
            if (abs(l.y) > 0.001) {
              float t = -vLocalPosition.y / l.y;
              if (t > 0.0) {
                vec3 q = vLocalPosition + t * l;
                float ringDist = length(vec2(q.x, q.z));
                float inRing = smoothstep(1.30, 1.34, ringDist) * (1.0 - smoothstep(2.63, 2.67, ringDist));
                // Cassini Division gap near r ~ 2.02 lets thin band of sunlight pierce through
                float cassiniGap = exp(-pow((ringDist - 2.04) / 0.05, 2.0));
                float ringBlock = inRing * (1.0 - 0.75 * cassiniGap);
                diffuse *= mix(1.0, 0.18, ringBlock);
              }
            }
          }

          // 4. Icy Moon GGX Specular Glint (Europa, Enceladus):
          float specular = 0.0;
          if (isIcyMoon > 0.5) {
            vec3 halfVec = normalize(sunDir + viewDir);
            float NdotH = max(0.0, dot(normal, halfVec));
            float aI = 0.22;
            float a2I = aI * aI;
            float denI = (NdotH * NdotH) * (a2I - 1.0) + 1.0;
            float dI = a2I / (3.14159265 * max(denI * denI, 1e-5));
            float fresI = 0.03 + 0.97 * pow(1.0 - NdotV, 5.0);
            specular = dI * mix(0.25, 1.0, fresI) * smoothstep(0.04, 0.32, NdotL) * 0.075;
          }

          // 5. Ambient Starlight Fill:
          // Subtle cosmic ambient fill to keep night-side silhouette readable without flattening
          vec3 ambient = vec3(0.016, 0.019, 0.028);

          // Sunlight color and calibrated intensity
          vec3 sunlight = vec3(1.0, 0.98, 0.94) * 1.28;
          vec3 finalColor = albedo * (sunlight * diffuse + ambient);
          finalColor += vec3(0.92, 0.96, 1.0) * specular;

          gl_FragColor = vec4(finalColor, 1.0);

          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
  }
}
