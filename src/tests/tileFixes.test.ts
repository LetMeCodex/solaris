import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraRig } from '../navigation/CameraRig';
import { ExplorerBody, PlanetaryExplorer } from '../explorer/PlanetaryExplorer';
import { BODY_IMAGERY } from '../explorer/ImageryRegistry';
import { PlanetElevation } from '../explorer/PlanetElevation';
import { SurfaceTileLayer, TileImageLoader } from '../explorer/SurfaceTileLayer';
import { ProceduralCity } from '../explorer/ProceduralCity';
import { PhotorealEarth } from '../rendering/PhotorealEarth';
import {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_PROACTIVE_REFRESH_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  GOOGLE_3D_TILES_ROOT_URL,
  PhotorealResilience,
  computeBackoffDelayMs,
} from '../rendering/PhotorealResilience';

function makeDomElement(): HTMLDivElement {
  return {
    clientWidth: 1920,
    clientHeight: 1080,
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLDivElement;
}

describe('PlanetaryExplorer and CameraRig 1x 60 Hz co-rotation', () => {
  it('accumulates sub-microradian 60 Hz Earth spin without dropping delta.w near 1', () => {
    const rig = new CameraRig(makeDomElement());
    const bodyGroup = new THREE.Group();
    const surfaceMesh = new THREE.Mesh();
    bodyGroup.add(surfaceMesh);
    const body: ExplorerBody = {
      name: 'Earth',
      bodyGroup,
      surfaceMesh,
      visualRadius: 2.4,
      radiusKm: 6371,
    };
    const cam = new THREE.PerspectiveCamera(45, 16 / 9, 0.0001, 100);
    const rigPriv = rig as unknown as {
      spherical: THREE.Spherical;
      targetSpherical: THREE.Spherical;
      transition: { targetTheta: number; onComplete?: () => void } | null;
    };
    // Stand near Manhattan (~1.8 km altitude => ~1.00028 radii)
    cam.position.set(2.4007, 0, 0);
    rig.focusCinematic(surfaceMesh, 2.4, 'Earth', 0);
    rig.update();
    rigPriv.spherical.set(2.4007, Math.PI / 2, 0.5);
    rigPriv.targetSpherical.copy(rigPriv.spherical);

    const dummyLoader: TileImageLoader = {
      load: () => ({} as HTMLImageElement),
    };
    const explorer = new PlanetaryExplorer(rig, (name) => (name === 'Earth' ? body : null), dummyLoader);
    explorer.hideGround = true;

    // 1x sidereal Earth rotation at 60 Hz: dTheta = 7.2921e-5 / 60 rad/frame (~1.215e-6 rad, 1 - |w| ~ 1.8e-13)
    const dTheta = 7.2921e-5 / 60;
    const frames = 120; // 2 seconds
    explorer.update('Earth', cam, 1080);
    const startTheta = rigPriv.spherical.theta;

    for (let i = 0; i < frames; i++) {
      surfaceMesh.rotation.y += dTheta;
      bodyGroup.updateMatrixWorld(true);
      explorer.update('Earth', cam, 1080);
    }

    const expectedDelta = frames * dTheta;
    expect(rigPriv.spherical.theta - startTheta).toBeCloseTo(expectedDelta, 6);
  });

  it('rotates an active focusSurfacePoint transition target alongside the planet', () => {
    const rig = new CameraRig(makeDomElement());
    const rigPriv = rig as unknown as {
      spherical: THREE.Spherical;
      targetSpherical: THREE.Spherical;
      transition: { targetTheta: number; onComplete?: () => void } | null;
    };
    const surfaceMesh = new THREE.Mesh();
    surfaceMesh.updateMatrixWorld(true);

    // Position the camera at theta = 0, equator (phi = pi/2), radius 2.41
    rig.focusCinematic(surfaceMesh, 2.4, 'Earth', 0);
    rigPriv.spherical.set(2.41, Math.PI / 2, 0);
    rigPriv.targetSpherical.copy(rigPriv.spherical);

    // Fly towards equator at +Z (worldDir = (0, 0, 1) -> theta = 0)
    rig.focusSurfacePoint(surfaceMesh, 2.4, new THREE.Vector3(0, 0, 1), 0.002, 2200);
    expect(rigPriv.transition).not.toBeNull();

    const stepRot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.05);
    rig.applyFrameRotation(stepRot);
    expect(rigPriv.transition!.targetTheta).toBeCloseTo(0.05, 5);

    rigPriv.transition!.onComplete?.();
    expect(rigPriv.spherical.theta).toBeCloseTo(0.05, 5);
    expect(rigPriv.targetSpherical.theta).toBeCloseTo(0.05, 5);
  });
});

describe('PhotorealEarth detailedTilesVisible metric', () => {
  it('counts city leaf tiles around geometricError 32.1 as detailed while excluding coarse tiles', () => {
    const mockEarth = Object.create(PhotorealEarth.prototype) as PhotorealEarth;
    Object.defineProperty(mockEarth, 'showing', { value: true, configurable: true });
    Object.assign(mockEarth as unknown as Record<string, unknown>, {
      tiles: {
        visibleTiles: new Set([
          { geometricError: 4109 },
          { geometricError: 1027 },
          { geometricError: 32.1 },
          { geometricError: 16.05 },
        ]),
      },
    });
    expect(mockEarth.detailedTilesVisible).toBe(2);
  });
});

describe('SurfaceTileLayer validation and hybrid fallback routing', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects corrupt/truncated HTMLImageElements via createImageBitmap before GPU upload and falls back per tile', async () => {
    class FakeHTMLImageElement {
      public complete = true;
      public naturalWidth = 512;
      public naturalHeight = 512;
      public width = 512;
      public height = 512;
      public onload: (() => void) | null = null;
      public onerror: (() => void) | null = null;
      constructor(public src: string) {}
    }

    const requested: string[] = [];
    const pending: Array<{ url: string; finish: () => void }> = [];
    const loader: TileImageLoader = {
      load(url, onLoad) {
        requested.push(url);
        const img = new FakeHTMLImageElement(url) as unknown as HTMLImageElement;
        pending.push({ url, finish: () => onLoad(img) });
        return img;
      },
    };

    const closed = vi.fn();
    vi.stubGlobal('HTMLImageElement', FakeHTMLImageElement);
    vi.stubGlobal('createImageBitmap', (img: { src: string }) => {
      if (img.src.includes('primary') && img.src.includes('/5/')) {
        return Promise.reject(new Error('InvalidStateError: truncated PNG'));
      }
      return Promise.resolve({ close: closed });
    });

    const grid = { tileSize: 256, level0TileDeg: 180, minLevel: 0, maxLevel: 7 };
    const layer = new SurfaceTileLayer(
      {
        ...grid,
        kind: 'wmts',
        template: 'https://primary.invalid/{z}/{y}/{x}.png',
        minLevel: 5,
        maxLevel: 12,
        fallback: {
          ...grid,
          kind: 'wmts',
          template: 'https://fallback.example/{z}/{y}/{x}.jpg',
          maxLevel: 7,
        },
      },
      loader
    );

    const cam = { position: [1.04, 0, 0] as [number, number, number], pixelsPerRadian: 1400 };
    layer.update(cam);

    // Coarse z < 5 ancestors queue first and route straight to fallback.
    expect(requested.some((u) => u.startsWith('https://fallback.example/') && /\/[0-4]\//.test(u))).toBe(true);

    // Drain initial fallback + primary loads and flush createImageBitmap microtasks.
    for (let round = 0; round < 8; round++) {
      for (const item of pending.splice(0)) item.finish();
      await Promise.resolve();
      await Promise.resolve();
    }

    // Primary z=5 requests fired, rejected via createImageBitmap, and fell back to fallback.example/5/...
    expect(requested.some((u) => u.startsWith('https://primary.invalid/5/'))).toBe(true);
    expect(requested.some((u) => u.startsWith('https://fallback.example/5/'))).toBe(true);
    expect(closed).toHaveBeenCalled();
    layer.update(cam);
    expect(layer.getStatus().cached).toBeGreaterThan(0);
    expect(layer.getStatus().failures).toBe(0);
    layer.dispose();
  });

  it('steps Mars MDEM200M elevation down past skipped CORS-500 zoom levels (z=3, z=4 -> z=2)', async () => {
    const marsDem = BODY_IMAGERY.Mars.provider!;
    expect(marsDem.minLevel).toBe(5);
    expect(marsDem.fallback?.maxLevel).toBe(7);

    const elevation = new PlanetElevation(
      'Mars-test',
      [
        {
          url: (z, y, x) => `mock://${z}/${y}/${x}`,
          format: 'lerc1',
          tileSize: 512,
          maxZ: 7,
          south: -90,
          north: 90,
          skipZ: [3, 4],
        },
      ],
      8.3
    );
    const fetchedUrls: string[] = [];
    const priv = elevation as unknown as {
      fetchTileOnce: (layer: unknown, url: string) => Promise<{ heights: Float32Array; w: number; h: number }>;
    };
    vi.spyOn(priv, 'fetchTileOnce').mockImplementation(async (_layer, url) => {
      fetchedUrls.push(url);
      return { heights: new Float32Array([1, 1, 1, 1]), w: 2, h: 2 };
    });

    await elevation.ensure(10, 10, 12, 12, 4);
    expect(fetchedUrls.some((u) => u.startsWith('mock://3/') || u.startsWith('mock://4/'))).toBe(false);
    expect(fetchedUrls.some((u) => u.startsWith('mock://2/'))).toBe(true);
    expect(elevation.heightKm(11, 11, 4)).toBeCloseTo(9.3, 4);
  });
});

