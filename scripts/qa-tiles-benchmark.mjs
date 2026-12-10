#!/usr/bin/env node
/**
 * Real-GPU Playwright Verifier & Telemetry Auditor for Solaris Google 3D Tiles
 *
 * Scenarios:
 *   Probe 0: Default `/fly/` (no `?landmark=`) verifies Tier-1 city spawn selection.
 *   Scenario A: `/fly/?landmark=earth-manhattan` cold start (T_first_3d_tile, T_engage_ready,
 *               post-ENGAGE FPS & frame-time spikes, screenshots at T+0.5s & T+3.0s).
 *   Scenario B: Global 3-continent teleport stress test in the SAME browser session
 *               (NYC -> Tokyo -> Paris -> Sydney via real Land menu `Fly` buttons;
 *               T_solid_blanket, T_crisp_buildings, T+1.2s & T+3.5s screenshots per city;
 *               full-session audit of root.json === 1, 429 retries, 0 freezes/resets/errors).
 *   Scenario C: Orbital descent from `/` Space Observatory -> Earth City in a fresh tab
 *               (0 root.json while altKm >= 3500 for 4s, smooth descent through 1200 km ->
 *               55 km -> 1.8 km with 0 globe-pop flashes and <= 1 root.json total).
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const OUT_DIR =
  process.env.QA_OUT_DIR ||
  'C:\\Users\\anish jha\\.gemini\\antigravity\\brain\\b9d9fd97-6341-4dcd-8923-cbca01b12b87\\scratch\\tiles_qa_benchmark';

const PORT = 4191;
const ORIGIN = `http://localhost:${PORT}`;

const CHROMIUM_FALLBACK =
  'C:/Users/anish jha/AppData/Local/ms-playwright/chromium-1234/chrome-win64/chrome.exe';
const PLAYWRIGHT_FALLBACK =
  'C:/Users/anish jha/AppData/Local/npm-cache/_npx/e41f203b7505f1fb/node_modules/playwright-core/index.mjs';

const TIER1_CITY_NAMES = new Set([
  'Manhattan, New York',
  'Golden Gate Bridge, San Francisco',
  'Eiffel Tower, Paris',
  'Tokyo Tower & Skyline',
  'Sydney Opera House',
  'Victoria Harbour, Hong Kong',
  'Tower Bridge, London',
  'Colosseum, Rome',
  "St Mark's Square, Venice",
  'Grand Canyon',
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.ktx2': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

async function loadPlaywright() {
  for (const modName of ['playwright', 'playwright-core']) {
    try {
      const m = await import(modName);
      if (m?.chromium) return m;
      if (m?.default?.chromium) return m.default;
    } catch {
      // try fallback
    }
  }
  const fallbackUrl = pathToFileURL(PLAYWRIGHT_FALLBACK).href;
  const m = await import(fallbackUrl);
  return m?.chromium ? m : m.default;
}

function measureDistDirectory(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files++;
        bytes += fs.statSync(full).size;
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return {
    files,
    bytes,
    mb: Number((bytes / 1_000_000).toFixed(3)),
    mib: Number((bytes / 1_048_576).toFixed(3)),
    hasDraco: fs.existsSync(path.join(dir, 'draco', 'draco_decoder.wasm')),
    hasBasis: fs.existsSync(path.join(dir, 'basis', 'basis_transcoder.wasm')),
  };
}

function startDistServer(distDir, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const parsed = new URL(req.url || '/', `http://localhost:${port}`);
        let reqPath = decodeURIComponent(parsed.pathname);
        // Support both `/` (Vercel) and `/solaris/` (GitHub Pages) base paths transparently
        if (reqPath === '/solaris') reqPath = '/';
        else if (reqPath.startsWith('/solaris/')) reqPath = reqPath.slice('/solaris'.length);

        const safeRel = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
        let filePath = path.join(distDir, safeRel);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
          filePath = path.join(filePath, 'index.html');
        }
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Not Found: ${req.url}`);
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'Cache-Control': 'no-cache',
        });
        fs.createReadStream(filePath).pipe(res);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(String(err));
      }
    });
    server.on('error', reject);
    server.listen(port, () => resolve(server));
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function attachSessionAuditors(page, sessionLabel) {
  const audit = {
    session: sessionLabel,
    rootJsonRequests: [],
    googleTileRequests: 0,
    googleStatusCounts: {},
    google429s: [],
    google503s: [],
    google4xx5xx: [],
    localErrors: [],
    cdnAssetRequests: 0,
    cdnAssetErrors: [],
    otherErrors: [],
    corsErrors: [],
    abortedRequests: 0,
    requestFailures: [],
    consoleErrors: [],
    consoleWarnings: [],
    consoleWarningCounts: {},
    pageErrors: [],
  };

  page.on('request', (req) => {
    const url = req.url();
    if (/tile\.googleapis\.com/i.test(url)) {
      audit.googleTileRequests++;
      if (/\/root\.json(\?|$)/i.test(url)) {
        audit.rootJsonRequests.push({
          tMs: Date.now(),
          url: url.replace(/key=[^&]+/i, 'key=REDACTED'),
        });
      }
    } else if (/solaris-assets\.pages\.dev/i.test(url)) {
      audit.cdnAssetRequests++;
    }
  });

  page.on('response', (res) => {
    const url = res.url();
    const status = res.status();
    if (/tile\.googleapis\.com/i.test(url)) {
      const k = String(status);
      audit.googleStatusCounts[k] = (audit.googleStatusCounts[k] || 0) + 1;
      const safeUrl = url.replace(/key=[^&]+/i, 'key=REDACTED').replace(/session=[^&]+/i, 'session=REDACTED');
      if (status === 429) {
        audit.google429s.push({ tMs: Date.now(), status, url: safeUrl });
      } else if (status === 503) {
        audit.google503s.push({ tMs: Date.now(), status, url: safeUrl });
      } else if (status >= 400) {
        audit.google4xx5xx.push({ tMs: Date.now(), status, url: safeUrl });
      }
    } else if (url.startsWith(ORIGIN)) {
      if (status >= 400) {
        audit.localErrors.push({ tMs: Date.now(), status, url });
      }
    } else if (/solaris-assets\.pages\.dev/i.test(url)) {
      if (status >= 400) {
        audit.cdnAssetErrors.push({ tMs: Date.now(), status, url });
      }
    } else if (status >= 400) {
      audit.otherErrors.push({ tMs: Date.now(), status, url });
    }
  });

  page.on('requestfailed', (req) => {
    const url = req.url();
    const errText = req.failure()?.errorText || 'unknown';
    const safeUrl = url.replace(/key=[^&]+/i, 'key=REDACTED').replace(/session=[^&]+/i, 'session=REDACTED');
    if (/ERR_ABORTED/i.test(errText)) {
      audit.abortedRequests++;
      return;
    }
    const entry = { tMs: Date.now(), url: safeUrl, errorText: errText };
    audit.requestFailures.push(entry);
    if (/CORS|ACCESS_DENIED|BLOCKED_BY_RESPONSE|FAILED/i.test(errText) && !/tile\.googleapis\.com/i.test(url)) {
      // Check console CORS errors separately too
    }
  });

  page.on('console', (msg) => {
    const type = msg.type();
    const text = msg.text();
    if (/CORS|Access-Control-Allow-Origin|Cross-Origin/i.test(text)) {
      audit.corsErrors.push({ tMs: Date.now(), type, text });
    }
    if (type === 'error') {
      audit.consoleErrors.push({ tMs: Date.now(), text });
    } else if (type === 'warning') {
      audit.consoleWarningCounts[text] = (audit.consoleWarningCounts[text] || 0) + 1;
      if (audit.consoleWarnings.length < 25) {
        audit.consoleWarnings.push({ tMs: Date.now(), text });
      }
    }
  });

  page.on('pageerror', (err) => {
    audit.pageErrors.push({ tMs: Date.now(), message: String(err?.message || err), stack: String(err?.stack || '') });
  });

  return audit;
}

/**
 * In-page telemetry & rAF frame-time monitor injected before app scripts run.
 * Does NOT alter app behavior; passively reads `window.__solarisScene` each animation frame.
 */
