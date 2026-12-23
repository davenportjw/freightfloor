/**
 * Pure 2:1 isometric orthographic camera math, spring-damped 3/4 Chase perspective camera,
 * and smooth Iso <-> Chase <-> Cab camera morph.
 *
 * Zero DOM access: safe for Node/Vitest unit tests.
 *
 * World coordinate convention (matches `fpv/cabMath.ts` and `fpv/cabRenderer.ts`):
 *   grid `(gx, gy)` at elevation `zM` metres above the floor maps to
 *   Three.js world `(X = gx * TILE_M, Y = zM, Z = gy * TILE_M)`.
 *
 * Camera orientation uses Three.js `'YXZ'` Euler order with zero roll:
 *   - Pitch = `-ISO_ELEVATION_RAD` (`-30°`, `sin = 0.5`) yields exact 2:1 floor
 *     foreshortening while preserving true 1:1:1 real-world 3D vertical proportions.
 *   - Yaw = `(cam.rot ?? 0) + Math.PI / 4`, which in `headingUp` mode
 *     (`cam.rot = -3π/4 - heading`) equals `cabYaw(heading) = -heading - π/2` identically.
 */
import * as THREE from 'three';
import { TW, unproject, type Camera } from '../render/iso.js';
import { TILE_M } from '../render/liftGeometry.js';
import { CAB_FOV, gridToWorld } from '../fpv/cabMath.js';

/** Orthographic camera elevation angle above the floor (30° → sin = 0.5 → exact 2:1 floor ratio). */
export const ISO_ELEVATION_RAD = Math.PI / 6;

/** Exact screen CSS pixels per metre of vertical world `Y` at `cam.zoom = 1`. */
export const ISO_3D_PX_PER_M = Math.cos(ISO_ELEVATION_RAD) * (((TW / 2) * Math.SQRT2) / TILE_M);

/** Default camera standoff distance (m) from the viewport floor center along the iso view ray. */
export const DEFAULT_ISO_DIST = 400;

/** Duration (ms) of a full Iso <-> Cab camera morph transition. */
export const MORPH_DURATION_MS = 450;

/** Telephoto vertical FOV (deg) used at the isometric endpoint (`t = 0`) of the Iso <-> Cab morph. */
export const ISO_MORPH_FOV_DEG = 14;

/** Vertical field of view (deg) for the over-the-shoulder 3/4 Chase camera. */
export const CHASE_FOV = 58;
/** Standoff distance (m) behind the forklift for the Chase camera. */
export const CHASE_BACK_M = 5.5;
/** Minimum standoff distance (m) when pulling the Chase camera in to clear racks/walls. */
export const CHASE_MIN_BACK_M = 1.9;
/** Extra elevation (m) added smoothly as the Chase boom pulls inward near racks. */
export const CHASE_PULLIN_HEIGHT_BOOST_M = 0.85;
/** Height (m) above the warehouse floor for the Chase camera. */
export const CHASE_HEIGHT_M = 3.3;
/** Default look-ahead distance (m) along vehicle heading in Chase view. */
export const CHASE_LOOK_AHEAD_M = 2.6;
/** Vertical aim height (m) above the floor in Chase view. */
export const CHASE_LOOK_HEIGHT_M = 1.15;
/** Gentle yaw lag time constant (ms) in Chase view so drifting reveals a 3/4 profile. */
export const CHASE_YAW_TAU_MS = 175;
/** Snappy position smoothing time constant (ms) in Chase view. */
export const CHASE_POS_TAU_MS = 65;
/** Additive FOV kick (deg) while boosting in Chase or Cab view. */
export const BOOST_FOV_KICK_DEG = 5;
/** Relative zoom reduction (`-6%`) while boosting in Iso view. */
export const ISO_BOOST_ZOOM_DROP = 0.06;
/** Maximum subtle Chase camera horizon bank angle (~2.2°) during fast cornering/drifting. */
export const MAX_CHASE_BANK_RAD = 0.038;
/** Maximum forward Iso follow look-ahead offset (grid tiles) while boosting down highways. */
export const ISO_LOOK_AHEAD_MAX_TILES = 1.25;

/** Clamped orthographic shadow frustum half-extent bounds (m). */
export const SHADOW_MIN_HALF_M = 18;
export const SHADOW_MAX_HALF_M = 55;

export type CameraMorphTarget = 'iso' | 'chase' | 'cab';
export type CameraMorphMode = 'iso' | 'chase' | 'cab' | 'morph';

export interface ChasePoseOptions {
  /** Lagged follow heading (rad, sim convention). Defaults to `pose.a`. */
  followHeading?: number;
  /** Optional user free-orbit yaw offset (rad). */
  orbitYaw?: number;
  /** Optional user free-orbit pitch offset (rad). */
  orbitPitch?: number;
  /** Signed vehicle speed (tiles/game-min) for subtle dynamic look-ahead extension. */
  speed?: number;
  /** Override standoff distance behind the vehicle (m, default `CHASE_BACK_M`). */
  backM?: number;
  /** Override camera elevation above the floor (m, default `CHASE_HEIGHT_M`). */
  heightM?: number;
  /** Optional obstacle predicate in integer grid tiles to pull the Chase boom clear of racks/walls. */
  isBlockedTile?: (gx: number, gy: number) => boolean;
  /** Optional subtle camera horizon bank roll (rad, default `0`). */
  roll?: number;
}

