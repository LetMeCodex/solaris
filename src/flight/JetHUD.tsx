import { FpsCounter } from '../ui/FpsCounter';
import { IconButton, type IconName } from './HudIcons';
import { WORLD_SCALE, WORLD_SCALE_KEY, WORLD_SCALE_OPTIONS } from '../rendering/Scale';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { JetController } from './JetController';
import type { JetTelemetry, ManeuverKind } from './JetTelemetry';
import { getAirframeSpec, combatMassKg } from './AirframeSpecs';
import { AIRFRAME_KEY } from './JetModel';
import { DEEP_TIME_SCENES } from '../explorer/DeepTime';
import { JET_RESUME_KEY, formatDistance, formatEta, formatSpeed } from './worlds';
import { BOT_REACTION_LABELS, BOT_STUNT_LABELS, type BotTelemetryContact } from './botTraffic/BotTypes';
import { searchEarthPlaces } from '../explorer/EarthSearch';
import { placeNameAt } from '../explorer/ReverseGeocode';
import {
  drawTactical,
  formatAltitudeMeters,
  resolveAltitudeTelemetry,
  tacticalExclusionZones,
  tacticalHeadingBottom,
  type HudRect,
} from './TacticalHud';
import { Landmark, landmarksFor } from '../explorer/Landmarks';
import { EverestProceduralRegion, EVEREST_VANTAGES } from '../explorer/EverestProceduralRegion';
import { CatalogueManager } from '../data/CatalogueManager';
import { MythHudFx } from './MythHudFx';

/**
 * The SX-1's head-up display, drawn on a canvas in the same frame the scene renders (so every
 * symbol sits exactly on what it marks). Mint phosphor for flight symbology, amber for the
 * target, red for warnings: the Solaris HUD palette.
 */

const MINT = 'rgba(109, 252, 192, 0.92)';
const MINT_DIM = 'rgba(109, 252, 192, 0.45)';
const AMBER = 'rgba(244, 205, 114, 0.95)';
const AMBER_DIM = 'rgba(244, 205, 114, 0.5)';
const RED = 'rgba(255, 122, 102, 0.98)';
const TEXT_DIM = 'rgba(238, 233, 222, 0.6)';
const MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

const CYAN = 'rgba(122, 232, 255, 0.94)';

function drawAoAEBracket(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  aoaDeg: number,
): void {
  const onSpeed = aoaDeg >= 11 && aoaDeg <= 13;
  const col = onSpeed ? MINT : aoaDeg > 13 ? AMBER : CYAN;
  ctx.save();
  ctx.strokeStyle = col;
  ctx.fillStyle = col;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(x - 6, y - 12);
  ctx.lineTo(x, y - 12);
  ctx.lineTo(x, y + 12);
  ctx.lineTo(x - 6, y + 12);
  ctx.moveTo(x - 5, y);
  ctx.lineTo(x, y);
  ctx.stroke();
  ctx.font = `600 9px ${MONO}`;
  ctx.textAlign = 'right';
  ctx.fillText(onSpeed ? 'ON SPD' : aoaDeg > 13 ? 'SLOW' : 'FAST', x - 8, y + 3);
  ctx.restore();
}

function drawFull(ctx: CanvasRenderingContext2D, t: JetTelemetry, dpr: number): void {
  const w = t.width;
  const h = t.height;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(109, 252, 192, 0.55)';
  ctx.shadowBlur = 6;

  const cx = t.nose?.x ?? w / 2;
  const cy = t.nose?.y ?? h / 2;
  const unit = Math.min(w, h);
  const font = (px: number, weight = 500): string => `${weight} ${px}px ${MONO}`;

  // --- Speed vignette (boost): faint radial rays at the edges
  if (t.boost > 0 || t.speedMps > 2.9e7) {
    ctx.save();
    ctx.shadowBlur = 0;
    const g = ctx.createRadialGradient(w / 2, h / 2, unit * 0.35, w / 2, h / 2, unit * 0.85);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, t.boost > 0 ? 'rgba(255,140,60,0.10)' : 'rgba(140,180,255,0.08)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  const insideHudW = t.hudGlassWeight ?? (t.view === 'cockpit' || t.view === 'gopro' ? 1 : 0);
  const full2dCollimatedAlpha = Math.max(0, 1 - insideHudW * 2.5);

  if (full2dCollimatedAlpha > 0.02 && t.view !== 'flyby') {
    ctx.save();
    ctx.globalAlpha = full2dCollimatedAlpha;
    // --- Pitch ladder against the local horizon
    ctx.strokeStyle = MINT;
    ctx.fillStyle = MINT;
    ctx.lineWidth = 1.4;
    if (t.hasHorizon) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate((-t.rollDeg * Math.PI) / 180);
      ctx.beginPath();
      ctx.rect(-unit * 0.32, -unit * 0.3, unit * 0.64, unit * 0.6);
      ctx.clip();
      const ppd = t.pxPerDeg;
      for (let deg = -90; deg <= 90; deg += 5) {
        const y = (t.pitchDeg - deg) * ppd;
        if (Math.abs(y) > unit * 0.3) continue;
        const major = deg % 10 === 0;
        if (!major && deg !== 0) continue;
        const half = deg === 0 ? unit * 0.3 : unit * 0.085;
        const gap = deg === 0 ? unit * 0.05 : unit * 0.035;
        ctx.setLineDash(deg < 0 ? [6, 5] : []);
        ctx.beginPath();
        ctx.moveTo(-half, y);
        ctx.lineTo(-gap, y);
        ctx.moveTo(gap, y);
        ctx.lineTo(half, y);
        if (deg !== 0) {
          const tick = deg > 0 ? 7 : -7;
          ctx.moveTo(-half, y);
          ctx.lineTo(-half, y + tick);
          ctx.moveTo(half, y);
          ctx.lineTo(half, y + tick);
        }
        ctx.stroke();
        ctx.setLineDash([]);
        if (deg !== 0) {
          ctx.font = font(10);
          ctx.textAlign = 'right';
          ctx.fillText(String(Math.abs(deg)), -half - 6, y + 4);
          ctx.textAlign = 'left';
          ctx.fillText(String(Math.abs(deg)), half + 6, y + 4);
        }
      }
      ctx.restore();
    }

    // --- Boresight (where the nose points)
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(cx - 22, cy);
    ctx.lineTo(cx - 9, cy);
    ctx.lineTo(cx - 4, cy + 6);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx + 4, cy + 6);
    ctx.lineTo(cx + 9, cy);
    ctx.lineTo(cx + 22, cy);
    ctx.stroke();

    // --- Flight-path marker (where the jet is actually going)
    if (t.fpv) {
      const rawX = t.fpv.x;
      const rawY = t.fpv.y;
      const fx = Math.max(54, Math.min(w - 54, rawX));
      const fy = Math.max(54, Math.min(h - 76, rawY));
      const clamped = Math.abs(fx - rawX) > 0.5 || Math.abs(fy - rawY) > 0.5;
      if (clamped || Math.hypot(fx - cx, fy - cy) > t.pxPerDeg * 4.5) {
        ctx.save();
        ctx.strokeStyle = clamped ? AMBER : MINT_DIM;
        ctx.lineWidth = 1.2;
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(fx, fy);
        ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.strokeStyle = clamped ? AMBER : MINT;
      if (clamped) ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(fx, fy, 6.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(fx - 6.5, fy);
      ctx.lineTo(fx - 18, fy);
      ctx.moveTo(fx + 6.5, fy);
      ctx.lineTo(fx + 18, fy);
      ctx.moveTo(fx, fy - 6.5);
      ctx.lineTo(fx, fy - 13);
      ctx.stroke();
      ctx.restore();

      if (t.gearDown && t.airDensity > 0) {
        const aoa = t.aoaDeg ?? 12;
        const eY = Math.max(56, Math.min(h - 78, rawY + (12 - aoa) * t.pxPerDeg));
        drawAoAEBracket(ctx, fx - 24, eY, aoa);
      }
    }
    ctx.restore();
  }

  // --- Heading tape (over a world)
  if (t.hasHorizon) {
    const tapeW = unit * 0.5;
    const y0 = h * 0.12;
    ctx.save();
    ctx.beginPath();
    ctx.rect(w / 2 - tapeW / 2, y0 - 22, tapeW, 40);
    ctx.clip();
    const ppd = tapeW / 60;
    ctx.font = font(10);
    ctx.textAlign = 'center';
    const base = Math.floor(t.headingDeg / 5) * 5;
    for (let d = base - 35; d <= base + 35; d += 5) {
      const x = w / 2 + (d - t.headingDeg) * ppd;
      const dd = ((d % 360) + 360) % 360;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y0 + (dd % 10 === 0 ? 9 : 5));
      ctx.stroke();
      if (dd % 30 === 0) {
        const label = dd === 0 ? 'N' : dd === 90 ? 'E' : dd === 180 ? 'S' : dd === 270 ? 'W' : String(dd / 10).padStart(2, '0');
        ctx.fillText(label, x, y0 - 6);
      }
    }
    ctx.restore();
    ctx.beginPath();
    ctx.moveTo(w / 2, y0 + 12);
    ctx.lineTo(w / 2 - 5, y0 + 19);
    ctx.lineTo(w / 2 + 5, y0 + 19);
    ctx.closePath();
    ctx.fill();
  }

  // --- Speed (left) and altitude (right) boxes
  const boxY = h / 2;
  const box = (x: number, label: string, value: string, sub: string, align: 'left' | 'right'): void => {
    ctx.font = font(9, 600);
    ctx.textAlign = align;
    ctx.fillStyle = MINT_DIM;
    ctx.fillText(label, x, boxY - 20);
    ctx.font = font(19, 600);
    ctx.fillStyle = MINT;
    ctx.fillText(value, x, boxY + 2);
    ctx.font = font(10);
    ctx.fillStyle = MINT_DIM;
    ctx.fillText(sub, x, boxY + 20);
    ctx.beginPath();
    const bx = align === 'left' ? x - 10 : x + 10;
    ctx.moveTo(bx, boxY - 30);
    ctx.lineTo(bx, boxY + 28);
    ctx.stroke();
  };
  const leftX = w / 2 - unit * 0.42;
  const rightX = w / 2 + unit * 0.42;
  const shownSpeedMps = t.airDensity > 0 && t.iasMps !== undefined ? t.iasMps : t.speedMps;
  const speedLbl = t.airDensity > 0 && t.iasMps !== undefined ? 'IAS' : 'SPEED';
  const aoaStr = t.aoaDeg !== undefined ? `  α ${t.aoaDeg.toFixed(1)}°` : '';
  const gPeakStr = t.gPeak !== undefined ? ` (PK ${t.gPeak.toFixed(1)})` : '';
  const speedSub =
    t.airDensity > 0
      ? `M ${t.mach.toFixed(2)}${aoaStr}  ${t.gLoad.toFixed(1)}G${gPeakStr}`
      : t.closingMps > 1
        ? `▲ ${formatSpeed(t.closingMps)}`
        : 'VACUUM';
  box(leftX, speedLbl, formatSpeed(shownSpeedMps), speedSub, 'left');

  const altInfo = resolveAltitudeTelemetry(t);
  const psStr =
    t.airDensity > 0 && t.specificExcessPowerMps !== undefined
      ? `Ps ${t.specificExcessPowerMps >= 0 ? '+' : ''}${Math.round(t.specificExcessPowerMps)}${t.specificExcessPowerMps >= 2 ? '▲' : t.specificExcessPowerMps <= -2 ? '▼' : ''}`
      : '';
  const twStr = t.twRatio !== undefined ? `T/W ${t.twRatio.toFixed(2)}` : '';
  const rightSub =
    t.airWorld
      ? `MSL ${formatAltitudeMeters(altInfo.mslM)}${twStr ? ` · ${twStr}` : ''}${psStr ? ` · ${psStr}` : ''}`
      : t.anchor
        ? `RIDING ${t.anchor.toUpperCase()}`
        : 'HELIOCENTRIC';
  const altLabel = t.airWorld
    ? (t.nearest ? `AGL · ${t.nearest.toUpperCase()}` : 'AGL')
    : (t.nearest ? `ALT · ${t.nearest.toUpperCase()}` : 'ALT');
  const altDisplay = t.airWorld ? formatDistance(altInfo.aglM / 1000) : formatDistance(t.altKm);
  box(rightX, altLabel, altDisplay, rightSub, 'right');
  if (t.airWorld) {
    ctx.font = font(9.5);
    ctx.textAlign = 'right';
    ctx.fillStyle = MINT_DIM;
    ctx.fillText(`ρ ${t.airDensity >= 0.01 ? t.airDensity.toFixed(2) : t.airDensity.toExponential(1)} kg/m³`, rightX, boxY + 34);
  }

  // --- Throttle, AB/fuel & mode pills (bottom left)
  const gx = leftX;
  const gy = h * 0.8;
  const fuelVal = t.fuelFrac ?? t.boostEnergy;
  const abStage = t.abStage ?? (t.boost > 0.66 ? 3 : t.boost > 0.33 ? 2 : t.boost > 0 ? 1 : 0);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = MINT_DIM;
  ctx.strokeRect(gx, gy - 70, 8, 70);
  ctx.fillStyle = abStage > 0 ? AMBER : MINT;
  ctx.fillRect(gx, gy - 70 * t.throttle, 8, 70 * t.throttle);
  ctx.strokeRect(gx + 16, gy - 70, 8, 70);
  ctx.fillStyle = t.boost > 0 || abStage > 0 ? 'rgba(255,160,80,0.95)' : fuelVal < 0.18 ? RED : AMBER_DIM;
  ctx.fillRect(gx + 16, gy - 70 * fuelVal, 8, 70 * fuelVal);
  ctx.font = font(9, 600);
  ctx.textAlign = 'left';
  ctx.fillStyle = MINT_DIM;
  ctx.fillText(`THR ${Math.round(t.throttle * 100)}% · FUEL ${Math.round(fuelVal * 100)}%`, gx, gy + 14);
  ctx.fillStyle = t.supercruise ? CYAN : abStage > 0 ? AMBER : MINT_DIM;
  ctx.fillText(t.supercruise ? 'SUPERCRUISE' : abStage > 0 ? `AB ZONE ${abStage}` : t.abArmed ? 'AB ARMED' : 'MILITARY', gx, gy + 26);

  const fbwLbl = `${(t.fbwMode ?? 'norm').toUpperCase()}${t.tvcActive ? '+TVC' : ''}`;
  const flpLbl = `FLP ${(t.flapMode ?? 'auto').toUpperCase()}`;
  const brkLbl = t.wheelBrakeActive ? 'W-BRK' : t.airbrakeActive ? 'BRK' : '';
  const gearLbl = t.gearDown ? 'GEAR DN' : '';
  ctx.fillStyle = t.assist ? MINT : AMBER;
  ctx.fillText(t.assist ? `FA ON · FBW ${fbwLbl}` : 'FA OFF · INERTIAL', gx + 34, gy - 58);
  ctx.fillStyle = MINT_DIM;
  ctx.fillText([flpLbl, brkLbl, gearLbl].filter(Boolean).join(' · '), gx + 34, gy - 44);
  ctx.fillStyle = MINT_DIM;
  ctx.fillText(t.view.toUpperCase(), gx + 34, gy - 30);
  if (t.aligning) {
    ctx.fillStyle = AMBER;
    ctx.fillText('ALIGNING', gx + 34, gy - 16);
  }

  // --- Other worlds: small ticks with names (clipped clear of HUD boxes & bottom bars)
  const insetsFull = safeInsets();
  const fullExclusions: HudRect[] = [
    ...tacticalExclusionZones(w, h, creditsHeight() + insetsFull.bottom, insetsFull.top),
    // Full-HUD speed/altitude side boxes and bottom-left throttle/bottom-right target readouts
    { l: leftX - 24, t: boxY - 40, r: leftX + 165, b: boxY + 42 },
    { l: rightX - 180, t: boxY - 40, r: rightX + 24, b: boxY + 48 },
    { l: leftX - 16, t: gy - 78, r: leftX + 220, b: gy + 38 },
    { l: rightX - 180, t: gy - 72, r: rightX + 16, b: gy + 10 },
  ];
  const overlapsRect = (a: HudRect, b: HudRect): boolean =>
    a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
  const placedFullMarkers: HudRect[] = [];

  ctx.shadowColor = 'rgba(0,0,0,0.6)';
  ctx.shadowBlur = 4;
  ctx.font = font(9.5);
  ctx.textAlign = 'left';
  for (const m of t.markers) {
    const upper = m.name.toUpperCase();
    const distTxt = formatDistance(m.distKm);
    const labelW = Math.max(ctx.measureText(upper).width, ctx.measureText(distTxt).width);
    const boxM: HudRect = { l: m.x - 6, t: m.y - 12, r: m.x + 10 + labelW, b: m.y + 13 };
    if (boxM.l < 8 || boxM.t < 8 || boxM.r > w - 8 || boxM.b > h - 8) continue;
    if (fullExclusions.some((z) => overlapsRect(boxM, z))) continue;
    if (placedFullMarkers.some((p) => overlapsRect(boxM, p))) continue;
    placedFullMarkers.push(boxM);

    ctx.strokeStyle = 'rgba(238,233,222,0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(m.x - 4, m.y);
    ctx.lineTo(m.x + 4, m.y);
    ctx.moveTo(m.x, m.y - 4);
    ctx.lineTo(m.x, m.y + 4);
    ctx.stroke();
    ctx.fillStyle = TEXT_DIM;
    ctx.fillText(upper, m.x + 8, m.y - 2);
    ctx.fillStyle = 'rgba(238,233,222,0.38)';
    ctx.fillText(distTxt, m.x + 8, m.y + 9);
  }

  // --- Living AI Bot Traffic IFF diamonds (full HUD)
  if (t.botContacts && t.botContacts.length > 0) {
    drawBotContacts(ctx, t.botContacts, w, h, fullExclusions, placedFullMarkers, t.timeSec);
  }

  // --- Target: a box on the real world, or an arrow at the edge pointing to it
  ctx.shadowColor = 'rgba(244,205,114,0.5)';
  ctx.shadowBlur = 6;
  ctx.strokeStyle = AMBER;
  ctx.fillStyle = AMBER;
  ctx.lineWidth = 1.5;
  const ts = t.targetScreen;
  const eta = formatEta(t.targetEtaS);
  if (ts && ts.on) {
    const s = 13;
    ctx.beginPath();
    ctx.moveTo(ts.x, ts.y - s);
    ctx.lineTo(ts.x + s, ts.y);
    ctx.lineTo(ts.x, ts.y + s);
    ctx.lineTo(ts.x - s, ts.y);
    ctx.closePath();
    ctx.stroke();
    ctx.font = font(10.5, 600);
    ctx.textAlign = 'left';
    ctx.fillText(t.target.toUpperCase(), ts.x + s + 8, ts.y - 3);
    ctx.font = font(10);
    ctx.fillStyle = AMBER_DIM;
    ctx.fillText(`${formatDistance(t.targetDistKm)} · ETA ${eta}`, ts.x + s + 8, ts.y + 10);
  } else if (ts) {
    const r = unit * 0.36;
    const ax = w / 2 + Math.cos(ts.angle) * r;
    const ay = h / 2 - Math.sin(ts.angle) * r;
    ctx.save();
    ctx.translate(ax, ay);
    ctx.rotate(-ts.angle);
    ctx.beginPath();
    ctx.moveTo(14, 0);
    ctx.lineTo(-6, -9);
    ctx.lineTo(-2, 0);
    ctx.lineTo(-6, 9);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.font = font(10, 600);
    ctx.textAlign = 'center';
    ctx.fillText(`${t.target.toUpperCase()} ${formatDistance(t.targetDistKm)}`, ax, ay + (Math.sin(ts.angle) > 0 ? 26 : -18));
  }

  // --- Target readout (bottom right)
  ctx.textAlign = 'right';
  ctx.font = font(9, 600);
  ctx.fillStyle = AMBER_DIM;
  ctx.fillText('TARGET', rightX, gy - 58);
  ctx.font = font(13, 600);
  ctx.fillStyle = AMBER;
  ctx.fillText(t.target.toUpperCase(), rightX, gy - 40);
  ctx.font = font(10);
  ctx.fillStyle = AMBER_DIM;
  ctx.fillText(formatDistance(t.targetDistKm), rightX, gy - 24);
  ctx.fillText(`ETA ${eta}`, rightX, gy - 10);

  // --- Warnings & Maneuver Cautions
  const blink = Math.floor(t.timeSec * 4) % 2 === 0;
  const gpwsPullUp =
    altInfo.gpwsMode === 'pull-up' ||
    (altInfo.terrainWarning && altInfo.gpwsMode !== 'caution') ||
    t.warning === 1;
  const gpwsCaution = !gpwsPullUp && altInfo.gpwsMode === 'caution';
  ctx.textAlign = 'center';
  if (gpwsPullUp && blink) {
    ctx.fillStyle = RED;
    ctx.shadowColor = 'rgba(255,90,70,0.7)';
    ctx.font = font(22, 700);
    ctx.fillText('TERRAIN · PULL UP', w / 2, h * 0.66);
    ctx.font = font(11, 600);
    ctx.fillStyle = 'rgba(255,220,210,0.95)';
    ctx.fillText(`AGL ${formatAltitudeMeters(altInfo.aglM)}  ·  MSL ${formatAltitudeMeters(altInfo.mslM)}`, w / 2, h * 0.66 + 20);
  } else if (gpwsCaution && blink) {
    ctx.fillStyle = AMBER;
    ctx.shadowColor = 'rgba(244,205,114,0.6)';
    ctx.font = font(18, 700);
    ctx.fillText('CAUTION · TERRAIN', w / 2, h * 0.66);
    ctx.font = font(10.5, 600);
    ctx.fillText(`AGL ${formatAltitudeMeters(altInfo.aglM)}  ·  MSL ${formatAltitudeMeters(altInfo.mslM)}`, w / 2, h * 0.66 + 18);
  } else if (t.warning === 2) {
    ctx.fillStyle = blink ? RED : AMBER;
    ctx.font = font(16, 700);
    ctx.fillText('HEAT · SOLAR CORONA', w / 2, h * 0.68);
  } else if (t.spinWarning && blink) {
    ctx.fillStyle = RED;
    ctx.font = font(16, 700);
    ctx.fillText('SPIN · STICK FWD + OPP Q/E', w / 2, h * 0.68);
  } else if (t.overGWarning && blink) {
    ctx.fillStyle = AMBER;
    ctx.font = font(15, 700);
    ctx.fillText(`OVER-G · ${t.gLoad.toFixed(1)}G`, w / 2, h * 0.68);
  } else if (t.alphaWarning && blink) {
    ctx.fillStyle = AMBER;
    ctx.font = font(14, 600);
    ctx.fillText(`HIGH ALPHA ${(t.aoaDeg ?? 0).toFixed(0)}°`, w / 2, h * 0.68);
  }
  if (t.maneuver && t.maneuver !== 'none') {
    ctx.fillStyle = CYAN;
    ctx.font = font(12, 700);
    ctx.fillText(`MANEUVER · ${t.maneuver.toUpperCase()}`, w / 2, h * 0.26);
  }
  if (t.heat > 0.15 && t.warning !== 2) {
    ctx.fillStyle = AMBER;
    ctx.font = font(11, 600);
    ctx.fillText(`PLASMA ${Math.round(t.heat * 100)}%`, w / 2, h * 0.72);
  }
}

