import * as THREE from 'three';
import type { JetView } from './JetTelemetry';

export type FlightLensStyle = 'wide' | 'subtle' | 'linear';
export type GoProLensMode = 'superview' | 'wide' | 'linear';

export interface RectangularLensParams {
  k1: number;
  k2: number;
}

export interface LensModeWeights {
  chase: number;
  cockpit: number;
  gopro: number;
  flyby: number;
}

export const CHASE_LENS_PARAMS: Readonly<RectangularLensParams> = { k1: 0.11, k2: 0.27 };
export const COCKPIT_LENS_PARAMS: Readonly<RectangularLensParams> = { k1: 0.08, k2: 0.21 };
export const FLYBY_NEAR_LENS_PARAMS: Readonly<RectangularLensParams> = { k1: 0.12, k2: 0.29 };
export const FLYBY_FAR_LENS_PARAMS: Readonly<RectangularLensParams> = { k1: 0.05, k2: 0.15 };

export const GOPRO_LENS_PARAMS: Readonly<Record<GoProLensMode, RectangularLensParams>> = {
  superview: { k1: 0.24, k2: 0.46 },
  wide: { k1: 0.13, k2: 0.28 },
  linear: { k1: 0, k2: 0 },
};

const LENS_STYLE_STORAGE_KEY = 'solaris.flightLensStyle';

export function loadSavedFlightLensStyle(): FlightLensStyle {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LENS_STYLE_STORAGE_KEY) : null;
    if (raw === 'wide' || raw === 'subtle' || raw === 'linear') return raw;
  } catch {
    /* ignore storage failures */
  }
  return 'wide';
}

export function saveFlightLensStyle(style: FlightLensStyle): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LENS_STYLE_STORAGE_KEY, style);
  } catch {
    /* ignore storage failures */
  }
}

export function clampLensParams(k1: number, k2: number, out: RectangularLensParams): RectangularLensParams {
  out.k1 = THREE.MathUtils.clamp(Number.isFinite(k1) ? k1 : 0, 0, 0.65);
  out.k2 = THREE.MathUtils.clamp(Number.isFinite(k2) ? k2 : 0, 0, 0.85);
  return out;
}

/**
 * Compute unified rectangular wide-angle polynomial lens coefficients `(k1, k2)` across all 4 modes
 * and live transitions. Corners map strictly to corners (`S(1) = 1`) for every viewport aspect ratio.
 */
export function computeRectangularLensParams(
  weights: Readonly<LensModeWeights>,
  goproLensMode: GoProLensMode,
  lensStyle: FlightLensStyle,
  flybyDistM: number,
  out: RectangularLensParams = { k1: 0, k2: 0 },
): RectangularLensParams {
  const styleScale = lensStyle === 'linear' ? 0 : lensStyle === 'subtle' ? 0.45 : 1;
  if (styleScale <= 0) {
    out.k1 = 0;
    out.k2 = 0;
    return out;
  }

  const flybyT = THREE.MathUtils.smoothstep(Math.max(0, flybyDistM), 40, 320);
  const flybyK1 = THREE.MathUtils.lerp(FLYBY_NEAR_LENS_PARAMS.k1, FLYBY_FAR_LENS_PARAMS.k1, flybyT);
  const flybyK2 = THREE.MathUtils.lerp(FLYBY_NEAR_LENS_PARAMS.k2, FLYBY_FAR_LENS_PARAMS.k2, flybyT);
  const goproP = GOPRO_LENS_PARAMS[goproLensMode];

  const totalW = Math.max(1e-5, weights.chase + weights.cockpit + weights.gopro + weights.flyby);
  const wChase = weights.chase / totalW;
  const wCockpit = weights.cockpit / totalW;
  const wGoPro = weights.gopro / totalW;
  const wFlyby = weights.flyby / totalW;

  const k1 = (wChase * CHASE_LENS_PARAMS.k1 + wCockpit * COCKPIT_LENS_PARAMS.k1 + wGoPro * goproP.k1 + wFlyby * flybyK1) * styleScale;
  const k2 = (wChase * CHASE_LENS_PARAMS.k2 + wCockpit * COCKPIT_LENS_PARAMS.k2 + wGoPro * goproP.k2 + wFlyby * flybyK2) * styleScale;
  return clampLensParams(k1, k2, out);
}

/**
 * Forward warp used by the GLSL fragment shader (output screen NDC -> rendered scene NDC).
 * Guarantees `(±1, ±1)` corners map identically to `(±1, ±1)` at any aspect ratio, filling 100%
 * of the rectangular viewport with zero black margin cutouts and strictly monotonic radius.
 */
