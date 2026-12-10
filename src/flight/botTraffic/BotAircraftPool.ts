import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {
  GRIPEN_ANCHORS,
  GRIPEN_URL,
  SU30_ANCHORS,
  SU30_URL,
  fetchCachedGlbBuffer,
} from '../JetModel';
import type { JetAirframeId } from '../JetTelemetry';
import type { CanopyTintId, JetSkinId } from '../JetSkins';
import type { BotRuntimeState } from './BotTypes';

const TRAIL_POINTS = 34;
const TRAIL_SAMPLE_INTERVAL = 0.065;
const MAX_VISIBLE_DISTANCE_M = 48_000;
const MAX_SEGMENT_JUMP_M = 420;

type RealGlbKind = 'su30' | 'gripen';

interface BotGlbPart {
  readonly geometry: THREE.BufferGeometry;
  readonly matrix: THREE.Matrix4;
  readonly role: 'hull' | 'rivet' | 'ordnance' | 'canopy' | 'detail';
  readonly map: THREE.Texture | null;
  readonly normalMap: THREE.Texture | null;
}

interface BotGlbTemplate {
  readonly kind: RealGlbKind;
  readonly parts: BotGlbPart[];
  readonly nozzles: readonly THREE.Vector3[];
  readonly wingtips: readonly [THREE.Vector3, THREE.Vector3];
  readonly strobePos: THREE.Vector3;
}

const sharedGlbTemplates = new Map<RealGlbKind, BotGlbTemplate>();
const pendingGlbTemplates = new Map<RealGlbKind, Promise<BotGlbTemplate | null>>();

function targetGlbKindFor(airframe: JetAirframeId): RealGlbKind {
  return airframe === 'su30' ? 'su30' : 'gripen';
}

/**
 * Parse the real exterior `su30mkk.glb` or `gripen.glb` ONCE in the background, sharing its
 * GPU BufferGeometries & textures across ALL AI bot slots with lightweight standard PBR
 * materials (ZERO custom GLSL compile freeze, ZERO VRAM duplication, ZERO placeholders!).
 */
function loadSharedBotGlbTemplate(kind: RealGlbKind): Promise<BotGlbTemplate | null> {
  const ready = sharedGlbTemplates.get(kind);
  if (ready) return Promise.resolve(ready);
  const existing = pendingGlbTemplates.get(kind);
  if (existing) return existing;

  const task = (async (): Promise<BotGlbTemplate | null> => {
    if (typeof fetch !== 'function') return null;
    try {
      if (MeshoptDecoder && 'ready' in MeshoptDecoder && MeshoptDecoder.ready) {
        await MeshoptDecoder.ready;
      }
      const baseUrl =
        typeof import.meta !== 'undefined' && import.meta.env && typeof import.meta.env.BASE_URL === 'string'
          ? import.meta.env.BASE_URL
          : '/';
      const relUrl = kind === 'su30' ? SU30_URL : GRIPEN_URL;
      const fullUrl = `${baseUrl}${relUrl}`;
      const buf = await fetchCachedGlbBuffer(fullUrl);
      const loader = new GLTFLoader();
      loader.setMeshoptDecoder(MeshoptDecoder);
      const basePath = fullUrl.slice(0, fullUrl.lastIndexOf('/') + 1);
      const gltf = await loader.parseAsync(buf, basePath);

      const anchors = kind === 'su30' ? SU30_ANCHORS : GRIPEN_ANCHORS;
      const scene = gltf.scene;
      if (anchors.noseAlongPositiveZ) scene.rotation.y = Math.PI;
      if (anchors.noseAlongPositiveX) scene.rotation.y = Math.PI / 2;
      if (anchors.modelScale) scene.scale.setScalar(anchors.modelScale);
      scene.updateMatrixWorld(true);

      const hideMats = new Set(anchors.hideMaterials ?? []);
      const skipSu30Interior = new Set([
        'Object_3', 'Object_32', 'Object_33', 'Object_34', 'Object_35',
        'Object_36', 'Object_37', 'Object_38', 'Object_39', 'Object_42',
        'Object_43', 'Object_44',
      ]);
      const parts: BotGlbPart[] = [];

      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh || !mesh.geometry) return;
        const rawMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const mat = rawMats[0] as THREE.MeshStandardMaterial | undefined;
        const mName = mat?.name ?? '';
        const oName = mesh.name ?? '';

        for (const h of hideMats) {
          if (mName.startsWith(h)) return;
        }
        if (kind === 'su30' && skipSu30Interior.has(oName)) return;
        if (
          kind === 'gripen' &&
          /cockpit|interior|gauge|seat|sight|bullet|damaged|gunfire|flame/i.test(`${mName} ${oName}`)
        ) {
          return;
        }

        // Prune Gripen stray exported outlier triangles (e.g. Object_70 at y = -4.04 m) cleanly
        const geo = mesh.geometry;
        if (kind === 'gripen' && geo.index && geo.attributes.position) {
          const pos = geo.attributes.position;
          const idx = geo.index;
          const v = new THREE.Vector3();
          const m = mesh.matrixWorld;
          let pruned = false;
          for (let t = 0; t < idx.count; t += 3) {
            let bad = false;
            for (let k = 0; k < 3; k++) {
              v.fromBufferAttribute(pos, idx.getX(t + k)).applyMatrix4(m);
              if (v.y < -1.85 || v.y > 4.2 || v.z < -9.2 || v.z > 8.2 || Math.abs(v.x) > 6.5) {
                bad = true;
                break;
              }
            }
            if (bad) {
              const a = idx.getX(t);
              idx.setX(t + 1, a);
              idx.setX(t + 2, a);
              pruned = true;
            }
          }
          if (pruned) idx.needsUpdate = true;
        }

        let role: BotGlbPart['role'] = 'detail';
        if (mName.startsWith(anchors.canopyMaterial) || /glass|canopy/i.test(mName)) {
          role = 'canopy';
        } else if (mName.startsWith('a04b')) {
          role = 'rivet';
        } else if (
          mName.startsWith('0c5b') ||
          mName.startsWith('1718') ||
          mName.startsWith('saab_jas39a_aircraft')
        ) {
          role = 'hull';
        } else if (mName.startsWith('fada9c87') || /bol_|lau_|litening|lavett/i.test(mName)) {
          role = 'ordnance';
        }

        const map = mat?.map ?? null;
        const normalMap = mat?.normalMap ?? null;
        if (map) map.anisotropy = 4;
        if (normalMap) normalMap.anisotropy = 4;

        parts.push({
          geometry: geo,
          matrix: mesh.matrixWorld.clone(),
          role,
          map,
          normalMap,
        });
      });

      if (parts.length === 0) return null;
      const tpl: BotGlbTemplate = {
        kind,
        parts,
        nozzles: anchors.nozzles.map((n) => n.clone()),
        wingtips: [anchors.wingtips[0].clone(), anchors.wingtips[1].clone()],
        strobePos: (anchors.finTips[0] ?? new THREE.Vector3(0, 3.0, 5.2)).clone(),
      };
      sharedGlbTemplates.set(kind, tpl);
      return tpl;
    } catch (err) {
      console.warn(`[BotAircraftPool] Real ${kind} GLB template skipped:`, err);
      return null;
    }
  })();

  pendingGlbTemplates.set(kind, task);
  return task;
}

