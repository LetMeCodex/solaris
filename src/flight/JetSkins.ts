/**
 * Aircraft liveries, exterior canopy optical coatings, and airshow smoke presets shared across
 * the 3D Hangar, flight shader pipeline, HUD, and smoke/vortex VFX.
 */

export type JetSkinId =
  | 'flame_phantom'
  | 'plasma_ion'
  | 'nebula_prism'
  | 'aurora_jade'
  | 'myth_sovereign'
  | 'stock';

export type CanopyTintId = 'clear' | 'smoked' | 'gold';

export type AirshowSmokeId = 'off' | 'crimson' | 'cobalt' | 'gold' | 'ember' | 'myth_storm';

export interface JetSkinPbrProfile {
  /** Clearcoat layer strength [0..1] (Filament F0 = 0.04 dielectric coat). */
  clearcoat: number;
  /** Clearcoat micro-roughness [0.06..0.38]. */
  clearcoatRoughness: number;
  /** Target satin paint micro-roughness range [min, max]. */
  microRoughnessRange: readonly [number, number];
  /** Micro-detail procedural rivet/panel tiling frequency (tiles per airframe span, 10..20). */
  microDetailScale: number;
  /** Micro-detail tangent normal strength [0..1]. */
  microNormalStrength: number;
  /** Directional sunlit GGX specular streak boost along curved spine/chine/LERX. */
  sunSpecularBoost: number;
  /** Warm sunlight specular tint hex (sRGB). */
  sunSpecularTintHex: number;
  /** Crevice ambient darkening strength at wing roots, engine valley & tail bases [0..1]. */
  creviceAoStrength: number;
  /** Indirect upward terrain/cloud/floor hemisphere bounce strength on belly [0..1]. */
  bellyBounceStrength: number;
  /** Thin-film titanium heat iridescence strength on exhaust shrouds & nozzle petals [0..1]. */
  nozzleIridescence: number;
  /** Emissive core boost for luminous veins/flames (white-hot core + adjacent panel scatter). */
  emissiveCoreBoost: number;
  /** Carved bas-relief / panel micro-contrast multiplier. */
  reliefContrast: number;
  /** Calibrated environment IBL reflection intensity. */
  envMapIntensity: number;
}

export interface JetSkinSpec {
  id: JetSkinId;
  name: string;
  subtitle: string;
  description: string;
  badge: string;
  /** Numeric shader mode uniform (0 = stock, 1 = Flame Phantom, 2 = Ion Plasma, 3 = Nebula Prism, 4 = Aurora Jade, 5 = Myth Sovereign). */
  shaderMode: number;
  /** Primary accent hex (sRGB) for spark emitters, Holo Aura, and Hangar deck highlights. */
  accentHex: number;
  /** Secondary highlight hex (sRGB) for HDR flame/vein cores and starbursts. */
  coreHex: number;
  /** CSS gradient swatch shown in the Hangar customization dock. */
  swatchCss: string;
  airframes: ReadonlyArray<'su30' | 'gripen' | 'b2' | 'kestrel'>;
  /** Physically-based micro-surface, clearcoat, iridescence & crevice calibration for this livery. */
  pbr: JetSkinPbrProfile;
}

export const JET_SKIN_KEY = 'solaris.jetSkin';
export const CANOPY_TINT_KEY = 'solaris.canopyTint';
export const AIRSHOW_SMOKE_KEY = 'solaris.airshowSmoke';
export const HOLO_AURA_KEY = 'solaris.holoAura';

