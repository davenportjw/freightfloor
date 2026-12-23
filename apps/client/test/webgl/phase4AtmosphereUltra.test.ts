import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createWorld, type Vehicle } from '@warehouse/sim';
import type { Particle } from '../../src/render/types.js';
import { readGraphicsQualityPref } from '../../src/state/storage.js';
import { SunbeamLayer3D } from '../../src/webgl/atmosphere.js';
import { computeShiftLighting, MIDDAY_REFERENCE_MIN } from '../../src/webgl/environment.js';
import { Fx3DLayer, ParticleBatch3D } from '../../src/webgl/fx3d.js';
import {
  EXPANSION_JOINT_STRIDE_TILES,
  stepExpansionJointThump,
  type ExpansionJointThumpState,
} from '../../src/webgl/isoCameraMath.js';
import { computePostFxParams } from '../../src/webgl/postfx.js';
import {
  buildWarehouseLifeSpecs,
  CRANE_GIRDER_Y_M,
  CRANE_HOOK_MIN_Y_M,
  evalBridgeCranePose,
  WarehouseLife3D,
} from '../../src/webgl/warehouseLife.js';
import {
  buildExteriorRainAnchors,
  computeWeatherState,
  RAIN_CEILING_Y_M,
  RAIN_WIND_X_PER_M,
  RAIN_WIND_Z_PER_M,
  SPLASH_OFFSET_X_M,
  SPLASH_OFFSET_Z_M,
  Weather3D,
} from '../../src/webgl/weather3d.js';
import { TILE_M } from '../../src/render/liftGeometry.js';

describe('Phase 4: WarehouseLife3D (overhead travelling bridge cranes & instanced micro-clutter)', () => {
  it('places rack corner guards, mirrors, fire stations, and high-clearance cranes across all 4 sites', () => {
    for (const siteId of ['den-1', 'slc-2', 'phx-3', 'abq-4'] as const) {
      const world = createWorld({ seed: 5, siteId });
      const specs = buildWarehouseLifeSpecs(world.map, siteId);

      expect(specs.boxes.length).toBeGreaterThan(20);
      expect(specs.cyls.length).toBeGreaterThan(20);
      expect(specs.mirrors.length).toBeGreaterThan(0);
      expect(specs.cranes).toHaveLength(2);

      // Crane motion stays well above 4.6 m racks and freezes calmly under reducedMotion.
      const p0 = evalBridgeCranePose(specs.cranes[0]!, 0, false);
      const p1 = evalBridgeCranePose(specs.cranes[0]!, 4500, false);
      expect(p0.hookY).toBeGreaterThanOrEqual(CRANE_HOOK_MIN_Y_M);
      expect(p1.hookY).toBeGreaterThanOrEqual(CRANE_HOOK_MIN_Y_M);
      expect(CRANE_GIRDER_Y_M).toBeGreaterThan(p0.hookY);
      expect(p1.bridgeZ).not.toBeCloseTo(p0.bridgeZ, 4);

      const r0 = evalBridgeCranePose(specs.cranes[0]!, 0, true);
      const r1 = evalBridgeCranePose(specs.cranes[0]!, 9000, true);
      expect(r1.bridgeZ).toBeCloseTo(r0.bridgeZ, 6);
      expect(r1.trolleyX).toBeCloseTo(r0.trolleyX, 6);
    }
  });

  it('keeps overhead cranes strictly hidden in Iso view and hides clutter cleanly on Low quality', () => {
    const world = createWorld({ seed: 9, siteId: 'den-1' });
    const scene = new THREE.Scene();
    const life = new WarehouseLife3D(scene);
    const lighting = computeShiftLighting(MIDDAY_REFERENCE_MIN, 'den-1', true);

    life.rebuild(world.map, 'den-1');

    // Iso + High: clutter visible, overhead cranes hidden.
    life.update({
      showOverhead: false,
      showClutter: true,
      nowMs: 1200,
      reducedMotion: false,
      effNight: 0,
      lighting,
    });
    expect(life.clutterGroup.visible).toBe(true);
    expect(life.overheadGroup.visible).toBe(false);
    expect(life.craneSatinMesh.count).toBe(0);

    // Chase + High: cranes & strobes live.
    life.update({
      showOverhead: true,
      showClutter: true,
      nowMs: 2400,
      reducedMotion: false,
      effNight: 0.4,
      lighting,
    });
    expect(life.overheadGroup.visible).toBe(true);
    expect(life.craneSatinMesh.count).toBeGreaterThanOrEqual(6);
    expect(life.craneMetalMesh.count).toBeGreaterThanOrEqual(8);

    // Low quality: strips both clutter and cranes cleanly.
    life.update({
      showOverhead: true,
      showClutter: false,
      nowMs: 2400,
      reducedMotion: false,
      effNight: 0.4,
      lighting,
    });
    expect(life.clutterGroup.visible).toBe(false);
    expect(life.overheadGroup.visible).toBe(false);

    life.dispose();
    expect(life.group.parent).toBeNull();
  });
});