export interface ChaseRigStepOptions {
  reducedMotion?: boolean;
  speed?: number;
  orbitYaw?: number;
  orbitPitch?: number;
  backM?: number;
  heightM?: number;
  isBlockedTile?: (gx: number, gy: number) => boolean;
}

export interface IsoShadowWindow {
  targetX: number;
  targetZ: number;
  halfM: number;
}

export interface CabEyePose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  /** Optional camera roll around the forward view axis (rad, default `0`). */
  roll?: number;
}

const SQRT3 = Math.sqrt(3);
const COS_ELEV = Math.cos(ISO_ELEVATION_RAD);
const SIN_ELEV = Math.sin(ISO_ELEVATION_RAD);
const CAB_NEAR_M = 0.05;
const CAB_FAR_M = 140;
const CHASE_NEAR_M = 0.1;
const CHASE_FAR_M = 160;
const DEG2RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const CHASE_TELEPORT_TILES = 2.5;
const MODE_SCALAR: Readonly<Record<CameraMorphTarget, number>> = {
  iso: 0,
  chase: 0.5,
  cab: 1,
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Velocity-linked FOV kick (`+5°` at full boost) for Chase / Cab perspective cameras. */
export function computeBoostFov(baseFovDeg: number, boostFactor: number, reducedMotion: boolean): number {
  if (reducedMotion || !Number.isFinite(boostFactor)) return baseFovDeg;
  return baseFovDeg + clamp01(boostFactor) * BOOST_FOV_KICK_DEG;
}

/** Velocity-linked zoom pull-back (`-6%` at full boost) for Iso orthographic camera. */
export function computeBoostIsoZoom(baseZoom: number, boostFactor: number, reducedMotion: boolean): number {
  const safeBase = Number.isFinite(baseZoom) && baseZoom > 1e-4 ? baseZoom : 1;
  if (reducedMotion || !Number.isFinite(boostFactor)) return safeBase;
  return safeBase * (1 - clamp01(boostFactor) * ISO_BOOST_ZOOM_DROP);
}

/**
 * Smooth forward camera look-ahead offset (grid tiles) for the Iso follow camera:
 * extends up to `ISO_LOOK_AHEAD_MAX_TILES` (~1.25 tiles) while boosting down highways,
 * and returns `{ dx: 0, dy: 0 }` when slow/stopped or under `reducedMotion`.
 */
export function computeIsoLookAhead(
  pose: { a: number },
  speed: number,
  boostVisual: number,
  reducedMotion: boolean,
): { dx: number; dy: number } {
  if (reducedMotion || !Number.isFinite(pose.a) || !Number.isFinite(speed)) {
    return { dx: 0, dy: 0 };
  }
  const absSpeed = Math.abs(speed);
  if (absSpeed <= 0.35) return { dx: 0, dy: 0 };

  const speedNorm = clamp01((absSpeed - 0.35) / 4.25);
  const boost = clamp01(boostVisual);
  const dirScale = speed >= 0 ? 1 : 0.45;
  const dist = Math.min(
    ISO_LOOK_AHEAD_MAX_TILES,
    (speedNorm * 0.72 + speedNorm * boost * 0.53) * dirScale,
  );
  const signedDist = speed >= 0 ? dist : -dist;
  return {
    dx: Math.cos(pose.a) * signedDist,
    dy: Math.sin(pose.a) * signedDist,
  };
}

const _projVec = new THREE.Vector3();

/** World metres per CSS pixel on the orthographic camera plane at `zoom`. */
export function isoWorldPerPx(zoom: number): number {
  const safeZoom = Number.isFinite(zoom) && zoom > 1e-4 ? zoom : 1;
  return TILE_M / (safeZoom * (TW / 2) * Math.SQRT2);
}

/** Three.js `'YXZ'` camera yaw (rad) matching 2D isometric floor rotation `rot`. */
export function isoCameraYaw(rot = 0): number {
  return (Number.isFinite(rot) ? rot : 0) + Math.PI / 4;
}

/**
 * Position, orient, and size `ortho` so that every floor point `(gx * TILE_M, 0, gy * TILE_M)`
 * projects to the exact same CSS pixel coordinates as `project(cam, gx, gy, 0)` from `render/iso.ts`
 * across all pan positions, zooms, and floor rotations.
 */
export function syncOrthoIsoCamera(
  ortho: THREE.OrthographicCamera,
  cam: Camera,
  viewW: number,
  viewH: number,
  dist?: number,
): void {
  const safeW = Math.max(1, Number.isFinite(viewW) ? viewW : 1);
  const safeH = Math.max(1, Number.isFinite(viewH) ? viewH : 1);
  const worldPerPx = isoWorldPerPx(cam.zoom);
  const halfW = (safeW * 0.5) * worldPerPx;
  const halfH = (safeH * 0.5) * worldPerPx;

  const centerGrid = unproject(cam, safeW * 0.5, safeH * 0.5);
  const target = gridToWorld(centerGrid.x, centerGrid.y);

  const yaw = isoCameraYaw(cam.rot ?? 0);
  const sinYaw = Math.sin(yaw);
  const cosYaw = Math.cos(yaw);

  // Unit backward vector (+Z_cam) from floor target toward the camera.
  const bx = COS_ELEV * sinYaw;
  const by = SIN_ELEV;
  const bz = COS_ELEV * cosYaw;

  // Ensure the camera stands far enough back that even zoomed-out floor corners stay in front of `near`.
  const requiredDepth = halfH * SQRT3 * 1.5 + 60;
  const d =
    dist !== undefined && Number.isFinite(dist)
      ? Math.max(1, dist)
      : Math.max(DEFAULT_ISO_DIST, Math.ceil(requiredDepth));

  ortho.left = -halfW;
  ortho.right = halfW;
  ortho.top = halfH;
  ortho.bottom = -halfH;
  ortho.zoom = 1;
  ortho.near = Math.min(0.5, d * 0.01);
  ortho.far = Math.max(d * 2, d + halfH * SQRT3 + 60);

  ortho.position.set(target.x + bx * d, by * d, target.z + bz * d);
  ortho.rotation.order = 'YXZ';
  ortho.rotation.set(-ISO_ELEVATION_RAD, yaw, 0);
  ortho.updateProjectionMatrix();
  ortho.updateMatrixWorld();
}

/**
 * Project a world point `(gx * TILE_M, zM, gy * TILE_M)` through `camera` into CSS screen pixels.
 * Returns `null` when the point lies behind the camera or outside depth clip (`ndc.z < -1 || ndc.z > 1`).
 */
export function projectWorld3D(
  camera: THREE.Camera,
  gx: number,
  gy: number,
  zM: number,
  viewW: number,
  viewH: number,
): [number, number] | null {
  const w = gridToWorld(gx, gy);
  _projVec.set(w.x, zM, w.z);
  _projVec.project(camera);
  if (
    !Number.isFinite(_projVec.x) ||
    !Number.isFinite(_projVec.y) ||
    !Number.isFinite(_projVec.z) ||
    _projVec.z < -1 ||
    _projVec.z > 1
  ) {
    return null;
  }
  return [((_projVec.x + 1) * 0.5) * viewW, ((1 - _projVec.y) * 0.5) * viewH];
}

/**
 * Compute a texel-snapped directional shadow frustum centered on the visible viewport floor center,
 * sized to the rotation-invariant visible floor span (bounded by the map radius and `[18 m, 55 m]`).
 */
export function computeIsoShadowWindow(
  cam: Camera,
  viewW: number,
  viewH: number,
  mapW: number,
  mapH: number,
  shadowMapSize: number,
): IsoShadowWindow {
  const safeW = Math.max(1, Number.isFinite(viewW) ? viewW : 1);
  const safeH = Math.max(1, Number.isFinite(viewH) ? viewH : 1);
  const safeMapSize = Math.max(1, Number.isFinite(shadowMapSize) ? shadowMapSize : 2048);

  const worldPerPx = isoWorldPerPx(cam.zoom);
  const halfW = (safeW * 0.5) * worldPerPx;
  // Floor-plane vertical half-span is foreshortened by sin(30°) = 0.5, so floor extent = 2 * halfH.
  const halfHFloor = safeH * worldPerPx;
  const visibleRadiusM = Math.hypot(halfW, halfHFloor);

  const hasMap = Number.isFinite(mapW) && mapW > 0 && Number.isFinite(mapH) && mapH > 0;
  const mapMaxX = hasMap ? mapW * TILE_M : 0;
  const mapMaxZ = hasMap ? mapH * TILE_M : 0;
  const mapRadiusM = hasMap ? Math.hypot(mapMaxX, mapMaxZ) * 0.5 + 4 : Infinity;

  // Quantize to 1 m steps so asymptotic zoom damping does not shift texel spacing every frame.
  const rawHalfM = Math.ceil(Math.min(visibleRadiusM, mapRadiusM));
  const halfM = Math.max(SHADOW_MIN_HALF_M, Math.min(SHADOW_MAX_HALF_M, rawHalfM));

  const centerGrid = unproject(cam, safeW * 0.5, safeH * 0.5);
  const centerWorld = gridToWorld(centerGrid.x, centerGrid.y);

  const clampedX = hasMap ? Math.max(0, Math.min(mapMaxX, centerWorld.x)) : centerWorld.x;
  const clampedZ = hasMap ? Math.max(0, Math.min(mapMaxZ, centerWorld.z)) : centerWorld.z;

  const texel = (halfM * 2) / safeMapSize;
  const targetX = Math.round(clampedX / texel) * texel;
  const targetZ = Math.round(clampedZ / texel) * texel;

  return { targetX, targetZ, halfM };
}

/** Smooth cubic ease-in-out on `[0, 1]`. */
export function easeInOutCubic(t: number): number {
  const u = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) * 0.5;
}