export const JET_SKINS: ReadonlyArray<JetSkinSpec> = [
  {
    id: 'flame_phantom',
    name: 'Flame Phantom · Solar Flare',
    subtitle: 'Indian Air Force · SB-143',
    description:
      'Titanium-pearl forebody flowing via liquid solar flames into satin obsidian wings & SB-143 emblems.',
    badge: 'INDIAN AIR FORCE · ATELIER',
    shaderMode: 1,
    accentHex: 0xff6218,
    coreHex: 0xffcf54,
    swatchCss: 'linear-gradient(125deg, #f0efeb 0%, #ef4618 42%, #ffcb52 58%, #07080b 74%, #12141a 100%)',
    airframes: ['su30', 'gripen', 'b2', 'kestrel'],
    pbr: {
      clearcoat: 0.88,
      clearcoatRoughness: 0.10,
      microRoughnessRange: [0.11, 0.22],
      microDetailScale: 14.0,
      microNormalStrength: 0.22,
      sunSpecularBoost: 1.92,
      sunSpecularTintHex: 0xffe8a8,
      creviceAoStrength: 0.28,
      bellyBounceStrength: 0.22,
      nozzleIridescence: 0.88,
      emissiveCoreBoost: 1.52,
      reliefContrast: 1.18,
      envMapIntensity: 0.44,
    },
  },
  {
    id: 'plasma_ion',
    name: 'Cherenkov · Ion Surge',
    subtitle: 'Afterburner Arc · SB-143',
    description:
      'Cryo-alabaster forebody sweeping cleanly into electric sapphire & cyan plasma blades over midnight carbon.',
    badge: 'ATELIER PLASMA · LIVING 3D',
    shaderMode: 2,
    accentHex: 0x26c6ff,
    coreHex: 0x9cf7ff,
    swatchCss: 'linear-gradient(125deg, #e8eef4 0%, #2b64ff 42%, #47f0ff 56%, #060a14 74%, #0f1628 100%)',
    airframes: ['su30', 'gripen', 'b2', 'kestrel'],
    pbr: {
      clearcoat: 0.90,
      clearcoatRoughness: 0.09,
      microRoughnessRange: [0.10, 0.21],
      microDetailScale: 15.0,
      microNormalStrength: 0.22,
      sunSpecularBoost: 1.94,
      sunSpecularTintHex: 0xfff0cc,
      creviceAoStrength: 0.28,
      bellyBounceStrength: 0.22,
      nozzleIridescence: 0.90,
      emissiveCoreBoost: 1.56,
      reliefContrast: 1.18,
      envMapIntensity: 0.46,
    },
  },
  {
    id: 'nebula_prism',
    name: 'Nebula · Sovereign Prism',
    subtitle: 'Deep-Space Clearcoat · SB-143',
    description:
      'Moonstone pearl flowing into royal plum-amethyst & rose-gold flames over satin obsidian.',
    badge: 'COSMIC ATELIER · LIVING 3D',
    shaderMode: 3,
    accentHex: 0xd946ef,
    coreHex: 0xffc6f6,
    swatchCss: 'linear-gradient(125deg, #efeaf5 0%, #b829d6 42%, #ff99d8 58%, #080512 74%, #160c26 100%)',
    airframes: ['su30', 'gripen', 'b2', 'kestrel'],
    pbr: {
      clearcoat: 0.92,
      clearcoatRoughness: 0.09,
      microRoughnessRange: [0.10, 0.20],
      microDetailScale: 14.5,
      microNormalStrength: 0.20,
      sunSpecularBoost: 1.96,
      sunSpecularTintHex: 0xffebc0,
      creviceAoStrength: 0.28,
      bellyBounceStrength: 0.22,
      nozzleIridescence: 0.90,
      emissiveCoreBoost: 1.58,
      reliefContrast: 1.20,
      envMapIntensity: 0.48,
    },
  },
  {
    id: 'aurora_jade',
    name: 'Solaris · Aurora Borealis',
    subtitle: 'Optical Clearcoat · SB-143',
    description:
      'Champagne-frost airframe gliding into emerald-jade & warm gold ribbons over satin basalt lacquer.',
    badge: 'OPTICAL AURORA · LIVING 3D',
    shaderMode: 4,
    accentHex: 0x2df5a8,
    coreHex: 0xffe488,
    swatchCss: 'linear-gradient(125deg, #eaece9 0%, #10b981 42%, #f4d36e 58%, #061010 74%, #0d2022 100%)',
    airframes: ['su30', 'gripen', 'b2', 'kestrel'],
    pbr: {
      clearcoat: 0.90,
      clearcoatRoughness: 0.10,
      microRoughnessRange: [0.11, 0.22],
      microDetailScale: 14.5,
      microNormalStrength: 0.22,
      sunSpecularBoost: 1.92,
      sunSpecularTintHex: 0xffecb4,
      creviceAoStrength: 0.28,
      bellyBounceStrength: 0.22,
      nozzleIridescence: 0.88,
      emissiveCoreBoost: 1.52,
      reliefContrast: 1.18,
      envMapIntensity: 0.45,
    },
  },
  {
    id: 'myth_sovereign',
    name: 'Myth × Machine · Legend',
    subtitle: '3D Parallax Relief · SB-143',
    description:
      'Carved ivory guardian relief fractured over a 3D parallax singularity abyss surging with living ultraviolet lightning.',
    badge: 'MYTH × MACHINE · ULTRA PARALLAX',
    shaderMode: 5,
    accentHex: 0xa855f7,
    coreHex: 0xf3e8ff,
    swatchCss:
      'linear-gradient(125deg, #ebe6dc 0%, #cfc7ba 34%, #9333ea 56%, #f3e8ff 68%, #090612 85%, #160c28 100%)',
    airframes: ['su30', 'gripen', 'b2', 'kestrel'],
    pbr: {
      clearcoat: 0.90,
      clearcoatRoughness: 0.10,
      microRoughnessRange: [0.10, 0.22],
      microDetailScale: 16.0,
      microNormalStrength: 0.24,
      sunSpecularBoost: 2.15,
      sunSpecularTintHex: 0xffe49e,
      creviceAoStrength: 0.30,
      bellyBounceStrength: 0.20,
      nozzleIridescence: 0.92,
      emissiveCoreBoost: 2.05,
      reliefContrast: 1.26,
      envMapIntensity: 0.44,
    },
  },
  {
    id: 'stock',
    name: 'Factory Stock',
    subtitle: 'Standard Service Airframe',
    description:
      'Authentic factory operational camouflage and squadron markings preserved with full panel-line depth, specular sheen, and heat-tinted titanium exhaust petals.',
    badge: 'FACTORY STANDARD',
    shaderMode: 0,
    accentHex: 0x8ea4be,
    coreHex: 0xe6edf5,
    swatchCss: 'linear-gradient(135deg, #748091 0%, #4b5563 52%, #2b323d 100%)',
    airframes: ['su30', 'gripen', 'b2', 'kestrel'],
    pbr: {
      clearcoat: 0.52,
      clearcoatRoughness: 0.18,
      microRoughnessRange: [0.16, 0.30],
      microDetailScale: 15.0,
      microNormalStrength: 0.26,
      sunSpecularBoost: 1.55,
      sunSpecularTintHex: 0xffecc0,
      creviceAoStrength: 0.30,
      bellyBounceStrength: 0.22,
      nozzleIridescence: 0.86,
      emissiveCoreBoost: 1.0,
      reliefContrast: 1.12,
      envMapIntensity: 0.46,
    },
  },
];

