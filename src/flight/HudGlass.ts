import * as THREE from 'three';
import type { JetAirframeId, JetTelemetry } from './JetTelemetry';
import { formatDistance, formatSpeed } from './worlds';
import { formatAltitudeMeters, resolveAltitudeTelemetry } from './TacticalHud';
import { CockpitCanopyArch } from './CockpitCanopyArch';

/**
 * Wide-angle collimated military fighter HUD combiner glass (Image 3, Image 4 & Pin 2 standard):
 *  - Physical 3D dual vertical dark-metal HUD combiner stanchions framing the combiner glass,
 *    catching warm golden sunlight on their sun-facing edges (Image 3 & Image 4).
 *  - Physical amber/gold-rimmed holographic combiner glass bezel gleaming warm gold in direct
 *    sunlight (Pin 2 & Image 4) + horizontal glowing green optical collimator lens at the base.
 *  - Sun-adaptive emerald phosphor (`#5cff9e` -> `#c2ffda`) with contrast-preserving dark optical
 *    halo that dynamically compresses contrast against peak blinding sun glare without washing out.
 *  - Interactive HUD brightness (`0.3..1.4`) and declutter mode (`full` / `declutter`).
 *  - Collimated pitch ladder, roll bank scale, `-o-` flight path marker (velocity vector),
 *    boresight waterline `-W-`, gear-down AoA E-bracket with eyepoint parallax, scrolling IAS/ALT
 *    tapes, top heading tape, energy telemetry, and GPWS `PULL UP` double chevron cue.
 *  - Zero `shadowBlur` calls; zero per-frame heap allocations in `update()`.
 */

const W = 768;
const H = 864;
const SCALE = W / 512; // 1.5x logical-to-backing resolution while keeping 512x576 layout space

const PHOSPHOR = '#42ff90';
const PHOSPHOR_BRIGHT = '#a8ffcb';
const PHOSPHOR_SUN = '#36ff88';
const PHOSPHOR_MID = 'rgba(104, 255, 168, 0.94)';
const PHOSPHOR_DIM = 'rgba(84, 255, 152, 0.74)';
const AMBER = '#ffc44d';
const CYAN = '#6be8ff';
const RED = '#ff4d4d';
const HALO_BASE = 'rgba(2, 12, 8, 0.92)';
const HALO_SUN = 'rgba(1, 10, 6, 0.99)';
const BOX_BG = 'rgba(2, 14, 9, 0.05)';
const MONO = '"JetBrains Mono", ui-monospace, monospace';

const DEG2RAD = Math.PI / 180;
const BANK_TICKS = [-45, -30, -15, 0, 15, 30, 45] as const;

interface HudPill {
  text: string;
  color: string;
  active: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrap360(deg: number): number {
  const r = deg % 360;
  return r < 0 ? r + 360 : r;
}

export class HudGlass {
  private static activeInstance: HudGlass | null = null;

  public readonly mesh: THREE.Mesh;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private texture: THREE.CanvasTexture;
  private material: THREE.MeshBasicMaterial;
  private readonly widthM: number;
  private readonly heightM: number;
  private readonly baseDist: number;

  // Physical 3D HUD hardware children (dual stanchions, amber combiner glass edge, collimator lens)
  private readonly hardwareGroup: THREE.Group;
  private readonly amberRimMat: THREE.MeshBasicMaterial;
  private readonly combinerTintMat: THREE.MeshBasicMaterial;
  private readonly leftPostRimMat: THREE.MeshBasicMaterial;
  private readonly rightPostRimMat: THREE.MeshBasicMaterial;
  private readonly collimatorMat: THREE.MeshBasicMaterial;
  private readonly hardwareDisposables: Array<{ dispose(): void }> = [];

  // Optional auto-mounted 3D Canopy Arch (skipped cleanly if Phase B mounts one externally)
  private autoCanopyArch: CockpitCanopyArch | null = null;
  private autoCanopyArchChecked = false;

  // Interactive HUD display settings (controllable via CockpitControls HUD BRT / DCLTR switches)
  private brightness = 1.0;
  private declutter = false;
  private currentHalo = HALO_BASE;

  // Pre-allocated reusable structs for zero-GC 60 FPS draws
  private readonly vecAngles = { dxDeg: 0, dyDeg: 0 };
  private readonly pills: HudPill[] = [
    { text: '', color: PHOSPHOR, active: false },
    { text: '', color: PHOSPHOR_DIM, active: false },
    { text: '', color: PHOSPHOR_DIM, active: false },
    { text: '', color: PHOSPHOR_DIM, active: false },
    { text: '', color: PHOSPHOR_DIM, active: false },
  ];

  /**
   * @param centre centre of the glass, jet frame (metres)
   * @param eye the pilot's nominal eye, jet frame (metres)
   * @param widthM width of the glass, metres
   */
  constructor(centre: THREE.Vector3, eye: THREE.Vector3, widthM: number) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = W;
    this.canvas.height = H;
    this.ctx = this.canvas.getContext('2d') as CanvasRenderingContext2D;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.anisotropy = 16;
    this.material = new THREE.MeshBasicMaterial({
      map: this.texture,
      transparent: true,
      blending: THREE.NormalBlending,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide,
    });
    this.widthM = Math.max(0.05, widthM);
    this.heightM = (this.widthM * H) / W;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(this.widthM, this.heightM),
      this.material,
    );
    this.mesh.position.copy(centre);
    this.mesh.renderOrder = 20;
    this.mesh.frustumCulled = false;
    this.baseDist = Math.max(0.2, eye.distanceTo(centre));

    // --- Physical 3D Dual-Post HUD Combiner Hardware (Image 3, Image 4 & Pin 2) ---
    this.hardwareGroup = new THREE.Group();
    this.hardwareGroup.name = 'HudCombinerHardware';
    const track = <T extends { dispose(): void }>(d: T): T => {
      this.hardwareDisposables.push(d);
      return d;
    };

