/**
 * Valorant Ultra-tier HUD VFX renderer for `Myth × Machine · Legend` (`myth_sovereign`).
 *
 * Pure zero-GC Canvas2D overlay designed to layer cleanly over both the in-flight HUD canvas
 * (`JetHUD.tsx`) and a lightweight Hangar hitmarker canvas. Preserves strict competitive
 * readability (Valorant Rule #1): open boresight center, crisp non-overlapping bottom-center
 * crest banner above the throttle bar, compact top storm charge indicator below the compass
 * readout, and zero `shadowBlur` or per-frame heap allocations.
 */
import { assetUrl } from '../utils/assetUrl';

const HEAD_FONT = '"Rajdhani", "Montserrat", system-ui, sans-serif';
const MONO_FONT = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const TIER_ROMAN = ['I', 'II', 'III', 'IV', 'V'] as const;
const TIER_TITLES = [
  'SPARK · TIER I',
  'SURGE · TIER II',
  'TEMPEST · TIER III',
  'SOVEREIGN · TIER IV',
  'OVERLOAD · TIER V',
] as const;

// Sprite sheet 4x4 cell map for `textures/myth_fx_sprites.webp` (pure #000000 additive atlas):
// Row 0: lightning arcs (0..3)
// Row 1: shockwave / turbine / vortex / crystal rings (0..3)
// Row 2: crests — col 0 Roaring Nemean Lion, col 1 Double-Chevron Sovereign, col 2 Storm Mandala, col 3 Winged Bolt
// Row 3: plasma spark bursts (0..3)
const CREST_COL_BY_TIER = [1, 1, 2, 3, 0] as const;

const HIT_POOL_SIZE = 4;
const HIT_DURATION = 0.46;
const CORNER_PULSE_DURATION = 0.38;
const BANNER_DURATION = 2.9;
const RITUAL_DURATION = 2.4;

export interface MythHudRenderState {
  width: number;
  height: number;
  dpr: number;
  timeSec: number;
  active: boolean;
  charge: number;
  tier: number;
  ritualPhase: number;
  ab: number;
  gLoad: number;
  mach: number;
  reticleX: number;
  reticleY: number;
  showReticle: boolean;
}

interface HitmarkerSlot {
  active: boolean;
  startTime: number;
  label: string;
  tier: number;
  hasScreenPos: boolean;
  x: number;
  y: number;
  sparkCol: number;
  angleSeed: number;
}

interface CrestBannerState {
  active: boolean;
  startTime: number;
  title: string;
  subtitle: string;
  tier: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function easeOutCubic(x: number): number {
  const t = clamp(x, 0, 1);
  const inv = 1 - t;
  return 1 - inv * inv * inv;
}

/** Smooth spring-like overshoot for crisp Valorant hitmarker inward snap (peaks ~1.12 around t=0.68). */
function easeOutBack(x: number): number {
  const t = clamp(x, 0, 1);
  const c1 = 1.95;
  const c3 = c1 + 1;
  const u = t - 1;
  return 1 + c3 * u * u * u + c1 * u * u;
}

function traceChamferBox(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  cut: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + cut, y);
  ctx.lineTo(x + w - cut, y);
  ctx.lineTo(x + w, y + cut);
  ctx.lineTo(x + w, y + h - cut);
  ctx.lineTo(x + w - cut, y + h);
  ctx.lineTo(x + cut, y + h);
  ctx.lineTo(x, y + h - cut);
  ctx.lineTo(x, y + cut);
  ctx.closePath();
}

export class MythHudFx {
  private spriteSource: CanvasImageSource | null = null;
  private spriteW = 0;
  private spriteH = 0;
  private spriteReady = false;
  private reducedMotion: boolean | null = null;

  private lastTimeSec = 0;
  private hasClock = false;
  private hitCursor = 0;
  private cornerPulseAt = -100;
  private cornerPulseTier = 1;
  private ritualStartAt = -100;

  private readonly hitPool: HitmarkerSlot[];
  private readonly banner: CrestBannerState = {
    active: false,
    startTime: -100,
    title: '',
    subtitle: '',
    tier: 1,
  };

  constructor() {
    this.hitPool = [];
    for (let i = 0; i < HIT_POOL_SIZE; i++) {
      this.hitPool.push({
        active: false,
        startTime: -100,
        label: '',
        tier: 1,
        hasScreenPos: false,
        x: 0,
        y: 0,
        sparkCol: i % 4,
        angleSeed: i * 1.618,
      });
    }
    this.loadSpriteSheet();
  }

