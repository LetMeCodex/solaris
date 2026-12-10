import * as THREE from 'three';
import { createJetSurfaceState, type JetAirframeId } from '../JetTelemetry';
import { JET_SKIN_BY_ID } from '../JetSkins';
import { BOT_ROSTER } from './BotRoster';
import { BotAircraftPool } from './BotAircraftPool';
import { computePlanetEnuFrame, latLonAltToWorld, stepBotFlightAI } from './BotFlightAI';
import {
  WorldBlackboard,
  buildPersonaTraits,
  createInitialMentalState,
} from './BotMind';
import type {
  BotChatterEvent,
  BotPilotProfile,
  BotRuntimeState,
  BotStuntKind,
  BotTelemetryContact,
  BotWorldBody,
  PlayerObservation,
  WorldPerception,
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
  world: WorldPerception;
  sunDirWorld?: THREE.Vector3;
  cameraWorldPos: THREE.Vector3;
  projectDir: ProjectDirectionFn;
  ambientDarkness: number;
  worldTintHex: number;
  suppressHudContacts?: boolean;
}

export interface BotTrafficSnapshot {
  enabled: boolean;
  showLabels: boolean;
  totalBots: number;
  activeOnCurrentWorld: number;
  rendered3D: number;
  realGlbSlots: number;
  wingmenCount: number;
  activeSocialEvents: number;
  nearestCallsign: string | null;
  nearestDistKm: number | null;
  bots: Array<{
    id: string;
    callsign: string;
    airframe: JetAirframeId;
    skin: string;
    personality: string;
    reaction: string;
    mood: string;
    thought: string;
    partner: string | null;
    stuntKind: string;
    bodyName: string;
    distKm: number;
    speedMps: number;
  }>;
}

const MAX_HUD_CONTACTS = 8;
const CHATTER_DISPLAY_SEC = 5.4;
const CHATTER_MIN_GAP_SEC = 4.2;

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
 * Ground-up Living Earth & Solar-System Emergent AI Traffic Manager.
 *
 * Powers 34 autonomous pilots with Dave Mark's Infinite Axis Utility System (IAUS),
 * Big-Five pilot traits, dynamic emotional drives, episodic memory, Shared World
 * Blackboard (bot-to-bot dogfights, squadrons, drag races, 2-turn conversations),
 * live weather/Sun/landmark awareness, and zero-stall 60 FPS procedural 3D aircraft.
 */
export class BotTrafficManager {
  public readonly pool: BotAircraftPool;
  public readonly blackboard = new WorldBlackboard();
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
  private readonly botById = new Map<string, BotRuntimeState>();

  constructor(options?: { loadExternalGlbs?: boolean }) {
    this.pool = new BotAircraftPool(options?.loadExternalGlbs ?? typeof window !== 'undefined');
    BOT_ROSTER.forEach((profile, i) => {
      const bot = this.createRuntimeState(profile, i);
      this.bots.push(bot);
      this.botById.set(profile.id, bot);
    });
  }

