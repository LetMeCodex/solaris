import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  getMaterialProgramKey,
  installCompileGate,
  MAX_FRESH_COMPILES_LIVE,
  type CompileGate,
} from '../rendering/CompileGate';
import {
  isPhotorealShaderWarmed,
  prewarmPhotorealShader,
  resetPhotorealShaderWarmup,
} from '../rendering/PhotorealShaderWarmup';

function applyPhotorealMaterial(mat: THREE.Material): void {
  mat.transparent = false;
  mat.depthWrite = true;
  mat.customProgramCacheKey = () => 'solaris-photoreal-earth-v4';
  mat.needsUpdate = true;
}

interface MockRendererHarness {
  renderer: THREE.WebGLRenderer;
  compileSpy: ReturnType<typeof vi.fn>;
  compileAsyncSpy: ReturnType<typeof vi.fn>;
  initTextureSpy: ReturnType<typeof vi.fn>;
  compiledBatches: THREE.Object3D[][];
  drawnMeshes: THREE.Object3D[];
  properties: WeakMap<object, Record<string, unknown>>;
  setProgramsReady: (ready: boolean) => void;
  setContextLost: (lost: boolean) => void;
  dispatchCanvasEvent: (type: string) => void;
  markTextureUploaded: (tex: THREE.Texture) => void;
}

function createMockRenderer(opts?: {
  withCompileAsync?: boolean;
  programsReadyInitially?: boolean;
}): MockRendererHarness {
  const withCompileAsync = opts?.withCompileAsync ?? true;
  let programsReady = opts?.programsReadyInitially ?? true;
  let contextLost = false;
  const properties = new WeakMap<object, Record<string, unknown>>();
  const compiledBatches: THREE.Object3D[][] = [];
  const drawnMeshes: THREE.Object3D[] = [];
  const listeners = new Map<string, Array<{ fn: (e: Event) => void; once: boolean }>>();

  const domElement = {
    addEventListener: vi.fn((type: string, fn: (e: Event) => void, options?: { once?: boolean } | boolean) => {
      const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
      const list = listeners.get(type) ?? [];
      list.push({ fn, once });
      listeners.set(type, list);
    }),
    removeEventListener: vi.fn((type: string, fn: (e: Event) => void) => {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn),
      );
    }),
  };

  const registerCompiledMaterials = (target: THREE.Object3D): THREE.Object3D[] => {
    const objs: THREE.Object3D[] = [];
    target.traverse((o) => {
      objs.push(o);
      const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!m) return;
      const mats = Array.isArray(m) ? m : [m];
      for (const mat of mats) {
        properties.set(mat, {
          programs: new Map([['prog', { isReady: () => programsReady }]]),
        });
      }
    });
    return objs;
  };

  const compileSpy = vi.fn((target: THREE.Object3D) => {
    compiledBatches.push(registerCompiledMaterials(target));
  });

  const compileAsyncSpy = vi.fn(async (target: THREE.Object3D) => {
    registerCompiledMaterials(target);
    return target;
  });

  const initTextureSpy = vi.fn((tex: THREE.Texture) => {
    properties.set(tex, { __version: tex.version });
  });

  const rendererObj: Record<string, unknown> = {
    domElement,
    extensions: { has: (name: string) => name === 'KHR_parallel_shader_compile' },
    getRenderTarget: () => null,
    getContext: () => ({ isContextLost: () => contextLost }),
    toneMapping: THREE.ACESFilmicToneMapping,
    outputColorSpace: THREE.SRGBColorSpace,
    shadowMap: { enabled: false },
    properties: {
      get: (obj: object) => {
        let entry = properties.get(obj);
        if (!entry) {
          entry = {};
          properties.set(obj, entry);
        }
        return entry;
      },
    },
    compile: compileSpy,
    initTexture: initTextureSpy,
    dispose: vi.fn(),
    render: (scene: THREE.Object3D) => {
      drawnMeshes.length = 0;
      scene.traverseVisible((o) => {
        if ((o as THREE.Mesh).isMesh) drawnMeshes.push(o);
      });
    },
  };

  if (withCompileAsync) {
    rendererObj.compileAsync = compileAsyncSpy;
  }

  return {
    renderer: rendererObj as unknown as THREE.WebGLRenderer,
    compileSpy,
    compileAsyncSpy,
    initTextureSpy,
    compiledBatches,
    drawnMeshes,
    properties,
    setProgramsReady: (ready: boolean) => {
      programsReady = ready;
    },
    setContextLost: (lost: boolean) => {
      contextLost = lost;
    },
    dispatchCanvasEvent: (type: string) => {
      const list = [...(listeners.get(type) ?? [])];
      const event = { preventDefault: vi.fn() } as unknown as Event;
      for (const entry of list) {
        if (entry.once) {
          domElement.removeEventListener(type, entry.fn);
        }
        entry.fn(event);
      }
    },
    markTextureUploaded: (tex: THREE.Texture) => {
      properties.set(tex, { __version: tex.version });
    },
  };
}

function makeTileTexture(harness: MockRendererHarness): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([200, 180, 160, 255]), 1, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  harness.markTextureUploaded(tex);
  return tex;
}