interface SkinVisualPalette {
  hullHex: number;
  secondaryHex: number;
  accentHex: number;
  emissiveHex: number;
  emissiveIntensity: number;
  flameCoreHex: number;
  flameOuterHex: number;
  roughness: number;
  metalness: number;
}

const SKIN_PALETTES: Record<JetSkinId, SkinVisualPalette> = {
  flame_phantom: {
    hullHex: 0x1b202b,
    secondaryHex: 0x2c3444,
    accentHex: 0xff6224,
    emissiveHex: 0xff5a18,
    emissiveIntensity: 1.85,
    flameCoreHex: 0xfff0c8,
    flameOuterHex: 0xff6618,
    roughness: 0.34,
    metalness: 0.62,
  },
  plasma_ion: {
    hullHex: 0x141d2e,
    secondaryHex: 0x21324f,
    accentHex: 0x35e4ff,
    emissiveHex: 0x28dcff,
    emissiveIntensity: 1.95,
    flameCoreHex: 0xe8ffff,
    flameOuterHex: 0x22c8ff,
    roughness: 0.30,
    metalness: 0.68,
  },
  nebula_prism: {
    hullHex: 0x201836,
    secondaryHex: 0x38255c,
    accentHex: 0xf460e8,
    emissiveHex: 0xe048ff,
    emissiveIntensity: 1.80,
    flameCoreHex: 0xffe8ff,
    flameOuterHex: 0xc84bff,
    roughness: 0.28,
    metalness: 0.72,
  },
  aurora_jade: {
    hullHex: 0x142926,
    secondaryHex: 0x1e4038,
    accentHex: 0x36ffaa,
    emissiveHex: 0x28f29e,
    emissiveIntensity: 1.75,
    flameCoreHex: 0xe8fff6,
    flameOuterHex: 0x26e8a4,
    roughness: 0.32,
    metalness: 0.60,
  },
  myth_sovereign: {
    hullHex: 0xcfd4de,
    secondaryHex: 0x2a263a,
    accentHex: 0xb670ff,
    emissiveHex: 0xa454ff,
    emissiveIntensity: 1.90,
    flameCoreHex: 0xf6ecff,
    flameOuterHex: 0x9b52ff,
    roughness: 0.36,
    metalness: 0.56,
  },
  stock: {
    hullHex: 0x5c6f88,
    secondaryHex: 0xb8c2ce,
    accentHex: 0xe07834,
    emissiveHex: 0x52a8ff,
    emissiveIntensity: 0.45,
    flameCoreHex: 0xfff0cc,
    flameOuterHex: 0x4aa8ff,
    roughness: 0.42,
    metalness: 0.48,
  },
};

interface ContrailRibbon {
  readonly mesh: THREE.Mesh;
  readonly geo: THREE.BufferGeometry;
  readonly mat: THREE.MeshBasicMaterial;
  readonly posAttr: THREE.BufferAttribute;
  readonly uvAttr: THREE.BufferAttribute;
  readonly colorAttr: THREE.BufferAttribute;
  readonly worldPts: THREE.Vector3[];
  readonly halfWidths: Float32Array;
  count: number;
  head: number;
}

interface ProceduralAirframeRig {
  readonly group: THREE.Group;
  readonly procGroup: THREE.Group;
  readonly glbGroup: THREE.Group;
  readonly hullMat: THREE.MeshStandardMaterial;
  readonly secondaryMat: THREE.MeshStandardMaterial;
  readonly accentMat: THREE.MeshStandardMaterial;
  readonly canopyMat: THREE.MeshStandardMaterial;
  readonly flameMats: THREE.MeshBasicMaterial[];
  readonly flameMeshes: THREE.Mesh[];
  readonly leftNav: THREE.Sprite;
  readonly rightNav: THREE.Sprite;
  readonly leftNavMat: THREE.SpriteMaterial;
  readonly rightNavMat: THREE.SpriteMaterial;
  readonly strobeMat: THREE.SpriteMaterial;
  readonly strobeSprite: THREE.Sprite;
  readonly wingtips: [THREE.Vector3, THREE.Vector3];
  readonly glbHullMats: THREE.MeshStandardMaterial[];
  readonly glbDetailMats: THREE.MeshStandardMaterial[];
  readonly glbCanopyMats: THREE.MeshStandardMaterial[];
  hasRealGlb: boolean;
}

interface BotVisualSlot {
  readonly airframe: JetAirframeId;
  readonly rig: ProceduralAirframeRig;
  readonly container: THREE.Group;
  readonly trails: [ContrailRibbon, ContrailRibbon];
  readonly beacon: THREE.Sprite;
  readonly beaconMat: THREE.SpriteMaterial;
  assignedBotId: string | null;
  activeSkin: JetSkinId | null;
  activeCanopy: CanopyTintId | null;
  lastTrailTime: number;
}

let sharedBeaconTex: THREE.Texture | null = null;
let sharedRibbonTex: THREE.Texture | null = null;

function getBeaconTexture(): THREE.Texture {
  if (sharedBeaconTex) return sharedBeaconTex;
  if (typeof document === 'undefined') {
    const data = new Uint8Array([255, 255, 255, 255]);
    const tex = new THREE.DataTexture(data, 1, 1);
    tex.needsUpdate = true;
    sharedBeaconTex = tex;
    return tex;
  }
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 62);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.16, 'rgba(255,250,238,0.92)');
    g.addColorStop(0.42, 'rgba(180,225,255,0.28)');
    g.addColorStop(1.0, 'rgba(120,190,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedBeaconTex = tex;
  return tex;
}

