import * as THREE from 'three';

/**
 * Photorealistic GoPro / Helmet Visor Optics (Image 3 1:1 target):
 *
 * Everything here sits a few centimetres from the pilot's eye (HGU-55 / JHMCS helmet aperture):
 *  - Sculpted curved matte-carbon/rubber helmet brow, visor-lock tabs, temple cheeks, and low
 *    contoured oxygen-mask / nosebridge lip with soft near-field defocus (never blocking the HUD
 *    or central MFDs).
 *  - Thick curved polycarbonate visor bevel catching blazing golden-amber Fresnel rim light
 *    (`#ffbe55` -> `#fff1c4`) toward `uSun` + subtle RGB dispersion/refraction through the edge.
 *  - Chromatic blue-amber dichroic anti-reflective coating (cool sapphire-cyan AR sheen on the
 *    shaded curve contrasting with warm sunset amber on the sunward edge).
 *  - Backlit fine micro-scratches, circular wiped streaks, and diagonal sun-glint caustic streak
 *    (invisible in shade, illuminated strictly toward the sun).
 *  - Faint inverted inner cockpit MFD/HUD & sky reflection ghosts along outer curved visor cheeks.
 *  - Animated airflow-swept cloud-pass condensation arcs & refraction droplets driven by
 *    `uCloudMoisture` (default 0, backward-compatible with LensPipeline).
 */
