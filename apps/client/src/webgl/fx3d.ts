/**
 * GPU-instanced 3D visual effects layer shared by unified Iso + Cab WebGL rendering:
 * - `ParticleBatch3D`: instanced octahedron particles (dust, sparks, confetti, exhaust, splash)
 *   with per-instance colour & lifetime-faded alpha matching `ParticleSystem`.
 * - `SkidDecalBatch3D`: floor-aligned faded dark tyre skid strips at `y = 0.008` with
 *   polygonOffset and per-instance alpha.
 * - `HeadlightBatch3D`: soft additive radial-gradient wedge beams projected ahead of moving
 *   forklifts, scaling cleanly from `0.08` in daylight up to `0.36` at late-shift twilight
 *   (and brighter in dark trials).
 * - `BeaconGlowBatch3D`: rotating dual-cone amber sweep floor halos under active forklift
 *   beacons (smoothly rotating with `nowMs`; falls back to calm radial halo under `reducedMotion`)
 *   plus calm radial halos on active / busy chargers.
 * - `SpotLightPool3D`: max 3 pooled real 3D `THREE.SpotLight`s + targets illuminating rack faces
 *   and cones ahead of the hero forklift + up to 2 nearest active trucks (0 cost in bright midday).
 * - `emitSiteAmbientParticles`: pure deterministic micro-particle emitter for regional character
 *   (Cold-zone frost mist, SLC-2 pollen motes, PHX-3 cleanroom air shimmer, ABQ-4 warm kiln embers).
 *
 * Zero external assets (all soft textures are generated once on tiny offscreen canvases) and
 * zero per-frame object allocations.
 */
import * as THREE from 'three';
import { getCanonicalBaseSiteId, type BaseSiteId } from '@warehouse/protocol';
import {
  DRIFT_BOOST_MIN_CHARGE,
  getSiteTheme,
  getVehicleDriftCharge,
  isDraftingBehindTruck,
  isVehicleHydroplaning,
  type Vehicle,
  type World,
  type WorldMap,
} from '@warehouse/sim';
import { objectYaw } from '../fpv/cabMath.js';
import { parseColor } from '../fpv/boxSink.js';
import { ISO_PX_PER_M, TILE_M } from '../render/liftGeometry.js';
import type { Pose } from '../render/motion.js';
import { MAX_PARTICLES, MAX_SKIDS, type ParticleSystem } from '../render/particles.js';
import type { Particle, SkidMark } from '../render/types.js';
import { modelOf } from '../render/vehicles.js';

const M_PER_PX = 1 / ISO_PX_PER_M;

export const SKID_Y_M = 0.008;
export const PERSISTENT_SKID_Y_M = SKID_Y_M - 0.002;
export const WET_TRAIL_Y_M = 0.0095;
export const MAX_WET_TIRE_TRAILS = 180;
export const WET_TRAIL_EVAP_MS = 7500;
export const HEADLIGHT_Y_M = 0.015;
export const BEACON_GLOW_Y_M = 0.016;
export const DRIFT_ARC_Y_M = 0.017;
export const BOOST_RIBBON_Y_M = 0.16;
export const MAX_POOL_SPOTLIGHTS = 3;
export const SPOTLIGHT_MIN_NIGHT_FACTOR = 0.05;
export const SPOTLIGHT_MAX_INTENSITY = 28;
export const MAX_POOL_POINT_LIGHTS = 3;
export const POINT_LIGHT_MIN_NIGHT_FACTOR = 0.2;
export const POINT_LIGHT_DISTANCE_M = 10.5;
export const POINT_LIGHT_DECAY = 1.6;
export const POINT_LIGHT_MAX_INTENSITY = 8.5;
export const POINT_LIGHT_BEACON_Y_M = 3.55;
export const MAX_SHIFT_WEAR = 420;

export interface SemiExhaustSource {
  dockX: number;
  cy: number;
  dx: number;
  dir: 1 | -1;
  active: boolean;
}

export interface Fx3DUpdateOptions {
  /** Map charger pad coordinates (tiles) so busy chargers emit warm floor glow halos. */
  chargers?: readonly { x: number; y: number }[];
  /** Frame timestamp (ms) used for beacon sweep rotation & pulse (steady under `reducedMotion`). */
  nowMs?: number;
  /** Optional world snapshot for live drafting & hydroplaning 3D FX cues. */
  world?: World;
  /** Optional world time (game-min) for stun gating on moving headlights & spotlights. */
  worldT?: number;
  /** Optional explicit headlight opacity override (e.g. crisp beams in dark trials). */
  headlightOpacityOverride?: number;
  /** Hero forklift vehicle id prioritized for slot 0 of `SpotLightPool3D` & `PointLightPool3D`. */
  myVid?: string | null;
  /** Optional explicit toggle for `SpotLightPool3D` (defaults to `true`). */
  spotLightsEnabled?: boolean;
  /** Optional explicit toggle for `PointLightPool3D` (defaults to `spotLightsEnabled ?? true`). */
  pointLightsEnabled?: boolean;
  /** Optional site id for regional FX harmonization. */
  siteId?: string;
  /** True during Act 2 brownout or Co-Op blackout_2x so dynamic point lights bounce off racks. */
  isBrownout?: boolean;
  /** Frame delta (ms) used for angular cornering drift detection (defaults to `16.67` ms). */
  dtMs?: number;
  /** Optional active camera for billboarding soft radial smoke/dust puffs cleanly in Chase/Cab/Iso. */
  camera?: THREE.Camera;
  /** Optional active crisis target bay coordinates (tiles) for crimson strobe bounce light. */
  crisisBays?: readonly { x: number; y: number; kind?: string }[];
  /** Optional active semi-truck dock rigs emitting diesel exhaust wisps from stack tips. */
  rigExhausts?: readonly SemiExhaustSource[];
  /** Optional sun highlight hex (`0xrrggbb`) for hemisphere-lit smoke puffs. */
  sunColorHex?: number;
}

export interface PointLightPoolUpdateOptions {
  myVid?: string | null;
  chargers?: readonly { x: number; y: number }[];
  crisisBays?: readonly { x: number; y: number; kind?: string }[];
  isBrownout?: boolean;
  nowMs?: number;
  worldT?: number;
  reducedMotion?: boolean;
  enabled?: boolean;
}

export interface SpotLightPoolUpdateOptions {
  /** Optional world time (game-min) for stun gating. */
  worldT?: number;
  /** Explicit toggle (when `false`, all pooled lights stay off at 0 GPU cost). */
  enabled?: boolean;
}

export type AmbientParticleTarget = Particle[] | Pick<ParticleSystem, 'emitBoostDust'>;
export type AmbientMapLike = Pick<WorldMap, 'w' | 'h'> & Partial<Pick<WorldMap, 'areas'>>;

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Compute floor headlight wedge opacity from `nightFactor`:
 * - `0.00` (daylight): subtle `0.08`
 * - `0.72` (peak late/twilight shift): `0.36`
 * - `1.00` (dark trials): crisp `0.50`
 */
export function computeHeadlightOpacity(nightFactor: number): number {
  const nf = clamp01(nightFactor);
  if (nf <= 0.72) return 0.08 + (nf / 0.72) * 0.28;
  return 0.36 + ((nf - 0.72) / 0.28) * 0.14;
}

/**
 * Compute physical `THREE.SpotLight` intensity from `nightFactor`:
 * - `<= 0.05` (bright midday): strictly `0` (lights hidden for 0 GPU cost)
 * - `0.72` (twilight shift): ~`16.5` (washes rack faces and cones softly ahead of trucks)
 * - `1.00` (dark trials): `28` (crisp high-beam cone ahead of hero & nearby trucks)
 */
export function computeSpotLightIntensity(nightFactor: number): number {
  const nf = clamp01(nightFactor);
  if (nf <= SPOTLIGHT_MIN_NIGHT_FACTOR) return 0;
  const u = (nf - SPOTLIGHT_MIN_NIGHT_FACTOR) / (1 - SPOTLIGHT_MIN_NIGHT_FACTOR);
  return u * (0.45 + 0.55 * u) * SPOTLIGHT_MAX_INTENSITY;
}

/**
 * Compute dynamic bounce `THREE.PointLight` intensity from `nightFactor` and `isBrownout`:
 * - Bright midday (`nightFactor < 0.2` and `!isBrownout`): strictly `0` (lights off & hidden)
 * - Twilight/dusk (`nightFactor >= 0.2`), brownouts, and dark trials: smooth ramp up to `14`
 */
export function computePointLightIntensity(nightFactor: number, isBrownout = false): number {
  const nf = clamp01(nightFactor);
  if (!isBrownout && nf < POINT_LIGHT_MIN_NIGHT_FACTOR) return 0;
  const eff = isBrownout ? Math.max(nf, 0.68) : nf;
  const u = clamp01((eff - 0.15) / 0.85);
  return (0.14 + 0.86 * u * u) * POINT_LIGHT_MAX_INTENSITY;
}

function shortestAngleDelta(from: number, to: number): number {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  else if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/** Patch a `THREE.Material` to read per-instance float `instanceAlpha`. */
function patchInstanceAlphaMaterial(mat: THREE.Material, cacheKey: string): void {
  mat.customProgramCacheKey = () => cacheKey;
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float instanceAlpha;\nvarying float vInstanceAlpha;',
      )
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvInstanceAlpha = instanceAlpha;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vInstanceAlpha;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.a *= vInstanceAlpha;');
  };
}

/**
 * Procedural 128×128 soft twin-lamp radial-gradient wedge beam pointing along `+U` (`+X` in
 * rotated floor-plane space), fading cleanly to 0 alpha on every edge (no hard quad border).
 */
function createHeadlightTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const N = 128;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const g = cv.getContext('2d');
  if (g) {
    g.clearRect(0, 0, N, N);

    // Clip to a soft flared trapezoid cone with feathered radial fill inside.
    g.save();
    g.beginPath();
    g.moveTo(2, N * 0.34);
    g.lineTo(N - 2, N * 0.04);
    g.lineTo(N - 2, N * 0.96);
    g.lineTo(2, N * 0.66);
    g.closePath();
    g.clip();

    // Soft twin-beam additive pools centered near the nose (left edge, u = 0) projecting right.
    for (const cy of [N * 0.43, N * 0.57]) {
      const grad = g.createRadialGradient(N * 0.06, cy, N * 0.02, N * 0.28, cy, N * 0.76);
      grad.addColorStop(0.0, 'rgba(255,255,255,0.92)');
      grad.addColorStop(0.28, 'rgba(255,255,255,0.52)');
      grad.addColorStop(0.64, 'rgba(255,255,255,0.16)');
      grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, N, N);
    }
    g.restore();

    // Soft horizontal & vertical edge feather mask via destination-in so cone edges never alias.
    g.globalCompositeOperation = 'destination-in';
    const vMask = g.createLinearGradient(0, 0, 0, N);
    vMask.addColorStop(0.0, 'rgba(255,255,255,0)');
    vMask.addColorStop(0.18, 'rgba(255,255,255,0.85)');
    vMask.addColorStop(0.5, 'rgba(255,255,255,1)');
    vMask.addColorStop(0.82, 'rgba(255,255,255,0.85)');
    vMask.addColorStop(1.0, 'rgba(255,255,255,0)');
    g.fillStyle = vMask;
    g.fillRect(0, 0, N, N);

    const hMask = g.createLinearGradient(0, 0, N, 0);
    hMask.addColorStop(0.0, 'rgba(255,255,255,0)');
    hMask.addColorStop(0.08, 'rgba(255,255,255,1)');
    hMask.addColorStop(0.7, 'rgba(255,255,255,0.75)');
    hMask.addColorStop(1.0, 'rgba(255,255,255,0)');
    g.fillStyle = hMask;
    g.fillRect(0, 0, N, N);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Procedural 64×64 smooth radial floor glow disc for calm beacons and charger halos. */
function createRadialGlowTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const N = 64;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const g = cv.getContext('2d');
  if (g) {
    const cx = N / 2;
    const grad = g.createRadialGradient(cx, cx, 0, cx, cx, cx);
    grad.addColorStop(0.0, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.32, 'rgba(255,255,255,0.48)');
    grad.addColorStop(0.68, 'rgba(255,255,255,0.12)');
    grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, N, N);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Procedural 128×128 rotating dual-cone amber-beacon sweep texture:
 * two opposing feathered 54° sweep beams radiating from a luminous central dome halo,
 * radially masked to 0 alpha before quad edges so rotation never reveals a square border.
 */
function createDualConeBeaconTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const N = 128;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const g = cv.getContext('2d');
  if (g) {
    const cx = N / 2;
    const cy = N / 2;
    const rMax = cx - 2;
    g.clearRect(0, 0, N, N);

    // Soft glowing beacon hub at center
    const core = g.createRadialGradient(cx, cy, 0, cx, cy, rMax * 0.42);
    core.addColorStop(0.0, 'rgba(255,255,255,0.92)');
    core.addColorStop(0.45, 'rgba(255,255,255,0.42)');
    core.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = core;
    g.fillRect(0, 0, N, N);

    // Two opposing feathered sweep cones along +X and -X (rotated per instance via yawRad).
    const halfSpread = 0.46; // ~26° half-angle -> ~52° per cone
    for (const baseAng of [0, Math.PI]) {
      g.save();
      g.beginPath();
      g.moveTo(cx, cy);
      g.arc(cx, cy, rMax, baseAng - halfSpread, baseAng + halfSpread);
      g.closePath();
      g.clip();

      const beam = g.createRadialGradient(cx, cy, rMax * 0.05, cx, cy, rMax);
      beam.addColorStop(0.0, 'rgba(255,255,255,0.95)');
      beam.addColorStop(0.38, 'rgba(255,255,255,0.58)');
      beam.addColorStop(0.75, 'rgba(255,255,255,0.18)');
      beam.addColorStop(1.0, 'rgba(255,255,255,0.0)');
      g.fillStyle = beam;
      g.fillRect(0, 0, N, N);
      g.restore();
    }

    // Soft radial vignette mask so outer boundary stays completely seamless during rotation.
    g.globalCompositeOperation = 'destination-in';
    const mask = g.createRadialGradient(cx, cy, rMax * 0.2, cx, cy, rMax);
    mask.addColorStop(0.0, 'rgba(255,255,255,1.0)');
    mask.addColorStop(0.78, 'rgba(255,255,255,0.85)');
    mask.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = mask;
    g.fillRect(0, 0, N, N);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Procedural 128×64 soft crescent slip-arc texture for rear-wheel floor drift energy glow. */
function createDriftArcTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const W = 128;
  const H = 64;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (g) {
    g.clearRect(0, 0, W, H);
    const grad = g.createRadialGradient(W * 0.62, H * 0.5, 4, W * 0.5, H * 0.5, W * 0.5);
    grad.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    grad.addColorStop(0.32, 'rgba(255,255,255,0.88)');
    grad.addColorStop(0.62, 'rgba(255,255,255,0.45)');
    grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);

    // Mask softly on all edges so quads never expose a seam.
    g.globalCompositeOperation = 'destination-in';
    const hMask = g.createLinearGradient(0, 0, W, 0);
    hMask.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    hMask.addColorStop(0.25, 'rgba(255,255,255,0.9)');
    hMask.addColorStop(0.75, 'rgba(255,255,255,0.95)');
    hMask.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = hMask;
    g.fillRect(0, 0, W, H);

    const vMask = g.createLinearGradient(0, 0, 0, H);
    vMask.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    vMask.addColorStop(0.22, 'rgba(255,255,255,1.0)');
    vMask.addColorStop(0.78, 'rgba(255,255,255,1.0)');
    vMask.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = vMask;
    g.fillRect(0, 0, W, H);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Procedural 128×32 sleek tapered velocity ribbon texture (+X = bright head near wheel, -X = tail fade). */
function createVelocityRibbonTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const W = 128;
  const H = 32;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d');
  if (g) {
    g.clearRect(0, 0, W, H);
    const hGrad = g.createLinearGradient(0, 0, W, 0);
    hGrad.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    hGrad.addColorStop(0.35, 'rgba(255,255,255,0.28)');
    hGrad.addColorStop(0.78, 'rgba(255,255,255,0.88)');
    hGrad.addColorStop(0.94, 'rgba(255,255,255,0.96)');
    hGrad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = hGrad;
    g.fillRect(0, 0, W, H);

    g.globalCompositeOperation = 'destination-in';
    const vMask = g.createLinearGradient(0, 0, 0, H);
    vMask.addColorStop(0.0, 'rgba(255,255,255,0.0)');
    vMask.addColorStop(0.3, 'rgba(255,255,255,0.95)');
    vMask.addColorStop(0.5, 'rgba(255,255,255,1.0)');
    vMask.addColorStop(0.7, 'rgba(255,255,255,0.95)');
    vMask.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    g.fillStyle = vMask;
    g.fillRect(0, 0, W, H);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/** Procedural 64×64 soft multi-lobe cloud puff texture for tire smoke, boost dust, and dock exhaust. */
function createSoftSmokeTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const N = 64;
  const cv = document.createElement('canvas');
  cv.width = N;
  cv.height = N;
  const g = cv.getContext('2d');
  if (g) {
    g.clearRect(0, 0, N, N);
    const lobes: ReadonlyArray<[number, number, number, number]> = [
      [N * 0.5, N * 0.5, N * 0.44, 0.72],
      [N * 0.38, N * 0.46, N * 0.30, 0.48],
      [N * 0.62, N * 0.48, N * 0.28, 0.45],
      [N * 0.5, N * 0.38, N * 0.26, 0.40],
    ];
    for (const [cx, cy, r, a] of lobes) {
      const grad = g.createRadialGradient(cx, cy, 0, cx, cy, r);
      grad.addColorStop(0.0, `rgba(255,255,255,${a})`);
      grad.addColorStop(0.45, `rgba(255,255,255,${(a * 0.52).toFixed(3)})`);
      grad.addColorStop(0.78, `rgba(255,255,255,${(a * 0.14).toFixed(3)})`);
      grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, N, N);
    }
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * GPU-instanced 3D particle batch combining:
 * - `mesh`: crisp 3D octahedrons for confetti & splash droplets
 * - `sparkMesh`: additive HDR velocity-stretched streaks (above selective bloom threshold)
 *   that visibly ricochet off `y = 0` concrete floors
 * - `puffMesh`: hemisphere-lit soft radial-cloud billboard quads (warm sunlit crest vs cool
 *   shadowed underside) for tire smoke, boost dust, frost mist, and semi-truck diesel exhaust
 * Matches `ParticleSystem` snapshots (`MAX_PARTICLES` cap).
 */
export class ParticleBatch3D {
  readonly mesh: THREE.InstancedMesh;
  readonly sparkMesh: THREE.InstancedMesh;
  readonly puffMesh: THREE.InstancedMesh;
  readonly puffTex: THREE.CanvasTexture | null;
  readonly puffLitUniforms = {
    uSunTint: { value: new THREE.Color(0xfff7e6) },
    uShadowTint: { value: new THREE.Color(0x64748b) },
  };
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly sparkGeo: THREE.BufferGeometry;
  private readonly sparkMat: THREE.MeshBasicMaterial;
  private readonly sparkAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly puffGeo: THREE.BufferGeometry;
  private readonly puffMat: THREE.MeshBasicMaterial;
  private readonly puffAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly cap: number;

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly qSpin = new THREE.Quaternion();
  private readonly xAxis = new THREE.Vector3(1, 0, 0);
  private readonly zAxis = new THREE.Vector3(0, 0, 1);
  private readonly velDir = new THREE.Vector3();
  private readonly e = new THREE.Euler();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly c = new THREE.Color();

  constructor(parent: THREE.Object3D, cap = MAX_PARTICLES) {
    this.cap = Math.max(1, cap);
    this.geo = new THREE.OctahedronGeometry(0.5, 0);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      depthWrite: false,
    });
    patchInstanceAlphaMaterial(this.mat, 'ff-fx-particle-alpha');

    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);

    // Additive HDR velocity-stretched sparks (pushed >1.28 radiance for crisp AgX bloom trails).
    this.sparkGeo = new THREE.BoxGeometry(1, 0.16, 0.16);
    this.sparkAlphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.sparkAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.sparkGeo.setAttribute('instanceAlpha', this.sparkAlphaAttr);

    this.sparkMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    patchInstanceAlphaMaterial(this.sparkMat, 'ff-fx-hdr-spark-alpha');

    this.sparkMesh = new THREE.InstancedMesh(this.sparkGeo, this.sparkMat, this.cap);
    this.sparkMesh.name = 'particle-hdr-sparks';
    this.sparkMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.sparkMesh.frustumCulled = false;
    this.sparkMesh.renderOrder = 4;
    this.sparkMesh.setColorAt(0, this.c.set(1, 1, 1));
    this.sparkMesh.count = 0;
    this.sparkMesh.visible = false;
    parent.add(this.sparkMesh);

    this.puffGeo = new THREE.PlaneGeometry(1, 1);
    this.puffAlphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.puffAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.puffGeo.setAttribute('instanceAlpha', this.puffAlphaAttr);

    this.puffTex = createSoftSmokeTexture();
    this.puffMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.puffTex,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const litUniforms = this.puffLitUniforms;
    this.puffMat.customProgramCacheKey = () => 'ff-fx-puff-hemi-v2';
    this.puffMat.onBeforeCompile = (shader) => {
      shader.uniforms['uSunTint'] = litUniforms.uSunTint;
      shader.uniforms['uShadowTint'] = litUniforms.uShadowTint;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float instanceAlpha;\nvarying float vInstanceAlpha;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvInstanceAlpha = instanceAlpha;');
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'uniform vec3 uSunTint;',
            'uniform vec3 uShadowTint;',
            'varying float vInstanceAlpha;',
          ].join('\n'),
        )
        .replace(
          '#include <dithering_fragment>',
          [
            '#ifdef USE_MAP',
            '  vec2 pLocal = vMapUv * 2.0 - 1.0;',
            '  float pR2 = dot(pLocal, pLocal);',
            '  float pZ = sqrt(max(0.0, 1.0 - min(1.0, pR2)));',
            '  vec3 pNorm = normalize(vec3(pLocal.x * 0.75, pLocal.y * 0.85, pZ + 0.35));',
            '  float pWrap = clamp(dot(pNorm, normalize(vec3(0.32, 0.86, 0.38))) * 0.5 + 0.52, 0.0, 1.0);',
            '  vec3 pLit = mix(uShadowTint, uSunTint, smoothstep(0.12, 0.92, pWrap));',
            '  gl_FragColor.rgb *= mix(vec3(1.0), pLit, 0.55);',
            '#endif',
            'gl_FragColor.a *= vInstanceAlpha;',
            '#include <dithering_fragment>',
          ].join('\n'),
        );
    };

    this.puffMesh = new THREE.InstancedMesh(this.puffGeo, this.puffMat, this.cap);
    this.puffMesh.name = 'particle-soft-puffs';
    this.puffMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.puffMesh.frustumCulled = false;
    this.puffMesh.renderOrder = 3;
    this.puffMesh.setColorAt(0, this.c.set(1, 1, 1));
    this.puffMesh.count = 0;
    this.puffMesh.visible = false;
    parent.add(this.puffMesh);
  }

  refreshTextures(): void {
    if (this.puffTex) this.puffTex.needsUpdate = true;
  }

  setHemisphereLighting(sunColorHex: number, nightFactor: number): void {
    const nf = clamp01(nightFactor);
    this.puffLitUniforms.uSunTint.value.setHex(sunColorHex).lerp(this.c.setHex(0xffffff), 0.32);
    this.puffLitUniforms.uShadowTint.value.setHex(0x64748b).lerp(this.c.setHex(0x334155), nf * 0.65);
  }

  update(particles: readonly Particle[], camera?: THREE.Camera, extraPuffs?: readonly Particle[]): void {
    let n = 0;
    let sn = 0;
    let pn = 0;

    const pushPuff = (pt: Particle, idx: number) => {
      if (pn >= this.cap) return;
      const life = Math.max(1, pt.lifeMs);
      const u = clamp01(pt.ageMs / life);
      const fade = (1 - u) * (1 - u * 0.35);
      const a = clamp01(pt.alpha * fade);
      if (a <= 0.005) return;
      const diam = Math.max(0.03, pt.size * TILE_M * 2);
      this.p.set(pt.x * TILE_M, Math.max(0.04, pt.z), pt.y * TILE_M);
      if (camera) {
        this.q.copy(camera.quaternion);
      } else {
        this.e.set(-Math.PI / 6, Math.PI / 4, 0, 'YXZ');
        this.q.setFromEuler(this.e);
      }
      const spin = pt.ageMs * 0.0014 + idx * 1.1;
      this.q.multiply(this.qSpin.setFromAxisAngle(this.zAxis, spin));
      const swell = 1.15 + u * 0.55;
      this.s.set(diam * swell, diam * swell, 1);
      this.m.compose(this.p, this.q, this.s);
      this.puffMesh.setMatrixAt(pn, this.m);
      const [r, g, b] = parseColor(pt.color);
      this.puffMesh.setColorAt(pn, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
      this.puffAlphaAttr.setX(pn, a * 0.92);
      pn++;
    };

    const limit = Math.min(particles.length, this.cap);
    for (let i = 0; i < limit; i++) {
      const pt = particles[i]!;
      const life = Math.max(1, pt.lifeMs);
      const u = clamp01(pt.ageMs / life);
      const fade = (1 - u) * (1 - u * 0.35);
      const a = clamp01(pt.alpha * fade);
      if (a <= 0.005) continue;

      const diam = Math.max(0.03, pt.size * TILE_M * 2);
      const isSoftPuff = pt.kind === 'dust' || pt.kind === 'exhaust' || pt.kind === 'puff';
      if (isSoftPuff) {
        pushPuff(pt, i);
      } else if (pt.kind === 'spark') {
        // Velocity-stretched glowing HDR spark with concrete-floor bounce visual near y = 0.
        const rawY = pt.z;
        const bouncing = rawY <= 0.09 && pt.vz < 0;
        const posY = bouncing ? Math.max(0.05, 0.05 + Math.abs(rawY) * 0.45) : Math.max(0.05, rawY);
        const vxM = pt.vx * TILE_M;
        const vyM = bouncing ? Math.abs(pt.vz) * 0.55 + 0.65 : pt.vz;
        const vzM = pt.vy * TILE_M;
        const speedM = Math.hypot(vxM, vyM, vzM);
        this.p.set(pt.x * TILE_M, posY, pt.y * TILE_M);
        if (speedM > 0.05) {
          this.velDir.set(vxM / speedM, vyM / speedM, vzM / speedM);
          this.q.setFromUnitVectors(this.xAxis, this.velDir);
        } else {
          this.q.identity();
        }
        const streakLen = Math.max(diam * 1.4, Math.min(0.62, diam * 1.1 + speedM * 0.075));
        const streakThick = Math.max(0.022, diam * 0.42);
        this.s.set(streakLen, streakThick, streakThick);
        this.m.compose(this.p, this.q, this.s);
        this.sparkMesh.setMatrixAt(sn, this.m);
        const [r, g, b] = parseColor(pt.color);
        // Push linear radiance above selective bloom threshold (1.28) for warm spark trails.
        this.c.setRGB(r, g, b, THREE.SRGBColorSpace).multiplyScalar(1.75);
        this.sparkMesh.setColorAt(sn, this.c);
        this.sparkAlphaAttr.setX(sn, clamp01(a * 1.1));
        sn++;
      } else {
        this.p.set(pt.x * TILE_M, Math.max(0.04, pt.z), pt.y * TILE_M);
        if (pt.kind === 'confetti') {
          const spin = pt.ageMs * 0.009 + i * 0.7;
          this.e.set(spin * 0.8, spin, spin * 0.45);
          this.q.setFromEuler(this.e);
          this.s.set(diam * 1.15, diam * 0.32, diam * 0.85);
        } else {
          // Splash droplets: crisp 3D octahedrons.
          const spin = pt.ageMs * 0.003 + i * 1.1;
          this.e.set(spin * 0.4, spin, 0);
          this.q.setFromEuler(this.e);
          this.s.set(diam, diam * 0.85, diam);
        }

        this.m.compose(this.p, this.q, this.s);
        this.mesh.setMatrixAt(n, this.m);
        const [r, g, b] = parseColor(pt.color);
        this.mesh.setColorAt(n, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
        this.alphaAttr.setX(n, a);
        n++;
      }
    }

    if (extraPuffs) {
      for (let i = 0; i < extraPuffs.length && pn < this.cap; i++) {
        pushPuff(extraPuffs[i]!, limit + i);
      }
    }

    this.mesh.count = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
    }

    this.sparkMesh.count = sn;
    this.sparkMesh.visible = sn > 0;
    if (sn > 0) {
      this.sparkMesh.instanceMatrix.needsUpdate = true;
      if (this.sparkMesh.instanceColor) this.sparkMesh.instanceColor.needsUpdate = true;
      this.sparkAlphaAttr.needsUpdate = true;
    }

    this.puffMesh.count = pn;
    this.puffMesh.visible = pn > 0;
    if (pn > 0) {
      this.puffMesh.instanceMatrix.needsUpdate = true;
      if (this.puffMesh.instanceColor) this.puffMesh.instanceColor.needsUpdate = true;
      this.puffAlphaAttr.needsUpdate = true;
    }
  }

  clear(): void {
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.sparkMesh.count = 0;
    this.sparkMesh.visible = false;
    this.puffMesh.count = 0;
    this.puffMesh.visible = false;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
    this.mesh.dispose();
    this.sparkMesh.parent?.remove(this.sparkMesh);
    this.sparkGeo.dispose();
    this.sparkMat.dispose();
    this.sparkMesh.dispose();
    this.puffMesh.parent?.remove(this.puffMesh);
    this.puffGeo.dispose();
    this.puffMat.dispose();
    this.puffTex?.dispose();
    this.puffMesh.dispose();
  }
}

