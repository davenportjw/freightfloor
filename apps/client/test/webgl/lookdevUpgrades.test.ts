import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { createWorld, type Vehicle } from '@warehouse/sim';
import type { Pose } from '../../src/render/motion.js';
import { ParticleSystem } from '../../src/render/particles.js';
import type { Particle } from '../../src/render/types.js';
import {
  buildBaySignageSpecs,
  CabBackdrop,
  computeShiftLighting,
} from '../../src/webgl/environment.js';
import {
  BeaconGlowBatch3D,
  computeSpotLightIntensity,
  emitSiteAmbientParticles,
  Fx3DLayer,
  MAX_POOL_SPOTLIGHTS,
  SpotLightPool3D,
} from '../../src/webgl/fx3d.js';
import {
  BASE_EMISSIVE_INTENSITY,
  createFloorMaterial,
  FLOOR_BUMP_SCALE,
  MaterialSuite,
} from '../../src/webgl/materials.js';

function makeVehicle(id: string, px: number, py: number, speedNow = 2.5, angle = 0): Vehicle {
  return {
    id,
    type: 'counterbalance',
    px,
    py,
    angle,
    speedNow,
    state: 'driven',
    humanCharging: false,
    stunnedUntil: 0,
  } as unknown as Vehicle;
}

describe('MaterialSuite bumpMap & selective bloom emissive calibration', () => {
  it('supports optional bumpTex on createFloorMaterial while staying backwards compatible', () => {
    const colorTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const roughTex = new THREE.DataTexture(new Uint8Array([160, 160, 160, 255]), 1, 1);
    const bumpTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);

    const legacyMat = createFloorMaterial(colorTex, roughTex);
    expect(legacyMat.bumpMap).toBeNull();
    expect(legacyMat.bumpScale).toBe(0);

    const bumpMat = createFloorMaterial(colorTex, roughTex, bumpTex);
    expect(bumpMat.bumpMap).toBe(bumpTex);
    expect(bumpMat.bumpScale).toBeCloseTo(FLOOR_BUMP_SCALE, 5);

    const suite = new MaterialSuite();
    const viaSuite = suite.createFloorMaterial(colorTex, roughTex, bumpTex);
    expect(viaSuite.bumpMap).toBe(bumpTex);
    expect(viaSuite.bumpScale).toBeCloseTo(FLOOR_BUMP_SCALE, 5);
    expect(viaSuite).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    expect(suite.satin).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    expect((suite.satin as THREE.MeshPhysicalMaterial).clearcoat).toBeGreaterThan(0.3);
    expect(suite.glass).toBeInstanceOf(THREE.MeshPhysicalMaterial);

    // Self-lit emissives stay cleanly above selective bloom threshold (1.05) while diffuse stays non-emissive.
    expect(suite.emissive.emissiveIntensity).toBeCloseTo(BASE_EMISSIVE_INTENSITY, 4);
    expect(suite.emissive.emissiveIntensity).toBeGreaterThan(1.05);
    expect(suite.matte.emissiveIntensity).toBe(1);
    expect(suite.matte.emissive.getHex()).toBe(0x000000);

    suite.setNightFactor(0.72);
    expect(suite.emissive.emissiveIntensity).toBeGreaterThan(2.0);
    expect(suite.roundEmissive.emissiveIntensity).toBe(suite.emissive.emissiveIntensity);

    legacyMat.dispose();
    bumpMat.dispose();
    viaSuite.dispose();
    suite.dispose();
    colorTex.dispose();
    roughTex.dispose();
    bumpTex.dispose();
  });
});