function buildInitTelemetryScript() {
  return () => {
    const WGS84_A = 6378137;
    const WGS84_F = 1 / 298.257223563;
    const WGS84_E2 = WGS84_F * (2 - WGS84_F);

    function latLonToEcef(latDeg, lonDeg) {
      const lat = (latDeg * Math.PI) / 180;
      const lon = (lonDeg * Math.PI) / 180;
      const sinLat = Math.sin(lat);
      const cosLat = Math.cos(lat);
      const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
      return [n * cosLat * Math.cos(lon), n * cosLat * Math.sin(lon), n * (1 - WGS84_E2) * sinLat];
    }

    function tileCenterEcef(tile) {
      const engBv = tile?.engineData?.boundingVolume;
      if (engBv && typeof engBv.getSphere === 'function') {
        const tmp = { center: { x: 0, y: 0, z: 0 }, radius: 0, set() {} };
        try {
          // Use Three.js-compatible Vector3 target if present on scene
          if (engBv.sphere?.center) {
            return [engBv.sphere.center.x, engBv.sphere.center.y, engBv.sphere.center.z, engBv.sphere.radius || 0];
          }
          if (engBv.obb?.center) {
            return [engBv.obb.center.x, engBv.obb.center.y, engBv.obb.center.z, 0];
          }
        } catch {
          // fall through
        }
      }
      const bv = tile?.boundingVolume;
      if (bv?.sphere && bv.sphere.length >= 3) {
        return [bv.sphere[0], bv.sphere[1], bv.sphere[2], bv.sphere[3] || 0];
      }
      if (bv?.box && bv.box.length >= 3) {
        return [bv.box[0], bv.box[1], bv.box[2], 0];
      }
      return null;
    }

    function readTileSnapshot(targetEcef = null, maxTargetRadiusM = 80000) {
      const sc = window.__solarisScene || window.__solaris_scene;
      if (!sc) return null;
      const p = sc.photoreal;
      const flyReady = typeof sc.flyReadiness === 'function' ? sc.flyReadiness() : null;
      const jt = sc.jet?.telemetry || null;
      const ex = typeof sc.getExplorerStatus === 'function' ? sc.getExplorerStatus() : null;

      let earthAltKm = null;
      let earthSurfaceVisible = null;
      let earthSinkBlend = typeof sc.earthSinkBlend === 'number' ? sc.earthSinkBlend : null;
      try {
        const earth = sc.planetBundles?.get?.('Earth');
        const cam = sc.cameraRig?.camera;
        if (earth && cam) {
          const c = earth.bodyGroup.position;
          const dist = Math.hypot(cam.position.x - c.x, cam.position.y - c.y, cam.position.z - c.z);
          const kmPerUnit = earth.definition.physical.meanRadiusKm / earth.visualRadius;
          earthAltKm = (dist - earth.visualRadius) * kmPerUnit;
          earthSurfaceVisible = Boolean(earth.surfaceMesh?.material?.visible);
        }
      } catch {
        // ignore
      }

      if (!p) {
        return {
          hasPhotoreal: false,
          flyReady,
          earthAltKm,
          earthSurfaceVisible,
          earthSinkBlend,
          jetActive: Boolean(sc.jet?.active),
          jetLat: jt?.lat ?? null,
          jetLon: jt?.lon ?? null,
          jetAltKm: jt?.altKm ?? null,
          jetAglM: jt?.aglM ?? null,
          explorerAltKm: ex?.altitudeKm ?? null,
          explorerBody: ex?.body ?? null,
        };
      }

      const tiles = p.tiles;
      const visibleSet = tiles?.visibleTiles;
      let visibleTotal = 0;
      let visibleInTarget = 0;
      let localCoverage = 0;
      let localCoverageInTarget = 0;
      let detailed = 0;
      let detailedInTarget = 0;
      let minGeomErr = Infinity;
      let minGeomErrInTarget = Infinity;
      let awaitingTexMeshes = 0;
      let totalMeshes = 0;

      if (visibleSet) {
        for (const tile of visibleSet) {
          const tileScene = tile?.engineData?.scene;
          if (tileScene && tileScene.visible === false) continue;
          visibleTotal++;
          const err = Number.isFinite(tile.geometricError) ? tile.geometricError : Infinity;
          if (err < minGeomErr) minGeomErr = err;
          if (err <= 256) localCoverage++;
          if (err <= 36) detailed++;

          if (tileScene && typeof tileScene.traverse === 'function') {
            tileScene.traverse((o) => {
              if (o.isMesh) {
                totalMeshes++;
                if (o.userData?.solarisAwaitingTex) awaitingTexMeshes++;
              }
            });
          }

          let inTarget = true;
          if (targetEcef) {
            const c = tileCenterEcef(tile);
            if (c) {
              const d = Math.hypot(c[0] - targetEcef[0], c[1] - targetEcef[1], c[2] - targetEcef[2]) - c[3];
              inTarget = d <= maxTargetRadiusM;
            }
          }
          if (inTarget) {
            visibleInTarget++;
            if (err < minGeomErrInTarget) minGeomErrInTarget = err;
            if (err <= 256) localCoverageInTarget++;
            if (err <= 36) detailedInTarget++;
          }
        }
      }

      const st = tiles?.stats || {};
      const resStats = p.resilience?.stats ? { ...p.resilience.stats } : null;
      const lru = tiles?.lruCache;
      const visibleErrors = [];
      if (visibleSet) {
        for (const tile of visibleSet) {
          const ts = tile?.engineData?.scene;
          visibleErrors.push({
            err: Number.isFinite(tile.geometricError) ? Math.round(tile.geometricError) : null,
            sceneVis: ts ? ts.visible : null,
            inFrustum: Boolean(tile.traversal?.inFrustum),
          });
        }
      }
      const dqItems = tiles?.downloadQueue?.items || [];
      let dqInFrustum = 0;
      let dqOffFrustum = 0;
      let dqUnrenderable = 0;
      for (const it of dqItems) {
        if (it?.traversal?.inFrustum) dqInFrustum++;
        else dqOffFrustum++;
        if (it?.internal?.hasUnrenderableContent) dqUnrenderable++;
      }

      return {
        hasPhotoreal: true,
        showing: Boolean(p.showing),
        enabled: Boolean(p.enabled),
        tilesGroupVisible: Boolean(tiles?.group?.visible),
        holderVisible: Boolean(p.holder?.visible),
        isDegraded: Boolean(p.isDegraded),
        authFailed: Boolean(p.authFailed),
        cooldownUntil: Number(p.cooldownUntil || 0),
        cooldownActive: Number(p.cooldownUntil || 0) > performance.now(),
        failedCount: Number(p.failedCount || 0),
        rootRecoveryAttempts: Number(p.rootRecoveryAttempts || 0),
        errorTarget: Number(tiles?.errorTarget ?? 0),
        loadAncestors: Boolean(tiles?.loadAncestors),
        loadSiblings: Boolean(tiles?.loadSiblings),
        visibleSetSize: visibleSet ? visibleSet.size : 0,
        visibleErrors: visibleErrors.slice(0, 8),
        dqInFrustum,
        dqOffFrustum,
        dqUnrenderable,
        visibleTotal,
        visibleInTarget,
        localCoverage,
        localCoverageInTarget,
        detailed,
        detailedInTarget,
        minGeomErr: Number.isFinite(minGeomErr) ? Number(minGeomErr.toFixed(2)) : null,
        minGeomErrInTarget: Number.isFinite(minGeomErrInTarget) ? Number(minGeomErrInTarget.toFixed(2)) : null,
        pendingTextureUploads: Number(p.pendingTextureUploads ?? 0),
        queued: Number(st.queued ?? 0),
        downloading: Number(st.downloading ?? 0),
        parsing: Number(st.parsing ?? 0),
        loaded: Number(st.loaded ?? 0),
        totalMeshes,
        awaitingTexMeshes,
        lruCachedMB: lru?.cachedBytes ? Number((lru.cachedBytes / (1024 * 1024)).toFixed(1)) : 0,
        lruItems: lru?.itemList?.length ?? 0,
        resilience: resStats,
        flyReady,
        earthAltKm: earthAltKm !== null ? Number(earthAltKm.toFixed(3)) : null,
        earthSurfaceVisible,
        earthSinkBlend: earthSinkBlend !== null ? Number(earthSinkBlend.toFixed(3)) : null,
        jetActive: Boolean(sc.jet?.active),
        jetLat: jt?.lat ?? null,
        jetLon: jt?.lon ?? null,
        jetAltKm: jt?.altKm ?? null,
        jetAglM: jt?.aglM ?? null,
        sunElevation: typeof sc.jet?.sunElevation === 'number' ? Number(sc.jet.sunElevation.toFixed(3)) : null,
        explorerAltKm: ex?.altitudeKm !== null && ex?.altitudeKm !== undefined ? Number(ex.altitudeKm.toFixed(3)) : null,
        explorerBody: ex?.body ?? null,
      };
    }

    function readRendererDiag() {
      const sc = window.__solarisScene || window.__solaris_scene;
      if (!sc) return null;
      const r = sc.renderer;
      const p = sc.photoreal;
      const rootChildren = [];
      try {
        const walkBlocked = (node, depth) => {
          if (!node || depth > 4 || rootChildren.length >= 16) return;
          const kids = node.children || [];
          const usedKids = kids.filter((c) => c.traversal?.used);
          if (usedKids.length > 0 && !node.traversal?.allChildrenLoaded) {
            rootChildren.push({
              depth,
              err: Number.isFinite(node.geometricError) ? Math.round(node.geometricError) : null,
              loadingState: node.internal?.loadingState,
              allChildrenLoaded: Boolean(node.traversal?.allChildrenLoaded),
              usedKids: usedKids.map((c) => ({
                inFrustum: Boolean(c.traversal?.inFrustum),
                state: c.internal?.loadingState,
                unrenderable: Boolean(c.internal?.hasUnrenderableContent),
                err: Number.isFinite(c.geometricError) ? Math.round(c.geometricError) : null,
                allKidsLoaded: Boolean(c.traversal?.allChildrenLoaded),
              })),
            });
            for (const c of usedKids) walkBlocked(c, depth + 1);
          }
        };
        walkBlocked(p?.tiles?.root, 0);
      } catch {
        // ignore
      }
      return {
        canvasW: r?.domElement?.width ?? null,
        canvasH: r?.domElement?.height ?? null,
        pixelRatio: r?.getPixelRatio?.() ?? null,
        drawCalls: r?.info?.render?.calls ?? null,
        triangles: r?.info?.render?.triangles ?? null,
        geometries: r?.info?.memory?.geometries ?? null,
        textures: r?.info?.memory?.textures ?? null,
        programs: r?.info?.programs?.length ?? null,
        compileGateMode: sc.compileGate ?? null,
        compileGateSkips: sc.gate?.skips ?? null,
        compileGateHidden: sc.gate?.hidden ?? null,
        blockedTreeLevels: rootChildren,
      };
    }

    const qa = {
      first3dTileAtMs: null,
      firstLocalTileAtMs: null,
      firstDetailedTileAtMs: null,
      engageReadyAtMs: null,
      cooldownTriggeredCount: 0,
      degradedTriggeredCount: 0,
      // FPS window recorder
      fpsActive: false,
      fpsStartMs: 0,
      fpsFrames: [],
      // Teleport milestone tracker
      teleport: null,
      // Orbital descent tracker
      descent: null,
      readTileSnapshot,
      readRendererDiag,
      latLonToEcef,
      startFpsWindow() {
        this.fpsFrames = [];
        this.fpsStartMs = performance.now();
        this.fpsActive = true;
      },
      stopFpsWindow() {
        this.fpsActive = false;
        const endMs = performance.now();
        const dts = this.fpsFrames.slice();
        if (dts.length === 0) {
          return { frames: 0, durationMs: 0, avgFps: 0, avgFrameMs: 0, p95FrameMs: 0, maxFrameMs: 0, freezesOver100: 0, freezesOver300: 0 };
        }
        const sum = dts.reduce((a, b) => a + b, 0);
        const sorted = dts.slice().sort((a, b) => a - b);
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
        const maxMs = sorted[sorted.length - 1];
        const freezesOver100 = dts.filter((d) => d > 100).length;
        const freezesOver300 = dts.filter((d) => d > 300).length;
        const avgFrameMs = sum / dts.length;
        const durationMs = endMs - this.fpsStartMs;
        const avgFps = durationMs > 0 ? (dts.length / (durationMs / 1000)) : 0;
        return {
          frames: dts.length,
          durationMs: Number(durationMs.toFixed(1)),
          avgFps: Number(avgFps.toFixed(2)),
          avgFrameMs: Number(avgFrameMs.toFixed(2)),
          p95FrameMs: Number(p95.toFixed(2)),
          maxFrameMs: Number(maxMs.toFixed(2)),
          freezesOver100,
          freezesOver300,
        };
      },
      beginTeleportTrack(cityName, lat, lon) {
        this.teleport = {
          cityName,
          startMs: performance.now(),
          framesAfterStart: 0,
          targetEcef: latLonToEcef(lat, lon),
          tFirstNewTileMs: null,
          tSolidBlanketMs: null,
          tCrispBuildingsMs: null,
          snapAt1200: null,
          snapAt3500: null,
          sawCooldown: false,
          sawDegraded: false,
        };
      },
      beginDescentTrack() {
        this.descent = {
          active: true,
          samples: [],
          tilesGroupToggles: 0,
          surfaceVisibleToggles: 0,
          tilesVisibilityDrops: 0,
          prevTilesGroupVisible: null,
          prevSurfaceVisible: null,
          prevVisibleTotal: 0,
          firstTileAltKm: null,
        };
      },
      stopDescentTrack() {
        if (this.descent) this.descent.active = false;
        return this.descent;
      },
    };

    window.__qaBench = qa;

    let prevNow = performance.now();
    function tick(now) {
      const dt = now - prevNow;
      prevNow = now;

      if (qa.fpsActive && dt > 0 && dt < 10000) {
        qa.fpsFrames.push(dt);
        requestAnimationFrame(tick);
        return;
      }

      const snap = readTileSnapshot(qa.teleport ? qa.teleport.targetEcef : null);
      if (snap?.hasPhotoreal) {
        if (snap.cooldownActive) qa.cooldownTriggeredCount++;
        if (snap.isDegraded) qa.degradedTriggeredCount++;

        if (qa.first3dTileAtMs === null && snap.visibleTotal > 0) {
          qa.first3dTileAtMs = Number(now.toFixed(1));
        }
        if (qa.firstLocalTileAtMs === null && snap.localCoverage > 0) {
          qa.firstLocalTileAtMs = Number(now.toFixed(1));
        }
        if (qa.firstDetailedTileAtMs === null && snap.detailed > 0) {
          qa.firstDetailedTileAtMs = Number(now.toFixed(1));
        }

        if (qa.teleport) {
          const tp = qa.teleport;
          tp.framesAfterStart++;
          const elapsed = now - tp.startMs;
          if (snap.cooldownActive) tp.sawCooldown = true;
          if (snap.isDegraded) tp.sawDegraded = true;
          // Require at least 2 frames after teleport so previous-city visibleTiles are culled
          if (tp.framesAfterStart >= 2) {
            if (tp.tFirstNewTileMs === null && snap.visibleInTarget >= 1) {
              tp.tFirstNewTileMs = Number(elapsed.toFixed(1));
            }
            // Solid 3D coverage across the viewport at the new city
            if (
              tp.tSolidBlanketMs === null &&
              snap.visibleInTarget >= 6 &&
              snap.localCoverageInTarget >= 4 &&
              snap.minGeomErrInTarget !== null &&
              snap.minGeomErrInTarget <= 256
            ) {
              tp.tSolidBlanketMs = Number(elapsed.toFixed(1));
            }
            // Detailed fine-LOD buildings with drained/low texture upload queue
            if (
              tp.tCrispBuildingsMs === null &&
              snap.detailedInTarget >= 8 &&
              snap.minGeomErrInTarget !== null &&
              snap.minGeomErrInTarget <= 24 &&
              snap.pendingTextureUploads <= 4
            ) {
              tp.tCrispBuildingsMs = Number(elapsed.toFixed(1));
            }
          }
          if (tp.snapAt1200 === null && elapsed >= 1200) {
            tp.snapAt1200 = { elapsedMs: Number(elapsed.toFixed(1)), ...snap };
          }
          if (tp.snapAt3500 === null && elapsed >= 3500) {
            tp.snapAt3500 = { elapsedMs: Number(elapsed.toFixed(1)), ...snap };
          }
        }

        if (qa.descent?.active) {
          const d = qa.descent;
          if (d.prevTilesGroupVisible !== null && d.prevTilesGroupVisible !== snap.tilesGroupVisible) {
            d.tilesGroupToggles++;
          }
          if (d.prevSurfaceVisible !== null && d.prevSurfaceVisible !== snap.earthSurfaceVisible) {
            d.surfaceVisibleToggles++;
          }
          if (d.prevVisibleTotal >= 3 && snap.visibleTotal === 0) {
            d.tilesVisibilityDrops++;
          }
          if (d.firstTileAltKm === null && snap.visibleTotal > 0 && snap.earthAltKm !== null) {
            d.firstTileAltKm = snap.earthAltKm;
          }
          d.prevTilesGroupVisible = snap.tilesGroupVisible;
          d.prevSurfaceVisible = snap.earthSurfaceVisible;
          d.prevVisibleTotal = snap.visibleTotal;
          if (d.samples.length === 0 || now - d.samples[d.samples.length - 1].tMs >= 100) {
            d.samples.push({
              tMs: Number(now.toFixed(0)),
              earthAltKm: snap.earthAltKm,
              visibleTotal: snap.visibleTotal,
              detailed: snap.detailed,
              minGeomErr: snap.minGeomErr,
              earthSinkBlend: snap.earthSinkBlend,
              tilesGroupVisible: snap.tilesGroupVisible,
              holderVisible: snap.holderVisible,
              earthSurfaceVisible: snap.earthSurfaceVisible,
              pendingTextureUploads: snap.pendingTextureUploads,
            });
          }
        }
      }

      if (qa.engageReadyAtMs === null) {
        const btn = document.querySelector('.flyfilm__engage');
        if (btn && !btn.disabled && btn.offsetParent !== null) {
          qa.engageReadyAtMs = Number(now.toFixed(1));
        }
      }

      requestAnimationFrame(tick);
    }

    requestAnimationFrame(tick);
  };
}

