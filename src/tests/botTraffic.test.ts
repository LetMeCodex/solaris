import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createJetSurfaceState } from '../flight/JetTelemetry';
import {
  BOT_ROSTER,
  BotTrafficManager,
  WorldBlackboard,
  buildPersonaTraits,
  computePlanetEnuFrame,
  createInitialMentalState,
  latLonAltToWorld,
  stepBotFlightAI,
  type BotChatterEvent,
  type BotRuntimeState,
  type BotStuntKind,
  type BotWorldBody,
  type PlayerObservation,
  type WorldPerception,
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

function makeDefaultWorld(overrides: Partial<WorldPerception> = {}): WorldPerception {
  return {
    sunElevation: 0.45,
    cloudCover: 0.25,
    stormIntensity: 0,
    weatherLabel: 'Clear',
    landmarkName: 'Grand Canyon',
    ...overrides,
  };
}

function makeBot(index = 0): BotRuntimeState {
  const profile = BOT_ROSTER[index];
  const seed = index * 1.618 + 0.42;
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
    nextDecisionAt: 0,
    partnerBotId: null,
    activeEventId: null,
    activityRole: 'none',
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
    seed,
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

describe('Living Earth & Solar-System Emergent IAUS AI Bot System', () => {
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

  it('greets the real player with wing-rock salute, records episodic memory, and updates inner thought', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bb = new WorldBlackboard();
    const bot = makeBot(0);
    const player = makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.0);
    bot.position.copy(player.position).add(new THREE.Vector3(600 / mpu, 0, 0));
    bot.initialized = true;

    const chatter: BotChatterEvent[] = [];
    stepBotFlightAI(bot, {
      dt: 1 / 60,
      timeSec: 1.0,
      body: earth,
      player,
      world: makeDefaultWorld(),
      nearbyBots: [bot],
      blackboard: bb,
      mpu,
      activeWingmen: 0,
      onChatter: (e) => chatter.push(e),
    });

    expect(bot.reaction).toBe('greet-wing-rock');
    expect(bot.greetedThisEncounter).toBe(true);
    expect(bot.memory.some((m) => m.kind === 'met-player')).toBe(true);
    expect(bot.mind.currentThought.length).toBeGreaterThan(10);
    expect(chatter.length).toBe(1);
    expect(chatter[0].callsign).toBe(bot.profile.callsign);
  });

  it('transitions from greeting into smooth echelon wingman formation matching player flight', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bb = new WorldBlackboard();
    const bot = makeBot(1); // KITSUNE-4 sightseer
    const player = makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.0);
    bot.position.copy(player.position).add(new THREE.Vector3(500 / mpu, 0, 0));
    bot.initialized = true;

    for (let i = 0; i < 320; i++) {
      stepBotFlightAI(bot, {
        dt: 1 / 60,
        timeSec: i / 60,
        body: earth,
        player,
        world: makeDefaultWorld(),
        nearbyBots: [bot],
        blackboard: bb,
        mpu,
        activeWingmen: 0,
      });
    }

    expect(bot.reaction).toBe('form-up-wingman');
    expect(Number.isFinite(bot.position.x)).toBe(true);
    expect(Number.isFinite(bot.quaternion.w)).toBe(true);
    expect(bot.speedMps).toBeGreaterThan(100);
  });

  it('executes evasive break turn on near-miss, drops trustInPlayer, and remembers the incident', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bb = new WorldBlackboard();
    const bot = makeBot(0);
    const trustBefore = bot.mind.trustInPlayer;
    const player = makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.2);
    bot.position.copy(player.position).add(new THREE.Vector3(24 / mpu, 0, 0));
    bot.initialized = true;

    stepBotFlightAI(bot, {
      dt: 1 / 60,
      timeSec: 2.0,
      body: earth,
      player,
      world: makeDefaultWorld(),
      nearbyBots: [bot],
      blackboard: bb,
      mpu,
      activeWingmen: 0,
    });

    expect(bot.reaction).toBe('evade-break');
    expect(bot.abStage).toBe(3);
    expect(bot.gLoad).toBeGreaterThan(2.5);
    expect(bot.mind.trustInPlayer).toBeLessThan(trustBefore);
    expect(bot.memory.some((m) => m.kind === 'near-miss')).toBe(true);
  });

  it('responds with showoff stunt when player boosts/Cobras nearby and builds trust', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bb = new WorldBlackboard();
    const bot = makeBot(0); // VIPER-2 high showmanship stunt-ace
    const player: PlayerObservation = {
      ...makePlayerOn(earth, bot.anchorLat, bot.anchorLon, 1.4),
      boosting: true,
      maneuver: 'cobra',
      gLoad: 4.5,
    };
    bot.position.copy(player.position).add(new THREE.Vector3(380 / mpu, 0, 0));
    bot.initialized = true;
    bot.greetedThisEncounter = true;

    stepBotFlightAI(bot, {
      dt: 1 / 60,
      timeSec: 5.0,
      body: earth,
      player,
      world: makeDefaultWorld(),
      nearbyBots: [bot],
      blackboard: bb,
      mpu,
      activeWingmen: 0,
    });

    expect(bot.reaction).toBe('stunt-showoff');
    expect(bot.stuntKind).not.toBe('none');
  });

  it('coordinates emergent bot-to-bot interaction via WorldBlackboard and schedules 2-turn radio replies', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bb = new WorldBlackboard();
    const botA = makeBot(0); // VIPER-2 bold stunt-ace
    const botB = makeBot(2); // SHIVA-1 bold stunt-ace
    latLonAltToWorld(earth, 36.11, -112.11, 1.4, botA.position);
    botB.position.copy(botA.position).add(new THREE.Vector3(450 / mpu, 0, 0));
    botA.initialized = true;
    botB.initialized = true;
    // Prime social + boredom drives so IAUS spontaneously chooses peer interaction!
    botA.mind.boredom = 0.92;
    botA.mind.socialNeed = 0.92;
    botA.stuntCooldown = 30;
    botB.stuntCooldown = 30;

    const chatter: BotChatterEvent[] = [];
    for (let i = 0; i < 60; i++) {
      const t = 1 + i * 0.1;
      stepBotFlightAI(botA, {
        dt: 0.05,
        timeSec: t,
        body: earth,
        player: null,
        world: makeDefaultWorld({ cloudCover: 0, sunElevation: 0.65 }),
        nearbyBots: [botA, botB],
        blackboard: bb,
        mpu,
        activeWingmen: 0,
        onChatter: (e) => chatter.push(e),
      });
      stepBotFlightAI(botB, {
        dt: 0.05,
        timeSec: t,
        body: earth,
        player: null,
        world: makeDefaultWorld({ cloudCover: 0, sunElevation: 0.65 }),
        nearbyBots: [botA, botB],
        blackboard: bb,
        mpu,
        activeWingmen: 0,
        onChatter: (e) => chatter.push(e),
      });
      const reply = bb.popDueReply(t);
      if (reply) chatter.push(reply);
    }

    const peerStates = new Set(['bot-duel-playful', 'bot-squad-fly', 'bot-race-sprint']);
    expect(peerStates.has(botA.reaction) || peerStates.has(botB.reaction)).toBe(true);
    expect(botA.partnerBotId === botB.profile.id || botB.partnerBotId === botA.profile.id).toBe(true);
    expect(chatter.length).toBeGreaterThanOrEqual(2);
  });

  it('reacts intelligently to severe storms by climbing into storm-dodge', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bb = new WorldBlackboard();
    const bot = makeBot(4); // disciplined cruiser
    latLonAltToWorld(earth, 51.5, -0.1, 1.2, bot.position);
    bot.initialized = true;

    stepBotFlightAI(bot, {
      dt: 1 / 60,
      timeSec: 3.0,
      body: earth,
      player: null,
      world: makeDefaultWorld({ stormIntensity: 0.92, weatherLabel: 'Thunderstorm', cloudCover: 0.95 }),
      nearbyBots: [bot],
      blackboard: bb,
      mpu,
      activeWingmen: 0,
    });

    expect(bot.reaction).toBe('storm-dodge');
    expect(bot.mind.mood).toBe('Alert');
  });

  it('completes all 6 aerobatic maneuvers cleanly with finite transforms and terrain safety', () => {
    const earth = makeEarthBody();
    const mpu = (earth.radiusKm * 1000) / earth.radius;
    const bb = new WorldBlackboard();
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
          world: makeDefaultWorld(),
          nearbyBots: [bot],
          blackboard: bb,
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
      if (kind === 'cobra') expect(maxAoa).toBeGreaterThan(45);
    }
  });

  it('flies smoothly around alien Solar System bodies (Mars) without NaN or crashing into surface', () => {
    const mars = makeSpaceBody('Mars', 50, 3390);
    const mpu = (mars.radiusKm * 1000) / mars.radius;
    const bb = new WorldBlackboard();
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
        world: makeDefaultWorld({ landmarkName: 'Mars', cloudCover: 0 }),
        nearbyBots: [bot],
        blackboard: bb,
        mpu,
        activeWingmen: 0,
      });
    }

    expect(Number.isFinite(bot.position.x)).toBe(true);
    expect(bot.position.distanceTo(mars.center)).toBeGreaterThan(mars.radius);
    expect(bot.speedMps).toBeGreaterThan(300);
  });

  it('climbs cleanly over 8.8 km Everest ridges via 5-ray TAWS look-ahead and never crashes into mountains', () => {
    const earth = makeEarthBody();
    const kmPerUnit = earth.radiusKm / earth.radius;
    const everestBody: BotWorldBody = {
      ...earth,
      // Simulate an 8.85 km Everest massif rising right across the flight path
      sampleSurfaceRadius: () => earth.radius + 8.85 / kmPerUnit,
    };
    const mpu = kmPerUnit * 1000;
    const bb = new WorldBlackboard();
    const bot = makeBot(0);
    // Start only 400 m AGL above the 8.85 km Everest peak with a steep dive & split-s!
    latLonAltToWorld(everestBody, 27.98, 86.92, 0.40, bot.position);
    bot.anchorAltKm = 1.2; // true AGL above peak (NOT sea level MSL!)
    bot.pitchRad = -0.35;
    bot.reaction = 'stunt';
    bot.stuntKind = 'split-s';
    bot.stuntDuration = 4.0;
    bot.initialized = true;

    const minAllowedR = earth.radius + (8.85 + 0.25) / kmPerUnit;
    for (let i = 0; i < 180; i++) {
      stepBotFlightAI(bot, {
        dt: 1 / 60,
        timeSec: 1 + i / 60,
        body: everestBody,
        player: null,
        world: makeDefaultWorld({ landmarkName: 'Mount Everest' }),
        nearbyBots: [bot],
        blackboard: bb,
        mpu,
        activeWingmen: 0,
      });
      // Must NEVER clip into or vanish beneath the 8.85 km Everest summit!
      expect(bot.position.distanceTo(everestBody.center)).toBeGreaterThanOrEqual(minAllowedR);
    }
    // Predictive TAWS aborted the diving split-s and climbed smoothly above the ridge!
    expect(bot.stuntKind).toBe('none');
    const finalAglKm = (bot.position.distanceTo(everestBody.center) - (earth.radius + 8.85 / kmPerUnit)) * kmPerUnit;
    expect(finalAglKm).toBeGreaterThan(0.65);
  });

  it('does not mass-teleport bots mid-flight after 15 km of travel (only recycles far-away solo bots past horizon)', () => {
    const earth = makeEarthBody();
    const mgr = new BotTrafficManager({ loadExternalGlbs: false });
    const bodies = new Map<string, BotWorldBody>([['Earth', earth]]);
    const player = makePlayerOn(earth, 36.1, -112.1, 1.5);
    const camPos = player.position.clone();
    const project = () => ({ x: 640, y: 360, on: true, angle: 0 });

    mgr.update({
      dt: 1 / 60,
      timeSec: 0.1,
      bodiesByName: bodies,
      nearestBody: earth,
      player,
      world: makeDefaultWorld(),
      cameraWorldPos: camPos,
      projectDir: project,
      ambientDarkness: 0,
      worldTintHex: 0xffffff,
    });

    const viper = mgr.bots.find((b) => b.profile.id === 'local-viper')!;
    const posBefore = viper.position.clone();
    // Advance player 18 km (old buggy 14 km threshold used to mass-teleport all 6 bots in front of the player!)
    const playerMoved = makePlayerOn(earth, 36.26, -112.1, 1.5);
    mgr.update({
      dt: 1 / 60,
      timeSec: 0.2,
      bodiesByName: bodies,
      nearestBody: earth,
      player: playerMoved,
      world: makeDefaultWorld(),
      cameraWorldPos: playerMoved.position,
      projectDir: project,
      ambientDarkness: 0,
      worldTintHex: 0xffffff,
    });

    const mpu = (earth.radiusKm * 1000) / earth.radius;
    // Viper must NOT teleport 18 km to snap in front of the player!
    expect(viper.position.distanceTo(posBefore) * mpu).toBeLessThan(150);
    mgr.dispose();
  });
});
