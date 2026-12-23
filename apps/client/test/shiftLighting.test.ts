import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { Vehicle } from '@warehouse/sim';
import { getSiteVisuals } from '../src/render/scenery.js';
import type { Pose } from '../src/render/motion.js';
import type { Particle, SkidMark } from '../src/render/types.js';
import {
  CabBackdrop,
  computeShiftLighting,
  MIDDAY_REFERENCE_MIN,
  SHIFT_DURATION_MIN,
  type ShiftLightingState,
} from '../src/webgl/environment.js';
import { createFloorMaterial, MaterialSuite } from '../src/webgl/materials.js';
import { computeHeadlightOpacity, Fx3DLayer } from '../src/webgl/fx3d.js';

const SITES = ['den-1', 'slc-2', 'phx-3', 'abq-4'] as const;

function unpackRgb(hex: number): [number, number, number] {
  return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
}

/** Rec.709 perceptual luma in [0, 1] for a 24-bit sRGB integer. */
function luma(hex: number): number {
  const [r, g, b] = unpackRgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Effective top-surface diffuse + IBL illumination proxy matching Three.js PBR weighting. */
function effectiveIllumination(s: ShiftLightingState): number {
  return (s.hemiIntensity + s.sunIntensity * Math.max(0, s.sunDir[1])) / Math.PI + s.envIntensity * 0.22;
}

function parseHex24(css: string): number {
  return parseInt(css.replace('#', ''), 16) & 0xffffff;
}

function assertValidState(s: ShiftLightingState): void {
  expect(s.sunDir).toHaveLength(3);
  for (const c of s.sunDir) expect(Number.isFinite(c)).toBe(true);
  const len = Math.hypot(s.sunDir[0], s.sunDir[1], s.sunDir[2]);
  expect(len).toBeCloseTo(1, 5);
  expect(s.sunDir[1]).toBeGreaterThanOrEqual(0.55);

  for (const n of [
    s.sunColor,
    s.sunIntensity,
    s.hemiSky,
    s.hemiGround,
    s.hemiIntensity,
    s.bgColor,
    s.fogColor,
    s.shadowOpacity,
    s.nightFactor,
    s.envIntensity,
  ]) {
    expect(Number.isFinite(n)).toBe(true);
  }
  for (const hex of [s.sunColor, s.hemiSky, s.hemiGround, s.bgColor, s.fogColor]) {
    expect(hex).toBeGreaterThanOrEqual(0);
    expect(hex).toBeLessThanOrEqual(0xffffff);
  }
  expect(s.shadowOpacity).toBeGreaterThan(0);
  expect(s.shadowOpacity).toBeLessThan(0.5);
  expect(s.nightFactor).toBeGreaterThanOrEqual(0);
  expect(s.nightFactor).toBeLessThanOrEqual(0.75);
  expect(s.envIntensity).toBeGreaterThan(0.3);
}

describe('computeShiftLighting', () => {
  it('wraps cleanly across [0, 480], negative times, multi-shift totals, and non-finite inputs', () => {
    for (const t of [0, 42.5, 120, 220, 355, 445, 479.5]) {
      const base = computeShiftLighting(t, 'den-1', true);
      const plus1 = computeShiftLighting(t + SHIFT_DURATION_MIN, 'den-1', true);
      const plus2 = computeShiftLighting(t + SHIFT_DURATION_MIN * 2, 'den-1', true);
      const minus1 = computeShiftLighting(t - SHIFT_DURATION_MIN, 'den-1', true);
      expect(plus1).toEqual(base);
      expect(plus2).toEqual(base);
      expect(minus1).toEqual(base);
    }

    // Boundary 0 === 480 exact wrap
    expect(computeShiftLighting(0, 'den-1', true)).toEqual(computeShiftLighting(480, 'den-1', true));

    // Non-finite inputs never produce NaN and fall back cleanly to midday reference
    const midday = computeShiftLighting(MIDDAY_REFERENCE_MIN, 'den-1', true);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const out = computeShiftLighting(bad, 'den-1', true);
      assertValidState(out);
      expect(out).toEqual(midday);
    }
  });

  it('returns constant crisp midday daylight with nightFactor = 0 when enabled = false', () => {
    for (const site of SITES) {
      const ref = computeShiftLighting(MIDDAY_REFERENCE_MIN, site, false);
      assertValidState(ref);
      expect(ref.nightFactor).toBe(0);
      expect(ref.bgColor).toBe(parseHex24(getSiteVisuals(site).bg));

      for (const t of [-90, 0, 60, 180, 355, 445, 479, 999, Number.NaN]) {
        expect(computeShiftLighting(t, site, false)).toEqual(ref);
      }
    }
  });

  it('distinctly characterizes morning, midday, golden shift change, and twilight phases', () => {
    const morning = computeShiftLighting(60, 'den-1', true);
    const midday = computeShiftLighting(220, 'den-1', true);
    const golden = computeShiftLighting(355, 'den-1', true);
    const twilight = computeShiftLighting(445, 'den-1', true);

    for (const s of [morning, midday, golden, twilight]) assertValidState(s);

    // Morning: crisp cool daylight, sun lower and east-shifted relative to midday
    const [mr, , mb] = unpackRgb(morning.sunColor);
    expect(morning.nightFactor).toBe(0);
    expect(mb).toBeGreaterThanOrEqual(mr);
    expect(morning.sunDir[1]).toBeLessThan(midday.sunDir[1]);
    expect(morning.sunDir[0]).toBeGreaterThan(0);

    // Midday: bright neutral daylight, high north-west sun, nightFactor = 0
    expect(midday.nightFactor).toBe(0);
    expect(midday.sunDir[0]).toBeLessThan(0);
    expect(midday.sunDir[1]).toBeGreaterThan(0.8);

    // Golden shift change: warm amber key tint, lower sun for slightly longer soft shadows
    const [gr, , gb] = unpackRgb(golden.sunColor);
    const [dr, , db] = unpackRgb(midday.sunColor);
    expect(gr - gb).toBeGreaterThan(dr - db + 0.12);
    expect(golden.sunDir[1]).toBeLessThan(midday.sunDir[1] - 0.1);
    expect(golden.shadowOpacity).toBeGreaterThan(twilight.shadowOpacity);

    // Twilight: cool slate-blue skylight ambience, nightFactor rises smoothly to ~0.72
    const [tr, , tb] = unpackRgb(twilight.hemiSky);
    expect(tb).toBeGreaterThan(tr + 0.1);
    expect(twilight.nightFactor).toBeCloseTo(0.72, 2);
    expect(twilight.nightFactor).toBeGreaterThan(golden.nightFactor);
  });

  it('harmonizes all 4 regional sites and overflow shards respecting getSiteVisuals', () => {
    const states = Object.fromEntries(SITES.map((s) => [s, computeShiftLighting(355, s, true)])) as Record<
      (typeof SITES)[number],
      ShiftLightingState
    >;

    // All 4 sites produce distinct background colors harmonized with their site palette
    const bgSet = new Set(SITES.map((s) => states[s].bgColor));
    expect(bgSet.size).toBe(4);

    // PHX-3 cleanroom carries higher environment sheen; ABQ-4 golden hour is warmest; SLC-2 sky has higher green tint
    expect(states['phx-3'].envIntensity).toBeGreaterThan(states['den-1'].envIntensity);
    expect(states['phx-3'].envIntensity).toBeGreaterThan(states['abq-4'].envIntensity);

    const [abqR, , abqB] = unpackRgb(states['abq-4'].sunColor);
    const [phxR, , phxB] = unpackRgb(states['phx-3'].sunColor);
    expect(abqR - abqB).toBeGreaterThan(phxR - phxB);

    const [, slcG, slcB] = unpackRgb(computeShiftLighting(220, 'slc-2', true).hemiSky);
    const [slcR] = unpackRgb(computeShiftLighting(220, 'slc-2', true).hemiSky);
    expect(slcG).toBeGreaterThanOrEqual(slcR);
    expect(slcB).toBeGreaterThan(0.9);

    // Overflow site IDs resolve identically to their canonical regional shard
    expect(computeShiftLighting(320, 'den-4', true)).toEqual(computeShiftLighting(320, 'den-1', true));
    expect(computeShiftLighting(320, 'slc-5', true)).toEqual(computeShiftLighting(320, 'slc-2', true));
    expect(computeShiftLighting(320, 'phx-6', true)).toEqual(computeShiftLighting(320, 'phx-3', true));
    expect(computeShiftLighting(320, 'abq-2', true)).toEqual(computeShiftLighting(320, 'abq-4', true));
  });

  it('guarantees >= 75% readability floor across every minute and every site (never pitch black)', () => {
    for (const site of SITES) {
      const midday = computeShiftLighting(MIDDAY_REFERENCE_MIN, site, true);
      const middayIllum = effectiveIllumination(midday);
      const middayBgLuma = luma(midday.bgColor);

      for (let t = 0; t < SHIFT_DURATION_MIN; t += 2) {
        const s = computeShiftLighting(t, site, true);
        assertValidState(s);

        // Effective PBR top-surface illumination stays >= 75% of midday
        expect(effectiveIllumination(s)).toBeGreaterThanOrEqual(middayIllum * 0.75);
        // Background & fog stay bright and legible (>= 75% of midday luma and never dark)
        expect(luma(s.bgColor)).toBeGreaterThanOrEqual(middayBgLuma * 0.75);
        expect(luma(s.bgColor)).toBeGreaterThanOrEqual(0.55);
        expect(luma(s.fogColor)).toBeGreaterThanOrEqual(0.58);
        // Key & hemisphere intensities stay well above darkness thresholds
        expect(s.hemiIntensity).toBeGreaterThanOrEqual(1.5);
        expect(s.sunIntensity).toBeGreaterThanOrEqual(0.85);
      }
    }
  });

  it('is smoothly continuous across every 1-minute step including the 479 -> 0 wrap boundary', () => {
    for (const site of SITES) {
      let prev = computeShiftLighting(SHIFT_DURATION_MIN - 1, site, true);
      for (let t = 0; t < SHIFT_DURATION_MIN; t++) {
        const cur = computeShiftLighting(t, site, true);
        assertValidState(cur);

        expect(Math.abs(cur.nightFactor - prev.nightFactor)).toBeLessThan(0.035);
        expect(Math.abs(cur.sunIntensity - prev.sunIntensity)).toBeLessThan(0.03);
        expect(Math.abs(cur.hemiIntensity - prev.hemiIntensity)).toBeLessThan(0.03);
        expect(Math.abs(cur.shadowOpacity - prev.shadowOpacity)).toBeLessThan(0.01);
        expect(Math.abs(cur.envIntensity - prev.envIntensity)).toBeLessThan(0.01);

        const dot =
          cur.sunDir[0] * prev.sunDir[0] +
          cur.sunDir[1] * prev.sunDir[1] +
          cur.sunDir[2] * prev.sunDir[2];
        expect(dot).toBeGreaterThan(0.996);

        const [pr, pg, pb] = unpackRgb(prev.bgColor);
        const [cr, cg, cb] = unpackRgb(cur.bgColor);
        expect(Math.max(Math.abs(cr - pr), Math.abs(cg - pg), Math.abs(cb - pb))).toBeLessThan(0.03);

        prev = cur;
      }
    }
  });
});

