import * as THREE from 'three';
import { createJetSurfaceState, type JetAirframeId } from '../JetTelemetry';
import { JET_SKIN_BY_ID } from '../JetSkins';
import { BOT_ROSTER } from './BotRoster';
import { BotAircraftPool } from './BotAircraftPool';
import { computePlanetEnuFrame, latLonAltToWorld, stepBotFlightAI } from './BotFlightAI';
import type {
  BotChatterEvent,
  BotPilotProfile,
  BotRuntimeState,
  BotStuntKind,
  BotTelemetryContact,
  BotWorldBody,
  PlayerObservation,
} from './BotTypes';

export type ProjectDirectionFn = (
  dir: THREE.Vector3,
) => { x: number; y: number; on: boolean; angle: number } | null;

export interface BotTrafficUpdateInput {
  dt: number;
  timeSec: number;
  bodiesByName: ReadonlyMap<string, BotWorldBody>;
  nearestBody: BotWorldBody;
  player: PlayerObservation;
  cameraWorldPos: THREE.Vector3;
  projectDir: ProjectDirectionFn;
  ambientDarkness: number;
  worldTintHex: number;
  /** Suppress HUD labels in cinematic fly-by camera mode while keeping 3D bots flying live! */
  suppressHudContacts?: boolean;
}

export interface BotTrafficSnapshot {
  enabled: boolean;
  showLabels: boolean;
  totalBots: number;
  activeOnCurrentWorld: number;
  rendered3D: number;
  wingmenCount: number;
  nearestCallsign: string | null;
  nearestDistKm: number | null;
  bots: Array<{
    id: string;
    callsign: string;
    airframe: JetAirframeId;
    skin: string;
    personality: string;
    reaction: string;
    stuntKind: string;
    bodyName: string;
    distKm: number;
    speedMps: number;
  }>;
}

const MAX_HUD_CONTACTS = 8;
const CHATTER_DISPLAY_SEC = 5.6;
const CHATTER_MIN_GAP_SEC = 6.5;

const _vEast = new THREE.Vector3();
const _vNorth = new THREE.Vector3();
const _vUp = new THREE.Vector3();
const _vRel = new THREE.Vector3();
const _vDir = new THREE.Vector3();
const _vBotFwd = new THREE.Vector3();
const _vPlayerFwd = new THREE.Vector3();
const _vPlayerFwdHoriz = new THREE.Vector3();
const _vPlayerRightHoriz = new THREE.Vector3();
const _vBotFwdHoriz = new THREE.Vector3();

/**
 * Ground-up Living Air & Solar-System AI Traffic Manager.
 *
 * Simulates 34 distinct named AI pilots flying across Earth's cities/mountains/stratosphere
 * and every major Solar System world (Moon, Mars, Venus, Jupiter, Saturn's Rings, Mercury,
 * Neptune). Guarantees 6 lively multi-airframe, multi-skin local encounters wherever the
 * player flies, reacts dynamically to the player (wing-rock salutes, echelon wingman
 * formation, stunt showoffs/mirroring, admiring orbits, evasive collision breaks), renders
 * up to 6 nearest bots with real 3D Solaris `JetModel` meshes + contrails + strobes in
 * `overlayScene`, and exports clean HUD IFF contacts + cockpit MFD radar vectors + chatter.
 */
export class BotTrafficManager {
  public readonly pool: BotAircraftPool;
  public enabled = true;
  public showLabels = true;

  public readonly bots: BotRuntimeState[] = [];
  public readonly contacts: BotTelemetryContact[] = [];
  public activeChatter: (BotChatterEvent & { ageSec: number }) | null = null;
  public rendered3DCount = 0;

  private lastLocalSeedBody = '';
  private lastLocalSeedPos = new THREE.Vector3();
  private hasSeededLocal = false;
  private lastChatterAt = -99;
  private readonly sortedNearby: BotRuntimeState[] = [];

  constructor(options?: { loadExternalGlbs?: boolean }) {
    this.pool = new BotAircraftPool(options?.loadExternalGlbs ?? true);
    BOT_ROSTER.forEach((profile, i) => {
      this.bots.push(this.createRuntimeState(profile, i));
    });
  }