/** Signed shortest angular difference from `from` to `to` in `(-π, π]`. */
function shortestAngleDelta(from: number, to: number): number {
  let d = (to - from) % TWO_PI;
  if (d > Math.PI) d -= TWO_PI;
  else if (d < -Math.PI) d += TWO_PI;
  return d;
}

/**
 * Compute obstacle-cleared standoff distance (m) along the backward Chase boom ray from
 * `(pose.x, pose.y)` along `-camHeading`, stopping short of any blocked rack or wall tile.
 */
export function resolveChaseBoomDist(
  pose: { x: number; y: number },
  camHeading: number,
  desiredBackM: number,
  isBlockedTile?: (gx: number, gy: number) => boolean,
): number {
  const maxBack = Math.max(CHASE_MIN_BACK_M, desiredBackM);
  if (!isBlockedTile) return maxBack;
  const fx = Math.cos(camHeading);
  const fz = Math.sin(camHeading);
  const marginTiles = 0.28;
  const stepM = 0.2;
  const padM = 0.55;
  for (let d = 0.6; d <= maxBack + 1e-4; d += stepM) {
    const gx = pose.x - (fx * d) / TILE_M;
    const gy = pose.y - (fz * d) / TILE_M;
    if (
      isBlockedTile(Math.floor(gx), Math.floor(gy)) ||
      isBlockedTile(Math.floor(gx + marginTiles), Math.floor(gy)) ||
      isBlockedTile(Math.floor(gx - marginTiles), Math.floor(gy)) ||
      isBlockedTile(Math.floor(gx), Math.floor(gy + marginTiles)) ||
      isBlockedTile(Math.floor(gx), Math.floor(gy - marginTiles))
    ) {
      return Math.max(CHASE_MIN_BACK_M, d - padM);
    }
  }
  return maxBack;
}