/** Split a formatted speed ("422 m/s", "0.37 c") into its number and unit. */
function splitValue(s: string): [string, string] {
  const i = s.indexOf(' ');
  return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)];
}

/**
 * The default, minimal overlay: one large speed figure with a single line of context, thin
 * corner brackets on the real target world, a quiet throttle/boost gauge. In the cockpit and the
 * GoPro views the flight symbology is on the jet's own HUD glass instead (HudGlass).
 */
function getEarthLocation(lat?: number, lon?: number, altKm = 1): { title: string; subtitle: string; coords: string } {
  if (lat === undefined || lon === undefined) {
    return { title: 'EARTH', subtitle: 'Global Flight', coords: '' };
  }
  const latStr = `${Math.abs(lat).toFixed(4)}° ${lat >= 0 ? 'N' : 'S'}`;
  const lonStr = `${Math.abs(lon).toFixed(4)}° ${lon >= 0 ? 'E' : 'W'}`;
  const coords = `${latStr}, ${lonStr}`;

  const earthLms = landmarksFor('Earth');
  let closestDist = Infinity;
  let closestLm: Landmark | null = null;
  for (const lm of earthLms) {
    const dLat = (lat - lm.lat) * 111.0;
    const dLon = (lon - lm.lon) * 111.0 * Math.cos((lat * Math.PI) / 180);
    const distKm = Math.hypot(dLat, dLon);
    if (distKm < closestDist) {
      closestDist = distKm;
      closestLm = lm;
    }
  }

  // A landmark's name only when you are really at it (within a few km, low); otherwise the name
  // of the real place under the jet (OpenStreetMap reverse geocoding)
  const near = closestLm && closestDist < Math.min(6, 2 + altKm * 2) && altKm < 8;
  const place = placeNameAt(lat, lon, altKm);
  if (place && !near) return { title: place.title.toUpperCase(), subtitle: place.subtitle, coords };
  if (closestLm && near) {
    if (closestLm.id === 'earth-eiffel-tower') {
      return { title: 'PARIS', subtitle: 'Île-de-France, France', coords };
    }
    if (closestLm.id === 'earth-chamonix-mont-blanc') {
      return { title: 'CHAMONIX', subtitle: 'Haute-Savoie, France', coords };
    }
    if (closestLm.id === 'earth-manhattan') {
      return { title: 'NEW YORK', subtitle: 'New York, United States', coords };
    }
    if (closestLm.id === 'earth-golden-gate') {
      return { title: 'SAN FRANCISCO', subtitle: 'California, United States', coords };
    }
    if (closestLm.id === 'earth-london-tower-bridge') {
      return { title: 'LONDON', subtitle: 'Greater London, United Kingdom', coords };
    }
    if (closestLm.id === 'earth-colosseum') {
      return { title: 'ROME', subtitle: 'Lazio, Italy', coords };
    }
    if (closestLm.id === 'earth-grand-canyon') {
      return { title: 'GRAND CANYON', subtitle: 'Arizona, United States', coords };
    }
    if (closestLm.id === 'earth-everest') {
      return { title: 'MOUNT EVEREST', subtitle: 'Himalayas, Nepal / Tibet', coords };
    }
    if (closestLm.id === 'earth-matterhorn') {
      return { title: 'MATTERHORN', subtitle: 'Pennine Alps, Switzerland', coords };
    }
    if (closestLm.id === 'earth-fuji') {
      return { title: 'MOUNT FUJI', subtitle: 'Honshu, Japan', coords };
    }
    return { title: closestLm.name.toUpperCase(), subtitle: closestLm.description.slice(0, 40), coords };
  }

  let region = 'Stratosphere';
  if (lat > 35 && lat < 70 && lon > -10 && lon < 35) region = 'Europe';
  else if (lat > 25 && lat < 50 && lon > -125 && lon < -65) region = 'North America';
  else if (lat > 10 && lat < 55 && lon > 60 && lon < 145) region = 'Asia';
  else if (lat > -35 && lat < 37 && lon > -20 && lon < 50) region = 'Africa';
  else if (lat > -55 && lat < 15 && lon > -85 && lon < -35) region = 'South America';
  else if (lat > -45 && lat < -10 && lon > 110 && lon < 155) region = 'Oceania';
  else if (lat < -60) region = 'Antarctica';
  else if (lat > 65) region = 'Arctic Ocean';
  else region = 'Earth Orbit';

  return { title: region.toUpperCase(), subtitle: 'Planet Earth', coords };
}

