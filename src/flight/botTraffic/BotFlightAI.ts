import * as THREE from 'three';
import { bodyLatLonToLocal } from '../../explorer/TileMath';
import {
  clearBotPartnership,
  deliberateBotAction,
  rememberEvent,
  updateBotDrives,
  type WorldBlackboard,
} from './BotMind';
import type {
  BotChatterEvent,
  BotRuntimeState,
  BotStuntKind,
  BotWorldBody,
  PlayerObservation,
  WorldPerception,
} from './BotTypes';

const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const GRAVITY_EARTH = 9.81;

const _vUp = new THREE.Vector3();
const _vPole = new THREE.Vector3();
const _vEast = new THREE.Vector3();
const _vNorth = new THREE.Vector3();
const _vTarget = new THREE.Vector3();
const _vToTarget = new THREE.Vector3();
const _vTang = new THREE.Vector3();
const _vFwd = new THREE.Vector3();
const _vRight = new THREE.Vector3();
const _vAirUp = new THREE.Vector3();
const _vLeadFwd = new THREE.Vector3();
const _vLeadRight = new THREE.Vector3();
const _vLeadUp = new THREE.Vector3();
const _vRel = new THREE.Vector3();
const _vRelVel = new THREE.Vector3();
const _vWorldTmp = new THREE.Vector3();
const _vProbe = new THREE.Vector3();
const _vHorizFwd = new THREE.Vector3();
const _vHorizRight = new THREE.Vector3();
const _mBasis = new THREE.Matrix4();
const _qBase = new THREE.Quaternion();
const _qExtra = new THREE.Quaternion();
const _eExtra = new THREE.Euler(0, 0, 0, 'YXZ');

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a: number): number {
  let x = (a + Math.PI) % TWO_PI;
  if (x < 0) x += TWO_PI;
  return x - Math.PI;
}

function damp(current: number, target: number, lambda: number, dt: number): number {
  return THREE.MathUtils.lerp(current, target, 1 - Math.exp(-lambda * dt));
}

function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  const diff = wrapAngle(target - current);
  return current + diff * (1 - Math.exp(-lambda * dt));
}

