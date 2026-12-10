import * as THREE from 'three';
import { getMaterialProgramKey, type CompileGate } from './CompileGate';

interface WarmupRecord {
  promise: Promise<boolean>;
  done: boolean;
  programKeys: string[];
}

type CompileCapableRenderer = THREE.WebGLRenderer & {
  compileAsync?: (
    object: THREE.Object3D,
    camera: THREE.Camera,
    targetScene?: THREE.Scene,
  ) => Promise<THREE.Object3D>;
};

const warmedRenderers = new WeakMap<THREE.WebGLRenderer, WarmupRecord>();

/**
 * Returns true if `prewarmPhotorealShader` has completed successfully for this renderer.
 */
export function isPhotorealShaderWarmed(renderer: THREE.WebGLRenderer): boolean {
  return warmedRenderers.get(renderer)?.done === true;
}

/**
 * Clears cached pre-warm state for a renderer (e.g. after WebGL context loss/restoration).
 */
export function resetPhotorealShaderWarmup(renderer: THREE.WebGLRenderer): void {
  warmedRenderers.delete(renderer);
}

/**
 * Boot-time shader pre-compilation for Google Photorealistic 3D Tiles (`solaris-photoreal-earth-v4`).
 *
 * Google 3D Tiles `.glb` payloads use `KHR_materials_unlit` (parsed by Three.js `GLTFLoader` as
 * `THREE.MeshBasicMaterial`, with `flatShading = true` when vertex normals are omitted). This
 * warmup compiles tiny 1-triangle meshes sharing a single 1x1 sRGB `DataTexture` covering:
 *  - `MeshBasicMaterial` (unlit smooth & flat-shaded — primary Google 3D Tiles shader)
 *  - `MeshStandardMaterial` (fallback for any non-unlit photogrammetry tile)
 *
 * Runs a single `renderer.compileAsync` (with graceful fallback to `renderer.compile`), registers
 * all compiled program signatures with `compileGate` if provided, and immediately removes and
 * disposes every temporary GPU/scene resource.
 *
 * Idempotent per renderer and strictly non-throwing.
 */
