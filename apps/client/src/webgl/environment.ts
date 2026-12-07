/**
 * Architectural 3D lookdev environment:
 * - Pure, Node-testable `computeShiftLighting` driven read-only by `world.shiftTime` (`[0, 480)`)
 *   with smooth cyclic wrap, per-site color temperature harmonization, and a strict >= 75%
 *   readability floor so Blitz runs remain crisp even during late/twilight shift.
 * - `createWarehouseEnvMap`: single-shot procedural 256x128 PMREM studio/warehouse environment map
 *   (overhead skylight strips + soft concrete floor bounce; zero external assets).
 * - `CabBackdrop`: subtle industrial perimeter walls, instanced steel roof trusses, hanging
 *   high-bay luminaire bars, overhead bay signage plaques (`E1..E8`, `W1..W4`, `RET`),
 *   translucent high-bay skylight band, and vertical gradient sky dome visible in Cab View
 *   (strictly hidden in Iso View).
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme, type WorldMap } from '@warehouse/sim';
import { TILE_M } from '../render/liftGeometry.js';
import { getSiteVisuals } from '../render/scenery.js';

/** Length of one full warehouse shift in game-minutes (`[0, 480)`). */
export const SHIFT_DURATION_MIN = 480;

/** Reference midday minute returned when shift lighting is disabled (`enabled === false`). */
export const MIDDAY_REFERENCE_MIN = 220;

export interface ShiftLightingState {
  /** Normalized world-space direction vector pointing toward the primary key light. */
  sunDir: [number, number, number];
  /** Primary directional light RGB hex (`0xrrggbb`). */
  sunColor: number;
  /** Primary directional light intensity. */
  sunIntensity: number;
  /** Hemisphere skylight RGB hex (`0xrrggbb`). */
  hemiSky: number;
  /** Hemisphere concrete ground-bounce RGB hex (`0xrrggbb`). */
  hemiGround: number;
  /** Hemisphere ambient fill intensity. */
  hemiIntensity: number;
  /** Scene background RGB hex (`0xrrggbb`), harmonized with the site palette. */
  bgColor: number;
  /** Distance fog RGB hex (`0xrrggbb`), harmonized with the site palette. */
  fogColor: number;
  /** Floor directional shadow opacity (`0..1`). */
  shadowOpacity: number;
  /** Smooth 0..~0.72 twilight ramp controlling headlights, amber beacons, and charger glows. */
  nightFactor: number;
  /** PMREM environment reflection intensity. */
  envIntensity: number;
}

interface LightingKeyframe {
  t: number;
  sunDir: [number, number, number];
  sunColor: number;
  sunIntensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  /** Shift atmospheric tint blended softly into site `vis.bg`. */
  bgTint: number;
  /** Blend weight (0..1) of `bgTint` into site `vis.bg`. */
  bgTintAmount: number;
  /** Luminance multiplier on `bgColor` (always >= 0.78 for readability). */
  bgLift: number;
  shadowOpacity: number;
  nightFactor: number;
  envIntensity: number;
}

interface SiteLightProfile {
  /** Subtle sun color temperature tint (`0xrrggbb`) and mix weight. */
  sunTint: number;
  sunTintMix: number;
  /** Subtle hemisphere sky tint (`0xrrggbb`) and mix weight. */
  skyTint: number;
  skyTintMix: number;
  /** Subtle hemisphere ground bounce tint (`0xrrggbb`) and mix weight. */
  groundTint: number;
  groundTintMix: number;
  /** Subtle PMREM reflection multiplier (e.g. PHX cleanroom glossy epoxy). */
  envMul: number;
  /** Extra warmth emphasis during golden shift change (`0..1`). */
  goldenWarmth: number;
}

/**
 * Periodic keyframes over `[0, 480]` with `t = 0` identical to `t = 480` so continuous
 * 24/7 shift rollovers wrap seamlessly with zero visual pop.
 *
 * Phases:
 * - Morning (0–120): crisp cool daylight, sun slightly lower east-north-west.
 * - Midday (120–300): bright neutral architectural daylight (matches classic iso/cab sun).
 * - Golden shift change (300–400): subtle warm amber key tint, slightly longer soft shadows.
 * - Late/twilight shift (400–480): cool slate-blue skylight ambience (>= 75% readability!),
 *   `nightFactor` rises smoothly up to 0.72 to bring up headlights, beacons, and chargers.
 */
const DAWN_HANDOVER: Omit<LightingKeyframe, 't'> = {
  sunDir: [0.16, 0.80, -0.58],
  sunColor: 0xddeafe,
  sunIntensity: 0.96,
  hemiSky: 0xd4e5fa,
  hemiGround: 0x8698b0,
  hemiIntensity: 1.56,
  bgTint: 0xb6cae2,
  bgTintAmount: 0.24,
  bgLift: 0.91,
  shadowOpacity: 0.23,
  nightFactor: 0.24,
  envIntensity: 0.48,
};

