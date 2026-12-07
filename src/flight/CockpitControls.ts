import * as THREE from 'three';
import type { JetModel } from './JetModel';
import type { FbwMode, FlapMode, JetAirframeId } from './JetTelemetry';
import { HudGlass } from './HudGlass';
import { MfdDisplays } from './MfdDisplays';
import { PilotHands } from './PilotHands';

/**
 * Working interactive fighter cockpit controls (Image 4 & Pin 1 standard):
 *
 *  - The airframe's own control stick and throttle grip, cut out of its merged meshes, move with
 *    the pilot's inputs: the stick tilts with pitch and roll (and buzzes gently under stall/aero
 *    buffet), the throttle slides with the power.
 *  - Left console tactile hardware: clickable wheel-knob landing-gear lever, hinged red-guarded
 *    afterburner-arm switch, clickable FBW & FLAP toggle bats, BRK/FBW/FLAP indicator lamps, and
 *    a clickable high-DPI destination display.
 *  - Glareshield Up-Front Controller (UFC) & tactical switches below the HUD combiner: backlit
 *    emerald UFC keypad (`1-9`, `CLR`, `ENT`) with live scratchpad, clickable `HUD BRT` brightness
 *    control, clickable `DCLTR` declutter toggle, and clickable illuminated `MSTR CAUT` reset button.
 *  - Automatically mounts deduplicated 3D articulated gloved `PilotHands` synchronized to live
 *    stick pitch/roll, throttle/AB detent, and buffet.
 */

export interface CockpitLayout {
  /** Boxes (jet frame) holding the stick and throttle triangles, and the pivots they turn on. */
  stickBox: THREE.Box3;
  stickPivot: THREE.Vector3;
  throttleBox: THREE.Box3;
  throttlePivot: THREE.Vector3;
  /** A flat spot on the left console for the added controls and display. */
  console: THREE.Vector3;
  /** Optional uniform scale for tight cockpits (default 1.0). */
  consoleScale?: number;
}

export interface CockpitControlOptions {
  airbrake?: boolean;
  fbwMode?: FbwMode;
  flapMode?: FlapMode;
  buffet?: number;
  gLoad?: number;
  abStage?: number;
  onGround?: boolean;
  speedMps?: number;
}

export interface DestinationRow {
  label: string;
  sub: string;
  active: boolean;
}

export type CockpitAction = { kind: 'gear' } | { kind: 'arm' } | { kind: 'row'; index: number };

export type ExtendedCockpitAction =
  | CockpitAction
  | { kind: 'hud-brt'; brightness: number }
  | { kind: 'hud-declutter'; declutter: boolean }
  | { kind: 'master-caution-reset' }
  | { kind: 'fbw-toggle'; mode: FbwMode }
  | { kind: 'flap-toggle'; mode: FlapMode }
  | { kind: 'ufc-key'; key: string; scratchpad: string };

export interface CockpitInteractiveState {
  hudBrightness: number;
  hudDeclutter: boolean;
  masterCautionAckCount: number;
  fbwSwitchToggleCount: number;
  flapSwitchToggleCount: number;
  ufcScratchpad: string;
  lastAction: string;
}

const S = 512;
const ROWS = 9;
const UFC_W = 512;
const UFC_H = 384;
const MONO = '"JetBrains Mono", ui-monospace, monospace';

const UFC_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'CLR', '0', 'ENT'] as const;

export class CockpitControls {
  public readonly group = new THREE.Group();
  private readonly ufcGroup = new THREE.Group();
  private stick: THREE.Group | null;
  private throttle: THREE.Group | null;
  private gearLever: THREE.Group;
  private armGuard: THREE.Mesh;
  private fbwToggleBat: THREE.Mesh;
  private flapToggleBat: THREE.Mesh;
  private declutterBat: THREE.Mesh;
  private brtKnobMesh: THREE.Mesh;
  private cautionBtnMat: THREE.MeshBasicMaterial;
  private gearLamp: THREE.MeshBasicMaterial;
  private armLamp: THREE.MeshBasicMaterial;
  private brkLamp: THREE.MeshBasicMaterial;
  private fbwLamp: THREE.MeshBasicMaterial;
  private flapLamp: THREE.MeshBasicMaterial;
  private display: THREE.Mesh;
  private ufcDisplayMesh: THREE.Mesh;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private texture: THREE.CanvasTexture;
  private ufcCanvas: HTMLCanvasElement;
  private ufcCtx: CanvasRenderingContext2D;
  private ufcTexture: THREE.CanvasTexture;
  private pickables: THREE.Object3D[] = [];
  private disposables: Array<{ dispose(): void }> = [];
  private lastDraw = -1;
  private ufcDirty = true;
  private gearAngle = 0;
  private guardAngle = 0;
  private fbwBatAngle = 0;
  private flapBatAngle = 0;
  private declutterAngle = 0;
  private stickRest = new THREE.Euler();
  private throttleRest = new THREE.Euler();
  private stickTargetX = 0;
  private stickTargetZ = 0;

