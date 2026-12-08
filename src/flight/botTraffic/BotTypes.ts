import * as THREE from 'three';
import type { JetAirframeId, JetSurfaceState } from '../JetTelemetry';
import type { CanopyTintId, JetSkinId } from '../JetSkins';

/** Behavioral archetype defining speed, altitude band, flight style, and player reactions. */
export type BotPersonality =
  | 'sightseer'
  | 'stunt-ace'
  | 'high-alt-cruiser'
  | 'canyon-runner'
  | 'space-explorer';

/** Live autonomous and player-reactive AI state. */
export type BotReactionState =
  | 'patrol'
  | 'admiring'
  | 'stunt'
  | 'greet-wing-rock'
  | 'form-up-wingman'
  | 'stunt-showoff'
  | 'inspect-player'
  | 'evade-break';

/** Choreographed 6-DOF aerobatic maneuvers bots perform spontaneously or when showing off. */
export type BotStuntKind =
  | 'none'
  | 'aileron-roll'
  | 'barrel-roll'
  | 'loop'
  | 'immelmann'
  | 'split-s'
  | 'cobra';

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

/** Mutable per-frame 6-DOF kinematic, stunt, and player-reaction state for one AI bot. */
export interface BotRuntimeState {
  readonly profile: BotPilotProfile;
  /** World-space position in Solaris render units. */
  readonly position: THREE.Vector3;
  /** World-space velocity vector in render units / second. */
  readonly velocity: THREE.Vector3;
  /** World-space orientation (-Z forward, +Y up, +X right — identical to player FlightModel). */
  readonly quaternion: THREE.Quaternion;
  /** Active host celestial body name (`'Earth'`, `'Moon'`, `'Mars'`, `'Saturn'`, etc.). */
  bodyName: string;
  /** Dynamic patrol anchor latitude/longitude (updated when dynamicLocal bots reseed around player). */
  anchorLat: number;
  anchorLon: number;
  anchorAltKm: number;
  orbitPhaseRad: number;
  orbitDirection: 1 | -1;
  /** True airspeed / space speed (m/s). */
  speedMps: number;
  targetSpeedMps: number;
  throttle: number;
  boost: number;
  abStage: 0 | 1 | 2 | 3;
  /** Current smoothed local heading (rad, 0 = north, CW), pitch (rad), and bank (rad). */
  headingRad: number;
  pitchRad: number;
  bankRad: number;
  aoaDeg: number;
  gLoad: number;
  /** Current AI behavior / player-reaction state. */
  reaction: BotReactionState;
  reactionTimer: number;
  reactionDuration: number;
  reactionCooldown: number;
  /** Active aerobatic stunt choreography. */
  stuntKind: BotStuntKind;
  stuntProgress: number;
  stuntDuration: number;
  stuntCooldown: number;
  stuntSign: 1 | -1;
  stuntBaseHeadingRad: number;
  stuntBasePitchRad: number;
  /** Wingman formation slot parameters. */
  wingmanSide: 1 | -1;
  wingmanAbeamM: number;
  wingmanAftM: number;
  wingmanAltOffsetM: number;
  /** Live separation to player aircraft (metres). */
  distanceToPlayerM: number;
  /** Whether this bot has greeted the player during the current encounter window. */
  greetedThisEncounter: boolean;
  /** Whether this bot has initialized its world position on its host body. */
  initialized: boolean;
  /** Live articulated control surfaces fed into pooled 3D JetModel visuals. */
  readonly surfaces: JetSurfaceState;
  /** Monotonic per-bot phase seed for organic flight variation. */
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
  distKm: number;
  altKm: number;
  speedMps: number;
  /** Screen X (CSS px) after wide-angle lens projection. */
  x: number;
  /** Screen Y (CSS px) after wide-angle lens projection. */
  y: number;
  /** True when inside the forward view frustum. */
  on: boolean;
  /** Edge pointer angle (rad) when off-screen. */
  angle: number;
  /** Relative horizontal offset on cockpit MFD NAV radar (+X right, +Z forward, km). */
  radarRightKm: number;
  radarFwdKm: number;
  /** Relative bot heading vs player heading (rad) for MFD vector tick. */
  radarRelHeadingRad: number;
  accentHex: string;
  isSpace: boolean;
}

/** Live radio/chatter event emitted when an AI pilot greets, forms up, or shows off for the player. */
export interface BotChatterEvent {
  callsign: string;
  squadron: string;
  airframe: JetAirframeId;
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
  /** Height above terrain/surface (AGL), km. */
  readonly altKm: number;
  /** Height above Mean Sea Level / reference sphere (MSL), km. */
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

/** Minimal host celestial body view needed by BotFlightAI & BotTrafficManager (decoupled from full SolarSystemScene). */
export interface BotWorldBody {
  readonly name: string;
  readonly center: THREE.Vector3;
  readonly radius: number;
  readonly radiusKm: number;
  readonly quaternion: THREE.Quaternion;
  readonly hasAtmosphere: boolean;
  /** Optional displaced terrain/landmark surface radius at a world point (render units). */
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
