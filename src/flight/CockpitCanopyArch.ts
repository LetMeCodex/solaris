import * as THREE from 'three';
import type { JetAirframeId } from './JetTelemetry';
import { MirrorView } from './MirrorView';

/**
 * High-detail 3D structural curved anodized metal canopy arch & cockpit canopy equipment
 * calibrated separately for Su-30MKI (`eye: (0, 1.15, -7.8)`) and JAS 39 Gripen (`eye: (0, 0.56, -4.62)`).
 *
 * Matches real fighter first-person cockpit geometry (Image 4 & Pinterest Pins 1-2):
 *  - Riveted matte dark olive-charcoal aluminum structural C-channel semicircular bow with inner
 *    rubber gasket seal and braided avionics conduit looms.
 *  - Dynamic sunlit grazing rim specular along the sunward arch bevel and lower canopy sill rails.
 *  - 3 sculpted matte-black aerodynamic rear-view mirror housings (12, 10, 2 o'clock) with live
 *    `dynamic_mirror` reflective surfaces bound to `MirrorView`.
 *  - Upper-right arch-mounted live rotating wet standby magnetic compass (cylindrical heading card
 *    drum rotating cleanly with `headingDeg` behind fixed white lubber line & convex glass).
 *  - Twin angled beveled AoA / warning indicator pods + upper-left miniature green status readout.
 *  - Twin ergonomic matte-black canopy grab handles on lower-left and lower-right sills.
 *  - Yellow-black diagonal hazard-striped emergency pull handle on lower-left sill/glareshield.
 *  - Thin backlit canopy-glass micro-scratch & condensation arc optical shell (invisible in shade,
 *    illuminating sharply when banking toward the sun or skimming clouds).
 *
 * Zero per-frame heap allocations in `update()`.
 */

export interface CockpitCanopyArchState {
  /** Whether the canopy arch is visible (true in normal first-person `cockpit` view). */
  visible: boolean;
  /** Live aircraft magnetic heading in degrees [0..360) for the rotating wet standby compass. */
  headingDeg: number;
  /** Sun screen-space NDC X [-1..1] (positive = sun to the right). */
  sunNdcX?: number;
  /** Sun screen-space NDC Y [-1..1] (positive = sun high). */
  sunNdcY?: number;
  /** Normalized direct sunlight intensity hitting the canopy [0..1]. */
  sunStrength?: number;
  /** Volumetric cloud moisture / condensation intensity [0..1]. */
  cloudMoisture?: number;
  /** Angle of attack in degrees (subtly drives AoA warning pod lamp state). */
  aoaDeg?: number;
  /** Master caution/warning flag (subtly illuminates right warning pod). */
  cautionActive?: boolean;
  /** Elapsed simulation time in seconds. */
  timeSec?: number;
  /** Aircraft bank angle in degrees (modulates sunlit sill/arch rim angle). */
  rollDeg?: number;
}

interface ArchCalibration {
  /** Center of the semicircular canopy arch in jet-local metres. */
  center: readonly [number, number, number];
  /** Horizontal inner radius (metres). */
  rx: number;
  /** Vertical inner radius (metres). */
  ry: number;
  /** Radial thickness of the anodized metal structural arch (metres). */
  tubeW: number;
  /** Depth of the arch channel along Z (metres). */
  tubeD: number;
  /** Uniform scale multiplier for mounted fixtures (mirrors, compass, pods, grab handles). */
  fixtureScale: number;
  /** Forward tilt of the canopy arch top away from the pilot (radians, negative tilts top aft). */
  tiltX: number;
}

const ARCH_CALIBRATIONS: Record<JetAirframeId, ArchCalibration> = {
  // Su-30MKI: eye (0, 1.15, -7.80), HUD (0, 1.13, -8.44)
  // Framed wide near viewport perimeter (z = -8.06) so it hugs screen edges cleanly like Image 4
  su30: {
    center: [0, 1.005, -8.06],
    rx: 0.345,
    ry: 0.242,
    tubeW: 0.032,
    tubeD: 0.040,
    fixtureScale: 0.96,
    tiltX: -0.09,
  },
  // JAS 39 Gripen: eye (0, 0.56, -4.62), HUD (0, 0.47, -5.18)
  gripen: {
    center: [0, 0.435, -4.88],
    rx: 0.305,
    ry: 0.222,
    tubeW: 0.029,
    tubeD: 0.036,
    fixtureScale: 0.88,
    tiltX: -0.09,
  },
  // B-2 Spirit (uses its own native 3D GLB windscreen & flightdeck; entry satisfies exhaustive type)
  b2: {
    center: [-0.56, 1.62, -5.42],
    rx: 0.42,
    ry: 0.28,
    tubeW: 0.028,
    tubeD: 0.036,
    fixtureScale: 0.92,
    tiltX: -0.09,
  },
  // SX-1 Kestrel fallback
  kestrel: {
    center: [0, 0.92, -4.78],
    rx: 0.31,
    ry: 0.24,
    tubeW: 0.032,
    tubeD: 0.038,
    fixtureScale: 0.92,
    tiltX: -0.09,
  },
};