/**
 * Evaluate the over-the-shoulder 3/4 Chase perspective pose behind `pose`:
 * stands `backM` (~5.5 m) behind the forklift along `followHeading`, elevated `heightM` (~3.3 m),
 * aiming slightly ahead of the forklift so aisles, racks, and drifting turn apexes read clearly.
 */
export function evalChasePose(
  pose: { x: number; y: number; a: number },
  opts: ChasePoseOptions = {},
): CabEyePose {
  const desiredBackM =
    opts.backM !== undefined && Number.isFinite(opts.backM) ? Math.max(1.5, opts.backM) : CHASE_BACK_M;
  const baseHeightM =
    opts.heightM !== undefined && Number.isFinite(opts.heightM) ? Math.max(1.2, opts.heightM) : CHASE_HEIGHT_M;
  const followHeading =
    opts.followHeading !== undefined && Number.isFinite(opts.followHeading) ? opts.followHeading : pose.a;
  const orbitYaw = opts.orbitYaw !== undefined && Number.isFinite(opts.orbitYaw) ? opts.orbitYaw : 0;
  const orbitPitch = opts.orbitPitch !== undefined && Number.isFinite(opts.orbitPitch) ? opts.orbitPitch : 0;
  const speed = opts.speed !== undefined && Number.isFinite(opts.speed) ? Math.abs(opts.speed) : 0;

  const w = gridToWorld(pose.x, pose.y);
  const camHeading = followHeading - orbitYaw;
  const backM = opts.isBlockedTile
    ? resolveChaseBoomDist(pose, camHeading, desiredBackM, opts.isBlockedTile)
    : desiredBackM;
  const pullRatio =
    desiredBackM > CHASE_MIN_BACK_M
      ? Math.max(0, Math.min(1, (desiredBackM - backM) / (desiredBackM - CHASE_MIN_BACK_M)))
      : 0;
  const heightM = baseHeightM + pullRatio * CHASE_PULLIN_HEIGHT_BOOST_M;
  const fx = Math.cos(camHeading);
  const fz = Math.sin(camHeading);

  const cx = w.x - fx * backM;
  const cy = heightM;
  const cz = w.z - fz * backM;

  const lookAhead = CHASE_LOOK_AHEAD_M + Math.min(1.4, speed * 0.22);
  const lookHeading = pose.a - orbitYaw;
  const tx = w.x + Math.cos(lookHeading) * lookAhead;
  const ty = CHASE_LOOK_HEIGHT_M;
  const tz = w.z + Math.sin(lookHeading) * lookAhead;

  const dx = tx - cx;
  const dy = ty - cy;
  const dz = tz - cz;
  const horiz = Math.hypot(dx, dz) || 1;

  // Three.js 'YXZ' camera looks along (-sin(yaw)*cos(pitch), sin(pitch), -cos(yaw)*cos(pitch)).
  const yaw = Math.atan2(-dx, -dz);
  const basePitch = Math.atan2(dy, horiz);
  const pitch = Math.max(-1.05, Math.min(0.45, basePitch + orbitPitch));
  const roll = opts.roll !== undefined && Number.isFinite(opts.roll) ? opts.roll : 0;

  return { x: cx, y: cy, z: cz, yaw, pitch, roll };
}

/**
 * Pure spring-damped Chase camera rig with gentle yaw lag and velocity-damped horizon banking
 * so turning/drifting feels juicy while snapping instantaneously under `reducedMotion` or teleport jumps.
 */
