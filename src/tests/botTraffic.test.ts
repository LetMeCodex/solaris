import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createJetSurfaceState } from '../flight/JetTelemetry';
import {
  BOT_ROSTER,
  computePlanetEnuFrame,
  latLonAltToWorld,
  stepBotFlightAI,
  type BotChatterEvent,
  type BotRuntimeState,
  type BotStuntKind,
  type BotWorldBody,
  type PlayerObservation,
} from '../flight/botTraffic';

function makeEarthBody(radius = 100): BotWorldBody {
  return {
    name: 'Earth',
    center: new THREE.Vector3(0, 0, 0),
    radius,
    radiusKm: 6371,
    quaternion: new THREE.Quaternion(),
    hasAtmosphere: true,
    sampleSurfaceRadius: () => radius,
  };
}

function makeSpaceBody(name: string, radius = 50, radiusKm = 3390): BotWorldBody {
  return {
    name,
    center: new THREE.Vector3(5000, 0, 0),
    radius,
    radiusKm,
    quaternion: new THREE.Quaternion(),
    hasAtmosphere: false,
  };
}

function makeBot(index = 0): BotRuntimeState {
  const profile = BOT_ROSTER[index];
  return {
    profile,
    position: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    quaternion: new THREE.Quaternion(),
    bodyName: profile.homeBody,
    anchorLat: profile.homeLat,
    anchorLon: profile.homeLon,
    anchorAltKm: profile.cruiseAltKm,
    orbitPhaseRad: 0.4,
    orbitDirection: 1,
    speedMps: profile.cruiseSpeedMps,
    targetSpeedMps: profile.cruiseSpeedMps,
    throttle: 0.7,
    boost: 0,
    abStage: 0,
    headingRad: 0.2,
    pitchRad: 0,
    bankRad: 0,
    aoaDeg: 2.5,
    gLoad: 1,
    reaction: 'patrol',
    reactionTimer: 0,
    reactionDuration: 0,
    reactionCooldown: 0,
    stuntKind: 'none',
    stuntProgress: 0,
    stuntDuration: 0,
    stuntCooldown: 0,
    stuntSign: 1,
    stuntBaseHeadingRad: 0,
    stuntBasePitchRad: 0,
    wingmanSide: 1,
    wingmanAbeamM: 50,
    wingmanAftM: 32,
    wingmanAltOffsetM: 6,
    distanceToPlayerM: Infinity,
    greetedThisEncounter: false,
    initialized: false,
    surfaces: createJetSurfaceState(),
    seed: 1.23,
  };
}

function makePlayerOn(body: BotWorldBody, lat = 36.11, lon = -112.11, altKm = 1.0): PlayerObservation {
  const pos = latLonAltToWorld(body, lat, lon, altKm, new THREE.Vector3());
  const e = new THREE.Vector3();
  const n = new THREE.Vector3();
  const u = new THREE.Vector3();
  computePlanetEnuFrame(pos, body, e, n, u);
  const m = new THREE.Matrix4().makeBasis(e, u, n.clone().negate());
  const quat = new THREE.Quaternion().setFromRotationMatrix(m);
  const mpu = (body.radiusKm * 1000) / body.radius;
  const vel = new THREE.Vector3(0, 0, -1).applyQuaternion(quat).multiplyScalar(220 / mpu);
  return {
    position: pos,
    velocity: vel,
    quaternion: quat,
    speedMps: 220,
    altKm,
    rollRateRadS: 0,
    gLoad: 1,
    boosting: false,
    maneuver: 'none',
    bodyName: body.name,
    lat,
    lon,
    airDensity: body.hasAtmosphere ? 0.9 : 0,
  };
}

