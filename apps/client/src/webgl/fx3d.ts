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
import { getSiteTheme, type Vehicle, type WorldMap } from '@warehouse/sim';
import { objectYaw } from '../fpv/cabMath.js';
import { parseColor } from '../fpv/boxSink.js';
import { TILE_M } from '../render/liftGeometry.js';
import type { Pose } from '../render/motion.js';
import { MAX_PARTICLES, MAX_SKIDS, type ParticleSystem } from '../render/particles.js';
import type { Particle, SkidMark } from '../render/types.js';
import { modelOf } from '../render/vehicles.js';

export const SKID_Y_M = 0.008;
export const HEADLIGHT_Y_M = 0.015;
export const BEACON_GLOW_Y_M = 0.016;
export const MAX_POOL_SPOTLIGHTS = 3;
export const SPOTLIGHT_MIN_NIGHT_FACTOR = 0.05;
export const SPOTLIGHT_MAX_INTENSITY = 28;

export interface Fx3DUpdateOptions {
  /** Map charger pad coordinates (tiles) so busy chargers emit warm floor glow halos. */
  chargers?: readonly { x: number; y: number }[];
  /** Frame timestamp (ms) used for beacon sweep rotation & pulse (steady under `reducedMotion`). */
  nowMs?: number;
  /** Optional world time (game-min) for stun gating on moving headlights & spotlights. */
  worldT?: number;
  /** Optional explicit headlight opacity override (e.g. crisp beams in dark trials). */
  headlightOpacityOverride?: number;
  /** Hero forklift vehicle id prioritized for slot 0 of `SpotLightPool3D`. */
  myVid?: string | null;
  /** Optional explicit toggle for `SpotLightPool3D` (defaults to `true`). */
  spotLightsEnabled?: boolean;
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

/** Patch a `MeshBasicMaterial` to read per-instance float `instanceAlpha`. */
function patchInstanceAlphaMaterial(mat: THREE.MeshBasicMaterial, cacheKey: string): void {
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

/**
 * GPU-instanced 3D particle batch (octahedron particles with per-instance colour & alpha).
 * Matches `ParticleSystem` snapshots (`MAX_PARTICLES` cap).
 */
export class ParticleBatch3D {
  readonly mesh: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly alphaAttr: THREE.InstancedBufferAttribute;
  private readonly cap: number;

  private readonly m = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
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
  }

  update(particles: readonly Particle[]): void {
    let n = 0;
    const limit = Math.min(particles.length, this.cap);
    for (let i = 0; i < limit; i++) {
      const pt = particles[i]!;
      const life = Math.max(1, pt.lifeMs);
      const u = clamp01(pt.ageMs / life);
      const fade = (1 - u) * (1 - u * 0.35);
      const a = clamp01(pt.alpha * fade);
      if (a <= 0.005) continue;

      const diam = Math.max(0.03, pt.size * TILE_M * 2);
      this.p.set(pt.x * TILE_M, Math.max(0.03, pt.z), pt.y * TILE_M);

      if (pt.kind === 'confetti') {
        const spin = pt.ageMs * 0.009 + i * 0.7;
        this.e.set(spin * 0.8, spin, spin * 0.45);
        this.q.setFromEuler(this.e);
        this.s.set(diam * 1.15, diam * 0.32, diam * 0.85);
      } else if (pt.kind === 'spark') {
        const yaw = objectYaw(Math.atan2(pt.vy, pt.vx));
        this.e.set(0, yaw, 0);
        this.q.setFromEuler(this.e);
        this.s.set(diam * 1.35, diam * 0.72, diam * 0.72);
      } else {
        // Dust, exhaust, puff, splash: soft volumetric octahedron rotating gently.
        const spin = pt.ageMs * 0.002 + i * 1.1;
        this.e.set(spin * 0.4, spin, 0);
        this.q.setFromEuler(this.e);
        const swell = pt.kind === 'dust' || pt.kind === 'exhaust' || pt.kind === 'puff' ? 1 + u * 0.35 : 1;
        this.s.set(diam * swell, diam * swell * 0.82, diam * swell);
      }

      this.m.compose(this.p, this.q, this.s);
      this.mesh.setMatrixAt(n, this.m);
      const [r, g, b] = parseColor(pt.color);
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
 * Zero shadow maps (`castShadow = false`) and strictly disabled (`visible = false`, `intensity = 0`)
 * during bright midday (`nightFactor <= 0.05`) for zero daytime GPU overhead.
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
      light.visible = false;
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
        light.visible = true;
      } else {
        light.intensity = 0;
        light.visible = false;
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
      light.visible = false;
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
 * Unified GPU-instanced 3D effects layer combining particles, tyre skids, floor headlight beams,
 * rotating amber beacon / charger floor glow halos, and pooled 3D rack-illuminating spotlights.
 */
export class Fx3DLayer {
  readonly group = new THREE.Group();
  readonly particles: ParticleBatch3D;
  readonly skids: SkidDecalBatch3D;
  readonly headlights: HeadlightBatch3D;
  readonly beacons: BeaconGlowBatch3D;
  readonly spotlights: SpotLightPool3D;

  constructor(scene?: THREE.Scene) {
    this.group.name = 'fx-3d-layer';
    this.particles = new ParticleBatch3D(this.group, MAX_PARTICLES);
    this.skids = new SkidDecalBatch3D(this.group, MAX_SKIDS);
    this.headlights = new HeadlightBatch3D(this.group, 128);
    this.beacons = new BeaconGlowBatch3D(this.group, 256);
    this.spotlights = new SpotLightPool3D(this.group, MAX_POOL_SPOTLIGHTS);
    scene?.add(this.group);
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

    if (reducedMotion) {
      this.particles.clear();
      this.skids.clear();
    } else {
      this.particles.update(particles);
      this.skids.update(skids);
    }

    const baseBeamAlpha =
      opts?.headlightOpacityOverride !== undefined
        ? clamp01(opts.headlightOpacityOverride)
        : computeHeadlightOpacity(nf);
    const worldT = opts?.worldT;
    const nowMs = opts?.nowMs ?? 0;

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
  }

  dispose(): void {
    this.particles.dispose();
    this.skids.dispose();
    this.headlights.dispose();
    this.beacons.dispose();
    this.spotlights.dispose();
    this.group.parent?.remove(this.group);
  }
}
