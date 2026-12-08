import * as THREE from 'three';
import type {
  BotBlackboardEvent,
  BotChatterEvent,
  BotMemoryKind,
  BotMentalState,
  BotPersonaTraits,
  BotPilotProfile,
  BotReactionState,
  BotRuntimeState,
  BotStuntKind,
  PlayerObservation,
  ScheduledRadioReply,
  WorldPerception,
} from './BotTypes';

const MAX_MEMORIES = 8;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Smooth logistic response curve centered at `mid` with steepness `k` (Dave Mark IAUS). */
export function curveLogistic(x: number, mid = 0.5, k = 8): number {
  return 1 / (1 + Math.exp(-k * (clamp01(x) - mid)));
}

/** Bell response curve peaking at `peak` with half-width `width` (Dave Mark IAUS). */
export function curveBell(x: number, peak: number, width: number): number {
  const d = (x - peak) / Math.max(width, 1e-4);
  return Math.exp(-0.5 * d * d);
}

/** Power curve (`x^p`) shaping nonlinear urgency or saturation (Dave Mark IAUS). */
export function curvePower(x: number, exp: number): number {
  return Math.pow(clamp01(x), exp);
}

/** Deterministic-seeded hash in [0..1] for organic stochastic decision variety without flickering. */
function organicNoise(seed: number, bucket: number): number {
  const s = Math.sin(seed * 127.1 + bucket * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Synthesize a distinct human-like Big-Five pilot genome from archetype + unique pilot seed. */
export function buildPersonaTraits(profile: BotPilotProfile, seed: number): BotPersonaTraits {
  const jitter = (offset: number): number => (organicNoise(seed, offset) - 0.5) * 0.22;
  const base: Record<BotPilotProfile['personality'], BotPersonaTraits> = {
    'stunt-ace': {
      boldness: 0.88,
      curiosity: 0.56,
      sociability: 0.74,
      showmanship: 0.92,
      discipline: 0.52,
      wanderlust: 0.64,
    },
    sightseer: {
      boldness: 0.42,
      curiosity: 0.88,
      sociability: 0.84,
      showmanship: 0.45,
      discipline: 0.78,
      wanderlust: 0.82,
    },
    'high-alt-cruiser': {
      boldness: 0.62,
      curiosity: 0.52,
      sociability: 0.50,
      showmanship: 0.58,
      discipline: 0.88,
      wanderlust: 0.90,
    },
    'canyon-runner': {
      boldness: 0.90,
      curiosity: 0.72,
      sociability: 0.66,
      showmanship: 0.78,
      discipline: 0.58,
      wanderlust: 0.70,
    },
    'space-explorer': {
      boldness: 0.74,
      curiosity: 0.92,
      sociability: 0.70,
      showmanship: 0.66,
      discipline: 0.76,
      wanderlust: 0.95,
    },
  };
  const b = base[profile.personality];
  return {
    boldness: clamp01(b.boldness + jitter(1)),
    curiosity: clamp01(b.curiosity + jitter(2)),
    sociability: clamp01(b.sociability + jitter(3)),
    showmanship: clamp01(b.showmanship + jitter(4)),
    discipline: clamp01(b.discipline + jitter(5)),
    wanderlust: clamp01(b.wanderlust + jitter(6)),
  };
}

export function createInitialMentalState(traits: BotPersonaTraits): BotMentalState {
  return {
    boredom: 0.18 + (1 - traits.discipline) * 0.15,
    excitement: 0.28 + traits.boldness * 0.22,
    awe: 0.42 + traits.curiosity * 0.25,
    socialNeed: 0.35 + traits.sociability * 0.28,
    trustInPlayer: 0.56 + traits.sociability * 0.14,
    caution: 0.14 + traits.discipline * 0.12,
    currentThought: 'Scanning the horizon and soaking in the sky.',
    mood: 'Curious',
  };
}

/** Record an episodic memory into a pilot's rolling memory buffer. */
export function rememberEvent(
  bot: BotRuntimeState,
  kind: BotMemoryKind,
  subjectId: string,
  sentiment: number,
  timeSec: number,
): void {
  bot.memory.push({ kind, subjectId, sentiment, timeSec });
  if (bot.memory.length > MAX_MEMORIES) bot.memory.shift();
}

/** Check whether a bot remembers a specific event kind within `windowSec`. */
export function remembersRecently(
  bot: BotRuntimeState,
  kind: BotMemoryKind,
  timeSec: number,
  windowSec: number,
  subjectId?: string,
): boolean {
  for (let i = bot.memory.length - 1; i >= 0; i--) {
    const m = bot.memory[i];
    if (timeSec - m.timeSec > windowSec) break;
    if (m.kind === kind && (!subjectId || m.subjectId === subjectId)) return true;
  }
  return false;
}

/**
 * Shared World Blackboard coordinating decentralized emergent bot-to-bot activities
 * (ad-hoc wingman pairs, playful aerobatic dogfights, supersonic drag races, and
 * 2-turn conversational radio banter) without colliding claims or rigid scripts.
 */
export class WorldBlackboard {
  public readonly events = new Map<string, BotBlackboardEvent>();
  public readonly pendingReplies: ScheduledRadioReply[] = [];
  private seq = 0;

  public postEvent(
    kind: BotBlackboardEvent['kind'],
    initiator: BotRuntimeState,
    timeSec: number,
    durationSec: number,
    targetWorld?: THREE.Vector3,
  ): BotBlackboardEvent {
    const id = `bb-${++this.seq}-${kind}`;
    const ev: BotBlackboardEvent = {
      id,
      kind,
      initiatorId: initiator.profile.id,
      partnerId: null,
      bodyName: initiator.bodyName,
      createdAt: timeSec,
      expiresAt: timeSec + durationSec,
      targetWorld: targetWorld ? targetWorld.clone() : initiator.position.clone(),
      resolved: false,
    };
    this.events.set(id, ev);
    return ev;
  }

  public findOpenEvent(
    bodyName: string,
    excludeBotId: string,
    timeSec: number,
    kinds?: readonly BotBlackboardEvent['kind'][],
  ): BotBlackboardEvent | null {
    for (const ev of this.events.values()) {
      if (ev.resolved || ev.expiresAt <= timeSec) continue;
      if (ev.bodyName !== bodyName || ev.partnerId !== null) continue;
      if (ev.initiatorId === excludeBotId) continue;
      if (kinds && !kinds.includes(ev.kind)) continue;
      return ev;
    }
    return null;
  }

  public scheduleReply(deliverAt: number, event: BotChatterEvent): void {
    if (this.pendingReplies.length >= 6) this.pendingReplies.shift();
    this.pendingReplies.push({ deliverAt, event });
  }

  public popDueReply(timeSec: number): BotChatterEvent | null {
    for (let i = 0; i < this.pendingReplies.length; i++) {
      if (this.pendingReplies[i].deliverAt <= timeSec) {
        return this.pendingReplies.splice(i, 1)[0].event;
      }
    }
    return null;
  }

  public prune(timeSec: number): void {
    for (const [id, ev] of this.events) {
      if (ev.resolved || ev.expiresAt <= timeSec) {
        this.events.delete(id);
      }
    }
  }

  public shift(delta: THREE.Vector3, rot: THREE.Quaternion | null, centre: THREE.Vector3): void {
    for (const ev of this.events.values()) {
      if (rot) ev.targetWorld.sub(centre).applyQuaternion(rot).add(centre);
      else ev.targetWorld.add(delta);
    }
  }

  public clear(): void {
    this.events.clear();
    this.pendingReplies.length = 0;
  }
}

export interface MindDecisionContext {
  dt: number;
  timeSec: number;
  world: WorldPerception;
  player: PlayerObservation | null;
  nearbyBots: readonly BotRuntimeState[];
  blackboard: WorldBlackboard;
  mpu: number;
  aglKm: number;
  isSpaceBody: boolean;
  activePlayerWingmen: number;
  onChatter?: (event: BotChatterEvent) => void;
}

/** Update continuous human emotions & internal drives from live world perception. */
export function updateBotDrives(bot: BotRuntimeState, ctx: MindDecisionContext): void {
  const { dt, world, player } = ctx;
  const m = bot.mind;
  const t = bot.traits;
  const goldenHour = world.sunElevation > -0.08 && world.sunElevation < 0.34;
  const doingActiveFun =
    bot.reaction === 'stunt' ||
    bot.reaction === 'stunt-showoff' ||
    bot.reaction === 'bot-duel-playful' ||
    bot.reaction === 'bot-race-sprint' ||
    bot.reaction === 'cloud-surfing';
  const beingSocial =
    bot.reaction === 'form-up-wingman' ||
    bot.reaction === 'bot-squad-fly' ||
    bot.reaction === 'greet-wing-rock' ||
    bot.reaction === 'bot-duel-playful' ||
    bot.reaction === 'bot-race-sprint';

  // Boredom rises gently in calm patrol, drops sharply during exciting or social activity
  m.boredom = clamp01(m.boredom + (doingActiveFun || beingSocial ? -0.14 : 0.032 + (1 - t.discipline) * 0.025) * dt);
  // Excitement surges in stunts/duels/races and when player zooms past with burners lit
  const playerExciting = Boolean(player && bot.distanceToPlayerM < 1800 && (player.boosting || player.gLoad > 3.0 || player.maneuver !== 'none'));
  m.excitement = clamp01(m.excitement + (doingActiveFun || playerExciting ? 0.22 : -0.055) * dt);
  // Awe blooms during golden hour, towering clouds, scenic orbits, or alien Solar System worlds
  const aweBoost = (goldenHour ? 0.12 : 0) + (world.cloudCover > 0.2 ? 0.05 : 0) + (ctx.isSpaceBody ? 0.14 : 0);
  m.awe = clamp01(m.awe + (aweBoost + (bot.reaction === 'admiring' || bot.reaction === 'sunset-chaser' ? 0.06 : -0.035)) * dt);
  // Social need builds while flying solo and satisfies when linked up with peers or the player
  m.socialNeed = clamp01(m.socialNeed + (beingSocial ? -0.11 : 0.03 + t.sociability * 0.035) * dt);
  // Caution reacts to storms, low AGL, and recent near-misses
  const stormPressure = world.stormIntensity * 0.28 + (ctx.aglKm < 0.35 && !ctx.isSpaceBody ? 0.18 : 0);
  m.caution = clamp01(m.caution + (stormPressure > 0.05 ? stormPressure : -0.065) * dt);

  // Trust in the real player evolves naturally!
  if (player && bot.distanceToPlayerM < 900 && bot.reaction !== 'evade-break') {
    const smoothFly = Math.abs(player.rollRateRadS) < 1.8 && player.gLoad < 5.5;
    m.trustInPlayer = clamp01(m.trustInPlayer + (smoothFly ? 0.028 : 0.012) * dt);
  } else if (bot.reaction === 'evade-break') {
    m.trustInPlayer = clamp01(m.trustInPlayer - 0.22 * dt);
  } else {
    // Slowly relax back toward baseline trust
    m.trustInPlayer = clamp01(m.trustInPlayer + (0.58 - m.trustInPlayer) * 0.02 * dt);
  }

  // Synthesize readable live emotional mood
  if (m.caution > 0.68 || bot.reaction === 'evade-break' || bot.reaction === 'storm-dodge') m.mood = 'Alert';
  else if (m.excitement > 0.72) m.mood = 'Euphoric';
  else if (m.awe > 0.72) m.mood = 'In Awe';
  else if (bot.reaction === 'bot-duel-playful' || bot.reaction === 'stunt-showoff' || bot.reaction === 'bot-race-sprint') m.mood = 'Playful';
  else if (bot.reaction === 'form-up-wingman' || bot.reaction === 'bot-squad-fly') m.mood = 'Focused';
  else m.mood = 'Curious';
}

function findNearestPeer(
  bot: BotRuntimeState,
  nearbyBots: readonly BotRuntimeState[],
  mpu: number,
  maxDistM: number,
  preferFree = true,
): { peer: BotRuntimeState; distM: number } | null {
  let best: BotRuntimeState | null = null;
  let bestDist = maxDistM;
  for (const other of nearbyBots) {
    if (other === bot || other.bodyName !== bot.bodyName || !other.initialized) continue;
    if (preferFree && other.partnerBotId !== null && other.partnerBotId !== bot.profile.id) continue;
    const d = other.position.distanceTo(bot.position) * mpu;
    if (d < bestDist && d > 45) {
      bestDist = d;
      best = other;
    }
  }
  return best ? { peer: best, distM: bestDist } : null;
}

function pickRandomStunt(bot: BotRuntimeState, aglKm: number, timeSec: number, showoff: boolean): BotStuntKind {
  const pool: readonly BotStuntKind[] = showoff
    ? ['barrel-roll', 'aileron-roll', 'cobra', 'loop']
    : bot.traits.boldness > 0.72
      ? ['barrel-roll', 'aileron-roll', 'loop', 'immelmann', 'split-s', 'cobra']
      : ['aileron-roll', 'barrel-roll', 'immelmann'];
  const idx = Math.floor(organicNoise(bot.seed, Math.floor(timeSec * 0.7)) * pool.length) % pool.length;
  const picked = pool[idx] ?? 'barrel-roll';
  if (picked === 'split-s' && aglKm < 0.85) return 'barrel-roll';
  if (picked === 'loop' && aglKm < 0.55) return 'aileron-roll';
  return picked;
}

/**
 * Evaluate all candidate behaviors using Dave Mark's Infinite Axis Utility System (IAUS),
 * World Perception, Episodic Memory, and the Shared World Blackboard.
 * Produces natural, unpredictable, emergent pilot decisions AND 2-turn bot-to-bot banter!
 */
export function deliberateBotAction(bot: BotRuntimeState, ctx: MindDecisionContext): {
  nextReaction: BotReactionState;
  stuntKind?: BotStuntKind;
  durationSec: number;
} | null {
  const { timeSec, world, player, nearbyBots, blackboard, mpu, aglKm, isSpaceBody } = ctx;
  if (timeSec < bot.nextDecisionAt) return null;
  // Staggered organic deliberation cadence (0.9s - 1.7s per pilot -> negligible CPU, human rhythm!)
  bot.nextDecisionAt = timeSec + 0.9 + organicNoise(bot.seed, Math.floor(timeSec)) * 0.85;

  // Never interrupt an active collision break, active mid-stunt, or brand-new wing-rock salute
  if (bot.reaction === 'evade-break' || bot.reaction === 'stunt' || bot.reaction === 'stunt-showoff') return null;
  if (bot.reaction === 'greet-wing-rock' && bot.reactionTimer < bot.reactionDuration) return null;
  // Respect commitment inertia while mid-activity unless expired
  const commitmentRemaining = Math.max(0, bot.reactionDuration - bot.reactionTimer);
  const committed = commitmentRemaining > 1.5 && bot.reaction !== 'patrol' && bot.reaction !== 'admiring';

  const t = bot.traits;
  const m = bot.mind;
  const sameWorld = Boolean(player && player.bodyName === bot.bodyName);
  const distPlayerM = sameWorld ? bot.distanceToPlayerM : Infinity;
  const detectRangeM = isSpaceBody ? 75_000 : 4_200;
  const closeRangeM = isSpaceBody ? 18_000 : 2_300;
  const peerRangeM = isSpaceBody ? 28_000 : 3_200;

  const goldenHour = world.sunElevation > -0.07 && world.sunElevation < 0.32;
  const playerShowingOff = Boolean(
    sameWorld &&
      player &&
      distPlayerM < closeRangeM &&
      (player.boosting || Math.abs(player.rollRateRadS) > 1.15 || player.gLoad > 3.2 || (player.maneuver !== 'none' && player.maneuver !== '')),
  );
  const nearestPeer = findNearestPeer(bot, nearbyBots, mpu, peerRangeM, true);
  const openBbEvent = blackboard.findOpenEvent(bot.bodyName, bot.profile.id, timeSec);

  // Small per-action organic jitter [0..0.11] so pilots make richly varied, human decisions
  const bucket = Math.floor(timeSec * 0.35);
  const fuzz = (k: number): number => organicNoise(bot.seed + k * 3.1, bucket) * 0.11;
  const inertia = (state: BotReactionState): number => (bot.reaction === state && committed ? 0.48 : 0);

  const scores: Array<{ state: BotReactionState; score: number }> = [];

  // 1. STORM DODGE — weather intelligence when severe storms hit!
  if (!isSpaceBody && world.stormIntensity > 0.35) {
    const s = curveLogistic(world.stormIntensity, 0.45, 7) * (0.45 + t.discipline * 0.55) + inertia('storm-dodge');
    scores.push({ state: 'storm-dodge', score: s });
  }

  // 2. GREET PLAYER WITH WING-ROCK SALUTE (first sighting; let paired bots finish their social duel/squad first!)
  if (sameWorld && distPlayerM < detectRangeM && !bot.greetedThisEncounter && bot.reactionCooldown <= 0) {
    const prox = 1 - clamp01(distPlayerM / detectRangeM);
    const busyWithPeer = bot.partnerBotId !== null && committed ? 0.55 : 1.0;
    const s = (0.68 + prox * 0.25) * (0.6 + t.sociability * 0.4) * busyWithPeer + fuzz(2);
    scores.push({ state: 'greet-wing-rock', score: s });
  }

  // 3. PLAYER STUNT MIRROR / SHOWOFF (reacts immediately when player boosts/rolls/Cobras!)
  if (sameWorld && distPlayerM < closeRangeM && bot.stuntCooldown <= 0) {
    const showBoost = playerShowingOff ? 0.56 : 0.0;
    const prox = 1 - clamp01(distPlayerM / closeRangeM);
    const s =
      (showBoost + m.excitement * 0.26 + m.boredom * 0.14) * (0.45 + t.showmanship * 0.55) * (0.5 + 0.5 * prox) +
      fuzz(3);
    scores.push({ state: 'stunt-showoff', score: s });
  }

  // 4. PLAYER WINGMAN FORMATION (trust + sociability + proximity, capped at 2 player wingmen)
  if (
    sameWorld &&
    distPlayerM < closeRangeM &&
    (ctx.activePlayerWingmen < 2 || bot.reaction === 'form-up-wingman') &&
    bot.profile.personality !== 'high-alt-cruiser'
  ) {
    const prox = curveBell(distPlayerM / closeRangeM, 0.25, 0.55);
    const trustCurve = curveLogistic(m.trustInPlayer, 0.42, 6);
    const s =
      prox * trustCurve * (0.35 + t.sociability * 0.4 + m.socialNeed * 0.25) +
      inertia('form-up-wingman') +
      fuzz(4);
    scores.push({ state: 'form-up-wingman', score: s });
  }

  // 5. INSPECT / ADMIRE PLAYER JET
  if (sameWorld && distPlayerM < closeRangeM * 0.85 && !remembersRecently(bot, 'near-miss', timeSec, 22)) {
    const prox = 1 - clamp01(distPlayerM / closeRangeM);
    const s = prox * t.curiosity * (0.42 + m.trustInPlayer * 0.35) + inertia('inspect-player') + fuzz(5);
    scores.push({ state: 'inspect-player', score: s });
  }

  // 6. BOT-TO-BOT PLAYFUL AEROBATIC DOGFIGHT / TAG (emergent peer interaction!)
  if (
    (bot.reaction === 'bot-duel-playful' ||
      openBbEvent?.kind === 'playful-duel' ||
      (nearestPeer && !remembersRecently(bot, 'bot-duel', timeSec, 28))) &&
    aglKm > 0.45
  ) {
    const inviteBoost = openBbEvent?.kind === 'playful-duel' ? 0.36 : 0;
    const s =
      (0.28 + inviteBoost + m.boredom * 0.28 + m.excitement * 0.22) * (0.35 + t.boldness * 0.65) +
      inertia('bot-duel-playful') +
      fuzz(6);
    scores.push({ state: 'bot-duel-playful', score: s });
  }

  // 7. BOT-TO-BOT SQUADRON WINGMAN FLIGHT (two AI bots pair up organically!)
  if (
    bot.reaction === 'bot-squad-fly' ||
    openBbEvent?.kind === 'squad-formation' ||
    (nearestPeer && !remembersRecently(bot, 'bot-squad', timeSec, 25))
  ) {
    const inviteBoost = openBbEvent?.kind === 'squad-formation' ? 0.35 : 0;
    const s =
      (0.24 + inviteBoost + m.socialNeed * 0.42) * (0.4 + t.sociability * 0.6) +
      inertia('bot-squad-fly') +
      fuzz(7);
    scores.push({ state: 'bot-squad-fly', score: s });
  }

  // 8. IMPROMPTU SUPERSONIC DRAG RACE (bot-to-bot or triggered by boosting player!)
  if (
    bot.reaction === 'bot-race-sprint' ||
    openBbEvent?.kind === 'drag-race' ||
    ((nearestPeer || (sameWorld && player?.boosting)) && !remembersRecently(bot, 'bot-race', timeSec, 32))
  ) {
    const inviteBoost = openBbEvent?.kind === 'drag-race' ? 0.38 : player?.boosting ? 0.22 : 0;
    const s =
      (0.22 + inviteBoost + m.boredom * 0.24 + m.excitement * 0.22) * (0.4 + t.boldness * 0.4 + t.showmanship * 0.2) +
      inertia('bot-race-sprint') +
      fuzz(8);
    scores.push({ state: 'bot-race-sprint', score: s });
  }

  // 9. CLOUD SURFING (weaves through sunlit cumulus towers when clouds are out!)
  if (
    !isSpaceBody &&
    world.cloudCover > 0.14 &&
    (bot.reaction === 'cloud-surfing' || !remembersRecently(bot, 'cloud-surf', timeSec, 26))
  ) {
    const s =
      curveLogistic(world.cloudCover, 0.25, 6) * (0.32 + t.curiosity * 0.36 + t.wanderlust * 0.32) * (0.55 + m.awe * 0.45) +
      inertia('cloud-surfing') +
      fuzz(9);
    scores.push({ state: 'cloud-surfing', score: s });
  }

  // 10. SUNSET / GOLDEN HOUR CHASER (banks toward the blazing Sun during golden hour!)
  if (goldenHour && (bot.reaction === 'sunset-chaser' || !remembersRecently(bot, 'sunset-awe', timeSec, 35))) {
    const s = (0.38 + m.awe * 0.36) * (0.35 + t.wanderlust * 0.45 + t.curiosity * 0.2) + inertia('sunset-chaser') + fuzz(10);
    scores.push({ state: 'sunset-chaser', score: s });
  }

  // 11. SPONTANEOUS SOLO AEROBATIC STUNT
  if (bot.stuntCooldown <= 0 && aglKm > 0.42) {
    const s = (0.16 + curvePower(m.boredom, 1.3) * 0.44 + m.excitement * 0.22) * (0.35 + t.showmanship * 0.65) + fuzz(11);
    scores.push({ state: 'stunt', score: s });
  }

  // 12. SCENIC ADMIRING / PATROL BASELINE
  scores.push({
    state: 'admiring',
    score: 0.28 + m.awe * 0.28 + t.curiosity * 0.14 + inertia('admiring') + fuzz(12),
  });
  scores.push({
    state: 'patrol',
    score: 0.26 + t.discipline * 0.18 + inertia('patrol') + fuzz(13),
  });

  // Select top-utility behavior!
  scores.sort((a, b) => b.score - a.score);
  const winner = scores[0];
  if (!winner) return null;
  if (winner.state === bot.reaction && committed) return null;

  // Release any old peer partnership cleanly before transitioning to a new behavior
  if (winner.state !== bot.reaction && bot.partnerBotId) {
    clearBotPartnership(bot, nearbyBots, blackboard);
  }

  const place = world.landmarkName || bot.bodyName;
  const emit = (text: string, reaction: BotReactionState, toCallsign?: string): void => {
    ctx.onChatter?.({
      callsign: bot.profile.callsign,
      squadron: bot.profile.squadron,
      airframe: bot.profile.airframe,
      toCallsign,
      text,
      accentHex: bot.profile.accentHex,
      reaction,
      timeSec,
    });
  };

  // Wire up concrete multi-agent coordination, episodic memory, thoughts, & 2-turn radio chatter!
  switch (winner.state) {
    case 'greet-wing-rock': {
      bot.greetedThisEncounter = true;
      rememberEvent(bot, 'met-player', 'player', 0.6, timeSec);
      m.currentThought = `Spotted Solaris One-One over ${place} — rocking wings in salute!`;
      emit(bot.profile.greetingLine, 'greet-wing-rock', 'ONE-ONE');
      return { nextReaction: 'greet-wing-rock', durationSec: 4.4 };
    }
    case 'form-up-wingman': {
      m.currentThought = `Trusting One-One (${Math.round(m.trustInPlayer * 100)}%) — holding tight echelon formation.`;
      if (bot.reaction !== 'form-up-wingman') {
        emit(bot.profile.formationLine, 'form-up-wingman', 'ONE-ONE');
      }
      return { nextReaction: 'form-up-wingman', durationSec: 18 + (bot.seed % 7) };
    }
    case 'stunt-showoff': {
      const stuntKind = pickRandomStunt(bot, aglKm, timeSec, true);
      rememberEvent(bot, 'player-stunt', 'player', 0.85, timeSec);
      m.trustInPlayer = clamp01(m.trustInPlayer + 0.08);
      m.currentThought = playerShowingOff
        ? `One-One is pulling maneuvers — mirroring with a ${stuntKind}!`
        : `Showing off a crisp ${stuntKind} over ${place}!`;
      emit(bot.profile.stuntLine, 'stunt-showoff', 'ONE-ONE');
      return { nextReaction: 'stunt-showoff', stuntKind, durationSec: 4.2 };
    }
    case 'inspect-player': {
      m.currentThought = `Orbiting Solaris One-One closely to admire their airframe and livery.`;
      return { nextReaction: 'inspect-player', durationSec: 11 + (bot.seed % 5) };
    }
    case 'bot-duel-playful': {
      if (openBbEvent && openBbEvent.kind === 'playful-duel') {
        const initiator = nearbyBots.find((b) => b.profile.id === openBbEvent.initiatorId);
        if (initiator && initiator.bodyName === bot.bodyName) {
          openBbEvent.partnerId = bot.profile.id;
          bot.partnerBotId = initiator.profile.id;
          bot.activeEventId = openBbEvent.id;
          bot.activityRole = 'wingman';
          initiator.partnerBotId = bot.profile.id;
          initiator.activeEventId = openBbEvent.id;
          initiator.activityRole = 'leader';
          rememberEvent(bot, 'bot-duel', initiator.profile.id, 0.8, timeSec);
          m.currentThought = `Accepted ${initiator.profile.callsign}'s aerobatic tag challenge!`;
          emit(
            `Copy ${initiator.profile.callsign}, game on! Try shaking me over ${place}!`,
            'bot-duel-playful',
            initiator.profile.callsign,
          );
          return { nextReaction: 'bot-duel-playful', durationSec: 15 };
        }
      }
      if (nearestPeer) {
        const peer = nearestPeer.peer;
        const ev = blackboard.postEvent('playful-duel', bot, timeSec, 16);
        ev.partnerId = peer.profile.id;
        bot.partnerBotId = peer.profile.id;
        bot.activeEventId = ev.id;
        bot.activityRole = 'leader';
        peer.partnerBotId = bot.profile.id;
        peer.activeEventId = ev.id;
        peer.activityRole = 'wingman';
        peer.reaction = 'bot-duel-playful';
        peer.reactionTimer = 0;
        peer.reactionDuration = 16;
        peer.nextDecisionAt = timeSec + 5.0;
        peer.mind.mood = 'Playful';
        peer.mind.currentThought = `Chasing ${bot.profile.callsign} in a playful aerobatic dogfight!`;
        rememberEvent(bot, 'bot-duel', peer.profile.id, 0.85, timeSec);
        rememberEvent(peer, 'bot-duel', bot.profile.id, 0.85, timeSec);
        m.mood = 'Playful';
        m.currentThought = `Challenged ${peer.profile.callsign} to a twisting scissor dogfight over ${place}!`;
        emit(
          `${peer.profile.callsign}, check your six! Playful scissor tag over ${place} — catch me if you can!`,
          'bot-duel-playful',
          peer.profile.callsign,
        );
        blackboard.scheduleReply(timeSec + 3.0, {
          callsign: peer.profile.callsign,
          squadron: peer.profile.squadron,
          airframe: peer.profile.airframe,
          toCallsign: bot.profile.callsign,
          text: `Haha roger ${bot.profile.callsign}! Lighting burners — Solaris One-One, watch this break turn!`,
          accentHex: peer.profile.accentHex,
          reaction: 'bot-duel-playful',
          timeSec: timeSec + 3.0,
        });
        return { nextReaction: 'bot-duel-playful', durationSec: 16 };
      }
      break;
    }
    case 'bot-squad-fly': {
      if (nearestPeer) {
        const peer = nearestPeer.peer;
        const ev = blackboard.postEvent('squad-formation', bot, timeSec, 18);
        ev.partnerId = peer.profile.id;
        bot.partnerBotId = peer.profile.id;
        bot.activeEventId = ev.id;
        bot.activityRole = 'wingman';
        peer.partnerBotId = bot.profile.id;
        peer.activeEventId = ev.id;
        peer.activityRole = 'leader';
        if (peer.reaction === 'patrol' || peer.reaction === 'admiring') {
          peer.reaction = 'bot-squad-fly';
          peer.reactionTimer = 0;
          peer.reactionDuration = 18;
          peer.nextDecisionAt = timeSec + 5.0;
          peer.mind.mood = 'Focused';
          peer.mind.currentThought = `Leading two-ship sightseeing formation with ${bot.profile.callsign}.`;
        }
        rememberEvent(bot, 'bot-squad', peer.profile.id, 0.75, timeSec);
        rememberEvent(peer, 'bot-squad', bot.profile.id, 0.75, timeSec);
        m.mood = 'Focused';
        m.currentThought = `Linking up into two-ship wingman formation with ${peer.profile.callsign}!`;
        emit(
          `${peer.profile.callsign}, sliding onto your wing! Let's tour ${place} together.`,
          'bot-squad-fly',
          peer.profile.callsign,
        );
        blackboard.scheduleReply(timeSec + 2.9, {
          callsign: peer.profile.callsign,
          squadron: peer.profile.squadron,
          airframe: peer.profile.airframe,
          toCallsign: bot.profile.callsign,
          text: `Welcome aboard my wing, ${bot.profile.callsign}! Keep it smooth — unreal view down there.`,
          accentHex: peer.profile.accentHex,
          reaction: 'bot-squad-fly',
          timeSec: timeSec + 2.9,
        });
        return { nextReaction: 'bot-squad-fly', durationSec: 18 };
      }
      break;
    }
    case 'bot-race-sprint': {
      const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(bot.quaternion).normalize();
      const raceDistUnits = (isSpaceBody ? 28_000 : 3_800) / Math.max(mpu, 1e-6);
      const finishPt = bot.position.clone().addScaledVector(fwd, raceDistUnits);
      const peer = nearestPeer?.peer ?? null;
      const ev = blackboard.postEvent('drag-race', bot, timeSec, 12, finishPt);
      bot.activeEventId = ev.id;
      bot.activityRole = 'leader';
      rememberEvent(bot, 'bot-race', peer ? peer.profile.id : 'player', 0.9, timeSec);
      if (peer) {
        ev.partnerId = peer.profile.id;
        bot.partnerBotId = peer.profile.id;
        peer.partnerBotId = bot.profile.id;
        peer.activeEventId = ev.id;
        peer.activityRole = 'wingman';
        peer.reaction = 'bot-race-sprint';
        peer.reactionTimer = 0;
        peer.reactionDuration = 12;
        peer.nextDecisionAt = timeSec + 5.0;
        peer.mind.mood = 'Playful';
        peer.mind.currentThought = `Full afterburner race against ${bot.profile.callsign}!`;
        rememberEvent(peer, 'bot-race', bot.profile.id, 0.9, timeSec);
        m.mood = 'Playful';
        m.currentThought = `Full-AB sprint race against ${peer.profile.callsign} over ${place}!`;
        emit(
          `${peer.profile.callsign}, full burners on three — race you across ${place}!`,
          'bot-race-sprint',
          peer.profile.callsign,
        );
        blackboard.scheduleReply(timeSec + 2.7, {
          callsign: peer.profile.callsign,
          squadron: peer.profile.squadron,
          airframe: peer.profile.airframe,
          toCallsign: bot.profile.callsign,
          text: `Zone three lit, ${bot.profile.callsign}! Eat my Mach cones!`,
          accentHex: peer.profile.accentHex,
          reaction: 'bot-race-sprint',
          timeSec: timeSec + 2.7,
        });
      } else {
        m.currentThought = `Opening full afterburner sprint across ${place}!`;
        emit(`Zone three lit — racing the wind across ${place}! Jump in, One-One!`, 'bot-race-sprint', 'ONE-ONE');
      }
      return { nextReaction: 'bot-race-sprint', durationSec: 12 };
    }
    case 'cloud-surfing': {
      rememberEvent(bot, 'cloud-surf', 'clouds', 0.7, timeSec);
      m.currentThought = `Weaving playfully through sunlit cloud towers above ${place}.`;
      emit(`Climbing to carve through these cumulus towers over ${place} — pure magic!`, 'cloud-surfing');
      return { nextReaction: 'cloud-surfing', durationSec: 14 };
    }
    case 'sunset-chaser': {
      rememberEvent(bot, 'sunset-awe', 'sun', 0.85, timeSec);
      m.currentThought = `Chasing the golden solar horizon glow over ${place}.`;
      emit(`Look at that Sun lighting up ${place} — banking straight into the gold!`, 'sunset-chaser');
      return { nextReaction: 'sunset-chaser', durationSec: 14 };
    }
    case 'storm-dodge': {
      rememberEvent(bot, 'storm-dodge', 'weather', -0.2, timeSec);
      m.mood = 'Alert';
      m.currentThought = `Heavy storm weather detected — climbing smoothly above the cloud deck.`;
      emit(`Rough weather cell below — climbing above the deck for clean air.`, 'storm-dodge');
      return { nextReaction: 'storm-dodge', durationSec: 12 };
    }
    case 'stunt': {
      const stuntKind = pickRandomStunt(bot, aglKm, timeSec, false);
      m.currentThought = `Feeling restless — ripping a spontaneous ${stuntKind}!`;
      return { nextReaction: 'stunt', stuntKind, durationSec: 4.4 };
    }
    case 'admiring': {
      m.currentThought = `Admiring the 3D terrain and sky around ${place}.`;
      return { nextReaction: 'admiring', durationSec: 10 };
    }
    default: {
      m.currentThought = `Cruising smoothly across ${place}.`;
      return { nextReaction: 'patrol', durationSec: 9 };
    }
  }

  return { nextReaction: 'admiring', durationSec: 8 };
}

export function clearBotPartnership(
  bot: BotRuntimeState,
  nearbyBots: readonly BotRuntimeState[],
  blackboard: WorldBlackboard,
): void {
  if (bot.activeEventId) {
    const ev = blackboard.events.get(bot.activeEventId);
    if (ev) ev.resolved = true;
    bot.activeEventId = null;
  }
  if (bot.partnerBotId) {
    const partner = nearbyBots.find((b) => b.profile.id === bot.partnerBotId);
    if (partner && partner.partnerBotId === bot.profile.id) {
      partner.partnerBotId = null;
      partner.activeEventId = null;
      partner.activityRole = 'none';
    }
    bot.partnerBotId = null;
  }
  bot.activityRole = 'none';
}
