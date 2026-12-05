/**
 * Architectural 3D lookdev environment:
 * - Pure, Node-testable `computeShiftLighting` driven read-only by `world.shiftTime` (`[0, 480)`)
 *   with smooth cyclic wrap, per-site color temperature harmonization, and a strict >= 75%
 *   readability floor so Blitz runs remain crisp even during late/twilight shift.
 * - `createWarehouseEnvMap`: single-shot procedural 256x128 PMREM studio/warehouse environment map
 *   (overhead skylight strips + soft concrete floor bounce; zero external assets).
 * - `CabBackdrop`: subtle industrial perimeter walls, translucent high-bay skylight band, and
 *   vertical gradient sky dome visible in Cab View (hidden in Iso View).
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
  sunIntensity: 1.08,
  hemiSky: 0xd4e5fa,
  hemiGround: 0x8698b0,
  hemiIntensity: 1.82,
  bgTint: 0xb6cae2,
  bgTintAmount: 0.24,
  bgLift: 0.91,
  shadowOpacity: 0.20,
  nightFactor: 0.24,
  envIntensity: 0.51,
};

const KEYFRAMES: readonly LightingKeyframe[] = [
  { t: 0, ...DAWN_HANDOVER },
  {
    // Morning: crisp cool daylight, sun slightly lower east-north
    t: 60,
    sunDir: [0.34, 0.76, -0.55],
    sunColor: 0xf0f7ff,
    sunIntensity: 1.22,
    hemiSky: 0xebf4ff,
    hemiGround: 0x90a0b5,
    hemiIntensity: 1.92,
    bgTint: 0xdce8f8,
    bgTintAmount: 0.14,
    bgLift: 0.99,
    shadowOpacity: 0.23,
    nightFactor: 0.0,
    envIntensity: 0.53,
  },
  {
    // Late morning -> midday transition
    t: 130,
    sunDir: [-0.36, 0.84, -0.40],
    sunColor: 0xfbfdff,
    sunIntensity: 1.25,
    hemiSky: 0xf5f9ff,
    hemiGround: 0x94a3b8,
    hemiIntensity: 1.95,
    bgTint: 0xffffff,
    bgTintAmount: 0.02,
    bgLift: 1.0,
    shadowOpacity: 0.24,
    nightFactor: 0.0,
    envIntensity: 0.55,
  },
  {
    // Peak midday: neutral architectural daylight matching cabRenderer SUN_DIR (-0.6, 1, -0.35)
    t: MIDDAY_REFERENCE_MIN,
    sunDir: [-0.6, 1.0, -0.35],
    sunColor: 0xfffdf8,
    sunIntensity: 1.26,
    hemiSky: 0xf8fbff,
    hemiGround: 0x96a4b8,
    hemiIntensity: 1.96,
    bgTint: 0xffffff,
    bgTintAmount: 0.0,
    bgLift: 1.0,
    shadowOpacity: 0.24,
    nightFactor: 0.0,
    envIntensity: 0.55,
  },
  {
    // End of midday
    t: 295,
    sunDir: [-0.60, 0.86, -0.26],
    sunColor: 0xfff6e8,
    sunIntensity: 1.28,
    hemiSky: 0xf1f6fd,
    hemiGround: 0x999ea8,
    hemiIntensity: 1.90,
    bgTint: 0xf3e8d8,
    bgTintAmount: 0.08,
    bgLift: 0.99,
    shadowOpacity: 0.25,
    nightFactor: 0.02,
    envIntensity: 0.54,
  },
  {
    // Golden shift change: subtle warm amber key tint, slightly longer soft shadows
    t: 355,
    sunDir: [-0.72, 0.66, -0.26],
    sunColor: 0xffd9a0,
    sunIntensity: 1.32,
    hemiSky: 0xdbe6f6,
    hemiGround: 0x9d9083,
    hemiIntensity: 1.80,
    bgTint: 0xe6cfb6,
    bgTintAmount: 0.24,
    bgLift: 0.95,
    shadowOpacity: 0.27,
    nightFactor: 0.18,
    envIntensity: 0.51,
  },
  {
    // Early twilight onset
    t: 405,
    sunDir: [-0.52, 0.78, -0.35],
    sunColor: 0xd6e1f6,
    sunIntensity: 1.04,
    hemiSky: 0xc5d8f0,
    hemiGround: 0x8294ac,
    hemiIntensity: 1.76,
    bgTint: 0xa7bed8,
    bgTintAmount: 0.34,
    bgLift: 0.87,
    shadowOpacity: 0.21,
    nightFactor: 0.48,
    envIntensity: 0.49,
  },
  {
    // Peak late/twilight shift: cool slate-blue skylight ambience (>= 75% readability!)
    t: 445,
    sunDir: [-0.22, 0.86, -0.46],
    sunColor: 0xc2d8f8,
    sunIntensity: 0.90,
    hemiSky: 0xb9d2f2,
    hemiGround: 0x7c90aa,
    hemiIntensity: 1.74,
    bgTint: 0x94aecb,
    bgTintAmount: 0.42,
    bgLift: 0.84,
    shadowOpacity: 0.18,
    nightFactor: 0.72,
    envIntensity: 0.48,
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

/**
 * Subtle architectural Cab View enclosure:
 * - Industrial perimeter walls positioned well outside dock-rig clearances (`padX = 16 m`, `padZ = 5 m`)
 * - Translucent high-bay clerestory skylight band + overhead skylight strips
 * - Soft vertical-gradient sky dome
 *
 * Hidden by default (`setVisible(false)`) so Iso View stays 100% unobstructed.
 */