export class ChaseCameraRig {
  private initialized = false;
  private followX = 0;
  private followY = 0;
  private followHeading = 0;
  private headingVel = 0;
  private prevPoseA = 0;
  private bankRad = 0;
  private currentBackM = CHASE_BACK_M;

  reset(): void {
    this.initialized = false;
    this.headingVel = 0;
    this.prevPoseA = 0;
    this.bankRad = 0;
    this.currentBackM = CHASE_BACK_M;
  }

  /** Advance the spring-damped chase follow state and evaluate the resulting `CabEyePose`. */
  step(
    pose: { x: number; y: number; a: number },
    dtMs: number,
    opts: ChaseRigStepOptions = {},
  ): CabEyePose {
    const reduced = Boolean(opts.reducedMotion);
    const desiredBackM =
      opts.backM !== undefined && Number.isFinite(opts.backM) ? Math.max(1.5, opts.backM) : CHASE_BACK_M;
    const jumped =
      !this.initialized ||
      Math.hypot(pose.x - this.followX, pose.y - this.followY) > CHASE_TELEPORT_TILES;

    if (reduced || jumped || !(dtMs > 0)) {
      this.initialized = true;
      this.followX = pose.x;
      this.followY = pose.y;
      this.followHeading = pose.a;
      this.headingVel = 0;
      this.prevPoseA = pose.a;
      this.bankRad = 0;
    } else {
      const clampedDt = Math.min(100, dtMs);
      const posAlpha = 1 - Math.exp(-clampedDt / CHASE_POS_TAU_MS);
      this.followX += (pose.x - this.followX) * posAlpha;
      this.followY += (pose.y - this.followY) * posAlpha;

      // Critically-damped 2nd-order angular spring for silky drift lag without oscillation.
      const dtSec = clampedDt / 1000;
      const omega = 1000 / CHASE_YAW_TAU_MS;
      const err = shortestAngleDelta(this.followHeading, pose.a);
      const accel = omega * omega * err - 2 * omega * this.headingVel;
      this.headingVel += accel * dtSec;
      this.followHeading += this.headingVel * dtSec;

      // Subtle velocity-damped horizon bank driven by smoothed yaw rate × speed (0 when straight or reducedMotion).
      const instantYawRate = Math.max(
        -8,
        Math.min(8, shortestAngleDelta(this.prevPoseA, pose.a) / Math.max(0.004, dtSec)),
      );
      this.prevPoseA = pose.a;
      const smoothedYawRate = this.headingVel * 0.65 + instantYawRate * 0.35;
      const absSpeed = opts.speed !== undefined && Number.isFinite(opts.speed) ? Math.abs(opts.speed) : 0;
      const speedNorm = clamp01((absSpeed - 0.25) / 3.75);
      const targetBank = Math.max(
        -MAX_CHASE_BANK_RAD,
        Math.min(MAX_CHASE_BANK_RAD, -smoothedYawRate * speedNorm * 0.018),
      );
      const bankAlpha = 1 - Math.exp(-clampedDt / 115);
      this.bankRad += (targetBank - this.bankRad) * bankAlpha;
      if (Math.abs(targetBank) < 1e-5 && Math.abs(this.bankRad) < 1e-5) {
        this.bankRad = 0;
      }
    }

    const orbitYaw = opts.orbitYaw !== undefined && Number.isFinite(opts.orbitYaw) ? opts.orbitYaw : 0;
    const camHeading = this.followHeading - orbitYaw;
    const targetBackM = opts.isBlockedTile
      ? resolveChaseBoomDist({ x: this.followX, y: this.followY }, camHeading, desiredBackM, opts.isBlockedTile)
      : desiredBackM;
    if (reduced || jumped || !(dtMs > 0)) {
      this.currentBackM = targetBackM;
    } else {
      // Pull in rapidly when a rack approaches; ease back out gently once clear.
      const tau = targetBackM < this.currentBackM ? 45 : 180;
      const alpha = 1 - Math.exp(-Math.min(100, dtMs) / tau);
      this.currentBackM += (targetBackM - this.currentBackM) * alpha;
    }

    const baseHeightM =
      opts.heightM !== undefined && Number.isFinite(opts.heightM) ? Math.max(1.2, opts.heightM) : CHASE_HEIGHT_M;
    const pullRatio =
      desiredBackM > CHASE_MIN_BACK_M
        ? Math.max(0, Math.min(1, (desiredBackM - this.currentBackM) / (desiredBackM - CHASE_MIN_BACK_M)))
        : 0;

    return evalChasePose(
      { x: this.followX, y: this.followY, a: pose.a },
      {
        followHeading: this.followHeading,
        orbitYaw: opts.orbitYaw,
        orbitPitch: opts.orbitPitch,
        speed: opts.speed,
        backM: this.currentBackM,
        heightM: baseHeightM + pullRatio * CHASE_PULLIN_HEIGHT_BOOST_M,
        roll: reduced ? 0 : this.bankRad,
      },
    );
  }
}