  // Interactive cockpit avionics state
  private hudBrightness = 1.0;
  private hudDeclutter = false;
  private masterCautionAckCount = 0;
  private fbwSwitchToggleCount = 0;
  private flapSwitchToggleCount = 0;
  private localFbwOverride: FbwMode | null = null;
  private localFlapOverride: FlapMode | null = null;
  private ufcScratchpad = 'TAC 124.5';
  private ufcBuffer = '';
  private lastAction = 'READY';
  private cautionFlashUntilSec = 0;
  private lastTimeSec = 0;

  // Optional auto-mounted articulated gloved PilotHands (skipped cleanly if Phase B mounts externally)
  private autoPilotHands: PilotHands | null = null;
  private readonly modelRoot: THREE.Object3D;
  private readonly airframeId: JetAirframeId;

  constructor(model: JetModel, layout: CockpitLayout) {
    this.modelRoot = model.root;
    this.airframeId = model.airframeId ?? (layout.stickPivot.y > 0.1 ? 'su30' : 'gripen');

    this.stick = model.extractPart(layout.stickBox, layout.stickPivot);
    this.throttle = model.extractPart(layout.throttleBox, layout.throttlePivot);
    if (this.stick) {
      this.stickRest.copy(this.stick.rotation);
      this.stickTargetX = this.stickRest.x;
      this.stickTargetZ = this.stickRest.z;
    }
    if (this.throttle) this.throttleRest.copy(this.throttle.rotation);

    const metal = new THREE.MeshStandardMaterial({ color: 0x7b828a, metalness: 0.78, roughness: 0.38, envMapIntensity: 0.45 });
    const darkMetal = new THREE.MeshStandardMaterial({ color: 0x1e2328, metalness: 0.56, roughness: 0.48, envMapIntensity: 0.40 });
    const black = new THREE.MeshStandardMaterial({ color: 0x111417, roughness: 0.88, metalness: 0.14, envMapIntensity: 0.26 });
    const white = new THREE.MeshStandardMaterial({ color: 0xd6d8d0, roughness: 0.62, envMapIntensity: 0.32 });
    const redPaint = new THREE.MeshStandardMaterial({ color: 0xa81319, roughness: 0.52, envMapIntensity: 0.36 });
    this.gearLamp = new THREE.MeshBasicMaterial({ color: 0x33ff66, toneMapped: false });
    this.armLamp = new THREE.MeshBasicMaterial({ color: 0xffaa22, toneMapped: false });
    this.brkLamp = new THREE.MeshBasicMaterial({ color: 0x22100a, toneMapped: false });
    this.fbwLamp = new THREE.MeshBasicMaterial({ color: 0x4ef5b2, toneMapped: false });
    this.flapLamp = new THREE.MeshBasicMaterial({ color: 0x152520, toneMapped: false });
    this.cautionBtnMat = new THREE.MeshBasicMaterial({ color: 0xffb830, toneMapped: false });
    this.disposables.push(
      metal,
      darkMetal,
      black,
      white,
      redPaint,
      this.gearLamp,
      this.armLamp,
      this.brkLamp,
      this.fbwLamp,
      this.flapLamp,
      this.cautionBtnMat,
    );
    const add = <T extends THREE.BufferGeometry>(g: T): T => {
      this.disposables.push(g);
      return g;
    };
    const c = layout.console;
    this.group.position.copy(c);
    if (layout.consoleScale) this.group.scale.setScalar(layout.consoleScale);

    // Illuminated NVG-compatible panel placard texture for left console switches & annunciators
    const placardCanvas = document.createElement('canvas');
    placardCanvas.width = 256;
    placardCanvas.height = 384;
    const pc = placardCanvas.getContext('2d') as CanvasRenderingContext2D;
    pc.fillStyle = '#0c0f12';
    pc.fillRect(0, 0, 256, 384);
    pc.strokeStyle = 'rgba(88, 255, 170, 0.38)';
    pc.lineWidth = 3;
    pc.strokeRect(8, 8, 240, 368);
    pc.fillStyle = 'rgba(88, 255, 170, 0.88)';
    pc.font = `700 20px ${MONO}`;
    pc.textAlign = 'center';
    pc.fillText('GEAR', 74, 62);
    pc.fillText('A/B ARM', 184, 62);
    pc.strokeStyle = 'rgba(88, 255, 170, 0.24)';
    pc.lineWidth = 2;
    pc.beginPath();
    pc.moveTo(16, 244);
    pc.lineTo(240, 244);
    pc.stroke();
    pc.font = `700 17px ${MONO}`;
    pc.fillStyle = 'rgba(130, 245, 195, 0.88)';
    pc.fillText('BRK', 52, 344);
    pc.fillText('FBW', 128, 344);
    pc.fillText('FLP', 202, 344);
    const placardTex = new THREE.CanvasTexture(placardCanvas);
    placardTex.colorSpace = THREE.SRGBColorSpace;
    placardTex.anisotropy = 8;
    const placardMat = new THREE.MeshStandardMaterial({
      map: placardTex,
      emissiveMap: placardTex,
      emissive: new THREE.Color(0x52ffaa),
      emissiveIntensity: 0.44,
      roughness: 0.85,
      metalness: 0.1,
      envMapIntensity: 0.22,
    });
    this.disposables.push(placardTex, placardMat);

    // Gear lever: a short arm with the wheel-shaped knob pilots know by feel, and a gear lamp
    const plate = new THREE.Mesh(add(new THREE.BoxGeometry(0.11, 0.008, 0.16)), black);
    plate.position.set(-0.01, 0, 0.05);
    const placard = new THREE.Mesh(add(new THREE.PlaneGeometry(0.106, 0.156)), placardMat);
    placard.rotation.x = -Math.PI / 2;
    placard.position.set(-0.01, 0.0042, 0.05);
    this.gearLever = new THREE.Group();
    this.gearLever.position.set(-0.03, 0.004, 0.03);
    const shaft = new THREE.Mesh(add(new THREE.CylinderGeometry(0.005, 0.005, 0.07, 10)), metal);
    shaft.position.y = 0.035;
    const knob = new THREE.Mesh(add(new THREE.TorusGeometry(0.014, 0.006, 10, 20)), white);
    knob.position.y = 0.072;
    knob.rotation.y = Math.PI / 2;
    const invisibleHitMat = new THREE.MeshBasicMaterial({ visible: false });
    this.disposables.push(invisibleHitMat);
    const knobHit = new THREE.Mesh(add(new THREE.SphereGeometry(0.03, 8, 6)), invisibleHitMat);
    knobHit.position.y = 0.06;
    knobHit.userData.action = 'gear';
    this.gearLever.add(shaft, knob, knobHit);
    const gearLampMesh = new THREE.Mesh(add(new THREE.CircleGeometry(0.006, 12)), this.gearLamp);
    gearLampMesh.rotation.x = -Math.PI / 2;
    gearLampMesh.position.set(-0.03, 0.0045, 0.09);

    // Afterburner arm: a toggle under a hinged red guard, and an amber lamp
    const toggle = new THREE.Mesh(add(new THREE.CylinderGeometry(0.003, 0.004, 0.025, 8)), metal);
    toggle.position.set(0.025, 0.012, 0.03);
    const guardPivot = new THREE.Group();
    guardPivot.position.set(0.025, 0.004, 0.012);
    this.armGuard = new THREE.Mesh(add(new THREE.BoxGeometry(0.026, 0.024, 0.036)), redPaint);
    this.armGuard.position.set(0, 0.012, 0.018);
    this.armGuard.userData.action = 'arm';
    guardPivot.add(this.armGuard);
    const armLampMesh = new THREE.Mesh(add(new THREE.CircleGeometry(0.006, 12)), this.armLamp);
    armLampMesh.rotation.x = -Math.PI / 2;
    armLampMesh.position.set(0.025, 0.0045, 0.09);
    (this.group.userData as { guardPivot?: THREE.Group }).guardPivot = guardPivot;

    // Clickable FBW & FLAP tactile toggle switches + BRK/FBW/FLAP indicator lamps along aft console strip
    const makeLed = (mat: THREE.MeshBasicMaterial, x: number): THREE.Mesh => {
      const m = new THREE.Mesh(add(new THREE.PlaneGeometry(0.014, 0.006)), mat);
      m.rotation.x = -Math.PI / 2;
      m.position.set(x, 0.0046, 0.114);
      return m;
    };
    const brkLed = makeLed(this.brkLamp, -0.042);
    const fbwLed = makeLed(this.fbwLamp, -0.01);
    const flapLed = makeLed(this.flapLamp, 0.022);

    const batGeo = add(new THREE.CylinderGeometry(0.0024, 0.0036, 0.022, 8));
    this.fbwToggleBat = new THREE.Mesh(batGeo, metal);
    this.fbwToggleBat.position.set(-0.01, 0.013, 0.098);
    const fbwHit = new THREE.Mesh(add(new THREE.BoxGeometry(0.024, 0.026, 0.026)), invisibleHitMat);
    fbwHit.position.set(-0.01, 0.012, 0.104);
    fbwHit.userData.action = 'fbw';

    this.flapToggleBat = new THREE.Mesh(batGeo, metal);
    this.flapToggleBat.position.set(0.022, 0.013, 0.098);
    const flapHit = new THREE.Mesh(add(new THREE.BoxGeometry(0.024, 0.026, 0.026)), invisibleHitMat);
    flapHit.position.set(0.022, 0.012, 0.104);
    flapHit.userData.action = 'flap';

    // Destination display, set into the console ahead of the controls, tilted to the pilot
    this.canvas = document.createElement('canvas');
    this.canvas.width = S;
    this.canvas.height = Math.round(S * 0.75);
    this.ctx = this.canvas.getContext('2d') as CanvasRenderingContext2D;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 8;
    const screenMat = new THREE.MeshBasicMaterial({ map: this.texture, toneMapped: false });
    this.disposables.push(this.texture, screenMat);
    this.display = new THREE.Mesh(add(new THREE.PlaneGeometry(0.15, 0.1125)), screenMat);
    this.display.position.set(0.0, 0.03, -0.11);
    this.display.rotation.x = -0.75;
    this.display.userData.action = 'display';
    const bezel = new THREE.Mesh(add(new THREE.BoxGeometry(0.162, 0.124, 0.008)), black);
    bezel.position.copy(this.display.position);
    bezel.rotation.copy(this.display.rotation);
    bezel.translateZ(-0.0045);

    this.group.add(
      plate,
      placard,
      this.gearLever,
      gearLampMesh,
      toggle,
      guardPivot,
      armLampMesh,
      brkLed,
      fbwLed,
      flapLed,
      this.fbwToggleBat,
      fbwHit,
      this.flapToggleBat,
      flapHit,
      bezel,
      this.display,
    );

    // --- Up-Front Controller (UFC) Keypad, HUD BRT/DCLTR & Master Caution Reset (Image 4 & Pin 1!) ---
    this.ufcCanvas = document.createElement('canvas');
    this.ufcCanvas.width = UFC_W;
    this.ufcCanvas.height = UFC_H;
    this.ufcCtx = this.ufcCanvas.getContext('2d') as CanvasRenderingContext2D;
    this.ufcTexture = new THREE.CanvasTexture(this.ufcCanvas);
    this.ufcTexture.colorSpace = THREE.SRGBColorSpace;
    this.ufcTexture.anisotropy = 16;
    const ufcMat = new THREE.MeshBasicMaterial({ map: this.ufcTexture, toneMapped: false });
    this.disposables.push(this.ufcTexture, ufcMat);

    // Calibrate UFC directly under the HUD combiner on the upper-center glareshield (unobstructed & clickable!)
    const isSu30 = this.airframeId === 'su30';
    const ufcScale = isSu30 ? 0.90 : 0.72;
    if (isSu30) {
      this.ufcGroup.position.set(0, 0.968, -8.295);
      this.ufcGroup.rotation.x = -0.18;
    } else {
      // Gripen: tucked cleanly inside center UFC cradle right below HUD combiner with zero bezel clipping
      this.ufcGroup.position.set(0, 0.312, -5.146);
      this.ufcGroup.rotation.x = -0.16;
    }
    this.ufcGroup.scale.setScalar(ufcScale);
    this.ufcGroup.name = 'CockpitUfcPanel';

    const ufcW = 0.148;
    const ufcH = 0.104;
    const ufcChassis = new THREE.Mesh(add(new THREE.BoxGeometry(ufcW + 0.012, ufcH + 0.012, 0.022)), darkMetal);
    ufcChassis.position.z = -0.012;
    this.ufcDisplayMesh = new THREE.Mesh(add(new THREE.PlaneGeometry(ufcW, ufcH)), ufcMat);
    this.ufcDisplayMesh.position.z = 0.0005;
    this.ufcDisplayMesh.userData.action = 'ufc';

    // Tactile 3D HUD Brightness rotary knob (lower-left of UFC)
    this.brtKnobMesh = new THREE.Mesh(add(new THREE.CylinderGeometry(0.0085, 0.0095, 0.014, 14)), darkMetal);
    this.brtKnobMesh.rotation.x = Math.PI * 0.5;
    this.brtKnobMesh.position.set(-ufcW * 0.34, -ufcH * 0.38, 0.007);
    const brtHit = new THREE.Mesh(add(new THREE.SphereGeometry(0.016, 8, 6)), invisibleHitMat);
    brtHit.position.copy(this.brtKnobMesh.position);
    brtHit.userData.action = 'hud-brt';

    // Tactile 3D HUD Declutter toggle switch (lower-center of UFC)
    this.declutterBat = new THREE.Mesh(add(new THREE.CylinderGeometry(0.0022, 0.0032, 0.016, 8)), metal);
    this.declutterBat.rotation.x = Math.PI * 0.5;
    this.declutterBat.position.set(0, -ufcH * 0.38, 0.008);
    const declHit = new THREE.Mesh(add(new THREE.BoxGeometry(0.024, 0.020, 0.022)), invisibleHitMat);
    declHit.position.set(0, -ufcH * 0.38, 0.008);
    declHit.userData.action = 'hud-declutter';

    // Illuminated 3D Master Caution Reset pushbutton (lower-right of UFC)
    const cautBtnFrame = new THREE.Mesh(add(new THREE.BoxGeometry(0.026, 0.016, 0.009)), black);
    cautBtnFrame.position.set(ufcW * 0.33, -ufcH * 0.38, 0.004);
    const cautBtnFace = new THREE.Mesh(add(new THREE.BoxGeometry(0.022, 0.012, 0.008)), this.cautionBtnMat);
    cautBtnFace.position.set(ufcW * 0.33, -ufcH * 0.38, 0.006);
    cautBtnFace.userData.action = 'master-caution';

    this.ufcGroup.add(ufcChassis, this.ufcDisplayMesh, this.brtKnobMesh, brtHit, this.declutterBat, declHit, cautBtnFrame, cautBtnFace);
    this.ufcGroup.traverse((o) => {
      o.frustumCulled = false;
    });
    model.root.add(this.ufcGroup);

    this.group.traverse((o) => {
      o.frustumCulled = false;
      if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).receiveShadow = true;
    });
    this.pickables = [
      knobHit,
      this.armGuard,
      this.display,
      fbwHit,
      flapHit,
      brtHit,
      declHit,
      cautBtnFace,
      this.ufcDisplayMesh,
    ];
    model.root.add(this.group);

