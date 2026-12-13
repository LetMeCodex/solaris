import { triggerPull, type TriggerRest } from './PadTrigger';
import * as THREE from 'three';
import { assetUrl } from '../utils/assetUrl';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { perf } from '../rendering/Performance';
import { PhotorealEarth } from '../rendering/PhotorealEarth';
import type { PlanetMeshBundle } from '../rendering/PlanetFactory';
import { FlightModel, FlightInput, airDensity, gapKm, localKmPerUnit, resolveSurfaceContact, unitsPerMps, UNIVERSE_RADIUS_UNITS } from './FlightModel';
import { AIRFRAMES, AIRFRAME_KEY, chosenAirframe, JetModel, JET_LENGTH_M, type AirframeAnchors, type AirframeId } from './JetModel';
import { SpeedField, ShockEffects, ExhaustSmoke, VortexRig, type VfxLightingState } from './SpeedEffects';
import {
  AIRSHOW_SMOKE_BY_ID,
  chosenAirshowSmoke,
  chosenCanopyTint,
  chosenHoloAura,
  chosenJetSkin,
  nextAirshowSmoke,
  setChosenAirshowSmoke,
  setChosenCanopyTint,
  setChosenHoloAura,
  setChosenJetSkin,
  type AirshowSmokeId,
  type CanopyTintId,
  type JetSkinId,
} from './JetSkins';
import {
  type JetView,
  type JetMarker,
  type JetTelemetry,
  createDefaultJetTelemetry,
} from './JetTelemetry';
import {
  FlightCameraController,
  computeSphericalHorizonMetrics,
  type ChaseFramingMetrics,
  type EffectiveCameraState,
  type FlightLensStyle,
  type GoProLensMode,
  type GoProRollMode,
  type HudSafeRect,
} from './FlightCamera';
import { tacticalExclusionZones } from './TacticalHud';
import { JetAudio } from './JetAudio';
import { AIR } from './worlds';
import { Cockpit, NavPoint } from './Cockpit';
import { SkyEvents } from './SkyEvents';
import { earthElevation } from '../explorer/Elevation';
import { DEEP_TIME_SCENES } from '../explorer/DeepTime';
import { SunFlare, CanopyGlints } from './Optics';
import { AsteroidField } from './Asteroids';
import { Weather, WeatherMode } from './Weather';
import { bodyLocalToLatLon, bodyLatLonToLocal as earthLocal } from '../explorer/TileMath';
import { SPEED_TIERS, planTransit, transitAt, slerpUnit, greatCircleKm, type TransitPlan } from './EarthTransit';
import { KM_PER_UNIT, UNITS_PER_AU } from '../rendering/Scale';
import { HudGlass } from './HudGlass';
import { CockpitControls, DestinationRow } from './CockpitControls';
import { CockpitCanopyArch } from './CockpitCanopyArch';
import { ShadowRig } from '../rendering/ShadowRig';
import { enhanceJetMaterials, type JetMaterialEnhancer } from '../rendering/JetMaterials';
import { Landmark, landmarksFor } from '../explorer/Landmarks';
import { EverestProceduralRegion, EVEREST_PROCEDURAL_ID, EVEREST_ACTIVE_RADIUS_KM } from '../explorer/EverestProceduralRegion';
import { getLandmarkSolidElevationKm } from './LandmarkColliders';
import { bodyLatLonToLocal } from '../explorer/TileMath';
import { MirrorView } from './MirrorView';
import { MfdDisplays } from './MfdDisplays';
import { BotTrafficManager, type BotWorldBody } from './botTraffic';
import { GroundCover } from './GroundCover';
import { AliveWorld } from './AliveWorld';
import { elevationFor, groundHeightKm } from '../explorer/PlanetElevation';
import { RadioDirector } from './audio/RadioDirector';
import { placeAtSea, placeNameAt } from '../explorer/ReverseGeocode';
import {
  clearSkyStarVisibility,
  computeAtmosphericStarVisibility,
  setSkyStarVisibility,
} from '../rendering/AerialPerspective';

const NAV_WORLDS = ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune', 'Pluto'];

/**
 * Jet mode: the pilot flies the SX-1 through the real Solar System.
 *
 * Frames: the jet's state lives in world render units (doubles). Each frame it rides the motion
 * of the dominant nearby world (its orbit, and close in, its spin, the way an aircraft is carried
 * round with the Earth), so real orbital speeds of tens of km/s never leave the pilot behind.
 *
 * Drawing: the world is drawn by Solaris as usual, the camera placed by this controller. The jet,
 * and the near-field effects are drawn after it in their own scene in
 * metres around the camera (LensPipeline's overlay pass), so a 17 m airframe stays crisp beside a
 * world thousands of km across. A cube capture of the real scene every few frames lights and
 * reflects the jet: the planet below, the Sun, the Milky Way.
 */

export type { JetView, JetMarker, JetTelemetry };

/** Projects scene NDC to screen pixels (through the lens model), or null when masked. */
export type NdcToScreen = (x: number, y: number) => { x: number; y: number } | null;

interface BodyInfo {
  name: string;
  bundle: PlanetMeshBundle;
  center: THREE.Vector3;
  radius: number;
  radiusKm: number;
  /** Hidden from the target list (minor moons, asteroids, comets). */
  minor: boolean;
  /** No surface to fly near (the black hole): a target, not an obstacle or a frame. */
  noSurface: boolean;
  /** A nebula: gas you fly into and through (no surface, almost no clearance). */
  cloud?: boolean;
  /** NASA Eyes spacecraft target (targetable and solid OBB collider, does not override planet gravity frame). */
  spacecraft?: boolean;
  /** Optional local half-extents from normalized GLTF bounds for tight hull collision. */
  halfExtents?: THREE.Vector3;
}

