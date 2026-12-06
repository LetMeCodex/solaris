import * as THREE from 'three';

/**
 * The pilot's helmet, seen from inside it (the jet's GoPro view, which sits at the eyes): the
 * last thing the picture passes through, because it is the closest thing to the eye.
 *
 * Everything here is a few centimetres from the eye, so nothing of it is ever in focus: the shell
 * and the mask are only soft dark shapes at the edges of the view, and the visor is felt rather
 * than seen, through what it does to the light.
 *
 *   shell        the brow of the helmet across the top (dipping lower at the corners, where the
 *                shell comes round the temples) and its sides at the far left and right: dark
 *                padded lining, with a little of the cockpit's light leaking onto it
 *   mask         the oxygen mask's upper edge, a broad dark rubber mound low in the middle of the
 *                view, its top rim catching the light
 *   visor        a light smoke tint over the whole opening; its lower edge crosses the view above
 *                the mask as a curved line, where the image steps slightly (refraction through the
 *                polished edge) with a faint colour fringe; below it the view is clear
 *   reflections  the visor's inside surface mirrors the bright scene faintly, flipped and blurred
 *                (a ghost of the sky and the displays at the upper corners), and a broad soft arc
 *                of sky sheen runs across its top
 *   smudges      fingerprints and wiped streaks on the visor, invisible in shade, lit up when the
 *                Sun is in front
 */
