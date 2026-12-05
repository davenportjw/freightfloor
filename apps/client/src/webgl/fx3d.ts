/**
 * GPU-instanced 3D visual effects layer shared by unified Iso + Cab WebGL rendering:
 * - `ParticleBatch3D`: instanced octahedron particles (dust, sparks, confetti, exhaust, splash)
 *   with per-instance colour & lifetime-faded alpha matching `ParticleSystem`.
 * - `SkidDecalBatch3D`: floor-aligned faded dark tyre skid strips at `y = 0.008` with
 *   polygonOffset and per-instance alpha.
 * - `HeadlightBatch3D`: soft additive radial-gradient wedge beams projected ahead of moving
 *   forklifts, scaling cleanly from `0.08` in daylight up to `0.36` at late-shift twilight
 *   (and brighter in dark trials).
 * - `BeaconGlowBatch3D`: soft additive floor halos under pulsing amber forklift beacons and
 *   active / busy chargers.
 *
 * Zero external assets (all soft textures are generated once on tiny offscreen canvases) and
 * zero per-frame object allocations.
 */
import * as THREE from 'three';
import type { Vehicle } from '@warehouse/sim';
import { objectYaw } from '../fpv/cabMath.js';
import { parseColor } from '../fpv/boxSink.js';
import { TILE_M } from '../render/liftGeometry.js';
import type { Pose } from '../render/motion.js';
import { MAX_PARTICLES, MAX_SKIDS } from '../render/particles.js';
import type { Particle, SkidMark } from '../render/types.js';
import { modelOf } from '../render/vehicles.js';

export const SKID_Y_M = 0.008;
export const HEADLIGHT_Y_M = 0.015;
export const BEACON_GLOW_Y_M = 0.016;

export interface Fx3DUpdateOptions {
  /** Map charger pad coordinates (tiles) so busy chargers emit warm floor glow halos. */
  chargers?: readonly { x: number; y: number }[];
  /** Frame timestamp (ms) used for gentle beacon pulse (steady when `reducedMotion` is true). */
  nowMs?: number;
  /** Optional world time (game-min) for stun gating on moving headlights. */
  worldT?: number;
  /** Optional explicit headlight opacity override (e.g. crisp beams in dark trials). */
  headlightOpacityOverride?: number;
}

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

/** Procedural 64×64 smooth radial floor glow disc for amber beacons and charger halos. */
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
 * GPU-instanced additive radial floor glow halos under pulsing amber forklift beacons
 * and busy / active charging pads.
 */
export class BeaconGlowBatch3D {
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
  private readonly c = new THREE.Color();
  private n = 0;

  constructor(parent: THREE.Object3D, cap = 256) {
    this.cap = Math.max(1, cap);
    this.geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.alphaAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('instanceAlpha', this.alphaAttr);

    this.tex = createRadialGlowTexture();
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
    patchInstanceAlphaMaterial(this.mat, 'ff-fx-beacon-alpha');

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

  add(gx: number, gy: number, diameterTiles: number, hex: string, alpha: number): void {
    if (this.n >= this.cap || alpha <= 0.005) return;
    const dM = diameterTiles * TILE_M;
    this.p.set(gx * TILE_M, BEACON_GLOW_Y_M, gy * TILE_M);
    this.s.set(dM, 1, dM);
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
 * Unified GPU-instanced 3D effects layer combining particles, tyre skids, floor headlight beams,
 * and amber beacon / charger floor glow halos.
 */
export class Fx3DLayer {
  readonly group = new THREE.Group();
  readonly particles: ParticleBatch3D;
  readonly skids: SkidDecalBatch3D;
  readonly headlights: HeadlightBatch3D;
  readonly beacons: BeaconGlowBatch3D;

  constructor(scene?: THREE.Scene) {
    this.group.name = 'fx-3d-layer';
    this.particles = new ParticleBatch3D(this.group, MAX_PARTICLES);
    this.skids = new SkidDecalBatch3D(this.group, MAX_SKIDS);
    this.headlights = new HeadlightBatch3D(this.group, 128);
    this.beacons = new BeaconGlowBatch3D(this.group, 256);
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

      // Beacon floor glow halo under active / moving / picking forklifts.
      const beaconActive =
        absSpeed > 0.2 ||
        v.state === 'picking' ||
        v.state === 'dropping' ||
        Boolean(v.input?.boost) ||
        (nf >= 0.3 && v.state !== 'parked');
      if (beaconActive) {
        // Gentle phase-offset pulse per vehicle (constant intensity under reducedMotion).
        const pulse = reducedMotion ? 0.72 : 0.56 + 0.44 * Math.sin(nowMs / 240 + i * 1.37);
        const beaconAlpha = (0.08 + nf * 0.28) * pulse;
        const model = modelOf(v.type);
        const bxOff = model === 'agv' ? -0.3 : -0.22;
        const bx = pose.x + Math.cos(pose.a) * bxOff;
        const by = pose.y + Math.sin(pose.a) * bxOff;
        const col = stunned ? '#F97316' : '#F59E0B';
        this.beacons.add(bx, by, 1.25 + nf * 0.25, col, beaconAlpha);
      }

      // Charging forklift halo right around the active charging bay.
      if (charging) {
        const pulse = reducedMotion ? 0.78 : 0.68 + 0.32 * Math.sin(nowMs / 320 + i);
        const chargeAlpha = (0.14 + nf * 0.3) * pulse;
        this.beacons.add(pose.x, pose.y, 1.55, '#4ADE80', chargeAlpha);
      }
    }

    // Optional map charger pads: warm amber/emerald glow on busy pads, subtle green standby glow in twilight.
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
          this.beacons.add(ch.x + 0.5, ch.y + 0.84, 1.35, '#FACC15', (0.16 + nf * 0.32) * pulse);
        } else if (nf > 0.2) {
          this.beacons.add(ch.x + 0.5, ch.y + 0.84, 0.95, '#34D399', (nf - 0.2) * 0.22);
        }
      }
    }

    this.headlights.end();
    this.beacons.end();
  }

  dispose(): void {
    this.particles.dispose();
    this.skids.dispose();
    this.headlights.dispose();
    this.beacons.dispose();
    this.group.parent?.remove(this.group);
  }
}