  private createRuntimeState(profile: BotPilotProfile, index: number): BotRuntimeState {
    const side: 1 | -1 = index % 2 === 0 ? 1 : -1;
    const seed = index * 1.6180339887 + 0.42;
    const traits = buildPersonaTraits(profile, seed);
    return {
      profile,
      traits,
      mind: createInitialMentalState(traits),
      memory: [],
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
      nextDecisionAt: 1.0 + (index % 6) * 0.45,
      partnerBotId: null,
      activeEventId: null,
      activityRole: 'none',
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
      wingmanAltOffsetM: (index % 2 === 0 ? 1 : -1) * (4 + (index % 3) * 3),
      distanceToPlayerM: Infinity,
      greetedThisEncounter: false,
      initialized: false,
      surfaces: createJetSurfaceState(),
      seed,
    };
  }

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
    this.blackboard.shift(delta, rot, centre);
    this.pool.shift(delta, rot, centre);
  }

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

    // Realistic initial human airspace distribution on world entry ONLY (no jarring close-range pop-in!):
    // Escort & 2-ship flights already cruising along believable valley/airway vectors well clear of mountains.
    const staging: ReadonlyArray<[number, number, number, number, number]> = [
      [260, 145, 35, -8, 1.0],        // VIPER-2 (Su-30 Flame Phantom): approaching cleanly from starboard ahead to join wing
      [440, -210, 75, 10, 1.02],      // KITSUNE-4 (Gripen Aurora Jade): inbound port quarter rocking wings in salute
      [780, -140, 165, -14, 1.05],    // SHIVA-1 (Su-30 Myth Sovereign): high-energy aerobatic ace patrolling ahead
      [960, 310, 130, -6, 1.02],      // ASTRAL-7 (Gripen Plasma Ion): wingman in 2-ship sightseeing flight
      [1750, 460, 360, -22, 1.16],    // LYRA-9 (Gripen Nebula Prism): high-altitude airway cruiser
      [1040, 385, 145, -6, 1.02],     // VALKYRIE-3 (Su-30 Stock Naval): 2-ship flight leader
    ];

    let slotIdx = 0;
    let playerSurfR = body.radius;
    if (body.sampleSurfaceRadius) {
      const psr = body.sampleSurfaceRadius(player.position);
      if (Number.isFinite(psr) && psr > 0) playerSurfR = psr;
    }
    const kmPerUnit = mpu / 1000;
    const playerAglKm = Math.max(0.45, (player.position.distanceTo(body.center) - playerSurfR) * kmPerUnit);
    const baseAglKm = Math.max(isSpace ? Math.max(8, body.radiusKm * 0.01) : 0.65, Math.min(playerAglKm, isSpace ? 80 : 3.2));

    const leadKm = isSpace ? Math.max(35, body.radiusKm * 0.03) : 6.0;
    const leadLatDeg = (leadKm / Math.max(body.radiusKm, 100)) * (180 / Math.PI) * Math.cos(playerHeadingRad);
    const cosLat = Math.max(0.22, Math.cos((player.lat * Math.PI) / 180));
    const leadLonDeg = ((leadKm / Math.max(body.radiusKm, 100)) * (180 / Math.PI) * Math.sin(playerHeadingRad)) / cosLat;

    this.blackboard.clear();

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
      // Store anchorAltKm as TRUE AGL above local mountains/terrain!
      bot.anchorAltKm = Math.max(isSpace ? 6 : 0.62, baseAglKm + altDeltaM / 1000);
      bot.headingRad = playerHeadingRad + hdgOffsetRad;
      bot.pitchRad = 0;
      bot.bankRad = 0;
      bot.speedMps = Math.max(165, Math.min(isSpace ? 6000 : 340, player.speedMps * st[4]));
      bot.targetSpeedMps = bot.speedMps;
      bot.orbitPhaseRad = (playerHeadingRad + slotIdx * 0.52) % (Math.PI * 2);

      bot.position
        .copy(player.position)
        .addScaledVector(_vPlayerFwdHoriz, fwdM * invMpu)
        .addScaledVector(_vPlayerRightHoriz, rightM * invMpu)
        .addScaledVector(_vUp, altDeltaM * invMpu);
      bot.quaternion.copy(player.quaternion);
      bot.velocity.copy(_vPlayerFwdHoriz).multiplyScalar(bot.speedMps * invMpu);

      let surfR = body.radius;
      if (body.sampleSurfaceRadius) {
        const sr = body.sampleSurfaceRadius(bot.position);
        if (Number.isFinite(sr) && sr > 0) surfR = sr;
      }
      const floorR = surfR + (isSpace ? 5.5 : 0.62) / Math.max(kmPerUnit, 1e-9);
      if (bot.position.distanceTo(body.center) < floorR) {
        _vUp.subVectors(bot.position, body.center).normalize();
        bot.position.copy(body.center).addScaledVector(_vUp, floorR);
      }

      bot.partnerBotId = null;
      bot.activeEventId = null;
      bot.activityRole = 'none';
      bot.greetedThisEncounter = slotIdx === 1 || slotIdx === 3;
      bot.reactionTimer = 0;
      bot.stuntKind = 'none';
      bot.stuntProgress = 0;
      bot.nextDecisionAt = 1.8 + slotIdx * 0.85;

      if (slotIdx === 1) {
        bot.reaction = 'form-up-wingman';
        bot.reactionDuration = 14;
        bot.reactionCooldown = 0;
        bot.wingmanSide = 1;
        bot.wingmanAbeamM = 38;
        bot.wingmanAftM = -18;
        bot.wingmanAltOffsetM = -2;
        bot.stuntCooldown = 6.0;
        bot.mind.currentThought = `Locked on Solaris One-One's starboard wing!`;
      } else if (slotIdx === 2) {
        bot.reaction = 'greet-wing-rock';
        bot.reactionDuration = 4.4;
        bot.reactionCooldown = 0;
        bot.wingmanSide = -1;
        bot.wingmanAbeamM = 46;
        bot.wingmanAftM = -10;
        bot.wingmanAltOffsetM = 4;
        bot.stuntCooldown = 8.0;
        bot.mind.currentThought = `Saluting Solaris One-One with a wing-rock!`;
      } else if (slotIdx === 3) {
        bot.reaction = 'stunt-showoff';
        bot.stuntKind = 'barrel-roll';
        bot.stuntDuration = 4.6;
        bot.stuntProgress = 0.08;
        bot.stuntBaseHeadingRad = bot.headingRad;
        bot.stuntBasePitchRad = 0;
        bot.reactionDuration = 4.6;
        bot.reactionCooldown = 1.5;
        bot.stuntCooldown = 7.5;
        bot.mind.currentThought = `Ripping an opening barrel roll across the sky!`;
      } else {
        bot.reaction = 'admiring';
        bot.reactionDuration = 6.5;
        bot.reactionCooldown = 1.5 + slotIdx * 0.8;
        bot.stuntCooldown = 4.0 + slotIdx * 1.2;
        bot.mind.currentThought = `Scanning nearby pilots and horizon for emergent adventures.`;
      }
      bot.initialized = true;
    }

    // Immediately kick off a live bot-to-bot interaction between ASTRAL-7 (slot 4) & VALKYRIE-3 (slot 6)
    // so the player immediately sees bots interacting WITH EACH OTHER too!
    const astral = this.botById.get('local-kestrel');
    const valkyrie = this.botById.get('local-valkyrie');
    if (astral && valkyrie) {
      const ev = this.blackboard.postEvent('squad-formation', valkyrie, 0, 14);
      ev.partnerId = astral.profile.id;
      valkyrie.partnerBotId = astral.profile.id;
      valkyrie.activeEventId = ev.id;
      valkyrie.activityRole = 'leader';
      valkyrie.reaction = 'bot-squad-fly';
      valkyrie.reactionDuration = 14;
      valkyrie.mind.currentThought = `Leading two-ship sightseeing flight with ${astral.profile.callsign}.`;

      astral.partnerBotId = valkyrie.profile.id;
      astral.activeEventId = ev.id;
      astral.activityRole = 'wingman';
      astral.reaction = 'bot-squad-fly';
      astral.reactionDuration = 14;
      astral.mind.currentThought = `Flying wingman on ${valkyrie.profile.callsign} — ready to race!`;
    }

    this.lastLocalSeedBody = body.name;
    this.lastLocalSeedPos.copy(player.position);
    this.hasSeededLocal = true;
    this.pool.resetTrails();
  }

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
    const { dt, timeSec, bodiesByName, nearestBody, player, world, cameraWorldPos, projectDir } = input;
    if (!this.enabled) {
      this.pool.hideAll();
      this.contacts.length = 0;
      this.rendered3DCount = 0;
      return;
    }

    const nearestMpu = (nearestBody.radiusKm * 1000) / Math.max(nearestBody.radius, 1e-6);

    // Stage local traffic ONLY ONCE per planet (or after a true landmark teleport > 120 km!).
    // NEVER mass-teleport bots every 14 km in front of the player!
    const movedKm = this.hasSeededLocal
      ? (player.position.distanceTo(this.lastLocalSeedPos) * nearestMpu) / 1000
      : Infinity;
    const teleportThresholdKm = nearestBody.name === 'Earth' ? 120 : Math.max(300, nearestBody.radiusKm * 0.45);
    if (!this.hasSeededLocal || this.lastLocalSeedBody !== nearestBody.name || movedKm > teleportThresholdKm) {
      this.reseedAroundPlayer(nearestBody, player);
    } else {
      // Organic horizon airway recycling: ONLY when a solo local bot has naturally flown > 26 km
      // beyond the player's visual range, re-enter it cleanly from 11-16 km ahead along an inbound airway!
      const isSpace = !nearestBody.hasAtmosphere || nearestBody.name !== 'Earth';
      const recycleDistM = isSpace ? Math.max(180_000, nearestBody.radiusKm * 45) : 26_000;
      const invMpu = 1 / Math.max(nearestMpu, 1e-6);
      const kmPerUnit = nearestMpu / 1000;
      computePlanetEnuFrame(player.position, nearestBody, _vEast, _vNorth, _vUp);
      _vPlayerFwd.set(0, 0, -1).applyQuaternion(player.quaternion);
      _vPlayerFwdHoriz.copy(_vPlayerFwd).addScaledVector(_vUp, -_vPlayerFwd.dot(_vUp));
      if (_vPlayerFwdHoriz.lengthSq() < 1e-8) _vPlayerFwdHoriz.copy(_vNorth);
      else _vPlayerFwdHoriz.normalize();
      _vPlayerRightHoriz.crossVectors(_vPlayerFwdHoriz, _vUp).normalize();
      const playerHdg = Math.atan2(_vPlayerFwdHoriz.dot(_vEast), _vPlayerFwdHoriz.dot(_vNorth));

      for (const bot of this.bots) {
        if (!bot.profile.dynamicLocal || bot.bodyName !== nearestBody.name) continue;
        if (bot.reaction === 'form-up-wingman' || bot.partnerBotId !== null) continue;
        const dM = bot.position.distanceTo(player.position) * nearestMpu;
        if (dM <= recycleDistM) continue;

        // Re-enter smoothly far beyond visual horizon (11–16 km ahead & flanking), cruising inward!
        const entryAheadM = (isSpace ? 95_000 : 12_500) + ((bot.seed * 1731) % (isSpace ? 45_000 : 3_500));
        const sideSign = bot.wingmanSide;
        const entrySideM = sideSign * ((isSpace ? 28_000 : 2_600) + ((bot.seed * 977) % (isSpace ? 18_000 : 2_400)));
        const entryAglKm = isSpace ? Math.max(10, nearestBody.radiusKm * 0.015) : 0.95 + ((bot.seed * 0.73) % 1.4);

        bot.position
          .copy(player.position)
          .addScaledVector(_vPlayerFwdHoriz, entryAheadM * invMpu)
          .addScaledVector(_vPlayerRightHoriz, entrySideM * invMpu);
        let surfR = nearestBody.radius;
        if (nearestBody.sampleSurfaceRadius) {
          const sr = nearestBody.sampleSurfaceRadius(bot.position);
          if (Number.isFinite(sr) && sr > 0) surfR = sr;
        }
        _vDir.subVectors(bot.position, nearestBody.center).normalize();
        bot.position.copy(nearestBody.center).addScaledVector(_vDir, surfR + entryAglKm / Math.max(kmPerUnit, 1e-9));

        // Anchor patrol corridor slightly ahead of player & fly naturally inbound!
        const leadKm = isSpace ? 45 : 7.0;
        const cosLat = Math.max(0.22, Math.cos((player.lat * Math.PI) / 180));
        bot.anchorLat = THREE.MathUtils.clamp(
          player.lat + (leadKm / Math.max(nearestBody.radiusKm, 100)) * (180 / Math.PI) * Math.cos(playerHdg),
          -82,
          82,
        );
        bot.anchorLon =
          player.lon + ((leadKm / Math.max(nearestBody.radiusKm, 100)) * (180 / Math.PI) * Math.sin(playerHdg)) / cosLat;
        bot.anchorAltKm = entryAglKm;
        // Inbound converging heading (never flying away immediately)
        bot.headingRad = playerHdg + Math.PI + sideSign * 0.35;
        bot.pitchRad = 0;
        bot.bankRad = 0;
        bot.greetedThisEncounter = false;
        bot.reaction = 'patrol';
        bot.reactionTimer = 0;
        bot.stuntKind = 'none';
        bot.stuntProgress = 0;
      }
      this.lastLocalSeedPos.copy(player.position);
    }

    this.blackboard.prune(timeSec);

    // Deliver scheduled 2-turn bot-to-bot conversational replies naturally!
    const dueReply = this.blackboard.popDueReply(timeSec);
    if (dueReply) {
      this.lastChatterAt = timeSec;
      this.activeChatter = { ...dueReply, ageSec: 0 };
    }

    let activeWingmen = 0;
    for (const bot of this.bots) {
      if (bot.reaction === 'form-up-wingman' && bot.bodyName === nearestBody.name) activeWingmen++;
    }

    const onChatter = (ev: BotChatterEvent): void => {
      if (timeSec - this.lastChatterAt < CHATTER_MIN_GAP_SEC) return;
      this.lastChatterAt = timeSec;
      this.activeChatter = { ...ev, ageSec: 0 };
    };

    if (this.activeChatter) {
      this.activeChatter.ageSec = timeSec - this.activeChatter.timeSec;
      if (this.activeChatter.ageSec > CHATTER_DISPLAY_SEC) {
        this.activeChatter = null;
      }
    }

    // Gather all bots on the player's current world for peer perception
    this.sortedNearby.length = 0;
    for (const bot of this.bots) {
      if (bot.bodyName === nearestBody.name) this.sortedNearby.push(bot);
    }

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
          world,
          nearbyBots: this.sortedNearby,
          blackboard: this.blackboard,
          sunDirWorld: input.sunDirWorld,
          mpu: nearestMpu,
          activeWingmen,
          onChatter,
        });
        const afterWingman = bot.reaction === 'form-up-wingman';
        if (!beforeWingman && afterWingman) activeWingmen++;
        else if (beforeWingman && !afterWingman) activeWingmen = Math.max(0, activeWingmen - 1);
      } else {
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

    // Zero-stall 60 FPS procedural 3D visual sync (up to 8 live multi-airframe jets simultaneously!)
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

    // Project HUD IFF diamonds + cockpit MFD radar vectors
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
      const partnerBot = bot.partnerBotId ? this.botById.get(bot.partnerBotId) : null;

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
        mood: bot.mind.mood,
        partnerCallsign: partnerBot?.profile.callsign ?? null,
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
      realGlbSlots: this.pool.realGlbSlotCount,
      wingmenCount,
      activeSocialEvents: this.blackboard.events.size,
      nearestCallsign: nearest?.profile.callsign ?? null,
      nearestDistKm:
        nearest && Number.isFinite(nearest.distanceToPlayerM)
          ? Number((nearest.distanceToPlayerM / 1000).toFixed(3))
          : null,
      bots: this.sortedNearby.slice(0, 10).map((b) => ({
        id: b.profile.id,
        callsign: b.profile.callsign,
        airframe: b.profile.airframe,
        skin: b.profile.skin,
        personality: b.profile.personality,
        reaction: b.reaction,
        mood: b.mind.mood,
        thought: b.mind.currentThought,
        partner: b.partnerBotId ? (this.botById.get(b.partnerBotId)?.profile.callsign ?? null) : null,
        stuntKind: b.stuntKind,
        bodyName: b.bodyName,
        distKm: Number((b.distanceToPlayerM / 1000).toFixed(3)),
        speedMps: Math.round(b.speedMps),
      })),
    };
  }

  public dispose(): void {
    this.blackboard.clear();
    this.pool.dispose();
    this.contacts.length = 0;
    this.sortedNearby.length = 0;
    this.activeChatter = null;
  }
}