  private createRuntimeState(profile: BotPilotProfile, index: number): BotRuntimeState {
    const side: 1 | -1 = index % 2 === 0 ? 1 : -1;
    return {
      profile,
      position: new THREE.Vector3(),
      velocity: new THREE.Vector3(),
      quaternion: new THREE.Quaternion(),
      bodyName: profile.homeBody,
      anchorLat: profile.homeLat,
      anchorLon: profile.homeLon,
      anchorAltKm: profile.cruiseAltKm,
      orbitPhaseRad: (index * 1.37) % (Math.PI * 2),
      orbitDirection: index % 3 === 0 ? -1 : 1,
      speedMps: profile.cruiseSpeedMps,
      targetSpeedMps: profile.cruiseSpeedMps,
      throttle: 0.72,
      boost: 0,
      abStage: 0,
      headingRad: (index * 0.91) % (Math.PI * 2),
      pitchRad: 0,
      bankRad: 0,
      aoaDeg: 2.5,
      gLoad: 1.0,
      reaction: profile.personality === 'sightseer' ? 'admiring' : 'patrol',
      reactionTimer: 0,
      reactionDuration: 0,
      reactionCooldown: 1.2 + (index % 5) * 0.6,
      stuntKind: 'none',
      stuntProgress: 0,
      stuntDuration: 0,
      stuntCooldown: 3.5 + (index % 6) * 1.4,
      stuntSign: side,
      stuntBaseHeadingRad: 0,
      stuntBasePitchRad: 0,
      wingmanSide: side,
      wingmanAbeamM: 42 + (index % 3) * 14,
      wingmanAftM: 28 + (index % 3) * 12,
      wingmanAltOffsetM: (index % 2 === 0 ? 1 : -1) * (6 + (index % 3) * 4),
      distanceToPlayerM: Infinity,
      greetedThisEncounter: false,
      initialized: false,
      surfaces: createJetSurfaceState(),
      seed: index * 1.6180339887 + 0.42,
    };
  }

  /** Shift all bots and contrail ribbons cleanly during floating-origin rebasing or world spin. */
  public shiftOriginAndSpin(delta: THREE.Vector3, rot: THREE.Quaternion | null, centre: THREE.Vector3): void {
    for (const bot of this.bots) {
      if (!bot.initialized) continue;
      if (rot) {
        bot.position.sub(centre).applyQuaternion(rot).add(centre);
        bot.velocity.applyQuaternion(rot);
        bot.quaternion.premultiply(rot).normalize();
      } else {
        bot.position.add(delta);
      }
    }
    if (this.hasSeededLocal) {
      if (rot) this.lastLocalSeedPos.sub(centre).applyQuaternion(rot).add(centre);
      else this.lastLocalSeedPos.add(delta);
    }
    this.pool.shift(delta, rot, centre);
  }