describe('CompileGate program-key deduplication & PhotorealShaderWarmup', () => {
  it('computes variant-aware signatures only for explicit non-empty customProgramCacheKey() materials', () => {
    // Ordinary Three.js materials inherit Material.prototype.customProgramCacheKey (returns onBeforeCompile.toString())
    // and MUST return null so they are never over-deduplicated.
    const plainStandard = new THREE.MeshStandardMaterial();
    const plainBasic = new THREE.MeshBasicMaterial();
    const plainShader = new THREE.ShaderMaterial();
    expect(getMaterialProgramKey(plainStandard)).toBeNull();
    expect(getMaterialProgramKey(plainBasic)).toBeNull();
    expect(getMaterialProgramKey(plainShader)).toBeNull();

    // Explicitly empty or whitespace customProgramCacheKey must also return null
    const emptyKeyMat = new THREE.MeshStandardMaterial();
    emptyKeyMat.customProgramCacheKey = () => '';
    expect(getMaterialProgramKey(emptyKeyMat)).toBeNull();

    const whitespaceKeyMat = new THREE.MeshStandardMaterial();
    whitespaceKeyMat.customProgramCacheKey = () => '   ';
    expect(getMaterialProgramKey(whitespaceKeyMat)).toBeNull();

    // Matching photoreal tile materials produce identical signatures
    const texA = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const texB = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const tileA = new THREE.MeshStandardMaterial({ map: texA });
    const tileB = new THREE.MeshStandardMaterial({ map: texB });
    applyPhotorealMaterial(tileA);
    applyPhotorealMaterial(tileB);
    const sigA = getMaterialProgramKey(tileA);
    const sigB = getMaterialProgramKey(tileB);
    expect(sigA).not.toBeNull();
    expect(sigA).toBe(sigB);

    // Differing shader defines MUST NOT alias each other
    const noMap = new THREE.MeshStandardMaterial({ map: null });
    applyPhotorealMaterial(noMap);
    expect(getMaterialProgramKey(noMap)).not.toBe(sigA);

    const withVertexColors = new THREE.MeshStandardMaterial({ map: texA, vertexColors: true });
    applyPhotorealMaterial(withVertexColors);
    expect(getMaterialProgramKey(withVertexColors)).not.toBe(sigA);

    const transparentMat = new THREE.MeshStandardMaterial({ map: texA });
    applyPhotorealMaterial(transparentMat);
    transparentMat.transparent = true;
    expect(getMaterialProgramKey(transparentMat)).not.toBe(sigA);

    const doubleSidedMat = new THREE.MeshStandardMaterial({ map: texA, side: THREE.DoubleSide });
    applyPhotorealMaterial(doubleSidedMat);
    expect(getMaterialProgramKey(doubleSidedMat)).not.toBe(sigA);

    const basicMat = new THREE.MeshBasicMaterial({ map: texA });
    applyPhotorealMaterial(basicMat);
    expect(getMaterialProgramKey(basicMat)).not.toBe(sigA);

    const otherKeyMat = new THREE.MeshStandardMaterial({ map: texA });
    otherKeyMat.customProgramCacheKey = () => 'solaris-other-shader-v1';
    expect(getMaterialProgramKey(otherKeyMat)).not.toBe(sigA);

    // InstancedMesh vs plain Mesh sharing the same material must not alias
    const plainMesh = new THREE.Mesh(new THREE.BufferGeometry(), tileA);
    const instancedMesh = new THREE.InstancedMesh(new THREE.BufferGeometry(), tileA, 1);
    expect(getMaterialProgramKey(tileA, plainMesh)).toBe(sigA);
    expect(getMaterialProgramKey(tileA, instancedMesh)).not.toBe(sigA);

    plainStandard.dispose();
    plainBasic.dispose();
    plainShader.dispose();
    emptyKeyMat.dispose();
    whitespaceKeyMat.dispose();
    tileA.dispose();
    tileB.dispose();
    noMap.dispose();
    withVertexColors.dispose();
    transparentMat.dispose();
    doubleSidedMat.dispose();
    basicMat.dispose();
    otherKeyMat.dispose();
    plainMesh.geometry.dispose();
    instancedMesh.geometry.dispose();
    texA.dispose();
    texB.dispose();
  });

  it('clears 50 distinct MeshStandardMaterial tiles sharing pre-compiled solaris-photoreal-earth-v4 in 1 single frame with 0 redundant renderer.compile() calls', async () => {
    const harness = createMockRenderer({ withCompileAsync: true, programsReadyInitially: true });
    const gate: CompileGate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);

    // Boot-time prewarm compiles once and registers the photoreal program signature with CompileGate
    const warmed = await prewarmPhotorealShader(
      harness.renderer,
      camera,
      scene,
      applyPhotorealMaterial,
      gate,
    );
    expect(warmed).toBe(true);
    expect(harness.compileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(scene.children).toHaveLength(0);

    harness.compileSpy.mockClear();
    harness.compileAsyncSpy.mockClear();
    harness.compiledBatches.length = 0;

    // Stream 50 distinct 3D tile meshes, each with its own MeshStandardMaterial + tile texture
    // (deliberately without solarisKeepCoverage so any notReady object would be hidden)
    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.MeshStandardMaterial[] = [];
    const textures: THREE.DataTexture[] = [];
    const tiles: THREE.Mesh[] = [];

    for (let i = 0; i < 50; i++) {
      const geo = new THREE.PlaneGeometry(1, 1);
      const tex = makeTileTexture(harness);
      const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 1, metalness: 0 });
      applyPhotorealMaterial(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = `tile_${i}`;
      scene.add(mesh);
      geometries.push(geo);
      materials.push(mat);
      textures.push(tex);
      tiles.push(mesh);
    }

    gate.beginFrame();
    harness.renderer.render(scene, camera);

    // All 50 tiles clear CompileGate in 1 single frame with 0 redundant renderer.compile() calls
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(harness.compiledBatches).toHaveLength(0);
    expect(harness.drawnMeshes).toHaveLength(50);
    expect(gate.hidden).toBe(0);
    for (const tile of tiles) {
      expect(harness.drawnMeshes).toContain(tile);
      expect(tile.visible).toBe(true);
    }

    geometries.forEach((g) => g.dispose());
    materials.forEach((m) => m.dispose());
    textures.forEach((t) => t.dispose());
    harness.renderer.dispose();
  });

  it('auto-registers a keyed material once compilation finishes (programsReady === true) so subsequent tiles bypass compile & throttling', () => {
    const harness = createMockRenderer({ withCompileAsync: false, programsReadyInitially: false });
    const gate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();

    // Tile 1 arrives before any prewarm; shader is still compiling asynchronously (isReady === false)
    const geo1 = new THREE.PlaneGeometry(1, 1);
    const tex1 = makeTileTexture(harness);
    const mat1 = new THREE.MeshStandardMaterial({ map: tex1 });
    applyPhotorealMaterial(mat1);
    const tile1 = new THREE.Mesh(geo1, mat1);
    scene.add(tile1);

    // Frame 1: compiles tile 1, not ready yet -> hidden & NOT yet in compiledProgramKeys
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);
    expect(harness.drawnMeshes).not.toContain(tile1);
    expect(gate.hasCompiledProgramKey(mat1, tile1)).toBe(false);

    // Frame 2: parallel shader compile completes -> tile 1 renders & signature auto-registers
    harness.setProgramsReady(true);
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.drawnMeshes).toContain(tile1);
    expect(gate.hasCompiledProgramKey(mat1, tile1)).toBe(true);

    // Frame 3: 25 brand-new tiles arrive sharing the same signature -> 0 compile calls, all drawn immediately
    harness.compileSpy.mockClear();
    const extras: Array<{ g: THREE.BufferGeometry; m: THREE.Material; t: THREE.Texture }> = [];
    for (let i = 0; i < 25; i++) {
      const g = new THREE.PlaneGeometry(1, 1);
      const t = makeTileTexture(harness);
      const m = new THREE.MeshStandardMaterial({ map: t });
      applyPhotorealMaterial(m);
      scene.add(new THREE.Mesh(g, m));
      extras.push({ g, m, t });
    }

    const hiddenBefore = gate.hidden;
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(harness.drawnMeshes).toHaveLength(26);
    expect(gate.hidden).toBe(hiddenBefore);

    geo1.dispose();
    mat1.dispose();
    tex1.dispose();
    extras.forEach(({ g, m, t }) => {
      g.dispose();
      m.dispose();
      t.dispose();
    });
    harness.renderer.dispose();
  });

  it('keeps genuinely new shaders (different key, empty/default key, or differing USE_MAP / USE_COLOR defines) safely gated under MAX_FRESH_COMPILES_LIVE', async () => {
    const harness = createMockRenderer({ withCompileAsync: true, programsReadyInitially: false });
    const gate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();

    // Prewarm solaris-photoreal-earth-v4 WITH map and vertexColors=false
    await prewarmPhotorealShader(harness.renderer, camera, scene, applyPhotorealMaterial, gate);
    harness.compileSpy.mockClear();
    harness.compiledBatches.length = 0;

    // 1) 10 ordinary MeshStandardMaterials (default customProgramCacheKey) -> strictly capped at MAX_FRESH_COMPILES_LIVE (4)
    const defaultScene = new THREE.Scene();
    const defaultGeos: THREE.BufferGeometry[] = [];
    const defaultMats: THREE.Material[] = [];
    const defaultTexs: THREE.Texture[] = [];
    for (let i = 0; i < 10; i++) {
      const g = new THREE.BoxGeometry(1, 1, 1);
      const t = makeTileTexture(harness);
      const m = new THREE.MeshStandardMaterial({ map: t });
      defaultScene.add(new THREE.Mesh(g, m));
      defaultGeos.push(g);
      defaultMats.push(m);
      defaultTexs.push(t);
    }
    gate.beginFrame();
    harness.renderer.render(defaultScene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);
    expect(harness.compiledBatches[0]).toHaveLength(MAX_FRESH_COMPILES_LIVE);
    expect(harness.drawnMeshes).toHaveLength(0);

    // 2) 10 materials with explicit empty customProgramCacheKey () => '' -> strictly capped at MAX_FRESH_COMPILES_LIVE
    harness.compileSpy.mockClear();
    harness.compiledBatches.length = 0;
    const emptyKeyScene = new THREE.Scene();
    const emptyMats: THREE.Material[] = [];
    for (let i = 0; i < 10; i++) {
      const m = new THREE.MeshStandardMaterial();
      m.customProgramCacheKey = () => '';
      emptyKeyScene.add(new THREE.Mesh(defaultGeos[i], m));
      emptyMats.push(m);
    }
    gate.beginFrame();
    harness.renderer.render(emptyKeyScene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);
    expect(harness.compiledBatches[0]).toHaveLength(MAX_FRESH_COMPILES_LIVE);
    expect(harness.drawnMeshes).toHaveLength(0);

    // 3) 10 materials with different customProgramCacheKeys -> strictly capped at MAX_FRESH_COMPILES_LIVE
    harness.compileSpy.mockClear();
    harness.compiledBatches.length = 0;
    const diffKeyScene = new THREE.Scene();
    const diffMats: THREE.Material[] = [];
    for (let i = 0; i < 10; i++) {
      const m = new THREE.MeshStandardMaterial({ map: defaultTexs[i] });
      m.customProgramCacheKey = () => `solaris-unique-shader-${i}`;
      diffKeyScene.add(new THREE.Mesh(defaultGeos[i], m));
      diffMats.push(m);
    }
    gate.beginFrame();
    harness.renderer.render(diffKeyScene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);
    expect(harness.compiledBatches[0]).toHaveLength(MAX_FRESH_COMPILES_LIVE);
    expect(harness.drawnMeshes).toHaveLength(0);

    // 4) 10 materials with SAME 'solaris-photoreal-earth-v4' key BUT map=null (differs on USE_MAP!) -> MUST NOT alias prewarmed key!
    harness.compileSpy.mockClear();
    harness.compiledBatches.length = 0;
    const noMapScene = new THREE.Scene();
    const noMapMats: THREE.Material[] = [];
    for (let i = 0; i < 10; i++) {
      const m = new THREE.MeshStandardMaterial({ map: null });
      applyPhotorealMaterial(m);
      noMapScene.add(new THREE.Mesh(defaultGeos[i], m));
      noMapMats.push(m);
    }
    gate.beginFrame();
    harness.renderer.render(noMapScene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);
    expect(harness.compiledBatches[0]).toHaveLength(MAX_FRESH_COMPILES_LIVE);
    expect(harness.drawnMeshes).toHaveLength(0);

    // 5) 10 materials with SAME 'solaris-photoreal-earth-v4' key + map BUT vertexColors=true (differs on USE_COLOR!) -> MUST NOT alias!
    harness.compileSpy.mockClear();
    harness.compiledBatches.length = 0;
    const vcScene = new THREE.Scene();
    const vcMats: THREE.Material[] = [];
    for (let i = 0; i < 10; i++) {
      const m = new THREE.MeshStandardMaterial({ map: defaultTexs[i], vertexColors: true });
      applyPhotorealMaterial(m);
      vcScene.add(new THREE.Mesh(defaultGeos[i], m));
      vcMats.push(m);
    }
    gate.beginFrame();
    harness.renderer.render(vcScene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);
    expect(harness.compiledBatches[0]).toHaveLength(MAX_FRESH_COMPILES_LIVE);
    expect(harness.drawnMeshes).toHaveLength(0);

    defaultGeos.forEach((g) => g.dispose());
    defaultMats.forEach((m) => m.dispose());
    defaultTexs.forEach((t) => t.dispose());
    emptyMats.forEach((m) => m.dispose());
    diffMats.forEach((m) => m.dispose());
    noMapMats.forEach((m) => m.dispose());
    vcMats.forEach((m) => m.dispose());
    harness.renderer.dispose();
  });

  it('prewarmPhotorealShader compiles once (idempotent sequentially & concurrently), cleans up dummy meshes/resources, and registers MeshBasicMaterial & MeshStandardMaterial keys with CompileGate', async () => {
    const harness = createMockRenderer({ withCompileAsync: true, programsReadyInitially: true });
    const gate = installCompileGate(harness.renderer);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();

    let inspectedRoot: THREE.Object3D | null = null;
    const disposedGeos = new Set<THREE.BufferGeometry>();
    const disposedMats = new Set<THREE.Material>();
    let expectedGeoCount = 0;
    let expectedMatCount = 0;
    let textureDisposed = false;

    harness.compileAsyncSpy.mockImplementation(async (obj: THREE.Object3D, cam: THREE.Camera, targetScene?: THREE.Scene) => {
      expect(cam).toBe(camera);
      expect(targetScene).toBe(scene);
      expect(scene.children).toContain(obj);
      inspectedRoot = obj;

      const meshes: THREE.Mesh[] = [];
      obj.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) meshes.push(child as THREE.Mesh);
      });
      expect(meshes.length).toBe(3);

      const seenGeos = new Set<THREE.BufferGeometry>();
      let sawBasicSmooth = false;
      let sawBasicFlat = false;
      let sawStandard = false;
      let sharedTex: THREE.Texture | null = null;

      for (const mesh of meshes) {
        const geo = mesh.geometry as THREE.BufferGeometry;
        expect(geo.getAttribute('position')).toBeDefined();
        expect(geo.getAttribute('uv')).toBeDefined();
        expect(geo.getAttribute('position').count).toBe(3);
        if (!seenGeos.has(geo)) {
          seenGeos.add(geo);
          geo.addEventListener('dispose', () => {
            disposedGeos.add(geo);
          });
        }

        const mat = mesh.material as THREE.MeshBasicMaterial | THREE.MeshStandardMaterial;
        expect(mat.map).toBeInstanceOf(THREE.DataTexture);
        const img = mat.map!.image as { width: number; height: number; data: Uint8Array };
        expect(img.width).toBe(1);
        expect(img.height).toBe(1);
        expect(img.data.length).toBe(4);
        expect(mat.customProgramCacheKey()).toBe('solaris-photoreal-earth-v4');

        if (!sharedTex) {
          sharedTex = mat.map!;
          sharedTex.addEventListener('dispose', () => {
            textureDisposed = true;
          });
        }
        mat.addEventListener('dispose', () => {
          disposedMats.add(mat);
        });

        if (mat instanceof THREE.MeshBasicMaterial) {
          if ((mat as THREE.MeshBasicMaterial & { flatShading?: boolean }).flatShading === true) {
            sawBasicFlat = true;
          } else {
            sawBasicSmooth = true;
          }
        } else if (mat instanceof THREE.MeshStandardMaterial) {
          expect(geo.getAttribute('normal')).toBeDefined();
          sawStandard = true;
        }
      }

      expectedGeoCount = seenGeos.size;
      expectedMatCount = meshes.length;
      expect(sawBasicSmooth).toBe(true);
      expect(sawBasicFlat).toBe(true);
      expect(sawStandard).toBe(true);

      // Yield a tick to verify concurrent calls dedupe properly
      await new Promise((r) => setTimeout(r, 5));
      return obj;
    });

    const applySpy = vi.fn(applyPhotorealMaterial);

    // Concurrent calls for the same renderer only compile once
    const [ok1, ok2] = await Promise.all([
      prewarmPhotorealShader(harness.renderer, camera, scene, applySpy, gate),
      prewarmPhotorealShader(harness.renderer, camera, scene, applySpy, gate),
    ]);
    // Subsequent sequential call is also a no-op returning true
    const ok3 = await prewarmPhotorealShader(harness.renderer, camera, scene, applySpy, gate);

    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(ok3).toBe(true);
    expect(isPhotorealShaderWarmed(harness.renderer)).toBe(true);
    expect(harness.compileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(applySpy).toHaveBeenCalledTimes(3);

    // Dummy group & GPU resources fully removed and disposed
    expect(inspectedRoot).not.toBeNull();
    expect(scene.children).toHaveLength(0);
    expect(disposedGeos.size).toBe(expectedGeoCount);
    expect(disposedMats.size).toBe(expectedMatCount);
    expect(textureDisposed).toBe(true);

    // Registered signatures in CompileGate match real KHR_materials_unlit (MeshBasicMaterial) & PBR tile materials
    const realTileTex = makeTileTexture(harness);
    const realUnlitMat = new THREE.MeshBasicMaterial({ map: realTileTex });
    const realUnlitFlatMat = new THREE.MeshBasicMaterial({ map: realTileTex }) as THREE.MeshBasicMaterial & {
      flatShading?: boolean;
    };
    realUnlitFlatMat.flatShading = true;
    const realStandardMat = new THREE.MeshStandardMaterial({ map: realTileTex });
    applyPhotorealMaterial(realUnlitMat);
    applyPhotorealMaterial(realUnlitFlatMat);
    applyPhotorealMaterial(realStandardMat);
    expect(gate.hasCompiledProgramKey(realUnlitMat)).toBe(true);
    expect(gate.hasCompiledProgramKey(realUnlitFlatMat)).toBe(true);
    expect(gate.hasCompiledProgramKey(realStandardMat)).toBe(true);
    expect(gate.compiledProgramKeys.size).toBe(3);

    realUnlitMat.dispose();
    realUnlitFlatMat.dispose();
    realStandardMat.dispose();
    realTileTex.dispose();
    harness.renderer.dispose();
  });

  it('prewarms MeshBasicMaterial (KHR_materials_unlit Google 3D Tiles) so 50 incoming MeshBasicMaterial tiles clear CompileGate in 1 frame with 0 compiles', async () => {
    const harness = createMockRenderer({ withCompileAsync: true, programsReadyInitially: true });
    const gate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 1000);

    const warmed = await prewarmPhotorealShader(
      harness.renderer,
      camera,
      scene,
      applyPhotorealMaterial,
      gate,
    );
    expect(warmed).toBe(true);
    expect(harness.compileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(scene.children).toHaveLength(0);

    harness.compileSpy.mockClear();
    harness.compileAsyncSpy.mockClear();
    harness.compiledBatches.length = 0;

    // Stream 50 Google 3D Tiles parsed via GLTFLoader KHR_materials_unlit (mix of smooth & normal-less flatShading=true)
    const geometries: THREE.BufferGeometry[] = [];
    const materials: THREE.MeshBasicMaterial[] = [];
    const textures: THREE.DataTexture[] = [];
    const tiles: THREE.Mesh[] = [];

    for (let i = 0; i < 50; i++) {
      const geo = new THREE.PlaneGeometry(1, 1);
      const tex = makeTileTexture(harness);
      const mat = new THREE.MeshBasicMaterial({ map: tex }) as THREE.MeshBasicMaterial & {
        flatShading?: boolean;
      };
      if (i % 2 === 0) mat.flatShading = true;
      applyPhotorealMaterial(mat);
      const mesh = new THREE.Mesh(geo, mat);
      scene.add(mesh);
      geometries.push(geo);
      materials.push(mat);
      textures.push(tex);
      tiles.push(mesh);
    }

    gate.beginFrame();
    harness.renderer.render(scene, camera);

    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(harness.compiledBatches).toHaveLength(0);
    expect(harness.drawnMeshes).toHaveLength(50);
    expect(gate.hidden).toBe(0);
    for (const tile of tiles) {
      expect(harness.drawnMeshes).toContain(tile);
    }

    geometries.forEach((g) => g.dispose());
    materials.forEach((m) => m.dispose());
    textures.forEach((t) => t.dispose());
    harness.renderer.dispose();
  });

  it('produces 0 re-compiles and gate.hidden === 0 when scene.environment swaps between identical-format PMREM textures (SkyProbeIBL), and guards empty textures from initTexture', () => {
    const harness = createMockRenderer({ withCompileAsync: false, programsReadyInitially: true });
    const gate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const makePmremTexture = (height = 1024): THREE.Texture => {
      const tex = new THREE.Texture({ width: 768, height } as unknown as HTMLImageElement);
      tex.mapping = THREE.CubeUVReflectionMapping;
      return tex;
    };

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const pmremA = makePmremTexture(1024);
    scene.environment = pmremA;

    const jetMeshes: THREE.Mesh[] = [];
    const jetMats: THREE.MeshStandardMaterial[] = [];
    const jetGeo = new THREE.BoxGeometry(1, 1, 1);
    for (let i = 0; i < 12; i++) {
      const mat = new THREE.MeshStandardMaterial({ roughness: 0.2, metalness: 0.9 });
      const mesh = new THREE.Mesh(jetGeo, mat);
      scene.add(mesh);
      jetMeshes.push(mesh);
      jetMats.push(mat);
    }

    // Drain initial compilation of the 12 jet meshes (3 frames at 4/frame)
    for (let f = 0; f < 3; f++) {
      gate.beginFrame();
      harness.renderer.render(scene, camera);
    }
    expect(harness.drawnMeshes).toHaveLength(12);

    // Reset diagnostics after initial jet compilation completes
    harness.compileSpy.mockClear();
    const hiddenBaseline = gate.hidden;

    // Simulate SkyProbeIBL swapping in a brand-new PMREM texture of identical mapping & resolution every cycle
    const pmremSwaps: THREE.Texture[] = [];
    for (let cycle = 0; cycle < 10; cycle++) {
      const nextPmrem = makePmremTexture(1024);
      pmremSwaps.push(nextPmrem);
      scene.environment = nextPmrem;
      gate.beginFrame();
      harness.renderer.render(scene, camera);
      expect(harness.drawnMeshes).toHaveLength(12);
    }
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(gate.hidden).toBe(hiddenBaseline);

    // Changing environment format (e.g. toggling environment off to null or changing CubeUV height) STILL invalidates & recompiles
    scene.environment = null;
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);

    // Audit initTexture guard: empty/null/incomplete textures NEVER trigger renderer.initTexture()
    harness.initTextureSpy.mockClear();
    const nullImgTex = new THREE.Texture();
    nullImgTex.needsUpdate = true;
    const incompleteImgTex = new THREE.Texture({
      width: 256,
      height: 256,
      complete: false,
    } as unknown as HTMLImageElement);
    incompleteImgTex.needsUpdate = true;
    const emptyDataTex = new THREE.DataTexture(new Uint8Array(0), 0, 0);
    emptyDataTex.needsUpdate = true;

    gate.beginFrame(50, 10, 10_000_000);
    expect(gate.tryUploadTexture(nullImgTex)).toBe(false);
    expect(gate.tryUploadTexture(incompleteImgTex)).toBe(false);
    expect(gate.tryUploadTexture(emptyDataTex)).toBe(false);
    expect(harness.initTextureSpy).toHaveBeenCalledTimes(0);

    // A material referencing empty/incomplete textures also clears uploadFor without calling initTexture
    const matWithEmptyMap = new THREE.MeshBasicMaterial({ map: nullImgTex });
    const meshWithEmptyMap = new THREE.Mesh(jetGeo, matWithEmptyMap);
    scene.add(meshWithEmptyMap);
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.initTextureSpy).toHaveBeenCalledTimes(0);

    jetGeo.dispose();
    jetMats.forEach((m) => m.dispose());
    matWithEmptyMap.dispose();
    pmremA.dispose();
    pmremSwaps.forEach((t) => t.dispose());
    nullImgTex.dispose();
    incompleteImgTex.dispose();
    emptyDataTex.dispose();
    harness.renderer.dispose();
  });

  it('passes re-entrant renderer.render() inside renderer.compile() / compileAsync() straight through to origRender without nested compile() or currentRenderState corruption', async () => {
    // Faithfully simulate Three.js WebGLRenderer's module-level currentRenderState bug:
    // compile() sets currentRenderState = { state: {} } and nulls it on exit.
    // A nested compile() inside a re-entrant render() (from PMREMGenerator) would null currentRenderState
    // before the outer compile() finishes traversing subsequent meshes -> TypeError!
    let currentRenderState: { state: Record<string, unknown> } | null = null;
    let nestedCompileCalls = 0;
    let reentrantOrigRenderCalls = 0;

    const pmremScene = new THREE.Scene();
    const pmremCam = new THREE.PerspectiveCamera();
    const pmremQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
    pmremScene.add(pmremQuad);

    const overlayScene = new THREE.Scene();
    const overlayCam = new THREE.PerspectiveCamera();
    const overlayGeo = new THREE.BoxGeometry(1, 1, 1);
    const mesh1 = new THREE.Mesh(overlayGeo, new THREE.MeshStandardMaterial());
    const mesh2 = new THREE.Mesh(overlayGeo, new THREE.MeshStandardMaterial());
    overlayScene.add(mesh1, mesh2);

    const properties = new WeakMap<object, Record<string, unknown>>();
    const drawnInNormalPass: THREE.Object3D[] = [];
    let activeOuterCompile = false;

    const origRender = vi.fn((scene: THREE.Object3D) => {
      if (scene === pmremScene) {
        reentrantOrigRenderCalls++;
        return;
      }
      drawnInNormalPass.length = 0;
      scene.traverseVisible((o) => {
        if ((o as THREE.Mesh).isMesh) drawnInNormalPass.push(o);
      });
    });

    const mockRendererObj = {
      domElement: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
      extensions: { has: (name: string) => name === 'KHR_parallel_shader_compile' },
      getRenderTarget: () => null,
      getContext: () => ({ isContextLost: () => false }),
      toneMapping: THREE.ACESFilmicToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      shadowMap: { enabled: false },
      properties: {
        get: (obj: object) => {
          let entry = properties.get(obj);
          if (!entry) {
            entry = {};
            properties.set(obj, entry);
          }
          return entry;
        },
      },
      initTexture: vi.fn(),
      dispose: vi.fn(),
      render: origRender,
      compile: null as unknown as THREE.WebGLRenderer['compile'],
      compileAsync: null as unknown as THREE.WebGLRenderer['compileAsync'],
    };

    const renderer = mockRendererObj as unknown as THREE.WebGLRenderer;

    const rawCompile = vi.fn((target: THREE.Object3D) => {
      if (activeOuterCompile) {
        nestedCompileCalls++;
        // Mimic Three.js WebGLRenderer.compile unconditionally setting currentRenderState = null on exit
        currentRenderState = null;
        return new Set<THREE.Material>();
      }
      activeOuterCompile = true;
      currentRenderState = { state: { lights: 1 } };
      try {
        let index = 0;
        target.traverse((o) => {
          if (!(o as THREE.Mesh).isMesh) return;
          if (index === 0) {
            // Simulate WebGLCubeUVMaps -> PMREMGenerator calling renderer.render() mid-compile!
            renderer.render(pmremScene, pmremCam);
          }
          // Second mesh reads currentRenderState.state — throws TypeError if nested compile() nulled it!
          if (!currentRenderState) {
            throw new TypeError("Cannot read properties of null (reading 'state')");
          }
          void currentRenderState.state;
          const m = (o as THREE.Mesh).material as THREE.Material;
          properties.set(m, { programs: new Map([['p', { isReady: () => false }]]) });
          index++;
        });
      } finally {
        currentRenderState = null;
        activeOuterCompile = false;
      }
      return new Set<THREE.Material>();
    });

    mockRendererObj.compile = rawCompile as unknown as THREE.WebGLRenderer['compile'];
    mockRendererObj.compileAsync = vi.fn(async (target: THREE.Object3D, cam: THREE.Camera, targetScene?: THREE.Scene | null) => {
      renderer.compile(target, cam, targetScene);
      return target;
    }) as unknown as THREE.WebGLRenderer['compileAsync'];

    const gate = installCompileGate(renderer);
    gate.mode = 'hide';

    // Both sync compile() and async compileAsync() must complete with 0 throws and 0 nested compile() calls
    expect(() => renderer.compile(overlayScene, overlayCam)).not.toThrow();
    await expect(renderer.compileAsync(overlayScene, overlayCam)).resolves.toBe(overlayScene);
    expect(reentrantOrigRenderCalls).toBe(2);
    expect(nestedCompileCalls).toBe(0);
    expect(gate.hidden).toBe(0);

    // After compile returns, compileDepth is back to 0 so normal frames remain properly gated
    gate.beginFrame();
    renderer.render(overlayScene, overlayCam);
    expect(drawnInNormalPass).toHaveLength(0);
    expect(gate.hidden).toBe(2);

    pmremQuad.geometry.dispose();
    (pmremQuad.material as THREE.Material).dispose();
    overlayGeo.dispose();
    (mesh1.material as THREE.Material).dispose();
    (mesh2.material as THREE.Material).dispose();
    renderer.dispose();
  });

  it('prewarmPhotorealShader falls back gracefully to renderer.compile when compileAsync is absent or rejects, and never throws on failure', async () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();

    // Case 1: compileAsync unavailable -> falls back to synchronous renderer.compile()
    const syncHarness = createMockRenderer({ withCompileAsync: false });
    const syncGate = installCompileGate(syncHarness.renderer);
    const okSync = await prewarmPhotorealShader(
      syncHarness.renderer,
      camera,
      scene,
      applyPhotorealMaterial,
      syncGate,
    );
    expect(okSync).toBe(true);
    expect(syncHarness.compileSpy).toHaveBeenCalledTimes(1);
    expect(scene.children).toHaveLength(0);
    expect(syncGate.compiledProgramKeys.size).toBe(3);
    syncHarness.renderer.dispose();

    // Case 2: compileAsync throws/rejects -> falls back to synchronous renderer.compile()
    const fallbackHarness = createMockRenderer({ withCompileAsync: true });
    fallbackHarness.compileAsyncSpy.mockRejectedValueOnce(new Error('compileAsync unsupported'));
    const fallbackGate = installCompileGate(fallbackHarness.renderer);
    const okFallback = await prewarmPhotorealShader(
      fallbackHarness.renderer,
      camera,
      scene,
      applyPhotorealMaterial,
      fallbackGate,
    );
    expect(okFallback).toBe(true);
    expect(fallbackHarness.compileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(fallbackHarness.compileSpy).toHaveBeenCalledTimes(1);
    expect(scene.children).toHaveLength(0);
    expect(fallbackGate.compiledProgramKeys.size).toBe(3);
    fallbackHarness.renderer.dispose();

    // Case 3: both compileAsync and compile throw -> returns false without throwing and cleans up scene
    const failHarness = createMockRenderer({ withCompileAsync: true });
    failHarness.compileAsyncSpy.mockRejectedValueOnce(new Error('boom async'));
    failHarness.compileSpy.mockImplementationOnce(() => {
      throw new Error('boom sync');
    });
    const failGate = installCompileGate(failHarness.renderer);
    const okFail = await prewarmPhotorealShader(
      failHarness.renderer,
      camera,
      scene,
      applyPhotorealMaterial,
      failGate,
    );
    expect(okFail).toBe(false);
    expect(isPhotorealShaderWarmed(failHarness.renderer)).toBe(false);
    expect(scene.children).toHaveLength(0);
    expect(failGate.compiledProgramKeys.size).toBe(0);

    // Retry after transient failure succeeds
    const okRetry = await prewarmPhotorealShader(
      failHarness.renderer,
      camera,
      scene,
      applyPhotorealMaterial,
      failGate,
    );
    expect(okRetry).toBe(true);
    expect(failGate.compiledProgramKeys.size).toBe(3);
    failHarness.renderer.dispose();
  });

  it('clears compiledProgramKeys and warmup state on reset, WebGL context loss/restore, and renderer.dispose()', async () => {
    const harness = createMockRenderer({ withCompileAsync: true, programsReadyInitially: true });
    const gate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const tex = makeTileTexture(harness);
    const mat = new THREE.MeshStandardMaterial({ map: tex });
    applyPhotorealMaterial(mat);

    await prewarmPhotorealShader(harness.renderer, camera, scene, applyPhotorealMaterial, gate);
    expect(gate.hasCompiledProgramKey(mat)).toBe(true);
    expect(isPhotorealShaderWarmed(harness.renderer)).toBe(true);

    // Explicit gate.reset() clears compiledProgramKeys
    gate.reset();
    expect(gate.compiledProgramKeys.size).toBe(0);
    expect(gate.hasCompiledProgramKey(mat)).toBe(false);

    // Re-registering via prewarm after explicit warmup reset works
    resetPhotorealShaderWarmup(harness.renderer);
    await prewarmPhotorealShader(harness.renderer, camera, scene, applyPhotorealMaterial, gate);
    expect(gate.hasCompiledProgramKey(mat)).toBe(true);
    expect(harness.compileAsyncSpy).toHaveBeenCalledTimes(2);

    // WebGL context loss invalidates both CompileGate compiled keys and PhotorealShaderWarmup cache
    harness.setContextLost(true);
    harness.dispatchCanvasEvent('webglcontextlost');
    expect(gate.compiledProgramKeys.size).toBe(0);
    expect(isPhotorealShaderWarmed(harness.renderer)).toBe(false);
    // Marking keys while context is lost is ignored
    expect(gate.markProgramKeyCompiled(mat)).toBeNull();

    // Context restored allows fresh warmup
    harness.setContextLost(false);
    harness.dispatchCanvasEvent('webglcontextrestored');
    const rewarmed = await prewarmPhotorealShader(
      harness.renderer,
      camera,
      scene,
      applyPhotorealMaterial,
      gate,
    );
    expect(rewarmed).toBe(true);
    expect(gate.hasCompiledProgramKey(mat)).toBe(true);
    expect(harness.compileAsyncSpy).toHaveBeenCalledTimes(3);

    // renderer.dispose() clears compiled keys
    harness.renderer.dispose();
    expect(gate.compiledProgramKeys.size).toBe(0);

    mat.dispose();
    tex.dispose();
  });

  it('retains independent per-signature caches per scene so alternating toneMapping=6 and toneMapping=0 across 20 consecutive frames causes 0 cache wipes, 0 redundant compiles, and gate.hidden === 0', () => {
    const harness = createMockRenderer({ withCompileAsync: false, programsReadyInitially: true });
    // Match live offscreen render-target passes ('t:6' lens.render vs 't:0' skyProbe/jetCapture)
    const fakeRt = {} as THREE.WebGLRenderTarget;
    (harness.renderer as unknown as { getRenderTarget: () => THREE.WebGLRenderTarget | null }).getRenderTarget =
      () => fakeRt;

    const gate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const ambient = new THREE.AmbientLight(0xffffff, 0.5);
    const sunLight = new THREE.PointLight(0xffffff, 1);
    scene.add(ambient, sunLight);

    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mats: THREE.MeshStandardMaterial[] = [];
    const meshes: THREE.Mesh[] = [];
    for (let i = 0; i < MAX_FRESH_COMPILES_LIVE; i++) {
      const m = new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.2 });
      const mesh = new THREE.Mesh(geo, m);
      scene.add(mesh);
      mats.push(m);
      meshes.push(mesh);
    }

    // First pass for lens.render() (toneMapping = 6, AgXToneMapping) -> compiles once, 0 hidden
    harness.renderer.toneMapping = THREE.AgXToneMapping; // 6
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);
    expect(harness.drawnMeshes).toHaveLength(meshes.length);
    expect(gate.hidden).toBe(0);

    // First pass for skyProbe.update() / jet.captureEnvironment() (toneMapping = 0, NoToneMapping) -> compiles once, 0 hidden
    harness.renderer.toneMapping = THREE.NoToneMapping; // 0
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(2);
    expect(harness.drawnMeshes).toHaveLength(meshes.length);
    expect(gate.hidden).toBe(0);

    // Alternate toneMapping=6 and toneMapping=0 across 20 consecutive frames -> ZERO cache wipes, ZERO compiles, gate.hidden === 0!
    harness.compileSpy.mockClear();
    for (let frame = 0; frame < 20; frame++) {
      harness.renderer.toneMapping = THREE.AgXToneMapping; // 6
      gate.beginFrame();
      harness.renderer.render(scene, camera);
      expect(harness.drawnMeshes).toHaveLength(meshes.length);

      harness.renderer.toneMapping = THREE.NoToneMapping; // 0
      gate.beginFrame();
      harness.renderer.render(scene, camera);
      expect(harness.drawnMeshes).toHaveLength(meshes.length);
    }
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(gate.hidden).toBe(0);

    // Also verify reset() and webglcontextlost clear all per-signature caches cleanly
    gate.reset();
    harness.renderer.toneMapping = THREE.AgXToneMapping;
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);

    harness.compileSpy.mockClear();
    harness.setContextLost(true);
    harness.dispatchCanvasEvent('webglcontextlost');
    harness.setContextLost(false);
    harness.dispatchCanvasEvent('webglcontextrestored');
    harness.renderer.toneMapping = THREE.NoToneMapping;
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);

    // Verify bounded LRU cap (>8 distinct signatures): evicts oldest without unbounded growth,
    // while actively touched signatures stay cached
    harness.compileSpy.mockClear();
    const tones: THREE.ToneMapping[] = [
      THREE.NoToneMapping,
      THREE.LinearToneMapping,
      THREE.ReinhardToneMapping,
      THREE.CineonToneMapping,
      THREE.ACESFilmicToneMapping,
      THREE.CustomToneMapping,
      THREE.AgXToneMapping,
      THREE.NeutralToneMapping,
    ];
    for (const tm of tones) {
      harness.renderer.toneMapping = tm;
      gate.beginFrame();
      harness.renderer.render(scene, camera);
    }
    // Now add a 9th distinct signature (different outputColorSpace) -> evicts the LRU (NoToneMapping)
    harness.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    harness.renderer.toneMapping = THREE.AgXToneMapping;
    gate.beginFrame();
    harness.renderer.render(scene, camera);

    // Most recently used AgXToneMapping + SRGBColorSpace is still cached (0 compiles)
    harness.compileSpy.mockClear();
    harness.renderer.outputColorSpace = THREE.SRGBColorSpace;
    harness.renderer.toneMapping = THREE.AgXToneMapping;
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);

    // Evicted oldest signature (NoToneMapping + SRGBColorSpace) compiles fresh once
    harness.renderer.toneMapping = THREE.NoToneMapping;
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(1);

    geo.dispose();
    mats.forEach((m) => m.dispose());
    harness.renderer.dispose();
  });

  it('registers materials warmed externally via renderer.compile() / compileAsync() and checks isProgramCompiled() before throttling (0 hides, 0 extra compiles)', async () => {
    const harness = createMockRenderer({ withCompileAsync: true, programsReadyInitially: true });
    const gate = installCompileGate(harness.renderer);
    gate.mode = 'hide';

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const geo = new THREE.BoxGeometry(1, 1, 1);

    // 1) Simulate Stage 2 preloader warmup calling renderer.compile(mesh, cam, scene) externally
    const warmedMeshes: THREE.Mesh[] = [];
    const warmedMats: THREE.MeshStandardMaterial[] = [];
    for (let i = 0; i < 12; i++) {
      // Give each material distinct defines so none share a dedup key — proves per-material warmup registration
      const m = new THREE.MeshStandardMaterial({ roughness: 0.4, metalness: 0.6 });
      m.defines = { WARM_VARIANT: i };
      const mesh = new THREE.Mesh(geo, m);
      scene.add(mesh);
      warmedMeshes.push(mesh);
      warmedMats.push(m);
      harness.renderer.compile(mesh, camera, scene);
    }

    harness.compileSpy.mockClear();
    harness.compiledBatches.length = 0;

    gate.beginFrame();
    harness.renderer.render(scene, camera);

    // Zero redundant compiles and zero hidden meshes on first live render
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(harness.drawnMeshes).toHaveLength(12);
    expect(gate.hidden).toBe(0);

    // 2) External renderer.compile() while KHR_parallel_shader_compile is still compiling (isReady === false),
    //    finishing before the first live render -> examine() checks isProgramCompiled() before throttling!
    harness.setProgramsReady(false);
    const asyncMat = new THREE.MeshStandardMaterial();
    asyncMat.defines = { ASYNC_WARM: 1 };
    const asyncMesh = new THREE.Mesh(geo, asyncMat);
    scene.add(asyncMesh);
    harness.renderer.compile(asyncMesh, camera, scene);

    // Parallel GPU thread finishes before ENGAGE render
    harness.setProgramsReady(true);
    harness.compileSpy.mockClear();

    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(harness.drawnMeshes).toHaveLength(13);
    expect(gate.hidden).toBe(0);

    // 3) Pre-existing compiled program in renderer.properties (e.g. drawn while gate.mode === 'off')
    //    is recognized immediately without throttling or hiding when gate.mode switches to 'hide'
    const precompiledMat = new THREE.MeshStandardMaterial();
    precompiledMat.defines = { PRE_GATE: 1 };
    const precompiledMesh = new THREE.Mesh(geo, precompiledMat);
    harness.properties.set(precompiledMat, {
      programs: new Map([['existing', { isReady: () => true }]]),
    });
    scene.add(precompiledMesh);

    harness.compileSpy.mockClear();
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(harness.drawnMeshes).toHaveLength(14);
    expect(gate.hidden).toBe(0);

    // 4) External compileAsync() registers warmed shaders upon Promise resolution
    const asyncGroup = new THREE.Group();
    const compileAsyncMat = new THREE.MeshStandardMaterial();
    compileAsyncMat.defines = { COMPILE_ASYNC_WARM: 1 };
    const compileAsyncMesh = new THREE.Mesh(geo, compileAsyncMat);
    asyncGroup.add(compileAsyncMesh);
    scene.add(asyncGroup);
    await harness.renderer.compileAsync(asyncGroup, camera, scene);

    harness.compileSpy.mockClear();
    gate.beginFrame();
    harness.renderer.render(scene, camera);
    expect(harness.compileSpy).toHaveBeenCalledTimes(0);
    expect(harness.drawnMeshes).toHaveLength(15);
    expect(gate.hidden).toBe(0);

    geo.dispose();
    warmedMats.forEach((m) => m.dispose());
    asyncMat.dispose();
    precompiledMat.dispose();
    compileAsyncMat.dispose();
    harness.renderer.dispose();
  });

  it('deduplicates 100 distinct ShaderMaterials sharing identical GLSL to compile ONCE in 1-2 frames, hashes 8 KB customProgramCacheKeys, and scopes general dedup per sceneSig', () => {
    const sharedVert = /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `;
    const sharedFrag = /* glsl */ `
      uniform vec3 uColor;
      varying vec2 vUv;
      void main() {
        gl_FragColor = vec4(uColor * vUv.x, 1.0);
      }
    `;

    // Case A: programsReadyInitially === true -> 100 identical ShaderMaterials compile ONCE and clear on Frame 1 with gate.hidden === 0
    const syncHarness = createMockRenderer({ withCompileAsync: false, programsReadyInitially: true });
    const syncGate = installCompileGate(syncHarness.renderer);
    syncGate.mode = 'hide';

    const worldScene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const sphereGeo = new THREE.SphereGeometry(1, 8, 8);
    const shaderMatsA: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < 100; i++) {
      const m = new THREE.ShaderMaterial({
        vertexShader: sharedVert,
        fragmentShader: sharedFrag,
        uniforms: { uColor: { value: new THREE.Color().setHSL(i / 100, 0.7, 0.5) } },
      });
      worldScene.add(new THREE.Mesh(sphereGeo, m));
      shaderMatsA.push(m);
    }

    syncGate.beginFrame();
    syncHarness.renderer.render(worldScene, camera);
    expect(syncHarness.compileSpy).toHaveBeenCalledTimes(1);
    expect(syncHarness.drawnMeshes).toHaveLength(100);
    expect(syncGate.hidden).toBe(0);

    // A 101st ShaderMaterial with DIFFERENT fragmentShader or defines MUST NOT alias and triggers its own compile
    syncHarness.compileSpy.mockClear();
    const diffShaderMat = new THREE.ShaderMaterial({
      vertexShader: sharedVert,
      fragmentShader: /* glsl */ `void main() { gl_FragColor = vec4(1.0, 0.0, 0.0, 1.0); }`,
    });
    expect(getMaterialProgramKey(shaderMatsA[0], undefined, 'sigA')).not.toBeNull();
    expect(getMaterialProgramKey(shaderMatsA[0], undefined, 'sigA')).toBe(
      getMaterialProgramKey(shaderMatsA[99], undefined, 'sigA'),
    );
    expect(getMaterialProgramKey(shaderMatsA[0], undefined, 'sigA')).not.toBe(
      getMaterialProgramKey(diffShaderMat, undefined, 'sigA'),
    );
    expect(getMaterialProgramKey(shaderMatsA[0], undefined, 'sigA')).not.toBe(
      getMaterialProgramKey(shaderMatsA[0], undefined, 'sigB'),
    );
    worldScene.add(new THREE.Mesh(sphereGeo, diffShaderMat));
    syncGate.beginFrame();
    syncHarness.renderer.render(worldScene, camera);
    expect(syncHarness.compileSpy).toHaveBeenCalledTimes(1);
    expect(syncHarness.drawnMeshes).toHaveLength(101);

    // Case B: KHR_parallel_shader_compile finishes on Frame 2 -> 100 ShaderMaterials compile ONCE on Frame 1, clear all 100 on Frame 2 (NEVER 2,000 hides!)
    const asyncHarness = createMockRenderer({ withCompileAsync: false, programsReadyInitially: false });
    const asyncGate = installCompileGate(asyncHarness.renderer);
    asyncGate.mode = 'hide';

    const asyncScene = new THREE.Scene();
    const shaderMatsB: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < 100; i++) {
      const m = new THREE.ShaderMaterial({
        vertexShader: sharedVert,
        fragmentShader: sharedFrag,
        uniforms: { uColor: { value: new THREE.Color(i) } },
      });
      asyncScene.add(new THREE.Mesh(sphereGeo, m));
      shaderMatsB.push(m);
    }

    // Frame 1: kicks off 1 compile; still compiling asynchronously -> 100 hidden once
    asyncGate.beginFrame();
    asyncHarness.renderer.render(asyncScene, camera);
    expect(asyncHarness.compileSpy).toHaveBeenCalledTimes(1);
    expect(asyncHarness.drawnMeshes).toHaveLength(0);
    expect(asyncGate.hidden).toBe(100);

    // Frame 2: parallel compile finishes -> all 100 promote & draw with ZERO extra compiles!
    asyncHarness.setProgramsReady(true);
    asyncHarness.compileSpy.mockClear();
    asyncGate.beginFrame();
    asyncHarness.renderer.render(asyncScene, camera);
    expect(asyncHarness.compileSpy).toHaveBeenCalledTimes(0);
    expect(asyncHarness.drawnMeshes).toHaveLength(100);
    expect(asyncGate.hidden).toBe(100); // 100 total (1 frame), NEVER 2,000!

    // Case C: 8 KB JetMaterials customProgramCacheKey strings are hashed/compacted cleanly without collisions
    const hugePrefix = 'function onBeforeCompile(shader) { /* ' + 'x'.repeat(8192) + ' */ }|';
    const jetMatA = new THREE.MeshStandardMaterial({ roughness: 0.3, metalness: 0.8 });
    const jetMatB = new THREE.MeshStandardMaterial({ roughness: 0.3, metalness: 0.8 });
    const jetMatDiff = new THREE.MeshStandardMaterial({ roughness: 0.3, metalness: 0.8 });
    jetMatA.customProgramCacheKey = () => `${hugePrefix}solaris-jet-materials-hull-v1-1`;
    jetMatB.customProgramCacheKey = () => `${hugePrefix}solaris-jet-materials-hull-v1-1`;
    jetMatDiff.customProgramCacheKey = () => `${hugePrefix}solaris-jet-materials-hull-v1-0`;

    const keyA = getMaterialProgramKey(jetMatA);
    const keyB = getMaterialProgramKey(jetMatB);
    const keyDiff = getMaterialProgramKey(jetMatDiff);
    expect(keyA).not.toBeNull();
    expect(keyA!.length).toBeLessThan(160);
    expect(keyA).toBe(keyB);
    expect(keyA).not.toBe(keyDiff);

    sphereGeo.dispose();
    shaderMatsA.forEach((m) => m.dispose());
    shaderMatsB.forEach((m) => m.dispose());
    diffShaderMat.dispose();
    jetMatA.dispose();
    jetMatB.dispose();
    jetMatDiff.dispose();
    syncHarness.renderer.dispose();
    asyncHarness.renderer.dispose();
  });

  it('never triggers a Frame-21 bulk dump across 50 uncompiled unique materials (both queued and externally stalled) and deduplicates shadow caster depth shaders', () => {
    const camera = new THREE.PerspectiveCamera();
    const geo = new THREE.BoxGeometry(1, 1, 1);

    // Case A: 50 unique uncompiled shaders arriving on Frame 1 while GPU reports isReady() === false
    const harnessA = createMockRenderer({ withCompileAsync: false, programsReadyInitially: false });
    const gateA = installCompileGate(harnessA.renderer);
    gateA.mode = 'hide';

    const sceneA = new THREE.Scene();
    const uniqueMatsA: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < 50; i++) {
      const m = new THREE.ShaderMaterial({
        vertexShader: 'void main() { gl_Position = vec4(0.0); }',
        fragmentShader: `void main() { gl_FragColor = vec4(${(i / 50).toFixed(4)}, 0.0, 0.0, 1.0); }`,
      });
      sceneA.add(new THREE.Mesh(geo, m));
      uniqueMatsA.push(m);
    }

    let prevDrawnA = 0;
    let maxSingleFrameReleaseA = 0;
    for (let frame = 1; frame <= 40; frame++) {
      harnessA.compiledBatches.length = 0;
      gateA.beginFrame();
      harnessA.renderer.render(sceneA, camera);

      for (const batch of harnessA.compiledBatches) {
        expect(batch.length).toBeLessThanOrEqual(MAX_FRESH_COMPILES_LIVE);
      }
      const newlyReleased = harnessA.drawnMeshes.length - prevDrawnA;
      expect(newlyReleased).toBeLessThanOrEqual(MAX_FRESH_COMPILES_LIVE);
      if (newlyReleased > maxSingleFrameReleaseA) maxSingleFrameReleaseA = newlyReleased;
      prevDrawnA = harnessA.drawnMeshes.length;
    }
    expect(maxSingleFrameReleaseA).toBeLessThanOrEqual(MAX_FRESH_COMPILES_LIVE);
    expect(prevDrawnA).toBe(50);

    // Case B: Worst-case lockstep — all 50 unique shaders already submitted externally on Frame 1
    // and ALL 50 stall at isReady() === false through Frame 21 -> Frame 21 releases at most MAX_FRESH_COMPILES_LIVE (4), NEVER 50!
    const harnessB = createMockRenderer({ withCompileAsync: false, programsReadyInitially: false });
    const gateB = installCompileGate(harnessB.renderer);
    gateB.mode = 'hide';

    const sceneB = new THREE.Scene();
    const uniqueMatsB: THREE.ShaderMaterial[] = [];
    for (let i = 0; i < 50; i++) {
      const m = new THREE.ShaderMaterial({
        vertexShader: 'void main() { gl_Position = vec4(0.0); }',
        fragmentShader: `void main() { gl_FragColor = vec4(0.0, ${(i / 50).toFixed(4)}, 0.0, 1.0); }`,
      });
      sceneB.add(new THREE.Mesh(geo, m));
      uniqueMatsB.push(m);
    }
    harnessB.renderer.compile(sceneB, camera, sceneB);

    let prevDrawnB = 0;
    for (let frame = 1; frame <= 35; frame++) {
      gateB.beginFrame();
      harnessB.renderer.render(sceneB, camera);
      const newlyReleased = harnessB.drawnMeshes.length - prevDrawnB;
      expect(newlyReleased).toBeLessThanOrEqual(MAX_FRESH_COMPILES_LIVE);
      if (frame === 21) {
        expect(harnessB.drawnMeshes.length).toBe(MAX_FRESH_COMPILES_LIVE);
      }
      prevDrawnB = harnessB.drawnMeshes.length;
    }
    expect(prevDrawnB).toBe(50);

    // Case C: 50 identical shadow-casting meshes deduplicate their depth shader so all 50 clear in 1 frame
    const harnessC = createMockRenderer({ withCompileAsync: false, programsReadyInitially: true });
    (harnessC.renderer.shadowMap as { enabled: boolean }).enabled = true;
    const gateC = installCompileGate(harnessC.renderer);
    gateC.mode = 'hide';

    const sceneC = new THREE.Scene();
    const dirLight = new THREE.DirectionalLight(0xffffff, 1);
    dirLight.castShadow = true;
    sceneC.add(dirLight);
    const casterMats: THREE.MeshStandardMaterial[] = [];
    for (let i = 0; i < 50; i++) {
      const m = new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.2 });
      const mesh = new THREE.Mesh(geo, m);
      mesh.castShadow = true;
      sceneC.add(mesh);
      casterMats.push(m);
    }

    gateC.beginFrame();
    harnessC.renderer.render(sceneC, camera);
    expect(harnessC.drawnMeshes).toHaveLength(50);
    expect(gateC.hidden).toBe(0);
    // Every compiled batch (materials + depth stand-in + light setup) stayed <= MAX_FRESH_COMPILES_LIVE
    for (const batch of harnessC.compiledBatches) {
      expect(batch.length).toBeLessThanOrEqual(MAX_FRESH_COMPILES_LIVE);
    }
    // Frame 2: zero compiles for all 50 shadow casters
    harnessC.compileSpy.mockClear();
    harnessC.compiledBatches.length = 0;
    gateC.beginFrame();
    harnessC.renderer.render(sceneC, camera);
    // Only the empty light-setup compileObjects([], ...) runs when shadowLight is enabled
    expect(harnessC.compiledBatches.every((b) => b.length === 0)).toBe(true);

    geo.dispose();
    uniqueMatsA.forEach((m) => m.dispose());
    uniqueMatsB.forEach((m) => m.dispose());
    casterMats.forEach((m) => m.dispose());
    harnessA.renderer.dispose();
    harnessB.renderer.dispose();
    harnessC.renderer.dispose();
  });
});