describe('ProceduralCity 3D iconic skylines and landmarks', () => {
  it('recognizes Manhattan, San Francisco, Paris, and major metros and builds terrain-snapped 3D landmark meshes immediately', () => {
    expect(ProceduralCity.regionAt(40.7484, -73.9857)?.name).toBe('New York');
    expect(ProceduralCity.regionAt(37.8199, -122.4783)?.name).toBe('San Francisco');
    expect(ProceduralCity.regionAt(48.8584, 2.2945)?.name).toBe('Paris');

    const prevCurrent = PhotorealEarth.current;
    PhotorealEarth.current = null;
    try {
      const surface = new THREE.Mesh();
      surface.updateMatrixWorld(true);
      const camPos = new THREE.Vector3(0, 0, 2.5);
      const city = new ProceduralCity();
      city.dataGroundKm = () => 0.04;

      for (const [lat, lon, expectedMeshName] of [
        [37.8199, -122.4783, 'hero_city_san_francisco'],
        [40.7484, -73.9857, 'hero_city_new_york'],
        [48.8584, 2.2945, 'hero_city_paris'],
      ] as const) {
        city.update(surface, camPos, lat, lon, 1.5, 2654);
        expect(city.group.visible).toBe(true);
        const hero = city.group.getObjectByName(expectedMeshName) as THREE.Mesh | undefined;
        expect(hero).toBeDefined();
        expect(hero!.visible).toBe(true);
        const pos = hero!.geometry.attributes.position as THREE.BufferAttribute;
        const nor = hero!.geometry.attributes.normal as THREE.BufferAttribute;
        expect(pos.count).toBeGreaterThan(500);
        expect([...pos.array].every(Number.isFinite)).toBe(true);
        expect([...nor.array].every(Number.isFinite)).toBe(true);
        // Anchor sits at exact 1.0 + 0.04 / 6371 (no +637m floating offset)
        expect(Math.abs(hero!.position.length() - (1 + 0.04 / 6371)) * 6371_000).toBeLessThan(1.0);
      }

      // When Google Photorealistic 3D Tiles are actively showing, photorealFallbackOnly metros hide automatically
      PhotorealEarth.current = { showing: true } as unknown as PhotorealEarth;
      city.update(surface, camPos, 40.7484, -73.9857, 1.5, 2654);
      expect(city.group.visible).toBe(false);
      city.dispose();
    } finally {
      PhotorealEarth.current = prevCurrent;
    }
  });
});

