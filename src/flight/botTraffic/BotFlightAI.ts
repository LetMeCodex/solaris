import * as THREE from 'three';
import { bodyLatLonToLocal } from '../../explorer/TileMath';
import type {
  BotChatterEvent,
  BotReactionState,
  BotRuntimeState,
  BotStuntKind,
  BotWorldBody,
  PlayerObservation,
} from './BotTypes';

const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const GRAVITY_EARTH = 9.81;

const STUNT_POOL_ACE: readonly BotStuntKind[] = [
  'barrel-roll',
  'aileron-roll',
  'loop',
  'immelmann',
  'split-s',
  'cobra',
];
const STUNT_POOL_SHOWOFF: readonly BotStuntKind[] = [
  'barrel-roll',
  'aileron-roll',
  'cobra',
  'loop',
];
const STUNT_POOL_GENERAL: readonly BotStuntKind[] = ['aileron-roll', 'barrel-roll'];

// Zero-GC scratch temporaries shared inside BotFlightAI step
const _vUp = new THREE.Vector3();
const _vPole = new THREE.Vector3();
const _vEast = new THREE.Vector3();
const _vNorth = new THREE.Vector3();
const _vLocalPos = new THREE.Vector3();
const _vTarget = new THREE.Vector3();
const _vToTarget = new THREE.Vector3();
const _vTang = new THREE.Vector3();
const _vFwd = new THREE.Vector3();
const _vRight = new THREE.Vector3();
const _vAirUp = new THREE.Vector3();
const _vPlayerFwd = new THREE.Vector3();
const _vPlayerRight = new THREE.Vector3();
const _vPlayerUp = new THREE.Vector3();
const _vRel = new THREE.Vector3();
const _vRelVel = new THREE.Vector3();
const _vWorldTmp = new THREE.Vector3();
const _qBodyInv = new THREE.Quaternion();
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

/** Compute local (east, north, up) tangent frame on a spherical world at `worldPos`. */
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
    // Polar singularity fallback using body +X axis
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
  // Compute world-space unit ray and sample true oblate surface radius when available (Earth flattening ~21 km at poles!)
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

function pickStuntFor(bot: BotRuntimeState, showoff: boolean, aglKm: number, timeSec: number): BotStuntKind {
  const pool = showoff
    ? STUNT_POOL_SHOWOFF
    : bot.profile.personality === 'stunt-ace'
      ? STUNT_POOL_ACE
      : STUNT_POOL_GENERAL;
  const idx = Math.floor(Math.abs(Math.sin(timeSec * 1.37 + bot.seed * 19.3)) * pool.length) % pool.length;
  const picked = pool[idx] ?? 'barrel-roll';
  // Never run a diving Split-S close to terrain
  if (picked === 'split-s' && aglKm < 0.85) return 'barrel-roll';
  if (picked === 'loop' && aglKm < 0.55) return 'aileron-roll';
  return picked;
}