/** Soft cross-section Gaussian vapor texture so contrails never look like flat rectangular planks. */
function getRibbonTexture(): THREE.Texture {
  if (sharedRibbonTex) return sharedRibbonTex;
  if (typeof document === 'undefined') {
    const data = new Uint8Array([255, 255, 255, 255]);
    const tex = new THREE.DataTexture(data, 1, 1);
    tex.needsUpdate = true;
    sharedRibbonTex = tex;
    return tex;
  }
  const c = document.createElement('canvas');
  c.width = 16;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createLinearGradient(0, 0, 0, 64);
    g.addColorStop(0.0, 'rgba(255,255,255,0)');
    g.addColorStop(0.24, 'rgba(255,255,255,0.28)');
    g.addColorStop(0.5, 'rgba(255,255,255,0.95)');
    g.addColorStop(0.76, 'rgba(255,255,255,0.28)');
    g.addColorStop(1.0, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 16, 64);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  sharedRibbonTex = tex;
  return tex;
}

function makePlanform(pts: Array<[number, number]>, thickness: number): THREE.BufferGeometry {
  const shape = new THREE.Shape(pts.map(([x, z]) => new THREE.Vector2(x, z)));
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: thickness * 0.35,
    bevelSize: thickness * 0.4,
    bevelSegments: 1,
    curveSegments: 2,
  });
  geo.rotateX(Math.PI / 2);
  geo.translate(0, thickness * 0.5, 0);
  geo.computeVertexNormals();
  return geo;
}

function makeFin(pts: Array<[number, number]>, thickness: number): THREE.BufferGeometry {
  const shape = new THREE.Shape(pts.map(([z, h]) => new THREE.Vector2(z, h)));
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: true,
    bevelThickness: thickness * 0.3,
    bevelSize: thickness * 0.3,
    bevelSegments: 1,
    curveSegments: 2,
  });
  geo.rotateY(-Math.PI / 2);
  geo.translate(thickness * 0.5, 0, 0);
  geo.computeVertexNormals();
  return geo;
}

// Shared cached procedural airframe geometry kits (built ONCE in < 3 ms -> ZERO stutter!)
interface AirframeGeoKit {
  fuselage: THREE.BufferGeometry;
  nose: THREE.BufferGeometry;
  wings: THREE.BufferGeometry;
  tails: THREE.BufferGeometry;
  fins: THREE.BufferGeometry;
  canards: THREE.BufferGeometry | null;
  stripe: THREE.BufferGeometry;
  canopy: THREE.BufferGeometry;
  nozzleRing: THREE.BufferGeometry;
  flameCone: THREE.BufferGeometry;
  nozzleOffsets: Array<[number, number, number]>;
  wingtips: [THREE.Vector3, THREE.Vector3];
  strobePos: [number, number, number];
}

const geoKitCache = new Map<JetAirframeId, AirframeGeoKit>();

function getAirframeGeoKit(airframe: JetAirframeId): AirframeGeoKit {
  const existing = geoKitCache.get(airframe);
  if (existing) return existing;

  const isSu30 = airframe === 'su30';
  const isGripen = airframe === 'gripen';

  const len = isSu30 ? 21.4 : isGripen ? 14.8 : 17.4;
  const span = isSu30 ? 7.35 : isGripen ? 4.35 : 5.45;

  // Sleek tapered body cylinder + radome nose cone (-Z forward, +Y up)
  const fuselage = new THREE.CylinderGeometry(isSu30 ? 0.72 : 0.56, isSu30 ? 1.15 : 0.82, len * 0.66, 12);
  fuselage.rotateX(Math.PI / 2);
  fuselage.scale(isSu30 ? 1.48 : 1.18, 0.72, 1.0);
  fuselage.translate(0, 0, len * 0.06);

  const nose = new THREE.ConeGeometry(isSu30 ? 0.72 : 0.56, len * 0.36, 12);
  nose.rotateX(-Math.PI / 2);
  nose.scale(isSu30 ? 1.42 : 1.12, 0.72, 1.0);
  nose.translate(0, -0.02, -len * 0.44);

  const wingPts: Array<[number, number]> = isSu30
    ? [
        [0, -4.8], [1.4, -2.2], [span, 2.2], [span, 4.1], [2.4, 4.6], [0, 5.2],
        [-2.4, 4.6], [-span, 4.1], [-span, 2.2], [-1.4, -2.2],
      ]
    : isGripen
      ? [
          [0, -2.6], [1.0, -1.2], [span, 3.6], [span, 5.2], [0, 5.5],
          [-span, 5.2], [-span, 3.6], [-1.0, -1.2],
        ]
      : [
          [0, -3.5], [1.3, -1.5], [span, 2.9], [span, 4.4], [2.2, 4.9], [0, 5.1],
          [-2.2, 4.9], [-span, 4.4], [-span, 2.9], [-1.3, -1.5],
        ];
  const wings = makePlanform(wingPts, 0.16);

  const tailPts: Array<[number, number]> = isSu30
    ? [[0, 6.2], [4.5, 8.6], [4.5, 9.7], [0, 9.5], [-4.5, 9.7], [-4.5, 8.6]]
    : isGripen
      ? [[0, 4.8], [1.2, 5.6], [1.2, 6.4], [0, 6.5], [-1.2, 6.4], [-1.2, 5.6]]
      : [[0, 5.5], [3.2, 7.6], [3.2, 8.5], [0, 8.3], [-3.2, 8.5], [-3.2, 7.6]];
  const tails = makePlanform(tailPts, 0.12);

  const finPts: Array<[number, number]> = isSu30
    ? [[4.8, 0.2], [8.8, 0.2], [9.6, 3.4], [7.8, 3.4]]
    : isGripen
      ? [[2.2, 0.2], [6.5, 0.2], [7.2, 3.1], [5.4, 3.1]]
      : [[3.6, 0.2], [7.6, 0.2], [8.4, 2.55], [6.6, 2.55]];
  const fins = makeFin(finPts, 0.12);

  const canards = isGripen || isSu30
    ? makePlanform(
        isGripen
          ? [[0, -3.4], [2.3, -1.5], [2.3, -0.6], [0, -1.3], [-2.3, -0.6], [-2.3, -1.5]]
          : [[0, -4.6], [2.4, -2.9], [2.4, -2.1], [0, -2.8], [-2.4, -2.1], [-2.4, -2.9]],
        0.09,
      )
    : null;

  // Glowing livery accent dorsal spine + wing leading stripes
  const stripe = makePlanform(
    [
      [0, -len * 0.34], [0.34, -len * 0.12], [span * 0.84, 2.5], [span * 0.82, 3.0],
      [0.42, 0.6], [0.36, len * 0.34], [-0.36, len * 0.34], [-0.42, 0.6],
      [-span * 0.82, 3.0], [-span * 0.84, 2.5], [-0.34, -len * 0.12],
    ],
    0.08,
  );
  stripe.translate(0, 0.24, 0);

  const canopy = new THREE.SphereGeometry(0.62, 12, 8);
  canopy.scale(0.86, 0.72, isSu30 ? 3.4 : 2.6);
  canopy.translate(0, 0.56, isSu30 ? -4.4 : -2.8);

  const nozzleRing = new THREE.CylinderGeometry(0.56, 0.46, 1.4, 12);
  nozzleRing.rotateX(Math.PI / 2);

  const flameCone = new THREE.ConeGeometry(0.48, 6.2, 10, 1, true);
  flameCone.rotateX(Math.PI / 2);
  flameCone.translate(0, 0, 3.1);

  const nozzleOffsets: Array<[number, number, number]> = isGripen
    ? [[0, -0.02, 7.0]]
    : isSu30
      ? [[-1.12, -0.05, 9.4], [1.12, -0.05, 9.4]]
      : [[-0.64, -0.02, 8.1], [0.64, -0.02, 8.1]];

  const kit: AirframeGeoKit = {
    fuselage,
    nose,
    wings,
    tails,
    fins,
    canards,
    stripe,
    canopy,
    nozzleRing,
    flameCone,
    nozzleOffsets,
    wingtips: [new THREE.Vector3(-span, 0, 3.4), new THREE.Vector3(span, 0, 3.4)],
    strobePos: [0, isSu30 ? 3.5 : 3.1, isSu30 ? 8.8 : 6.6],
  };
  geoKitCache.set(airframe, kit);
  return kit;
}