/**
 * Compute UTC timestamp on the current calendar date where `lonDeg` is at `targetLocalHour` (e.g. 13.5 = 1:30 PM).
 */
function utcMsForLocalSolarHour(baseUtcMs, lonDeg, targetLocalHour = 13.5) {
  const dayStart = Math.floor(baseUtcMs / 86_400_000) * 86_400_000;
  const utcHours = ((targetLocalHour - lonDeg / 15) % 24 + 24) % 24;
  return dayStart + Math.round(utcHours * 3_600_000);
}

async function dismissOnboardingIfVisible(page) {
  try {
    const newToThis = page.locator('button', { hasText: 'New to this' });
    if (await newToThis.isVisible({ timeout: 250 })) {
      await newToThis.click();
      return true;
    }
  } catch {
    // not shown
  }
  return false;
}

async function getGpuInfo(page) {
  return page.evaluate(() => {
    try {
      const sc = window.__solarisScene || window.__solaris_scene;
      const gl = sc?.renderer?.getContext?.();
      if (!gl) return { renderer: 'unknown', vendor: 'unknown' };
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      };
    } catch (e) {
      return { renderer: String(e), vendor: 'error' };
    }
  });
}

async function runBenchmark() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const distStats = measureDistDirectory(DIST_DIR);
  console.log('[QA] dist/ footprint:', distStats);

  const server = await startDistServer(DIST_DIR, PORT);
  console.log(`[QA] Static server listening on ${ORIGIN} -> ${DIST_DIR}`);

  const pw = await loadPlaywright();
  const launchOpts = {
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=d3d11',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
    ],
  };
  if (fs.existsSync(CHROMIUM_FALLBACK)) {
    launchOpts.executablePath = CHROMIUM_FALLBACK;
  }

  let browser;
  const report = {
    timestamp: new Date().toISOString(),
    origin: ORIGIN,
    outputDir: OUT_DIR,
    distStats,
    gpuInfo: null,
    probeDefaultFly: null,
    scenarioA: null,
    scenarioB: null,
    sessionABAudit: null,
    scenarioC: null,
    sessionCAudit: null,
    verdicts: {},
  };

  try {
    browser = await pw.chromium.launch(launchOpts);

    // =========================================================================
    // PROBE 0: Verify default `/fly/` (no ?landmark=) spawns at a Tier-1 city
    // =========================================================================
    console.log('\n[QA] === Probe 0: Default /fly/ Tier-1 City Spawn Check ===');
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const page = await ctx.newPage();
      await page.addInitScript(buildInitTelemetryScript());
      await page.goto(`${ORIGIN}/fly/`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(
        () => {
          const sc = window.__solarisScene;
          return Boolean(sc?.jet?.active && sc?.jet?.telemetry?.lat !== undefined);
        },
        { timeout: 15000 },
      );
      // Read the chosen spawn from the UI or scene
      const probeInfo = await page.evaluate(() => {
        const sc = window.__solarisScene;
        const jt = sc.jet.telemetry;
        const logItems = Array.from(document.querySelectorAll('.flyfilm__log li')).map((li) => li.textContent || '');
        const takeOffLine = logItems.find((l) => l.includes('take-off')) || '';
        const savedId = (() => {
          try {
            return sessionStorage.getItem('solaris.lastFlySpawn');
          } catch {
            return null;
          }
        })();
        return {
          savedSpawnId: savedId,
          takeOffLine,
          lat: Number(jt.lat?.toFixed(4)),
          lon: Number(jt.lon?.toFixed(4)),
          nearest: jt.nearest,
        };
      });
      const tier1Ids = new Set([
        'earth-manhattan',
        'earth-golden-gate',
        'earth-eiffel-tower',
        'earth-tokyo-tower',
        'earth-sydney-opera',
        'earth-hong-kong',
        'earth-london-tower-bridge',
        'earth-colosseum',
        'earth-venice',
        'earth-grand-canyon',
      ]);
      const matchedName = Array.from(TIER1_CITY_NAMES).find((name) => probeInfo.takeOffLine.includes(name)) || null;
      const isTier1 = tier1Ids.has(probeInfo.savedSpawnId) || Boolean(matchedName);
      report.probeDefaultFly = { ...probeInfo, matchedTier1Name: matchedName, isTier1City: isTier1 };
      console.log('[QA] Probe 0 result:', report.probeDefaultFly);
      await ctx.close();
    }

    // =========================================================================
    // SESSION 1 (SHARED CONTEXT & PAGE): Scenario A + Scenario B
    // =========================================================================
    console.log('\n[QA] === Session 1: Scenario A (Cold Start NYC) + Scenario B (3-Continent Teleports) ===');
    const ctxAB = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const pageAB = await ctxAB.newPage();
    const auditAB = attachSessionAuditors(pageAB, 'Session_AB_Fly');
    await pageAB.addInitScript(buildInitTelemetryScript());

    // --- SCENARIO A: /fly/?landmark=earth-manhattan ---
    const navStartMs = Date.now();
    await pageAB.goto(`${ORIGIN}/fly/?landmark=earth-manhattan`, { waitUntil: 'domcontentloaded' });

    // Poll every 2s up to 55s so we see exact live progression AND still complete Scenarios A, B, C
    const engageBtn = pageAB.locator('.flyfilm__engage');
    let engageUnlocked = false;
    const pollStart = Date.now();
    while (Date.now() - pollStart < 55000) {
      if (await engageBtn.isVisible().catch(() => false)) {
        engageUnlocked = true;
        break;
      }
      const elapsedSec = ((Date.now() - navStartMs) / 1000).toFixed(1);
      const prog = await pageAB
        .evaluate(() => {
          const qa = window.__qaBench;
          const snap = qa?.readTileSnapshot?.();
          const logLines = Array.from(document.querySelectorAll('.flyfilm__log li')).map((li) => li.textContent);
          const pct = document.querySelector('.flyfilm__pct span')?.textContent;
          return {
            perfNow: Math.round(performance.now()),
            pct,
            lastLog: logLines[logLines.length - 1] || '',
            snap: snap
              ? {
                  visibleSetSize: snap.visibleSetSize,
                  visibleTotal: snap.visibleTotal,
                  visibleErrors: snap.visibleErrors,
                  detailed: snap.detailed,
                  queued: snap.queued,
                  dqInFrustum: snap.dqInFrustum,
                  dqOffFrustum: snap.dqOffFrustum,
                  dqUnrenderable: snap.dqUnrenderable,
                  downloading: snap.downloading,
                  parsing: snap.parsing,
                  loaded: snap.loaded,
                  pendingUploads: snap.pendingTextureUploads,
                  flyReady: snap.flyReady,
                }
              : null,
          };
        })
        .catch((e) => ({ evalError: String(e) }));
      console.log(`[QA][A +${elapsedSec}s]`, JSON.stringify({
        ...prog,
        net: {
          rootJson: auditAB.rootJsonRequests.length,
          googleReqs: auditAB.googleTileRequests,
          googleStatuses: auditAB.googleStatusCounts,
          pageErrs: auditAB.pageErrors.length,
        },
      }));
      await sleep(1500);
    }
    const engageWallMs = Date.now() - navStartMs;

    report.gpuInfo = await getGpuInfo(pageAB);
    console.log('[QA] Real GPU:', report.gpuInfo);

    const preEngageData = await pageAB.evaluate(() => {
      const qa = window.__qaBench;
      const logLines = Array.from(document.querySelectorAll('.flyfilm__log li')).map((li) => li.textContent);
      return {
        first3dTileAtMs: qa.first3dTileAtMs,
        firstLocalTileAtMs: qa.firstLocalTileAtMs,
        firstDetailedTileAtMs: qa.firstDetailedTileAtMs,
        engageReadyAtMs: qa.engageReadyAtMs,
        logLines,
        snapshotAtEngage: qa.readTileSnapshot(),
      };
    });
    console.log('[QA] Scenario A Pre-ENGAGE:', {
      T_first_3d_tile_ms: preEngageData.first3dTileAtMs,
      T_engage_ready_ms: preEngageData.engageReadyAtMs,
      engageWallMs,
      tilesVisible: preEngageData.snapshotAtEngage?.visibleTotal,
      detailed: preEngageData.snapshotAtEngage?.detailed,
      minGeomErr: preEngageData.snapshotAtEngage?.minGeomErr,
      pendingUploads: preEngageData.snapshotAtEngage?.pendingTextureUploads,
      rootJsonSoFar: auditAB.rootJsonRequests.length,
      logLines: preEngageData.logLines,
    });
    if (auditAB.consoleErrors.length || auditAB.consoleWarnings.length || auditAB.google4xx5xx.length || auditAB.localErrors.length || auditAB.cdnAssetErrors.length || auditAB.requestFailures.length) {
      console.log('[QA] Scenario A Diagnostic Errors/Warnings:', JSON.stringify({
        google4xx5xx: auditAB.google4xx5xx.slice(0, 10),
        localErrors: auditAB.localErrors.slice(0, 10),
        cdnAssetErrors: auditAB.cdnAssetErrors.slice(0, 10),
        requestFailures: auditAB.requestFailures.slice(0, 10),
        consoleErrors: auditAB.consoleErrors.slice(0, 10),
        consoleWarnings: auditAB.consoleWarnings.slice(0, 10),
        pageErrors: auditAB.pageErrors.slice(0, 5),
      }, null, 2));
    }

    if (!engageUnlocked) {
      await pageAB.screenshot({ path: path.join(OUT_DIR, 'A0_stuck_preloader.png') }).catch(() => {});
      throw new Error(`ENGAGE button never unlocked within 30s (wall=${engageWallMs}ms)`);
    }

    // Click ENGAGE!
    const engageClickTime = Date.now();
    await engageBtn.click();

    // Wait for 520ms dive transition to complete so live 3D flight is fully visible
    await pageAB.waitForFunction(() => !document.querySelector('.flyfilm'), { timeout: 5000 }).catch(() => {});
    await sleep(60);

    // Dismiss "New to this" onboarding modal if shown
    let dismissedOnboarding = await dismissOnboardingIfVisible(pageAB);
    // If NYC is currently in pre-dawn/nighttime at real UTC clock, shift to crisp afternoon sunlight for visual audit
    const daylightAdjustedA = await pageAB.evaluate(() => {
      const sc = window.__solarisScene;
      if (!sc) return { shifted: false };
      const elev = sc.jet?.sunElevation ?? 1;
      if (elev < 0.22) {
        const curMs = sc.clock.getUtcMs();
        const dayStart = Math.floor(curMs / 86_400_000) * 86_400_000;
        // 18:30 UTC = 13:30 EST in Manhattan (bright crisp sunlit skyline)
        const targetMs = dayStart + Math.round(18.5 * 3_600_000);
        sc.jet.shiftTime((targetMs - curMs) / 3_600_000);
        return { shifted: true, prevSunElevRad: Number(elev.toFixed(3)), setUtcIso: new Date(targetMs).toISOString() };
      }
      return { shifted: false, prevSunElevRad: Number(elev.toFixed(3)) };
    });
    if (daylightAdjustedA.shifted) {
      await sleep(80);
    }

    // Ensure onboarding modal didn't pop up right at 400ms interval
    if (!dismissedOnboarding) {
      dismissedOnboarding = await dismissOnboardingIfVisible(pageAB);
    }

    // Screenshot A1 at ~T+0.5s–0.7s (first clean revealed frame right after dive animation)
    const tA1Ms = Date.now() - engageClickTime;
    const a1Path = path.join(OUT_DIR, 'A1_nyc_t05.png');
    await pageAB.screenshot({ path: a1Path });
    const snapA1 = await pageAB.evaluate(() => window.__qaBench.readTileSnapshot());
    console.log(`[QA] Captured A1_nyc_t05.png at T+${tA1Ms}ms`, {
      visible: snapA1.visibleTotal,
      detailed: snapA1.detailed,
      minGeomErr: snapA1.minGeomErr,
      pendingUploads: snapA1.pendingTextureUploads,
    });

    // Measure uninterrupted post-ENGAGE FPS window #1 (from T+0.8s to T+2.9s, zero screenshot stall inside!)
    if (!dismissedOnboarding) {
      dismissedOnboarding = await dismissOnboardingIfVisible(pageAB);
    }
    await pageAB.evaluate(() => window.__qaBench.startFpsWindow());
    const remainingTo3000 = Math.max(400, 3000 - (Date.now() - engageClickTime));
    await sleep(remainingTo3000);
    const fpsWindowInitial = await pageAB.evaluate(() => window.__qaBench.stopFpsWindow());

    // Dismiss onboarding if it appeared late before T+3.0s screenshot
    if (!dismissedOnboarding) {
      dismissedOnboarding = await dismissOnboardingIfVisible(pageAB);
      if (dismissedOnboarding) await sleep(60);
    }

    // Screenshot A2 at T+3.0s after ENGAGE
    const tA2Ms = Date.now() - engageClickTime;
    const a2Path = path.join(OUT_DIR, 'A2_nyc_t30.png');
    await pageAB.screenshot({ path: a2Path });
    const snapA2 = await pageAB.evaluate(() => window.__qaBench.readTileSnapshot());
    console.log(`[QA] Captured A2_nyc_t30.png at T+${tA2Ms}ms`, {
      visible: snapA2.visibleTotal,
      detailed: snapA2.detailed,
      minGeomErr: snapA2.minGeomErr,
      pendingUploads: snapA2.pendingTextureUploads,
    });

    // Measure uninterrupted sustained 4.0s live-flight FPS window #2 (zero screenshot stall inside!)
    await pageAB.evaluate(() => window.__qaBench.startFpsWindow());
    await sleep(4000);
    const fpsWindowSustained = await pageAB.evaluate(() => window.__qaBench.stopFpsWindow());
    const rendererDiagA = await pageAB.evaluate(() => window.__qaBench.readRendererDiag());
    console.log('[QA] Scenario A FPS (initial post-ENGAGE):', fpsWindowInitial);
    console.log('[QA] Scenario A FPS (sustained 4s live flight):', fpsWindowSustained);
    console.log('[QA] Scenario A Renderer & Octree Block Diagnostics:', JSON.stringify(rendererDiagA, null, 2));

    report.scenarioA = {
      url: `${ORIGIN}/fly/?landmark=earth-manhattan`,
      T_first_3d_tile_ms: preEngageData.first3dTileAtMs,
      T_first_local_tile_ms: preEngageData.firstLocalTileAtMs,
      T_first_detailed_tile_ms: preEngageData.firstDetailedTileAtMs,
      T_engage_ready_ms: preEngageData.engageReadyAtMs ?? engageWallMs,
      T_engage_ready_wall_ms: engageWallMs,
      dismissedOnboarding,
      daylightAdjusted: daylightAdjustedA,
      snapshotAtEngage: preEngageData.snapshotAtEngage,
      A1_tAfterEngageMs: tA1Ms,
      A1_screenshot: a1Path,
      A1_snapshot: snapA1,
      A2_tAfterEngageMs: tA2Ms,
      A2_screenshot: a2Path,
      A2_snapshot: snapA2,
      fpsInitial: fpsWindowInitial,
      fpsSustained4s: fpsWindowSustained,
      rendererDiag: rendererDiagA,
    };

    // =========================================================================
    // SCENARIO B: Global Teleport Stress Test across 3 Continents (SAME SESSION!)
    // NYC -> Tokyo -> Paris -> Sydney via real Land menu `Fly` buttons
    // =========================================================================
    console.log('\n[QA] === Scenario B: Global 3-Continent Teleport Stress Test (Same Session) ===');
    const teleports = [
      {
        key: 'B1_tokyo',
        id: 'earth-tokyo-tower',
        uiName: 'Tokyo Tower & Skyline',
        lat: 35.6586,
        lon: 139.7454,
      },
      {
        key: 'B2_paris',
        id: 'earth-eiffel-tower',
        uiName: 'Eiffel Tower, Paris',
        lat: 48.8584,
        lon: 2.2945,
      },
      {
        key: 'B3_sydney',
        id: 'earth-sydney-opera',
        uiName: 'Sydney Opera House',
        lat: -33.8568,
        lon: 151.2153,
      },
    ];

    const teleportResults = [];

    for (const dest of teleports) {
      console.log(`\n[QA] Teleporting to ${dest.uiName} (${dest.id})...`);

      // Set crisp daytime solar hour for the destination longitude right BEFORE triggering the Land menu Fly button
      // so every continent is brightly sunlit for brutal visual inspection (zero effect on tile streaming).
      const solarInfo = await pageAB.evaluate(({ lon }) => {
        const sc = window.__solarisScene;
        if (!sc) return null;
        const curMs = sc.clock.getUtcMs();
        const dayStart = Math.floor(curMs / 86_400_000) * 86_400_000;
        const utcHours = ((13.5 - lon / 15) % 24 + 24) % 24;
        const targetMs = dayStart + Math.round(utcHours * 3_600_000);
        sc.clock.setUtcMs(targetMs);
        return { utcIso: new Date(targetMs).toISOString(), utcHours: Number(utcHours.toFixed(2)) };
      }, { lon: dest.lon });

      // Open the real Land menu via the Land button
      const landBtn = pageAB.locator('button[title^="Land at a landmark"]');
      await landBtn.click();
      // Locate the EXACT landmark row containing dest.uiName and click its sibling "Fly" button
      const flyRowBtn = pageAB.locator(
        `xpath=//span[normalize-space(text())=${JSON.stringify(dest.uiName)}]/ancestor::div[button[@title="Warp straight into scenic flight over this landmark"]][1]/button[@title="Warp straight into scenic flight over this landmark"]`,
      );
      await flyRowBtn.scrollIntoViewIfNeeded();
      await flyRowBtn.waitFor({ state: 'visible', timeout: 5000 });

      // Start milestone tracking right as we click the real UI Fly button!
      await pageAB.evaluate(
        ({ uiName, lat, lon }) => window.__qaBench.beginTeleportTrack(uiName, lat, lon),
        { uiName: dest.uiName, lat: dest.lat, lon: dest.lon },
      );
      const tTeleportStart = Date.now();
      await flyRowBtn.click();

      // Wait until T+1.2s and capture screenshot
      const wait12 = Math.max(50, 1200 - (Date.now() - tTeleportStart));
      await sleep(wait12);
      const t12Actual = Date.now() - tTeleportStart;
      const shot12 = path.join(OUT_DIR, `${dest.key}_t12.png`);
      await pageAB.screenshot({ path: shot12 });
      const snap12 = await pageAB.evaluate(() => window.__qaBench.readTileSnapshot(window.__qaBench.teleport?.targetEcef));

      // Wait until T+3.5s and capture screenshot
      const wait35 = Math.max(50, 3500 - (Date.now() - tTeleportStart));
      await sleep(wait35);
      const t35Actual = Date.now() - tTeleportStart;
      const shot35 = path.join(OUT_DIR, `${dest.key}_t35.png`);
      await pageAB.screenshot({ path: shot35 });
      const snap35 = await pageAB.evaluate(() => window.__qaBench.readTileSnapshot(window.__qaBench.teleport?.targetEcef));

      // Give up to 2.5s extra if crisp buildings haven't triggered yet AND measure uninterrupted 2.5s FPS over the city!
      await pageAB.evaluate(() => window.__qaBench.startFpsWindow());
      await sleep(2500);
      const cityFps = await pageAB.evaluate(() => window.__qaBench.stopFpsWindow());
      const tpSummary = await pageAB.evaluate(() => {
        const tp = window.__qaBench.teleport;
        return {
          tFirstNewTileMs: tp.tFirstNewTileMs,
          tSolidBlanketMs: tp.tSolidBlanketMs,
          tCrispBuildingsMs: tp.tCrispBuildingsMs,
          sawCooldown: tp.sawCooldown,
          sawDegraded: tp.sawDegraded,
          snapAt1200: tp.snapAt1200,
          snapAt3500: tp.snapAt3500,
        };
      });

      const destReport = {
        key: dest.key,
        id: dest.id,
        name: dest.uiName,
        solarInfo,
        T_first_new_tile_ms: tpSummary.tFirstNewTileMs,
        T_solid_blanket_ms: tpSummary.tSolidBlanketMs,
        T_crisp_buildings_ms: tpSummary.tCrispBuildingsMs,
        sawCooldown: tpSummary.sawCooldown,
        sawDegraded: tpSummary.sawDegraded,
        t12ActualMs: t12Actual,
        shot12,
        snap12,
        t35ActualMs: t35Actual,
        shot35,
        snap35,
        cityFps2500ms: cityFps,
      };
      teleportResults.push(destReport);
      console.log(`[QA] ${dest.key} summary:`, {
        actualJetLatLon: [snap12.jetLat !== null ? Number(snap12.jetLat.toFixed(3)) : null, snap12.jetLon !== null ? Number(snap12.jetLon.toFixed(3)) : null],
        targetLatLon: [dest.lat, dest.lon],
        T_first_new_tile_ms: destReport.T_first_new_tile_ms,
        T_solid_blanket_ms: destReport.T_solid_blanket_ms,
        T_crisp_buildings_ms: destReport.T_crisp_buildings_ms,
        t12_visible: snap12.visibleInTarget,
        t12_visibleTotal: snap12.visibleTotal,
        t12_detailed: snap12.detailedInTarget,
        t35_visible: snap35.visibleInTarget,
        t35_visibleTotal: snap35.visibleTotal,
        t35_detailed: snap35.detailedInTarget,
        t35_minErr: snap35.minGeomErrInTarget,
        t35_pendingUploads: snap35.pendingTextureUploads,
        avgFps: cityFps.avgFps,
        maxFrameMs: cityFps.maxFrameMs,
        rootJsonTotalSoFar: auditAB.rootJsonRequests.length,
        http429TotalSoFar: auditAB.google429s.length,
      });
    }

    const finalSessionABState = await pageAB.evaluate(() => {
      const qa = window.__qaBench;
      const snap = qa.readTileSnapshot();
      return {
        cooldownTriggeredCount: qa.cooldownTriggeredCount,
        degradedTriggeredCount: qa.degradedTriggeredCount,
        finalSnapshot: snap,
      };
    });

    report.scenarioB = {
      teleports: teleportResults,
      finalState: finalSessionABState,
    };
    report.sessionABAudit = auditAB;

    console.log('\n[QA] === Session A+B Full Network & Resilience Audit ===');
    console.log({
      rootJsonCount: auditAB.rootJsonRequests.length,
      rootJsonUrls: auditAB.rootJsonRequests,
      googleTileRequests: auditAB.googleTileRequests,
      googleStatusCounts: auditAB.googleStatusCounts,
      google429Count: auditAB.google429s.length,
      google503Count: auditAB.google503s.length,
      google4xx5xxCount: auditAB.google4xx5xx.length,
      resilienceStats: finalSessionABState.finalSnapshot?.resilience,
      cooldownTriggeredCount: finalSessionABState.cooldownTriggeredCount,
      degradedTriggeredCount: finalSessionABState.degradedTriggeredCount,
      cdnAssetRequests: auditAB.cdnAssetRequests,
      cdnAssetErrors: auditAB.cdnAssetErrors.length,
      localErrors: auditAB.localErrors.length,
      corsErrors: auditAB.corsErrors.length,
      consoleErrors: auditAB.consoleErrors.length,
      consoleWarningCounts: auditAB.consoleWarningCounts,
      pageErrors: auditAB.pageErrors.length,
      abortedRequests: auditAB.abortedRequests,
    });

    await ctxAB.close();

    // =========================================================================
    // SESSION 2 (FRESH TAB / CONTEXT): Scenario C — Orbital Descent from `/`
    // =========================================================================
    console.log('\n[QA] === Session 2: Scenario C (Orbital Descent from / Space Observatory -> Earth City) ===');
    const ctxC = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const pageC = await ctxC.newPage();
    const auditC = attachSessionAuditors(pageC, 'Session_C_Observatory_Descent');
    await pageC.addInitScript(buildInitTelemetryScript());

    await pageC.goto(`${ORIGIN}/`, { waitUntil: 'domcontentloaded' });

    // Wait for Preloader "Begin in silence" button
    const beginSilentBtn = pageC.locator('button', { hasText: 'Begin in silence' });
    await beginSilentBtn.waitFor({ state: 'visible', timeout: 25000 });
    await beginSilentBtn.click();

    // Wait for Preloader iris reveal to complete
    await pageC.waitForFunction(() => !document.querySelector('.sol-preloader'), { timeout: 10000 }).catch(() => {});

    // Stay in Space Observatory view for 4.0 seconds and verify 0 root.json burned!
    await sleep(4000);
    const spaceSnap = await pageC.evaluate(() => window.__qaBench.readTileSnapshot());
    const rootJsonInSpace = auditC.rootJsonRequests.length;
    const c1Path = path.join(OUT_DIR, 'C1_space_observatory.png');
    await pageC.screenshot({ path: c1Path });
    console.log('[QA] C1 Space Observatory (after 4s):', {
      earthAltKm: spaceSnap?.earthAltKm,
      rootJsonInSpace,
      googleTileRequests: auditC.googleTileRequests,
      resilienceRootFetches: spaceSnap?.resilience?.rootFetches,
    });

    // Set daylight over Manhattan (18:30 UTC = 13:30 EST) and select Earth in high orbit
    await pageC.evaluate(() => {
      const sc = window.__solarisScene;
      const curMs = sc.clock.getUtcMs();
      const dayStart = Math.floor(curMs / 86_400_000) * 86_400_000;
      sc.clock.setUtcMs(dayStart + Math.round(18.5 * 3_600_000));
      sc.selectBody('Earth', 1200);
    });
    await sleep(1600);
    const highOrbitSnap = await pageC.evaluate(() => window.__qaBench.readTileSnapshot());
    const rootJsonAtHighOrbit = auditC.rootJsonRequests.length;
    console.log('[QA] Earth High Orbit:', {
      earthAltKm: highOrbitSnap?.earthAltKm,
      rootJsonAtHighOrbit,
    });

    // Begin descent telemetry tracking (detects any tiles.group / surfaceMesh visibility pops)
    await pageC.evaluate(() => window.__qaBench.beginDescentTrack());

    // Step 1 of descent: Orbital Approach (~1200 km over Manhattan — crosses < 3500 km threshold)
    await pageC.evaluate(() => {
      const sc = window.__solarisScene;
      const earth = sc.planetBundles.get('Earth');
      const dir = sc.explorer.surfaceDirection(
        {
          name: 'Earth',
          bodyGroup: earth.bodyGroup,
          surfaceMesh: earth.surfaceMesh,
          visualRadius: earth.visualRadius,
          radiusKm: earth.definition.physical.meanRadiusKm,
        },
        40.7484,
        -73.9857,
      );
      const kmPerUnit = earth.definition.physical.meanRadiusKm / earth.visualRadius;
      sc.cameraRig.focusSurfacePoint(earth.bodyGroup, earth.visualRadius, dir, 1200 / kmPerUnit, 1400);
    });
    await sleep(1800);
    const c2Snap = await pageC.evaluate(() => window.__qaBench.readTileSnapshot());
    const c2Path = path.join(OUT_DIR, 'C2_orbital_approach.png');
    await pageC.screenshot({ path: c2Path });
    console.log('[QA] C2 Orbital Approach (~1200 km):', {
      earthAltKm: c2Snap?.earthAltKm,
      visibleTotal: c2Snap?.visibleTotal,
      minGeomErr: c2Snap?.minGeomErr,
      earthSinkBlend: c2Snap?.earthSinkBlend,
      rootJsonCount: auditC.rootJsonRequests.length,
    });

    // Step 2 of descent: Low Descent (~55 km over Manhattan — crosses notorious 60 km flash boundary!)
    await pageC.evaluate(() => {
      const sc = window.__solarisScene;
      const earth = sc.planetBundles.get('Earth');
      const dir = sc.explorer.surfaceDirection(
        {
          name: 'Earth',
          bodyGroup: earth.bodyGroup,
          surfaceMesh: earth.surfaceMesh,
          visualRadius: earth.visualRadius,
          radiusKm: earth.definition.physical.meanRadiusKm,
        },
        40.7484,
        -73.9857,
      );
      const kmPerUnit = earth.definition.physical.meanRadiusKm / earth.visualRadius;
      sc.cameraRig.focusSurfacePoint(earth.bodyGroup, earth.visualRadius, dir, 55 / kmPerUnit, 1600);
    });
    await sleep(2200);
    const c3Snap = await pageC.evaluate(() => window.__qaBench.readTileSnapshot());
    const c3Path = path.join(OUT_DIR, 'C3_low_descent.png');
    await pageC.screenshot({ path: c3Path });
    console.log('[QA] C3 Low Descent (~55 km):', {
      earthAltKm: c3Snap?.earthAltKm,
      visibleTotal: c3Snap?.visibleTotal,
      localCoverage: c3Snap?.localCoverage,
      minGeomErr: c3Snap?.minGeomErr,
      earthSinkBlend: c3Snap?.earthSinkBlend,
      rootJsonCount: auditC.rootJsonRequests.length,
    });

    // Step 3 of descent: City Surface via real `flyToLandmark('earth-manhattan')` (~1.8 km)
    await pageC.evaluate(() => {
      window.__solarisScene.flyToLandmark('earth-manhattan');
    });
    await sleep(4500);
    const descentTrack = await pageC.evaluate(() => window.__qaBench.stopDescentTrack());
    const c4Snap = await pageC.evaluate(() => window.__qaBench.readTileSnapshot());
    const c4Path = path.join(OUT_DIR, 'C4_city_surface.png');
    await pageC.screenshot({ path: c4Path });
    console.log('[QA] C4 City Surface (~1.8 km Manhattan):', {
      explorerAltKm: c4Snap?.explorerAltKm,
      earthAltKm: c4Snap?.earthAltKm,
      visibleTotal: c4Snap?.visibleTotal,
      localCoverage: c4Snap?.localCoverage,
      detailed: c4Snap?.detailed,
      minGeomErr: c4Snap?.minGeomErr,
      pendingTextureUploads: c4Snap?.pendingTextureUploads,
      rootJsonTotal: auditC.rootJsonRequests.length,
      tilesGroupToggles: descentTrack?.tilesGroupToggles,
      surfaceVisibleToggles: descentTrack?.surfaceVisibleToggles,
      tilesVisibilityDrops: descentTrack?.tilesVisibilityDrops,
      consoleWarningCounts: auditC.consoleWarningCounts,
    });

    report.scenarioC = {
      rootJsonInSpace,
      rootJsonAtHighOrbit,
      rootJsonTotal: auditC.rootJsonRequests.length,
      spaceSnap,
      highOrbitSnap,
      C1_screenshot: c1Path,
      C2_screenshot: c2Path,
      C2_snap: c2Snap,
      C3_screenshot: c3Path,
      C3_snap: c3Snap,
      C4_screenshot: c4Path,
      C4_snap: c4Snap,
      descentIntegrity: {
        tilesGroupToggles: descentTrack?.tilesGroupToggles ?? null,
        surfaceVisibleToggles: descentTrack?.surfaceVisibleToggles ?? null,
        tilesVisibilityDrops: descentTrack?.tilesVisibilityDrops ?? null,
        firstTileAltKm: descentTrack?.firstTileAltKm ?? null,
        sampleCount: descentTrack?.samples?.length ?? 0,
      },
    };
    report.sessionCAudit = auditC;

    await ctxC.close();

    // =========================================================================
    // COMPUTE STRICT PASS / FAIL VERDICTS PER KPI
    // =========================================================================
    const kpi = {};
    kpi.distBudgetUnder20MB = {
      pass: distStats.bytes < 20_000_000 && distStats.hasDraco && distStats.hasBasis,
      value: `${distStats.mb} MB (${distStats.mib} MiB), ${distStats.files} files, draco=${distStats.hasDraco}, basis=${distStats.hasBasis}`,
      target: '< 20 MB with same-origin /draco/ & /basis/',
    };
    kpi.defaultFlyLandsTier1 = {
      pass: Boolean(report.probeDefaultFly?.isTier1City),
      value: `${report.probeDefaultFly?.savedSpawnId} (${report.probeDefaultFly?.matchedTier1Name || report.probeDefaultFly?.takeOffLine})`,
      target: 'Tier-1 photogrammetry city',
    };
    kpi.A_first3dTile = {
      pass: report.scenarioA.T_first_3d_tile_ms !== null && report.scenarioA.T_first_3d_tile_ms < 1800,
      value: report.scenarioA.T_first_3d_tile_ms !== null ? `${report.scenarioA.T_first_3d_tile_ms} ms` : 'NEVER',
      target: '< 1800 ms',
    };
    kpi.A_engageReady = {
      pass: report.scenarioA.T_engage_ready_ms !== null && report.scenarioA.T_engage_ready_ms < 5000,
      value: `${report.scenarioA.T_engage_ready_ms} ms (wall ${report.scenarioA.T_engage_ready_wall_ms} ms)`,
      target: '< 5000 ms',
    };
    kpi.A_sustainedFps = {
      pass: report.scenarioA.fpsSustained4s.avgFps >= 55 && report.scenarioA.fpsSustained4s.freezesOver300 === 0,
      value: `sustained4s=${report.scenarioA.fpsSustained4s.avgFps} FPS (avg ${report.scenarioA.fpsSustained4s.avgFrameMs}ms, max ${report.scenarioA.fpsSustained4s.maxFrameMs}ms, >100ms=${report.scenarioA.fpsSustained4s.freezesOver100}, >300ms=${report.scenarioA.fpsSustained4s.freezesOver300}); initial=${report.scenarioA.fpsInitial.avgFps} FPS (max ${report.scenarioA.fpsInitial.maxFrameMs}ms)`,
      target: '>= 55 FPS sustained, 0 freezes > 300ms',
    };

    for (const tp of teleportResults) {
      kpi[`${tp.key}_solidBlanket`] = {
        pass: tp.T_solid_blanket_ms !== null && tp.T_solid_blanket_ms < 1200,
        value: tp.T_solid_blanket_ms !== null ? `${tp.T_solid_blanket_ms} ms` : 'NOT REACHED',
        target: '< 1200 ms',
      };
      kpi[`${tp.key}_crispBuildings`] = {
        pass: tp.T_crisp_buildings_ms !== null && tp.T_crisp_buildings_ms < 3500,
        value: tp.T_crisp_buildings_ms !== null ? `${tp.T_crisp_buildings_ms} ms` : 'NOT REACHED',
        target: '< 3500 ms',
      };
    }

    kpi.AB_rootJsonStrictlyOne = {
      pass: auditAB.rootJsonRequests.length === 1,
      value: `${auditAB.rootJsonRequests.length}`,
      target: '=== 1 across Scenario A + B',
    };
    kpi.AB_zeroFreezesOrDegraded = {
      pass:
        finalSessionABState.cooldownTriggeredCount === 0 &&
        finalSessionABState.degradedTriggeredCount === 0 &&
        !finalSessionABState.finalSnapshot?.authFailed,
      value: `http429=${auditAB.google429s.length}, retry429=${finalSessionABState.finalSnapshot?.resilience?.retryCount429 ?? 0}, cooldownTriggers=${finalSessionABState.cooldownTriggeredCount}, degradedTriggers=${finalSessionABState.degradedTriggeredCount}`,
      target: '0 global freezes & 0 degraded resets',
    };
    kpi.AB_zeroErrors = {
      pass:
        auditAB.corsErrors.length === 0 &&
        auditAB.localErrors.length === 0 &&
        auditAB.cdnAssetErrors.length === 0 &&
        auditAB.consoleErrors.length === 0 &&
        auditAB.pageErrors.length === 0,
      value: `cors=${auditAB.corsErrors.length}, local4xx5xx=${auditAB.localErrors.length}, cdn4xx5xx=${auditAB.cdnAssetErrors.length}, consoleErr=${auditAB.consoleErrors.length}, pageErr=${auditAB.pageErrors.length}`,
      target: '0 CORS, 0 404/500, 0 console/page errors',
    };
    kpi.C_zeroRootJsonInSpace = {
      pass: rootJsonInSpace === 0 && (spaceSnap?.earthAltKm ?? 0) >= 3500,
      value: `rootJsonInSpace=${rootJsonInSpace}, altKm=${spaceSnap?.earthAltKm}`,
      target: '0 root.json while altKm >= 3500',
    };
    kpi.C_rootJsonAtMostOneOnDescent = {
      pass: auditC.rootJsonRequests.length === 1,
      value: `${auditC.rootJsonRequests.length} (firstTileAltKm=${report.scenarioC.descentIntegrity.firstTileAltKm})`,
      target: 'strictly 1 once descending below 3500 km',
    };
    kpi.C_zeroGlobePopFlash = {
      pass:
        report.scenarioC.descentIntegrity.tilesGroupToggles === 0 &&
        report.scenarioC.descentIntegrity.surfaceVisibleToggles === 0 &&
        report.scenarioC.descentIntegrity.tilesVisibilityDrops === 0,
      value: `tilesGroupToggles=${report.scenarioC.descentIntegrity.tilesGroupToggles}, surfaceVisibleToggles=${report.scenarioC.descentIntegrity.surfaceVisibleToggles}, tilesVisibilityDrops=${report.scenarioC.descentIntegrity.tilesVisibilityDrops}`,
      target: '0 pops/toggles across descent',
    };
    kpi.C_zeroErrors = {
      pass:
        auditC.corsErrors.length === 0 &&
        auditC.localErrors.length === 0 &&
        auditC.cdnAssetErrors.length === 0 &&
        auditC.consoleErrors.length === 0 &&
        auditC.pageErrors.length === 0,
      value: `cors=${auditC.corsErrors.length}, local4xx5xx=${auditC.localErrors.length}, cdn4xx5xx=${auditC.cdnAssetErrors.length}, consoleErr=${auditC.consoleErrors.length}, pageErr=${auditC.pageErrors.length}`,
      target: '0 CORS, 0 404/500, 0 console/page errors',
    };

    report.verdicts = kpi;
    const allPass = Object.values(kpi).every((v) => v.pass);
    report.overallNumericPass = allPass;

    const jsonPath = path.join(OUT_DIR, 'benchmark_report.json');
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\n[QA] Saved telemetry report: ${jsonPath}`);
    console.log('\n[QA] === KPI SUMMARY ===');
    for (const [k, v] of Object.entries(kpi)) {
      console.log(`  [${v.pass ? 'PASS' : 'FAIL'}] ${k}: ${v.value}  (target: ${v.target})`);
    }
    console.log(`\n[QA] OVERALL NUMERIC VERDICT: ${allPass ? 'PASS' : 'FAIL'} (visual inspection still required)`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
}

runBenchmark().catch((err) => {
  console.error('[QA] Benchmark runner crashed:', err);
  process.exitCode = 1;
});