    // Deduplicated auto-mount of 3D articulated gloved PilotHands (skipped cleanly if externally mounted)
    const handsName = `PilotHands_${this.airframeId}`;
    if (!model.root.getObjectByName(handsName)) {
      this.autoPilotHands = new PilotHands(this.airframeId, layout);
      model.root.add(this.autoPilotHands.group);
    }

    this.drawUfcPanel();
  }

  /** Inspect live interactive avionics switch/UFC state (used by tests & HUD telemetry). */
  public getInteractiveState(): CockpitInteractiveState {
    return {
      hudBrightness: this.hudBrightness,
      hudDeclutter: this.hudDeclutter,
      masterCautionAckCount: this.masterCautionAckCount,
      fbwSwitchToggleCount: this.fbwSwitchToggleCount,
      flapSwitchToggleCount: this.flapSwitchToggleCount,
      ufcScratchpad: this.ufcScratchpad,
      lastAction: this.lastAction,
    };
  }

  /** World-space positions of major clickable cockpit controls for automated click verification. */
  public getClickTargetsWorld(): Array<{ name: string; pos: THREE.Vector3 }> {
    const out: Array<{ name: string; pos: THREE.Vector3 }> = [];
    const probe = (name: string, obj: THREE.Object3D): void => {
      const p = new THREE.Vector3();
      obj.getWorldPosition(p);
      out.push({ name, pos: p });
    };
    probe('ufc', this.ufcDisplayMesh);
    probe('hud-brt', this.brtKnobMesh);
    probe('hud-declutter', this.declutterBat);
    probe('gear', this.gearLever);
    probe('arm', this.armGuard);
    return out;
  }

  /**
   * Extended cockpit raycast picker returning ALL cockpit actions (gear, arm, dest row,
   * HUD brightness/declutter, Master Caution reset, FBW/Flap switches, and UFC keypad).
   */
  public pickExtended(ray: THREE.Raycaster): ExtendedCockpitAction | null {
    const hit = ray.intersectObjects(this.pickables, false)[0];
    if (!hit) return null;
    const a = hit.object.userData.action as string;
    if (a === 'gear') {
      this.lastAction = 'GEAR TOGGLE';
      this.ufcDirty = true;
      return { kind: 'gear' };
    }
    if (a === 'arm') {
      this.lastAction = 'A/B ARM TOGGLE';
      this.ufcDirty = true;
      return { kind: 'arm' };
    }
    if (a === 'display' && hit.uv) {
      const y = (1 - hit.uv.y) * this.canvas.height;
      const row = Math.floor((y - 70) / ((this.canvas.height - 82) / ROWS));
      if (row >= 0 && row < ROWS) {
        this.lastAction = `DEST ROW ${row + 1}`;
        this.ufcDirty = true;
        return { kind: 'row', index: row };
      }
      return null;
    }
    if (a === 'hud-brt') {
      const glass = HudGlass.getActive();
      this.hudBrightness = glass ? glass.cycleBrightness() : this.hudBrightness >= 1.2 ? 0.55 : Number((this.hudBrightness + 0.25).toFixed(2));
      this.brtKnobMesh.rotation.z += Math.PI * 0.45;
      this.ufcScratchpad = `HUD BRT ${Math.round(this.hudBrightness * 100)}%`;
      this.lastAction = this.ufcScratchpad;
      this.ufcDirty = true;
      return { kind: 'hud-brt', brightness: this.hudBrightness };
    }
    if (a === 'hud-declutter') {
      this.hudDeclutter = !this.hudDeclutter;
      HudGlass.getActive()?.setDeclutter(this.hudDeclutter);
      this.ufcScratchpad = this.hudDeclutter ? 'HUD DCLTR ON' : 'HUD FULL';
      this.lastAction = this.ufcScratchpad;
      this.ufcDirty = true;
      return { kind: 'hud-declutter', declutter: this.hudDeclutter };
    }
    if (a === 'master-caution') {
      this.masterCautionAckCount++;
      MfdDisplays.getActive()?.acknowledgeMasterCaution();
      this.cautionFlashUntilSec = this.lastTimeSec + 1.5;
      this.ufcScratchpad = 'MSTR CAUT ACK';
      this.lastAction = 'MASTER CAUTION RESET';
      this.ufcDirty = true;
      return { kind: 'master-caution-reset' };
    }
    if (a === 'fbw') {
      this.fbwSwitchToggleCount++;
      const order: FbwMode[] = ['norm', 'high-g', 'psm'];
      const cur = this.localFbwOverride ?? 'norm';
      const next = order[(order.indexOf(cur) + 1) % order.length];
      this.localFbwOverride = next;
      this.ufcScratchpad = `FBW ${next.toUpperCase()}`;
      this.lastAction = this.ufcScratchpad;
      this.ufcDirty = true;
      return { kind: 'fbw-toggle', mode: next };
    }
    if (a === 'flap') {
      this.flapSwitchToggleCount++;
      const order: FlapMode[] = ['auto', 'combat', 'land'];
      const cur = this.localFlapOverride ?? 'auto';
      const next = order[(order.indexOf(cur) + 1) % order.length];
      this.localFlapOverride = next;
      this.ufcScratchpad = `FLP ${next.toUpperCase()}`;
      this.lastAction = this.ufcScratchpad;
      this.ufcDirty = true;
      return { kind: 'flap-toggle', mode: next };
    }
    if (a === 'ufc' && hit.uv) {
      const u = hit.uv.x;
      const v = 1 - hit.uv.y; // 0 top, 1 bottom
      // Lower switch strip on UFC face also acts as direct hit area for BRT / DCLTR / CAUT
      if (v > 0.76) {
        if (u < 0.33) {
          const glass = HudGlass.getActive();
          this.hudBrightness = glass ? glass.cycleBrightness() : this.hudBrightness >= 1.2 ? 0.55 : Number((this.hudBrightness + 0.25).toFixed(2));
          this.ufcScratchpad = `HUD BRT ${Math.round(this.hudBrightness * 100)}%`;
          this.lastAction = this.ufcScratchpad;
          this.ufcDirty = true;
          return { kind: 'hud-brt', brightness: this.hudBrightness };
        }
        if (u < 0.67) {
          this.hudDeclutter = !this.hudDeclutter;
          HudGlass.getActive()?.setDeclutter(this.hudDeclutter);
          this.ufcScratchpad = this.hudDeclutter ? 'HUD DCLTR ON' : 'HUD FULL';
          this.lastAction = this.ufcScratchpad;
          this.ufcDirty = true;
          return { kind: 'hud-declutter', declutter: this.hudDeclutter };
        }
        this.masterCautionAckCount++;
        MfdDisplays.getActive()?.acknowledgeMasterCaution();
        this.cautionFlashUntilSec = this.lastTimeSec + 1.5;
        this.ufcScratchpad = 'MSTR CAUT ACK';
        this.lastAction = 'MASTER CAUTION RESET';
        this.ufcDirty = true;
        return { kind: 'master-caution-reset' };
      }
      // 3x4 backlit green UFC keypad grid (v in [0.26..0.75], u in [0.06..0.94])
      if (v >= 0.24 && v <= 0.76) {
        const col = Math.max(0, Math.min(2, Math.floor(((u - 0.06) / 0.88) * 3)));
        const row = Math.max(0, Math.min(3, Math.floor(((v - 0.24) / 0.52) * 4)));
        const key = UFC_KEYS[row * 3 + col] ?? '0';
        if (key === 'CLR') {
          this.ufcBuffer = '';
          this.ufcScratchpad = 'CLR';
        } else if (key === 'ENT') {
          this.ufcScratchpad = this.ufcBuffer ? `SET ${this.ufcBuffer}` : 'ENT OK';
          this.ufcBuffer = '';
        } else {
          if (this.ufcBuffer.length < 6) this.ufcBuffer += key;
          this.ufcScratchpad = `UFC ${this.ufcBuffer}`;
        }
        this.lastAction = `UFC ${key}`;
        this.ufcDirty = true;
        return { kind: 'ufc-key', key, scratchpad: this.ufcScratchpad };
      }
    }
    return null;
  }

  /**
   * Backward-compatible cockpit raycast picker for JetController.
   * Executes self-contained UFC/HUD/Caution/FBW/Flap switch actions live and returns
   * `CockpitAction` (`'gear' | 'arm' | 'row'`) when those primary controls are clicked.
   */
  public pick(ray: THREE.Raycaster): CockpitAction | null {
    const ext = this.pickExtended(ray);
    if (!ext) return null;
    if (ext.kind === 'gear' || ext.kind === 'arm' || ext.kind === 'row') {
      return ext;
    }
    return null;
  }

  public update(
    dt: number,
    timeSec: number,
    pitch: number,
    roll: number,
    throttle: number,
    gearDown: boolean,
    abArmed: boolean,
    title: string,
    rows: DestinationRow[],
    visible: boolean,
    opts?: CockpitControlOptions,
  ): void {
    this.lastTimeSec = timeSec;
    this.group.visible = visible;
    this.ufcGroup.visible = visible;
    const k = 1 - Math.exp(-16 * dt);
    const buffet = opts?.buffet ?? 0;
    const engineBuzz = Math.max(0, throttle - 0.72) * 0.0045;
    if (this.stick) {
      this.stickTargetX += (this.stickRest.x + pitch * 0.25 - this.stickTargetX) * k;
      this.stickTargetZ += (this.stickRest.z - roll * 0.25 - this.stickTargetZ) * k;
      const shakeX =
        buffet > 0.01
          ? (Math.sin(timeSec * 41) * 0.65 + Math.sin(timeSec * 73) * 0.35) * buffet * 0.024
          : 0;
      const shakeZ =
        buffet > 0.01
          ? (Math.cos(timeSec * 33) * 0.65 + Math.cos(timeSec * 61) * 0.35) * buffet * 0.02
          : 0;
      const rumble = engineBuzz > 0 ? Math.sin(timeSec * 91) * engineBuzz : 0;
      this.stick.rotation.x = this.stickTargetX + shakeX + rumble;
      this.stick.rotation.z = this.stickTargetZ + shakeZ;
    }
    if (this.throttle) {
      const thrRumble = engineBuzz > 0 ? Math.cos(timeSec * 83) * engineBuzz * 1.4 : 0;
      this.throttle.rotation.x +=
        (this.throttleRest.x - (throttle - 0.4) * 0.72 + thrRumble - this.throttle.rotation.x) * k;
    }
    this.gearAngle += ((gearDown ? 0.5 : -0.35) - this.gearAngle) * k;
    this.gearLever.rotation.x = this.gearAngle;
    this.gearLamp.color.setHex(gearDown ? 0x33ff66 : 0x113318);
    const gp = (this.group.userData as { guardPivot?: THREE.Group }).guardPivot;
    this.guardAngle += ((abArmed ? -1.9 : 0) - this.guardAngle) * k;
    if (gp) gp.rotation.x = this.guardAngle;
    this.armLamp.color.setHex(abArmed ? 0xffaa22 : 0x332208);

    const brk = opts?.airbrake ?? false;
    this.brkLamp.color.setHex(brk ? 0xff4d2a : 0x220c08);
    const fbw = this.localFbwOverride ?? opts?.fbwMode ?? 'norm';
    this.fbwLamp.color.setHex(fbw === 'psm' ? 0xf6b946 : fbw === 'high-g' ? 0x36e6ff : 0x4ef5b2);
    const flap = this.localFlapOverride ?? opts?.flapMode ?? 'auto';
    this.flapLamp.color.setHex(flap === 'land' ? 0x33ff66 : flap === 'combat' ? 0x5cdbff : 0x152520);

    // Smoothly animate 3D tactile toggle bats
    const fbwTargetAng = fbw === 'psm' ? -0.45 : fbw === 'high-g' ? 0.45 : 0;
    const flapTargetAng = flap === 'land' ? -0.45 : flap === 'combat' ? 0.45 : 0;
    const dcltrTargetAng = this.hudDeclutter ? 0.48 : -0.48;
    this.fbwBatAngle += (fbwTargetAng - this.fbwBatAngle) * k;
    this.flapBatAngle += (flapTargetAng - this.flapBatAngle) * k;
    this.declutterAngle += (dcltrTargetAng - this.declutterAngle) * k;
    this.fbwToggleBat.rotation.x = this.fbwBatAngle;
    this.flapToggleBat.rotation.x = this.flapBatAngle;
    this.declutterBat.rotation.z = this.declutterAngle;

    // Master caution button lamp feedback (brief emerald ACK glow after reset, warm standby amber otherwise)
    const ackGlow = timeSec < this.cautionFlashUntilSec;
    this.cautionBtnMat.color.setHex(ackGlow ? 0x4eff9e : 0x9c6d1b);

    // Update auto-mounted 3D articulated gloved PilotHands
    if (this.autoPilotHands) {
      this.autoPilotHands.update({
        dt,
        timeSec,
        visible,
        pitch,
        roll,
        throttle,
        abStage: opts?.abStage ?? (throttle > 0.88 && abArmed ? 2 : 0),
        gLoad: opts?.gLoad ?? 1,
        buffet,
        onGround: opts?.onGround ?? false,
        speedMps: opts?.speedMps ?? 200,
      });
    }

    if (visible && this.ufcDirty) {
      this.drawUfcPanel();
      this.ufcDirty = false;
    }

    if (visible && timeSec - this.lastDraw > 0.2) {
      this.lastDraw = timeSec;
      this.drawDisplay(title, rows);
    }
  }

  private drawUfcPanel(): void {
    const x = this.ufcCtx;
    x.shadowBlur = 0;
    x.fillStyle = '#080b0d';
    x.fillRect(0, 0, UFC_W, UFC_H);

    // Matte dark panel bevel border
    x.strokeStyle = '#2a3338';
    x.lineWidth = 4;
    x.strokeRect(4, 4, UFC_W - 8, UFC_H - 8);

    // Top digital emerald LED scratchpad window (Image 4 & Pin 1 backlit UFC!)
    x.fillStyle = '#040a07';
    x.fillRect(20, 16, UFC_W - 40, 62);
    x.strokeStyle = 'rgba(88, 255, 170, 0.55)';
    x.lineWidth = 2;
    x.strokeRect(20, 16, UFC_W - 40, 62);
    x.fillStyle = '#62ffaa';
    x.font = `700 28px ${MONO}`;
    x.textAlign = 'left';
    x.fillText(this.ufcScratchpad.slice(0, 16), 34, 56);
    x.fillStyle = 'rgba(107, 230, 255, 0.85)';
    x.font = `700 18px ${MONO}`;
    x.textAlign = 'right';
    x.fillText(`BRT ${Math.round(this.hudBrightness * 100)}%`, UFC_W - 34, 55);

    // 3x4 Backlit emerald green tactile UFC keypad buttons (Pin 1 signature!)
    const padL = 28;
    const padT = 96;
    const gridW = UFC_W - 56;
    const gridH = 192;
    const gap = 10;
    const bw = (gridW - gap * 2) / 3;
    const bh = (gridH - gap * 3) / 4;

    x.textAlign = 'center';
    x.textBaseline = 'middle';
    for (let r = 0; r < 4; r++) {
      for (let col = 0; col < 3; col++) {
        const key = UFC_KEYS[r * 3 + col];
        const bx = padL + col * (bw + gap);
        const by = padT + r * (bh + gap);
        x.fillStyle = '#101815';
        x.fillRect(bx, by, bw, bh);
        x.strokeStyle = key === 'CLR' ? 'rgba(255, 190, 77, 0.65)' : 'rgba(88, 255, 170, 0.52)';
        x.lineWidth = 2;
        x.strokeRect(bx, by, bw, bh);
        x.fillStyle = key === 'CLR' ? '#ffbe4d' : '#68ffae';
        x.font = `700 22px ${MONO}`;
        x.fillText(key, bx + bw * 0.5, by + bh * 0.5 + 1);
      }
    }

    // Lower switch labels: HUD BRT | DCLTR | MSTR CAUT
    x.textBaseline = 'alphabetic';
    x.font = `700 17px ${MONO}`;
    x.fillStyle = '#7dffba';
    x.fillText('HUD BRT', UFC_W * 0.18, UFC_H - 18);
    x.fillStyle = this.hudDeclutter ? '#6be6ff' : '#7dffba';
    x.fillText(this.hudDeclutter ? 'DCLTR ON' : 'DCLTR', UFC_W * 0.50, UFC_H - 18);
    x.fillStyle = '#ffbe4d';
    x.fillText('MSTR CAUT', UFC_W * 0.82, UFC_H - 18);

    this.ufcTexture.needsUpdate = true;
  }

  private drawDisplay(title: string, rows: DestinationRow[]): void {
    const x = this.ctx;
    const W = this.canvas.width;
    const H = this.canvas.height;
    x.shadowBlur = 0;
    x.fillStyle = '#040907';
    x.fillRect(0, 0, W, H);
    x.fillStyle = 'rgba(88, 255, 170, 0.10)';
    x.fillRect(6, 6, W - 12, 42);
    x.strokeStyle = 'rgba(88, 255, 170, 0.48)';
    x.lineWidth = 2;
    x.strokeRect(4.5, 4.5, W - 9, H - 9);
    x.fillStyle = '#58ffaa';
    x.font = `700 22px ${MONO}`;
    x.textAlign = 'left';
    x.fillText('DEST', 16, 35);
    x.fillStyle = 'rgba(232, 242, 236, 0.76)';
    x.font = `600 16px ${MONO}`;
    x.fillText(title, 92, 35);
    const rowH = (H - 82) / ROWS;
    rows.slice(0, ROWS).forEach((r, i) => {
      const y = 66 + i * rowH;
      if (r.active) {
        x.fillStyle = 'rgba(255, 190, 77, 0.18)';
        x.fillRect(10, y, W - 20, rowH - 3);
        x.fillStyle = '#ffbe4d';
        x.fillRect(10, y, 4, rowH - 3);
      }
      x.fillStyle = r.active ? '#ffbe4d' : 'rgba(232, 244, 238, 0.90)';
      x.font = `600 19px ${MONO}`;
      x.fillText(r.label.slice(0, 22), 20, y + rowH * 0.64);
      x.fillStyle = r.active ? 'rgba(255, 214, 130, 0.85)' : 'rgba(130, 230, 185, 0.58)';
      x.font = `500 15px ${MONO}`;
      x.textAlign = 'right';
      x.fillText(r.sub, W - 18, y + rowH * 0.64);
      x.textAlign = 'left';
    });
    this.texture.needsUpdate = true;
  }

  public dispose(): void {
    this.group.removeFromParent();
    this.ufcGroup.removeFromParent();
    if (this.autoPilotHands) {
      this.autoPilotHands.dispose();
      this.autoPilotHands = null;
    }
    // Keep reference clean without dangling parent links
    void this.modelRoot;
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}