/** Concrete slab expansion-joint spacing (tiles), matching `floorTex.ts` 4-tile slab joints. */
export const EXPANSION_JOINT_STRIDE_TILES = 4;

export interface ExpansionJointThumpState {
  lastCellX: number | null;
  lastCellY: number | null;
  impulse: number;
}

export interface ExpansionJointThumpOutput {
  /** Subtle vertical suspension dip (metres, negative = downward jolt). */
  dyM: number;
  /** Subtle camera pitch micro-nod (radians). */
  pitchRad: number;
}

/**
 * Pure tactile concrete expansion-joint suspension thump evaluator for Chase & Cab views.
 * Triggers a crisp, tiny damped impulse whenever a moving forklift crosses a 4-tile floor slab
 * seam; strictly returns `{ dyM: 0, pitchRad: 0 }` when disabled, stationary, or reducedMotion.
 */
export function stepExpansionJointThump(
  poseX: number,
  poseY: number,
  speed: number,
  dtMs: number,
  state: ExpansionJointThumpState,
  enabled: boolean,
): ExpansionJointThumpOutput {
  if (!enabled || !Number.isFinite(poseX) || !Number.isFinite(poseY)) {
    state.lastCellX = null;
    state.lastCellY = null;
    state.impulse = 0;
    return { dyM: 0, pitchRad: 0 };
  }

  const cellX = Math.floor(poseX / EXPANSION_JOINT_STRIDE_TILES);
  const cellY = Math.floor(poseY / EXPANSION_JOINT_STRIDE_TILES);
  const absSpeed = Number.isFinite(speed) ? Math.abs(speed) : 0;

  if (state.lastCellX !== null && state.lastCellY !== null) {
    const crossed = cellX !== state.lastCellX || cellY !== state.lastCellY;
    const teleported =
      Math.abs(cellX - state.lastCellX) > 2 || Math.abs(cellY - state.lastCellY) > 2;
    if (crossed && !teleported && absSpeed > 0.75) {
      const strength = Math.min(1, (absSpeed - 0.5) / 3.8);
      state.impulse = Math.max(state.impulse, 0.5 + strength * 0.5);
    }
  }
  state.lastCellX = cellX;
  state.lastCellY = cellY;

  const clampedDt = Math.max(0, Math.min(100, Number.isFinite(dtMs) ? dtMs : 16.67));
  if (state.impulse > 1e-4) {
    state.impulse *= Math.exp(-clampedDt / 58);
  } else {
    state.impulse = 0;
  }

  return {
    dyM: state.impulse > 0 ? -state.impulse * 0.022 : 0,
    pitchRad: state.impulse > 0 ? -state.impulse * 0.0032 : 0,
  };
}

/**
 * Pure state machine driving smooth transitions across orthographic isometric view (`'iso'`, 0),
 * over-the-shoulder 3/4 Chase view (`'chase'`, 0.5), and first-person Cab view (`'cab'`, 1).
 * Supports mid-flight reversals without jumps and instant snapping when `reducedMotion` is enabled.
 */
export class CameraMorph {
  private from: CameraMorphTarget;
  private target: CameraMorphTarget;
  private startAlpha = 1;
  private startMs = 0;
  private activeDurationMs = 0;
  private morphing = false;
  private readonly fullDurationMs: number;

  constructor(initialMode: CameraMorphTarget = 'iso', durationMs = MORPH_DURATION_MS) {
    this.from = initialMode;
    this.target = initialMode;
    this.startAlpha = 1;
    this.fullDurationMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : MORPH_DURATION_MS);
  }

  /** Set the desired camera target mode (`'iso'`, `'chase'`, or `'cab'`). Idempotent per frame. */
  setTarget(mode: CameraMorphTarget, nowMs: number, reducedMotion: boolean): void {
    if (reducedMotion || this.fullDurationMs <= 0) {
      this.from = mode;
      this.target = mode;
      this.startAlpha = 1;
      this.startMs = nowMs;
      this.activeDurationMs = 0;
      this.morphing = false;
      return;
    }

    if (mode === this.target) return;

    const curAlpha = this.transitionAlpha(nowMs);
    if (this.morphing && curAlpha < 1 && mode === this.from) {
      // Smooth mid-flight reversal back to the origin mode over the proportional elapsed duration.
      const prevTarget = this.target;
      this.from = prevTarget;
      this.target = mode;
      this.startAlpha = 1 - curAlpha;
      this.startMs = nowMs;
      if (curAlpha <= 1e-9) {
        this.from = mode;
        this.startAlpha = 1;
        this.activeDurationMs = 0;
        this.morphing = false;
        return;
      }
      this.activeDurationMs = this.fullDurationMs * curAlpha;
      this.morphing = true;
      return;
    }

    this.from = this.isMorphing(nowMs) && curAlpha < 0.5 ? this.from : this.target;
    this.target = mode;
    this.startAlpha = 0;
    this.startMs = nowMs;
    this.activeDurationMs = this.fullDurationMs;
    this.morphing = true;
  }

  /** Normalized eased progress along the current `fromMode -> targetMode` transition (`0..1`). */
  transitionAlpha(nowMs: number): number {
    if (!this.morphing || this.activeDurationMs <= 0) return 1;
    const dt = nowMs - this.startMs;
    if (dt <= 0) return this.startAlpha;
    if (dt >= this.activeDurationMs) return 1;
    const u = dt / this.activeDurationMs;
    return this.startAlpha + (1 - this.startAlpha) * easeInOutCubic(u);
  }

  /** Normalized zoom-axis progress: `0 = iso`, `0.5 = chase`, `1 = cab` (cubic ease-in-out). */
  progress(nowMs: number): number {
    const a = this.transitionAlpha(nowMs);
    const f = MODE_SCALAR[this.from];
    const dest = MODE_SCALAR[this.target];
    return f + (dest - f) * a;
  }

  /** True while a transition is actively in flight at `nowMs`. */
  isMorphing(nowMs: number): boolean {
    if (!this.morphing || this.activeDurationMs <= 0) return false;
    return nowMs - this.startMs < this.activeDurationMs;
  }

  /** Active rendering mode at `nowMs`: `'morph'` while blending, else `'iso'`, `'chase'`, or `'cab'`. */
  activeMode(nowMs: number): CameraMorphMode {
    return this.isMorphing(nowMs) ? 'morph' : this.target;
  }

  /** Origin mode of the current (or most recent) transition. */
  fromMode(): CameraMorphTarget {
    return this.from;
  }

  /** Currently targeted resting mode (`'iso'`, `'chase'`, or `'cab'`). */
  targetMode(): CameraMorphTarget {
    return this.target;
  }
}

