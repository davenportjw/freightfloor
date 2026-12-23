/**
 * Dynamic Exterior Rain & Wet-Apron Weather System (`Weather3D`):
 *
 * Adds atmospheric precipitation strictly over the **exterior asphalt yard** surrounding the
 * warehouse roof (never raining indoors through the floor or leaking inside `CabBackdrop`):
 * - Slanted GPU-instanced raindrop sheets falling across the perimeter yard, containers & silos
 * - Expanding translucent raindrop splash rings popping across the wet exterior asphalt
 * - Outputs `apronWetness` (`0..1`) so `ExteriorYard3D` dynamically drops asphalt roughness
 *   and boosts specular reflections during showers, brownout storms, and late shifts
 * - Respects regional climate character (alpine DEN-1 & SLC-2 showers, PHX-3 twilight monsoon,
 *   dry Southwest ABQ-4 light evening sprinkle / storm crisis)
 * - Strictly disabled under `prefers-reduced-motion`, `visualFx === false`, or `Low`/`Medium`
 *   quality presets. Zero external assets, zero wall-clock calls, zero per-frame allocations.
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import { getSiteTheme, type WorldMap } from '@warehouse/sim';
import { TILE_M } from '../render/liftGeometry.js';
import type { GraphicsQuality } from '../render/types.js';

const MAX_RAIN_STREAKS = 420;
const MAX_SPLASH_RINGS = 140;
const YARD_RING_PAD_X_M = 28;
const YARD_RING_PAD_Z_M = 22;
export const RAIN_CEILING_Y_M = 18.0;
export const RAIN_WIND_X_PER_M = 0.16;
export const RAIN_WIND_Z_PER_M = 0.14;
export const SPLASH_OFFSET_X_M = 1.8;
export const SPLASH_OFFSET_Z_M = 1.5;

export interface WeatherEvalOptions {
  siteId?: string;
  nightFactor?: number;
  crisisKind?: string | null;
  quality?: GraphicsQuality;
  reducedMotion?: boolean;
  visualFx?: boolean;
  /** Optional explicit test/preview rain intensity override in `[0, 1]`. */
  overrideIntensity?: number;
}

export interface WeatherState {
  rainIntensity: number;
  apronWetness: number;
  isRaining: boolean;
}

interface SiteClimateProfile {
  /** Night factor threshold at which evening showers begin. */
  twilightStart: number;
  /** Peak evening shower intensity (`0..1`). */
  twilightPeak: number;
  /** Storm / brownout crisis rain intensity (`0..1`). */
  crisisIntensity: number;
  /** Subtle streak tint hex. */
  streakHex: number;
}