const KEYFRAMES: readonly LightingKeyframe[] = [
  { t: 0, ...DAWN_HANDOVER },
  {
    // Morning: crisp cool daylight, sun slightly lower east-north
    t: 60,
    sunDir: [0.34, 0.76, -0.55],
    sunColor: 0xf0f7ff,
    sunIntensity: 1.04,
    hemiSky: 0xebf4ff,
    hemiGround: 0x90a0b5,
    hemiIntensity: 1.62,
    bgTint: 0xdce8f8,
    bgTintAmount: 0.14,
    bgLift: 0.99,
    shadowOpacity: 0.26,
    nightFactor: 0.0,
    envIntensity: 0.50,
  },
  {
    // Late morning -> midday transition
    t: 130,
    sunDir: [-0.36, 0.84, -0.40],
    sunColor: 0xfbfdff,
    sunIntensity: 1.06,
    hemiSky: 0xf5f9ff,
    hemiGround: 0x94a3b8,
    hemiIntensity: 1.65,
    bgTint: 0xffffff,
    bgTintAmount: 0.02,
    bgLift: 1.0,
    shadowOpacity: 0.27,
    nightFactor: 0.0,
    envIntensity: 0.52,
  },
  {
    // Peak midday: neutral architectural daylight matching cabRenderer SUN_DIR (-0.6, 1, -0.35)
    t: MIDDAY_REFERENCE_MIN,
    sunDir: [-0.6, 1.0, -0.35],
    sunColor: 0xfffdf8,
    sunIntensity: 1.08,
    hemiSky: 0xf8fbff,
    hemiGround: 0x96a4b8,
    hemiIntensity: 1.66,
    bgTint: 0xffffff,
    bgTintAmount: 0.0,
    bgLift: 1.0,
    shadowOpacity: 0.28,
    nightFactor: 0.0,
    envIntensity: 0.52,
  },
  {
    // End of midday
    t: 295,
    sunDir: [-0.60, 0.86, -0.26],
    sunColor: 0xfff6e8,
    sunIntensity: 1.10,
    hemiSky: 0xf1f6fd,
    hemiGround: 0x999ea8,
    hemiIntensity: 1.62,
    bgTint: 0xf3e8d8,
    bgTintAmount: 0.08,
    bgLift: 0.99,
    shadowOpacity: 0.29,
    nightFactor: 0.02,
    envIntensity: 0.51,
  },
  {
    // Golden shift change: subtle warm amber key tint, slightly longer soft shadows
    t: 355,
    sunDir: [-0.72, 0.66, -0.26],
    sunColor: 0xffd9a0,
    sunIntensity: 1.12,
    hemiSky: 0xdbe6f6,
    hemiGround: 0x9d9083,
    hemiIntensity: 1.56,
    bgTint: 0xe6cfb6,
    bgTintAmount: 0.24,
    bgLift: 0.95,
    shadowOpacity: 0.30,
    nightFactor: 0.18,
    envIntensity: 0.48,
  },
  {
    // Early twilight onset
    t: 405,
    sunDir: [-0.52, 0.78, -0.35],
    sunColor: 0xd6e1f6,
    sunIntensity: 0.94,
    hemiSky: 0xc5d8f0,
    hemiGround: 0x8294ac,
    hemiIntensity: 1.52,
    bgTint: 0xa7bed8,
    bgTintAmount: 0.34,
    bgLift: 0.87,
    shadowOpacity: 0.24,
    nightFactor: 0.48,
    envIntensity: 0.46,
  },
  {
    // Peak late/twilight shift: cool slate-blue skylight ambience (>= 75% readability!)
    t: 445,
    sunDir: [-0.22, 0.86, -0.46],
    sunColor: 0xc2d8f8,
    sunIntensity: 0.86,
    hemiSky: 0xb9d2f2,
    hemiGround: 0x7c90aa,
    hemiIntensity: 1.50,
    bgTint: 0x94aecb,
    bgTintAmount: 0.42,
    bgLift: 0.84,
    shadowOpacity: 0.21,
    nightFactor: 0.72,
    envIntensity: 0.45,
  },
  { t: SHIFT_DURATION_MIN, ...DAWN_HANDOVER },
];

const SITE_LIGHT_PROFILES: Record<BaseSiteId, SiteLightProfile> = {
  'den-1': {
    sunTint: 0xf8fbff,
    sunTintMix: 0.05,
    skyTint: 0xeaf2fc,
    skyTintMix: 0.08,
    groundTint: 0x94a3b8,
    groundTintMix: 0.10,
    envMul: 1.0,
    goldenWarmth: 0.0,
  },
  'slc-2': {
    sunTint: 0xf4fff8,
    sunTintMix: 0.08,
    skyTint: 0xdcf4e6,
    skyTintMix: 0.16,
    groundTint: 0x7fa38c,
    groundTintMix: 0.18,
    envMul: 1.02,
    goldenWarmth: 0.0,
  },
  'phx-3': {
    sunTint: 0xeef7ff,
    sunTintMix: 0.10,
    skyTint: 0xd4ecff,
    skyTintMix: 0.18,
    groundTint: 0x7f9bb8,
    groundTintMix: 0.18,
    envMul: 1.12,
    goldenWarmth: -0.1,
  },
  'abq-4': {
    sunTint: 0xfff0dc,
    sunTintMix: 0.12,
    skyTint: 0xf4e8dc,
    skyTintMix: 0.14,
    groundTint: 0xb1957d,
    groundTintMix: 0.22,
    envMul: 0.96,
    goldenWarmth: 0.25,
  },
};

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep01(u: number): number {
  const x = clamp01(u);
  return x * x * (3 - 2 * x);
}

function lerp(a: number, b: number, u: number): number {
  return a + (b - a) * u;
}

function parseHex24(hex: string): number {
  const s = hex.trim();
  if (!s.startsWith('#')) return 0xcbd5e1;
  let body = s.slice(1);
  if (body.length === 3) body = body[0]! + body[0]! + body[1]! + body[1]! + body[2]! + body[2]!;
  const n = parseInt(body.slice(0, 6), 16);
  return Number.isFinite(n) ? n & 0xffffff : 0xcbd5e1;
}

function mixRgbHex(a: number, b: number, u: number): number {
  const k = clamp01(u);
  const ar = (a >> 16) & 255;
  const ag = (a >> 8) & 255;
  const ab = a & 255;
  const br = (b >> 16) & 255;
  const bg = (b >> 8) & 255;
  const bb = b & 255;
  const r = Math.round(ar + (br - ar) * k);
  const g = Math.round(ag + (bg - ag) * k);
  const bl = Math.round(ab + (bb - ab) * k);
  return ((r & 255) << 16) | ((g & 255) << 8) | (bl & 255);
}

function scaleRgbHex(c: number, mul: number): number {
  const r = Math.max(0, Math.min(255, Math.round(((c >> 16) & 255) * mul)));
  const g = Math.max(0, Math.min(255, Math.round(((c >> 8) & 255) * mul)));
  const b = Math.max(0, Math.min(255, Math.round((c & 255) * mul)));
  return (r << 16) | (g << 8) | b;
}

function normalizeVec3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/**
 * Pure Node-testable lighting evaluator driven read-only by `world.shiftTime` (`[0, 480)`).
 * Zero Three.js or DOM dependencies inside this function.
 */