  /**
   * Immediately stage the 6 dynamic local encounter pilots in scenic, varied, non-colliding
   * positions right around the player's current airspace (works on Earth AND any Solar System planet!).
   */
  public reseedAroundPlayer(body: BotWorldBody, player: PlayerObservation): void {
    const mpu = (body.radiusKm * 1000) / Math.max(body.radius, 1e-6);
    const invMpu = 1 / Math.max(mpu, 1e-6);
    const isSpace = !body.hasAtmosphere || body.name !== 'Earth';
    const scale = isSpace ? Math.max(6, Math.min(45, body.radiusKm / 450)) : 1.0;

    computePlanetEnuFrame(player.position, body, _vEast, _vNorth, _vUp);
    _vPlayerFwd.set(0, 0, -1).applyQuaternion(player.quaternion);
    _vPlayerFwdHoriz.copy(_vPlayerFwd).addScaledVector(_vUp, -_vPlayerFwd.dot(_vUp));
    if (_vPlayerFwdHoriz.lengthSq() < 1e-8) _vPlayerFwdHoriz.copy(_vNorth);
    else _vPlayerFwdHoriz.normalize();
    _vPlayerRightHoriz.crossVectors(_vPlayerFwdHoriz, _vUp).normalize();

    const playerHeadingRad = Math.atan2(_vPlayerFwdHoriz.dot(_vEast), _vPlayerFwdHoriz.dot(_vNorth));

    // Curated immediate visual staging offsets around player: (fwdM, rightM, altDeltaM, headingOffsetDeg, speedMul)
    // Placed right in the player's forward sightline so multiple distinct jets & skins are immediately visible on ENGAGE!
    const staging: ReadonlyArray<[number, number, number, number, number]> = [
      [76, 38, -2, 0, 1.0],         // VIPER-2 (Su-30 Flame Phantom): starboard echelon wingman right in chase frame!
      [112, -48, 2, 0, 1.0],        // KITSUNE-4 (Gripen Aurora Jade): ahead-port rocking wings in greeting!
      [165, -24, 6, -3, 1.02],      // SHIVA-1 (Su-30 Myth Sovereign): ahead performing live barrel roll across the sky!
      [185, 68, -14, 4, 1.02],      // ASTRAL-7 (Kestrel Plasma Ion): ahead-right weaving canyon/skyline flight!
      [440, 48, 42, -22, 1.24],     // LYRA-9 (Gripen Nebula Prism): high contrail cruiser crossing upper sky!
      [125, 86, 4, -4, 1.0],        // VALKYRIE-3 (Su-30 Stock Naval): starboard scenic escort!
    ];

    let slotIdx = 0;
    // anchorAltKm is AGL above local oblate terrain/surface so it works identically at Sea Level, Grand Canyon, and Everest!
    const baseAltKm = Math.max(isSpace ? Math.max(8, body.radiusKm * 0.01) : 0.38, player.altKm);

    // Anchor dynamic local bots 4.5 km AHEAD of the player's flight heading so they cruise WITH your vista!
    const leadKm = isSpace ? Math.max(35, body.radiusKm * 0.03) : 4.5;
    const leadLatDeg = (leadKm / Math.max(body.radiusKm, 100)) * (180 / Math.PI) * Math.cos(playerHeadingRad);
    const cosLat = Math.max(0.22, Math.cos((player.lat * Math.PI) / 180));
    const leadLonDeg = ((leadKm / Math.max(body.radiusKm, 100)) * (180 / Math.PI) * Math.sin(playerHeadingRad)) / cosLat;

    for (const bot of this.bots) {
      if (!bot.profile.dynamicLocal) continue;
      const st = staging[slotIdx % staging.length];
      slotIdx++;

      const fwdM = st[0] * scale;
      const rightM = st[1] * scale;
      const altDeltaM = st[2] * scale;
      const hdgOffsetRad = (st[3] * Math.PI) / 180;

      bot.bodyName = body.name;
      bot.anchorLat = THREE.MathUtils.clamp(player.lat + leadLatDeg, -82, 82);
      bot.anchorLon = player.lon + leadLonDeg;
      bot.anchorAltKm = Math.max(isSpace ? 6 : 0.35, baseAltKm + altDeltaM / 1000);
      bot.headingRad = playerHeadingRad + hdgOffsetRad;
      bot.pitchRad = 0;
      bot.bankRad = 0;
      bot.speedMps = Math.max(150, player.speedMps * st[4]);
      bot.targetSpeedMps = bot.speedMps;
      bot.orbitPhaseRad = (playerHeadingRad + slotIdx * 0.45) % (Math.PI * 2);

      bot.position
        .copy(player.position)
        .addScaledVector(_vPlayerFwdHoriz, fwdM * invMpu)
        .addScaledVector(_vPlayerRightHoriz, rightM * invMpu)
        .addScaledVector(_vUp, altDeltaM * invMpu);
      bot.quaternion.copy(player.quaternion);
      bot.velocity.copy(_vPlayerFwdHoriz).multiplyScalar(bot.speedMps * invMpu);

      // Keep safely above true oblate terrain/surface radius (NEVER clamp up to equatorial body.radius!)
      let surfR = body.radius;
      if (body.sampleSurfaceRadius) {
        const sr = body.sampleSurfaceRadius(bot.position);
        if (Number.isFinite(sr) && sr > 0) surfR = sr;
      }
      const floorR = surfR + (isSpace ? 5.0 : 0.24) * (body.radius / Math.max(body.radiusKm, 1));
      if (bot.position.distanceTo(body.center) < floorR) {
        _vUp.subVectors(bot.position, body.center).normalize();
        bot.position.copy(body.center).addScaledVector(_vUp, floorR);
      }

      // Immediately assign living, complementary first-impression behaviors across the 6 local pilots!
      bot.greetedThisEncounter = slotIdx === 1 || slotIdx === 3;
      bot.reactionTimer = 0;
      bot.stuntKind = 'none';
      bot.stuntProgress = 0;
      if (slotIdx === 1) {
        // VIPER-2: right on starboard wing in formation (then breaks into stunts!)
        bot.reaction = 'form-up-wingman';
        bot.reactionDuration = 16;
        bot.reactionCooldown = 0;
        bot.wingmanSide = 1;
        bot.wingmanAbeamM = 38;
        bot.wingmanAftM = -18; // slightly forward-abeam so player clearly sees the Flame Phantom Su-30!
        bot.wingmanAltOffsetM = 6;
        bot.stuntCooldown = 6.5;
      } else if (slotIdx === 2) {
        // KITSUNE-4: ahead-port performing live double wing-rock salute & greeting!
        bot.reaction = 'greet-wing-rock';
        bot.reactionDuration = 4.5;
        bot.reactionCooldown = 0;
        bot.wingmanSide = -1;
        bot.wingmanAbeamM = 46;
        bot.wingmanAftM = -10;
        bot.wingmanAltOffsetM = 10;
        bot.stuntCooldown = 9.0;
      } else if (slotIdx === 3) {
        // SHIVA-1: performing a dramatic barrel roll right in front of the player!
        bot.reaction = 'stunt-showoff';
        bot.stuntKind = 'barrel-roll';
        bot.stuntDuration = 4.6;
        bot.stuntProgress = 0.08;
        bot.stuntBaseHeadingRad = bot.headingRad;
        bot.stuntBasePitchRad = 0;
        bot.reactionDuration = 4.6;
        bot.reactionCooldown = 1.5;
        bot.stuntCooldown = 8.0;
      } else {
        bot.reaction = 'admiring';
        bot.reactionDuration = 8;
        bot.reactionCooldown = 2.0 + slotIdx * 1.2;
        bot.stuntCooldown = 4.5 + slotIdx * 1.5;
      }
      bot.initialized = true;
    }

    this.lastLocalSeedBody = body.name;
    this.lastLocalSeedPos.copy(player.position);
    this.hasSeededLocal = true;
    this.pool.resetTrails();
  }

