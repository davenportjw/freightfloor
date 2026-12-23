import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createWorld, type Vehicle } from '@warehouse/sim';
import { PrimRecorder } from '../../src/fpv/boxSink.js';
import { TILE_M } from '../../src/render/liftGeometry.js';
import type { Pose } from '../../src/render/motion.js';
import type { SkidMark } from '../../src/render/types.js';
import {
  buildSunbeamSpecs,
  CLERESTORY_MID_Y_M,
  CLERESTORY_PAD_Z_M,
  computeSunbeamOpacity,
  CURTAIN_BOTTOM_Y_M,
  CURTAIN_MAX_DOORWAY_TILES,
  CURTAIN_STRIPS_PER_TILE,
  CURTAIN_TOP_Y_M,
  findColdCurtainDoorways,
  StripCurtainLayer3D,
  SunbeamLayer3D,
} from '../../src/webgl/atmosphere.js';
import { computeShiftLighting, MIDDAY_REFERENCE_MIN } from '../../src/webgl/environment.js';
import {
  computePointLightIntensity,
  DriftBoostFx3D,
  Fx3DLayer,
  MAX_POOL_POINT_LIGHTS,
  MAX_SHIFT_WEAR,
  ParticleBatch3D,
  PERSISTENT_SKID_Y_M,
  PersistentSkidBatch3D,
  POINT_LIGHT_BEACON_Y_M,
  POINT_LIGHT_DECAY,
  POINT_LIGHT_DISTANCE_M,
  PointLightPool3D,
  SKID_Y_M,
} from '../../src/webgl/fx3d.js';

function makeVehicle(
  id: string,
  px: number,
  py: number,
  opts: {
    speedNow?: number;
    angle?: number;
    boost?: boolean;
    state?: string;
    humanCharging?: boolean;
  } = {},
): Vehicle {
  return {
    id,
    type: 'counterbalance',
    px,
    py,
    angle: opts.angle ?? 0,
    speedNow: opts.speedNow ?? 2.5,
    state: opts.state ?? 'driven',
    humanCharging: opts.humanCharging ?? false,
    stunnedUntil: 0,
    input: { up: false, down: false, left: false, right: false, boost: Boolean(opts.boost) },
  } as unknown as Vehicle;
}

function makeSkid(x0: number, y0: number, x1: number, y1: number, alpha = 0.34): SkidMark {
  return {
    x0,
    y0,
    x1,
    y1,
    width: 0.08,
    ageMs: 0,
    lifeMs: 5500,
    color: '#1E293B',
    alpha,
  };
}