export function computeShiftLighting(
  shiftTimeMin: number,
  siteId = 'den-1',
  enabled = true,
): ShiftLightingState {
  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId).id);
  const vis = getSiteVisuals(baseSite);
  const profile = SITE_LIGHT_PROFILES[baseSite];
  const siteBgHex = parseHex24(vis.bg);

  const wrappedMin = enabled
    ? Number.isFinite(shiftTimeMin)
      ? ((shiftTimeMin % SHIFT_DURATION_MIN) + SHIFT_DURATION_MIN) % SHIFT_DURATION_MIN
      : MIDDAY_REFERENCE_MIN
    : MIDDAY_REFERENCE_MIN;

  // Locate surrounding keyframes in [0, 480].
  let lo = KEYFRAMES[0]!;
  let hi = KEYFRAMES[KEYFRAMES.length - 1]!;
  for (let i = 0; i < KEYFRAMES.length - 1; i++) {
    const a = KEYFRAMES[i]!;
    const b = KEYFRAMES[i + 1]!;
    if (wrappedMin >= a.t && wrappedMin <= b.t) {
      lo = a;
      hi = b;
      break;
    }
  }
  const span = Math.max(1e-6, hi.t - lo.t);
  const u = smoothstep01((wrappedMin - lo.t) / span);

  const sunDir = normalizeVec3(
    lerp(lo.sunDir[0], hi.sunDir[0], u),
    lerp(lo.sunDir[1], hi.sunDir[1], u),
    lerp(lo.sunDir[2], hi.sunDir[2], u),
  );

  let sunColor = mixRgbHex(lo.sunColor, hi.sunColor, u);
  const sunIntensity = lerp(lo.sunIntensity, hi.sunIntensity, u);
  let hemiSky = mixRgbHex(lo.hemiSky, hi.hemiSky, u);
  let hemiGround = mixRgbHex(lo.hemiGround, hi.hemiGround, u);
  const hemiIntensity = lerp(lo.hemiIntensity, hi.hemiIntensity, u);
  const shadowOpacity = lerp(lo.shadowOpacity, hi.shadowOpacity, u);
  const nightFactor = enabled ? lerp(lo.nightFactor, hi.nightFactor, u) : 0;
  const envIntensity = lerp(lo.envIntensity, hi.envIntensity, u) * profile.envMul;

  // Subtle regional color temperature harmonization.
  sunColor = mixRgbHex(sunColor, profile.sunTint, profile.sunTintMix);
  hemiSky = mixRgbHex(hemiSky, profile.skyTint, profile.skyTintMix);
  hemiGround = mixRgbHex(hemiGround, profile.groundTint, profile.groundTintMix);

  // Subtle regional golden-hour modulation (e.g. warmer ABQ sandstone glow at 300–400).
  if (enabled && profile.goldenWarmth !== 0) {
    const goldenBell = Math.max(0, 1 - Math.abs(wrappedMin - 355) / 55);
    if (goldenBell > 0) {
      const amt = Math.abs(profile.goldenWarmth) * goldenBell * 0.35;
      sunColor = mixRgbHex(sunColor, profile.goldenWarmth > 0 ? 0xffc882 : 0xdbeeff, amt);
    }
  }

  const bgTint = mixRgbHex(lo.bgTint, hi.bgTint, u);
  const bgTintAmount = lerp(lo.bgTintAmount, hi.bgTintAmount, u);
  const bgLift = lerp(lo.bgLift, hi.bgLift, u);

  // Keep midday/disabled background faithful to `vis.bg`; gently shift at morning/golden/twilight.
  const tintedBg = mixRgbHex(siteBgHex, bgTint, bgTintAmount);
  const bgColor = enabled ? scaleRgbHex(tintedBg, bgLift) : siteBgHex;
  const fogColor = mixRgbHex(bgColor, hemiSky, enabled ? 0.16 : 0.08);

  return {
    sunDir,
    sunColor,
    sunIntensity,
    hemiSky,
    hemiGround,
    hemiIntensity,
    bgColor,
    fogColor,
    shadowOpacity,
    nightFactor,
    envIntensity,
  };
}

/**
 * Generates a lightweight studio/warehouse `PMREMGenerator` environment map once from a
 * procedural 256×128 offscreen equirectangular canvas (overhead high-bay skylight strips +
 * architectural clerestory horizon + soft concrete floor bounce).
 *
 * Disposes intermediate canvas texture and `PMREMGenerator` immediately; calling `.dispose()`
 * on the returned texture also disposes its backing `WebGLRenderTarget`.
 */
export function createWarehouseEnvMap(gl: THREE.WebGLRenderer): THREE.Texture {
  const W = 256;
  const H = 128;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (g) {
    // Vertical architectural warehouse environment gradient (ceiling -> clerestory -> concrete bounce).
    const grad = g.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0.0, '#d8e3f0');
    grad.addColorStop(0.32, '#e4ecf5');
    grad.addColorStop(0.47, '#eef3f9');
    grad.addColorStop(0.51, '#c8d3e0');
    grad.addColorStop(0.62, '#a7b4c4');
    grad.addColorStop(1.0, '#808e9f');
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);

    // Subtle clerestory horizon band (soft indirect skylight around upper perimeter).
    const clere = g.createLinearGradient(0, H * 0.36, 0, H * 0.50);
    clere.addColorStop(0.0, 'rgba(255,255,255,0)');
    clere.addColorStop(0.5, 'rgba(248,252,255,0.55)');
    clere.addColorStop(1.0, 'rgba(255,255,255,0)');
    g.fillStyle = clere;
    g.fillRect(0, H * 0.36, W, H * 0.14);

    // Overhead high-bay LED / skylight strip highlights for metallic masts, forks, and glossy floors.
    g.save();
    g.shadowColor = 'rgba(255, 255, 255, 0.9)';
    g.shadowBlur = 10;
    g.fillStyle = '#ffffff';
    const strips = 5;
    for (let i = 0; i < strips; i++) {
      const x = ((i + 0.5) / strips) * W - 18;
      g.fillRect(x, 12, 36, 10);
      g.fillRect(x + 6, 30, 24, 6);
    }
    // Primary soft directional key skylight lobe in north-west quadrant.
    const key = g.createRadialGradient(W * 0.34, H * 0.24, 2, W * 0.34, H * 0.24, 34);
    key.addColorStop(0.0, 'rgba(255, 253, 246, 0.95)');
    key.addColorStop(0.45, 'rgba(248, 251, 255, 0.45)');
    key.addColorStop(1.0, 'rgba(248, 251, 255, 0.0)');
    g.fillStyle = key;
    g.fillRect(0, 0, W, H * 0.55);
    g.restore();
  }

  const srcTex = new THREE.CanvasTexture(cv);
  srcTex.mapping = THREE.EquirectangularReflectionMapping;
  srcTex.colorSpace = THREE.SRGBColorSpace;
  srcTex.needsUpdate = true;

  const pmrem = new THREE.PMREMGenerator(gl);
  pmrem.compileEquirectangularShader();
  const rt = pmrem.fromEquirectangular(srcTex);

  srcTex.dispose();
  pmrem.dispose();

  const envTex = rt.texture;
  const origDispose = envTex.dispose.bind(envTex);
  let disposed = false;
  envTex.dispose = () => {
    if (disposed) return;
    disposed = true;
    envTex.dispose = origDispose;
    rt.dispose();
  };
  return envTex;
}