function smoothstep01(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

/** Compute local (east, north, up) tangent frame on a spherical/oblate world at `worldPos`. */
export function computePlanetEnuFrame(
  worldPos: THREE.Vector3,
  body: BotWorldBody,
  outEast: THREE.Vector3,
  outNorth: THREE.Vector3,
  outUp: THREE.Vector3,
): void {
  outUp.subVectors(worldPos, body.center);
  if (outUp.lengthSq() < 1e-12) {
    outUp.set(0, 1, 0);
  } else {
    outUp.normalize();
  }
  _vPole.set(0, 1, 0).applyQuaternion(body.quaternion).normalize();
  outEast.crossVectors(_vPole, outUp);
  if (outEast.lengthSq() < 1e-8) {
    _vPole.set(1, 0, 0).applyQuaternion(body.quaternion).normalize();
    outEast.crossVectors(_vPole, outUp);
  }
  outEast.normalize();
  outNorth.crossVectors(outUp, outEast).normalize();
}

/** Convert (lat, lon, altKm) on a host world into a Solaris world-space position (oblate-ellipsoid aware!). */
export function latLonAltToWorld(
  body: BotWorldBody,
  latDeg: number,
  lonDeg: number,
  altKm: number,
  out: THREE.Vector3,
): THREE.Vector3 {
  const [lx, ly, lz] = bodyLatLonToLocal(body.name, latDeg, lonDeg);
  const unitPerKm = body.radius / Math.max(body.radiusKm, 1);
  out.set(lx, ly, lz).applyQuaternion(body.quaternion);
  let baseR = body.radius;
  if (body.sampleSurfaceRadius) {
    _vWorldTmp.copy(out).multiplyScalar(body.radius).add(body.center);
    const sr = body.sampleSurfaceRadius(_vWorldTmp);
    if (Number.isFinite(sr) && sr > 0) baseR = sr;
  }
  const rUnits = baseR + altKm * unitPerKm;
  out.multiplyScalar(rUnits).add(body.center);
  return out;
}

function durationForStunt(kind: BotStuntKind): number {
  switch (kind) {
    case 'aileron-roll':
      return 2.4;
    case 'barrel-roll':
      return 4.2;
    case 'loop':
      return 7.0;
    case 'immelmann':
      return 5.4;
    case 'split-s':
      return 5.0;
    case 'cobra':
      return 3.8;
    default:
      return 0;
  }
}

export interface BotAiStepContext {
  dt: number;
  timeSec: number;
  body: BotWorldBody;
  player: PlayerObservation | null;
  world: WorldPerception;
  nearbyBots: readonly BotRuntimeState[];
  blackboard: WorldBlackboard;
  /** World-space direction toward the Sun (unit vector) for `sunset-chaser` pilots. */
  sunDirWorld?: THREE.Vector3;
  mpu: number;
  activeWingmen: number;
  onChatter?: (event: BotChatterEvent) => void;
}

/**
 * Step one intelligent AI pilot:
 *  1. Perceive environment, peers, weather, Sun, and player
 *  2. Evolve continuous emotional drives (boredom, excitement, awe, trust, caution)
 *  3. Deliberate via Dave Mark's IAUS Utility AI + Shared World Blackboard
 *  4. Execute smooth 6-DOF flight, stunts, bot-to-bot dogfights/squads/races, and terrain avoidance
 */
export function stepBotFlightAI(bot: BotRuntimeState, ctx: BotAiStepContext): void {
  const { dt, timeSec, body, player, world, nearbyBots, blackboard, mpu } = ctx;
  if (dt <= 0 || !Number.isFinite(dt)) return;
  const stepDt = Math.min(dt, 0.08);
  const kmPerUnit = mpu / 1000;
  const unitsPerMeter = 1 / Math.max(mpu, 1e-6);
  const isSpaceBody = !body.hasAtmosphere || body.name !== 'Earth';

  if (!bot.initialized) {
    latLonAltToWorld(body, bot.anchorLat, bot.anchorLon, bot.anchorAltKm, bot.position);
    bot.speedMps = bot.profile.cruiseSpeedMps;
    bot.targetSpeedMps = bot.profile.cruiseSpeedMps;
    bot.initialized = true;
  }

  computePlanetEnuFrame(bot.position, body, _vEast, _vNorth, _vUp);

  // Sample true oblate + mountain DEM terrain radius under the bot AND 5 predictive look-ahead feelers
  // (like a real fighter pilot's TAWS/GPWS scanning ridges ahead & left/right before turning!)
  const sampleRadiusAt = (wp: THREE.Vector3): number => {
    if (body.sampleSurfaceRadius) {
      const s = body.sampleSurfaceRadius(wp);
      if (Number.isFinite(s) && s > 0) return s;
    }
    return body.radius;
  };
  const distCenter = bot.position.distanceTo(body.center);
  const surfaceR = sampleRadiusAt(bot.position);
  const aglKm = Math.max(0, (distCenter - surfaceR) * kmPerUnit);
  const terrainElevKm = Math.max(0, (surfaceR - body.radius) * kmPerUnit);
  // Real human minimum clearance: generous buffer over mountain ranges (Himalayas, Alps, Grand Canyon)
  const mountainPadKm = !isSpaceBody && terrainElevKm > 1.8 ? 0.32 : 0;
  const minSafeAglKm = isSpaceBody
    ? Math.max(3.5, body.radiusKm * 0.0045)
    : (bot.profile.personality === 'canyon-runner' ? 0.42 : 0.56) + mountainPadKm;

  // 5-ray forward & flank TAWS terrain look-ahead (2.5s & 6.0s ahead + ±28° left/right flank slopes)
  let aheadWorstSurfR = surfaceR;
  let leftFlankSurfR = surfaceR;
  let rightFlankSurfR = surfaceR;
  if (!isSpaceBody && body.sampleSurfaceRadius) {
    const sinCur = Math.sin(bot.headingRad);
    const cosCur = Math.cos(bot.headingRad);
    _vHorizFwd.copy(_vNorth).multiplyScalar(cosCur).addScaledVector(_vEast, sinCur).normalize();
    _vHorizRight.crossVectors(_vHorizFwd, _vUp).normalize();
    const spdU = Math.max(bot.speedMps, 140) * unitsPerMeter;

    _vProbe.copy(bot.position).addScaledVector(_vHorizFwd, spdU * 2.5);
    const sShort = sampleRadiusAt(_vProbe);
    _vProbe.copy(bot.position).addScaledVector(_vHorizFwd, spdU * 6.0);
    const sLong = sampleRadiusAt(_vProbe);
    aheadWorstSurfR = Math.max(surfaceR, sShort, sLong);

    // Flank feelers at t + 4.5s (±28°) so pilot banks smoothly toward the lower valley side!
    _vProbe
      .copy(bot.position)
      .addScaledVector(_vHorizFwd, spdU * 4.0)
      .addScaledVector(_vHorizRight, -spdU * 2.1);
    leftFlankSurfR = sampleRadiusAt(_vProbe);
    _vProbe
      .copy(bot.position)
      .addScaledVector(_vHorizFwd, spdU * 4.0)
      .addScaledVector(_vHorizRight, spdU * 2.1);
    rightFlankSurfR = sampleRadiusAt(_vProbe);
  }
  const predictedAglKm = Math.max(0, (distCenter - aheadWorstSurfR) * kmPerUnit);

  // Player awareness metrics
  let distPlayerM = Infinity;
  let closingMps = 0;
  const sameWorld = Boolean(player && player.bodyName === body.name);
  if (sameWorld && player) {
    _vRel.subVectors(player.position, bot.position);
    distPlayerM = _vRel.length() * mpu;
    if (distPlayerM > 1e-3) {
      _vRelVel.subVectors(bot.velocity, player.velocity).multiplyScalar(mpu);
      closingMps = _vRelVel.dot(_vRel) / (distPlayerM / mpu);
    }
  }
  bot.distanceToPlayerM = distPlayerM;

  bot.reactionTimer += stepDt;
  bot.reactionCooldown = Math.max(0, bot.reactionCooldown - stepDt);
  bot.stuntCooldown = Math.max(0, bot.stuntCooldown - stepDt);

  const detectRangeM = isSpaceBody ? 75_000 : 4_200;
  const evadeRangeM = isSpaceBody ? 140 : 32;

  if (distPlayerM > detectRangeM * 1.8) {
    bot.greetedThisEncounter = false;
  }

  // Update live internal emotional drives & mood
  const mindCtx = {
    dt: stepDt,
    timeSec,
    world,
    player,
    nearbyBots,
    blackboard,
    mpu,
    aglKm,
    isSpaceBody,
    activePlayerWingmen: ctx.activeWingmen,
    onChatter: ctx.onChatter,
  };
  updateBotDrives(bot, mindCtx);

  // =========================================================================
  // 1. REFLEX COLLISION AVOIDANCE + STUNT COMPLETION + IAUS UTILITY BRAIN
  // =========================================================================
  const imminentCollision =
    sameWorld &&
    player !== null &&
    (distPlayerM < evadeRangeM || (distPlayerM < evadeRangeM * 2.0 && closingMps > 95));

  if (imminentCollision && bot.reaction !== 'evade-break') {
    clearBotPartnership(bot, nearbyBots, blackboard);
    bot.reaction = 'evade-break';
    bot.reactionTimer = 0;
    bot.reactionDuration = 3.2;
    bot.stuntKind = 'none';
    bot.stuntProgress = 0;
    bot.mind.trustInPlayer = Math.max(0.15, bot.mind.trustInPlayer - 0.25);
    bot.mind.caution = Math.min(1, bot.mind.caution + 0.45);
    bot.mind.currentThought = 'Close call with Solaris One-One! Snapping into high-G break turn!';
    rememberEvent(bot, 'near-miss', 'player', -0.75, timeSec);
    ctx.onChatter?.({
      callsign: bot.profile.callsign,
      squadron: bot.profile.squadron,
      airframe: bot.profile.airframe,
      toCallsign: 'ONE-ONE',
      text: `Whoa One-One, easy on the paint! Pulling high-G break — keep separation!`,
      accentHex: bot.profile.accentHex,
      reaction: 'evade-break',
      timeSec,
    });
  } else if (bot.reaction === 'evade-break') {
    if (bot.reactionTimer >= bot.reactionDuration && distPlayerM > evadeRangeM * 2.2) {
      bot.reaction = 'patrol';
      bot.reactionTimer = 0;
      bot.reactionCooldown = 4.0;
    }
  } else if (bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff') {
    if (bot.stuntDuration > 0) bot.stuntProgress += stepDt / bot.stuntDuration;
    else bot.stuntProgress = 1;
    if (bot.stuntProgress >= 1) {
      if (bot.stuntKind === 'immelmann' || bot.stuntKind === 'split-s') {
        bot.headingRad = wrapAngle(bot.stuntBaseHeadingRad + Math.PI);
      }
      bot.stuntKind = 'none';
      bot.stuntProgress = 0;
      bot.stuntCooldown = bot.traits.showmanship > 0.72 ? 6.5 + (bot.seed % 4) : 11 + (bot.seed % 6);
      bot.reaction = 'admiring';
      bot.reactionTimer = 0;
      bot.nextDecisionAt = timeSec + 0.6;
    }
  } else if (
    (bot.reaction === 'bot-duel-playful' ||
      bot.reaction === 'bot-squad-fly' ||
      bot.reaction === 'bot-race-sprint' ||
      bot.reaction === 'cloud-surfing' ||
      bot.reaction === 'sunset-chaser' ||
      bot.reaction === 'storm-dodge' ||
      bot.reaction === 'inspect-player' ||
      bot.reaction === 'form-up-wingman' ||
      bot.reaction === 'greet-wing-rock') &&
    bot.reactionTimer >= bot.reactionDuration
  ) {
    // Clean graceful completion of timed activities (including celebratory finish calls!)
    if (bot.reaction === 'bot-race-sprint' && bot.activityRole === 'leader') {
      const partner = bot.partnerBotId ? nearbyBots.find((b) => b.profile.id === bot.partnerBotId) : null;
      ctx.onChatter?.({
        callsign: bot.profile.callsign,
        squadron: bot.profile.squadron,
        airframe: bot.profile.airframe,
        toCallsign: partner?.profile.callsign,
        text: partner
          ? `Haha photo finish, ${partner.profile.callsign}! Throttling back to catch our breath.`
          : `What a rush! Throttling back out of zone three.`,
        accentHex: bot.profile.accentHex,
        reaction: 'bot-race-sprint',
        timeSec,
      });
    } else if (bot.reaction === 'greet-wing-rock' && sameWorld && distPlayerM < 2200 && ctx.activeWingmen < 2 && bot.profile.personality !== 'high-alt-cruiser') {
      // Smoothly follow wing-rock greeting right into echelon wingman formation!
      bot.reaction = 'form-up-wingman';
      bot.reactionTimer = 0;
      bot.reactionDuration = 18 + (bot.seed % 7);
      bot.mind.currentThought = `Greeting accepted — sliding smoothly onto Solaris One-One's wing!`;
      ctx.onChatter?.({
        callsign: bot.profile.callsign,
        squadron: bot.profile.squadron,
        airframe: bot.profile.airframe,
        toCallsign: 'ONE-ONE',
        text: bot.profile.formationLine,
        accentHex: bot.profile.accentHex,
        reaction: 'form-up-wingman',
        timeSec,
      });
    } else {
      clearBotPartnership(bot, nearbyBots, blackboard);
      bot.reaction = 'admiring';
      bot.reactionTimer = 0;
      bot.nextDecisionAt = timeSec + 0.5;
    }
  } else {
    // Consult the IAUS Utility Brain + Shared World Blackboard!
    const decision = deliberateBotAction(bot, mindCtx);
    if (decision) {
      bot.reaction = decision.nextReaction;
      bot.reactionTimer = 0;
      bot.reactionDuration = decision.durationSec;
      if ((decision.nextReaction === 'stunt' || decision.nextReaction === 'stunt-showoff') && decision.stuntKind) {
        startStunt(bot, decision.stuntKind, decision.nextReaction === 'stunt-showoff');
      }
    }
  }

  // =========================================================================
  // 2. 6-DOF GUIDANCE FOR ALL 14 COGNITIVE & MULTI-AGENT BEHAVIORS
  // =========================================================================
  let desiredHeading = bot.headingRad;
  let desiredPitch = 0;
  let desiredBank = 0;
  let desiredSpeed = bot.profile.cruiseSpeedMps;
  let desiredAbStage: 0 | 1 | 2 | 3 = 0;

  const partner = bot.partnerBotId ? nearbyBots.find((b) => b.profile.id === bot.partnerBotId) ?? null : null;

  if (bot.reaction === 'evade-break' && player) {
    _vToTarget.subVectors(bot.position, player.position);
    _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
    desiredHeading = _vTang.lengthSq() > 1e-12 ? Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth)) : wrapAngle(bot.headingRad + Math.PI * 0.65);
    desiredPitch = 28 * DEG;
    desiredBank = bot.wingmanSide * 68 * DEG;
    desiredSpeed = bot.profile.cruiseSpeedMps * 1.48;
    desiredAbStage = 3;
  } else if (bot.reaction === 'form-up-wingman' && sameWorld && player) {
    // Tight, human-piloted echelon formation with the real player!
    _vLeadFwd.set(0, 0, -1).applyQuaternion(player.quaternion).normalize();
    _vLeadRight.set(1, 0, 0).applyQuaternion(player.quaternion).normalize();
    _vLeadUp.set(0, 1, 0).applyQuaternion(player.quaternion).normalize();

    const scaleBoost = isSpaceBody ? 4.5 : 1.0;
    const swayU = Math.sin(timeSec * 0.65 + bot.seed) * 4.5 * unitsPerMeter;
    const bobU = Math.cos(timeSec * 0.48 + bot.seed * 1.7) * 2.5 * unitsPerMeter;

    _vTarget
      .copy(player.position)
      .addScaledVector(_vLeadRight, bot.wingmanSide * bot.wingmanAbeamM * scaleBoost * unitsPerMeter + swayU)
      .addScaledVector(_vLeadFwd, -bot.wingmanAftM * scaleBoost * unitsPerMeter)
      .addScaledVector(_vLeadUp, bot.wingmanAltOffsetM * scaleBoost * unitsPerMeter + bobU);

    _vToTarget.subVectors(_vTarget, bot.position);
    const gapM = _vToTarget.length() * mpu;
    const lockBlend = clamp(1 - gapM / (isSpaceBody ? 2200 : 300), 0, 1);
    const aimDir = _vWorldTmp.copy(_vToTarget).normalize().lerp(_vLeadFwd, lockBlend * 0.84).normalize();
    _vTang.copy(aimDir).addScaledVector(_vUp, -aimDir.dot(_vUp));
    if (_vTang.lengthSq() > 1e-10) desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    desiredPitch = clamp(Math.asin(clamp(aimDir.dot(_vUp), -0.85, 0.85)), -36 * DEG, 42 * DEG);

    const forwardGapM = _vToTarget.dot(_vLeadFwd) * mpu;
    const basePlayerSpd = clamp(player.speedMps, 125, isSpaceBody ? 8500 : 880);
    desiredSpeed = clamp(basePlayerSpd + clamp(forwardGapM * 0.45, -95, 185), 120, isSpaceBody ? 9200 : 960);

    const playerBankRad = -Math.asin(clamp(_vLeadRight.dot(_vUp), -1, 1));
    const steerBank = clamp(wrapAngle(desiredHeading - bot.headingRad) * 1.8, -56 * DEG, 56 * DEG);
    desiredBank = THREE.MathUtils.lerp(steerBank, playerBankRad, lockBlend * 0.8);
    desiredAbStage = desiredSpeed > bot.profile.cruiseSpeedMps * 1.25 || forwardGapM > 140 ? 2 : desiredSpeed > bot.profile.cruiseSpeedMps * 1.05 ? 1 : 0;
  } else if (bot.reaction === 'bot-squad-fly' && partner && bot.activityRole === 'wingman') {
    // True Bot-to-Bot Wingman Formation: lock onto another AI pilot's wing!
    _vLeadFwd.set(0, 0, -1).applyQuaternion(partner.quaternion).normalize();
    _vLeadRight.set(1, 0, 0).applyQuaternion(partner.quaternion).normalize();
    _vLeadUp.set(0, 1, 0).applyQuaternion(partner.quaternion).normalize();

    const scaleBoost = isSpaceBody ? 4.0 : 1.0;
    _vTarget
      .copy(partner.position)
      .addScaledVector(_vLeadRight, bot.wingmanSide * 38 * scaleBoost * unitsPerMeter)
      .addScaledVector(_vLeadFwd, -24 * scaleBoost * unitsPerMeter)
      .addScaledVector(_vLeadUp, 6 * scaleBoost * unitsPerMeter);

    _vToTarget.subVectors(_vTarget, bot.position);
    const gapM = _vToTarget.length() * mpu;
    const lockBlend = clamp(1 - gapM / (isSpaceBody ? 1800 : 280), 0, 1);
    const aimDir = _vWorldTmp.copy(_vToTarget).normalize().lerp(_vLeadFwd, lockBlend * 0.8).normalize();
    _vTang.copy(aimDir).addScaledVector(_vUp, -aimDir.dot(_vUp));
    if (_vTang.lengthSq() > 1e-10) desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    desiredPitch = clamp(Math.asin(clamp(aimDir.dot(_vUp), -0.75, 0.75)), -28 * DEG, 32 * DEG);
    const forwardGapM = _vToTarget.dot(_vLeadFwd) * mpu;
    desiredSpeed = clamp(partner.speedMps + clamp(forwardGapM * 0.4, -70, 140), 130, isSpaceBody ? 7000 : 650);
    desiredBank = THREE.MathUtils.lerp(
      clamp(wrapAngle(desiredHeading - bot.headingRad) * 1.7, -50 * DEG, 50 * DEG),
      partner.bankRad,
      lockBlend * 0.75,
    );
    desiredAbStage = forwardGapM > 120 ? 2 : 0;
  } else if (bot.reaction === 'bot-duel-playful' && partner) {
    // Live 3D Playful Bot-vs-Bot Aerobatic Dogfight / Scissor Tag!
    if (bot.activityRole === 'wingman') {
      // Pursuer chases leader's lag-pursuit tail with energetic banking & AB2-3!
      _vLeadFwd.set(0, 0, -1).applyQuaternion(partner.quaternion).normalize();
      _vTarget.copy(partner.position).addScaledVector(_vLeadFwd, -65 * unitsPerMeter).addScaledVector(_vUp, Math.sin(timeSec * 1.1 + bot.seed) * 35 * unitsPerMeter);
      _vToTarget.subVectors(_vTarget, bot.position);
      _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
      if (_vTang.lengthSq() > 1e-10) desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
      const dLen = Math.max(_vToTarget.length(), 1e-9);
      desiredPitch = clamp(Math.asin(clamp(_vToTarget.dot(_vUp) / dLen, -0.7, 0.7)), -34 * DEG, 38 * DEG);
      desiredBank = clamp(wrapAngle(desiredHeading - bot.headingRad) * 2.2, -68 * DEG, 68 * DEG);
      desiredSpeed = Math.min(isSpaceBody ? 5500 : 420, Math.max(partner.speedMps * 1.12, bot.profile.cruiseSpeedMps * 1.25));
      desiredAbStage = 3;
    } else {
      // Leader performs dramatic weaving high-G defensive S-turns & climbs so the duel looks electric!
      const weave = Math.sin(timeSec * 0.85 + bot.seed) * 1.15;
      desiredHeading = wrapAngle(bot.headingRad + weave * stepDt * 3.2);
      desiredPitch = Math.sin(timeSec * 0.62 + bot.seed) * 24 * DEG;
      desiredBank = clamp(weave * 58 * DEG, -68 * DEG, 68 * DEG);
      desiredSpeed = bot.profile.cruiseSpeedMps * 1.32;
      desiredAbStage = 2;
    }
  } else if (bot.reaction === 'bot-race-sprint') {
    // Full-Afterburner Supersonic Drag Race to the shared finish waypoint!
    const ev = bot.activeEventId ? blackboard.events.get(bot.activeEventId) : null;
    if (ev) {
      _vToTarget.subVectors(ev.targetWorld, bot.position);
      _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
      if (_vTang.lengthSq() > 1e-10) desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    }
    desiredPitch = Math.sin(timeSec * 0.4 + bot.seed) * 5 * DEG;
    desiredBank = clamp(wrapAngle(desiredHeading - bot.headingRad) * 1.5, -38 * DEG, 38 * DEG);
    desiredSpeed = bot.profile.cruiseSpeedMps * (1.55 + bot.traits.boldness * 0.25);
    desiredAbStage = 3;
  } else if (bot.reaction === 'cloud-surfing') {
    // Carve graceful swooping arcs right along the sunlit volumetric cloud deck (1.5 - 2.3 km AGL)!
    const targetCloudAltKm = 1.65 + Math.sin(timeSec * 0.35 + bot.seed) * 0.42;
    const altErr = targetCloudAltKm - aglKm;
    desiredHeading = wrapAngle(bot.headingRad + Math.sin(timeSec * 0.32 + bot.seed) * 0.48 * stepDt * 2.4);
    desiredPitch = clamp(altErr * 0.52, -22 * DEG, 26 * DEG);
    desiredBank = clamp(Math.sin(timeSec * 0.32 + bot.seed) * 44 * DEG, -52 * DEG, 52 * DEG);
    desiredSpeed = bot.profile.cruiseSpeedMps * 1.08;
    desiredAbStage = altErr > 0.35 ? 2 : 1;
  } else if (bot.reaction === 'sunset-chaser') {
    // Bank smoothly toward the blazing golden Sun & climb gently for panoramic glory!
    if (ctx.sunDirWorld) {
      _vTang.copy(ctx.sunDirWorld).addScaledVector(_vUp, -ctx.sunDirWorld.dot(_vUp));
      if (_vTang.lengthSq() > 1e-8) {
        const sunHdg = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
        desiredHeading = wrapAngle(sunHdg + Math.sin(timeSec * 0.22 + bot.seed) * 0.35);
      }
    }
    desiredPitch = clamp((Math.max(1.2, bot.anchorAltKm + 0.5) - aglKm) * 0.35, -14 * DEG, 18 * DEG);
    desiredBank = clamp(wrapAngle(desiredHeading - bot.headingRad) * 1.4, -40 * DEG, 40 * DEG);
    desiredSpeed = bot.profile.cruiseSpeedMps * 0.96;
    desiredAbStage = 0;
  } else if (bot.reaction === 'storm-dodge') {
    // Climb smoothly above stormy cloud deck (~3.4 km AGL) to clear sunlight!
    const clearAltKm = 3.4;
    desiredHeading = wrapAngle(bot.headingRad + Math.sin(timeSec * 0.16 + bot.seed) * 0.18 * stepDt);
    desiredPitch = clamp((clearAltKm - aglKm) * 0.55, -12 * DEG, 24 * DEG);
    desiredBank = clamp(wrapAngle(desiredHeading - bot.headingRad) * 1.2, -32 * DEG, 32 * DEG);
    desiredSpeed = bot.profile.cruiseSpeedMps * 1.14;
    desiredAbStage = aglKm < clearAltKm - 0.4 ? 2 : 0;
  } else if (bot.reaction === 'inspect-player' && sameWorld && player) {
    const orbitR = (isSpaceBody ? 750 : 175) * unitsPerMeter;
    const ang = timeSec * 0.32 * bot.orbitDirection + bot.seed;
    _vTarget
      .copy(player.position)
      .addScaledVector(_vEast, Math.cos(ang) * orbitR)
      .addScaledVector(_vNorth, Math.sin(ang) * orbitR)
      .addScaledVector(_vUp, (isSpaceBody ? 130 : 28) * unitsPerMeter);

    _vToTarget.subVectors(_vTarget, bot.position);
    _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
    if (_vTang.lengthSq() > 1e-10) desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    const dLen = Math.max(_vToTarget.length(), 1e-9);
    desiredPitch = clamp(Math.asin(clamp(_vToTarget.dot(_vUp) / dLen, -0.6, 0.6)), -22 * DEG, 26 * DEG);
    desiredSpeed = clamp(Math.max(player.speedMps * 1.05, bot.profile.cruiseSpeedMps), 150, isSpaceBody ? 6500 : 600);
    desiredBank = clamp(wrapAngle(desiredHeading - bot.headingRad) * 1.65, -48 * DEG, 48 * DEG);
    desiredAbStage = desiredSpeed > bot.profile.cruiseSpeedMps * 1.15 ? 1 : 0;
  } else {
    // Scenic patrol / admiring / wing-rock greeting trajectory around anchor
    const radiusKm = Math.max(1.8, bot.profile.orbitRadiusKm);
    const angularVel = (bot.profile.cruiseSpeedMps / (radiusKm * 1000)) * bot.orbitDirection;
    bot.orbitPhaseRad = (bot.orbitPhaseRad + angularVel * stepDt) % TWO_PI;

    const lookAhead = bot.orbitPhaseRad + 0.24 * bot.orbitDirection;
    const latRadiusDeg = (radiusKm / Math.max(body.radiusKm, 100)) * (180 / Math.PI);
    const cosLat = Math.max(0.22, Math.cos(bot.anchorLat * DEG));
    const lonRadiusDeg = latRadiusDeg / cosLat;

    const figWobble = bot.profile.personality === 'canyon-runner' ? 0.34 : 0.16;
    const targetLat = clamp(
      bot.anchorLat + Math.sin(lookAhead) * latRadiusDeg + Math.sin(lookAhead * 2.0 + bot.seed) * latRadiusDeg * figWobble,
      -82,
      82,
    );
    const targetLon =
      bot.anchorLon + Math.cos(lookAhead) * lonRadiusDeg + Math.cos(lookAhead * 3.0 + bot.seed) * lonRadiusDeg * (figWobble * 0.6);

    const altWaveKm =
      bot.profile.personality === 'canyon-runner'
        ? Math.sin(timeSec * 0.38 + bot.seed) * 0.12
        : bot.profile.personality === 'high-alt-cruiser'
          ? Math.sin(timeSec * 0.12 + bot.seed) * 0.45
          : Math.sin(timeSec * 0.22 + bot.seed) * (isSpaceBody ? Math.max(1.5, bot.anchorAltKm * 0.08) : 0.22);

    const targetAglKm = Math.max(minSafeAglKm + 0.18, bot.anchorAltKm + altWaveKm);
    // latLonAltToWorld already adds targetAglKm on top of sampleSurfaceRadius (true AGL above mountains!)
    latLonAltToWorld(body, targetLat, targetLon, targetAglKm, _vTarget);

    if (bot.reaction === 'greet-wing-rock' && sameWorld && player) {
      _vLeadFwd.set(0, 0, -1).applyQuaternion(player.quaternion).normalize();
      _vLeadRight.set(1, 0, 0).applyQuaternion(player.quaternion).normalize();
      const scaleGreet = isSpaceBody ? 4.5 : 1.0;
      _vTarget
        .copy(player.position)
        .addScaledVector(_vLeadFwd, 150 * scaleGreet * unitsPerMeter)
        .addScaledVector(_vLeadRight, bot.wingmanSide * 62 * scaleGreet * unitsPerMeter)
        .addScaledVector(_vUp, 12 * scaleGreet * unitsPerMeter);
      desiredSpeed = clamp(Math.max(player.speedMps * 1.02, 165), 140, isSpaceBody ? 7000 : 750);
    }

    _vToTarget.subVectors(_vTarget, bot.position);
    _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
    if (_vTang.lengthSq() > 1e-12) desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));

    const altErrKm = targetAglKm - aglKm;
    desiredPitch = clamp(altErrKm * (isSpaceBody ? 0.035 : 0.38), -18 * DEG, 24 * DEG);
    desiredBank = clamp(wrapAngle(desiredHeading - bot.headingRad) * 1.35, -52 * DEG, 52 * DEG);

    if (bot.reaction === 'admiring') desiredSpeed = bot.profile.cruiseSpeedMps * 0.92;
    else if (bot.profile.personality === 'high-alt-cruiser') desiredAbStage = 1;
  }

  // Predictive TAWS/GPWS Human Terrain Avoidance (aborts diving stunts, climbs early & banks toward lower valleys!)
  const terrainTriggerAglKm = minSafeAglKm * 1.75;
  const effectiveAglKm = Math.min(aglKm, predictedAglKm);
  if (effectiveAglKm < terrainTriggerAglKm) {
    const urgency = clamp((terrainTriggerAglKm - effectiveAglKm) / Math.max(minSafeAglKm * 0.95, 0.14), 0, 1);
    // Abort any active stunt if terrain rises dangerously ahead so a pilot NEVER loops into a mountain
    if (
      (bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff') &&
      (urgency > 0.35 || bot.stuntKind === 'split-s' || bot.stuntKind === 'loop')
    ) {
      bot.stuntKind = 'none';
      bot.stuntProgress = 0;
      bot.reaction = 'patrol';
      bot.reactionTimer = 0;
      bot.stuntCooldown = 10;
    }
    desiredPitch = Math.max(desiredPitch, (14 + urgency * 20) * DEG);
    // Bank smoothly toward whichever flank (left vs right) has lower terrain clearance
    const flankDiffM = (rightFlankSurfR - leftFlankSurfR) * mpu;
    if (Math.abs(flankDiffM) > 45 && urgency > 0.2) {
      const steerSign = flankDiffM > 0 ? -1 : 1; // right is higher -> turn left (-1)
      desiredHeading = wrapAngle(bot.headingRad + steerSign * (0.45 + urgency * 0.55));
      desiredBank = clamp(steerSign * (28 + urgency * 24) * DEG, -54 * DEG, 54 * DEG);
    } else {
      desiredBank *= 1 - urgency * 0.72;
    }
    if (urgency > 0.35) {
      desiredSpeed = Math.max(desiredSpeed, bot.profile.cruiseSpeedMps * 1.18);
      desiredAbStage = Math.max(desiredAbStage, urgency > 0.65 ? 3 : 2) as 0 | 1 | 2 | 3;
    }
  }
  // Never allow nose-down dive when near minimum safe AGL
  if (aglKm < minSafeAglKm * 1.18) {
    desiredPitch = Math.max(desiredPitch, 6 * DEG);
  }

  const prevHeading = bot.headingRad;
  const prevPitch = bot.pitchRad;
  const prevBank = bot.bankRad;

  // Human-like physical turn inertia: smooth coordinated banking & realistic fighter angular rates!
  const headingRate =
    bot.reaction === 'evade-break' || bot.reaction === 'bot-duel-playful'
      ? 2.4
      : bot.reaction === 'form-up-wingman' || bot.reaction === 'bot-squad-fly' || bot.reaction === 'greet-wing-rock'
        ? 2.1
        : bot.traits.boldness > 0.72
          ? 1.35
          : 0.95;
  const nextHeading = dampAngle(bot.headingRad, desiredHeading, headingRate, stepDt);
  const actualTurnRateRadS = wrapAngle(nextHeading - bot.headingRad) / Math.max(stepDt, 1e-4);
  // Real coordinated aerodynamic bank angle: tan(phi) = V * omega / g, plus subtle human trim breathing
  const maxBankRad =
    bot.reaction === 'evade-break' || bot.reaction === 'bot-duel-playful' ? 74 * DEG : 58 * DEG;
  const coordinatedBank = clamp(
    Math.atan2(bot.speedMps * actualTurnRateRadS, GRAVITY_EARTH),
    -maxBankRad,
    maxBankRad,
  );
  const trimBreathRad = Math.sin(timeSec * 0.72 + bot.seed * 2.3) * 1.6 * DEG;
  const humanBankTarget =
    bot.reaction === 'form-up-wingman' || bot.reaction === 'bot-squad-fly'
      ? THREE.MathUtils.lerp(coordinatedBank, desiredBank, 0.55) + trimBreathRad
      : coordinatedBank + trimBreathRad;

  bot.headingRad = nextHeading;
  bot.pitchRad = damp(bot.pitchRad, desiredPitch, 1.85, stepDt);
  bot.bankRad = damp(bot.bankRad, clamp(humanBankTarget, -maxBankRad, maxBankRad), 2.4, stepDt);
  // Natural energy management: steep climb trims speed slightly, gentle dive builds speed
  const climbEnergyBias = -Math.sin(bot.pitchRad) * 28;
  bot.targetSpeedMps = Math.max(135, desiredSpeed + climbEnergyBias);

  // =========================================================================
  // 3. CHOREOGRAPHED STUNTS & WING-ROCK SALUTE OVERLAY
  // =========================================================================
  let extraRoll = 0;
  let extraPitch = 0;
  let extraAoaDeg = 2.5;
  let speedMul = 1.0;

  if (bot.reaction === 'greet-wing-rock') {
    const tNorm = clamp(bot.reactionTimer / Math.max(bot.reactionDuration, 0.1), 0, 1);
    const env = Math.sin(tNorm * Math.PI);
    extraRoll = Math.sin(tNorm * Math.PI * 4.0) * 38 * DEG * env;
    desiredAbStage = Math.max(desiredAbStage, 1) as 0 | 1 | 2 | 3;
  } else if ((bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff') && bot.stuntKind !== 'none') {
    const p = clamp(bot.stuntProgress, 0, 1);
    const s = bot.stuntSign;
    switch (bot.stuntKind) {
      case 'aileron-roll':
        extraRoll = s * TWO_PI * smoothstep01(p);
        extraPitch = Math.sin(p * Math.PI) * 9 * DEG;
        desiredAbStage = 2;
        speedMul = 1.12;
        break;
      case 'barrel-roll':
        extraRoll = s * TWO_PI * smoothstep01(p);
        extraPitch = Math.sin(p * TWO_PI) * 20 * DEG;
        bot.headingRad = wrapAngle(bot.stuntBaseHeadingRad + s * Math.sin(p * Math.PI) * 16 * DEG);
        desiredAbStage = 2;
        speedMul = 1.18;
        break;
      case 'loop':
        extraPitch = TWO_PI * smoothstep01(p);
        extraAoaDeg = 14 * Math.sin(p * Math.PI);
        speedMul = 1.24 - 0.34 * Math.sin(p * Math.PI);
        desiredAbStage = p < 0.55 ? 3 : 1;
        break;
      case 'immelmann':
        if (p < 0.68) {
          extraPitch = Math.PI * smoothstep01(p / 0.68);
          desiredAbStage = 3;
          speedMul = 1.22 - 0.28 * (p / 0.68);
        } else {
          extraPitch = Math.PI;
          extraRoll = s * Math.PI * smoothstep01((p - 0.68) / 0.32);
          desiredAbStage = 2;
        }
        extraAoaDeg = 11;
        break;
      case 'split-s':
        if (p < 0.28) {
          extraRoll = s * Math.PI * smoothstep01(p / 0.28);
        } else {
          extraRoll = s * Math.PI;
          extraPitch = -Math.PI * smoothstep01((p - 0.28) / 0.72);
          speedMul = 1.0 + 0.32 * ((p - 0.28) / 0.72);
          desiredAbStage = 2;
        }
        break;
      case 'cobra': {
        const snap = Math.sin(p * Math.PI);
        const pulse = Math.pow(snap, 0.72);
        extraPitch = 74 * DEG * pulse;
        extraAoaDeg = 68 * pulse;
        speedMul = 1.0 - 0.42 * pulse + 0.24 * Math.max(0, p - 0.65);
        desiredAbStage = p > 0.52 ? 3 : 2;
        break;
      }
    }
  }

  bot.speedMps = damp(bot.speedMps, bot.targetSpeedMps * speedMul, 1.8, stepDt);
  bot.abStage = desiredAbStage;
  bot.boost = desiredAbStage >= 3 ? 1 : desiredAbStage === 2 ? 0.68 : desiredAbStage === 1 ? 0.32 : 0;
  bot.throttle = clamp(0.45 + desiredAbStage * 0.18 + (bot.speedMps / Math.max(bot.profile.cruiseSpeedMps, 1)) * 0.22, 0.35, 1.0);

  // =========================================================================
  // 4. BUILD 3D QUATERNION & INTEGRATE POSITION
  // =========================================================================
  const effectiveHeading =
    bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff' ? bot.stuntBaseHeadingRad : bot.headingRad;

  const sinH = Math.sin(effectiveHeading);
  const cosH = Math.cos(effectiveHeading);
  _vFwd.copy(_vNorth).multiplyScalar(cosH).addScaledVector(_vEast, sinH).normalize();
  _vRight.crossVectors(_vFwd, _vUp).normalize();
  _vAirUp.crossVectors(_vRight, _vFwd).normalize();

  _mBasis.makeBasis(_vRight, _vAirUp, _vWorldTmp.copy(_vFwd).negate());
  _qBase.setFromRotationMatrix(_mBasis);

  const totalPitch = bot.pitchRad + extraPitch;
  const totalBank = bot.bankRad + extraRoll;
  _eExtra.set(totalPitch, 0, -totalBank, 'YXZ');
  _qExtra.setFromEuler(_eExtra);
  bot.quaternion.copy(_qBase).multiply(_qExtra).normalize();

  if (bot.stuntKind === 'cobra' && (bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff')) {
    _eExtra.set(bot.pitchRad + extraPitch * 0.18, 0, 0, 'YXZ');
    _qExtra.setFromEuler(_eExtra);
    _vFwd.set(0, 0, -1).applyQuaternion(_qBase.clone().multiply(_qExtra)).normalize();
  } else {
    _vFwd.set(0, 0, -1).applyQuaternion(bot.quaternion).normalize();
  }

  const speedUnits = bot.speedMps * unitsPerMeter;
  bot.velocity.copy(_vFwd).multiplyScalar(speedUnits);
  bot.position.addScaledVector(bot.velocity, stepDt);

  const postDist = bot.position.distanceTo(body.center);
  const postSurfR = Math.max(surfaceR, sampleRadiusAt(bot.position));
  const hardFloorR = postSurfR + Math.max(0.28, minSafeAglKm * 0.76) / Math.max(kmPerUnit, 1e-9);
  if (postDist < hardFloorR) {
    _vUp.subVectors(bot.position, body.center).normalize();
    bot.position.copy(body.center).addScaledVector(_vUp, hardFloorR);
    // Smoothly pitch nose up out of any emergency floor graze so the bot visibly climbs cleanly!
    bot.pitchRad = Math.max(bot.pitchRad, 14 * DEG);
  }

  // =========================================================================
  // 5. LIVE AERODYNAMIC METRICS & ARTICULATED CONTROL SURFACES
  // =========================================================================
  const dHeading = wrapAngle(bot.headingRad - prevHeading) / stepDt;
  const dPitch = (bot.pitchRad - prevPitch) / stepDt;
  const dBank = (bot.bankRad - prevBank) / stepDt;

  const turnAccel = Math.abs(dHeading) * bot.speedMps;
  bot.gLoad = clamp(
    Math.hypot(1.0, turnAccel / GRAVITY_EARTH) + Math.abs(extraAoaDeg) * 0.08 + (bot.reaction === 'evade-break' ? 3.5 : 0),
    0.4,
    8.8,
  );
  bot.aoaDeg = clamp(extraAoaDeg + dPitch * 14 + (bot.gLoad - 1) * 1.8, -6, 72);

  const pitchCmd = clamp((dPitch * 1.2 + extraPitch * 0.25) * 0.5, -1, 1);
  const rollCmd = clamp((dBank * 0.6 + (extraRoll !== 0 ? bot.stuntSign * 0.65 : 0)) * 0.55, -1, 1);
  const yawCmd = clamp(dHeading * 0.45, -1, 1);

  const surf = bot.surfaces;
  surf.cmdPitch = pitchCmd;
  surf.cmdRoll = rollCmd;
  surf.cmdYaw = yawCmd;
  surf.canardRad = clamp(pitchCmd * 0.32 + bot.aoaDeg * 0.004, -0.35, 0.42);
  surf.elevonLeftRad = clamp(-pitchCmd * 0.28 + rollCmd * 0.26, -0.4, 0.4);
  surf.elevonRightRad = clamp(-pitchCmd * 0.28 - rollCmd * 0.26, -0.4, 0.4);
  surf.flapLeftRad = clamp(bot.aoaDeg * 0.005, 0, 0.22);
  surf.flapRightRad = surf.flapLeftRad;
  surf.rudderRad = clamp(yawCmd * 0.34, -0.42, 0.42);
  surf.tvcPitchLeftRad = clamp(pitchCmd * 0.24, -0.26, 0.26);
  surf.tvcPitchRightRad = surf.tvcPitchLeftRad;
  surf.tvcYawLeftRad = clamp(yawCmd * 0.16, -0.2, 0.2);
  surf.tvcYawRightRad = surf.tvcYawLeftRad;
  surf.slat = clamp((bot.aoaDeg - 4) / 18, 0, 1);
  surf.airbrake = bot.stuntKind === 'cobra' ? 0.85 : 0;
  surf.gear = 0;
  surf.nozzleIris = clamp(0.18 + bot.abStage * 0.27, 0.15, 1.0);
}

function startStunt(bot: BotRuntimeState, kind: BotStuntKind, showoff: boolean): void {
  bot.reaction = showoff ? 'stunt-showoff' : 'stunt';
  bot.reactionTimer = 0;
  bot.stuntKind = kind;
  bot.stuntProgress = 0;
  bot.stuntDuration = durationForStunt(kind);
  bot.stuntSign = Math.sin(bot.seed * 7.1 + bot.headingRad) >= 0 ? 1 : -1;
  bot.stuntBaseHeadingRad = bot.headingRad;
  bot.stuntBasePitchRad = bot.pitchRad;
}