describe('SpotLightPool3D, rotating BeaconGlowBatch3D, and emitSiteAmbientParticles', () => {
  it('enforces max 3 pooled spotlights, zero midday cost, and hero + 2 nearest prioritization', () => {
    expect(computeSpotLightIntensity(0)).toBe(0);
    expect(computeSpotLightIntensity(0.05)).toBe(0);
    expect(computeSpotLightIntensity(0.72)).toBeGreaterThan(10);
    expect(computeSpotLightIntensity(1.0)).toBeGreaterThan(computeSpotLightIntensity(0.72));

    const scene = new THREE.Scene();
    const pool = new SpotLightPool3D(scene, 8); // hard-capped at MAX_POOL_SPOTLIGHTS (3)
    expect(pool.lights).toHaveLength(MAX_POOL_SPOTLIGHTS);

    const vehicles = [
      makeVehicle('hero', 10, 10, 3.0, 0),
      makeVehicle('near1', 12, 10, 2.0, Math.PI / 2),
      makeVehicle('near2', 10, 13, 2.2, Math.PI),
      makeVehicle('far1', 35, 22, 2.5, 0),
      makeVehicle('far2', 38, 20, 2.5, 0),
    ];
    const poses = new Map<string, Pose>(vehicles.map((v) => [v.id, { x: v.px, y: v.py, a: v.angle }]));

    // Midday: strictly 0 active lights & intensity=0 (kept visible=true to prevent shader recompiles).
    expect(pool.update(vehicles, poses, 0.0, 'hero')).toBe(0);
    expect(pool.activeCount()).toBe(0);
    for (const l of pool.lights) {
      expect(l.visible).toBe(true);
      expect(l.intensity).toBe(0);
    }

    // Twilight: hero in slot 0 (stronger) + 2 nearest active trucks in slots 1 & 2.
    expect(pool.update(vehicles, poses, 0.72, 'hero')).toBe(3);
    expect(pool.activeCount()).toBe(3);
    expect(pool.lights[0]!.visible).toBe(true);
    expect(pool.lights[0]!.intensity).toBeGreaterThan(pool.lights[1]!.intensity);
    expect(pool.lights[1]!.intensity).toBeCloseTo(pool.lights[2]!.intensity, 4);
    for (const l of pool.lights) {
      expect(l.castShadow).toBe(false);
    }

    pool.dispose();
    expect(pool.group.parent).toBeNull();
  });

  it('rotates BeaconGlowBatch3D dual-cone sweep smoothly with nowMs and freezes under reducedMotion', () => {
    const scene = new THREE.Scene();
    const fx = new Fx3DLayer(scene);
    const v = makeVehicle('v1', 6, 8, 2.5, 0);
    const poses = new Map<string, Pose>([['v1', { x: 6, y: 8, a: 0 }]]);

    const m1 = new THREE.Matrix4();
    const m2 = new THREE.Matrix4();
    const q1 = new THREE.Quaternion();
    const q2 = new THREE.Quaternion();
    const p = new THREE.Vector3();
    const s = new THREE.Vector3();

    fx.update([], [], [v], poses, 0.72, false, { nowMs: 1000, myVid: 'v1' });
    expect(fx.beacons.isSweepActive()).toBe(true);
    expect(fx.beacons.mesh.count).toBe(1);
    expect(fx.spotlights.activeCount()).toBe(1);
    fx.beacons.mesh.getMatrixAt(0, m1);
    m1.decompose(p, q1, s);

    fx.update([], [], [v], poses, 0.72, false, { nowMs: 1400, myVid: 'v1' });
    fx.beacons.mesh.getMatrixAt(0, m2);
    m2.decompose(p, q2, s);
    // Quaternion rotates smoothly across frames when active.
    expect(Math.abs(q1.dot(q2))).toBeLessThan(0.99);

    // Under reducedMotion, beacon switches to calm non-rotating radial halo (identity quaternion).
    fx.update([], [], [v], poses, 0.72, true, { nowMs: 1800, myVid: 'v1' });
    expect(fx.beacons.isSweepActive()).toBe(false);
    fx.beacons.mesh.getMatrixAt(0, m2);
    m2.decompose(p, q2, s);
    expect(q2.w).toBeCloseTo(1, 5);
    expect(q2.y).toBeCloseTo(0, 5);

    fx.dispose();
    expect(fx.group.parent).toBeNull();

    // Direct BeaconGlowBatch3D smoke check.
    const solo = new BeaconGlowBatch3D(scene, 8);
    solo.begin();
    solo.add(3, 4, 1.2, '#F59E0B', 0.5, 1.1, true);
    solo.end();
    expect(solo.mesh.count).toBe(1);
    solo.dispose();
  });

  it('emits deterministic site-character ambient micro-particles and suppresses under reducedMotion', () => {
    const denWorld = createWorld({ seed: 11, siteId: 'den-1' });
    const slcWorld = createWorld({ seed: 12, siteId: 'slc-2' });
    const phxWorld = createWorld({ seed: 13, siteId: 'phx-3' });
    const abqWorld = createWorld({ seed: 14, siteId: 'abq-4' });

    const collect = (map: typeof denWorld.map, siteId: string, reducedMotion = false) => {
      const buf: Particle[] = [];
      for (let t = 100; t <= 3000; t += 50) {
        emitSiteAmbientParticles(buf, map, siteId, t, 50, reducedMotion);
      }
      return buf;
    };

    // Suppressed strictly under reducedMotion.
    expect(collect(denWorld.map, 'den-1', true)).toHaveLength(0);

    const den = collect(denWorld.map, 'den-1');
    const slc = collect(slcWorld.map, 'slc-2');
    const phx = collect(phxWorld.map, 'phx-3');
    const abq = collect(abqWorld.map, 'abq-4');

    expect(den.length).toBeGreaterThan(0);
    expect(slc.length).toBeGreaterThan(0);
    expect(phx.length).toBeGreaterThan(0);
    expect(abq.length).toBeGreaterThan(0);

    // Cold-zone frost mist on DEN-1
    expect(den.some((pt) => pt.color === '#E0F2FE' || pt.color === '#BAE6FD')).toBe(true);
    // SLC-2 greenhouse pollen motes
    expect(slc.some((pt) => pt.color === '#BEF264' || pt.color === '#FEF08A')).toBe(true);
    // PHX-3 cleanroom laminar shimmer
    expect(phx.some((pt) => pt.color === '#7DD3FC' || pt.color === '#E0F2FE')).toBe(true);
    // ABQ-4 warm kiln embers
    expect(abq.some((pt) => pt.color === '#FB923C' || pt.color === '#FDE68A')).toBe(true);

    // Deterministic output for identical inputs.
    expect(collect(abqWorld.map, 'abq-4')).toEqual(abq);

    // Also works directly with ParticleSystem sink.
    const ps = new ParticleSystem();
    let total = 0;
    for (let t = 100; t <= 2000; t += 50) {
      total += emitSiteAmbientParticles(ps, slcWorld.map, 'slc-2', t, 50, false);
    }
    expect(total).toBeGreaterThan(0);
    expect(ps.particleCount).toBeGreaterThan(0);
  });
});