  private loadSpriteSheet(): void {
    if (typeof Image === 'undefined') return;
    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => {
        const w = img.naturalWidth;
        const h = img.naturalHeight;
        if (w < 16 || h < 16) return;
        const keyed = this.bakeAlphaKeyedSprite(img, w, h);
        if (keyed) {
          this.spriteSource = keyed;
          this.spriteW = w;
          this.spriteH = h;
          this.spriteReady = true;
        }
      };
      img.onerror = () => {
        this.spriteReady = false;
      };
      img.src = assetUrl('textures/myth_fx_sprites.webp');
    } catch {
      this.spriteSource = null;
      this.spriteReady = false;
    }
  }

  /**
   * One-time load-time luminance alpha key for RGB-on-#000000 `myth_fx_sprites.webp`.
   * Prevents Canvas2D `globalCompositeOperation = 'lighter'` from adding `dst.a += globalAlpha`
   * on opaque black pixels over a transparent WebGL overlay canvas.
   */
  private bakeAlphaKeyedSprite(img: HTMLImageElement, w: number, h: number): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;
    try {
      const off = document.createElement('canvas');
      off.width = w;
      off.height = h;
      const octx = off.getContext('2d', { willReadFrequently: true });
      if (!octx) return null;
      octx.drawImage(img, 0, 0, w, h);
      const imageData = octx.getImageData(0, 0, w, h);
      const data = imageData.data;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        if (maxC <= 10) {
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
          data[i + 3] = 0;
        } else {
          const a = Math.min(255, Math.round(((maxC - 10) / 145) * 255));
          const boost = Math.min(2.2, 255 / Math.max(1, a));
          data[i] = Math.min(255, Math.round(r * boost));
          data[i + 1] = Math.min(255, Math.round(g * boost));
          data[i + 2] = Math.min(255, Math.round(b * boost));
          data[i + 3] = a;
        }
      }
      octx.putImageData(imageData, 0, 0);
      return off;
    } catch {
      return null;
    }
  }

  private prefersReducedMotion(): boolean {
    if (this.reducedMotion === null) {
      this.reducedMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
    return this.reducedMotion;
  }

  /**
   * Triggers a crisp Valorant-style forked-lightning hitmarker with additive plasma burst,
   * micro-tag, and subtle peripheral corner energy pulse. Uses pre-allocated pool (zero GC).
   */
  public triggerHitmarker(eventLabel: string, tier: number, screenX?: number, screenY?: number): void {
    const slot = this.hitPool[this.hitCursor];
    this.hitCursor = (this.hitCursor + 1) % HIT_POOL_SIZE;
    const clampedTier = Math.round(clamp(tier, 1, 5));

    slot.active = true;
    slot.startTime = this.hasClock ? this.lastTimeSec : -1;
    slot.label = eventLabel ? eventLabel.toUpperCase() : '';
    slot.tier = clampedTier;
    const validPos =
      typeof screenX === 'number' &&
      Number.isFinite(screenX) &&
      typeof screenY === 'number' &&
      Number.isFinite(screenY);
    slot.hasScreenPos = validPos;
    slot.x = validPos ? screenX : 0;
    slot.y = validPos ? screenY : 0;
    slot.sparkCol = (slot.sparkCol + clampedTier) % 4;
    slot.angleSeed = (slot.angleSeed + 2.137 + clampedTier * 0.41) % (Math.PI * 2);

    this.cornerPulseAt = this.hasClock ? this.lastTimeSec : -1;
    this.cornerPulseTier = clampedTier;
  }

  /**
   * Triggers the sleek bottom-center Valorant Mythic Crest Banner cleanly above the throttle bar.
   */
  public triggerCrestBanner(title: string, subtitle: string, tier: number): void {
    const clampedTier = Math.round(clamp(tier, 1, 5));
    this.banner.active = true;
    this.banner.startTime = this.hasClock ? this.lastTimeSec : -1;
    this.banner.title = (title || TIER_TITLES[clampedTier - 1]).toUpperCase();
    this.banner.subtitle = (subtitle || '').toUpperCase();
    this.banner.tier = clampedTier;
  }

  /** Triggers the 2.4 s Awaken Ritual HUD overlay wave. */
  public triggerRitualOverlay(): void {
    this.ritualStartAt = this.hasClock ? this.lastTimeSec : -1;
  }

  /** Clears all active transient hitmarkers, crest banners, and ritual overlays. */
  public reset(): void {
    for (let i = 0; i < HIT_POOL_SIZE; i++) {
      this.hitPool[i].active = false;
      this.hitPool[i].startTime = -100;
    }
    this.banner.active = false;
    this.banner.startTime = -100;
    this.cornerPulseAt = -100;
    this.ritualStartAt = -100;
  }

  /** Draws one 4x4 cell from the alpha-keyed `myth_fx_sprites.webp` atlas (zero black/grey square bleed). */
  private drawSpriteCell(
    ctx: CanvasRenderingContext2D,
    col: number,
    row: number,
    cx: number,
    cy: number,
    size: number,
    alpha: number,
    rotationRad = 0,
  ): boolean {
    if (!this.spriteReady || !this.spriteSource || alpha <= 0.004 || size <= 1) return false;
    const cellW = this.spriteW * 0.25;
    const cellH = this.spriteH * 0.25;
    const pad = 2;
    const sx = col * cellW + pad;
    const sy = row * cellH + pad;
    const sw = cellW - pad * 2;
    const sh = cellH - pad * 2;
    const half = size * 0.5;

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.translate(cx, cy);
    if (rotationRad !== 0) ctx.rotate(rotationRad);
    ctx.drawImage(this.spriteSource, sx, sy, sw, sh, -half, -half, size, size);
    ctx.restore();
    return true;
  }

  /** Crisp geometric vector crest fallback rendered while `myth_fx_sprites.webp` loads or in headless mode. */
  private drawVectorCrestFallback(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    r: number,
    tier: number,
    alpha: number,
  ): void {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.lineJoin = 'miter';
    ctx.lineCap = 'round';

    // Outer sovereign diamond crest
    ctx.strokeStyle = tier >= 5 ? 'rgba(243, 232, 255, 0.96)' : 'rgba(192, 132, 252, 0.92)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(0, -r);
    ctx.lineTo(r * 0.78, -r * 0.18);
    ctx.lineTo(0, r);
    ctx.lineTo(-r * 0.78, -r * 0.18);
    ctx.closePath();
    ctx.stroke();

    // Inner double-chevron bolt
    ctx.strokeStyle = 'rgba(248, 240, 255, 0.95)';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(-r * 0.44, -r * 0.26);
    ctx.lineTo(0, r * 0.24);
    ctx.lineTo(r * 0.44, -r * 0.26);
    ctx.moveTo(-r * 0.26, -r * 0.56);
    ctx.lineTo(0, -r * 0.22);
    ctx.lineTo(r * 0.26, -r * 0.56);
    ctx.stroke();

    if (tier >= 4) {
      // Winged bolt flares
      ctx.strokeStyle = 'rgba(168, 85, 247, 0.88)';
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(-r * 0.88, -r * 0.45);
      ctx.lineTo(-r * 0.52, 0);
      ctx.moveTo(r * 0.88, -r * 0.45);
      ctx.lineTo(r * 0.52, 0);
      ctx.stroke();
    }
    ctx.restore();
  }

  /** Renders the full Myth HUD VFX layer for the current frame (zero per-frame heap allocations). */
  public render(ctx: CanvasRenderingContext2D, state: MythHudRenderState): void {
    const now = state.timeSec;
    this.lastTimeSec = now;
    this.hasClock = true;

    if (!state.active || state.width <= 0 || state.height <= 0) return;

    const w = state.width;
    const h = state.height;
    const dpr = state.dpr > 0 ? state.dpr : 1;
    const charge = clamp(state.charge, 0, 1);
    const tier = Math.round(clamp(state.tier, 1, 5));
    const reduced = this.prefersReducedMotion();

    // Stamp any triggers queued before the first clock tick
    if (this.cornerPulseAt < 0 && this.cornerPulseAt > -5) this.cornerPulseAt = now;
    if (this.ritualStartAt < 0 && this.ritualStartAt > -5) this.ritualStartAt = now;
    if (this.banner.active && this.banner.startTime < 0) this.banner.startTime = now;
    for (let i = 0; i < HIT_POOL_SIZE; i++) {
      if (this.hitPool[i].active && this.hitPool[i].startTime < 0) {
        this.hitPool[i].startTime = now;
      }
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.shadowBlur = 0;
    ctx.shadowColor = 'transparent';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 1. Peripheral corner violet-indigo energy pulse (brief, max alpha <= 0.14)
    this.renderCornerPulse(ctx, w, h, now);

    // 2. Awaken Ritual overlay wave (external state.ritualPhase OR triggerRitualOverlay)
    let localRitual = 0;
    if (this.ritualStartAt >= 0) {
      const rAge = now - this.ritualStartAt;
      if (rAge >= 0 && rAge <= RITUAL_DURATION) {
        localRitual = rAge / RITUAL_DURATION;
      } else if (rAge > RITUAL_DURATION) {
        this.ritualStartAt = -100;
      }
    }
    const ritualPhase = Math.max(clamp(state.ritualPhase, 0, 1), localRitual);
    if (ritualPhase > 0.001 && ritualPhase < 0.999) {
      this.renderRitualOverlay(ctx, state, ritualPhase, reduced);
    }

    // 3. Custom Animated Mythic Reticle (clean, non-obstructive around boresight/FPV)
    if (state.showReticle) {
      this.renderReticle(ctx, state, charge, tier, reduced);
    }

    // 4. Compact Storm Charge Indicator (docked above bottom-right flight card in live flight; centered showcase in Hangar)
    this.renderChargeIndicator(ctx, w, h, now, charge, tier, state.showReticle);

    // 5. Concurrent Animated Myth Hitmarkers (up to 4 pool slots)
    for (let i = 0; i < HIT_POOL_SIZE; i++) {
      const slot = this.hitPool[i];
      if (!slot.active) continue;
      const age = now - slot.startTime;
      if (age < 0 || age > HIT_DURATION) {
        slot.active = false;
        continue;
      }
      const hx = slot.hasScreenPos ? slot.x : state.reticleX;
      const hy = slot.hasScreenPos ? slot.y : state.reticleY;
      this.renderHitmarker(ctx, slot, hx, hy, age, w, reduced);
    }

    // 6. Valorant-Style Animated Mythic Crest Banner (above PSM lane in live flight; bottom-center in Hangar)
    if (this.banner.active) {
      const bAge = now - this.banner.startTime;
      if (bAge < 0 || bAge > BANNER_DURATION) {
        this.banner.active = false;
      } else {
        this.renderCrestBanner(ctx, w, h, bAge, now, reduced, state.showReticle);
      }
    }

    ctx.restore();
  }

  private renderCornerPulse(ctx: CanvasRenderingContext2D, w: number, h: number, now: number): void {
    const age = now - this.cornerPulseAt;
    if (age < 0 || age > CORNER_PULSE_DURATION) return;

    const k = 1 - age / CORNER_PULSE_DURATION;
    const peak = 0.075 + this.cornerPulseTier * 0.013; // <= 0.14 even at Tier 5
    const alpha = Math.min(0.14, peak * k * k);
    if (alpha <= 0.002) return;

    const r = Math.min(w, h) * 0.36;
    const a0 = alpha.toFixed(4);
    const a1 = (alpha * 0.48).toFixed(4);
    for (let i = 0; i < 4; i++) {
      const cx = (i & 1) !== 0 ? w : 0;
      const cy = (i & 2) !== 0 ? h : 0;
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      g.addColorStop(0, `rgba(147, 51, 234, ${a0})`);
      g.addColorStop(0.45, `rgba(76, 29, 149, ${a1})`);
      g.addColorStop(1, 'rgba(15, 6, 36, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(cx === 0 ? 0 : w - r, cy === 0 ? 0 : h - r, r, r);
    }
  }

  private renderRitualOverlay(
    ctx: CanvasRenderingContext2D,
    state: MythHudRenderState,
    phase: number,
    reduced: boolean,
  ): void {
    const w = state.width;
    const h = state.height;
    const rx = state.reticleX;
    const ry = state.reticleY;

    // Stage 1 (0..0.20): inward vacuum pull ring
    if (phase < 0.22) {
      const k = phase / 0.22;
      const rad = reduced ? 48 : 88 - 44 * easeOutCubic(k);
      const a = Math.sin(k * Math.PI) * 0.42;
      ctx.strokeStyle = `rgba(168, 85, 247, ${a.toFixed(3)})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(rx, ry, rad, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Stage 2 (0.20..0.58): rising coil energy ring
    if (phase >= 0.18 && phase <= 0.60) {
      const k = clamp((phase - 0.18) / 0.42, 0, 1);
      const a = Math.sin(k * Math.PI) * 0.46;
      const rad = 36 + (reduced ? 0 : Math.sin(k * 28) * 1.5);
      ctx.strokeStyle = `rgba(216, 180, 254, ${a.toFixed(3)})`;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(rx, ry, rad, -Math.PI * 0.5, -Math.PI * 0.5 + k * Math.PI * 2);
      ctx.stroke();
    }

    // Stage 3 (0.56..1.00): Sovereign lightning discharge bloom + shockwave ring
    if (phase >= 0.55) {
      const k = clamp((phase - 0.55) / 0.45, 0, 1);
      const decay = (1 - k) * (1 - k);
      const ringSize = (reduced ? 110 : 76 + easeOutCubic(k) * 148);
      if (!this.drawSpriteCell(ctx, 0, 1, rx, ry, ringSize, decay * 0.42, k * 0.45)) {
        ctx.strokeStyle = `rgba(233, 213, 255, ${(decay * 0.55).toFixed(3)})`;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        ctx.arc(rx, ry, ringSize * 0.42, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Brief peripheral ritual corner surge (capped <= 0.13)
      const edgeA = Math.min(0.13, decay * 0.15);
      if (edgeA > 0.004) {
        const rad = Math.min(w, h) * 0.42;
        const g = ctx.createRadialGradient(w * 0.5, h * 0.5, rad * 0.65, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
        g.addColorStop(0, 'rgba(0, 0, 0, 0)');
        g.addColorStop(1, `rgba(139, 92, 246, ${edgeA.toFixed(4)})`);
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      }
    }
  }

  private renderReticle(
    ctx: CanvasRenderingContext2D,
    state: MythHudRenderState,
    charge: number,
    tier: number,
    reduced: boolean,
  ): void {
    const cx = state.reticleX;
    const cy = state.reticleY;
    const now = state.timeSec;

    // Smooth contraction under High-G, Afterburner, and Supersonic Mach
    const gStress = clamp((Math.abs(state.gLoad) - 2.2) / 7.0, 0, 1);
    const abStress = clamp(state.ab, 0, 1);
    const machStress = clamp((state.mach - 0.85) / 0.65, 0, 1);
    const contract = clamp(gStress * 0.48 + abStress * 0.34 + machStress * 0.32, 0, 1);
    const radius = 31 - contract * 7.5;

    ctx.save();
    ctx.translate(cx, cy);

    // Optional ultra-subtle additive vortex sheen strictly at Tier 5 OVERLOAD (alpha <= 0.15)
    if (tier >= 5 && charge >= 0.88) {
      const sheenA = 0.09 + 0.05 * Math.sin(now * 5.2);
      this.drawSpriteCell(ctx, 2, 1, 0, 0, radius * 2.55, sheenA, reduced ? 0 : now * 0.55);
    }

    // Symmetrical left & right segmented charge arcs (top & bottom stay cleanly open for boresight)
    const halfSpan = Math.PI * 0.34; // ~61 deg each side -> crisp tactical bracket feel
    const segCount = 5;
    const segGap = 0.055;
    const segArc = (halfSpan * 2 - segGap * (segCount - 1)) / segCount;

    // Subtle dark contrast backing track
    ctx.strokeStyle = 'rgba(8, 4, 18, 0.34)';
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.arc(0, 0, radius, -halfSpan, halfSpan);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 0, radius, Math.PI - halfSpan, Math.PI + halfSpan);
    ctx.stroke();

    // Draw 5 segmented violet charge arc ticks mirrored left & right
    for (let s = 0; s < segCount; s++) {
      const segMin = s / segCount;
      const segFill = clamp((charge - segMin) * segCount, 0, 1);
      const a0 = halfSpan - s * (segArc + segGap);
      const a1 = a0 - segArc;

      // Dim empty segment guide
      ctx.strokeStyle = 'rgba(168, 85, 247, 0.24)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(0, 0, radius, a1, a0);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, radius, Math.PI - a0, Math.PI - a1);
      ctx.stroke();

      // Active glowing electric-violet charge segment
      if (segFill > 0.01) {
        const hot = charge >= 0.72 || tier >= 4;
        ctx.strokeStyle = hot
          ? (s >= 4 ? 'rgba(245, 236, 255, 0.96)' : 'rgba(204, 152, 255, 0.92)')
          : 'rgba(156, 86, 255, 0.88)';
        ctx.lineWidth = hot ? 2.2 : 1.9;
        const fEnd = a0 - segArc * segFill;
        ctx.beginPath();
        ctx.arc(0, 0, radius, fEnd, a0);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(0, 0, radius, Math.PI - a0, Math.PI - fEnd);
        ctx.stroke();
      }
    }

    // 4 rotating precision diamond micro-chevrons contracting under High-G / AB / Mach
    const rotBase = reduced ? 0 : now * (0.28 + contract * 0.45);
    const chevDist = radius + 6.5 - contract * 2.5;
    const chevSize = 3.0 + (tier >= 4 ? 0.5 : 0);
    ctx.fillStyle = charge >= 0.72 ? 'rgba(243, 232, 255, 0.94)' : 'rgba(192, 132, 252, 0.86)';
    ctx.strokeStyle = 'rgba(124, 58, 237, 0.92)';
    ctx.lineWidth = 1.0;

    for (let i = 0; i < 4; i++) {
      const ang = Math.PI * 0.25 + i * (Math.PI * 0.5) + rotBase;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const px = ca * chevDist;
      const py = sa * chevDist;
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(ang);
      ctx.beginPath();
      ctx.moveTo(chevSize, 0);
      ctx.lineTo(0, chevSize * 0.62);
      ctx.lineTo(-chevSize * 1.15, 0);
      ctx.lineTo(0, -chevSize * 0.62);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // Animated electric arc ticks along the outer arc tips when charge >= 0.72
    if (charge >= 0.72) {
      const arcIntensity = clamp((charge - 0.72) / 0.28, 0, 1);
      const stepT = Math.floor(now * (reduced ? 6 : 18));
      const flick = 0.55 + 0.45 * Math.sin(now * 34.0);
      ctx.strokeStyle = `rgba(233, 213, 255, ${(0.45 + 0.48 * arcIntensity * flick).toFixed(3)})`;
      ctx.lineWidth = 1.25;

      for (let side = -1; side <= 1; side += 2) {
        const baseA = side > 0 ? 0 : Math.PI;
        const j1 = Math.sin(stepT * 12.7 + side * 3.1) * 0.14;
        const j2 = Math.cos(stepT * 19.3 - side * 5.4) * 0.11;
        const r0 = radius + 2.5;
        const r1 = radius + 6.5 + arcIntensity * 3.5;
        const r2 = radius + 11.5 + arcIntensity * 5.5;
        ctx.beginPath();
        ctx.moveTo(Math.cos(baseA + j1) * r0, Math.sin(baseA + j1) * r0);
        ctx.lineTo(Math.cos(baseA + j2 * 1.6) * r1, Math.sin(baseA + j2 * 1.6) * r1);
        ctx.lineTo(Math.cos(baseA - j1 * 0.8) * r2, Math.sin(baseA - j1 * 0.8) * r2);
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  private renderChargeIndicator(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    now: number,
    charge: number,
    tier: number,
    showReticle: boolean,
  ): void {
    const pillW = 190;
    const pillH = 20;
    // In live flight (showReticle === true), dock cleanly above the bottom-right telemetry flight card
    // so it stays 100% clear of the top compass and live RADIO toast box. In Hangar, center at y = 92.
    const cx = showReticle ? Math.max(pillW * 0.5 + 12, w - 132) : w * 0.5;
    const y = showReticle
      ? Math.max(66, h - 228 - pillH * 0.5)
      : Math.min(92, Math.max(54, h * 0.14));
    const x = cx - pillW * 0.5;

    ctx.save();
    // Sleek obsidian-glass chamfered pill
    traceChamferBox(ctx, x, y, pillW, pillH, 5);
    ctx.fillStyle = 'rgba(7, 4, 16, 0.72)';
    ctx.fill();
    const isOverload = tier >= 5;
    const pulse = isOverload ? 0.62 + 0.38 * Math.sin(now * 6.5) : 0.50;
    ctx.strokeStyle = isOverload
      ? `rgba(216, 180, 254, ${pulse.toFixed(3)})`
      : 'rgba(147, 51, 234, 0.54)';
    ctx.lineWidth = 1.0;
    ctx.stroke();

    // Left micro-tag ("STORM")
    ctx.font = `700 8.5px ${MONO_FONT}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = isOverload ? 'rgba(245, 236, 255, 0.96)' : 'rgba(216, 180, 254, 0.90)';
    ctx.fillText('STORM', x + 8, y + pillH * 0.5 + 0.5);

    // Central electric-violet micro charge bar
    const barX = x + 44;
    const barW = 80;
    const barH = 4;
    const barY = y + (pillH - barH) * 0.5;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.11)';
    ctx.fillRect(barX, barY, barW, barH);

    const fillW = barW * charge;
    if (fillW > 0.5) {
      const grad = ctx.createLinearGradient(barX, barY, barX + barW, barY);
      grad.addColorStop(0, '#7C3AED');
      grad.addColorStop(0.65, '#C084FC');
      grad.addColorStop(1, '#F5F0FF');
      ctx.fillStyle = grad;
      ctx.fillRect(barX, barY, fillW, barH);
    }

    // 5 crisp Roman tier pips (I II III IV V)
    const pipsStartX = barX + barW + 9;
    const pipStep = 10.8;
    ctx.font = `700 8px ${HEAD_FONT}`;
    ctx.textAlign = 'center';
    for (let i = 0; i < 5; i++) {
      const px = pipsStartX + i * pipStep + 3;
      const lit = i < tier;
      const current = i === tier - 1;
      ctx.fillStyle = current
        ? 'rgba(250, 245, 255, 0.98)'
        : lit
          ? 'rgba(192, 132, 252, 0.90)'
          : 'rgba(255, 255, 255, 0.24)';
      ctx.fillText(TIER_ROMAN[i], px, y + pillH * 0.5 + 0.5);
    }
    ctx.restore();
  }

  private renderHitmarker(
    ctx: CanvasRenderingContext2D,
    slot: HitmarkerSlot,
    hx: number,
    hy: number,
    age: number,
    viewportW: number,
    reduced: boolean,
  ): void {
    // 140 ms inward overshoot spring snap, smooth fade cleanly out by 460 ms
    const snapT = clamp(age / 0.14, 0, 1);
    const snapK = reduced ? easeOutCubic(snapT) : easeOutBack(snapT);
    const fadeOut = age < 0.20 ? 1 : 1 - easeOutCubic((age - 0.20) / (HIT_DURATION - 0.20));
    const fadeIn = clamp(age / 0.025, 0, 1);
    const alpha = fadeIn * fadeOut;
    if (alpha <= 0.005) return;

    const tierBoost = 1 + (slot.tier - 1) * 0.09;
    const innerR = (15.5 - 7.5 * snapK) * tierBoost;
    const outerR = (31.0 - 9.5 * snapK) * tierBoost;

    ctx.save();
    ctx.translate(hx, hy);

    // 1. Additive plasma spark burst sprite from Row 3 (0..230 ms)
    if (age < 0.24) {
      const spK = age / 0.24;
      const spAlpha = (1 - spK) * (1 - spK) * (0.66 + slot.tier * 0.06);
      const spSize = (36 + spK * 28) * tierBoost;
      if (!this.drawSpriteCell(ctx, slot.sparkCol, 3, 0, 0, spSize, spAlpha, slot.angleSeed)) {
        // Crisp geometric starburst fallback
        ctx.strokeStyle = `rgba(233, 213, 255, ${(spAlpha * 0.85).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        for (let b = 0; b < 8; b++) {
          const a = b * (Math.PI * 0.25) + slot.angleSeed;
          const len = spSize * (b % 2 === 0 ? 0.38 : 0.22);
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * 3, Math.sin(a) * 3);
          ctx.lineTo(Math.cos(a) * len, Math.sin(a) * len);
          ctx.stroke();
        }
      }
    }

    // 2. 4 razor-sharp forked violet-white lightning-shard ticks on the 45° diagonals
    const outerStroke = slot.tier >= 4 ? `rgba(168, 85, 247, ${(alpha * 0.92).toFixed(3)})` : `rgba(124, 58, 237, ${(alpha * 0.88).toFixed(3)})`;
    const coreStroke = `rgba(250, 245, 255, ${(alpha * 0.98).toFixed(3)})`;

    for (let i = 0; i < 4; i++) {
      const ang = Math.PI * 0.25 + i * (Math.PI * 0.5);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const px = -sa;
      const py = ca;

      const midR = (innerR + outerR) * 0.52;
      const jag = (i % 2 === 0 ? 1 : -1) * 1.9 * tierBoost;

      const x0 = ca * innerR;
      const y0 = sa * innerR;
      const xm = ca * midR + px * jag;
      const ym = sa * midR + py * jag;
      const x1 = ca * outerR;
      const y1 = sa * outerR;

      // Violet plasma under-glow stroke
      ctx.strokeStyle = outerStroke;
      ctx.lineWidth = 3.6;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(xm, ym);
      ctx.lineTo(x1, y1);
      ctx.stroke();

      // White-hot lightning shard core
      ctx.strokeStyle = coreStroke;
      ctx.lineWidth = 1.65;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(xm, ym);
      ctx.lineTo(x1, y1);
      ctx.stroke();

      // Forked micro-lightning barb off the knee (0..260 ms)
      if (age < 0.26) {
        const forkA = (1 - age / 0.26) * alpha;
        const fx = ca * (midR + 5.2 * tierBoost) - px * jag * 1.85;
        const fy = sa * (midR + 5.2 * tierBoost) - py * jag * 1.85;
        ctx.strokeStyle = `rgba(216, 180, 254, ${(forkA * 0.88).toFixed(3)})`;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.moveTo(xm, ym);
        ctx.lineTo(fx, fy);
        ctx.stroke();
      }
    }

    // 3. Crisp micro-tag beneath hitmarker (`MACH BREAK`, `9G SURGE`, `COBRA`, etc.)
    if (slot.label) {
      const tagY = outerR + 14;
      const tagAlpha = alpha * (age < 0.05 ? age / 0.05 : 1);
      ctx.font = `700 9.5px ${MONO_FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const tw = Math.min(viewportW * 0.45, ctx.measureText(slot.label).width);
      const bw = tw + 14;
      const bh = 16;

      ctx.globalAlpha = tagAlpha;
      traceChamferBox(ctx, -bw * 0.5, tagY - bh * 0.5, bw, bh, 3.5);
      ctx.fillStyle = 'rgba(8, 4, 18, 0.78)';
      ctx.fill();
      ctx.strokeStyle = slot.tier >= 5 ? 'rgba(233, 213, 255, 0.82)' : 'rgba(168, 85, 247, 0.72)';
      ctx.lineWidth = 1.0;
      ctx.stroke();

      ctx.fillStyle = slot.tier >= 5 ? '#FAF5FF' : '#E9D5FF';
      ctx.fillText(slot.label, 0, tagY + 0.5, bw - 8);
    }

    ctx.restore();
  }

  private renderCrestBanner(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    age: number,
    now: number,
    reduced: boolean,
    showReticle: boolean,
  ): void {
    const enterDur = 0.26;
    const exitStart = BANNER_DURATION - 0.42;
    let slideY = 0;
    let scale = 1;
    let alpha = 1;

    if (age < enterDur) {
      const k = age / enterDur;
      const ek = reduced ? easeOutCubic(k) : easeOutBack(k);
      slideY = reduced ? 0 : (1 - ek) * 14;
      scale = reduced ? 1 : 0.93 + 0.07 * Math.min(1.03, ek);
      alpha = easeOutCubic(k);
    } else if (age > exitStart) {
      const k = clamp((age - exitStart) / (BANNER_DURATION - exitStart), 0, 1);
      const ek = easeOutCubic(k);
      slideY = reduced ? 0 : ek * 10;
      scale = reduced ? 1 : 1 - 0.04 * ek;
      alpha = 1 - ek;
    }

    if (alpha <= 0.005) return;

    // Compact 220x56 px: sits cleanly at y = h - 178 above the PSM prompt lane in live flight,
    // and at y = h - 106 in Hangar (zero overlap with PSM bar, throttle bar, or corner cards).
    const fitScale = w < 640 ? Math.max(0.76, (w - 48) / 240) : 1;
    const bw = 220;
    const bh = 56;
    const cx = w * 0.5;
    const targetCy = showReticle ? h - 178 : h - 106;
    const cy = Math.max(72, Math.min(targetCy, h - 46));
    const tier = this.banner.tier;
    const isOverload = tier >= 5;

    ctx.save();
    ctx.translate(cx, cy + slideY);
    ctx.scale(scale * fitScale, scale * fitScale);
    ctx.globalAlpha = clamp(alpha, 0, 1);

    const left = -bw * 0.5;
    const top = -bh * 0.5;

    // Flanking twin micro-chevron wings outside the obsidian frame
    const wingPulse = 0.55 + 0.45 * Math.sin(now * 6.0);
    ctx.strokeStyle = isOverload
      ? `rgba(233, 213, 255, ${(0.58 + 0.30 * wingPulse).toFixed(3)})`
      : 'rgba(168, 85, 247, 0.72)';
    ctx.lineWidth = 1.5;
    for (let s = -1; s <= 1; s += 2) {
      const wx = s * (bw * 0.5 + 7);
      ctx.beginPath();
      ctx.moveTo(wx - s * 4, -10);
      ctx.lineTo(wx + s * 3, 0);
      ctx.lineTo(wx - s * 4, 10);
      ctx.stroke();
    }

    // Obsidian-glass chamfered diamond-frame backdrop
    traceChamferBox(ctx, left, top, bw, bh, 10);
    const bgGrad = ctx.createLinearGradient(left, top, left + bw, top + bh);
    bgGrad.addColorStop(0, 'rgba(12, 6, 26, 0.88)');
    bgGrad.addColorStop(0.5, 'rgba(7, 4, 16, 0.84)');
    bgGrad.addColorStop(1, 'rgba(18, 8, 36, 0.88)');
    ctx.fillStyle = bgGrad;
    ctx.fill();

    // Electric-violet fracture border
    const borderGrad = ctx.createLinearGradient(left, top, left + bw, top);
    borderGrad.addColorStop(0, '#7C3AED');
    borderGrad.addColorStop(0.5, isOverload ? '#F5F0FF' : '#C084FC');
    borderGrad.addColorStop(1, '#7C3AED');
    ctx.strokeStyle = borderGrad;
    ctx.lineWidth = isOverload ? 1.5 : 1.25;
    ctx.stroke();

    // Crisp corner fracture ticks
    ctx.strokeStyle = 'rgba(243, 232, 255, 0.90)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(left + 10, top);
    ctx.lineTo(left + 26, top);
    ctx.moveTo(left + bw - 26, top);
    ctx.lineTo(left + bw - 10, top);
    ctx.moveTo(left + 10, top + bh);
    ctx.lineTo(left + 26, top + bh);
    ctx.moveTo(left + bw - 26, top + bh);
    ctx.lineTo(left + bw - 10, top + bh);
    ctx.stroke();

    // Subtle interior scanline sweep on entrance (0..0.60s)
    if (age < 0.62) {
      ctx.save();
      traceChamferBox(ctx, left + 1, top + 1, bw - 2, bh - 2, 9);
      ctx.clip();
      const scanK = easeOutCubic(age / 0.62);
      const sx = left - 36 + (bw + 72) * scanK;
      const sg = ctx.createLinearGradient(sx - 24, 0, sx + 24, 0);
      sg.addColorStop(0, 'rgba(192, 132, 252, 0)');
      sg.addColorStop(0.5, 'rgba(243, 232, 255, 0.34)');
      sg.addColorStop(1, 'rgba(192, 132, 252, 0)');
      ctx.fillStyle = sg;
      ctx.fillRect(sx - 24, top, 48, bh);
      ctx.restore();
    }

    // Left crest medallion diamond + additive Nano Banana 3 Crest (Row 2)
    const crestX = left + 32;
    const crestY = 0;

    // Backing diamond housing behind crest
    ctx.save();
    ctx.translate(crestX, crestY);
    ctx.beginPath();
    ctx.moveTo(0, -21);
    ctx.lineTo(21, 0);
    ctx.lineTo(0, 21);
    ctx.lineTo(-21, 0);
    ctx.closePath();
    ctx.fillStyle = 'rgba(28, 12, 58, 0.72)';
    ctx.fill();
    ctx.strokeStyle = isOverload ? 'rgba(243, 232, 255, 0.72)' : 'rgba(168, 85, 247, 0.62)';
    ctx.lineWidth = 1.0;
    ctx.stroke();
    ctx.restore();

    // Optional subtle rotating ring behind Tier 4-5 crest
    if (tier >= 4) {
      const ringCol = isOverload ? 0 : 1;
      const ringA = (0.24 + 0.14 * Math.sin(now * 5.0)) * alpha;
      this.drawSpriteCell(ctx, ringCol, 1, crestX, crestY, 48, ringA, reduced ? 0 : now * 0.45);
    }

    const crestCol = CREST_COL_BY_TIER[tier - 1];
    const crestPulse = 0.86 + 0.14 * Math.sin(now * 7.2);
    const drewCrest = this.drawSpriteCell(
      ctx,
      crestCol,
      2,
      crestX,
      crestY,
      44,
      crestPulse * alpha,
      0,
    );
    if (!drewCrest) {
      this.drawVectorCrestFallback(ctx, crestX, crestY, 15, tier, alpha);
    }

    // Typography block (clipped safely to text column so copy never overflows 220 px)
    const textX = left + 60;
    const textMaxW = bw - 70;

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';

    // Title (`OVERLOAD · TIER V`)
    ctx.font = `700 13.5px ${HEAD_FONT}`;
    ctx.fillStyle = isOverload ? '#FAF5FF' : '#F3E8FF';
    ctx.fillText(this.banner.title, textX, -4, textMaxW);

    // Subtitle (`MACH 1.0 BREAK`, `9G SURGE`, etc.)
    if (this.banner.subtitle) {
      ctx.font = `600 9.5px ${MONO_FONT}`;
      ctx.fillStyle = 'rgba(216, 180, 254, 0.90)';
      ctx.fillText(this.banner.subtitle, textX, 11, textMaxW);
    }

    // Bottom 5 micro tier diamond pips under the subtitle
    for (let i = 0; i < 5; i++) {
      const px = textX + 4 + i * 11;
      const py = 20;
      const lit = i < tier;
      ctx.fillStyle = lit
        ? (i === tier - 1 ? '#FAF5FF' : '#C084FC')
        : 'rgba(255, 255, 255, 0.18)';
      ctx.beginPath();
      ctx.moveTo(px, py - 2.6);
      ctx.lineTo(px + 2.6, py);
      ctx.lineTo(px, py + 2.6);
      ctx.lineTo(px - 2.6, py);
      ctx.closePath();
      ctx.fill();
    }

    ctx.restore();
  }
}
