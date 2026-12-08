import * as THREE from 'three';
import type { JetAirframeId, JetSurfaceState } from '../JetTelemetry';
import type { CanopyTintId, JetSkinId } from '../JetSkins';

/** Behavioral archetype defining baseline flight envelope and personality tendencies. */
export type BotPersonality =
  | 'sightseer'
  | 'stunt-ace'
  | 'high-alt-cruiser'
  | 'canyon-runner'
  | 'space-explorer';

/** Live cognitive/social AI state chosen continuously by the IAUS Utility Brain. */
export type BotReactionState =
  | 'patrol'
  | 'admiring'
  | 'stunt'
  | 'greet-wing-rock'
  | 'form-up-wingman'
  | 'stunt-showoff'
  | 'inspect-player'
  | 'evade-break'
  | 'bot-squad-fly'
  | 'bot-duel-playful'
  | 'bot-race-sprint'
  | 'cloud-surfing'
  | 'sunset-chaser'
  | 'storm-dodge';

/** Choreographed 6-DOF aerobatic maneuvers bots perform solo, in duels, or showing off. */
export type BotStuntKind =
  | 'none'
  | 'aileron-roll'
  | 'barrel-roll'
  | 'loop'
  | 'immelmann'
  | 'split-s'
  | 'cobra';

/** Continuous human-like pilot personality genome [0..1]. */
export interface BotPersonaTraits {
  /** Thrill-seeking, low terrain buzzing, dogfight courage, high-G pulls. */
  boldness: number;
  /** Desire to explore landmarks, surf clouds, and inspect the player's jet. */
  curiosity: number;
  /** Desire to pair up with other bots, greet strangers, and banter on radio. */
  sociability: number;
  /** Flair for mirroring stunts, Cobras, and barrel rolls when watched. */
  showmanship: number;
  /** Formation precision, safety margin awareness, storm avoidance. */
  discipline: number;
  /** Tendency to roam widely, chase sunsets, and explore planetary vistas. */
  wanderlust: number;
}

/** Evolving internal drives and emotions shaping every Utility AI decision. */
export interface BotMentalState {
  boredom: number;
  excitement: number;
  awe: number;
  socialNeed: number;
  trustInPlayer: number;
  caution: number;
  /** Live natural-language thought explaining why the bot chose its current action. */
  currentThought: string;
  /** Human-readable mood summary (`'Euphoric'`, `'Curious'`, `'Playful'`, `'Focused'`, `'In Awe'`, `'Alert'`). */
  mood: string;
}

export type BotMemoryKind =
  | 'met-player'
  | 'near-miss'
  | 'player-stunt'
  | 'bot-duel'
  | 'bot-squad'
  | 'bot-race'
  | 'cloud-surf'
  | 'sunset-awe'
  | 'storm-dodge';

/** One episodic memory entry retained in a bot's rolling short-term memory buffer. */
export interface BotMemoryEntry {
  kind: BotMemoryKind;
  subjectId: string;
  sentiment: number;
  timeSec: number;
}

/** Shared social activity posted on the World Blackboard so bots coordinate emergent events. */
export interface BotBlackboardEvent {
  readonly id: string;
  readonly kind: 'squad-formation' | 'playful-duel' | 'drag-race';
  readonly initiatorId: string;
  partnerId: string | null;
  readonly bodyName: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Optional shared finish point in world coordinates (for `drag-race`). */
  readonly targetWorld: THREE.Vector3;
  resolved: boolean;
}

/** Scheduled 2-turn conversational reply from one bot responding to another bot's radio call. */
export interface ScheduledRadioReply {
  readonly deliverAt: number;
  readonly event: BotChatterEvent;
}