interface PerspectiveEndpoint {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  fov: number;
  near: number;
  far: number;
}

function isoTelephotoEndpoint(isoCam: Camera, viewW: number, viewH: number): PerspectiveEndpoint {
  const worldPerPx = isoWorldPerPx(isoCam.zoom);
  const halfH = (viewH * 0.5) * worldPerPx;
  const centerGrid = unproject(isoCam, viewW * 0.5, viewH * 0.5);
  const target = gridToWorld(centerGrid.x, centerGrid.y);
  const isoYaw = isoCameraYaw(isoCam.rot ?? 0);
  const tanIso = Math.tan(ISO_MORPH_FOV_DEG * 0.5 * DEG2RAD);
  const distIso = halfH / tanIso;
  return {
    x: target.x + COS_ELEV * Math.sin(isoYaw) * distIso,
    y: SIN_ELEV * distIso,
    z: target.z + COS_ELEV * Math.cos(isoYaw) * distIso,
    yaw: isoYaw,
    pitch: -ISO_ELEVATION_RAD,
    roll: 0,
    fov: ISO_MORPH_FOV_DEG,
    near: Math.max(0.5, Math.min(20, (distIso - halfH * 2) * 0.25)),
    far: Math.max(CAB_FAR_M, distIso + halfH * SQRT3 * 2 + 80),
  };
}

/**
 * Blend `out` smoothly between any two camera endpoints (`fromMode` -> `toMode`) at normalized
 * progress `alpha ∈ [0, 1]`. Automatically uses inverse-`tan(fov/2)` position coupling whenever
 * `'iso'` is one of the endpoints to eliminate dolly-zoom rubber-banding.
 */
export function evalCameraPairMorph(
  out: THREE.PerspectiveCamera,
  fromMode: CameraMorphTarget,
  toMode: CameraMorphTarget,
  alpha: number,
  poses: {
    isoCam: Camera;
    chasePose: CabEyePose;
    cabPose: CabEyePose;
    boostFovDeg?: number;
  },
  viewW: number,
  viewH: number,
): void {
  const u = clamp01(alpha);
  const safeW = Math.max(1, Number.isFinite(viewW) ? viewW : 1);
  const safeH = Math.max(1, Number.isFinite(viewH) ? viewH : 1);
  const boostFov = Number.isFinite(poses.boostFovDeg) ? poses.boostFovDeg! : 0;

  const endpointFor = (mode: CameraMorphTarget): PerspectiveEndpoint => {
    if (mode === 'iso') return isoTelephotoEndpoint(poses.isoCam, safeW, safeH);
    if (mode === 'chase') {
      return {
        ...poses.chasePose,
        roll: Number.isFinite(poses.chasePose.roll) ? poses.chasePose.roll! : 0,
        fov: CHASE_FOV + boostFov,
        near: CHASE_NEAR_M,
        far: CHASE_FAR_M,
      };
    }
    return {
      ...poses.cabPose,
      roll: Number.isFinite(poses.cabPose.roll) ? poses.cabPose.roll! : 0,
      fov: CAB_FOV + boostFov,
      near: CAB_NEAR_M,
      far: CAB_FAR_M,
    };
  };

  const a = endpointFor(fromMode);
  const b = endpointFor(toMode);

  const fov = a.fov + (b.fov - a.fov) * u;
  let posWeight = u;
  if ((fromMode === 'iso' || toMode === 'iso') && Math.abs(a.fov - b.fov) > 1e-3) {
    const invA = 1 / Math.tan(a.fov * 0.5 * DEG2RAD);
    const invB = 1 / Math.tan(b.fov * 0.5 * DEG2RAD);
    const invCur = 1 / Math.tan(fov * 0.5 * DEG2RAD);
    posWeight = u === 0 ? 0 : u === 1 ? 1 : (invA - invCur) / (invA - invB);
  }

  const px = a.x + (b.x - a.x) * posWeight;
  const py = a.y + (b.y - a.y) * posWeight;
  const pz = a.z + (b.z - a.z) * posWeight;

  const yaw = u === 0 ? a.yaw : u === 1 ? b.yaw : a.yaw + shortestAngleDelta(a.yaw, b.yaw) * u;
  const pitch = u === 0 ? a.pitch : u === 1 ? b.pitch : a.pitch + (b.pitch - a.pitch) * u;
  const roll = u === 0 ? a.roll : u === 1 ? b.roll : a.roll + (b.roll - a.roll) * u;

  out.fov = fov;
  out.aspect = safeW / safeH;
  out.zoom = 1;
  out.near = a.near + (b.near - a.near) * posWeight;
  out.far = a.far + (b.far - a.far) * posWeight;

  out.position.set(px, py, pz);
  out.rotation.order = 'YXZ';
  out.rotation.set(pitch, yaw, roll);
  out.updateProjectionMatrix();
  out.updateMatrixWorld();
}