export const JET_SKIN_BY_ID: Readonly<Record<JetSkinId, JetSkinSpec>> = {
  flame_phantom: JET_SKINS[0],
  plasma_ion: JET_SKINS[1],
  nebula_prism: JET_SKINS[2],
  aurora_jade: JET_SKINS[3],
  myth_sovereign: JET_SKINS[4],
  stock: JET_SKINS[5],
};

export const JET_SKIN_PBR_BY_ID: Readonly<Record<JetSkinId, JetSkinPbrProfile>> = {
  flame_phantom: JET_SKINS[0].pbr,
  plasma_ion: JET_SKINS[1].pbr,
  nebula_prism: JET_SKINS[2].pbr,
  aurora_jade: JET_SKINS[3].pbr,
  myth_sovereign: JET_SKINS[4].pbr,
  stock: JET_SKINS[5].pbr,
};

export function getJetSkinPbrProfile(id: JetSkinId): JetSkinPbrProfile {
  return JET_SKIN_PBR_BY_ID[id] ?? JET_SKIN_PBR_BY_ID.flame_phantom;
}

export interface CanopyTintSpec {
  id: CanopyTintId;
  name: string;
  subtitle: string;
}

export const CANOPY_TINTS: ReadonlyArray<CanopyTintSpec> = [
  { id: 'clear', name: 'Clear', subtitle: 'Optical Acrylic' },
  { id: 'smoked', name: 'Smoked', subtitle: 'Dark Exterior Tint' },
  { id: 'gold', name: 'Gold Iridium', subtitle: 'Radar-Absorbent Film' },
];