export function warpOutputNdcToSceneNdc(
  outNdcX: number,
  outNdcY: number,
  aspect: number,
  k1: number,
  k2: number,
  out: [number, number] = [0, 0],
): [number, number] {
  if (Math.abs(k1) + Math.abs(k2) <= 1e-6) {
    out[0] = outNdcX;
    out[1] = outNdcY;
    return out;
  }
  const safeAspect = Math.max(0.25, aspect);
  const a2 = safeAspect * safeAspect;
  const r2 = (outNdcX * outNdcX * a2 + outNdcY * outNdcY) / (a2 + 1);
  const s = (1 + k1 * r2 + k2 * r2 * r2) / Math.max(1e-4, 1 + k1 + k2);
  out[0] = outNdcX * s;
  out[1] = outNdcY * s;
  return out;
}

/**
 * Exact 1D Newton-Raphson inversion of `warpOutputNdcToSceneNdc` (scene NDC -> displayed screen NDC).
 * Because both axes scale by the same positive scalar `S(r2)`, the ray angle is preserved and 5
 * iterations of 1D Newton converge to < 1e-10 error inside and around the frame.
 */
export function warpSceneNdcToOutputNdc(
  sceneNdcX: number,
  sceneNdcY: number,
  aspect: number,
  k1: number,
  k2: number,
  out: [number, number] = [0, 0],
): [number, number] {
  if (Math.abs(k1) + Math.abs(k2) <= 1e-6) {
    out[0] = sceneNdcX;
    out[1] = sceneNdcY;
    return out;
  }
  const safeAspect = Math.max(0.25, aspect);
  const a2 = safeAspect * safeAspect;
  const r2s = (sceneNdcX * sceneNdcX * a2 + sceneNdcY * sceneNdcY) / (a2 + 1);
  const denom = Math.max(1e-4, 1 + k1 + k2);

  if (r2s <= 1e-12) {
    out[0] = sceneNdcX * denom;
    out[1] = sceneNdcY * denom;
    return out;
  }

  // Initial guess: exact corner at r2s=1 -> u=1, exact center at r2s->0 -> u=denom
  let u = THREE.MathUtils.lerp(denom, 1, THREE.MathUtils.clamp(r2s, 0, 1));
  if (r2s > 1) u = 1 / Math.pow(r2s, 0.28);

  for (let i = 0; i < 8; i++) {
    const u2 = u * u;
    const r2 = r2s * u2;
    const poly = 1 + k1 * r2 + k2 * r2 * r2;
    const f = u * poly - denom;
    const df = 1 + 3 * k1 * r2 + 5 * k2 * r2 * r2;
    if (df <= 1e-5) break;
    const step = f / df;
    u = Math.max(0.05, u - step);
    if (Math.abs(step) <= 1e-12) break;
  }

  out[0] = sceneNdcX * u;
  out[1] = sceneNdcY * u;
  return out;
}

/**
 * Solve the pre-warp rectilinear vertical camera FOV needed so that after applying `(k1, k2)`,
 * the optical center has magnification matching `desiredCenterFovDeg`.
 */
export function solvePreWarpFovDeg(
  desiredCenterFovDeg: number,
  k1: number,
  k2: number,
  maxPreWarpFovDeg = 124,
): number {
  const halfRad = THREE.MathUtils.degToRad(THREE.MathUtils.clamp(desiredCenterFovDeg, 16, 118) * 0.5);
  const centerGain = Math.max(1, 1 + Math.max(0, k1) + Math.max(0, k2));
  const preHalfRad = Math.atan(Math.tan(halfRad) * centerGain);
  return THREE.MathUtils.clamp(THREE.MathUtils.radToDeg(preHalfRad * 2), 18, maxPreWarpFovDeg);
}

/** Exact post-lens center angular vertical FOV (deg) matching `preWarpFovDeg` and `(k1, k2)`. */
export function solveDisplayedCenterFovDeg(preWarpFovDeg: number, k1: number, k2: number): number {
  const preHalfRad = THREE.MathUtils.degToRad(THREE.MathUtils.clamp(preWarpFovDeg, 10, 160) * 0.5);
  const centerGain = Math.max(1, 1 + Math.max(0, k1) + Math.max(0, k2));
  const dispHalfRad = Math.atan(Math.tan(preHalfRad) / centerGain);
  return THREE.MathUtils.radToDeg(dispHalfRad * 2);
}

/** Corner-to-corner diagonal angular FOV (deg) seen in the post-warp corners at `aspect`. */
export function solveCornerDiagonalFovDeg(preWarpFovDeg: number, aspect: number): number {
  const safeAspect = Math.max(0.25, aspect);
  const preHalfRad = THREE.MathUtils.degToRad(THREE.MathUtils.clamp(preWarpFovDeg, 10, 160) * 0.5);
  const diag = Math.hypot(safeAspect, 1);
  return THREE.MathUtils.radToDeg(2 * Math.atan(diag * Math.tan(preHalfRad)));
}

/** Canonical weight tuple for a single resting view. */
export function weightsForSingleView(view: JetView): LensModeWeights {
  return {
    chase: view === 'chase' ? 1 : 0,
    cockpit: view === 'cockpit' ? 1 : 0,
    gopro: view === 'gopro' ? 1 : 0,
    flyby: view === 'flyby' ? 1 : 0,
  };
}