describe('SunbeamLayer3D & buildSunbeamSpecs (clerestory volumetric light shafts)', () => {
  it('builds north & south clerestory specs matching CabBackdrop geometry with distinct site character', () => {
    const denWorld = createWorld({ seed: 1, siteId: 'den-1' });
    const slcWorld = createWorld({ seed: 2, siteId: 'slc-2' });
    const phxWorld = createWorld({ seed: 3, siteId: 'phx-3' });
    const abqWorld = createWorld({ seed: 4, siteId: 'abq-4' });

    const den = buildSunbeamSpecs(denWorld.map, 'den-1');
    const slc = buildSunbeamSpecs(slcWorld.map, 'slc-2');
    const phx = buildSunbeamSpecs(phxWorld.map, 'phx-3');
    const abq = buildSunbeamSpecs(abqWorld.map, 'abq-4');

    expect(den.length).toBeGreaterThanOrEqual(6);
    expect(den.some((s) => s.wall === 'north')).toBe(true);
    expect(den.some((s) => s.wall === 'south')).toBe(true);
    for (const s of den) {
      expect(s.originY).toBeCloseTo(CLERESTORY_MID_Y_M, 6);
      if (s.wall === 'north') {
        expect(s.originZ).toBeCloseTo(-CLERESTORY_PAD_Z_M + 0.1, 4);
      } else {
        expect(s.originZ).toBeCloseTo(denWorld.map.h * TILE_M + CLERESTORY_PAD_Z_M - 0.1, 4);
      }
    }

    // Distinct regional tinting across DEN, SLC, PHX, ABQ
    const tints = new Set([den[0]!.siteTint, slc[0]!.siteTint, phx[0]!.siteTint, abq[0]!.siteTint]);
    expect(tints.size).toBe(4);
    expect(buildSunbeamSpecs({ w: 0, h: 0 }, 'den-1')).toEqual([]);
  });

  it('scales opacity with (1 - effNight), fades out at night/brownout, tilts with sunDir, and hides in Iso', () => {
    expect(computeSunbeamOpacity(0, 0.15, false)).toBeCloseTo(0.15, 6);
    expect(computeSunbeamOpacity(0.35, 0.15, false)).toBeGreaterThan(0);
    expect(computeSunbeamOpacity(0.35, 0.15, false)).toBeLessThan(0.15);
    expect(computeSunbeamOpacity(0.85, 0.15, false)).toBe(0);
    expect(computeSunbeamOpacity(0.0, 0.15, true)).toBe(0);

    const world = createWorld({ seed: 7, siteId: 'abq-4' });
    const scene = new THREE.Scene();
    const layer = new SunbeamLayer3D(scene);
    expect(layer.material.blending).toBe(THREE.AdditiveBlending);
    expect(layer.material.depthWrite).toBe(false);

    layer.rebuild(world.map, 'abq-4');
    expect(layer.getSpecs().length).toBeGreaterThanOrEqual(6);

    const morning = computeShiftLighting(60, 'abq-4', true);
    const golden = computeShiftLighting(355, 'abq-4', true);

    // Visible in Chase/Cab during morning daylight
    layer.update(morning, 0, { visible: true, isBrownout: false });
    expect(layer.group.visible).toBe(true);
    expect(layer.mesh.count).toBe(layer.getSpecs().length);
    const morningOpacity = layer.material.opacity;
    expect(morningOpacity).toBeGreaterThan(0.1);

    const mMorning = new THREE.Matrix4();
    const mGolden = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();
    const qMorning = new THREE.Quaternion();
    const qGolden = new THREE.Quaternion();
    layer.mesh.getMatrixAt(0, mMorning);
    mMorning.decompose(p, qMorning, s);

    // Golden hour tilts shafts smoothly along sunDir and reduces opacity smoothly with nightFactor
    layer.update(golden, golden.nightFactor, { visible: true, isBrownout: false });
    expect(layer.group.visible).toBe(true);
    expect(layer.material.opacity).toBeLessThan(morningOpacity);
    expect(layer.material.opacity).toBeGreaterThan(0);
    layer.mesh.getMatrixAt(0, mGolden);
    mGolden.decompose(p, qGolden, s);
    expect(Math.abs(qMorning.dot(qGolden))).toBeLessThan(0.995);

    // Brownout fades shafts completely out
    layer.update(morning, 0.68, { visible: true, isBrownout: true });
    expect(layer.group.visible).toBe(false);
    expect(layer.material.opacity).toBe(0);

    // Hidden in Iso or when shiftLighting/visualFx disabled
    layer.update(computeShiftLighting(MIDDAY_REFERENCE_MIN, 'abq-4', true), 0, { visible: false });
    expect(layer.group.visible).toBe(false);
    expect(layer.material.opacity).toBe(0);

    layer.dispose();
    expect(layer.group.parent).toBeNull();
  });
});