function makeRootTilesetResponse(sessionToken: string): Response {
  return new Response(
    JSON.stringify({
      asset: { version: '1.0' },
      geometricError: 100000,
      root: {
        boundingVolume: { sphere: [0, 0, 0, 6378137] },
        geometricError: 100000,
        children: [
          {
            boundingVolume: { sphere: [6378137, 0, 0, 5000] },
            geometricError: 500,
            content: { uri: `/v1/3dtiles/datasets/CgA/files/sub.json?session=${sessionToken}` },
          },
        ],
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('PhotorealResilience — 429/503 backoff, coalesced session refresh & AbortSignal', () => {
  it('retries HTTP 429 and 503 per-tile with exponential backoff + jitter without refreshing root.json', async () => {
    const delays: number[] = [];
    let tileAttempts = 0;
    let rootRequests = 0;

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/root.json')) {
        rootRequests++;
        return makeRootTilesetResponse('sess-initial');
      }
      tileAttempts++;
      if (tileAttempts === 1) return new Response('rate limited', { status: 429 });
      if (tileAttempts === 2) return new Response('rate limited', { status: 429 });
      if (tileAttempts === 3) return new Response('temporarily unavailable', { status: 503 });
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
    };

    const resilience = new PhotorealResilience({
      apiToken: 'key-test',
      fetchImpl,
      random: () => 0.5, // +125 ms deterministic jitter
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    // Bootstrap root.json -> captures session token while returning native Response
    const rootRes = await resilience.fetchData(GOOGLE_3D_TILES_ROOT_URL);
    expect(rootRes).toBeInstanceOf(Response);
    expect(rootRes.ok).toBe(true);
    expect(resilience.sessionToken).toBe('sess-initial');
    expect(rootRequests).toBe(1);

    // Tile encounters 429 -> 429 -> 503 -> 200 (3 retries max)
    const tileRes = await resilience.fetchData(
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/a.glb?session=sess-initial',
    );
    expect(tileRes).toBeInstanceOf(Response);
    expect(tileRes.status).toBe(200);
    expect(new Uint8Array(await tileRes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(delays).toEqual([
      computeBackoffDelayMs(0, 300, 250, () => 0.5), // 425 ms
      computeBackoffDelayMs(1, 300, 250, () => 0.5), // 725 ms
      computeBackoffDelayMs(2, 300, 250, () => 0.5), // 1325 ms
    ]);
    // NEVER refreshed root.json on transient 429/503!
    expect(rootRequests).toBe(1);
    expect(resilience.stats.sessionRefreshes).toBe(0);
    expect(resilience.stats.retryCount429).toBe(2);
    expect(resilience.stats.retryCount503).toBe(1);

    // Exhausting all 3 retries returns the native 429 Response cleanly without touching root.json
    const always429Resilience = new PhotorealResilience({
      apiToken: 'key-test',
      fetchImpl: async (input) => {
        if (String(input).includes('/root.json')) {
          rootRequests++;
          return makeRootTilesetResponse('sess-initial');
        }
        return new Response('still throttled', { status: 429 });
      },
      random: () => 0,
      sleep: async () => {},
    });
    const exhausted = await always429Resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/b.glb');
    expect(exhausted).toBeInstanceOf(Response);
    expect(exhausted.status).toBe(429);
    expect(always429Resilience.stats.retryCount429).toBe(3);
    expect(always429Resilience.stats.sessionRefreshes).toBe(0);
    expect(rootRequests).toBe(1);

    resilience.dispose();
    always429Resilience.dispose();
  });

  it('coalesces concurrent expired-session 400/401/403 responses and proactive 2.5h refresh into one root.json call', async () => {
    let clockMs = 1_000_000;
    let rootFetches = 0;
    let activeToken = 'tok-v1';
    let releaseRefresh!: () => void;
    let refreshGate: Promise<void> | null = null;
    const authFailures: number[] = [];

    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/root.json')) {
        rootFetches++;
        if (refreshGate) await refreshGate;
        return makeRootTilesetResponse(activeToken);
      }
      const sess = url.searchParams.get('session');
      if (sess !== activeToken) {
        if (url.pathname.endsWith('tile-400.glb')) {
          return new Response(JSON.stringify({ error: { message: 'Invalid or expired session token' } }), { status: 400 });
        }
        if (url.pathname.endsWith('tile-403.glb')) {
          return new Response('session expired', { status: 403 });
        }
        return new Response('unauthorized session', { status: 401 });
      }
      return new Response(`ok:${sess}`, { status: 200 });
    };

    const resilience = new PhotorealResilience({
      apiToken: 'key-test',
      fetchImpl,
      now: () => clockMs,
      sleep: async () => {},
      onAuthFailure: (status) => authFailures.push(status),
    });

    await resilience.fetchData(GOOGLE_3D_TILES_ROOT_URL);
    expect(rootFetches).toBe(1);
    expect(resilience.sessionToken).toBe('tok-v1');

    // Expire server-side session token and hold root.json so 6 concurrent tiles all collide
    activeToken = 'tok-v2';
    refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const concurrentUrls = [
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile-1.glb?session=tok-v1',
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile-2.glb?session=tok-v1',
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile-3.glb?session=tok-v1',
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile-4.glb?session=tok-v1',
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile-400.glb?session=tok-v1',
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/tile-403.glb?session=tok-v1',
    ];
    const pending = concurrentUrls.map((u) => resilience.fetchData(u));
    // Flush microtasks so all 6 tiles hit 400/401/403 and coalesce onto the single refresh promise
    await Promise.resolve();
    await Promise.resolve();
    releaseRefresh();
    refreshGate = null;

    const results = await Promise.all(pending);
    for (const res of results) {
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok:tok-v2');
    }
    // 1 initial root + EXACTLY 1 coalesced refresh for all 6 concurrent expired-session failures!
    expect(rootFetches).toBe(2);
    expect(resilience.stats.sessionRefreshes).toBe(1);
    expect(authFailures).toEqual([]);

    // Proactive refresh at 2.5 hours also coalesces across concurrent tile requests
    clockMs += DEFAULT_PROACTIVE_REFRESH_MS + 1000;
    activeToken = 'tok-v3';
    refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const proactiveCalls = [
      resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/p1.glb?session=tok-v2'),
      resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/p2.glb?session=tok-v2'),
      resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/p3.glb?session=tok-v2'),
    ];
    await Promise.resolve();
    releaseRefresh();
    refreshGate = null;

    const proactiveResults = await Promise.all(proactiveCalls);
    for (const res of proactiveResults) {
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok:tok-v3');
    }
    expect(rootFetches).toBe(3);
    expect(resilience.stats.sessionRefreshes).toBe(2);
    expect(authFailures).toEqual([]);

    resilience.dispose();
  });

  it('cancels 429 backoff immediately on AbortSignal without issuing further retries', async () => {
    let calls = 0;
    const resilience = new PhotorealResilience({
      apiToken: 'key-test',
      fetchImpl: async () => {
        calls++;
        return new Response('throttled', { status: 429 });
      },
      backoffBaseMs: 5000,
      backoffJitterMs: 0,
    });

    // 1. Abort mid-backoff cancels timer immediately
    const ctrl = new AbortController();
    const startMs = performance.now();
    const promise = resilience.fetchData(
      'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/abort-mid.glb',
      { signal: ctrl.signal },
    );
    setTimeout(() => ctrl.abort(), 15);

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(performance.now() - startMs).toBeLessThan(1000);
    expect(calls).toBe(1);

    // 2. Pre-aborted signal rejects immediately with 0 fetch calls
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/abort-pre.glb', {
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1);

    resilience.dispose();
  });

  it('caps concurrent body-draining arrayBuffer() reads via semaphore, adjusts setMaxConcurrent(4->8) dynamically, and never leaks slots on abort/error/429 retry', async () => {
    expect(DEFAULT_MAX_CONCURRENT).toBe(12);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(10_000);

    let activeBodyReads = 0;
    let peakBodyReads = 0;
    const bodyGates: Array<{ url: string; resolve: () => void; reject: (err: unknown) => void }> = [];
    const retrySleepGates: Array<() => void> = [];
    let attempt429 = 0;

    const flush = async (ticks = 6): Promise<void> => {
      for (let i = 0; i < ticks; i++) await Promise.resolve();
    };

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const signal = init?.signal;

      if (url.includes('network-fail.glb')) {
        throw new Error('ECONNRESET');
      }
      if (url.includes('retry-429.glb')) {
        attempt429++;
        if (attempt429 === 1) {
          return new Response('rate limited', { status: 429 });
        }
      }

      // Return a Response-like object whose arrayBuffer() stays open until manually released,
      // proving the semaphore wraps BOTH headers AND full body drain.
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'model/gltf-binary', 'content-encoding': 'gzip' }),
        body: { cancel: () => Promise.resolve() },
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((resolve, reject) => {
            if (signal?.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            activeBodyReads++;
            peakBodyReads = Math.max(peakBodyReads, activeBodyReads);
            let settled = false;
            const done = (fn: () => void): void => {
              if (settled) return;
              settled = true;
              activeBodyReads--;
              fn();
            };
            const onAbort = (): void => done(() => reject(new DOMException('Aborted', 'AbortError')));
            signal?.addEventListener('abort', onAbort, { once: true });
            bodyGates.push({
              url,
              resolve: () => {
                signal?.removeEventListener('abort', onAbort);
                done(() => resolve(new Uint8Array([9, 8, 7]).buffer));
              },
              reject: (err) => {
                signal?.removeEventListener('abort', onAbort);
                done(() => reject(err));
              },
            });
          }),
      } as unknown as Response;
    };

    const resilience = new PhotorealResilience({
      apiToken: 'key-test',
      maxConcurrent: 4,
      requestTimeoutMs: 10_000,
      fetchImpl,
      sleep: (_ms, signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          retrySleepGates.push(resolve);
        }),
    });

    // Launch 10 concurrent tile downloads while capped at 4
    const abortQueuedCtrl = new AbortController();
    const abortActiveCtrl = new AbortController();
    const promises: Array<Promise<Response>> = [];
    for (let i = 0; i < 6; i++) {
      const opts = i === 0 ? { signal: abortActiveCtrl.signal } : i === 5 ? { signal: abortQueuedCtrl.signal } : undefined;
      promises.push(resilience.fetchData(`https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/t-${i}.glb`, opts));
    }
    const failPromise = resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/network-fail.glb');
    const retryPromise = resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/retry-429.glb');
    const extraA = resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/extra-a.glb');
    const extraB = resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/extra-b.glb');

    await flush();
    // Strictly capped at 4 active arrayBuffer() reads!
    expect(activeBodyReads).toBe(4);
    expect(peakBodyReads).toBe(4);
    expect(resilience.activeTransferCount).toBe(4);

    // Abort 1 queued waiter and 1 active in-flight read -> slot releases immediately for next waiter
    abortQueuedCtrl.abort();
    await expect(promises[5]).rejects.toMatchObject({ name: 'AbortError' });
    abortActiveCtrl.abort();
    await expect(promises[0]).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(activeBodyReads).toBe(4);
    expect(peakBodyReads).toBe(4);

    // Dynamically expand from 4 -> 8: network-fail throws & releases slot, retry-429 sleeps OUTSIDE semaphore,
    // and extra-a + extra-b immediately enter arrayBuffer()!
    resilience.setMaxConcurrent(8);
    expect(resilience.getMaxConcurrent()).toBe(8);
    await expect(failPromise).rejects.toThrow('ECONNRESET');
    await flush(10);

    // retry-429 is sleeping in backoff and MUST NOT hold a semaphore slot!
    expect(retrySleepGates.length).toBe(1);
    // Remaining active transfers: t-1, t-2, t-3, t-4, extra-a, extra-b = 6 (<= 8)
    expect(activeBodyReads).toBe(6);
    expect(resilience.activeTransferCount).toBe(6);
    expect(peakBodyReads).toBeLessThanOrEqual(8);

    // Wake 429 retry while 6 other transfers are active -> 7th slot runs cleanly!
    retrySleepGates.shift()!();
    await flush(10);
    expect(activeBodyReads).toBe(7);
    expect(resilience.activeTransferCount).toBe(7);

    // Release all remaining body gates -> every response is a clean native Response with decoded bytes & 0 leaked slots
    while (bodyGates.length > 0) {
      bodyGates.shift()!.resolve();
      await flush(4);
    }

    const settled = await Promise.all([promises[1], promises[2], promises[3], promises[4], retryPromise, extraA, extraB]);
    for (const res of settled) {
      expect(res).toBeInstanceOf(Response);
      expect(res.status).toBe(200);
      expect(res.headers.has('content-encoding')).toBe(false);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([9, 8, 7]));
    }
    expect(activeBodyReads).toBe(0);
    expect(resilience.activeTransferCount).toBe(0);

    // Dynamically shrink 8 -> 4 and verify subsequent burst is capped at 4 again
    resilience.setMaxConcurrent(4);
    const burst = Array.from({ length: 6 }, (_, i) =>
      resilience.fetchData(`https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/shrink-${i}.glb`),
    );
    await flush();
    expect(activeBodyReads).toBe(4);
    expect(resilience.activeTransferCount).toBe(4);
    while (bodyGates.length > 0) {
      bodyGates.shift()!.resolve();
      await flush(4);
    }
    await Promise.all(burst);
    expect(resilience.activeTransferCount).toBe(0);

    resilience.dispose();
  });

  it('aborts stalled headers or stalled arrayBuffer() reads on per-request timeout and releases the semaphore slot cleanly', async () => {
    let callIdx = 0;
    const abortedSignals: boolean[] = [];

    const fetchImpl: typeof fetch = async (_input, init) => {
      callIdx++;
      const signal = init?.signal;
      if (callIdx === 1) {
        // Stalled headers: never resolves unless aborted
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            abortedSignals.push(true);
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      if (callIdx === 2) {
        // Headers arrive immediately, but arrayBuffer() body stalls forever
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          body: { cancel: () => Promise.resolve() },
          arrayBuffer: () =>
            new Promise<ArrayBuffer>((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                abortedSignals.push(true);
                reject(new DOMException('Aborted', 'AbortError'));
              });
            }),
        } as unknown as Response;
      }
      // 3rd request succeeds cleanly once the single semaphore slot is released
      return new Response(new Uint8Array([42, 43]), { status: 200 });
    };

    const resilience = new PhotorealResilience({
      apiToken: 'key-test',
      maxConcurrent: 1,
      requestTimeoutMs: 35,
      fetchImpl,
    });

    const p1 = resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/hang-headers.glb');
    const p2 = resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/hang-body.glb');
    const p3 = resilience.fetchData('https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/healthy.glb');

    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    const res3 = await p3;
    expect(res3).toBeInstanceOf(Response);
    expect(res3.status).toBe(200);
    expect(new Uint8Array(await res3.arrayBuffer())).toEqual(new Uint8Array([42, 43]));

    expect(abortedSignals).toEqual([true, true]);
    expect(resilience.stats.timeouts).toBe(2);
    expect(resilience.activeTransferCount).toBe(0);

    resilience.dispose();
  });
});

