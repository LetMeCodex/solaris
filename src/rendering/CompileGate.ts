import * as THREE from 'three';

/**
 * Nothing is drawn before it is on the GPU: its shaders compiled and its images uploaded.
 *
 * WebGL compiles a shader on first draw and the page waits for it: measured on the fly page,
 * ~120 programs (the jet, the 3D tiles, the cockpit, the cloud and lens passes) froze it for
 * 0.3-0.9 s at a time, and a big image uploaded inside a draw did the same (the jet's 4K maps, the
 * worlds' 8K ones). Here new things are found before each draw and asked for without waiting on
 * them: shaders created with `renderer.compile` (the driver compiles them on its own threads,
 * KHR_parallel_shader_compile, and `isReady()` says when), images uploaded a few milliseconds'
 * worth a frame. Until something is ready:
 *
 *  - 'hold' (behind a loading screen): the draw is skipped;
 *  - 'hide' (live): just that thing is left out of the draw (it appears a few frames later)
 *    instead of the whole page freezing. A full-screen pass cannot be left out: it is drawn.
 *
 * Also covered: the shadow map's depth shader for each new shadow caster, a scene's override
 * material (the cockpit's ambient-occlusion normals), and hidden objects (their shaders compile in
 * the background, so the cockpit's parts are ready before you first look at them).
 *
 * Only new things are prepared (a tile streaming in, the jet): preparing every material for every
 * draw cost ~20 ms a draw on the full scene. Only outermost draws are gated: compile() resets the
 * renderer's state, which a draw in progress needs.
 */
export type GateMode = 'off' | 'hold' | 'hide';

export interface CompileGate {
  mode: GateMode;
  /** Draws skipped ('hold') and objects left out of a draw ('hide') so far (diagnostics). */
  readonly skips: number;
  readonly hidden: number;
  /** Program-key signatures currently known to be compiled on this renderer (read-only view). */
  readonly compiledProgramKeys: ReadonlySet<string>;
  /** Call once a frame before drawing: the frame's allowance for uploading images. */
  beginFrame(uploadBudgetMs?: number, maxUploads?: number, maxPixels?: number): void;
  /** Whether this frame still has GPU upload headroom for an additional texture. */
  hasUploadBudget(estimatedPixels?: number): boolean;
  /** Upload one texture through the shared per-frame budget; returns true if uploaded now. */
  tryUploadTexture(texture: THREE.Texture): boolean;
  /**
   * Register a pre-compiled shader program signature (accepts either a Material with a non-empty
   * customProgramCacheKey() or a pre-computed signature string). Subsequent materials sharing
   * that exact signature bypass renderer.compile() and per-frame compile throttling.
   */
  markProgramKeyCompiled(matOrKey: THREE.Material | string, object?: THREE.Object3D): string | null;
  /** Check whether a Material or program signature string is already registered as compiled. */
  hasCompiledProgramKey(matOrKey: THREE.Material | string, object?: THREE.Object3D): boolean;
  /** Clear all cached material, object, caster, and compiled program-key state. */
  reset(): void;
}

type ProgramLike = { isReady(): boolean };
type Known = WeakMap<object, number>;
type KnownBySig = WeakMap<object, Map<string, Known>>;

interface SceneSigCache {
  seenMats: Known;
  warmedMats: Known;
  hiddenDone: Known;
  seenCasters: Known;
  warmedCasters: Known;
  programKeys: Set<string>;
  casterKeys: Set<string>;
}

interface UnscopedWarmRecord {
  version: number;
  baseSig: string;
}

interface CapturedCompileContext {
  effScene: THREE.Scene | null;
  sig: string | null;
  baseSig: string;
}

type MaterialLike = THREE.Material &
  Partial<THREE.MeshPhysicalMaterial> &
  Partial<THREE.MeshDepthMaterial> &
  Partial<THREE.PointsMaterial> &
  Partial<THREE.ShaderMaterial> & {
    flatShading?: boolean;
    fog?: boolean;
    specularMap?: THREE.Texture | null;
    matcap?: THREE.Texture | null;
    defines?: Record<string, unknown>;
    extensions?: Record<string, unknown>;
    glslVersion?: string | null;
    wireframe?: boolean;
    isRawShaderMaterial?: boolean;
  };

const MAX_HIDDEN_COMPILES_LIVE = 2;
export const MAX_FRESH_COMPILES_LIVE = 4;
const MAX_SIGS_PER_SCENE = 8;
const MAX_EXTERNAL_COMPILE_WALK = 4096;
const MAX_HASH_CACHE = 512;
const COMPACT_KEY_MAX_LEN = 128;

const stringHashCache = new Map<string, string>();
const fnHashCache = new WeakMap<object, string>();

/**
 * Fast, deterministic dual-32-bit FNV-1a hash + length digest with a small bounded cache.
 * Compacts 8 KB `onBeforeCompile` / GLSL shader strings into tiny collision-resistant keys.
 */
function hashString64(str: string): string {
  const cached = stringHashCache.get(str);
  if (cached !== undefined) return cached;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const digest = `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}_${str.length}`;
  if (stringHashCache.size >= MAX_HASH_CACHE) {
    stringHashCache.clear();
  }
  stringHashCache.set(str, digest);
  return digest;
}

function compactKeyString(str: string): string {
  return str.length > COMPACT_KEY_MAX_LEN ? `h:${hashString64(str)}` : str;
}

function getOnBeforeCompileTag(material: THREE.Material): string {
  const fn = material.onBeforeCompile;
  if (typeof fn !== 'function' || fn === THREE.Material.prototype.onBeforeCompile) {
    return 'obc0';
  }
  const cached = fnHashCache.get(fn);
  if (cached !== undefined) return cached;
  const tag = `obc:${hashString64(fn.toString())}`;
  fnHashCache.set(fn, tag);
  return tag;
}

function buildDefinesSignature(defines: Record<string, unknown> | undefined): string {
  if (!defines || typeof defines !== 'object') return '';
  const keys = Object.keys(defines).sort();
  if (keys.length === 0) return '';
  const raw = keys.map((k) => `${k}=${String(defines[k])}`).join(',');
  return '|' + compactKeyString(raw);
}

function buildExtensionsSignature(extensions: Record<string, unknown> | undefined): string {
  if (!extensions || typeof extensions !== 'object') return '';
  const active: string[] = [];
  for (const key of Object.keys(extensions).sort()) {
    if (extensions[key]) active.push(key);
  }
  return active.length > 0 ? active.join(',') : '';
}

function envSignature(env: THREE.Texture | null | undefined): string {
  if (!env) return 'env0';
  const img = env.image as { height?: number } | Array<{ height?: number } | null | undefined> | null | undefined;
  const h = Array.isArray(img) ? (img[0]?.height ?? 0) : (img?.height ?? 0);
  const isCube = (env as THREE.Texture & { isCubeTexture?: boolean }).isCubeTexture ? 1 : 0;
  return `env:${env.mapping}:${h}:${isCube}`;
}

function fogSignature(fog: THREE.Fog | THREE.FogExp2 | null | undefined): string {
  if (!fog) return 'fog0';
  return (fog as THREE.FogExp2).isFogExp2 ? 'fog2' : 'fog1';
}