describe('StripCurtainLayer3D & findColdCurtainDoorways (interactive PVC strip curtains)', () => {
  it('detects 1–4 tile open cold-storage doorways across all 4 sites and on custom maps', () => {
    for (const siteId of ['den-1', 'slc-2', 'phx-3', 'abq-4'] as const) {
      const world = createWorld({ seed: 10, siteId });
      const doors = findColdCurtainDoorways(world.map);
      expect(doors.length).toBeGreaterThan(0);
      for (const dw of doors) {
        expect(dw.spanTiles).toBeGreaterThanOrEqual(1);
        expect(dw.spanTiles).toBeLessThanOrEqual(CURTAIN_MAX_DOORWAY_TILES);
      }
    }

    // Synthetic cold room with walls leaving a 2-tile west doorway and a 6-tile north opening (>4 skipped).
    const w = 14;
    const h = 12;
    const staticBlock = new Uint8Array(w * h);
    // Block west side of cold room (x=4, y=3..8) except y=5,6 -> exact 2-tile doorway!
    for (let y = 3; y <= 8; y++) {
      if (y !== 5 && y !== 6) staticBlock[y * w + 4] = 1;
    }
    // Block east & south sides completely
    for (let y = 3; y <= 8; y++) staticBlock[y * w + 9] = 1;
    for (let x = 4; x <= 9; x++) staticBlock[8 * w + x] = 1;

    const customDoors = findColdCurtainDoorways({
      w,
      h,
      areas: [{ kind: 'cold', x: 4, y: 3, w: 6, h: 6, name: 'Freezer' }],
      staticBlock,
    });
    // North edge has x=5..8 open (4 tiles -> qualifies), west edge has y=5..6 open (2 tiles -> qualifies).
    expect(customDoors.some((d) => d.axis === 'y' && d.spanTiles === 2 && d.gx === 4 && d.gy === 6)).toBe(true);
    expect(customDoors.some((d) => d.axis === 'x' && d.spanTiles === 4 && d.gy === 3)).toBe(true);
  });

  it('swings PVC strips outward via damped spring when vehicles pass within 1.2 tiles and stays vertical under reducedMotion', () => {
    const world = createWorld({ seed: 15, siteId: 'den-1' });
    const scene = new THREE.Scene();
    const curtains = new StripCurtainLayer3D(scene);
    curtains.rebuild(world.map, 'den-1');

    const doors = curtains.getDoorways();
    expect(doors.length).toBeGreaterThan(0);
    const expectedStrips = doors.reduce((sum, d) => sum + d.spanTiles * CURTAIN_STRIPS_PER_TILE, 0);
    expect(curtains.stripCount()).toBe(expectedStrips);
    expect(CURTAIN_TOP_Y_M).toBeCloseTo(2.55, 6);
    expect(CURTAIN_BOTTOM_Y_M).toBeCloseTo(0.22, 6);

    const door = doors[0]!;
    // Vehicle far away from every cold doorway (> 1.2 tiles) produces only tiny ambient draft, never big swing.
    const farV = makeVehicle('v1', 2, 2);
    const farPoses = new Map<string, Pose>([['v1', { x: 2, y: 2, a: 0 }]]);
    curtains.update([farV], farPoses, 16, 1000, false, true);
    expect(curtains.group.visible).toBe(true);
    expect(curtains.maxSwingAngle()).toBeLessThan(0.05);

    // Vehicle approaches within 0.35 tiles of the doorway -> strips swing smoothly outward!
    const nearX = door.gx + door.normalX * 0.35;
    const nearY = door.gy + door.normalY * 0.35;
    const nearV = makeVehicle('v1', nearX, nearY, { speedNow: 3.5 });
    const nearPoses = new Map<string, Pose>([['v1', { x: nearX, y: nearY, a: Math.PI / 2 }]]);
    for (let step = 0; step < 18; step++) {
      curtains.update([nearV], nearPoses, 16, 1100 + step * 16, false, true);
    }
    const swungMax = curtains.maxSwingAngle();
    expect(swungMax).toBeGreaterThan(0.35);

    // Vehicle drives away -> spring damps back smoothly toward vertical
    for (let step = 0; step < 60; step++) {
      curtains.update([farV], farPoses, 16, 1500 + step * 16, false, true);
    }
    expect(curtains.maxSwingAngle()).toBeLessThan(swungMax * 0.25);

    // reducedMotion keeps every strip strictly vertical (angle = 0) even with a forklift inside the doorway!
    curtains.update([nearV], nearPoses, 16, 3000, true, true);
    expect(curtains.maxSwingAngle()).toBe(0);
    expect(curtains.getStripAngles().every((a) => a === 0)).toBe(true);

    // visible = false hides cleanly
    curtains.update([nearV], nearPoses, 16, 3016, false, false);
    expect(curtains.group.visible).toBe(false);

    curtains.dispose();
    expect(curtains.group.parent).toBeNull();
  });
});