/**
 * GPU-instanced tyre skid mark decals lying flat on the floor at `y = 0.008` with
 * polygonOffset and per-instance fade alpha.
 */
export class SkidDecalBatch3D {
  readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly cap: number;

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly c = new THREE.Color();

  constructor(parent: THREE.Object3D, cap = MAX_SKIDS) {
    this.cap = Math.max(1, cap);
    this.geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      side: THREE.DoubleSide,
    });
    patchInstanceAlphaMaterial(this.mat, 'ff-fx-skid-alpha');

    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);
  }

  update(skids: readonly SkidMark[]): void {
    let n = 0;
    const limit = Math.min(skids.length, this.cap);
    for (let i = 0; i < limit; i++) {
      const sk = skids[i]!;
      const dx = (sk.x1 - sk.x0) * TILE_M;
      const dz = (sk.y1 - sk.y0) * TILE_M;
      const len = Math.hypot(dx, dz);
      if (!(len > 1e-4)) continue;

      const u = clamp01(sk.ageMs / Math.max(1, sk.lifeMs));
      const a = clamp01(sk.alpha * (1 - u * u));
      if (a <= 0.005) continue;

      const mx = (sk.x0 + sk.x1) * 0.5 * TILE_M;
      const mz = (sk.y0 + sk.y1) * 0.5 * TILE_M;
      const heading = Math.atan2(dz, dx);
      const wid = Math.max(0.03, sk.width * TILE_M);

      this.p.set(mx, SKID_Y_M, mz);
      this.q.setFromAxisAngle(this.up, objectYaw(heading));
      this.s.set(len, 1, wid);
      this.m.compose(this.p, this.q, this.s);
      this.mesh.setMatrixAt(n, this.m);

      const [r, g, b] = parseColor(sk.color);
      this.mesh.setColorAt(n, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
      this.alphaAttr.setX(n, a);
      n++;
    }

    this.mesh.count = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
    }
  }

  clear(): void {
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

/**
 * GPU-instanced additive headlight beam wedges projected onto the floor ahead of moving
 * forklifts. Opacity scales smoothly from `0.08` in daylight up to `0.36` at high `nightFactor`
 * (or higher in dark trials).
 */
export class HeadlightBatch3D {
  readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly tex: THREE.CanvasTexture | null;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly cap: number;

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly c = new THREE.Color();
  private n = 0;

  constructor(parent: THREE.Object3D, cap = 128) {
    this.cap = Math.max(1, cap);
    this.geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.tex = createHeadlightTexture();
    this.mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.tex,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    patchInstanceAlphaMaterial(this.mat, 'ff-fx-headlight-alpha');

    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);
  }

  begin(): void {
    this.n = 0;
  }

  /**
   * Project one wedge beam starting `noseOffsetTiles` ahead of `(gx, gy)` along `headingRad`.
   */
  add(
    gx: number,
    gy: number,
    headingRad: number,
    lengthTiles: number,
    widthTiles: number,
    noseOffsetTiles: number,
    hex: string,
    alpha: number,
  ): void {
    if (this.n >= this.cap || alpha <= 0.005) return;
    const ca = Math.cos(headingRad);
    const sa = Math.sin(headingRad);
    const centerDist = noseOffsetTiles + lengthTiles * 0.5;
    this.p.set((gx + ca * centerDist) * TILE_M, HEADLIGHT_Y_M, (gy + sa * centerDist) * TILE_M);
    this.q.setFromAxisAngle(this.up, objectYaw(headingRad));
    this.s.set(lengthTiles * TILE_M, 1, widthTiles * TILE_M);
    this.m.compose(this.p, this.q, this.s);
    this.mesh.setMatrixAt(this.n, this.m);

    const [r, g, b] = parseColor(hex);
    this.mesh.setColorAt(this.n, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
    this.alphaAttr.setX(this.n, clamp01(alpha));
    this.n++;
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.tex?.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

/**
 * GPU-instanced additive floor glow halos under rotating amber forklift beacons and
 * calm radial charger pads.
 *
 * When active (`reducedMotion === false`), forklift beacons project a rotating dual-cone
 * amber sweep texture driven by `nowMs`; under `reducedMotion`, every instance falls back
 * cleanly to a calm non-rotating radial halo.
 */
export class BeaconGlowBatch3D {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshBasicMaterial;
  readonly sweepTex: THREE.CanvasTexture | null;
  readonly radialTex: THREE.CanvasTexture | null;

  private readonly geo: THREE.BufferGeometry;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly sweepAttr: THREE.InstancedBufferAttribute;
  private readonly cap: number;

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly c = new THREE.Color();
  private reducedMotion = false;
  private n = 0;

  constructor(parent: THREE.Object3D, cap = 256) {
    this.cap = Math.max(1, cap);
    this.geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.sweepAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.sweepAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceSweep', this.sweepAttr);

    this.radialTex = createRadialGlowTexture();
    this.sweepTex = createDualConeBeaconTexture();
    this.material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.sweepTex ?? this.radialTex,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    const radialUniform = { value: this.radialTex };
    this.material.customProgramCacheKey = () => 'ff-fx-beacon-sweep-alpha-v2';
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms['uRadialMap'] = radialUniform;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'attribute float instanceAlpha;',
            'attribute float instanceSweep;',
            'varying float vInstanceAlpha;',
            'varying float vInstanceSweep;',
          ].join('\n'),
        )
        .replace(
          '#include <begin_vertex>',
          [
            '#include <begin_vertex>',
            'vInstanceAlpha = instanceAlpha;',
            'vInstanceSweep = instanceSweep;',
          ].join('\n'),
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          [
            '#include <common>',
            'uniform sampler2D uRadialMap;',
            'varying float vInstanceAlpha;',
            'varying float vInstanceSweep;',
          ].join('\n'),
        )
        .replace(
          '#include <map_fragment>',
          [
            '#ifdef USE_MAP',
            'vec4 sweepSample = texture2D( map, vMapUv );',
            'vec4 radialSample = texture2D( uRadialMap, vMapUv );',
            'diffuseColor *= mix( radialSample, sweepSample, clamp(vInstanceSweep, 0.0, 1.0) );',
            '#endif',
          ].join('\n'),
        )
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\ndiffuseColor.a *= vInstanceAlpha;',
        );
    };

    this.mesh = new THREE.InstancedMesh(this.geo, this.material, this.cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);
  }

  /** Switch between rotating dual-cone sweep (`false`) and calm radial halo (`true`). */
  setReducedMotion(reducedMotion: boolean): void {
    const next = Boolean(reducedMotion);
    if (next === this.reducedMotion) return;
    this.reducedMotion = next;
    const nextMap = next ? this.radialTex : (this.sweepTex ?? this.radialTex);
    if (this.material.map !== nextMap) {
      this.material.map = nextMap;
      this.material.needsUpdate = true;
    }
  }

  /** True when dual-cone sweep mode is active (i.e. `reducedMotion === false`). */
  isSweepActive(): boolean {
    return !this.reducedMotion;
  }

  begin(): void {
    this.n = 0;
  }

  add(
    gx: number,
    gy: number,
    diameterTiles: number,
    hex: string,
    alpha: number,
    yawRad = 0,
    sweep = !this.reducedMotion,
  ): void {
    if (this.n >= this.cap || alpha <= 0.005) return;
    const dM = diameterTiles * TILE_M;
    const effectiveYaw = this.reducedMotion || !sweep ? 0 : yawRad;
    this.p.set(gx * TILE_M, BEACON_GLOW_Y_M, gy * TILE_M);
    this.q.setFromAxisAngle(this.up, effectiveYaw);
    this.s.set(dM, 1, dM);
    this.m.compose(this.p, this.q, this.s);
    this.mesh.setMatrixAt(this.n, this.m);

    const [r, g, b] = parseColor(hex);
    this.mesh.setColorAt(this.n, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
    this.alphaAttr.setX(this.n, clamp01(alpha));
    this.sweepAttr.setX(this.n, !this.reducedMotion && sweep ? 1 : 0);
    this.n++;
  }

  end(): void {
    this.mesh.count = this.n;
    this.mesh.visible = this.n > 0;
    if (this.n > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
      this.sweepAttr.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.sweepTex?.dispose();
    this.radialTex?.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}

interface SpotCandidate {
  v: Vehicle;
  pose: Pose;
  distSq: number;
  isHero: boolean;
}

/**
 * Pooled real 3D `THREE.SpotLight`s (hard-capped at 3) illuminating 3D rack faces and floor
 * cones ahead of the hero forklift + up to 2 nearest active trucks.
 *
 * Zero shadow maps (`castShadow = false`), kept permanently `visible = true` (zero shader program
 * recompiles as light counts fluctuate at dusk/night) and zeroed (`intensity = 0`) during bright
 * midday (`nightFactor <= 0.05`).
 */
export class SpotLightPool3D {
  readonly group = new THREE.Group();
  readonly lights: readonly THREE.SpotLight[];
  readonly maxLights: number;

  private readonly candidates: SpotCandidate[] = [];
  private active = 0;

  constructor(parent: THREE.Object3D, maxLights = MAX_POOL_SPOTLIGHTS) {
    this.group.name = 'spotlight-pool-3d';
    this.maxLights = Math.max(1, Math.min(MAX_POOL_SPOTLIGHTS, Math.floor(maxLights)));

    const list: THREE.SpotLight[] = [];
    for (let i = 0; i < this.maxLights; i++) {
      const light = new THREE.SpotLight(0xfff3d1, 0, 14, Math.PI / 5.2, 0.58, 2);
      light.castShadow = false;
      light.visible = true;
      light.name = `forklift-spot-${i}`;
      this.group.add(light);
      this.group.add(light.target);
      list.push(light);
    }
    this.lights = list;
    parent.add(this.group);
  }

  /** Number of pooled spotlights currently illuminating the scene (`0..maxLights`). */
  activeCount(): number {
    return this.active;
  }

  /**
   * Position and intensity-scale up to 3 pooled spotlights ahead of `myVid` + up to 2 nearest
   * active trucks. Returns the number of active lights (`0` in bright midday).
   */
  update(
    vehicles: readonly Vehicle[],
    poses: ReadonlyMap<string, Pose>,
    nightFactor: number,
    myVid?: string | null,
    opts?: SpotLightPoolUpdateOptions,
  ): number {
    const baseIntensity =
      opts?.enabled === false ? 0 : computeSpotLightIntensity(nightFactor);
    if (baseIntensity <= 0.001) {
      this.clear();
      return 0;
    }

    const worldT = opts?.worldT;
    const heroPose = myVid ? poses.get(myVid) : undefined;
    this.candidates.length = 0;

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i]!;
      if (v.wheelPaused) continue;
      const pose = poses.get(v.id);
      if (!pose) continue;
      const stunned = worldT !== undefined && worldT < (v.stunnedUntil ?? 0);
      if (stunned) continue;

      const isHero = Boolean(myVid && v.id === myVid);
      const absSpeed = Math.abs(v.speedNow ?? 0);
      const activeTruck = isHero || absSpeed > 0.2 || (v.state !== 'parked' && nightFactor >= 0.35);
      if (!activeTruck) continue;

      const dx = heroPose ? pose.x - heroPose.x : pose.x;
      const dy = heroPose ? pose.y - heroPose.y : pose.y;
      this.candidates.push({
        v,
        pose,
        distSq: isHero ? -1 : heroPose ? dx * dx + dy * dy : -absSpeed,
        isHero,
      });
    }

    this.candidates.sort((a, b) => a.distSq - b.distSq);

    const count = Math.min(this.maxLights, this.candidates.length);
    for (let i = 0; i < this.maxLights; i++) {
      const light = this.lights[i]!;
      if (i < count) {
        const { v, pose, isHero } = this.candidates[i]!;
        const speed = v.speedNow ?? 0;
        const dir = speed < -0.25 ? -1 : 1;
        const heading = dir > 0 ? pose.a : pose.a + Math.PI;
        const ca = Math.cos(heading);
        const sa = Math.sin(heading);

        light.position.set(
          (pose.x + ca * 0.48) * TILE_M,
          0.78,
          (pose.y + sa * 0.48) * TILE_M,
        );
        light.target.position.set(
          (pose.x + ca * 5.2) * TILE_M,
          0.42,
          (pose.y + sa * 5.2) * TILE_M,
        );
        light.target.updateMatrixWorld();
        light.color.setHex(dir > 0 ? 0xfff3d1 : 0xe2e8f0);
        light.intensity = baseIntensity * (isHero ? 1.0 : 0.72);
      } else {
        light.intensity = 0;
      }
    }

    this.active = count;
    return count;
  }

  clear(): void {
    this.active = 0;
    for (let i = 0; i < this.lights.length; i++) {
      const light = this.lights[i]!;
      light.intensity = 0;
    }
  }

  dispose(): void {
    this.clear();
    for (let i = 0; i < this.lights.length; i++) {
      this.lights[i]!.dispose();
    }
    this.group.parent?.remove(this.group);
  }
}