const SKY_DOME_VERTEX = /* glsl */ `
varying vec3 vLocalDir;
void main() {
  vLocalDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const SKY_DOME_FRAGMENT = /* glsl */ `
uniform vec3 uTopColor;
uniform vec3 uHorizonColor;
uniform vec3 uGroundColor;
varying vec3 vLocalDir;
void main() {
  float h = clamp(vLocalDir.y, -1.0, 1.0);
  vec3 col = h >= 0.0
    ? mix(uHorizonColor, uTopColor, smoothstep(0.0, 0.62, h))
    : mix(uHorizonColor, uGroundColor, smoothstep(0.0, 0.35, -h));
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export type CabBackdropMapLike = Pick<WorldMap, 'w' | 'h'> &
  Partial<Pick<WorldMap, 'bays' | 'westDocks'>>;

export interface BaySignageSpec {
  id: string;
  subtitle: string;
  kind: 'east' | 'west' | 'returns' | 'transfer';
  /** World-space plaque center `(x, y, z)` in metres. */
  x: number;
  y: number;
  z: number;
  /** Y-axis rotation (rad) facing inward toward the warehouse floor. */
  rotY: number;
}

const SIGN_PLAQUE_Y_M = 4.45;
const SIGN_PLAQUE_W_M = 2.15;
const SIGN_PLAQUE_H_M = 0.92;
const MAX_TRUSS_INSTANCES = 512;
const MAX_LUMINAIRE_INSTANCES = 192;

/**
 * Pure helper computing overhead bay signage plaque placements (`E1..E8`, `W1..W4`, `RET`)
 * from `map.bays` and `map.westDocks` (with sensible defaults when only `{ w, h }` is given).
 */
export function buildBaySignageSpecs(map: CabBackdropMapLike): BaySignageSpec[] {
  const specs: BaySignageSpec[] = [];
  const wM = map.w * TILE_M;
  const hM = map.h * TILE_M;
  const eastX = Math.max(TILE_M * 2, wM - 1.12 * TILE_M);
  const westX = 1.12 * TILE_M;

  if (map.bays && map.bays.length > 0) {
    for (const bay of map.bays) {
      const isRet = bay.id === 'RET';
      const isTransfer = Boolean(bay.isTransferBay);
      const centerTileY =
        bay.tiles.length > 0
          ? bay.tiles.reduce((acc, t) => acc + t.y + 0.5, 0) / bay.tiles.length
          : bay.y + 0.5;
      specs.push({
        id: bay.id,
        subtitle: isRet ? 'RETURNS' : isTransfer ? 'NET TRANSFER' : 'SHIPPING BAY',
        kind: isRet ? 'returns' : isTransfer ? 'transfer' : 'east',
        x: eastX,
        y: SIGN_PLAQUE_Y_M,
        z: centerTileY * TILE_M,
        rotY: -Math.PI / 2,
      });
    }
  } else {
    const eastIds = ['E1', 'E2', 'E3', 'E4', 'RET'] as const;
    for (let i = 0; i < eastIds.length; i++) {
      const id = eastIds[i]!;
      const frac = (i + 0.5) / eastIds.length;
      const isRet = id === 'RET';
      specs.push({
        id,
        subtitle: isRet ? 'RETURNS' : 'SHIPPING BAY',
        kind: isRet ? 'returns' : 'east',
        x: eastX,
        y: SIGN_PLAQUE_Y_M,
        z: hM * (0.12 + frac * 0.76),
        rotY: -Math.PI / 2,
      });
    }
  }

  if (map.westDocks && map.westDocks.length > 0) {
    for (const dk of map.westDocks) {
      specs.push({
        id: dk.id,
        subtitle: 'INBOUND DOCK',
        kind: 'west',
        x: westX,
        y: SIGN_PLAQUE_Y_M,
        z: (dk.y + 0.5) * TILE_M,
        rotY: Math.PI / 2,
      });
    }
  } else {
    const westIds = ['W1', 'W2', 'W3', 'W4'] as const;
    for (let i = 0; i < westIds.length; i++) {
      const id = westIds[i]!;
      const frac = (i + 0.5) / westIds.length;
      specs.push({
        id,
        subtitle: 'INBOUND DOCK',
        kind: 'west',
        x: westX,
        y: SIGN_PLAQUE_Y_M,
        z: hM * (0.14 + frac * 0.72),
        rotY: Math.PI / 2,
      });
    }
  }

  return specs;
}

/** Paint a crisp industrial overhead bay sign texture (`E1..E8`, `W1..W4`, `RET`) on an offscreen canvas. */
function createBaySignTexture(spec: BaySignageSpec): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const W = 256;
  const H = 112;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (g) {
    const accent =
      spec.kind === 'returns'
        ? '#F59E0B'
        : spec.kind === 'transfer'
          ? '#6366F1'
          : spec.kind === 'west'
            ? '#14B8A6'
            : '#3B82F6';

    // Industrial dark-slate plate with crisp metallic bevel border
    g.fillStyle = '#0F172A';
    g.fillRect(0, 0, W, H);
    g.fillStyle = accent;
    g.fillRect(0, 0, W, 16);
    g.fillRect(0, H - 6, W, 6);

    g.strokeStyle = '#94A3B8';
    g.lineWidth = 4;
    g.strokeRect(4, 4, W - 8, H - 8);

    // Subtle mounting rivet dots in the 4 corners
    g.fillStyle = '#64748B';
    for (const [rx, ry] of [
      [16, 26],
      [W - 16, 26],
      [16, H - 16],
      [W - 16, H - 16],
    ]) {
      g.beginPath();
      g.arc(rx, ry, 3.2, 0, Math.PI * 2);
      g.fill();
    }

    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = '#F8FAFC';
    g.font = '900 54px "JetBrains Mono", Inter, system-ui, sans-serif';
    g.fillText(spec.id, W * 0.5, 56);

    g.fillStyle = accent;
    g.font = '800 14px Inter, system-ui, sans-serif';
    g.fillText(spec.subtitle, W * 0.5, 92);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

interface BaySignEntry {
  spec: BaySignageSpec;
  mesh: THREE.Mesh;
  frame: THREE.Mesh;
  mat: THREE.MeshStandardMaterial;
  tex: THREE.CanvasTexture | null;
}

/**
 * Subtle architectural Cab View enclosure:
 * - Industrial perimeter walls positioned well outside dock-rig clearances (`padX = 16 m`, `padZ = 5.5 m`)
 * - Instanced industrial steel roof trusses + purlins spanning overhead (`y = 7.5..9.1 m`)
 * - Instanced hanging high-bay luminaire housings + self-lit LED diffuser bars (`y = 7.0 m`)
 * - Canvas-textured overhead bay signage plaques above east/west docks (`E1..E8`, `W1..W4`, `RET`)
 * - Translucent high-bay clerestory skylight band + overhead skylight strips
 * - Soft vertical-gradient sky dome
 *
 * Hidden by default (`setVisible(false)`) so Iso View stays 100% unobstructed.
 */
export class CabBackdrop {
  readonly group = new THREE.Group();
  readonly trussMesh: THREE.InstancedMesh;
  readonly luminaireHousingMesh: THREE.InstancedMesh;
  readonly luminaireLampMesh: THREE.InstancedMesh;
  readonly signGroup = new THREE.Group();

  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly unitPlane = new THREE.PlaneGeometry(1, 1);
  private readonly skyGeo = new THREE.SphereGeometry(1, 24, 16);

  private readonly wallMat: THREE.MeshStandardMaterial;
  private readonly dadoMat: THREE.MeshStandardMaterial;
  private readonly trussMat: THREE.MeshStandardMaterial;
  private readonly luminaireMat: THREE.MeshStandardMaterial;
  private readonly signFrameMat: THREE.MeshStandardMaterial;
  private readonly skylightMat: THREE.MeshBasicMaterial;
  private readonly skyMat: THREE.ShaderMaterial;

  private readonly walls: [THREE.Mesh, THREE.Mesh, THREE.Mesh, THREE.Mesh];
  private readonly dados: [THREE.Mesh, THREE.Mesh, THREE.Mesh, THREE.Mesh];
  private readonly clerestories: [THREE.Mesh, THREE.Mesh, THREE.Mesh, THREE.Mesh];
  private readonly roofStrips: THREE.Mesh[] = [];
  private readonly skyDome: THREE.Mesh;
  private signEntries: BaySignEntry[] = [];

  private readonly cScratchA = new THREE.Color();
  private readonly cScratchB = new THREE.Color();
  private readonly cScratchC = new THREE.Color();
  private readonly mScratch = new THREE.Matrix4();
  private readonly qScratch = new THREE.Quaternion();
  private readonly eScratch = new THREE.Euler();
  private readonly pScratch = new THREE.Vector3();
  private readonly sScratch = new THREE.Vector3();

  private lastMapW = -1;
  private lastMapH = -1;
  private lastSignKey = '';
  private visible = false;

  constructor(scene?: THREE.Scene) {
    this.group.name = 'cab-backdrop';
    this.group.visible = false;

    this.wallMat = new THREE.MeshStandardMaterial({
      color: 0xdbe4ee,
      roughness: 0.92,
      metalness: 0.04,
      envMapIntensity: 0.35,
    });
    this.dadoMat = new THREE.MeshStandardMaterial({
      color: 0x94a3b8,
      roughness: 0.88,
      metalness: 0.08,
      envMapIntensity: 0.3,
    });
    this.trussMat = new THREE.MeshStandardMaterial({
      color: 0x475569,
      roughness: 0.56,
      metalness: 0.52,
      envMapIntensity: 0.65,
    });
    this.luminaireMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      emissive: new THREE.Color(0xfffdf5),
      emissiveIntensity: 1.12,
      roughness: 0.28,
      metalness: 0.06,
      envMapIntensity: 0.25,
    });
    this.signFrameMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.58,
      metalness: 0.45,
      envMapIntensity: 0.45,
    });
    this.skylightMat = new THREE.MeshBasicMaterial({
      color: 0xf8fbff,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.skyMat = new THREE.ShaderMaterial({
      vertexShader: SKY_DOME_VERTEX,
      fragmentShader: SKY_DOME_FRAGMENT,
      uniforms: {
        uTopColor: { value: new THREE.Color(0xc8dbf2) },
        uHorizonColor: { value: new THREE.Color(0xe6edf5) },
        uGroundColor: { value: new THREE.Color(0xbcc7d4) },
      },
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });

    const makeWall = () => {
      const m = new THREE.Mesh(this.unitBox, this.wallMat);
      m.receiveShadow = false;
      m.castShadow = false;
      this.group.add(m);
      return m;
    };
    const makeDado = () => {
      const m = new THREE.Mesh(this.unitBox, this.dadoMat);
      m.receiveShadow = false;
      m.castShadow = false;
      this.group.add(m);
      return m;
    };
    const makeClerestory = () => {
      const m = new THREE.Mesh(this.unitPlane, this.skylightMat);
      m.renderOrder = 1;
      this.group.add(m);
      return m;
    };

    this.walls = [makeWall(), makeWall(), makeWall(), makeWall()];
    this.dados = [makeDado(), makeDado(), makeDado(), makeDado()];
    this.clerestories = [makeClerestory(), makeClerestory(), makeClerestory(), makeClerestory()];

    // Four translucent high-bay skylight strips floating cleanly above rack height.
    for (let i = 0; i < 4; i++) {
      const strip = new THREE.Mesh(this.unitPlane, this.skylightMat);
      strip.rotation.x = Math.PI / 2;
      strip.renderOrder = 1;
      this.group.add(strip);
      this.roofStrips.push(strip);
    }

    // Instanced structural steel roof trusses + purlins (1 draw call).
    this.trussMesh = new THREE.InstancedMesh(this.unitBox, this.trussMat, MAX_TRUSS_INSTANCES);
    this.trussMesh.name = 'cab-roof-trusses';
    this.trussMesh.frustumCulled = false;
    this.trussMesh.count = 0;
    this.group.add(this.trussMesh);

    // Instanced hanging high-bay luminaire housings + suspension rods (1 draw call).
    this.luminaireHousingMesh = new THREE.InstancedMesh(
      this.unitBox,
      this.trussMat,
      MAX_LUMINAIRE_INSTANCES * 3,
    );
    this.luminaireHousingMesh.name = 'cab-luminaire-housings';
    this.luminaireHousingMesh.frustumCulled = false;
    this.luminaireHousingMesh.count = 0;
    this.group.add(this.luminaireHousingMesh);

    // Instanced self-lit LED luminaire diffuser bars (1 draw call, catches selective bloom).
    this.luminaireLampMesh = new THREE.InstancedMesh(
      this.unitBox,
      this.luminaireMat,
      MAX_LUMINAIRE_INSTANCES,
    );
    this.luminaireLampMesh.name = 'cab-luminaire-lamps';
    this.luminaireLampMesh.frustumCulled = false;
    this.luminaireLampMesh.count = 0;
    this.group.add(this.luminaireLampMesh);

    // Overhead bay signage plaque group (`E1..E8`, `W1..W4`, `RET`).
    this.signGroup.name = 'cab-bay-signage';
    this.group.add(this.signGroup);

    this.skyDome = new THREE.Mesh(this.skyGeo, this.skyMat);
    this.skyDome.frustumCulled = false;
    this.skyDome.renderOrder = -10;
    this.group.add(this.skyDome);

    scene?.add(this.group);
  }

  setVisible(on: boolean): void {
    this.visible = on;
    this.group.visible = on;
  }

  isVisible(): boolean {
    return this.visible;
  }

  /** Readonly list of active bay signage plaque ids (e.g. `['E1', ..., 'RET', 'W1', ...]`). */
  getSignIds(): string[] {
    return this.signEntries.map((e) => e.spec.id);
  }

  /**
   * Synchronize enclosure geometry bounds, roof trusses, high-bay luminaires, overhead bay signage,
   * and architectural lookdev colors with the active map, regional site palette, and `ShiftLightingState`.
   */
  update(map: CabBackdropMapLike, siteId: string | undefined, lighting: ShiftLightingState): void {
    const wM = map.w * TILE_M;
    const hM = map.h * TILE_M;
    if (map.w !== this.lastMapW || map.h !== this.lastMapH) {
      this.lastMapW = map.w;
      this.lastMapH = map.h;
      this.layoutGeometry(wM, hM);
      this.layoutTrussesAndLuminaires(wM, hM);
    }

    const signKey = this.computeSignKey(map);
    if (signKey !== this.lastSignKey) {
      this.lastSignKey = signKey;
      this.rebuildBaySignage(map);
    }

    const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId ?? 'den-1').id);
    const vis = getSiteVisuals(siteId ?? 'den-1');
    const nf = clamp01(lighting.nightFactor);

    // Subtle site-harmonized industrial concrete walls (brighter than floorBorder, calmer than floor).
    this.cScratchA.set(vis.bg);
    this.cScratchB.set(vis.floorBorder);
    this.cScratchC.setHex(lighting.bgColor);
    this.wallMat.color.copy(this.cScratchA).lerp(this.cScratchC, 0.55).lerp(this.cScratchB, 0.14);
    this.dadoMat.color.copy(this.cScratchB).lerp(this.cScratchC, 0.42);
    this.trussMat.color.copy(this.cScratchB).lerp(this.cScratchC.setHex(0x334155), 0.58);

    // High-bay LED luminaire bars shift subtly by site & ramp above selective bloom threshold at twilight.
    const lampHex =
      baseSite === 'phx-3'
        ? 0xdff6ff
        : baseSite === 'abq-4'
          ? 0xfff1d6
          : baseSite === 'slc-2'
            ? 0xecfdf5
            : 0xf8fbff;
    this.luminaireMat.emissive.setHex(lampHex);
    this.luminaireMat.emissiveIntensity = 1.08 + nf * 0.82;

    // Keep overhead bay plaques crisply legible in twilight without blowing out.
    const signEmissive = 0.22 + nf * 0.42;
    for (let i = 0; i < this.signEntries.length; i++) {
      this.signEntries[i]!.mat.emissiveIntensity = signEmissive;
    }

    // Clerestory & high-bay skylight strips shift smoothly from crisp daylight -> amber -> luminous LED blue-white.
    this.cScratchA.setHex(lighting.hemiSky);
    this.cScratchB.setHex(lighting.sunColor);
    this.skylightMat.color.copy(this.cScratchA).lerp(this.cScratchB, 0.32 + (1 - nf) * 0.18);
    this.skylightMat.opacity = 0.34 + nf * 0.18;

    // Sky dome vertical gradient: zenith -> misty horizon -> grounded concrete haze.
    const uniforms = this.skyMat.uniforms as {
      uTopColor: { value: THREE.Color };
      uHorizonColor: { value: THREE.Color };
      uGroundColor: { value: THREE.Color };
    };
    uniforms.uHorizonColor.value.setHex(lighting.fogColor);
    uniforms.uTopColor.value
      .setHex(lighting.hemiSky)
      .lerp(this.cScratchC.setHex(nf > 0.35 ? 0x6f8eb6 : 0xa9c8eb), 0.22 + nf * 0.24);
    uniforms.uGroundColor.value.setHex(lighting.bgColor).lerp(this.cScratchB.setHex(lighting.hemiGround), 0.35);
  }

  private computeSignKey(map: CabBackdropMapLike): string {
    const bays = map.bays ? map.bays.map((b) => `${b.id}@${b.y}:${b.isTransferBay ? 1 : 0}`).join(',') : 'def';
    const west = map.westDocks ? map.westDocks.map((d) => `${d.id}@${d.y}`).join(',') : 'def';
    return `${map.w}x${map.h}|${bays}|${west}`;
  }

  private disposeBaySignage(): void {
    for (const entry of this.signEntries) {
      this.signGroup.remove(entry.mesh);
      this.signGroup.remove(entry.frame);
      entry.tex?.dispose();
      entry.mat.dispose();
    }
    this.signEntries = [];
  }

  private rebuildBaySignage(map: CabBackdropMapLike): void {
    this.disposeBaySignage();
    const specs = buildBaySignageSpecs(map);

    for (const spec of specs) {
      const tex = createBaySignTexture(spec);
      const fallbackHex =
        spec.kind === 'returns'
          ? 0xd97706
          : spec.kind === 'transfer'
            ? 0x4f46e5
            : spec.kind === 'west'
              ? 0x0d9488
              : 0x2563eb;

      const mat = new THREE.MeshStandardMaterial({
        color: tex ? 0xffffff : fallbackHex,
        map: tex,
        emissive: new THREE.Color(tex ? 0xffffff : fallbackHex),
        emissiveMap: tex,
        emissiveIntensity: 0.25,
        roughness: 0.42,
        metalness: 0.12,
        envMapIntensity: 0.35,
      });

      const plaque = new THREE.Mesh(this.unitPlane, mat);
      plaque.name = `bay-sign-${spec.id}`;
      plaque.position.set(spec.x, spec.y, spec.z);
      plaque.rotation.set(0, spec.rotY, 0);
      plaque.scale.set(SIGN_PLAQUE_W_M, SIGN_PLAQUE_H_M, 1);
      this.signGroup.add(plaque);

      // Thin architectural backing frame behind the face so plaques have 3D depth from oblique angles.
      const backDir = spec.rotY > 0 ? -1 : 1;
      const frame = new THREE.Mesh(this.unitBox, this.signFrameMat);
      frame.position.set(spec.x + backDir * 0.045, spec.y, spec.z);
      frame.rotation.set(0, spec.rotY, 0);
      frame.scale.set(SIGN_PLAQUE_W_M + 0.1, SIGN_PLAQUE_H_M + 0.1, 0.08);
      this.signGroup.add(frame);

      this.signEntries.push({ spec, mesh: plaque, frame, mat, tex });
    }
  }

  private layoutTrussesAndLuminaires(wM: number, hM: number): void {
    const padX = 16;
    const padZ = 5.5;
    const minX = -padX;
    const maxX = wM + padX;
    const spanX = maxX - minX;
    const spanZ = hM + padZ * 2;
    const cx = wM * 0.5;
    const cz = hM * 0.5;

    const bottomY = 7.65;
    const topY = 9.05;
    const midY = (bottomY + topY) * 0.5;
    const trussDepth = topY - bottomY;

    let trussN = 0;
    const pushTruss = (
      x: number,
      y: number,
      z: number,
      sx: number,
      sy: number,
      sz: number,
      rz = 0,
    ) => {
      if (trussN >= MAX_TRUSS_INSTANCES) return;
      this.pScratch.set(x, y, z);
      if (rz !== 0) {
        this.eScratch.set(0, 0, rz);
        this.qScratch.setFromEuler(this.eScratch);
      } else {
        this.qScratch.identity();
      }
      this.sScratch.set(sx, sy, sz);
      this.mScratch.compose(this.pScratch, this.qScratch, this.sScratch);
      this.trussMesh.setMatrixAt(trussN++, this.mScratch);
    };

    // Place 5–8 industrial Warren steel roof trusses spanning East-West along X.
    const trussCount = Math.max(4, Math.min(8, Math.round(hM / 7.5)));
    const panelStepM = Math.max(4.5, spanX / 12);
    const panelCount = Math.max(4, Math.min(12, Math.floor(spanX / panelStepM)));
    const actualPanelW = spanX / panelCount;
    const diagLen = Math.hypot(actualPanelW, trussDepth);
    const diagAng = Math.atan2(trussDepth, actualPanelW);

    const trussZs: number[] = [];
    for (let i = 0; i < trussCount; i++) {
      const frac = (i + 0.5) / trussCount;
      const tz = hM * frac;
      trussZs.push(tz);

      // Bottom and top main I-beam chords spanning the full enclosure width.
      pushTruss(cx, bottomY, tz, spanX, 0.16, 0.18, 0);
      pushTruss(cx, topY, tz, spanX, 0.18, 0.20, 0);

      // Alternating Warren diagonal web struts + vertical posts along the truss.
      for (let p = 0; p < panelCount; p++) {
        const x0 = minX + p * actualPanelW;
        const xMid = x0 + actualPanelW * 0.5;
        const slopeSign = p % 2 === 0 ? 1 : -1;
        pushTruss(xMid, midY, tz, diagLen, 0.085, 0.085, slopeSign * diagAng);
        if (p > 0) {
          pushTruss(x0, midY, tz, 0.09, trussDepth, 0.09, 0);
        }
      }
    }

    // Longitudinal roof purlins connecting trusses North-South along Z.
    const purlinCount = 5;
    for (let p = 0; p < purlinCount; p++) {
      const px = wM * ((p + 0.5) / purlinCount);
      pushTruss(px, topY + 0.14, cz, 0.12, 0.12, spanZ, 0);
    }

    this.trussMesh.count = trussN;
    this.trussMesh.visible = trussN > 0;
    this.trussMesh.instanceMatrix.needsUpdate = true;

    // Hanging high-bay industrial LED luminaire bars suspended under every roof truss.
    let housingN = 0;
    let lampN = 0;
    const housingCap = this.luminaireHousingMesh.instanceMatrix.count;
    const pushHousing = (x: number, y: number, z: number, sx: number, sy: number, sz: number) => {
      if (housingN >= housingCap) return;
      this.pScratch.set(x, y, z);
      this.qScratch.identity();
      this.sScratch.set(sx, sy, sz);
      this.mScratch.compose(this.pScratch, this.qScratch, this.sScratch);
      this.luminaireHousingMesh.setMatrixAt(housingN++, this.mScratch);
    };

    const cols = Math.max(3, Math.min(7, Math.round(wM / 9.5)));
    const fixtureY = bottomY - 0.62;
    const rodH = bottomY - fixtureY - 0.06;
    const fixtureW = 2.4;

    for (let r = 0; r < trussZs.length; r++) {
      const tz = trussZs[r]!;
      for (let c = 0; c < cols; c++) {
        if (lampN >= MAX_LUMINAIRE_INSTANCES) break;
        const fx = wM * (0.1 + ((c + 0.5) / cols) * 0.8);

        // Aluminium fixture body + two slender steel suspension drop rods up to truss chord.
        pushHousing(fx, fixtureY + 0.04, tz, fixtureW, 0.10, 0.34);
        pushHousing(fx - fixtureW * 0.36, fixtureY + 0.06 + rodH * 0.5, tz, 0.035, rodH, 0.035);
        pushHousing(fx + fixtureW * 0.36, fixtureY + 0.06 + rodH * 0.5, tz, 0.035, rodH, 0.035);

        // Glowing LED diffuser bar mounted flush beneath housing.
        this.pScratch.set(fx, fixtureY - 0.035, tz);
        this.qScratch.identity();
        this.sScratch.set(fixtureW - 0.14, 0.055, 0.24);
        this.mScratch.compose(this.pScratch, this.qScratch, this.sScratch);
        this.luminaireLampMesh.setMatrixAt(lampN++, this.mScratch);
      }
    }

    this.luminaireHousingMesh.count = housingN;
    this.luminaireHousingMesh.visible = housingN > 0;
    this.luminaireHousingMesh.instanceMatrix.needsUpdate = true;

    this.luminaireLampMesh.count = lampN;
    this.luminaireLampMesh.visible = lampN > 0;
    this.luminaireLampMesh.instanceMatrix.needsUpdate = true;
  }

  private layoutGeometry(wM: number, hM: number): void {
    // Keep west/east walls past parked & departing semi-rig clearance (~10.5 tiles = 16 m).
    const padX = 16;
    const padZ = 5.5;
    const minX = -padX;
    const maxX = wM + padX;
    const minZ = -padZ;
    const maxZ = hM + padZ;
    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    const cx = wM * 0.5;
    const cz = hM * 0.5;

    const wallThick = 0.35;
    const lowerH = 7.4;
    const dadoH = 1.65;
    const clereBottom = lowerH;
    const clereH = 2.6;
    const clereMidY = clereBottom + clereH * 0.5;

    // [0] North (-Z), [1] South (+Z), [2] West (-X), [3] East (+X)
    const [wN, wS, wW, wE] = this.walls;
    wN.scale.set(spanX, lowerH, wallThick);
    wN.position.set(cx, lowerH * 0.5, minZ);
    wS.scale.set(spanX, lowerH, wallThick);
    wS.position.set(cx, lowerH * 0.5, maxZ);
    wW.scale.set(wallThick, lowerH, spanZ);
    wW.position.set(minX, lowerH * 0.5, cz);
    wE.scale.set(wallThick, lowerH, spanZ);
    wE.position.set(maxX, lowerH * 0.5, cz);

    // Lower industrial concrete dado kick-rail inset 6 cm inside each wall.
    const [dN, dS, dW, dE] = this.dados;
    dN.scale.set(spanX, dadoH, 0.12);
    dN.position.set(cx, dadoH * 0.5, minZ + wallThick * 0.5 + 0.04);
    dS.scale.set(spanX, dadoH, 0.12);
    dS.position.set(cx, dadoH * 0.5, maxZ - wallThick * 0.5 - 0.04);
    dW.scale.set(0.12, dadoH, spanZ);
    dW.position.set(minX + wallThick * 0.5 + 0.04, dadoH * 0.5, cz);
    dE.scale.set(0.12, dadoH, spanZ);
    dE.position.set(maxX - wallThick * 0.5 - 0.04, dadoH * 0.5, cz);

    // Translucent high-bay clerestory skylight ribbons above the perimeter walls.
    const [cN, cS, cW, cE] = this.clerestories;
    cN.rotation.set(0, 0, 0);
    cN.scale.set(spanX, clereH, 1);
    cN.position.set(cx, clereMidY, minZ + 0.05);

    cS.rotation.set(0, Math.PI, 0);
    cS.scale.set(spanX, clereH, 1);
    cS.position.set(cx, clereMidY, maxZ - 0.05);

    cW.rotation.set(0, Math.PI / 2, 0);
    cW.scale.set(spanZ, clereH, 1);
    cW.position.set(minX + 0.05, clereMidY, cz);

    cE.rotation.set(0, -Math.PI / 2, 0);
    cE.scale.set(spanZ, clereH, 1);
    cE.position.set(maxX - 0.05, clereMidY, cz);

    // Translucent overhead high-bay skylight strips spanning above racks (y = 10.4 m).
    const stripY = clereBottom + clereH + 0.4;
    const stripCount = this.roofStrips.length;
    for (let i = 0; i < stripCount; i++) {
      const strip = this.roofStrips[i]!;
      const frac = (i + 0.5) / stripCount;
      strip.scale.set(wM * 0.92, Math.max(1.4, hM * 0.055), 1);
      strip.position.set(cx, stripY, hM * frac);
    }

    // Soft sky dome comfortably enclosing the whole yard + far plane (radius ~115 m, well inside 140 m far).
    const radius = Math.min(125, Math.max(85, Math.hypot(spanX, spanZ) * 0.95));
    this.skyDome.position.set(cx, 0, cz);
    this.skyDome.scale.setScalar(radius);
  }

  dispose(): void {
    this.disposeBaySignage();
    this.trussMesh.dispose();
    this.luminaireHousingMesh.dispose();
    this.luminaireLampMesh.dispose();
    this.group.parent?.remove(this.group);
    this.unitBox.dispose();
    this.unitPlane.dispose();
    this.skyGeo.dispose();
    this.wallMat.dispose();
    this.dadoMat.dispose();
    this.trussMat.dispose();
    this.luminaireMat.dispose();
    this.signFrameMat.dispose();
    this.skylightMat.dispose();
    this.skyMat.dispose();
  }
}