export interface AirshowSmokeSpec {
  id: AirshowSmokeId;
  name: string;
  /** Primary pigment hex (sRGB) for dense airshow plumes. */
  colorHex: number;
  /** Secondary highlight / ember core hex (sRGB). */
  accentHex: number;
}

export const AIRSHOW_SMOKES: ReadonlyArray<AirshowSmokeSpec> = [
  { id: 'off', name: 'Off', colorHex: 0xd8dce4, accentHex: 0xd8dce4 },
  { id: 'ember', name: 'Ember', colorHex: 0xff6b24, accentHex: 0xffcf5c },
  { id: 'crimson', name: 'Crimson', colorHex: 0xe6293d, accentHex: 0xff6e7a },
  { id: 'cobalt', name: 'Cobalt', colorHex: 0x267dff, accentHex: 0x73c4ff },
  { id: 'gold', name: 'Gold', colorHex: 0xf0ad2b, accentHex: 0xffe48a },
  { id: 'myth_storm', name: 'Storm Veil', colorHex: 0x3b126b, accentHex: 0xc084fc },
];

export const AIRSHOW_SMOKE_BY_ID: Readonly<Record<AirshowSmokeId, AirshowSmokeSpec>> = {
  off: AIRSHOW_SMOKES[0],
  ember: AIRSHOW_SMOKES[1],
  crimson: AIRSHOW_SMOKES[2],
  cobalt: AIRSHOW_SMOKES[3],
  gold: AIRSHOW_SMOKES[4],
  myth_storm: AIRSHOW_SMOKES[5],
};

function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    /* storage blocked */
  }
}

export function isJetSkinId(v: unknown): v is JetSkinId {
  return (
    v === 'flame_phantom' ||
    v === 'plasma_ion' ||
    v === 'nebula_prism' ||
    v === 'aurora_jade' ||
    v === 'myth_sovereign' ||
    v === 'stock'
  );
}

export function isCanopyTintId(v: unknown): v is CanopyTintId {
  return v === 'clear' || v === 'smoked' || v === 'gold';
}

export function isAirshowSmokeId(v: unknown): v is AirshowSmokeId {
  return (
    v === 'off' ||
    v === 'crimson' ||
    v === 'cobalt' ||
    v === 'gold' ||
    v === 'ember' ||
    v === 'myth_storm'
  );
}

export function chosenJetSkin(): JetSkinId {
  const v = readStorage(JET_SKIN_KEY);
  return isJetSkinId(v) ? v : 'flame_phantom';
}

export function setChosenJetSkin(id: JetSkinId): void {
  writeStorage(JET_SKIN_KEY, isJetSkinId(id) ? id : 'flame_phantom');
}

export function chosenHoloAura(): boolean {
  const v = readStorage(HOLO_AURA_KEY);
  return v === null ? true : v === '1' || v === 'true';
}

export function setChosenHoloAura(enabled: boolean): void {
  writeStorage(HOLO_AURA_KEY, enabled ? '1' : '0');
}

export function chosenCanopyTint(): CanopyTintId {
  const v = readStorage(CANOPY_TINT_KEY);
  return isCanopyTintId(v) ? v : 'clear';
}

export function setChosenCanopyTint(id: CanopyTintId): void {
  writeStorage(CANOPY_TINT_KEY, isCanopyTintId(id) ? id : 'clear');
}

export function chosenAirshowSmoke(): AirshowSmokeId {
  const v = readStorage(AIRSHOW_SMOKE_KEY);
  return isAirshowSmokeId(v) ? v : 'ember';
}

export function setChosenAirshowSmoke(id: AirshowSmokeId): void {
  writeStorage(AIRSHOW_SMOKE_KEY, isAirshowSmokeId(id) ? id : 'ember');
}

export function nextAirshowSmoke(current: AirshowSmokeId): AirshowSmokeId {
  const order: ReadonlyArray<AirshowSmokeId> = [
    'off',
    'ember',
    'crimson',
    'cobalt',
    'gold',
    'myth_storm',
  ];
  const idx = order.indexOf(current);
  return order[(idx + 1) % order.length];
}