describe('Living Earth & Solar-System AI Bot Traffic', () => {
  it('roster spans all 3 airframes, all 6 skins, all 5 personalities, Earth and Solar System worlds', () => {
    const airframes = new Set(BOT_ROSTER.map((b) => b.airframe));
    const skins = new Set(BOT_ROSTER.map((b) => b.skin));
    const personalities = new Set(BOT_ROSTER.map((b) => b.personality));
    const bodies = new Set(BOT_ROSTER.map((b) => b.homeBody));
    const dynamicLocals = BOT_ROSTER.filter((b) => b.dynamicLocal);

    expect(BOT_ROSTER.length).toBeGreaterThanOrEqual(30);
    expect(dynamicLocals.length).toBe(6);
    expect([...airframes].sort()).toEqual(['gripen', 'kestrel', 'su30']);
    expect([...skins].sort()).toEqual([
      'aurora_jade',
      'flame_phantom',
      'myth_sovereign',
      'nebula_prism',
      'plasma_ion',
      'stock',
    ]);
    expect(personalities.size).toBe(5);
    expect(bodies.has('Earth')).toBe(true);
    expect(bodies.has('Moon')).toBe(true);
    expect(bodies.has('Mars')).toBe(true);
    expect(bodies.has('Saturn')).toBe(true);
    expect(bodies.has('Jupiter')).toBe(true);
  });

  it('greets the real player with a wing-rock salute and chatter when spotting them within range', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bot = makeBot(0);
    const player = makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.0);
    // Place bot 900 m ahead-right of player
    bot.position.copy(player.position).add(new THREE.Vector3(900 / mpu, 0, 0));
    bot.initialized = true;

    const chatter: BotChatterEvent[] = [];
    stepBotFlightAI(bot, {
      dt: 1 / 60,
      timeSec: 1.0,
      body: earth,
      player,
      mpu,
      activeWingmen: 0,
      onChatter: (e) => chatter.push(e),
    });

    expect(bot.reaction).toBe('greet-wing-rock');
    expect(bot.greetedThisEncounter).toBe(true);
    expect(chatter.length).toBe(1);
    expect(chatter[0].callsign).toBe(bot.profile.callsign);
  });

  it('transitions from greeting into smooth echelon wingman formation matching player flight', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bot = makeBot(1); // KITSUNE-4 sightseer
    const player = makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.0);
    bot.position.copy(player.position).add(new THREE.Vector3(600 / mpu, 0, 0));
    bot.initialized = true;

    for (let i = 0; i < 320; i++) {
      stepBotFlightAI(bot, {
        dt: 1 / 60,
        timeSec: i / 60,
        body: earth,
        player,
        mpu,
        activeWingmen: 0,
      });
    }

    expect(bot.reaction).toBe('form-up-wingman');
    expect(Number.isFinite(bot.position.x)).toBe(true);
    expect(Number.isFinite(bot.quaternion.w)).toBe(true);
    expect(bot.speedMps).toBeGreaterThan(100);
  });

  it('executes evasive high-G break turn when the player gets dangerously close head-on', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bot = makeBot(0);
    const player = makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.2);
    // Place bot 24 m from player (< 32 m safety break envelope)
    bot.position.copy(player.position).add(new THREE.Vector3(24 / mpu, 0, 0));
    bot.initialized = true;

    stepBotFlightAI(bot, {
      dt: 1 / 60,
      timeSec: 2.0,
      body: earth,
      player,
      mpu,
      activeWingmen: 0,
    });

    expect(bot.reaction).toBe('evade-break');
    expect(bot.abStage).toBe(3);
    expect(bot.gLoad).toBeGreaterThan(2.5);
  });

  it('responds with a showoff stunt when the player boosts or performs maneuvers nearby', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bot = makeBot(0); // VIPER-2 stunt-ace
    const player: PlayerObservation = {
      ...makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.4),
      boosting: true,
      maneuver: 'cobra',
      gLoad: 4.5,
    };
    bot.position.copy(player.position).add(new THREE.Vector3(450 / mpu, 0, 0));
    bot.initialized = true;
    bot.greetedThisEncounter = true;

    stepBotFlightAI(bot, {
      dt: 1 / 60,
      timeSec: 5.0,
      body: earth,
      player,
      mpu,
      activeWingmen: 0,
    });

    expect(bot.reaction).toBe('stunt-showoff');
    expect(bot.stuntKind).not.toBe('none');
  });

  it('completes all 6 aerobatic maneuvers cleanly with finite transforms and terrain safety', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const stunts: BotStuntKind[] = ['aileron-roll', 'barrel-roll', 'loop', 'immelmann', 'split-s', 'cobra'];

    for (const kind of stunts) {
      const bot = makeBot(2);
      latLonAltToWorld(earth, 35.6, 139.7, 1.6, bot.position);
      bot.initialized = true;
      bot.reaction = 'stunt';
      bot.stuntKind = kind;
      bot.stuntDuration = 3.0;
      bot.stuntProgress = 0;

      let maxAoa = 0;
      for (let i = 0; i < 200; i++) {
        stepBotFlightAI(bot, {
          dt: 1 / 60,
          timeSec: i / 60,
          body: earth,
          player: null,
          mpu,
          activeWingmen: 0,
        });
        maxAoa = Math.max(maxAoa, bot.aoaDeg);
        expect(Number.isFinite(bot.position.x)).toBe(true);
        expect(Number.isFinite(bot.position.y)).toBe(true);
        expect(Number.isFinite(bot.position.z)).toBe(true);
        expect(bot.position.distanceTo(earth.center)).toBeGreaterThan(earth.radius);
      }
      expect(bot.stuntKind).toBe('none');
      if (kind === 'cobra') {
        expect(maxAoa).toBeGreaterThan(45);
      }
    }
  });

  it('flies smoothly around alien Solar System bodies (Mars) without NaN or crashing into surface', () => {
    const mars = makeSpaceBody('Mars', 50, 3390);
    const mpu = (mars.radiusKm * 1000) / mars.radius;
    const marsIdx = BOT_ROSTER.findIndex((b) => b.homeBody === 'Mars');
    expect(marsIdx).toBeGreaterThanOrEqual(0);
    const bot = makeBot(marsIdx);
    const player = makePlayerOn(mars, -13.9, -59.2, 22);

    for (let i = 0; i < 180; i++) {
      stepBotFlightAI(bot, {
        dt: 1 / 30,
        timeSec: i / 30,
        body: mars,
        player,
        mpu,
        activeWingmen: 0,
      });
    }

    expect(Number.isFinite(bot.position.x)).toBe(true);
    expect(bot.position.distanceTo(mars.center)).toBeGreaterThan(mars.radius);
    expect(bot.speedMps).toBeGreaterThan(300);
  });
});