function getObjectFlags(material: THREE.Material, object?: THREE.Object3D): number {
  if (!object) return 0;
  const m = material as MaterialLike;
  const inst = object as THREE.InstancedMesh;
  const mesh = object as THREE.Mesh & { isBatchedMesh?: boolean };
  const geo = mesh.geometry as THREE.BufferGeometry | undefined;
  const attrs = geo?.attributes;
  const morphAttrs = geo?.morphAttributes;
  return (
    (inst.isInstancedMesh ? 1 : 0) |
    ((object as THREE.SkinnedMesh).isSkinnedMesh ? 2 : 0) |
    (mesh.morphTargetInfluences?.length ? 4 : 0) |
    (inst.isInstancedMesh && inst.instanceColor ? 8 : 0) |
    (mesh.isBatchedMesh ? 16 : 0) |
    (attrs?.tangent && (m.normalMap || (m.anisotropy ?? 0) > 0) ? 32 : 0) |
    (material.vertexColors && attrs?.color?.itemSize === 4 ? 64 : 0) |
    (attrs?.uv1 ? 128 : 0) |
    (morphAttrs?.position?.length ? 256 : 0)
  );
}

function buildStandardVariantSignature(material: THREE.Material, object?: THREE.Object3D): string {
  const m = material as MaterialLike;
  const hasMap = m.map ? 1 : 0;
  const hasVertexColors = material.vertexColors ? 1 : 0;
  const transparent = material.transparent ? 1 : 0;
  const side = material.side ?? THREE.FrontSide;
  const flatShading = m.flatShading === true ? 1 : 0;
  const hasAlphaTest = (material.alphaTest ?? 0) > 0 ? 1 : 0;
  const extraMaps =
    (m.normalMap ? 1 : 0) |
    (m.roughnessMap ? 2 : 0) |
    (m.metalnessMap ? 4 : 0) |
    (m.emissiveMap ? 8 : 0) |
    (m.aoMap ? 16 : 0) |
    (m.alphaMap ? 32 : 0) |
    (m.bumpMap ? 64 : 0) |
    (m.displacementMap ? 128 : 0) |
    (m.envMap ? 256 : 0) |
    (m.lightMap ? 512 : 0) |
    (m.specularMap ? 1024 : 0) |
    (m.matcap ? 2048 : 0) |
    (m.clearcoatMap ? 4096 : 0) |
    (m.clearcoatNormalMap ? 8192 : 0) |
    (m.clearcoatRoughnessMap ? 16384 : 0) |
    (m.iridescenceMap ? 32768 : 0) |
    (m.iridescenceThicknessMap ? 65536 : 0) |
    (m.sheenColorMap ? 131072 : 0) |
    (m.sheenRoughnessMap ? 262144 : 0) |
    (m.transmissionMap ? 524288 : 0) |
    (m.thicknessMap ? 1048576 : 0) |
    (m.specularColorMap ? 2097152 : 0) |
    (m.specularIntensityMap ? 4194304 : 0) |
    (m.anisotropyMap ? 8388608 : 0);
  const extraFlags =
    ((m.clearcoat ?? 0) > 0 ? 1 : 0) |
    ((m.iridescence ?? 0) > 0 ? 2 : 0) |
    ((m.sheen ?? 0) > 0 ? 4 : 0) |
    ((m.transmission ?? 0) > 0 ? 8 : 0) |
    ((m.anisotropy ?? 0) > 0 ? 16 : 0) |
    ((m.dispersion ?? 0) > 0 ? 32 : 0) |
    (m.fog === false ? 64 : 0) |
    (material.toneMapped === false ? 128 : 0) |
    (material.dithering === true ? 256 : 0) |
    (material.premultipliedAlpha === true ? 512 : 0) |
    (material.alphaHash === true ? 1024 : 0) |
    (material.alphaToCoverage === true ? 2048 : 0) |
    (m.normalMapType === THREE.ObjectSpaceNormalMap ? 4096 : 0) |
    (m.sizeAttenuation === false ? 8192 : 0) |
    (material.clippingPlanes && material.clippingPlanes.length > 0 ? 16384 : 0) |
    (material.clipIntersection === true ? 32768 : 0) |
    (m.depthPacking === THREE.RGBADepthPacking ? 65536 : 0);
  const objFlags = getObjectFlags(material, object);
  const envPart = m.envMap ? `|${envSignature(m.envMap)}` : '';
  const mapCh = m.map?.channel ?? 0;
  const aoCh = m.aoMap?.channel ?? 0;
  const chPart = mapCh !== 0 || aoCh !== 0 ? `|ch${mapCh}_${aoCh}` : '';
  const definesSig = buildDefinesSignature(m.defines);
  return `m${hasMap}|vc${hasVertexColors}|t${transparent}|s${side}|f${flatShading}|a${hasAlphaTest}|e${extraMaps}|x${extraFlags}|o${objFlags}${envPart}${chPart}${definesSig}`;
}

function getExplicitCustomKey(material: THREE.Material): { hasOverride: boolean; key: string | null } {
  if (
    !material ||
    typeof material.customProgramCacheKey !== 'function' ||
    material.customProgramCacheKey === THREE.Material.prototype.customProgramCacheKey
  ) {
    return { hasOverride: false, key: null };
  }
  let customKey: string;
  try {
    customKey = material.customProgramCacheKey();
  } catch {
    return { hasOverride: true, key: null };
  }
  if (typeof customKey !== 'string') {
    return { hasOverride: true, key: null };
  }
  const trimmed = customKey.trim();
  if (trimmed.length === 0) {
    return { hasOverride: true, key: null };
  }
  return { hasOverride: true, key: compactKeyString(trimmed) };
}

/**
 * Compute a scene-scoped deduplication key covering explicit customProgramCacheKey overrides,
 * ShaderMaterial/RawShaderMaterial (hashed GLSL + defines + state), and built-in Three.js
 * materials (full define fingerprint + hashed onBeforeCompile).
 *
 * Returns `null` only if `material` is invalid or explicitly overrides `customProgramCacheKey()`
 * to return an empty/whitespace string (explicit opt-out).
 */
function getMaterialDedupKey(material: THREE.Material, object?: THREE.Object3D): string | null {
  if (!material) return null;
  const type = material.type || 'Material';
  const explicit = getExplicitCustomKey(material);
  if (explicit.hasOverride) {
    if (explicit.key === null) return null;
    return `ck|${type}|${explicit.key}|${buildStandardVariantSignature(material, object)}`;
  }

  const m = material as MaterialLike;
  if (m.isShaderMaterial || m.isRawShaderMaterial) {
    const vs = typeof m.vertexShader === 'string' ? m.vertexShader : '';
    const fs = typeof m.fragmentShader === 'string' ? m.fragmentShader : '';
    const vsHash = hashString64(vs);
    const fsHash = hashString64(fs);
    const definesSig = buildDefinesSignature(m.defines);
    const extSig = buildExtensionsSignature(m.extensions);
    const glslVer = m.glslVersion ?? '';
    const obcTag = getOnBeforeCompileTag(material);
    const shFlags =
      (material.transparent ? 1 : 0) |
      (m.fog === true ? 2 : 0) |
      (m.lights === true ? 4 : 0) |
      (m.clipping === true ? 8 : 0) |
      (material.toneMapped === false ? 16 : 0) |
      (m.wireframe === true ? 32 : 0) |
      (material.dithering === true ? 64 : 0) |
      (material.premultipliedAlpha === true ? 128 : 0) |
      ((material.alphaTest ?? 0) > 0 ? 256 : 0) |
      (material.vertexColors ? 512 : 0);
    const side = material.side ?? THREE.FrontSide;
    const objFlags = getObjectFlags(material, object);
    const extPart = extSig ? `|ex:${extSig}` : '';
    const verPart = glslVer ? `|gv:${glslVer}` : '';
    return `sh|${type}|${vsHash}:${fsHash}|${obcTag}|f${shFlags}|s${side}|o${objFlags}${extPart}${verPart}${definesSig}`;
  }

  const obcTag = getOnBeforeCompileTag(material);
  return `bi|${type}|${obcTag}|${buildStandardVariantSignature(material, object)}`;
}