const FLY_KEYS = new Set([
  'w', 's', 'a', 'd', 'q', 'e', 'r', 'f', 'x', 'c', 'v', 't', 'z', 'g', 'h', 'n', 'i', ' ',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'escape', 'shift', 'tab', 'u', 'l', 'b', 'k',
  '[', ']', 'y', '`', ';', ',', '.', "'", 'backspace', 'home', 'o', 'j', 'p', 'm',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

/** Maps physical KeyboardEvent.code to canonical FLY_KEYS tokens so Shift chords never leave stuck keys. */
export function canonicalFlyKey(e: Pick<KeyboardEvent, 'code' | 'key'>): string {
  const code = e.code;
  if (code) {
    if (code.startsWith('Key') && code.length === 4) return code[3].toLowerCase();
    if (code.startsWith('Digit') && code.length === 6) return code[5];
    switch (code) {
      case 'Space': return ' ';
      case 'ShiftLeft':
      case 'ShiftRight': return 'shift';
      case 'ArrowUp': return 'arrowup';
      case 'ArrowDown': return 'arrowdown';
      case 'ArrowLeft': return 'arrowleft';
      case 'ArrowRight': return 'arrowright';
      case 'Tab': return 'tab';
      case 'Escape': return 'escape';
      case 'Backspace': return 'backspace';
      case 'Home': return 'home';
      case 'BracketLeft': return '[';
      case 'BracketRight': return ']';
      case 'Backquote': return '`';
      case 'Semicolon': return ';';
      case 'Comma': return ',';
      case 'Period': return '.';
      case 'Quote': return "'";
    }
  }
  return e.key.toLowerCase();
}

/** Relative virtual-stick drag-steer calculation anchored at mouse-down origin (zero screen-center jump). */
export function computeRelativeDragSteer(
  cx: number,
  cy: number,
  startX: number,
  startY: number,
  viewW: number,
  viewH: number,
): { x: number; y: number } {
  const s = Math.max(96, Math.min(viewW, viewH) * 0.24);
  const x = (cx - startX) / s;
  const y = (cy - startY) / s;
  const shape = (v: number): number => {
    const a = Math.abs(v);
    if (a < 0.04) return 0;
    const t = Math.min(1, (a - 0.04) / 0.96);
    // Progressive precision curve: fine surgical control near center, crisp full authority at rim
    return Math.sign(v) * (0.45 * t + 0.55 * t * t);
  };
  return { x: shape(x), y: shape(y) };
}
const TARGET_ORDER = ['Mercury', 'Venus', 'Earth', 'Moon', 'Mars', 'Phobos', 'Ceres', 'Jupiter', 'Io', 'Europa', 'Ganymede', 'Callisto',
  'Saturn', 'Enceladus', 'Titan', 'Iapetus', 'Uranus', 'Miranda', 'Titania', 'Neptune', 'Triton', 'Pluto', 'Charon', 'Sun', 'Sagittarius A*',
  'International Space Station', 'Hubble Space Telescope', 'James Webb Space Telescope', 'Artemis II',
  'Parker Solar Probe', 'Voyager 1', 'Voyager 2', 'New Horizons', 'Cassini', 'Juno', 'Europa Clipper',
  'Mars 2020 (Perseverance)', 'OSIRIS-APEX', 'DART', 'Psyche', 'Lucy', 'Rosetta',
  '67P/Churyumov-Gerasimenko', 'Bennu', 'Ryugu', 'Vesta', 'Eros', 'Itokawa', 'Didymos', 'Apophis', 'Arrokoth'];

export class JetController {
  /** The airframe flown (a setting: Gripen or Su-30MKK). */
  public airframeId: AirframeId = chosenAirframe();
  public airframe = AIRFRAMES[this.airframeId];
  private skinId: JetSkinId = chosenJetSkin();
  private canopyTint: CanopyTintId = chosenCanopyTint();
  private airshowSmoke: AirshowSmokeId = chosenAirshowSmoke();
  private holoAuraEnabled: boolean = chosenHoloAura();
  private lastNonOffSmoke: AirshowSmokeId = this.airshowSmoke === 'off' ? 'ember' : this.airshowSmoke;
  private prevJetRates = new THREE.Vector3();
  private maneuverJerk = 0;
  private prevGLoad = 1;
  private airframeLoadSeq = 0;
  private lastAirshowWorld = new THREE.Vector3();
  private lastAirshowValid = false;
  // Myth × Machine · Legend reactive flight FX / Valorant trigger state
  private mythEventSeq = 0;
  private mythRitualAge = 99;
  private mythPrevMach = 0;
  private mythPrevGLoad = 1;
  private mythPrevManeuver = 'none';
  private mythPrevTier = 0;
  private mythMachBreakAt = -100;
  private mythHighGAt = -100;
  private mythCobraAt = -100;
  private mythOverloadAt = -100;
  private mythBotFlybyAt = new Map<string, number>();
  private mythFlybyStreak = 0;
  private mythFlybyLastAt = -100;
  public active = false;
  public readonly flightCamera = new FlightCameraController();
  public get view(): JetView {
    return this.flightCamera.view;
  }
  public set view(v: JetView) {
    if (!this.active || this.hold) {
      this.flightCamera.view = v;
      const upNow = this.vVertical.lengthSq() > 0.25 ? this.vVertical : this.v1.set(0, 1, 0);
      this.flightCamera.resetToPose(this.flight.position, this.flight.quaternion, upNow);
      return;
    }
    const upm = 1 / (Math.max(1e-9, this.lastKmPerUnit) * 1000);
    this.flightCamera.setView(v, this.flight.position, this.flight.quaternion, upm);
  }
  public assist = true;
  public throttle = 0.68;
  /** The era of the sky you fly under (a deep-time scene id, src/explorer/DeepTime), or null: today. */
  public era: string | null = null;
  /** A cobra asked for (V): taken by the next flight step. */
  private cobraQueued = false;
  public invertPitch = false;
  public helpOpen = true;
  public target = 'Mars';
  public readonly overlayScene = new THREE.Scene();
  public readonly overlayCamera = new THREE.PerspectiveCamera(60, 1, 0.05, 60000);
  public readonly audio = new JetAudio();
  /** Who talks on the radio, and when (lines in public/voice/radio/). */
  private readonly director = new RadioDirector({
    speak: (buffer, speaker, distance) => this.audio.speak(buffer, speaker, distance),
    decode: (data) => this.audio.decode(data),
    subtitle: (text, seconds) => this.radio(text, seconds),
    muted: () => this.audio.muted,
  });
  /** Under the jet (nearest world), for the radio: latitude, longitude, the Sun's height (sine). */
  private subLat = 0;
  private subLon = 0;
  private subSunUp = 0;

  private flight = new FlightModel(this.airframeId);
  private model: JetModel | null = null;
  private fallbackAircraftReady = false;
  private cockpit: Cockpit | null = null;
  private navPoints: NavPoint[] = [];
  private jetGroup = new THREE.Group();
  private field = new SpeedField();
  private vortex = new VortexRig();
  private shock = new ShockEffects();
  private flare = new SunFlare();
  /** Eclipses, solar flares, comets, meteors (src/flight/SkyEvents). */
  private sky = new SkyEvents();
  /** How much of the Sun reaches the jet (eclipses, shadows), last frame. */
  private lastLit = 1;
  private lastTelemetrySec = 0;
  private skyOcc = { dir: new THREE.Vector3(), angle: 0, name: '' };
  private asteroids = new AsteroidField();
  public readonly weather = new Weather();
  private shiftHours: ((h: number) => void) | null = null;
  /** Jump to the next named time of day where the jet is (O): returns its label, e.g. "Golden hour · 16:51". */
  private timePreset: (() => string | null) | null = null;
  private rendezvousHandler: ((nameOrId: string) => void) | null = null;
  private scAnchorName: string | null = null;
  private scAnchorPrev = new THREE.Vector3();
  private scAnchorValid = false;
  private radioText = '';
  private radioT = 0;
  private wasInCloud = false;
  private lastSunUp = 0;
  private lastSunDir = new THREE.Vector3(0, 1, 0);
  /** World-space jet velocity vector (render units/sec), exposed for tile prefetch lookahead. */
  public readonly velocityWorld = new THREE.Vector3();
  /** Predicted world-space position `secondsAhead` along the current velocity vector. */
  public getLookaheadPoint(secondsAhead: number, out = new THREE.Vector3()): THREE.Vector3 {
    return out.copy(this.flight.position).addScaledVector(this.flight.velocity, Math.max(0, secondsAhead));
  }
  /** The Sun's height where the jet is (sine of its elevation; below 0 under the horizon). */
  public get sunElevation(): number {
    return this.lastSunUp;
  }
  private static readonly PITCH_KEY = 'solaris.invertPitch';
  private glints: CanopyGlints | null = null;
  private hudGlass: HudGlass | null = null;
  private controls: CockpitControls | null = null;
  private canopyArch: CockpitCanopyArch | null = null;
  private shadowRig: ShadowRig | null = null;
  private materialEnhancer: JetMaterialEnhancer | null = null;
  /** Landing gear down (drag in air; the landing autopilot lowers it on final). */
  public gearDown = false;
  /** Afterburner armed (the guarded switch): boost only works armed. */
  public abArmed = true;
  private destScroll = 0;
  private lastInput: FlightInput = { pitch: 0, roll: 0, yaw: 0, throttle: 0, boost: false, assist: true };
  private toSceneNdc: (x: number, y: number) => [number, number] = (x, y) => [x, y];
  /** Optional same-frame callback invoked immediately once camera pose/FOV is computed, before HUD/target projection. */
  public onCameraPlaced: ((eff: EffectiveCameraState, aspect: number) => void) | null = null;
  /** The full screen-space symbology (ladder, tapes) instead of the minimal overlay. */
  public fullHud = false;
  /** When true, HUD corner exclusions are disabled (for HUD-on vs HUD-off framing QA & clean view). */
  public hudHidden = false;
  /** The pilot's head offset (computed authoritatively by FlightCameraController). */
  private smoke = new ExhaustSmoke();
  private wasBoosting = false;
  private prevAbStage = 0;
  private wasOnGround = false;
  private gpPrevButtons = new Map<number, boolean[]>();
  private gpDownHoldSec = 0;
  private gpDownFpvHandled = false;
  private wTipL = new THREE.Vector3();
  private wTipR = new THREE.Vector3();
  private wStrkL = new THREE.Vector3();
  private wStrkR = new THREE.Vector3();
  private wNozL = new THREE.Vector3();
  private wNozR = new THREE.Vector3();
  private vWheel = new THREE.Vector3();
  private lastNozzleWorld = [{ p: new THREE.Vector3(), valid: false }, { p: new THREE.Vector3(), valid: false }];
  private sun = new THREE.DirectionalLight(0xfff4e6, 3.2);
  private orbitRim = new THREE.DirectionalLight(0xa8cbff, 1.45);
  private planetShine = new THREE.HemisphereLight(0x0b0d14, 0x000000, 0.0);
  private ambient = new THREE.AmbientLight(0x1a1f2b, 0.06);
  private cockpitLight = new THREE.PointLight(0xdfe8ff, 0.0, 4, 1.6);

  /** Live rear-view mirrors in the cockpit (see MirrorView). */
  /** The cockpit's three displays, live (see MfdDisplays). */
  private mfd = new MfdDisplays();
  private mfdCount = 0;
  /** Trees where the photographs show trees, low over Earth (see GroundCover). */
  private groundCover: GroundCover | null = null;
  /** Birds and air traffic round the jet over Earth (see AliveWorld). */
  private alive: AliveWorld | null = null;
  private botTraffic: BotTrafficManager | null = null;
  private botBodyPool = new Map<string, { body: BotWorldBody; quat: THREE.Quaternion }>();
  private botWorldMap = new Map<string, BotWorldBody>();
  private botPrevRollRad = 0;
  private botRollRateRadS = 0;
  private botWasHolding = false;
  /** The lit cockpit seen from the pilot's eye, for the canopy's own reflection. */
  // Sharp enough for the glass, which samples it directly
  private cockpitCube = new THREE.CubeCamera(0.02, 14, new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType }));
  private cockpitCubeFrame = 0;
  /** The world outside, round the cockpit while its reflection is captured (see captureEnvironment). */
  private cockpitSky: THREE.Mesh | null = null;

  private makeCockpitSky(): THREE.Mesh {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(10, 32, 16),
      new THREE.ShaderMaterial({
        uniforms: { tEnv: { value: this.envTarget.texture } },
        vertexShader: 'varying vec3 vDir; void main() { vDir = (modelMatrix * vec4(position, 0.0)).xyz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: 'uniform samplerCube tEnv; varying vec3 vDir; void main() { gl_FragColor = vec4(textureCube(tEnv, normalize(vDir)).rgb, 1.0); }',
        side: THREE.BackSide,
        depthWrite: false,
        depthTest: false,
      }),
    );
    mesh.name = 'cockpit_reflection_sky';
    mesh.renderOrder = -1000;
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.userData.noAO = true;
    this.overlayScene.add(mesh);
    return mesh;
  }
  private lastKmPerUnit = 1;
  private vVertical = new THREE.Vector3(0, 1, 0);
  private vMirF = new THREE.Vector3();
  private mirrorCount = 0;
  private vMirU = new THREE.Vector3();
  private mirror = new MirrorView(perf.tier === 'low' ? 320 : 640, perf.tier === 'low' ? 160 : 320);
  private envTarget = new THREE.WebGLCubeRenderTarget(256, { type: THREE.HalfFloatType, generateMipmaps: false });
  private envCamera = new THREE.CubeCamera(0.01, 1e9, this.envTarget);
  private envFrame = 0;
  private envFace = 0;
  private envFaceTarget = new THREE.WebGLRenderTarget(256, 256, { type: THREE.HalfFloatType });
  private envClean = new FullScreenQuad(
    new THREE.ShaderMaterial({
      uniforms: { tSrc: { value: this.envFaceTarget.texture } },
      vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      // NaN or infinity becomes nothing; light far brighter than any surface is capped
      fragmentShader:
        'uniform sampler2D tSrc; varying vec2 vUv; void main() { vec4 c = texture2D(tSrc, vUv); vec3 r = vec3(c.r >= 0.0 ? (c.r <= 2.0e4 ? c.r : 2.0e4) : 0.0, c.g >= 0.0 ? (c.g <= 2.0e4 ? c.g : 2.0e4) : 0.0, c.b >= 0.0 ? (c.b <= 2.0e4 ? c.b : 2.0e4) : 0.0); gl_FragColor = vec4(r, 1.0); }',
      depthTest: false,
      depthWrite: false,
    }),
  );

  private bodies: BodyInfo[] = [];
  private bodyIndex = new Map<string, BodyInfo>();
  private anchor: BodyInfo | null = null;
  private anchorPrev = new THREE.Vector3();
  private spinPrev = new THREE.Quaternion();
  private spinValid = false;

  private keys = new Set<string>();
  /** Smoothed analog-feel shaping for digital keyboard flight axes (W/S/A/D/Q/E). */
  private kbdSmooth = { pitch: 0, roll: 0, yaw: 0 };
  private dragSteer = false;
  private dragSteerArmed = false;
  private dragStart = new THREE.Vector2();
  private steer = new THREE.Vector2();
  /**
   * Touch controls (JetHUD's on-screen stick and buttons): the stick, -1..1 each way (screen axes:
   * up is negative y, pulled back for nose up as with the mouse), boost and turn-to-target held.
   */
  public touchSteer = new THREE.Vector2();
  public touchBoost = false;
  public touchAlign = false;
  private lookDrag = false;
  private look = new THREE.Vector2();
  private readonly activeTouches = new Map<number, { x: number; y: number }>();
  private touchPinchDist = 0;
  private touchStartPos = { x: 0, y: 0, t: 0, moved: false };
  private lastTapTime = 0;
  private lastTapPos = { x: 0, y: 0 };
  private envViewport = new THREE.Vector4();
  private envScissor = new THREE.Vector4();
  private envOuterViewport = new THREE.Vector4();
  private envTargetChecked = false;
  /** Inside views with the pointer captured, the mouse is the head (Shift: the mouse is the stick). */
  private mouseHead = false;
  private lastHeadMove = 0;
  private pointerUnlockedAt = 0;
  /** Field of view chosen inside (Shift + wheel), degrees. */
  private insideFov = 76;
  private lastMouse = new THREE.Vector2();
  private aligning = false;
  /** Latches Shift+Z FPV-hold presses so releasing Shift a frame before Z never triggers align. */
  private zFpvHoldLatched = false;
  private dom: HTMLElement | null = null;
  /** The landmark the landing autopilot is flying to, or null. */
  public landing: Landmark | null = null;
  /** The landing list is open (L or the Land button). */
  public landMenu = false;
  private landRequest: ((lm: Landmark) => void) | null = null;
  private exitRequest: (() => void) | null = null;
  /** True heliocentric position of a world, km (the ephemeris, not the drawn scene). */
  private physicalKm: (name: string) => [number, number, number] = () => [0, 0, 0];
  /** Height over the nearest surface last frame, render units (depth range, env capture). */
  private lastAltUnits = 1;

  private chaseZoomScale = 1.0;
  private readonly hudSafeRects: [HudSafeRect, HudSafeRect] = [
    { x0: 0, y0: 0, x1: 0, y1: 0 },
    { x0: 0, y0: 0, x1: 0, y1: 0 },
  ];
  private cachedHudW = 0;
  private cachedHudH = 0;
  private cachedHudBottomInset = -1;
  private cachedHudTopInset = -1;
  private hudInsetMeasuredAt = -1000;
  private measuredBottomInset = 28;
  private measuredTopInset = 0;
  private shake = 0;
  private wasSupersonic = false;
  private heat = 0;
  private warning = 0;

  private listeners = new Set<(t: JetTelemetry) => void>();
  public readonly telemetry: JetTelemetry = createDefaultJetTelemetry({
    active: false, sunDistKm: 0, earthDistKm: 0, speedMps: 0, closingMps: 0, altKm: 0, nearest: '', anchor: '',
    airWorld: '', airDensity: 0, mach: 0, gLoad: 1, throttle: 0, boost: 0, boostEnergy: 1, assist: true,
    aligning: false, view: 'chase', hasHorizon: false, pitchDeg: 0, rollDeg: 0, headingDeg: 0, pxPerDeg: 10,
    nose: null, fpv: null, target: 'Mars', targetDistKm: 0, targetEtaS: 0, targetScreen: null, markers: [],
    warning: 0, heat: 0, helpOpen: true, muted: false, fullHud: false, blur: 0, blurNdc: { x: 0, y: 0 },
    lens: null, skyEvent: '', canopySun: { x: 0, y: 0, k: 0 }, sunNdc: { x: 0, y: 0, k: 0 }, greyOut: 0,
    sunInView: 0, vibration: 0, radio: '', askPitch: false, speedTier: 'Jet', transitName: '', transitKm: 0,
    destinationName: '', waypoint: null, hasHome: false, landingName: '', landingDistKm: 0, landMenu: false,
    gearDown: false, abArmed: true, weather: 'Clear', weatherMode: 'auto', localTime: 12, invertPitch: false,
    width: 1, height: 1, timeSec: 0, airframeId: this.airframeId, airframeName: this.airframe.anchors.name,
  });

  // scratch
  private v1 = new THREE.Vector3();
  private v2 = new THREE.Vector3();
  private v3 = new THREE.Vector3();
  private q1 = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private m1 = new THREE.Matrix4();
  private sunColorTmp = new THREE.Color(0xfff0cc);
  private sunDayCol = new THREE.Color(0xfff0cc);
  private sunGoldCol = new THREE.Color(0xffb854);
  private sunSunsetCol = new THREE.Color(0xff7830);
  private bellyColorTmp = new THREE.Color(0xc89a6c);
  private rimColorTmp = new THREE.Color(0x9ec8ff);
  private smokeSunDirTmp = new THREE.Vector3();
  private smokeNozTmp = new THREE.Vector3();
  private smokeLightTmp: VfxLightingState = {
    sunDir: this.smokeSunDirTmp,
    afterburnerIntensity: 0,
    nozzlePos: this.smokeNozTmp,
  };

  constructor() {
    this.overlayScene.add(this.jetGroup, this.field.mesh);
    this.jetGroup.add(this.shock.group);
    if (perf.settings.shadowMap > 0) {
      this.shadowRig = new ShadowRig({
        mode: 'flight',
        color: 0xfff2d6,
        intensity: 5.2,
        shadowIntensity: 0.94,
        resolutionScale: perf.tier === 'high' ? 1 : perf.tier === 'medium' ? 0.5 : 0.25,
      });
      this.shadowRig.attach(this.overlayScene);
      this.sun.castShadow = false;
      this.sun.intensity = 0;
      this.overlayScene.add(this.orbitRim, this.orbitRim.target, this.planetShine, this.ambient);
    } else {
      this.overlayScene.add(this.sun, this.sun.target, this.orbitRim, this.orbitRim.target, this.planetShine, this.ambient);
      this.sun.castShadow = false;
    }
    this.overlayScene.environment = this.envTarget.texture;
    this.vortex.addTo(this.overlayScene);
    this.overlayScene.add(this.smoke.mesh, this.flare.group, this.asteroids.group, this.weather.group, this.sky.group);
    this.smoke.setAirshowSmoke(this.airshowSmoke);
    this.vortex.setAirshowSmoke(this.airshowSmoke);
    this.syncMythVfxMode();
    if (typeof document !== 'undefined') {
      this.botTraffic = new BotTrafficManager();
      this.overlayScene.add(this.botTraffic.pool.root);
    }
    // (development: the jet from the console, e.g. __jet.director.event('awe'))
    if (import.meta.env.DEV) (window as unknown as { __jet?: JetController }).__jet = this;
    this.weather.onLightning = (km) => {
      this.audio.thunder(km);
      if (km < 10) this.director.event('storm');
    };
  }

  // ------------------------------------------------------------------ lifecycle

  /** Build the airframe lazily (canvas textures need a document). */
  /** Start loading the airframe now (called once the site has warmed up), so it is ready at take-off. */
  public preload(): void {
    this.ensureModel();
  }

  /** Access the living Earth & Solar-System AI bot traffic manager (for HUD toggle, dev tools, & QA). */
  public get bots(): BotTrafficManager | null {
    return this.botTraffic;
  }

  /** Toggle living AI bot air & space traffic on/off. */
  public toggleBotTraffic(): boolean {
    if (!this.botTraffic) return false;
    this.botTraffic.setEnabled(!this.botTraffic.enabled);
    this.telemetry.botTrafficEnabled = this.botTraffic.enabled;
    this.emit();
    return this.botTraffic.enabled;
  }

  private syncMythVfxMode(): void {
    const isMyth = this.skinId === 'myth_sovereign';
    const charge = this.model?.getMythCharge() ?? 0.25;
    this.telemetry.skinId = this.skinId;
    this.smoke.setMythMode(isMyth, charge);
    this.vortex.setMythMode(isMyth, charge);
    this.shock.setMythMode(isMyth);
  }

  private emitMythEvent(
    kind: 'hitmarker' | 'ritual' | 'shockwave' | 'banner',
    label: string,
    sub: string,
    tier: number,
    screenX?: number,
    screenY?: number,
    banner?: boolean,
  ): void {
    this.mythEventSeq += 1;
    const t = this.telemetry;
    t.mythEventSeq = this.mythEventSeq;
    t.mythEventKind = kind;
    t.mythEventLabel = label;
    t.mythEventSub = sub;
    t.mythEventTier = tier;
    t.mythEventScreenX = screenX;
    t.mythEventScreenY = screenY;
    t.mythEventBanner = banner;
  }

  /** Trigger the Myth × Machine Awaken Ritual (3D skin wave + audio synth + HUD ritual overlay). */
  public triggerMythAwaken(): void {
    if (this.skinId !== 'myth_sovereign') return;
    this.mythRitualAge = 0;
    this.model?.triggerMythRitual();
    this.audio.playMythAwaken();
    this.emitMythEvent('ritual', 'AWAKENED', 'MYTH × MACHINE · ULTRA PARALLAX', 5, undefined, undefined, true);
    this.telemetry.mythRitualPhase = 0.001;
    if (this.active) this.emit();
  }

  public setSkin(id: JetSkinId): void {
    this.skinId = id;
    setChosenJetSkin(id);
    this.model?.setSkin(id);
    this.materialEnhancer?.syncSkin(id);
    this.syncMythVfxMode();
    if (id === 'myth_sovereign' && this.active) {
      this.triggerMythAwaken();
    } else if (id !== 'myth_sovereign') {
      this.mythRitualAge = 99;
      this.telemetry.mythRitualPhase = 0;
    }
  }

  public getShadowRig(): ShadowRig | null {
    return this.shadowRig;
  }

  /**
   * Populate active nozzle positions in overlay-scene metres and backward jet exhaust axis
   * (zero GC allocations) for `HeatHazePass.updateNozzles()`.
   */
  public fillNozzleOverlayPositions(
    outPositions: [THREE.Vector3, THREE.Vector3],
    outBackDir: THREE.Vector3,
  ): number {
    outBackDir.set(0, 0, 1).applyQuaternion(this.jetGroup.quaternion).normalize();
    if (!this.model) return 0;
    const count = this.airframe.anchors.nozzles.length === 1 ? 1 : Math.min(2, this.model.nozzles.length);
    for (let i = 0; i < count; i++) {
      outPositions[i]
        .copy(this.model.nozzles[i])
        .applyQuaternion(this.jetGroup.quaternion)
        .add(this.jetGroup.position);
    }
    return count;
  }

  public getSkin(): JetSkinId {
    return this.skinId;
  }

  public setCanopyTint(tint: CanopyTintId): void {
    this.canopyTint = tint;
    setChosenCanopyTint(tint);
    this.model?.setCanopyTint(tint);
  }

  public getCanopyTint(): CanopyTintId {
    return this.canopyTint;
  }

  public setAirshowSmoke(mode: AirshowSmokeId): void {
    this.airshowSmoke = mode;
    if (mode !== 'off') this.lastNonOffSmoke = mode;
    setChosenAirshowSmoke(mode);
    this.smoke.setAirshowSmoke(mode);
    this.vortex.setAirshowSmoke(mode);
  }

  public getAirshowSmoke(): AirshowSmokeId {
    return this.airshowSmoke;
  }

  public toggleAirshowSmoke(): void {
    const next = this.airshowSmoke === 'off' ? this.lastNonOffSmoke : 'off';
    this.setAirshowSmoke(next);
    if (next !== 'off') this.model?.triggerSkinPulse();
    this.radio(
      next === 'off'
        ? 'AIRSHOW SMOKE · OFF'
        : `AIRSHOW SMOKE · ${AIRSHOW_SMOKE_BY_ID[next].name.toUpperCase()}`,
      2.4,
    );
  }

  public setHoloAuraEnabled(on: boolean): void {
    this.holoAuraEnabled = on;
    setChosenHoloAura(on);
    this.model?.setHoloAuraEnabled(on);
  }

  public cycleAirshowSmoke(): void {
    const next = nextAirshowSmoke(this.airshowSmoke);
    this.setAirshowSmoke(next);
    if (next !== 'off') this.model?.triggerSkinPulse();
    this.radio(
      next === 'off'
        ? 'AIRSHOW SMOKE · OFF'
        : `AIRSHOW SMOKE · ${AIRSHOW_SMOKE_BY_ID[next].name.toUpperCase()}`,
      2.4,
    );
  }

  /** Sync skin, canopy tint, Holo Aura, and airshow smoke from persisted Hangar/browser settings. */
  public syncCosmetics(): void {
    const nextSkin = chosenJetSkin();
    if (nextSkin !== this.skinId) {
      this.setSkin(nextSkin);
    } else {
      this.model?.setSkin(nextSkin);
      this.materialEnhancer?.syncSkin(nextSkin);
      this.syncMythVfxMode();
    }
    this.setCanopyTint(chosenCanopyTint());
    this.setHoloAuraEnabled(chosenHoloAura());
    this.setAirshowSmoke(chosenAirshowSmoke());
  }

  /** Hot-swap the active airframe (`'su30'` or `'gripen'`) cleanly from Hangar or settings. */
  public async setAirframe(id: AirframeId): Promise<void> {
    try {
      localStorage.setItem(AIRFRAME_KEY, id);
    } catch {
      /* storage blocked */
    }
    const nextSpec = AIRFRAMES[id];
    const changed = this.airframeId !== id;
    this.airframeId = id;
    this.airframe = nextSpec;
    this.flight.setAirframe(id, false);
    this.telemetry.airframeId = id;
    this.telemetry.airframeName = nextSpec.anchors.name;
    this.syncCosmetics();
    if (!this.model) {
      this.ensureModel();
      return;
    }
    if (!changed && this.model.airframe) {
      this.syncCosmetics();
      return;
    }
    const seq = ++this.airframeLoadSeq;
    const model = this.model;
    this.glints?.dispose();
    this.glints = null;
    if (this.hudGlass) {
      this.hudGlass.mesh.removeFromParent();
      this.hudGlass.dispose();
      this.hudGlass = null;
    }
    if (this.canopyArch) {
      this.canopyArch.dispose();
      this.canopyArch = null;
    }
    this.controls?.dispose();
    this.controls = null;
    model.setSkin(this.skinId);
    model.setCanopyTint(this.canopyTint);
    model.setHoloAuraEnabled(this.holoAuraEnabled);
    const fullUrl = assetUrl(nextSpec.url);
    try {
      await model.loadAirframe(fullUrl, nextSpec.anchors, true);
      if (this.model !== model || seq !== this.airframeLoadSeq) return;
      this.attachLoadedAirframe(model, nextSpec.anchors);
      this.syncCosmetics();
    } catch (err) {
      console.warn('[Solaris] airframe hot-swap fallback:', err);
    }
  }

  private attachLoadedAirframe(model: JetModel, anchors: AirframeAnchors): void {
    this.fallbackAircraftReady = false;
    this.cockpitLight.position.copy(model.eye).add(new THREE.Vector3(0, -0.25, -0.5));
    // Mount CockpitCanopyArch explicitly BEFORE HudGlass so HudGlass skips its fallback auto-mount
    // and MirrorView binds all 3 live arch rear-view mirrors cleanly.
    this.canopyArch?.dispose();
    this.canopyArch = null;
    if (this.airframeId === 'su30' || this.airframeId === 'gripen') {
      this.canopyArch = new CockpitCanopyArch(this.airframeId);
      model.root.add(this.canopyArch.group);
      for (const mirrorMat of this.canopyArch.getMirrorMaterials()) {
        this.mirror.patchMaterial(mirrorMat);
      }
    }
    this.mirror.attach(model.root, (m) => m.name.startsWith('dynamic_mirror'));
    this.mirrorCount = this.mirror.count;
    this.mfdCount = this.mfd.attach(model.root);
    // Preserve userChaseZoomScale (default 1.0) so chase framing auto-adapts to each airframe's real hull envelope
    this.shock.group.scale.setScalar(model.length / JET_LENGTH_M);
    if (!this.shadowRig) {
      const half = Math.max(model.length * 0.56, this.airframeId === 'b2' ? 28 : 12);
      const sc = this.sun.shadow.camera;
      sc.left = -half;
      sc.right = half;
      sc.top = half;
      sc.bottom = -half;
      sc.near = 24;
      sc.far = 58;
      sc.updateProjectionMatrix();
    }
    if (anchors.cockpit) this.controls = new CockpitControls(model, anchors.cockpit);
    if (model.hud && this.airframeId !== 'b2') {
      this.hudGlass = new HudGlass(model.hud.centre, model.eye, model.hud.widthM);
      model.root.add(this.hudGlass.mesh);
    }
    if (this.materialEnhancer) {
      this.materialEnhancer.syncAirframe(this.airframeId);
      this.materialEnhancer.syncSkin(this.skinId);
      this.materialEnhancer.refresh();
    }
  }

  private ensureModel(): JetModel {
    if (!this.model) {
      this.model = new JetModel();
      this.model.setSkin(this.skinId);
      this.model.setCanopyTint(this.canopyTint);
      this.model.setHoloAuraEnabled(this.holoAuraEnabled);
      this.materialEnhancer = enhanceJetMaterials(this.model.root, {
        skin: this.skinId,
        airframe: this.airframeId,
        shadowRig: this.shadowRig,
        enableSelfShadows: !!this.shadowRig,
      });
      this.jetGroup.add(this.model.root);
      this.cockpit = new Cockpit();
      this.model.root.add(this.cockpit.group);
      // The chosen airframe (CC BY 4.0, see ASSETS.md) takes over from the procedural one once loaded.
      // Retry transient network/CDN hiccups automatically (so 150+ concurrent 3D tile fetches never
      // strand the user on the Kestrel fallback), and if fallback is ever shown, keep retrying in
      // the background so the real Gripen / Su-30MKK hot-swaps in seamlessly once the network settles.
      const model = this.model;
      const { url, anchors } = this.airframe;
      const fullUrl = assetUrl(url);
      const seq = ++this.airframeLoadSeq;
      const loadWithRetry = async (): Promise<void> => {
        const retryDelaysMs = [0, 700, 1800, 3500];
        let lastErr: unknown = null;
        for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
          if (retryDelaysMs[attempt] > 0) {
            await new Promise((r) => window.setTimeout(r, retryDelaysMs[attempt]));
          }
          if (this.model !== model || seq !== this.airframeLoadSeq) return;
          try {
            const bustUrl = attempt === 0 ? fullUrl : `${fullUrl}${fullUrl.includes('?') ? '&' : '?'}r=${attempt}`;
            await model.loadAirframe(bustUrl, anchors);
            if (this.model !== model || seq !== this.airframeLoadSeq) return;
            this.attachLoadedAirframe(model, anchors);
            this.syncCosmetics();
            return;
          } catch (err) {
            lastErr = err;
          }
        }
        if (this.model !== model || seq !== this.airframeLoadSeq) return;
        console.warn('[Solaris] jet model delayed; flying built-in airframe while retrying', lastErr);
        model.showBuiltIn();
        this.fallbackAircraftReady = true;
        // Quiet background hot-swap recovery if connectivity returns later in flight
        for (let bg = 1; bg <= 3; bg++) {
          await new Promise((r) => window.setTimeout(r, 9000 * bg));
          if (this.model !== model || seq !== this.airframeLoadSeq || model.airframe) return;
          try {
            await model.loadAirframe(`${fullUrl}${fullUrl.includes('?') ? '&' : '?'}bg=${bg}`, anchors);
            if (this.model !== model || seq !== this.airframeLoadSeq) return;
            this.attachLoadedAirframe(model, anchors);
            this.syncCosmetics();
            return;
          } catch {
            /* keep flying built-in until next quiet retry */
          }
        }
      };
      void loadWithRetry();
      this.model.root.add(this.cockpitLight);
      this.cockpitLight.position.copy(this.model.eye).add(new THREE.Vector3(0, -0.25, -0.5));
    }
    return this.model;
  }

  public subscribe(fn: (t: JetTelemetry) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public bodyNames(): string[] {
    const known = new Set(TARGET_ORDER);
    return [...TARGET_ORDER.filter((n) => this.bodyIndex.has(n)), ...[...this.bodyIndex.keys()].filter((n) => !known.has(n))];
  }

  /**
   * Take the controls. The jet starts in a low orbit over `startBody`, on the dayside near the
   * terminator, so the first view is a huge sunlit limb with the Sun low on the horizon.
   */
  public enter(
    camera: THREE.PerspectiveCamera,
    bundles: Map<string, PlanetMeshBundle>,
    startBody: string,
    dom: HTMLElement,
    onExit: () => void,
    physicalKm: (name: string) => [number, number, number],
    options: {
      onLand?: (lm: Landmark) => void;
      takeOffFrom?: Landmark;
      toSceneNdc?: (x: number, y: number) => [number, number];
      /** Targets that are not worlds (the black hole), drawn elsewhere in the scene. */
      extraTargets?: PlanetMeshBundle[];
      /** Move the Solar System's clock (time of day). */
      shiftHours?: (h: number) => void;
      timePreset?: () => string | null;
      /** Warp jet directly into formation beside any of the 174 NASA spacecraft. */
      onRendezvousSpacecraft?: (nameOrId: string) => void;
    } = {}
  ): void {
    this.shiftHours = options.shiftHours ?? null;
    this.timePreset = options.timePreset ?? null;
    this.rendezvousHandler = options.onRendezvousSpacecraft ?? null;
    this.scAnchorName = null;
    this.scAnchorValid = false;
    // The pilot's pitch preference, asked once (see setPitchPreference)
    try {
      const saved = localStorage.getItem(JetController.PITCH_KEY);
      if (saved !== null) this.invertPitch = saved === '1';
    } catch {
      /* private mode: default */
    }
    if (options.toSceneNdc) this.toSceneNdc = options.toSceneNdc;
    this.gearDown = false;
    this.ensureModel();
    this.physicalKm = physicalKm;
    this.landRequest = options.onLand ?? null;
    this.landing = null;
    this.landMenu = false;
    this.indexBodies(bundles, options.extraTargets ?? []);
    this.addBeltTargets();
    const start = this.bodyIndex.get(startBody) && !/sun|sagittarius/i.test(startBody) ? this.bodyIndex.get(startBody)! : this.bodyIndex.get('Earth')!;
    if (!start) return;
    this.dom = dom;
    this.exitRequest = onExit;

    const sunDir = this.v1.copy(start.center).negate().normalize();
    // A tangent across the sunlit hemisphere towards the terminator
    const pole = this.v2.set(0, 1, 0).applyQuaternion(start.bundle.bodyGroup.quaternion);
    const across = this.v3.crossVectors(sunDir, pole).normalize();
    const up = new THREE.Vector3().copy(sunDir).multiplyScalar(0.45).addScaledVector(across, 0.89).normalize();
    const alt = start.radius * 0.07;
    this.flight.position.copy(start.center).addScaledVector(up, start.radius + alt);
    const fwd = new THREE.Vector3().crossVectors(up, sunDir).normalize();
    if (fwd.lengthSq() < 0.5) fwd.set(1, 0, 0);
    this.m1.lookAt(new THREE.Vector3(), fwd, up);
    this.flight.quaternion.setFromRotationMatrix(this.m1);
    this.flight.rates.set(0, 0, 0);
    this.flight.boostEnergy = 1;
    const kpu = localKmPerUnit(alt, start.radius, start.radiusKm);
    this.flight.speed = 2500 * unitsPerMps(kpu);
    this.flight.velocity.copy(fwd).multiplyScalar(this.flight.speed);
    this.throttle = 0.68;
    this.kbdSmooth.pitch = this.kbdSmooth.roll = this.kbdSmooth.yaw = 0;
    this.anchor = start;
    this.anchorPrev.copy(start.center);
    this.spinValid = false;
    this.look.set(0, 0);
    this.vVertical.copy(up);
    this.flightCamera.resetToPose(this.flight.position, this.flight.quaternion, up);
    this.target = start.name === 'Earth' ? 'Moon' : 'Earth';
    this.flight.setAirframe(this.airframeId, true);
    this.flight.setFbwMode('norm');
    this.flight.setFlapMode('auto');
    if (this.flight.fpvHoldActive) this.flight.toggleFpvHold();
    this.flight.resetEnvelopePeaks();
    this.gpPrevButtons.clear();
    this.gpDownHoldSec = 0;
    this.gpDownFpvHandled = false;
    this.zFpvHoldLatched = false;
    this.wasOnGround = false;
    this.prevAbStage = 0;
    this.localGroundKm = 0;
    this.photoGround = null;
    this.tileGround = null;
    this.holdSpawnAglKm = null;
    this.lastSurfR = null;
    this.gpwsMode = 'none';
    this.gpwsTriggerSec = 0;
    this.gpwsClearSec = 0;
    this.terrainWarning = false;
    this.lastGpwsRadioAt = 0;
    this.lastFrameMs = 0;
    if (options.takeOffFrom) this.placeAtLandmark(options.takeOffFrom);
    this.syncCosmetics();
    this.lastAirshowValid = false;
    this.maneuverJerk = 0;
    this.prevJetRates.set(0, 0, 0);
    this.mythRitualAge = 99;
    this.mythPrevMach = 0;
    this.mythPrevGLoad = 1;
    this.mythPrevManeuver = 'none';
    this.mythPrevTier = 0;
    this.mythMachBreakAt = -100;
    this.mythHighGAt = -100;
    this.mythCobraAt = -100;
    this.mythOverloadAt = -100;
    this.mythBotFlybyAt.clear();
    this.mythFlybyStreak = 0;
    this.mythFlybyLastAt = -100;
    this.telemetry.mythRitualPhase = 0;
    this.vortex.clear();
    this.smoke.clear();

    this.active = true;
    camera.fov = 60;
    camera.updateProjectionMatrix();
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    dom.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mouseup', this.onMouseUp);
    window.addEventListener('mousemove', this.onMouseMove);
    dom.addEventListener('touchstart', this.onTouchStart, { passive: false });
    window.addEventListener('touchmove', this.onTouchMove, { passive: false });
    window.addEventListener('touchend', this.onTouchEnd);
    window.addEventListener('touchcancel', this.onTouchCancel);
    dom.addEventListener('wheel', this.onWheel, { passive: false });
    dom.addEventListener('dblclick', this.onDoubleClick);
    dom.addEventListener('contextmenu', this.onContextMenu);
    document.addEventListener('pointerlockchange', this.onPointerLock);
    this.audio.start();
    this.emit();
  }

  public exit(): void {
    if (!this.active) return;
    this.active = false;
    clearSkyStarVisibility('jet');
    this.weather.resetOvercast();
    PhotorealEarth.current?.setGroundProbe(null);
    PhotorealEarth.current?.setLookahead(null);
    PhotorealEarth.current?.setSurround(null);
    this.groundCover?.setVisible(false);
    this.alive?.setVisible(false);
    this.botTraffic?.pool.hideAll();
    this.photoGround = null;
    this.tileGround = null;
    this.localGroundKm = 0;
    this.holdSpawnAglKm = null;
    this.lastSurfR = null;
    this.gpwsMode = 'none';
    this.gpwsTriggerSec = 0;
    this.gpwsClearSec = 0;
    this.terrainWarning = false;
    this.lastFrameMs = 0;
    this.transit = null;
    this.clearHeldInputs();
    window.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.dom?.removeEventListener('mousedown', this.onMouseDown);
    window.removeEventListener('mouseup', this.onMouseUp);
    window.removeEventListener('mousemove', this.onMouseMove);
    this.dom?.removeEventListener('touchstart', this.onTouchStart);
    window.removeEventListener('touchmove', this.onTouchMove);
    window.removeEventListener('touchend', this.onTouchEnd);
    window.removeEventListener('touchcancel', this.onTouchCancel);
    this.dom?.removeEventListener('wheel', this.onWheel);
    this.dom?.removeEventListener('dblclick', this.onDoubleClick);
    this.dom?.removeEventListener('contextmenu', this.onContextMenu);
    document.removeEventListener('pointerlockchange', this.onPointerLock);
    if (document.pointerLockElement) document.exitPointerLock();
    this.dom = null;
    this.audio.suspend();
    this.telemetry.active = false;
    this.emit();
  }

  /** The world the jet is nearest to (for handing the camera back on exit). */
  /** Step to the next era of the sky (today, then each deep-time scene in turn). */
  public cycleEra(ids: string[]): void {
    const all: Array<string | null> = [null, ...ids];
    const i = all.indexOf(this.era);
    this.era = all[(i + 1) % all.length];
    if (this.era) this.director.event('era');
    // An era is seen from the ground of one world: that world becomes the target
    const d = this.era ? DEEP_TIME_SCENES.find((x) => x.id === this.era) : null;
    if (d) this.setTarget(d.body);
  }

  /** Called with the era's id when the pilot asks to land and look up at it (set by the scene). */
  public onLookUp: ((id: string) => void) | null = null;

  /** Keep the nose turning to the target until it is ahead (Point at it); stick input cancels. */
  private pointing = false;
  public pointAtTarget(): void {
    this.pointing = true;
  }

  /** The era's world is close enough to land and look up. */
  public eraArrived(): boolean {
    const d = this.era ? DEEP_TIME_SCENES.find((x) => x.id === this.era) : null;
    if (!d) return false;
    const b = this.bodyIndex.get(d.body);
    if (!b) return false;
    const t = this.telemetry;
    if (t.nearest === d.body && t.altKm < Math.max(b.radiusKm * 3, 5000)) return true;
    return t.target === d.body && t.targetDistKm < Math.max(b.radiusKm * 4, 20000);
  }

  /** The jet's orientation (read-only use). */
  public orientation(): THREE.Quaternion {
    return this.flight.quaternion;
  }

  /** Turning to face the Sun (the Face it button), until it is ahead or the pilot takes the stick. */
  private facingSun = false;

  /** Turn the jet smoothly until the Sun is dead ahead. */
  public faceSun(): void {
    this.facingSun = true;
  }

  /**
   * The two belts as places to fly to: a marker in each, on the ecliptic in the jet's direction
   * from the Sun (moved every frame), so "Main asteroid belt" and "Kuiper belt" are targets with a
   * distance and a course like any world.
   */
  private beltMarkers: Array<{ group: THREE.Object3D; rAu: number }> = [];
  private addBeltTargets(): void {
    const base = this.bodies.find((b) => b.noSurface)?.bundle.definition ?? this.bodies[0]?.bundle.definition;
    if (!base) return;
    this.beltMarkers = [];
    for (const [name, rAu] of [['Main asteroid belt', 2.7], ['Kuiper belt', 42]] as const) {
      const group = new THREE.Object3D();
      const radiusKm = 2e5;
      const def = { ...base, id: `belt:${name}`, name, category: 'black_hole' as const, physical: { ...base.physical, meanRadiusKm: radiusKm, colorHex: '#9a8f80' } };
      const info: BodyInfo = {
        name, bundle: { definition: def, bodyGroup: group, surfaceMesh: group as unknown as THREE.Mesh, visualRadius: radiusKm / KM_PER_UNIT } as unknown as PlanetMeshBundle,
        center: new THREE.Vector3(), radius: radiusKm / KM_PER_UNIT, radiusKm, noSurface: true, cloud: true, minor: false,
      };
      this.bodies.push(info);
      this.bodyIndex.set(name, info);
      this.beltMarkers.push({ group, rAu });
    }
  }

  private placeBeltMarkers(): void {
    const p = this.flight.position;
    const d = Math.hypot(p.x, p.z);
    for (const m of this.beltMarkers) {
      const r = m.rAu * UNITS_PER_AU;
      if (d > 1e-6) m.group.position.set((p.x / d) * r, 0, (p.z / d) * r);
      else m.group.position.set(r, 0, 0);
      m.group.updateMatrixWorld(true);
    }
  }

  /** The comet-storm era: comets keep coming across the sky while you fly. */
  public setCometStorm(on: boolean): void {
    this.sky.storm = on;
  }

  /** Local "up" at the jet: away from the centre of the nearest world. */
  public localUp(out: THREE.Vector3): THREE.Vector3 {
    const b = this.bodyIndex.get(this.telemetry.nearest);
    if (!b) return out.set(0, 1, 0);
    return out.subVectors(this.flight.position, b.center).normalize();
  }

  public nearestWorld(): string {
    return this.telemetry.nearest || 'Earth';
  }

  public setTarget(name: string): void {
    if (this.bodyIndex.has(name)) this.target = name;
  }

  /** Triggers a close-formation rendezvous beside any NASA spacecraft in the Solar System. */
  public rendezvousTarget(nameOrId: string): void {
    this.transit = null;
    this.landing = null;
    this.cutscene = null;
    if (this.rendezvousHandler) {
      this.rendezvousHandler(nameOrId);
      return;
    }
    const b = this.bodyIndex.get(nameOrId);
    if (b) {
      b.center.copy(b.bundle.bodyGroup.position);
      this.placeFormationBeside(b.bundle);
    }
  }

  /** Positions the jet in sunlit close visual formation alongside a selected spacecraft or comet. */
  public placeFormationBeside(targetBundle: PlanetMeshBundle, silent = false): void {
    const pos = targetBundle.bodyGroup.position;
    const standOff = Math.max(0.28, targetBundle.visualRadius * 3.0);

    // Offset slightly sunward & laterally so the probe's PBR surfaces catch key sunlight cleanly
    const sunward = new THREE.Vector3().copy(pos).negate();
    if (sunward.lengthSq() > 1e-9) sunward.normalize();
    else sunward.set(0, 0, 1);
    const lateral = new THREE.Vector3().crossVectors(sunward, new THREE.Vector3(0, 1, 0));
    if (lateral.lengthSq() < 1e-6) lateral.set(1, 0, 0);
    lateral.normalize();
    const offsetDir = sunward.clone().multiplyScalar(0.62).addScaledVector(lateral, 0.72);

    // Keep clear of nearest planet limb when spawning near a LEO/Martian host world
    let hostNear: BodyInfo | null = null;
    let hostBestD = Infinity;
    for (const b of this.bodies) {
      if (b.spacecraft || b.noSurface) continue;
      b.center.copy(b.bundle.bodyGroup.position);
      const d = b.center.distanceTo(pos);
      if (d < b.radius * 4 && d < hostBestD) {
        hostBestD = d;
        hostNear = b;
      }
    }
    if (hostNear) {
      const out = pos.clone().sub(hostNear.center).normalize();
      if (offsetDir.dot(out) < 0.35) offsetDir.addScaledVector(out, 0.85);
    }
    offsetDir.normalize();

    this.transit = null;
    this.landing = null;
    this.cutscene = null;
    this.flight.position.copy(pos).addScaledVector(offsetDir, standOff);
    const fwd = pos.clone().sub(this.flight.position).normalize();
    const refUp = hostNear ? pos.clone().sub(hostNear.center).normalize() : new THREE.Vector3(0, 1, 0);
    this.m1.lookAt(new THREE.Vector3(), fwd, Math.abs(fwd.dot(refUp)) > 0.96 ? new THREE.Vector3(0, 1, 0) : refUp);
    this.flight.quaternion.setFromRotationMatrix(this.m1);
    this.flight.rates.set(0, 0, 0);
    this.flight.speed = 0;
    this.flight.velocity.set(0, 0, 0);
    this.throttle = 0;
    this.look.set(0, 0);
    this.flightCamera.resetToPose(this.flight.position, this.flight.quaternion, refUp);
    this.target = targetBundle.definition.name;
    const tb = this.bodyIndex.get(this.target);
    if (tb) tb.center.copy(pos);
    this.scAnchorName = this.target;
    this.scAnchorPrev.copy(pos);
    this.scAnchorValid = true;
    if (!silent) this.radio(`Rendezvous · ${this.target}`, 3.5);
  }

  public cycleTarget(dir: 1 | -1): void {
    const names = this.bodyNames();
    if (!names.length) return;
    const i = names.indexOf(this.target);
    this.target = names[(i + dir + names.length) % names.length];
  }

  public cycleView(): void {
    const order: JetView[] = ['chase', 'cockpit', 'gopro', 'flyby'];
    const cur = this.flightCamera.view;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    const wasInside = cur === 'cockpit' || cur === 'gopro';
    const nextInside = next === 'cockpit' || next === 'gopro';
    // Keep pilot head angle turned toward e.g. sunset when slipping between cockpit & helmet GoPro;
    // reset orbit look cleanly when crossing between interior and exterior camera modes.
    if (wasInside !== nextInside) {
      this.look.set(0, 0);
    }
    if (!nextInside && document.pointerLockElement) {
      document.exitPointerLock?.();
    }
    this.view = next;
  }

  public resetCameraPose(): void {
    const up = this.vVertical.lengthSq() > 0.25 ? this.vVertical : this.v1.set(0, 1, 0);
    this.flightCamera.resetToPose(this.flight.position, this.flight.quaternion, up);
  }

  public getEffectiveCameraState(): EffectiveCameraState {
    return this.flightCamera.state;
  }

  public getChaseFramingMetrics(): Readonly<ChaseFramingMetrics> {
    return this.flightCamera.getLastChaseMetrics();
  }

  public cycleGoProLens(): GoProLensMode {
    const next = this.flightCamera.cycleGoProLens();
    this.radio(`GOPRO LENS · ${next.toUpperCase()}`, 2.0);
    return next;
  }

  public toggleGoProHorizonLock(): GoProRollMode {
    const next = this.flightCamera.toggleGoProHorizonLock();
    this.radio(next === 'horizon-lock' ? 'GOPRO ROLL · HORIZON LOCK' : 'GOPRO ROLL · FPV AIRCRAFT', 2.2);
    return next;
  }

  public setFlightLensStyle(style: FlightLensStyle): void {
    this.flightCamera.setFlightLensStyle(style);
  }

  public cycleFlightLensStyle(): FlightLensStyle {
    const next = this.flightCamera.cycleFlightLensStyle();
    this.radio(`OPTICS · ${next.toUpperCase()}`, 2.0);
    return next;
  }

  public setChaseZoomScale(scale: number): void {
    this.chaseZoomScale = THREE.MathUtils.clamp(scale, 0.55, 2.8);
  }

  public resetChaseZoom(): void {
    this.chaseZoomScale = 1.0;
    this.look.set(0, 0);
  }

  public toggleAssist(): void {
    this.assist = !this.assist;
  }

  private indexBodies(bundles: Map<string, PlanetMeshBundle>, extra: PlanetMeshBundle[]): void {
    this.bodies = [];
    this.bodyIndex.clear();
    const all: Array<[string, PlanetMeshBundle]> = [...bundles, ...extra.map((b) => [b.definition.name, b] as [string, PlanetMeshBundle])];
    for (const [name, b] of all) {
      const cat = b.definition.category;
      const isSc = cat === 'spacecraft';
      const info: BodyInfo = {
        name, bundle: b, center: b.bodyGroup.position.clone(), radius: b.visualRadius, radiusKm: b.definition.physical.meanRadiusKm,
        noSurface: cat === 'black_hole',
        cloud: b.definition.id.startsWith('nebula:') || b.definition.id.startsWith('comet:'),
        spacecraft: isSc,
        halfExtents: (b as { halfExtents?: THREE.Vector3 }).halfExtents,
        minor: isSc || !(cat === 'star' || cat === 'planet' || cat === 'dwarf_planet' || (cat === 'moon' && !b.definition.minor && b.definition.physical.meanRadiusKm > 100)),
      };
      this.bodies.push(info);
      this.bodyIndex.set(name, info);
    }
  }

  // ------------------------------------------------------------------ input

  private isTyping(e: Event): boolean {
    const t = e.target as HTMLElement | null;
    return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.isTyping(e)) return;
    const k = canonicalFlyKey(e);
    if (!FLY_KEYS.has(k)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat && this.keys.has(k)) return;
    this.keys.add(k);
    this.audio.resume();
    if (k === 'shift' && this.mouseHead) this.steer.set(0, 0);
    if (k === 'escape') {
      // Esc first gives the mouse back (the browser does that itself); only a second Esc leaves
      if (document.pointerLockElement || performance.now() - this.pointerUnlockedAt < 400) return;
      this.exitRequest?.();
    }
    else if (k === 'c') {
      if (e.shiftKey && this.flightCamera.view === 'gopro') this.toggleGoProHorizonLock();
      else this.cycleView();
    }
    else if (k === 'r' && e.shiftKey) {
      this.resetChaseZoom();
      this.radio('CHASE ZOOM · AUTO FIT', 1.8);
    }
    else if (k === '`' || (k === 'g' && e.shiftKey)) this.flight.cycleFbwMode();
    else if (k === 'g') this.toggleAssist();
    else if (k === 't') this.cycleTarget(e.shiftKey ? -1 : 1);
    else if (k === 'n') this.audio.muted = !this.audio.muted;
    else if (k === 'h') this.helpOpen = !this.helpOpen;
    else if (k === 'u') this.fullHud = !this.fullHud;
    else if (k === 'l') this.landMenu = !this.landMenu;
    else if (k === '.' || (k === 'b' && e.shiftKey)) this.flight.cycleFlapMode();
    else if (k === 'b') this.gearDown = !this.gearDown;
    else if (k === '[') this.shiftTime(-1);
    else if (k === ']') this.shiftTime(1);
    else if (k === 'y') this.cycleWeather();
    else if (k === 'k') {
      if (this.skinId === 'myth_sovereign' && !e.shiftKey) {
        this.triggerMythAwaken();
      } else {
        this.abArmed = !this.abArmed;
      }
    }
    else if (k === 'i') this.setPitchPreference(!this.invertPitch);
    else if (k === 'o') this.nextTimeOfDay();
    else if (k === 'home') this.flyHome();
    else if (k === 'backspace') {
      this.flight.requestLevelWings();
      this.radio('WINGS LEVEL · HORIZON TRIM', 2.2);
    }
    else if (k === 'x') this.throttle = 0;
    else if (k === 'v') this.cobraQueued = true;
    else if (k === 'j') this.cycleSpeedTier();
    else if (k === 'p') this.transitToDestination();
    else if (k === 'm') this.landMenu = !this.landMenu;
    else if (k === "'" || (k === 'z' && e.shiftKey)) {
      if (k === 'z') this.zFpvHoldLatched = true;
      this.flight.toggleFpvHold();
    }
    else if (k === '2') {
      if (e.shiftKey) this.cycleAirshowSmoke();
      else this.toggleAirshowSmoke();
    }
    else if (k >= '0' && k <= '9') this.throttle = k === '0' ? 1 : Number(k) / 10;
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    const k = canonicalFlyKey(e);
    const raw = e.key.toLowerCase();
    if (!FLY_KEYS.has(k) && !FLY_KEYS.has(raw)) return;
    // Also stops Space "clicking" a HUD button that kept the focus
    e.preventDefault();
    e.stopPropagation();
    this.keys.delete(k);
    this.keys.delete(raw);
    if (k === 'z') this.zFpvHoldLatched = false;
    if (k === 'shift' && this.mouseHead) this.steer.set(0, 0);
  };

  private clearHeldInputs = (): void => {
    this.keys.clear();
    this.kbdSmooth.pitch = this.kbdSmooth.roll = this.kbdSmooth.yaw = 0;
    this.zFpvHoldLatched = false;
    this.dragSteer = false;
    this.dragSteerArmed = false;
    this.lookDrag = false;
    this.steer.set(0, 0);
    this.touchSteer.set(0, 0);
    this.touchBoost = false;
    this.touchAlign = false;
    this.activeTouches.clear();
    this.touchPinchDist = 0;
  };

  private onBlur = (): void => {
    this.clearHeldInputs();
  };

  private onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.hidden) {
      this.clearHeldInputs();
    }
  };

  private isCanvasTarget(target: EventTarget | null): boolean {
    if (!target) return false;
    if (target === this.dom) return true;
    return !!(this.dom && target instanceof Node && this.dom.contains(target) && (target as HTMLElement).tagName === 'CANVAS');
  }

  private onTouchStart = (e: TouchEvent): void => {
    if (!this.isCanvasTarget(e.target)) return;
    e.preventDefault();
    this.audio.resume();
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      this.activeTouches.set(t.identifier, { x: t.clientX, y: t.clientY });
    }
    if (this.activeTouches.size === 1) {
      const t = e.changedTouches[0];
      this.touchStartPos = { x: t.clientX, y: t.clientY, t: performance.now(), moved: false };
      this.lookDrag = true;
      this.touchPinchDist = 0;
    } else if (this.activeTouches.size >= 2) {
      this.lookDrag = false;
      this.touchStartPos.moved = true;
      const pts = Array.from(this.activeTouches.values());
      this.touchPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    }
  };

  private onTouchMove = (e: TouchEvent): void => {
    if (this.activeTouches.size === 0) return;
    let tracked = false;
    for (let i = 0; i < e.changedTouches.length; i++) {
      if (this.activeTouches.has(e.changedTouches[i].identifier)) {
        tracked = true;
        break;
      }
    }
    if (!tracked) return;
    e.preventDefault();

    if (this.activeTouches.size === 1) {
      const t = e.changedTouches[0];
      const prev = this.activeTouches.get(t.identifier);
      if (prev) {
        const dx = t.clientX - prev.x;
        const dy = t.clientY - prev.y;
        if (Math.hypot(t.clientX - this.touchStartPos.x, t.clientY - this.touchStartPos.y) > 12) {
          this.touchStartPos.moved = true;
        }
        const inside = this.flightCamera.view === 'cockpit' || this.flightCamera.view === 'gopro';
        const sens = Math.max(0.25, this.flightCamera.state.preWarpFovDeg / 76);
        const k = inside ? 0.005 * sens : 0.0065;
        this.look.x -= dx * k;
        if (inside) this.look.x = THREE.MathUtils.clamp(this.look.x, -2.7, 2.7);
        this.look.y = THREE.MathUtils.clamp(this.look.y - dy * k, inside ? -1.0 : -1.3, inside ? 1.45 : 1.3);
        this.lastHeadMove = performance.now();
        prev.x = t.clientX;
        prev.y = t.clientY;
      }
      return;
    }

    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      const pt = this.activeTouches.get(t.identifier);
      if (pt) {
        pt.x = t.clientX;
        pt.y = t.clientY;
      }
    }
    if (this.activeTouches.size >= 2) {
      const pts = Array.from(this.activeTouches.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (this.touchPinchDist > 8 && dist > 8) {
        const ratio = this.touchPinchDist / dist;
        if (this.view === 'cockpit' || this.view === 'gopro') {
          this.insideFov = THREE.MathUtils.clamp(this.insideFov * ratio, 25, 115);
        } else if (this.view === 'chase') {
          this.chaseZoomScale = THREE.MathUtils.clamp(this.chaseZoomScale * ratio, 0.55, 2.8);
        }
      }
      this.touchPinchDist = dist;
    }
  };

  private onTouchEnd = (e: TouchEvent): void => {
    const now = performance.now();
    const wasSingleQuickTap =
      this.activeTouches.size === 1 &&
      !this.touchStartPos.moved &&
      now - this.touchStartPos.t < 260;

    for (let i = 0; i < e.changedTouches.length; i++) {
      this.activeTouches.delete(e.changedTouches[i].identifier);
    }

    if (this.activeTouches.size < 2) {
      this.touchPinchDist = 0;
    }
    if (this.activeTouches.size === 0) {
      this.lookDrag = false;
      if (wasSingleQuickTap && e.changedTouches.length > 0) {
        const t = e.changedTouches[0];
        if (!this.clickCockpit(t.clientX, t.clientY)) {
          const isDouble =
            now - this.lastTapTime < 320 &&
            Math.hypot(t.clientX - this.lastTapPos.x, t.clientY - this.lastTapPos.y) < 38;
          if (isDouble) {
            this.look.set(0, 0);
            this.insideFov = 76;
            if (this.view === 'chase') this.chaseZoomScale = 1.0;
            this.lastTapTime = 0;
          } else {
            this.lastTapTime = now;
            this.lastTapPos.x = t.clientX;
            this.lastTapPos.y = t.clientY;
          }
        }
      }
    }
  };

  private onTouchCancel = (): void => {
    this.activeTouches.clear();
    this.touchPinchDist = 0;
    this.lookDrag = false;
  };

  private onMouseDown = (e: MouseEvent): void => {
    if (!this.isCanvasTarget(e.target)) return;
    this.audio.resume();
    this.lastMouse.set(e.clientX, e.clientY);
    if (e.button === 0 && this.clickCockpit(e.clientX, e.clientY)) return;
    // Inside, a click hands the mouse to the head (a first-person look); Esc gives it back (skip pointer lock on coarse touch screens)
    const inside = (this.view === 'cockpit' || this.view === 'gopro') && !this.cutscene;
    const coarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (e.button === 0 && inside && !coarse && !document.pointerLockElement && this.dom) {
      const canvas = this.dom.querySelector('canvas') ?? this.dom;
      try {
        void Promise.resolve((canvas as HTMLElement & { requestPointerLock?: () => Promise<void> | void }).requestPointerLock?.()).catch(() => {});
      } catch {
        /* pointer lock rejected or unavailable */
      }
      return;
    }
    if (e.button === 2) this.lookDrag = true;
    else if (e.button === 1) {
      e.preventDefault();
      this.look.set(0, 0);
      this.insideFov = 76;
      if (this.view === 'chase') this.chaseZoomScale = 1.0;
    } else if (e.button === 0) {
      // Arm drag-steer without injecting an instant stick spike on casual click; activates once dragged > 6 px
      this.dragSteerArmed = true;
      this.dragSteer = false;
      this.dragStart.set(e.clientX, e.clientY);
    }
  };

  private onMouseUp = (e: MouseEvent): void => {
    if (e.button === 2) this.lookDrag = false;
    if (e.button === 0) {
      this.dragSteerArmed = false;
      this.dragSteer = false;
      this.steer.set(0, 0);
    }
  };

  private onPointerLock = (): void => {
    this.mouseHead = !!document.pointerLockElement;
    if (!this.mouseHead) {
      this.pointerUnlockedAt = performance.now();
      this.steer.set(0, 0);
    }
  };

  private onMouseMove = (e: MouseEvent): void => {
    if (this.mouseHead && (this.flightCamera.view === 'cockpit' || this.flightCamera.view === 'gopro')) {
      if (e.shiftKey) {
        // Shift: the mouse is the stick (deflection builds with movement; let go of Shift and it centres)
        this.steer.x = THREE.MathUtils.clamp(this.steer.x + e.movementX * 0.006, -1, 1);
        this.steer.y = THREE.MathUtils.clamp(this.steer.y + e.movementY * 0.006, -1, 1);
      } else {
        const k = 0.0028 * Math.max(0.25, this.flightCamera.state.preWarpFovDeg / 76);
        this.look.x = THREE.MathUtils.clamp(this.look.x - e.movementX * k, -2.7, 2.7);
        this.look.y = THREE.MathUtils.clamp(this.look.y - e.movementY * k, -1.0, 1.45);
        this.lastHeadMove = performance.now();
      }
      return;
    }
    if (this.dragSteerArmed && !this.dragSteer) {
      if (Math.hypot(e.clientX - this.dragStart.x, e.clientY - this.dragStart.y) > 6) {
        this.dragSteer = true;
      }
    }
    if (this.dragSteer) this.updateSteer(e.clientX, e.clientY);
    if (this.lookDrag) {
      const inside = this.flightCamera.view === 'cockpit' || this.flightCamera.view === 'gopro';
      // Inside, the look slows as you zoom in (fine aiming at a narrow field)
      const k = inside ? 0.0045 * Math.max(0.25, this.flightCamera.state.preWarpFovDeg / 76) : 0.006;
      this.look.x -= (e.clientX - this.lastMouse.x) * k;
      if (inside) this.look.x = THREE.MathUtils.clamp(this.look.x, -2.7, 2.7);
      this.look.y = THREE.MathUtils.clamp(this.look.y - (e.clientY - this.lastMouse.y) * k, inside ? -1.0 : -1.3, inside ? 1.45 : 1.3);
    }
    this.lastMouse.set(e.clientX, e.clientY);
  };

  private updateSteer(cx: number, cy: number): void {
    const r = this.dom?.getBoundingClientRect();
    if (!r) return;
    const st = computeRelativeDragSteer(cx, cy, this.dragStart.x, this.dragStart.y, r.width, r.height);
    this.steer.set(st.x, st.y);
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if ((this.view === 'cockpit' || this.view === 'gopro') && e.shiftKey) {
      this.insideFov = THREE.MathUtils.clamp(this.insideFov * Math.exp(e.deltaY * 0.0012), 25, 115);
      return;
    }
    if (this.view === 'chase' && e.shiftKey) {
      this.chaseZoomScale = THREE.MathUtils.clamp(this.chaseZoomScale * Math.exp(e.deltaY * 0.001), 0.55, 2.8);
      return;
    }
    this.throttle = THREE.MathUtils.clamp(this.throttle - e.deltaY * 0.0006, 0, 1);
  };

  private onDoubleClick = (): void => {
    if (this.view === 'chase') {
      this.resetChaseZoom();
    }
  };

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
  };

  /** Move everything left hanging in the air (smoke, trails, camera flyby anchors) with the world the jet rides. */
  private shiftAir(delta: THREE.Vector3, rot: THREE.Quaternion | null, centre: THREE.Vector3): void {
    this.smoke.shift(delta, rot, centre);
    this.vortex.shift(delta, rot, centre);
    this.flightCamera.shiftOriginAndSpin(delta, rot, centre);
    this.botTraffic?.shiftOriginAndSpin(delta, rot, centre);
    for (const l of this.lastNozzleWorld) {
      if (rot) l.p.sub(centre).applyQuaternion(rot).add(centre);
      else l.p.add(delta);
    }
    if (this.lastAirshowValid) {
      if (rot) this.lastAirshowWorld.sub(centre).applyQuaternion(rot).add(centre);
      else this.lastAirshowWorld.add(delta);
    }
  }

  /**
   * Authoritative surface sample at a world point: returns both sea-level / ellipsoid radius
   * (`ellipR`, render units), displaced terrain + landmark surface radius (`surfR`, render units),
   * and ground elevation above sea level (`elevKm`). Uses the exact `R = 1.0 + elevKm / radiusKm`
   * convention shared with `SurfaceTileLayer` and `EarthElevation` (z=13).
   */
  private surfaceSample(
    b: BodyInfo,
    point: THREE.Vector3,
    useCachedProbe = true,
  ): { ellipR: number; surfR: number; elevKm: number } {
    const mesh = b.bundle.surfaceMesh;
    const ps = mesh.scale.x > 0 ? mesh.scale.y / mesh.scale.x : 1;
    const relief = b.name !== 'Earth' && elevationFor(b.name) !== null;
    if (Math.abs(ps - 1) < 1e-6 && b.name !== 'Earth' && !relief) {
      return { ellipR: b.radius, surfR: b.radius, elevKm: 0 };
    }
    mesh.getWorldQuaternion(this.qSurf);
    const d = this.vSurf.subVectors(point, b.center).normalize().applyQuaternion(this.qSurf.invert());
    const R = b.radius;
    const ellipR =
      Math.abs(ps - 1) < 1e-6
        ? R
        : 1 / Math.sqrt((d.x * d.x + d.z * d.z) / (R * R) + (d.y * d.y) / (R * ps * R * ps));
    if (b.name === 'Earth') {
      const unitsPerKm = b.radius / b.radiusKm;
      const kmPerUnit = b.radiusKm / b.radius;
      const ll = bodyLocalToLatLon('Earth', d.x, d.y, d.z);
      // When the 100% zero-API 1:1 Procedural Everest region is active, use its exact baked DEM
      // and NEVER fall back to external S3 Terrarium fetches while inside its active radius!
      const procElevKm = EverestProceduralRegion.activeElevationKm(ll.lat, ll.lon);
      if (procElevKm !== null) {
        return { ellipR, surfR: ellipR + procElevKm * unitsPerKm, elevKm: procElevKm };
      }
      if (EverestProceduralRegion.current?.active && EverestProceduralRegion.distanceFromSummitKm(ll.lat, ll.lon) < EVEREST_ACTIVE_RADIUS_KM) {
        const estKm = this.localGroundKm > 0 ? this.localGroundKm : 5.4;
        return { ellipR, surfR: ellipR + estKm * unitsPerKm, elevKm: estKm };
      }
      const demKm = earthElevation.heightKm(ll.lat, ll.lon, 13);
      // Clear local takeoff DEM fallback as soon as real DEM resolves or jet moves > 0.5 km away
      // (never allow a skyscraper/bridge-tower rooftop height to inflate terrainElevationM over water).
      if (useCachedProbe && this.localGroundKm > 0 && (demKm > 0 || point.distanceTo(this.localGroundPos) * kmPerUnit > 0.5)) {
        this.localGroundKm = 0;
      }
      let elevKm = demKm;
      if (useCachedProbe && this.localGroundKm > elevKm) elevKm = this.localGroundKm;
      const solidKm = getLandmarkSolidElevationKm(ll.lat, ll.lon);
      if (solidKm > elevKm) elevKm = solidKm;
      let surfR = ellipR + elevKm * unitsPerKm;
      if (useCachedProbe) {
        // Over Google's 3D Earth (rooftops, bridges, real slopes) OR visible displaced SurfaceTileLayer
        // meshes, take the higher of DEM/landmark height and the live raycasted mesh surface.
        const pg = this.photoGround;
        if (pg && point.distanceToSquared(pg.at) < pg.reach * pg.reach) {
          surfR = Math.max(surfR, pg.r);
        } else {
          const tg = this.tileGround;
          if (tg && point.distanceToSquared(tg.at) < tg.reach * tg.reach) {
            surfR = Math.max(surfR, tg.r);
          }
        }
      }
      const finalElevKm = Math.max(0, (surfR - ellipR) * kmPerUnit);
      return { ellipR, surfR, elevKm: finalElevKm };
    }
    if (useCachedProbe) this.localGroundKm = 0;
    // The Moon and Mars: the real relief (DEM) the explorer draws, from height tiles already loaded
    if (relief) {
      const ll = bodyLocalToLatLon(b.name, d.x, d.y, d.z);
      const elevKm = groundHeightKm(b.name, ll.lat, ll.lon);
      return { ellipR, surfR: ellipR + elevKm * (b.radius / b.radiusKm), elevKm };
    }
    return { ellipR, surfR: ellipR, elevKm: 0 };
  }

  /**
   * Radius of a world's drawn surface in the direction of a point: the ellipsoid its surface mesh
   * is scaled to (equatorial radius across, polar radius along its spin axis), plus displaced terrain.
   */
  private surfaceRadius(b: BodyInfo, point: THREE.Vector3): number {
    return this.surfaceSample(b, point, true).surfR;
  }

  /** Keep the height tiles under and ahead of the jet loaded on worlds with real relief. */
  private reliefAsked = 0;
  private ensureRelief(b: BodyInfo, altKm: number): void {
    if (b.name === 'Earth') {
      // Zero external DEM network fetches when flying standalone 1:1 Procedural Everest!
      if (EverestProceduralRegion.current?.active) return;
      // Stream z=13 DEM around the jet and predictively ahead along velocity so steep ridges
      // (Everest, Grand Canyon, SF) are always loaded before the aircraft reaches them.
      if (altKm > 60) return;
      const now = performance.now();
      if (now - this.reliefAsked < 750) return;
      this.reliefAsked = now;
      const ll = this.earthLatLon();
      if (!ll) return;
      const targetZ = altKm < 12 ? 13 : altKm < 28 ? 12 : 11;
      const pad = altKm < 12 ? 0.08 : 0.22;
      void earthElevation.ensure(ll.lat - pad, ll.lon - pad, ll.lat + pad, ll.lon + pad, targetZ, -40);
      // Predictive DEM prefetch along velocity corridor (4-6 seconds ahead)
      if (this.flight.velocity.lengthSq() > 1e-16) {
        const aheadPos = this.getLookaheadPoint(1.0, this.lv4);
        const aheadLocal = aheadPos.applyMatrix4(this.m1.copy(b.bundle.surfaceMesh.matrixWorld).invert());
        const aheadLl = bodyLocalToLatLon('Earth', aheadLocal.x, aheadLocal.y, aheadLocal.z);
        const dLat = aheadLl.lat - ll.lat;
        let dLon = aheadLl.lon - ll.lon;
        if (dLon > 180) dLon -= 360;
        else if (dLon < -180) dLon += 360;
        void earthElevation.prefetchAlong(ll.lat, ll.lon, dLat, dLon, 6, Math.min(13, targetZ));
      }
      return;
    }
    if (altKm > 120) return;
    const src = elevationFor(b.name);
    if (!src) return;
    const now = performance.now();
    if (now - this.reliefAsked < 1000) return;
    this.reliefAsked = now;
    const mesh = b.bundle.surfaceMesh;
    const local = this.lv3.copy(this.flight.position).applyMatrix4(this.m1.copy(mesh.matrixWorld).invert());
    const ll = bodyLocalToLatLon(b.name, local.x, local.y, local.z);
    void src.ensure(ll.lat - 0.3, ll.lon - 0.3, ll.lat + 0.3, ll.lon + 0.3, 6);
  }
  private qSurf = new THREE.Quaternion();
  private vSurf = new THREE.Vector3();
  private localGroundKm = 0;
  private localGroundPos = new THREE.Vector3();
  private holdSpawnAglKm: number | null = null;
  private lastSurfR: number | null = null;
  private gpwsMode: 'none' | 'caution' | 'pull-up' = 'none';
  private gpwsTriggerSec = 0;
  private gpwsClearSec = 0;
  private terrainWarning = false;
  private lastGpwsRadioAt = 0;
  private lastFrameMs = 0;
  private lookaheadPos = new THREE.Vector3();

  /** A click inside the cockpit: operate a switch, destination display, or any MFD bezel tab. */
  private clickCockpit(cx: number, cy: number): boolean {
    if (this.flightCamera.state.interiorWeight < 0.55 || this.cutscene) return false;
    const r = this.dom?.getBoundingClientRect();
    if (!r) return false;
    const [nx, ny] = this.toSceneNdc(((cx - r.left) / r.width) * 2 - 1, -(((cy - r.top) / r.height) * 2 - 1));
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(nx, ny), this.overlayCamera);
    const a = this.controls?.pickExtended(ray);
    if (a) {
      switch (a.kind) {
        case 'gear':
          this.gearDown = !this.gearDown;
          break;
        case 'arm':
          this.abArmed = !this.abArmed;
          break;
        case 'row': {
          const list = this.destinations();
          const item = list.items[a.index + this.destScroll];
          if (item?.landmark) this.startLanding(item.landmark);
          else if (item?.world) this.setTarget(item.world);
          break;
        }
        case 'hud-brt':
          this.hudGlass?.setBrightness(a.brightness);
          break;
        case 'hud-declutter':
          this.hudGlass?.setDeclutter(a.declutter);
          break;
        case 'master-caution-reset':
          this.mfd.acknowledgeMasterCaution();
          break;
        case 'fbw-toggle':
          this.flight.setFbwMode(a.mode);
          break;
        case 'flap-toggle':
          this.flight.setFlapMode(a.mode);
          break;
        case 'ufc-key':
          break;
      }
      return true;
    }
    return this.mfdCount > 0 && this.mfd.handleRayClick(ray);
  }

  /** What the destination display lists: the landmarks of the world below when close, else the worlds. */
  private destinations(): { title: string; items: Array<{ row: DestinationRow; landmark?: Landmark; world?: string }> } {
    const t = this.telemetry;
    const near = this.bodyIndex.get(t.nearest);
    const lms = near && t.altKm < near.radiusKm * 2 ? landmarksFor(near.name) : [];
    if (near && lms.length) {
      return {
        title: `LAND · ${near.name.toUpperCase()}`,
        items: lms.map((lm) => ({ row: { label: lm.name, sub: lm.viewHeadingDeg !== undefined ? `HDG ${Math.round(lm.viewHeadingDeg)}` : '', active: this.landing?.id === lm.id }, landmark: lm })),
      };
    }
    return {
      title: 'WORLDS',
      items: this.bodyNames().map((n) => ({ row: { label: n, sub: n === this.target ? 'TARGET' : '', active: n === this.target }, world: n })),
    };
  }

  /**
   * How fast the stars should seem to stream past, for the observatory's travel motes (which
   * saturate at 420 units/s): nothing below ~3 km/s, full streaks towards light speed and beyond.
   */
  public perceivedVelocity(out: THREE.Vector3): THREE.Vector3 {
    const v = this.telemetry.speedMps;
    const k = v > 0 ? THREE.MathUtils.smoothstep(Math.log10(v), 3.5, 8.5) : 0;
    if (this.flight.velocity.lengthSq() === 0 || k === 0) return out.set(0, 0, 0);
    return out.copy(this.flight.velocity).normalize().multiplyScalar(420 * k);
  }

  /** Move the clock: the Sun swings across the sky (and the worlds move on in their orbits). */
  public shiftTime(hours: number): void {
    this.shiftHours?.(hours);
  }

  /** Auto (the world's climate) → clear → rain → snow → storm. */
  public cycleWeather(): void {
    const order: WeatherMode[] = ['auto', 'clear', 'rain', 'snow', 'storm'];
    this.weather.mode = order[(order.indexOf(this.weather.mode) + 1) % order.length];
  }

  /** Local solar time (hours) at the point under the jet: noon when the Sun is on the meridian. */
  private localSolarTime(b: BodyInfo, pos: THREE.Vector3): number {
    const pole = this.lv2.set(0, 1, 0).applyQuaternion(b.bundle.bodyGroup.quaternion);
    const u = this.lv3.subVectors(pos, b.center).normalize();
    const s = this.lv4.copy(b.center).negate().normalize();
    u.addScaledVector(pole, -u.dot(pole));
    s.addScaledVector(pole, -s.dot(pole));
    const ang = Math.atan2(pole.dot(new THREE.Vector3().crossVectors(s, u)), s.dot(u));
    return (((12 + THREE.MathUtils.radToDeg(ang) / 15) % 24) + 24) % 24;
  }

  /** Landmarks of the world the jet is near (the landing list). */
  public landmarksHere(): Landmark[] {
    const near = this.telemetry.nearest;
    return near && near !== 'Sun' ? landmarksFor(near) : [];
  }

  /** Currently targeted landing landmark while an autopilot landing hop is active. */
  public get landingTarget(): Landmark | null {
    return this.landing;
  }

  /** Notifies SolarSystemScene when a landmark is selected (e.g. toggling 1:1 Procedural Everest mode). */
  public onLandmarkSelected: ((lm: Landmark) => void) | null = null;
  /** Optional scene-wired scenic vantage jumper for the 1:1 Procedural Everest landmark. */
  public onEverestVantage: ((idx: number, hold?: boolean) => void) | null = null;
  /** Optional scene-wired comparison switch back to untouched original `earth-everest`. */
  public onEverestCompareOriginal: (() => void) | null = null;

  /** Instantly warp into scenic trimmed flight at a curated landmark (without autopilot landing hop). */
  public flyNowToLandmark(lm: Landmark): void {
    if (!this.bodyIndex.has(lm.body)) return;
    this.transit = null;
    this.hop = null;
    this.cutscene = null;
    this.landing = null;
    this.siteFix = null;
    this.landMenu = false;
    this.assist = true;
    this.onLandmarkSelected?.(lm);
    this.placeAtLandmark(lm);
    this.radio(
      lm.id === EVEREST_PROCEDURAL_ID
        ? '1:1 PROCEDURAL EVEREST · ZERO-API OPEN DEM ACTIVE'
        : `ARRIVED · ${lm.name.toUpperCase()}`,
      4.0,
    );
  }

  /** Instant deterministic jet/camera placement for scenic vantage presets & visual verification. */
  public teleportToPose(
    lat: number,
    lon: number,
    mslKm: number,
    headingDeg: number,
    pitchDeg = 0,
    speedMps = 200,
    holdFlight = false,
  ): boolean {
    const b = this.bodyIndex.get('Earth');
    if (!b) return false;
    this.transit = null;
    this.hop = null;
    this.cutscene = null;
    this.landing = null;
    this.siteFix = null;
    this.landMenu = false;
    this.hold = holdFlight;
    this.holdSpawnAglKm = null;

    const kmNear = b.radiusKm / b.radius;
    const [lx, ly, lz] = bodyLatLonToLocal('Earth', lat, lon);
    b.bundle.surfaceMesh.updateWorldMatrix(true, false);
    const surfSea = new THREE.Vector3(lx, ly, lz).applyMatrix4(b.bundle.surfaceMesh.matrixWorld);
    const up = surfSea.clone().sub(b.bundle.bodyGroup.position).normalize();
    const pos = surfSea.clone().addScaledVector(up, mslKm / kmNear);

    const pole = new THREE.Vector3(0, 1, 0).applyQuaternion(b.bundle.bodyGroup.quaternion);
    const north = pole.addScaledVector(up, -pole.dot(up)).normalize();
    const east = new THREE.Vector3().crossVectors(north, up).normalize();
    const hRad = THREE.MathUtils.degToRad(headingDeg);
    const pRad = THREE.MathUtils.degToRad(pitchDeg);
    const horizFwd = north.clone().multiplyScalar(Math.cos(hRad)).addScaledVector(east, Math.sin(hRad)).normalize();
    const fwd = horizFwd.clone().multiplyScalar(Math.cos(pRad)).addScaledVector(up, Math.sin(pRad)).normalize();

    this.flight.position.copy(pos);
    const spdUnits = speedMps * unitsPerMps(kmNear);
    this.flight.velocity.copy(fwd).multiplyScalar(spdUnits);
    this.flight.speed = spdUnits;
    this.m1.lookAt(new THREE.Vector3(), fwd, up);
    this.flight.quaternion.setFromRotationMatrix(this.m1);
    this.flight.rates.set(0, 0, 0);
    this.look.set(0, 0);
    this.vVertical.copy(up);
    this.flightCamera.resetToPose(this.flight.position, this.flight.quaternion, up);
    this.throttle = 0.68;
    // Clear exhaust smoke & wingtip/contrail ribbons so instant vantage jumps never stretch a streak across the sky
    this.vortex.clear();
    this.smoke.clear();
    for (const l of this.lastNozzleWorld) l.valid = false;
    this.lastAirshowValid = false;
    return true;
  }

  /** Engage the landing autopilot to a landmark on a world in the catalogue. */
  public startLanding(lm: Landmark): void {
    if (!this.bodyIndex.has(lm.body)) return;
    this.onLandmarkSelected?.(lm);
    this.transit = null;
    this.hop = null;
    this.cutscene = null;
    this.siteFix = null;
    this.landing = lm;
    this.landMenu = false;
    this.target = lm.body;
    this.assist = true;
    const lat = lm.vantageLat ?? lm.lat;
    const lon = lm.vantageLon ?? lm.lon;
    if (lm.body === 'Earth') {
      void earthElevation.ensure(lat - 0.03, lon - 0.03, lat + 0.03, lon + 0.03, 13, -100);
      void earthElevation.ensure(lat - 0.10, lon - 0.10, lat + 0.10, lon + 0.10, 10, -50);
    } else {
      void elevationFor(lm.body)?.ensure(lat - 0.15, lon - 0.15, lat + 0.15, lon + 0.15, 8);
    }
  }

  // ------------------------------------------------------------------ Earth travel

  /** Speed tier in Earth's air (see EarthTransit): 0 jet, 1 hypersonic, 2 scramjet. */
  public speedTier = 0;
  /** Where Transit (P) goes: a searched place or a landmark. */
  public earthDestination: { name: string; lat: number; lon: number } | null = null;
  /** Where the jet first came into Earth's air: "fly home" returns here. */
  public home: { name: string; lat: number; lon: number } | null = null;
  private transit: { plan: TransitPlan; from: [number, number, number]; to: [number, number, number]; name: string; t: number; last: THREE.Vector3 | null; lat: number; lon: number } | null = null;

  public cycleSpeedTier(): void {
    this.speedTier = (this.speedTier + 1) % SPEED_TIERS.length;
    const calls = ['Back to jet speeds', 'Hypersonic, Mach 6 available · watch the ground', 'Scramjet, Mach 25 available · the ground comes fast'];
    this.radio(calls[this.speedTier]);
  }

  /** A short radio call, shown as a subtitle for a few seconds. */
  public radio(text: string, seconds = 4.5): void {
    this.radioText = text;
    this.radioT = seconds;
  }

  /**
   * Which way W moves the nose. New to flight games: W up (like a game). Flown sims before: W down
   * (stick forward, nose down), the default. Remembered.
   */
  public setPitchPreference(wUp: boolean): void {
    this.invertPitch = wUp;
    try {
      localStorage.setItem(JetController.PITCH_KEY, wUp ? '1' : '0');
    } catch {
      /* private mode */
    }
  }

  /** The pitch question has not been answered yet. */
  private get pitchUnasked(): boolean {
    try {
      return localStorage.getItem(JetController.PITCH_KEY) === null;
    } catch {
      return false;
    }
  }

  public nextTimeOfDay(): void {
    const label = this.timePreset?.();
    if (label) this.radio(label, 3.5);
  }

  /** Hold the jet where it is (the fly page holds it until everything has loaded). */
  public hold = false;

  /** The airframe model has loaded. */
  public get aircraftReady(): boolean {
    return !!this.model?.airframe || this.fallbackAircraftReady;
  }

  /** A landmark or place to fly to by hand: shown as a marker, Z turns towards it. */
  public waypoint: { name: string; lat: number; lon: number; arrived: boolean } | null = null;

  public setWaypoint(name: string, lat: number, lon: number): void {
    this.waypoint = { name, lat, lon, arrived: false };
    this.earthDestination = { name, lat, lon };
    this.landMenu = false;
    const here = this.earthLatLon();
    const km = here ? Math.round(greatCircleKm(here.lat, here.lon, lat, lon)) : 0;
    this.radio(`Target set · ${name}${km ? ` · ${km.toLocaleString()} km` : ''} · Z turns to it`, 5);
  }

  public clearWaypoint(): void {
    if (this.waypoint && this.earthDestination?.name === this.waypoint.name) this.earthDestination = null;
    this.waypoint = null;
  }

  /**
   * Where to aim for the waypoint, as a point in the world. Close (under ~150 km) the place itself,
   * a little over the ground. Far away the straight line runs through the Earth (and beyond a
   * quarter of the globe it points backwards), so instead: a point 150 km ahead along the great
   * circle towards it, at the jet's own height, which sits on the horizon in the right heading.
   */
  private waypointWorld(nearest: BodyInfo, out: THREE.Vector3): THREE.Vector3 | null {
    const w = this.waypoint;
    if (!w || nearest.name !== 'Earth') return null;
    const here = this.earthLatLon();
    const mesh = nearest.bundle.surfaceMesh;
    if (here) {
      const distKm = greatCircleKm(here.lat, here.lon, w.lat, w.lon);
      if (distKm > 150) {
        const D = Math.PI / 180;
        const p1 = here.lat * D, l1 = here.lon * D, p2 = w.lat * D, dl = (w.lon - here.lon) * D;
        const brg = Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl));
        const d = 150 / 6371;
        const lat = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(brg));
        const lon = l1 + Math.atan2(Math.sin(brg) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(lat));
        const [x, y, z] = earthLocal('Earth', lat / D, lon / D);
        const altKm = Math.max(0.3, this.telemetry.altKm);
        return out.set(x, y, z).multiplyScalar(1 + altKm / 6378.137).applyMatrix4(mesh.matrixWorld);
      }
    }
    const [x, y, z] = earthLocal('Earth', w.lat, w.lon);
    return out.set(x, y, z).multiplyScalar(1 + 0.3 / 6378.137).applyMatrix4(mesh.matrixWorld);
  }

  public setEarthDestination(name: string, lat: number, lon: number): void {
    this.earthDestination = { name, lat, lon };
  }

  /** Transit to the destination set by search or a landmark (or home, when none is set). */
  public transitToDestination(): void {
    const d = this.earthDestination ?? this.home;
    if (d) this.startTransit(d.name, d.lat, d.lon);
  }

  public flyHome(): void {
    if (this.home) this.startTransit(this.home.name, this.home.lat, this.home.lon);
  }

  public cancelTransit(): void {
    this.transit = null;
  }

  /** The jet's latitude and longitude over Earth (geodetic), or null when Earth is not near. */
  private earthLatLon(): { lat: number; lon: number } | null {
    const b = this.bodyIndex.get('Earth');
    if (!b) return null;
    const local = this.lv3.copy(this.flight.position).applyMatrix4(this.m1.copy(b.bundle.surfaceMesh.matrixWorld).invert());
    return bodyLocalToLatLon('Earth', local.x, local.y, local.z);
  }

  /** Start a transit to a place on Earth: climb, cross at up to ~300,000 km/h, descend. */
  public startTransit(name: string, lat: number, lon: number): boolean {
    const b = this.bodyIndex.get('Earth');
    const here = this.earthLatLon();
    if (!b || !here) return false;
    this.cancelLanding();
    const kmNear = b.radiusKm / b.radius;
    const heightKm = (this.flight.position.distanceTo(b.center) - b.radius) * kmNear;
    // From far out (the Moon, orbit) the route starts under the jet, from its present height
    const distKm = greatCircleKm(here.lat, here.lon, lat, lon);
    const from = earthLocal('Earth', here.lat, here.lon);
    const to = earthLocal('Earth', lat, lon);
    const plan = planTransit(distKm, Math.min(heightKm, 400));
    // Hand over a safe height above the ground there
    plan.endKm = Math.max(plan.endKm, earthElevation.heightKm(lat, lon, 13) + 1.2);
    void earthElevation.ensure(lat - 0.2, lon - 0.2, lat + 0.2, lon + 0.2, 13, -60);
    this.transit = { plan, from, to, name, t: 0, last: null, lat, lon };
    this.radio(`Transit to ${name} · ${Math.round(distKm).toLocaleString('en-US')} km · climbing to ${Math.round(plan.cruiseKm)} km`);
    return true;
  }

  /** One frame of a transit (scripted: no physics). */
  private flyTransit(dt: number, input: FlightInput): void {
    const tr = this.transit!;
    const b = this.bodyIndex.get('Earth');
    if (!b) {
      this.transit = null;
      return;
    }
    // A firm pull on the stick takes the jet back (not in the first moments, so the key press that
    // started it does not end it)
    if (tr.t > 1.5 && (Math.abs(input.pitch) > 0.5 || Math.abs(input.roll) > 0.5)) {
      this.transit = null;
      const f = this.flight;
      const vMax = 600 * unitsPerMps(b.radiusKm / b.radius);
      if (f.velocity.length() > vMax) f.velocity.setLength(vMax);
      return;
    }
    tr.t += dt;
    // Re-evaluate destination & under-track elevation as high-res DEM tiles stream in
    const destGroundKm = Math.max(
      earthElevation.heightKm(tr.lat, tr.lon, 13),
      getLandmarkSolidElevationKm(tr.lat, tr.lon),
    );
    tr.plan.endKm = Math.max(tr.plan.endKm, destGroundKm + 1.0);
    const { along, heightKm: plannedKm, done } = transitAt(tr.plan, tr.t);
    const dir = slerpUnit(tr.from, tr.to, along);
    const curLl = bodyLocalToLatLon('Earth', dir[0], dir[1], dir[2]);
    const trackGroundKm = earthElevation.heightKm(curLl.lat, curLl.lon, 11);
    const heightKm = Math.max(plannedKm, trackGroundKm + 0.5);
    const r = 1 + heightKm / b.radiusKm;
    const mesh = b.bundle.surfaceMesh;
    mesh.updateWorldMatrix(true, false);
    const pos = this.lv4.set(dir[0] * r, dir[1] * r, dir[2] * r).applyMatrix4(mesh.matrixWorld);
    const f = this.flight;
    const vel = tr.last ? pos.clone().sub(tr.last).divideScalar(Math.max(dt, 1e-4)) : new THREE.Vector3();
    tr.last = (tr.last ?? new THREE.Vector3()).copy(pos);
    f.position.copy(pos);
    if (vel.lengthSq() > 0) f.velocity.copy(vel);
    const up = this.lv2.subVectors(pos, b.center).normalize();
    if (vel.lengthSq() > 1e-16) {
      this.m1.lookAt(new THREE.Vector3(), vel.clone().normalize(), up);
      this.q1.setFromRotationMatrix(this.m1);
      f.quaternion.slerp(this.q1, 1 - Math.exp(-4 * dt));
    }
    f.rates.set(0, 0, 0);
    input.pitch = input.roll = input.yaw = 0;
    input.boost = along > 0.05 && along < 0.95;
    this.scripted = true;
    this.telemetry.transitKm = (1 - along) * tr.plan.distanceKm;
    if (done) {
      // Hand back level, at jet speed, flying on along the route
      const kmNear = b.radiusKm / b.radius;
      const fwd = f.velocity.lengthSq() > 0 ? f.velocity.clone().normalize() : f.forward(new THREE.Vector3());
      fwd.addScaledVector(up, -fwd.dot(up)).normalize();
      f.velocity.copy(fwd).multiplyScalar(0.26 / kmNear);
      this.m1.lookAt(new THREE.Vector3(), fwd, up);
      f.quaternion.setFromRotationMatrix(this.m1);
      this.throttle = Math.max(this.throttle, 0.55);
      this.speedTier = 0;
      if (this.earthDestination && this.earthDestination.name === tr.name) this.earthDestination = null;
      this.radio(`Over ${tr.name} · ${Math.round(tr.plan.endKm * 1000).toLocaleString('en-US')} m · you have control`);
      this.transit = null;
    }
  }

  public cancelLanding(): void {
    this.landing = null;
    this.hop = null;
    this.cutscene = null;
    this.scripted = false;
    this.fade = 0;
    this.siteFix = null;
  }

  /** Where a landmark is now (world render units) and the local up there. */
  private landmarkFrame(lm: Landmark, outSite: THREE.Vector3, outUp: THREE.Vector3): BodyInfo | null {
    const b = this.bodyIndex.get(lm.body);
    if (!b) return null;
    b.bundle.surfaceMesh.updateWorldMatrix(true, true);
    const lat = lm.vantageLat ?? lm.lat;
    const lon = lm.vantageLon ?? lm.lon;
    const [x, y, z] = bodyLatLonToLocal(lm.body, lat, lon);
    outSite.set(x, y, z).applyMatrix4(b.bundle.surfaceMesh.matrixWorld);
    outUp.subVectors(outSite, b.bundle.bodyGroup.position).normalize();
    return b;
  }

  /** Start cleanly above a landmark in trimmed level cruise (near 0 m/min VS), facing its view. */
  private placeAtLandmark(lm: Landmark): void {
    const site = new THREE.Vector3();
    const up = new THREE.Vector3();
    const b = this.landmarkFrame(lm, site, up);
    if (!b) return;
    const kmNear = b.radiusKm / b.radius;
    const lat = lm.vantageLat ?? lm.lat;
    const lon = lm.vantageLon ?? lm.lon;
    const pole = new THREE.Vector3(0, 1, 0).applyQuaternion(b.bundle.bodyGroup.quaternion);
    const north = pole.addScaledVector(up, -pole.dot(up)).normalize();
    const east = new THREE.Vector3().crossVectors(north, up).normalize();
    const h = THREE.MathUtils.degToRad(lm.viewHeadingDeg ?? 0);
    const fwd = north.clone().multiplyScalar(Math.cos(h)).addScaledVector(east, Math.sin(h)).normalize();

    let groundMslKm = 0;
    if (lm.body === 'Earth') {
      if (lm.id === EVEREST_PROCEDURAL_ID) {
        const procKm = EverestProceduralRegion.activeElevationKm(lat, lon) ?? 5.611;
        site.addScaledVector(up, procKm / kmNear);
        groundMslKm = procKm;
        this.localGroundKm = procKm;
        this.localGroundPos.copy(site);
      } else {
        // Immediately warm high-res DEM around and ahead of the landmark so mountain peaks resolve fast
        void earthElevation.ensure(lat - 0.14, lon - 0.14, lat + 0.14, lon + 0.14, 13, -100);
        const solidKm = Math.max(getLandmarkSolidElevationKm(lat, lon), getLandmarkSolidElevationKm(lm.lat, lm.lon) * 0.85);
        const rawDemKm = earthElevation.heightKm(lat, lon, 13);
        // For colossal mountains (Everest 8,849 m, Matterhorn, Mont Blanc, Fuji, Kilimanjaro), spawn
        // cleanly at the scenic ridge approach (looking UP/ACROSS the giant summit massif) rather than
        // forcing the jet far above the peak, so you feel the authentic 1:1 monumental scale!
        const isMonumentalPeak = (lm.viewPitchDeg ?? 0) >= 12 && (lm.viewAltitudeKm ?? 0) >= 2.5;
        let demKm = rawDemKm;
        if (!isMonumentalPeak) {
          // Sample 0.5 km and 1.5 km ahead along heading so urban/canyon obstacles are cleared
          const cosLat = Math.max(0.15, Math.cos(THREE.MathUtils.degToRad(lat)));
          for (const distKm of [0.5, 1.5]) {
            const aLat = lat + (distKm * Math.cos(h)) / 111.32;
            const aLon = lon + (distKm * Math.sin(h)) / (111.32 * cosLat);
            demKm = Math.max(demKm, earthElevation.heightKm(aLat, aLon, 13), getLandmarkSolidElevationKm(aLat, aLon));
          }
        }
        const elevKm = Math.max(demKm, isMonumentalPeak ? getLandmarkSolidElevationKm(lat, lon) : solidKm);
        site.addScaledVector(up, elevKm / kmNear);
        const g = this.drawnGround(b, site, up);
        const extraUnits = g !== null ? Math.max(g, -0.08 / kmNear) : 0;
        site.addScaledVector(up, extraUnits);
        groundMslKm = Math.max(solidKm, elevKm + extraUnits * kmNear);
        // Only cache raw ground DEM (never a skyscraper/bridge spire rooftop) as a short-range fallback
        this.localGroundKm = rawDemKm;
        this.localGroundPos.copy(site);
      }
    } else {
      // Real relief (Moon, Mars): stand on the drawn ground, not the bare sphere
      groundMslKm = groundHeightKm(lm.body, lat, lon);
      site.addScaledVector(up, groundMslKm / kmNear);
      this.localGroundKm = 0;
    }

    const startAglKm = Math.max(0.35, (lm.vantageAltKm ?? 0.05) + 0.25);
    this.holdSpawnAglKm = startAglKm;
    this.flight.position.copy(site).addScaledVector(up, startAglKm / kmNear);

    // Spawn in stable level cruise (purely horizontal velocity -> VS = 0 m/min) with subtle ~1.8°
    // positive AoA trim so 1G aerodynamic lift balances weight immediately without uncommanded climb.
    const spawnMslKm = groundMslKm + startAglKm;
    const spawnAir = AIR[b.name];
    const spawnRho = spawnAir
      ? airDensity(spawnMslKm, spawnAir.scaleHeightKm, spawnAir.topKm, spawnAir.surfaceDensity)
      : 0;
    const cruiseMps = spawnRho > 0.02
      ? THREE.MathUtils.clamp(195 / Math.sqrt(Math.max(0.30, spawnRho)), 185, 255)
      : 195;
    const trimAoA = spawnRho > 0.02 ? THREE.MathUtils.clamp(0.028 / Math.sqrt(Math.max(0.35, spawnRho)), 0.022, 0.052) : 0;
    const noseDir = fwd.clone().addScaledVector(up, Math.sin(trimAoA)).normalize();
    this.m1.lookAt(new THREE.Vector3(), noseDir, up);
    this.flight.quaternion.setFromRotationMatrix(this.m1);
    this.flight.rates.set(0, 0, 0);
    this.vVertical.copy(up);
    this.flightCamera.resetToPose(this.flight.position, this.flight.quaternion, up);
    this.flight.speed = cruiseMps * unitsPerMps(kmNear);
    this.flight.velocity.copy(fwd).multiplyScalar(this.flight.speed);
    this.flight.resetEnvelopePeaks();
    this.velocityWorld.copy(this.flight.velocity);
    this.throttle = spawnRho > 0.02 ? THREE.MathUtils.clamp(0.66 + (1 - Math.min(1, spawnRho)) * 0.14, 0.66, 0.80) : 0.62;
    this.anchor = b;
    this.anchorPrev.copy(b.center);
    this.target = b.name === 'Earth' ? 'Moon' : b.name;
  }

  /**
   * The landing autopilot, in two acts.
   *
   * The hop: from wherever you are, a fast ballistic arc round the world to a point a few km out
   * from the landmark, in 8 to 22 seconds depending on the distance (high above the air, where
   * nothing holds it back). The jet follows the arc nose-first; the camera stays with it.
   *
   * The landing: a cinematic wingman tracking shot following the jet down the glide slope toward
   * the landmark, flaring over the vantage point and smoothly handing over to the surface view.
   */
  private flyLanding(dt: number, input: FlightInput): void {
    const lm = this.landing;
    if (!lm) return;
    // The pilot takes the stick: hand control back (not during the cutscene: it is already landing)
    if (!this.cutscene && (Math.abs(input.pitch) > 0.35 || Math.abs(input.roll) > 0.35)) {
      this.cancelLanding();
      return;
    }
    const site = this.lv1;
    const up = this.lv2;
    const b = this.landmarkFrame(lm, site, up);
    if (!b) {
      this.cancelLanding();
      return;
    }
    const f = this.flight;
    const kmNear = b.radiusKm / b.radius;
    const lat = lm.vantageLat ?? lm.lat;
    const lon = lm.vantageLon ?? lm.lon;
    // The real ground under the landmark
    if (lm.body === 'Earth') {
      site.addScaledVector(up, earthElevation.heightKm(lat, lon, 12) / kmNear);
      const g = this.drawnGround(b, site, up);
      if (g !== null) {
        const clampedG = Math.max(g, -0.08 / kmNear);
        this.siteFix = this.siteFix === null ? clampedG : this.siteFix + (clampedG - this.siteFix) * Math.min(1, dt * 3);
      }
      site.addScaledVector(up, this.siteFix ?? 0);
      void earthElevation.ensure(lat - 0.05, lon - 0.05, lat + 0.05, lon + 0.05, 12);
    } else {
      site.addScaledVector(up, groundHeightKm(lm.body, lat, lon) / kmNear);
      void elevationFor(lm.body)?.ensure(lat - 0.1, lon - 0.1, lat + 0.1, lon + 0.1, 8);
    }
    input.pitch = input.roll = input.yaw = 0;
    this.gearDown = true;

    // Where the final approach begins: aligned with the landmark's viewing direction so the landmark is dead ahead
    if (!this.hop && !this.cutscene) {
      const rel = this.lv3.subVectors(f.position, site);
      const horiz = rel.clone().addScaledVector(up, -rel.dot(up));
      const horizKm = horiz.length() * kmNear;
      let back: THREE.Vector3;
      if (lm.viewHeadingDeg !== undefined) {
        const pole = new THREE.Vector3(0, 1, 0).applyQuaternion(b.bundle.bodyGroup.quaternion);
        const north = pole.addScaledVector(up, -pole.dot(up)).normalize();
        const east = new THREE.Vector3().crossVectors(north, up).normalize();
        const h = THREE.MathUtils.degToRad(lm.viewHeadingDeg);
        const viewFwd = north.multiplyScalar(Math.cos(h)).addScaledVector(east, Math.sin(h)).normalize();
        back = viewFwd.negate();
      } else {
        back = horizKm > 0.01 ? horiz.normalize() : new THREE.Vector3().crossVectors(up, new THREE.Vector3(0, 1, 0)).normalize();
      }
      const centre = b.center.clone();
      const startR = f.position.distanceTo(centre);
      this.hop = {
        t: 0,
        T: horizKm < 12 ? 0 : THREE.MathUtils.clamp(6 + 2.5 * Math.log10(1 + horizKm / 100), 6, 12),
        startDir: f.position.clone().sub(centre).normalize(),
        startR,
        back: back.clone(),
        peak: Math.min(600, horizKm * 0.18) / kmNear,
        last: f.position.clone(),
      };
    }
    const hop = this.hop!;
    const approach = site.clone().addScaledVector(hop.back, 2.6 / kmNear).addScaledVector(up, 0.55 / kmNear);

    if (hop && hop.T > 0 && hop.t < hop.T) {
      // --- Act one: the hop
      hop.t = Math.min(hop.T, hop.t + dt);
      const x = THREE.MathUtils.smoothstep(hop.t / hop.T, 0, 1);
      const centre = b.center;
      const endDir = approach.clone().sub(centre).normalize();
      const endR = approach.distanceTo(centre);
      const dir = new THREE.Vector3().copy(hop.startDir);
      const angle = hop.startDir.angleTo(endDir);
      if (angle > 1e-6) {
        const axis = new THREE.Vector3().crossVectors(hop.startDir, endDir).normalize();
        dir.applyAxisAngle(axis, angle * x);
      } else dir.copy(endDir);
      const rad = THREE.MathUtils.lerp(hop.startR, endR, x) + hop.peak * Math.sin(Math.PI * x);
      const pos = centre.clone().addScaledVector(dir, rad);
      const vel = pos.clone().sub(hop.last).divideScalar(Math.max(dt, 1e-4));
      hop.last.copy(pos);
      f.position.copy(pos);
      f.velocity.copy(vel);
      if (vel.lengthSq() > 1e-12) {
        this.m1.lookAt(new THREE.Vector3(), vel.clone().normalize(), dir);
        this.q1.setFromRotationMatrix(this.m1);
        f.quaternion.slerp(this.q1, 1 - Math.exp(-6 * dt));
      }
      f.rates.set(0, 0, 0);
      input.boost = this.abArmed;
      input.throttle = this.throttle = 1;
      this.scripted = true;
      this.telemetry.landingDistKm = approach.distanceTo(f.position) * kmNear + 2.6;
      if (hop.t >= hop.T) this.beginCutscene(b, site, up, kmNear);
      return;
    }
    if (!this.cutscene) this.beginCutscene(b, site, up, kmNear);
    this.flyCutscene(dt, input, b, site, up, kmNear);
  }

  private hop: { t: number; T: number; startDir: THREE.Vector3; startR: number; back: THREE.Vector3; peak: number; last: THREE.Vector3 } | null = null;
  private cutscene: {
    t: number; from: THREE.Vector3; back: THREE.Vector3; side: THREE.Vector3; startAltKm: number; startOutKm: number;
    viewBefore: JetView; touched: boolean; hold?: number;
  } | null = null;
  /** Set by the scene: whether the ground near the camera has finished streaming (tiles, heights). */
  public groundReady: (() => boolean) | null = null;
  /** The jet is being flown by the autopilot's script (the physics step is skipped). */
  private scripted = false;
  /** 0..1 fade to black at the end of the landing cutscene. */
  public fade = 0;

  private beginCutscene(b: BodyInfo, site: THREE.Vector3, up: THREE.Vector3, kmNear: number): void {
    const lm = this.landing;
    const rel = this.flight.position.clone().sub(site);
    const altKm = rel.dot(up) * kmNear;
    const horiz = rel.clone().addScaledVector(up, -rel.dot(up));
    const outKm = Math.max(1.4, Math.min(horiz.length() * kmNear, 3.2));
    let back = this.hop?.back.clone();
    if (!back && lm?.viewHeadingDeg !== undefined) {
      const pole = new THREE.Vector3(0, 1, 0).applyQuaternion(b.bundle.bodyGroup.quaternion);
      const north = pole.addScaledVector(up, -pole.dot(up)).normalize();
      const east = new THREE.Vector3().crossVectors(north, up).normalize();
      const h = THREE.MathUtils.degToRad(lm.viewHeadingDeg);
      back = north.multiplyScalar(Math.cos(h)).addScaledVector(east, Math.sin(h)).normalize().negate();
    }
    if (!back) back = horiz.lengthSq() > 1e-14 ? horiz.normalize() : new THREE.Vector3(1, 0, 0);
    const side = new THREE.Vector3().crossVectors(up, back).normalize();
    this.cutscene = {
      t: 0, from: this.flight.position.clone(), back, side,
      startAltKm: Math.max(0.32, Math.min(altKm, 0.75)),
      startOutKm: outKm,
      viewBefore: this.view, touched: false,
    };
    void kmNear;
  }

  /** Act two: down the glide slope, flare over the landmark vantage point, and hand over to SurfaceObserver. */
  private flyCutscene(dt: number, input: FlightInput, b: BodyInfo, site: THREE.Vector3, up: THREE.Vector3, kmNear: number): void {
    const c = this.cutscene!;
    const f = this.flight;
    const lm = this.landing!;
    const groundReady = !this.groundReady || this.groundReady();
    if (c.t > 0 || groundReady || (c.hold = (c.hold ?? 0) + dt) > 1.8) c.t += dt;
    const APPROACH = 4.2;
    const ROLL = 1.4;
    const endAltKm = lm.body === 'Earth' ? Math.max(0.045, lm.vantageAltKm ?? 0.045) : 0.005;
    let outKm: number;
    let altKm: number;
    if (c.t < APPROACH) {
      const x = THREE.MathUtils.smoothstep(c.t / APPROACH, 0, 1);
      outKm = c.startOutKm * (1 - x);
      altKm = endAltKm + (c.startAltKm - endAltKm) * Math.pow(1 - x, 1.5);
    } else {
      const y = Math.min(1, (c.t - APPROACH) / ROLL);
      outKm = -0.06 * (1 - Math.pow(1 - y, 2));
      altKm = endAltKm;
      if (!c.touched) {
        c.touched = true;
        for (let k = 0; k < 12; k++) {
          const p = f.position.clone().addScaledVector(c.side, ((k % 2) * 2 - 1) * 0.002 / kmNear).addScaledVector(c.back, (Math.random() * 0.01) / kmNear);
          this.smoke.emit(p, 2 + Math.random() * 2, 4, 2.5, 0.55);
        }
        this.shake = Math.max(this.shake, 0.45);
      }
    }
    const pos = site.clone().addScaledVector(c.back, outKm / kmNear).addScaledVector(up, altKm / kmNear);
    const vel = pos.clone().sub(f.position).divideScalar(Math.max(dt, 1e-4));
    f.position.copy(pos);
    f.velocity.copy(vel);
    const fwd = c.back.clone().negate();
    const flare = c.t < APPROACH ? THREE.MathUtils.smoothstep(c.t, APPROACH - 2.0, APPROACH) : Math.max(0, 1 - (c.t - APPROACH) * 1.5);
    const pitch = (3 + 6 * flare) * (Math.PI / 180);
    const nose = fwd.clone().multiplyScalar(Math.cos(pitch)).addScaledVector(up, Math.sin(pitch)).normalize();
    this.m1.lookAt(new THREE.Vector3(), nose, up);
    this.q1.setFromRotationMatrix(this.m1);
    f.quaternion.slerp(this.q1, 1 - Math.exp(-6 * dt));
    f.rates.set(0, 0, 0);
    input.boost = false;
    input.throttle = this.throttle = c.t < APPROACH ? 0.35 : 0.08;
    this.scripted = true;
    this.telemetry.landingDistKm = Math.max(0, outKm);
    this.fade = THREE.MathUtils.clamp((c.t - (APPROACH + ROLL - 0.8)) / 0.8, 0, 1);
    if (c.t >= APPROACH + ROLL + 0.1) {
      this.landing = null;
      this.hop = null;
      this.cutscene = null;
      this.scripted = false;
      this.fade = 0;
      this.siteFix = null;
      this.landRequest?.(lm);
    }
    void b;
  }

  /**
   * The cutscene camera: a cinematic wingman tracking view behind and slightly beside/above the
   * jet with a natural 55° FOV, looking past the airframe at the landmark ahead. Never drops FOV
   * to 1.2° (which frustum-culled 3D tiles and broke GoPro mode) and never goes below terrain.
   */
  private placeCutsceneCamera(camera: THREE.PerspectiveCamera): boolean {
    const c = this.cutscene;
    const lm = this.landing;
    if (!c || !lm) return false;
    const site = this.lv1;
    const up = this.lv2;
    const b = this.landmarkFrame(lm, site, up);
    if (!b) return false;
    const kmNear = b.radiusKm / b.radius;
    const progress = THREE.MathUtils.clamp(c.t / 5.6, 0, 1);
    const sideOffsetKm = 0.008 * (1 - 0.65 * progress);
    const backOffsetKm = 0.024 * (1 - 0.25 * progress);
    const upOffsetKm = 0.0055;
    const cam = this.flight.position
      .clone()
      .addScaledVector(c.back, backOffsetKm / kmNear)
      .addScaledVector(c.side, sideOffsetKm / kmNear)
      .addScaledVector(up, upOffsetKm / kmNear);
    const fwd = c.back.clone().negate();
    const lookTarget = this.flight.position
      .clone()
      .addScaledVector(fwd, 0.085 / kmNear)
      .addScaledVector(up, -0.003 / kmNear);
    camera.position.copy(cam);
    camera.up.copy(up);
    camera.lookAt(lookTarget);
    camera.fov = 60;
    return true;
  }

  /** Offsets (render units, along up) from the height data to the ground as drawn, for the landing. */
  private siteFix: number | null = null;
  private groundRay = new THREE.Raycaster();

  /**
   * Where the drawn ground is under a point: the offset along `up` (render units) from the point to
   * the finest visible terrain tile below or above it, or null where no tile is drawn.
   */
  private drawnGround(b: BodyInfo, at: THREE.Vector3, up: THREE.Vector3): number | null {
    const kmNear = b.radiusKm / b.radius;
    const photo = b.name === 'Earth' ? PhotorealEarth.current?.raycastTarget() ?? null : null;
    const tiles: THREE.Object3D[] = [];
    if (photo) {
      const maxRUnits = 0.8 / kmNear;
      const maxHorizUnits = 0.5 / kmNear;
      photo.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh || !m.geometry) return;
        if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
        const bs = m.geometry.boundingSphere!;
        const rUnits = bs.radius * m.matrixWorld.getMaxScaleOnAxis();
        if (rUnits > maxRUnits) return;
        const c = bs.center.clone().applyMatrix4(m.matrixWorld);
        if (c.distanceTo(at) <= rUnits + maxHorizUnits) tiles.push(m);
      });
    } else {
      b.bundle.surfaceMesh.traverse((o) => {
        if (o.name.startsWith('tile_') && o.visible && o.parent?.visible !== false) tiles.push(o);
      });
    }
    if (tiles.length === 0) return null;
    this.groundRay.set(at.clone().addScaledVector(up, 15 / kmNear), up.clone().negate());
    this.groundRay.far = 30 / kmNear;
    const zOf = (o: THREE.Object3D): number => Number(o.name.slice(5).split('/')[0]);
    const hit = this.groundRay.intersectObjects(tiles, false).sort((p, q) => zOf(q.object) - zOf(p.object))[0];
    return hit ? hit.point.sub(at).dot(up) : null;
  }

  /** The drawn ground under the jet on Google's 3D Earth: its distance from Earth's centre (render units). */
  private photoGround: { r: number; at: THREE.Vector3; reach: number } | null = null;
  /** The drawn ground under the jet on displaced SurfaceTileLayer meshes (when Google 3D Earth is absent). */
  private tileGround: { r: number; at: THREE.Vector3; reach: number } | null = null;
  /** Google's ground minus the height data's under the jet, km (null until measured). */
  public tileGroundOffsetKm: number | null = null;
  private photoProbeTick = 0;
  private photoRay = new THREE.Raycaster();
  private pv1 = new THREE.Vector3();
  private pv2 = new THREE.Vector3();
  private pv3 = new THREE.Vector3();
  private pv4 = new THREE.Vector3();
  private pnm = new THREE.Matrix3();

  /**
   * Solid ground on Earth: raycasts Google 3D Tiles when active, OR visible displaced
   * SurfaceTileLayer `tile_*` meshes when Google 3D Tiles are absent, so collision and AGL
   * always match the rendered mountain/city mesh to the metre.
   */
  private probePhotoGround(b: BodyInfo, dt: number): void {
    const f = this.flight;
    const kmNear = b.radiusKm / b.radius;
    if (b.name === 'Earth' && EverestProceduralRegion.current?.active) {
      // Zero-API 1:1 Procedural Everest owns the ground via exact baked DEM in surfaceSample()
      this.photoGround = null;
      this.tileGround = null;
      PhotorealEarth.current?.setGroundProbe(null);
      PhotorealEarth.current?.setLookahead(null);
      PhotorealEarth.current?.setSurround(null);
      return;
    }
    const target = b.name === 'Earth' && !this.scripted ? PhotorealEarth.current?.raycastTarget() ?? null : null;
    const rough = f.position.distanceTo(b.center) - b.radius;
    const constrained = perf.tier === 'low' || perf.scale < 0.72;
    const photo = PhotorealEarth.current;
    if (photo && b.name === 'Earth') {
      if (rough * kmNear < 80 && !this.scripted) {
        const speedKmS = f.velocity.length() * kmNear;
        const lead = THREE.MathUtils.clamp(22 / Math.max(speedKmS, 0.05), 1.5, 5.0);
        // Predictive input-steered turn curvature: anticipates pilot bank + yaw turns so the
        // tiles along the curved turn arc stream in BEFORE the nose finishes swinging!
        const upNow = this.pv1.subVectors(f.position, b.center).normalize();
        const rightNow = this.pv2.set(1, 0, 0).applyQuaternion(f.quaternion);
        const bodyUpNow = this.pv3.set(0, 1, 0).applyQuaternion(f.quaternion);
        const bankRad = Math.atan2(rightNow.dot(upNow), bodyUpNow.dot(upNow));
        const speedMpsNow = Math.max(55, speedKmS * 1000);
        // Right bank (bankRad < 0) curves clockwise (-up rotation); +yaw input also turns right
        const predTurnRateRadS =
          THREE.MathUtils.clamp((9.80665 * Math.tan(THREE.MathUtils.clamp(bankRad, -1.1, 1.1))) / speedMpsNow, -0.38, 0.38) -
          this.lastInput.roll * 0.16 -
          this.lastInput.yaw * 0.12;
        photo.setLookahead(f.position, f.velocity, b.center, lead, predTurnRateRadS);
        if (rough * kmNear < (constrained ? 22 : 48)) {
          photo.setSurround(f.position, b.center);
        } else {
          photo.setSurround(null);
        }
      } else {
        photo.setLookahead(null);
        photo.setSurround(null);
      }
    }
    if (!target) {
      this.photoGround = null;
      if (b.name === 'Earth') PhotorealEarth.current?.setGroundProbe(null);
      // Fallback: raycast visible displaced SurfaceTileLayer `tile_*` meshes on Earth
      if (b.name !== 'Earth' || this.scripted || rough * kmNear > 18) {
        this.tileGround = null;
        return;
      }
      if (this.photoProbeTick++ % (constrained ? 6 : 3) !== 0) return;
      const tileMeshes: THREE.Object3D[] = [];
      b.bundle.surfaceMesh.traverse((o) => {
        if (o.name.startsWith('tile_') && o.visible && o.parent?.visible !== false) tileMeshes.push(o);
      });
      if (tileMeshes.length === 0) {
        this.tileGround = null;
        return;
      }
      const up = this.pv1.subVectors(f.position, b.center).normalize();
      const fromKm = 12;
      const ray = this.photoRay;
      (ray as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = false;
      ray.set(this.pv2.copy(f.position).addScaledVector(up, fromKm / kmNear), this.pv3.copy(up).negate());
      ray.far = (fromKm + 14) / kmNear;
      const zOf = (o: THREE.Object3D): number => Number(o.name.slice(5).split('/')[0]) || 0;
      const hits = ray.intersectObjects(tileMeshes, false);
      if (hits.length > 0) {
        hits.sort((p, q) => zOf(q.object) - zOf(p.object));
        const best = hits[0];
        const hitR = best.point.distanceTo(b.center);
        // Sanity check: terrain sits between -0.5 km and +10.5 km relative to mean Earth radius
        const elevCheckKm = (hitR - b.radius) * kmNear;
        if (elevCheckKm >= -0.5 && elevCheckKm <= 10.5) {
          const at = this.tileGround?.at ?? new THREE.Vector3();
          at.copy(f.position);
          const reach = Math.max(0.08 / kmNear, f.velocity.length() * 0.35);
          this.tileGround = { r: hitR, at, reach };
        }
      } else {
        this.tileGround = null;
      }
      return;
    }
    this.tileGround = null;
    if (rough * kmNear > 13) {
      this.photoGround = null;
      PhotorealEarth.current?.setGroundProbe(null);
      return;
    }
    // The ground straight under the jet is off the bottom of the screen: keep it loaded
    PhotorealEarth.current?.setGroundProbe(f.position, b.center);
    if (this.photoProbeTick++ % (constrained ? 6 : 3) !== 0) return;
    const up = this.pv1.subVectors(f.position, b.center).normalize();
    const ray = this.photoRay;
    (ray as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;

    // Down: from 9 km above the jet to 14 km below, so high-altitude mountain passes (7-12 km MSL
    // over the Himalayas / Everest) never drop out of raycast range and cause AGL jumps.
    const fromKm = 9;
    ray.set(this.pv2.copy(f.position).addScaledVector(up, fromKm / kmNear), this.pv3.copy(up).negate());
    ray.far = (fromKm + 14) / kmNear;
    const down = ray.intersectObject(target, true)[0];
    if (down) {
      const at = this.photoGround?.at ?? new THREE.Vector3();
      at.copy(f.position);
      // Good for the next few frames of travel, and at least 60 m around
      const reach = Math.max(0.06 / kmNear, f.velocity.length() * 0.3);
      this.photoGround = { r: down.point.distanceTo(b.center), at, reach };
      // The tiles' ground against the height data's, here (the procedural terrain sits just under
      // the tiles by this: see ProceduralTerrain.setTileOffset). Open ground only: over a town the
      // ray meets roofs, so the lowest of the recent readings is kept
      const ll = this.earthLatLon();
      if (ll) {
        const [sx, sy, sz] = bodyLatLonToLocal('Earth', ll.lat, ll.lon);
        const seaR = this.lv3.set(sx, sy, sz).applyMatrix4(b.bundle.surfaceMesh.matrixWorld).distanceTo(b.center);
        const dem = groundHeightKm('Earth', ll.lat, ll.lon, 13);
        if (dem > 0) {
          const off = (this.photoGround.r - seaR) * kmNear - dem;
          this.tileGroundOffsetKm = this.tileGroundOffsetKm === null ? off : Math.min(off, this.tileGroundOffsetKm + 0.0005);
        }
      }
    } else {
      this.photoGround = null;
    }

    // Ahead: what the jet reaches in the next ~0.15 s (and at least 12 m)
    const speed = f.velocity.length();
    if (speed < 1e-12) return;
    const dir = this.pv2.copy(f.velocity).divideScalar(speed);
    const look = Math.max(0.012 / kmNear, speed * Math.max(0.15, dt * 5));
    ray.set(f.position, dir);
    ray.far = look;
    const wall = ray.intersectObject(target, true)[0];
    if (!wall || !wall.face) return;
    const n = this.pv4.copy(wall.face.normal).applyMatrix3(this.pnm.getNormalMatrix(wall.object.matrixWorld)).normalize();
    if (n.dot(dir) > 0) n.negate();
    // Level ground met at a shallow angle is the down ray's business (a landing, a low pass)
    if (n.dot(up) > 0.8) return;
    const into = f.velocity.dot(n);
    if (into >= 0) return;
    // A slope (a hillside, a tree crown, the edge of a roof): the jet slides over it, its speed
    // into the slope taken away, no bounce and no kick to the nose. Treating every slope as a wall
    // threw the jet back up whenever it skimmed the ground over woods or rooftops
    if (n.dot(up) > 0.35) {
      f.velocity.addScaledVector(n, -into);
      f.speed = f.velocity.length();
      this.shake = Math.min(0.6, this.shake + 0.08);
      return;
    }
    f.velocity.addScaledVector(n, -1.35 * into).multiplyScalar(0.8);
    f.speed = f.velocity.length();
    // Nose away from the wall, and a hard knock
    f.rates.x = Math.max(f.rates.x, 0.9);
    this.shake = Math.min(1.8, this.shake + 1);
  }

  private lv1 = new THREE.Vector3();
  private lv2 = new THREE.Vector3();
  private lv3 = new THREE.Vector3();
  private lv4 = new THREE.Vector3();

  private readInput(dt: number): FlightInput {
    const k = this.keys;
    const axis = (neg: boolean, pos: boolean): number => (pos ? 1 : 0) - (neg ? 1 : 0);
    let kbdPitchRaw = axis(k.has('w') || k.has('arrowup'), k.has('s') || k.has('arrowdown'));
    // invertPitch ("W nose up" vs "W nose down") applies STRICTLY to keyboard pitch — never
    // flips mouse drag, touch stick, or gamepad!
    if (this.invertPitch) kbdPitchRaw = -kbdPitchRaw;
    const kbdRollRaw = axis(k.has('a') || k.has('arrowleft'), k.has('d') || k.has('arrowright'));
    const kbdYawRaw = axis(k.has('q'), k.has('e'));

    // Smooth analog-feel shaping on digital keyboard keys: fast 16/s ramp-in (surgical micro-taps)
    // and crisp 30/s snap-out (zero sluggish coasting)
    const smoothKbd = (cur: number, dst: number): number => {
      const rate = Math.abs(dst) > 0.01 ? 16 : 30;
      const next = cur + (dst - cur) * (1 - Math.exp(-rate * dt));
      return Math.abs(dst) < 0.01 && Math.abs(next) < 0.015 ? 0 : next;
    };
    this.kbdSmooth.pitch = smoothKbd(this.kbdSmooth.pitch, kbdPitchRaw);
    this.kbdSmooth.roll = smoothKbd(this.kbdSmooth.roll, kbdRollRaw);
    this.kbdSmooth.yaw = smoothKbd(this.kbdSmooth.yaw, kbdYawRaw);

    const shapeKbd = (v: number): number => Math.sign(v) * (0.58 * Math.abs(v) + 0.42 * v * v);
    let pitch = shapeKbd(this.kbdSmooth.pitch);
    let roll = shapeKbd(this.kbdSmooth.roll);
    let yaw = shapeKbd(this.kbdSmooth.yaw);
    // Mouse drag & touch virtual stick: drag UP -> nose UP, drag RIGHT -> roll RIGHT
    pitch += -this.steer.y - this.touchSteer.y;
    roll += this.steer.x + this.touchSteer.x;
    if (k.has('r')) this.throttle = Math.min(1, this.throttle + dt * 0.68);
    if (k.has('f')) this.throttle = Math.max(0, this.throttle - dt * 0.68);

    const kbdBrake = k.has('tab') || k.has(';');
    let boost = (k.has(' ') || this.touchBoost) && this.abArmed;
    let brake = kbdBrake;
    let highG = (k.has(' ') && kbdBrake) || k.has(',');
    let psm = k.has('v');

    // Gamepad (standard mapping: LS stick, LB/RB yaw & LB+RB brake, RS/R3 look, A boost, X cobra/PSM, D-Pad FBW/Flaps/Gear/FPV)
    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
    for (const p of pads) {
      if (!p || !p.connected) continue;
      const dz = (v: number): number => (Math.abs(v) < 0.12 ? 0 : v);
      roll += dz(p.axes[0] ?? 0);
      pitch += dz(p.axes[1] ?? 0); // stick back (positive) = nose up

      const rsX = dz(p.axes[2] ?? 0);
      const rsY = dz(p.axes[3] ?? 0);
      if (rsX !== 0 || rsY !== 0) {
        this.look.x = THREE.MathUtils.clamp(this.look.x - rsX * dt * 2.1, -2.5, 2.5);
        this.look.y = THREE.MathUtils.clamp(this.look.y - rsY * dt * 1.6, -0.7, 1.35);
        this.lastHeadMove = performance.now();
      }

      const prev = this.gpPrevButtons.get(p.index) ?? [];
      const cur = p.buttons.map((b) => !!b?.pressed);
      const edge = (idx: number): boolean => !!cur[idx] && !prev[idx];

      // Triggers measured from where they rest (worn ones never read zero: see PadTrigger)
      const rt = this.trigger(p.index, 7, p.buttons[7]?.value ?? 0);
      const lt = this.trigger(p.index, 6, p.buttons[6]?.value ?? 0);
      if (rt !== 0 || lt !== 0) this.throttle = THREE.MathUtils.clamp(this.throttle + (rt - lt) * dt * 0.6, 0, 1);

      const lb = !!cur[4];
      const rb = !!cur[5];
      const gpBrake = lb && rb;
      if (gpBrake) brake = true;
      else yaw += (rb ? 1 : 0) - (lb ? 1 : 0);

      const gpBoost = !!cur[0];
      if (gpBoost && this.abArmed) boost = true;
      if (gpBoost && gpBrake) highG = true;
      this.aligning = this.aligning || !!cur[1];

      if (edge(2)) this.cobraQueued = true;
      if (cur[2]) psm = true;
      if (edge(11)) this.look.set(0, 0);
      if (edge(12)) this.flight.cycleFbwMode();
      if (edge(14) || edge(15)) this.flight.cycleFlapMode();

      if (cur[13]) {
        this.gpDownHoldSec += dt;
        if (this.gpDownHoldSec >= 0.45 && !this.gpDownFpvHandled) {
          this.flight.toggleFpvHold();
          this.gpDownFpvHandled = true;
        }
      } else if (prev[13]) {
        if (!this.gpDownFpvHandled) this.gearDown = !this.gearDown;
        this.gpDownHoldSec = 0;
        this.gpDownFpvHandled = false;
      }

      this.gpPrevButtons.set(p.index, cur);
      break;
    }
    this.aligning = (k.has('z') && !k.has('shift') && !this.zFpvHoldLatched) || this.touchAlign || this.aligning;
    return {
      pitch: THREE.MathUtils.clamp(pitch, -1, 1),
      roll: THREE.MathUtils.clamp(roll, -1, 1),
      yaw: THREE.MathUtils.clamp(yaw, -1, 1),
      throttle: this.throttle,
      boost,
      assist: this.assist,
      cobra: this.cobraQueued,
      airbrake: brake,
      wheelBrake: brake,
      gearDown: this.gearDown,
      highG,
      psm,
      // Always pass base latched mode — NEVER echo momentary effectiveMode ('psm'/'high-g') back!
      fbwMode: this.flight.baseFbwMode,
      flapMode: this.flight.flapMode,
      fpvHold: this.flight.fpvHoldActive,
    };
  }

  /** Each pad trigger's resting state (see PadTrigger), keyed "pad:button". */
  private triggerRest = new Map<string, TriggerRest>();

  private trigger(pad: number, button: number, v: number): number {
    const key = `${pad}:${button}`;
    const { pull, state } = triggerPull(this.triggerRest.get(key), v, performance.now());
    this.triggerRest.set(key, state);
    return pull;
  }

  // ------------------------------------------------------------------ frame

  /**
   * Advance the jet and place the camera. Called by the scene each frame after the ephemerides
   * have moved the worlds and before anything is drawn.
   */
  public update(dt: number, timeSec: number, camera: THREE.PerspectiveCamera, width: number, height: number, toScreen: NdcToScreen): void {
    if (!this.active || !this.model) return;
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const nextAspect = safeW / safeH;
    if (Math.abs(camera.aspect - nextAspect) > 1e-4) {
      camera.aspect = nextAspect;
    }
    // Held (behind the fly page's preloader): time almost stands still while the world streams in.
    // Track bounded wall-clock dt for purely parametric scripted landing hops/cutscenes so heavy
    // terrain streaming frames never stretch a 15 s landing into a >75 s timeout.
    const nowMs = performance.now();
    const wallDt = this.lastFrameMs > 0 ? Math.min(0.4, Math.max(0, (nowMs - this.lastFrameMs) / 1000)) : dt;
    this.lastFrameMs = nowMs;
    const scriptDt = this.hold ? 1e-4 : Math.max(Math.min(dt, 0.25), wallDt);
    dt = this.hold ? 1e-4 : Math.min(dt, 0.05);
    const f = this.flight;

    // --- Worlds: where they are now, the nearest surface, the dominant frame
    let nearest: BodyInfo | null = null;
    let nearestAlt = Infinity;
    let dominant: BodyInfo | null = null;
    let dominance = 0;
    let nearestSc: BodyInfo | null = null;
    let nearestScScore = Infinity;
    for (const b of this.bodies) {
      if (b.noSurface) {
        // Drawn inside another group (the galaxy): its world position, not its local one. Close in
        // it is what the jet is near (the drive slows on approach, and it cannot be flown into)
        b.bundle.bodyGroup.getWorldPosition(b.center);
        const altBH = b.center.distanceTo(f.position) - b.radius;
        if (altBH < nearestAlt) {
          nearestAlt = altBH;
          nearest = b;
        }
        continue;
      }
      b.center.copy(b.bundle.bodyGroup.position);
      if (b.spacecraft) {
        const dSc = b.center.distanceTo(f.position);
        const score = b.name === this.target ? dSc * 0.5 : dSc;
        if (score < nearestScScore) {
          nearestScScore = score;
          nearestSc = b;
        }
        continue;
      }
      const d = b.center.distanceTo(f.position);
      const alt = d - b.radius;
      if (alt < nearestAlt) {
        nearestAlt = alt;
        nearest = b;
      }
      const s = b.radius / Math.max(d, 1e-9);
      if (s > dominance && !b.minor) {
        dominance = s;
        dominant = b;
      }
    }
    if (!nearest) return;

    const scGapDist = nearestSc ? nearestSc.center.distanceTo(f.position) : Infinity;
    const scBubble = nearestSc ? Math.max(4.5, nearestSc.radius * 16) : 0;
    const scInspect = !this.transit && !this.landing && !!nearestSc && scGapDist < scBubble;

    // --- Ride the dominant world or station-keep alongside a nearby NASA spacecraft
    const ride = dominant && dominance > 1 / 400 ? dominant : null;
    if (scInspect && nearestSc) {
      if (this.scAnchorName === nearestSc.name && this.scAnchorValid) {
        const scDelta = this.v1.subVectors(nearestSc.center, this.scAnchorPrev);
        f.position.add(scDelta);
        this.shiftAir(scDelta, null, nearestSc.center);
      }
      this.scAnchorName = nearestSc.name;
      this.scAnchorPrev.copy(nearestSc.center);
      this.scAnchorValid = true;
      // Keep planetary ride bookkeeping synchronized cleanly when leaving the spacecraft bubble
      this.anchor = ride;
      if (ride) this.anchorPrev.copy(ride.center);
      this.spinValid = false;
    } else {
      this.scAnchorName = null;
      this.scAnchorValid = false;
      if (ride !== this.anchor) {
        this.anchor = ride;
        if (ride) this.anchorPrev.copy(ride.center);
        this.spinValid = false;
      }
      if (ride) {
        const delta = this.v1.subVectors(ride.center, this.anchorPrev);
        f.position.add(delta);
        // Smoke and trails hang in the same air: they move with the world too
        this.shiftAir(delta, null, ride.center);
        this.anchorPrev.copy(ride.center);
        const rideAlt = f.position.distanceTo(ride.center) - ride.radius;
        if (rideAlt < ride.radius * 0.35) {
          ride.bundle.surfaceMesh.updateWorldMatrix(true, false);
          ride.bundle.surfaceMesh.matrixWorld.decompose(this.v2, this.q1, this.v3);
          if (this.spinValid) {
            this.q2.copy(this.spinPrev).invert().premultiply(this.q1); // delta = cur * prev⁻¹
            const rel = this.v2.subVectors(f.position, ride.center).applyQuaternion(this.q2);
            f.position.copy(ride.center).add(rel);
            f.velocity.applyQuaternion(this.q2);
            f.quaternion.premultiply(this.q2);
            this.shiftAir(this.v3.set(0, 0, 0), this.q2, ride.center);
          }
          this.spinPrev.copy(this.q1);
          this.spinValid = true;
        } else {
          this.spinValid = false;
        }
      }
    }

    // --- Environment: authoritative altitude (MSL + AGL), scale, air
    const kmNear = nearest.radiusKm / nearest.radius; // km per unit at that world's surface
    this.velocityWorld.copy(f.velocity);
    // Worlds are drawn oblate (Earth 1/298, Saturn 1/10): measure height above real displaced terrain
    this.probePhotoGround(nearest, dt);
    if (!(nearest.name === 'Earth' && EverestProceduralRegion.current?.active)) {
      this.ensureRelief(nearest, (f.position.distanceTo(nearest.center) - nearest.radius) * kmNear);
    }
    const surf = this.surfaceSample(nearest, f.position, true);
    const surfR = surf.surfR;
    // While held behind the preloader, lift seamlessly with newly streamed mountain DEMs (e.g. Everest)
    if (this.hold && this.holdSpawnAglKm !== null && !nearest.noSurface && !nearest.cloud) {
      const targetR = surfR + this.holdSpawnAglKm / kmNear;
      const curR = f.position.distanceTo(nearest.center);
      if (curR < targetR) {
        const upHold = this.v1.subVectors(f.position, nearest.center).normalize();
        f.position.copy(nearest.center).addScaledVector(upHold, targetR);
      }
    } else if (!this.hold) {
      this.holdSpawnAglKm = null;
    }
    const prevSurfR = this.lastSurfR;
    this.lastSurfR = surfR;
    const distFromCenter = f.position.distanceTo(nearest.center);
    nearestAlt = distFromCenter - surfR;
    const altUnits = Math.max(0, nearestAlt);
    this.lastAltUnits = Math.max(altUnits, 1e-6);
    const altKm = altUnits * kmNear; // AGL km above displaced terrain / buildings
    const altMslKm = Math.max(0, (distFromCenter - surf.ellipR) * kmNear); // MSL km above sea level / ellipsoid
    const kmPerUnit = localKmPerUnit(altUnits, nearest.radius, nearest.radiusKm);
    this.lastKmPerUnit = kmPerUnit;
    this.vVertical.subVectors(f.position, nearest.center).normalize();
    const air = AIR[nearest.name];
    // Real atmospheric density depends on MSL pressure altitude (e.g. thin Himalayan air at 8.8 km MSL!)
    const density = air ? airDensity(altMslKm, air.scaleHeightKm, air.topKm, air.surfaceDensity) : 0;

    // --- Fly
    const input = this.readInput(dt);
    this.placeBeltMarkers();
    // Face it: swing the nose round to the Sun, gently; any stick input hands control back
    if (this.facingSun) {
      if (Math.abs(input.pitch) + Math.abs(input.roll) + Math.abs(input.yaw) > 0.05) {
        this.facingSun = false;
      } else {
        const toSun = this.v1.copy(f.position).negate().normalize();
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(f.quaternion);
        const want = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(new THREE.Vector3(), toSun, up));
        f.quaternion.slerp(want, 1 - Math.exp(-1.6 * dt));
        f.rates.set(0, 0, 0);
        if (f.quaternion.angleTo(want) < 0.02) this.facingSun = false;
      }
    }
    const tgt = this.bodyIndex.get(this.target) ?? null;
    if (this.pointing && tgt) {
      if (Math.abs(input.pitch) + Math.abs(input.roll) + Math.abs(input.yaw) > 0.05) this.pointing = false;
      else {
        this.aligning = true;
        const ahead = this.v1.subVectors(tgt.center, f.position).normalize();
        if (f.forward(this.v2).angleTo(ahead) < 0.03) this.pointing = false;
      }
    }
    const wp = this.aligning && nearest.name === 'Earth' ? this.waypointWorld(nearest, this.v3) : null;
    if (wp) {
      // Towards the waypoint along the ground: level, never a dive into the terrain
      const up = this.v2.subVectors(f.position, nearest.center).normalize();
      const want = this.v1.subVectors(wp, f.position);
      want.addScaledVector(up, -want.dot(up)).normalize();
      this.m1.lookAt(new THREE.Vector3(), want, up);
      this.q1.setFromRotationMatrix(this.m1);
      f.quaternion.rotateTowards(this.q1, 0.9 * dt);
      input.pitch = input.roll = input.yaw = 0;
    } else if (this.aligning && tgt) {
      const want = this.v1.subVectors(tgt.center, f.position).normalize();
      const up = this.v2.subVectors(f.position, nearest.center).normalize();
      this.m1.lookAt(new THREE.Vector3(), want, Math.abs(want.dot(up)) > 0.98 ? this.v3.set(0, 1, 0) : up);
      this.q1.setFromRotationMatrix(this.m1);
      f.quaternion.rotateTowards(this.q1, 1.6 * dt);
      input.pitch = input.roll = input.yaw = 0;
    }
    this.aligning = false;
    this.scripted = false;
    if (this.transit) this.flyTransit(scriptDt, input);
    if (this.landing) {
      this.flyLanding(scriptDt, input);
      // Touchdown hands over to the surface view (the jet has exited): stop this frame here, or
      // the rest of it would publish the jet as active again
      if (!this.active) return;
    }
    // Gear down in air: the drag holds the jet to a slow approach speed
    if (this.gearDown && density > 0.02) input.throttle = Math.min(input.throttle, 0.45);
    this.lastInput = input;
    // Belts do not hold the drive back: the main belt is 180 million km deep, so crossing it is a
    // matter of speed. The rocks show (and can be hit) once you slow down inside one.
    // The autopilot's hop and landing are scripted: no physics step this frame
    // Earth's speed tiers lift the jet's air limit and its low-level drive (see EarthTransit)
    const tier = nearest.name === 'Earth' ? SPEED_TIERS[this.speedTier] : SPEED_TIERS[0];
    const isSun = nearest.bundle.definition.category === 'star';
    const vMps = 1 / unitsPerMps(kmPerUnit);
    const solidWorld = !isSun && !nearest.cloud && !nearest.noSurface;
    // Realistic airframe belly clearance (5.5 m) vs gear-down wheel height (2.2 m)
    const clearance = isSun
      ? nearest.radius * 0.08
      : nearest.cloud
        ? nearest.radius * 0.002
        : nearest.noSurface
          ? nearest.radius * 0.5
          : (this.gearDown ? 0.0022 : 0.0055) / kmNear;
    const radialSpeedMps = f.velocity.dot(this.vVertical) * vMps;
    const preSpeedMps = f.velocity.length() * vMps;
    const onGround =
      solidWorld &&
      nearestAlt <= clearance + 0.0018 / kmNear &&
      radialSpeedMps < 6;
    const sinkRateMps = Math.max(0, -radialSpeedMps);

    // --- Authentic FAA TSO-C92c Mode 1/2 GPWS + NASA Dryden Fighter Predictive GCAS ---
    // Hard suppression gates: never alert on ground, below 10 m flare height, during scripted hops,
    // or at high altitude (> 1800 m AGL) or in level/climbing flight!
    const altAglMPre = altKm * 1000;
    const gammaRadPre = preSpeedMps > 5 ? Math.asin(THREE.MathUtils.clamp(radialSpeedMps / preSpeedMps, -1, 1)) : 0;
    let lookaheadImpactT = Infinity;
    let minLookaheadClearM = Infinity;
    let maxClosureMps = sinkRateMps;

    if (solidWorld && !this.scripted && !this.hold && !onGround && altAglMPre >= 10 && altAglMPre < 1800 && preSpeedMps > 20) {
      const lookHorizons = [1.2, 2.5, 4.5, 6.5];
      for (const tSec of lookHorizons) {
        const stepDistKm = (preSpeedMps * tSec) / 1000;
        if (stepDistKm > 5.0) continue;
        this.lookaheadPos.copy(f.position).addScaledVector(f.velocity, tSec);
        const predSurf = this.surfaceSample(nearest, this.lookaheadPos, false);
        const predClearM = (this.lookaheadPos.distanceTo(nearest.center) - predSurf.surfR) * kmNear * 1000;
        if (predClearM < minLookaheadClearM) minLookaheadClearM = predClearM;
        const closureMps = (altAglMPre - predClearM) / tSec;
        if (closureMps > maxClosureMps) maxClosureMps = closureMps;
        if (predClearM < 20 && tSec < lookaheadImpactT) lookaheadImpactT = tSec;
      }
    }

    const preTti = radialSpeedMps < -2.0 ? altAglMPre / -radialSpeedMps : Infinity;
    const bestTti = Math.min(preTti, lookaheadImpactT);

    // Mode 1: Excessive Descent Rate (strictly 10 m <= h_AGL <= 747 m, sinkRate > 4.5 m/s)
    let mode1PullUp = false;
    let mode1Caution = false;
    if (!onGround && altAglMPre >= 10 && altAglMPre <= 747 && sinkRateMps > 4.5) {
      const warnThresh = altAglMPre <= 86.6 ? 7.392 + 0.01497 * altAglMPre : 5.08 + 0.04167 * altAglMPre;
      const cautThresh = altAglMPre <= 86.6 ? 5.2 + 0.0145 * altAglMPre : 3.8 + 0.0235 * altAglMPre;
      mode1PullUp = sinkRateMps > warnThresh;
      mode1Caution = !mode1PullUp && sinkRateMps > cautThresh;
    }

    // Mode 2: Excessive Terrain Closure Rate (strictly 10 m <= h_AGL <= 747 m clean / 305 m gear down)
    let mode2PullUp = false;
    let mode2Caution = false;
    const mode2CeilingM = this.gearDown ? 305 : 747;
    if (!onGround && altAglMPre >= 10 && altAglMPre <= mode2CeilingM && maxClosureMps > 12.0) {
      const warnClosure = this.gearDown ? 15.0 + 0.028 * altAglMPre : 11.5 + 0.034 * altAglMPre;
      const cautClosure = warnClosure * 0.8;
      mode2PullUp = maxClosureMps > warnClosure && minLookaheadClearM < 90;
      mode2Caution = !mode2PullUp && maxClosureMps > cautClosure && minLookaheadClearM < 130;
    }

    // Fighter Predictive GCAS: ONLY when genuinely diving (gamma < -2 deg) below 1800 m AGL
    let gcasPullUp = false;
    if (!onGround && altAglMPre >= 10 && altAglMPre < 1800 && gammaRadPre < -0.035 && preSpeedMps > 35) {
      const diveAngle = -gammaRadPre;
      const nzAvail = 4.8;
      const tReact = 1.4;
      const dhReact = preSpeedMps * Math.sin(diveAngle) * tReact;
      const dhPullup = (preSpeedMps * preSpeedMps * (1 - Math.cos(diveAngle))) / (9.80665 * (nzAvail - 1));
      const effAglM = Math.min(altAglMPre, minLookaheadClearM + preSpeedMps * Math.sin(diveAngle) * 1.2);
      if (effAglM < dhReact + dhPullup + 40 && bestTti < 7.5) {
        gcasPullUp = true;
      }
    }

    let rawGpws: 'none' | 'caution' | 'pull-up' = 'none';
    if (!solidWorld || this.scripted || this.hold || onGround || altAglMPre < 10 || altAglMPre >= 1800) {
      rawGpws = 'none';
    } else if (gcasPullUp || mode1PullUp || mode2PullUp) {
      rawGpws = 'pull-up';
    } else if (!this.gearDown && (mode1Caution || mode2Caution)) {
      rawGpws = 'caution';
    }

    // Persistence / hysteresis filter (0.20s trigger, 0.45s release) kills single-frame terrain seam flicker
    if (rawGpws !== 'none') {
      this.gpwsTriggerSec += dt;
      this.gpwsClearSec = 0;
      if (rawGpws === 'pull-up' && (this.gpwsMode !== 'none' || this.gpwsTriggerSec >= 0.16)) {
        this.gpwsMode = 'pull-up';
      } else if (this.gpwsTriggerSec >= 0.22) {
        this.gpwsMode = rawGpws;
      }
    } else {
      this.gpwsTriggerSec = 0;
      this.gpwsClearSec += dt;
      if (this.gpwsClearSec >= 0.45 || !solidWorld || this.scripted || this.hold || onGround) {
        this.gpwsMode = 'none';
    this.gpwsTriggerSec = 0;
    this.gpwsClearSec = 0;
      }
    }
    this.terrainWarning = this.gpwsMode !== 'none';

    // Emergency-only Auto-GCAS pitch arrest: engages ONLY for imminent hands-off CFIT (< 85 m AGL,
    // diving steeper than -7 deg, < 1.3 s to impact, NORM FBW, gear up) and NEVER hijacks low-level
    // canyon runs or fights active pilot stick inputs!
    if (
      this.gpwsMode === 'pull-up' &&
      !this.gearDown &&
      !this.scripted &&
      !this.hold &&
      this.assist &&
      f.fbwMode === 'norm' &&
      !input.psm &&
      !input.highG &&
      density > 0.02 &&
      preSpeedMps > 55 &&
      altAglMPre < 85 &&
      gammaRadPre < -0.12 &&
      Math.abs(input.pitch) < 0.08 &&
      Math.abs(input.roll) < 0.12 &&
      (bestTti < 1.3 || minLookaheadClearM < 10)
    ) {
      const urgency = THREE.MathUtils.clamp(1.0 - bestTti * 0.52, 0.35, 0.72);
      input.pitch = Math.max(input.pitch, urgency);
      if (timeSec - this.lastGpwsRadioAt > 5.0) {
        this.lastGpwsRadioAt = timeSec;
        this.radio('TERRAIN · AUTO PULL-UP', 2.2);
      }
    }

    const tierKind = this.speedTier === 2 ? 'scramjet' : this.speedTier === 1 ? 'hypersonic' : 'jet';
    if (!this.scripted) {
      let inspectFloorUnitsPerS: number | undefined;
      let inspectCeilingUnitsPerS: number | undefined;
      let inspectBlend: number | undefined;
      if (scInspect && nearestSc) {
        inspectBlend = 1 - THREE.MathUtils.smoothstep(scGapDist, nearestSc.radius * 3.5, scBubble);
        const clearSc = Math.max(0.12, scGapDist - nearestSc.radius * 0.85);
        inspectFloorUnitsPerS = 0.035;
        inspectCeilingUnitsPerS = Math.min(2.2, Math.max(0.28, clearSc * 0.72));
      }
      f.step(dt, input, {
        altitudeUnits: altUnits,
        kmPerUnit,
        airDensity: density,
        airLimitMps: tier.airLimitMps,
        driveFloorMps: tier.driveFloorMps,
        airAccelScale: tier.airAccelScale,
        inspectFloorUnitsPerS,
        inspectCeilingUnitsPerS,
        inspectBlend,
        airframeId: this.airframeId,
        bodyName: nearest.name,
        altKm: altMslKm,
        upWorld: this.vVertical,
        groundClearanceM: altKm * 1000,
        onGround,
        sinkRateMps,
        unlimitedFuel: this.speedTier > 0,
        speedTier: tierKind,
      });
    }
    this.velocityWorld.copy(f.velocity);
    // Home: where the jet first came into Earth's air
    if (!this.home && nearest.name === 'Earth' && density > 0.01) {
      const ll = this.earthLatLon();
      if (ll) this.home = { name: 'Home', lat: ll.lat, lon: ll.lon };
    }
    this.cobraQueued = false;
    // The edge of the drawn universe (just past the Milky Way): no flying off into nothing
    const fromSun = f.position.length();
    if (fromSun > UNIVERSE_RADIUS_UNITS) {
      const out = this.v1.copy(f.position).divideScalar(fromSun);
      f.position.copy(out).multiplyScalar(UNIVERSE_RADIUS_UNITS);
      const vr = f.velocity.dot(out);
      if (vr > 0) f.velocity.addScaledVector(out, -vr);
      f.speed = f.velocity.length();
    }

    // --- Authoritative Solid Terrain & Mountain Contact ---
    const contactSample = this.surfaceSample(nearest, f.position, true);
    const contactSurfR = contactSample.surfR;
    const minAllowedR = contactSurfR + clearance;
    const distBeforeClamp = f.position.distanceTo(nearest.center);
    const penetrationUnits = Math.max(0, minAllowedR - distBeforeClamp);
    const penetrationM = penetrationUnits * kmNear * 1000;
    const surfJumpM = prevSurfR !== null ? (contactSurfR - prevSurfR) * kmNear * 1000 : 0;
    const hit = resolveSurfaceContact(f.position, f.velocity, nearest.center, contactSurfR, clearance) * vMps;

    // Handle BOTH vertical touchdown (hit > 0) AND horizontal penetration into rising mountains
    // (penetrationUnits > 0 even when radial velocity vr >= 0!)
    if (hit > 0 || penetrationUnits > 0) {
      const upNorm = this.v1.subVectors(f.position, nearest.center).normalize();
      // If a mountain DEM tile just finished streaming in right underneath us (> 35 m jump in 1 frame),
      // lift the jet cleanly above the newly resolved peak without a bogus crash rebound.
      if (surfJumpM > 35 && penetrationM > 15 && !this.gearDown) {
        const safeLiftR = minAllowedR + 0.045 / kmNear;
        f.position.copy(nearest.center).addScaledVector(upNorm, safeLiftR);
        const vrNow = f.velocity.dot(upNorm);
        if (vrNow < 0) f.velocity.addScaledVector(upNorm, -vrNow);
        f.speed = f.velocity.length();
      } else {
        // Strictly clamp jet above terrain + clearance so clipping underground is impossible
        const currentDist = f.position.distanceTo(nearest.center);
        if (currentDist < minAllowedR) {
          f.position.copy(nearest.center).addScaledVector(upNorm, minAllowedR);
        }
        const effectiveImpactMps = Math.max(hit, penetrationM / Math.max(dt, 0.016));
        const fwdNow = f.forward(this.v2);
        const downRad = Math.asin(THREE.MathUtils.clamp(-fwdNow.dot(upNorm), -1, 1));

        if (this.gearDown && effectiveImpactMps < 18) {
          // Intentional wheeled landing / runway roll: realistic rolling resistance + braking
          if (downRad > 0 && effectiveImpactMps > 3.5) {
            const right = this.v3.crossVectors(fwdNow, upNorm).normalize();
            f.quaternion.premultiply(this.q1.setFromAxisAngle(right, downRad * 0.4)).normalize();
            f.rates.x = Math.max(f.rates.x, 0);
          }
          const rollDecel = this.throttle < 0.25 ? Math.exp(-dt * 0.65) : Math.exp(-dt * 0.12);
          f.velocity.multiplyScalar(rollDecel);
          f.speed = f.velocity.length();
          if (effectiveImpactMps > 4.5) this.shake = Math.min(0.6, this.shake + 0.04 + effectiveImpactMps / 260);
        } else if (effectiveImpactMps >= 18 || penetrationM > 2.0) {
          // Hard terrain / mountainside impact: elastic upward recovery rebound + nose-up deflection
          const reboundMps = Math.min(85, Math.max(24, effectiveImpactMps * 0.55));
          const vrCur = f.velocity.dot(upNorm);
          if (vrCur < 0) f.velocity.addScaledVector(upNorm, -vrCur);
          f.velocity.addScaledVector(upNorm, reboundMps * unitsPerMps(kmPerUnit));
          const liftNoseRad = Math.max(downRad + 0.20, 0.16);
          const right = this.v3.crossVectors(fwdNow, upNorm);
          if (right.lengthSq() > 1e-8) {
            right.normalize();
            f.quaternion.premultiply(this.q1.setFromAxisAngle(right, liftNoseRad * 0.55)).normalize();
          }
          f.rates.x = Math.max(f.rates.x, 1.35);
          // Significant impact energy loss so the jet never ghost-skims at 600 km/h
          f.velocity.multiplyScalar(0.80);
          f.speed = f.velocity.length();
          this.shake = Math.min(1.8, this.shake + 0.85 + effectiveImpactMps / 200);
          if (timeSec - this.lastGpwsRadioAt > 4.0) {
            this.lastGpwsRadioAt = timeSec;
            this.radio('TERRAIN IMPACT · PULLING CLEAR', 2.8);
          }
        } else {
          // Belly-on-ground scrape with gear retracted: strong deceleration + gentle pitch recovery
          // (no 600 km/h endless sliding on a flat sphere!)
          const right = this.v3.crossVectors(fwdNow, upNorm);
          if (right.lengthSq() > 1e-8) {
            right.normalize();
            const targetLift = this.throttle > 0.65 ? Math.max(downRad + 0.10, 0.08) : Math.max(0, downRad);
            if (targetLift > 0.001) {
              f.quaternion.premultiply(this.q1.setFromAxisAngle(right, targetLift * 0.45)).normalize();
              f.rates.x = Math.max(f.rates.x, 0.35);
            }
          }
          // Strong belly friction braking: decelerates smoothly to stop unless pilot climbs away
          const bellyBrake = Math.exp(-dt * 1.85);
          f.velocity.multiplyScalar(bellyBrake);
          // If pilot is actively throttling up to climb away, add small upward recovery lift
          if (this.throttle > 0.65 && f.velocity.length() * vMps > 55) {
            f.velocity.addScaledVector(upNorm, 12 * unitsPerMps(kmPerUnit));
          }
          f.speed = f.velocity.length();
          this.shake = Math.min(0.85, this.shake + 0.12 + effectiveImpactMps / 150);
        }
      }
      this.velocityWorld.copy(f.velocity);
    }

    // Recompute authoritative post-contact altitude for telemetry & warnings
    const postDist = f.position.distanceTo(nearest.center);
    const postAltAglKm = Math.max(0, (postDist - contactSurfR) * kmNear);
    const postAltMslKm = Math.max(0, (postDist - contactSample.ellipR) * kmNear);

    // --- Warnings and heat
    const up = this.v1.subVectors(f.position, nearest.center).normalize();
    const radialMps = f.velocity.dot(up) * vMps;
    const tti = radialMps < -0.5 ? (postAltAglKm * 1000) / -radialMps : Infinity;
    const speedMps = f.velocity.length() * vMps;
    const sunDist = f.position.length();
    const sun = this.bodyIndex.get('Sun');
    const sunRadius = sun ? sun.radius : 262;
    const heatTarget = isSun ? 1 - THREE.MathUtils.smoothstep(nearestAlt / sunRadius, 0.08, 1.5) : 0;
    // Suppress atmospheric reentry plasma heating during scripted landing hops & approaches
    const plasma = !this.scripted && !this.landing && density > 0 ? Math.min(1, density * Math.pow(speedMps / 2200, 3)) : 0;
    const heatCoolRate = this.landing || this.cutscene ? 10 : 3;
    this.heat += (Math.max(heatTarget, plasma) - this.heat) * (1 - Math.exp(-heatCoolRate * dt));
    // Authoritative GPWS state comes solely from the TSO-C92c / GCAS evaluator above (zero high-altitude false positives)
    this.terrainWarning = this.gpwsMode !== 'none' && !this.scripted && !this.hold && !onGround && postAltAglKm < 1.8;
    if (!this.terrainWarning) this.gpwsMode = 'none';
    this.warning = this.terrainWarning ? 1 : heatTarget > 0.4 ? 2 : 0;
    void tti;

    // Sonic boom vapour cone + expanding shock collar on Mach 1 crossing
    const sound = f.soundMps > 1 ? f.soundMps : (air?.soundMps ?? 340.3);
    const mach = !this.scripted && density > 0 ? f.mach : (nearest.name === 'Earth' || density > 0 ? speedMps / (sound || 340.3) : 0);
    const supersonic = mach > 1;
    if (supersonic !== this.wasSupersonic && density > 0.08 && mach > 0.9 && mach < 1.25) {
      this.shock.triggerVapourCone();
      this.shock.triggerShockCollar();
    }
    this.wasSupersonic = supersonic;

    // --- Camera
    this.placeCamera(dt, camera, nearest, kmPerUnit, density, timeSec, safeW, safeH);
    const mpu = kmPerUnit * 1000; // metres per render unit

    // Overlay: the jet in metres around the unified effective camera
    const camState = this.flightCamera.state;
    const interiorW = this.cutscene ? 0 : camState.interiorWeight;
    const inCockpitView = !this.cutscene && interiorW > 0.35;
    const jetRel = this.v2.subVectors(f.position, camera.position).multiplyScalar(mpu);
    this.jetGroup.position.copy(jetRel);
    this.jetGroup.quaternion.copy(f.quaternion);
    this.overlayCamera.position.set(0, 0, 0);
    this.overlayCamera.quaternion.copy(camera.quaternion);
    this.overlayCamera.fov = camera.fov;
    this.overlayCamera.aspect = camera.aspect;
    this.model.setInsideView(inCockpitView, interiorW);
    if (interiorW > 0.12 && !this.cutscene && this.mfdCount > 0) this.mfd.update(this.telemetry, timeSec);
    // Inside (cockpit, GoPro) the glass and instrument cowl are centimetres away: smoothly tighten near plane
    this.overlayCamera.near = this.cutscene ? 0.2 : camState.overlayNear;
    this.overlayCamera.far = this.cutscene ? 60000 : camState.overlayFar;
    this.overlayCamera.updateProjectionMatrix();
    this.overlayCamera.updateMatrixWorld();
    // Inside you are the pilot: hide head smoothly inside helmet radius, body near seat
    const pilotVisible = this.cutscene ? true : camState.pilotBodyVisible;
    const headVisible = this.cutscene ? true : camState.crewHeadVisible;
    this.model.setPilotVisible(pilotVisible, interiorW);
    this.model.crew.visible = pilotVisible;
    if (this.model.crewHead) this.model.crewHead.visible = headVisible;
    if (this.cockpit) this.cockpit.group.visible = !this.cutscene && !this.model.hasInterior && interiorW > 0.35;

    // --- Light: the Sun (eclipsed by the nearest world), planet-shine, the cube capture
    const sunDir = this.v3.copy(f.position).negate().normalize();
    let lit = 1;
    if (!isSun) {
      const toBody = this.v1.subVectors(nearest.center, f.position);
      const along = toBody.dot(sunDir);
      if (along > 0) {
        const perp = Math.sqrt(Math.max(0, toBody.lengthSq() - along * along));
        const penumbra = nearest.radius * 0.02 + along * (sunRadius / Math.max(sunDist, 1));
        lit = THREE.MathUtils.smoothstep(perp, nearest.radius - penumbra, nearest.radius + penumbra);
      }
    }
    // --- The sky's own events: whichever world or moon covers the Sun most makes the eclipse
    {
      const sunAngle = Math.asin(Math.min(1, sunRadius / Math.max(sunDist, 1e-9)));
      let best: BodyInfo | null = null;
      let bestT = -1;
      for (const b of this.bodies) {
        if (b.noSurface || b.bundle.definition.category === 'star') continue;
        // Inside a world's air, that world hiding the Sun is night (or dusk), not an eclipse
        if (b === nearest && density > 0) continue;
        const to = this.v1.subVectors(b.center, camera.position);
        const d = to.length();
        if (d >= sunDist || d <= 1e-9) continue;
        const ang = Math.asin(Math.min(1, b.radius / d));
        const t = (ang - to.angleTo(sunDir)) / Math.max(sunAngle, 1e-9);
        if (t > bestT) {
          bestT = t;
          best = b;
          this.skyOcc.dir.copy(to).normalize();
          this.skyOcc.angle = ang;
          this.skyOcc.name = b.name;
        }
      }
      const up = this.v1.subVectors(f.position, nearest.center).normalize();
      this.lastSunUp = up.dot(sunDir);
      this.lastSunDir.copy(sunDir).normalize();
      // The world going on round the jet: birds low down, airliners and their contrails up high
      const earthAlive = this.bodyIndex.get('Earth');
      if (nearest.name === 'Earth' && earthAlive && altKm < 60) {
        this.alive ??= new AliveWorld();
        this.alive.attach(earthAlive.bundle.surfaceMesh);
        this.alive.setVisible(true);
        this.alive.update(dt, timeSec, f.position, earthAlive.bundle.surfaceMesh, altKm, this.lastSunUp);
      } else {
        this.alive?.setVisible(false);
      }
      this.sky.update(dt, this.overlayCamera, {
        sunDir, sunAngle, occluder: best ? this.skyOcc : null, air: Math.min(1, density * 8), up,
        sunElevation: up.dot(sunDir), deepSpace: !isSun && altKm > nearest.radiusKm * 30, sunInView: this.flare.inView,
        overAir: !!AIR[nearest.name] && density === 0 && altKm < 900,
      });
      lit = Math.min(lit, this.sky.sunVisible);
      this.lastLit = lit;
    }
    const solar = Math.min(2.2, Math.max(0.35, Math.pow(56355 / Math.max(sunDist, 1000), 0.5)));
    // High-contrast 8:1 sunlit key ratio so curved spine blazes gold while twin-fin self-shadows read razor-crisp!
    const sunIntensity = lit > 0.1 ? Math.max(4.4, 5.25 * solar * lit) : 3.2 * solar * lit;
    const bodyUp = this.v1.subVectors(f.position, nearest.center).normalize();
    const elevation = bodyUp.dot(sunDir);
    const inAirW = density > 0 ? Math.min(1, density * 8) : 0;
    const dayW = THREE.MathUtils.smoothstep(elevation, 0.08, 0.36);
    const goldW = THREE.MathUtils.smoothstep(elevation, -0.05, 0.16);
    this.sunColorTmp.copy(this.sunSunsetCol).lerp(this.sunGoldCol, goldW).lerp(this.sunDayCol, dayW);
    this.sunColorTmp.lerp(this.sunDayCol, 1 - inAirW);
    if (this.shadowRig) {
      this.shadowRig.setLightStyle(this.sunColorTmp, sunIntensity);
      this.shadowRig.update(this.overlayCamera, sunDir, jetRel);
    } else {
      this.sun.color.copy(this.sunColorTmp);
      this.sun.intensity = sunIntensity;
      this.sun.position.copy(jetRel).addScaledVector(sunDir, 40);
      this.sun.target.position.copy(jetRel);
      this.sun.target.updateMatrixWorld();
    }
    const phase = 0.5 + 0.5 * elevation;
    const solid = Math.min(1, Math.pow(nearest.radius / Math.max(nearest.radius + altUnits, 1e-9), 2));
    const col = nearest.bundle.definition.physical.colorHex ?? '#8899aa';
    this.planetShine.groundColor.set(col);
    // Neutral-cool high-altitude sky shadow fill (keeps shadowed side deep slate, NEVER washes black carbon blue!)
    this.planetShine.color.set(0xb6c6dc);
    this.planetShine.position.copy(bodyUp);
    this.planetShine.intensity = (isSun ? 0 : THREE.MathUtils.lerp(0.62, 0.28, inAirW)) * Math.max(0.30, solid * phase) * solar;
    this.bellyColorTmp.set(col).lerp(this.sunGoldCol, 0.26 * inAirW);
    this.rimColorTmp.setHex(0xffe8c2);
    this.materialEnhancer?.update({
      sunDirWorld: sunDir,
      sunColor: this.sunColorTmp,
      sunIntensity: THREE.MathUtils.clamp(sunIntensity / 2.8, 0.15, 2.2),
      bellyBounceColor: this.bellyColorTmp,
      rimColor: this.rimColorTmp,
      rimStrength: THREE.MathUtils.lerp(0.24, 0.16, inAirW),
      skyReflStrength: inAirW * THREE.MathUtils.smoothstep(elevation, -0.05, 0.22) * lit,
      timeSec,
    });
    // Suppress unshadowed dorsal orbitRim in daytime atmosphere so twin-fin shadows stay razor-crisp (keep full rim in orbit!)
    this.orbitRim.color.set(col).lerp(new THREE.Color(0xe0e6ef), 0.78);
    this.orbitRim.intensity = (isSun ? 0.35 : THREE.MathUtils.lerp(1.05, 0.06, inAirW)) * Math.max(0.40, solid) * solar;
    this.orbitRim.position.copy(jetRel).addScaledVector(bodyUp, 14).addScaledVector(this.v2.set(0, 0, 1).applyQuaternion(f.quaternion), 16);
    this.orbitRim.target.position.copy(jetRel);
    this.orbitRim.target.updateMatrixWorld();
    const inside = inCockpitView;
    // Inside: instrument flood and the light bouncing round the tub, smoothly ramped with interiorWeight
    this.cockpitLight.intensity = 1.5 * interiorW;
    this.ambient.intensity = THREE.MathUtils.lerp(0.05, 0.28, interiorW);
    // Sunlight on the optics: the flare in every view, the canopy scratches from inside.
    // A low Sun seen through air is warm (golden hour); in vacuum it stays white.
    this.flare.warmth = density > 0 ? Math.min(1, density * 8) * (1 - THREE.MathUtils.smoothstep(elevation, 0, 0.35)) : 0;
    this.flare.update(this.overlayCamera, sunDir, lit * (density > 0 ? 0.7 : 1) * THREE.MathUtils.lerp(0.75, 1, interiorW) * (1 + this.sky.flareBoost));
    if (!this.glints && this.model.canopyMesh) this.glints = new CanopyGlints(this.model.canopyMesh);
    this.glints?.update(sunDir, lit * interiorW);
    // The Sun on the canopy glass (its dust lights up looking towards it)
    this.model.setGlassSun(this.v1.copy(sunDir).transformDirection(this.overlayCamera.matrixWorldInverse), lit * interiorW);
    if (interiorW > 0.02) this.model.setGlassEye(this.overlayCamera.getWorldPosition(this.v1));

    // The sky from inside the air is the world's own atmosphere shell (AtmosphereShader)

    // --- Engines, motes, vortex ribbons, shock cones, tire & exhaust smoke
    const boost = f.boosting ? 1 : 0;
    const rawJerk = dt > 1e-4 ? this.v1.subVectors(f.rates, this.prevJetRates).length() / dt : 0;
    this.prevJetRates.copy(f.rates);
    this.maneuverJerk += (THREE.MathUtils.clamp(rawJerk * 0.25, 0, 1.8) - this.maneuverJerk) * (1 - Math.exp(-8 * dt));
    const dayLit = THREE.MathUtils.smoothstep(this.lastSunUp, -0.15, 0.25) * lit;
    const ambientDarkness = THREE.MathUtils.clamp(1 - dayLit, 0, 1);
    this.model.setSkinCameraWorld(this.overlayCamera.getWorldPosition(this.v1));
    this.model.setWorldTint(col);
    this.model.setMythGroundMode(f.onGround);
    if (this.airframeId === 'b2') {
      this.model.syncB2Telemetry(this.telemetry);
    }
    this.model.update(timeSec, this.throttle, boost, 1 - Math.min(1, density * 8), {
      dt,
      surfaces: f.surfaces,
      aoaDeg: f.aoaDeg,
      airspeedMps: speedMps,
      mach,
      gLoad: f.gLoad,
      airDensity: density,
      qPa: f.dynamicPressurePa,
      abStage: f.abStage,
      boost,
      ambientDarkness,
      maneuverJerk: this.maneuverJerk,
      onGround: f.onGround,
      groundSpeedMs: speedMps,
    });
    this.syncMythVfxMode();
    const baseRh =
      this.weather.mode === 'rain' || this.weather.mode === 'storm'
        ? 0.92
        : this.weather.mode === 'snow'
          ? 0.80
          : this.weather.mode === 'clear'
            ? 0.38
            : 0.56;
    const altHumidity = Math.max(0.22, baseRh * (1 - THREE.MathUtils.smoothstep(postAltMslKm, 2.5, 13.0)));
    const relHumidity = THREE.MathUtils.clamp(Math.max(altHumidity, 0.55 + this.weather.cloudInside * 0.44), 0.15, 0.99);
    this.shock.update(
      dt,
      timeSec,
      this.heat * (isSun ? 0.6 : 1),
      mach,
      density,
      f.aoaDeg,
      relHumidity,
      f.ambientTempK,
      f.ambientPressurePa,
    );
    if (f.abStage === 3 && this.prevAbStage < 3) {
      if (density > 0.05) this.shock.triggerShockCollar();
      this.model.triggerSkinPulse();
    }
    if (f.gLoad >= 6.8 && this.prevGLoad < 6.8) {
      this.model.triggerSkinPulse();
    }
    this.prevGLoad = f.gLoad;
    this.prevAbStage = f.abStage;

    // Motes stream past at the jet's speed relative to the air (or to the world it rides)
    this.field.update(
      dt,
      this.v1.copy(f.velocity).multiplyScalar(mpu),
      Math.min(1, density * 3),
      0.25 + 0.75 * lit,
      mach,
      f.boosting,
      this.weather.cloudInside,
      sunDir,
    );
    const camFwd = this.v2.set(0, 0, -1).applyQuaternion(camera.quaternion);
    const airVis = Math.min(1, density * 3);
    const wingtipStrength = density > 0.02
      ? Math.max(THREE.MathUtils.smoothstep(f.gLoad, 3.2, 7.5) * airVis, f.vortexStrength * 0.65 * airVis)
      : 0;
    const strakeStrength = density > 0.02
      ? Math.max(THREE.MathUtils.smoothstep(Math.abs(f.aoaDeg), 11, 28) * airVis, f.vortexStrength * airVis)
      : 0;
    const contrailStrength = density > 0.08 && density < 0.45 && altKm > 7 ? Math.min(1, this.throttle * 1.4) : 0;
    const emitTo = (local: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 =>
      out.copy(local).applyQuaternion(f.quaternion).divideScalar(mpu).add(f.position);
    const emit = (local: THREE.Vector3): THREE.Vector3 => emitTo(local, this.v3);
    const noz0 = this.model.nozzles[0];
    const noz1 = this.model.nozzles.length > 1 ? this.model.nozzles[1] : noz0;
    this.smokeSunDirTmp.copy(sunDir);
    this.vortex.update(
      dt,
      {
        wingtips: [emitTo(this.model.wingtips[0], this.wTipL), emitTo(this.model.wingtips[1], this.wTipR)],
        strakes: [emitTo(this.model.strakes[0], this.wStrkL), emitTo(this.model.strakes[1], this.wStrkR)],
        nozzles: [emitTo(noz0, this.wNozL), emitTo(noz1, this.wNozR)],
        wingtipStrength,
        strakeStrength,
        contrailStrength,
        boost: Math.max(boost, f.abStage / 3),
        sunDir: this.smokeSunDirTmp,
      },
      camera.position,
      mpu,
      camFwd,
    );

    // Touchdown main-gear tire smoke burst on runway / terrain contact
    if (f.onGround && !this.wasOnGround && speedMps > 15 && density > 0.02) {
      for (const idx of [1, 2] as const) {
        const w = this.model.wheels[idx];
        if (!w) continue;
        emitTo(w, this.vWheel);
        for (let k = 0; k < 4; k++) {
          this.smoke.emit(this.vWheel, 0.55 + k * 0.14, 2.2, 1.35, 0.34, 0xdde2ea);
        }
      }
    }
    this.wasOnGround = f.onGround;

    // Exhaust smoke: only when moving through air (> 15 m/s) so a stationary/grounded jet never
    // stacks overlapping puffs into a blinding white sphere around the airframe.
    if (density > 0.02 && speedMps > 15 && speedMps < 3000 && !f.onGround) {
      const lightOff = f.boosting && !this.wasBoosting;
      const speedFade = THREE.MathUtils.smoothstep(speedMps, 15, 45);
      const haze = (0.05 + 0.1 * this.throttle) * (f.boosting ? 2.6 : 1) * Math.min(1, density * 3) * speedFade;
      const nCount = Math.min(this.model.nozzles.length, this.lastNozzleWorld.length);
      for (let n = 0; n < nCount; n++) {
        const now = emit(this.model.nozzles[n]).clone();
        const last = this.lastNozzleWorld[n];
        if (!last.valid) {
          last.p.copy(now);
          last.valid = true;
        }
        // Fill the path flown this frame only when the nozzle has actually moved (≥ 1.5 m)
        const gapM = last.p.distanceTo(now) * mpu;
        if (gapM >= 1.5) {
          const steps = Math.min(8, Math.max(1, Math.ceil(gapM / 4)));
          for (let k = 1; k <= steps; k++) {
            const p = this.v1.lerpVectors(last.p, now, k / steps);
            this.smoke.emit(p, this.model.length * 0.05, 3.2, 2.4, haze);
          }
          last.p.copy(now);
        }
        if (lightOff) for (let k = 0; k < 6; k++) this.smoke.emit(now, this.model.length * 0.09, 7, 3.0, 0.42);
      }
    } else {
      for (const l of this.lastNozzleWorld) l.valid = false;
    }
    // Airshow smoke trail ('2' key toggle): vibrant colored volumetric plume from center smoke pod
    if (this.airshowSmoke !== 'off' && speedMps > 15 && speedMps < 4500 && !f.onGround) {
      const spec = AIRSHOW_SMOKE_BY_ID[this.airshowSmoke];
      const smokeOrigin = this.model.nozzles.length > 1
        ? this.v2.lerpVectors(this.model.nozzles[0], this.model.nozzles[1], 0.5).setY(this.model.nozzles[0].y + 0.12)
        : this.v2.copy(this.model.nozzles[0]);
      const nowSmoke = emitTo(smokeOrigin, this.v3).clone();
      if (!this.lastAirshowValid) {
        this.lastAirshowWorld.copy(nowSmoke);
        this.lastAirshowValid = true;
      }
      const gapM = this.lastAirshowWorld.distanceTo(nowSmoke) * mpu;
      const airScale = Math.max(0.45, Math.min(1, density * 3));
      const speedFade = THREE.MathUtils.smoothstep(speedMps, 15, 45);
      if (gapM >= 1.2) {
        const steps = Math.min(10, Math.max(1, Math.ceil(gapM / 3.0)));
        for (let k = 1; k <= steps; k++) {
          const p = this.v1.lerpVectors(this.lastAirshowWorld, nowSmoke, k / steps);
          const col = this.airshowSmoke === 'ember' && k % 2 === 0 ? spec.accentHex : spec.colorHex;
          this.smoke.emit(p, this.model.length * 0.072, 4.5, 4.2, 0.58 * airScale * speedFade, col);
        }
        this.lastAirshowWorld.copy(nowSmoke);
      }
    } else {
      this.lastAirshowValid = false;
    }
    this.wasBoosting = f.boosting;
    // Weather in the air the jet is in
    {
      const nb = nearest.bundle;
      nb.surfaceMesh.updateWorldMatrix(true, false);
      const local = this.v1.copy(f.position).applyMatrix4(this.m1.copy(nb.surfaceMesh.matrixWorld).invert());
      const ll = bodyLocalToLatLon(nearest.name, local.x, local.y, local.z);
      const upN = this.v2.subVectors(f.position, nearest.center).normalize();
      const sunUpRaw = upN.dot(this.v3.copy(f.position).negate().normalize());
      const sunUp = Math.max(0, sunUpRaw);
      this.subLat = ll.lat;
      this.subLon = ll.lon;
      this.subSunUp = sunUpRaw;
      const w = this.weather.update(dt, timeSec, {
        world: nearest.name, latDeg: ll.lat, lonDeg: ll.lon, altKm: postAltMslKm, airDensity: density,
        daylight: THREE.MathUtils.smoothstep(sunUp, -0.05, 0.25) * lit,
        airVelMps: this.lv1.copy(f.velocity).multiplyScalar(mpu), up: upN, camera, inside,
        hourIndex: Math.floor(timeSec / 900),
      });
      this.shake = Math.max(this.shake, w.shake * (0.6 + 0.4 * Math.sin(timeSec * 7.3)));
      this.ambient.intensity += w.flash * 2.5;
      this.telemetry.weather = w.label;
      this.telemetry.localTime = this.localSolarTime(nearest, f.position);

      // Daytime star & Milky Way extinction in /fly/ (and /) driven by true MSL altitude,
      // atmospheric scale height, local solar elevation, and active storm overcast.
      if (air && postAltMslKm < air.topKm) {
        const starVis = computeAtmosphericStarVisibility({
          altKm: postAltMslKm,
          scaleHeightKm: air.scaleHeightKm,
          topKm: air.topKm,
          sunUp: sunUpRaw,
          overcast: nearest.name === 'Earth' ? w.overcast : 0,
        });
        setSkyStarVisibility('jet', starVis, () => this.active);
      } else {
        clearSkyStarVisibility('jet');
      }
    }

    // Asteroid belts: real rocks around the jet when it is in one (and slow enough to see them)
    // Not around planets: their neighbourhoods are swept clear (and Neptune sits on the Kuiper belt's edge)
    this.asteroids.update(timeSec, camera.position, speedMps / 1000, !!this.anchor && this.anchor.bundle.definition.category !== 'star');
    for (const r of this.asteroids.near) {
      const c = this.v1.set(r.x / KM_PER_UNIT, r.y / KM_PER_UNIT, r.z / KM_PER_UNIT);
      const hitRock = resolveSurfaceContact(f.position, f.velocity, c, (r.rKm * 0.85) / KM_PER_UNIT, 0.025 / KM_PER_UNIT);
      if (hitRock > 0) {
        f.speed = f.velocity.length();
        this.shake = Math.min(1.5, this.shake + 0.8);
      }
    }
    this.resolveSpacecraftCollisions(f);
    const pxScale = height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    this.smokeNozTmp
      .set(
        (0.5 * (this.wNozL.x + this.wNozR.x) - camera.position.x) * mpu,
        (0.5 * (this.wNozL.y + this.wNozR.y) - camera.position.y) * mpu,
        (0.5 * (this.wNozL.z + this.wNozR.z) - camera.position.z) * mpu,
      );
    this.smokeLightTmp.afterburnerIntensity = Math.max(boost, f.abStage / 3);
    this.smoke.update(dt, camera.position, mpu, pxScale, lit, this.smokeLightTmp);

    // Speed blur: how fast the ground sweeps through the view (speed over height), boost, and
    // the drive in deep space; centred where the jet is actually going
    {
      const sweep = speedMps / Math.max(altKm * 1000, 60);
      const drive = speedMps > 2e4 ? Math.min(0.03, Math.log10(speedMps / 2e4) * 0.012) : 0;
      // The ground only smears once the jet is truly fast: at a few hundred km/h the eye still
      // reads every building (full blur from about 1,000 km/h near the ground)
      const gate = THREE.MathUtils.smoothstep(speedMps, 70, 300);
      // In air a light smear only: hypersonic speeds smeared the whole ground into soup
      const k = density > 0.02
        ? Math.min(0.018, (0.008 * Math.log2(1 + sweep * 2) + (f.boosting ? 0.006 : 0)) * gate)
        : Math.min(0.1, (0.035 * Math.log2(1 + sweep * 4) + (f.boosting ? 0.025 : 0)) * gate + drive);
      const dir = f.velocity.lengthSq() > 0 ? this.v1.copy(f.velocity).normalize() : f.forward(this.v1);
      const v = dir.applyQuaternion(this.q1.copy(camera.quaternion).invert());
      const tn = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      const front = v.z < -0.05;
      const flybyFade = Math.max(0, 1 - this.flightCamera.state.flybyWeight * 1.15);
      const cutGate = this.cutscene || this.flightCamera.state.isCut ? 0 : 1;
      this.telemetry.blur = cutGate * flybyFade * (front ? k : k * 0.4);
      this.telemetry.blurNdc.x = front ? THREE.MathUtils.clamp(v.x / (-v.z * tn * camera.aspect), -1, 1) : 0;
      this.telemetry.blurNdc.y = front ? THREE.MathUtils.clamp(v.y / (-v.z * tn), -1, 1) : 0;
    }

    this.audio.update(timeSec, {
      throttle: this.throttle,
      boost,
      abStage: f.abStage,
      air: density,
      speedMps,
      inside,
      warning: this.scripted ? 0 : this.warning,
      gLoad: f.gLoad,
      altKm,
      greyOut: this.telemetry.greyOut,
      inCloud: this.weather.cloudInside > 0.3,
      airbrake: f.surfaces.airbrake,
      gearDown: this.gearDown,
      buffet: f.buffetFactor,
      touchdownImpulse: f.touchdownImpulse,
    });

    // --- Living Earth & Solar-System AI Bot Traffic (real 3D jets, stunts, & player reactions)
    if (this.botTraffic) {
      const releasedHold = this.botWasHolding && !this.hold;
      this.botWasHolding = this.hold;
      if (this.aircraftReady && !this.hold) {
        this.botTraffic.pool.startAirframeLoads();
      }
      this.botWorldMap.clear();
      for (const b of this.bodies) {
        if (b.noSurface || b.spacecraft || b.cloud) continue;
        let entry = this.botBodyPool.get(b.name);
        if (!entry) {
          const quat = new THREE.Quaternion();
          const bodyRef = b;
          const wrapper: BotWorldBody = {
            name: b.name,
            center: b.center,
            radius: b.radius,
            radiusKm: b.radiusKm,
            quaternion: quat,
            hasAtmosphere: Boolean(b.bundle.atmosphereMesh) || b.name === 'Earth' || b.name === 'Venus' || b.name === 'Mars',
            sampleSurfaceRadius:
              b.name === 'Earth'
                ? (wp: THREE.Vector3) => {
                    // Sample detailed z=13 DEM + conservative local mountain floor for bots within 24 km of player
                    // so bots flying over Himalayas/Everest/Grand Canyon NEVER dive into un-decoded DEM tiles!
                    const kmPerUnitBot = Math.max(bodyRef.radiusKm / Math.max(bodyRef.radius, 1e-6), 1e-6);
                    const maxUnits = 24 / kmPerUnitBot;
                    const distSq = wp.distanceToSquared(this.flight.position);
                    if (distSq <= maxUnits * maxUnits) {
                      const samp = this.surfaceSample(bodyRef, wp, false);
                      const fallbackKm = Math.max(
                        this.localGroundKm,
                        (this.telemetry.terrainElevationM || 0) / 1000,
                      );
                      if (samp.elevKm < 0.05 && fallbackKm > 0.35) {
                        const distKm = Math.sqrt(distSq) * kmPerUnitBot;
                        const decay = THREE.MathUtils.clamp(1 - distKm / 24, 0.35, 1.0);
                        return samp.ellipR + (fallbackKm * decay) / kmPerUnitBot;
                      }
                      return samp.surfR;
                    }
                    const mesh = bodyRef.bundle.surfaceMesh;
                    const ps = mesh.scale.x > 0 ? mesh.scale.y / mesh.scale.x : 1;
                    if (Math.abs(ps - 1) < 1e-6) return bodyRef.radius;
                    mesh.getWorldQuaternion(this.qSurf);
                    const d = this.vSurf.subVectors(wp, bodyRef.center).normalize().applyQuaternion(this.qSurf.invert());
                    const R = bodyRef.radius;
                    return 1 / Math.sqrt((d.x * d.x + d.z * d.z) / (R * R) + (d.y * d.y) / (R * ps * R * ps));
                  }
                : undefined,
          };
          entry = { body: wrapper, quat };
          this.botBodyPool.set(b.name, entry);
        }
        // CRITICAL: use surfaceMesh world quaternion (includes planet's sidereal spin!), NOT unrotated bodyGroup!
        b.bundle.surfaceMesh.getWorldQuaternion(entry.quat);
        (entry.body as { center: THREE.Vector3; radius: number }).center = b.center;
        (entry.body as { radius: number }).radius = b.radius;
        this.botWorldMap.set(b.name, entry.body);
      }
      const nearestBotBody = this.botWorldMap.get(nearest.name);
      if (nearestBotBody) {
        const curRollRad = THREE.MathUtils.degToRad(this.telemetry.rollDeg || 0);
        const rawDRoll = Math.atan2(Math.sin(curRollRad - this.botPrevRollRad), Math.cos(curRollRad - this.botPrevRollRad));
        this.botRollRateRadS = THREE.MathUtils.lerp(
          this.botRollRateRadS,
          dt > 1e-4 ? rawDRoll / dt : 0,
          1 - Math.exp(-8 * dt),
        );
        this.botPrevRollRad = curRollRad;

        const playerObs = {
          position: f.position,
          velocity: f.velocity,
          quaternion: f.quaternion,
          speedMps,
          altKm,
          altMslKm: postAltMslKm,
          rollRateRadS: this.botRollRateRadS,
          gLoad: f.gLoad,
          boosting: f.boosting || f.abStage >= 2,
          maneuver: f.maneuver,
          bodyName: nearest.name,
          lat: this.subLat,
          lon: this.subLon,
          airDensity: density,
        };
        if (releasedHold) {
          // Reseed local encounters fresh right around the player when clicking ENGAGE!
          this.botTraffic.reseedAroundPlayer(nearestBotBody, playerObs);
        }
        const botAmbientDark = THREE.MathUtils.clamp(1 - lit * 1.15, 0, 1);
        const botWorldTint = nearest.name === 'Mars' ? 0xe08056 : nearest.name === 'Saturn' ? 0xf2d9a0 : nearest.name === 'Neptune' ? 0x4da8ff : 0x74beff;
        const placeNow = nearest.name === 'Earth' && altKm < 80 ? placeNameAt(this.subLat, this.subLon, altKm) : null;
        const weatherStr = this.telemetry.weather || 'Clear';
        const stormScore = /storm|thunder|squall/i.test(weatherStr) ? 0.85 : /rain|snow/i.test(weatherStr) ? 0.35 : 0;
        const cloudScore = /overcast|storm/i.test(weatherStr) ? 0.85 : /cloud|fog|mist/i.test(weatherStr) ? 0.55 : 0.25;
        this.botTraffic.update({
          // Freeze bot drift while held behind FlyPreloader so local bots greet you right at ENGAGE!
          dt: this.hold ? 0.0001 : dt,
          timeSec,
          bodiesByName: this.botWorldMap,
          nearestBody: nearestBotBody,
          player: playerObs,
          world: {
            sunElevation: this.subSunUp,
            cloudCover: nearest.name === 'Earth' ? cloudScore : 0,
            stormIntensity: nearest.name === 'Earth' ? stormScore : 0,
            weatherLabel: weatherStr,
            landmarkName: placeNow?.title || this.telemetry.landingName || nearest.name,
          },
          sunDirWorld: sunDir,
          cameraWorldPos: camera.position,
          projectDir: (dir: THREE.Vector3) => this.projectDir(dir, camera, toScreen),
          ambientDarkness: botAmbientDark,
          worldTintHex: botWorldTint,
          suppressHudContacts: this.view === 'flyby',
        });
      }
    }

    // --- Myth × Machine · Legend Valorant-style reactive flight triggers
    this.updateMythFlightTriggers(dt, timeSec, mach, density);

    // --- Telemetry for the HUD, then the cockpit displays
    this.fillTelemetry(camera, width, height, toScreen, nearest, kmPerUnit, density, mach, speedMps, timeSec, tgt);
    if (this.audio.started && !this.scripted) {
      const onEarth = nearest.name === 'Earth';
      const place = onEarth && altKm < 80 ? placeNameAt(this.subLat, this.subLon, altKm) : null;
      this.director.update({
        timeSec, nearest: nearest.name, altKm, radiusKm: nearest.radiusKm, speedMps, mach, air: density,
        gLoad: f.gLoad, warning: this.warning, skyEvent: this.telemetry.skyEvent, inCloud: this.weather.cloudInside > 0.3,
        sunUp: this.subSunUp, lat: this.subLat, lon: this.subLon,
        country: place?.country ?? '', atSea: onEarth && altKm < 80 && placeAtSea(),
        earthDistKm: this.telemetry.earthDistKm,
      });
    }
    const hudW = this.cutscene || this.landing ? 0 : this.flightCamera.state.hudGlassWeight;
    this.hudGlass?.update(this.telemetry, hudW > 0.02, hudW);
    if (this.canopyArch) {
      const showArch =
        !this.cutscene &&
        !this.landing &&
        this.flightCamera.view === 'cockpit' &&
        (this.telemetry.helmetWeight ?? 0) < 0.35 &&
        interiorW > 0.45;
      const archSunK = THREE.MathUtils.clamp(
        Math.max(this.telemetry.sunNdc.k, this.telemetry.canopySun.k, this.telemetry.sunInView),
        0,
        1,
      );
      this.canopyArch.update({
        visible: showArch,
        headingDeg: this.telemetry.headingDeg,
        sunNdcX: this.telemetry.sunNdc.x,
        sunNdcY: this.telemetry.sunNdc.y,
        sunStrength: archSunK,
        cloudMoisture: this.weather.cloudInside,
        aoaDeg: f.aoaDeg,
        cautionActive: Boolean(this.warning || this.terrainWarning || f.overGWarning),
        timeSec,
        rollDeg: this.telemetry.rollDeg,
      });
    }
    if (this.controls) {
      const dest = this.destinations();
      const active = dest.items.findIndex((d) => d.row.active);
      this.destScroll = THREE.MathUtils.clamp(active - 4, 0, Math.max(0, dest.items.length - 9));
      const rows = dest.items.slice(this.destScroll, this.destScroll + 9).map((d) => d.row);
      const inp = this.lastInput;
      this.controls.update(dt, timeSec, inp.pitch, inp.roll, this.throttle, this.gearDown, this.abArmed, dest.title, rows, inside, {
        airbrake: f.airbrakeActive,
        fbwMode: f.fbwMode,
        flapMode: f.flapMode,
        buffet: f.buffetFactor,
        gLoad: f.gLoad,
        abStage: f.abStage,
        onGround: f.onGround,
        speedMps,
      });
    }
    if (this.cockpit?.group.visible) {
      if (!this.navPoints.length) {
        for (const n of NAV_WORLDS) {
          const b = this.bodyIndex.get(n);
          if (b) this.navPoints.push({ name: n, x: 0, z: 0, colour: b.bundle.definition.physical.colorHex ?? '#aab' });
        }
      }
      for (const p of this.navPoints) {
        const b = this.bodyIndex.get(p.name);
        if (b) {
          p.x = b.center.x;
          p.z = b.center.z;
        }
      }
      this.cockpit.update(this.telemetry, this.navPoints, { x: f.position.x, z: f.position.z }, tgt ? { x: tgt.center.x, z: tgt.center.z } : null);
    }
  }

  private measureHudInsets(): void {
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    if (now - this.hudInsetMeasuredAt < 400 && this.hudInsetMeasuredAt >= 0) return;
    this.hudInsetMeasuredAt = now;
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      this.measuredBottomInset = 28;
      this.measuredTopInset = 0;
      return;
    }
    let safeBottom = 0;
    let safeTop = 0;
    if (typeof getComputedStyle !== 'undefined') {
      const cs = getComputedStyle(document.documentElement);
      const pb = parseFloat(cs.scrollPaddingBottom);
      const pt = parseFloat(cs.scrollPaddingTop);
      if (Number.isFinite(pb)) safeBottom = pb;
      if (Number.isFinite(pt)) safeTop = pt;
    }
    let creditsH = 0;
    const el = document.querySelector<HTMLElement>('.photoreal-attribution');
    if (el && el.style.display !== 'none') {
      const rect = el.getBoundingClientRect();
      const fromBottom = rect.height > 0 ? Math.max(0, Math.ceil(window.innerHeight - rect.top)) : 0;
      creditsH = Math.max(el.offsetHeight, fromBottom);
    }
    this.measuredBottomInset = Math.round(creditsH + safeBottom);
    this.measuredTopInset = Math.round(safeTop);
  }

  private activeHudExclusions(width: number, height: number): readonly HudSafeRect[] | undefined {
    // Both ordinary default HUD (!fullHud) and full HUD (fullHud) render the lower-left LOC
    // and lower-right FLT tactical panels; only suppress exclusions when HUD is explicitly hidden.
    if (this.hudHidden || width < 320 || height < 240) return undefined;
    this.measureHudInsets();
    const bottomInset = this.measuredBottomInset;
    const topInset = this.measuredTopInset;
    if (
      width !== this.cachedHudW ||
      height !== this.cachedHudH ||
      bottomInset !== this.cachedHudBottomInset ||
      topInset !== this.cachedHudTopInset
    ) {
      this.cachedHudW = width;
      this.cachedHudH = height;
      this.cachedHudBottomInset = bottomInset;
      this.cachedHudTopInset = topInset;
      const zones = tacticalExclusionZones(width, height, bottomInset, topInset);
      for (let i = 0; i < 2; i++) {
        const z = zones[i];
        const dst = this.hudSafeRects[i];
        if (z) {
          dst.x0 = THREE.MathUtils.clamp(z.l / width, 0, 1);
          dst.y0 = THREE.MathUtils.clamp(z.t / height, 0, 1);
          dst.x1 = THREE.MathUtils.clamp(z.r / width, 0, 1);
          dst.y1 = THREE.MathUtils.clamp(z.b / height, 0, 1);
        } else {
          dst.x0 = 0;
          dst.y0 = 0;
          dst.x1 = 0;
          dst.y1 = 0;
        }
      }
    }
    return this.hudSafeRects;
  }

  private placeCamera(dt: number, camera: THREE.PerspectiveCamera, nearest: BodyInfo, kmPerUnit: number, density: number, timeSec: number, viewW: number, viewH: number): void {
    const f = this.flight;
    const upm = 1 / (kmPerUnit * 1000); // units per metre
    // The landing cutscene has its own camera beside the runway
    if (this.placeCutsceneCamera(camera)) {
      camera.near = 2e-6;
      camera.far = Math.max(1.25e8, camera.position.length() * 2.5);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      return;
    }

    this.shake = Math.max(0, this.shake - dt * 1.5);
    const speedMps = f.velocity.length() / unitsPerMps(kmPerUnit);
    const shownAltKm = Math.max(0, (f.position.distanceTo(nearest.center) - nearest.radius) * (nearest.radiusKm / nearest.radius));
    const hasHorizon = !nearest.noSurface && !nearest.cloud && shownAltKm < nearest.radiusKm * 20;
    const planetUp = hasHorizon ? this.vVertical : this.v1.set(0, 1, 0);

    const eff = this.flightCamera.update({
      dt,
      timeSec,
      aspect: camera.aspect,
      upm,
      kmPerUnit,
      airDensity: density,
      speedMps,
      mach: density > 0 ? f.mach : 0,
      gLoad: f.gLoad,
      aoaDeg: f.aoaDeg,
      aosDeg: f.aosDeg,
      throttle: this.throttle,
      boosting: f.boosting,
      afterburnerStage: f.abStage,
      airbrakeActive: f.airbrakeActive,
      buffetFactor: f.buffetFactor,
      cobraT: f.cobraT,
      fbwMode: f.fbwMode,
      shakeInput: this.shake,
      vibration: this.telemetry.vibration,
      jetPosition: f.position,
      jetQuaternion: f.quaternion,
      jetVelocity: f.velocity,
      jetRates: f.rates,
      jetLengthM: this.model?.length ?? 14,
      eyeLocal: this.model!.eye,
      goproMountLocal: this.model!.goproMount,
      nearestCenter: nearest.noSurface || nearest.cloud ? null : nearest.center,
      nearestRadius: nearest.radius,
      hasHorizon,
      planetUp,
      sampleSurfaceRadius: (worldPoint) => this.surfaceRadius(nearest, worldPoint),
      lookTarget: this.look,
      lookDragging: this.lookDrag,
      mouseHeadActive: this.mouseHead,
      lastHeadMoveMs: this.lastHeadMove,
      nowMs: performance.now(),
      insideFovTarget: this.insideFov,
      chaseDistTarget: (this.model?.length ?? 14) * this.chaseZoomScale,
      chaseZoomScale: this.chaseZoomScale,
      airframeEnvelope: this.model?.getEnvelope(),
      gearDown: this.gearDown,
      onGround: f.onGround,
      cloudInside: this.weather.cloudInside,
      hudExclusions: this.activeHudExclusions(viewW, viewH),
      cutsceneActive: !!this.cutscene,
      landingActive: !!this.landing,
    });

    camera.position.copy(eff.worldPosition);
    camera.quaternion.copy(eff.quaternion);
    camera.fov = eff.preWarpFovDeg;
    camera.near = eff.near;
    camera.far = eff.far;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    this.onCameraPlaced?.(eff, camera.aspect);
  }

  /** Re-render the cube map that lights and reflects the jet. Called inside the floating-origin draw. */
  public captureEnvironment(renderer: THREE.WebGLRenderer, scene: THREE.Scene): void {
    if (!this.active || renderer.getContext?.()?.isContextLost?.()) return;
    if (!this.envTargetChecked) {
      this.envTargetChecked = true;
      const isWebGL2 = renderer.capabilities?.isWebGL2 ?? false;
      const canHalfFloat = isWebGL2
        ? renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float')
        : renderer.extensions.has('EXT_color_buffer_half_float');
      if (!canHalfFloat && this.envFaceTarget.texture.type !== THREE.UnsignedByteType) {
        this.envFaceTarget.dispose();
        this.envFaceTarget = new THREE.WebGLRenderTarget(256, 256, { type: THREE.UnsignedByteType });
        (this.envClean.material as THREE.ShaderMaterial).uniforms.tSrc.value = this.envFaceTarget.texture;
      }
    }
    {
      // The mirrors, live, while the cockpit is in view (even partially mid-transition)
      const interiorW = this.cutscene ? 0 : this.flightCamera.state.interiorWeight;
      const inside = interiorW > 0.35 && this.mirrorCount > 0;
      const fwd = this.flight.forward(this.vMirF);
      this.vMirU.set(0, 1, 0).applyQuaternion(this.flight.quaternion);
      const viewport = renderer.getViewport(this.envOuterViewport);
      this.mirror.render(renderer, scene, fwd, this.vMirU, Math.max(1e-6, this.lastAltUnits * 0.02), inside);
      // The cockpit displays' 3D views (synthetic vision ahead, the moving map below)
      const insideAny = interiorW > 0.12 && !this.cutscene && this.mfdCount > 0 && perf.tier !== 'low';
      this.mfd.renderViews(renderer, scene, fwd, this.vMirU, this.vVertical, 1 / this.lastKmPerUnit, this.telemetry.altKm, Math.max(1e-6, this.lastAltUnits * 0.02), insideAny);
      // The canopy reflects the cockpit and the world beyond it: captured from the eye every few
      // frames (six draws of the cockpit each time; the reflection is faint, a lag never shows)
      if (insideAny && this.model && this.cockpitCubeFrame++ % (perf.tier === 'high' ? 6 : 10) === 0) {
        const bubble = this.model.canopyBubble;
        const wasVisible = bubble?.visible ?? false;
        if (bubble) bubble.visible = false;
        this.model.root.updateMatrixWorld(true);
        this.cockpitCube.position.copy(this.model.eye);
        this.model.root.localToWorld(this.cockpitCube.position);
        const target = renderer.getRenderTarget();
        const autoClear = renderer.autoClear;
        renderer.autoClear = true;
        // Beyond the cockpit the reflected ray leaves through the far side of the canopy: there it
        // sees the real world (the sky, the ground, the Sun), so the outside cube is the background
        // (a sphere of it rather than the scene's background: three.js draws a background with a
        // hidden mesh of its own, whose shader nothing could prepare ahead, 0.3 s on first use)
        this.cockpitSky ??= this.makeCockpitSky();
        this.cockpitSky.position.copy(this.cockpitCube.position);
        this.cockpitSky.visible = true;
        // The shadow maps are the frame's own: re-rendering them for each of the six faces was
        // most of this capture's cost
        const shadowAuto = renderer.shadowMap.autoUpdate;
        renderer.shadowMap.autoUpdate = false;
        this.cockpitCube.update(renderer, this.overlayScene);
        renderer.shadowMap.autoUpdate = shadowAuto;
        this.cockpitSky.visible = false;
        renderer.setRenderTarget(target);
        renderer.autoClear = autoClear;
        if (bubble) bubble.visible = wasVisible;
        // Sampled directly by the glass (no prefiltered copy to remake: see JetModel.setGlassReflection)
        this.model.setGlassReflection(this.cockpitCube.renderTarget.texture);
      }
      // Trees, low over Earth's 3D tiles
      const photo = PhotorealEarth.current;
      const earthB = this.bodyIndex.get('Earth');
      const low = this.telemetry.nearest === 'Earth' && this.telemetry.altKm < 1.6 && !!photo?.showing && !!earthB && perf.tier !== 'low';
      if (low && photo && earthB) {
        this.groundCover ??= new GroundCover();
        this.groundCover.attach(earthB.bundle.surfaceMesh);
        this.groundCover.setVisible(true);
        const gc = this.groundCover;
        gc.setSeason(photo.dayOfYearNow, this.telemetry.lat ?? 45, performance.now() / 1000);
        const surf = earthB.bundle.surfaceMesh;
        gc.setArea(1 / this.lastKmPerUnit);
        if (gc.captureDue) {
          // Each loaded tile's geometric error, so the trees go only on the fine ones (built only
          // when a capture runs; `engineData`, not the old `cached`, which logs a warning on every
          // read: read for every tile every frame, that was 40% of the page's script time)
          const tileErrors = new Map<THREE.Object3D, number>();
          for (const tile of photo.tiles.visibleTiles as Set<{ geometricError?: number; engineData?: { scene?: THREE.Object3D } }>) {
            const sc = tile.engineData?.scene;
            if (sc && typeof tile.geometricError === 'number') tileErrors.set(sc, tile.geometricError);
          }
          photo.withNeutralLight(() => gc.capture(renderer, photo.tiles.group, surf, this.vVertical, 1 / this.lastKmPerUnit, this.telemetry.altKm, tileErrors));
        }
        // Their shadows on the ground, towards the far side from the Sun
        gc.renderShadow(renderer, surf, this.lastSunDir, this.vVertical, 1 / this.lastKmPerUnit, this.lastSunUp);
        gc.setSky(this.lastSunUp);
        photo.setTreeShadow(gc.shadowTexture, gc.shadowMatrix);
      } else {
        this.groundCover?.setVisible(false);
        photo?.setTreeShadow(null, null);
      }
      renderer.setViewport(viewport);
    }
    // One face of the cube a turn, the six in the same time the whole cube took before: drawn all
    // at once it was the whole world six times in one frame (a 60-270 ms hitch every 12th frame)
    const envCadence = Math.max(1, Math.round((perf.settings.envEvery * (perf.scale < 0.78 ? 2 : 1)) / 6));
    if (this.envFrame++ % envCadence !== 0) return;
    const altUnits = Math.max(1e-6, this.lastAltUnits);
    for (const c of this.envCamera.children as THREE.PerspectiveCamera[]) {
      c.near = Math.max(2e-6, altUnits * 0.02);
      c.far = 1.25e8;
      c.updateProjectionMatrix();
    }
    this.envCamera.position.set(0, 0, 0);
    this.envCamera.updateMatrixWorld(true);
    // Leave the renderer exactly as found: a leaked target, viewport or clear state would show as a
    // black frame every time the cube refreshes
    const target = renderer.getRenderTarget();
    const viewport = renderer.getViewport(this.envViewport);
    const scissor = renderer.getScissor(this.envScissor);
    const scissorTest = renderer.getScissorTest();
    const autoClear = renderer.autoClear;
    const shadowAuto = renderer.shadowMap.autoUpdate;
    try {
      renderer.autoClear = true;
      renderer.shadowMap.autoUpdate = false;
      if (this.envCamera.coordinateSystem !== renderer.coordinateSystem) {
        this.envCamera.coordinateSystem = renderer.coordinateSystem;
        this.envCamera.updateCoordinateSystem();
      }
      const face = this.envFace;
      // Drawn on its own first, then copied into the cube cleaned: a single NaN pixel anywhere in
      // the scene (a star with a NaN colour did it) was blurred over the whole lighting map, and
      // every material of the jet lit by it went black, inside and out
      renderer.setRenderTarget(this.envFaceTarget);
      renderer.render(scene, this.envCamera.children[face] as THREE.PerspectiveCamera);
      renderer.setRenderTarget(this.envTarget, face);
      this.envClean.render(renderer);
      this.envFace = (face + 1) % 6;
      // Re-filtered for the jet's materials once the cube is whole again
      if (this.envFace === 0) this.envTarget.texture.needsPMREMUpdate = true;
    } finally {
      renderer.shadowMap.autoUpdate = shadowAuto;
      renderer.setRenderTarget(target);
      renderer.setViewport(viewport);
      renderer.setScissor(scissor);
      renderer.setScissorTest(scissorTest);
      renderer.autoClear = autoClear;
    }
  }

  /**
   * True distance from the jet to a world's surface, km. The drawn worlds may be enlarged, which
   * pads the drawn space between them; the ephemeris has the real centre-to-centre distance. The
   * jet sits off its nearest world at the true radius plus its altitude, in the direction it has
   * in the scene (directions are the same in both).
   */
  private trueGapKm(target: BodyInfo, nearest: BodyInfo, altKm: number): number {
    if (target === nearest) return altKm;
    if (target.spacecraft) {
      const dUnits = target.center.distanceTo(this.flight.position);
      const closeThreshold = Math.max(8, target.radius * 24);
      if (dUnits < closeThreshold) {
        const scKmPerUnit = (target.radiusKm > 0 ? target.radiusKm : 0.05) / Math.max(target.radius, 0.05);
        return Math.max(0, (dUnits - target.radius) * scKmPerUnit);
      }
      return Math.max(0, dUnits * KM_PER_UNIT);
    }
    const tp = this.physicalKm(target.name);
    const np = this.physicalKm(nearest.name);
    const dp = Math.hypot(tp[0] - np[0], tp[1] - np[1], tp[2] - np[2]);
    const toT = this.v1.subVectors(target.center, nearest.center);
    const toJ = this.v2.subVectors(this.flight.position, nearest.center);
    const cos = toT.lengthSq() > 0 && toJ.lengthSq() > 0 ? toT.normalize().dot(toJ.normalize()) : 1;
    const lp = nearest.radiusKm + altKm;
    const d = Math.sqrt(Math.max(0, dp * dp + lp * lp - 2 * dp * lp * cos));
    return Math.max(0, d - target.radiusKm);
  }

  private projectDir(dir: THREE.Vector3, camera: THREE.PerspectiveCamera, toScreen: NdcToScreen): { x: number; y: number; on: boolean; angle: number } | null {
    const v = this.v3.copy(dir).applyQuaternion(this.q1.copy(camera.quaternion).invert());
    const t = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const behind = v.z >= 0;
    const nx = v.x / (-v.z * t * camera.aspect);
    const ny = v.y / (-v.z * t);
    const angle = Math.atan2(v.y, v.x);
    if (behind || Math.abs(nx) > 1 || Math.abs(ny) > 1) return { x: 0, y: 0, on: false, angle };
    const p = toScreen(nx, ny);
    return p ? { x: p.x, y: p.y, on: true, angle } : { x: 0, y: 0, on: false, angle };
  }

  private fillTelemetry(
    camera: THREE.PerspectiveCamera, width: number, height: number, toScreen: NdcToScreen, nearest: BodyInfo,
    kmPerUnit: number, density: number, mach: number, speedMps: number, timeSec: number, tgt: BodyInfo | null
  ): void {
    const f = this.flight;
    const t = this.telemetry;
    // Shown altitude: both AGL (above actual displaced terrain/buildings) and MSL (above sea level / ellipsoid)
    const surfSampleNow = this.surfaceSample(nearest, f.position, true);
    const distNow = nearest.center.distanceTo(f.position);
    const aglLift = nearest.radius - surfSampleNow.surfR;
    const mslLift = nearest.radius - surfSampleNow.ellipR;
    const shownAltKm = gapKm(distNow + aglLift, nearest.radius, nearest.radiusKm);
    const shownMslKm = gapKm(distNow + mslLift, nearest.radius, nearest.radiusKm);
    t.active = true;
    t.width = width;
    t.height = height;
    t.timeSec = timeSec;
    t.speedMps = speedMps;
    t.altKm = shownAltKm;
    t.altitudeAglM = Math.max(0, shownAltKm * 1000);
    t.altitudeMslM = Math.max(0, shownMslKm * 1000);
    t.terrainElevationM = Math.max(0, surfSampleNow.elevKm * 1000);
    t.terrainWarning = this.scripted ? false : this.terrainWarning;
    t.gpwsMode = this.scripted ? 'none' : this.gpwsMode;
    if (nearest.name === 'Earth') {
      const local = this.v1.copy(f.position).applyMatrix4(this.m1.copy(nearest.bundle.surfaceMesh.matrixWorld).invert());
      const ll = bodyLocalToLatLon('Earth', local.x, local.y, local.z);
      t.lat = ll.lat;
      t.lon = ll.lon;
    } else {
      t.lat = undefined;
      t.lon = undefined;
    }
    if (!nearest.noSurface && !nearest.cloud && nearest.name !== 'Sun') {
      const local = this.v1.copy(f.position).applyMatrix4(this.m1.copy(nearest.bundle.surfaceMesh.matrixWorld).invert());
      const ll = bodyLocalToLatLon(nearest.name, local.x, local.y, local.z);
      t.bodyLat = ll.lat;
      t.bodyLon = ll.lon;
    } else {
      t.bodyLat = undefined;
      t.bodyLon = undefined;
    }
    t.sunDistKm = f.position.length() * KM_PER_UNIT;
    // Near Earth its drawn size is exaggerated (the local scale is not the Solar System's): there
    // the height says it; elsewhere the positions are at true scale
    const earthB = this.bodyIndex.get('Earth');
    t.earthDistKm = nearest.name === 'Earth' ? shownAltKm + nearest.radiusKm : earthB ? f.position.distanceTo(earthB.center) * KM_PER_UNIT : 0;
    t.nearest = nearest.name;
    t.anchor = this.anchor?.name ?? '';
    t.airWorld = density > 0 ? nearest.name : '';
    t.airDensity = density;
    t.mach = mach;
    t.gLoad = f.gLoad;
    t.throttle = this.throttle;
    t.boost = f.boosting ? 1 : 0;
    t.boostEnergy = f.boostEnergy;
    t.assist = this.assist;
    t.aligning = (this.keys.has('z') && !this.keys.has('shift') && !this.zFpvHoldLatched) || this.touchAlign;
    t.view = this.view;
    t.landingName = this.landing?.name ?? '';
    t.speedTier = SPEED_TIERS[this.speedTier].label;
    const inCloud = this.weather.cloudInside > 0.3;
    if (inCloud && !this.wasInCloud) this.radio('In cloud · on instruments');
    this.wasInCloud = inCloud;
    this.radioT = Math.max(0, this.radioT - 1 / 60);
    t.radio = this.radioT > 0 ? this.radioText : '';
    t.askPitch = this.pitchUnasked;
    t.transitName = this.transit?.name ?? '';
    if (!this.transit) t.transitKm = 0;
    t.destinationName = this.earthDestination?.name ?? '';
    {
      const w = this.waypoint;
      const wpw = w && t.lat !== undefined && t.lon !== undefined ? this.waypointWorld(nearest, new THREE.Vector3()) : null;
      if (w && wpw && t.lat !== undefined && t.lon !== undefined) {
        const distKm = greatCircleKm(t.lat, t.lon, w.lat, w.lon);
        const p1 = THREE.MathUtils.degToRad(t.lat), p2 = THREE.MathUtils.degToRad(w.lat), dl = THREE.MathUtils.degToRad(w.lon - t.lon);
        const brg = (THREE.MathUtils.radToDeg(Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl))) + 360) % 360;
        const p = this.projectDir(wpw.sub(camera.position), camera, toScreen);
        const gs = Math.max(0.01, f.velocity.length() * kmPerUnit); // km/s
        t.waypoint = { name: w.name, distKm, bearingDeg: brg, etaS: distKm / gs, x: p?.x ?? 0, y: p?.y ?? 0, on: !!p?.on, angle: p?.angle ?? 0 };
        if (!w.arrived && distKm < 4) {
          w.arrived = true;
          this.radio(`Over ${w.name} · L to land`, 6);
        }
      } else t.waypoint = null;
    }
    t.hasHome = !!this.home;
    t.landMenu = this.landMenu;
    t.gearDown = this.gearDown;
    t.weatherMode = this.weather.mode;
    t.abArmed = this.abArmed;
    const camState = this.flightCamera.state;
    const isCutscene = !!this.cutscene;
    const isLanding = !!this.landing;
    t.lens = !isCutscene && !isLanding && camState.goproWeight > 0.01 ? 'gopro' : null;
    t.goproWeight = isCutscene || isLanding ? 0 : camState.goproWeight;
    t.goproProjectionWeight = isCutscene || isLanding ? 0 : camState.goproProjectionWeight;
    t.helmetWeight = isCutscene || isLanding ? 0 : camState.helmetWeight;
    t.interiorWeight = isCutscene || isLanding ? 0 : camState.interiorWeight;
    t.hudGlassWeight = isCutscene || isLanding ? 0 : camState.hudGlassWeight;
    t.externalHudWeight = isCutscene ? 0 : camState.externalHudWeight;
    t.flybyWeight = isCutscene || isLanding ? 0 : camState.flybyWeight;
    t.preWarpFovDeg = camera.fov;
    t.displayedFovDeg = camState.displayedFovDeg;
    t.goproLensMode = camState.goproLensMode;
    t.goproRollMode = camState.goproRollMode;
    t.flightLensStyle = camState.flightLensStyle;
    t.lensK1 = isCutscene || isLanding ? 0 : camState.lensK1;
    t.lensK2 = isCutscene || isLanding ? 0 : camState.lensK2;
    t.isCameraCut = camState.isCut;
    t.exposureTargetBias = camState.exposureTargetBias;
    t.cameraHorizonDistKm =
      !nearest.noSurface && !nearest.cloud
        ? computeSphericalHorizonMetrics(nearest.radiusKm, shownAltKm, camera.fov).horizonDistanceKm
        : 0;
    t.sunInView = this.flare.inView;
    {
      const sc = this.flare.screen;
      const onScreen = sc.z > 0 && Math.abs(sc.x) < 1.6 && Math.abs(sc.y) < 1.6;
      const interiorGlow = isCutscene ? 0 : camState.interiorWeight;
      t.canopySun = { x: sc.x, y: sc.y, k: interiorGlow > 0.01 && onScreen ? Math.min(1, this.flare.inView * 1.4 + 0.15) * this.lastLit * interiorGlow : 0 };
      // God rays: in air, the Sun in front (even a little off the frame), above the horizon
      const near = sc.z > 0 && Math.abs(sc.x) < 2.2 && Math.abs(sc.y) < 2.2;
      t.sunNdc = { x: sc.x, y: sc.y, k: near ? this.lastLit * Math.max(0, 1 - Math.hypot(sc.x, sc.y) / 2.75) : 0 };
      // Signed G-effect: +5..+9 G greys/blacks out; -1.8..-3.8 G induces arterial redout (cockpit pilot eyes only)
      const cockpitWeight = isCutscene ? 0 : THREE.MathUtils.clamp(camState.interiorWeight * (1 - camState.goproWeight * 0.5), 0, 1);
      const activeGWindow = cockpitWeight > 0.1 && t.airDensity > 0;
      const posG = activeGWindow ? THREE.MathUtils.smoothstep(f.gLoad, 5, 9) * cockpitWeight : 0;
      const negG = activeGWindow ? THREE.MathUtils.smoothstep(-f.gLoad, 1.8, 3.8) * cockpitWeight : 0;
      const gTarget = posG - negG;
      const dtT = Math.min(0.1, Math.max(0, timeSec - this.lastTelemetrySec));
      this.lastTelemetrySec = timeSec;
      const gRate = Math.abs(gTarget) > Math.abs(t.greyOut) ? 0.9 : 1.7;
      t.greyOut += (gTarget - t.greyOut) * Math.min(1, dtT * gRate);
    }
    t.skyEvent = this.sky.label;
    if (!t.skyEvent) {
      const inBelt = this.asteroids.beltAt(this.flight.position);
      if (inBelt.k > 0.15 && inBelt.name) t.skyEvent = `${inBelt.name.toUpperCase()} · ROCKS ALL AROUND`;
    }
    t.vibration = Math.min(1, 0.25 + this.throttle * 0.45 + (f.boosting ? 0.4 : 0) + this.shake * 0.5);
    t.warning = this.scripted ? 0 : this.warning;
    t.heat = this.heat;
    t.helpOpen = this.helpOpen;
    t.fullHud = this.fullHud;
    t.muted = this.audio.muted;
    t.invertPitch = this.invertPitch;
    const shownFov = isCutscene || isLanding ? camera.fov : camState.displayedFovDeg;
    t.pxPerDeg = (height / 2) / Math.tan(THREE.MathUtils.degToRad(Math.max(10, shownFov) / 2)) * Math.tan(THREE.MathUtils.degToRad(1));

    // Phase 2 propulsion, aerodynamic, FBW, maneuver & cockpit state
    t.airframeId = f.airframeId;
    t.airframeName = this.airframe.anchors.name;
    t.massKg = f.massKg;
    t.dryMassKg = f.dryMassKg;
    t.fuelKg = f.fuelKg;
    t.maxFuelKg = f.maxFuelKg;
    t.fuelFrac = f.maxFuelKg > 0 ? THREE.MathUtils.clamp(f.fuelKg / f.maxFuelKg, 0, 1) : 1;
    t.fuelFlowKgS = f.fuelFlowKgS;
    t.thrustN = f.thrustN;
    t.maxDryThrustN = f.maxDryThrustN;
    t.maxWetThrustN = f.maxWetThrustN;
    t.abStage = f.abStage;
    t.supercruise = f.supercruise;
    t.twRatio = f.twRatio;
    t.gravityMps2 = f.gravityMps2;
    t.iasMps = f.iasMps;
    t.tasMps = f.tasMps > 0 ? f.tasMps : speedMps;
    t.dynamicPressurePa = f.dynamicPressurePa;
    t.ambientTempK = f.ambientTempK;
    t.ambientPressurePa = f.ambientPressurePa;
    t.soundMps = f.soundMps;
    t.aoaDeg = f.aoaDeg;
    t.aosDeg = f.aosDeg;
    t.fpvAngleDeg = f.fpvAngleDeg;
    t.verticalSpeedMps = f.verticalSpeedMps;
    t.specificExcessPowerMps = f.specificExcessPowerMps;
    t.gPeak = f.gPeak;
    t.gMin = f.gMin;
    t.gEffect = t.greyOut;
    t.cornerSpeedMps = f.cornerSpeedMps;
    t.stallSpeedMps = f.stallSpeedMps;
    t.cl = f.cl;
    t.cd = f.cd;
    t.liftN = f.liftN;
    t.dragN = f.dragN;
    t.stallFactor = f.stallFactor;
    t.vortexStrength = f.vortexStrength;
    t.groundEffect = f.groundEffect;
    t.onGround = f.onGround;
    t.touchdownImpulse = f.touchdownImpulse;
    t.fbwMode = f.fbwMode;
    t.flapMode = f.flapMode;
    t.airbrakeActive = f.airbrakeActive;
    t.wheelBrakeActive = f.wheelBrakeActive;
    t.highGActive = f.highGActive;
    t.fpvHoldActive = f.fpvHoldActive;
    t.tvcActive = f.tvcActive;
    t.maneuver = f.maneuver;
    t.maneuverTimerSec = f.maneuverTimerSec;
    t.spinWarning = f.spinWarning;
    t.alphaWarning = f.alphaWarning;
    t.overGWarning = f.overGWarning;
    t.surfaces = f.surfaces;
    t.headOffset = !isCutscene && camState.interiorWeight > 0.05 ? camState.headOffset : { x: 0, y: 0, z: 0 };
    t.mfdPages = this.mfd.getPages();

    // Attitude against the local horizon (or the ecliptic far from any world)
    const fwd = f.forward(new THREE.Vector3());
    const jetUp = new THREE.Vector3(0, 1, 0).applyQuaternion(f.quaternion);
    const jetRight = new THREE.Vector3(1, 0, 0).applyQuaternion(f.quaternion);
    t.hasHorizon = shownAltKm < nearest.radiusKm * 20;
    const up = t.hasHorizon ? new THREE.Vector3().subVectors(f.position, nearest.center).normalize() : new THREE.Vector3(0, 1, 0);
    t.pitchDeg = THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(fwd.dot(up), -1, 1)));
    const upProj = up.clone().addScaledVector(fwd, -fwd.dot(up));
    t.rollDeg = upProj.lengthSq() > 1e-10 ? THREE.MathUtils.radToDeg(Math.atan2(upProj.dot(jetRight), upProj.dot(jetUp))) : 0;
    const pole = new THREE.Vector3(0, 1, 0).applyQuaternion(nearest.bundle.bodyGroup.quaternion);
    const north = new THREE.Vector3();
    const east = new THREE.Vector3();
    this.flightCamera.getContinuousNorthEast(up, pole, north, east);
    const fh = fwd.clone().addScaledVector(up, -fwd.dot(up));
    if (fh.lengthSq() > 1e-10) {
      t.headingDeg = (THREE.MathUtils.radToDeg(Math.atan2(fh.dot(east), fh.dot(north))) + 360) % 360;
    }

    const nose = this.projectDir(fwd, camera, toScreen);
    t.nose = nose && nose.on ? { x: nose.x, y: nose.y } : null;
    const vd = f.velocity.lengthSq() > 0 ? f.velocity.clone().normalize() : fwd;
    const fpv = this.projectDir(vd, camera, toScreen);
    t.fpv = fpv && fpv.on ? { x: fpv.x, y: fpv.y } : null;

    // Target and the major worlds
    t.target = this.target;
    if (tgt) {
      const to = new THREE.Vector3().subVectors(tgt.center, f.position);
      const d = to.length();
      const surfUnits = Math.max(0, d - tgt.radius);
      const dKm = this.trueGapKm(tgt, nearest, shownAltKm);
      t.targetDistKm = dKm;
      // Closing rate in render units, shown in the km of the gap it is closing
      const closingUnits = f.velocity.dot(to.normalize());
      t.closingMps = surfUnits > 0 ? (closingUnits * (dKm / surfUnits)) * 1000 : closingUnits / unitsPerMps(kmPerUnit);
      t.targetEtaS = closingUnits > 1e-12 ? surfUnits / closingUnits : Infinity;
      // Suppress target chevron when flying inside the target planet's own atmosphere / near surface
      const onSameWorld = tgt === nearest && shownAltKm < nearest.radiusKm * 0.5;
      t.targetScreen = onSameWorld ? null : this.projectDir(to, camera, toScreen);
    } else {
      t.targetScreen = null;
    }
    t.markers.length = 0;
    // In a daytime sky the planets are not visible: no labels for them (the Moon still shows)
    const daySky = t.airDensity > 0.05 && this.lastSunUp > 0.02;
    for (const name of TARGET_ORDER) {
      const b = this.bodyIndex.get(name);
      if (!b || name === this.target) continue;
      if (daySky && name !== 'Moon') continue;
      const to = new THREE.Vector3().subVectors(b.center, camera.position);
      const d = b.center.distanceTo(f.position);
      // Moons and spacecraft only near their planet, so the sky isn't cluttered
      if (b.bundle.definition.category === 'moon' && d > 3500) continue;
      if (b.spacecraft && d > 4500) continue;
      const p = this.projectDir(to, camera, toScreen);
      if (!p || !p.on) continue;
      // Skip worlds that already fill a good part of the view
      const ang = Math.atan2(b.radius, d);
      if (ang > THREE.MathUtils.degToRad(camera.fov) * 0.25) continue;
      t.markers.push({ name, x: p.x, y: p.y, distKm: this.trueGapKm(b, nearest, shownAltKm), target: false });
    }
    // The fly-by is a film camera, not the pilot's: no aiming symbols over the shot (the flight-path
    // marker sat right on the jet in the overhead shot)
    if (this.view === 'flyby') {
      t.nose = null;
      t.fpv = null;
      t.targetScreen = null;
      t.markers.length = 0;
    }
    if (this.botTraffic) {
      t.botContacts = this.botTraffic.contacts;
      t.botChatter = this.botTraffic.activeChatter;
      t.botTrafficCount = this.botTraffic.bots.length;
      t.botTrafficEnabled = this.botTraffic.enabled;
    }
    t.skinId = this.skinId;
    if (this.skinId === 'myth_sovereign' && this.model) {
      t.mythCharge = this.model.getMythCharge();
      t.mythChargeTier = this.model.getMythChargeTier();
      t.mythRitualPhase = this.mythRitualAge < 2.4 ? this.mythRitualAge / 2.4 : 0;
    } else {
      t.mythCharge = 0;
      t.mythChargeTier = 0;
      t.mythRitualPhase = 0;
    }
    this.emit();
  }

  /** Evaluates Valorant-style live flight reactive hitmarkers, chimes, & crest banners strictly for `myth_sovereign`. */
  private updateMythFlightTriggers(dt: number, timeSec: number, mach: number, density: number): void {
    if (this.mythRitualAge < 2.6) {
      this.mythRitualAge += dt;
    }
    if (this.skinId !== 'myth_sovereign' || !this.model) return;

    const f = this.flight;
    const tier = this.model.getMythChargeTier();

    if (!this.hold && !this.scripted) {
      let triggered = false;

      // 1. Mach 1.0 Break (4.5s cooldown)
      if (!triggered && density > 0.02 && this.mythPrevMach < 1.0 && mach >= 1.0 && timeSec - this.mythMachBreakAt >= 4.5) {
        this.mythMachBreakAt = timeSec;
        const mTier = Math.max(4, tier);
        this.model.triggerSkinPulse();
        this.audio.playMythShockwave();
        this.audio.playMythHitmarker(mTier);
        this.emitMythEvent('shockwave', 'MACH BREAK', 'SUPERSONIC SINGULARITY', mTier, undefined, undefined, true);
        triggered = true;
      }

      // 2. Close Fly-By Ace past AI Bot (< 350 m, 5.0s per-bot cooldown, escalating streak tier 1..5)
      if (!triggered && this.botTraffic && this.botTraffic.contacts.length > 0) {
        for (const bot of this.botTraffic.contacts) {
          if (bot.distKm >= 0.35) continue;
          const prevAt = this.mythBotFlybyAt.get(bot.callsign) ?? -100;
          if (timeSec - prevAt < 5.0) continue;
          this.mythBotFlybyAt.set(bot.callsign, timeSec);
          if (timeSec - this.mythFlybyLastAt > 25.0) {
            this.mythFlybyStreak = 0;
          }
          this.mythFlybyStreak = Math.min(5, this.mythFlybyStreak + 1);
          this.mythFlybyLastAt = timeSec;
          this.model.triggerSkinPulse();
          this.audio.playMythHitmarker(this.mythFlybyStreak);
          const sx = bot.on ? bot.x : undefined;
          const sy = bot.on ? bot.y : undefined;
          this.emitMythEvent(
            'hitmarker',
            'FLY-BY ACE',
            `INTERCEPT · ${bot.callsign}`,
            this.mythFlybyStreak,
            sx,
            sy,
            true,
          );
          triggered = true;
          break;
        }
      }

      // 3. Cobra / PSM Maneuver Entry (4.0s cooldown)
      const isPsmManeuver = f.maneuver === 'cobra' || f.maneuver === 'kulbit' || f.maneuver === 'herbst';
      if (!triggered && isPsmManeuver && this.mythPrevManeuver !== f.maneuver && timeSec - this.mythCobraAt >= 4.0) {
        this.mythCobraAt = timeSec;
        this.model.triggerSkinPulse();
        this.audio.playMythHitmarker(Math.max(3, tier));
        this.emitMythEvent('hitmarker', 'COBRA PSM', 'APEX OVERDRIVE', 4, undefined, undefined, true);
        triggered = true;
      }

      // 4. High-G Surge (gLoad >= 6.0 crossing, 3.5s cooldown)
      if (!triggered && this.mythPrevGLoad < 6.0 && f.gLoad >= 6.0 && timeSec - this.mythHighGAt >= 3.5) {
        this.mythHighGAt = timeSec;
        const gTier = Math.max(2, tier);
        this.audio.playMythHitmarker(gTier);
        this.audio.playMythArcCrackle(0.85);
        this.emitMythEvent(
          'hitmarker',
          f.gLoad >= 8.0 ? '9G OVERLOAD' : '6G SURGE',
          'KINETIC STORM CHARGE',
          gTier,
          undefined,
          undefined,
          false,
        );
        triggered = true;
      }

      // 5. Storm Charge Overload (tier reaching 5 from < 5, 6.0s cooldown)
      if (!triggered && this.mythPrevTier < 5 && tier >= 5 && timeSec - this.mythOverloadAt >= 6.0) {
        this.mythOverloadAt = timeSec;
        this.audio.playMythHitmarker(5);
        this.audio.playMythArcCrackle(1.0);
        this.emitMythEvent('banner', 'OVERLOAD · TIER V', 'SOVEREIGN STORM PEAK', 5, undefined, undefined, true);
      }
    }

    this.mythPrevMach = mach;
    this.mythPrevGLoad = f.gLoad;
    this.mythPrevManeuver = f.maneuver;
    this.mythPrevTier = tier;
  }

  /** Oriented bounding-box + sphere hull collision against NASA spacecraft & comets. */
  private resolveSpacecraftCollisions(f: FlightModel): void {
    const jetMargin = 0.014;
    const localPos = this.v1;
    const localNorm = this.v2;
    const worldNorm = this.v3;
    const qInv = this.q1;

    for (const b of this.bodies) {
      if (!b.spacecraft || b.noSurface) continue;
      const scMargin = Math.min(jetMargin, b.radius * 0.06);
      const hx = (b.halfExtents?.x ?? b.radius * 0.8) + scMargin;
      const hy = (b.halfExtents?.y ?? b.radius * 0.8) + scMargin;
      const hz = (b.halfExtents?.z ?? b.radius * 0.8) + scMargin;
      const broadR = Math.hypot(hx, hy, hz) + 0.02;
      if (f.position.distanceToSquared(b.center) > broadR * broadR) continue;

      qInv.copy(b.bundle.bodyGroup.quaternion).invert();
      localPos.subVectors(f.position, b.center).applyQuaternion(qInv);

      const dx = hx - Math.abs(localPos.x);
      const dy = hy - Math.abs(localPos.y);
      const dz = hz - Math.abs(localPos.z);
      if (dx <= 0 || dy <= 0 || dz <= 0) continue;

      // Penetrated the craft's oriented bounding envelope: extrude along minimum axis
      localNorm.set(0, 0, 0);
      let pen = dx;
      if (dx <= dy && dx <= dz) {
        localNorm.x = localPos.x >= 0 ? 1 : -1;
        pen = dx;
      } else if (dy <= dz) {
        localNorm.y = localPos.y >= 0 ? 1 : -1;
        pen = dy;
      } else {
        localNorm.z = localPos.z >= 0 ? 1 : -1;
        pen = dz;
      }

      worldNorm.copy(localNorm).applyQuaternion(b.bundle.bodyGroup.quaternion).normalize();
      f.position.addScaledVector(worldNorm, pen + 0.002);

      const vn = f.velocity.dot(worldNorm);
      if (vn < 0) {
        f.velocity.addScaledVector(worldNorm, -1.25 * vn);
        f.speed = f.velocity.length();
        this.shake = Math.min(1.5, this.shake + 0.65);
      }
    }
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.telemetry);
  }

  public dispose(): void {
    this.exit();
    clearSkyStarVisibility('jet');
    this.model?.dispose();
    this.cockpit?.dispose();
    this.field.dispose();
    this.shock.dispose();
    this.vortex.dispose();
    this.smoke.dispose();
    this.flare.dispose();
    this.sky.dispose();
    this.asteroids.dispose();
    this.weather.dispose();
    this.glints?.dispose();
    this.hudGlass?.dispose();
    this.canopyArch?.dispose();
    this.controls?.dispose();
    this.materialEnhancer?.dispose();
    this.shadowRig?.dispose();
    this.envTarget.dispose();
    this.envFaceTarget.dispose();
    this.envClean.dispose();
    (this.envClean.material as THREE.Material).dispose();
    this.mirror.dispose();
    this.mfd.dispose();
    this.cockpitCube.renderTarget.dispose();
    this.groundCover?.dispose();
    this.alive?.dispose();
    this.botTraffic?.dispose();
    this.audio.dispose();
    this.listeners.clear();
  }
}