/**
 * Pooled real 3D `THREE.PointLight`s (hard-capped at `MAX_POOL_POINT_LIGHTS = 3`, `decay = 2`,
 * `distance = 10.5`) bouncing real warm amber / emerald / crimson light off nearby steel racks
 * and chrome masts during twilight, dusk, dark trials, and brownouts (`nightFactor >= 0.2` or
 * `isBrownout`):
 * 1. Driven vehicle's rotating roof beacon (warm amber flash)
 * 2. Nearest active crisis strobe (crimson) or busy/standby charger pad (amber / emerald)
 * 3. Nearest moving rival vehicle's beacon (warm amber)
 *
 * Strictly `intensity = 0` and `visible = false` in bright midday or when disabled.
 */
export class PointLightPool3D {
  readonly group = new THREE.Group();
  readonly lights: readonly THREE.PointLight[];
  readonly maxLights: number;

  private active = 0;

  constructor(parent: THREE.Object3D, maxLights = MAX_POOL_POINT_LIGHTS) {
    this.group.name = 'pointlight-pool-3d';
    this.maxLights = Math.max(1, Math.min(MAX_POOL_POINT_LIGHTS, Math.floor(maxLights)));

    const list: THREE.PointLight[] = [];
    for (let i = 0; i < this.maxLights; i++) {
      // Keep every pooled PointLight permanently `visible = true` and modulate `intensity` to 0
      // when inactive so Three.js NEVER recompiles lit material shaders mid-frame.
      const light = new THREE.PointLight(0xf59e0b, 0, POINT_LIGHT_DISTANCE_M, POINT_LIGHT_DECAY);
      light.castShadow = false;
      light.visible = true;
      light.name = `warehouse-point-${i}`;
      this.group.add(light);
      list.push(light);
    }
    this.lights = list;
    parent.add(this.group);
  }

  /** Number of pooled point lights currently active (`0..maxLights`). */
  activeCount(): number {
    return this.active;
  }

