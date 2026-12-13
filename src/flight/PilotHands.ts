import * as THREE from 'three';
import type { CockpitLayout } from './CockpitControls';
import type { JetAirframeId } from './JetTelemetry';

/**
 * Articulated 3D fighter pilot forearms & tactical Nomex gloved hands on stick and throttle.
 *
 * Calibrated separately for Su-30MKI and JAS 39 Gripen cockpit layouts:
 *  - Left forearm & gloved hand: rests ergonomically on the moving throttle quadrant, sliding with
 *    power, executing a crisp tactile bump over the MIL -> AB detent, and subtly vibrating at high thrust.
 *  - Right forearm & gloved hand: grips the moving flight stick (thumb positioned beside the red
 *    weapons-release/pickle button & trim hat), tilting smoothly with pitch & roll, tightening grip
 *    under high-G loading, and executing the Pin 1 takeoff canopy-grab-handle / salute gesture on
 *    ground roll before snapping smoothly onto the stick for rotation.
 *
 * Zero per-frame heap allocations in `update()`.
 */

export type PilotRightHandGesture = 'auto' | 'stick' | 'grab-handle' | 'salute';

export interface PilotHandsState {
  /** Frame delta time in seconds. */
  dt: number;
  /** Elapsed simulation time in seconds. */
  timeSec: number;
  /** Whether hands are visible (cockpit / wide GoPro interior view). */
  visible: boolean;
  /** Pilot pitch command [-1..1] (+ pull aft / nose up). */
  pitch: number;
  /** Pilot roll command [-1..1] (+ tilt right / right wing down). */
  roll: number;
  /** Throttle position [0..1]. */
  throttle: number;
  /** Afterburner stage [0..3]. */
  abStage?: number;
  /** Normal load factor in G. */
  gLoad?: number;
  /** Normalized aero/ground buffet [0..1]. */
  buffet?: number;
  /** Weight-on-wheels flag (triggers Pin 1 ground-roll grab-handle gesture at low taxi/roll speed). */
  onGround?: boolean;
  /** Forward speed in m/s. */
  speedMps?: number;
  /** Optional explicit override for right-hand gesture (`'auto'` uses ground/airborne state). */
  gesture?: PilotRightHandGesture;
  /** Optional jet-local target for the right canopy grab handle (from CockpitCanopyArch). */
  grabHandleTargetLocal?: THREE.Vector3;
}

interface HandsCalibration {
  stickPivot: readonly [number, number, number];
  stickGripLen: number;
  throttlePivot: readonly [number, number, number];
  throttleGripLen: number;
  leftElbowAnchor: readonly [number, number, number];
  rightElbowAnchor: readonly [number, number, number];
  defaultGrabHandle: readonly [number, number, number];
  saluteTarget: readonly [number, number, number];
  scale: number;
}