export interface LensParityReport {
  aspect: number;
  k1: number;
  k2: number;
  monotonic: boolean;
  minRadialSlope: number;
  maxCornerErr: number;
  maxRoundTripErr: number;
  maxGlslFormulaErr: number;
  allInBounds: boolean;
}

/**
 * Pure verification helper checking strict radial monotonicity, exact `(±1, ±1)` 4-corner mapping,
 * in-bounds `[−1, 1]²` full-canvas fill, CPU forward↔inverse round-trip precision, and algebraic
 * parity with `LensShader`'s GLSL warp across a 9×9 grid (including all 4 corners).
 */
export function checkLensMonotonicityAndParity(
  aspect: number,
  k1: number,
  k2: number,
): LensParityReport {
  const safeAspect = Math.max(0.25, aspect);
  const clampedK1 = THREE.MathUtils.clamp(Number.isFinite(k1) ? k1 : 0, 0, 0.65);
  const clampedK2 = THREE.MathUtils.clamp(Number.isFinite(k2) ? k2 : 0, 0, 0.85);
  const denom = Math.max(1e-4, 1 + clampedK1 + clampedK2);

  // 1. Strict radial monotonicity on r ∈ [0, 1]: d(r * S(r^2)) / dr > 0 everywhere
  let monotonic = true;
  let minRadialSlope = Infinity;
  let prevMappedR = -1;
  const radialSteps = 64;
  for (let i = 0; i <= radialSteps; i++) {
    const r = i / radialSteps;
    const r2 = r * r;
    const mappedR = (r * (1 + clampedK1 * r2 + clampedK2 * r2 * r2)) / denom;
    const slope = (1 + 3 * clampedK1 * r2 + 5 * clampedK2 * r2 * r2) / denom;
    if (slope < minRadialSlope) minRadialSlope = slope;
    if (slope <= 0 || (i > 0 && mappedR <= prevMappedR)) {
      monotonic = false;
    }
    prevMappedR = mappedR;
  }

  // 2. 9x9 grid including all 4 corners: round-trip accuracy, bounds, and exact GLSL formula parity
  const scenePt: [number, number] = [0, 0];
  const roundPt: [number, number] = [0, 0];
  let maxCornerErr = 0;
  let maxRoundTripErr = 0;
  let maxGlslFormulaErr = 0;
  let allInBounds = true;

  for (let iy = 0; iy < 9; iy++) {
    const oy = -1 + (2 * iy) / 8;
    for (let ix = 0; ix < 9; ix++) {
      const ox = -1 + (2 * ix) / 8;
      warpOutputNdcToSceneNdc(ox, oy, safeAspect, clampedK1, clampedK2, scenePt);
      warpSceneNdcToOutputNdc(scenePt[0], scenePt[1], safeAspect, clampedK1, clampedK2, roundPt);

      const rtErr = Math.hypot(roundPt[0] - ox, roundPt[1] - oy);
      if (rtErr > maxRoundTripErr) maxRoundTripErr = rtErr;

      if (Math.abs(scenePt[0]) > 1 + 1e-6 || Math.abs(scenePt[1]) > 1 + 1e-6) {
        allInBounds = false;
      }

      if ((ix === 0 || ix === 8) && (iy === 0 || iy === 8)) {
        const cErr = Math.hypot(scenePt[0] - ox, scenePt[1] - oy);
        if (cErr > maxCornerErr) maxCornerErr = cErr;
      }

      // Mirror LensShader GLSL algebra verbatim (vUv -> p -> r2 -> ps -> uv -> sceneNdc)
      const vUvX = ox * 0.5 + 0.5;
      const vUvY = oy * 0.5 + 0.5;
      const px = (vUvX - 0.5) * safeAspect * 2.0;
      const py = (vUvY - 0.5) * 2.0;
      const r2Glsl = (px * px + py * py) / (safeAspect * safeAspect + 1.0);
      const scaleGlsl = (1.0 + clampedK1 * r2Glsl + clampedK2 * r2Glsl * r2Glsl) / Math.max(1e-4, 1.0 + clampedK1 + clampedK2);
      const uvX = (px * scaleGlsl) / (safeAspect * 2.0) + 0.5;
      const uvY = (py * scaleGlsl) / 2.0 + 0.5;
      const glslNdcX = THREE.MathUtils.clamp(uvX, 0, 1) * 2.0 - 1.0;
      const glslNdcY = THREE.MathUtils.clamp(uvY, 0, 1) * 2.0 - 1.0;
      const glslErr = Math.hypot(glslNdcX - scenePt[0], glslNdcY - scenePt[1]);
      if (glslErr > maxGlslFormulaErr) maxGlslFormulaErr = glslErr;
    }
  }

  return {
    aspect: safeAspect,
    k1: clampedK1,
    k2: clampedK2,
    monotonic,
    minRadialSlope,
    maxCornerErr,
    maxRoundTripErr,
    maxGlslFormulaErr,
    allInBounds,
  };
}