describe('MaterialSuite, CabBackdrop, and Fx3DLayer Node safety', () => {
  it('constructs MaterialSuite PBR presets, boosts emissive by nightFactor, and disposes cleanly', () => {
    const suite = new MaterialSuite();
    expect(suite.matte.roughness).toBeCloseTo(0.88, 2);
    expect(suite.matte.metalness).toBeCloseTo(0.04, 2);
    expect(suite.satin.roughness).toBeCloseTo(0.50, 2);
    expect(suite.satin.metalness).toBeCloseTo(0.16, 2);
    expect(suite.metal.roughness).toBeCloseTo(0.28, 2);
    expect(suite.metal.metalness).toBeCloseTo(0.62, 2);
    expect(suite.glass.transparent).toBe(true);
    expect(suite.faint.opacity).toBeCloseTo(0.025, 3);
    expect(suite.get('metal', true)).toBe(suite.roundMetal);
    expect(suite.get('emissive', false)).toBe(suite.emissive);

    const dayEmissive = suite.emissive.emissiveIntensity;
    suite.setNightFactor(0.72);
    expect(suite.emissive.emissiveIntensity).toBeGreaterThan(dayEmissive + 0.5);
    expect(suite.roundEmissive.emissiveIntensity).toBe(suite.emissive.emissiveIntensity);

    const colorTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const roughTex = new THREE.DataTexture(new Uint8Array([160, 160, 160, 255]), 1, 1);
    const floorMat = createFloorMaterial(colorTex, roughTex);
    expect(floorMat).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(floorMat.map).toBe(colorTex);
    expect(floorMat.roughnessMap).toBe(roughTex);

    floorMat.dispose();
    colorTex.dispose();
    roughTex.dispose();
    suite.dispose();
  });

  it('updates CabBackdrop visibility/bounds and scales headlight opacity smoothly', () => {
    const scene = new THREE.Scene();
    const backdrop = new CabBackdrop(scene);
    expect(backdrop.group.visible).toBe(false);
    backdrop.update({ w: 40, h: 24 }, 'abq-4', computeShiftLighting(355, 'abq-4', true));
    backdrop.setVisible(true);
    expect(backdrop.group.visible).toBe(true);
    backdrop.dispose();
    expect(backdrop.group.parent).toBeNull();

    expect(computeHeadlightOpacity(0)).toBeCloseTo(0.08, 4);
    expect(computeHeadlightOpacity(0.72)).toBeCloseTo(0.36, 4);
    expect(computeHeadlightOpacity(1)).toBeGreaterThan(0.36);
  });

  it('updates Fx3DLayer instances and respects reducedMotion', () => {
    const scene = new THREE.Scene();
    const fx = new Fx3DLayer(scene);
    const particles: Particle[] = [
      {
        kind: 'spark',
        x: 5,
        y: 6,
        z: 0.8,
        vx: 1,
        vy: 0,
        vz: 1,
        gravity: -5,
        size: 0.08,
        ageMs: 100,
        lifeMs: 500,
        color: '#22C55E',
        alpha: 0.9,
      },
    ];
    const skids: SkidMark[] = [
      {
        x0: 4,
        y0: 5,
        x1: 4.5,
        y1: 5.1,
        width: 0.08,
        ageMs: 200,
        lifeMs: 4000,
        color: '#1E293B',
        alpha: 0.35,
      },
    ];
    const vehicle = {
      id: 'v1',
      type: 'counterbalance',
      px: 5,
      py: 6,
      angle: 0,
      speedNow: 3.2,
      state: 'driven',
      humanCharging: false,
      stunnedUntil: 0,
    } as unknown as Vehicle;
    const poses = new Map<string, Pose>([['v1', { x: 5, y: 6, a: 0 }]]);

    fx.update(particles, skids, [vehicle], poses, 0.72, false, {
      chargers: [{ x: 2, y: 2 }],
      nowMs: 1200,
    });
    expect(fx.particles.sparkMesh.count).toBe(1);
    expect(fx.skids.mesh.count).toBe(1);
    expect(fx.headlights.mesh.count).toBe(1);
    expect(fx.beacons.mesh.count).toBeGreaterThanOrEqual(2);

    // Under reducedMotion, particles and skids clear while headlights stay active
    fx.update(particles, skids, [vehicle], poses, 0.72, true, { nowMs: 1200 });
    expect(fx.particles.sparkMesh.count).toBe(0);
    expect(fx.particles.mesh.count).toBe(0);
    expect(fx.skids.mesh.count).toBe(0);
    expect(fx.headlights.mesh.count).toBe(1);

    fx.dispose();
    expect(fx.group.parent).toBeNull();
  });
});