function drawMinimal(ctx: CanvasRenderingContext2D, t: JetTelemetry, dpr: number): void {
  const w = t.width;
  const h = t.height;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.lineCap = 'round';
  const inside = t.view === 'cockpit' || t.view === 'gopro';
  const SANS = '"Montserrat", system-ui, sans-serif';
  const soft = 'rgba(255,255,255,0.92)';
  const faint = 'rgba(255,255,255,0.55)';

  // Other worlds: a dot and a name — strictly skipped inside LOC / FLT / bottom-bar / header safe zones
  const insetsMin = safeInsets();
  const minExclusions = tacticalExclusionZones(w, h, creditsHeight() + insetsMin.bottom, insetsMin.top);
  const overlapsMin = (a: HudRect, b: HudRect): boolean =>
    a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
  const placedMinMarkers: HudRect[] = [];

  ctx.shadowColor = 'rgba(0,0,0,0.55)';
  ctx.shadowBlur = 6;
  ctx.font = `500 9px ${SANS}`;
  ctx.letterSpacing = '2px';
  ctx.textAlign = 'left';
  for (const m of t.markers) {
    const upper = m.name.toUpperCase();
    const labelW = ctx.measureText(upper).width;
    const boxM: HudRect = { l: m.x - 5, t: m.y - 9, r: m.x + 10 + labelW, b: m.y + 9 };
    if (boxM.l < 8 || boxM.t < 8 || boxM.r > w - 8 || boxM.b > h - 8) continue;
    if (minExclusions.some((z) => overlapsMin(boxM, z))) continue;
    if (placedMinMarkers.some((p) => overlapsMin(boxM, p))) continue;
    placedMinMarkers.push(boxM);

    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.beginPath();
    ctx.arc(m.x, m.y, 1.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fillText(upper, m.x + 7, m.y + 3);
  }
  ctx.letterSpacing = '0px';

  // --- Living AI Bot Traffic IFF diamonds (minimal tactical HUD)
  if (t.botContacts && t.botContacts.length > 0) {
    drawBotContacts(ctx, t.botContacts, w, h, minExclusions, placedMinMarkers, t.timeSec);
  }

  // Target: four thin corner brackets on the world itself, or a chevron at the edge
  // Respect HUD exclusion zones (LOC, FLT, bottom bars, and cockpit lower MFD bay) so MOON
  // or off-world markers NEVER draw inside telemetry cards or over cockpit MFDs!
  const ts = t.targetScreen;
  const targetExclusions: HudRect[] = inside
    ? [...minExclusions, { l: w / 2 - 230, t: h - 245, r: w / 2 + 230, b: h }]
    : minExclusions;
  ctx.strokeStyle = AMBER;
  ctx.fillStyle = AMBER;
  ctx.lineWidth = 1.2;
  ctx.shadowColor = 'rgba(244,205,114,0.45)';
  if (ts && ts.on) {
    const r = 15;
    const targetBox: HudRect = { l: ts.x - 52, t: ts.y - r - 4, r: ts.x + 52, b: ts.y + r + 34 };
    if (!targetExclusions.some((z) => overlapsMin(targetBox, z))) {
      const c = 6;
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        ctx.beginPath();
        ctx.moveTo(ts.x + sx * r, ts.y + sy * (r - c));
        ctx.lineTo(ts.x + sx * r, ts.y + sy * r);
        ctx.lineTo(ts.x + sx * (r - c), ts.y + sy * r);
        ctx.stroke();
      }
      ctx.font = `600 9.5px ${SANS}`;
      ctx.letterSpacing = '2.5px';
      ctx.textAlign = 'center';
      ctx.fillText(t.target.toUpperCase(), ts.x, ts.y + r + 15);
      ctx.font = `400 9.5px ${SANS}`;
      ctx.letterSpacing = '1px';
      ctx.fillStyle = AMBER_DIM;
      ctx.fillText(`${formatDistance(t.targetDistKm)}  ·  ${formatEta(t.targetEtaS)}`, ts.x, ts.y + r + 28);
    }
  } else if (ts) {
    const unit = Math.min(w, h);
    const ax = w / 2 + Math.cos(ts.angle) * unit * 0.42;
    // Kept below the speed readout at the top of the frame
    const ay = Math.max(118, h / 2 - Math.sin(ts.angle) * unit * 0.42);
    const edgeBox: HudRect = { l: ax - 42, t: ay - 22, r: ax + 42, b: ay + 30 };
    if (!targetExclusions.some((z) => overlapsMin(edgeBox, z))) {
      ctx.save();
      ctx.translate(ax, ay);
      ctx.rotate(-ts.angle);
      ctx.beginPath();
      ctx.moveTo(-5, -7);
      ctx.lineTo(4, 0);
      ctx.lineTo(-5, 7);
      ctx.stroke();
      ctx.restore();
      ctx.font = `600 9px ${SANS}`;
      ctx.letterSpacing = '2px';
      ctx.textAlign = 'center';
      ctx.fillText(t.target.toUpperCase(), ax, ay + (Math.sin(ts.angle) > 0 ? 22 : -14));
    }
  }

  // Waypoint on Earth (a landmark chosen as the target): a diamond over the place with a pin to
  // the ground, its name, distance and time; a chevron at the edge when it is out of view
  const wp = t.waypoint;
  if (wp) {
    const WP = 'rgba(120, 220, 255, 0.95)';
    const WP_DIM = 'rgba(120, 220, 255, 0.6)';
    ctx.strokeStyle = WP;
    ctx.fillStyle = WP;
    ctx.lineWidth = 1.4;
    ctx.shadowColor = 'rgba(120, 220, 255, 0.5)';
    const dist = `${formatDistance(wp.distKm)}  ·  ${formatEta(wp.etaS)}`;
    if (wp.on) {
      const r = 9;
      ctx.beginPath();
      ctx.moveTo(wp.x, wp.y - r - 14);
      ctx.lineTo(wp.x + r, wp.y - 14);
      ctx.lineTo(wp.x, wp.y + r - 14);
      ctx.lineTo(wp.x - r, wp.y - 14);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(wp.x, wp.y + r - 14);
      ctx.lineTo(wp.x, wp.y);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(wp.x, wp.y, 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = `600 9.5px ${SANS}`;
      ctx.letterSpacing = '2.5px';
      ctx.textAlign = 'center';
      ctx.fillText(wp.name.toUpperCase(), wp.x, wp.y - r - 24);
      ctx.font = `400 9.5px ${SANS}`;
      ctx.letterSpacing = '1px';
      ctx.fillStyle = WP_DIM;
      ctx.fillText(dist, wp.x, wp.y + 16);
    } else {
      const unit = Math.min(w, h);
      const ax = w / 2 + Math.cos(wp.angle) * unit * 0.36;
      const ay = Math.max(118, h / 2 - Math.sin(wp.angle) * unit * 0.36);
      ctx.save();
      ctx.translate(ax, ay);
      ctx.rotate(-wp.angle);
      ctx.beginPath();
      ctx.moveTo(-6, -8);
      ctx.lineTo(5, 0);
      ctx.lineTo(-6, 8);
      ctx.stroke();
      ctx.restore();
      ctx.font = `600 9px ${SANS}`;
      ctx.letterSpacing = '2px';
      ctx.textAlign = 'center';
      const below = Math.sin(wp.angle) > 0 ? 22 : -24;
      ctx.fillText(wp.name.toUpperCase(), ax, ay + below);
      ctx.fillStyle = WP_DIM;
      ctx.font = `400 9px ${SANS}`;
      ctx.fillText(dist, ax, ay + below + 12);
    }
  }

  // Flight-path marker, outside only (smoothly cross-faded out before 3D HudGlass takes over)
  const extFpmAlpha = t.externalHudWeight ?? (!inside && t.view !== 'flyby' ? 1 : 0);
  if (extFpmAlpha > 0.03) {
    ctx.save();
    ctx.globalAlpha = extFpmAlpha;
    const rawX = t.fpv?.x ?? t.nose?.x ?? w / 2;
    const rawY = t.fpv?.y ?? t.nose?.y ?? h / 2;
    const cx = Math.max(46, Math.min(w - 46, rawX));
    const cy = Math.max(46, Math.min(h - 68, rawY));
    const clamped = Math.abs(cx - rawX) > 0.5 || Math.abs(cy - rawY) > 0.5;
    if (t.nose && (clamped || Math.hypot(cx - t.nose.x, cy - t.nose.y) > 48)) {
      ctx.save();
      ctx.strokeStyle = clamped ? AMBER : MINT_DIM;
      ctx.lineWidth = 1.1;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(t.nose.x, t.nose.y);
      ctx.lineTo(cx, cy);
      ctx.stroke();
      ctx.restore();
    }
    ctx.shadowColor = 'rgba(109, 252, 192, 0.55)';
    ctx.shadowBlur = 8;
    ctx.strokeStyle = clamped ? AMBER : 'rgba(109, 252, 192, 0.8)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, 20, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx - 28, cy); ctx.lineTo(cx - 20, cy);
    ctx.moveTo(cx + 20, cy); ctx.lineTo(cx + 28, cy);
    ctx.moveTo(cx, cy - 28); ctx.lineTo(cx, cy - 20);
    ctx.moveTo(cx, cy + 20); ctx.lineTo(cx, cy + 28);
    ctx.stroke();
    ctx.fillStyle = clamped ? AMBER : 'rgba(109, 252, 192, 0.9)';
    ctx.beginPath();
    ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
    ctx.fill();
    if (t.gearDown && t.airDensity > 0) {
      const aoa = t.aoaDeg ?? 12;
      const eY = Math.max(48, Math.min(h - 70, rawY + (12 - aoa) * Math.max(8, t.pxPerDeg)));
      drawAoAEBracket(ctx, cx - 32, eY, aoa);
    }
    ctx.restore();
  }
  if (!isPhone(w, h)) {
    // The tactical overlay: location and flight cards, heading tape (Earth and space alike)
    const earth = t.nearest === 'Earth' ? getEarthLocation(t.lat, t.lon, t.altKm) : null;
    const travel = t.transitName
      ? `TRANSIT · ${t.transitName.toUpperCase()} · ${Math.round(t.transitKm).toLocaleString('en-US')} KM`
      : t.speedTier !== 'Jet'
        ? t.speedTier.toUpperCase()
        : t.destinationName
          ? `P · TRANSIT TO ${t.destinationName.toUpperCase()}`
          : '';
    const insets = safeInsets();
    drawTactical(ctx, t, earth, creditsHeight() + insets.bottom, travel, insets.top);
  } else if (t.nearest === 'Earth') {
    // ── Phone: compact readouts in the bottom corners ──
    const loc = getEarthLocation(t.lat, t.lon, t.altKm);
    // On a phone (upright or on its side) the readouts sit in the bottom corners as on a big
    // screen, smaller, just above the map credits; the stick and buttons stand above them
    const phone = isPhone(w, h);
    const side = phone && w >= 560;
    const altInfo = resolveAltitudeTelemetry(t);
    const aglStr = formatAltitudeMeters(altInfo.aglM);
    const mslStr = formatAltitudeMeters(altInfo.mslM);
    const speedKmh = Math.round(t.speedMps * 3.6);
    let padR = w - Math.max(14, safeInsets().right + 8);
    let botR = h - 20;
    if (phone) {
      const insets = safeInsets();
      const base = h - Math.max(side ? 12 : 20, creditsHeight() + insets.bottom) - 8;
      const padL = Math.max(14, insets.left + 8);
      padR = w - Math.max(14, insets.right + 8);
      botR = base;
      ctx.shadowColor = 'rgba(0,0,0,0.7)';
      ctx.shadowBlur = 6;
      ctx.strokeStyle = 'rgba(109, 252, 192, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(padL, base - 46);
      ctx.lineTo(padL, base + 2);
      ctx.lineTo(padL + 46, base + 2);
      ctx.moveTo(padR, base - 52);
      ctx.lineTo(padR, base + 2);
      ctx.lineTo(padR - 46, base + 2);
      ctx.stroke();
      // Draw right telemetry first so we can measure its exact left edge and give location text the full free gap
      let minRightX = padR - 46;
      const row = (label: string, value: string, y: number, size: number, colour: string): void => {
        ctx.textAlign = 'right';
        ctx.font = `600 ${size}px ${MONO}`;
        ctx.fillStyle = colour;
        ctx.fillText(value, padR - 9, y);
        const vw = ctx.measureText(value).width;
        ctx.font = `600 8px ${MONO}`;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
        ctx.fillText(label, padR - 9 - vw - 6, y);
        const lw = ctx.measureText(label).width;
        minRightX = Math.min(minRightX, padR - 9 - vw - 6 - lw);
      };
      const aglColor = altInfo.gpwsMode === 'pull-up' ? RED : altInfo.gpwsMode === 'caution' ? AMBER : '#ffffff';
      row('AGL', aglStr, base - 40, 11.5, aglColor);
      row('MSL', mslStr, base - 28, 10, CYAN);
      row('SPD', `${speedKmh.toLocaleString('en-US')} KM/H`, base - 15, 11.5, '#ffffff');
      row('MACH', t.mach.toFixed(2), base - 1, 13.5, t.mach >= 1.0 ? 'rgba(109, 252, 192, 0.95)' : '#ffffff');
      const maxLocW = Math.max(84, Math.min(w * 0.56, minRightX - (padL + 9) - 14));
      ctx.textAlign = 'left';
      ctx.font = `700 12px ${MONO}`;
      ctx.fillStyle = '#ffffff';
      ctx.fillText(fitText(ctx, loc.title, maxLocW), padL + 9, base - 29);
      ctx.font = `500 10px ${SANS}`;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.72)';
      ctx.fillText(fitText(ctx, loc.subtitle, maxLocW), padL + 9, base - 16);
      if (loc.coords) {
        ctx.font = `500 9px ${MONO}`;
        ctx.fillStyle = 'rgba(109, 252, 192, 0.9)';
        ctx.fillText(fitText(ctx, loc.coords, maxLocW), padL + 9, base - 3);
      }
      botR = base + 34;
    }
    // Travel: the speed tier (J), and a transit under way (P)
    ctx.font = `600 9.5px ${MONO}`;
    ctx.fillStyle = 'rgba(244, 205, 114, 0.9)';
    const travel = t.transitName
      ? `TRANSIT · ${t.transitName.toUpperCase()} · ${Math.round(t.transitKm).toLocaleString('en-US')} KM`
      : t.speedTier !== 'Jet'
        ? t.speedTier.toUpperCase()
        : t.destinationName
          ? `P · TRANSIT TO ${t.destinationName.toUpperCase()}`
          : '';
    if (travel) ctx.fillText(travel, padR - 12, botR - 88);
  } else {
    const [num, unitTxt] = splitValue(formatSpeed(t.speedMps));
  
    ctx.shadowColor = 'rgba(0,0,0,0.5)';
    ctx.shadowBlur = 12;
    ctx.textAlign = 'center';
    ctx.fillStyle = soft;
    const narrow = w < 820 || h < 480;
    ctx.font = `200 ${narrow ? 30 : inside ? 34 : 44}px ${SANS}`;
    ctx.letterSpacing = '1px';
    const top = narrow ? 76 : inside ? 54 : 62;
    ctx.fillText(num, w / 2, top);
    ctx.font = `500 9px ${SANS}`;
    ctx.letterSpacing = '3.5px';
    ctx.fillStyle = faint;
    const context = `${unitTxt.toUpperCase()}  ·  ${formatDistance(t.altKm).toUpperCase()} FROM ${t.nearest.toUpperCase()}`;
    ctx.fillText(context, w / 2, top + 20);
  }

  // Throttle and boost: twenty quiet segments and a hairline (a phone has its throttle slider,
  // and the bottom of its screen belongs to the thumbs)
  ctx.shadowBlur = 0;
  if (!isPhone(w, h)) {
    const segW = 7;
    const gap = 3;
    const n = 20;
    const total = n * segW + (n - 1) * gap;
    const bx = w / 2 - total / 2;
    // Lift cleanly above 2-line Google Earth / Map credits bar + safe-area insets (strict >= 16px air gap!)
    const botClear = Math.max(0, creditsHeight() + safeInsets().bottom);
    const by = h - Math.max(54, botClear + 36);
    for (let i = 0; i < n; i++) {
      const on = (i + 0.5) / n <= t.throttle;
      ctx.fillStyle = on ? (t.boost > 0 ? 'rgba(255,170,90,0.95)' : 'rgba(255,255,255,0.85)') : 'rgba(255,255,255,0.16)';
      ctx.fillRect(bx + i * (segW + gap), by, segW, 3);
    }
    ctx.fillStyle = 'rgba(255,255,255,0.1)';
    ctx.fillRect(bx, by + 8, total, 1);
    const fuelVal = t.fuelFrac ?? t.boostEnergy;
    const abStage = t.abStage ?? (t.boost > 0.66 ? 3 : t.boost > 0.33 ? 2 : t.boost > 0 ? 1 : 0);
    ctx.fillStyle = t.boost > 0 || abStage > 0 ? 'rgba(255,170,90,0.95)' : fuelVal < 0.18 ? RED : AMBER_DIM;
    ctx.fillRect(bx, by + 8, total * Math.max(0, Math.min(1, fuelVal)), 1);
    ctx.font = `500 8px ${SANS}`;
    ctx.letterSpacing = '2.4px';
    ctx.fillStyle = 'rgba(255,255,255,0.48)';
    ctx.textAlign = 'center';
    const modeParts = [
      t.assist ? `FBW ${(t.fbwMode ?? 'norm').toUpperCase()}${t.tvcActive ? '+TVC' : ''}` : 'INERTIAL',
      t.flapMode && t.flapMode !== 'auto' ? `FLP ${t.flapMode.toUpperCase()}` : '',
      t.wheelBrakeActive ? 'W-BRK' : t.airbrakeActive ? 'BRK' : '',
      t.gearDown ? 'GEAR' : '',
      t.supercruise ? 'SUPR' : abStage > 0 ? `AB${abStage}` : '',
      t.view.toUpperCase(),
      t.aligning ? 'ALIGNING' : '',
    ].filter(Boolean);
    ctx.fillText(modeParts.join('  ·  '), w / 2, by + 19);
    ctx.letterSpacing = '0px';
  }

  // Warnings
  const blink = Math.floor(t.timeSec * 4) % 2 === 0;
  // (on a big screen the tactical overlay draws its own warning box)
  const small = isPhone(w, h);
  const altInfoWarn = resolveAltitudeTelemetry(t);
  const smallPullUp = altInfoWarn.gpwsMode === 'pull-up' || (altInfoWarn.terrainWarning && altInfoWarn.gpwsMode !== 'caution') || t.warning === 1;
  const smallCaution = !smallPullUp && altInfoWarn.gpwsMode === 'caution';
  if (small && smallPullUp && blink) {
    ctx.fillStyle = RED;
    ctx.font = `700 13px ${SANS}`;
    ctx.letterSpacing = '4px';
    ctx.textAlign = 'center';
    ctx.fillText('TERRAIN · PULL UP', w / 2, h * 0.64);
    ctx.font = `600 9.5px ${MONO}`;
    ctx.letterSpacing = '1px';
    ctx.fillStyle = 'rgba(255,228,220,0.95)';
    ctx.fillText(`AGL ${formatAltitudeMeters(altInfoWarn.aglM)} · MSL ${formatAltitudeMeters(altInfoWarn.mslM)}`, w / 2, h * 0.64 + 16);
  } else if (small && smallCaution && blink) {
    ctx.fillStyle = AMBER;
    ctx.font = `700 12px ${SANS}`;
    ctx.letterSpacing = '4px';
    ctx.textAlign = 'center';
    ctx.fillText('CAUTION · TERRAIN', w / 2, h * 0.64);
  } else if (small && t.warning === 2) {
    ctx.fillStyle = blink ? RED : AMBER;
    ctx.font = `600 12px ${SANS}`;
    ctx.letterSpacing = '5px';
    ctx.textAlign = 'center';
    ctx.fillText('HEAT  ·  SOLAR CORONA', w / 2, h * 0.66);
  }
  ctx.letterSpacing = '0px';
}