/**
 * Evaluate the perspective transition camera at morph progress `t ∈ [0, 1]`.
 *
 * At `t = 0`, places a narrow-FOV telephoto camera (`ISO_MORPH_FOV_DEG = 14°`) far back along
 * the isometric view ray at the exact distance where its frustum height on the floor target
 * plane matches `syncOrthoIsoCamera`. As `t → 1`, smoothly widens FOV to `CAB_FOV` while
 * coupling camera distance to inverse focal tangent (`1 / tan(fov / 2)`) to avoid dolly-zoom
 * rubber-banding, arriving seamlessly at `cabEyePose`.
 */
export function evalMorphCamera(
  out: THREE.PerspectiveCamera,
  isoCam: Camera,
  cabEyePose: CabEyePose,
  t: number,
  viewW: number,
  viewH: number,
): void {
  const u = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  const safeW = Math.max(1, Number.isFinite(viewW) ? viewW : 1);
  const safeH = Math.max(1, Number.isFinite(viewH) ? viewH : 1);

  const worldPerPx = isoWorldPerPx(isoCam.zoom);
  const halfH = (safeH * 0.5) * worldPerPx;

  const centerGrid = unproject(isoCam, safeW * 0.5, safeH * 0.5);
  const target = gridToWorld(centerGrid.x, centerGrid.y);

  const isoYaw = isoCameraYaw(isoCam.rot ?? 0);
  const isoPitch = -ISO_ELEVATION_RAD;

  const tanIso = Math.tan(ISO_MORPH_FOV_DEG * 0.5 * DEG2RAD);
  const tanCab = Math.tan(CAB_FOV * 0.5 * DEG2RAD);
  const distIso = halfH / tanIso;

  const isoPosX = target.x + COS_ELEV * Math.sin(isoYaw) * distIso;
  const isoPosY = SIN_ELEV * distIso;
  const isoPosZ = target.z + COS_ELEV * Math.cos(isoYaw) * distIso;

  const fov = ISO_MORPH_FOV_DEG + (CAB_FOV - ISO_MORPH_FOV_DEG) * u;
  const tanCur = Math.tan(fov * 0.5 * DEG2RAD);
  // Coupling position progress to inverse tan(fov/2) keeps apparent floor scale monotonic (no dolly-zoom swell).
  const invIso = 1 / tanIso;
  const invCab = 1 / tanCab;
  const posWeight =
    u === 0 ? 0 : u === 1 ? 1 : (invIso - 1 / tanCur) / (invIso - invCab);

  const px = isoPosX + (cabEyePose.x - isoPosX) * posWeight;
  const py = isoPosY + (cabEyePose.y - isoPosY) * posWeight;
  const pz = isoPosZ + (cabEyePose.z - isoPosZ) * posWeight;

  const yaw =
    u === 0
      ? isoYaw
      : u === 1
        ? cabEyePose.yaw
        : isoYaw + shortestAngleDelta(isoYaw, cabEyePose.yaw) * u;
  const pitch =
    u === 0
      ? isoPitch
      : u === 1
        ? cabEyePose.pitch
        : isoPitch + (cabEyePose.pitch - isoPitch) * u;

  const nearIso = Math.max(0.5, Math.min(20, (distIso - halfH * 2) * 0.25));
  const farIso = Math.max(CAB_FAR_M, distIso + halfH * SQRT3 * 2 + 80);

  out.fov = fov;
  out.aspect = safeW / safeH;
  out.zoom = 1;
  out.near = nearIso + (CAB_NEAR_M - nearIso) * posWeight;
  out.far = farIso + (CAB_FAR_M - farIso) * posWeight;

  out.position.set(px, py, pz);
  out.rotation.order = 'YXZ';
  out.rotation.set(pitch, yaw, 0);
  out.updateProjectionMatrix();
  out.updateMatrixWorld();
}