  update(
    vehicles: readonly Vehicle[],
    poses: ReadonlyMap<string, Pose>,
    nightFactor: number,
    opts?: PointLightPoolUpdateOptions,
  ): number {
    const isBrownout = Boolean(opts?.isBrownout);
    const baseIntensity =
      opts?.enabled === false ? 0 : computePointLightIntensity(nightFactor, isBrownout);
    if (baseIntensity <= 0.001) {
      this.clear();
      return 0;
    }

    const nowMs = opts?.nowMs ?? 0;
    const worldT = opts?.worldT;
    const reducedMotion = Boolean(opts?.reducedMotion);
    const myVid = opts?.myVid ?? null;

    let heroVeh: Vehicle | null = null;
    let heroPose: Pose | undefined;
    if (myVid) {
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i]!;
        if (v.id === myVid && !v.wheelPaused) {
          const p = poses.get(v.id);
          if (p) {
            heroVeh = v;
            heroPose = p;
          }
          break;
        }
      }
    }
    if (!heroVeh) {
      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i]!;
        if (v.wheelPaused) continue;
        const p = poses.get(v.id);
        if (p && (Math.abs(v.speedNow ?? 0) > 0.15 || v.state !== 'parked')) {
          heroVeh = v;
          heroPose = p;
          break;
        }
      }
    }

    const refX = heroPose ? heroPose.x : 0;
    const refY = heroPose ? heroPose.y : 0;
    let activeCount = 0;

    // Slot 0: Driven vehicle's rotating roof beacon (warm amber flash).
    const l0 = this.lights[0];
    if (l0) {
      if (heroVeh && heroPose) {
        const stunned = worldT !== undefined && worldT < (heroVeh.stunnedUntil ?? 0);
        const bxOff = modelOf(heroVeh.type) === 'agv' ? -0.3 : -0.22;
        const bx = heroPose.x + Math.cos(heroPose.a) * bxOff;
        const by = heroPose.y + Math.sin(heroPose.a) * bxOff;
        const pulse = reducedMotion ? 0.86 : 0.66 + 0.34 * Math.sin(nowMs * 0.0078);
        l0.position.set(bx * TILE_M, POINT_LIGHT_BEACON_Y_M, by * TILE_M);
        l0.color.setHex(stunned ? 0xef4444 : 0xf59e0b);
        l0.intensity = baseIntensity * pulse;
        activeCount++;
      } else {
        l0.intensity = 0;
      }
    }

    // Slot 1: Nearest active crisis strobe (crimson) OR busy/standby charger pad (amber / emerald).
    const l1 = this.lights[1];
    if (l1) {
      let placed = false;
      const crisisBays = opts?.crisisBays;
      if (crisisBays && crisisBays.length > 0) {
        let best = crisisBays[0]!;
        let bestDistSq = Infinity;
        for (let i = 0; i < crisisBays.length; i++) {
          const cb = crisisBays[i]!;
          const d2 = (cb.x - refX) * (cb.x - refX) + (cb.y - refY) * (cb.y - refY);
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            best = cb;
          }
        }
        const strobe = reducedMotion ? 0.85 : 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(nowMs * 0.014));
        l1.position.set((best.x + 0.5) * TILE_M, 2.85, (best.y + 0.5) * TILE_M);
        l1.color.setHex(best.kind === 'brownout' ? 0xf59e0b : 0xef4444);
        l1.intensity = baseIntensity * 0.92 * strobe;
        activeCount++;
        placed = true;
      }

      if (!placed && opts?.chargers && opts.chargers.length > 0) {
        let bestBusy: { x: number; y: number } | null = null;
        let bestBusyDistSq = Infinity;
        let bestStandby: { x: number; y: number } | null = null;
        let bestStandbyDistSq = Infinity;

        for (let i = 0; i < opts.chargers.length; i++) {
          const ch = opts.chargers[i]!;
          const cx = ch.x + 0.5;
          const cy = ch.y + 0.5;
          const d2 = (cx - refX) * (cx - refX) + (cy - refY) * (cy - refY);
          const busy = vehicles.some(
            (v) =>
              (v.state === 'charging' || Boolean(v.humanCharging)) &&
              Math.hypot(v.px - cx, v.py - cy) < 1.1,
          );
          if (busy) {
            if (d2 < bestBusyDistSq) {
              bestBusyDistSq = d2;
              bestBusy = ch;
            }
          } else if (d2 < bestStandbyDistSq) {
            bestStandbyDistSq = d2;
            bestStandby = ch;
          }
        }

        const chosen = bestBusy ?? bestStandby;
        if (chosen) {
          const isBusy = Boolean(bestBusy);
          const pulse = reducedMotion
            ? 0.82
            : 0.72 + 0.28 * Math.sin(nowMs * 0.0052 + 0.7);
          l1.position.set((chosen.x + 0.5) * TILE_M, 1.85, (chosen.y + 0.5) * TILE_M);
          l1.color.setHex(isBusy ? 0xfacc15 : 0x4ade80);
          l1.intensity = baseIntensity * (isBusy ? 0.85 : 0.55) * pulse;
          activeCount++;
          placed = true;
        }
      }

      if (!placed) {
        l1.intensity = 0;
      }
    }

    // Slot 2: Nearest moving rival vehicle's beacon.
    const l2 = this.lights[2];
    if (l2) {
      let bestRival: Vehicle | null = null;
      let bestRivalPose: Pose | undefined;
      let bestDistSq = Infinity;
      const excludeId = heroVeh?.id ?? myVid;

      for (let i = 0; i < vehicles.length; i++) {
        const v = vehicles[i]!;
        if (v.wheelPaused || v.id === excludeId) continue;
        const pose = poses.get(v.id);
        if (!pose) continue;
        const absSpeed = Math.abs(v.speedNow ?? 0);
        if (absSpeed <= 0.15 && v.state === 'parked') continue;

        const d2 = (pose.x - refX) * (pose.x - refX) + (pose.y - refY) * (pose.y - refY);
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestRival = v;
          bestRivalPose = pose;
        }
      }

      if (bestRival && bestRivalPose) {
        const stunned = worldT !== undefined && worldT < (bestRival.stunnedUntil ?? 0);
        const bxOff = modelOf(bestRival.type) === 'agv' ? -0.3 : -0.22;
        const bx = bestRivalPose.x + Math.cos(bestRivalPose.a) * bxOff;
        const by = bestRivalPose.y + Math.sin(bestRivalPose.a) * bxOff;
        const pulse = reducedMotion ? 0.76 : 0.6 + 0.4 * Math.sin(nowMs * 0.0074 + 2.1);
        l2.position.set(bx * TILE_M, POINT_LIGHT_BEACON_Y_M, by * TILE_M);
        l2.color.setHex(stunned ? 0xef4444 : 0xf59e0b);
        l2.intensity = baseIntensity * 0.74 * pulse;
        activeCount++;
      } else {
        l2.intensity = 0;
      }
    }

    this.active = activeCount;
    return activeCount;
  }

  clear(): void {
    this.active = 0;
    for (let i = 0; i < this.lights.length; i++) {
      const light = this.lights[i]!;
      light.intensity = 0;
    }
  }

  dispose(): void {
    this.clear();
    for (let i = 0; i < this.lights.length; i++) {
      this.lights[i]!.dispose();
    }
    this.group.parent?.remove(this.group);
  }
}

/**
 * Capped persistent shift rubber-wear accumulator (`MAX_SHIFT_WEAR = 420`) rendered cleanly at
 * `y = SKID_Y_M - 0.002` with `polygonOffset` so high-traffic intersections and bay corners
 * build up subtle low-alpha (`0.11–0.15`) tire rubber wear across a 3-minute Blitz shift.
 */
export class PersistentSkidBatch3D {
  readonly mesh: THREE.InstancedMesh;
  readonly cap: number;

  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private seen = new WeakSet<SkidMark>();
  private cursor = 0;
  private count = 0;

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly c = new THREE.Color();