export class CabBackdrop {
  readonly group = new THREE.Group();

  private readonly unitBox = new THREE.BoxGeometry(1, 1, 1);
  private readonly unitPlane = new THREE.PlaneGeometry(1, 1);
  private readonly skyGeo = new THREE.SphereGeometry(1, 24, 16);

  private readonly wallMat: THREE.MeshStandardMaterial;
  private readonly dadoMat: THREE.MeshStandardMaterial;
  private readonly skylightMat: THREE.MeshBasicMaterial;
  private readonly skyMat: THREE.ShaderMaterial;

  private readonly walls: [THREE.Mesh, THREE.Mesh, THREE.Mesh, THREE.Mesh];
  private readonly dados: [THREE.Mesh, THREE.Mesh, THREE.Mesh, THREE.Mesh];
  private readonly clerestories: [THREE.Mesh, THREE.Mesh, THREE.Mesh, THREE.Mesh];
  private readonly roofStrips: THREE.Mesh[] = [];
  private readonly skyDome: THREE.Mesh;

  private readonly cScratchA = new THREE.Color();
  private readonly cScratchB = new THREE.Color();
  private readonly cScratchC = new THREE.Color();

  private lastMapW = -1;
  private lastMapH = -1;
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

  /**
   * Synchronize enclosure geometry bounds and architectural lookdev colors with the active map,
   * regional site palette, and current `ShiftLightingState`.
   */
  update(map: Pick<WorldMap, 'w' | 'h'>, siteId: string | undefined, lighting: ShiftLightingState): void {
    const wM = map.w * TILE_M;
    const hM = map.h * TILE_M;
    if (map.w !== this.lastMapW || map.h !== this.lastMapH) {
      this.lastMapW = map.w;
      this.lastMapH = map.h;
      this.layoutGeometry(wM, hM);
    }

    const vis = getSiteVisuals(siteId ?? 'den-1');
    const nf = clamp01(lighting.nightFactor);

    // Subtle site-harmonized industrial concrete walls (brighter than floorBorder, calmer than floor).
    this.cScratchA.set(vis.bg);
    this.cScratchB.set(vis.floorBorder);
    this.cScratchC.setHex(lighting.bgColor);
    this.wallMat.color.copy(this.cScratchA).lerp(this.cScratchC, 0.55).lerp(this.cScratchB, 0.14);
    this.dadoMat.color.copy(this.cScratchB).lerp(this.cScratchC, 0.42);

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
    this.group.parent?.remove(this.group);
    this.unitBox.dispose();
    this.unitPlane.dispose();
    this.skyGeo.dispose();
    this.wallMat.dispose();
    this.dadoMat.dispose();
    this.skylightMat.dispose();
    this.skyMat.dispose();
  }
}