const HANDS_CALIBRATIONS: Record<JetAirframeId, HandsCalibration> = {
  // Su-30MKI: eye (0, 1.15, -7.80), stickPivot (0, 0.20, -8.29), throttlePivot (-0.345, 0.44, -8.075)
  su30: {
    stickPivot: [0.0, 0.20, -8.29],
    stickGripLen: 0.50,
    throttlePivot: [-0.345, 0.44, -8.075],
    throttleGripLen: 0.25,
    leftElbowAnchor: [-0.39, 0.62, -7.72],
    rightElbowAnchor: [0.33, 0.64, -7.74],
    defaultGrabHandle: [0.32, 0.91, -8.04],
    saluteTarget: [0.16, 1.05, -7.98],
    scale: 1.0,
  },
  // JAS 39 Gripen: eye (0, 0.56, -4.62), stickPivot (-0.008, -0.02, -4.95), throttlePivot (-0.37, 0.0, -4.78)
  gripen: {
    stickPivot: [-0.008, -0.02, -4.95],
    stickGripLen: 0.26,
    throttlePivot: [-0.37, 0.0, -4.78],
    throttleGripLen: 0.16,
    leftElbowAnchor: [-0.36, 0.16, -4.50],
    rightElbowAnchor: [0.27, 0.17, -4.52],
    defaultGrabHandle: [0.27, 0.34, -4.86],
    saluteTarget: [0.14, 0.46, -4.80],
    scale: 0.86,
  },
  // B-2 Spirit (uses its own native 3D flightdeck sticks & throttle; entry satisfies exhaustive type)
  b2: {
    stickPivot: [-0.85, 0.40, -5.56],
    stickGripLen: 0.30,
    throttlePivot: [-0.21, 0.92, -5.36],
    throttleGripLen: 0.18,
    leftElbowAnchor: [-0.90, 0.95, -5.15],
    rightElbowAnchor: [-0.22, 0.95, -5.15],
    defaultGrabHandle: [-0.24, 1.32, -5.42],
    saluteTarget: [-0.42, 1.56, -5.36],
    scale: 0.95,
  },
  // SX-1 Kestrel fallback
  kestrel: {
    stickPivot: [0.0, 0.32, -4.92],
    stickGripLen: 0.34,
    throttlePivot: [-0.34, 0.46, -4.75],
    throttleGripLen: 0.15,
    leftElbowAnchor: [-0.37, 0.54, -4.45],
    rightElbowAnchor: [0.30, 0.56, -4.46],
    defaultGrabHandle: [0.28, 0.82, -4.74],
    saluteTarget: [0.15, 0.94, -4.68],
    scale: 0.92,
  },
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Procedural ripstop Nomex olive flight-suit fabric texture (albedo + bump). */
function createFlightSuitTextures(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const S = 256;
  const cc = document.createElement('canvas');
  const bc = document.createElement('canvas');
  cc.width = cc.height = S;
  bc.width = bc.height = S;
  const cx = cc.getContext('2d') as CanvasRenderingContext2D;
  const bx = bc.getContext('2d') as CanvasRenderingContext2D;

  cx.fillStyle = '#3d4534';
  cx.fillRect(0, 0, S, S);
  bx.fillStyle = '#808080';
  bx.fillRect(0, 0, S, S);

  // Ripstop micro-grid weave + natural cloth fold shading
  cx.strokeStyle = 'rgba(28, 33, 24, 0.36)';
  cx.lineWidth = 1;
  bx.strokeStyle = '#9a9a9a';
  bx.lineWidth = 1;
  for (let i = 0; i < S; i += 8) {
    cx.beginPath();
    cx.moveTo(i, 0);
    cx.lineTo(i, S);
    cx.moveTo(0, i);
    cx.lineTo(S, i);
    cx.stroke();
    bx.beginPath();
    bx.moveTo(i, 0);
    bx.lineTo(i, S);
    bx.moveTo(0, i);
    bx.lineTo(S, i);
    bx.stroke();
  }

  // Subtle diagonal crease folds along forearm sleeve
  for (let i = 0; i < 6; i++) {
    const y = 24 + i * 40;
    const g = cx.createLinearGradient(0, y - 10, 0, y + 10);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(0.5, 'rgba(18,22,15,0.28)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    cx.fillStyle = g;
    cx.fillRect(0, y - 10, S, 20);
  }

  const map = new THREE.CanvasTexture(cc);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(2, 2);

  const bumpMap = new THREE.CanvasTexture(bc);
  bumpMap.wrapS = bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(2, 2);
  return { map, bumpMap };
}

interface HandRig {
  handGroup: THREE.Group;
  forearmMesh: THREE.Mesh;
  cuffMesh: THREE.Mesh;
  fingerGroups: THREE.Group[];
  thumbGroup: THREE.Group;
}

export class PilotHands {
  public readonly group = new THREE.Group();
  public readonly airframeId: JetAirframeId;

  private readonly cal: HandsCalibration;
  private readonly stickPivot = new THREE.Vector3();
  private readonly throttlePivot = new THREE.Vector3();
  private readonly leftElbow = new THREE.Vector3();
  private readonly rightElbow = new THREE.Vector3();
  private readonly defaultGrabTarget = new THREE.Vector3();
  private readonly saluteTarget = new THREE.Vector3();

  private readonly leftRig: HandRig;
  private readonly rightRig: HandRig;
  private readonly stickGripDetail: THREE.Group;

  // Smoothed kinematic state
  private smoothPitch = 0;
  private smoothRoll = 0;
  private smoothThrottle = 0.6;
  private detentBump = 0;
  private prevAbActive = false;
  private grabBlend = 0;
  private saluteBlend = 0;
  private smoothG = 1;

  // Pre-allocated scratch vectors/quaternions for zero-GC update()
  private readonly tmpStickPos = new THREE.Vector3();
  private readonly tmpRightTarget = new THREE.Vector3();
  private readonly tmpLeftTarget = new THREE.Vector3();
  private readonly tmpDir = new THREE.Vector3();
  private readonly tmpMid = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3(0, 1, 0);
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'XYZ');

  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(airframeId: JetAirframeId, layout?: CockpitLayout) {
    this.airframeId = airframeId;
    this.cal = HANDS_CALIBRATIONS[airframeId] ?? HANDS_CALIBRATIONS.su30;
    this.group.name = `PilotHands_${airframeId}`;

    if (layout) {
      this.stickPivot.copy(layout.stickPivot);
      this.throttlePivot.copy(layout.throttlePivot);
    } else {
      this.stickPivot.set(this.cal.stickPivot[0], this.cal.stickPivot[1], this.cal.stickPivot[2]);
      this.throttlePivot.set(this.cal.throttlePivot[0], this.cal.throttlePivot[1], this.cal.throttlePivot[2]);
    }
    this.leftElbow.set(this.cal.leftElbowAnchor[0], this.cal.leftElbowAnchor[1], this.cal.leftElbowAnchor[2]);
    this.rightElbow.set(this.cal.rightElbowAnchor[0], this.cal.rightElbowAnchor[1], this.cal.rightElbowAnchor[2]);
    this.defaultGrabTarget.set(
      this.cal.defaultGrabHandle[0],
      this.cal.defaultGrabHandle[1],
      this.cal.defaultGrabHandle[2],
    );
    this.saluteTarget.set(this.cal.saluteTarget[0], this.cal.saluteTarget[1], this.cal.saluteTarget[2]);

    const s = this.cal.scale;
    const track = <T extends { dispose(): void }>(d: T): T => {
      this.disposables.push(d);
      return d;
    };

    const suitTex = createFlightSuitTextures();
    track(suitTex.map);
    track(suitTex.bumpMap);

    const suitMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x454e3a,
        map: suitTex.map,
        bumpMap: suitTex.bumpMap,
        bumpScale: 0.004,
        roughness: 0.88,
        metalness: 0.02,
        envMapIntensity: 0.32,
      }),
    );

    const gloveNomexMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x2b312a,
        roughness: 0.82,
        metalness: 0.04,
        envMapIntensity: 0.34,
      }),
    );

    const gloveLeatherMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x1a1c1b,
        roughness: 0.64,
        metalness: 0.08,
        envMapIntensity: 0.42,
      }),
    );

    const cuffStrapMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x232720,
        roughness: 0.92,
        metalness: 0.02,
      }),
    );

    const stickBodyMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x14171a,
        roughness: 0.72,
        metalness: 0.22,
      }),
    );

    const pickleRedMat = track(
      new THREE.MeshStandardMaterial({
        color: 0xd92525,
        emissive: 0x3b0808,
        emissiveIntensity: 0.45,
        roughness: 0.36,
        metalness: 0.12,
      }),
    );

    const trimHatMat = track(
      new THREE.MeshStandardMaterial({
        color: 0x626a72,
        roughness: 0.55,
        metalness: 0.42,
      }),
    );

    const buildGlovedArm = (side: -1 | 1): HandRig => {
      // Sculpted forearm sleeve cylinder (length 1 along +Y, scaled dynamically to elbow->wrist distance)
      const forearmGeo = track(new THREE.CylinderGeometry(0.036 * s, 0.047 * s, 1.0, 14, 1));
      const forearmMesh = new THREE.Mesh(forearmGeo, suitMat);
      forearmMesh.name = side < 0 ? 'PilotLeftForearm' : 'PilotRightForearm';
      this.group.add(forearmMesh);

      // Tactical Velcro wrist cuff band
      const cuffGeo = track(new THREE.CylinderGeometry(0.034 * s, 0.036 * s, 0.038 * s, 14));
      const cuffMesh = new THREE.Mesh(cuffGeo, cuffStrapMat);
      this.group.add(cuffMesh);

      // Gloved hand assembly
      const handGroup = new THREE.Group();
      handGroup.name = side < 0 ? 'PilotLeftGlove' : 'PilotRightGlove';

      // Sculpted palm / metacarpal shell
      const palmGeo = track(new THREE.BoxGeometry(0.072 * s, 0.028 * s, 0.082 * s));
      const palm = new THREE.Mesh(palmGeo, gloveNomexMat);
      palm.position.set(0, 0, -0.026 * s);
      handGroup.add(palm);

      // Leather palm grip pad & ribbed knuckle guard strip
      const knuckleGeo = track(new THREE.CapsuleGeometry(0.0085 * s, 0.056 * s, 4, 10));
      knuckleGeo.rotateZ(Math.PI * 0.5);
      const knuckleBar = new THREE.Mesh(knuckleGeo, gloveLeatherMat);
      knuckleBar.position.set(0, 0.014 * s, -0.058 * s);
      handGroup.add(knuckleBar);

      const palmPadGeo = track(new THREE.BoxGeometry(0.068 * s, 0.010 * s, 0.066 * s));
      const palmPad = new THREE.Mesh(palmPadGeo, gloveLeatherMat);
      palmPad.position.set(0, -0.012 * s, -0.028 * s);
      handGroup.add(palmPad);

      // 4 articulated curled fingers wrapping naturally around throttle / stick grip
      const fingerGroups: THREE.Group[] = [];
      const fingerOffsets = [-0.025, -0.0085, 0.0085, 0.024];
      const fingerLens = [0.044, 0.048, 0.045, 0.038];
      for (let i = 0; i < 4; i++) {
        const fg = new THREE.Group();
        fg.position.set(fingerOffsets[i] * s, 0.003 * s, -0.064 * s);
        const seg1 = new THREE.Mesh(
          track(new THREE.CapsuleGeometry(0.0074 * s, fingerLens[i] * 0.52 * s, 4, 8)),
          gloveLeatherMat,
        );
        seg1.rotation.x = Math.PI * 0.5;
        seg1.position.set(0, -0.006 * s, -fingerLens[i] * 0.34 * s);

        const seg2 = new THREE.Mesh(
          track(new THREE.CapsuleGeometry(0.0066 * s, fingerLens[i] * 0.48 * s, 4, 8)),
          gloveLeatherMat,
        );
        seg2.position.set(0, -0.026 * s, -fingerLens[i] * 0.62 * s);
        seg2.rotation.x = 0.25;

        fg.add(seg1, seg2);
        handGroup.add(fg);
        fingerGroups.push(fg);
      }

      // Articulated thumb (inboard side: +X on left hand, -X on right hand)
      const thumbGroup = new THREE.Group();
      thumbGroup.position.set(side < 0 ? 0.036 * s : -0.036 * s, 0.002 * s, -0.028 * s);
      const tSeg1 = new THREE.Mesh(
        track(new THREE.CapsuleGeometry(0.0082 * s, 0.028 * s, 4, 8)),
        gloveNomexMat,
      );
      tSeg1.rotation.x = Math.PI * 0.42;
      tSeg1.rotation.z = side < 0 ? -0.35 : 0.35;
      tSeg1.position.set(side < 0 ? 0.008 * s : -0.008 * s, 0.004 * s, -0.022 * s);

      const tSeg2 = new THREE.Mesh(
        track(new THREE.CapsuleGeometry(0.0074 * s, 0.022 * s, 4, 8)),
        gloveLeatherMat,
      );
      tSeg2.rotation.x = Math.PI * 0.52;
      tSeg2.position.set(side < 0 ? 0.011 * s : -0.011 * s, 0.002 * s, -0.044 * s);
      thumbGroup.add(tSeg1, tSeg2);
      handGroup.add(thumbGroup);

      this.group.add(handGroup);
      return { handGroup, forearmMesh, cuffMesh, fingerGroups, thumbGroup };
    };

    this.leftRig = buildGlovedArm(-1);
    this.rightRig = buildGlovedArm(1);

    // Tactile HOTAS flight stick head detail (red weapons-release pickle button + trim hat, Pin 2!)
    this.stickGripDetail = new THREE.Group();
    this.stickGripDetail.name = 'PilotStickHeadDetail';
    const gripHead = new THREE.Mesh(
      track(new THREE.CylinderGeometry(0.020 * s, 0.017 * s, 0.072 * s, 12)),
      stickBodyMat,
    );
    const pickleBtn = new THREE.Mesh(
      track(new THREE.CylinderGeometry(0.0068 * s, 0.0068 * s, 0.008 * s, 12)),
      pickleRedMat,
    );
    pickleBtn.rotation.x = Math.PI * 0.38;
    pickleBtn.position.set(0.009 * s, 0.036 * s, 0.011 * s);

    const trimHat = new THREE.Mesh(
      track(new THREE.CylinderGeometry(0.0085 * s, 0.006 * s, 0.010 * s, 8)),
      trimHatMat,
    );
    trimHat.rotation.x = Math.PI * 0.38;
    trimHat.position.set(-0.008 * s, 0.036 * s, 0.011 * s);

    this.stickGripDetail.add(gripHead, pickleBtn, trimHat);
    this.group.add(this.stickGripDetail);

    this.group.traverse((o) => {
      o.frustumCulled = false;
    });
    this.group.visible = false;
  }

  /** Helper: orient & scale forearm cylinder + cuff between elbow anchor and wrist target. */
  private placeForearm(rig: HandRig, elbow: THREE.Vector3, wrist: THREE.Vector3): void {
    this.tmpDir.subVectors(wrist, elbow);
    const len = Math.max(0.08, this.tmpDir.length());
    this.tmpMid.addVectors(elbow, wrist).multiplyScalar(0.5);
    rig.forearmMesh.position.copy(this.tmpMid);
    this.tmpDir.divideScalar(len);
    this.tmpQuat.setFromUnitVectors(this.tmpUp, this.tmpDir);
    rig.forearmMesh.quaternion.copy(this.tmpQuat);
    rig.forearmMesh.scale.set(1, len, 1);

    // Place Velcro wrist cuff just aft of the wrist joint
    rig.cuffMesh.position.copy(wrist).addScaledVector(this.tmpDir, -0.024 * this.cal.scale);
    rig.cuffMesh.quaternion.copy(this.tmpQuat);
  }

  public setVisible(visible: boolean): void {
    this.group.visible = visible;
  }

  /** Synchronize both gloved forearms & hands to live stick, throttle, high-G & takeoff gesture state. */
  public update(state: PilotHandsState): void {
    this.group.visible = state.visible;
    if (!state.visible) return;

    const dt = clamp(Number.isFinite(state.dt) ? state.dt : 0.016, 0, 0.1);
    const k = 1 - Math.exp(-15 * dt);
    const kGesture = 1 - Math.exp(-6.5 * dt);
    const s = this.cal.scale;

    const targetPitch = clamp(state.pitch, -1, 1);
    const targetRoll = clamp(state.roll, -1, 1);
    const targetThr = clamp(state.throttle, 0, 1);
    const abActive = (state.abStage ?? 0) > 0 || targetThr > 0.86;
    const gLoad = clamp(state.gLoad ?? 1, -3, 10);
    const buffet = clamp(state.buffet ?? 0, 0, 1);
    const t = state.timeSec;

    this.smoothPitch += (targetPitch - this.smoothPitch) * k;
    this.smoothRoll += (targetRoll - this.smoothRoll) * k;
    this.smoothThrottle += (targetThr - this.smoothThrottle) * k;
    this.smoothG += (gLoad - this.smoothG) * (1 - Math.exp(-8 * dt));

    // Tactile afterburner detent click-bump impulse when crossing MIL -> AB gate
    if (abActive && !this.prevAbActive) {
      this.detentBump = 1.0;
    }
    this.prevAbActive = abActive;
    this.detentBump *= Math.exp(-14 * dt);

    // --- 1. LEFT HAND ON THROTTLE QUADRANT ---
    const thrAngle = -(this.smoothThrottle - 0.4) * 0.72;
    const thrBuzz = Math.max(0, this.smoothThrottle - 0.7) * 0.0022 * Math.sin(t * 78);
    const detentLift = this.detentBump * 0.012 * s;
    const gDrop = clamp((this.smoothG - 1.0) * 0.0022, -0.006, 0.014) * s;

    this.tmpLeftTarget.set(
      this.throttlePivot.x + 0.012 * s,
      this.throttlePivot.y + Math.cos(thrAngle) * this.cal.throttleGripLen + 0.014 * s + detentLift - gDrop * 0.4,
      this.throttlePivot.z + Math.sin(thrAngle) * this.cal.throttleGripLen + 0.02 * s + thrBuzz,
    );
    this.leftRig.handGroup.position.copy(this.tmpLeftTarget);
    this.leftRig.handGroup.rotation.set(thrAngle * 0.55 - 0.14 + this.detentBump * 0.16, -0.18, 0.12);
    this.placeForearm(this.leftRig, this.leftElbow, this.tmpLeftTarget);

    // Subtle high-G & high-thrust finger grip tension on throttle
    const leftCurl = 0.42 + clamp((this.smoothG - 1) * 0.06, 0, 0.35) + this.detentBump * 0.12;
    for (let i = 0; i < this.leftRig.fingerGroups.length; i++) {
      this.leftRig.fingerGroups[i].rotation.x = leftCurl;
    }

    // --- 2. RIGHT HAND: FLIGHT STICK vs PIN 1 GROUND-ROLL GRAB-HANDLE / SALUTE ---
    const stickPitchRad = this.smoothPitch * 0.26;
    const stickRollRad = -this.smoothRoll * 0.26;
    const bufX = buffet > 0.02 ? Math.sin(t * 38) * buffet * 0.004 * s : 0;
    const bufZ = buffet > 0.02 ? Math.cos(t * 45) * buffet * 0.004 * s : 0;

    // Exact grip-top position along tilted stick shaft
    this.tmpEuler.set(stickPitchRad, 0, stickRollRad, 'XYZ');
    this.tmpStickPos
      .set(0, this.cal.stickGripLen, 0)
      .applyEuler(this.tmpEuler)
      .add(this.stickPivot);

    // Keep red-pickle HOTAS grip head synced with live stick top
    this.stickGripDetail.position.copy(this.tmpStickPos);
    this.stickGripDetail.rotation.set(stickPitchRad, 0, stickRollRad);

    // Determine Pin 1 gesture blend (auto: grab right canopy handle during ground taxi/roll < 55 m/s)
    const gesture = state.gesture ?? 'auto';
    const wantGrab =
      gesture === 'grab-handle' ||
      (gesture === 'auto' && Boolean(state.onGround) && (state.speedMps ?? 0) < 55);
    const wantSalute = gesture === 'salute';
    this.grabBlend += ((wantGrab ? 1 : 0) - this.grabBlend) * kGesture;
    this.saluteBlend += ((wantSalute ? 1 : 0) - this.saluteBlend) * kGesture;

    // Right hand resting position wrapped around stick grip (offset slightly right/aft so palm wraps grip)
    this.tmpRightTarget.set(
      this.tmpStickPos.x + 0.024 * s + bufX,
      this.tmpStickPos.y - 0.012 * s - gDrop * 0.35,
      this.tmpStickPos.z + 0.032 * s + bufZ,
    );

    const grabTarget = state.grabHandleTargetLocal ?? this.defaultGrabTarget;
    if (this.grabBlend > 0.002) {
      this.tmpRightTarget.lerp(grabTarget, this.grabBlend);
    }
    if (this.saluteBlend > 0.002) {
      this.tmpRightTarget.lerp(this.saluteTarget, this.saluteBlend);
    }

    this.rightRig.handGroup.position.copy(this.tmpRightTarget);

    // Rotate hand ergonomically: vertical grip around stick, tilted inward on canopy handle, flat palm on salute
    const gripRotX = stickPitchRad * 0.85 - 0.28;
    const gripRotY = 0.24;
    const gripRotZ = -1.18 + stickRollRad * 0.85;

    const handRotX =
      THREE.MathUtils.lerp(gripRotX, 0.36, this.grabBlend) * (1 - this.saluteBlend) +
      0.18 * this.saluteBlend;
    const handRotY =
      THREE.MathUtils.lerp(gripRotY, -0.45, this.grabBlend) * (1 - this.saluteBlend) +
      0.55 * this.saluteBlend;
    const handRotZ =
      THREE.MathUtils.lerp(gripRotZ, -0.58, this.grabBlend) * (1 - this.saluteBlend) +
      -0.25 * this.saluteBlend;

    this.rightRig.handGroup.rotation.set(handRotX, handRotY, handRotZ);
    this.placeForearm(this.rightRig, this.rightElbow, this.tmpRightTarget);

    // Articulated finger curl: tight around stick under high G, open flat during salute
    const baseRightCurl = 0.72 + clamp((this.smoothG - 1) * 0.07, 0, 0.32);
    const rightCurl = baseRightCurl * (1 - this.saluteBlend) + 0.06 * this.saluteBlend;
    for (let i = 0; i < this.rightRig.fingerGroups.length; i++) {
      this.rightRig.fingerGroups[i].rotation.x = rightCurl;
    }
    // Thumb hovers naturally beside the red pickle button & trim hat
    this.rightRig.thumbGroup.rotation.x = -0.12 + this.smoothPitch * 0.14;
    this.rightRig.thumbGroup.rotation.z = this.smoothRoll * 0.16;
  }

  public dispose(): void {
    this.group.removeFromParent();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}