  constructor(parent: THREE.Object3D, cap = MAX_SHIFT_WEAR) {
    this.cap = Math.max(1, cap);
    this.geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.mat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      side: THREE.DoubleSide,
    });
    patchInstanceAlphaMaterial(this.mat, 'ff-fx-persistent-skid-alpha');

    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, this.cap);
    this.mesh.name = 'persistent-shift-skids';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);
  }

  /** Number of persistent tire-wear segments currently stored (`0..cap`). */
  recordedCount(): number {
    return this.count;
  }

  /** Read per-instance alpha at ring slot `index` (for deterministic tests). */
  getInstanceAlpha(index: number): number {
    if (index < 0 || index >= this.count) return 0;
    return this.alphaAttr.getX(index);
  }

  /** Record any newly emitted strong braking/drift skid segments into the capped ring buffer. */
  update(skids: readonly SkidMark[]): number {
    let added = 0;
    for (let i = 0; i < skids.length; i++) {
      const sk = skids[i]!;
      if (this.seen.has(sk)) continue;
      this.seen.add(sk);

      // Record strong dark rubber braking/drift marks only (skip faint streaks and evaporating wet puddle tracks).
      if (sk.alpha < 0.2) continue;
      const [r, g, b] = parseColor(sk.color);
      if (Math.max(r, g, b) > 0.38) continue;

      const dx = (sk.x1 - sk.x0) * TILE_M;
      const dz = (sk.y1 - sk.y0) * TILE_M;
      const len = Math.hypot(dx, dz);
      if (!(len > 1e-3)) continue;

      const mx = (sk.x0 + sk.x1) * 0.5 * TILE_M;
      const mz = (sk.y0 + sk.y1) * 0.5 * TILE_M;
      const heading = Math.atan2(dz, dx);
      const wid = Math.max(0.035, sk.width * TILE_M * 1.06);

      const slot = this.cursor;
      this.cursor = (this.cursor + 1) % this.cap;
      if (this.count < this.cap) this.count++;

      this.p.set(mx, PERSISTENT_SKID_Y_M, mz);
      this.q.setFromAxisAngle(this.up, objectYaw(heading));
      this.s.set(len, 1, wid);
      this.m.compose(this.p, this.q, this.s);
      this.mesh.setMatrixAt(slot, this.m);

      this.mesh.setColorAt(slot, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
      const wearAlpha = 0.11 + clamp01((sk.alpha - 0.2) / 0.45) * 0.04;
      this.alphaAttr.setX(slot, wearAlpha);
      added++;
    }

    if (added > 0) {
      this.mesh.count = this.count;
      this.mesh.visible = this.count > 0;
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
    }
    return added;
  }

  /** Clear all accumulated rubber wear (e.g. on map/site rebuild or reducedMotion). */
  clearShiftWear(): void {
    this.cursor = 0;
    this.count = 0;
    this.seen = new WeakSet<SkidMark>();
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  clear(): void {
    this.clearShiftWear();
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}

export interface DriftBoostUpdateOptions {
  world?: World;
  worldT?: number;
}

/**
 * Lightweight GPU-instanced additive 3D cornering & speed FX:
 * - Rear-wheel slip-arc floor glow under vehicles undergoing high lateral cornering
 *   (`|yawRate| * |speed|` high or drifting)
 * - Sleek translucent twin velocity ribbons trailing behind boosting/drafting trucks
 *
 * Strictly zero clutter and completely disabled under `reducedMotion` or `!visualFx`.
 */
export class DriftBoostFx3D {
  readonly group = new THREE.Group();
  readonly driftMesh: THREE.InstancedMesh;
  readonly ribbonMesh: THREE.InstancedMesh;
  readonly driftTex: THREE.CanvasTexture | null;
  readonly ribbonTex: THREE.CanvasTexture | null;

  private readonly driftGeo: THREE.BufferGeometry;
  private readonly ribbonGeo: THREE.BufferGeometry;
  private readonly driftMat: THREE.MeshBasicMaterial;
  private readonly ribbonMat: THREE.MeshBasicMaterial;
  private readonly driftAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly ribbonAlphaAttr: THREE.InstancedBufferAttribute;
  private readonly driftCap: number;
  private readonly ribbonCap: number;
  private readonly prevAngles = new Map<string, number>();

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly c = new THREE.Color();

  constructor(parent: THREE.Object3D, driftCap = 64, ribbonCap = 128) {
    this.group.name = 'drift-boost-fx-3d';
    this.driftCap = Math.max(1, driftCap);
    this.ribbonCap = Math.max(2, ribbonCap);

    this.driftGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.driftAlphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.driftCap), 1);
    this.driftAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.driftGeo.setAttribute('instanceAlpha', this.driftAlphaAttr);

    this.driftTex = createDriftArcTexture();
    this.driftMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.driftTex,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });
    patchInstanceAlphaMaterial(this.driftMat, 'ff-fx-drift-arc-alpha');

    this.driftMesh = new THREE.InstancedMesh(this.driftGeo, this.driftMat, this.driftCap);
    this.driftMesh.name = 'drift-slip-arcs';
    this.driftMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.driftMesh.frustumCulled = false;
    this.driftMesh.renderOrder = 2;
    this.driftMesh.setColorAt(0, this.c.set(1, 1, 1));
    this.driftMesh.count = 0;
    this.driftMesh.visible = false;
    this.group.add(this.driftMesh);

    this.ribbonGeo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.ribbonAlphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.ribbonCap), 1);
    this.ribbonAlphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.ribbonGeo.setAttribute('instanceAlpha', this.ribbonAlphaAttr);

    this.ribbonTex = createVelocityRibbonTexture();
    this.ribbonMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: this.ribbonTex,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    patchInstanceAlphaMaterial(this.ribbonMat, 'ff-fx-boost-ribbon-alpha');

    this.ribbonMesh = new THREE.InstancedMesh(this.ribbonGeo, this.ribbonMat, this.ribbonCap);
    this.ribbonMesh.name = 'boost-velocity-ribbons';
    this.ribbonMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.ribbonMesh.frustumCulled = false;
    this.ribbonMesh.renderOrder = 3;
    this.ribbonMesh.setColorAt(0, this.c.set(1, 1, 1));
    this.ribbonMesh.count = 0;
    this.ribbonMesh.visible = false;
    this.group.add(this.ribbonMesh);

    parent.add(this.group);
  }

  driftCount(): number {
    return this.driftMesh.count;
  }

  ribbonCount(): number {
    return this.ribbonMesh.count;
  }

  update(
    vehicles: readonly Vehicle[],
    poses: ReadonlyMap<string, Pose>,
    dtMs: number,
    reducedMotion: boolean,
    opts?: DriftBoostUpdateOptions,
  ): void {
    if (reducedMotion) {
      this.clear();
      return;
    }

    const dtSec = Math.max(0.004, Math.min(0.1, (Number.isFinite(dtMs) ? dtMs : 16.67) / 1000));
    const worldT = opts?.worldT;
    let driftN = 0;
    let ribbonN = 0;

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i]!;
      if (v.wheelPaused) continue;
      const pose = poses.get(v.id);
      if (!pose) continue;

      const stunned = worldT !== undefined && worldT < (v.stunnedUntil ?? 0);
      const prevA = this.prevAngles.get(v.id);
      this.prevAngles.set(v.id, pose.a);
      if (stunned) continue;

      const speed = v.speedNow ?? 0;
      const absSpeed = Math.abs(speed);
      const yawRate = prevA !== undefined ? shortestAngleDelta(prevA, pose.a) / dtSec : 0;
      const cornerEnergy = Math.abs(yawRate) * absSpeed;

      const ext = v as Vehicle & { driftFactor?: number; drafting?: boolean };
      const explicitDrift =
        typeof ext.driftFactor === 'number' && Number.isFinite(ext.driftFactor)
          ? clamp01(ext.driftFactor)
          : 0;
      const simDriftCharge = clamp01(getVehicleDriftCharge(v));
      const hydroplaning = opts?.world ? isVehicleHydroplaning(opts.world, v) : false;
      const computedDrift = clamp01((cornerEnergy - 2.2) / 9.8);
      const driftIntensity = Math.max(
        computedDrift,
        explicitDrift,
        simDriftCharge,
        hydroplaning ? 0.85 : 0,
      );

      const ca = Math.cos(pose.a);
      const sa = Math.sin(pose.a);
      const rx = -sa; // right-hand lateral axis in grid plane
      const ry = ca;
      const surging = Boolean(worldT !== undefined && v.liftBoostUntil && worldT < v.liftBoostUntil);
      const boosting = Boolean(v.input?.boost) || surging || absSpeed > 4.6;
      const drafting =
        Boolean(ext.drafting) ||
        Boolean(opts?.world && v.human && absSpeed > 1.2 && isDraftingBehindTruck(opts.world, v));

      // 1. Rear-wheel slip-arc floor glow under high lateral cornering / drifting / hydroplaning.
      if (driftIntensity > 0.05 && absSpeed > 0.6 && driftN < this.driftCap) {
        const turnSign = yawRate === 0 ? 1 : yawRate > 0 ? 1 : -1;
        // Outside of the rear axle swings opposite the turn direction.
        const gx = pose.x - ca * 0.42 - rx * turnSign * 0.14;
        const gy = pose.y - sa * 0.42 - ry * turnSign * 0.14;
        const arcLen = (0.72 + driftIntensity * 0.48) * TILE_M;
        const arcWid = (0.58 + driftIntensity * 0.32) * TILE_M;

        this.p.set(gx * TILE_M, DRIFT_ARC_Y_M, gy * TILE_M);
        this.q.setFromAxisAngle(this.up, objectYaw(pose.a - turnSign * 0.22));
        this.s.set(arcLen, 1, arcWid);
        this.m.compose(this.p, this.q, this.s);
        this.driftMesh.setMatrixAt(driftN, this.m);

        const hex =
          hydroplaning || boosting
            ? '#38BDF8'
            : simDriftCharge >= DRIFT_BOOST_MIN_CHARGE || driftIntensity > 0.62
              ? '#FDE047'
              : '#F59E0B';
        const [r, g, b] = parseColor(hex);
        this.driftMesh.setColorAt(driftN, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
        this.driftAlphaAttr.setX(driftN, 0.14 + driftIntensity * 0.28);
        driftN++;
      }

      // 2. Twin translucent velocity wake ribbons trailing behind boosting / drafting trucks.
      if ((boosting || drafting) && absSpeed > 1.2 && ribbonN + 1 < this.ribbonCap) {
        const speedNorm = clamp01((absSpeed - 1.2) / 5.0);
        const dir = speed >= 0 ? 1 : -1;
        const travelHeading = dir > 0 ? pose.a : pose.a + Math.PI;
        const tCa = Math.cos(travelHeading);
        const tSa = Math.sin(travelHeading);
        const ribbonLenTiles = 0.68 + speedNorm * 1.15;
        const rearOffsetTiles = 0.46 + ribbonLenTiles * 0.5;
        const lateralTiles = 0.26;
        const ribbonHex = boosting ? (speedNorm > 0.72 ? '#FBBF24' : '#38BDF8') : '#7DD3FC';
        const ribbonAlpha = (boosting ? 0.24 : 0.16) + speedNorm * 0.2;
        const [r, g, b] = parseColor(ribbonHex);

        for (const side of [-1, 1]) {
          const gx = pose.x - tCa * rearOffsetTiles + rx * side * lateralTiles;
          const gy = pose.y - tSa * rearOffsetTiles + ry * side * lateralTiles;
          this.p.set(gx * TILE_M, BOOST_RIBBON_Y_M, gy * TILE_M);
          this.q.setFromAxisAngle(this.up, objectYaw(travelHeading));
          this.s.set(ribbonLenTiles * TILE_M, 1, 0.12 * TILE_M);
          this.m.compose(this.p, this.q, this.s);
          this.ribbonMesh.setMatrixAt(ribbonN, this.m);
          this.ribbonMesh.setColorAt(ribbonN, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
          this.ribbonAlphaAttr.setX(ribbonN, ribbonAlpha);
          ribbonN++;
        }
      }
    }

    if (this.prevAngles.size > vehicles.length + 16) {
      const alive = new Set(vehicles.map((v) => v.id));
      for (const id of this.prevAngles.keys()) {
        if (!alive.has(id)) this.prevAngles.delete(id);
      }
    }

    this.driftMesh.count = driftN;
    this.driftMesh.visible = driftN > 0;
    if (driftN > 0) {
      this.driftMesh.instanceMatrix.needsUpdate = true;
      if (this.driftMesh.instanceColor) this.driftMesh.instanceColor.needsUpdate = true;
      this.driftAlphaAttr.needsUpdate = true;
    }

    this.ribbonMesh.count = ribbonN;
    this.ribbonMesh.visible = ribbonN > 0;
    if (ribbonN > 0) {
      this.ribbonMesh.instanceMatrix.needsUpdate = true;
      if (this.ribbonMesh.instanceColor) this.ribbonMesh.instanceColor.needsUpdate = true;
      this.ribbonAlphaAttr.needsUpdate = true;
    }
  }

  refreshTextures(): void {
    if (this.driftTex) this.driftTex.needsUpdate = true;
    if (this.ribbonTex) this.ribbonTex.needsUpdate = true;
  }

  clear(): void {
    this.prevAngles.clear();
    this.driftMesh.count = 0;
    this.driftMesh.visible = false;
    this.ribbonMesh.count = 0;
    this.ribbonMesh.visible = false;
  }

  dispose(): void {
    this.clear();
    this.driftMesh.parent?.remove(this.driftMesh);
    this.ribbonMesh.parent?.remove(this.ribbonMesh);
    this.group.parent?.remove(this.group);
    this.driftGeo.dispose();
    this.ribbonGeo.dispose();
    this.driftTex?.dispose();
    this.ribbonTex?.dispose();
    this.driftMat.dispose();
    this.ribbonMat.dispose();
    this.driftMesh.dispose();
    this.ribbonMesh.dispose();
  }
}