function getDepthProgramKey(depthMat: THREE.MeshDepthMaterial, object?: THREE.Object3D): string {
  const flags =
    (depthMat.wireframe ? 1 : 0) |
    (depthMat.alphaMap ? 2 : 0) |
    ((depthMat.alphaTest ?? 0) > 0 ? 4 : 0) |
    (depthMat.map && ((depthMat.alphaTest ?? 0) > 0 || depthMat.alphaMap) ? 8 : 0) |
    (depthMat.clipShadows ? 16 : 0) |
    (depthMat.clippingPlanes && depthMat.clippingPlanes.length > 0 ? 32 : 0) |
    (depthMat.clipIntersection ? 64 : 0) |
    (depthMat.displacementMap ? 128 : 0);
  const side = depthMat.side ?? THREE.FrontSide;
  const objFlags = getObjectFlags(depthMat, object);
  return `depth|s${side}|f${flags}|o${objFlags}`;
}

/**
 * Compute a deterministic shader-program variant signature for a material.
 *
 * - Without `sceneSig` (global/scene-invariant mode): returns a compact variant signature ONLY for
 *   materials that explicitly declare a non-empty `customProgramCacheKey()` override (compacting
 *   strings > 128 chars via 64-bit FNV-1a hash), and `null` for ordinary default materials or
 *   empty/whitespace keys so global `compiledProgramKeys` never over-deduplicates across scenes.
 * - With `sceneSig` (scene-scoped mode): returns `${sceneSig}|<dedupKey>` covering explicit keys,
 *   `ShaderMaterial`/`RawShaderMaterial` (hashed GLSL + defines + state), and built-in PBR/Basic/
 *   Lambert/Phong materials (full define fingerprint + hashed `onBeforeCompile`), guaranteeing
 *   identical shaders compile once per scene signature while never aliasing different scenes.
 */
export function getMaterialProgramKey(
  material: THREE.Material,
  object?: THREE.Object3D,
  sceneSig?: string,
): string | null {
  if (!material) return null;
  if (typeof sceneSig === 'string' && sceneSig.length > 0) {
    const dedupKey = getMaterialDedupKey(material, object);
    return dedupKey !== null ? `${sceneSig}|${dedupKey}` : null;
  }
  const explicit = getExplicitCustomKey(material);
  if (!explicit.hasOverride || explicit.key === null) {
    return null;
  }
  const type = material.type || 'Material';
  return `${type}|${explicit.key}|${buildStandardVariantSignature(material, object)}`;
}

function hasValidTextureImage(t: THREE.Texture | null | undefined): t is THREE.Texture {
  if (!t) return false;
  if ((t as THREE.Texture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture === true) return false;
  const img = t.image as
    | {
        width?: number;
        height?: number;
        naturalWidth?: number;
        naturalHeight?: number;
        complete?: boolean;
        data?: ArrayLike<number> | null;
      }
    | Array<{ width?: number; height?: number; naturalWidth?: number; naturalHeight?: number; complete?: boolean } | null | undefined>
    | null
    | undefined;
  if (!img) return false;
  if (Array.isArray(img)) {
    if (img.length === 0) return false;
    return img.every((face) => {
      if (!face) return false;
      if ('complete' in face && face.complete === false) return false;
      const w = face.naturalWidth ?? face.width;
      const h = face.naturalHeight ?? face.height;
      return (w === undefined || w > 0) && (h === undefined || h > 0);
    });
  }
  if ('complete' in img && img.complete === false) return false;
  if ('data' in img) {
    if (!img.data || (typeof img.data.length === 'number' && img.data.length === 0)) return false;
    return (img.width ?? 0) > 0 && (img.height ?? 0) > 0;
  }
  if (typeof img.naturalWidth === 'number') {
    return img.naturalWidth > 0 && (img.naturalHeight ?? 0) > 0;
  }
  if (typeof img.width === 'number' || typeof img.height === 'number') {
    return (img.width ?? 0) > 0 && (img.height ?? 0) > 0;
  }
  return true;
}

function texturePixelCount(t: THREE.Texture): number {
  const img = t.image as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number } | undefined;
  const w = img?.width || img?.naturalWidth || 512;
  const h = img?.height || img?.naturalHeight || 512;
  return Math.max(1, w * h);
}

function isDescendantOf(node: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  let p = node.parent;
  while (p) {
    if (p === ancestor) return true;
    p = p.parent;
  }
  return false;
}

function resolveEffectiveScene(obj: THREE.Object3D, targetScene?: THREE.Scene | null): THREE.Scene | null {
  if (targetScene && (targetScene as THREE.Scene).isScene) return targetScene;
  if ((obj as THREE.Scene).isScene) return obj as THREE.Scene;
  let p = obj.parent;
  while (p) {
    if ((p as THREE.Scene).isScene) return p as THREE.Scene;
    p = p.parent;
  }
  return null;
}

