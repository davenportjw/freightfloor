import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  createBeveledBoxGeometry,
  DEFAULT_BEVEL_RADIUS,
  DEFAULT_BEVEL_SEGMENTS,
} from '../../src/webgl/bevelGeo.js';

describe('createBeveledBoxGeometry', () => {
  it('produces a lean unit-scaled 1x1x1 beveled box centered at origin with finite attributes', () => {
    const geo = createBeveledBoxGeometry();
    expect(geo).toBeInstanceOf(THREE.BufferGeometry);

    const pos = geo.getAttribute('position');
    const norm = geo.getAttribute('normal');
    const uv = geo.getAttribute('uv');
    expect(pos).toBeDefined();
    expect(norm).toBeDefined();
    expect(uv).toBeDefined();

    // Default segments=1 stays lean for GPU instancing (324 vertices / 108 triangles).
    expect(pos.count).toBeGreaterThan(24);
    expect(pos.count).toBeLessThanOrEqual(400);
    expect(norm.count).toBe(pos.count);
    expect(uv.count).toBe(pos.count);

    // Exact [-0.5, 0.5]^3 unit bounds matching BoxGeometry(1, 1, 1) edge-ink coordinates.
    geo.computeBoundingBox();
    const bb = geo.boundingBox!;
    expect(bb.min.x).toBeCloseTo(-0.5, 4);
    expect(bb.min.y).toBeCloseTo(-0.5, 4);
    expect(bb.min.z).toBeCloseTo(-0.5, 4);
    expect(bb.max.x).toBeCloseTo(0.5, 4);
    expect(bb.max.y).toBeCloseTo(0.5, 4);
    expect(bb.max.z).toBeCloseTo(0.5, 4);

    // Normals are finite unit vectors (smooth chamfer normals catch PMREM rim specular highlights).
    let hasBevelNormal = false;
    for (let i = 0; i < norm.count; i++) {
      const nx = norm.getX(i);
      const ny = norm.getY(i);
      const nz = norm.getZ(i);
      expect(Number.isFinite(nx)).toBe(true);
      expect(Number.isFinite(ny)).toBe(true);
      expect(Number.isFinite(nz)).toBe(true);
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 4);
      if (Math.abs(nx) > 0.1 && Math.abs(ny) > 0.1) hasBevelNormal = true;
    }
    expect(hasBevelNormal).toBe(true);

    geo.dispose();
  });

  it('supports custom radius & segments and handles edge/non-finite inputs safely', () => {
    const smooth = createBeveledBoxGeometry(0.08, 2);
    const lean = createBeveledBoxGeometry(DEFAULT_BEVEL_RADIUS, DEFAULT_BEVEL_SEGMENTS);
    expect(smooth.getAttribute('position').count).toBeGreaterThan(
      lean.getAttribute('position').count,
    );
    smooth.computeBoundingBox();
    expect(smooth.boundingBox!.max.x).toBeCloseTo(0.5, 4);
    expect(smooth.boundingBox!.min.z).toBeCloseTo(-0.5, 4);

    // Zero or negative radius falls back cleanly to standard unit BoxGeometry.
    const flat = createBeveledBoxGeometry(0, 1);
    expect(flat).toBeInstanceOf(THREE.BoxGeometry);
    flat.computeBoundingBox();
    expect(flat.boundingBox!.max.y).toBeCloseTo(0.5, 4);

    // NaN / extreme values clamp safely without throwing or emitting NaNs.
    const clamped = createBeveledBoxGeometry(Number.NaN, 99);
    const pos = clamped.getAttribute('position');
    expect(pos.count).toBeGreaterThan(0);
    for (let i = 0; i < pos.count; i++) {
      expect(Number.isFinite(pos.getX(i))).toBe(true);
    }

    smooth.dispose();
    lean.dispose();
    flat.dispose();
    clamped.dispose();
  });
});