/** Live world context perceived by all AI pilots every frame (weather, Sun, landmark, player). */
export interface WorldPerception {
  /** Sun elevation sine [-1..1] at player/region (0..0.32 = golden hour / sunset / sunrise). */
  sunElevation: number;
  /** Active cloud cover fraction [0..1]. */
  cloudCover: number;
  /** Storm/lightning severity [0..1]. */
  stormIntensity: number;
  /** Human-readable weather label (`'Clear'`, `'Scattered Clouds'`, `'Storm'`, etc.). */
  weatherLabel: string;
  /** Current recognizable place or landmark name (`'Grand Canyon'`, `'London'`, `'Saturn'`, etc.). */
  landmarkName: string;
}

/** Handcrafted identity and operating envelope for an autonomous AI pilot. */
export interface BotPilotProfile {
  readonly id: string;
  readonly callsign: string;
  readonly squadron: string;
  readonly personality: BotPersonality;
  readonly airframe: JetAirframeId;
  readonly skin: JetSkinId;
  readonly canopyTint: CanopyTintId;
  /** Celestial world this pilot natively patrols (`'Earth'`, `'Mars'`, `'Saturn'`, etc.). */
  readonly homeBody: string;
  /** Scenic patrol anchor latitude (degrees). */
  readonly homeLat: number;
  /** Scenic patrol anchor longitude (degrees). */
  readonly homeLon: number;
  /** Nominal cruise altitude above surface (km). */
  readonly cruiseAltKm: number;
  /** Nominal cruise speed (m/s). */
  readonly cruiseSpeedMps: number;
  /** Scenic orbit/patrol radius around anchor (km). */
  readonly orbitRadiusKm: number;
  /** Accent tint for HUD tactical diamond, radar blip, and radio banner. */
  readonly accentHex: string;
  /** Dynamic local encounter slot that repositions smoothly around the player's current world/region. */
  readonly dynamicLocal?: boolean;
  readonly greetingLine: string;
  readonly stuntLine: string;
  readonly formationLine: string;
}

/** Mutable per-frame 6-DOF kinematic, cognitive, social, and stunt state for one AI bot. */
export interface BotRuntimeState {
  readonly profile: BotPilotProfile;
  readonly traits: BotPersonaTraits;
  readonly mind: BotMentalState;
  readonly memory: BotMemoryEntry[];
  /** World-space position in Solaris render units. */
  readonly position: THREE.Vector3;
  /** World-space velocity vector in render units / second. */
  readonly velocity: THREE.Vector3;
  /** World-space orientation (-Z forward, +Y up, +X right — identical to player FlightModel). */
  readonly quaternion: THREE.Quaternion;
  /** Active host celestial body name (`'Earth'`, `'Moon'`, `'Mars'`, `'Saturn'`, etc.). */
  bodyName: string;
  anchorLat: number;
  anchorLon: number;
  anchorAltKm: number;
  orbitPhaseRad: number;
  orbitDirection: 1 | -1;
  speedMps: number;
  targetSpeedMps: number;
  throttle: number;
  boost: number;
  abStage: 0 | 1 | 2 | 3;
  headingRad: number;
  pitchRad: number;
  bankRad: number;
  aoaDeg: number;
  gLoad: number;
  reaction: BotReactionState;
  reactionTimer: number;
  reactionDuration: number;
  reactionCooldown: number;
  /** Next timestamp (sec) when the IAUS utility scorer will re-deliberate for this pilot. */
  nextDecisionAt: number;
  /** ID of another AI bot currently partnered with (squad leader, duel rival, or race opponent). */
  partnerBotId: string | null;
  /** Active shared blackboard event ID, if participating in a bot-to-bot activity. */
  activeEventId: string | null;
  /** Role within a multi-bot activity (`'leader'` or `'wingman'` / `'hunter'` or `'evader'`). */
  activityRole: 'none' | 'leader' | 'wingman';
  /** Active aerobatic stunt choreography. */
  stuntKind: BotStuntKind;
  stuntProgress: number;
  stuntDuration: number;
  stuntCooldown: number;
  stuntSign: 1 | -1;
  stuntBaseHeadingRad: number;
  stuntBasePitchRad: number;
  wingmanSide: 1 | -1;
  wingmanAbeamM: number;
  wingmanAftM: number;
  wingmanAltOffsetM: number;
  distanceToPlayerM: number;
  greetedThisEncounter: boolean;
  initialized: boolean;
  readonly surfaces: JetSurfaceState;
  readonly seed: number;
}