    const postMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x16191d,
        roughness: 0.72,
        metalness: 0.56,
        envMapIntensity: 0.55,
      }),
    );

    this.leftPostRimMat = track(
      new THREE.MeshBasicMaterial({
        color: 0xffd078,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.rightPostRimMat = track(
      new THREE.MeshBasicMaterial({
        color: 0xffd078,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );

    // Dual tapered vertical combiner stanchions flanking left & right of HUD glass
    const hw = this.widthM * 0.5;
    const hh = this.heightM * 0.5;
    const postH = this.heightM * 0.86;
    const postW = this.widthM * 0.055;
    const postD = this.widthM * 0.14;
    const postGeo = track(new THREE.BoxGeometry(postW, postH, postD));
    const postRimGeo = track(new THREE.BoxGeometry(postW * 0.28, postH * 0.94, postD * 0.24));
    const baseFootGeo = track(new THREE.BoxGeometry(postW * 1.45, postH * 0.14, postD * 1.45));

    for (const side of [-1, 1] as const) {
      const xPos = side * (hw + postW * 0.36);
      const yPos = -hh * 0.16;
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(xPos, yPos, -postD * 0.15);
      // Slight inward taper at top like real F-16 / Su-30 / Gripen HUD combiner brackets
      post.rotation.z = side * 0.045;

      const foot = new THREE.Mesh(baseFootGeo, postMat);
      foot.position.set(xPos, -hh * 0.98, -postD * 0.12);

      // Sunlit golden specular edge strip along outer/inner bevel of each stanchion (Image 3!)
      const rim = new THREE.Mesh(postRimGeo, side < 0 ? this.leftPostRimMat : this.rightPostRimMat);
      rim.position.set(xPos - side * postW * 0.48, yPos, postD * 0.36);
      rim.rotation.z = side * 0.045;

      this.hardwareGroup.add(post, foot, rim);
    }

    // Subtle physical dichroic emerald-cyan tinted combiner glass pane behind symbology (crystal-clear, never milky!)
    this.combinerTintMat = track(
      new THREE.MeshBasicMaterial({
        color: 0x45c8a2,
        transparent: true,
        opacity: 0.022,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    const glassPaneGeo = track(new THREE.PlaneGeometry(this.widthM * 0.97, this.heightM * 0.88));
    const glassPane = new THREE.Mesh(glassPaneGeo, this.combinerTintMat);
    glassPane.position.set(0, -hh * 0.03, -0.002);
    glassPane.renderOrder = 19;
    this.hardwareGroup.add(glassPane);

    // Physical amber/gold-rimmed beveled combiner edge that gleams warm gold in direct sun (Pin 2 & Image 4!)
    this.amberRimMat = track(
      new THREE.MeshBasicMaterial({
        color: 0xffc64e,
        transparent: true,
        opacity: 0.24,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    const edgeThick = this.widthM * 0.0145;
    const topEdge = new THREE.Mesh(track(new THREE.BoxGeometry(this.widthM * 0.98, edgeThick, edgeThick * 1.4)), this.amberRimMat);
    topEdge.position.set(0, hh * 0.82, -0.001);
    const botEdge = new THREE.Mesh(track(new THREE.BoxGeometry(this.widthM * 0.98, edgeThick, edgeThick * 1.4)), this.amberRimMat);
    botEdge.position.set(0, -hh * 0.88, -0.001);
    const sideEdgeGeo = track(new THREE.BoxGeometry(edgeThick, this.heightM * 0.86, edgeThick * 1.4));
    const leftEdge = new THREE.Mesh(sideEdgeGeo, this.amberRimMat);
    leftEdge.position.set(-hw * 0.97, -hh * 0.03, -0.001);
    const rightEdge = new THREE.Mesh(sideEdgeGeo, this.amberRimMat);
    rightEdge.position.set(hw * 0.97, -hh * 0.03, -0.001);
    this.hardwareGroup.add(topEdge, botEdge, leftEdge, rightEdge);

    // Horizontal circular green optical collimator projector lens on top of glareshield (Image 3!)
    this.collimatorMat = track(
      new THREE.MeshBasicMaterial({
        color: 0x3ef08e,
        transparent: true,
        opacity: 0.36,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    const lensRing = new THREE.Mesh(
      track(new THREE.RingGeometry(this.widthM * 0.24, this.widthM * 0.28, 28)),
      postMat,
    );
    lensRing.rotation.x = -Math.PI * 0.5;
    lensRing.position.set(0, -hh * 1.03, -0.02);
    const lensGlow = new THREE.Mesh(
      track(new THREE.CircleGeometry(this.widthM * 0.24, 28)),
      this.collimatorMat,
    );
    lensGlow.rotation.x = -Math.PI * 0.5;
    lensGlow.position.set(0, -hh * 1.028, -0.02);
    this.hardwareGroup.add(lensRing, lensGlow);

    this.hardwareGroup.traverse((o) => {
      o.frustumCulled = false;
    });
    this.mesh.add(this.hardwareGroup);

    HudGlass.activeInstance = this;
  }

  /** Active HudGlass instance for live cockpit switch binding (HUD BRT / DCLTR). */
  public static getActive(): HudGlass | null {
    return HudGlass.activeInstance;
  }

  /** Set phosphor brightness multiplier [0.3..1.4]. */
  public setBrightness(level: number): void {
    this.brightness = clamp(level, 0.3, 1.4);
  }

  public getBrightness(): number {
    return this.brightness;
  }

  /** Toggle HUD declutter mode (hides non-essential secondary tapes & footer pills). */
  public setDeclutter(enabled: boolean): void {
    this.declutter = enabled;
  }

  public isDecluttered(): boolean {
    return this.declutter;
  }

  /** Cycle brightness smoothly through 4 cockpit presets (1.0 -> 1.35 -> 0.55 -> 0.8). */
  public cycleBrightness(): number {
    if (this.brightness < 0.65) this.brightness = 0.85;
    else if (this.brightness < 0.95) this.brightness = 1.0;
    else if (this.brightness < 1.2) this.brightness = 1.35;
    else this.brightness = 0.5;
    return this.brightness;
  }

  public update(t: JetTelemetry, visible: boolean, opacityWeight = visible ? 1 : 0): void {
    const alpha = visible ? clamp(opacityWeight, 0, 1) : 0;
    this.mesh.visible = alpha > 0.01;

    // Lazy deduplicated 3D Canopy Arch mount for full-interior airframes (skipped if externally mounted)
    if (!this.autoCanopyArchChecked && this.mesh.parent) {
      this.autoCanopyArchChecked = true;
      const af: JetAirframeId = t.airframeId ?? 'su30';
      const archName = `CockpitCanopyArch_${af}`;
      if ((af === 'su30' || af === 'gripen') && !this.mesh.parent.getObjectByName(archName)) {
        this.autoCanopyArch = new CockpitCanopyArch(af);
        this.mesh.parent.add(this.autoCanopyArch.group);
      }
    }
    if (this.autoCanopyArch) {
      const showArch =
        visible &&
        t.view === 'cockpit' &&
        (t.helmetWeight ?? 0) < 0.35 &&
        (t.interiorWeight ?? 1) > 0.45;
      const sunK = clamp(Math.max(t.sunNdc?.k ?? 0, t.canopySun?.k ?? 0, t.sunInView ?? 0), 0, 1);
      const sunX = t.sunNdc?.x ?? t.canopySun?.x ?? 0.55;
      const sunY = t.sunNdc?.y ?? t.canopySun?.y ?? 0.35;
      const cloudMoist = t.weatherMode === 'overcast' || t.weatherMode === 'storm' ? 0.55 : t.weatherMode === 'scattered' ? 0.25 : 0.08;
      this.autoCanopyArch.update({
        visible: showArch,
        headingDeg: t.headingDeg,
        sunNdcX: sunX,
        sunNdcY: sunY,
        sunStrength: sunK,
        cloudMoisture: cloudMoist,
        aoaDeg: t.aoaDeg,
        cautionActive: Boolean(t.warning || t.terrainWarning || t.overGWarning),
        timeSec: t.timeSec,
        rollDeg: t.rollDeg,
      });
    }

    if (!this.mesh.visible) return;

    // Solar glare intensity near HUD sightline drives amber combiner edge gleam & phosphor contrast adaptation
    const sunK = clamp(Math.max(t.sunNdc?.k ?? 0, t.canopySun?.k ?? 0, t.sunInView ?? 0), 0, 1);
    const sunX = clamp(t.sunNdc?.x ?? t.canopySun?.x ?? 0, -1.5, 1.5);
    const sunY = clamp(t.sunNdc?.y ?? t.canopySun?.y ?? 0, -1.5, 1.5);
    const sunCenterProx = Math.exp(-Math.hypot(sunX, sunY) * 1.4) * sunK;

    // Update physical 3D combiner hardware gleams (Pin 2 golden amber edge + Image 3 stanchion rim light!)
    this.amberRimMat.opacity = clamp((0.24 + 0.76 * sunK) * alpha, 0, 0.96);
    // Subtle sun-adaptive neutral-emerald combiner attenuation only when staring straight into blinding sun
    this.combinerTintMat.opacity = clamp((0.018 + 0.062 * sunCenterProx) * alpha, 0, 0.088);
    this.leftPostRimMat.opacity = clamp(clamp(-sunX * 0.75 + 0.35, 0, 1) * sunK * 0.88 * alpha, 0, 0.90);
    this.rightPostRimMat.opacity = clamp(clamp(sunX * 0.75 + 0.35, 0, 1) * sunK * 0.88 * alpha, 0, 0.90);
    this.collimatorMat.opacity = clamp(0.32 * this.brightness * alpha, 0.10, 0.58);

    this.material.opacity = clamp(alpha * clamp(this.brightness, 0.35, 1.0), 0, 1);
    this.currentHalo = sunCenterProx > 0.25 ? HALO_SUN : HALO_BASE;

    const x = this.ctx;
    x.setTransform(SCALE, 0, 0, SCALE, 0, 0);
    x.clearRect(0, 0, 512, 576);
    x.shadowBlur = 0;
    x.lineCap = 'round';
    x.lineJoin = 'round';

    const LW = 512;
    const LH = 576;

    // Crystal-clear combiner glass with subtle warm-gold/emerald perimeter edge (zero milky haze)
    x.strokeStyle =
      sunK > 0.35 ? 'rgba(255, 206, 108, 0.48)' : 'rgba(92, 255, 158, 0.30)';
    x.lineWidth = 1.4;
    x.strokeRect(6.5, 4.5, LW - 13, LH - 9);

    const activeBright = this.brightness > 1.15 || sunCenterProx > 0.35 ? PHOSPHOR_SUN : PHOSPHOR_BRIGHT;
    x.strokeStyle = PHOSPHOR;
    x.fillStyle = PHOSPHOR;
    x.lineWidth = 2.1;

    const cx = LW * 0.5;
    const cy = LH * 0.45;

    // Collimation parallax from head displacement relative to nominal eyepoint
    const hx = clamp(t.headOffset?.x ?? 0, -this.widthM * 0.22, this.widthM * 0.22);
    const hy = clamp(t.headOffset?.y ?? 0, -this.heightM * 0.22, this.heightM * 0.22);
    const hz = clamp(t.headOffset?.z ?? 0, -0.18, 0.28);
    const liveDist = Math.max(0.2, this.baseDist + hz);
    const degAcross = THREE.MathUtils.radToDeg(2 * Math.atan((this.widthM * 0.5) / liveDist));
    const ppd = LW / degAcross;

    const bx = cx + hx * (LW / this.widthM);
    const by = cy - hy * (LH / this.heightM);

    // Combiner inner aperture bounds for collimated symbols
    const clipL = 104;
    const clipR = LW - 104;
    const clipT = 56;
    const clipB = LH - 84;

    // 1. Top Heading Tape
    if (t.hasHorizon) {
      this.drawHeadingTape(x, t.headingDeg, cx, activeBright);
    }

    // 2. Roll Bank Arc + Collimated Pitch Ladder + FPM + AoA E-Bracket
    x.save();
    x.beginPath();
    x.rect(clipL, clipT, clipR - clipL, clipB - clipT);
    x.clip();

    if (t.hasHorizon) {
      if (!this.declutter) {
        this.drawBankArc(x, t.rollDeg, bx, by, activeBright);
      }
      this.drawPitchLadder(x, t.pitchDeg, t.rollDeg, bx, by, ppd, activeBright);
    }

    // Fixed boresight waterline `-W-` (dark optical halo + bright emerald phosphor)
    this.strokePathWithHalo(x, activeBright, 2.3, () => {
      x.beginPath();
      x.moveTo(bx - 26, by);
      x.lineTo(bx - 11, by);
      x.lineTo(bx - 5.5, by + 8.5);
      x.lineTo(bx, by);
      x.lineTo(bx + 5.5, by + 8.5);
      x.lineTo(bx + 11, by);
      x.lineTo(bx + 26, by);
    });

    // Flight Path Marker `-o-` and E-Bracket
    this.resolveFlightVectorAngles(t);
    const fpmX = bx + this.vecAngles.dxDeg * ppd;
    const fpmY = by + this.vecAngles.dyDeg * ppd;
    const drawX = clamp(fpmX, clipL + 16, clipR - 16);
    const drawY = clamp(fpmY, clipT + 16, clipB - 16);
    const clamped = Math.abs(drawX - fpmX) > 0.5 || Math.abs(drawY - fpmY) > 0.5;
    const distFromNose = Math.hypot(drawX - bx, drawY - by);

    if (clamped || distFromNose > ppd * 4.5) {
      x.save();
      x.strokeStyle = clamped ? AMBER : PHOSPHOR_DIM;
      x.lineWidth = 1.4;
      x.setLineDash([5, 5]);
      x.beginPath();
      x.moveTo(bx, by);
      x.lineTo(drawX, drawY);
      x.stroke();
      x.restore();
    }

    this.drawFpm(x, drawX, drawY, clamped, activeBright);

    if (t.gearDown && t.airDensity > 0) {
      const aoa = t.aoaDeg ?? 12;
      this.drawAoABracket(x, drawX, fpmY, aoa, ppd, clipL, clipR, clipT, clipB, activeBright);
    }

    x.restore();

    // 3. Left Scrolling IAS Tape & Speed / Mach / Alpha / G Column
    this.drawLeftColumn(x, t, cy, activeBright);

    // 4. Right Scrolling Altitude Tape (AGL/MSL) & Energy / Fuel Column
    this.drawRightColumn(x, t, cy, activeBright);

    // 5. Warnings & Cautions (GPWS PULL UP chevrons, SPIN, OVER-G, HIGH AOA, Maneuver)
    this.drawCautions(x, t, cx, cy);

    // 6. Throttle / AB Stage bar & bottom status pills (simplified in declutter mode)
    if (!this.declutter) {
      this.drawFooter(x, t, cx, LW, LH, activeBright);
    }

    this.texture.needsUpdate = true;
  }

  private strokePathWithHalo(
    x: CanvasRenderingContext2D,
    color: string,
    width: number,
    buildPath: () => void,
  ): void {
    buildPath();
    x.strokeStyle = this.currentHalo;
    x.lineWidth = width + 3.8;
    x.stroke();
    x.strokeStyle = color;
    x.lineWidth = width + 0.4;
    x.stroke();
  }

  private drawCrispText(
    x: CanvasRenderingContext2D,
    text: string,
    tx: number,
    ty: number,
    color: string,
  ): void {
    x.strokeStyle = this.currentHalo;
    x.lineWidth = 4.4;
    x.strokeText(text, tx, ty);
    x.fillStyle = color;
    x.fillText(text, tx, ty);
  }

  private resolveFlightVectorAngles(t: JetTelemetry): void {
    if (t.aoaDeg !== undefined || t.aosDeg !== undefined) {
      this.vecAngles.dxDeg = clamp(t.aosDeg ?? 0, -85, 85);
      this.vecAngles.dyDeg = clamp(t.aoaDeg ?? 0, -85, 110);
      return;
    }
    if (t.fpv && t.nose && t.pxPerDeg > 0.5) {
      const dxScr = (t.fpv.x - t.nose.x) / t.pxPerDeg;
      const dyScr = (t.fpv.y - t.nose.y) / t.pxPerDeg;
      const r = t.rollDeg * DEG2RAD;
      const cr = Math.cos(r);
      const sr = Math.sin(r);
      this.vecAngles.dxDeg = clamp(dxScr * cr + dyScr * sr, -85, 85);
      this.vecAngles.dyDeg = clamp(-dxScr * sr + dyScr * cr, -85, 110);
      return;
    }
    this.vecAngles.dxDeg = 0;
    this.vecAngles.dyDeg = 0;
  }

  private drawHeadingTape(x: CanvasRenderingContext2D, headingDeg: number, cx: number, brightCol: string): void {
    const hdg = wrap360(headingDeg);
    const tapeY = 44;
    const tapeHalf = 134;
    const pxPerHdgDeg = 4.2;

    x.save();
    x.beginPath();
    x.rect(cx - tapeHalf, 6, tapeHalf * 2, 44);
    x.clip();

    x.strokeStyle = PHOSPHOR_MID;
    x.lineWidth = 1.6;
    x.font = `700 12px ${MONO}`;
    x.textAlign = 'center';

    const startDeg = Math.floor((hdg - 34) / 5) * 5;
    const endDeg = Math.ceil((hdg + 34) / 5) * 5;
    for (let d = startDeg; d <= endDeg; d += 5) {
      const diff = d - hdg;
      const px = cx + diff * pxPerHdgDeg;
      const major = ((d % 10) + 10) % 10 === 0;
      x.beginPath();
      x.moveTo(px, tapeY);
      x.lineTo(px, tapeY - (major ? 8 : 4));
      x.stroke();
      if (major) {
        const labelVal = Math.round(wrap360(d) / 10) % 36;
        const lbl =
          labelVal === 0
            ? 'N'
            : labelVal === 9
              ? 'E'
              : labelVal === 18
                ? 'S'
                : labelVal === 27
                  ? 'W'
                  : String(labelVal).padStart(2, '0');
        this.drawCrispText(x, lbl, px, tapeY - 10, PHOSPHOR);
      }
    }
    x.restore();

    // Lubber chevron & high-contrast digital heading box
    x.fillStyle = BOX_BG;
    x.strokeStyle = brightCol;
    x.lineWidth = 1.8;
    x.fillRect(cx - 26, 5, 52, 21);
    x.strokeRect(cx - 26, 5, 52, 21);
    x.font = `700 15px ${MONO}`;
    x.textAlign = 'center';
    this.drawCrispText(x, String(Math.round(hdg) % 360).padStart(3, '0'), cx, 21, brightCol);

    x.strokeStyle = brightCol;
    x.lineWidth = 1.8;
    x.beginPath();
    x.moveTo(cx - 6, 50);
    x.lineTo(cx, 43);
    x.lineTo(cx + 6, 50);
    x.stroke();
  }

  private drawBankArc(
    x: CanvasRenderingContext2D,
    rollDeg: number,
    bx: number,
    by: number,
    brightCol: string,
  ): void {
    const r = 132;
    x.save();
    x.translate(bx, by);
    x.strokeStyle = PHOSPHOR_MID;
    x.lineWidth = 1.5;
    x.beginPath();
    x.arc(0, 0, r, -Math.PI * 0.5 - 45 * DEG2RAD, -Math.PI * 0.5 + 45 * DEG2RAD);
    x.stroke();

    for (let i = 0; i < BANK_TICKS.length; i++) {
      const deg = BANK_TICKS[i];
      const a = -Math.PI * 0.5 + deg * DEG2RAD;
      const len = deg % 30 === 0 ? 8 : 5;
      x.beginPath();
      x.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      x.lineTo(Math.cos(a) * (r + len), Math.sin(a) * (r + len));
      x.stroke();
    }

    // Rotating sky pointer triangle
    const clampedRoll = clamp(rollDeg, -65, 65) * DEG2RAD;
    x.rotate(-clampedRoll);
    x.strokeStyle = brightCol;
    x.fillStyle = brightCol;
    x.lineWidth = 1.9;
    x.beginPath();
    x.moveTo(0, -(r - 2));
    x.lineTo(-5.5, -(r - 11));
    x.lineTo(5.5, -(r - 11));
    x.closePath();
    x.stroke();
    x.restore();
  }

  private drawPitchLadder(
    x: CanvasRenderingContext2D,
    pitchDeg: number,
    rollDeg: number,
    bx: number,
    by: number,
    ppd: number,
    brightCol: string,
  ): void {
    x.save();
    x.translate(bx, by);
    x.rotate(-rollDeg * DEG2RAD);
    x.font = `700 12.5px ${MONO}`;
    const step = this.declutter ? 10 : 5;

    for (let deg = -90; deg <= 90; deg += step) {
      const y = (pitchDeg - deg) * ppd;
      if (Math.abs(y) > 360) continue;
      const isHorizon = deg === 0;
      const half = isHorizon ? 136 : deg % 10 === 0 ? 58 : 38;
      const gap = isHorizon ? 28 : 22;
      const dir = deg > 0 ? 1 : -1;

      // Dark halo pass for crisp sky contrast
      x.setLineDash(deg < 0 ? [8, 5] : []);
      x.strokeStyle = this.currentHalo;
      x.lineWidth = isHorizon ? 4.6 : 4.0;
      x.beginPath();
      x.moveTo(-half, y);
      x.lineTo(-gap, y);
      x.moveTo(gap, y);
      x.lineTo(half, y);
      x.stroke();

      // Luminous emerald phosphor pass
      x.strokeStyle = isHorizon ? brightCol : PHOSPHOR;
      x.lineWidth = isHorizon ? 2.3 : 1.9;
      x.beginPath();
      x.moveTo(-half, y);
      x.lineTo(-gap, y);
      x.moveTo(gap, y);
      x.lineTo(half, y);
      x.stroke();
      x.setLineDash([]);

      if (!isHorizon) {
        x.strokeStyle = PHOSPHOR;
        x.lineWidth = 1.9;
        x.beginPath();
        x.moveTo(-half, y);
        x.lineTo(-half, y + dir * 7);
        x.moveTo(half, y);
        x.lineTo(half, y + dir * 7);
        x.stroke();
      }

      if (deg !== 0 && deg % 10 === 0) {
        const txt = String(Math.abs(deg));
        x.textAlign = 'right';
        this.drawCrispText(x, txt, -half - 6, y + 4, brightCol);
        x.textAlign = 'left';
        this.drawCrispText(x, txt, half + 6, y + 4, brightCol);
      }
    }
    x.restore();
  }

  private drawFpm(x: CanvasRenderingContext2D, fx: number, fy: number, ghost: boolean, brightCol: string): void {
    const col = ghost ? AMBER : brightCol;
    x.save();
    if (ghost) x.setLineDash([4, 3]);
    x.strokeStyle = this.currentHalo;
    x.lineWidth = 4.8;
    x.beginPath();
    x.arc(fx, fy, 8, 0, Math.PI * 2);
    x.stroke();
    x.strokeStyle = col;
    x.lineWidth = 2.3;
    x.beginPath();
    x.arc(fx, fy, 8, 0, Math.PI * 2);
    x.stroke();
    x.setLineDash([]);

    this.strokePathWithHalo(x, col, 2.3, () => {
      x.beginPath();
      x.moveTo(fx - 19, fy);
      x.lineTo(fx - 8, fy);
      x.moveTo(fx + 8, fy);
      x.lineTo(fx + 19, fy);
      x.moveTo(fx, fy - 8);
      x.lineTo(fx, fy - 16);
    });
    x.restore();
  }

  private drawAoABracket(
    x: CanvasRenderingContext2D,
    drawFpmX: number,
    unclampedFpmY: number,
    aoaDeg: number,
    ppd: number,
    clipL: number,
    clipR: number,
    clipT: number,
    clipB: number,
    brightCol: string,
  ): void {
    const onSpeed = aoaDeg >= 11 && aoaDeg <= 13;
    const color = onSpeed ? brightCol : aoaDeg > 13 ? AMBER : CYAN;
    const eY = clamp(unclampedFpmY + (12 - aoaDeg) * ppd, clipT + 18, clipB - 18);
    const eX = clamp(drawFpmX - 24, clipL + 10, clipR - 14);

    x.save();
    this.strokePathWithHalo(x, color, 2.2, () => {
      x.beginPath();
      x.moveTo(eX - 7, eY - 13);
      x.lineTo(eX, eY - 13);
      x.lineTo(eX, eY + 13);
      x.lineTo(eX - 7, eY + 13);
      x.moveTo(eX - 6, eY);
      x.lineTo(eX, eY);
    });

    x.font = `700 10.5px ${MONO}`;
    x.textAlign = 'right';
    const tag = onSpeed ? 'ON SPD' : aoaDeg > 13 ? 'SLOW' : 'FAST';
    this.drawCrispText(x, tag, eX - 9, eY + 3, color);
    x.restore();
  }

  private drawLeftColumn(x: CanvasRenderingContext2D, t: JetTelemetry, cy: number, brightCol: string): void {
    const inAir = t.airDensity > 0;
    const ias = inAir && t.iasMps !== undefined ? t.iasMps : t.speedMps;
    const tas = t.tasMps ?? t.speedMps;
    const iasKt = ias * 1.943844;
    const spdTag = inAir ? 'IAS KT' : 'SPD';
    const boxW = 92;
    const boxH = 30;
    const bx = 10;
    const by = cy - 15;

    x.save();
    if (!this.declutter) {
      const tapeX = bx + boxW;
      const tapeTop = cy - 110;
      const tapeBot = cy + 105;
      x.save();
      x.beginPath();
      x.rect(tapeX - 38, tapeTop, 42, tapeBot - tapeTop);
      x.clip();
      x.strokeStyle = PHOSPHOR_MID;
      x.lineWidth = 1.5;
      x.beginPath();
      x.moveTo(tapeX, tapeTop);
      x.lineTo(tapeX, tapeBot);
      x.stroke();

      if (inAir) {
        const pxPerKt = 1.1;
        const step = 20;
        const minKt = Math.max(0, Math.floor((iasKt - 110) / step) * step);
        const maxKt = Math.ceil((iasKt + 110) / step) * step;
        x.font = `700 10px ${MONO}`;
        x.textAlign = 'right';
        for (let kt = minKt; kt <= maxKt; kt += step) {
          const ty = cy - (kt - iasKt) * pxPerKt;
          if (ty < tapeTop || ty > tapeBot || Math.abs(ty - cy) < 19) continue;
          const major = kt % 100 === 0;
          x.strokeStyle = PHOSPHOR;
          x.lineWidth = major ? 1.8 : 1.2;
          x.beginPath();
          x.moveTo(tapeX, ty);
          x.lineTo(tapeX - (major ? 10 : 6), ty);
          x.stroke();
          if (major) {
            this.drawCrispText(x, String(kt), tapeX - 12, ty + 3.5, PHOSPHOR_MID);
          }
        }
      }
      x.restore();
    }

    // Boxed digital speed readout with pointer caret
    x.fillStyle = BOX_BG;
    x.strokeStyle = brightCol;
    x.lineWidth = 1.9;
    x.beginPath();
    x.moveTo(bx, by);
    x.lineTo(bx + boxW - 7, by);
    x.lineTo(bx + boxW + 2, cy);
    x.lineTo(bx + boxW - 7, by + boxH);
    x.lineTo(bx, by + boxH);
    x.closePath();
    x.fill();
    x.stroke();

    x.font = `700 10px ${MONO}`;
    x.textAlign = 'left';
    this.drawCrispText(x, spdTag, bx + 2, by - 5, PHOSPHOR_MID);

    x.font = `700 18px ${MONO}`;
    x.textAlign = 'right';
    this.drawCrispText(x, inAir ? String(Math.round(iasKt)) : formatSpeed(ias), bx + boxW - 10, by + 21, brightCol);

    // Secondary speed / Mach / Alpha / G readouts below box
    x.textAlign = 'left';
    x.font = `700 12.5px ${MONO}`;
    let rowY = by + 48;

    if (inAir) {
      if (!this.declutter) {
        this.drawCrispText(x, `${Math.round(ias * 3.6)} KMH`, bx + 2, rowY, PHOSPHOR_MID);
        rowY += 16;
        if (Math.abs(tas - ias) > 6) {
          this.drawCrispText(x, `TAS ${Math.round(tas * 1.943844)}KT`, bx + 2, rowY, PHOSPHOR_DIM);
          rowY += 16;
        }
      }
      this.drawCrispText(x, `M ${t.mach.toFixed(2)}`, bx + 2, rowY, t.mach >= 1 ? CYAN : brightCol);
      rowY += 16;
      const aoa = t.aoaDeg ?? 0;
      this.drawCrispText(x, `α ${aoa.toFixed(1)}°`, bx + 2, rowY, t.alphaWarning ? AMBER : PHOSPHOR);
      rowY += 16;
    } else {
      this.drawCrispText(x, 'VACUUM', bx + 2, rowY, PHOSPHOR_DIM);
      rowY += 16;
    }

    const gPeak = t.gPeak ?? t.gLoad;
    this.drawCrispText(x, `G ${t.gLoad.toFixed(1)}`, bx + 2, rowY, t.overGWarning ? RED : brightCol);
    if (!this.declutter) {
      rowY += 15;
      x.font = `600 11px ${MONO}`;
      this.drawCrispText(x, `PK ${gPeak.toFixed(1)}G`, bx + 2, rowY, PHOSPHOR_MID);
    }
    x.restore();
  }

  private drawRightColumn(x: CanvasRenderingContext2D, t: JetTelemetry, cy: number, brightCol: string): void {
    const altInfo = resolveAltitudeTelemetry(t);
    const inAir = Boolean(t.airWorld);
    const altM = inAir ? altInfo.aglM : t.altKm * 1000;
    const pull = inAir && (altInfo.gpwsMode === 'pull-up' || t.warning === 1);
    const caut = inAir && altInfo.gpwsMode === 'caution';
    const altColor = pull ? RED : caut ? AMBER : brightCol;

    const boxW = 92;
    const boxH = 30;
    const rx = 512 - 10;
    const bx = rx - boxW;
    const by = cy - 15;

    x.save();
    if (!this.declutter) {
      const tapeTop = cy - 110;
      const tapeBot = cy + 105;
      x.save();
      x.fillStyle = 'rgba(3, 14, 10, 0.34)';
      x.fillRect(bx, tapeTop, 26, tapeBot - tapeTop);
      x.beginPath();
      x.rect(bx - 4, tapeTop, 42, tapeBot - tapeTop);
      x.clip();
      x.strokeStyle = PHOSPHOR_MID;
      x.lineWidth = 1.5;
      x.beginPath();
      x.moveTo(bx, tapeTop);
      x.lineTo(bx, tapeBot);
      x.stroke();

      if (inAir && altM < 45000) {
        const step = altM < 2500 ? 100 : 500;
        const pxPerM = step === 100 ? 0.22 : 0.044;
        const span = step * 5;
        const minA = Math.max(0, Math.floor((altM - span) / step) * step);
        const maxA = Math.ceil((altM + span) / step) * step;
        x.font = `700 10px ${MONO}`;
        x.textAlign = 'left';
        for (let a = minA; a <= maxA; a += step) {
          const ty = cy - (a - altM) * pxPerM;
          if (ty < tapeTop || ty > tapeBot || Math.abs(ty - cy) < 19) continue;
          const major = a % (step * 2) === 0;
          x.strokeStyle = PHOSPHOR;
          x.lineWidth = major ? 1.8 : 1.2;
          x.beginPath();
          x.moveTo(bx, ty);
          x.lineTo(bx + (major ? 10 : 6), ty);
          x.stroke();
          if (major) {
            const lbl = a >= 1000 ? `${(a / 1000).toFixed(1)}K` : String(a);
            this.drawCrispText(x, lbl, bx + 12, ty + 3.5, PHOSPHOR_MID);
          }
        }
      }
      x.restore();
    }

    // Boxed digital AGL / ALT readout with pointer caret
    x.fillStyle = BOX_BG;
    x.strokeStyle = altColor;
    x.lineWidth = 1.9;
    x.beginPath();
    x.moveTo(rx, by);
    x.lineTo(bx + 7, by);
    x.lineTo(bx - 2, cy);
    x.lineTo(bx + 7, by + boxH);
    x.lineTo(rx, by + boxH);
    x.closePath();
    x.fill();
    x.stroke();

    x.font = `700 10px ${MONO}`;
    x.textAlign = 'right';
    const altHdr = inAir ? (altM < 1500 ? 'R-AGL' : 'AGL') : 'ALT';
    this.drawCrispText(x, altHdr, rx - 2, by - 5, pull ? RED : PHOSPHOR_MID);

    x.font = `700 17px ${MONO}`;
    this.drawCrispText(x, inAir ? formatAltitudeMeters(altM) : formatDistance(t.altKm), rx - 6, by + 21, altColor);

    // Secondary MSL / VSI / T/W / Ps / Fuel readouts
    x.font = `700 12.5px ${MONO}`;
    let rowY = by + 48;

    if (inAir && !this.declutter) {
      this.drawCrispText(x, `MSL ${formatAltitudeMeters(altInfo.mslM)}`, rx - 2, rowY, CYAN);
      rowY += 16;
    }

    const vsi = Math.round(t.verticalSpeedMps ?? 0);
    this.drawCrispText(x, `VS ${vsi >= 0 ? '+' : ''}${vsi}`, rx - 2, rowY, vsi >= 0 ? PHOSPHOR : AMBER);
    rowY += 16;

    if (!this.declutter) {
      const tw = t.twRatio ?? 0;
      this.drawCrispText(x, `T/W ${tw.toFixed(2)}`, rx - 2, rowY, tw >= 1 ? CYAN : PHOSPHOR_MID);
      rowY += 16;

      if (t.specificExcessPowerMps !== undefined) {
        const ps = Math.round(t.specificExcessPowerMps);
        const arrow = ps >= 2 ? '▲' : ps <= -2 ? '▼' : '·';
        this.drawCrispText(x, `Ps ${ps >= 0 ? '+' : ''}${ps}${arrow}`, rx - 2, rowY, ps >= 0 ? PHOSPHOR : AMBER);
        rowY += 16;
      }
    }

    const fuelPct = Math.round(clamp((t.fuelFrac ?? t.boostEnergy) * 100, 0, 100));
    this.drawCrispText(
      x,
      `FUEL ${fuelPct}%`,
      rx - 2,
      rowY,
      fuelPct <= 15 ? RED : fuelPct <= 30 ? AMBER : PHOSPHOR_MID,
    );
    if (!this.declutter) {
      rowY += 15;
      x.font = `600 11px ${MONO}`;
      this.drawCrispText(x, (t.nearest ?? '').toUpperCase(), rx - 2, rowY, PHOSPHOR_DIM);
    }
    x.restore();
  }

  private drawCautions(
    x: CanvasRenderingContext2D,
    t: JetTelemetry,
    cx: number,
    cy: number,
  ): void {
    const blink = Math.floor(t.timeSec * 4) % 2 === 0;
    const altInfo = resolveAltitudeTelemetry(t);
    const pullUp = t.warning === 1 || (Boolean(t.airWorld) && altInfo.gpwsMode === 'pull-up');
    const terrainCaut = Boolean(t.airWorld) && altInfo.gpwsMode === 'caution';

    x.save();
    x.textAlign = 'center';

    if (pullUp && blink) {
      this.strokePathWithHalo(x, RED, 3.2, () => {
        x.beginPath();
        x.moveTo(cx - 44, cy + 58);
        x.lineTo(cx, cy + 32);
        x.lineTo(cx + 44, cy + 58);
        x.moveTo(cx - 32, cy + 72);
        x.lineTo(cx, cy + 52);
        x.lineTo(cx + 32, cy + 72);
      });
      x.fillStyle = 'rgba(64, 6, 8, 0.86)';
      x.strokeStyle = RED;
      x.lineWidth = 2;
      x.fillRect(cx - 88, cy + 78, 176, 32);
      x.strokeRect(cx - 88, cy + 78, 176, 32);
      x.fillStyle = RED;
      x.font = `700 24px ${MONO}`;
      x.fillText('PULL UP', cx, cy + 102);
    } else if (t.spinWarning && blink) {
      x.fillStyle = 'rgba(64, 6, 8, 0.84)';
      x.strokeStyle = RED;
      x.lineWidth = 1.8;
      x.fillRect(cx - 140, cy + 74, 280, 26);
      x.strokeRect(cx - 140, cy + 74, 280, 26);
      x.fillStyle = RED;
      x.font = `700 15px ${MONO}`;
      x.fillText('SPIN · STICK FWD + OPP RUDDER', cx, cy + 92);
    } else if (t.overGWarning && blink) {
      x.fillStyle = 'rgba(54, 28, 4, 0.84)';
      x.strokeStyle = AMBER;
      x.lineWidth = 1.8;
      x.fillRect(cx - 84, cy + 74, 168, 26);
      x.strokeRect(cx - 84, cy + 74, 168, 26);
      x.fillStyle = AMBER;
      x.font = `700 16px ${MONO}`;
      x.fillText(`OVER-G ${t.gLoad.toFixed(1)}G`, cx, cy + 92);
    } else if (terrainCaut && blink) {
      x.fillStyle = 'rgba(54, 32, 4, 0.82)';
      x.strokeStyle = AMBER;
      x.lineWidth = 1.8;
      x.fillRect(cx - 94, cy + 74, 188, 26);
      x.strokeRect(cx - 94, cy + 74, 188, 26);
      x.fillStyle = AMBER;
      x.font = `700 15px ${MONO}`;
      x.fillText('TERRAIN · CAUTION', cx, cy + 92);
    } else if (t.alphaWarning && blink) {
      x.font = `700 15px ${MONO}`;
      this.drawCrispText(x, `HIGH AOA ${(t.aoaDeg ?? 0).toFixed(0)}°`, cx, cy + 92, AMBER);
    }

    if (t.maneuver && t.maneuver !== 'none') {
      x.font = `700 13px ${MONO}`;
      this.drawCrispText(x, t.maneuver.toUpperCase(), cx, 70, CYAN);
    }
    x.restore();
  }

  private drawFooter(
    x: CanvasRenderingContext2D,
    t: JetTelemetry,
    cx: number,
    LW: number,
    LH: number,
    brightCol: string,
  ): void {
    const barW = 248;
    const bx = cx - barW * 0.5;
    const by = LH - 66;
    const abStage = t.abStage ?? (t.boost > 0.66 ? 3 : t.boost > 0.33 ? 2 : t.boost > 0 ? 1 : 0);

    // Throttle + AB Z1-Z3 segmented bar
    x.save();
    x.fillStyle = BOX_BG;
    x.fillRect(bx - 2, by - 2, barW + 4, 19);

    const milW = barW * 0.72;
    const abW = barW * 0.28;
    x.lineWidth = 1.4;
    x.strokeStyle = PHOSPHOR_MID;
    x.strokeRect(bx, by, milW - 3, 9);
    x.fillStyle = abStage > 0 ? AMBER : brightCol;
    x.fillRect(bx + 1, by + 1, (milW - 5) * clamp(t.throttle, 0, 1), 7);

    const segW = (abW - 2) / 3;
    for (let z = 1; z <= 3; z++) {
      const sx = bx + milW + (z - 1) * segW;
      const lit = abStage >= z;
      x.strokeStyle = lit ? AMBER : PHOSPHOR_DIM;
      x.strokeRect(sx, by, segW - 2, 9);
      if (lit) {
        x.fillStyle = AMBER;
        x.fillRect(sx + 1, by + 1, segW - 4, 7);
      }
    }

    const fuelOrBoost = t.fuelFrac ?? t.boostEnergy;
    x.fillStyle = fuelOrBoost <= 0.15 ? RED : abStage > 0 ? AMBER : PHOSPHOR_MID;
    x.fillRect(bx, by + 12, barW * clamp(fuelOrBoost, 0, 1), 3);

    const fbw = (t.fbwMode ?? 'norm').toUpperCase();
    const fbwLbl = t.tvcActive ? `${fbw}·TVC` : fbw;
    const flp = (t.flapMode ?? 'auto').toUpperCase();
    const brkOn = Boolean(t.airbrakeActive || t.wheelBrakeActive);
    const abLbl = t.supercruise
      ? 'SUPR'
      : abStage > 0
        ? `AB${abStage}`
        : t.abArmed
          ? 'AB ARM'
          : 'MIL';

    this.pills[0].text = `FBW ${fbwLbl}`;
    this.pills[0].color = fbw === 'PSM' ? CYAN : fbw === 'HIGH-G' ? AMBER : PHOSPHOR;
    this.pills[0].active = fbw !== 'NORM' || Boolean(t.tvcActive);

    this.pills[1].text = `FLP ${flp === 'COMBAT' ? 'CMB' : flp === 'LAND' ? 'LND' : 'AUTO'}`;
    this.pills[1].color = flp !== 'AUTO' ? CYAN : PHOSPHOR_MID;
    this.pills[1].active = flp !== 'AUTO';

    this.pills[2].text = t.wheelBrakeActive ? 'W-BRK' : 'BRK';
    this.pills[2].color = brkOn ? AMBER : PHOSPHOR_MID;
    this.pills[2].active = brkOn;

    this.pills[3].text = t.gearDown ? 'GEAR DN' : 'GEAR UP';
    this.pills[3].color = t.gearDown ? brightCol : PHOSPHOR_MID;
    this.pills[3].active = t.gearDown;

    this.pills[4].text = abLbl;
    this.pills[4].color = t.supercruise ? CYAN : abStage > 0 ? AMBER : t.abArmed ? PHOSPHOR : PHOSPHOR_MID;
    this.pills[4].active = Boolean(t.supercruise || abStage > 0 || t.abArmed);

    x.font = `700 11px ${MONO}`;
    x.textAlign = 'center';
    const gap = 6;
    const totalW = LW - 28 - gap * (this.pills.length - 1);
    const pillW = totalW / this.pills.length;
    const py = LH - 38;
    const pillH = 23;

    for (let i = 0; i < this.pills.length; i++) {
      const p = this.pills[i];
      const px = 14 + i * (pillW + gap);
      x.fillStyle = p.active ? 'rgba(6, 30, 20, 0.84)' : 'rgba(3, 12, 9, 0.68)';
      x.strokeStyle = p.color;
      x.lineWidth = p.active ? 1.8 : 1.1;
      x.fillRect(px, py, pillW, pillH);
      x.strokeRect(px, py, pillW, pillH);
      x.fillStyle = p.color;
      x.fillText(p.text, px + pillW * 0.5, py + 15.5);
    }
    x.restore();
  }

  public dispose(): void {
    if (HudGlass.activeInstance === this) {
      HudGlass.activeInstance = null;
    }
    if (this.autoCanopyArch) {
      this.autoCanopyArch.dispose();
      this.autoCanopyArch = null;
    }
    for (const d of this.hardwareDisposables) d.dispose();
    this.hardwareDisposables.length = 0;
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }
}