describe('PhotorealEarth streaming architecture, decoupled uploads, ECEF foveation & Wave 2 hooks', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('enforces unblocked parseQueue, disciplined 12-slot downloadQueue, loadAncestors, TileCompressionPlugin, steady 13 errorTarget from Frame 0, and zero 429 freeze', () => {
    const prevCurrent = PhotorealEarth.current;
    let fakeNow = 10_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const earth = new PhotorealEarth('test-api-key', null);
    try {
      // 1. GoogleCloudAuthPlugin autoRefreshToken MUST be disabled; resilience plugin intercepts fetchData first
      const authPlugin = earth.tiles.getPluginByName('GOOGLE_CLOUD_AUTH_PLUGIN') as unknown as {
        auth: { autoRefreshToken: boolean };
      } | null;
      const resiliencePlugin = earth.tiles.getPluginByName('SOLARIS_PHOTOREAL_RESILIENCE') as unknown as {
        priority: number;
      } | null;
      expect(authPlugin).not.toBeNull();
      expect(authPlugin!.auth.autoRefreshToken).toBe(false);
      expect(resiliencePlugin).not.toBeNull();
      expect(resiliencePlugin!.priority).toBeLessThan(0);

      // 2. SOLARIS_UPLOAD_BUDGET MUST NOT be registered on parseQueue/processTileModel
      expect(earth.tiles.getPluginByName('SOLARIS_UPLOAD_BUDGET')).toBeNull();
      // 3. TileCompressionPlugin MUST be registered with index compression ON and mipmaps ENABLED (zero building aliasing)
      const compressionPlugin = earth.tiles.getPluginByName('TILES_COMPRESSION_PLUGIN') as unknown as {
        _options?: { disableMipmaps?: boolean; compressIndex?: boolean };
      } | null;
      expect(compressionPlugin).not.toBeNull();
      expect(compressionPlugin!._options?.disableMipmaps).toBe(false);
      expect(compressionPlugin!._options?.compressIndex).toBe(true);

      // 4. Deadlock-free optimized load strategy (never blocks fine cities behind off-frustum siblings) & LRUCache headroom
      expect(earth.tiles.loadAncestors).toBe(false);
      expect(earth.tiles.loadSiblings).toBe(false);
      expect(earth.tiles.maxTilesProcessed).toBe(120);
      expect(earth.tiles.lruCache.minSize).toBeGreaterThanOrEqual(1400);
      expect(earth.tiles.lruCache.maxSize).toBeGreaterThanOrEqual(2400);
      expect(earth.tiles.lruCache.maxBytesSize).toBeGreaterThanOrEqual(320 * 1024 * 1024);

      // 5. Queue concurrency invariants (perf.tier === 'high' in Node):
      //    disciplined 12-slot body-draining downloadQueue & semaphore, unblocked parseQueue = 12,
      //    and steady errorTarget = 13 directly from Frame 0 (zero 48-error traversal stall!)
      expect(earth.tiles.downloadQueue.maxJobs).toBe(12);
      expect(earth.resilience.getMaxConcurrent()).toBe(12);
      expect(earth.tiles.parseQueue.maxJobs).toBe(12);
      expect(earth.tiles.errorTarget).toBeGreaterThanOrEqual(12);
      expect(earth.tiles.errorTarget).toBeLessThanOrEqual(14);

      // Option 1 Split CDN: same-origin /draco/ decoder path preserved
      const dracoPath = (earth as unknown as { dracoLoader: { decoderPath: string } }).dracoLoader.decoderPath;
      expect(dracoPath.endsWith('draco/')).toBe(true);
      expect(dracoPath.startsWith('http')).toBe(false);

      // Simulate heavy parseQueue depth + preloading + 20 transient 429 load-errors -> ZERO freeze & ZERO self-choking!
      const mockSurface = new THREE.Mesh();
      mockSurface.scale.set(2.4, 2.4 * (1 - 1 / 298.257), 2.4);
      mockSurface.updateMatrixWorld(true);
      earth.attach(mockSurface, 1 - 1 / 298.257);

      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.0001, 100);
      camera.position.set(2.4004, 0, 0);
      camera.lookAt(2.4004, 1, 0);
      camera.updateMatrixWorld(true);

      const uploadedTexs: THREE.Texture[] = [];
      const mockRenderer = {
        capabilities: { getMaxAnisotropy: () => 16 },
        getSize: (v: THREE.Vector2) => v.set(1920, 1080),
        getContext: () => ({ isContextLost: () => false }),
        initTexture: (t: THREE.Texture) => uploadedTexs.push(t),
        properties: { get: () => ({}) },
      } as unknown as THREE.WebGLRenderer;

      // Prevent tiles.update() from triggering real network root.json in this unit test
      vi.spyOn(earth.tiles, 'update').mockImplementation(() => {});
      (earth.tiles as unknown as { stats: { parsing: number } }).stats.parsing = 30;
      earth.setPreloading(true);
      earth.update(camera, mockRenderer, true, 1.0, 0);

      expect(earth.tiles.downloadQueue.maxJobs).toBe(12);
      expect(earth.tiles.parseQueue.maxJobs).toBe(12);

      // Dynamic aircraft-preload throttling: SolarSystemScene calling resilience.setMaxConcurrent(6)
      // enforces 6 across BOTH semaphore & downloadQueue without update() clobbering it back to 12!
      earth.resilience.setMaxConcurrent(6);
      earth.update(camera, mockRenderer, true, 1.0, 0);
      expect(earth.resilience.getMaxConcurrent()).toBe(6);
      expect(earth.tiles.downloadQueue.maxJobs).toBe(6);
      // Restoring setMaxConcurrent(12) once aircraft finishes opens BOTH back to 12 cleanly
      earth.resilience.setMaxConcurrent(12);
      earth.update(camera, mockRenderer, true, 1.0, 0);
      expect(earth.resilience.getMaxConcurrent()).toBe(12);
      expect(earth.tiles.downloadQueue.maxJobs).toBe(12);

      // Steady damped errorTarget from Frame 0: stays at ~13 (zero 48-error traversal stall and zero 1.65x cliff crossing 20 visible tiles!)
      const errBefore20 = earth.tiles.errorTarget;
      expect(errBefore20).toBeGreaterThanOrEqual(12.8);
      expect(errBefore20).toBeLessThanOrEqual(13.5);
      for (let i = 0; i < 25; i++) {
        (earth.tiles.visibleTiles as Set<unknown>).add({ geometricError: 64 });
      }
      fakeNow += 50;
      earth.update(camera, mockRenderer, true, 1.0, 0);
      expect(Math.abs(earth.tiles.errorTarget - errBefore20)).toBeLessThan(0.5);

      // Teleport keeps steady baseError (13) so canTraverse() drills straight into crisp buildings without stalling!
      (earth.tiles.visibleTiles as Set<unknown>).clear();
      earth.triggerTeleportPriorityBurst(1200);
      expect(earth.tiles.errorTarget).toBe(13);
      fakeNow += 50;
      earth.update(camera, mockRenderer, true, 1.0, 0);
      expect(earth.tiles.errorTarget).toBeGreaterThanOrEqual(12.8);
      expect(earth.tiles.errorTarget).toBeLessThanOrEqual(13.5);

      // Firing 20 transient 429 load-errors NEVER freezes globally or marks isDegraded = true!
      for (let i = 0; i < 20; i++) {
        earth.tiles.dispatchEvent({
          type: 'load-error',
          tile: {},
          error: new Error('Failed to load model with error code 429'),
          url: 'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/x.glb',
        } as unknown as Parameters<typeof earth.tiles.dispatchEvent>[0]);
      }
      expect(earth.isDegraded).toBe(false);
      fakeNow += 50;
      earth.update(camera, mockRenderer, true, 1.0, 0);
      expect(earth.tiles.downloadQueue.maxJobs).toBe(12);
    } finally {
      nowSpy.mockRestore();
      earth.dispose();
      PhotorealEarth.current = prevCurrent;
    }
  });

  it('decouples GPU texture uploads from parseQueue, prioritizes center-screen ECEF landmarks, and exposes Wave 2 hooks', async () => {
    const prevCurrent = PhotorealEarth.current;
    const earth = new PhotorealEarth('test-api-key', null);
    try {
      // 1. Wave 2 hook: getLightMaterialHook assigns exact shared cache key & onBeforeCompile
      const hook = earth.getLightMaterialHook();
      const testMat = new THREE.MeshBasicMaterial();
      hook(testMat);
      expect(testMat.transparent).toBe(false);
      expect(testMat.depthWrite).toBe(true);
      expect(testMat.customProgramCacheKey()).toBe('solaris-photoreal-earth-v4');

      // 2. Wave 2 hook: prewarmSession starts a single root.json once and deduplicates repeat calls
      let rootCalls = 0;
      const updateSpy = vi.spyOn(earth.tiles, 'update').mockImplementation(() => {
        rootCalls++;
        (earth.tiles as unknown as { rootLoadingState: number }).rootLoadingState = 2; // LOADING
      });
      earth.prewarmSession();
      earth.prewarmSession();
      earth.prewarmSession();
      expect(rootCalls).toBe(1);
      updateSpy.mockRestore();

      // 3. Setup Earth + camera in world space -> verify exact ECEF foveatedScore & upload ordering
      const surface = new THREE.Mesh();
      surface.scale.set(2.4, 2.4 * (1 - 1 / 298.257), 2.4);
      surface.updateMatrixWorld(true);
      earth.attach(surface, 1 - 1 / 298.257);

      // Place camera above equator +X looking straight toward +Y (north, which is ECEF +Z)
      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.0001, 100);
      camera.position.set(2.4 * (1 + 1 / 6378.137), 0, 0); // ~1 km above ECEF (6378137, 0, 0)
      camera.up.set(1, 0, 0);
      camera.lookAt(2.4 * (1 + 1 / 6378.137), 1, 0);
      camera.updateMatrixWorld(true);

      const uploaded: THREE.Texture[] = [];
      const mockRenderer = {
        capabilities: { getMaxAnisotropy: () => 16 },
        getSize: (v: THREE.Vector2) => v.set(1920, 1080),
        getContext: () => ({ isContextLost: () => false }),
        initTexture: (t: THREE.Texture) => uploaded.push(t),
        properties: { get: () => ({}) },
      } as unknown as THREE.WebGLRenderer;

      vi.spyOn(earth.tiles, 'update').mockImplementation(() => {});
      earth.update(camera, mockRenderer, true, 1.0, 0);

      // Camera ECEF is ~(6379137, 0, 0) looking along ECEF +Z = (0, 0, 1)
      const makeTileWithSphere = (cx: number, cy: number, cz: number, r: number, tex: THREE.Texture, visible: boolean) => {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ map: tex }));
        const scene = new THREE.Group();
        scene.add(mesh);
        const tile = {
          geometricError: 16,
          traversal: { used: true, inFrustum: true, visible, distanceFromCamera: 1500, error: 30 },
          engineData: {
            scene,
            boundingVolume: {
              getSphere: (target: THREE.Sphere) => target.set(new THREE.Vector3(cx, cy, cz), r),
            },
          },
        };
        return { tile, scene };
      };

      const texAhead = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      const texSide = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      const texBehind = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      const texDisposed = new THREE.DataTexture(new Uint8Array(4), 1, 1);

      const ahead = makeTileWithSphere(6379137, 0, 1500, 80, texAhead, true);
      const side = makeTileWithSphere(6379137, 1500, 0, 80, texSide, true);
      const behind = makeTileWithSphere(6379137, 0, -1500, 80, texBehind, true);
      const enclosing = makeTileWithSphere(6379137, 0, -200, 1000, new THREE.DataTexture(new Uint8Array(4), 1, 1), true);
      const disposed = makeTileWithSphere(6379137, 0, 500, 50, texDisposed, true);

      // ECEF foveatedScore ordering: enclosing <= ahead < side < behind
      const scoreEnclosing = earth.computeFoveatedScore(enclosing.tile);
      const scoreAhead = earth.computeFoveatedScore(ahead.tile);
      const scoreSide = earth.computeFoveatedScore(side.tile);
      const scoreBehind = earth.computeFoveatedScore(behind.tile);
      expect(scoreEnclosing).toBeLessThan(scoreAhead);
      expect(scoreAhead).toBeLessThan(scoreSide);
      expect(scoreSide).toBeLessThan(scoreBehind);

      // Emit load-model events (enqueues textures asynchronously without blocking parseQueue)
      for (const item of [behind, side, ahead, disposed]) {
        earth.tiles.dispatchEvent({
          type: 'load-model',
          scene: item.scene,
          tile: item.tile,
          url: 'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/t.glb',
        } as unknown as Parameters<typeof earth.tiles.dispatchEvent>[0]);
      }
      expect(earth.pendingTextureUploads).toBe(4);

      // Dispose one tile before pump runs -> its texture must be cancelled and NEVER uploaded
      earth.tiles.dispatchEvent({
        type: 'dispose-model',
        scene: disposed.scene,
        tile: disposed.tile,
      } as unknown as Parameters<typeof earth.tiles.dispatchEvent>[0]);

      const count = earth.pumpTextureUploads(mockRenderer);
      expect(count).toBe(3);
      // Dead-ahead landmark uploaded FIRST, then peripheral side, then behind; disposed skipped!
      expect(uploaded).toEqual([texAhead, texSide, texBehind]);
      expect(earth.pendingTextureUploads).toBe(0);

      // Verify per-frame upload budget stops cleanly while guaranteeing >= 1 texture per frame
      const slowA = makeTileWithSphere(6379137, 0, 900, 50, new THREE.DataTexture(new Uint8Array(4), 1, 1), true);
      const slowB = makeTileWithSphere(6379137, 0, 1200, 50, new THREE.DataTexture(new Uint8Array(4), 1, 1), true);
      for (const item of [slowB, slowA]) {
        earth.tiles.dispatchEvent({
          type: 'load-model',
          scene: item.scene,
          tile: item.tile,
          url: 'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/slow.glb',
        } as unknown as Parameters<typeof earth.tiles.dispatchEvent>[0]);
      }
      let fakeNow = 1000;
      const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
      const slowUploads: THREE.Texture[] = [];
      const slowRenderer = {
        ...mockRenderer,
        initTexture: (t: THREE.Texture) => {
          slowUploads.push(t);
          fakeNow += 6; // exceeds 4 ms live budget after 1st texture
        },
      } as unknown as THREE.WebGLRenderer;
      earth.setPreloading(false);
      expect(earth.pumpTextureUploads(slowRenderer)).toBe(1);
      expect(earth.pendingTextureUploads).toBe(1);
      // Preloading budget (14-16 ms) uploads remaining textures smoothly across wider window
      earth.setPreloading(true);
      expect(earth.pumpTextureUploads(slowRenderer)).toBe(1);
      expect(earth.pendingTextureUploads).toBe(0);
      expect(slowUploads).toHaveLength(2);
      nowSpy.mockRestore();

      // 4. Wave 2 hook: triggerTeleportPriorityBurst detaches helper cameras & enforces lightweight 320x200 / 200x140 resolutions
      for (let i = 0; i < 16; i++) {
        (earth.tiles.visibleTiles as Set<unknown>).add({ geometricError: 32 });
      }
      const jetPos = new THREE.Vector3(2.4004, 0, 0);
      const jetVel = new THREE.Vector3(0, 0.001, 0);
      const earthCentre = new THREE.Vector3(0, 0, 0);
      earth.setLookahead(jetPos, jetVel, earthCentre, 4, 0);
      earth.setSurround(jetPos, earthCentre);
      expect(earth.tiles.cameras.length).toBe(3); // main + lookahead + surround
      const camMap = (earth.tiles as unknown as { cameraMap: Map<THREE.Camera, THREE.Vector2> }).cameraMap;
      const resolutions = [...camMap.values()].map((v) => `${v.x}x${v.y}`);
      expect(resolutions).toContain('320x200');
      expect(resolutions).toContain('200x140');

      // Trigger teleport priority burst -> immediately detaches lookahead & surround so 100% focus stays on main camera!
      earth.triggerTeleportPriorityBurst(1200);
      expect(earth.tiles.cameras.length).toBe(1);
      // Helper cameras remain suppressed during the burst window
      earth.setLookahead(jetPos, jetVel, earthCentre, 4, 0);
      earth.setSurround(jetPos, earthCentre);
      expect(earth.tiles.cameras.length).toBe(1);
    } finally {
      earth.dispose();
      PhotorealEarth.current = prevCurrent;
    }
  });

  it('never deadlocks fine in-frustum city tiles behind unloaded off-frustum siblings or far peripheral .json sub-tilesets, and never uploads null/empty textures', () => {
    const prevCurrent = PhotorealEarth.current;
    // Provide window.location.href so TilesRendererBase.preprocessTileset resolves basePath cleanly in Node
    vi.stubGlobal('window', { location: { href: 'https://solaris.local/' }, devicePixelRatio: 1 });
    const earth = new PhotorealEarth('test-api-key', null);
    try {
      const surface = new THREE.Mesh();
      surface.scale.set(2.4, 2.4 * (1 - 1 / 298.257), 2.4);
      surface.updateMatrixWorld(true);
      earth.attach(surface, 1 - 1 / 298.257);

      // Camera ~1 km above ECEF (+6378137, 0, 0), looking straight along +Y world = +Z ECEF
      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.0001, 100);
      camera.position.set(2.4 * (1 + 1 / 6378.137), 0, 0);
      camera.up.set(1, 0, 0);
      camera.lookAt(2.4 * (1 + 1 / 6378.137), 1, 0);
      camera.updateMatrixWorld(true);

      const initTexSpy = vi.fn();
      const mockRenderer = {
        capabilities: { getMaxAnisotropy: () => 16 },
        getSize: (v: THREE.Vector2) => v.set(1920, 1080),
        getContext: () => ({ isContextLost: () => false }),
        initTexture: initTexSpy,
        properties: { get: () => ({}) },
      } as unknown as THREE.WebGLRenderer;

      // Build a real 3-level 3D Tiles hierarchy:
      //  - Root (err = 525958 m, REPLACE)
      //    - In-frustum NYC branch (err = 4096 m, UNLOADED ancestor)
      //      - In-frustum NYC skyscraper leaf (err = 8 m, LOADED with scene)
      //    - Off-frustum Pacific sibling (err = 4096 m, UNLOADED — would deadlock under loadAncestors=true!)
      //    - Off-frustum Europe sibling (err = 4096 m, UNLOADED)
      const tilesetJson = {
        asset: { version: '1.0' },
        geometricError: 525958,
        root: {
          refine: 'REPLACE',
          geometricError: 525958,
          boundingVolume: { sphere: [0, 0, 0, 6_500_000] },
          content: { uri: 'root-continent.glb' },
          children: [
            {
              refine: 'REPLACE',
              geometricError: 4096,
              boundingVolume: { sphere: [6_379_137, 0, 1500, 1200] },
              content: { uri: 'nyc-regional.glb' },
              children: [
                {
                  refine: 'REPLACE',
                  geometricError: 8,
                  boundingVolume: { sphere: [6_379_137, 0, 1500, 150] },
                  content: { uri: 'nyc-skyscraper.glb' },
                  children: [],
                },
              ],
            },
            {
              refine: 'REPLACE',
              geometricError: 4096,
              // Opposite side of Earth: strictly off-frustum!
              boundingVolume: { sphere: [-6_379_137, 0, -1500, 1200] },
              content: { uri: 'pacific-off-frustum.glb' },
              children: [],
            },
            {
              refine: 'REPLACE',
              geometricError: 4096,
              // Behind camera: strictly off-frustum!
              boundingVolume: { sphere: [6_379_137, 0, -50_000, 1200] },
              content: { uri: 'behind-off-frustum.glb' },
              children: [],
            },
          ],
        },
      };

      const tilesInternal = earth.tiles as unknown as {
        rootLoadingState: number;
        rootTileset: typeof tilesetJson;
        preprocessTileset: (json: unknown, url: string) => void;
        requestTileContents: (tile: unknown) => void;
      };
      tilesInternal.preprocessTileset(tilesetJson, 'https://tile.googleapis.com/v1/3dtiles/root.json');
      tilesInternal.rootLoadingState = 4; // LOADED
      tilesInternal.rootTileset = tilesetJson;
      // Eagerly preprocess child levels just as traversal does (3rd param defaults to true)
      earth.tiles.traverse(() => false, null);

      // Mark ONLY the deep NYC skyscraper leaf as LOADED (4), leaving root, regional ancestor,
      // and BOTH off-frustum siblings UNLOADED (0) — the exact scenario that deadlocked before!
      const nycBranch = tilesetJson.root.children[0] as unknown as {
        internal: { loadingState: number };
        children: Array<{ internal: { loadingState: number }; engineData: { scene: THREE.Object3D | null } }>;
      };
      const nycLeaf = nycBranch.children[0];
      const leafScene = new THREE.Group();
      leafScene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
      nycLeaf.internal.loadingState = 4; // LOADED
      nycLeaf.engineData.scene = leafScene;

      const requestedUris: string[] = [];
      vi.spyOn(tilesInternal, 'requestTileContents').mockImplementation((t: unknown) => {
        const uri = (t as { content?: { uri?: string } }).content?.uri;
        if (uri) requestedUris.push(uri);
      });

      // Run a real PhotorealEarth.update() + TilesRenderer.update() traversal!
      earth.update(camera, mockRenderer, true, 1.0, 0);

      // 1. NYC skyscraper leaf MUST immediately reach visibleTiles without waiting for off-frustum siblings!
      expect((earth.tiles.visibleTiles as Set<unknown>).has(nycLeaf)).toBe(true);
      expect(earth.showing).toBe(true);
      expect(earth.detailedTilesVisible).toBe(1);
      expect(leafScene.visible).toBe(true);

      // 2. Off-frustum siblings MUST NOT be requested for download!
      expect(requestedUris).not.toContain('pacific-off-frustum.glb');
      expect(requestedUris).not.toContain('behind-off-frustum.glb');

      // 3. Steep center-foveated depth-first download priority:
      //    - co-located center .json (1000 m, ang=0) gently tie-breaks ahead of co-located center .glb (1000 m)
      //    - foreground 700 m center .glb decisively beats 8 km off-axis peripheral .json AND 3 km horizon .json
      //    - ground directly beneath the aircraft outranks side/peripheral tiles at similar distance
      const dlPriority = earth.tiles.downloadQueue.priorityCallback as unknown as (a: unknown, b: unknown) => number;
      const makePriorityNode = (cx: number, cy: number, cz: number, isJson: boolean) => ({
        traversal: { used: true, inFrustum: true, distanceFromCamera: Math.hypot(cx - 6_379_137, cy, cz), error: 25 },
        internal: { hasUnrenderableContent: isJson, depthFromRenderedParent: 3 },
        engineData: {
          boundingVolume: {
            getSphere: (target: THREE.Sphere) => target.set(new THREE.Vector3(cx, cy, cz), 50),
          },
        },
      });
      const nearCenterJson = makePriorityNode(6_379_137, 0, 1000, true);
      const nearCenterGlb = makePriorityNode(6_379_137, 0, 1000, false);
      const foregroundCenterGlb = makePriorityNode(6_379_137, 0, 700, false);
      const midHorizonCenterJson = makePriorityNode(6_379_137, 0, 3000, true);
      const peripheral8kmJson = makePriorityNode(6_379_137, 4000, 6928, true); // 8 km at 30 deg off-axis (>0.45 rad)
      const farPeripheralJson = makePriorityNode(6_379_137, 25_000, 1000, true);
      const beneathAircraftGlb = makePriorityNode(6_378_137, 0, 0, false); // 1000 m straight down along -camUpEcef
      const side1kmGlb = makePriorityNode(6_379_137, 1000, 0, false); // 1000 m to the side (90 deg)
      expect(dlPriority(nearCenterJson, nearCenterGlb)).toBe(1);
      expect(dlPriority(foregroundCenterGlb, peripheral8kmJson)).toBe(1);
      expect(dlPriority(foregroundCenterGlb, midHorizonCenterJson)).toBe(1);
      expect(dlPriority(nearCenterGlb, farPeripheralJson)).toBe(1);
      expect(dlPriority(beneathAircraftGlb, side1kmGlb)).toBe(1);

      // 4. Null/empty/incomplete/closed textures MUST NEVER reach renderer.initTexture (zero WebGL warnings)
      const nullImgTex = new THREE.Texture();
      nullImgTex.needsUpdate = true; // version=1, image=null -> would spam Three.js warning if passed to initTexture!
      const emptyObjTex = new THREE.Texture({} as unknown as TexImageSource);
      emptyObjTex.needsUpdate = true;
      const incompleteImgTex = new THREE.Texture({ complete: false, naturalWidth: 0, naturalHeight: 0 } as unknown as TexImageSource);
      incompleteImgTex.needsUpdate = true;
      const closedBitmapTex = new THREE.Texture({ width: 0, height: 0 } as unknown as TexImageSource);
      closedBitmapTex.needsUpdate = true;
      const emptyDataTex = new THREE.DataTexture(new Uint8Array(0), 0, 0);

      const badScene = new THREE.Group();
      for (const badTex of [nullImgTex, emptyObjTex, incompleteImgTex, closedBitmapTex, emptyDataTex]) {
        badScene.add(new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial({ map: badTex })));
      }
      earth.tiles.dispatchEvent({
        type: 'load-model',
        scene: badScene,
        tile: nycLeaf,
        url: 'https://tile.googleapis.com/v1/3dtiles/datasets/CgA/files/bad.glb',
      } as unknown as Parameters<typeof earth.tiles.dispatchEvent>[0]);

      expect(earth.pendingTextureUploads).toBe(0);
      expect(earth.pumpTextureUploads(mockRenderer)).toBe(0);
      expect(initTexSpy).not.toHaveBeenCalled();
    } finally {
      earth.dispose();
      PhotorealEarth.current = prevCurrent;
    }
  });

  it('aborts in-flight tile downloads on triggerTeleportPriorityBurst(), enforces the 2s cancel cooldown against orbital-descent self-aborts, and honors forceCancel', async () => {
    const prevCurrent = PhotorealEarth.current;
    vi.stubGlobal('window', { location: { href: 'https://solaris.local/' }, devicePixelRatio: 1 });
    let fakeNow = 50_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const earth = new PhotorealEarth('test-api-key', null);
    try {
      const observedSignals = new Map<string, AbortSignal | null | undefined>();
      let releaseTokyo!: () => void;
      const tokyoPromise = new Promise<void>((resolve) => {
        releaseTokyo = resolve;
      });

      const mockFetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        observedSignals.set(url, init?.signal);
        if (url.includes('old-nyc') || url.includes('paris-abort')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          });
        }
        // New destination continent sub-tileset JSON resolves cleanly (unless aborted first!)
        await new Promise<void>((resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'));
          init?.signal?.addEventListener('abort', onAbort, { once: true });
          void tokyoPromise.then(() => {
            init?.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return new Response(
          JSON.stringify({
            asset: { version: '1.0' },
            geometricError: 100,
            root: {
              refine: 'REPLACE',
              geometricError: 100,
              boundingVolume: { sphere: [-3_960_000, 3_350_000, 3_700_000, 500] },
              children: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };
      (earth.resilience as unknown as { fetchImpl: typeof fetch }).fetchImpl = mockFetchImpl;

      // Preprocess a minimal tileset with old-continent tiles + Tokyo + Paris
      const tilesetJson = {
        asset: { version: '1.0' },
        geometricError: 100000,
        root: {
          refine: 'REPLACE',
          geometricError: 100000,
          boundingVolume: { sphere: [0, 0, 0, 6_500_000] },
          children: [
            {
              refine: 'REPLACE',
              geometricError: 64,
              boundingVolume: { sphere: [1_334_000, -4_654_000, 4_138_000, 200] },
              content: { uri: 'old-nyc-active.json' },
              children: [],
            },
            {
              refine: 'REPLACE',
              geometricError: 64,
              boundingVolume: { sphere: [1_334_500, -4_654_000, 4_138_000, 200] },
              content: { uri: 'old-nyc-queued.json' },
              children: [],
            },
            {
              refine: 'REPLACE',
              geometricError: 64,
              boundingVolume: { sphere: [-3_960_000, 3_350_000, 3_700_000, 200] },
              content: { uri: 'new-tokyo-sub.json' },
              children: [],
            },
            {
              refine: 'REPLACE',
              geometricError: 64,
              boundingVolume: { sphere: [4_200_000, 170_000, 4_780_000, 200] },
              content: { uri: 'paris-abort-test.json' },
              children: [],
            },
          ],
        },
      };

      const tilesInternal = earth.tiles as unknown as {
        rootLoadingState: number;
        rootTileset: typeof tilesetJson;
        loadingTiles: Set<unknown>;
        preprocessTileset: (json: unknown, url: string) => void;
        requestTileContents: (tile: unknown) => Promise<void>;
      };
      tilesInternal.preprocessTileset(tilesetJson, 'https://tile.googleapis.com/v1/3dtiles/root.json');
      tilesInternal.rootLoadingState = 4;
      tilesInternal.rootTileset = tilesetJson;
      earth.tiles.traverse(() => false, null);

      const nycActive = tilesetJson.root.children[0] as unknown as { internal: { loadingState: number } };
      const nycQueued = tilesetJson.root.children[1] as unknown as { internal: { loadingState: number } };
      const tokyoTile = tilesetJson.root.children[2] as unknown as { internal: { loadingState: number }; children: unknown[] };
      const parisTile = tilesetJson.root.children[3] as unknown as { internal: { loadingState: number } };

      // Cap downloadQueue to 1 temporarily so nycActive enters LOADING while nycQueued stays QUEUED
      earth.tiles.downloadQueue.maxJobs = 1;
      void tilesInternal.requestTileContents(nycActive);
      void tilesInternal.requestTileContents(nycQueued);
      (earth.tiles.downloadQueue as unknown as { tryRunJobs: () => void }).tryRunJobs();

      // Wait for nycActive to enter fetchImpl inside PhotorealResilience
      for (let i = 0; i < 6; i++) await Promise.resolve();
      const nycEntry = [...observedSignals.entries()].find(([u]) => u.includes('old-nyc-active.json'));
      expect(nycEntry).toBeDefined();
      expect(nycEntry![1]?.aborted).toBe(false);
      expect(nycActive.internal.loadingState).toBe(2); // LOADING
      expect(nycQueued.internal.loadingState).toBe(1); // QUEUED
      expect(tilesInternal.loadingTiles.size).toBe(2);
      expect(earth.resilience.activeTransferCount).toBe(1);

      // 1st teleport burst (NYC -> Tokyo): cancels immediately!
      earth.triggerTeleportPriorityBurst(1200);

      // In-flight NYC fetch signal MUST abort immediately, loadingTiles cleared, and states reset to UNLOADED (0)
      expect(nycEntry![1]?.aborted).toBe(true);
      expect(nycActive.internal.loadingState).toBe(0); // UNLOADED
      expect(nycQueued.internal.loadingState).toBe(0); // UNLOADED
      expect(tilesInternal.loadingTiles.size).toBe(0);
      expect((earth.tiles.downloadQueue as unknown as { items: unknown[] }).items.length).toBe(0);

      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(earth.resilience.activeTransferCount).toBe(0);

      // Start Tokyo download cleanly
      earth.tiles.downloadQueue.maxJobs = 12;
      const tokyoLoad = tilesInternal.requestTileContents(tokyoTile);
      (earth.tiles.downloadQueue as unknown as { tryRunJobs: () => void }).tryRunJobs();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      const tokyoEntry = [...observedSignals.entries()].find(([u]) => u.includes('new-tokyo-sub.json'));
      expect(tokyoEntry).toBeDefined();
      expect(tokyoEntry![1]?.aborted).toBe(false);
      expect(tokyoTile.internal.loadingState).toBe(2); // LOADING

      // Repeated triggerTeleportPriorityBurst() within 2,000 ms (simulating orbital descent frames)
      // MUST NOT self-abort Tokyo's active download!
      fakeNow += 400;
      earth.triggerTeleportPriorityBurst(1200);
      fakeNow += 400;
      earth.triggerTeleportPriorityBurst(1200);
      expect(tokyoEntry![1]?.aborted).toBe(false);
      expect(tokyoTile.internal.loadingState).toBe(2); // Still LOADING!

      releaseTokyo();
      // Drive parseQueue synchronously so requestTileContents completes deterministically
      for (let i = 0; i < 8; i++) {
        await Promise.resolve();
        (earth.tiles.parseQueue as unknown as { tryRunJobs: () => void }).tryRunJobs();
      }
      await tokyoLoad;

      expect(tokyoTile.internal.loadingState).toBe(4); // LOADED
      expect(tokyoTile.children.length).toBe(1);
      expect(earth.resilience.activeTransferCount).toBe(0);

      // Explicit forceCancel: true bypasses the 2,000 ms cooldown immediately!
      void tilesInternal.requestTileContents(parisTile);
      (earth.tiles.downloadQueue as unknown as { tryRunJobs: () => void }).tryRunJobs();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      const parisEntry = [...observedSignals.entries()].find(([u]) => u.includes('paris-abort-test.json'));
      expect(parisEntry).toBeDefined();
      expect(parisEntry![1]?.aborted).toBe(false);
      expect(parisTile.internal.loadingState).toBe(2); // LOADING

      fakeNow += 200; // Still only 1000 ms since first cancel (< 2000 ms cooldown)
      earth.triggerTeleportPriorityBurst(1200, { forceCancel: true });
      expect(parisEntry![1]?.aborted).toBe(true);
      expect(parisTile.internal.loadingState).toBe(0); // UNLOADED
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(earth.resilience.activeTransferCount).toBe(0);

      // And after >= 2,000 ms elapses, normal triggerTeleportPriorityBurst() cancels again without forceCancel
      void tilesInternal.requestTileContents(nycActive);
      (earth.tiles.downloadQueue as unknown as { tryRunJobs: () => void }).tryRunJobs();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(nycActive.internal.loadingState).toBe(2); // LOADING
      fakeNow += 2100;
      earth.triggerTeleportPriorityBurst(1200);
      expect(nycActive.internal.loadingState).toBe(0); // UNLOADED
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(earth.resilience.activeTransferCount).toBe(0);
      // Intentional teleport cancellations MUST NEVER be miscounted as request timeouts!
      expect(earth.resilience.stats.timeouts).toBe(0);
    } finally {
      nowSpy.mockRestore();
      earth.dispose();
      PhotorealEarth.current = prevCurrent;
    }
  });

  it('caches per-frame _solarisScore and static ECEF bounds so queue sorts never recompute getSphere() within the same frame', () => {
    const prevCurrent = PhotorealEarth.current;
    const earth = new PhotorealEarth('test-api-key', null);
    try {
      const surface = new THREE.Mesh();
      surface.scale.set(2.4, 2.4 * (1 - 1 / 298.257), 2.4);
      surface.updateMatrixWorld(true);
      earth.attach(surface, 1 - 1 / 298.257);

      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.0001, 100);
      camera.position.set(2.4 * (1 + 1 / 6378.137), 0, 0);
      camera.up.set(1, 0, 0);
      camera.lookAt(2.4 * (1 + 1 / 6378.137), 1, 0);
      camera.updateMatrixWorld(true);

      const mockRenderer = {
        capabilities: { getMaxAnisotropy: () => 16 },
        getSize: (v: THREE.Vector2) => v.set(1920, 1080),
        getContext: () => ({ isContextLost: () => false }),
        initTexture: () => {},
        properties: { get: () => ({}) },
      } as unknown as THREE.WebGLRenderer;

      vi.spyOn(earth.tiles, 'update').mockImplementation(() => {});
      earth.update(camera, mockRenderer, true, 1.0, 0);

      const getSphereA = vi.fn((target: THREE.Sphere) => target.set(new THREE.Vector3(6_379_137, 0, 1500), 80));
      const getSphereB = vi.fn((target: THREE.Sphere) => target.set(new THREE.Vector3(6_379_137, 1500, 0), 80));

      const tileA = {
        traversal: { used: true, inFrustum: true, distanceFromCamera: 1500, error: 20 },
        internal: { hasUnrenderableContent: false, depthFromRenderedParent: 2 },
        engineData: { boundingVolume: { getSphere: getSphereA } },
      } as {
        traversal: { used: boolean; inFrustum: boolean; distanceFromCamera: number; error: number };
        internal: { hasUnrenderableContent: boolean; depthFromRenderedParent: number };
        engineData: { boundingVolume: { getSphere: typeof getSphereA } };
        _solarisScore?: number;
        _solarisScoreFrame?: number;
      };
      const tileB = {
        traversal: { used: true, inFrustum: true, distanceFromCamera: 1500, error: 20 },
        internal: { hasUnrenderableContent: false, depthFromRenderedParent: 2 },
        engineData: { boundingVolume: { getSphere: getSphereB } },
      } as typeof tileA;

      const dlOrder = earth.tiles.downloadQueue.priorityCallback as unknown as (a: unknown, b: unknown) => number;
      const parseOrder = earth.tiles.parseQueue.priorityCallback as unknown as (a: unknown, b: unknown) => number;

      // Hammer downloadOrder, parseOrder, and computeFoveatedScore 50 times in the same frame
      for (let i = 0; i < 50; i++) {
        expect(dlOrder(tileA, tileB)).toBe(1);
        expect(parseOrder(tileA, tileB)).toBe(1);
      }
      const frame1ScoreA = earth.computeFoveatedScore(tileA);
      const frame1ScoreB = earth.computeFoveatedScore(tileB);
      expect(frame1ScoreA).toBeLessThan(frame1ScoreB);

      // getSphere() invoked strictly ONCE per tile across 100+ comparator reads!
      expect(getSphereA).toHaveBeenCalledTimes(1);
      expect(getSphereB).toHaveBeenCalledTimes(1);
      expect(tileA._solarisScore).toBe(frame1ScoreA);
      expect(tileB._solarisScore).toBe(frame1ScoreB);
      const frame1Stamp = tileA._solarisScoreFrame;
      expect(frame1Stamp).toBeGreaterThan(0);

      // Rotate camera 90 degrees toward tileB (world -Z = ECEF +Y) and advance to frame 2:
      // _solarisScore MUST refresh to favor tileB now, while getSphere() is STILL never recomputed!
      camera.lookAt(2.4 * (1 + 1 / 6378.137), 0, -1);
      camera.updateMatrixWorld(true);
      earth.update(camera, mockRenderer, true, 1.0, 0);

      expect(dlOrder(tileB, tileA)).toBe(1);
      const frame2ScoreA = earth.computeFoveatedScore(tileA);
      const frame2ScoreB = earth.computeFoveatedScore(tileB);
      expect(frame2ScoreB).toBeLessThan(frame2ScoreA);
      expect(tileA._solarisScoreFrame).toBeGreaterThan(frame1Stamp!);
      expect(getSphereA).toHaveBeenCalledTimes(1);
      expect(getSphereB).toHaveBeenCalledTimes(1);
    } finally {
      earth.dispose();
      PhotorealEarth.current = prevCurrent;
    }
  });

  it('keeps coarse (>8192 m) tiles visible across 232 km -> 55 km -> 15 km while localCoverageCount === 0, then hides them once local <=256 m tiles arrive so visibleTotal NEVER drops to 0', () => {
    const prevCurrent = PhotorealEarth.current;
    let fakeNow = 20_000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    const earth = new PhotorealEarth('test-api-key', null);
    try {
      const surface = new THREE.Mesh();
      surface.scale.set(2.4, 2.4 * (1 - 1 / 298.257), 2.4);
      surface.updateMatrixWorld(true);
      earth.attach(surface, 1 - 1 / 298.257);

      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.0001, 100);
      camera.position.set(2.4 * (1 + 232 / 6378.137), 0, 0);
      camera.lookAt(0, 0, 0);
      camera.updateMatrixWorld(true);

      const mockRenderer = {
        capabilities: { getMaxAnisotropy: () => 16 },
        getSize: (v: THREE.Vector2) => v.set(1920, 1080),
        getContext: () => ({ isContextLost: () => false }),
        initTexture: () => {},
        properties: { get: () => ({}) },
      } as unknown as THREE.WebGLRenderer;

      vi.spyOn(earth.tiles, 'update').mockImplementation(() => {});

      const coarseScene = new THREE.Group();
      const localScene = new THREE.Group();
      const coarseTile = { geometricError: 262_979, engineData: { scene: coarseScene } };
      const localTile = { geometricError: 64, engineData: { scene: localScene } };
      (earth.tiles.visibleTiles as Set<unknown>).add(coarseTile);

      const countRendered = (): number => {
        let n = 0;
        for (const t of earth.tiles.visibleTiles as Set<{ engineData?: { scene?: THREE.Object3D } }>) {
          if (!t.engineData?.scene || t.engineData.scene.visible) n++;
        }
        return n;
      };

      // Orbital descent 232 km -> 120 km -> 55 km -> 15 km with localCoverageCount === 0:
      // coarse tile stays visible the entire way (ZERO altitude-cliff visibility drops!) and errorTarget stays steady at 13.
      for (const altKm of [232.8, 120, 55, 15]) {
        fakeNow += 50;
        earth.update(camera, mockRenderer, true, altKm, 0);
        expect(coarseScene.visible).toBe(true);
        expect(countRendered()).toBe(1);
        expect(earth.tiles.errorTarget).toBeGreaterThanOrEqual(12.8);
        expect(earth.tiles.errorTarget).toBeLessThanOrEqual(13.5);
      }

      // The instant a real local <= 256 m city tile arrives at low altitude (1.77 km < 80 km):
      // giant >8192 m skirt hides cleanly while localTile renders -> visibleTotal NEVER drops to 0!
      (earth.tiles.visibleTiles as Set<unknown>).add(localTile);
      fakeNow += 50;
      earth.update(camera, mockRenderer, true, 1.77, 0);
      expect(earth.localCoverageCount).toBe(1);
      expect(coarseScene.visible).toBe(false);
      expect(localScene.visible).toBe(true);
      expect(countRendered()).toBe(1);
    } finally {
      nowSpy.mockRestore();
      earth.dispose();
      PhotorealEarth.current = prevCurrent;
    }
  });
});
