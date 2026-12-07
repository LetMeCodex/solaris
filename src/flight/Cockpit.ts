import * as THREE from 'three';
import type { JetTelemetry } from './JetController';
import { formatDistance, formatEta, formatSpeed } from './worlds';

/**
 * The SX-1 Kestrel's cockpit: panel, matte glare shield, dual-post HUD combiner frame,
 * and three high-DPI live emerald tactical displays (`512x512`, zero `shadowBlur`).
 *
 *  - NAV: Solar System ecliptic overview with log-radius planetary orbits, jet & target markers.
 *  - TGT: Target telemetry, range, closing speed, ETA, and crisp artificial-horizon attitude ball.
 *  - ENG: Throttle, boost/afterburner energy, IAS/Mach, G-load, altitude, FBW mode & GPWS warnings.
 *
 * Built in the jet frame (metres, nose -Z), shown only in the fallback cockpit view.
 */

export interface NavPoint {
  name: string;
  /** Heliocentric ecliptic position in render units (x, z used). */
  x: number;
  z: number;
  colour: string;
}

const LOGICAL = 256;
const BACKING = 512;
const DPR = BACKING / LOGICAL;

function screen(): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; tex: THREE.CanvasTexture } {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = BACKING;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 16;
  return { canvas, ctx, tex };
}

const MONO = '"JetBrains Mono", ui-monospace, monospace';
const MINT = '#5cffaa';
const AMBER = '#ffc454';

export class Cockpit {
  public readonly group = new THREE.Group();
  private nav = screen();
  private tgt = screen();
  private eng = screen();
  private disposables: Array<{ dispose(): void }> = [];
  private lastDraw = -1;

  constructor() {
    const panelMat = new THREE.MeshStandardMaterial({ color: 0x14171b, roughness: 0.90, metalness: 0.16, envMapIntensity: 0.28 });
    const shieldMat = new THREE.MeshStandardMaterial({ color: 0x0a0b0e, roughness: 0.96, metalness: 0.05, envMapIntensity: 0.20 });
    const bezelMat = new THREE.MeshStandardMaterial({ color: 0x1d2128, roughness: 0.78, metalness: 0.30, envMapIntensity: 0.32 });
    const postMat = new THREE.MeshStandardMaterial({ color: 0x15181c, roughness: 0.72, metalness: 0.55, envMapIntensity: 0.48 });
    this.disposables.push(panelMat, shieldMat, bezelMat, postMat, this.nav.tex, this.tgt.tex, this.eng.tex);

    // Panel: tilted back towards the pilot, below the eye line
    const panelGeo = new THREE.BoxGeometry(1.0, 0.34, 0.08);
    const panel = new THREE.Mesh(panelGeo, panelMat);
    panel.position.set(0, 0.7, -5.02);
    panel.rotation.x = -0.32;
    this.group.add(panel);
    // Glare shield over it
    const shieldGeo = new THREE.BoxGeometry(0.92, 0.04, 0.3);
    const shield = new THREE.Mesh(shieldGeo, shieldMat);
    shield.position.set(0, 0.875, -5.12);
    this.group.add(shield);

    // Dual vertical HUD combiner stanchions rising from the glare shield
    const postGeo = new THREE.BoxGeometry(0.014, 0.21, 0.032);
    for (const side of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(side * 0.115, 0.98, -5.14);
      post.rotation.z = side * 0.05;
      this.group.add(post);
    }

    // Side consoles
    const consoleGeo = new THREE.BoxGeometry(0.16, 0.12, 0.9);
    for (const side of [-1, 1]) {
      const c = new THREE.Mesh(consoleGeo, panelMat);
      c.position.set(side * 0.38, 0.68, -4.45);
      this.group.add(c);
    }
    this.disposables.push(panelGeo, shieldGeo, consoleGeo, postGeo);

    // Displays
    const faceGeo = new THREE.PlaneGeometry(0.25, 0.25);
    const bezelGeo = new THREE.BoxGeometry(0.28, 0.28, 0.02);
    this.disposables.push(faceGeo, bezelGeo);
    const xs = [-0.31, 0, 0.31];
    const screens = [this.nav, this.tgt, this.eng];
    for (let i = 0; i < 3; i++) {
      const holder = new THREE.Group();
      holder.position.set(xs[i], 0.71, -4.975);
      holder.rotation.x = -0.32;
      const bezel = new THREE.Mesh(bezelGeo, bezelMat);
      const mat = new THREE.MeshBasicMaterial({ map: screens[i].tex, toneMapped: false });
      this.disposables.push(mat);
      const face = new THREE.Mesh(faceGeo, mat);
      face.position.z = 0.012;
      holder.add(bezel, face);
      this.group.add(holder);
    }

    this.group.traverse((o) => (o.frustumCulled = false));
    this.group.visible = false;
  }