export const HelmetShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAspect: { value: 1 },
    uOn: { value: 0 },
    uSun: { value: new THREE.Vector3(0.5, 0.5, 0) },
    uTime: { value: 0 },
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
    varying vec2 vUv;

    float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
    }
    float fbm(vec2 p) { return noise(p) * 0.55 + noise(p * 2.1 + 3.7) * 0.3 + noise(p * 4.3 + 9.1) * 0.15; }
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

    void main() {
      vec3 scene = texture2D(tDiffuse, vUv).rgb;
      if (uOn < 0.001) { gl_FragColor = vec4(scene, 1.0); return; }
      // Centred, height 1 (y -0.5..0.5), x scaled by the aspect
      vec2 p = vUv - 0.5;
      p.x *= uAspect;
      float halfW = 0.5 * uAspect;
      float xn = p.x / max(halfW, 0.2); // -1..1 across

      // Local scene ambient & directional sun vector in screen plane
      vec3 amb = (texture2D(tDiffuse, vec2(0.5, 0.62)).rgb + texture2D(tDiffuse, vec2(0.22, 0.5)).rgb + texture2D(tDiffuse, vec2(0.78, 0.5)).rgb) / 3.0;
      float ambL = dot(amb, vec3(0.2126, 0.7152, 0.0722));
      vec2 sp = (uSun.xy - 0.5) * vec2(uAspect, 1.0);
      vec2 sunDir2 = normalize(sp + vec2(-0.001, 0.0005));
      float sunK = uSun.z;

      // --- 1. Sculpted HGU-55 / JHMCS helmet aperture SDF
      float n = fbm(vec2(xn * 3.4, p.y * 3.4) + 1.3);
      // Brow arch across top + dual visor lock notches near x = ±0.22
      float lockNotch = 0.016 * exp(-sq((abs(xn) - 0.22) / 0.050));
      float browY = 0.452 - 0.165 * pow(max(abs(xn), 1e-4), 2.3) - lockNotch + 0.008 * (n - 0.5);
      // Contoured temple & cheek lining inward from left/right corners (leaves wide panoramic view)
      float lowCheek = 1.0 - smoothstep(-0.47, -0.10, p.y);
      float topTemple = smoothstep(0.22, 0.47, p.y);
      float cheekCurve = 0.058 + 0.135 * pow(max(lowCheek, 1e-4), 1.4) + 0.035 * pow(max(topTemple, 1e-4), 1.5);
      float sideX = 1.0 - cheekCurve + 0.006 * (n - 0.5);
      // Low contoured chin/mask cushion keeping cockpit MFDs & console cleanly visible
      float maskCurve = -0.472 + 0.052 * exp(-sq(xn / 0.32)) + 0.042 * pow(max(abs(xn), 1e-4), 3.0);
      float moundY = maskCurve + 0.006 * (n - 0.5);

      float dTop = browY - p.y;
      float dSide = (sideX - abs(xn)) * halfW;
      float dBot = p.y - moundY;
      // Smooth rounded helmet opening SDF (>0 inside visor viewport, <=0 on helmet shell/mask)
      float kS = 0.105;
      float hTS = clamp(0.5 + 0.5 * (dSide - dTop) / kS, 0.0, 1.0);
      float dOpen = mix(dSide, dTop, hTS) - kS * hTS * (1.0 - hTS);
      float hAll = clamp(0.5 + 0.5 * (dBot - dOpen) / kS, 0.0, 1.0);
      float dHel = mix(dBot, dOpen, hAll) - kS * hAll * (1.0 - hAll);

      float brow = smoothstep(browY - 0.052, browY + 0.022, p.y);
      float sides = smoothstep(sideX - 0.064, sideX + 0.038, abs(xn));
      float mask = 1.0 - smoothstep(moundY - 0.038, moundY + 0.034, p.y);
      float shellMask = clamp(max(max(brow, sides), 1.0 - smoothstep(-0.026, 0.024, dHel)), 0.0, 1.0);

      // --- 2. Out-of-focus polycarbonate visor edge & optical refraction (directional sunlit bevel, no neon outline)
      float visorInset = mix(0.022, 0.052, smoothstep(0.28, 0.88, abs(xn)));
      float dVisorRim = dHel - visorInset;
      float inVisor = smoothstep(-0.014, 0.016, dVisorRim);
      // Lower visor edge sweeps cleanly off the bottom corners so no horizontal line cuts through cockpit MFDs
      float edgeY = -0.425 + 0.135 * pow(max(abs(xn), 1e-4), 2.1);
      float dLowEdge = p.y - edgeY;
      float lowEdgeMask = smoothstep(-0.016, 0.018, dLowEdge);
      float sideCornerOnly = smoothstep(0.32, 0.80, abs(xn));
      float shieldMask = inVisor * mix(1.0, lowEdgeMask, sideCornerOnly);

      // Soft out-of-focus polycarbonate rim bands
      float rimOuter = exp(-sq(dHel / 0.026)) * smoothstep(-0.015, 0.045, dHel);
      float rimInner = exp(-sq(dVisorRim / 0.022)) * smoothstep(-0.015, 0.045, dHel);
      float lowBevel = exp(-sq(dLowEdge / 0.018)) * smoothstep(-0.01, 0.045, dHel) * sideCornerOnly;
      float totalRim = clamp(rimOuter * 0.72 + rimInner * 0.78 + lowBevel * 0.65, 0.0, 1.15);

      // Optical refraction + subtle RGB dispersion through the curved polycarbonate bevel
      vec2 grad = normalize(p + vec2(0.0001, -0.0002));
      float rimLen = clamp(totalRim, 0.0, 1.0);
      vec2 refractOff = grad * (0.0075 * rimLen + 0.0028 * lowBevel);
      vec3 col;
      col.r = texture2D(tDiffuse, clamp(vUv + refractOff * 1.25, 0.001, 0.999)).r;
      col.g = texture2D(tDiffuse, clamp(vUv + refractOff, 0.001, 0.999)).g;
      col.b = texture2D(tDiffuse, clamp(vUv + refractOff * 0.75, 0.001, 0.999)).b;

      // Subtle neutral-cool polycarbonate tint across visor shield (keeps center cockpit/clouds crisp)
      col = mix(col, col * vec3(0.93, 0.95, 0.975), shieldMask * 0.45);

      // Directional sunlight catching the beveled visor rim (fiery amber-gold on sunward edge, whisper sky blue on far edge)
      float dirDot = dot(grad, sunDir2);
      float sunRimAlign = pow(clamp(dirDot * 0.5 + 0.5, 1e-4, 1.0), 2.8);
      float oppRimAlign = pow(clamp(-dirDot * 0.5 + 0.5, 1e-4, 1.0), 2.2);
      vec3 sunGold = vec3(1.0, 0.58, 0.16);
      float sunVis = smoothstep(0.04, 0.45, sunK);
      vec3 rimSpec = sunGold * (0.04 + 1.15 * sunK) * sunRimAlign * (0.30 + 0.70 * ambL);
      vec3 skyCyanTint = vec3(0.32, 0.56, 0.94) * (0.04 + 0.16 * oppRimAlign) * (0.25 + 0.55 * ambL);
      col += (rimSpec * (rimInner * 0.72 + rimOuter * 0.35 + lowBevel * 0.82) + skyCyanTint * (rimOuter * 0.28 + rimInner * 0.22)) * smoothstep(0.0, 0.045, dHel);

      // Subtle caught specular thickness along sunward polycarbonate bevel (no bright neon outline in shade)
      float bevelLineA = exp(-sq(dVisorRim / 0.008));
      float bevelLineB = exp(-sq((dHel - 0.011) / 0.008));
      float bevelLineLow = exp(-sq(dLowEdge / 0.009)) * sideCornerOnly;
      float bevelDirW = 0.06 * ambL + 0.92 * sunK * sunRimAlign + 0.10 * oppRimAlign * ambL;
      vec3 bevelCol = mix(vec3(0.48, 0.66, 0.88), vec3(1.0, 0.72, 0.32), clamp(sunRimAlign * (0.25 + 0.95 * sunVis), 0.0, 1.0));
      col += (bevelLineA * 0.42 + bevelLineB * 0.24 + bevelLineLow * 0.34) * bevelDirW * bevelCol * smoothstep(-0.004, 0.025, dHel);

      // --- 3. Off-axis curved inner reflection & diagonal sun-caught visor streak (center HUD stays crystal clear)
      float centerKeepClear = smoothstep(0.28, 0.70, length(p * vec2(0.85, 1.15)));
      float reflMask = shieldMask * smoothstep(0.28, 0.88, abs(xn)) * smoothstep(-0.08, 0.44, p.y);
      if (reflMask > 0.01) {
        vec2 ruv = vec2(1.0 - vUv.x, 1.12 - vUv.y * 0.6);
        col += blurAt(clamp(ruv, 0.0, 1.0), 0.024) * (0.04 + 0.06 * sunK) * reflMask;
      }
      if (sunK > 0.005) {
        float rSun = length(p - sp);
        vec2 rp = vec2(p.x * 0.72 + p.y * 0.68, -p.x * 0.68 + p.y * 0.72);
        // Signature curved diagonal caustic streak grazing down the sunward dome side
        float sunSideDome = exp(-sq((p.x - sp.x * 0.65) / 0.16)) * smoothstep(-0.38, 0.36, p.y);
        float streakAxis = exp(-sq((p.x - sp.x * 0.72 + (p.y - sp.y) * 0.24) / 0.012));
        float streakNoise = smoothstep(0.60, 0.90, fbm(vec2(rp.x * 26.0, rp.y * 3.8) + 2.1));
        float scatterW = sunK * shieldMask * centerKeepClear * exp(-rSun * 2.2);
        col += vec3(1.0, 0.76, 0.40) * (streakNoise * 0.22 * scatterW + streakAxis * 0.24 * sunK * sunSideDome * shieldMask);
        col += vec3(1.0, 0.88, 0.68) * sunK * exp(-rSun * 3.8) * 0.045 * shieldMask;
      }

      // --- 4. Matte dark helmet inner lining & corner cheek pads with soft sunward rim kiss
      vec3 bleed = (shellMask + mask > 0.01) ? blurAt(vUv, 0.024) * 0.14 : vec3(0.0);
      float padTex = 0.84 + 0.32 * fbm(p * 34.0);
      vec3 lining = (vec3(0.010, 0.010, 0.012) + amb * 0.024) * padTex + vec3(0.006, 0.005, 0.005) * n;
      float lipHi = exp(-sq(dHel / 0.015));
      float warmMix = clamp(sunRimAlign * (0.25 + 0.90 * sunK), 0.0, 1.0);
      vec3 gasketRimLight = mix(vec3(0.28, 0.38, 0.52), sunGold, warmMix) * lipHi * (0.02 + 0.09 * ambL + 0.42 * sunK * sunRimAlign);
      lining += gasketRimLight;

      vec3 rubber = vec3(0.012, 0.013, 0.012) * (0.85 + 0.3 * fbm(p * 42.0)) + amb * 0.022;
      float maskLip = exp(-sq((p.y - (moundY + 0.008)) / 0.015)) * exp(-sq(xn / 0.50));
      rubber += maskLip * mix(vec3(0.32, 0.40, 0.52), sunGold, warmMix) * (0.02 + 0.10 * ambL + 0.26 * sunK * sunRimAlign);

      float outerShell = clamp(shellMask - mask * 0.5, 0.0, 1.0);
      col = mix(col, lining + bleed * 0.45, outerShell);
      col = mix(col, rubber + bleed * 0.35, mask);
      // Soft near-field helmet cavity vignette inside rim
      float nearVign = 1.0 - smoothstep(0.0, 0.24, max(0.0, dHel));
      col *= 1.0 - 0.24 * nearVign * (1.0 - max(outerShell, mask));

      gl_FragColor = vec4(mix(scene, col, uOn), 1.0);
    }
  `,
};
