/**
 * Pure 2:1 isometric orthographic camera math + smooth Iso <-> Cab camera morph.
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

/** Clamped orthographic shadow frustum half-extent bounds (m). */
export const SHADOW_MIN_HALF_M = 18;
export const SHADOW_MAX_HALF_M = 55;

export type CameraMorphTarget = 'iso' | 'cab';
export type CameraMorphMode = 'iso' | 'cab' | 'morph';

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
}

const SQRT3 = Math.sqrt(3);
const COS_ELEV = Math.cos(ISO_ELEVATION_RAD);
const SIN_ELEV = Math.sin(ISO_ELEVATION_RAD);
const CAB_NEAR_M = 0.05;
const CAB_FAR_M = 140;
const DEG2RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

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
 * Pure state machine driving smooth transitions between orthographic isometric view (`0`)
 * and first-person cab view (`1`). Supports mid-flight reversals without jumps and instant
 * snapping when `reducedMotion` is enabled.
 */
export class CameraMorph {
  private target: CameraMorphTarget;
  private fromValue: number;
  private toValue: number;
  private startMs = 0;
  private activeDurationMs = 0;
  private morphing = false;
  private readonly fullDurationMs: number;

  constructor(initialMode: CameraMorphTarget = 'iso', durationMs = MORPH_DURATION_MS) {
    this.target = initialMode;
    this.fromValue = initialMode === 'cab' ? 1 : 0;
    this.toValue = this.fromValue;
    this.fullDurationMs = Math.max(0, Number.isFinite(durationMs) ? durationMs : MORPH_DURATION_MS);
  }

  /** Set the desired camera target mode (`'iso'` or `'cab'`). Idempotent when called each frame. */
  setTarget(mode: CameraMorphTarget, nowMs: number, reducedMotion: boolean): void {
    const dest = mode === 'cab' ? 1 : 0;
    if (reducedMotion || this.fullDurationMs <= 0) {
      this.target = mode;
      this.fromValue = dest;
      this.toValue = dest;
      this.startMs = nowMs;
      this.activeDurationMs = 0;
      this.morphing = false;
      return;
    }

    if (mode === this.target) return;

    const current = this.progress(nowMs);
    const remaining = Math.abs(dest - current);
    this.target = mode;
    this.fromValue = current;
    this.toValue = dest;
    this.startMs = nowMs;

    if (remaining <= 1e-9) {
      this.fromValue = dest;
      this.activeDurationMs = 0;
      this.morphing = false;
      return;
    }

    this.activeDurationMs = this.fullDurationMs * remaining;
    this.morphing = true;
  }

  /** Normalized morph progress: `0 = pure iso`, `1 = pure cab` (cubic ease-in-out). */
  progress(nowMs: number): number {
    if (!this.morphing || this.activeDurationMs <= 0) return this.toValue;
    const dt = nowMs - this.startMs;
    if (dt <= 0) return this.fromValue;
    if (dt >= this.activeDurationMs) return this.toValue;
    const u = dt / this.activeDurationMs;
    return this.fromValue + (this.toValue - this.fromValue) * easeInOutCubic(u);
  }

  /** True while a transition is actively in flight at `nowMs`. */
  isMorphing(nowMs: number): boolean {
    if (!this.morphing || this.activeDurationMs <= 0) return false;
    return nowMs - this.startMs < this.activeDurationMs;
  }

  /** Active rendering mode at `nowMs`: `'morph'` while blending, else `'iso'` or `'cab'`. */
  activeMode(nowMs: number): CameraMorphMode {
    return this.isMorphing(nowMs) ? 'morph' : this.target;
  }

  /** Currently targeted resting mode (`'iso'` or `'cab'`). */
  targetMode(): CameraMorphTarget {
    return this.target;
  }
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