export const HelmetShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAspect: { value: 1 },
    uOn: { value: 0 },
    uSun: { value: new THREE.Vector3(0.5, 0.5, 0) },
    uTime: { value: 0 },
    uCloudMoisture: { value: 0 },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform float uAspect;
    uniform float uOn;
    uniform vec3 uSun;
    uniform float uTime;
    uniform float uCloudMoisture;
    varying vec2 vUv;

    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
        mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
        f.y
      );
    }
    float fbm(vec2 p) {
      return noise(p) * 0.55 + noise(p * 2.1 + 3.7) * 0.30 + noise(p * 4.3 + 9.1) * 0.15;
    }
    float sq(float x) { return x * x; }

    vec3 blurAt(vec2 uv, float r) {
      vec3 c = vec3(0.0);
      c += texture2D(tDiffuse, uv).rgb;
      c += texture2D(tDiffuse, uv + vec2(r, 0.0)).rgb;
      c += texture2D(tDiffuse, uv - vec2(r, 0.0)).rgb;
      c += texture2D(tDiffuse, uv + vec2(0.0, r)).rgb;
      c += texture2D(tDiffuse, uv - vec2(0.0, r)).rgb;
      c += texture2D(tDiffuse, uv + vec2(r, r) * 0.7).rgb;
      c += texture2D(tDiffuse, uv - vec2(r, r) * 0.7).rgb;
      c += texture2D(tDiffuse, uv + vec2(r, -r) * 0.7).rgb;
      c += texture2D(tDiffuse, uv - vec2(r, -r) * 0.7).rgb;
      return c / 9.0;
    }

    // Procedural airflow-swept visor moisture droplets (active when uCloudMoisture > 0)
    vec2 dropletNormal(vec2 uv, float t, float moisture) {
      if (moisture < 0.01) return vec2(0.0);
      vec2 grid = vec2(16.0 * uAspect, 11.0);
      vec2 flow = uv * grid + vec2(0.0, t * 0.45);
      vec2 id = floor(flow);
      vec2 f = fract(flow) - 0.5;
      float h = hash(id);
      if (h < 0.62) return vec2(0.0);
      vec2 offset = vec2(hash(id + 13.7) - 0.5, hash(id + 29.3) - 0.5) * 0.46;
      vec2 d = f - offset;
      float rad = mix(0.09, 0.21, fract(h * 19.3));
      float r = length(d * vec2(1.0, 0.72));
      float drop = smoothstep(rad, rad * 0.25, r);
      return d * drop * moisture * 0.014;
    }

    void main() {
      vec3 scene = texture2D(tDiffuse, vUv).rgb;
      if (uOn < 0.001) { gl_FragColor = vec4(scene, 1.0); return; }

      // Centred, height 1 (y -0.5..0.5), x scaled by aspect
      vec2 p = vUv - 0.5;
      p.x *= uAspect;
      float halfW = 0.5 * uAspect;
      float xn = p.x / max(halfW, 0.2); // -1..1 across

      // Local ambient scene luminance + warm/cool directional balance
      vec3 ambTop = texture2D(tDiffuse, vec2(0.5, 0.68)).rgb;
      vec3 ambL = texture2D(tDiffuse, vec2(0.20, 0.52)).rgb;
      vec3 ambR = texture2D(tDiffuse, vec2(0.80, 0.52)).rgb;
      vec3 amb = (ambTop + ambL + ambR) / 3.0;
      float ambLum = dot(amb, vec3(0.2126, 0.7152, 0.0722));
      float leftLum = dot(ambL, vec3(0.2126, 0.7152, 0.0722));
      float rightLum = dot(ambR, vec3(0.2126, 0.7152, 0.0722));

      // Sun position & effective intensity (also boosted softly by real bright sky side so sunset glow always sings)
      vec2 sp = (uSun.xy - 0.5) * vec2(uAspect, 1.0);
      float sunK = clamp(uSun.z, 0.0, 1.25);
      // Fallback bright-horizon vector if sun disc is just past viewport edge
      vec2 horizonBias = vec2((rightLum - leftLum) * 0.65, 0.08);
      vec2 sunVec = mix(horizonBias, sp, smoothstep(0.02, 0.25, sunK));
      vec2 sunDir2 = normalize(sunVec + vec2(-0.001, 0.0005));

      // --- 1. Sculpted Image 3 HGU-55 / JHMCS Helmet Aperture SDF ---
      float n = fbm(vec2(xn * 3.4, p.y * 3.4) + 1.3);
      // Wide arched brow across top + twin crisp visor lock tabs near xn = ±0.16 (exact Image 3 brow)
      float lockTab = 0.024 * exp(-sq((abs(xn) - 0.165) / 0.036));
      float centerDip = 0.010 * exp(-sq(xn / 0.12));
      float browY = 0.468 - 0.105 * pow(max(abs(xn), 1e-4), 2.35) - lockTab - centerDip + 0.004 * (n - 0.5);

      // Wide panoramic curved temple & cheek framing swooping inward cleanly at lower corners (Image 3!)
      float lowCheek = 1.0 - smoothstep(-0.48, -0.02, p.y);
      float topTemple = smoothstep(0.24, 0.48, p.y);
      float cheekCurve = 0.024 + 0.155 * pow(max(lowCheek, 1e-4), 1.55) + 0.038 * pow(max(topTemple, 1e-4), 1.6);
      float sideX = 1.0 - cheekCurve + 0.004 * (n - 0.5);

      // Sculpted low matte oxygen-mask / nosebridge mound at bottom-center (keeps MFDs & HUD clear!)
      float maskCenter = 0.088 * exp(-sq(xn / 0.20));
      float maskShoulder = 0.044 * exp(-sq((abs(xn) - 0.30) / 0.16));
      float chinSweep = 0.068 * pow(max(abs(xn), 1e-4), 2.4);
      float moundY = -0.484 + maskCenter + maskShoulder + chinSweep + 0.004 * (n - 0.5);

      float dTop = browY - p.y;
      float dSide = (sideX - abs(xn)) * halfW;
      float dBot = p.y - moundY;

      // Smooth rounded visor viewport SDF (>0 inside visor glass, <=0 on dark helmet shell / mask)
      float kS = 0.115;
      float hTS = clamp(0.5 + 0.5 * (dSide - dTop) / kS, 0.0, 1.0);
      float dOpen = mix(dSide, dTop, hTS) - kS * hTS * (1.0 - hTS);
      float hAll = clamp(0.5 + 0.5 * (dBot - dOpen) / kS, 0.0, 1.0);
      float dHel = mix(dBot, dOpen, hAll) - kS * hAll * (1.0 - hAll);

      // Soft near-field optical defocus transition on helmet carbon shell & oxygen mask
      float brow = smoothstep(browY - 0.042, browY + 0.026, p.y);
      float sides = smoothstep(sideX - 0.056, sideX + 0.038, abs(xn));
      float mask = 1.0 - smoothstep(moundY - 0.034, moundY + 0.032, p.y);
      float shellMask = clamp(max(max(brow, sides), 1.0 - smoothstep(-0.022, 0.026, dHel)), 0.0, 1.0);

      // --- 2. Curved Polycarbonate Visor Bevel, Chromatic Refraction & Droplets ---
      float visorInset = mix(0.024, 0.058, smoothstep(0.24, 0.88, abs(xn)));
      float dVisorRim = dHel - visorInset;
      float inVisor = smoothstep(-0.015, 0.018, dVisorRim);
      float shieldMask = inVisor * smoothstep(-0.01, 0.035, dHel);

      // Thick curved polycarbonate outer & inner rim bands (Image 3 curved glass edge!)
      float rimOuter = exp(-sq((dHel - 0.008) / 0.024)) * smoothstep(-0.012, 0.036, dHel);
      float rimInner = exp(-sq(dVisorRim / 0.026)) * smoothstep(-0.012, 0.040, dHel);
      float rimTight = exp(-sq((dHel - 0.006) / 0.0085)) * smoothstep(-0.006, 0.022, dHel);
      float rimInnerSharp = exp(-sq(dVisorRim / 0.010)) * smoothstep(-0.006, 0.026, dHel);
      float totalRim = clamp(rimOuter * 0.78 + rimInner * 0.82, 0.0, 1.2);

      // Optical refraction + RGB chromatic dispersion through thick curved polycarbonate rim + cloud droplets
      vec2 grad = normalize(p + vec2(0.0001, -0.0002));
      float rimLen = clamp(totalRim, 0.0, 1.0);
      vec2 dropOff = dropletNormal(vUv, uTime, uCloudMoisture) * shieldMask * smoothstep(0.18, 0.72, length(p));
      vec2 refractOff = grad * (0.0095 * rimLen) + dropOff;

      vec3 col;
      col.r = texture2D(tDiffuse, clamp(vUv + refractOff * 1.28, 0.001, 0.999)).r;
      col.g = texture2D(tDiffuse, clamp(vUv + refractOff, 0.001, 0.999)).g;
      col.b = texture2D(tDiffuse, clamp(vUv + refractOff * 0.72, 0.001, 0.999)).b;

      // Subtle optical smoke-neutral polycarbonate grade (keeps central HUD/clouds crisp)
      col = mix(col, col * vec3(0.94, 0.955, 0.975), shieldMask * 0.40);

      // --- 3. Blazing Golden-Amber Rim Catch & Chromatic Blue-Amber Dichroic AR Coating (Image 3) ---
      float dirDot = dot(grad, sunDir2);
      float sunRimAlign = pow(clamp(dirDot * 0.5 + 0.5, 1e-4, 1.0), 2.35);
      float oppRimAlign = pow(clamp(-dirDot * 0.5 + 0.5, 1e-4, 1.0), 2.0);
      float sunEff = clamp(sunK + clamp(abs(leftLum - rightLum) * 0.85, 0.0, 0.45), 0.0, 1.35);

      // Blazing golden-amber -> white-gold hot specular catch along sunward curved visor bevel (Image 3 exact optical falloff!)
      vec3 amberMid = vec3(1.0, 0.72, 0.28);     // #ffb847
      vec3 amberCore = vec3(1.0, 0.945, 0.768);  // #fff1c4
      vec3 arCyanBlue = vec3(0.22, 0.52, 0.94);  // Dichroic sapphire-blue AR sheen on shaded curve

      float openGate = smoothstep(-0.005, 0.036, dHel);
      // Angularly focused specular catch (brightest at grazing sun angle & lower-left chin corner like Image 3, never a flat neon outline)
      float sunLobe = pow(clamp(dirDot * 0.5 + 0.5, 1e-4, 1.0), 3.1);
      float cornerCatch = exp(-sq((p.y + 0.34) / 0.14)) * smoothstep(0.15, 0.85, abs(xn)) * sunRimAlign;
      float browCatch = exp(-sq((p.y - 0.38) / 0.10)) * smoothstep(-0.4, 0.5, dirDot);
      float specWeight = clamp(sunLobe * 0.82 + cornerCatch * 0.68 + browCatch * 0.35, 0.0, 1.35);

      vec3 rimWarmBroad = amberMid * (0.06 + 1.25 * sunEff) * specWeight * (0.38 + 0.62 * ambLum);
      vec3 rimWarmHot = amberCore * (0.85 * sunEff) * pow(specWeight, 1.6) * (0.45 + 0.55 * ambLum);
      vec3 rimCoolDichroic = arCyanBlue * (0.09 + 0.42 * oppRimAlign) * (0.32 + 0.68 * ambLum);

      col += (
        rimWarmBroad * (rimOuter * 0.58 + rimInner * 0.76) +
        rimWarmHot * (rimTight * 0.78 + rimInnerSharp * 0.48) +
        rimCoolDichroic * (rimOuter * 0.48 + rimInner * 0.44)
      ) * openGate;

      // Subtle dichroic thin-film blue-amber Fresnel wash across curved peripheral visor glass
      float periph = smoothstep(0.32, 0.96, length(p * vec2(0.84, 1.06)));
      vec3 dichroicWash = mix(arCyanBlue * 0.16, amberMid * 0.18, sunRimAlign) * periph * shieldMask * (0.28 + 0.72 * ambLum);
      col += dichroicWash * (0.45 + 0.55 * sunEff);

      // --- 4. Inner Cockpit MFD/Sky Reflection Ghosts, Backlit Micro-Scratches & Cloud Mist Arcs ---
      float centerKeepClear = smoothstep(0.24, 0.68, length(p * vec2(0.86, 1.16)));
      float cheekReflMask = shieldMask * smoothstep(0.26, 0.90, abs(xn)) * smoothstep(-0.14, 0.44, p.y);
      if (cheekReflMask > 0.01) {
        // Inverted blurred ghost of bright clouds/sky & cockpit glow reflecting off inner visor dome
        vec2 ruv = vec2(1.0 - vUv.x, 1.08 - vUv.y * 0.56);
        vec3 skyGhost = blurAt(clamp(ruv, 0.01, 0.99), 0.022);
        // Subtle green MFD bounce ghost sampled from lower-center cockpit panel
        vec2 mfdUv = vec2(0.5 + (0.5 - vUv.x) * 0.35, clamp(0.18 + (vUv.y - 0.45) * 0.28, 0.04, 0.36));
        vec3 mfdGhost = blurAt(mfdUv, 0.016) * vec3(0.45, 1.15, 0.68);
        col += (skyGhost * (0.065 + 0.085 * sunEff) + mfdGhost * 0.06) * cheekReflMask;
      }

      // Backlit circular wiped streaks, fine micro-scratches & Image 3 diagonal sun-caustic streak
      if (sunEff > 0.02) {
        float rSun = length(p - sp);
        vec2 rp = vec2(p.x * 0.76 + p.y * 0.65, -p.x * 0.65 + p.y * 0.76);
        float wipeArc = smoothstep(0.66, 0.94, fbm(vec2(rp.x * 28.0, rp.y * 4.2) + 2.4));
        float fineScratch = smoothstep(0.76, 0.96, noise(vec2(rp.x * 62.0, rp.y * 7.5) + 5.1));

        // Signature diagonal bright optical caustic streak passing near the sun on the visor dome
        float diagLine = abs((p.x - sp.x * 0.76) * 0.94 + (p.y - sp.y) * 0.34);
        float sunStreak = exp(-sq(diagLine / 0.011)) * smoothstep(-0.42, 0.42, p.y) * exp(-abs(p.x - sp.x * 0.75) * 3.8);

        float scatterW = sunEff * shieldMask * centerKeepClear * exp(-rSun * 2.0);
        col += amberMid * (wipeArc * 0.24 + fineScratch * 0.20) * scatterW;
        col += amberCore * sunStreak * 0.48 * sunK * shieldMask;
        // Soft golden sun veiling glare directly around the sun disc
        col += amberCore * sunK * exp(-rSun * 3.4) * 0.065 * shieldMask;
      }

      // Cloud-pass airflow condensation mist arcs near outer visor edges
      if (uCloudMoisture > 0.01) {
        vec2 mUv = vec2(p.x * 7.0, p.y * 9.0 - uTime * 0.42);
        float mist = smoothstep(0.46, 0.86, fbm(mUv));
        float mistBand = smoothstep(0.24, 0.88, length(p * vec2(0.88, 1.08))) * shieldMask;
        vec3 mistCol = mix(vec3(0.76, 0.84, 0.92), amberCore, sunEff * sunRimAlign * 0.55);
        col = mix(col, col + mistCol * 0.18, mist * mistBand * uCloudMoisture);
      }

      // --- 5. Dark Sculpted Carbon/Rubber Helmet Lining & Oxygen Mask with Warm Sunward Edge Kiss ---
      vec3 bleed = (shellMask + mask > 0.01) ? blurAt(vUv, 0.026) * 0.16 : vec3(0.0);
      // Subtle carbon-weave / rubberized grain on helmet inner lining
      float weave = 0.86 + 0.28 * fbm(p * 38.0);
      vec3 lining = (vec3(0.008, 0.009, 0.010) + amb * 0.020) * weave + vec3(0.004, 0.004, 0.004) * n;

      // Golden rim kiss catching the inner helmet bevel lip on the sunward side
      float lipHi = exp(-sq(dHel / 0.014));
      float warmMix = clamp(sunRimAlign * (0.28 + 0.92 * sunEff), 0.0, 1.0);
      vec3 gasketRim = mix(vec3(0.24, 0.38, 0.56), amberMid, warmMix) * lipHi * (0.02 + 0.08 * ambLum + 0.62 * sunEff * sunRimAlign);
      lining += gasketRim;

      // Contoured dark rubber oxygen-mask lip at bottom-center with soft top-ridge highlight
      vec3 rubber = vec3(0.010, 0.011, 0.011) * (0.85 + 0.30 * fbm(p * 44.0)) + amb * 0.018;
      float maskLip = exp(-sq((p.y - (moundY + 0.007)) / 0.014)) * exp(-sq(xn / 0.54));
      rubber += maskLip * mix(vec3(0.28, 0.38, 0.50), amberMid, warmMix) * (0.025 + 0.11 * ambLum + 0.38 * sunEff * sunRimAlign);

      float outerShell = clamp(shellMask - mask * 0.5, 0.0, 1.0);
      col = mix(col, lining + bleed * 0.42, outerShell);
      col = mix(col, rubber + bleed * 0.32, mask);

      // Soft near-field helmet cavity vignette inside rim (deepens immersion without darkening HUD)
      float nearVign = 1.0 - smoothstep(0.0, 0.24, max(0.0, dHel));
      col *= 1.0 - 0.26 * nearVign * (1.0 - max(outerShell, mask));

      gl_FragColor = vec4(mix(scene, col, uOn), 1.0);
    }
  `,
};