const SITE_CLIMATE: Readonly<Record<BaseSiteId, SiteClimateProfile>> = {
  'den-1': { twilightStart: 0.24, twilightPeak: 0.64, crisisIntensity: 0.88, streakHex: 0xcbd5e1 },
  'slc-2': { twilightStart: 0.26, twilightPeak: 0.58, crisisIntensity: 0.84, streakHex: 0xd1fae5 },
  'phx-3': { twilightStart: 0.38, twilightPeak: 0.44, crisisIntensity: 0.78, streakHex: 0xbae6fd },
  'abq-4': { twilightStart: 0.54, twilightPeak: 0.28, crisisIntensity: 0.72, streakHex: 0xfde68a },
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function detHash(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * Pure, Node-testable weather evaluator mapping site climate, twilight progression,
 * active warehouse crisis, quality tier, and reduced-motion policy to rain & apron wetness.
 */
export function computeWeatherState(opts: WeatherEvalOptions = {}): WeatherState {
  if (opts.reducedMotion || opts.visualFx === false) {
    return { rainIntensity: 0, apronWetness: 0, isRaining: false };
  }
  const q = opts.quality ?? 'high';
  if (q === 'low' || q === 'medium') {
    return { rainIntensity: 0, apronWetness: 0, isRaining: false };
  }

  if (opts.overrideIntensity !== undefined && Number.isFinite(opts.overrideIntensity)) {
    const r = clamp01(opts.overrideIntensity);
    return {
      rainIntensity: r,
      apronWetness: clamp01(r * 1.15),
      isRaining: r > 0.03,
    };
  }

  const baseSite = getCanonicalBaseSiteId(getSiteTheme(opts.siteId ?? 'den-1').id);
  const climate = SITE_CLIMATE[baseSite];
  const nf = clamp01(opts.nightFactor ?? 0);

  let rain = 0;
  if (nf > climate.twilightStart) {
    const span = Math.max(0.05, 1 - climate.twilightStart);
    const t = clamp01((nf - climate.twilightStart) / span);
    rain = Math.max(rain, climate.twilightPeak * t * (0.45 + 0.55 * t));
  }
  if (opts.crisisKind === 'brownout') {
    rain = Math.max(rain, climate.crisisIntensity);
  } else if (opts.crisisKind === 'rush') {
    rain = Math.max(rain, climate.crisisIntensity * 0.65);
  }

  const rainIntensity = clamp01(rain);
  const apronWetness = clamp01(rainIntensity * 1.18);
  return {
    rainIntensity,
    apronWetness,
    isRaining: rainIntensity > 0.03,
  };
}

interface ExteriorDropAnchor {
  x: number;
  z: number;
  phase: number;
  speed: number;
  len: number;
}

/**
 * Pure helper generating exterior-only yard coordinates strictly outside the warehouse footprint
 * (`x < -1.0` or `x > wM + 1.0` or `z < -1.0` or `z > hM + 1.0`) so rain never falls indoors.
 */
export function buildExteriorRainAnchors(
  map: Pick<WorldMap, 'w' | 'h'>,
  count = MAX_RAIN_STREAKS,
): ExteriorDropAnchor[] {
  if (!(map.w > 0 && map.h > 0) || count <= 0) return [];
  const wM = map.w * TILE_M;
  const hM = map.h * TILE_M;
  const minX = -YARD_RING_PAD_X_M;
  const maxX = wM + YARD_RING_PAD_X_M;
  const minZ = -YARD_RING_PAD_Z_M;
  const maxZ = hM + YARD_RING_PAD_Z_M;
  const anchors: ExteriorDropAnchor[] = [];

  for (let i = 0; i < count; i++) {
    // Distribute deterministically across the 4 exterior yard quadrants (N, S, W, E).
    const side = i % 4;
    const u1 = detHash(i * 3.1 + 1.7);
    const u2 = detHash(i * 5.7 + 2.3);
    const u3 = detHash(i * 7.3 + 4.1);
    let x = 0;
    let z = 0;
    if (side === 0) {
      // North yard: keep z <= -3.6 so even full +2.52 m wind drift stays strictly outside z < 0.
      x = minX + u1 * (maxX - minX);
      z = -3.6 - u2 * (YARD_RING_PAD_Z_M - 3.9);
    } else if (side === 1) {
      // South yard: positive Z wind drift pushes drops even further outward from hM.
      x = minX + u1 * (maxX - minX);
      z = hM + 1.2 + u2 * (YARD_RING_PAD_Z_M - 1.5);
    } else if (side === 2) {
      // West dock yard: keep x <= -3.8 so even full +2.88 m wind drift stays strictly outside x < 0.
      x = -3.8 - u1 * (YARD_RING_PAD_X_M - 4.1);
      z = -1.0 + u2 * (hM + 2.0);
    } else {
      // East dock yard: positive X wind drift pushes drops even further outward from wM.
      x = wM + 1.2 + u1 * (YARD_RING_PAD_X_M - 1.5);
      z = -1.0 + u2 * (hM + 2.0);
    }
    anchors.push({
      x,
      z,
      phase: u3,
      speed: 14.5 + u1 * 5.5,
      len: 1.05 + u2 * 0.75,
    });
  }
  return anchors;
}

/**
 * GPU-instanced exterior precipitation layer (2 draw calls: slanted rain streaks + asphalt splash rings).
 */
export class Weather3D {
  readonly group = new THREE.Group();
  readonly rainMesh: THREE.InstancedMesh;
  readonly splashMesh: THREE.InstancedMesh;

  private readonly streakGeo: THREE.BufferGeometry;
  private readonly streakMat: THREE.MeshBasicMaterial;
  private readonly splashGeo: THREE.BufferGeometry;
  private readonly splashMat: THREE.MeshBasicMaterial;

  private anchors: ExteriorDropAnchor[] = [];
  private lastKey = '';
  private lastState: WeatherState = { rainIntensity: 0, apronWetness: 0, isRaining: false };

  private readonly m = new THREE.Matrix4();
  private readonly p = new THREE.Vector3();
  private readonly qStreak = new THREE.Quaternion();
  private readonly qFlat = new THREE.Quaternion();
  private readonly s = new THREE.Vector3();

  constructor(parent?: THREE.Object3D) {
    this.group.name = 'weather-3d';
    this.group.userData.noAo = true;
    this.group.visible = false;

    // Crossed slanted raindrop planes so streaks read cleanly from all Iso angles.
    this.streakGeo = new THREE.BoxGeometry(0.032, 1.0, 0.032);
    this.streakMat = new THREE.MeshBasicMaterial({
      color: 0xcbd5e1,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      fog: true,
    });
    this.rainMesh = new THREE.InstancedMesh(this.streakGeo, this.streakMat, MAX_RAIN_STREAKS);
    this.rainMesh.name = 'exterior-rain-streaks';
    this.rainMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.rainMesh.frustumCulled = false;
    this.rainMesh.renderOrder = 4;
    this.rainMesh.count = 0;
    this.rainMesh.visible = false;

    this.splashGeo = new THREE.RingGeometry(0.55, 1.0, 14);
    this.splashGeo.rotateX(-Math.PI / 2);
    this.splashMat = new THREE.MeshBasicMaterial({
      color: 0xe2e8f0,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.splashMesh = new THREE.InstancedMesh(this.splashGeo, this.splashMat, MAX_SPLASH_RINGS);
    this.splashMesh.name = 'exterior-rain-splashes';
    this.splashMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.splashMesh.frustumCulled = false;
    this.splashMesh.renderOrder = 2;
    this.splashMesh.count = 0;
    this.splashMesh.visible = false;

    this.qStreak.setFromEuler(new THREE.Euler(0.16, 0, -0.18));
    this.qFlat.identity();

    this.group.add(this.rainMesh, this.splashMesh);
    parent?.add(this.group);
  }

  getLastState(): Readonly<WeatherState> {
    return this.lastState;
  }

  rebuild(map: Pick<WorldMap, 'w' | 'h'>, siteId?: string): void {
    const key = `${siteId ?? 'den-1'}:${map.w}x${map.h}`;
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.anchors = buildExteriorRainAnchors(map, MAX_RAIN_STREAKS);
    const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId ?? 'den-1').id);
    this.streakMat.color.setHex(SITE_CLIMATE[baseSite].streakHex);
  }

  /**
   * Update exterior rain sheets & splash rings and return the evaluated `WeatherState`
   * (including `apronWetness` for `ExteriorYard3D`). Strictly hidden indoors (Chase/Cab).
   */
  update(isIso: boolean, nowMs: number, opts: WeatherEvalOptions): WeatherState {
    const state = computeWeatherState(opts);
    this.lastState = state;

    if (!isIso || !state.isRaining || this.anchors.length === 0) {
      this.rainMesh.count = 0;
      this.rainMesh.visible = false;
      this.splashMesh.count = 0;
      this.splashMesh.visible = false;
      this.group.visible = false;
      return state;
    }

    const tSec = (Number.isFinite(nowMs) ? nowMs : 0) * 0.001;
    const isUltra = (opts.quality ?? 'high') === 'ultra';
    const densityScale = isUltra ? 1.0 : 0.72;
    const activeDrops = Math.max(
      12,
      Math.min(this.anchors.length, Math.round(this.anchors.length * state.rainIntensity * densityScale)),
    );
    const ceilingY = RAIN_CEILING_Y_M;

    for (let i = 0; i < activeDrops; i++) {
      const a = this.anchors[i]!;
      const fall = ((tSec * a.speed + a.phase * ceilingY) % ceilingY + ceilingY) % ceilingY;
      const y = ceilingY - fall;
      const windX = fall * RAIN_WIND_X_PER_M;
      const windZ = fall * RAIN_WIND_Z_PER_M;
      this.p.set(a.x + windX, y, a.z + windZ);
      this.s.set(1, a.len * (0.85 + state.rainIntensity * 0.45), 1);
      this.m.compose(this.p, this.qStreak, this.s);
      this.rainMesh.setMatrixAt(i, this.m);
    }

    this.streakMat.opacity = 0.14 + state.rainIntensity * 0.24;
    this.rainMesh.count = activeDrops;
    this.rainMesh.visible = true;
    this.rainMesh.instanceMatrix.needsUpdate = true;

    // Expanding raindrop splash rings on the wet asphalt surface.
    const activeSplashes = Math.max(
      8,
      Math.min(MAX_SPLASH_RINGS, Math.round(MAX_SPLASH_RINGS * state.rainIntensity * densityScale)),
    );
    for (let i = 0; i < activeSplashes; i++) {
      const a = this.anchors[i * 2 % this.anchors.length]!;
      const cycle = ((tSec * 2.4 + a.phase * 7.3) % 1 + 1) % 1;
      const radius = 0.08 + cycle * 0.46;
      this.p.set(a.x + SPLASH_OFFSET_X_M, 0.015, a.z + SPLASH_OFFSET_Z_M);
      this.s.set(radius, 1, radius);
      this.m.compose(this.p, this.qFlat, this.s);
      this.splashMesh.setMatrixAt(i, this.m);
    }

    this.splashMat.opacity = 0.08 + state.rainIntensity * 0.16;
    this.splashMesh.count = activeSplashes;
    this.splashMesh.visible = true;
    this.splashMesh.instanceMatrix.needsUpdate = true;
    this.group.visible = true;

    return state;
  }

  dispose(): void {
    this.rainMesh.parent?.remove(this.rainMesh);
    this.splashMesh.parent?.remove(this.splashMesh);
    this.group.parent?.remove(this.group);
    this.streakGeo.dispose();
    this.streakMat.dispose();
    this.splashGeo.dispose();
    this.splashMat.dispose();
    this.rainMesh.dispose();
    this.splashMesh.dispose();
  }
}