const CANOPY_SCRATCH_VERT = /* glsl */ `
  varying vec2 vUv;
  varying vec3 vNormalView;
  varying vec3 vViewDir;
  void main() {
    vUv = uv;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormalView = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const CANOPY_SCRATCH_FRAG = /* glsl */ `
  uniform vec3 uSun; // xy: NDC [-1..1], z: strength [0..1]
  uniform float uMoisture;
  uniform float uTime;
  varying vec2 vUv;
  varying vec3 vNormalView;
  varying vec3 vViewDir;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }

  void main() {
    float sunK = clamp(uSun.z, 0.0, 1.0);
    float moist = clamp(uMoisture, 0.0, 1.0);
    if (sunK < 0.02 && moist < 0.03) discard;

    // Dome coordinates centered near upper viewport
    vec2 p = vUv * 2.0 - 1.0;
    float distSun = length(p - uSun.xy * 0.85);
    float sunCone = exp(-distSun * 2.2) * sunK;

    // Fine curved polycarbonate wipe arcs & micro-scratches (Pin 2 signature)
    float r = length(p - vec2(0.0, -0.35));
    float ang = atan(p.y + 0.35, p.x);
    float arc1 = smoothstep(0.76, 0.98, sin(r * 145.0 + noise(vec2(ang * 9.0, r * 12.0)) * 5.0));
    float arc2 = smoothstep(0.84, 0.99, sin(r * 260.0 - ang * 4.0 + noise(p * 18.0) * 6.0));
    float diag = smoothstep(0.82, 0.99, noise(vec2(p.x * 48.0 + p.y * 22.0, p.y * 5.5)));
    float microScratch = (arc1 * 0.45 + arc2 * 0.35 + diag * 0.40) * smoothstep(0.28, 0.85, length(p));

    // Faint condensation mist arcs streaming aft near canopy edges in clouds
    vec2 flowUv = vec2(p.x * 6.5, p.y * 9.5 - uTime * 0.35);
    float mist = smoothstep(0.54, 0.88, noise(flowUv) * 0.65 + noise(flowUv * 2.4 + 3.1) * 0.35);
    float edgeBand = smoothstep(0.32, 0.96, length(p * vec2(0.95, 1.15)));
    float condArc = mist * edgeBand * (0.28 * sunCone + 0.65 * moist);

    // Subtle thin-film gold-ITO canopy Fresnel glint along steep viewing angles
    float ndv = abs(dot(normalize(vNormalView), normalize(vViewDir)));
    float fresnel = pow(1.0 - clamp(ndv, 0.0, 1.0), 3.2);

    vec3 warmGold = vec3(1.0, 0.82, 0.50);
    vec3 coolMist = vec3(0.72, 0.84, 0.96);
    vec3 col = warmGold * (microScratch * sunCone * 0.38 + fresnel * sunK * 0.14)
             + mix(coolMist, warmGold, sunCone * 0.65) * condArc * 0.22;

    float alpha = clamp(max(max(col.r, col.g), col.b), 0.0, 0.42);
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(col, alpha);
  }