export async function prewarmPhotorealShader(
  renderer: THREE.WebGLRenderer,
  camera: THREE.Camera,
  scene: THREE.Scene,
  applyMaterialFn: (mat: THREE.Material) => void,
  compileGate?: CompileGate,
): Promise<boolean> {
  if (!renderer || !camera || !scene || typeof applyMaterialFn !== 'function') {
    return false;
  }
  if (renderer.getContext?.()?.isContextLost?.()) {
    return false;
  }

  const existing = warmedRenderers.get(renderer);
  if (existing) {
    const ok = await existing.promise;
    if (ok && compileGate) {
      for (const key of existing.programKeys) {
        compileGate.markProgramKeyCompiled(key);
      }
    }
    return ok;
  }

  const record: WarmupRecord = {
    promise: Promise.resolve(false),
    done: false,
    programKeys: [],
  };

  const run = async (): Promise<boolean> => {
    const geoWithNormals = new THREE.BufferGeometry();
    geoWithNormals.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1e-4, 0, 0, 0, 1e-4, 0]), 3),
    );
    geoWithNormals.setAttribute(
      'normal',
      new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3),
    );
    geoWithNormals.setAttribute(
      'uv',
      new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2),
    );

    const geoNoNormals = new THREE.BufferGeometry();
    geoNoNormals.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1e-4, 0, 0, 0, 1e-4, 0]), 3),
    );
    geoNoNormals.setAttribute(
      'uv',
      new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2),
    );

    const texture = new THREE.DataTexture(
      new Uint8Array([128, 128, 128, 255]),
      1,
      1,
      THREE.RGBAFormat,
    );
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;

    // Primary 1: Google 3D Tiles KHR_materials_unlit (MeshBasicMaterial, flatShading=false)
    const unlitSmoothMat = new THREE.MeshBasicMaterial({ map: texture });
    // Primary 2: Google 3D Tiles KHR_materials_unlit without vertex normals (GLTFLoader sets flatShading=true)
    const unlitFlatMat = new THREE.MeshBasicMaterial({ map: texture }) as THREE.MeshBasicMaterial & {
      flatShading?: boolean;
    };
    unlitFlatMat.flatShading = true;
    // Fallback: non-unlit photogrammetry tile (MeshStandardMaterial)
    const standardMat = new THREE.MeshStandardMaterial({
      map: texture,
      roughness: 1,
      metalness: 0,
    });

    const unlitSmoothMesh = new THREE.Mesh(geoWithNormals, unlitSmoothMat);
    unlitSmoothMesh.name = 'solaris_photoreal_warmup_unlit';
    unlitSmoothMesh.frustumCulled = false;

    const unlitFlatMesh = new THREE.Mesh(geoNoNormals, unlitFlatMat);
    unlitFlatMesh.name = 'solaris_photoreal_warmup_unlit_flat';
    unlitFlatMesh.frustumCulled = false;

    const standardMesh = new THREE.Mesh(geoWithNormals, standardMat);
    standardMesh.name = 'solaris_photoreal_warmup_pbr';
    standardMesh.frustumCulled = false;

    const warmupGroup = new THREE.Group();
    warmupGroup.name = 'solaris_photoreal_shader_warmup';
    // Zero-area scale prevents any visible fragment if a render tick interleaves during compileAsync
    warmupGroup.scale.setScalar(0);
    warmupGroup.add(unlitSmoothMesh, unlitFlatMesh, standardMesh);

    const warmupEntries: Array<{ mesh: THREE.Mesh; material: THREE.Material }> = [
      { mesh: unlitSmoothMesh, material: unlitSmoothMat },
      { mesh: unlitFlatMesh, material: unlitFlatMat },
      { mesh: standardMesh, material: standardMat },
    ];

    let addedToScene = false;
    try {
      for (const entry of warmupEntries) {
        applyMaterialFn(entry.material);
      }
      scene.add(warmupGroup);
      addedToScene = true;

      const r = renderer as CompileCapableRenderer;
      let compiled = false;

      if (typeof r.compileAsync === 'function') {
        try {
          await r.compileAsync(warmupGroup, camera, scene);
          compiled = true;
        } catch {
          if (typeof renderer.compile === 'function') {
            renderer.compile(warmupGroup, camera, scene);
            compiled = true;
          }
        }
      } else if (typeof renderer.compile === 'function') {
        renderer.compile(warmupGroup, camera, scene);
        compiled = true;
      }

      if (!compiled || renderer.getContext?.()?.isContextLost?.()) {
        if (warmedRenderers.get(renderer) === record) {
          warmedRenderers.delete(renderer);
        }
        return false;
      }

      const keys = new Set<string>();
      for (const entry of warmupEntries) {
        const progKey = getMaterialProgramKey(entry.material, entry.mesh);
        if (progKey) keys.add(progKey);
        if (compileGate) {
          compileGate.markProgramKeyCompiled(entry.material, entry.mesh);
        }
      }
      record.programKeys = [...keys];
      record.done = true;

      // Invalidate cached warmup if WebGL context is later lost so restore can re-warm cleanly
      const canvas = renderer.domElement;
      if (canvas && typeof canvas.addEventListener === 'function') {
        canvas.addEventListener(
          'webglcontextlost',
          () => {
            if (warmedRenderers.get(renderer) === record) {
              warmedRenderers.delete(renderer);
            }
          },
          { once: true },
        );
      }

      return true;
    } catch {
      if (warmedRenderers.get(renderer) === record) {
        warmedRenderers.delete(renderer);
      }
      return false;
    } finally {
      if (addedToScene) {
        scene.remove(warmupGroup);
      }
      geoWithNormals.dispose();
      geoNoNormals.dispose();
      unlitSmoothMat.dispose();
      unlitFlatMat.dispose();
      standardMat.dispose();
      texture.dispose();
    }
  };

  record.promise = run();
  warmedRenderers.set(renderer, record);
  return record.promise;
}