describe('Phase 4: Weather3D (exterior-only rain streaks & wet asphalt modulation)', () => {
  it('keeps every raindrop trajectory (0..18 m fall + wind drift) and splash ring strictly outside the building footprint', () => {
    for (const dims of [
      { w: 32, h: 24 },
      { w: 40, h: 30 },
      { w: 48, h: 36 },
    ]) {
      const wM = dims.w * TILE_M;
      const hM = dims.h * TILE_M;
      const anchors = buildExteriorRainAnchors(dims, 420);
      expect(anchors).toHaveLength(420);

      for (const a of anchors) {
        // Sweep entire vertical fall from ceiling to ground + wind drift.
        for (const fall of [0, RAIN_CEILING_Y_M * 0.5, RAIN_CEILING_Y_M]) {
          const rx = a.x + fall * RAIN_WIND_X_PER_M;
          const rz = a.z + fall * RAIN_WIND_Z_PER_M;
          const inside = rx >= 0 && rx <= wM && rz >= 0 && rz <= hM;
          expect(inside).toBe(false);
        }
        // Verify splash ring landing point never enters the building footprint either.
        const sx = a.x + SPLASH_OFFSET_X_M;
        const sz = a.z + SPLASH_OFFSET_Z_M;
        const splashInside = sx >= 0 && sx <= wM && sz >= 0 && sz <= hM;
        expect(splashInside).toBe(false);
      }
    }
  });

  it('respects regional climate, crisis storms, quality tiers, reducedMotion, and hides indoors in Chase/Cab', () => {
    // Midday clear vs twilight alpine shower vs brownout storm.
    expect(computeWeatherState({ siteId: 'den-1', nightFactor: 0, quality: 'high' }).isRaining).toBe(false);
    const denTwilight = computeWeatherState({ siteId: 'den-1', nightFactor: 0.72, quality: 'high' });
    const abqTwilight = computeWeatherState({ siteId: 'abq-4', nightFactor: 0.45, quality: 'high' });
    expect(denTwilight.isRaining).toBe(true);
    expect(denTwilight.rainIntensity).toBeGreaterThan(abqTwilight.rainIntensity);
    expect(denTwilight.apronWetness).toBeGreaterThan(0.3);

    const storm = computeWeatherState({ siteId: 'phx-3', nightFactor: 0.1, crisisKind: 'brownout', quality: 'ultra' });
    expect(storm.isRaining).toBe(true);
    expect(storm.rainIntensity).toBeGreaterThan(0.6);

    // Strictly off under reducedMotion, visualFx=false, or Low/Medium quality.
    expect(computeWeatherState({ siteId: 'den-1', nightFactor: 0.9, crisisKind: 'brownout', reducedMotion: true }).isRaining).toBe(false);
    expect(computeWeatherState({ siteId: 'den-1', nightFactor: 0.9, crisisKind: 'brownout', visualFx: false }).isRaining).toBe(false);
    expect(computeWeatherState({ siteId: 'den-1', nightFactor: 0.9, quality: 'low' }).isRaining).toBe(false);
    expect(computeWeatherState({ siteId: 'den-1', nightFactor: 0.9, quality: 'medium' }).isRaining).toBe(false);

    const world = createWorld({ seed: 3, siteId: 'den-1' });
    const scene = new THREE.Scene();
    const weather = new Weather3D(scene);
    weather.rebuild(world.map, 'den-1');

    // Iso raining -> rain & splash meshes visible.
    weather.update(true, 1500, { siteId: 'den-1', nightFactor: 0.75, quality: 'high' });
    expect(weather.group.visible).toBe(true);
    expect(weather.rainMesh.count).toBeGreaterThan(10);
    expect(weather.splashMesh.count).toBeGreaterThan(4);

    // Chase/Cab (!isIso) -> strictly hidden indoors!
    weather.update(false, 1600, { siteId: 'den-1', nightFactor: 0.75, quality: 'high' });
    expect(weather.group.visible).toBe(false);
    expect(weather.rainMesh.count).toBe(0);

    weather.dispose();
    expect(weather.group.parent).toBeNull();
  });
});

