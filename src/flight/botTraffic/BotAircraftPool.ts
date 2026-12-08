import * as THREE from 'three';
import { AIRFRAMES, JetModel } from '../JetModel';
import type { JetAirframeId } from '../JetTelemetry';
import type { CanopyTintId, JetSkinId } from '../JetSkins';
import type { BotRuntimeState } from './BotTypes';

const TRAIL_POINTS = 36;
const TRAIL_SAMPLE_INTERVAL = 0.065;
const MAX_VISIBLE_DISTANCE_M = 48_000;
const MAX_SEGMENT_JUMP_M = 420;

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

interface BotVisualSlot {
  readonly airframe: JetAirframeId;
  readonly model: JetModel;
  readonly container: THREE.Group;
  readonly trails: [ContrailRibbon, ContrailRibbon];
  readonly beacon: THREE.Sprite;
  readonly beaconMat: THREE.SpriteMaterial;
  assignedBotId: string | null;
  activeSkin: JetSkinId | null;
  activeCanopy: CanopyTintId | null;
  lastTrailTime: number;
  glbLoaded: boolean;
}

let sharedBeaconTex: THREE.CanvasTexture | null = null;
let sharedRibbonTex: THREE.CanvasTexture | null = null;

function getBeaconTexture(): THREE.CanvasTexture {
  if (sharedBeaconTex) return sharedBeaconTex;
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

/** Soft cross-section vapor texture (Gaussian bell across V so contrails NEVER have hard rectangular edges). */
function getRibbonTexture(): THREE.CanvasTexture {
  if (sharedRibbonTex) return sharedRibbonTex;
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
    opacity: 0.28,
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

/** Keep bot jets lightweight for 60 FPS: never cast into the player's 3-cascade CSM shadow pass. */
function optimizeBotAirframeMeshes(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) {
      mesh.castShadow = false;
      mesh.receiveShadow = false;
    }
  });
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
 * Pooled 60 FPS 3D visual fleet for AI traffic rendered inside `JetController.overlayScene`
 * (camera-centered metres, 0.05..60,000 m, full PBR sun + IBL reflections).
 *
 * Pre-allocates 4 genuine Solaris `JetModel` slots (`2 x su30`, `1 x gripen`, `1 x kestrel`)
 * sharing downloaded GLB buffers and panel textures (with `castShadow = false` so the
 * player's 3-cascade CSM stays locked at 60 FPS), plus soft-feathered Gaussian wingtip
 * contrail ribbons with teleport break guards and long-range aviation strobe beacons.
 */
export class BotAircraftPool {
  public readonly root = new THREE.Group();
  private readonly slots: BotVisualSlot[] = [];
  private readonly trailGroup = new THREE.Group();
  private readonly loadExternalGlbs: boolean;
  private glbLoadStarted = false;
  private disposed = false;

  constructor(loadExternalGlbs = true) {
    this.loadExternalGlbs = loadExternalGlbs;
    this.root.name = 'solaris-bot-traffic-pool';
    this.root.add(this.trailGroup);

    // 4 pooled high-detail 3D slots covering all 3 Solaris airframes cleanly at 60 FPS
    const layout: JetAirframeId[] = ['su30', 'gripen', 'kestrel', 'su30'];

    for (const airframe of layout) {
      const model = new JetModel();
      model.setHoloAuraEnabled(false);
      model.root.visible = true;
      optimizeBotAirframeMeshes(model.root);

      const container = new THREE.Group();
      container.visible = false;
      container.add(model.root);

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

      const slot: BotVisualSlot = {
        airframe,
        model,
        container,
        trails,
        beacon,
        beaconMat,
        assignedBotId: null,
        activeSkin: null,
        activeCanopy: null,
        lastTrailTime: -99,
        glbLoaded: airframe === 'kestrel',
      };
      this.slots.push(slot);
    }
  }

  /**
   * Stagger-load external Su-30MKK and JAS 39 Gripen GLBs one at a time AFTER the player
   * enters live flight, so FlyPreloader never competes for main-thread GLB parsing.
   */
  public startAirframeLoads(): void {
    if (this.glbLoadStarted || !this.loadExternalGlbs || typeof window === 'undefined') return;
    this.glbLoadStarted = true;
    const base = typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL ? import.meta.env.BASE_URL : '/';
    const pendingSlots = this.slots.filter((s) => s.airframe === 'su30' || s.airframe === 'gripen');

    const loadNext = (idx: number): void => {
      if (this.disposed || idx >= pendingSlots.length) return;
      const slot = pendingSlots[idx];
      const spec = AIRFRAMES[slot.airframe as 'su30' | 'gripen'];
      void slot.model
        .loadAirframe(`${base}${spec.url}`, spec.anchors, true)
        .then(() => {
          if (this.disposed) return;
          slot.glbLoaded = true;
          optimizeBotAirframeMeshes(slot.model.root);
          if (slot.activeSkin) slot.model.setSkin(slot.activeSkin);
          if (slot.activeCanopy) slot.model.setCanopyTint(slot.activeCanopy);
          slot.model.setHoloAuraEnabled(false);
        })
        .catch(() => {
          slot.glbLoaded = true;
        })
        .finally(() => {
          if (!this.disposed) window.setTimeout(() => loadNext(idx + 1), 220);
        });
    };

    window.setTimeout(() => loadNext(0), 650);
  }

  /** Clear all contrail ribbons cleanly (called on reseed or world teleport). */
  public resetTrails(): void {
    for (const slot of this.slots) {
      slot.trails[0].count = 0;
      slot.trails[1].count = 0;
      slot.trails[0].mesh.visible = false;
      slot.trails[1].mesh.visible = false;
      slot.lastTrailTime = -99;
    }
  }

  /** Rebase stored contrail world points when Solaris shifts floating origin or rotates world. */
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

  /** Hide all slots immediately (e.g. when traffic is disabled or player leaves jet). */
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

  /**
   * Bind up to 4 nearest visible bots to airframe-matched 3D slots and update their
   * camera-relative transforms (metres), skins, afterburners, surfaces, beacons, and contrails.
   */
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
    const claimedSlots = new Set<BotVisualSlot>();
    const assignments = new Map<BotVisualSlot, BotRuntimeState>();

    const visibleCandidates = nearestBots.filter((b) => b.distanceToPlayerM <= MAX_VISIBLE_DISTANCE_M);
    const assignedBotIds = new Set<string>();

    // Pass 1: Keep existing slot bindings stable (prevents contrail resets!) when still nearby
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

    // Pass 2: Assign remaining nearby bots to free slots matching exact airframe first, then any free slot
    for (const bot of visibleCandidates) {
      if (assignedBotIds.has(bot.profile.id)) continue;
      let slot = this.slots.find((s) => !claimedSlots.has(s) && s.airframe === bot.profile.airframe);
      if (!slot) slot = this.slots.find((s) => !claimedSlots.has(s));
      if (!slot) break;
      claimedSlots.add(slot);
      assignments.set(slot, bot);
      assignedBotIds.add(bot.profile.id);
    }

    const vacuum = 1 - THREE.MathUtils.clamp(airDensity, 0, 1);
    let renderedCount = 0;

    for (const slot of this.slots) {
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

      const reassigned = slot.assignedBotId !== bot.profile.id;
      if (reassigned) {
        slot.assignedBotId = bot.profile.id;
        slot.trails[0].count = 0;
        slot.trails[1].count = 0;
        slot.lastTrailTime = -99;
      }

      if (slot.activeSkin !== bot.profile.skin) {
        slot.activeSkin = bot.profile.skin;
        slot.model.setSkin(bot.profile.skin);
      }
      if (slot.activeCanopy !== bot.profile.canopyTint) {
        slot.activeCanopy = bot.profile.canopyTint;
        slot.model.setCanopyTint(bot.profile.canopyTint);
      }

      // Position in camera-centered metres inside JetController.overlayScene!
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

      // Update real JetModel shaders, afterburner plumes, nozzle glow, and articulated control surfaces
      slot.model.setWorldTint(worldTintHex);
      slot.model.update(timeSec, bot.throttle, bot.boost, vacuum, {
        dt,
        surfaces: bot.surfaces,
        aoaDeg: bot.aoaDeg,
        airspeedMps: bot.speedMps,
        mach: bot.speedMps / 330,
        gLoad: bot.gLoad,
        airDensity,
        abStage: bot.abStage,
        boost: bot.boost,
        ambientDarkness,
        worldTintHex,
      });

      // Crisp aviation double-flash strobe + engine glint visible from far away (fades out up close!)
      const strobeCycle = (timeSec * 1.15 + bot.seed) % 1.0;
      const strobePulse =
        strobeCycle < 0.06 || (strobeCycle > 0.13 && strobeCycle < 0.18) ? 1.0 : 0.22;
      const distScale = THREE.MathUtils.clamp(camDistM * 0.011, 3.5, 220);
      slot.beacon.scale.setScalar(distScale * (0.75 + strobePulse * 0.45));
      _cAccent.set(bot.profile.accentHex);
      slot.beaconMat.color.lerpColors(_cAccent, _cIce, strobePulse > 0.5 ? 0.8 : 0.35);
      slot.beaconMat.opacity = THREE.MathUtils.clamp(
        (0.24 + strobePulse * 0.6) * THREE.MathUtils.smoothstep(camDistM, 180, 560),
        0,
        0.85,
      );
      slot.beacon.visible = slot.beaconMat.opacity > 0.02;

      // Update soft-feathered twin wingtip contrails / space ion wake ribbons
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
      const tips = slot.model.wingtips;
      for (let t = 0; t < 2; t++) {
        const ribbon = slot.trails[t];
        const tipLocal = tips[t] ?? tips[0];
        _vWingWorld.copy(tipLocal).applyQuaternion(bot.quaternion).multiplyScalar(invMpu).add(bot.position);

        // Teleport / reseed discontinuity guard: NEVER draw a giant stretched plank across the sky!
        if (ribbon.count > 0) {
          const prevIdx = (ribbon.head - 1 + TRAIL_POINTS) % TRAIL_POINTS;
          const jumpM = ribbon.worldPts[prevIdx].distanceTo(_vWingWorld) * mpu;
          if (!Number.isFinite(jumpM) || jumpM > MAX_SEGMENT_JUMP_M) {
            ribbon.count = 0;
          }
        }

        ribbon.worldPts[ribbon.head].copy(_vWingWorld);
        ribbon.halfWidths[ribbon.head] = airDensity > 0.05 ? 0.26 + Math.min(0.24, (bot.gLoad - 1) * 0.05) : 0.48;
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
        // Crisp wispy fighter contrail width (0.25 m at wingtip -> ~1.15 m dissipated tail)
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
      slot.model.dispose();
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