export function installCompileGate(renderer: THREE.WebGLRenderer): CompileGate {
  const r = renderer;
  const draw = r.render.bind(r);
  // Track active compile()/compileAsync() calls so re-entrant renderer.render() passes (such as
  // PMREMGenerator running inside WebGLCubeUVMaps.get during compile) bypass CompileGate completely
  // instead of triggering a nested compile() that nulls Three.js's module-level currentRenderState.
  let compileDepth = 0;
  let internalCompile = false;
  // Without the extension a program reports ready at once: nothing is ever held back
  const parallel = r.extensions.has('KHR_parallel_shader_compile');
  const state = {
    mode: 'off' as GateMode,
    skips: 0,
    hidden: 0,
    depth: 0,
    uploadUntil: 0,
    uploads: 0,
    uploadedPixels: 0,
    maxUploads: 2,
    maxPixels: 4_500_000,
  };
  let contextLost = false;

  const compiledProgramKeys = new Set<string>();

  // Per-(scene, sig) atomic LRU caches (retained up to MAX_SIGS_PER_SCENE distinct signatures per
  // scene so alternating passes on the same scene never wipe each other's cache, and evicted
  // signatures cleanly drop seenMats, warmedMats, programKeys, and casterKeys together).
  let sceneCaches = new WeakMap<object, Map<string, SceneSigCache>>();
  let knownObjects: KnownBySig = new WeakMap();
  let unscopedWarmed = new WeakMap<THREE.Material, UnscopedWarmRecord>();
  // Persists across resetGateState() (WeakMap => zero leaks) so stale Three.js programs left in
  // renderer.properties from a different scene signature or pre-reset epoch are never blindly aliased.
  const materialHistory = new WeakMap<THREE.Material, boolean>();
  let drawnBefore = new WeakSet<THREE.Object3D>();
  let casterDrawnBefore = new WeakSet<THREE.Object3D>();
  let heldFor = new WeakMap<THREE.Object3D, number>();
  let tries = new WeakMap<THREE.Material, number>();

  const resetGateState = (): void => {
    compileDepth = 0;
    internalCompile = false;
    state.depth = 0;
    state.uploadUntil = 0;
    compiledProgramKeys.clear();
    sceneCaches = new WeakMap();
    knownObjects = new WeakMap();
    unscopedWarmed = new WeakMap();
    drawnBefore = new WeakSet<THREE.Object3D>();
    casterDrawnBefore = new WeakSet<THREE.Object3D>();
    heldFor = new WeakMap<THREE.Object3D, number>();
    tries = new WeakMap<THREE.Material, number>();
  };

  const getSceneSigCache = (scene: object, sig: string): SceneSigCache => {
    let bySig = sceneCaches.get(scene);
    if (!bySig) {
      bySig = new Map<string, SceneSigCache>();
      sceneCaches.set(scene, bySig);
    }
    let entry = bySig.get(sig);
    if (entry) {
      // Refresh LRU order so actively alternating passes never get evicted
      if (bySig.size > 1) {
        bySig.delete(sig);
        bySig.set(sig, entry);
      }
      return entry;
    }
    if (bySig.size >= MAX_SIGS_PER_SCENE) {
      const oldest = bySig.keys().next().value;
      if (oldest !== undefined) bySig.delete(oldest);
    }
    entry = {
      seenMats: new WeakMap(),
      warmedMats: new WeakMap(),
      hiddenDone: new WeakMap(),
      seenCasters: new WeakMap(),
      warmedCasters: new WeakMap(),
      programKeys: new Set<string>(),
      casterKeys: new Set<string>(),
    };
    bySig.set(sig, entry);
    return entry;
  };

  const setFor = (map: KnownBySig, key: object, sig: string): Known => {
    let bySig = map.get(key);
    if (!bySig) {
      bySig = new Map<string, Known>();
      map.set(key, bySig);
    }
    let s = bySig.get(sig);
    if (s) {
      if (bySig.size > 1) {
        bySig.delete(sig);
        bySig.set(sig, s);
      }
      return s;
    }
    if (bySig.size >= MAX_SIGS_PER_SCENE) {
      const oldest = bySig.keys().next().value;
      if (oldest !== undefined) bySig.delete(oldest);
    }
    s = new WeakMap();
    bySig.set(sig, s);
    return s;
  };

  const drawable = (o: THREE.Object3D): boolean => {
    const x = o as THREE.Object3D & { isMesh?: boolean; isPoints?: boolean; isLine?: boolean; isSprite?: boolean };
    return !!(x.isMesh || x.isPoints || x.isLine || x.isSprite);
  };
  const materialsOf = (o: THREE.Object3D): THREE.Material[] => {
    const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
    return !m ? [] : Array.isArray(m) ? m : [m];
  };
  const texturesOf = (m: THREE.Material): THREE.Texture[] => {
    const out: THREE.Texture[] = [];
    const rec = m as unknown as Record<string, unknown>;
    for (const key in rec) {
      const v = rec[key];
      if (v instanceof THREE.Texture) out.push(v);
    }
    const uniforms = (m as THREE.ShaderMaterial).uniforms;
    if (uniforms) {
      for (const u of Object.values(uniforms)) {
        const v = u?.value as unknown;
        if (v instanceof THREE.Texture) out.push(v);
        else if (Array.isArray(v)) for (const x of v) if (x instanceof THREE.Texture) out.push(x);
      }
    }
    return out;
  };
  // Render-target textures are drawn, not uploaded; empty/incomplete images or version 0 have nothing
  // valid to upload yet (calling initTexture on them logs Three.js warnings).
  // Only a first upload is waited for: a texture already on the GPU and changed since (a canvas
  // or a sky table redrawn every frame) is an update, and waiting on it held its object back for
  // good (the look-up view's sky stayed hidden: a black sky by day)
  const isUploaded = (t: THREE.Texture): boolean =>
    !hasValidTextureImage(t) ||
    t.version === 0 ||
    (r.properties.get(t) as { __version?: number } | undefined)?.__version !== undefined;

  const isProgramCompiled = (m: THREE.Material): boolean => {
    const props = r.properties.get(m) as
      | {
          __version?: number;
          programs?: Map<string, ProgramLike | undefined>;
          currentProgram?: ProgramLike;
        }
      | undefined;
    if (!props) return false;
    if (props.__version !== undefined && props.__version !== m.version) return false;
    const progs = props.programs;
    if (progs && progs.size > 0) {
      let hasAny = false;
      for (const p of progs.values()) {
        if (!p) continue;
        hasAny = true;
        if (typeof p.isReady === 'function' && !p.isReady()) return false;
      }
      if (hasAny) return true;
    }
    const cur = props.currentProgram;
    if (cur) {
      return typeof cur.isReady === 'function' ? cur.isReady() : true;
    }
    return false;
  };

  // A material that never reports ready (a driver quirk) must not hold the page forever: after
  // ~300 looks (5 s at 60 fps) it is let through and three.js compiles it as it always did
  const bumpProgramTries = (m: THREE.Material): boolean => {
    const n = (tries.get(m) ?? 0) + 1;
    tries.set(m, n);
    return n > 300;
  };
  const programsReady = (m: THREE.Material): boolean => isProgramCompiled(m) || bumpProgramTries(m);

  const captureCompileContext = (
    obj: THREE.Object3D,
    camera: THREE.Camera,
    targetScene?: THREE.Scene | null,
  ): CapturedCompileContext => {
    const baseSig = `${r.getRenderTarget() === null ? 's' : 't'}:${r.toneMapping}:${r.outputColorSpace}`;
    const effScene = resolveEffectiveScene(obj, targetScene);
    if (!effScene || !camera) {
      return { effScene: null, sig: null, baseSig };
    }
    const lights: string[] = [];
    const walkLights = (node: THREE.Object3D, shown: boolean): void => {
      const vis = shown && node.visible;
      if (!vis) return;
      if ((node as THREE.Light).isLight && node.layers.test(camera.layers)) {
        lights.push(node.castShadow ? `${node.type}+shadow` : node.type);
      }
      const kids = node.children;
      for (let i = 0; i < kids.length; i++) walkLights(kids[i], true);
    };
    walkLights(effScene, true);
    if (obj !== effScene && !isDescendantOf(obj, effScene)) {
      walkLights(obj, true);
    }
    const sig = `${envSignature(effScene.environment)}:${fogSignature(effScene.fog)}:${baseSig}:${lights.sort().join('|')}`;
    return { effScene, sig, baseSig };
  };

  /**
   * Bounded traversal after an external `renderer.compile()` / `renderer.compileAsync()` succeeds:
   * teaches CompileGate immediately which materials and shader program signatures are already warm.
   */
  const recordExternalCompile = (obj: THREE.Object3D, ctx: CapturedCompileContext): void => {
    if (contextLost || !obj) return;
    const cache = ctx.effScene && ctx.sig !== null ? getSceneSigCache(ctx.effScene, ctx.sig) : null;
    const stack: THREE.Object3D[] = [obj];
    let visited = 0;
    while (stack.length > 0 && visited < MAX_EXTERNAL_COMPILE_WALK) {
      const o = stack.pop()!;
      visited++;
      if (drawable(o)) {
        for (const m of materialsOf(o)) {
          materialHistory.set(m, true);
          if (cache) {
            cache.warmedMats.set(m, m.version);
          } else {
            unscopedWarmed.set(m, { version: m.version, baseSig: ctx.baseSig });
          }
          if (isProgramCompiled(m)) {
            const progKey = getMaterialProgramKey(m, o);
            if (progKey !== null) compiledProgramKeys.add(progKey);
            if (cache) {
              const dedupKey = getMaterialDedupKey(m, o);
              if (dedupKey !== null) cache.programKeys.add(dedupKey);
              if (texturesOf(m).every(isUploaded)) {
                cache.seenMats.set(m, m.version);
              }
            }
          }
        }
      }
      const kids = o.children;
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i]);
      }
    }
  };

  if (typeof r.compile === 'function') {
    const origCompile = r.compile.bind(r);
    r.compile = (scene: THREE.Object3D, camera: THREE.Camera, targetScene?: THREE.Scene | null) => {
      const external = !internalCompile;
      compileDepth++;
      try {
        const res = origCompile(scene, camera, targetScene);
        if (external && !contextLost) {
          recordExternalCompile(scene, captureCompileContext(scene, camera, targetScene));
        }
        return res;
      } finally {
        compileDepth = Math.max(0, compileDepth - 1);
      }
    };
  }
  if (typeof r.compileAsync === 'function') {
    const origCompileAsync = r.compileAsync.bind(r);
    r.compileAsync = (scene: THREE.Object3D, camera: THREE.Camera, targetScene?: THREE.Scene | null) => {
      const external = !internalCompile;
      const capturedCtx = external ? captureCompileContext(scene, camera, targetScene) : null;
      compileDepth++;
      let promise: Promise<THREE.Object3D>;
      try {
        promise = origCompileAsync(scene, camera, targetScene);
      } finally {
        compileDepth = Math.max(0, compileDepth - 1);
      }
      if (external && capturedCtx && promise && typeof promise.then === 'function') {
        return promise.then((res) => {
          if (!contextLost) {
            recordExternalCompile(scene, capturedCtx);
          }
          return res;
        });
      }
      return promise;
    };
  }

  const canvas = r.domElement;
  const onContextLost = (e: Event): void => {
    e.preventDefault();
    contextLost = true;
    resetGateState();
  };
  const onContextRestored = (): void => {
    contextLost = false;
    resetGateState();
  };
  if (canvas?.addEventListener) {
    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);
    const origDispose = r.dispose.bind(r);
    r.dispose = (): void => {
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      resetGateState();
      origDispose();
    };
  } else if (typeof r.dispose === 'function') {
    const origDispose = r.dispose.bind(r);
    r.dispose = (): void => {
      resetGateState();
      origDispose();
    };
  }

  // compile() walks its first argument for materials: handed just these objects this way
  let batch: THREE.Object3D[] = [];
  const subset = {
    traverse: (cb: (o: THREE.Object3D) => void) => batch.forEach(cb),
    traverseVisible: (cb: (o: THREE.Object3D) => void) => batch.forEach(cb),
  } as unknown as THREE.Scene;
  const compileObjects = (objects: THREE.Object3D[], scene: THREE.Scene, camera: THREE.Camera, evenIfNone = false): void => {
    if (objects.length === 0 && !evenIfNone) return;
    batch = objects;
    internalCompile = true;
    try {
      r.compile(subset, camera, scene);
    } finally {
      internalCompile = false;
      batch = [];
    }
  };

  const canUpload = (pixels: number): boolean => {
    if (state.uploads === 0) return true;
    if (performance.now() > state.uploadUntil) return false;
    if (state.uploads >= state.maxUploads) return false;
    if (state.uploadedPixels + pixels > state.maxPixels) return false;
    return true;
  };
  /** Upload what the material shows, within the frame's allowance; true once all are up. */
  const uploadFor = (m: THREE.Material): boolean => {
    for (const t of texturesOf(m)) {
      if (isUploaded(t)) continue;
      const px = texturePixelCount(t);
      if (!canUpload(px)) return false;
      r.initTexture(t);
      state.uploads++;
      state.uploadedPixels += px;
    }
    return true;
  };

  // The shadow map's depth material as three.js sets it up for each caster (WebGLShadowMap
  // .getDepthMaterial copies these from the caster's own material, and they change the shader:
  // a textured caster's depth shader samples its map). Same parameters, same program
  const depthStandIns = new WeakMap<THREE.Material, THREE.MeshDepthMaterial>();
  const shadowSideOf = (m: THREE.Material): THREE.Side =>
    m.shadowSide !== null && m.shadowSide !== undefined ? m.shadowSide : m.side === THREE.FrontSide ? THREE.BackSide : m.side === THREE.BackSide ? THREE.FrontSide : THREE.DoubleSide;
  const depthFor = (m: THREE.Material): THREE.MeshDepthMaterial => {
    let d = depthStandIns.get(m);
    if (!d) {
      d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
      depthStandIns.set(m, d);
    }
    const src = m as THREE.Material & Partial<THREE.MeshStandardMaterial>;
    d.side = shadowSideOf(m);
    d.wireframe = src.wireframe ?? false;
    d.alphaMap = src.alphaMap ?? null;
    d.alphaTest = m.alphaTest;
    d.map = src.map ?? null;
    d.clipShadows = m.clipShadows;
    d.clippingPlanes = m.clippingPlanes;
    d.clipIntersection = m.clipIntersection;
    d.displacementMap = src.displacementMap ?? null;
    d.displacementScale = src.displacementScale ?? 1;
    d.displacementBias = src.displacementBias ?? 0;
    return d;
  };
  /** Compile `objects` each with a stand-in material, then put theirs back; the stand-ins used. */
  const compileAs = <T extends THREE.Material>(
    objects: THREE.Object3D[],
    standIn: (o: THREE.Object3D) => T,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ): Map<THREE.Object3D, T> => {
    const saved = objects.map((o) => (o as THREE.Mesh).material);
    const used = new Map<THREE.Object3D, T>();
    objects.forEach((o) => {
      const s = standIn(o);
      used.set(o, s);
      (o as THREE.Mesh).material = s;
    });
    try {
      compileObjects(objects, scene, camera);
    } finally {
      objects.forEach((o, i) => ((o as THREE.Mesh).material = saved[i]));
    }
    return used;
  };

  interface Verdict {
    /** Everything visible is ready. */
    ok: boolean;
    /** Visible things not ready yet (left out in 'hide' mode). */
    notReady: THREE.Object3D[];
    /** Subset of `notReady` still queued behind per-frame compile throttling (not yet submitted). */
    deferred: Set<THREE.Object3D>;
    /** Shadow casters whose depth shader is not ready yet. */
    castersNotReady: THREE.Object3D[];
    /** A shadow-casting light is in the scene. */
    shadowLight: boolean;
    /** Everything shown in this draw. */
    shown: THREE.Object3D[];
  }

  // How many draws an already-submitted object may be held back before forced release
  const MAX_HELD = 20;

  const examine = (scene: THREE.Scene, camera: THREE.Camera): Verdict => {
    const override = scene.isScene ? scene.overrideMaterial : null;
    // One walk, knowing what is shown (a hidden parent hides its children); the lights counted, as
    // their number by kind is part of every lit shader
    const shownDrawables: THREE.Object3D[] = [];
    const hiddenDrawables: THREE.Object3D[] = [];
    let shadowLight = false;
    const lights: string[] = [];
    const walk = (o: THREE.Object3D, shown: boolean): void => {
      const vis = shown && o.visible;
      if (vis && (o as THREE.Light).isLight && o.layers.test(camera.layers)) {
        lights.push(o.castShadow ? `${o.type}+shadow` : o.type);
        if (o.castShadow) shadowLight = true;
      }
      if (drawable(o)) (vis ? shownDrawables : hiddenDrawables).push(o);
      const kids = o.children;
      for (let i = 0; i < kids.length; i++) walk(kids[i], vis);
    };
    walk(scene, true);

    const baseSig = `${r.getRenderTarget() === null ? 's' : 't'}:${r.toneMapping}:${r.outputColorSpace}`;
    const sig = `${envSignature(scene.environment)}:${fogSignature(scene.fog)}:${baseSig}:${lights.sort().join('|')}`;
    const cache = getSceneSigCache(scene, sig);
    const seenMats = cache.seenMats;
    const warmedMats = cache.warmedMats;
    const hiddenDone = cache.hiddenDone;
    const seenCasters = cache.seenCasters;
    const warmedCasters = cache.warmedCasters;
    const sigKeys = cache.programKeys;
    const casterKeys = cache.casterKeys;
    const seenObjs = override ? setFor(knownObjects, override, `${sig}:${override.version}`) : null;

    const fresh: THREE.Object3D[] = [];
    const freshHidden: THREE.Object3D[] = [];
    const casters: THREE.Object3D[] = [];
    const notReady: THREE.Object3D[] = [];
    const deferred = new Set<THREE.Object3D>();
    const castersNotReady: THREE.Object3D[] = [];

    let promotedCompiledKey = false;

    const recordCompiledKey = (m: THREE.Material, o: THREE.Object3D): boolean => {
      let added = false;
      const progKey = getMaterialProgramKey(m, o);
      if (progKey !== null && !compiledProgramKeys.has(progKey)) {
        compiledProgramKeys.add(progKey);
        added = true;
      }
      const dedupKey = getMaterialDedupKey(m, o);
      if (dedupKey !== null && !sigKeys.has(dedupKey)) {
        sigKeys.add(dedupKey);
        added = true;
      }
      return added;
    };

    const hasKnownCompiledKey = (m: THREE.Material, o: THREE.Object3D): boolean => {
      const progKey = getMaterialProgramKey(m, o);
      if (progKey !== null && compiledProgramKeys.has(progKey)) return true;
      const dedupKey = getMaterialDedupKey(m, o);
      if (dedupKey !== null && sigKeys.has(dedupKey)) return true;
      return false;
    };

    const isUnscopedWarmedMatch = (m: THREE.Material): boolean => {
      const uw = unscopedWarmed.get(m);
      if (!uw || uw.version !== m.version || uw.baseSig !== baseSig) return false;
      const sm = m as MaterialLike;
      if (sm.isShaderMaterial || sm.isRawShaderMaterial) {
        return !sm.lights && (!sm.fog || !scene.fog);
      }
      return !scene.environment && !scene.fog && lights.length === 0;
    };

    for (const o of shownDrawables) {
      if (seenObjs) {
        if (!seenObjs.has(o)) fresh.push(o);
      } else {
        const mats = materialsOf(o);
        let needsCompile = false;
        let waitingReady = false;
        for (const m of mats) {
          if (seenMats.get(m) === m.version) continue;

          // Fast path 1: exact shader program key is already compiled (global explicit key or
          // scene-scoped dedup key). Skip renderer.compile() and bypass MAX_FRESH_COMPILES_LIVE.
          if (hasKnownCompiledKey(m, o)) {
            materialHistory.set(m, true);
            if (uploadFor(m)) seenMats.set(m, m.version);
            else waitingReady = true;
            continue;
          }

          // Fast path 2: check Three.js's compiled WebGL program BEFORE throttling into `fresh`!
          // Covers materials warmed externally via renderer.compile() / compileAsync() or compiled
          // prior to gate activation while refusing to falsely alias stale programs from other sigs.
          const wasWarmedForSig = warmedMats.get(m) === m.version || isUnscopedWarmedMatch(m);
          const neverTrackedBefore = !materialHistory.has(m);
          if ((wasWarmedForSig || neverTrackedBefore) && isProgramCompiled(m)) {
            materialHistory.set(m, true);
            warmedMats.set(m, m.version);
            if (recordCompiledKey(m, o)) promotedCompiledKey = true;
            if (uploadFor(m)) seenMats.set(m, m.version);
            else waitingReady = true;
            continue;
          }

          // Fast path 3: compilation was already kicked off for this exact (scene, sig) and is
          // compiling asynchronously on GPU threads — wait without re-calling compile() or starving fresh.
          if (wasWarmedForSig) {
            if (bumpProgramTries(m)) {
              if (uploadFor(m)) seenMats.set(m, m.version);
              else waitingReady = true;
            } else {
              waitingReady = true;
            }
            continue;
          }

          needsCompile = true;
        }
        if (needsCompile) fresh.push(o);
        else if (waitingReady) notReady.push(o);
      }
      const own = (o as THREE.Mesh).material;
      if (o.castShadow && (o as THREE.Mesh).isMesh && own && !Array.isArray(own) && seenCasters.get(o) !== (own as THREE.Material).version) {
        casters.push(o);
      }
    }

    // Order-independent promotion: if a warmed material later in the walk just finished compiling
    // and added its dedup key, promote any earlier `fresh` meshes sharing that exact program now.
    if (!override && promotedCompiledKey && fresh.length > 0) {
      let write = 0;
      for (let i = 0; i < fresh.length; i++) {
        const o = fresh[i];
        let needsCompile = false;
        let waitingReady = false;
        for (const m of materialsOf(o)) {
          if (seenMats.get(m) === m.version) continue;
          if (hasKnownCompiledKey(m, o)) {
            materialHistory.set(m, true);
            if (uploadFor(m)) seenMats.set(m, m.version);
            else waitingReady = true;
          } else {
            needsCompile = true;
          }
        }
        if (needsCompile) fresh[write++] = o;
        else if (waitingReady) notReady.push(o);
      }
      fresh.length = write;
    }

    if (!override) {
      for (const o of hiddenDrawables) {
        if (
          materialsOf(o).some((m) => {
            if (seenMats.get(m) === m.version || hiddenDone.get(m) === m.version) return false;
            if (hasKnownCompiledKey(m, o)) {
              hiddenDone.set(m, m.version);
              return false;
            }
            const wasWarmedForSig = warmedMats.get(m) === m.version || isUnscopedWarmedMatch(m);
            const neverTrackedBefore = !materialHistory.has(m);
            if ((wasWarmedForSig || neverTrackedBefore) && isProgramCompiled(m)) {
              materialHistory.set(m, true);
              warmedMats.set(m, m.version);
              recordCompiledKey(m, o);
              hiddenDone.set(m, m.version);
              return false;
            }
            if (wasWarmedForSig) return false;
            return true;
          })
        ) {
          freshHidden.push(o);
        }
      }
    }

    const compileStartMs = performance.now();
    // Hidden things: compile in small per-frame batches while live so background meshes never hitch
    if (freshHidden.length > 0) {
      let hiddenBatch = freshHidden;
      if (state.mode === 'hide' && freshHidden.length > MAX_HIDDEN_COMPILES_LIVE) {
        const picked: THREE.Object3D[] = [];
        const skipped: THREE.Object3D[] = [];
        const pickedKeys = new Set<string>();
        for (const o of freshHidden) {
          if (picked.length < MAX_HIDDEN_COMPILES_LIVE) {
            const mats = materialsOf(o);
            const firstKey = mats.length === 1 ? getMaterialDedupKey(mats[0], o) : null;
            if (firstKey === null || !pickedKeys.has(firstKey)) {
              if (firstKey !== null) pickedKeys.add(firstKey);
              picked.push(o);
              continue;
            }
          }
          skipped.push(o);
        }
        let spillIdx = 0;
        while (picked.length < MAX_HIDDEN_COMPILES_LIVE && spillIdx < skipped.length) {
          picked.push(skipped[spillIdx++]);
        }
        hiddenBatch = picked;
      }
      compileObjects(hiddenBatch, scene, camera);
      for (const o of hiddenBatch) {
        for (const m of materialsOf(o)) {
          materialHistory.set(m, true);
          warmedMats.set(m, m.version);
          hiddenDone.set(m, m.version);
          if (isProgramCompiled(m)) {
            recordCompiledKey(m, o);
          }
        }
      }
    }

    if (fresh.length > 0) {
      if (override && seenObjs) {
        compileAs(fresh, () => override, scene, camera);
        if (programsReady(override)) fresh.forEach((o) => seenObjs.set(o, 1));
        else notReady.push(...fresh);
      } else {
        // Strictly cap per-frame shader compiles in live flight so streaming genuinely new shaders
        // never triggers a frame spike; prioritize coverage tiles and distinct program signatures first.
        let compileBatch = fresh;
        let deferredFresh: THREE.Object3D[] = [];
        if (state.mode === 'hide' && fresh.length > MAX_FRESH_COMPILES_LIVE) {
          const priority: THREE.Object3D[] = [];
          const normal: THREE.Object3D[] = [];
          for (const o of fresh) {
            if (o.userData.solarisKeepCoverage === true) priority.push(o);
            else normal.push(o);
          }
          const ordered = priority.length > 0 ? priority.concat(normal) : fresh;
          const picked: THREE.Object3D[] = [];
          const skipped: THREE.Object3D[] = [];
          const pickedKeys = new Set<string>();
          for (const o of ordered) {
            if (picked.length < MAX_FRESH_COMPILES_LIVE) {
              const mats = materialsOf(o);
              const firstKey = mats.length === 1 ? getMaterialDedupKey(mats[0], o) : null;
              if (firstKey === null || !pickedKeys.has(firstKey)) {
                if (firstKey !== null) pickedKeys.add(firstKey);
                picked.push(o);
                continue;
              }
            }
            skipped.push(o);
          }
          let spillIdx = 0;
          while (picked.length < MAX_FRESH_COMPILES_LIVE && spillIdx < skipped.length) {
            picked.push(skipped[spillIdx++]);
          }
          compileBatch = picked;
          deferredFresh = spillIdx > 0 ? skipped.slice(spillIdx) : skipped;
        }
        compileObjects(compileBatch, scene, camera);
        let addedCompiledKey = false;
        for (const o of compileBatch) {
          let ready = true;
          for (const m of materialsOf(o)) {
            if (seenMats.get(m) === m.version) continue;
            materialHistory.set(m, true);
            warmedMats.set(m, m.version);
            let shaderReady = hasKnownCompiledKey(m, o);
            if (!shaderReady) {
              if (isProgramCompiled(m)) {
                shaderReady = true;
                if (recordCompiledKey(m, o)) {
                  addedCompiledKey = true;
                }
              } else {
                shaderReady = bumpProgramTries(m);
              }
            }
            if (shaderReady && uploadFor(m)) seenMats.set(m, m.version);
            else ready = false;
          }
          if (!ready) notReady.push(o);
        }
        if (deferredFresh.length > 0) {
          if (addedCompiledKey) {
            for (const o of deferredFresh) {
              let ready = true;
              for (const m of materialsOf(o)) {
                if (seenMats.get(m) === m.version) continue;
                if (hasKnownCompiledKey(m, o)) {
                  materialHistory.set(m, true);
                  if (uploadFor(m)) seenMats.set(m, m.version);
                  else ready = false;
                } else {
                  ready = false;
                }
              }
              if (!ready) {
                notReady.push(o);
                deferred.add(o);
              }
            }
          } else {
            for (const o of deferredFresh) {
              notReady.push(o);
              deferred.add(o);
            }
          }
        }
      }
    }

    if (shadowLight && r.shadowMap.enabled && casters.length > 0) {
      const freshCasters: THREE.Object3D[] = [];
      let promotedCasterKey = false;
      for (const o of casters) {
        const own = materialsOf(o)[0];
        if (!own) continue;
        const d = depthFor(own);
        const dk = getDepthProgramKey(d, o);
        if (casterKeys.has(dk)) {
          seenCasters.set(o, own.version);
          continue;
        }
        if (warmedCasters.get(o) === own.version) {
          if (isProgramCompiled(d)) {
            casterKeys.add(dk);
            promotedCasterKey = true;
            seenCasters.set(o, own.version);
          } else if (bumpProgramTries(d)) {
            seenCasters.set(o, own.version);
          } else {
            castersNotReady.push(o);
          }
          continue;
        }
        freshCasters.push(o);
      }
      if (promotedCasterKey && freshCasters.length > 0) {
        let write = 0;
        for (let i = 0; i < freshCasters.length; i++) {
          const o = freshCasters[i];
          const own = materialsOf(o)[0];
          const dk = getDepthProgramKey(depthFor(own), o);
          if (casterKeys.has(dk)) seenCasters.set(o, own.version);
          else freshCasters[write++] = o;
        }
        freshCasters.length = write;
      }
      if (freshCasters.length > 0) {
        if (state.mode === 'hide' && performance.now() - compileStartMs > 4) {
          castersNotReady.push(...freshCasters);
        } else {
          let casterBatch = freshCasters;
          let deferredCasters: THREE.Object3D[] = [];
          if (state.mode === 'hide' && freshCasters.length > MAX_FRESH_COMPILES_LIVE) {
            const picked: THREE.Object3D[] = [];
            const skipped: THREE.Object3D[] = [];
            const pickedKeys = new Set<string>();
            for (const o of freshCasters) {
              if (picked.length < MAX_FRESH_COMPILES_LIVE) {
                const dk = getDepthProgramKey(depthFor(materialsOf(o)[0]), o);
                if (!pickedKeys.has(dk)) {
                  pickedKeys.add(dk);
                  picked.push(o);
                  continue;
                }
              }
              skipped.push(o);
            }
            let spillIdx = 0;
            while (picked.length < MAX_FRESH_COMPILES_LIVE && spillIdx < skipped.length) {
              picked.push(skipped[spillIdx++]);
            }
            casterBatch = picked;
            deferredCasters = spillIdx > 0 ? skipped.slice(spillIdx) : skipped;
          }
          const used = compileAs(casterBatch, (o) => depthFor(materialsOf(o)[0]), scene, camera);
          let addedCasterKey = false;
          for (const o of casterBatch) {
            const own = materialsOf(o)[0];
            const d = used.get(o);
            warmedCasters.set(o, own.version);
            if (d && isProgramCompiled(d)) {
              casterKeys.add(getDepthProgramKey(d, o));
              addedCasterKey = true;
              seenCasters.set(o, own.version);
            } else if (d && bumpProgramTries(d)) {
              seenCasters.set(o, own.version);
            } else {
              castersNotReady.push(o);
            }
          }
          if (deferredCasters.length > 0) {
            if (addedCasterKey) {
              for (const o of deferredCasters) {
                const own = materialsOf(o)[0];
                const dk = getDepthProgramKey(depthFor(own), o);
                if (casterKeys.has(dk)) seenCasters.set(o, own.version);
                else castersNotReady.push(o);
              }
            } else {
              castersNotReady.push(...deferredCasters);
            }
          }
        }
      }
    }

    return {
      ok: notReady.length === 0 && castersNotReady.length === 0,
      notReady,
      deferred,
      castersNotReady,
      shadowLight,
      shown: shownDrawables,
    };
  };

  r.render = (scene: THREE.Object3D, camera: THREE.Camera): void => {
    if (contextLost || r.getContext?.()?.isContextLost?.()) return;
    if (compileDepth > 0 || state.mode === 'off' || !parallel || state.depth > 0) {
      state.depth++;
      try {
        draw(scene, camera);
      } finally {
        state.depth--;
      }
      return;
    }
    let v: Verdict;
    try {
      v = examine(scene as THREE.Scene, camera);
    } catch {
      // A material three.js could not prepare outside a draw (a shader swapped mid-flight): drawn
      // as three.js always would, rather than throwing every frame
      state.depth++;
      try {
        draw(scene, camera);
      } finally {
        state.depth--;
      }
      return;
    }
    if (!v.ok && state.mode === 'hold') {
      state.skips++;
      return;
    }
    // 'hide': what is not ready yet is left out of this draw (a full-screen pass, being the whole
    // draw, cannot be: drawn as three.js would)
    const restoreVisible: THREE.Object3D[] = [];
    const restoreCast: THREE.Object3D[] = [];
    let forcedReleases = 0;
    for (const o of v.notReady) {
      // HLOD tile managers have already retired the parent when the child becomes visible.
      // Hiding that child here would punch a hole through otherwise complete terrain coverage.
      if (o === scene || !o.visible || drawnBefore.has(o) || o.userData.solarisKeepCoverage === true) continue;
      // Never dump queued/uncompiled meshes synchronously into a single draw() call on Frame 21:
      // deferred meshes keep draining smoothly at MAX_FRESH_COMPILES_LIVE/frame, and even stalled
      // already-submitted meshes are strictly capped at MAX_FRESH_COMPILES_LIVE forced releases/frame.
      if (!v.deferred.has(o)) {
        const n = (heldFor.get(o) ?? 0) + 1;
        heldFor.set(o, n);
        if (n > MAX_HELD && forcedReleases < MAX_FRESH_COMPILES_LIVE) {
          drawnBefore.add(o);
          forcedReleases++;
          continue;
        }
      }
      o.visible = false;
      restoreVisible.push(o);
    }
    for (const o of v.castersNotReady) {
      if (!o.castShadow || casterDrawnBefore.has(o)) continue;
      o.castShadow = false;
      restoreCast.push(o);
    }
    state.hidden += restoreVisible.length;
    // three.js draws the shadows before it sets up this draw's lights (WebGLRenderer.render): the
    // shadow pass sees the light setup the scene's previous draw left behind (another camera's, or
    // none the first time), and compiled a depth shader for it on the spot (0.33-0.77 s). Set up
    // here for this draw first (compile() with nothing to compile does just that)
    if (v.shadowLight && r.shadowMap.enabled) compileObjects([], scene as THREE.Scene, camera, true);
    state.depth++;
    try {
      draw(scene, camera);
    } finally {
      state.depth--;
      for (const o of restoreVisible) o.visible = true;
      for (const o of restoreCast) o.castShadow = true;
    }
    // What was in this draw has been drawn (and anything still compiling gets its turn next time)
    const held = new Set(restoreVisible);
    const heldCast = new Set(restoreCast);
    for (const o of v.shown) {
      if (!held.has(o)) {
        drawnBefore.add(o);
        if (v.shadowLight && r.shadowMap.enabled && o.castShadow && !heldCast.has(o)) {
          casterDrawnBefore.add(o);
        }
      }
    }
  };

  return {
    get mode() {
      return state.mode;
    },
    set mode(m: GateMode) {
      state.mode = m;
    },
    get skips() {
      return state.skips;
    },
    get hidden() {
      return state.hidden;
    },
    get compiledProgramKeys(): ReadonlySet<string> {
      return compiledProgramKeys;
    },
    beginFrame(uploadBudgetMs = 3.5, maxUploads?: number, maxPixels?: number) {
      state.uploadUntil = performance.now() + uploadBudgetMs;
      state.uploads = 0;
      state.uploadedPixels = 0;
      state.maxUploads = maxUploads ?? (state.mode === 'hold' ? 6 : 2);
      state.maxPixels = maxPixels ?? (state.mode === 'hold' ? 34_000_000 : 4_500_000);
    },
    hasUploadBudget(estimatedPixels = 1_000_000) {
      return canUpload(estimatedPixels);
    },
    tryUploadTexture(texture: THREE.Texture) {
      if (contextLost || !hasValidTextureImage(texture)) return false;
      const px = texturePixelCount(texture);
      if (!canUpload(px)) return false;
      r.initTexture(texture);
      state.uploads++;
      state.uploadedPixels += px;
      return true;
    },
    markProgramKeyCompiled(matOrKey: THREE.Material | string, object?: THREE.Object3D): string | null {
      if (contextLost) return null;
      const key = typeof matOrKey === 'string' ? matOrKey.trim() : getMaterialProgramKey(matOrKey, object);
      if (!key) return null;
      compiledProgramKeys.add(key);
      return key;
    },
    hasCompiledProgramKey(matOrKey: THREE.Material | string, object?: THREE.Object3D): boolean {
      const key = typeof matOrKey === 'string' ? matOrKey.trim() : getMaterialProgramKey(matOrKey, object);
      return key ? compiledProgramKeys.has(key) : false;
    },
    reset(): void {
      resetGateState();
    },
  };
}
