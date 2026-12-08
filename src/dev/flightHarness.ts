/**
 * Development helper for testing flight over Earth from the browser console (not used by the
 * app). In dev:
 *   const h = await import('/solaris/src/dev/flightHarness.ts'); await h.start();
 *   h.pin(48.86, 2.29, 0.5, 45, -10); h.stats();
 */
import { bodyLatLonToLocal } from '../explorer/TileMath';
import { earthElevation } from '../explorer/Elevation';
import { perf } from '../rendering/Performance';
import { defaultAirframeEnvelope } from '../flight/ChaseFraming';
import type { JetView } from '../flight/JetTelemetry';

/* eslint-disable @typescript-eslint/no-explicit-any */
const scene = (): any => (window as any).__solaris;

/** Put the jet over a place: height km, heading and pitch degrees, speed km/s along the nose. */
export function goto(lat: number, lon: number, altKm: number, hdgDeg = 0, pitchDeg = -10, speedKmS = 0): void {
  const s = scene();
  const j = s.jet;
  const b = j.bodyIndex.get('Earth');
  const mesh = b.bundle.surfaceMesh;
  mesh.updateWorldMatrix(true, false);
  const V = b.center.constructor;
  const [x, y, z] = bodyLatLonToLocal('Earth', lat, lon);
  const site = new V(x, y, z).applyMatrix4(mesh.matrixWorld);
  const up = site.clone().sub(b.bundle.bodyGroup.position).normalize();
  const kmN = b.radiusKm / b.radius;
  const [x2, y2, z2] = bodyLatLonToLocal('Earth', lat + 0.01, lon);
  const north = new V(x2, y2, z2).applyMatrix4(mesh.matrixWorld).sub(site);
  north.addScaledVector(up, -north.dot(up)).normalize();
  const east = new V().crossVectors(north, up).normalize();
  const h = (hdgDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const fwd = north.clone().multiplyScalar(Math.cos(h) * Math.cos(p)).addScaledVector(east, Math.sin(h) * Math.cos(p)).addScaledVector(up, Math.sin(p)).normalize();
  j.flight.position.copy(site).addScaledVector(up, altKm / kmN);
  const M = new s.cameraRig.camera.matrix.constructor();
  M.lookAt(new V(), fwd, up);
  j.flight.quaternion.setFromRotationMatrix(M);
  j.flight.velocity.copy(fwd).multiplyScalar(speedKmS / kmN);
  j.resetCameraPose?.();
}

let pinId = 0;
/** Hold the jet still over a place (call with no arguments to release). */
export function pin(...args: [number, number, number, number?, number?] | []): void {
  window.clearInterval(pinId);
  if (args.length === 0) return;
  const [lat, lon, alt, hdg = 0, pitch = -10] = args as [number, number, number, number?, number?];
  pinId = window.setInterval(() => {
    goto(lat, lon, alt, hdg, pitch, 0);
    scene().jet.throttle = 0;
  }, 30);
}

export function stats(): Record<string, number> {
  const s = scene();
  const T = s.photoreal.tiles;
  const st = T.stats;
  return { vis: st.visible, queued: st.queued, downloading: st.downloading, parsing: st.parsing, err: +T.errorTarget.toFixed(1), ms: +perf.frameMs.toFixed(1) };
}

/** Enter the jet over Earth with the help card closed and clear weather. */
export async function start(utcMs = Date.UTC(2026, 5, 21, 11, 0)): Promise<void> {
  const s = scene();
  if (!s.jet.active) s.enterJet();
  await new Promise((r) => setTimeout(r, 4000));
  s.jet.helpOpen = false;
  s.jet.view = 'chase';
  s.jet.weather.mode = 'clear';
  s.clock.setUtcMs(utcMs);
}

export function setTime(utcMs: number): void {
  scene().clock.setUtcMs(utcMs);
}

/**
 * How much of the ground around a place is real 3D (walls), from Google's tiles on screen: the
 * share of the surface area, within 600 m, in triangles steeper than ~70 degrees. Photogrammetry
 * of buildings has a lot of wall; photographs draped over terrain have almost none.
 */
export async function wallShare(lat: number, lon: number, groundKm: number): Promise<{ walls: number; tris: number }> {
  const s = scene();
  pin(lat, lon, groundKm + 0.5, 0, -89);
  await new Promise((r) => setTimeout(r, 2500));
  const T = s.photoreal.tiles;
  const t0 = performance.now();
  while (performance.now() - t0 < 22000) {
    await new Promise((r) => setTimeout(r, 1000));
    if (T.stats.queued + T.stats.downloading <= 1) break;
  }
  const b = s.jet.bodyIndex.get('Earth');
  const mesh = b.bundle.surfaceMesh;
  const [x, y, z] = bodyLatLonToLocal('Earth', lat, lon);
  const V = b.center.constructor;
  const r = 1 + groundKm / 6378.137;
  const site = new V(x * r, y * r, z * r).applyMatrix4(mesh.matrixWorld);
  const up = site.clone().sub(b.bundle.bodyGroup.position).normalize();
  const kmPerUnit = b.radiusKm / b.radius;
  let wall = 0;
  let all = 0;
  let tris = 0;
  const a = new V(), bb = new V(), c = new V(), n = new V(), e1 = new V(), e2 = new V();
  T.group.traverse((o: any) => {
    if (!o.isMesh || !o.visible) return;
    const g = o.geometry;
    if (!g.boundingSphere) g.computeBoundingSphere();
    const cen = g.boundingSphere.center.clone().applyMatrix4(o.matrixWorld);
    if (cen.distanceTo(site) * kmPerUnit > 0.9) return;
    const pos = g.attributes.position;
    const idx = g.index;
    const count = idx ? idx.count : pos.count;
    for (let i = 0; i < count; i += 3) {
      const ia = idx ? idx.getX(i) : i, ib = idx ? idx.getX(i + 1) : i + 1, ic = idx ? idx.getX(i + 2) : i + 2;
      a.fromBufferAttribute(pos, ia).applyMatrix4(o.matrixWorld);
      bb.fromBufferAttribute(pos, ib).applyMatrix4(o.matrixWorld);
      c.fromBufferAttribute(pos, ic).applyMatrix4(o.matrixWorld);
      if (a.distanceTo(site) * kmPerUnit > 0.6) continue;
      n.crossVectors(e1.subVectors(bb, a), e2.subVectors(c, a));
      const area = n.length();
      if (area === 0) continue;
      tris++;
      all += area;
      if (Math.abs(n.dot(up) / area) < 0.35) wall += area;
    }
  });
  pin();
  return { walls: all > 0 ? wall / all : 0, tris };
}

async function waitForAircraftReady(timeoutMs = 15000): Promise<void> {
  const s = scene();
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if (s?.jet?.active && s?.jet?.aircraftReady) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/**
 * Set up the Reference A benchmark: Su-30MKI over Williams, AZ (36.0799, -112.1483),
 * ~43 m AGL above local terrain, ~490 km/h IAS / Mach 0.83 cruise speed (~244 m/s TAS),
 * daytime 10:54 local (17:54 UTC), heading 350 deg, clear weather.
 */
export async function setupWilliamsChase(options: {
  airframe?: 'su30' | 'gripen' | 'kestrel';
  aglM?: number;
  speedKmS?: number;
  hdgDeg?: number;
  pitchDeg?: number;
  utcMs?: number;
} = {}): Promise<{
  lat: number;
  lon: number;
  groundKm: number;
  altKm: number;
  aglM: number;
  airframeId: string;
}> {
  const s = scene();
  if (!s.jet.active) {
    s.selectBody?.('Earth');
    s.enterJet();
  }
  await waitForAircraftReady();

  // Cancel any active travel/landing autopilot before deterministic placement
  s.jet.travel = null;
  s.jet.landing = null;
  s.jet.cutscene = null;

  const targetAirframe = options.airframe ?? 'su30';
  if (targetAirframe === 'kestrel') {
    const m = s.jet.model;
    if (m) {
      if (m.airframe) m.airframe.visible = false;
      if (m.body) m.body.visible = true;
      m.airframeId = 'kestrel';
      m.length = 14.0;
      m.cachedEnvelope = defaultAirframeEnvelope('kestrel', 14.0);
    }
    s.jet.telemetry.airframeId = 'kestrel';
    s.jet.telemetry.airframeName = 'SX-1 KESTREL';
  } else {
    const m = s.jet.model;
    if (m?.body) m.body.visible = false;
    if (m?.airframe) m.airframe.visible = true;
    if (s.jet.airframeId !== targetAirframe || m?.airframeId === 'kestrel') {
      if (typeof s.jet.setAirframe === 'function') {
        await s.jet.setAirframe(targetAirframe);
        await waitForAircraftReady();
      }
      if (s.jet.model?.body) s.jet.model.body.visible = false;
      if (s.jet.model?.airframe) s.jet.model.airframe.visible = true;
    }
  }

  const lat = 36.0799;
  const lon = -112.1483;
  const aglM = options.aglM ?? 43;
  const hdgDeg = options.hdgDeg ?? 350;
  const pitchDeg = options.pitchDeg ?? 0;
  const speedKmS = options.speedKmS ?? 0.244;
  const utcMs = options.utcMs ?? Date.UTC(2026, 5, 21, 17, 54);

  s.jet.helpOpen = false;
  s.jet.weather.mode = 'clear';
  s.clock.setUtcMs(utcMs);
  s.jet.view = 'chase';
  s.jet.resetChaseZoom?.();
  s.jet.throttle = 0.72;

  // First move into Williams neighborhood so Earth tiles & DEM anchor cleanly
  goto(lat, lon, 2.25, hdgDeg, pitchDeg, speedKmS);
  try {
    await Promise.race([
      earthElevation.ensure(lat - 0.04, lon - 0.04, lat + 0.04, lon + 0.04, 13, -100),
      new Promise((r) => setTimeout(r, 2500)),
    ]);
  } catch {
    /* fallback to cached or live surfaceSample */
  }
  await new Promise((r) => setTimeout(r, 350));

  const demKm = earthElevation.heightKm(lat, lon, 13);
  const telElevKm = typeof s.jet.telemetry?.terrainElevationM === 'number'
    ? s.jet.telemetry.terrainElevationM / 1000
    : 0;
  const groundKm = Math.max(
    Number.isFinite(demKm) && demKm > 0 ? demKm : 0,
    Number.isFinite(telElevKm) && telElevKm > 0 ? telElevKm : 0,
  );
  const altKm = groundKm + aglM / 1000;

  goto(lat, lon, altKm, hdgDeg, pitchDeg, speedKmS);
  return { lat, lon, groundKm, altKm, aglM, airframeId: String(targetAirframe) };
}

/** Toggle HUD visibility both in `jet.hudHidden` (disabling HUD exclusions) and in the DOM overlay. */
export function setHudVisible(on: boolean): boolean {
  const s = scene();
  if (s?.jet) {
    s.jet.hudHidden = !on;
  }
  const hudRoots = document.querySelectorAll<HTMLElement>('.hud-root');
  hudRoots.forEach((el) => {
    el.style.display = on ? '' : 'none';
  });
  return on;
}

/** Return the live post-warp chase framing bounds and camera optics state for QA inspection. */
export function getChaseFramingDebug(): Record<string, unknown> {
  const s = scene();
  const j = s.jet;
  const m = j.getChaseFramingMetrics?.() ?? {};
  const st = j.getEffectiveCameraState?.() ?? j.flightCamera?.state ?? {};
  const t = j.telemetry ?? {};
  return {
    view: j.view,
    airframeId: j.airframeId,
    hudHidden: Boolean(j.hudHidden),
    minSx: m.minSx,
    maxSx: m.maxSx,
    minSy: m.minSy,
    maxSy: m.maxSy,
    widthFrac: m.widthFrac,
    heightFrac: m.heightFrac,
    centerSy: m.centerSy,
    bottomClearanceFrac: m.bottomClearanceFrac,
    topClearanceFrac: m.topClearanceFrac,
    hudOverlap: m.hudOverlap,
    behindCamera: m.behindCamera,
    chaseDistM: st.chaseDistM,
    chaseZoomScale: st.chaseZoomScale,
    displayedFovDeg: st.displayedFovDeg,
    preWarpFovDeg: st.preWarpFovDeg,
    lensK1: st.lensK1,
    lensK2: st.lensK2,
    flightLensStyle: st.flightLensStyle,
    flybySituation: st.flybySituation,
    flybyBeatName: st.flybyBeatName,
    aglM: typeof t.altitudeAglM === 'number' ? t.altitudeAglM : (typeof t.altKm === 'number' ? t.altKm * 1000 : undefined),
    mach: t.mach,
    speedMps: t.speedMps,
  };
}

/** Start a seeded deterministic CarX fly-by showcase from the current camera pose. */
export function runFlybyShowcase(seed = 1337): {
  seed: number;
  view: string;
  situation: string;
  beat: string;
} {
  const s = scene();
  const j = s.jet;
  j.flightCamera?.setFlybySeed?.(seed);
  j.view = 'flyby';
  const st = j.getEffectiveCameraState?.() ?? j.flightCamera?.state ?? {};
  return {
    seed,
    view: String(j.view),
    situation: String(st.flybySituation ?? ''),
    beat: String(st.flybyBeatName ?? ''),
  };
}

/** Exercise a directed mode transition (`from -> to`) over live RAF frames and log continuity metrics. */
export async function runTransitionPair(
  from: JetView,
  to: JetView,
  settleMs = 1350,
): Promise<{
  from: JetView;
  to: JetView;
  frames: number;
  isCutCount: number;
  maxStepM: number;
  frame1StepM: number;
  maxAngStepDeg: number;
  frame1AngStepDeg: number;
  finalView: string;
  stillTransitioning: boolean;
}> {
  const s = scene();
  const j = s.jet;
  j.view = from;
  await new Promise((r) => setTimeout(r, 950));
  const waitRaf = (): Promise<number> => new Promise((r) => requestAnimationFrame(r));
  await waitRaf();

  const st0 = j.getEffectiveCameraState?.() ?? j.flightCamera.state;
  const prevRelPos = st0.worldPosition.clone().sub(j.flight.position);
  const prevQuat = st0.quaternion.clone();
  const earthBody = j.bodyIndex.get('Earth');
  const kmPerUnit = earthBody ? earthBody.radiusKm / earthBody.radius : 2657;
  const upm = 1 / (kmPerUnit * 1000);

  j.view = to;
  const tStart = performance.now();
  let frames = 0;
  let isCutCount = 0;
  let maxStepM = 0;
  let frame1StepM = 0;
  let maxAngStepDeg = 0;
  let frame1AngStepDeg = 0;
  const curRelPos = prevRelPos.clone();

  while (performance.now() - tStart < settleMs) {
    await waitRaf();
    frames++;
    const st = j.getEffectiveCameraState?.() ?? j.flightCamera.state;
    if (st.isCut) isCutCount++;
    curRelPos.copy(st.worldPosition).sub(j.flight.position);
    const stepM = curRelPos.distanceTo(prevRelPos) / upm;
    const angDeg = (prevQuat.angleTo(st.quaternion) * 180) / Math.PI;
    if (frames === 1) {
      frame1StepM = stepM;
      frame1AngStepDeg = angDeg;
    }
    if (stepM > maxStepM) maxStepM = stepM;
    if (angDeg > maxAngStepDeg) maxAngStepDeg = angDeg;
    prevRelPos.copy(curRelPos);
    prevQuat.copy(st.quaternion);
    if (frames > 8 && !j.flightCamera?.isTransitioning) break;
  }

  return {
    from,
    to,
    frames,
    isCutCount,
    maxStepM: +maxStepM.toFixed(3),
    frame1StepM: +frame1StepM.toFixed(3),
    maxAngStepDeg: +maxAngStepDeg.toFixed(3),
    frame1AngStepDeg: +frame1AngStepDeg.toFixed(3),
    finalView: String(j.view),
    stillTransitioning: Boolean(j.flightCamera?.isTransitioning),
  };
}

/** Measure live RAF frame timing statistics (FPS, median/p95/max/mean ms) over `durationMs`. */
export async function measureFrameStats(durationMs = 2000): Promise<{
  frames: number;
  fps: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
}> {
  const deltas: number[] = [];
  const tStart = performance.now();
  let prev = tStart;
  await new Promise<void>((resolve) => {
    const tick = (now: number): void => {
      const dt = now - prev;
      if (prev !== tStart && dt > 0) {
        deltas.push(dt);
      }
      prev = now;
      if (now - tStart >= durationMs) {
        resolve();
      } else {
        requestAnimationFrame(tick);
      }
    };
    requestAnimationFrame(tick);
  });

  if (deltas.length === 0) {
    return { frames: 0, fps: 0, medianMs: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...deltas].sort((a, b) => a - b);
  const sum = deltas.reduce((acc, v) => acc + v, 0);
  const meanMs = sum / deltas.length;
  const medianMs = sorted[Math.floor(sorted.length * 0.5)];
  const p95Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const maxMs = sorted[sorted.length - 1];
  return {
    frames: deltas.length,
    fps: +(1000 / Math.max(0.1, meanMs)).toFixed(1),
    medianMs: +medianMs.toFixed(2),
    p95Ms: +p95Ms.toFixed(2),
    maxMs: +maxMs.toFixed(2),
    meanMs: +meanMs.toFixed(2),
  };
}