/** Screen-projected tactical HUD + cockpit MFD radar contact for a nearby AI bot. */
export interface BotTelemetryContact {
  id: string;
  callsign: string;
  squadron: string;
  airframe: JetAirframeId;
  skinId: JetSkinId;
  skinLabel: string;
  personality: BotPersonality;
  reaction: BotReactionState;
  stuntKind: BotStuntKind;
  /** Live cognitive mood (`'Playful'`, `'In Awe'`, `'Focused'`, etc.). */
  mood: string;
  /** Optional callsign of peer bot this pilot is currently interacting with (duel / squad / race). */
  partnerCallsign: string | null;
  distKm: number;
  altKm: number;
  speedMps: number;
  x: number;
  y: number;
  on: boolean;
  angle: number;
  radarRightKm: number;
  radarFwdKm: number;
  radarRelHeadingRad: number;
  accentHex: string;
  isSpace: boolean;
}

/** Live radio/chatter event emitted during bot-to-player or bot-to-bot interactions. */
export interface BotChatterEvent {
  callsign: string;
  squadron: string;
  airframe: JetAirframeId;
  /** Optional recipient callsign for bot-to-bot conversations (e.g. `'SHIVA-1'`). */
  toCallsign?: string;
  text: string;
  accentHex: string;
  reaction: BotReactionState;
  timeSec: number;
}

/** Snapshot of player aircraft state passed each frame into the AI bot brain. */
export interface PlayerObservation {
  readonly position: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  readonly quaternion: THREE.Quaternion;
  readonly speedMps: number;
  readonly altKm: number;
  readonly altMslKm?: number;
  readonly rollRateRadS: number;
  readonly gLoad: number;
  readonly boosting: boolean;
  readonly maneuver: string;
  readonly bodyName: string;
  readonly lat: number;
  readonly lon: number;
  readonly airDensity: number;
}

/** Minimal host celestial body view needed by BotFlightAI & BotTrafficManager. */
export interface BotWorldBody {
  readonly name: string;
  readonly center: THREE.Vector3;
  readonly radius: number;
  readonly radiusKm: number;
  readonly quaternion: THREE.Quaternion;
  readonly hasAtmosphere: boolean;
  sampleSurfaceRadius?: (worldPoint: THREE.Vector3) => number;
}

export const BOT_REACTION_LABELS: Record<BotReactionState, string> = {
  patrol: 'CRUISE',
  admiring: 'SCENIC',
  stunt: 'AEROBATIC',
  'greet-wing-rock': 'WING SALUTE',
  'form-up-wingman': 'WINGMAN',
  'stunt-showoff': 'SHOWOFF',
  'inspect-player': 'ADMIRING YOU',
  'evade-break': 'BREAK TURN',
  'bot-squad-fly': 'SQUAD FLIGHT',
  'bot-duel-playful': 'DOGFIGHT TAG',
  'bot-race-sprint': 'BURNER RACE',
  'cloud-surfing': 'CLOUD SURF',
  'sunset-chaser': 'SUN CHASER',
  'storm-dodge': 'STORM AVOID',
};

export const BOT_STUNT_LABELS: Record<BotStuntKind, string> = {
  none: '',
  'aileron-roll': 'AILERON ROLL',
  'barrel-roll': 'BARREL ROLL',
  loop: 'VERTICAL LOOP',
  immelmann: 'IMMELMANN',
  'split-s': 'SPLIT-S',
  cobra: 'COBRA PULL',
};
