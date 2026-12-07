/**
 * Unit-scaled beveled box geometry (`1 × 1 × 1`, centered at origin) for instanced 3D scenery,
 * racks, forklifts, and cargo.
 *
 * Wraps Three.js's `RoundedBoxGeometry(1, 1, 1, segments, radius)` so instanced boxes catch
 * subtle PMREM rim specular highlights on chamfered edges while keeping vertex count lean
 * (324 vertices / 108 triangles at `segments = 1`) and preserving exact `[-0.5, 0.5]^3` local
 * bounds compatible with `MaterialSuite`'s metre-scale edge-ink shader.
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';

/** Default chamfer radius in unit-box space (4.5% of side length). */
export const DEFAULT_BEVEL_RADIUS = 0.045;

/** Default corner subdivision segments (1 keeps instanced vertex count lean). */
export const DEFAULT_BEVEL_SEGMENTS = 1;

/**
 * Create a unit-scaled (`1 × 1 × 1`, centered at origin) beveled box geometry.
 *
 * - Clamps `radius` into `[0, 0.45]` (non-finite falls back to `DEFAULT_BEVEL_RADIUS`).
 * - Clamps `segments` into integer `[1, 4]` (non-finite falls back to `DEFAULT_BEVEL_SEGMENTS`).
 * - Falls back to standard `THREE.BoxGeometry(1, 1, 1)` when `radius <= 0`.
 */
export function createBeveledBoxGeometry(
  radius = DEFAULT_BEVEL_RADIUS,
  segments = DEFAULT_BEVEL_SEGMENTS,
): THREE.BufferGeometry {
  const rRaw = Number.isFinite(radius) ? radius : DEFAULT_BEVEL_RADIUS;
  const r = Math.max(0, Math.min(0.45, rRaw));
  if (r <= 0) {
    const box = new THREE.BoxGeometry(1, 1, 1);
    box.computeBoundingBox();
    box.computeBoundingSphere();
    return box;
  }

  const sRaw = Number.isFinite(segments) ? Math.floor(segments) : DEFAULT_BEVEL_SEGMENTS;
  const segs = Math.max(1, Math.min(4, sRaw));

  const geo = new RoundedBoxGeometry(1, 1, 1, segs, r);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}