  /** Redraw the displays smoothly at 30 Hz when visible. */
  public update(t: JetTelemetry, planets: NavPoint[], jet: { x: number; z: number }, target: { x: number; z: number } | null): void {
    if (!this.group.visible) return;
    if (t.timeSec - this.lastDraw < 0.033) return;
    this.lastDraw = t.timeSec;
    this.drawNav(planets, jet, target, t);
    this.drawTarget(t);
    this.drawEngine(t);
    this.nav.tex.needsUpdate = true;
    this.tgt.tex.needsUpdate = true;
    this.eng.tex.needsUpdate = true;
  }

  private frame(ctx: CanvasRenderingContext2D, title: string): void {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#040907';
    ctx.fillRect(0, 0, LOGICAL, LOGICAL);
    ctx.fillStyle = 'rgba(88, 255, 170, 0.11)';
    ctx.fillRect(5, 5, LOGICAL - 10, 22);
    ctx.font = `700 13px ${MONO}`;
    ctx.fillStyle = MINT;
    ctx.textAlign = 'left';
    ctx.fillText(title, 10, 20);
    ctx.strokeStyle = 'rgba(88, 255, 170, 0.46)';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(4.5, 4.5, LOGICAL - 9, LOGICAL - 9);
  }

  private drawNav(planets: NavPoint[], jet: { x: number; z: number }, target: { x: number; z: number } | null, t: JetTelemetry): void {
    const ctx = this.nav.ctx;
    this.frame(ctx, 'NAV · SYSTEM');
    const cx = LOGICAL / 2;
    const cy = LOGICAL / 2 + 8;
    const AU = 56355;
    const map = (x: number, z: number): [number, number] => {
      const r = Math.hypot(x, z) / AU;
      const rr = 10 + (Math.log(Math.max(r, 0.3) / 0.3) / Math.log(40 / 0.3)) * 100;
      const a = Math.atan2(z, x);
      return [cx + Math.cos(a) * rr, cy + Math.sin(a) * rr];
    };
    ctx.strokeStyle = 'rgba(109,252,192,0.16)';
    for (const p of planets) {
      const [px, py] = map(p.x, p.z);
      ctx.beginPath();
      ctx.arc(cx, cy, Math.hypot(px - cx, py - cy), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = AMBER;
    ctx.beginPath();
    ctx.arc(cx, cy, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = `10px ${MONO}`;
    for (const p of planets) {
      const [px, py] = map(p.x, p.z);
      ctx.fillStyle = p.colour;
      ctx.beginPath();
      ctx.arc(px, py, 2.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(238,233,222,0.62)';
      ctx.fillText(p.name.slice(0, 3).toUpperCase(), px + 4, py - 3);
    }
    if (target) {
      const [tx, ty] = map(target.x, target.z);
      ctx.strokeStyle = AMBER;
      ctx.strokeRect(tx - 5, ty - 5, 10, 10);
    }
    const [jx, jy] = map(jet.x, jet.z);
    ctx.fillStyle = MINT;
    ctx.beginPath();
    ctx.moveTo(jx, jy - 6);
    ctx.lineTo(jx + 4, jy + 4);
    ctx.lineTo(jx - 4, jy + 4);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(238,233,222,0.68)';
    ctx.fillText(`${(Math.hypot(jet.x, jet.z) / AU).toFixed(3)} AU FROM SUN`, 10, LOGICAL - 12);
    ctx.fillText(t.anchor ? `FRAME ${t.anchor.toUpperCase()}` : 'FRAME SUN', 10, LOGICAL - 26);
  }

  private drawTarget(t: JetTelemetry): void {
    const ctx = this.tgt.ctx;
    this.frame(ctx, 'TGT');
    ctx.font = `600 22px ${MONO}`;
    ctx.fillStyle = AMBER;
    ctx.fillText((t.target ?? '').toUpperCase(), 12, 54);
    ctx.font = `14px ${MONO}`;
    ctx.fillStyle = 'rgba(238,233,222,0.85)';
    ctx.fillText(`RNG ${formatDistance(t.targetDistKm)}`, 12, 80);
    ctx.fillText(`CLS ${formatSpeed(Math.max(0, t.closingMps))}`, 12, 100);
    ctx.fillText(`ETA ${formatEta(t.targetEtaS)}`, 12, 120);
    // Attitude ball
    const cx = LOGICAL / 2;
    const cy = 188;
    const r = 50;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.clip();
    ctx.translate(cx, cy);
    ctx.rotate((-t.rollDeg * Math.PI) / 180);
    const off = (t.pitchDeg / 90) * r;
    ctx.fillStyle = '#1b3a5a';
    ctx.fillRect(-r * 2, -r * 2, r * 4, r * 2 + off);
    ctx.fillStyle = '#4a3420';
    ctx.fillRect(-r * 2, off, r * 4, r * 2);
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-r, off);
    ctx.lineTo(r, off);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(230,250,240,0.8)';
    ctx.lineWidth = 1.2;
    for (const deg of [-20, -10, 10, 20]) {
      const py = off - (deg / 90) * r;
      const hw = deg % 20 === 0 ? 18 : 11;
      ctx.beginPath();
      ctx.moveTo(-hw, py);
      ctx.lineTo(hw, py);
      ctx.stroke();
    }
    ctx.restore();
    ctx.strokeStyle = AMBER;
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(cx - 24, cy);
    ctx.lineTo(cx - 8, cy);
    ctx.lineTo(cx - 4, cy + 5);
    ctx.moveTo(cx + 8, cy);
    ctx.lineTo(cx + 24, cy);
    ctx.moveTo(cx + 4, cy + 5);
    ctx.lineTo(cx + 8, cy);
    ctx.stroke();
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(88,255,170,0.58)';
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  private drawEngine(t: JetTelemetry): void {
    const ctx = this.eng.ctx;
    this.frame(ctx, 'ENG · DRIVE');
    const bar = (x: number, label: string, v: number, colour: string): void => {
      ctx.strokeStyle = 'rgba(88,255,170,0.5)';
      ctx.strokeRect(x, 40, 34, 150);
      ctx.fillStyle = colour;
      ctx.fillRect(x + 3, 40 + 147 * (1 - v), 28, 147 * v);
      ctx.fillStyle = 'rgba(232,244,238,0.85)';
      ctx.font = `600 11px ${MONO}`;
      ctx.textAlign = 'center';
      ctx.fillText(label, x + 17, 208);
      ctx.fillText(`${Math.round(v * 100)}`, x + 17, 224);
      ctx.textAlign = 'left';
    };
    bar(18, 'THR', t.throttle, MINT);
    bar(64, 'BST', t.boostEnergy, t.boost > 0 ? '#ff9a50' : AMBER);
    const ias = t.airDensity > 0 && t.iasMps !== undefined ? t.iasMps : t.speedMps;
    ctx.font = `700 15px ${MONO}`;
    ctx.fillStyle = MINT;
    ctx.fillText(formatSpeed(ias), 112, 58);
    ctx.font = `600 12px ${MONO}`;
    ctx.fillStyle = 'rgba(232,244,238,0.85)';
    ctx.fillText(t.airWorld ? `IAS  ${Math.round(ias * 1.943844)} KT` : 'VACUUM', 112, 80);
    ctx.fillText(t.airWorld ? `MACH ${t.mach.toFixed(2)}` : `DRV  ${(t.speedTier ?? 'aero').toUpperCase()}`, 112, 100);
    ctx.fillText(`G    ${t.gLoad.toFixed(1)}`, 112, 120);
    ctx.fillText(`ALT  ${formatDistance(t.altKm)}`, 112, 140);
    ctx.fillText(`FBW  ${(t.fbwMode ?? (t.assist ? 'norm' : 'raw')).toUpperCase()}`, 112, 160);
    if (t.warning && Math.floor(t.timeSec * 4) % 2 === 0) {
      ctx.fillStyle = 'rgba(120, 12, 16, 0.9)';
      ctx.fillRect(108, 174, 134, 24);
      ctx.strokeStyle = '#ff5252';
      ctx.strokeRect(108, 174, 134, 24);
      ctx.fillStyle = '#ff6666';
      ctx.font = `700 14px ${MONO}`;
      ctx.fillText(t.warning === 1 ? 'PULL UP' : 'HEAT', 120, 191);
    }
  }

  public dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