function ambientHash(a: number, b: number, salt: number): number {
  let h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263) + Math.imul(salt | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const SITE_AMBIENT_INTERVAL_MS: Readonly<Record<BaseSiteId, number>> = {
  'den-1': 280,
  'slc-2': 240,
  'phx-3': 260,
  'abq-4': 230,
};

const SITE_AMBIENT_SALT: Readonly<Record<BaseSiteId, number>> = {
  'den-1': 11,
  'slc-2': 29,
  'phx-3': 47,
  'abq-4': 73,
};

/**
 * Pure, deterministic site-character ambient micro-particle emitter:
 * - **Cold-zone frost mist** (`#E0F2FE` / `#BAE6FD`) drifting low across `cold` areas (and DEN-1)
 * - **SLC-2 greenhouse pollen motes** (`#BEF264` / `#FEF08A`) floating softly through aisles
 * - **PHX-3 cleanroom laminar air shimmer** (`#7DD3FC` / `#E0F2FE`) descending smoothly overhead
 * - **ABQ-4 warm kiln embers** (`#FB923C` / `#FDE68A`) rising gently in warm desert drafts
 *
 * Accepts either a mutable `Particle[]` array or a `ParticleSystem` sink. Emits strictly `0`
 * particles whenever `reducedMotion === true` or `dtMs <= 0`. Returns count emitted.
 */
export function emitSiteAmbientParticles(
  particles: AmbientParticleTarget,
  map: AmbientMapLike,
  siteId: string | undefined,
  nowMs: number,
  dtMs: number,
  reducedMotion: boolean,
): number {
  if (
    reducedMotion ||
    !Number.isFinite(nowMs) ||
    !Number.isFinite(dtMs) ||
    dtMs <= 0 ||
    map.w <= 2 ||
    map.h <= 2
  ) {
    return 0;
  }

  const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId).id);
  const intervalMs = SITE_AMBIENT_INTERVAL_MS[baseSite];
  const salt = SITE_AMBIENT_SALT[baseSite];
  const stepDt = Math.min(100, dtMs);

  const prevBucket = Math.floor((nowMs - stepDt) / intervalMs);
  const currBucket = Math.floor(nowMs / intervalMs);
  const toEmit = Math.min(4, Math.max(0, currBucket - prevBucket));
  if (toEmit <= 0) return 0;

  const coldAreas = map.areas ? map.areas.filter((a) => a.kind === 'cold' && a.w > 0 && a.h > 0) : [];
  let emitted = 0;

  for (let k = 1; k <= toEmit; k++) {
    const bucket = prevBucket + k;
    const u1 = ambientHash(bucket, salt, 1);
    const u2 = ambientHash(bucket, salt, 2);
    const u3 = ambientHash(bucket, salt, 3);
    const u4 = ambientHash(bucket, salt, 4);

    let px = 1.5 + u1 * Math.max(0.5, map.w - 3);
    let py = 1.5 + u2 * Math.max(0.5, map.h - 3);
    let particle: Particle;

    const emitColdFrost =
      coldAreas.length > 0 && (baseSite === 'den-1' || u4 < 0.32);

    if (emitColdFrost) {
      const area = coldAreas[Math.floor(u3 * coldAreas.length) % coldAreas.length]!;
      px = area.x + 0.25 + u1 * Math.max(0.2, area.w - 0.5);
      py = area.y + 0.25 + u2 * Math.max(0.2, area.h - 0.5);
      particle = {
        kind: 'puff',
        x: px,
        y: py,
        z: 0.16 + u3 * 0.72,
        vx: (u1 - 0.5) * 0.32,
        vy: (u2 - 0.5) * 0.32,
        vz: 0.10 + u4 * 0.16,
        gravity: -0.04,
        size: 0.068 + u3 * 0.055,
        ageMs: 0,
        lifeMs: 1350 + u4 * 850,
        color: u4 < 0.5 ? '#E0F2FE' : '#BAE6FD',
        alpha: 0.28,
      };
    } else if (baseSite === 'slc-2') {
      // Greenhouse golden-green pollen motes drifting softly in warm sunlight.
      particle = {
        kind: 'puff',
        x: px,
        y: py,
        z: 0.65 + u3 * 1.75,
        vx: (u1 - 0.5) * 0.40,
        vy: (u2 - 0.5) * 0.40,
        vz: 0.05 + (u4 - 0.35) * 0.16,
        gravity: 0.02,
        size: 0.036 + u3 * 0.024,
        ageMs: 0,
        lifeMs: 1800 + u4 * 1100,
        color: u4 < 0.55 ? '#BEF264' : '#FEF08A',
        alpha: 0.34,
      };
    } else if (baseSite === 'phx-3') {
      // Cleanroom laminar air shimmer motes drifting smoothly downward & across aisles.
      particle = {
        kind: 'spark',
        x: px,
        y: py,
        z: 1.25 + u3 * 1.85,
        vx: 0.22 + u1 * 0.32,
        vy: (u2 - 0.5) * 0.18,
        vz: -0.18 - u4 * 0.14,
        gravity: -0.02,
        size: 0.032 + u3 * 0.020,
        ageMs: 0,
        lifeMs: 1200 + u4 * 750,
        color: u4 < 0.5 ? '#7DD3FC' : '#E0F2FE',
        alpha: 0.26,
      };
    } else if (baseSite === 'abq-4') {
      // Warm desert kiln embers rising gently in terracotta updrafts.
      particle = {
        kind: 'spark',
        x: px,
        y: py,
        z: 0.35 + u3 * 1.35,
        vx: (u1 - 0.5) * 0.34,
        vy: (u2 - 0.5) * 0.34,
        vz: 0.32 + u4 * 0.34,
        gravity: 0.08,
        size: 0.034 + u3 * 0.024,
        ageMs: 0,
        lifeMs: 1300 + u4 * 850,
        color: u4 < 0.55 ? '#FB923C' : '#FDE68A',
        alpha: 0.40,
      };
    } else {
      // DEN-1 fallback when map has no cold zone: subtle high-bay concrete dust mote.
      particle = {
        kind: 'dust',
        x: px,
        y: py,
        z: 0.55 + u3 * 1.4,
        vx: (u1 - 0.5) * 0.28,
        vy: (u2 - 0.5) * 0.28,
        vz: 0.04 + (u4 - 0.5) * 0.1,
        gravity: -0.02,
        size: 0.042 + u3 * 0.028,
        ageMs: 0,
        lifeMs: 1500 + u4 * 900,
        color: '#E2E8F0',
        alpha: 0.22,
      };
    }

    if (Array.isArray(particles)) {
      if (particles.length >= MAX_PARTICLES) break;
      particles.push(particle);
      emitted++;
    } else {
      const heading = Math.atan2(particle.vy, particle.vx);
      particles.emitBoostDust(particle.x, particle.y, heading, {
        count: 1,
        color: particle.color,
        intensity: 0.28,
      });
      emitted++;
    }
  }

  return emitted;
}

/**
 * GPU-instanced glossy wet-tire sheen tracks (`WetTireTrailBatch3D`):
 * Tracks per-vehicle tire wetness when rolling over a spill hazard and stamps paired left/right
 * low-roughness wet specular floor tracks that smoothly evaporate over ~7.5 s.
 */
interface WetTrailEntry {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  ageMs: number;
  lifeMs: number;
  baseAlpha: number;
  hex: string;
}

export class WetTireTrailBatch3D {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;

  private readonly geo: THREE.BufferGeometry;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly cap: number;
  private readonly entries: WetTrailEntry[] = [];
  private readonly wetness = new Map<string, number>();
  private readonly lastPos = new Map<string, { x: number; y: number }>();

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly p = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly c = new THREE.Color();

  constructor(parent: THREE.Object3D, cap = MAX_WET_TIRE_TRAILS) {
    this.cap = Math.max(2, cap);
    this.geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.08,
      metalness: 0.22,
      envMapIntensity: 1.75,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    });
    patchInstanceAlphaMaterial(this.material, 'ff-fx-wet-trail-std');

    this.mesh = new THREE.InstancedMesh(this.geo, this.material, this.cap);
    this.mesh.name = 'wet-tire-trails';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
    this.mesh.setColorAt(0, this.c.set(1, 1, 1));
    this.mesh.count = 0;
    this.mesh.visible = false;
    parent.add(this.mesh);
  }

  activeCount(): number {
    return this.entries.length;
  }

  update(
    vehicles: readonly Vehicle[],
    poses: ReadonlyMap<string, Pose>,
    hazards: ReadonlyArray<{ x: number; y: number }> | undefined,
    siteId: string | undefined,
    dtMs: number,
    reducedMotion: boolean,
  ): void {
    if (reducedMotion) {
      this.clear();
      return;
    }
    const stepMs = Math.max(0, Math.min(200, Number.isFinite(dtMs) ? dtMs : 16.67));

    // Age and evaporate existing wet tracks.
    let write = 0;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      e.ageMs += stepMs;
      if (e.ageMs < e.lifeMs) this.entries[write++] = e;
    }
    this.entries.length = write;

    const baseSite = getCanonicalBaseSiteId(getSiteTheme(siteId ?? 'den-1').id);
    const sheenHex =
      baseSite === 'phx-3'
        ? '#0e7490'
        : baseSite === 'slc-2'
          ? '#115e59'
          : baseSite === 'abq-4'
            ? '#7c2d12'
            : '#334155';

    // Soak tires on puddle contact and emit glossy left/right track pairs while drying out.
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i]!;
      const pose = poses.get(v.id);
      if (!pose) continue;

      let wet = this.wetness.get(v.id) ?? 0;
      if (hazards && hazards.length > 0) {
        for (let h = 0; h < hazards.length; h++) {
          const hz = hazards[h]!;
          const dx = pose.x - (hz.x + 0.5);
          const dy = pose.y - (hz.y + 0.5);
          if (dx * dx + dy * dy < 0.72) {
            wet = 1;
            break;
          }
        }
      }

      const prev = this.lastPos.get(v.id);
      if (prev) {
        const dist = Math.hypot(pose.x - prev.x, pose.y - prev.y);
        if (wet > 0.06 && dist >= 0.14 && dist <= 2.2) {
          const rx = -Math.sin(pose.a) * 0.21;
          const ry = Math.cos(pose.a) * 0.21;
          const alpha = 0.12 + wet * 0.32;
          for (const side of [-1, 1]) {
            if (this.entries.length >= this.cap) this.entries.shift();
            this.entries.push({
              x0: prev.x + rx * side,
              y0: prev.y + ry * side,
              x1: pose.x + rx * side,
              y1: pose.y + ry * side,
              ageMs: 0,
              lifeMs: WET_TRAIL_EVAP_MS,
              baseAlpha: alpha,
              hex: sheenHex,
            });
          }
          wet = Math.max(0, wet - dist * 0.11);
          this.lastPos.set(v.id, { x: pose.x, y: pose.y });
        } else if (dist >= 0.14) {
          this.lastPos.set(v.id, { x: pose.x, y: pose.y });
        }
      } else {
        this.lastPos.set(v.id, { x: pose.x, y: pose.y });
      }

      wet = Math.max(0, wet - (stepMs / 1000) * 0.04);
      if (wet > 0.01) this.wetness.set(v.id, wet);
      else this.wetness.delete(v.id);
    }

    // Upload active wet trail segments.
    const count = Math.min(this.cap, this.entries.length);
    for (let i = 0; i < count; i++) {
      const e = this.entries[i]!;
      const life = 1 - e.ageMs / Math.max(1, e.lifeMs);
      const alpha = clamp01(e.baseAlpha * life * life);
      const dx = (e.x1 - e.x0) * TILE_M;
      const dz = (e.y1 - e.y0) * TILE_M;
      const len = Math.max(0.08, Math.hypot(dx, dz));
      const ang = Math.atan2(dz, dx);
      this.p.set(((e.x0 + e.x1) * 0.5) * TILE_M, WET_TRAIL_Y_M, ((e.y0 + e.y1) * 0.5) * TILE_M);
      this.q.setFromAxisAngle(this.up, objectYaw(ang));
      this.s.set(len + 0.06, 1, 0.11 * TILE_M);
      this.m.compose(this.p, this.q, this.s);
      this.mesh.setMatrixAt(i, this.m);
      const [r, g, b] = parseColor(e.hex);
      this.mesh.setColorAt(i, this.c.setRGB(r, g, b, THREE.SRGBColorSpace));
      this.alphaAttr.setX(i, alpha);
    }

    this.mesh.count = count;
    this.mesh.visible = count > 0;
    if (count > 0) {
      this.mesh.instanceMatrix.needsUpdate = true;
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
    }
  }

  clear(): void {
    this.entries.length = 0;
    this.wetness.clear();
    this.lastPos.clear();
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.clear();
    this.mesh.parent?.remove(this.mesh);
    this.geo.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}

/**
 * Unified GPU-instanced 3D effects layer combining particles, transient & persistent shift tyre
 * skids, glossy evaporating wet-tire trails, floor headlight beams, rotating amber beacon /
 * charger floor glow halos, drift slip-arcs & boost velocity ribbons, pooled 3D rack-illuminating
 * spotlights, and dynamic bounce point lights.
 */