describe('PointLightPool3D, PersistentSkidBatch3D, and DriftBoostFx3D', () => {
  it('PointLightPool3D enforces max 3 lights, keeps visible=true (zero shader recompiles), elevates beacons clear of cab, and scales twilight/brownout bounce', () => {
    expect(computePointLightIntensity(0, false)).toBe(0);
    expect(computePointLightIntensity(0.19, false)).toBe(0);
    expect(computePointLightIntensity(0.2, false)).toBeGreaterThan(0);
    expect(computePointLightIntensity(0.72, false)).toBeGreaterThan(computePointLightIntensity(0.2, false));
    expect(computePointLightIntensity(0, true)).toBeGreaterThan(3.5);

    const scene = new THREE.Scene();
    const pool = new PointLightPool3D(scene, 9);
    expect(pool.lights).toHaveLength(MAX_POOL_POINT_LIGHTS);
    for (const l of pool.lights) {
      expect(l.decay).toBeCloseTo(POINT_LIGHT_DECAY, 6);
      expect(l.distance).toBeCloseTo(POINT_LIGHT_DISTANCE_M, 6);
      expect(l.castShadow).toBe(false);
      expect(l.visible).toBe(true);
    }

    const hero = makeVehicle('hero', 12, 10, { speedNow: 3.0 });
    const rival = makeVehicle('rival', 15, 11, { speedNow: 2.4 });
    const poses = new Map<string, Pose>([
      ['hero', { x: 12, y: 10, a: 0 }],
      ['rival', { x: 15, y: 11, a: 1.2 }],
    ]);
    const chargers = [{ x: 14, y: 14 }];
    const crisisBays = [{ x: 20, y: 12, kind: 'rush' }];

    // Bright midday: strictly 0 active lights, intensity = 0, visible remains true (no shader recompile)
    expect(
      pool.update([hero, rival], poses, 0.05, { myVid: 'hero', chargers, crisisBays, nowMs: 500 }),
    ).toBe(0);
    expect(pool.activeCount()).toBe(0);
    for (const l of pool.lights) {
      expect(l.intensity).toBe(0);
      expect(l.visible).toBe(true);
    }

    // Midday brownout activates all 3 slots: elevated hero beacon, crisis strobe, nearest rival beacon
    expect(
      pool.update([hero, rival], poses, 0.05, {
        myVid: 'hero',
        chargers,
        crisisBays,
        isBrownout: true,
        nowMs: 500,
      }),
    ).toBe(3);
    expect(pool.activeCount()).toBe(3);
    for (const l of pool.lights) {
      expect(l.visible).toBe(true);
      expect(l.intensity).toBeGreaterThan(0);
    }
    expect(pool.lights[0]!.position.y).toBeCloseTo(POINT_LIGHT_BEACON_Y_M, 6);
    expect(pool.lights[1]!.color.getHex()).toBe(0xef4444); // crimson crisis strobe

    // Twilight without crisis falls back slot 1 to charger pad (emerald standby / amber busy)
    expect(
      pool.update([hero, rival], poses, 0.65, { myVid: 'hero', chargers, nowMs: 600 }),
    ).toBe(3);
    expect(pool.lights[1]!.color.getHex()).toBe(0x4ade80);

    // Explicitly disabled drives intensity to 0 while keeping visible=true
    expect(
      pool.update([hero, rival], poses, 0.85, {
        myVid: 'hero',
        chargers,
        isBrownout: true,
        enabled: false,
      }),
    ).toBe(0);
    for (const l of pool.lights) {
      expect(l.intensity).toBe(0);
      expect(l.visible).toBe(true);
    }

    pool.dispose();
    expect(pool.group.parent).toBeNull();
  });

  it('ParticleBatch3D routes dust/puff/exhaust to soft billboard puffMesh and sparks/confetti/splash to octahedron mesh', () => {
    const scene = new THREE.Scene();
    const batch = new ParticleBatch3D(scene, 32);
    const cam = new THREE.PerspectiveCamera(58, 16 / 9, 0.1, 100);
    batch.update(
      [
        {
          kind: 'puff',
          x: 5,
          y: 5,
          z: 0.2,
          vx: 0.1,
          vy: 0,
          vz: 0.2,
          gravity: 0,
          size: 0.12,
          ageMs: 50,
          lifeMs: 500,
          color: '#E2E8F0',
          alpha: 0.45,
        },
        {
          kind: 'dust',
          x: 5.2,
          y: 5,
          z: 0.15,
          vx: -0.2,
          vy: 0,
          vz: 0.1,
          gravity: 0,
          size: 0.1,
          ageMs: 50,
          lifeMs: 500,
          color: '#CBD5E1',
          alpha: 0.4,
        },
        {
          kind: 'spark',
          x: 5.5,
          y: 5,
          z: 0.4,
          vx: 1.5,
          vy: 0.5,
          vz: 0.8,
          gravity: -6,
          size: 0.06,
          ageMs: 50,
          lifeMs: 400,
          color: '#F59E0B',
          alpha: 0.9,
        },
      ],
      cam,
    );
    expect(batch.puffMesh.count).toBe(2);
    expect(batch.puffMesh.visible).toBe(true);
    expect(batch.sparkMesh.count).toBe(1);
    expect(batch.sparkMesh.visible).toBe(true);
    batch.clear();
    expect(batch.puffMesh.count).toBe(0);
    expect(batch.sparkMesh.count).toBe(0);
    expect(batch.mesh.count).toBe(0);
    batch.dispose();
    expect(batch.puffMesh.parent).toBeNull();
  });

  it('PersistentSkidBatch3D records low-alpha shift wear at SKID_Y_M - 0.002, caps at 420, deduplicates, and clears cleanly', () => {
    const scene = new THREE.Scene();
    const wear = new PersistentSkidBatch3D(scene);
    expect(PERSISTENT_SKID_Y_M).toBeCloseTo(SKID_Y_M - 0.002, 6);

    const strong = makeSkid(5, 5, 5.4, 5.2, 0.36);
    const faint = makeSkid(6, 6, 6.4, 6.2, 0.12);

    expect(wear.update([strong, faint])).toBe(1);
    expect(wear.recordedCount()).toBe(1);
    expect(wear.mesh.count).toBe(1);
    expect(wear.mesh.visible).toBe(true);

    // Repeating same skid object reference on next frame does NOT duplicate!
    strong.ageMs += 16;
    expect(wear.update([strong])).toBe(0);
    expect(wear.recordedCount()).toBe(1);

    // Verify subtle low-alpha range [0.11, 0.15] and exact elevation SKID_Y_M - 0.002
    const alpha = wear.getInstanceAlpha(0);
    expect(alpha).toBeGreaterThanOrEqual(0.11);
    expect(alpha).toBeLessThanOrEqual(0.15);
    const m = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    wear.mesh.getMatrixAt(0, m);
    pos.setFromMatrixPosition(m);
    expect(pos.y).toBeCloseTo(SKID_Y_M - 0.002, 6);

    // Ring buffer caps strictly at MAX_SHIFT_WEAR (420)
    const many: SkidMark[] = [];
    for (let i = 0; i < MAX_SHIFT_WEAR + 80; i++) {
      many.push(makeSkid(i * 0.1, 2, i * 0.1 + 0.3, 2.1, 0.4));
    }
    wear.update(many);
    expect(wear.recordedCount()).toBe(MAX_SHIFT_WEAR);
    expect(wear.mesh.count).toBe(MAX_SHIFT_WEAR);

    // clearShiftWear resets cleanly
    wear.clearShiftWear();
    expect(wear.recordedCount()).toBe(0);
    expect(wear.mesh.count).toBe(0);
    expect(wear.mesh.visible).toBe(false);

    wear.dispose();
    expect(wear.mesh.parent).toBeNull();
  });

  it('DriftBoostFx3D emits floor slip-arcs on hard cornering, twin ribbons when boosting, and clears under reducedMotion', () => {
    const scene = new THREE.Scene();
    const fx = new DriftBoostFx3D(scene);

    const vStraight = makeVehicle('v1', 8, 8, { speedNow: 3.0, angle: 0, boost: false });
    const vBoost = makeVehicle('v2', 12, 8, { speedNow: 5.5, angle: 0, boost: true });
    const poses = new Map<string, Pose>([
      ['v1', { x: 8, y: 8, a: 0 }],
      ['v2', { x: 12, y: 8, a: 0 }],
    ]);

    // Frame 1 seeds prevAngles: straight truck has 0 arcs, boosting truck has 2 twin ribbons.
    fx.update([vStraight, vBoost], poses, 16, false);
    expect(fx.driftCount()).toBe(0);
    expect(fx.ribbonCount()).toBe(2);

    // Frame 2: v1 corners sharply (Δa = 0.08 rad in 16 ms = 5 rad/s × speed 3.0 = 15) -> slip-arc activates!
    poses.set('v1', { x: 8.1, y: 8.05, a: 0.08 });
    fx.update([vStraight, vBoost], poses, 16, false);
    expect(fx.driftCount()).toBe(1);
    expect(fx.ribbonCount()).toBe(2);

    // reducedMotion suppresses both slip-arcs and boost ribbons immediately.
    fx.update([vStraight, vBoost], poses, 16, true);
    expect(fx.driftCount()).toBe(0);
    expect(fx.ribbonCount()).toBe(0);
    expect(fx.driftMesh.visible).toBe(false);
    expect(fx.ribbonMesh.visible).toBe(false);

    fx.dispose();
    expect(fx.group.parent).toBeNull();
  });

  it('wires all Pack B systems cleanly into Fx3DLayer, PrimRecorder, and UnifiedWebGLRenderer without wall-clock reads', () => {
    const scene = new THREE.Scene();
    const fxLayer = new Fx3DLayer(scene);
    const v = makeVehicle('hero', 10, 10, { speedNow: 5.2, boost: true });
    const poses = new Map<string, Pose>([['hero', { x: 10, y: 10, a: 0 }]]);
    const skid = makeSkid(9, 10, 9.5, 10, 0.38);

    fxLayer.update([], [skid], [v], poses, 0.5, false, {
      nowMs: 1000,
      dtMs: 16,
      myVid: 'hero',
      siteId: 'den-1',
      isBrownout: true,
    });
    expect(fxLayer.persistentSkids.recordedCount()).toBe(1);
    expect(fxLayer.driftBoost.ribbonCount()).toBe(2);
    expect(fxLayer.pointLights.activeCount()).toBeGreaterThanOrEqual(1);

    fxLayer.clearShiftWear();
    expect(fxLayer.persistentSkids.recordedCount()).toBe(0);
    fxLayer.dispose();

    // PrimRecorder.oBox forwards optional 10th roll param cleanly
    const rec = new PrimRecorder();
    rec.oBox(4, 5, 1, 0.8, 0, 0, 10, '#ffaa00', 0.05, -0.08);
    expect(rec.prims[0]?.pitch).toBeCloseTo(0.05, 9);
    expect(rec.prims[0]?.roll).toBeCloseTo(-0.08, 9);
    rec.oBox(4, 5, 1, 0.8, 0, 0, 10, '#ffaa00');
    expect(rec.prims[1]?.roll).toBeUndefined();

    // Verify clock safety & renderer wire-up invariants
    const atmosSrc = readFileSync(
      fileURLToPath(new URL('../../src/webgl/atmosphere.ts', import.meta.url)),
      'utf8',
    );
    const fxSrc = readFileSync(
      fileURLToPath(new URL('../../src/webgl/fx3d.ts', import.meta.url)),
      'utf8',
    );
    const rendererSrc = readFileSync(
      fileURLToPath(new URL('../../src/webgl/unifiedRenderer.ts', import.meta.url)),
      'utf8',
    );
    for (const src of [atmosSrc, fxSrc, rendererSrc]) {
      expect(src).not.toMatch(/performance\.now\s*\(/);
      expect(src).not.toMatch(/\bDate\.now\s*\(/);
    }
    expect(rendererSrc).toContain('new SunbeamLayer3D(');
    expect(rendererSrc).toContain('new StripCurtainLayer3D(');
    expect(rendererSrc).toContain('computeIsoLookAhead(');
    expect(rendererSrc).toContain('pr.roll');
    expect(rendererSrc).toContain('clearShiftWear()');
  });

  it('skips evaporating wet colored puddle tracks in PersistentSkidBatch3D and syncs DriftBoostFx3D with live sim surge/drafting', () => {
    const scene = new THREE.Scene();
    const wear = new PersistentSkidBatch3D(scene);
    const rubber: SkidMark = {
      x0: 4,
      y0: 4,
      x1: 4.5,
      y1: 4.1,
      width: 0.075,
      ageMs: 0,
      lifeMs: 5500,
      color: '#1E293B',
      alpha: 0.36,
    };
    const wetOil: SkidMark = {
      x0: 5,
      y0: 5,
      x1: 5.5,
      y1: 5.1,
      width: 0.08,
      ageMs: 0,
      lifeMs: 4200,
      color: '#D97706',
      alpha: 0.38,
    };
    expect(wear.update([rubber, wetOil])).toBe(1);
    expect(wear.recordedCount()).toBe(1);
    wear.dispose();

    const fx = new DriftBoostFx3D(scene);
    const surging = makeVehicle('surge-1', 10, 10, { speedNow: 3.4, angle: 0, boost: false });
    surging.liftBoostUntil = 5.0;
    const poses = new Map<string, Pose>([['surge-1', { x: 10, y: 10, a: 0 }]]);
    fx.update([surging], poses, 16, false, { worldT: 4.5 });
    expect(fx.ribbonCount()).toBe(2);
    fx.dispose();
  });
});