/** A phone (narrow, or on its side and short) with a touch screen: the on-screen controls take the bottom of it. */
function isPhone(w: number, h = Infinity): boolean {
  if ((w >= 560 && h >= 500) || typeof window === 'undefined') return false;
  // The same test as the on-screen controls (useScreen): a touch screen without a mouse
  return !!(window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0) && !window.matchMedia?.('(pointer: fine)').matches;
}

let cachedInsets = { top: 0, bottom: 0, left: 0, right: 0 };
let insetsAt = 0;
function safeInsets(): { top: number; bottom: number; left: number; right: number } {
  const now = performance.now();
  if (now - insetsAt > 600 && typeof document !== 'undefined' && typeof getComputedStyle !== 'undefined') {
    insetsAt = now;
    const cs = getComputedStyle(document.documentElement);
    const px = (v: string): number => {
      const n = parseFloat(v);
      return Number.isFinite(n) ? n : 0;
    };
    cachedInsets = {
      top: px(cs.scrollPaddingTop),
      bottom: px(cs.scrollPaddingBottom),
      left: px(cs.scrollPaddingLeft),
      right: px(cs.scrollPaddingRight),
    };
  }
  return cachedInsets;
}

/**
 * Height of the map credits along the bottom (Google's list changes with the place and wraps on a
 * narrow screen), read at most twice a second; 0 when none are shown.
 */
let creditsH = 0;
let creditsAt = 0;
function creditsHeight(): number {
  const now = performance.now();
  if (now - creditsAt > 300 && typeof document !== 'undefined') {
    creditsAt = now;
    const el = document.querySelector<HTMLElement>('.photoreal-attribution');
    if (el && el.style.display !== 'none') {
      const rect = el.getBoundingClientRect();
      // Measure true occupied bottom pixels (includes bottom CSS margin + 2-line text wrapping!)
      const fromBottom = rect.height > 0 ? Math.max(0, Math.ceil(window.innerHeight - rect.top)) : 0;
      creditsH = Math.max(el.offsetHeight, fromBottom);
    } else {
      creditsH = 0;
    }
  }
  return creditsH;
}