`;

function createRivetedMetalTextures(): {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
} {
  const W = 512;
  const H = 128;
  const mk = (): [HTMLCanvasElement, CanvasRenderingContext2D] => {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    return [c, c.getContext('2d') as CanvasRenderingContext2D];
  };
  const [cc, cx] = mk();
  const [rc, rx] = mk();
  const [bc, bx] = mk();

  // Matte olive-charcoal anodized aluminum base (exact Image 4 canopy bow tone)
  cx.fillStyle = '#2a2e28';
  cx.fillRect(0, 0, W, H);
  rx.fillStyle = '#888888';
  rx.fillRect(0, 0, W, H);
  bx.fillStyle = '#808080';
  bx.fillRect(0, 0, W, H);

  // Subtle machined longitudinal brush grain
  let seed = 42;
  const rnd = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 160; i++) {
    const y = rnd() * H;
    const shade = 36 + Math.floor(rnd() * 14);
    cx.fillStyle = `rgba(${shade}, ${shade + 3}, ${shade - 2}, 0.28)`;
    cx.fillRect(0, y, W, 1 + rnd() * 1.5);
    const rg = 115 + Math.floor(rnd() * 45);
    rx.fillStyle = `rgb(${rg},${rg},${rg})`;
    rx.fillRect(0, y, W, 1.5);
  }

  // Panel splice seams across arch
  cx.strokeStyle = 'rgba(12, 14, 13, 0.72)';
  cx.lineWidth = 2;
  bx.strokeStyle = '#202020';
  bx.lineWidth = 2;
  for (let x = 64; x < W; x += 128) {
    cx.beginPath();
    cx.moveTo(x, 0);
    cx.lineTo(x, H);
    cx.stroke();
    bx.beginPath();
    bx.moveTo(x, 0);
    bx.lineTo(x, H);
    bx.stroke();
  }

  // Countersunk machined flush rivets along both flanges
  const drawRivetRow = (ry: number): void => {
    for (let x = 10; x < W; x += 20) {
      cx.fillStyle = 'rgba(18, 20, 18, 0.85)';
      cx.beginPath();
      cx.arc(x, ry, 3.0, 0, Math.PI * 2);
      cx.fill();
      cx.fillStyle = 'rgba(72, 78, 70, 0.72)';
      cx.beginPath();
      cx.arc(x - 0.6, ry - 0.6, 1.8, 0, Math.PI * 2);
      cx.fill();

      rx.fillStyle = '#555555';
      rx.beginPath();
      rx.arc(x, ry, 2.5, 0, Math.PI * 2);
      rx.fill();

      bx.fillStyle = '#d4d4d4';
      bx.beginPath();
      bx.arc(x, ry, 2.2, 0, Math.PI * 2);
      bx.fill();
    }
  };
  drawRivetRow(22);
  drawRivetRow(H - 22);

  const finalize = (canvas: HTMLCanvasElement, srgb: boolean): THREE.CanvasTexture => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(3, 1);
    tex.anisotropy = 8;
    if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };

  return {
    map: finalize(cc, true),
    roughnessMap: finalize(rc, false),
    bumpMap: finalize(bc, false),
  };
}

/** High-DPI wet standby magnetic compass cylindrical drum texture (N 3 6 E 12 15 S 21 24 W 30 33). */
function createCompassDrumTexture(): THREE.CanvasTexture {
  const W = 1024;
  const H = 256;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;

  // Deep kerosene-damped matte black drum
  ctx.fillStyle = '#090b0d';
  ctx.fillRect(0, 0, W, H);

  // Subtle horizontal specular horizon band on drum cylinder
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, 'rgba(255,255,255,0.08)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.0)');
  grad.addColorStop(1, 'rgba(0,0,0,0.38)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // Crisp aviation white degree ticks every 5 deg, major ticks every 10 deg, bold labels every 30 deg
  ctx.strokeStyle = '#ffffff';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '800 66px "JetBrains Mono", ui-monospace, monospace';

  const baseLineY = H * 0.78;
  for (let deg = 0; deg < 360; deg += 5) {
    const x = (deg / 360) * W;
    const is30 = deg % 30 === 0;
    const is10 = deg % 10 === 0;
    const tickH = is30 ? 44 : is10 ? 30 : 16;
    ctx.lineWidth = is30 ? 5.5 : is10 ? 3.8 : 2.2;
    ctx.beginPath();
    ctx.moveTo(x, baseLineY);
    ctx.lineTo(x, baseLineY - tickH);
    ctx.stroke();

    if (is30) {
      const label =
        deg === 0
          ? 'N'
          : deg === 90
            ? 'E'
            : deg === 180
              ? 'S'
              : deg === 270
                ? 'W'
                : String(deg / 10);
      ctx.fillText(label, x, H * 0.35);
      // Wrap-around duplicate at x = W for seamless cylinder seam at 0/360
      if (deg === 0) ctx.fillText(label, W, H * 0.35);
    }
  }

  // Lower baseline rule
  ctx.strokeStyle = 'rgba(235, 245, 240, 0.75)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(0, baseLineY);
  ctx.lineTo(W, baseLineY);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 16;
  return tex;
}

/** Smoked bronze-amber tactical AoA / warning pod optic lens texture (exact Image 4 look). */
function createAoaPodTexture(): THREE.CanvasTexture {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;

  // Deep smoked bronze-amber glass gradient
  const grad = ctx.createRadialGradient(S * 0.42, S * 0.38, 12, S * 0.5, S * 0.5, S * 0.65);
  grad.addColorStop(0, '#9a6844');
  grad.addColorStop(0.55, '#6e452b');
  grad.addColorStop(1, '#321e13');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, S, S);

  // Subtle internal optical diffuser segments (3 horizontal zones)
  ctx.strokeStyle = 'rgba(20, 12, 8, 0.55)';
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(14, S * 0.33);
  ctx.lineTo(S - 14, S * 0.33);
  ctx.moveTo(14, S * 0.66);
  ctx.lineTo(S - 14, S * 0.66);
  ctx.stroke();

  // Inner metallic perimeter gasket
  ctx.strokeStyle = 'rgba(180, 145, 118, 0.40)';
  ctx.lineWidth = 6;
  ctx.strokeRect(8, 8, S - 16, S - 16);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/** Miniature green digital arch status display texture (upper-left arch, Image 4 detail). */
function createMiniStatusTexture(): THREE.CanvasTexture {
  const W = 256;
  const H = 128;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = '#0d1a14';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(90, 210, 150, 0.5)';
  ctx.lineWidth = 4;
  ctx.strokeRect(6, 6, W - 12, H - 12);
  ctx.fillStyle = '#68d99a';
  ctx.font = '700 40px "JetBrains Mono", ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('OK · 28V', W * 0.5, H * 0.52);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** High-contrast yellow-black diagonal hazard stripe texture for Pin 1 / Image 4 emergency handle. */
function createHazardStripeTexture(): THREE.CanvasTexture {
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  ctx.fillStyle = '#e5b822';
  ctx.fillRect(0, 0, S, S);
  ctx.fillStyle = '#141517';
  const step = 42;
  for (let i = -S; i < S * 2; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + step * 0.48, 0);
    ctx.lineTo(i + step * 0.48 - S, S);
    ctx.lineTo(i - S, S);
    ctx.closePath();
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 1);
  tex.anisotropy = 8;
  return tex;
}

/** Build a curved elliptical-arc structural beam sweeping from `startAng` to `endAng` (0 = right, PI/2 = top, PI = left). */
function buildArchTubeGeometry(
  rx: number,
  ry: number,
  tubeW: number,
  tubeD: number,
  startAng: number,
  endAng: number,
  segs = 56,
): THREE.BufferGeometry {
  // 8-point chamfered octagonal cross-section (inward/outward bevels catch grazing sunlight cleanly!)
  const hw = tubeW * 0.5;
  const hd = tubeD * 0.5;
  const profile: Array<[number, number]> = [
    [-hw, -hd * 0.55],
    [-hw * 0.62, -hd],
    [hw * 0.62, -hd],
    [hw, -hd * 0.55],
    [hw, hd * 0.55],
    [hw * 0.62, hd],
    [-hw * 0.62, hd],
    [-hw, hd * 0.55],
  ];
  const pLen = profile.length;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];

  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const a = startAng + (endAng - startAng) * t;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    // Point on centerline ellipse
    const cx = ca * (rx + hw);
    const cy = sa * (ry + hw);
    // Outward radial normal in XY plane
    const nx = ca / Math.max(0.01, rx);
    const ny = sa / Math.max(0.01, ry);
    const nLen = Math.hypot(nx, ny);
    const rnx = nx / nLen;
    const rny = ny / nLen;

    for (let j = 0; j <= pLen; j++) {
      const [pr, pz] = profile[j % pLen];
      pos.push(cx + rnx * pr, cy + rny * pr, pz);
      uv.push(t, j / pLen);
    }
  }

  const row = pLen + 1;
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < pLen; j++) {
      const a = i * row + j;
      const b = a + row;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

export class CockpitCanopyArch {
  public readonly group = new THREE.Group();
  public readonly airframeId: JetAirframeId;

  private readonly cal: ArchCalibration;
  private readonly compassDrum: THREE.Mesh;
  private readonly mirrorMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly aoaPodLensL: THREE.MeshStandardMaterial;
  private readonly aoaPodLensR: THREE.MeshStandardMaterial;
  private readonly leftSunRimMat: THREE.MeshBasicMaterial;
  private readonly rightSunRimMat: THREE.MeshBasicMaterial;
  private readonly scratchMat: THREE.ShaderMaterial;
  private readonly rightGrabHandleLocal = new THREE.Vector3();
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(airframeId: JetAirframeId) {
    this.airframeId = airframeId;
    this.cal = ARCH_CALIBRATIONS[airframeId] ?? ARCH_CALIBRATIONS.su30;
    this.group.name = `CockpitCanopyArch_${airframeId}`;
    this.group.position.set(this.cal.center[0], this.cal.center[1], this.cal.center[2]);
    this.group.rotation.x = this.cal.tiltX;

    const s = this.cal.fixtureScale;
    const track = <T extends { dispose(): void }>(d: T): T => {
      this.disposables.push(d);
      return d;
    };

    // --- Shared PBR Materials ---
    const metalTex = createRivetedMetalTextures();
    track(metalTex.map);
    track(metalTex.roughnessMap);
    track(metalTex.bumpMap);

    const archMetalMat = track(
      new THREE.MeshPhysicalMaterial({
        color: 0x3f453b,
        map: metalTex.map,
        roughnessMap: metalTex.roughnessMap,
        bumpMap: metalTex.bumpMap,
        bumpScale: 0.0028,
        metalness: 0.68,
        roughness: 0.36,
        clearcoat: 0.32,
        clearcoatRoughness: 0.38,
        envMapIntensity: 1.05,
      }),
    );

    const darkSlateMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x2d3339,
        metalness: 0.52,
        roughness: 0.44,
        envMapIntensity: 0.78,
      }),
    );

    const mirrorShellMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x16181a,
        metalness: 0.25,
        roughness: 0.62,
        envMapIntensity: 0.55,
      }),
    );

    const rubberMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x101213,
        metalness: 0.06,
        roughness: 0.9,
        envMapIntensity: 0.28,
      }),
    );

    const strutSteelMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x8e959c,
        metalness: 0.86,
        roughness: 0.28,
        envMapIntensity: 0.85,
      }),
    );

    const hazardTex = track(createHazardStripeTexture());
    const hazardMat = track(
      new THREE.MeshStandardMaterial({
        map: hazardTex,
        roughness: 0.58,
        metalness: 0.12,
        envMapIntensity: 0.45,
      }),
    );

    // --- 1. Main Curved Structural Canopy Arch (sweeping from -28 deg to 208 deg) ---
    const startAng = -0.48;
    const endAng = Math.PI + 0.48;
    const mainArchGeo = track(
      buildArchTubeGeometry(this.cal.rx, this.cal.ry, this.cal.tubeW, this.cal.tubeD, startAng, endAng, 60),
    );
    const mainArch = new THREE.Mesh(mainArchGeo, archMetalMat);
    mainArch.name = 'CanopyArchFrame';
    this.group.add(mainArch);

    // Inner dark pressure-seal rubber gasket lip framing the clear glass opening
    const gasketGeo = track(
      buildArchTubeGeometry(
        this.cal.rx - 0.008 * s,
        this.cal.ry - 0.008 * s,
        0.011 * s,
        this.cal.tubeD * 0.72,
        startAng,
        endAng,
        52,
      ),
    );
    const gasket = new THREE.Mesh(gasketGeo, rubberMat);
    gasket.position.z = 0.004 * s;
    this.group.add(gasket);

    // Braided wiring / canopy defogging conduit along upper-left inner channel (Image 4 detail)
    const loomGeo = track(
      buildArchTubeGeometry(
        this.cal.rx - 0.004 * s,
        this.cal.ry - 0.004 * s,
        0.0065 * s,
        0.0065 * s,
        Math.PI * 0.56,
        Math.PI * 0.94,
        24,
      ),
    );
    const loom = new THREE.Mesh(loomGeo, rubberMat);
    loom.position.z = 0.018 * s;
    this.group.add(loom);

    // Subtle sunlit grazing rim-specular on lower canopy sills (Image 4 lower-right sunlit sill!)
    // Arch itself uses physical clearcoat PBR metal specular rather than an artificial stripe
    this.leftSunRimMat = track(
      new THREE.MeshBasicMaterial({
        color: 0xffe4aa,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.rightSunRimMat = track(
      new THREE.MeshBasicMaterial({
        color: 0xffe4aa,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );

    // Lower left & right side canopy sill rails sweeping OUTWARD & down along outer cockpit coaming
    // (never intersecting the instrument panel / MFDs — catches golden sunlight along lower-right sill like Image 4!)
    const sillGeo = track(new THREE.BoxGeometry(0.024 * s, 0.020 * s, 0.28 * s));
    const sillHighlightGeo = track(new THREE.BoxGeometry(0.011 * s, 0.009 * s, 0.26 * s));
    for (const side of [-1, 1] as const) {
      const sill = new THREE.Mesh(sillGeo, archMetalMat);
      sill.position.set(side * (this.cal.rx + 0.015 * s), -0.175 * s, -0.11 * s);
      sill.rotation.y = side * -0.14;
      sill.rotation.x = 0.22;
      this.group.add(sill);

      const sillHi = new THREE.Mesh(sillHighlightGeo, side > 0 ? this.rightSunRimMat : this.leftSunRimMat);
      sillHi.position.set(side * (this.cal.rx + 0.003 * s), -0.163 * s, -0.11 * s);
      sillHi.rotation.y = side * -0.14;
      sillHi.rotation.x = 0.22;
      this.group.add(sillHi);
    }

    // --- 2. Three Live Rear-View Mirrors (Top-Center 12:00, Left 10:00, Right 2:00) ---
    const createMirrorMat = (name: string): THREE.MeshStandardMaterial => {
      const m = track(
        new THREE.MeshStandardMaterial({
          color: 0xdbe2e8,
          metalness: 0.98,
          roughness: 0.04,
          envMapIntensity: 1.2,
        }),
      );
      m.name = name;
      this.mirrorMaterials.push(m);
      // Immediately hook into active MirrorView if it already exists
      MirrorView.bindMaterialIfActive(m);
      return m;
    };

    // 2a. Top-Center Aerodynamic Mirror (12 o'clock, sleek matte cowl facing pilot cleanly)
    const centerMirrorGrp = new THREE.Group();
    centerMirrorGrp.position.set(0, this.cal.ry - 0.004 * s, 0.022 * s);
    centerMirrorGrp.rotation.x = 0.20;
    const cShellGeo = track(new THREE.BoxGeometry(0.098 * s, 0.026 * s, 0.024 * s));
    const cShell = new THREE.Mesh(cShellGeo, mirrorShellMat);
    cShell.position.z = -0.011 * s;
    const cHood = new THREE.Mesh(track(new THREE.CapsuleGeometry(0.014 * s, 0.078 * s, 6, 12)), mirrorShellMat);
    cHood.rotation.z = Math.PI * 0.5;
    cHood.scale.set(1.0, 0.62, 0.88);
    cHood.position.set(0, 0.008 * s, -0.010 * s);
    const cStem = new THREE.Mesh(track(new THREE.CylinderGeometry(0.004 * s, 0.005 * s, 0.022 * s, 8)), strutSteelMat);
    cStem.position.set(0, 0.018 * s, -0.012 * s);
    const cFace = new THREE.Mesh(
      track(new THREE.PlaneGeometry(0.088 * s, 0.019 * s)),
      createMirrorMat('dynamic_mirror_center'),
    );
    cFace.position.z = 0.0018 * s;
    centerMirrorGrp.add(cShell, cHood, cStem, cFace);
    this.group.add(centerMirrorGrp);

    // 2b. Left & Right Sculpted Side Canopy Mirrors (~10 o'clock & ~2 o'clock, flush recessed bevels, zero z-fighting)
    for (const side of [-1, 1] as const) {
      const ang = side < 0 ? Math.PI - 0.56 : 0.56;
      const mx = Math.cos(ang) * (this.cal.rx - 0.004 * s);
      const my = Math.sin(ang) * (this.cal.ry - 0.004 * s);
      const sideGrp = new THREE.Group();
      sideGrp.position.set(mx, my, 0.024 * s);
      sideGrp.rotation.z = side * -0.96;
      sideGrp.rotation.y = side * -0.36;
      sideGrp.rotation.x = 0.14;

      const sShellGeo = track(new THREE.BoxGeometry(0.106 * s, 0.027 * s, 0.022 * s));
      const sShell = new THREE.Mesh(sShellGeo, mirrorShellMat);
      sShell.position.z = -0.011 * s;

      // Sculpted aerodynamic cowl back behind mirror housing (Image 4 silhouette)
      const sBack = new THREE.Mesh(track(new THREE.CapsuleGeometry(0.015 * s, 0.082 * s, 6, 12)), mirrorShellMat);
      sBack.rotation.z = Math.PI * 0.5;
      sBack.scale.set(1.0, 0.72, 0.85);
      sBack.position.set(0, 0.005 * s, -0.016 * s);

      const sFace = new THREE.Mesh(
        track(new THREE.PlaneGeometry(0.094 * s, 0.019 * s)),
        createMirrorMat(side < 0 ? 'dynamic_mirror_left' : 'dynamic_mirror_right'),
      );
      sFace.position.z = 0.0015 * s;

      // Thin metallic adjustment strut rod visible below side mirror (Image 4 detail)
      const rod = new THREE.Mesh(
        track(new THREE.CylinderGeometry(0.0020 * s, 0.0020 * s, 0.036 * s, 6)),
        strutSteelMat,
      );
      rod.position.set(side * 0.026 * s, -0.016 * s, -0.006 * s);
      rod.rotation.z = side * 0.62;

      sideGrp.add(sShell, sBack, sFace, rod);
      this.group.add(sideGrp);
    }

    // --- 3. Upper-Right Live Rotating Wet Standby Magnetic Compass (~1:00, Image 4) ---
    const compassAng = Math.PI * 0.5 - 0.36;
    const compGrp = new THREE.Group();
    compGrp.position.set(
      Math.cos(compassAng) * (this.cal.rx - 0.002 * s),
      Math.sin(compassAng) * (this.cal.ry - 0.004 * s),
      0.022 * s,
    );
    // Aim squarely toward pilot eye
    compGrp.rotation.set(0.24, -0.26, -0.06);

    // Beveled dark grey-anodized square instrument box
    const compBox = new THREE.Mesh(track(new THREE.BoxGeometry(0.056 * s, 0.056 * s, 0.036 * s)), darkSlateMat);
    compBox.position.z = -0.024 * s;
    // Recessed matte black aperture ring framing the circular compass window
    const compAperture = new THREE.Mesh(
      track(new THREE.RingGeometry(0.0185 * s, 0.027 * s, 28)),
      darkSlateMat,
    );
    compAperture.position.z = 0.009 * s;
    const compRim = new THREE.Mesh(
      track(new THREE.TorusGeometry(0.0205 * s, 0.0036 * s, 10, 28)),
      rubberMat,
    );
    compRim.position.z = 0.010 * s;

    // Rotating kerosene-damped compass card cylinder: front face sits right at z = +0.0075 inside bezel
    const drumTex = track(createCompassDrumTexture());
    const drumMat = track(
      new THREE.MeshBasicMaterial({
        map: drumTex,
        toneMapped: false,
      }),
    );
    const drumGeo = track(new THREE.CylinderGeometry(0.0185 * s, 0.0185 * s, 0.022 * s, 40, 1, true));
    this.compassDrum = new THREE.Mesh(drumGeo, drumMat);
    this.compassDrum.position.z = -0.011 * s;
    this.compassDrum.name = 'StandbyWetCompassDrum';

    // Dark interior cavity backing BEHIND the drum
    const compBacking = new THREE.Mesh(
      track(new THREE.CircleGeometry(0.020 * s, 24)),
      track(new THREE.MeshBasicMaterial({ color: 0x050607 })),
    );
    compBacking.position.z = -0.030 * s;

    // Fixed crisp vertical white lubber line across center of compass window
    const lubberMat = track(new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }));
    const lubber = new THREE.Mesh(track(new THREE.BoxGeometry(0.0014 * s, 0.034 * s, 0.001 * s)), lubberMat);
    lubber.position.z = 0.0115 * s;

    // Subtle anti-reflective glass lens (does not wash out white compass numerals!)
    const compGlass = new THREE.Mesh(
      track(new THREE.CircleGeometry(0.0195 * s, 24)),
      track(
        new THREE.MeshBasicMaterial({
          color: 0xc8e4ff,
          transparent: true,
          opacity: 0.055,
          depthWrite: false,
        }),
      ),
    );
    compGlass.position.z = 0.012 * s;

    compGrp.add(compBox, compBacking, this.compassDrum, compAperture, compRim, lubber, compGlass);
    this.group.add(compGrp);

    // --- 4. Twin Angled Rectangular AoA / Warning Indicator Pods (~10:45 & ~1:35, Image 4) ---
    const aoaTex = track(createAoaPodTexture());
    this.aoaPodLensL = track(
      new THREE.MeshStandardMaterial({
        map: aoaTex,
        color: 0xffffff,
        emissive: 0x5c361a,
        emissiveIntensity: 0.32,
        roughness: 0.24,
        metalness: 0.18,
      }),
    );
    this.aoaPodLensR = track(
      new THREE.MeshStandardMaterial({
        map: aoaTex,
        color: 0xffffff,
        emissive: 0x5c361a,
        emissiveIntensity: 0.32,
        roughness: 0.24,
        metalness: 0.18,
      }),
    );
    const podConfigs: Array<{ ang: number; side: -1 | 1; lensMat: THREE.MeshStandardMaterial }> = [
      { ang: Math.PI - 0.96, side: -1, lensMat: this.aoaPodLensL },
      { ang: 0.96, side: 1, lensMat: this.aoaPodLensR },
    ];
    const podBoxGeo = track(new THREE.BoxGeometry(0.048 * s, 0.042 * s, 0.044 * s));
    const podBezelH = track(new THREE.BoxGeometry(0.048 * s, 0.005 * s, 0.008 * s));
    const podBezelV = track(new THREE.BoxGeometry(0.005 * s, 0.042 * s, 0.008 * s));
    const podLensGeo = track(new THREE.PlaneGeometry(0.036 * s, 0.030 * s));
    for (const cfg of podConfigs) {
      const pod = new THREE.Group();
      pod.position.set(
        Math.cos(cfg.ang) * (this.cal.rx + 0.005 * s),
        Math.sin(cfg.ang) * (this.cal.ry + 0.005 * s),
        0.020 * s,
      );
      pod.rotation.set(0.24, cfg.side * -0.34, cfg.side * -0.52);
      const housing = new THREE.Mesh(podBoxGeo, darkSlateMat);
      housing.position.z = -0.015 * s;
      const lens = new THREE.Mesh(podLensGeo, cfg.lensMat);
      lens.position.z = 0.0075 * s;
      // Recessed hood shroud lips around all 4 edges (exact Image 4 shadowbox look!)
      const lipT = new THREE.Mesh(podBezelH, darkSlateMat);
      lipT.position.set(0, 0.0185 * s, 0.010 * s);
      const lipB = new THREE.Mesh(podBezelH, darkSlateMat);
      lipB.position.set(0, -0.0185 * s, 0.010 * s);
      const lipL = new THREE.Mesh(podBezelV, darkSlateMat);
      lipL.position.set(-0.0215 * s, 0, 0.010 * s);
      const lipR = new THREE.Mesh(podBezelV, darkSlateMat);
      lipR.position.set(0.0215 * s, 0, 0.010 * s);
      pod.add(housing, lens, lipT, lipB, lipL, lipR);
      this.group.add(pod);
    }

    // Small rectangular green status readout box on upper-left arch just inside left AoA pod (Image 4!)
    const miniAng = Math.PI - 1.24;
    const miniGrp = new THREE.Group();
    miniGrp.position.set(
      Math.cos(miniAng) * (this.cal.rx - 0.002 * s),
      Math.sin(miniAng) * (this.cal.ry - 0.002 * s),
      0.018 * s,
    );
    miniGrp.rotation.set(0.24, 0.22, 0.24);
    const miniBox = new THREE.Mesh(track(new THREE.BoxGeometry(0.036 * s, 0.022 * s, 0.022 * s)), darkSlateMat);
    const miniTex = track(createMiniStatusTexture());
    const miniFace = new THREE.Mesh(
      track(new THREE.PlaneGeometry(0.028 * s, 0.015 * s)),
      track(new THREE.MeshBasicMaterial({ map: miniTex, toneMapped: false })),
    );
    miniFace.position.z = 0.0115 * s;
    miniGrp.add(miniBox, miniFace);
    this.group.add(miniGrp);

    // --- 5. Twin Ergonomic Matte-Black Canopy Grab Handles (~8:00 & ~4:00, Image 4 & Pin 1) ---
    const handleCurve = (side: -1 | 1): THREE.CatmullRomCurve3 =>
      new THREE.CatmullRomCurve3([
        new THREE.Vector3(0, 0.068 * s, -0.004 * s),
        new THREE.Vector3(side * -0.016 * s, 0.044 * s, 0.026 * s),
        new THREE.Vector3(side * -0.018 * s, -0.038 * s, 0.028 * s),
        new THREE.Vector3(0, -0.066 * s, -0.004 * s),
      ]);
    const bracketGeo = track(new THREE.BoxGeometry(0.018 * s, 0.016 * s, 0.016 * s));

    for (const side of [-1, 1] as const) {
      const hGrp = new THREE.Group();
      const hx = side * (this.cal.rx - 0.004 * s);
      const hy = -0.105 * s;
      const hz = 0.024 * s;
      hGrp.position.set(hx, hy, hz);
      hGrp.rotation.z = side * 0.14;
      hGrp.rotation.y = side * -0.22;

      const tubeGeo = track(new THREE.TubeGeometry(handleCurve(side), 18, 0.0085 * s, 10, false));
      const tube = new THREE.Mesh(tubeGeo, rubberMat);
      const brkTop = new THREE.Mesh(bracketGeo, darkSlateMat);
      brkTop.position.set(0, 0.068 * s, -0.006 * s);
      const brkBot = new THREE.Mesh(bracketGeo, darkSlateMat);
      brkBot.position.set(0, -0.066 * s, -0.006 * s);
      hGrp.add(tube, brkTop, brkBot);
      this.group.add(hGrp);

      if (side === 1) {
        // Store world-in-jet local coordinates of the right grab handle grip midpoint for PilotHands
        this.rightGrabHandleLocal.set(
          this.cal.center[0] + hx - 0.016 * s,
          this.cal.center[1] + hy,
          this.cal.center[2] + hz + 0.025 * s,
        );
      }
    }

    // --- 6. Yellow-Black Hazard-Striped Emergency Pull Handle (lower-left glare-shield edge, Pin 1 & Image 4) ---
    const pullCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.022 * s, 0.022 * s, 0),
      new THREE.Vector3(0, 0.004 * s, 0.022 * s),
      new THREE.Vector3(0.018 * s, -0.024 * s, 0.004 * s),
    ]);
    const pullGeo = track(new THREE.TubeGeometry(pullCurve, 14, 0.0068 * s, 8, false));
    const pullHandle = new THREE.Mesh(pullGeo, hazardMat);
    pullHandle.position.set(-this.cal.rx * 0.62, -0.175 * s, -0.08 * s);
    pullHandle.rotation.y = 0.35;
    pullHandle.name = 'EmergencyPullHandle';
    this.group.add(pullHandle);

    // --- 7. Thin Curved Canopy-Glass Backlit Micro-Scratch & Condensation Overlay (Pin 2) ---
    this.scratchMat = track(
      new THREE.ShaderMaterial({
        uniforms: {
          uSun: { value: new THREE.Vector3(0.5, 0.4, 0) },
          uMoisture: { value: 0 },
          uTime: { value: 0 },
        },
        vertexShader: CANOPY_SCRATCH_VERT,
        fragmentShader: CANOPY_SCRATCH_FRAG,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest: false,
        side: THREE.DoubleSide,
      }),
    );
    const domeGeo = track(
      new THREE.SphereGeometry(
        Math.max(this.cal.rx, this.cal.ry) * 1.12,
        24,
        16,
        Math.PI * 0.16,
        Math.PI * 0.68,
        Math.PI * 0.18,
        Math.PI * 0.56,
      ),
    );
    // Orient concave interior toward pilot
    domeGeo.rotateY(Math.PI);
    const dome = new THREE.Mesh(domeGeo, this.scratchMat);
    dome.position.set(0, 0.02 * s, 0.12 * s);
    dome.renderOrder = 18;
    dome.name = 'CanopyScratchGlass';
    this.group.add(dome);

    this.group.traverse((o) => {
      o.frustumCulled = false;
    });
    this.group.visible = false;
  }

  /** Jet-local coordinates of the right canopy grab handle (target for PilotHands ground takeoff gesture). */
  public getRightGrabHandleLocal(out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.rightGrabHandleLocal);
  }

  /** All 3 live rear-view mirror materials (`dynamic_mirror_*`) for MirrorView integration. */
  public getMirrorMaterials(): readonly THREE.MeshStandardMaterial[] {
    return this.mirrorMaterials;
  }

  /** Update rotating compass, sunlit rim specular, AoA warning pods, and canopy micro-scratches. */
  public update(state: CockpitCanopyArchState): void {
    this.group.visible = state.visible;
    if (!state.visible) return;

    // 1. Live rotating wet standby magnetic compass (headingDeg in [0..360))
    const hdg = Number.isFinite(state.headingDeg) ? state.headingDeg : 0;
    // Cylinder UV u=0 starts at +Z or -Z depending on Three.js CylinderGeometry seam (thetaStart=0 at +Z):
    // Rotating around Y brings current headingDeg directly behind the vertical white lubber line!
    this.compassDrum.rotation.y = THREE.MathUtils.degToRad(hdg);

    // 2. Dynamic sunlit grazing specular rim on left vs right arch & lower sill (Image 4 lower-right gleam)
    const sunX = THREE.MathUtils.clamp(state.sunNdcX ?? 0.5, -1.5, 1.5);
    const sunY = THREE.MathUtils.clamp(state.sunNdcY ?? 0.35, -1.5, 1.5);
    const sunK = THREE.MathUtils.clamp(state.sunStrength ?? 0, 0, 1);
    const rightCatch = THREE.MathUtils.clamp(sunX * 0.65 + 0.45, 0, 1) * sunK;
    const leftCatch = THREE.MathUtils.clamp(-sunX * 0.65 + 0.45, 0, 1) * sunK;
    this.rightSunRimMat.opacity = rightCatch * 0.72;
    this.leftSunRimMat.opacity = leftCatch * 0.72;

    // 3. Twin AoA / warning indicator pods subtle glow response
    const aoa = state.aoaDeg ?? 0;
    const highAoa = aoa > 15;
    const blink = Math.floor((state.timeSec ?? 0) * 5) % 2 === 0;
    this.aoaPodLensL.emissiveIntensity = highAoa ? (blink ? 1.35 : 0.65) : 0.42;
    this.aoaPodLensL.emissive.setHex(highAoa ? 0xff7722 : 0x6b3b18);
    this.aoaPodLensR.emissiveIntensity = state.cautionActive ? (blink ? 1.45 : 0.65) : 0.42;
    this.aoaPodLensR.emissive.setHex(state.cautionActive ? 0xffaa22 : 0x6b3b18);

    // 4. Backlit canopy micro-scratches & cloud condensation arcs (Pin 2)
    (this.scratchMat.uniforms.uSun.value as THREE.Vector3).set(sunX, sunY, sunK);
    this.scratchMat.uniforms.uMoisture.value = THREE.MathUtils.clamp(state.cloudMoisture ?? 0, 0, 1);
    this.scratchMat.uniforms.uTime.value = state.timeSec ?? 0;
  }

  public dispose(): void {
    this.group.removeFromParent();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.mirrorMaterials.length = 0;
  }
}