function createProceduralAirframeRig(airframe: JetAirframeId): ProceduralAirframeRig {
  const kit = getAirframeGeoKit(airframe);
  const group = new THREE.Group();
  const procGroup = new THREE.Group();
  const glbGroup = new THREE.Group();
  glbGroup.visible = false;
  group.add(procGroup, glbGroup);

  // Lightweight standard PBR materials (zero custom GLSL compilation stutter, full IBL + sunlight!)
  const hullMat = new THREE.MeshStandardMaterial({
    color: 0x3b485c,
    roughness: 0.36,
    metalness: 0.58,
    envMapIntensity: 1.15,
  });
  const secondaryMat = new THREE.MeshStandardMaterial({
    color: 0x1e2533,
    roughness: 0.42,
    metalness: 0.52,
    envMapIntensity: 1.0,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: 0xff6224,
    emissive: 0xff5a18,
    emissiveIntensity: 1.6,
    roughness: 0.25,
    metalness: 0.35,
  });
  const canopyMat = new THREE.MeshStandardMaterial({
    color: 0x1a2638,
    roughness: 0.08,
    metalness: 0.85,
    envMapIntensity: 1.6,
  });
  const nozzleMat = new THREE.MeshStandardMaterial({
    color: 0x262b36,
    roughness: 0.38,
    metalness: 0.88,
  });

  const addMesh = (geo: THREE.BufferGeometry, mat: THREE.Material): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = false;
    m.receiveShadow = false;
    procGroup.add(m);
    return m;
  };

  addMesh(kit.fuselage, hullMat);
  addMesh(kit.nose, secondaryMat);
  addMesh(kit.wings, hullMat);
  addMesh(kit.tails, secondaryMat);
  addMesh(kit.stripe, accentMat);
  addMesh(kit.canopy, canopyMat);
  if (kit.canards) addMesh(kit.canards, accentMat);

  if (airframe === 'su30') {
    const finL = addMesh(kit.fins, secondaryMat);
    finL.position.set(-1.32, 0.1, 0);
    const finR = addMesh(kit.fins, secondaryMat);
    finR.position.set(1.32, 0.1, 0);
  } else if (airframe === 'kestrel') {
    const finL = addMesh(kit.fins, secondaryMat);
    finL.position.set(-1.1, 0.1, 0);
    finL.rotation.z = 0.28;
    const finR = addMesh(kit.fins, secondaryMat);
    finR.position.set(1.1, 0.1, 0);
    finR.rotation.z = -0.28;
  } else {
    addMesh(kit.fins, secondaryMat);
  }

  const flameMats: THREE.MeshBasicMaterial[] = [];
  const flameMeshes: THREE.Mesh[] = [];
  for (const [nx, ny, nz] of kit.nozzleOffsets) {
    const noz = addMesh(kit.nozzleRing, nozzleMat);
    noz.position.set(nx, ny, nz);

    const flameMat = new THREE.MeshBasicMaterial({
      color: 0xff8030,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const flame = new THREE.Mesh(kit.flameCone, flameMat);
    flame.position.set(nx, ny, nz + 0.55);
    flame.castShadow = false;
    group.add(flame);
    flameMats.push(flameMat);
    flameMeshes.push(flame);
  }

  // Authentic aviation navigation lights: Port RED, Starboard GREEN, Dorsal Tail WHITE double-strobe
  const beaconTex = getBeaconTexture();
  const leftNavMat = new THREE.SpriteMaterial({
    map: beaconTex,
    color: 0xff3232,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const leftNav = new THREE.Sprite(leftNavMat);
  leftNav.position.copy(kit.wingtips[0]);
  leftNav.scale.setScalar(2.4);
  group.add(leftNav);

  const rightNavMat = new THREE.SpriteMaterial({
    map: beaconTex,
    color: 0x32ff78,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const rightNav = new THREE.Sprite(rightNavMat);
  rightNav.position.copy(kit.wingtips[1]);
  rightNav.scale.setScalar(2.4);
  group.add(rightNav);

  const strobeMat = new THREE.SpriteMaterial({
    map: beaconTex,
    color: 0xffffff,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const strobeSprite = new THREE.Sprite(strobeMat);
  strobeSprite.position.set(...kit.strobePos);
  strobeSprite.scale.setScalar(3.6);
  group.add(strobeSprite);

  return {
    group,
    procGroup,
    glbGroup,
    hullMat,
    secondaryMat,
    accentMat,
    canopyMat,
    flameMats,
    flameMeshes,
    leftNav,
    rightNav,
    leftNavMat,
    rightNavMat,
    strobeMat,
    strobeSprite,
    wingtips: [kit.wingtips[0].clone(), kit.wingtips[1].clone()],
    glbHullMats: [],
    glbDetailMats: [],
    glbCanopyMats: [],
    hasRealGlb: false,
  };
}

/** Upgrade a bot slot seamlessly from fallback silhouette to the REAL sculpted GLB fighter jet! */
function upgradeSlotWithRealGlb(slot: BotVisualSlot, tpl: BotGlbTemplate): void {
  const rig = slot.rig;
  if (rig.hasRealGlb) return;

  const hullMatByKey = new Map<string, THREE.MeshStandardMaterial>();
  const detailMatByKey = new Map<string, THREE.MeshStandardMaterial>();
  const canopyMat = new THREE.MeshStandardMaterial({
    color: 0x22364d,
    roughness: 0.08,
    metalness: 0.88,
    transparent: true,
    opacity: 0.72,
    envMapIntensity: 1.5,
  });
  rig.glbCanopyMats.push(canopyMat);

  for (const part of tpl.parts) {
    let mat: THREE.MeshStandardMaterial;
    if (part.role === 'canopy') {
      mat = canopyMat;
    } else if (part.role === 'hull' || part.role === 'rivet') {
      const key = `${part.role}_${part.map?.uuid ?? 'none'}_${part.normalMap?.uuid ?? 'none'}`;
      let cached = hullMatByKey.get(key);
      if (!cached) {
        cached = new THREE.MeshStandardMaterial({
          color: 0xffffff,
          map: part.map,
          normalMap: part.normalMap,
          roughness: part.role === 'rivet' ? 0.44 : 0.36,
          metalness: part.role === 'rivet' ? 0.35 : 0.48,
          transparent: part.role === 'rivet',
          opacity: part.role === 'rivet' ? 0.85 : 1.0,
          depthWrite: part.role !== 'rivet',
          envMapIntensity: 1.15,
        });
        hullMatByKey.set(key, cached);
        rig.glbHullMats.push(cached);
      }
      mat = cached;
    } else {
      const key = `${part.role}_${part.map?.uuid ?? 'none'}`;
      let cached = detailMatByKey.get(key);
      if (!cached) {
        cached = new THREE.MeshStandardMaterial({
          color: part.role === 'ordnance' ? 0xd2d6dc : 0x8c96a4,
          map: part.map,
          roughness: 0.48,
          metalness: 0.42,
          envMapIntensity: 0.9,
        });
        detailMatByKey.set(key, cached);
        rig.glbDetailMats.push(cached);
      }
      mat = cached;
    }

    const mesh = new THREE.Mesh(part.geometry, mat);
    mesh.applyMatrix4(part.matrix);
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    rig.glbGroup.add(mesh);
  }

  // Align wingtip nav lights, contrail emitters, dorsal strobe, and afterburner flames to exact real GLB anchors!
  rig.wingtips[0].copy(tpl.wingtips[0]);
  rig.wingtips[1].copy(tpl.wingtips[1]);
  rig.leftNav.position.copy(tpl.wingtips[0]);
  rig.rightNav.position.copy(tpl.wingtips[1]);
  rig.strobeSprite.position.copy(tpl.strobePos);

  for (let i = 0; i < rig.flameMeshes.length; i++) {
    const noz = tpl.nozzles[i];
    if (noz) {
      rig.flameMeshes[i].position.set(noz.x, noz.y, noz.z + 0.35);
      rig.flameMeshes[i].visible = true;
    } else {
      rig.flameMeshes[i].visible = false;
    }
  }

  rig.procGroup.visible = false;
  rig.glbGroup.visible = true;
  rig.hasRealGlb = true;
  if (slot.activeSkin && slot.activeCanopy) {
    applyPaletteToRig(rig, slot.activeSkin, slot.activeCanopy);
  }
}

function applyPaletteToRig(rig: ProceduralAirframeRig, skinId: JetSkinId, canopyTint: CanopyTintId): void {
  const pal = SKIN_PALETTES[skinId] ?? SKIN_PALETTES.stock;
  rig.hullMat.color.setHex(pal.hullHex);
  rig.hullMat.roughness = pal.roughness;
  rig.hullMat.metalness = pal.metalness;
  rig.secondaryMat.color.setHex(pal.secondaryHex);
  rig.accentMat.color.setHex(pal.accentHex);
  rig.accentMat.emissive.setHex(pal.emissiveHex);
  rig.accentMat.emissiveIntensity = pal.emissiveIntensity;
  const canopyHex = canopyTint === 'gold' ? 0xd8a638 : canopyTint === 'smoked' ? 0x161e2a : 0x3b5878;
  rig.canopyMat.color.setHex(canopyHex);

  // Apply crisp photorealistic aerospace livery tones to real GLB hull materials (natural sunlight PBR, zero plastic glow!)
  const glbTint =
    skinId === 'stock'
      ? 0xf5f8fc
      : skinId === 'myth_sovereign'
        ? 0xeeeaf8
        : skinId === 'flame_phantom'
          ? 0x525d70
          : skinId === 'plasma_ion'
            ? 0x4c7eb8
            : skinId === 'nebula_prism'
              ? 0x9b74d4
              : 0x54a890;
  const glbEmissiveIntensity = skinId === 'stock' ? 0.0 : 0.035;
  for (const hm of rig.glbHullMats) {
    hm.color.setHex(glbTint);
    hm.roughness = pal.roughness;
    hm.metalness = Math.min(0.65, pal.metalness);
    hm.emissive.setHex(pal.emissiveHex);
    hm.emissiveIntensity = glbEmissiveIntensity;
  }
  for (const cm of rig.glbCanopyMats) {
    cm.color.setHex(canopyHex);
  }
  for (const fm of rig.flameMats) {
    fm.color.setHex(pal.flameOuterHex);
  }
}

function createContrailRibbon(): ContrailRibbon {
  const vertCount = TRAIL_POINTS * 2;
  const positions = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const colors = new Float32Array(vertCount * 3);
  for (let i = 0; i < TRAIL_POINTS; i++) {
    const u = i / Math.max(TRAIL_POINTS - 1, 1);
    uvs[i * 4] = u;
    uvs[i * 4 + 1] = 0;
    uvs[i * 4 + 2] = u;
    uvs[i * 4 + 3] = 1;
  }
  const indices: number[] = [];
  for (let i = 0; i < TRAIL_POINTS - 1; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, b, c, b, d, c);
  }
  const geo = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  const uvAttr = new THREE.BufferAttribute(uvs, 2);
  const colorAttr = new THREE.BufferAttribute(colors, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  colorAttr.setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', posAttr);
  geo.setAttribute('uv', uvAttr);
  geo.setAttribute('color', colorAttr);
  geo.setIndex(indices);

  const mat = new THREE.MeshBasicMaterial({
    map: getRibbonTexture(),
    vertexColors: true,
    transparent: true,
    opacity: 0.26,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.renderOrder = 3;

  const worldPts: THREE.Vector3[] = [];
  for (let i = 0; i < TRAIL_POINTS; i++) worldPts.push(new THREE.Vector3());

  return {
    mesh,
    geo,
    mat,
    posAttr,
    uvAttr,
    colorAttr,
    worldPts,
    halfWidths: new Float32Array(TRAIL_POINTS),
    count: 0,
    head: 0,
  };
}

const _vRelM = new THREE.Vector3();
const _vWingWorld = new THREE.Vector3();
const _vSegDir = new THREE.Vector3();
const _vToCam = new THREE.Vector3();
const _vSide = new THREE.Vector3();
const _vP0 = new THREE.Vector3();
const _vP1 = new THREE.Vector3();
const _cAccent = new THREE.Color();
const _cIce = new THREE.Color(0xd8ebff);
const _cTrail = new THREE.Color();

/**
 * Zero-Stall 60 FPS Multi-Airframe Procedural Visual Fleet rendered in `JetController.overlayScene`.
 *
 * Pre-allocates 8 distinct 3D fighter slots (`3 x su30`, `3 x gripen`, `2 x kestrel`) using
 * shared lightweight procedural silhouettes + standard PBR materials (ZERO GLB re-parsing,
 * ZERO 2K canvas builds, ZERO shader compilation freeze on ENGAGE!), complete with all 6
 * glowing Solaris skin palettes, dynamic volumetric afterburner plumes, red/green nav lights,
 * anti-collision double-strobes, and soft Gaussian-feathered wingtip contrails.
 */
export class BotAircraftPool {
  public readonly root = new THREE.Group();
  private readonly slots: BotVisualSlot[] = [];
  private readonly trailGroup = new THREE.Group();
  private readonly loadExternalGlbs: boolean;
  private glbLoadsStarted = false;
  private disposed = false;

  constructor(loadExternalGlbs = typeof window !== 'undefined') {
    this.loadExternalGlbs = loadExternalGlbs;
    this.root.name = 'solaris-bot-traffic-pool';
    this.root.add(this.trailGroup);

    const layout: JetAirframeId[] = ['su30', 'su30', 'su30', 'gripen', 'gripen', 'gripen', 'kestrel', 'kestrel'];
    for (const airframe of layout) {
      const rig = createProceduralAirframeRig(airframe);
      const container = new THREE.Group();
      container.visible = false;
      container.add(rig.group);

      const beaconMat = new THREE.SpriteMaterial({
        map: getBeaconTexture(),
        color: 0xffffff,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const beacon = new THREE.Sprite(beaconMat);
      beacon.scale.set(12, 12, 1);
      beacon.renderOrder = 4;
      container.add(beacon);

      const trails: [ContrailRibbon, ContrailRibbon] = [createContrailRibbon(), createContrailRibbon()];
      this.trailGroup.add(trails[0].mesh, trails[1].mesh);
      this.root.add(container);

      this.slots.push({
        airframe,
        rig,
        container,
        trails,
        beacon,
        beaconMat,
        assignedBotId: null,
        activeSkin: null,
        activeCanopy: null,
        lastTrailTime: -99,
      });
    }
  }

  /**
   * Kick off staggered non-blocking background loads for real `su30mkk.glb` and `gripen.glb`
   * exterior templates (reuses `fetchCachedGlbBuffer`, ZERO extra VRAM or post-ENGAGE freeze!).
   */
  public startAirframeLoads(): void {
    if (!this.loadExternalGlbs || this.glbLoadsStarted || this.disposed) return;
    this.glbLoadsStarted = true;
    const schedule = (fn: () => void, delayMs: number): void => {
      if (typeof setTimeout === 'function') {
        setTimeout(() => {
          if (!this.disposed) fn();
        }, delayMs);
      } else {
        fn();
      }
    };
    schedule(() => {
      void loadSharedBotGlbTemplate('su30');
    }, 350);
    schedule(() => {
      void loadSharedBotGlbTemplate('gripen');
    }, 1150);
  }

  public get realGlbSlotCount(): number {
    let n = 0;
    for (const s of this.slots) {
      if (s.rig.hasRealGlb) n++;
    }
    return n;
  }

  public resetTrails(): void {
    for (const slot of this.slots) {
      slot.trails[0].count = 0;
      slot.trails[1].count = 0;
      slot.trails[0].mesh.visible = false;
      slot.trails[1].mesh.visible = false;
      slot.lastTrailTime = -99;
    }
  }

  public shift(delta: THREE.Vector3, rot: THREE.Quaternion | null, centre: THREE.Vector3): void {
    for (const slot of this.slots) {
      for (const ribbon of slot.trails) {
        for (let i = 0; i < ribbon.count; i++) {
          const idx = (ribbon.head - 1 - i + TRAIL_POINTS * 2) % TRAIL_POINTS;
          const pt = ribbon.worldPts[idx];
          if (rot) pt.sub(centre).applyQuaternion(rot).add(centre);
          else pt.add(delta);
        }
      }
    }
  }

  public hideAll(): void {
    for (const slot of this.slots) {
      slot.container.visible = false;
      slot.trails[0].mesh.visible = false;
      slot.trails[1].mesh.visible = false;
      slot.assignedBotId = null;
      slot.trails[0].count = 0;
      slot.trails[1].count = 0;
    }
  }

  public sync(
    nearestBots: readonly BotRuntimeState[],
    cameraWorldPos: THREE.Vector3,
    mpu: number,
    dt: number,
    timeSec: number,
    airDensity: number,
    ambientDarkness: number,
    worldTintHex: number,
  ): number {
    void dt;
    void worldTintHex;
    const claimedSlots = new Set<BotVisualSlot>();
    const assignments = new Map<BotVisualSlot, BotRuntimeState>();

    const visibleCandidates = nearestBots.filter((b) => b.distanceToPlayerM <= MAX_VISIBLE_DISTANCE_M);
    const assignedBotIds = new Set<string>();

    // Pass 1: keep stable slot bindings
    for (const bot of visibleCandidates) {
      const existing = this.slots.find(
        (s) => !claimedSlots.has(s) && s.assignedBotId === bot.profile.id && s.airframe === bot.profile.airframe,
      );
      if (existing) {
        claimedSlots.add(existing);
        assignments.set(existing, bot);
        assignedBotIds.add(bot.profile.id);
      }
    }

    // Pass 2: assign matching airframes first, then any free slot
    for (const bot of visibleCandidates) {
      if (assignedBotIds.has(bot.profile.id)) continue;
      let slot = this.slots.find((s) => !claimedSlots.has(s) && s.airframe === bot.profile.airframe);
      if (!slot) slot = this.slots.find((s) => !claimedSlots.has(s));
      if (!slot) break;
      claimedSlots.add(slot);
      assignments.set(slot, bot);
      assignedBotIds.add(bot.profile.id);
    }

    let renderedCount = 0;
    let upgradedThisFrame = false;

    for (const slot of this.slots) {
      // Smoothly upgrade at most 1 bot slot per frame onto the real sculpted GLB once loaded (< 0.5 ms/frame!)
      if (!upgradedThisFrame && !slot.rig.hasRealGlb && this.loadExternalGlbs) {
        const tpl = sharedGlbTemplates.get(targetGlbKindFor(slot.airframe));
        if (tpl) {
          upgradeSlotWithRealGlb(slot, tpl);
          upgradedThisFrame = true;
        }
      }
      const bot = assignments.get(slot);
      if (!bot) {
        slot.container.visible = false;
        slot.trails[0].mesh.visible = false;
        slot.trails[1].mesh.visible = false;
        if (slot.assignedBotId !== null) {
          slot.assignedBotId = null;
          slot.trails[0].count = 0;
          slot.trails[1].count = 0;
        }
        continue;
      }

      if (slot.assignedBotId !== bot.profile.id) {
        slot.assignedBotId = bot.profile.id;
        slot.trails[0].count = 0;
        slot.trails[1].count = 0;
        slot.lastTrailTime = -99;
      }

      if (slot.activeSkin !== bot.profile.skin || slot.activeCanopy !== bot.profile.canopyTint) {
        slot.activeSkin = bot.profile.skin;
        slot.activeCanopy = bot.profile.canopyTint;
        applyPaletteToRig(slot.rig, bot.profile.skin, bot.profile.canopyTint);
      }

      _vRelM.subVectors(bot.position, cameraWorldPos).multiplyScalar(mpu);
      const camDistM = _vRelM.length();
      if (camDistM > MAX_VISIBLE_DISTANCE_M || !Number.isFinite(camDistM)) {
        slot.container.visible = false;
        slot.trails[0].mesh.visible = false;
        slot.trails[1].mesh.visible = false;
        continue;
      }

      slot.container.visible = true;
      slot.container.position.copy(_vRelM);
      slot.container.quaternion.copy(bot.quaternion);

      // Animate live HDR afterburner cones + night emissive boost + aviation double-strobe!
      const pal = SKIN_PALETTES[bot.profile.skin] ?? SKIN_PALETTES.stock;
      slot.rig.accentMat.emissiveIntensity = pal.emissiveIntensity * (1.0 + ambientDarkness * 0.9 + bot.boost * 0.45);
      const flicker = 0.88 + 0.12 * Math.sin(timeSec * 38.0 + bot.seed * 7.0);
      const flameLen = (0.35 + bot.throttle * 0.45 + bot.abStage * 0.48) * flicker;
      const flameVis = bot.throttle > 0.35 || bot.abStage > 0;
      const activeNozzleCount =
        slot.rig.hasRealGlb && targetGlbKindFor(slot.airframe) === 'gripen' ? 1 : slot.rig.flameMeshes.length;
      for (let f = 0; f < slot.rig.flameMeshes.length; f++) {
        const fm = slot.rig.flameMeshes[f];
        fm.visible = flameVis && f < activeNozzleCount;
        fm.scale.set(0.75 + bot.abStage * 0.14, 0.75 + bot.abStage * 0.14, flameLen);
        slot.rig.flameMats[f].opacity = THREE.MathUtils.clamp(0.32 + bot.abStage * 0.22, 0.2, 0.92);
      }

      const strobeCycle = (timeSec * 1.15 + bot.seed) % 1.0;
      const strobeFlash = strobeCycle < 0.06 || (strobeCycle > 0.13 && strobeCycle < 0.18) ? 1.0 : 0.15;
      slot.rig.strobeMat.opacity = 0.2 + strobeFlash * 0.8;
      slot.rig.strobeSprite.scale.setScalar(2.0 + strobeFlash * 4.2);

      // Long-range visibility beacon for bots > 200 m away
      const distScale = THREE.MathUtils.clamp(camDistM * 0.011, 3.2, 220);
      slot.beacon.scale.setScalar(distScale * (0.75 + strobeFlash * 0.45));
      _cAccent.set(bot.profile.accentHex);
      slot.beaconMat.color.lerpColors(_cAccent, _cIce, strobeFlash > 0.5 ? 0.8 : 0.35);
      slot.beaconMat.opacity = THREE.MathUtils.clamp(
        (0.24 + strobeFlash * 0.6) * THREE.MathUtils.smoothstep(camDistM, 200, 620),
        0,
        0.85,
      );
      slot.beacon.visible = slot.beaconMat.opacity > 0.02;

      this.updateTrails(slot, bot, cameraWorldPos, mpu, timeSec, airDensity, camDistM);
      renderedCount++;
    }

    return renderedCount;
  }

  private updateTrails(
    slot: BotVisualSlot,
    bot: BotRuntimeState,
    cameraWorldPos: THREE.Vector3,
    mpu: number,
    timeSec: number,
    airDensity: number,
    camDistM: number,
  ): void {
    const wantTrail =
      camDistM < 18_000 &&
      bot.speedMps > 95 &&
      (airDensity > 0.01 || bot.boost > 0.15 || bot.profile.personality === 'space-explorer');
    if (!wantTrail) {
      slot.trails[0].mesh.visible = false;
      slot.trails[1].mesh.visible = false;
      return;
    }

    const sampleDue = timeSec - slot.lastTrailTime >= TRAIL_SAMPLE_INTERVAL || slot.trails[0].count === 0;
    const invMpu = 1 / Math.max(mpu, 1e-6);

    if (sampleDue) {
      slot.lastTrailTime = timeSec;
      const tips = slot.rig.wingtips;
      for (let t = 0; t < 2; t++) {
        const ribbon = slot.trails[t];
        const tipLocal = tips[t] ?? tips[0];
        _vWingWorld.copy(tipLocal).applyQuaternion(bot.quaternion).multiplyScalar(invMpu).add(bot.position);

        if (ribbon.count > 0) {
          const prevIdx = (ribbon.head - 1 + TRAIL_POINTS) % TRAIL_POINTS;
          const jumpM = ribbon.worldPts[prevIdx].distanceTo(_vWingWorld) * mpu;
          if (!Number.isFinite(jumpM) || jumpM > MAX_SEGMENT_JUMP_M) {
            ribbon.count = 0;
          }
        }

        ribbon.worldPts[ribbon.head].copy(_vWingWorld);
        ribbon.halfWidths[ribbon.head] = airDensity > 0.05 ? 0.24 + Math.min(0.22, (bot.gLoad - 1) * 0.05) : 0.45;
        ribbon.head = (ribbon.head + 1) % TRAIL_POINTS;
        if (ribbon.count < TRAIL_POINTS) ribbon.count++;
      }
    }

    _cAccent.set(bot.profile.accentHex);
    const spaceMix = THREE.MathUtils.clamp(1 - airDensity * 2.5, 0, 1);
    _cTrail.lerpColors(_cIce, _cAccent, spaceMix * 0.72 + (bot.abStage >= 2 ? 0.18 : 0));

    for (let t = 0; t < 2; t++) {
      const ribbon = slot.trails[t];
      if (ribbon.count < 3) {
        ribbon.mesh.visible = false;
        continue;
      }
      ribbon.mesh.visible = true;
      ribbon.mat.opacity =
        airDensity > 0.05
          ? 0.22 + Math.min(0.18, (bot.gLoad - 1) * 0.05 + bot.boost * 0.1)
          : 0.36;

      const posArr = ribbon.posAttr.array as Float32Array;
      const colArr = ribbon.colorAttr.array as Float32Array;

      for (let i = 0; i < TRAIL_POINTS; i++) {
        const clampedI = Math.min(i, ribbon.count - 1);
        const idx = (ribbon.head - 1 - clampedI + TRAIL_POINTS * 2) % TRAIL_POINTS;
        const prevIdx = (ribbon.head - 1 - Math.min(clampedI + 1, ribbon.count - 1) + TRAIL_POINTS * 2) % TRAIL_POINTS;

        _vP0.subVectors(ribbon.worldPts[idx], cameraWorldPos).multiplyScalar(mpu);
        _vP1.subVectors(ribbon.worldPts[prevIdx], cameraWorldPos).multiplyScalar(mpu);
        _vSegDir.subVectors(_vP0, _vP1);
        if (_vSegDir.lengthSq() < 1e-6) _vSegDir.set(0, 0, -1).applyQuaternion(bot.quaternion);
        else _vSegDir.normalize();

        _vToCam.copy(_vP0).negate().normalize();
        _vSide.crossVectors(_vSegDir, _vToCam);
        if (_vSide.lengthSq() < 1e-6) _vSide.set(1, 0, 0);
        else _vSide.normalize();

        const ageFrac = clampedI / Math.max(ribbon.count - 1, 1);
        const fade = i < ribbon.count ? Math.pow(1 - ageFrac, 1.75) * (1 - Math.exp(-clampedI * 0.8)) : 0;
        const hw = ribbon.halfWidths[idx] * (0.55 + ageFrac * 2.1);

        const vBase = i * 6;
        posArr[vBase] = _vP0.x + _vSide.x * hw;
        posArr[vBase + 1] = _vP0.y + _vSide.y * hw;
        posArr[vBase + 2] = _vP0.z + _vSide.z * hw;
        posArr[vBase + 3] = _vP0.x - _vSide.x * hw;
        posArr[vBase + 4] = _vP0.y - _vSide.y * hw;
        posArr[vBase + 5] = _vP0.z - _vSide.z * hw;

        colArr[vBase] = _cTrail.r * fade;
        colArr[vBase + 1] = _cTrail.g * fade;
        colArr[vBase + 2] = _cTrail.b * fade;
        colArr[vBase + 3] = _cTrail.r * fade;
        colArr[vBase + 4] = _cTrail.g * fade;
        colArr[vBase + 5] = _cTrail.b * fade;
      }

      ribbon.posAttr.needsUpdate = true;
      ribbon.colorAttr.needsUpdate = true;
    }
  }

  public dispose(): void {
    this.disposed = true;
    for (const slot of this.slots) {
      slot.rig.hullMat.dispose();
      slot.rig.secondaryMat.dispose();
      slot.rig.accentMat.dispose();
      slot.rig.canopyMat.dispose();
      for (const m of slot.rig.glbHullMats) m.dispose();
      for (const m of slot.rig.glbDetailMats) m.dispose();
      for (const m of slot.rig.glbCanopyMats) m.dispose();
      slot.rig.leftNavMat.dispose();
      slot.rig.rightNavMat.dispose();
      slot.rig.strobeMat.dispose();
      for (const fm of slot.rig.flameMats) fm.dispose();
      slot.beaconMat.dispose();
      for (const r of slot.trails) {
        r.geo.dispose();
        r.mat.dispose();
      }
    }
    this.root.clear();
    this.trailGroup.clear();
  }
}