describe('Phase 4: Volumetric Sunbeams, HDR Sparks, Lit Smoke & Semi Diesel Exhaust', () => {
  it('animates sunbeam dust-mote time uniform with nowMs and freezes to 0 under reducedMotion', () => {
    const world = createWorld({ seed: 2, siteId: 'slc-2' });
    const scene = new THREE.Scene();
    const beams = new SunbeamLayer3D(scene);
    beams.rebuild(world.map, 'slc-2');
    const lighting = computeShiftLighting(MIDDAY_REFERENCE_MIN, 'slc-2', true);

    beams.update(lighting, 0, { visible: true, nowMs: 4200, reducedMotion: false });
    expect(beams.shaderUniforms.uBeamTime.value).toBeCloseTo(4.2, 4);

    beams.update(lighting, 0, { visible: true, nowMs: 9900, reducedMotion: true });
    expect(beams.shaderUniforms.uBeamTime.value).toBe(0);

    beams.dispose();
  });

  it('routes sparks to additive HDR velocity-stretched sparkMesh and emits semi-truck diesel exhaust puffs', () => {
    const scene = new THREE.Scene();
    const batch = new ParticleBatch3D(scene, 64);

    const spark: Particle = {
      kind: 'spark',
      x: 5,
      y: 6,
      z: 0.04,
      vx: 2.2,
      vy: 0.5,
      vz: -1.8,
      gravity: -8,
      size: 0.05,
      ageMs: 50,
      lifeMs: 400,
      color: '#F59E0B',
      alpha: 0.9,
    };
    const smoke: Particle = {
      kind: 'dust',
      x: 5,
      y: 6,
      z: 0.3,
      vx: 0.1,
      vy: 0.1,
      vz: 0.4,
      gravity: 0.1,
      size: 0.12,
      ageMs: 100,
      lifeMs: 800,
      color: '#CBD5E1',
      alpha: 0.5,
    };

    batch.setHemisphereLighting(0xffd79e, 0.35);
    batch.update([spark, smoke]);
    expect(batch.sparkMesh.count).toBe(1);
    expect(batch.puffMesh.count).toBe(1);
    expect(batch.mesh.count).toBe(0);
    expect((batch.sparkMesh.material as THREE.MeshBasicMaterial).blending).toBe(THREE.AdditiveBlending);

    // Fx3DLayer emits rising diesel exhaust puffs from active dock semi rigs and clears on reducedMotion.
    const fx = new Fx3DLayer(scene);
    const v = { id: 'v1', type: 'counterbalance', px: 4, py: 4, angle: 0, speedNow: 0, state: 'idle' } as unknown as Vehicle;
    const poses = new Map([['v1', { x: 4, y: 4, a: 0 }]]);
    const rigs = [{ dockX: 0.95, cy: 5.5, dx: 0, dir: -1 as const, active: true }];
    for (let step = 0; step < 5; step++) {
      fx.update([], [], [v], poses, 0.2, false, { dtMs: 80, nowMs: step * 80, rigExhausts: rigs });
    }
    expect(fx.particles.puffMesh.count).toBeGreaterThan(0);

    fx.update([], [], [v], poses, 0.2, true, { dtMs: 80, nowMs: 500, rigExhausts: rigs });
    expect(fx.particles.puffMesh.count).toBe(0);

    batch.dispose();
    fx.dispose();
  });
});