function durationForStunt(kind: BotStuntKind): number {
  switch (kind) {
    case 'aileron-roll':
      return 2.4;
    case 'barrel-roll':
      return 4.2;
    case 'loop':
      return 7.2;
    case 'immelmann':
      return 5.6;
    case 'split-s':
      return 5.2;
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
  /** Metres per render unit on `body` (i.e. `body.radiusKm * 1000 / body.radius`). */
  mpu: number;
  /** How many bots are currently in `form-up-wingman` state (capped at 2). */
  activeWingmen: number;
  /** Optional chatter callback invoked when a bot greets, forms up, or performs a showoff stunt. */
  onChatter?: (event: BotChatterEvent) => void;
}

/**
 * Step a single AI bot's 6-DOF kinematics, aerobatic stunts, terrain clearance,
 * articulated control surfaces, and live player-reaction state machine.
 */
export function stepBotFlightAI(bot: BotRuntimeState, ctx: BotAiStepContext): void {
  const { dt, timeSec, body, player, mpu } = ctx;
  if (dt <= 0 || !Number.isFinite(dt)) return;
  const stepDt = Math.min(dt, 0.08);
  const kmPerUnit = mpu / 1000;
  const unitsPerMeter = 1 / Math.max(mpu, 1e-6);
  const isSpaceBody = !body.hasAtmosphere || body.name !== 'Earth';

  // Ensure initialized on its host world
  if (!bot.initialized) {
    latLonAltToWorld(body, bot.anchorLat, bot.anchorLon, bot.anchorAltKm, bot.position);
    bot.speedMps = bot.profile.cruiseSpeedMps;
    bot.targetSpeedMps = bot.profile.cruiseSpeedMps;
    bot.initialized = true;
  }

  // Compute local ENU frame at bot's current world position
  computePlanetEnuFrame(bot.position, body, _vEast, _vNorth, _vUp);

  // Sample true oblate terrain/surface radius (NEVER clamp up to equatorial body.radius, which is 5-21 km too high at mid/high latitudes!)
  const distCenter = bot.position.distanceTo(body.center);
  let surfaceR = body.radius;
  if (body.sampleSurfaceRadius) {
    const sampled = body.sampleSurfaceRadius(bot.position);
    if (Number.isFinite(sampled) && sampled > 0) surfaceR = sampled;
  }
  const aglKm = Math.max(0, (distCenter - surfaceR) * kmPerUnit);
  const minSafeAglKm = isSpaceBody
    ? Math.max(3.0, body.radiusKm * 0.004)
    : bot.profile.personality === 'canyon-runner'
      ? 0.22
      : 0.34;

  // Player awareness metrics
  let distPlayerM = Infinity;
  let closingMps = 0;
  let playerShowingOff = false;
  const sameWorld = Boolean(player && player.bodyName === body.name);
  if (sameWorld && player) {
    _vRel.subVectors(player.position, bot.position);
    distPlayerM = _vRel.length() * mpu;
    if (distPlayerM > 1e-3) {
      _vRelVel.subVectors(bot.velocity, player.velocity).multiplyScalar(mpu);
      closingMps = _vRelVel.dot(_vRel) / (distPlayerM / mpu);
    }
    playerShowingOff =
      player.boosting ||
      Math.abs(player.rollRateRadS) > 1.15 ||
      player.gLoad > 3.2 ||
      (player.maneuver !== 'none' && player.maneuver !== '');
  }
  bot.distanceToPlayerM = distPlayerM;

  // Tick timers
  bot.reactionTimer += stepDt;
  bot.reactionCooldown = Math.max(0, bot.reactionCooldown - stepDt);
  bot.stuntCooldown = Math.max(0, bot.stuntCooldown - stepDt);

  const detectRangeM = isSpaceBody ? 75_000 : 4_200;
  const closeRangeM = isSpaceBody ? 18_000 : 2_300;
  const evadeRangeM = isSpaceBody ? 140 : 32;

  if (distPlayerM > detectRangeM * 1.8) {
    bot.greetedThisEncounter = false;
  }

  // =========================================================================
  // 1. PLAYER REACTION & AUTONOMOUS BEHAVIOR STATE MACHINE
  // =========================================================================
  const emitChatter = (text: string, reaction: BotReactionState): void => {
    ctx.onChatter?.({
      callsign: bot.profile.callsign,
      squadron: bot.profile.squadron,
      airframe: bot.profile.airframe,
      text,
      accentHex: bot.profile.accentHex,
      reaction,
      timeSec,
    });
  };

  // Highest priority: safety anti-collision break turn!
  const imminentCollision =
    sameWorld &&
    player !== null &&
    (distPlayerM < evadeRangeM || (distPlayerM < evadeRangeM * 1.9 && closingMps > 95));

  if (imminentCollision && bot.reaction !== 'evade-break') {
    bot.reaction = 'evade-break';
    bot.reactionTimer = 0;
    bot.reactionDuration = 3.2;
    bot.stuntKind = 'none';
    bot.stuntProgress = 0;
  } else if (bot.reaction === 'evade-break') {
    if (bot.reactionTimer >= bot.reactionDuration && distPlayerM > evadeRangeM * 2.2) {
      bot.reaction = 'patrol';
      bot.reactionTimer = 0;
      bot.reactionCooldown = 4.0;
    }
  } else if (bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff') {
    if (bot.stuntDuration > 0) {
      bot.stuntProgress += stepDt / bot.stuntDuration;
    } else {
      bot.stuntProgress = 1;
    }
    if (bot.stuntProgress >= 1) {
      // Immelmann & Split-S reverse heading smoothly on exit
      if (bot.stuntKind === 'immelmann' || bot.stuntKind === 'split-s') {
        bot.headingRad = wrapAngle(bot.stuntBaseHeadingRad + Math.PI);
      }
      bot.stuntKind = 'none';
      bot.stuntProgress = 0;
      bot.stuntCooldown = bot.profile.personality === 'stunt-ace' ? 7.5 + (bot.seed % 5) : 14 + (bot.seed % 8);
      bot.reaction = 'patrol';
      bot.reactionTimer = 0;
      bot.reactionCooldown = 4.5;
    }
  } else if (bot.reaction === 'greet-wing-rock') {
    if (bot.reactionTimer >= bot.reactionDuration) {
      // Transition naturally after wing-rock salute!
      if (sameWorld && distPlayerM < closeRangeM && ctx.activeWingmen < 2 && bot.profile.personality !== 'high-alt-cruiser') {
        bot.reaction = 'form-up-wingman';
        bot.reactionTimer = 0;
        bot.reactionDuration = 20 + (bot.seed % 8);
        emitChatter(bot.profile.formationLine, 'form-up-wingman');
      } else if (sameWorld && distPlayerM < closeRangeM && bot.profile.personality === 'stunt-ace') {
        startStunt(bot, pickStuntFor(bot, true, aglKm, timeSec), true);
        emitChatter(bot.profile.stuntLine, 'stunt-showoff');
      } else if (sameWorld && distPlayerM < closeRangeM) {
        bot.reaction = 'inspect-player';
        bot.reactionTimer = 0;
        bot.reactionDuration = 12 + (bot.seed % 6);
      } else {
        bot.reaction = 'patrol';
        bot.reactionTimer = 0;
        bot.reactionCooldown = 6.0;
      }
    }
  } else if (bot.reaction === 'form-up-wingman') {
    // If player performs a cool stunt while we're on their wing, respond with a showoff roll!
    if (sameWorld && playerShowingOff && bot.reactionTimer > 4.0 && bot.stuntCooldown <= 0 && distPlayerM < 1200) {
      startStunt(bot, pickStuntFor(bot, true, aglKm, timeSec), true);
      emitChatter(bot.profile.stuntLine, 'stunt-showoff');
    } else if (!sameWorld || distPlayerM > detectRangeM * 1.4 || bot.reactionTimer >= bot.reactionDuration) {
      // Break off with a celebratory aileron roll!
      startStunt(bot, 'aileron-roll', false);
      bot.reactionCooldown = 14.0;
    }
  } else if (bot.reaction === 'inspect-player') {
    if (!sameWorld || distPlayerM > detectRangeM * 1.2 || bot.reactionTimer >= bot.reactionDuration) {
      bot.reaction = 'patrol';
      bot.reactionTimer = 0;
      bot.reactionCooldown = 10.0;
    }
  } else {
    // Currently in patrol / admiring — evaluate live triggers!
    if (sameWorld && player && distPlayerM < detectRangeM && bot.reactionCooldown <= 0) {
      if (!bot.greetedThisEncounter) {
        bot.greetedThisEncounter = true;
        bot.reaction = 'greet-wing-rock';
        bot.reactionTimer = 0;
        bot.reactionDuration = 4.2;
        emitChatter(bot.profile.greetingLine, 'greet-wing-rock');
      } else if (playerShowingOff && distPlayerM < closeRangeM && bot.stuntCooldown <= 0) {
        startStunt(bot, pickStuntFor(bot, true, aglKm, timeSec), true);
        emitChatter(bot.profile.stuntLine, 'stunt-showoff');
      } else if (distPlayerM < closeRangeM * 0.72 && ctx.activeWingmen < 2 && bot.profile.personality !== 'high-alt-cruiser') {
        bot.reaction = 'form-up-wingman';
        bot.reactionTimer = 0;
        bot.reactionDuration = 18 + (bot.seed % 7);
        emitChatter(bot.profile.formationLine, 'form-up-wingman');
      }
    } else if (bot.stuntCooldown <= 0 && aglKm > minSafeAglKm + 0.12) {
      // Autonomous aerobatic expression across the sky!
      const stuntChancePerSec =
        bot.profile.personality === 'stunt-ace'
          ? 0.22
          : bot.profile.personality === 'canyon-runner'
            ? 0.08
            : bot.profile.personality === 'space-explorer'
              ? 0.07
              : 0.04;
      const hash = Math.abs(Math.sin(timeSec * 3.17 + bot.seed * 41.7)) % 1;
      if (hash < stuntChancePerSec * stepDt * 8) {
        startStunt(bot, pickStuntFor(bot, false, aglKm, timeSec), false);
      } else if (bot.profile.personality === 'sightseer' || bot.profile.personality === 'space-explorer') {
        bot.reaction = Math.sin(timeSec * 0.14 + bot.seed) > 0.2 ? 'admiring' : 'patrol';
      }
    }
  }

  // =========================================================================
  // 2. GUIDANCE TARGET & DESIRED HEADING / PITCH / BANK / SPEED
  // =========================================================================
  let desiredHeading = bot.headingRad;
  let desiredPitch = 0;
  let desiredBank = 0;
  let desiredSpeed = bot.profile.cruiseSpeedMps;
  let desiredAbStage: 0 | 1 | 2 | 3 = 0;

  if (bot.reaction === 'evade-break' && player) {
    // High-G climbing break turn strictly away from player's position
    _vToTarget.subVectors(bot.position, player.position);
    _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
    if (_vTang.lengthSq() > 1e-12) {
      desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    } else {
      desiredHeading = wrapAngle(bot.headingRad + Math.PI * 0.65);
    }
    desiredPitch = 28 * DEG;
    desiredBank = bot.wingmanSide * 68 * DEG;
    desiredSpeed = bot.profile.cruiseSpeedMps * 1.48;
    desiredAbStage = 3;
  } else if (bot.reaction === 'form-up-wingman' && sameWorld && player) {
    // Compute player's clean right/up/forward basis and fly smooth echelon formation!
    _vPlayerFwd.set(0, 0, -1).applyQuaternion(player.quaternion).normalize();
    _vPlayerRight.set(1, 0, 0).applyQuaternion(player.quaternion).normalize();
    _vPlayerUp.set(0, 1, 0).applyQuaternion(player.quaternion).normalize();

    const scaleBoost = isSpaceBody ? 4.5 : 1.0;
    const abeamU = bot.wingmanSide * bot.wingmanAbeamM * scaleBoost * unitsPerMeter;
    const aftU = -bot.wingmanAftM * scaleBoost * unitsPerMeter;
    const altOffU = bot.wingmanAltOffsetM * scaleBoost * unitsPerMeter;

    // Gentle organic station-keeping sway so wingmen feel piloted by humans, not glued on rails
    const swayU = Math.sin(timeSec * 0.65 + bot.seed) * 5.5 * unitsPerMeter;
    const bobU = Math.cos(timeSec * 0.48 + bot.seed * 1.7) * 3.2 * unitsPerMeter;

    _vTarget
      .copy(player.position)
      .addScaledVector(_vPlayerRight, abeamU + swayU)
      .addScaledVector(_vPlayerFwd, aftU)
      .addScaledVector(_vPlayerUp, altOffU + bobU);

    _vToTarget.subVectors(_vTarget, bot.position);
    const gapM = _vToTarget.length() * mpu;

    // Blend smoothly between intercept vector (far) and matched player velocity heading (locked in)
    const lockBlend = clamp(1 - gapM / (isSpaceBody ? 2200 : 320), 0, 1);
    const aimDir = _vWorldTmp.copy(_vToTarget).normalize().lerp(_vPlayerFwd, lockBlend * 0.82).normalize();
    _vTang.copy(aimDir).addScaledVector(_vUp, -aimDir.dot(_vUp));
    if (_vTang.lengthSq() > 1e-10) {
      desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    }
    desiredPitch = clamp(Math.asin(clamp(aimDir.dot(_vUp), -0.85, 0.85)), -36 * DEG, 42 * DEG);

    // Match player's forward speed + proportional closure gain so bot slides smoothly onto the wing
    const forwardGapM = _vToTarget.dot(_vPlayerFwd) * mpu;
    const basePlayerSpd = clamp(player.speedMps, 125, isSpaceBody ? 8500 : 880);
    desiredSpeed = clamp(basePlayerSpd + clamp(forwardGapM * 0.42, -95, 185), 120, isSpaceBody ? 9200 : 960);

    // Sync player's bank when close in formation!
    const playerBankSin = clamp(_vPlayerRight.dot(_vUp), -1, 1);
    const playerBankRad = -Math.asin(playerBankSin);
    const turnErr = wrapAngle(desiredHeading - bot.headingRad);
    const steerBank = clamp(turnErr * 1.8, -56 * DEG, 56 * DEG);
    desiredBank = THREE.MathUtils.lerp(steerBank, playerBankRad, lockBlend * 0.78);
    desiredAbStage = desiredSpeed > bot.profile.cruiseSpeedMps * 1.25 || forwardGapM > 140 ? 2 : desiredSpeed > bot.profile.cruiseSpeedMps * 1.05 ? 1 : 0;
  } else if (bot.reaction === 'inspect-player' && sameWorld && player) {
    // Curious admiring orbit around the player!
    const orbitR = (isSpaceBody ? 750 : 185) * unitsPerMeter;
    const ang = timeSec * 0.28 * bot.orbitDirection + bot.seed;
    _vTarget
      .copy(player.position)
      .addScaledVector(_vEast, Math.cos(ang) * orbitR)
      .addScaledVector(_vNorth, Math.sin(ang) * orbitR)
      .addScaledVector(_vUp, (isSpaceBody ? 140 : 35) * unitsPerMeter);

    _vToTarget.subVectors(_vTarget, bot.position);
    _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
    if (_vTang.lengthSq() > 1e-10) {
      desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    }
    const dLen = Math.max(_vToTarget.length(), 1e-9);
    desiredPitch = clamp(Math.asin(clamp(_vToTarget.dot(_vUp) / dLen, -0.6, 0.6)), -22 * DEG, 26 * DEG);
    desiredSpeed = clamp(Math.max(player.speedMps * 1.05, bot.profile.cruiseSpeedMps), 150, isSpaceBody ? 6500 : 600);
    const turnErr = wrapAngle(desiredHeading - bot.headingRad);
    desiredBank = clamp(turnErr * 1.65, -48 * DEG, 48 * DEG);
    desiredAbStage = desiredSpeed > bot.profile.cruiseSpeedMps * 1.15 ? 1 : 0;
  } else {
    // Scenic orbit / patrol / admiring / wing-rock greeting trajectory around anchor
    const radiusKm = Math.max(1.8, bot.profile.orbitRadiusKm);
    const angularVel = (bot.profile.cruiseSpeedMps / (radiusKm * 1000)) * bot.orbitDirection;
    bot.orbitPhaseRad = (bot.orbitPhaseRad + angularVel * stepDt) % TWO_PI;

    // Look ahead along an organic lissajous scenic path so flight looks human & exploratory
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

    const targetAltKm = Math.max(minSafeAglKm + 0.14, bot.anchorAltKm + altWaveKm);
    latLonAltToWorld(body, targetLat, targetLon, targetAltKm, _vTarget);

    // During wing-rock greeting, pace cleanly ahead-flank of the player's flight path so the wing salute is unmistakably visible!
    if (bot.reaction === 'greet-wing-rock' && sameWorld && player) {
      _vPlayerFwd.set(0, 0, -1).applyQuaternion(player.quaternion).normalize();
      _vPlayerRight.set(1, 0, 0).applyQuaternion(player.quaternion).normalize();
      const scaleGreet = isSpaceBody ? 4.5 : 1.0;
      _vTarget
        .copy(player.position)
        .addScaledVector(_vPlayerFwd, 115 * scaleGreet * unitsPerMeter)
        .addScaledVector(_vPlayerRight, bot.wingmanSide * 52 * scaleGreet * unitsPerMeter)
        .addScaledVector(_vUp, 14 * scaleGreet * unitsPerMeter);
      desiredSpeed = clamp(Math.max(player.speedMps * 1.02, 165), 140, isSpaceBody ? 7000 : 750);
    }

    _vToTarget.subVectors(_vTarget, bot.position);
    _vTang.copy(_vToTarget).addScaledVector(_vUp, -_vToTarget.dot(_vUp));
    if (_vTang.lengthSq() > 1e-12) {
      desiredHeading = Math.atan2(_vTang.dot(_vEast), _vTang.dot(_vNorth));
    }

    const altErrKm = targetAltKm - aglKm;
    desiredPitch = clamp(altErrKm * (isSpaceBody ? 0.035 : 0.42), -24 * DEG, 28 * DEG);
    const turnErr = wrapAngle(desiredHeading - bot.headingRad);
    desiredBank = clamp(turnErr * 1.55, -52 * DEG, 52 * DEG);

    if (bot.reaction === 'admiring') {
      desiredSpeed = bot.profile.cruiseSpeedMps * 0.88;
    } else if (bot.profile.personality === 'high-alt-cruiser') {
      desiredSpeed = bot.profile.cruiseSpeedMps;
      desiredAbStage = 1;
    }
  }

  // Terrain-following pull-up override (highest safety floor — never clip mountains or buildings!)
  if (aglKm < minSafeAglKm * 1.45) {
    const urgency = clamp((minSafeAglKm * 1.45 - aglKm) / Math.max(minSafeAglKm * 0.8, 0.08), 0, 1);
    desiredPitch = Math.max(desiredPitch, (14 + urgency * 28) * DEG);
    desiredBank *= 1 - urgency * 0.7;
    if (urgency > 0.5) desiredAbStage = Math.max(desiredAbStage, 2) as 0 | 1 | 2 | 3;
  }

  // Smoothly damp base flight angles & speed
  const prevHeading = bot.headingRad;
  const prevPitch = bot.pitchRad;
  const prevBank = bot.bankRad;

  const headingRate =
    bot.reaction === 'evade-break'
      ? 3.8
      : bot.reaction === 'form-up-wingman'
        ? 2.8
        : bot.profile.personality === 'stunt-ace'
          ? 2.2
          : 1.45;
  bot.headingRad = dampAngle(bot.headingRad, desiredHeading, headingRate, stepDt);
  bot.pitchRad = damp(bot.pitchRad, desiredPitch, 2.4, stepDt);
  bot.bankRad = damp(bot.bankRad, desiredBank, 3.0, stepDt);
  bot.targetSpeedMps = desiredSpeed;

  // =========================================================================
  // 3. CHOREOGRAPHED STUNTS & WING-ROCK SALUTE OVERLAY
  // =========================================================================
  let extraRoll = 0;
  let extraPitch = 0;
  let extraAoaDeg = 2.5;
  let speedMul = 1.0;

  if (bot.reaction === 'greet-wing-rock') {
    // Classic unmistakable fighter-pilot double wing-rock salute!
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
        // Authentic Sukhoi Pugachev's Cobra: sharp high-AoA pitch snap, momentary airspeed bleed, full AB recovery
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
    bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff'
      ? bot.stuntBaseHeadingRad
      : bot.headingRad;

  // Build level-horizon heading basis (-Z forward along heading, +Y = planet up, +X = right)
  const sinH = Math.sin(effectiveHeading);
  const cosH = Math.cos(effectiveHeading);
  _vFwd.copy(_vNorth).multiplyScalar(cosH).addScaledVector(_vEast, sinH).normalize();
  _vRight.crossVectors(_vFwd, _vUp).normalize();
  _vAirUp.crossVectors(_vRight, _vFwd).normalize();

  // Three.js camera/aircraft frame: +X right, +Y up, +Z aft (= -forward)
  _mBasis.makeBasis(_vRight, _vAirUp, _vWorldTmp.copy(_vFwd).negate());
  _qBase.setFromRotationMatrix(_mBasis);

  // Apply pitch & bank (including stunt pitch/roll) in aircraft local frame
  const totalPitch = bot.pitchRad + extraPitch;
  const totalBank = bot.bankRad + extraRoll;
  _eExtra.set(totalPitch, 0, -totalBank, 'YXZ');
  _qExtra.setFromEuler(_eExtra);
  bot.quaternion.copy(_qBase).multiply(_qExtra).normalize();

  // Compute forward flight vector (during Cobra, velocity stays mostly along level flight path while nose pitches up!)
  if (bot.stuntKind === 'cobra' && (bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff')) {
    // Nose pitches up 74°, velocity tilts up only ~14°
    _eExtra.set(bot.pitchRad + extraPitch * 0.18, 0, 0, 'YXZ');
    _qExtra.setFromEuler(_eExtra);
    _vFwd.set(0, 0, -1).applyQuaternion(_qBase.clone().multiply(_qExtra)).normalize();
  } else {
    _vFwd.set(0, 0, -1).applyQuaternion(bot.quaternion).normalize();
  }

  // Integrate velocity and world position
  const speedUnits = bot.speedMps * unitsPerMeter;
  bot.velocity.copy(_vFwd).multiplyScalar(speedUnits);
  bot.position.addScaledVector(bot.velocity, stepDt);

  // Hard surface floor guard so no bot ever clips inside Earth/Mars/Moon
  const postDist = bot.position.distanceTo(body.center);
  const hardFloorR = surfaceR + Math.max(0.14, minSafeAglKm * 0.72) / Math.max(kmPerUnit, 1e-9);
  if (postDist < hardFloorR) {
    _vUp.subVectors(bot.position, body.center).normalize();
    bot.position.copy(body.center).addScaledVector(_vUp, hardFloorR);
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

  // Feed realistic surface deflections into JetModel visual rig!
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

  // Keep _qBodyInv referenced cleanly for potential body-frame helpers (avoid unused warnings)
  void _qBodyInv;
  void _vLocalPos;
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