export class Fx3DLayer {
  readonly group = new THREE.Group();
  readonly particles: ParticleBatch3D;
  readonly skids: SkidDecalBatch3D;
  readonly persistentSkids: PersistentSkidBatch3D;
  readonly wetTrails: WetTireTrailBatch3D;
  readonly headlights: HeadlightBatch3D;
  readonly beacons: BeaconGlowBatch3D;
  readonly driftBoost: DriftBoostFx3D;
  readonly spotlights: SpotLightPool3D;
  readonly pointLights: PointLightPool3D;
  private readonly rigExhaustPuffs: Particle[] = [];
  private rigExhaustEmitAccMs = 0;
  private rigExhaustSeq = 0;

  constructor(scene?: THREE.Scene) {
    this.group.name = 'fx-3d-layer';
    this.particles = new ParticleBatch3D(this.group, MAX_PARTICLES);
    this.skids = new SkidDecalBatch3D(this.group, MAX_SKIDS);
    this.persistentSkids = new PersistentSkidBatch3D(this.group, MAX_SHIFT_WEAR);
    this.wetTrails = new WetTireTrailBatch3D(this.group, MAX_WET_TIRE_TRAILS);
    this.headlights = new HeadlightBatch3D(this.group, 128);
    this.beacons = new BeaconGlowBatch3D(this.group, 256);
    this.driftBoost = new DriftBoostFx3D(this.group, 64, 128);
    this.spotlights = new SpotLightPool3D(this.group, MAX_POOL_SPOTLIGHTS);
    this.pointLights = new PointLightPool3D(this.group, MAX_POOL_POINT_LIGHTS);
    scene?.add(this.group);
  }

  /** Clear persistent shift rubber-wear, wet-trail & diesel exhaust accumulation (e.g. on map/site rebuild). */
  clearShiftWear(): void {
    this.persistentSkids.clearShiftWear();
    this.wetTrails.clear();
    this.rigExhaustPuffs.length = 0;
  }

  /** Mark procedural canvas textures dirty after a WebGL context restore. */
  refreshTextures(): void {
    const hlMat = this.headlights.mesh.material as THREE.MeshBasicMaterial;
    if (hlMat.map) hlMat.map.needsUpdate = true;
    const bcMat = this.beacons.mesh.material as THREE.MeshBasicMaterial;
    if (bcMat.map) bcMat.map.needsUpdate = true;
    if (this.beacons.radialTex) this.beacons.radialTex.needsUpdate = true;
    this.particles.refreshTextures();
    this.driftBoost.refreshTextures();
  }

  update(
    particles: readonly Particle[],
    skids: readonly SkidMark[],
    vehicles: readonly Vehicle[],
    poses: ReadonlyMap<string, Pose>,
    nightFactor: number,
    reducedMotion: boolean,
    opts?: Fx3DUpdateOptions,
  ): void {
    const nf = clamp01(nightFactor);
    const worldT = opts?.worldT;
    const nowMs = opts?.nowMs ?? 0;
    const dtMs = opts?.dtMs ?? 16.67;

    if (reducedMotion) {
      this.rigExhaustPuffs.length = 0;
      this.particles.clear();
      this.skids.clear();
      this.persistentSkids.clearShiftWear();
      this.wetTrails.clear();
      this.driftBoost.clear();
    } else {
      this.stepSemiExhaust(opts?.rigExhausts, dtMs);
      this.particles.setHemisphereLighting(opts?.sunColorHex ?? 0xfff7e6, nf);
      this.particles.update(particles, opts?.camera, this.rigExhaustPuffs);
      this.skids.update(skids);
      this.persistentSkids.update(skids);
      this.wetTrails.update(
        vehicles,
        poses,
        opts?.world?.hazards ?? opts?.world?.spills,
        opts?.siteId,
        dtMs,
        false,
      );
      this.driftBoost.update(vehicles, poses, dtMs, false, { world: opts?.world, worldT });
    }

    const baseBeamAlpha =
      opts?.headlightOpacityOverride !== undefined
        ? clamp01(opts.headlightOpacityOverride)
        : computeHeadlightOpacity(nf);

    this.headlights.begin();
    this.beacons.setReducedMotion(reducedMotion);
    this.beacons.begin();

    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i]!;
      if (v.wheelPaused) continue;
      const pose = poses.get(v.id);
      if (!pose) continue;

      const speed = v.speedNow ?? 0;
      const absSpeed = Math.abs(speed);
      const stunned = worldT !== undefined && worldT < (v.stunnedUntil ?? 0);
      const charging = v.state === 'charging' || Boolean(v.humanCharging);

      // Headlight wedge: full beam when moving (matching 2D `vehicles.ts`), gentle idle pool in twilight.
      if (!stunned) {
        if (absSpeed > 0.25) {
          const dir = speed >= 0 ? 1 : -1;
          const beamHeading = dir > 0 ? pose.a : pose.a + Math.PI;
          const beamHex = dir > 0 ? '#FEF3C7' : '#E2E8F0';
          const lenTiles = dir > 0 ? 1.85 + nf * 0.45 : 1.3;
          const widTiles = dir > 0 ? 1.25 + nf * 0.2 : 0.95;
          this.headlights.add(pose.x, pose.y, beamHeading, lenTiles, widTiles, 0.46, beamHex, baseBeamAlpha);
        } else if (nf >= 0.35 && v.state !== 'parked') {
          this.headlights.add(pose.x, pose.y, pose.a, 1.35, 1.0, 0.46, '#FEF3C7', baseBeamAlpha * 0.48);
        }
      }

      // Beacon floor glow halo under active / moving / picking forklifts (rotating dual-cone sweep when active).
      const beaconActive =
        absSpeed > 0.2 ||
        v.state === 'picking' ||
        v.state === 'dropping' ||
        Boolean(v.input?.boost) ||
        (nf >= 0.3 && v.state !== 'parked');
      if (beaconActive) {
        // Gentle phase-offset pulse + rotating dual-cone sweep per vehicle (calm radial halo under reducedMotion).
        const pulse = reducedMotion ? 0.72 : 0.56 + 0.44 * Math.sin(nowMs / 240 + i * 1.37);
        const beaconAlpha = (0.08 + nf * 0.28) * pulse;
        const model = modelOf(v.type);
        const bxOff = model === 'agv' ? -0.3 : -0.22;
        const bx = pose.x + Math.cos(pose.a) * bxOff;
        const by = pose.y + Math.sin(pose.a) * bxOff;
        const col = stunned ? '#F97316' : '#F59E0B';
        const sweepYaw = reducedMotion ? 0 : nowMs * 0.0048 + i * 1.37;
        this.beacons.add(bx, by, 1.25 + nf * 0.25, col, beaconAlpha, sweepYaw, true);
      }

      // Charging forklift halo right around the active charging bay (calm radial disc).
      if (charging) {
        const pulse = reducedMotion ? 0.78 : 0.68 + 0.32 * Math.sin(nowMs / 320 + i);
        const chargeAlpha = (0.14 + nf * 0.3) * pulse;
        this.beacons.add(pose.x, pose.y, 1.55, '#4ADE80', chargeAlpha, 0, false);
      }
    }

    // Optional map charger pads: warm amber/emerald calm radial glow on busy pads, subtle green standby glow in twilight.
    const chargers = opts?.chargers;
    if (chargers) {
      for (let i = 0; i < chargers.length; i++) {
        const ch = chargers[i]!;
        const busy = vehicles.some(
          (v) =>
            (v.state === 'charging' || v.humanCharging) &&
            Math.hypot(v.px - (ch.x + 0.5), v.py - (ch.y + 0.5)) < 0.9,
        );
        if (busy) {
          const pulse = reducedMotion ? 0.8 : 0.7 + 0.3 * Math.sin(nowMs / 280 + i * 0.9);
          this.beacons.add(ch.x + 0.5, ch.y + 0.84, 1.35, '#FACC15', (0.16 + nf * 0.32) * pulse, 0, false);
        } else if (nf > 0.2) {
          this.beacons.add(ch.x + 0.5, ch.y + 0.84, 0.95, '#34D399', (nf - 0.2) * 0.22, 0, false);
        }
      }
    }

    this.headlights.end();
    this.beacons.end();
    this.spotlights.update(vehicles, poses, nf, opts?.myVid, {
      worldT,
      enabled: opts?.spotLightsEnabled,
    });
    this.pointLights.update(vehicles, poses, nf, {
      myVid: opts?.myVid,
      chargers,
      crisisBays: opts?.crisisBays,
      isBrownout: opts?.isBrownout,
      nowMs,
      worldT,
      reducedMotion,
      enabled: opts?.pointLightsEnabled ?? opts?.spotLightsEnabled,
    });
  }

  private stepSemiExhaust(rigs: readonly SemiExhaustSource[] | undefined, dtMs: number): void {
    const stepMs = Math.max(0, Math.min(100, Number.isFinite(dtMs) ? dtMs : 16.67));
    const dtSec = stepMs * 0.001;
    let write = 0;
    for (let i = 0; i < this.rigExhaustPuffs.length; i++) {
      const p = this.rigExhaustPuffs[i]!;
      p.ageMs += stepMs;
      if (p.ageMs >= p.lifeMs) continue;
      p.x += p.vx * dtSec;
      p.y += p.vy * dtSec;
      p.z += p.vz * dtSec;
      p.vz = Math.min(1.6, p.vz + p.gravity * dtSec);
      this.rigExhaustPuffs[write++] = p;
    }
    this.rigExhaustPuffs.length = write;

    if (!rigs || rigs.length === 0) return;
    this.rigExhaustEmitAccMs += stepMs;
    if (this.rigExhaustEmitAccMs < 240) return;
    this.rigExhaustEmitAccMs = 0;

    const stackTopY = 31.6 * M_PER_PX;
    for (let i = 0; i < rigs.length; i++) {
      const r = rigs[i]!;
      if (this.rigExhaustPuffs.length >= 44) break;
      const seq = ++this.rigExhaustSeq;
      const side = seq % 2 === 0 ? -0.62 : 0.62;
      // Align directly with chrome stack tips (cabRearU - 0.08 = 3.14 tiles from dock face).
      const sx = r.dockX + r.dir * (3.14 + r.dx);
      const sy = r.cy + side;
      const activeBoost = r.active ? 1.4 : 0.8;
      this.rigExhaustPuffs.push({
        kind: 'exhaust',
        x: sx,
        y: sy,
        z: stackTopY,
        vx: -r.dir * (0.28 + ((seq * 13) % 7) * 0.04),
        vy: (((seq * 17) % 9) - 4) * 0.04,
        vz: 0.72 * activeBoost,
        gravity: 0.25,
        size: r.active ? 0.14 : 0.10,
        ageMs: 0,
        lifeMs: r.active ? 1350 : 1100,
        color: r.active ? '#94A3B8' : '#CBD5E1',
        alpha: r.active ? 0.30 : 0.18,
      });
    }
  }

  dispose(): void {
    this.rigExhaustPuffs.length = 0;
    this.particles.dispose();
    this.skids.dispose();
    this.persistentSkids.dispose();
    this.wetTrails.dispose();
    this.headlights.dispose();
    this.beacons.dispose();
    this.driftBoost.dispose();
    this.spotlights.dispose();
    this.pointLights.dispose();
    this.group.parent?.remove(this.group);
  }
}