  /** Force the nearest bot to immediately execute a specific stunt (great for demos & QA!). */
  public triggerNearbyStunt(kind: BotStuntKind = 'barrel-roll'): string | null {
    const nearest = this.sortedNearby[0];
    if (!nearest) return null;
    nearest.reaction = 'stunt-showoff';
    nearest.reactionTimer = 0;
    nearest.stuntKind = kind;
    nearest.stuntProgress = 0;
    nearest.stuntDuration = kind === 'loop' ? 6.5 : kind === 'cobra' ? 3.8 : 4.0;
    nearest.stuntBaseHeadingRad = nearest.headingRad;
    nearest.stuntBasePitchRad = nearest.pitchRad;
    return nearest.profile.callsign;
  }

  /** Toggle the entire AI traffic system on/off cleanly. */
  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.pool.hideAll();
      this.contacts.length = 0;
      this.activeChatter = null;
      this.rendered3DCount = 0;
    }
  }

  public update(input: BotTrafficUpdateInput): void {
    const { dt, timeSec, bodiesByName, nearestBody, player, cameraWorldPos, projectDir } = input;
    if (!this.enabled) {
      this.pool.hideAll();
      this.contacts.length = 0;
      this.rendered3DCount = 0;
      return;
    }

    const nearestMpu = (nearestBody.radiusKm * 1000) / Math.max(nearestBody.radius, 1e-6);

    // Reseed the 6 dynamic local encounter bots if player spawned, flew > 14 km past the corridor, or switched planets!
    const movedKm = this.hasSeededLocal
      ? (player.position.distanceTo(this.lastLocalSeedPos) * nearestMpu) / 1000
      : Infinity;
    const reseedThresholdKm = nearestBody.name === 'Earth' ? 14 : Math.max(120, nearestBody.radiusKm * 0.22);
    if (!this.hasSeededLocal || this.lastLocalSeedBody !== nearestBody.name || movedKm > reseedThresholdKm) {
      this.reseedAroundPlayer(nearestBody, player);
    }

    // Count active wingmen so at most 2 bots lock into close echelon formation simultaneously
    let activeWingmen = 0;
    for (const bot of this.bots) {
      if (bot.reaction === 'form-up-wingman' && bot.bodyName === nearestBody.name) activeWingmen++;
    }

    const onChatter = (ev: BotChatterEvent): void => {
      if (timeSec - this.lastChatterAt < CHATTER_MIN_GAP_SEC) return;
      this.lastChatterAt = timeSec;
      this.activeChatter = { ...ev, ageSec: 0 };
    };

    // Advance active chatter banner lifetime
    if (this.activeChatter) {
      this.activeChatter.ageSec = timeSec - this.activeChatter.timeSec;
      if (this.activeChatter.ageSec > CHATTER_DISPLAY_SEC) {
        this.activeChatter = null;
      }
    }

    // Step AI simulation for all bots on the player's current world + lightweight orbital tick for other worlds
    this.sortedNearby.length = 0;
    for (const bot of this.bots) {
      const hostBody = bodiesByName.get(bot.bodyName);
      if (!hostBody) continue;

      if (hostBody.name === nearestBody.name) {
        const beforeWingman = bot.reaction === 'form-up-wingman';
        stepBotFlightAI(bot, {
          dt,
          timeSec,
          body: hostBody,
          player,
          mpu: nearestMpu,
          activeWingmen,
          onChatter,
        });
        const afterWingman = bot.reaction === 'form-up-wingman';
        if (!beforeWingman && afterWingman) activeWingmen++;
        else if (beforeWingman && !afterWingman) activeWingmen = Math.max(0, activeWingmen - 1);
        this.sortedNearby.push(bot);
      } else {
        // Lightweight scenic orbital propagation on distant worlds so every planet is alive when you arrive!
        bot.orbitPhaseRad = (bot.orbitPhaseRad + 0.045 * bot.orbitDirection * Math.min(dt, 0.08)) % (Math.PI * 2);
        const rDeg = (bot.profile.orbitRadiusKm / Math.max(hostBody.radiusKm, 100)) * (180 / Math.PI);
        const lat = THREE.MathUtils.clamp(bot.anchorLat + Math.sin(bot.orbitPhaseRad) * rDeg, -80, 80);
        const lon = bot.anchorLon + Math.cos(bot.orbitPhaseRad) * rDeg;
        latLonAltToWorld(hostBody, lat, lon, bot.anchorAltKm, bot.position);
        bot.distanceToPlayerM = Infinity;
        bot.initialized = true;
      }
    }

    this.sortedNearby.sort((a, b) => a.distanceToPlayerM - b.distanceToPlayerM);

    // Sync top 6 nearest visible bots into pooled 3D JetModels + contrails + strobes in overlayScene
    this.rendered3DCount = this.pool.sync(
      this.sortedNearby,
      cameraWorldPos,
      nearestMpu,
      dt,
      timeSec,
      player.airDensity,
      input.ambientDarkness,
      input.worldTintHex,
    );

    // Build screen-projected HUD contacts & cockpit MFD NAV radar contacts
    this.contacts.length = 0;
    if (!this.showLabels) return;

    computePlanetEnuFrame(player.position, nearestBody, _vEast, _vNorth, _vUp);
    _vPlayerFwd.set(0, 0, -1).applyQuaternion(player.quaternion);
    _vPlayerFwdHoriz.copy(_vPlayerFwd).addScaledVector(_vUp, -_vPlayerFwd.dot(_vUp));
    if (_vPlayerFwdHoriz.lengthSq() < 1e-8) _vPlayerFwdHoriz.copy(_vNorth);
    else _vPlayerFwdHoriz.normalize();
    _vPlayerRightHoriz.crossVectors(_vPlayerFwdHoriz, _vUp).normalize();

    const maxContactKm = nearestBody.name === 'Earth' ? 42 : Math.max(300, nearestBody.radiusKm * 0.4);
    const kmPerUnit = nearestMpu / 1000;

    for (const bot of this.sortedNearby) {
      if (this.contacts.length >= MAX_HUD_CONTACTS) break;
      const distKm = bot.distanceToPlayerM / 1000;
      if (!Number.isFinite(distKm) || distKm > maxContactKm) continue;

      _vDir.subVectors(bot.position, cameraWorldPos);
      const proj = input.suppressHudContacts ? null : projectDir(_vDir);

      // Relative horizontal coordinates in player's own heading frame (for cockpit MFD NAV radar!)
      _vRel.subVectors(bot.position, player.position).multiplyScalar(kmPerUnit);
      const radarRightKm = _vRel.dot(_vPlayerRightHoriz);
      const radarFwdKm = _vRel.dot(_vPlayerFwdHoriz);

      _vBotFwd.set(0, 0, -1).applyQuaternion(bot.quaternion);
      _vBotFwdHoriz.copy(_vBotFwd).addScaledVector(_vUp, -_vBotFwd.dot(_vUp));
      const radarRelHeadingRad =
        _vBotFwdHoriz.lengthSq() > 1e-8
          ? Math.atan2(_vBotFwdHoriz.dot(_vPlayerRightHoriz), _vBotFwdHoriz.dot(_vPlayerFwdHoriz))
          : 0;

      const altKm = Math.max(0, (bot.position.distanceTo(nearestBody.center) - nearestBody.radius) * kmPerUnit);
      const skinSpec = JET_SKIN_BY_ID[bot.profile.skin];

      this.contacts.push({
        id: bot.profile.id,
        callsign: bot.profile.callsign,
        squadron: bot.profile.squadron,
        airframe: bot.profile.airframe,
        skinId: bot.profile.skin,
        skinLabel: skinSpec?.name ?? bot.profile.skin,
        personality: bot.profile.personality,
        reaction: bot.reaction,
        stuntKind: bot.stuntKind,
        distKm,
        altKm,
        speedMps: bot.speedMps,
        x: proj?.x ?? -999,
        y: proj?.y ?? -999,
        on: Boolean(proj?.on),
        angle: proj?.angle ?? 0,
        radarRightKm,
        radarFwdKm,
        radarRelHeadingRad,
        accentHex: bot.profile.accentHex,
        isSpace: nearestBody.name !== 'Earth',
      });
    }
  }

  public getSnapshot(): BotTrafficSnapshot {
    const nearest = this.sortedNearby[0];
    let wingmenCount = 0;
    for (const b of this.sortedNearby) {
      if (b.reaction === 'form-up-wingman') wingmenCount++;
    }
    return {
      enabled: this.enabled,
      showLabels: this.showLabels,
      totalBots: this.bots.length,
      activeOnCurrentWorld: this.sortedNearby.length,
      rendered3D: this.rendered3DCount,
      wingmenCount,
      nearestCallsign: nearest?.profile.callsign ?? null,
      nearestDistKm: nearest && Number.isFinite(nearest.distanceToPlayerM)
        ? Number((nearest.distanceToPlayerM / 1000).toFixed(3))
        : null,
      bots: this.sortedNearby.slice(0, 10).map((b) => ({
        id: b.profile.id,
        callsign: b.profile.callsign,
        airframe: b.profile.airframe,
        skin: b.profile.skin,
        personality: b.profile.personality,
        reaction: b.reaction,
        stuntKind: b.stuntKind,
        bodyName: b.bodyName,
        distKm: Number((b.distanceToPlayerM / 1000).toFixed(3)),
        speedMps: Math.round(b.speedMps),
      })),
    };
  }

  public dispose(): void {
    this.pool.dispose();
    this.contacts.length = 0;
    this.sortedNearby.length = 0;
    this.activeChatter = null;
  }
}