describe('CabBackdrop roof trusses, luminaires, and bay signage plaques', () => {
  it('stays hidden in Iso by default and builds trusses, luminaires, and E1..E8 / W1..W4 / RET signs', () => {
    const world = createWorld({ seed: 21, siteId: 'den-1' });
    const scene = new THREE.Scene();
    const backdrop = new CabBackdrop(scene);

    expect(backdrop.isVisible()).toBe(false);
    expect(backdrop.group.visible).toBe(false);

    backdrop.update(world.map, 'den-1', computeShiftLighting(445, 'den-1', true));
    expect(backdrop.trussMesh.count).toBeGreaterThan(20);
    expect(backdrop.luminaireHousingMesh.count).toBeGreaterThan(10);
    expect(backdrop.luminaireLampMesh.count).toBeGreaterThan(5);

    const signIds = backdrop.getSignIds();
    expect(signIds).toContain('RET');
    expect(signIds.some((id) => /^E\d+$/.test(id))).toBe(true);
    expect(signIds.some((id) => /^W\d+$/.test(id))).toBe(true);
    expect(backdrop.signGroup.children.length).toBe(signIds.length * 2);

    // Explicit E1..E8 + W1..W4 + RET specs match map bays & docks.
    const fullSpecs = buildBaySignageSpecs({
      w: 52,
      h: 32,
      bays: [
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `E${i + 1}`,
          y: 2 + i * 3,
          dropX: 50,
          tiles: [{ x: 50, y: 2 + i * 3 }],
          isTransferBay: i === 7,
          label: `E${i + 1}`,
        })),
        { id: 'RET', y: 28, dropX: 50, tiles: [{ x: 50, y: 28 }], isTransferBay: false, label: 'RET' },
      ],
      westDocks: Array.from({ length: 4 }, (_, i) => ({ id: `W${i + 1}`, x: 1, y: 4 + i * 6 })),
    });
    expect(fullSpecs.map((s) => s.id)).toEqual([
      'E1',
      'E2',
      'E3',
      'E4',
      'E5',
      'E6',
      'E7',
      'E8',
      'RET',
      'W1',
      'W2',
      'W3',
      'W4',
    ]);

    backdrop.dispose();
    expect(backdrop.group.parent).toBeNull();
    expect(backdrop.signGroup.children).toHaveLength(0);
  });
});