describe('Phase 4: GraphicsQuality Presets, Expansion-Joint Thump & Zero Wall-Clock Discipline', () => {
  it('maps Low / Medium / High / Ultra quality presets to exact PostFX pass matrices', () => {
    const low = computePostFxParams({ quality: 'low', postFxEnabled: true, reducedMotion: false });
    expect(low.useComposer).toBe(false);
    expect(low.useGtao).toBe(false);
    expect(low.useFxaa).toBe(false);

    const med = computePostFxParams({ quality: 'medium', postFxEnabled: true, reducedMotion: false });
    expect(med.useComposer).toBe(true);
    expect(med.useGtao).toBe(false);
    expect(med.useFxaa).toBe(false);

    const high = computePostFxParams({ quality: 'high', postFxEnabled: true, reducedMotion: false });
    expect(high.useComposer).toBe(true);
    expect(high.useGtao).toBe(true);
    expect(high.gtaoSamples).toBe(12);
    expect(high.useFxaa).toBe(false);

    const ultra = computePostFxParams({ quality: 'ultra', postFxEnabled: true, reducedMotion: false });
    expect(ultra.useComposer).toBe(true);
    expect(ultra.useGtao).toBe(true);
    expect(ultra.gtaoSamples).toBe(16);
    expect(ultra.useFxaa).toBe(true);

    // Query override takes precedence over storage.
    expect(readGraphicsQualityPref(null, '?quality=ultra')).toBe('ultra');
    expect(readGraphicsQualityPref(null, '?quality=low')).toBe('low');
    expect(readGraphicsQualityPref(null, '?quality=invalid')).toBe('high');
  });

  it('triggers subtle damped expansion-joint thump across 4-tile slab seams and zeros when disabled', () => {
    const state: ExpansionJointThumpState = { lastCellX: null, lastCellY: null, impulse: 0 };
    const init = stepExpansionJointThump(EXPANSION_JOINT_STRIDE_TILES - 0.1, 2.0, 3.0, 16, state, true);
    expect(init.dyM).toBe(0);

    // Crosses 4-tile expansion seam at speed -> triggers crisp downward suspension dip.
    const crossed = stepExpansionJointThump(EXPANSION_JOINT_STRIDE_TILES + 0.1, 2.0, 3.0, 16, state, true);
    expect(crossed.dyM).toBeLessThan(-0.005);
    expect(crossed.pitchRad).toBeLessThan(0);

    // Decays smoothly across subsequent frames.
    const decayed = stepExpansionJointThump(EXPANSION_JOINT_STRIDE_TILES + 0.25, 2.0, 3.0, 80, state, true);
    expect(Math.abs(decayed.dyM)).toBeLessThan(Math.abs(crossed.dyM));

    // Disabled / reducedMotion zeros immediately.
    const off = stepExpansionJointThump(EXPANSION_JOINT_STRIDE_TILES + 0.3, 2.0, 3.0, 16, state, false);
    expect(off.dyM).toBe(0);
    expect(off.pitchRad).toBe(0);
  });

  it('contains zero wall-clock calls inside new Phase 4 WebGL modules', () => {
    for (const rel of ['../../src/webgl/warehouseLife.ts', '../../src/webgl/weather3d.ts']) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
      expect(src).not.toMatch(/performance\.now\s*\(/);
      expect(src).not.toMatch(/\bDate\.now\s*\(/);
    }
  });
});
