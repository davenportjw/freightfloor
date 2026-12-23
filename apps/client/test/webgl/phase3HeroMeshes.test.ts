import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { Vehicle } from '@warehouse/sim';
import type { Pose } from '../../src/render/motion.js';
import type { WheelMotion } from '../../src/render/wheels.js';
import {
  createTreadedWheelGeometry,
  HeroRigDetails3D,
  HeroVehicleDetails3D,
} from '../../src/webgl/heroMeshes.js';
import { createPbrDetailTextures } from '../../src/webgl/pbrAtlas.js';

describe('Phase 3 sculpted hero meshes & PBR detail atlas', () => {
  it('creates a sculpted LatheGeometry treaded wheel with valid bounds & normals', () => {
    const geo = createTreadedWheelGeometry(24);
    const pos = geo.getAttribute('position');
    const nrm = geo.getAttribute('normal');
    expect(pos.count).toBeGreaterThan(200);
    expect(nrm.count).toBe(pos.count);
    expect(geo.boundingBox).not.toBeNull();
    // Diameter along X/Y = 1.0, tread width along Z = 1.0
    expect(geo.boundingBox!.max.x - geo.boundingBox!.min.x).toBeCloseTo(1.0, 2);
    expect(geo.boundingBox!.max.z - geo.boundingBox!.min.z).toBeCloseTo(1.0, 2);
    geo.dispose();
  });

  it('populates HeroVehicleDetails3D instances for Counterbalance, Reach, Speedster, and AGV', () => {
    const scene = new THREE.Scene();
    const hero = new HeroVehicleDetails3D(scene, 32);

    const vehicles = [
      { id: 'v1', type: 'counterbalance', chassis: 'speedster', speedNow: 3.0, state: 'driven' },
      { id: 'v2', type: 'reach', speedNow: 2.0, state: 'driven' },
      { id: 'v3', type: 'agv', speedNow: 1.5, state: 'driven' },
    ] as unknown as Vehicle[];
    const poses = new Map<string, Pose>([
      ['v1', { x: 5, y: 6, a: 0.4 }],
      ['v2', { x: 8, y: 6, a: 1.2 }],
      ['v3', { x: 11, y: 6, a: 0 }],
    ]);
    const motions = new Map<string, WheelMotion>([
      ['v1', { travel: 4, steer: 0.35, pitch: 0.04, roll: -0.03, suspensionZ: 0.2, reverseLook: 0 }],
    ]);

    hero.setLighting(0.75, 0.4);
    hero.update(vehicles, poses, motions, null, 1000);

    // 2 operator-driven trucks get ROPS, curved counterweight, operator, steering wheel;
    // all 3 get strobe beacons; speedster gets 2 chrome exhaust pipes!
    expect(hero.ropsMesh.count).toBe(2);
    expect(hero.cwCapMesh.count).toBe(2);
    expect(hero.torsoMesh.count).toBe(2);
    expect(hero.hatMesh.count).toBe(2);
    expect(hero.wheelMesh.count).toBe(2);
    expect(hero.exhaustMesh.count).toBe(2);
    expect(hero.beaconDomeMesh.count).toBe(3);

    // Cab self-vehicle exclusion skips v1 cleanly
    hero.update(vehicles, poses, motions, 'v1', 1000);
    expect(hero.ropsMesh.count).toBe(1);
    expect(hero.exhaustMesh.count).toBe(0);

    hero.dispose();
    expect(hero.group.parent).toBeNull();
  });

  it('populates HeroRigDetails3D instances for East and West dock semi-rigs', () => {
    const scene = new THREE.Scene();
    const rigs = new HeroRigDetails3D(scene, 16);
    rigs.setLighting(0.72, 0.5);
    rigs.update([
      { dockX: 39, cy: 5.5, dx: 0, dir: 1, cabHex: '#B91C1C', alpha: 1, headlightsOn: true },
      { dockX: 1, cy: 8.5, dx: 0, dir: -1, cabHex: '#1D4ED8', alpha: 1, headlightsOn: false },
    ]);

    expect(rigs.fairingMesh.count).toBe(2);
    expect(rigs.stackMesh.count).toBe(4);
    expect(rigs.tankMesh.count).toBe(4);
    expect(rigs.glassMesh.count).toBe(2);
    expect(rigs.markerMesh.count).toBe(6);

    rigs.dispose();
    expect(rigs.group.parent).toBeNull();
  });

  it('handles headless Node environment safely in createPbrDetailTextures', () => {
    const atlas = createPbrDetailTextures();
    expect(typeof atlas.dispose).toBe('function');
    atlas.dispose();
  });
});