/** The text, cut with an ellipsis to fit `maxW` pixels in the current font. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(`${s}…`).width > maxW) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}

function draw(ctx: CanvasRenderingContext2D, t: JetTelemetry, dpr: number): void {
  if (t.fullHud) drawFull(ctx, t, dpr);
  else drawMinimal(ctx, t, dpr);
}

const MANEUVER_HINTS: Record<ManeuverKind, string> = {
  none: '',
  cobra: 'PUGACHEV COBRA · PITCHING PAST STALL · RELEASE V OR PUSH STICK FWD TO RECOVER',
  kulbit: 'KULBIT 360° · TVC FULL-LOOP POST-STALL SOMERSAULT',
  herbst: 'HERBST J-TURN · HIGH-ALPHA TVC HEADING REVERSAL',
  'high-g-drift': 'HIGH-G DRIFT · G-LIMITER OVERRIDE ACTIVE (+11.5G)',
  spin: 'SPIN RECOVERY · STICK FORWARD + OPPOSITE Q / E RUDDER',
  flare: 'LANDING FLARE · HOLD 11–13° α IN E-BRACKET · TAB BRAKES ON TOUCHDOWN',
};

interface JetHUDProps {
  controller: JetController;
  onExit: () => void;
  onOpenHangar?: () => void;
}

export const JetHUD: React.FC<JetHUDProps> = ({ controller, onExit, onOpenHangar }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cobraHintSecRef = useRef(0);
  const [slow, setSlow] = useState({
    target: controller.target,
    view: controller.view,
    assist: controller.assist,
    help: controller.helpOpen,
    status: '',
    muted: false,
    nearest: '',
    landMenu: false,
    landing: '',
    landingKm: 0,
    weather: 'Clear',
    weatherMode: 'auto',
    time: '',
    sky: '',
    fbwMode: 'NORM',
    flapMode: 'AUTO',
    fuelPct: 100,
    maneuver: 'none' as ManeuverKind,
    promptText: '',
    promptTone: 'mint' as 'mint' | 'amber' | 'red',
    goproLensMode: controller.flightCamera.goproLensMode,
    goproRollMode: controller.flightCamera.goproRollMode,
    flightLensStyle: controller.flightCamera.flightLensStyle,
  });
  const [listOpen, setListOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [helpTab, setHelpTab] = useState<'keys' | 'spec'>('keys');
  const { compact, touch, narrow, landscapeShort, vw } = useScreen();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const mythHud = new MythHudFx();
    let lastMythEventSeq = controller.telemetry.mythEventSeq ?? 0;
    let wasMythSkin = controller.telemetry.skinId === 'myth_sovereign';
    let lastSlow = 0;
    let lastManeuver: ManeuverKind = 'none';
    let lastTelemetry: JetTelemetry | null = null;
    const syncCanvasAndDraw = (t: JetTelemetry): void => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const cw = canvas.clientWidth || t.width;
      const ch = canvas.clientHeight || t.height;
      const W = Math.max(1, Math.round(cw * dpr));
      const H = Math.max(1, Math.round(ch * dpr));
      if (canvas.width !== W || canvas.height !== H) {
        canvas.width = W;
        canvas.height = H;
      }
      draw(ctx, t, dpr);
      const isMyth = t.skinId === 'myth_sovereign';
      if (isMyth) {
        const seq = t.mythEventSeq ?? 0;
        if (seq !== lastMythEventSeq) {
          lastMythEventSeq = seq;
          const kind = t.mythEventKind;
          const label = t.mythEventLabel ?? '';
          const sub = t.mythEventSub ?? '';
          const tier = t.mythEventTier ?? Math.max(1, t.mythChargeTier ?? 1);
          if (kind === 'ritual') {
            mythHud.triggerRitualOverlay();
            if (label) mythHud.triggerCrestBanner(label, sub, tier);
          } else if (kind === 'banner') {
            mythHud.triggerCrestBanner(label, sub, tier);
          } else if (kind === 'shockwave') {
            mythHud.triggerHitmarker(label, tier, t.mythEventScreenX, t.mythEventScreenY);
            mythHud.triggerCrestBanner(label, sub, tier);
          } else if (kind === 'hitmarker') {
            mythHud.triggerHitmarker(label, tier, t.mythEventScreenX, t.mythEventScreenY);
            if (t.mythEventBanner) {
              mythHud.triggerCrestBanner(label, sub, tier);
            }
          }
        }
        const rawRitual = t.mythRitualPhase ?? 0;
        const ritualPhase = rawRitual > 0 && rawRitual < 1 ? rawRitual : 0;
        mythHud.render(ctx, {
          width: t.width,
          height: t.height,
          dpr,
          timeSec: performance.now() * 0.001,
          active: true,
          charge: t.mythCharge ?? 0.25,
          tier: t.mythChargeTier ?? 0,
          ritualPhase,
          ab: t.boost > 0 ? 1 : Math.max(0, (t.throttle - 0.85) / 0.15),
          gLoad: t.gLoad,
          mach: t.mach,
          reticleX: t.fpv?.x ?? t.nose?.x ?? t.width / 2,
          reticleY: t.fpv?.y ?? t.nose?.y ?? t.height / 2,
          showReticle: t.view !== 'flyby',
        });
      } else if (wasMythSkin) {
        mythHud.reset();
        lastMythEventSeq = t.mythEventSeq ?? 0;
      }
      wasMythSkin = isMyth;
    };
    const onResize = (): void => {
      insetsAt = 0;
      creditsAt = 0;
      if (lastTelemetry) syncCanvasAndDraw(lastTelemetry);
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    ro?.observe(canvas);
    window.visualViewport?.addEventListener('resize', onResize);

    const unsub = controller.subscribe((raw) => {
      const t = raw as JetTelemetry;
      if (!t.active) return;
      lastTelemetry = t;
      syncCanvasAndDraw(t);
      // Sync DOM immediately on maneuver transition (zero stale COBRA/KULBIT mismatch), else ~4 Hz
      const curMan: ManeuverKind = t.maneuver ?? 'none';
      if (t.timeSec - lastSlow > 0.25 || curMan !== lastManeuver) {
        lastSlow = t.timeSec;
        lastManeuver = curMan;
        const status = t.airWorld
          ? `IN ${t.airWorld.toUpperCase()}'S AIR`
          : t.anchor && t.anchor !== 'Sun'
            ? `NEAR ${t.anchor.toUpperCase()}`
            : 'INTERPLANETARY SPACE';
        const landingKm = Math.round(t.landingDistKm);
        const hh = Math.floor(t.localTime);
        const time = t.nearest && t.nearest !== 'Sun' && t.hasHorizon ? `${String(hh).padStart(2, '0')}:${String(Math.floor((t.localTime - hh) * 60)).padStart(2, '0')}` : '';
        const fbwMode = (t.fbwMode ?? 'norm').toUpperCase();
        const flapMode = (t.flapMode ?? 'auto').toUpperCase();
        const fuelPct = Math.round(Math.max(0, Math.min(1, t.fuelFrac ?? t.boostEnergy)) * 100);
        const maneuver: ManeuverKind = t.maneuver ?? 'none';
        const goproLensMode = t.goproLensMode ?? 'superview';
        const goproRollMode = t.goproRollMode ?? 'fpv';
        const flightLensStyle = t.flightLensStyle ?? 'wide';

        const altInfoSlow = resolveAltitudeTelemetry(t);
        let promptText = '';
        let promptTone: 'mint' | 'amber' | 'red' = 'mint';
        if (altInfoSlow.terrainWarning || t.spinWarning) {
          // TacticalHud / drawFull renders the dedicated hazard-striped GPWS & SPIN alerts; keep the lower lane clear!
          promptText = '';
        } else if (t.gearDown && t.onGround && t.speedMps > 4) {
          promptText = 'ROLLOUT · HOLD TAB / ; FOR WHEEL BRAKES';
          promptTone = 'mint';
        } else if (t.gearDown && t.airDensity > 0 && altInfoSlow.aglM > 0.5 && altInfoSlow.aglM < 35 && !t.onGround) {
          promptText = 'FLARE 11–13° α IN E-BRACKET · TAB BRAKES ON TOUCHDOWN';
          promptTone = 'mint';
        } else if (
          t.airDensity > 0.05 &&
          t.speedMps >= 110 &&
          t.speedMps <= 260 &&
          !t.gearDown &&
          maneuver === 'none'
        ) {
          cobraHintSecRef.current += 0.25;
          if (cobraHintSecRef.current <= 6.5) {
            promptText = 'PSM ENVELOPE · V COBRA · HOLD V TVC · SPACE+TAB DRIFT';
            promptTone = 'amber';
          }
        }

        setSlow((s) =>
          s.target === t.target &&
          s.view === t.view &&
          s.assist === t.assist &&
          s.help === t.helpOpen &&
          s.status === status &&
          s.muted === t.muted &&
          s.nearest === t.nearest &&
          s.landMenu === t.landMenu &&
          s.landing === t.landingName &&
          s.landingKm === landingKm &&
          s.weather === t.weather &&
          s.weatherMode === t.weatherMode &&
          s.time === time &&
          s.sky === t.skyEvent &&
          s.fbwMode === fbwMode &&
          s.flapMode === flapMode &&
          s.fuelPct === fuelPct &&
          s.maneuver === maneuver &&
          s.promptText === promptText &&
          s.promptTone === promptTone &&
          s.goproLensMode === goproLensMode &&
          s.goproRollMode === goproRollMode &&
          s.flightLensStyle === flightLensStyle
            ? s
            : {
                target: t.target,
                view: t.view,
                assist: t.assist,
                help: t.helpOpen,
                status,
                muted: t.muted,
                nearest: t.nearest,
                landMenu: t.landMenu,
                landing: t.landingName,
                landingKm,
                weather: t.weather,
                weatherMode: t.weatherMode,
                time,
                sky: t.skyEvent,
                fbwMode,
                flapMode,
                fuelPct,
                maneuver,
                promptText,
                promptTone,
                goproLensMode,
                goproRollMode,
                flightLensStyle,
              },
        );
      }
    });
    return () => {
      unsub();
      mythHud.reset();
      ro?.disconnect();
      window.visualViewport?.removeEventListener('resize', onResize);
    };
  }, [controller]);

  // Keep controls collapsed by default so the HUD & LOC/flight cards stay unobstructed (H or Help button toggles)
  useEffect(() => {
    controller.helpOpen = false;
  }, [controller]);

  const names = controller.bodyNames();
  const spacecraftCatalog = useMemo(() => CatalogueManager.getSpacecraftCatalog(), []);
  const spacecraftNames = useMemo(() => new Set(spacecraftCatalog.map((c) => c.name)), [spacecraftCatalog]);
  const worldTargetNames = useMemo(() => names.filter((n) => !spacecraftNames.has(n)), [names, spacecraftNames]);
  const [targetTab, setTargetTab] = useState<'worlds' | 'craft'>(() =>
    spacecraftNames.has(controller.target) ? 'craft' : 'worlds'
  );
  const [craftQuery, setCraftQuery] = useState('');
  const filteredCraft = useMemo(() => {
    const q = craftQuery.trim().toLowerCase();
    if (!q) return spacecraftCatalog;
    return spacecraftCatalog.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.shortName.toLowerCase().includes(q) ||
        c.hostBody.toLowerCase().includes(q) ||
        c.agency.toLowerCase().includes(q) ||
        c.role.toLowerCase().includes(q) ||
        c.missionGroup.toLowerCase().includes(q)
    );
  }, [spacecraftCatalog, craftQuery]);
  const [landQuery, setLandQuery] = useState('');
  const [landHits, setLandHits] = useState<Landmark[]>([]);
  const [searchingLand, setSearchingLand] = useState(false);
  useEffect(() => {
    const q = landQuery.trim();
    if (q.length < 2) {
      setLandHits([]);
      setSearchingLand(false);
      return;
    }
    const ctrl = new AbortController();
    setSearchingLand(true);
    const timer = window.setTimeout(() => {
      searchEarthPlaces(q, ctrl.signal)
        .then((hits) => {
          if (!ctrl.signal.aborted) {
            setLandHits(hits);
            setSearchingLand(false);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setSearchingLand(false);
        });
    }, 260);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [landQuery]);
  const spec = useMemo(() => getAirframeSpec(controller.airframeId), [controller.airframeId]);
  const combatMass = useMemo(() => combatMassKg(spec), [spec]);
  const combatTw = useMemo(() => (spec.wetThrustN / (combatMass * 9.80665)).toFixed(2), [spec, combatMass]);
  const stop = (e: React.SyntheticEvent): void => e.stopPropagation();
  // Everything that is not the target, landing, camera or exit: inline on wide screens, behind a
  // menu button on narrow ones (where one row of them ran into the status and the speed)
  const extras = (
    <>
        <TravelButtons controller={controller} />
        <IconButton icon="hour-back" label="Earlier" state="−1 h" title="Earlier: one hour back ([)" onClick={() => controller.shiftTime(-1)} />
        <IconButton icon="hour-on" label="Later" state="+1 h" title="Later: one hour on (])" onClick={() => controller.shiftTime(1)} />
        <IconButton
          icon={(`weather-${slow.weatherMode === 'auto' ? 'auto' : slow.weatherMode}`) as IconName}
          label="Weather"
          state={slow.weatherMode === 'auto' ? `live · ${slow.weather}` : slow.weatherMode}
          on={slow.weatherMode !== 'auto'}
          title="Weather (Y): auto follows each world's climate"
          onClick={() => controller.cycleWeather()}
        />
        <IconButton
          icon="scale"
          label="World size"
          state={WORLD_SCALE === 1 ? 'true scale' : `×${WORLD_SCALE}`}
          on={WORLD_SCALE === 1}
          title="World size: true scale, or the worlds drawn 30 or 60 times larger (distances always true). Reloads and puts you back in the cockpit."
          onClick={() => {
            const i = WORLD_SCALE_OPTIONS.findIndex((o) => o.value === WORLD_SCALE);
            const next = WORLD_SCALE_OPTIONS[(i + 1) % WORLD_SCALE_OPTIONS.length].value;
            try {
              localStorage.setItem(WORLD_SCALE_KEY, String(next));
              sessionStorage.setItem(JET_RESUME_KEY, controller.target);
            } catch {
              return;
            }
            window.location.reload();
          }}
        />
        <IconButton
          icon="aircraft"
          label="Aircraft"
          state={controller.airframeId === 'gripen' ? 'Gripen' : 'Su-30'}
          title={`Switch aircraft (${spec.displayName} · ${spec.hasTvc ? '3D TVC' : 'Canard-Delta'}): switch between JAS 39C Gripen and Su-30MKK. Reloads and puts you back in the cockpit.`}
          onClick={() => {
            try {
              localStorage.setItem(AIRFRAME_KEY, controller.airframeId === 'gripen' ? 'su30' : 'gripen');
              sessionStorage.setItem(JET_RESUME_KEY, controller.target);
            } catch {
              return;
            }
            window.location.reload();
          }}
        />
        <EraButton controller={controller} />
        <IconButton icon={slow.assist ? 'assist' : 'inertial'} label="Flight assist" state={slow.assist ? 'on' : 'inertial'} on={!slow.assist} title="Flight assist (G): off for pure Newtonian drift" onClick={() => controller.toggleAssist()} />
        <IconButton icon={slow.muted ? 'muted' : 'sound'} label="Sound" state={slow.muted ? 'muted' : 'on'} title="Engine sound (N)" onClick={() => { controller.audio.muted = !controller.audio.muted; }} />
        <a
          href={`${import.meta.env.BASE_URL}walk/`}
          title="Walk Mode: Explore 1:1 Photorealistic Times Square, NYC on foot"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 30,
            padding: '0 10px',
            borderRadius: 999,
            background: 'rgba(10, 14, 24, 0.72)',
            border: '1px solid rgba(120, 220, 255, 0.35)',
            color: '#d8f4ff',
            fontFamily: 'var(--font-mono, monospace)',
            fontSize: 10,
            letterSpacing: '0.14em',
            textDecoration: 'none',
            pointerEvents: 'auto',
          }}
        >
          WALK NYC
        </a>
        <IconButton icon="help" label="Controls" on={slow.help} title="Controls (H)" onClick={() => { controller.helpOpen = !controller.helpOpen; }} />
    </>
  );

  const [everestHold, setEverestHold] = useState(false);
  const everestProcActive = Boolean(EverestProceduralRegion.current?.active);

  return (
    <div className="hud-root" style={{ pointerEvents: 'none' }}>
      <canvas ref={canvasRef} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }} />
      <EraTitle controller={controller} />
      <LandingFade controller={controller} />
      {everestProcActive && !compact && (
        <div
          onMouseDown={stop}
          style={{
            position: 'absolute',
            left: 'max(18px, calc(env(safe-area-inset-left, 0px) + 12px))',
            top: 'calc(env(safe-area-inset-top, 0px) + 178px)',
            zIndex: 6,
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: '7px 8px',
            borderRadius: 6,
            background: 'rgba(6, 10, 16, 0.74)',
            border: '1px solid rgba(109, 252, 192, 0.32)',
            backdropFilter: 'blur(8px)',
            fontFamily: 'var(--sol-mono)',
            pointerEvents: 'auto',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 8.5, letterSpacing: '0.14em', color: '#7cffcb', paddingBottom: 3, borderBottom: '1px solid rgba(109, 252, 192, 0.16)' }}>
            <span>EVEREST 1:1 · ZERO-API</span>
            <button
              type="button"
              onClick={() => {
                const next = !everestHold;
                setEverestHold(next);
                controller.hold = next;
              }}
              style={{
                fontSize: 8,
                padding: '1px 5px',
                borderRadius: 3,
                cursor: 'pointer',
                background: everestHold ? 'rgba(244, 205, 114, 0.25)' : 'rgba(255,255,255,0.08)',
                border: `1px solid ${everestHold ? 'rgba(244, 205, 114, 0.65)' : 'rgba(255,255,255,0.2)'}`,
                color: everestHold ? '#ffd97d' : 'rgba(255,255,255,0.8)',
                letterSpacing: '0.1em',
              }}
            >
              {everestHold ? 'HOLD ON' : 'FLYING'}
            </button>
          </div>
          {EVEREST_VANTAGES.map((v, idx) => (
            <button
              key={v.id}
              type="button"
              onClick={() => controller.onEverestVantage?.(idx, everestHold)}
              style={{
                textAlign: 'left',
                fontSize: 9,
                padding: '3px 6px',
                borderRadius: 3,
                cursor: 'pointer',
                background: 'rgba(255,255,255,0.05)',
                border: '1px solid rgba(255,255,255,0.10)',
                color: 'rgba(235, 244, 252, 0.9)',
                letterSpacing: '0.07em',
              }}
            >
              {idx + 1}. {v.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setEverestHold(false);
              controller.hold = false;
              controller.onEverestCompareOriginal?.();
            }}
            style={{
              marginTop: 2,
              textAlign: 'center',
              fontSize: 8.5,
              padding: '3px 6px',
              borderRadius: 3,
              cursor: 'pointer',
              background: 'rgba(120, 190, 255, 0.14)',
              border: '1px solid rgba(120, 190, 255, 0.35)',
              color: '#b8e2ff',
              letterSpacing: '0.1em',
            }}
          >
            COMPARE ORIGINAL EVEREST
          </button>
        </div>
      )}
      <EraHint controller={controller} />
      <RadioSubtitle controller={controller} />
      <PitchQuestion controller={controller} />
      {touch && <TouchControls controller={controller} />}

      {/* Where you are, top left: quiet */}
      <div
        style={
          // Up out of the view: on portrait phone just under the buttons, on landscape/tablet beside them
          compact && narrow
            ? {
                position: 'absolute',
                top: 'calc(env(safe-area-inset-top, 0px) + 54px)',
                left: 'max(12px, env(safe-area-inset-left, 0px))',
                right: 'max(12px, env(safe-area-inset-right, 0px))',
                textAlign: 'center',
                fontFamily: 'Montserrat, system-ui, sans-serif',
                textShadow: '0 1px 4px rgba(0,0,0,0.88), 0 0 10px rgba(0,0,0,0.5)',
                pointerEvents: 'none',
              }
            : compact
              ? {
                  position: 'absolute',
                  top: landscapeShort ? 'max(8px, env(safe-area-inset-top, 0px))' : 'calc(env(safe-area-inset-top, 0px) + 48px)',
                  left: 'max(12px, env(safe-area-inset-left, 0px))',
                  maxWidth: 'min(260px, 38vw)',
                  fontFamily: 'Montserrat, system-ui, sans-serif',
                  textShadow: '0 1px 4px rgba(0,0,0,0.88), 0 0 10px rgba(0,0,0,0.5)',
                  pointerEvents: 'none',
                }
              : {
                  position: 'absolute',
                  top: 'max(14px, calc(env(safe-area-inset-top, 0px) + 8px))',
                  left: 'max(18px, calc(env(safe-area-inset-left, 0px) + 12px))',
                  maxWidth: 'min(254px, calc(50vw - 245px))',
                  padding: '7px 11px',
                  borderRadius: 8,
                  background: 'rgba(4, 10, 14, 0.48)',
                  border: '1px solid rgba(255, 255, 255, 0.09)',
                  backdropFilter: 'blur(6px)',
                  WebkitBackdropFilter: 'blur(6px)',
                  fontFamily: 'Montserrat, system-ui, sans-serif',
                  textShadow: '0 1px 4px rgba(0,0,0,0.85)',
                  pointerEvents: 'none',
                }
        }
      >
        <div style={{ fontSize: 9, letterSpacing: '0.42em', color: 'rgba(244,205,114,0.92)' }}>{controller.airframe.anchors.name}</div>
        <div style={{ fontSize: 9, letterSpacing: '0.32em', color: 'rgba(255,255,255,0.82)', marginTop: 4 }}>{slow.status}</div>
        <div style={{ fontSize: 8.5, letterSpacing: '0.26em', color: 'rgba(109,252,192,0.88)', marginTop: 4 }}>
          FBW {slow.fbwMode} · FLP {slow.flapMode} · FUEL {slow.fuelPct}%
        </div>
        {slow.time && !landscapeShort && (
          <div style={{ fontSize: 9, letterSpacing: '0.32em', color: 'rgba(255,255,255,0.68)', marginTop: 4 }}>
            LOCAL {slow.time}
            {slow.weather !== 'Clear' || slow.weatherMode !== 'auto' ? ` · ${slow.weather.toUpperCase()}` : ''}
          </div>
        )}
        {slow.sky && (
          <div style={{ fontSize: 9, letterSpacing: '0.3em', color: 'rgba(244,205,114,0.9)', marginTop: 4 }}>{slow.sky}</div>
        )}
        {slow.landing && (
          <div style={{ fontSize: 9, letterSpacing: '0.3em', color: 'var(--sol-mint)', marginTop: 4 }}>
            LANDING · {slow.landing.toUpperCase()} · {slow.landingKm.toLocaleString('en-US')} KM
          </div>
        )}
        <FpsCounter style={{ marginTop: 4 }} />
      </div>

      {/* Non-intrusive maneuver banner and contextual micro-prompt (strictly inside center lane above throttle & credits) */}
      {((slow.maneuver !== 'none' && slow.maneuver !== 'spin') || slow.promptText) && (
        <div
          style={{
            position: 'absolute',
            left: '50%',
            bottom: touch
              ? 'calc(env(safe-area-inset-bottom, 0px) + 104px)'
              : compact
                ? 'calc(env(safe-area-inset-bottom, 0px) + 98px)'
                : `calc(env(safe-area-inset-bottom, 0px) + ${Math.max(96, creditsHeight() + 64)}px)`,
            transform: 'translateX(-50%)',
            pointerEvents: 'none',
            zIndex: 3,
            maxWidth: compact
              ? 'min(92vw, 500px)'
              : `${Math.max(230, Math.min(400, Math.round(vw - 920)))}px`,
            textAlign: 'center',
            lineHeight: 1.45,
            padding: '5px 11px',
            borderRadius: 4,
            backdropFilter: 'blur(8px)',
            WebkitBackdropFilter: 'blur(8px)',
            background:
              slow.promptTone === 'red'
                ? 'rgba(56, 10, 10, 0.8)'
                : slow.promptTone === 'amber'
                  ? 'rgba(20, 16, 7, 0.78)'
                  : 'rgba(6, 18, 16, 0.76)',
            border: `1px solid ${
              slow.promptTone === 'red'
                ? 'rgba(255, 110, 96, 0.7)'
                : slow.promptTone === 'amber'
                  ? 'rgba(244, 205, 114, 0.48)'
                  : 'rgba(109, 252, 192, 0.44)'
            }`,
            fontFamily: 'var(--sol-mono)',
            fontSize: narrow ? 8.5 : 9,
            letterSpacing: narrow ? '0.08em' : '0.13em',
            color:
              slow.promptTone === 'red'
                ? 'rgba(255, 130, 116, 0.96)'
                : slow.promptTone === 'amber'
                  ? 'rgba(244, 205, 114, 0.94)'
                  : 'rgba(109, 252, 192, 0.94)',
          }}
        >
          {slow.maneuver !== 'none' ? MANEUVER_HINTS[slow.maneuver] : slow.promptText}
        </div>
      )}

      {/* Controls, top right: small and dim until used */}
      <div
        onMouseDown={stop}
        className="jet-controls"
        style={{
          position: 'absolute',
          top: compact ? 'max(6px, env(safe-area-inset-top, 0px))' : 'max(12px, calc(env(safe-area-inset-top, 0px) + 6px))',
          right: compact ? 'max(6px, env(safe-area-inset-right, 0px))' : 'max(14px, calc(env(safe-area-inset-right, 0px) + 6px))',
          left: compact ? 'max(6px, env(safe-area-inset-left, 0px))' : undefined,
          display: 'flex',
          gap: narrow ? 0 : 2,
          pointerEvents: 'auto',
          alignItems: 'center',
          justifyContent: 'flex-end',
          flexWrap: vw < 360 || !compact ? 'wrap' : 'nowrap',
          opacity: compact ? 0.92 : 0.78,
          maxWidth: compact ? undefined : 'calc(100vw - 260px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))',
        }}
      >
        <IconButton icon="prev" label="Previous target" title="Previous target (Shift+T)" onClick={() => controller.cycleTarget(-1)} />
        <IconButton icon="target" label="Target" state={slow.target} on={listOpen} title="Choose a target (T cycles)" onClick={() => { setListOpen((o) => !o); controller.landMenu = false; }} />
        <IconButton icon="next" label="Next target" title="Next target (T)" onClick={() => controller.cycleTarget(1)} />
        <IconButton
          icon={slow.landing ? 'cancel' : 'land'}
          label={slow.landing ? 'Cancel landing' : 'Land'}
          state={slow.landing ? slow.landing : slow.nearest || undefined}
          on={slow.landMenu || !!slow.landing}
          tone="mint"
          title="Land at a landmark on the world you are near (L)"
          onClick={() => { if (slow.landing) controller.cancelLanding(); else controller.landMenu = !controller.landMenu; setListOpen(false); }}
        />
        <IconButton icon={`view-${controller.view}` as IconName} label="Camera" state={String(slow.view)} title="Camera: chase, cockpit, GoPro, fly-by (C)" onClick={() => controller.cycleView()} />
        {slow.view === 'gopro' && (
          <>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                controller.toggleGoProHorizonLock();
              }}
              title="GoPro roll behavior (Shift+C): FPV preserves 360° & inverted roll; Horizon Lock levels the horizon"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: compact ? 34 : 28,
                padding: '0 8px',
                borderRadius: 999,
                background: slow.goproRollMode === 'horizon-lock' ? 'rgba(109, 252, 192, 0.16)' : 'rgba(10, 14, 22, 0.72)',
                border: `1px solid ${slow.goproRollMode === 'horizon-lock' ? 'rgba(109, 252, 192, 0.65)' : 'rgba(255, 255, 255, 0.22)'}`,
                color: slow.goproRollMode === 'horizon-lock' ? '#6dfcc0' : 'rgba(235, 240, 248, 0.85)',
                fontFamily: 'var(--sol-mono, monospace)',
                fontSize: 9.5,
                letterSpacing: '0.1em',
                cursor: 'pointer',
                pointerEvents: 'auto',
              }}
            >
              {slow.goproRollMode === 'horizon-lock' ? 'HL LOCK' : 'FPV ROLL'}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                controller.cycleGoProLens();
              }}
              title="GoPro optical lens profile: SuperView / Wide / Linear"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                height: compact ? 34 : 28,
                padding: '0 8px',
                borderRadius: 999,
                background: 'rgba(10, 14, 22, 0.72)',
                border: '1px solid rgba(255, 255, 255, 0.22)',
                color: 'rgba(235, 240, 248, 0.88)',
                fontFamily: 'var(--sol-mono, monospace)',
                fontSize: 9.5,
                letterSpacing: '0.1em',
                cursor: 'pointer',
                pointerEvents: 'auto',
              }}
            >
              {slow.goproLensMode.toUpperCase()}
            </button>
          </>
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            controller.cycleFlightLensStyle();
          }}
          title="Flight camera lens geometry across all views: Wide / Subtle / Linear (rectilinear)"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            height: compact ? 34 : 28,
            padding: '0 8px',
            borderRadius: 999,
            background: slow.flightLensStyle === 'linear' ? 'rgba(255, 210, 120, 0.14)' : 'rgba(10, 14, 22, 0.72)',
            border: `1px solid ${slow.flightLensStyle === 'linear' ? 'rgba(255, 210, 120, 0.5)' : 'rgba(255, 255, 255, 0.22)'}`,
            color: slow.flightLensStyle === 'linear' ? '#ffd278' : 'rgba(235, 240, 248, 0.88)',
            fontFamily: 'var(--sol-mono, monospace)',
            fontSize: 9.5,
            letterSpacing: '0.1em',
            cursor: 'pointer',
            pointerEvents: 'auto',
          }}
        >
          LENS · {slow.flightLensStyle.toUpperCase()}
        </button>
        {onOpenHangar && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenHangar();
            }}
            title="Open 3D Hangar · Liveries, Canopy & Smoke"
            aria-label="Hangar"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              height: compact ? 36 : 30,
              padding: narrow ? '0 8px' : '0 10px',
              borderRadius: 999,
              background: 'rgba(14, 12, 10, 0.72)',
              border: '1px solid rgba(244, 205, 114, 0.42)',
              color: '#f4cd72',
              fontFamily: 'var(--sol-mono, monospace)',
              fontSize: 10,
              letterSpacing: '0.14em',
              cursor: 'pointer',
              pointerEvents: 'auto',
              backdropFilter: 'blur(6px)',
              WebkitBackdropFilter: 'blur(6px)',
            }}
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M3 10.5 12 4l9 6.5" />
              <path d="M5 9.5V20h14V9.5" />
              <path d="M9 20v-5.5h6V20" />
            </svg>
            {!narrow && <span>HANGAR</span>}
          </button>
        )}
        {compact ? (
          <IconButton icon="menu" label="More" on={menuOpen} ariaExpanded={menuOpen} title="More controls" onClick={() => { setMenuOpen((o) => !o); setListOpen(false); controller.landMenu = false; }} />
        ) : (
          extras
        )}
        <IconButton icon="exit" label="Exit" tone="red" title="Back to the observatory (Esc)" onClick={onExit} />
      </div>

      {menuOpen && compact && (
        <div
          onMouseDown={stop}
          className="jet-menu"
          style={{
            position: 'absolute',
            top: 'calc(env(safe-area-inset-top, 0px) + 52px)',
            right: 'max(6px, env(safe-area-inset-right, 0px))',
            left: 'max(6px, env(safe-area-inset-left, 0px))',
            maxHeight: 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 70px)',
            overflowY: 'auto',
            pointerEvents: 'auto',
            padding: 8,
            display: 'flex',
            flexWrap: 'wrap',
            gap: 4,
            justifyContent: 'center',
            background: 'rgba(5,4,10,0.86)',
            border: '1px solid var(--sol-line-soft)',
            backdropFilter: 'blur(10px)',
            zIndex: 5,
          }}
          onClick={(e) => { if ((e.target as HTMLElement).tagName === 'BUTTON') setMenuOpen(false); }}
        >
          {extras}
        </div>
      )}

      {listOpen && (
        <div
          onMouseDown={stop}
          className="hud-scroll"
          style={{
            position: 'absolute',
            top: compact ? 'calc(env(safe-area-inset-top, 0px) + 54px)' : 'calc(env(safe-area-inset-top, 0px) + 56px)',
            right: compact ? 'max(6px, env(safe-area-inset-right, 0px))' : 'max(14px, env(safe-area-inset-right, 0px))',
            pointerEvents: 'auto',
            padding: 10,
            width: compact ? 'calc(100vw - 12px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))' : 'min(460px, calc(100vw - 28px))',
            maxHeight: 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 76px)',
            overflowY: 'auto',
            zIndex: 6,
            background: 'rgba(5,4,10,0.9)',
            border: '1px solid var(--sol-line-soft)',
            backdropFilter: 'blur(12px)',
            fontFamily: 'Montserrat, system-ui, sans-serif',
          }}
        >
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <button
              type="button"
              className={`hud-btn ${targetTab === 'worlds' ? 'is-on' : ''}`}
              style={{ flex: 1 }}
              onClick={() => setTargetTab('worlds')}
            >
              Worlds & Comets ({worldTargetNames.length})
            </button>
            <button
              type="button"
              className={`hud-btn ${targetTab === 'craft' ? 'is-on' : ''}`}
              style={{ flex: 1, color: targetTab === 'craft' ? '#6ee7ff' : undefined }}
              onClick={() => setTargetTab('craft')}
            >
              NASA Spacecraft ({spacecraftCatalog.length})
            </button>
          </div>
          {targetTab === 'worlds' ? (
            <div style={{ display: 'grid', gridTemplateColumns: `repeat(${vw < 400 ? 2 : compact ? 3 : 4}, minmax(0, 1fr))`, gap: 4 }}>
              {worldTargetNames.map((n) => (
                <button key={n} type="button" className={`hud-btn ${n === slow.target ? 'is-on' : ''}`} style={{ justifyContent: 'center' }} onClick={() => { controller.setTarget(n); setListOpen(false); }}>
                  {n}
                </button>
              ))}
            </div>
          ) : (
            <div>
              <input
                type="search"
                value={craftQuery}
                onChange={(e) => setCraftQuery(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                onKeyUp={(e) => e.stopPropagation()}
                placeholder={`Search ${spacecraftCatalog.length} NASA missions (JWST, ISS, Voyager, Mars)...`}
                className="hud-input"
                style={{ width: '100%', marginBottom: 8 }}
              />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {filteredCraft.map((sc) => (
                  <div
                    key={sc.id}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px',
                      border: `1px solid ${sc.name === slow.target ? 'rgba(110,231,255,0.5)' : 'rgba(255,255,255,0.08)'}`,
                      background: sc.name === slow.target ? 'rgba(110,231,255,0.09)' : 'rgba(255,255,255,0.02)',
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.95)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {sc.name}
                      </div>
                      <div style={{ fontSize: 9.5, color: 'rgba(155,215,255,0.68)', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {sc.agency} · {sc.hostBody} · {sc.physicalSpanM}m
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`hud-btn ${sc.name === slow.target ? 'is-on' : ''}`}
                      title="Set as HUD radar target (compass & T/Z aim)"
                      onClick={() => { controller.setTarget(sc.name); }}
                    >
                      Lock
                    </button>
                    <button
                      type="button"
                      className="hud-btn is-on"
                      style={{ color: '#6dfcc0', borderColor: 'rgba(109,252,192,0.45)' }}
                      title="Warp jet directly into sunlit close formation to orbit and inspect this spacecraft"
                      onClick={() => {
                        controller.rendezvousTarget(sc.name);
                        setListOpen(false);
                      }}
                    >
                      Fly Beside
                    </button>
                  </div>
                ))}
                {filteredCraft.length === 0 && (
                  <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.5)', padding: 8 }}>No NASA craft matches "{craftQuery}".</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {slow.landMenu && (
        <div
          onMouseDown={stop}
          className="hud-scroll"
          style={{
            position: 'absolute',
            top: compact ? 'calc(env(safe-area-inset-top, 0px) + 54px)' : 'calc(env(safe-area-inset-top, 0px) + 56px)',
            right: compact ? 'max(6px, env(safe-area-inset-right, 0px))' : 'max(14px, env(safe-area-inset-right, 0px))',
            pointerEvents: 'auto',
            padding: '12px 12px 8px',
            width: compact ? 'calc(100vw - 12px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))' : 'min(380px, calc(100vw - 28px))',
            maxHeight: 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 76px)',
            overflowY: 'auto',
            zIndex: 6,
            background: 'rgba(5,4,10,0.88)',
            border: '1px solid var(--sol-line-soft)',
            backdropFilter: 'blur(10px)',
            fontFamily: 'Montserrat, system-ui, sans-serif',
          }}
        >
          <div style={{ fontSize: 9, letterSpacing: '0.38em', color: 'var(--sol-mint)', marginBottom: 8 }}>
            LAND ON {slow.nearest.toUpperCase() || '…'}
            <div style={{ marginTop: 8, letterSpacing: 'normal' }}>
              <input
                type="search"
                value={landQuery}
                onChange={(e) => setLandQuery(e.target.value)}
                onKeyDown={(e) => e.stopPropagation()}
                onKeyUp={(e) => e.stopPropagation()}
                placeholder="Search any city or place on Earth (3D)…"
                className="hud-input"
                style={{ width: '100%' }}
              />
              {searchingLand && landHits.length === 0 && (
                <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', marginTop: 4 }}>Searching Earth locations…</div>
              )}
              {landHits.map((lm) => (
                <div
                  key={lm.id}
                  style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, width: '100%', padding: '7px 6px', borderBottom: '1px solid rgba(109,252,192,0.18)', background: 'rgba(109,252,192,0.06)' }}
                >
                  <div style={{ flex: '1 1 140px', minWidth: 0 }}>
                    <div style={{ fontSize: 12, color: 'var(--sol-mint)', letterSpacing: '0.04em' }}>{lm.name}</div>
                    <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.55)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{lm.description}</div>
                  </div>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="hud-btn is-on"
                      title="Transit there: climb, cross at up to 300,000 km/h, come down over it (P)"
                      onClick={() => {
                        setLandQuery('');
                        controller.setEarthDestination(lm.name, lm.lat, lm.lon);
                        controller.startTransit(lm.name, lm.lat, lm.lon);
                        controller.landMenu = false;
                      }}
                    >
                      Fly there
                    </button>
                    <button
                      type="button"
                      className="hud-btn"
                      title="Make it the target and fly there yourself: a marker shows the way, Z turns towards it"
                      onClick={() => {
                        setLandQuery('');
                        controller.setWaypoint(lm.name, lm.lat, lm.lon);
                      }}
                    >
                      Target
                    </button>
                    <button
                      type="button"
                      className="hud-btn"
                      title="Land there and stand on the ground"
                      onClick={() => {
                        setLandQuery('');
                        controller.startLanding(lm);
                      }}
                    >
                      Land
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
          {controller.landmarksHere().length === 0 && (
            <div style={{ fontSize: 11, color: 'rgba(255,255,255,0.6)', lineHeight: 1.6 }}>
              No landmarks on {slow.nearest || 'this world'} yet. Fly close to Earth, the Moon, Mars, the big moons or Pluto.
            </div>
          )}
          {controller.waypoint && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 6px 10px', fontSize: 11, color: 'rgba(120,220,255,0.95)' }}>
              <span style={{ flex: 1 }}>Target · {controller.waypoint.name}</span>
              <button type="button" className="hud-btn" onClick={() => { controller.clearWaypoint(); controller.landMenu = false; }}>Clear target</button>
            </div>
          )}
          {controller.landmarksHere().map((lm) => (
            <div
              key={lm.id}
              style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', padding: '8px 6px', borderTop: '1px solid rgba(255,255,255,0.06)' }}
            >
              <button
                type="button"
                title="Fly there on autopilot and land"
                onClick={() => controller.startLanding(lm)}
                style={{ flex: 1, minWidth: 0, textAlign: 'left', background: 'transparent', cursor: 'pointer', padding: '4px 0' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'rgba(255,255,255,0.92)', letterSpacing: '0.04em' }}>
                  <span>{lm.name}</span>
                  {lm.id === 'earth-everest-procedural' && (
                    <span
                      style={{
                        fontSize: 8.5,
                        padding: '1px 5px',
                        borderRadius: 3,
                        background: 'rgba(84, 245, 184, 0.16)',
                        border: '1px solid rgba(84, 245, 184, 0.45)',
                        color: '#7cffcb',
                        letterSpacing: '0.1em',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      ZERO-API 1:1
                    </span>
                  )}
                </div>
                <div style={{ fontSize: 10.5, color: 'rgba(255,255,255,0.5)', marginTop: 3, lineHeight: 1.45 }}>{lm.scene ?? lm.description}</div>
              </button>
              {lm.body === 'Earth' && (
                <>
                  <button
                    type="button"
                    className="hud-btn"
                    title="Warp straight into scenic flight over this landmark"
                    onClick={() => controller.flyNowToLandmark(lm)}
                  >
                    Fly
                  </button>
                  <button
                    type="button"
                    className="hud-btn"
                    title="Make it the target and fly there yourself: a marker shows the way, Z turns towards it"
                    onClick={() => controller.setWaypoint(lm.name, lm.lat, lm.lon)}
                  >
                    Target
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}

      {slow.help && (
        <div
          onMouseDown={stop}
          className="hud-scroll"
          role="dialog"
          aria-label="Flight controls and airframe specs"
          style={{
            position: 'absolute',
            left: compact ? 'max(6px, env(safe-area-inset-left, 0px))' : 'max(18px, calc(env(safe-area-inset-left, 0px) + 12px))',
            right: compact ? 'max(6px, env(safe-area-inset-right, 0px))' : undefined,
            top: compact
              ? 'calc(env(safe-area-inset-top, 0px) + 54px)'
              : 'calc(env(safe-area-inset-top, 0px) + 56px)',
            pointerEvents: 'auto',
            padding: '10px 12px',
            width: compact ? undefined : 'min(348px, 36vw)',
            maxWidth: compact ? undefined : 360,
            // Reserve bottom margin on desktop/laptop so opening Help never covers the LOC card
            maxHeight: compact
              ? 'calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 72px)'
              : 'min(390px, calc(100dvh - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px) - 220px))',
            overflowY: 'auto',
            zIndex: 7,
            background: 'rgba(5,4,10,0.88)',
            border: '1px solid var(--sol-line-soft)',
            backdropFilter: 'blur(12px)',
            fontFamily: 'var(--sol-mono)',
            fontSize: 9.5,
            lineHeight: 1.5,
            color: 'var(--sol-text)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
            <div style={{ color: 'var(--sol-amber)', letterSpacing: '0.18em', fontSize: 9.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {controller.airframe.anchors.name} · CONTROLS
            </div>
            <button
              type="button"
              className="hud-btn"
              onClick={() => { controller.helpOpen = false; }}
              aria-label="Close controls (H)"
              title="Close controls (H)"
              style={{ flexShrink: 0, padding: '4px 9px', fontSize: 9 }}
            >
              × Close
            </button>
          </div>

          <div style={{ display: 'flex', gap: 4, marginBottom: 8 }}>
            <button
              type="button"
              className={`hud-btn ${helpTab === 'keys' ? 'is-on' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => setHelpTab('keys')}
            >
              {touch ? 'Touch & Pad' : 'Keys & Pad'}
            </button>
            <button
              type="button"
              className={`hud-btn ${helpTab === 'spec' ? 'is-on' : ''}`}
              style={{ flex: 1, justifyContent: 'center' }}
              onClick={() => setHelpTab('spec')}
            >
              Airframe Spec
            </button>
          </div>

          {helpTab === 'keys' ? (
            touch ? (
              <div style={{ display: 'grid', gap: 6, color: 'var(--sol-mint)' }}>
                <div><b>Left stick</b> · pitch (up/down) &amp; roll (sideways)</div>
                <div><b>Right slider</b> · throttle · <b>Boost</b> · afterburner</div>
                <div><b>Aim</b> · turn nose toward waypoint/target · tap <b>☰</b> for camera, era &amp; weather</div>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 3 }}>
                <div><b>Drag / LMB</b> steer · <b>RMB</b> look · <b>W S A D / Q E</b> pitch/roll/yaw</div>
                <div><b>R F / Wheel</b> throttle · <b>1–0</b> set · <b>X</b> idle · <b>Space</b> AB/boost</div>
                <div><b>Tab / ;</b> brakes · <b>Space+Tab / ,</b> Hi-G drift · <b>`</b> FBW · <b>.</b> flaps</div>
                <div><b>V</b> Cobra / 360° Kulbit · <b>Backspace</b> level wings · <b>B</b> gear · <b>G</b> FA · <b>Z</b> align · <b>&apos;</b> FPV</div>
                <div><b>C</b> view · <b>U</b> HUD · <b>T/Shift+T</b> target · <b>L/M/P</b> land · <b>J</b> tier</div>
                <div><b>O / [ ]</b> time · <b>Y</b> weather · <b>I</b> invert · <b>N</b> sound · <b>H</b> help · <b>Esc</b> exit</div>
                <div style={{ color: 'var(--sol-dim)', marginTop: 3 }}>
                  <b>Cockpit</b>: click gear lever, guard, DEST, or MFD tabs (<b>PFD·FCS·ENG·NAV</b>).
                </div>
                <div style={{ color: 'var(--sol-dim)', marginTop: 2 }}>
                  <b>Gamepad</b>: <b>LS</b> steer · <b>LB/RB</b> yaw/brake · <b>RS</b> look · <b>A</b> boost · <b>X</b> Cobra · <b>D-Pad</b> modes.
                </div>
              </div>
            )
          ) : (
            <div style={{ display: 'grid', gap: 6 }}>
              <div
                style={{
                  padding: '6px 8px',
                  background: 'rgba(109,252,192,0.06)',
                  border: '1px solid rgba(109,252,192,0.22)',
                  lineHeight: 1.5,
                  color: 'var(--sol-mint)',
                }}
              >
                <div><b>{spec.displayName}</b> · {spec.enginesDescription}</div>
                <div style={{ color: 'var(--sol-text)' }}>
                  Mass {spec.emptyMassKg.toLocaleString('en-US')} / {combatMass.toLocaleString('en-US')} kg · Fuel {spec.maxFuelKg.toLocaleString('en-US')} kg
                </div>
                <div style={{ color: 'var(--sol-text)' }}>
                  Wing {spec.wingAreaM2.toFixed(1)} m² ({spec.spanM.toFixed(2)} m) · Dry {(spec.dryThrustN / 1000).toFixed(0)} / AB {(spec.wetThrustN / 1000).toFixed(1)} kN (T/W {combatTw})
                </div>
                <div style={{ color: 'var(--sol-dim)' }}>
                  +{spec.gLimitPos}/{spec.gLimitNeg}G (HI-G +{spec.highGLimit}G) · {spec.hasCanards ? 'Close-Coupled Canards' : 'Slats + Flaperons'} · {spec.hasTvc ? (spec.tvcCantDeg > 0 ? `3D ${spec.tvcCantDeg}° TVC ±${spec.tvcMaxDeg}°` : `2D TVC ±${spec.tvcMaxDeg}°`) : 'Aerodynamic Control'}
                </div>
              </div>
              <div style={{ color: 'var(--sol-dim)' }}>
                In air aerodynamic lift, drag, thrust lapse, and energy govern speed; above the atmosphere space drive scales with altitude.
              </div>
              <div style={{ color: 'var(--sol-faint)' }}>
                Aircraft:{' '}
                <a href={controller.airframe.anchors.credit.url} target="_blank" rel="noreferrer" style={{ color: 'var(--sol-dim)' }}>
                  {controller.airframe.anchors.credit.title}
                </a>{' '}
                by {controller.airframe.anchors.credit.author},{' '}
                <a href="http://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer" style={{ color: 'var(--sol-dim)' }}>
                  CC BY 4.0
                </a>{' '}
                (optimised)
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/** Fly under the sky of another era: today, or any of the deep-time skies (a supernova, the comet storm, Andromeda, the red giant…). */
const ERA_IDS = DEEP_TIME_SCENES.filter((d) => d.body !== 'Sagittarius A*').map((d) => d.id);
const EraButton: React.FC<{ controller: JetController }> = ({ controller }) => {
  const [, force] = useState(0);
  const era = controller.era ? DEEP_TIME_SCENES.find((d) => d.id === controller.era) : null;
  return (
    <IconButton
      icon="era"
      label="Era"
      state={era ? era.title : 'today'}
      on={!!era}
      title={era ? `${era.when}: ${era.blurb}` : 'Fly under the sky of another era: a supernova, the comet storm, Andromeda, the red giant Sun…'}
      onClick={() => {
        controller.cycleEra(ERA_IDS);
        force((n) => n + 1);
      }}
    />
  );
};

/**
 * When you change era, its title fills the frame for a few seconds, the way the film announces
 * each moment ("VIEW ON EARTH, in 1.3 million years"), then fades: the era's name, when it is, and
 * one line about what you are seeing.
 */
const EraTitle: React.FC<{ controller: JetController }> = ({ controller }) => {
  const [shown, setShown] = useState<{ id: string; t: number } | null>(null);
  const last = useRef<string | null>(controller.era);
  useEffect(() => {
    const id = window.setInterval(() => {
      if (controller.era !== last.current) {
        last.current = controller.era;
        setShown(controller.era ? { id: controller.era, t: Date.now() } : null);
      }
    }, 200);
    return () => window.clearInterval(id);
  }, [controller]);
  useEffect(() => {
    if (!shown) return;
    const id = window.setTimeout(() => setShown(null), 9000);
    return () => window.clearTimeout(id);
  }, [shown]);
  const era = shown ? DEEP_TIME_SCENES.find((d) => d.id === shown.id) : null;
  if (!era) return null;
  return (
    <div
      key={shown!.t}
      style={{
        position: 'absolute',
        left: 'max(6%, env(safe-area-inset-left, 0px) + 16px)',
        top: 'max(16%, calc(env(safe-area-inset-top, 0px) + 56px))',
        maxWidth: 'min(720px, 88vw)',
        pointerEvents: 'none',
        animation: 'eraTitle 9s ease-in-out forwards',
        textShadow: '0 2px 18px rgba(0,0,0,0.65)',
      }}
    >
      <style>{'@keyframes eraTitle { 0% { opacity: 0; transform: translateY(8px) } 10% { opacity: 1; transform: none } 80% { opacity: 1 } 100% { opacity: 0 } }'}</style>
      <div style={{ fontFamily: 'Montserrat, system-ui, sans-serif', fontWeight: 300, fontSize: 'clamp(22px, 4.6vw, 54px)', letterSpacing: '0.04em', color: '#fff', textTransform: 'uppercase', lineHeight: 1.05 }}>
        {era.title}
      </div>
      <div style={{ fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 'clamp(12px, 1.5vw, 18px)', color: 'rgba(255,255,255,0.88)', marginTop: 6 }}>
        {era.when.charAt(0).toLowerCase() + era.when.slice(1)}
      </div>
      <div style={{ fontFamily: 'Montserrat, system-ui, sans-serif', fontSize: 'clamp(11px, 1.15vw, 14px)', color: 'rgba(255,255,255,0.72)', marginTop: 12, maxWidth: 560, lineHeight: 1.5 }}>
        {era.blurb}
      </div>
    </div>
  );
};

/**
 * An era is seen from the ground of one world. The prompt says where, aims you there, and once you
 * have arrived lands you to look up at it.
 */
const EraHint: React.FC<{ controller: JetController }> = ({ controller }) => {
  const [state, setState] = useState<{ id: string; title: string; body: string; place: string; arrived: boolean; km: number } | null>(null);
  const { compact, touch, landscapeShort } = useScreen();
  useEffect(() => {
    const id = window.setInterval(() => {
      const era = controller.era ? DEEP_TIME_SCENES.find((d) => d.id === controller.era) : null;
      if (!era) return setState(null);
      const arrived = controller.eraArrived();
      const km = controller.telemetry.target === era.body ? controller.telemetry.targetDistKm : 0;
      setState((prev) =>
        prev && prev.id === era.id && prev.arrived === arrived && Math.abs(prev.km - km) < Math.max(1, km * 0.02)
          ? prev
          : { id: era.id, title: era.title, body: era.body, place: era.place, arrived, km }
      );
    }, 300);
    return () => window.clearInterval(id);
  }, [controller]);
  if (!state) return null;
  return (
    <div
      style={{
        position: 'absolute',
        left: '50%',
        bottom: touch && !landscapeShort
          ? 'calc(env(safe-area-inset-bottom, 0px) + 196px)'
          : compact
            ? undefined
            : 'calc(env(safe-area-inset-bottom, 0px) + 86px)',
        top: touch && !landscapeShort
          ? undefined
          : compact
            ? 'calc(env(safe-area-inset-top, 0px) + 54px)'
            : undefined,
        transform: 'translateX(-50%)',
        pointerEvents: 'auto',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '6px 8px 6px 14px',
        borderRadius: 999,
        maxWidth: 'calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))',
        background: 'rgba(6,8,14,0.72)',
        border: '1px solid rgba(255,255,255,0.16)',
        backdropFilter: 'blur(6px)',
        fontFamily: 'Montserrat, system-ui, sans-serif',
        fontSize: compact ? 10 : 11,
        letterSpacing: '0.08em',
        color: 'rgba(255,255,255,0.88)',
        zIndex: 4,
      }}
    >
      <span style={{ textTransform: 'uppercase', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
        {state.arrived
          ? `${state.title} · you are at ${state.body}: land and look up`
          : `${state.title} · seen from ${state.place}${state.km > 0 ? ` · ${formatDistance(state.km)}` : ''}`}
      </span>
      {state.arrived ? (
        <button type="button" className="hud-btn is-on" onClick={() => controller.onLookUp?.(state.id)} title="Land here and look up at it">
          Look up
        </button>
      ) : (
        <button type="button" className="hud-btn is-on" onClick={() => controller.pointAtTarget()} title={`Turn the nose to ${state.body} (any stick input cancels)`}>
          Point at it
        </button>
      )}
    </div>
  );
};

/** The landing cutscene ends in a fade to black before the surface view takes over. */
const LandingFade: React.FC<{ controller: JetController }> = ({ controller }) => {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let id = 0;
    const tick = (): void => {
      if (ref.current) ref.current.style.opacity = String(controller.fade);
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [controller]);
  return <div ref={ref} style={{ position: 'absolute', inset: 0, background: '#000', opacity: 0, pointerEvents: 'none', zIndex: 50 }} />;
};

/** Narrow screens (phones, small windows) get the compact HUD; touch screens get on-screen controls. */
function useScreen(): { compact: boolean; touch: boolean; narrow: boolean; landscapeShort: boolean; vw: number; vh: number } {
  const read = (): { compact: boolean; touch: boolean; narrow: boolean; landscapeShort: boolean; vw: number; vh: number } => {
    const vw = typeof window !== 'undefined' ? (window.visualViewport?.width || window.innerWidth) : 1280;
    const vh = typeof window !== 'undefined' ? (window.visualViewport?.height || window.innerHeight) : 720;
    return {
      vw,
      vh,
      compact: vw < 820 || vh < 480,
      narrow: vw < 560,
      landscapeShort: vh < 500,
      touch:
        typeof window !== 'undefined' &&
        !!(window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0) &&
        !window.matchMedia?.('(pointer: fine)').matches,
    };
  };
  const [v, setV] = useState(read);
  useEffect(() => {
    const on = (): void =>
      setV((p) => {
        const n = read();
        return n.compact === p.compact && n.touch === p.touch && n.narrow === p.narrow && n.landscapeShort === p.landscapeShort && Math.abs(n.vw - p.vw) < 4 && Math.abs(n.vh - p.vh) < 4
          ? p
          : n;
      });
    window.addEventListener('resize', on);
    window.addEventListener('orientationchange', on);
    window.visualViewport?.addEventListener('resize', on);
    return () => {
      window.removeEventListener('resize', on);
      window.removeEventListener('orientationchange', on);
      window.visualViewport?.removeEventListener('resize', on);
    };
  }, []);
  return v;
}

/**
 * On-screen flight controls for touch screens: a stick on the left (pitch and roll, springs back
 * when let go), a throttle slider on the right, and two held buttons: Boost, and Aim (turn the
 * nose to the target). Pointer events, so several fingers work at once.
 */
function aimUseful(controller: JetController): boolean {
  return controller.waypoint !== null || (controller.telemetry.nearest !== '' && controller.telemetry.nearest !== 'Earth');
}

const TouchControls: React.FC<{ controller: JetController }> = ({ controller }) => {
  const stickRef = useRef<HTMLDivElement>(null);
  const knobRef = useRef<HTMLDivElement>(null);
  const thrRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const { vw, vh } = useScreen();
  const compactTouch = vw < 400 || vh < 440;
  const R = compactTouch ? 40 : 52;
  // AIM turns the nose to the target: over Earth that is a place set as Target (L menu, or search),
  // in space the world picked as target. Over Earth with no place set it would swing the nose up at
  // a planet in the sky, so it is only there when it has something to aim at
  const [showAim, setShowAim] = useState(() => aimUseful(controller));

  // Keep the throttle fill in step with the throttle (keys and the cockpit can change it too)
  useEffect(() => {
    let id = 0;
    const tick = (): void => {
      if (fillRef.current) fillRef.current.style.height = `${Math.round(controller.throttle * 100)}%`;
      const aim = aimUseful(controller);
      const ch = creditsHeight();
      setCredits((prev) => (Math.abs(prev - ch) < 2 ? prev : ch));
      setShowAim((prev) => {
        if (prev && !aim) controller.touchAlign = false;
        return prev === aim ? prev : aim;
      });
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(id);
      controller.touchSteer.set(0, 0);
      controller.touchBoost = false;
      controller.touchAlign = false;
    };
  }, [controller]);

  const stickMove = (e: React.PointerEvent): void => {
    const el = stickRef.current;
    if (!el || !el.hasPointerCapture(e.pointerId)) return;
    const r = el.getBoundingClientRect();
    let x = (e.clientX - (r.left + r.width / 2)) / R;
    let y = (e.clientY - (r.top + r.height / 2)) / R;
    const len = Math.hypot(x, y);
    if (len > 1) {
      x /= len;
      y /= len;
    }
    // A small dead zone, then a gentle curve: fine corrections near the centre
    const curve = (v: number): number => Math.sign(v) * Math.pow(Math.max(0, Math.abs(v) - 0.08) / 0.92, 1.4);
    controller.touchSteer.set(curve(x), curve(y));
    if (knobRef.current) knobRef.current.style.transform = `translate(${x * R}px, ${y * R}px)`;
  };
  const stickEnd = (): void => {
    controller.touchSteer.set(0, 0);
    if (knobRef.current) knobRef.current.style.transform = 'translate(0px, 0px)';
  };
  const thrMove = (e: React.PointerEvent): void => {
    const el = thrRef.current;
    if (!el || !el.hasPointerCapture(e.pointerId)) return;
    const r = el.getBoundingClientRect();
    controller.throttle = Math.min(1, Math.max(0, 1 - (e.clientY - r.top) / r.height));
  };
  const capture = (e: React.PointerEvent): void => {
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const ring = 'rgba(255,255,255,0.22)';
  const hold = (set: (on: boolean) => void): React.HTMLAttributes<HTMLDivElement> => ({
    onPointerDown: (e) => {
      capture(e);
      set(true);
    },
    onPointerUp: () => set(false),
    onPointerCancel: () => set(false),
    onLostPointerCapture: () => set(false),
  });
  const btnSize = compactTouch ? 52 : 62;
  const btn: React.CSSProperties = {
    width: btnSize, height: btnSize, borderRadius: '50%', border: `1px solid ${ring}`, background: 'rgba(8,10,16,0.38)', color: 'rgba(255,255,255,0.85)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Montserrat, system-ui, sans-serif', fontSize: compactTouch ? 9 : 10,
    letterSpacing: '0.16em', userSelect: 'none', touchAction: 'none', pointerEvents: 'auto',
  };
  // Above the readouts in the bottom corners (~50 px) and the map credits under them (their height
  // read live, see creditsHeight)
  const [credits, setCredits] = useState(0);
  const bottom = `max(${credits + (compactTouch ? 52 : 60)}px, calc(env(safe-area-inset-bottom, 0px) + ${credits + (compactTouch ? 48 : 54)}px))`;
  return (
    <>
      <div
        ref={stickRef}
        className="jet-touch-stick"
        onPointerDown={(e) => {
          capture(e);
          stickMove(e);
        }}
        onPointerMove={stickMove}
        onPointerUp={stickEnd}
        onPointerCancel={stickEnd}
        onLostPointerCapture={stickEnd}
        style={{
          position: 'absolute', left: 'max(14px, calc(env(safe-area-inset-left, 0px) + 8px))', bottom,
          width: R * 2 + 22, height: R * 2 + 22, borderRadius: '50%', border: `1px solid ${ring}`, background: 'rgba(8,10,16,0.24)',
          touchAction: 'none', pointerEvents: 'auto', display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}
        aria-label="Flight stick"
      >
        <div ref={knobRef} style={{ width: compactTouch ? 38 : 46, height: compactTouch ? 38 : 46, borderRadius: '50%', background: 'rgba(255,255,255,0.18)', border: '1px solid rgba(255,255,255,0.45)', pointerEvents: 'none' }} />
      </div>
      <div style={{ position: 'absolute', right: 'max(14px, calc(env(safe-area-inset-right, 0px) + 8px))', bottom, display: 'flex', alignItems: 'flex-end', gap: compactTouch ? 10 : 14, pointerEvents: 'none' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: compactTouch ? 8 : 12 }}>
          {showAim && <div style={btn} {...hold((on) => { controller.touchAlign = on; })} aria-label="Aim at the target (hold)">AIM</div>}
          <div style={{ ...btn, color: 'rgba(255,190,120,0.95)' }} {...hold((on) => { controller.touchBoost = on; })} aria-label="Boost (hold)">BOOST</div>
        </div>
        <div
          ref={thrRef}
          className="jet-touch-throttle"
          onPointerDown={(e) => {
            capture(e);
            thrMove(e);
          }}
          onPointerMove={thrMove}
          style={{ position: 'relative', width: 46, height: compactTouch ? 116 : 150, borderRadius: 10, border: `1px solid ${ring}`, background: 'rgba(8,10,16,0.32)', overflow: 'hidden', touchAction: 'none', pointerEvents: 'auto' }}
          aria-label="Throttle"
        >
          <div ref={fillRef} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, background: 'rgba(255,255,255,0.22)' }} />
          <div style={{ position: 'absolute', left: 0, right: 0, top: 6, textAlign: 'center', fontFamily: 'Montserrat, system-ui, sans-serif', fontSize: 8, letterSpacing: '0.2em', color: 'rgba(255,255,255,0.7)', pointerEvents: 'none' }}>
            THR
          </div>
        </div>
      </div>
    </>
  );
};

/** Earth travel: the speed tier (J) and fly home. Shown only near Earth. */
const TravelButtons: React.FC<{ controller: JetController }> = ({ controller }) => {
  const [, force] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => force((n) => n + 1), 500);
    return () => window.clearInterval(id);
  }, []);
  if (controller.telemetry.nearest !== 'Earth') return null;
  const tiers = ['Jet', 'Mach 6', 'Mach 25'];
  return (
    <>
      <IconButton
        icon={`tier-${Math.min(2, controller.speedTier)}` as IconName}
        label="Speed"
        state={tiers[controller.speedTier] ?? 'Jet'}
        on={controller.speedTier > 0}
        title="Speed tier in Earth's air (J): jet, hypersonic Mach 6, scramjet Mach 25"
        onClick={() => {
          controller.cycleSpeedTier();
          force((n) => n + 1);
        }}
      />
      {controller.home && (
        <IconButton icon="home" label="Fly home" state={controller.home.name} title="Transit back to where you first came into Earth's air" onClick={() => controller.flyHome()} />
      )}
    </>
  );
};

/**
 * Draws crisp fighter-jet IFF target diamonds for nearby AI pilots (showing callsign,
 * airframe, live distance, and active reaction/stunt badge such as WINGMAN, WING SALUTE,
 * BARREL ROLL, or COBRA PULL) while strictly respecting HUD exclusion zones.
 */
function drawBotContacts(
  ctx: CanvasRenderingContext2D,
  contacts: readonly BotTelemetryContact[],
  w: number,
  h: number,
  exclusions: readonly HudRect[],
  placed: HudRect[],
  timeSec: number,
): void {
  const overlaps = (a: HudRect, b: HudRect): boolean =>
    a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  let drawn = 0;

  for (const b of contacts) {
    if (!b.on || drawn >= 6) continue;
    if (b.x < 18 || b.x > w - 18 || b.y < 18 || b.y > h - 18) continue;

    const airTag = b.airframe === 'su30' ? 'SU-30' : b.airframe === 'gripen' ? 'GRIPEN' : 'KESTREL';
    const stuntLabel = b.stuntKind !== 'none' ? BOT_STUNT_LABELS[b.stuntKind] : '';
    const statusLabel = stuntLabel || BOT_REACTION_LABELS[b.reaction] || '';
    const distStr = b.distKm < 1 ? `${Math.round(b.distKm * 1000)}M` : `${b.distKm.toFixed(1)}KM`;
    const partnerSuffix = b.partnerCallsign ? ` ↔ ${b.partnerCallsign}` : '';
    const topLine = `${b.callsign} · ${airTag}`;
    const subLine = statusLabel ? `${distStr} · ${statusLabel}${partnerSuffix}` : distStr;

    ctx.font = `600 9px ${MONO}`;
    const wTop = ctx.measureText(topLine).width;
    ctx.font = `500 8px ${MONO}`;
    const wSub = ctx.measureText(subLine).width;
    const labelW = Math.max(wTop, wSub);
    const box: HudRect = { l: b.x - 10, t: b.y - 12, r: b.x + 14 + labelW, b: b.y + 14 };

    if (box.l < 8 || box.t < 8 || box.r > w - 8 || box.b > h - 8) continue;
    if (exclusions.some((z) => overlaps(box, z))) continue;
    if (placed.some((p) => overlaps(box, p))) continue;
    placed.push(box);
    drawn++;

    const excited =
      b.reaction === 'greet-wing-rock' ||
      b.reaction === 'form-up-wingman' ||
      b.reaction === 'stunt-showoff' ||
      b.reaction === 'stunt' ||
      b.reaction === 'bot-duel-playful' ||
      b.reaction === 'bot-race-sprint' ||
      b.reaction === 'bot-squad-fly' ||
      b.reaction === 'cloud-surfing' ||
      b.reaction === 'sunset-chaser' ||
      b.reaction === 'evade-break';
    const pulse = excited ? 0.5 + 0.5 * Math.sin(timeSec * 6.5) : 0;
    const r = excited ? 6.5 + pulse * 1.4 : 5.5;

    ctx.shadowColor = b.accentHex;
    ctx.shadowBlur = excited ? 8 : 4;
    ctx.strokeStyle = b.accentHex;
    ctx.lineWidth = excited ? 1.5 : 1.15;

    // Crisp IFF diamond around the 3D bot jet
    ctx.beginPath();
    ctx.moveTo(b.x, b.y - r);
    ctx.lineTo(b.x + r, b.y);
    ctx.lineTo(b.x, b.y + r);
    ctx.lineTo(b.x - r, b.y);
    ctx.closePath();
    ctx.stroke();

    // Inner pip
    ctx.fillStyle = b.accentHex;
    ctx.beginPath();
    ctx.arc(b.x, b.y, 1.5, 0, Math.PI * 2);
    ctx.fill();

    // Callsign + Airframe + Distance/Reaction micro-label
    ctx.shadowColor = 'rgba(0,0,0,0.85)';
    ctx.shadowBlur = 4;
    ctx.font = `600 9px ${MONO}`;
    ctx.fillStyle = 'rgba(245, 250, 255, 0.92)';
    ctx.fillText(topLine, b.x + r + 5, b.y - 1);

    ctx.font = `500 8px ${MONO}`;
    ctx.fillStyle = excited ? b.accentHex : 'rgba(210, 228, 240, 0.72)';
    ctx.fillText(subLine, b.x + r + 5, b.y + 9);
  }

  ctx.restore();
}

/**
 * Radio calls in a dedicated upper-center comms lane directly beneath the heading tape on desktop
 * (and a non-overlapping safe lane on touch/mobile), so subtitles NEVER collide with the bottom-left
 * LOC card, bottom-right FLT card, PSM ENVELOPE bar, or lower-cockpit 3D MFDs.
 */
const RadioSubtitle: React.FC<{ controller: JetController }> = ({ controller }) => {
  const [text, setText] = useState('');
  const [botComms, setBotComms] = useState<{ callsign: string; toCallsign?: string; airframe: string; text: string; accentHex: string; tag: string } | null>(null);
  const { compact, touch, narrow, landscapeShort, vw, vh } = useScreen();
  useEffect(() => {
    const id = window.setInterval(() => {
      setText(controller.telemetry.radio);
      const bc = controller.telemetry.botChatter;
      if (bc) {
        const air = bc.airframe === 'su30' ? 'SU-30' : bc.airframe === 'gripen' ? 'GRIPEN' : 'KESTREL';
        setBotComms({
          callsign: bc.callsign,
          toCallsign: bc.toCallsign,
          airframe: air,
          text: bc.text,
          accentHex: bc.accentHex,
          tag: BOT_REACTION_LABELS[bc.reaction] || 'TRAFFIC',
        });
      } else {
        setBotComms(null);
      }
    }, 150);
    return () => window.clearInterval(id);
  }, [controller]);
  const showBot = !text && botComms !== null;
  if (!text && !showBot) return null;

  const useBottomLane = touch && !narrow && !landscapeShort;
  const headingClearPx = Math.max(114, tacticalHeadingBottom(vw, vh, false, 0) + 12);
  const posStyle: React.CSSProperties = useBottomLane
    ? { bottom: 'calc(env(safe-area-inset-bottom, 0px) + 224px)' }
    : landscapeShort
      ? { top: 'calc(env(safe-area-inset-top, 0px) + 56px)' }
      : narrow
        ? { top: 'calc(env(safe-area-inset-top, 0px) + 126px)' }
        : { top: `calc(env(safe-area-inset-top, 0px) + ${headingClearPx}px)` };

  const headerLabel = showBot && botComms
    ? `AIR TRAFFIC COMMS · ${botComms.callsign}${botComms.toCallsign ? ` → ${botComms.toCallsign}` : ''} (${botComms.airframe}) · ${botComms.tag}`
    : 'RADIO';
  const bodyText = showBot && botComms ? botComms.text : text;
  const accent = showBot && botComms ? botComms.accentHex : 'rgba(244,205,114,0.92)';

  return (
    <div
      className="jet-radio-subtitle"
      role="status"
      aria-live="polite"
      style={{
        position: 'absolute',
        left: '50%',
        ...posStyle,
        transform: 'translateX(-50%)',
        maxWidth: narrow ? 'min(90vw, 420px)' : compact ? 'min(480px, 68vw)' : 'min(520px, calc(100vw - 320px))',
        pointerEvents: 'none',
        zIndex: 4,
        textAlign: 'center',
        padding: compact ? '5px 12px' : '7px 16px',
        borderRadius: 8,
        background: 'rgba(5, 10, 14, 0.74)',
        border: `1px solid ${showBot && botComms ? `${botComms.accentHex}66` : 'rgba(244, 205, 114, 0.3)'}`,
        backdropFilter: 'blur(8px)',
        WebkitBackdropFilter: 'blur(8px)',
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.45)',
        fontFamily: 'Georgia, "Times New Roman", serif',
        fontStyle: 'italic',
        fontSize: 'clamp(11.5px, 1.8vw, 14px)',
        lineHeight: 1.35,
        color: 'rgba(255,255,255,0.95)',
        textShadow: '0 1px 6px rgba(0,0,0,0.85)',
        letterSpacing: '0.02em',
      }}
    >
      <div style={{ fontFamily: 'Montserrat, system-ui, sans-serif', fontStyle: 'normal', fontSize: 8, fontWeight: 600, letterSpacing: '0.32em', color: accent, marginBottom: 3 }}>
        {headerLabel}
      </div>
      “{bodyText}”
    </div>
  );
};

/** Asked once, on the first flight: which way should W move the nose? */
const PitchQuestion: React.FC<{ controller: JetController }> = ({ controller }) => {
  const [ask, setAsk] = useState(false);
  const { vw } = useScreen();
  useEffect(() => {
    const id = window.setInterval(() => setAsk(controller.telemetry.askPitch), 400);
    return () => window.clearInterval(id);
  }, [controller]);
  useEffect(() => {
    if (!ask) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === '1' || e.key === '2') {
        e.stopPropagation();
        e.preventDefault();
        controller.setPitchPreference(e.key === '1');
        setAsk(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [ask, controller]);
  if (!ask) return null;
  const stacked = vw < 520;
  const card: React.CSSProperties = {
    flex: 1, minHeight: 44, padding: stacked ? '14px 12px' : '18px 14px', border: '1px solid rgba(255,255,255,0.22)', background: 'rgba(8,10,16,0.68)', color: '#fff', cursor: 'pointer',
    fontFamily: 'Georgia, "Times New Roman", serif', fontSize: 'clamp(18px, 4vw, 22px)', textAlign: 'center',
  };
  return (
    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 'max(14px, env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) max(14px, env(safe-area-inset-bottom, 0px)) max(14px, env(safe-area-inset-left, 0px))', background: 'rgba(0,0,0,0.42)', pointerEvents: 'auto', zIndex: 20 }}>
      <div style={{ width: 'min(560px, 92vw)', maxHeight: 'calc(100dvh - 28px)', overflowY: 'auto', textAlign: 'center' }}>
        <div style={{ fontFamily: 'Montserrat, system-ui, sans-serif', fontSize: 9, letterSpacing: '0.45em', color: 'rgba(255,255,255,0.7)' }}>BEFORE YOU FLY</div>
        <div style={{ fontFamily: 'Georgia, "Times New Roman", serif', fontSize: 'clamp(22px, 5vw, 30px)', color: '#fff', margin: '10px 0 18px' }}>Flown a flight sim before?</div>
        <div style={{ display: 'flex', flexDirection: stacked ? 'column' : 'row', gap: 12 }}>
          <button type="button" style={card} onClick={() => { controller.setPitchPreference(true); setAsk(false); }}>
            New to this
            <div style={{ fontFamily: 'Montserrat, system-ui, sans-serif', fontSize: 11, color: 'rgba(255,255,255,0.65)', marginTop: 8 }}>1 · W nose up · S nose down</div>
          </button>
          <button type="button" style={card} onClick={() => { controller.setPitchPreference(false); setAsk(false); }}>
            Yes, I have
            <div style={{ fontFamily: 'Montserrat, system-ui, sans-serif', fontSize: 11, color: 'rgba(255,255,255,0.65)', marginTop: 8 }}>2 · W nose down · S nose up (stick)</div>
          </button>
        </div>
        <div style={{ fontFamily: 'Montserrat, system-ui, sans-serif', fontSize: 10, color: 'rgba(255,255,255,0.5)', marginTop: 12 }}>Change it any time with I</div>
      </div>
    </div>
  );
};
