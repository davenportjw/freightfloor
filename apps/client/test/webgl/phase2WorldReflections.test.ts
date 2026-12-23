import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { createWorld, type Vehicle } from '@warehouse/sim';
import type { Pose } from '../../src/render/motion.js';
import { computeShiftLighting } from '../../src/webgl/environment.js';
import {
  buildExteriorYardSpecs,
  CAB_ENCLOSURE_PAD_X_M,
  CAB_ENCLOSURE_PAD_Z_M,
  computePerimeterCutaway,
  ExteriorYard3D,
  yardPaletteForSite,
} from '../../src/webgl/exteriorYard.js';
import { TILE_M } from '../../src/render/liftGeometry.js';
import { WetTireTrailBatch3D } from '../../src/webgl/fx3d.js';
import {
  INTERIOR_MAPPING_FRAGMENT,
  INTERIOR_MAPPING_VERTEX,
  InteriorOfficeLayer3D,
} from '../../src/webgl/interiorOffice.js';
import {
  patchFloorWithPlanarReflection,
  PlanarReflectionPass,
  syncPlanarMirrorCamera,
} from '../../src/webgl/planarReflections.js';
import { PuddleBatch3D } from '../../src/webgl/puddleShader.js';

describe('ExteriorYard3D & camera-cutaway perimeter', () => {
  it('cuts away camera-facing walls in Iso view and adapts as camera rotates', () => {
    const defaultIso = computePerimeterCutaway(0, true);
    // Default Iso looks from +X,+Z toward -X,-Z: North & West stay raised, South & East cut away.
    expect(defaultIso.north).toBe(true);
    expect(defaultIso.west).toBe(true);
    expect(defaultIso.south).toBe(false);
    expect(defaultIso.east).toBe(false);

    const flippedIso = computePerimeterCutaway(Math.PI, true);
    expect(flippedIso.south).toBe(true);
    expect(flippedIso.east).toBe(true);
    expect(flippedIso.north).toBe(false);
    expect(flippedIso.west).toBe(false);
  });

  it('builds distinct regional palettes, yard props, and Node-safe ExteriorYard3D lifecycle', () => {
    const sites = ['den-1', 'slc-2', 'phx-3', 'abq-4'] as const;
    const asphalts = new Set(sites.map((s) => yardPaletteForSite(s).asphaltBase));
    expect(asphalts.size).toBe(4);

    const world = createWorld({ seed: 41, siteId: 'phx-3' });
    const specs = buildExteriorYardSpecs(world.map, 'phx-3');
    expect(specs.boxes.length).toBeGreaterThan(20);
    expect(specs.cyls.length).toBeGreaterThan(10);
    expect(specs.yardLampPositions.length).toBeGreaterThanOrEqual(6);

    // Every outdoor road stripe, jersey barrier, container, and floodlight mast MUST lie strictly
    // outside CabBackdrop's +/-16 m X and +/-5.5 m Z Chase/Cab interior enclosure walls.
    const wM = world.map.w * TILE_M;
    const hM = world.map.h * TILE_M;
    for (const b of specs.boxes) {
      if (b.kind === 'curb') continue;
      const insideX = b.x + b.sx * 0.5 > -CAB_ENCLOSURE_PAD_X_M && b.x - b.sx * 0.5 < wM + CAB_ENCLOSURE_PAD_X_M;
      const insideZ = b.z + b.sz * 0.5 > -CAB_ENCLOSURE_PAD_Z_M && b.z - b.sz * 0.5 < hM + CAB_ENCLOSURE_PAD_Z_M;
      expect(insideX && insideZ).toBe(false);
    }
    for (const lp of specs.yardLampPositions) {
      expect(lp.z < -CAB_ENCLOSURE_PAD_Z_M || lp.z > hM + CAB_ENCLOSURE_PAD_Z_M).toBe(true);
    }

    const scene = new THREE.Scene();
    const yard = new ExteriorYard3D(scene);
    yard.rebuild(world.map, 'phx-3');
    expect(yard.getPropCount()).toBe(specs.boxes.length + specs.cyls.length);
    yard.update(0, true, computeShiftLighting(355, 'phx-3', true), 0.18);
    expect(yard.getCutawayState().north).toBe(true);
    expect(yard.outdoorGroup.visible).toBe(true);
    expect(yard.interiorApronMesh.visible).toBe(false);

    // In Chase/Cab (!isIso), outdoor asphalt/props hide completely and indoor concrete apron takes over.
    yard.update(0, false, computeShiftLighting(355, 'phx-3', true), 0.18);
    expect(yard.outdoorGroup.visible).toBe(false);
    expect(yard.interiorApronMesh.visible).toBe(true);
    yard.dispose();
    expect(yard.group.parent).toBeNull();
  });
});

describe('InteriorOfficeLayer3D parallax curtain-wall facades', () => {
  it('builds interior-mapped glazed facades and rooftop assemblies for office & break structs', () => {
    expect(INTERIOR_MAPPING_VERTEX).not.toContain('inverse('); // GLSL1 compatible
    expect(INTERIOR_MAPPING_FRAGMENT).toContain('uNightFactor');

    const world = createWorld({ seed: 43, siteId: 'den-1' });
    const scene = new THREE.Scene();
    const offices = new InteriorOfficeLayer3D(scene);
    offices.rebuild(world.map.structs);

    const expectedOffices = world.map.structs.filter((s) => s.type === 'office' || s.type === 'break');
    expect(offices.getFacadeCount()).toBe(expectedOffices.length);

    offices.update(computeShiftLighting(445, 'den-1', true), 0.72);
    offices.dispose();
    expect(offices.group.parent).toBeNull();
  });
});

describe('PlanarReflectionPass, interactive puddle wakes, and WetTireTrailBatch3D', () => {
  it('mirrors both Orthographic and Perspective cameras across y = 0 preserving front-face winding', () => {
    const mainOrtho = new THREE.OrthographicCamera(-20, 20, 15, -15, 0.5, 500);
    mainOrtho.rotation.order = 'YXZ';
    mainOrtho.position.set(12, 80, 34);
    mainOrtho.rotation.set(-Math.PI / 6, Math.PI / 4, 0);

    const mirrorOrtho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.5, 100);
    const mirrorPersp = new THREE.PerspectiveCamera(60, 1, 0.1, 100);

    const outOrtho = syncPlanarMirrorCamera(mainOrtho, mirrorOrtho, mirrorPersp);
    expect(outOrtho).toBe(mirrorOrtho);
    expect(mirrorOrtho.position.x).toBeCloseTo(12, 5);
    expect(mirrorOrtho.position.y).toBeCloseTo(-80, 5);
    expect(mirrorOrtho.position.z).toBeCloseTo(34, 5);
    expect(mirrorOrtho.rotation.x).toBeCloseTo(Math.PI / 6, 5);
    expect(mirrorOrtho.rotation.y).toBeCloseTo(Math.PI / 4, 5);

    const mainPersp = new THREE.PerspectiveCamera(58, 16 / 9, 0.1, 160);
    mainPersp.rotation.order = 'YXZ';
    mainPersp.position.set(5, 3.3, 8);
    mainPersp.rotation.set(-0.28, 1.1, 0.03);
    const outPersp = syncPlanarMirrorCamera(mainPersp, mirrorOrtho, mirrorPersp);
    expect(outPersp).toBe(mirrorPersp);
    expect(mirrorPersp.position.y).toBeCloseTo(-3.3, 5);
    expect(mirrorPersp.rotation.x).toBeCloseTo(0.28, 5);
    expect(mirrorPersp.rotation.z).toBeCloseTo(-0.03, 5);
  });

  it('renders into half-res target, patches floor material, and disposes cleanly', () => {
    const disposeSpy = vi.spyOn(THREE.WebGLRenderTarget.prototype, 'dispose');
    try {
      const pass = new PlanarReflectionPass(1280, 720, 2);
      expect(pass.hasTarget()).toBe(true);

      const floorMat = new THREE.MeshStandardMaterial();
      patchFloorWithPlanarReflection(floorMat, pass.uniforms);
      expect(floorMat.customProgramCacheKey()).toContain('planar-refl');

      const scene = new THREE.Scene();
      const floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), floorMat);
      scene.add(floor);
      const cam = new THREE.PerspectiveCamera(58, 16 / 9, 0.1, 100);
      let rendered = 0;
      const mockGl = {
        shadowMap: { autoUpdate: true },
        xr: { enabled: false },
        getRenderTarget: () => null,
        setRenderTarget: () => {},
        clear: () => {},
        render: () => {
          rendered++;
          // Floor must be hidden during the reflection pass!
          expect(floor.visible).toBe(false);
        },
      } as unknown as THREE.WebGLRenderer;

      pass.render(mockGl, scene, cam, [floor], true, 0.3);
      expect(rendered).toBe(1);
      expect(floor.visible).toBe(true);
      expect(pass.uniforms.uPlanarEnabled.value).toBe(1);

      // Disabled pass clears flag without rendering.
      pass.render(mockGl, scene, cam, [floor], false, 0.3);
      expect(rendered).toBe(1);
      expect(pass.uniforms.uPlanarEnabled.value).toBe(0);

      pass.dispose();
      expect(pass.hasTarget()).toBe(false);
      expect(disposeSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      floorMat.dispose();
    } finally {
      disposeSpy.mockRestore();
    }
  });

  it('uploads reactive puddle wakes for nearby moving forklifts and emits evaporating wet tire trails', () => {
    const scene = new THREE.Scene();
    const puddles = new PuddleBatch3D(scene, 16);
    const hazards = [{ id: 1, x: 10, y: 10, until: 200 }];

    puddles.update(hazards, 100, 'den-1', 2500, false, [
      { x: 10.6, y: 10.4, speed: 3.1 }, // near & moving -> active wake
      { x: 25.0, y: 25.0, speed: 3.1 }, // far -> ignored
      { x: 10.5, y: 10.5, speed: 0.0 }, // stopped -> ignored
    ]);
    expect(puddles.getActiveWakeCount()).toBe(1);

    // Frozen under reducedMotion
    puddles.update(hazards, 100, 'den-1', 3500, true, [{ x: 10.6, y: 10.4, speed: 3.1 }]);
    expect(puddles.getActiveWakeCount()).toBe(0);
    puddles.dispose();

    const trails = new WetTireTrailBatch3D(scene, 64);
    const v = { id: 'v1', px: 10.5, py: 10.5, angle: 0, speedNow: 3.0 } as unknown as Vehicle;
    const poses = new Map<string, Pose>([['v1', { x: 10.5, y: 10.5, a: 0 }]]);
    trails.update([v], poses, hazards, 'den-1', 100, false);
    // Drive out of the puddle
    poses.set('v1', { x: 11.1, y: 10.5, a: 0 });
    trails.update([v], poses, hazards, 'den-1', 100, false);
    expect(trails.activeCount()).toBe(2); // paired left/right wet tire tracks

    // Evaporates completely after > WET_TRAIL_EVAP_MS
    for (let i = 0; i < 45; i++) {
      trails.update([v], poses, [], 'den-1', 200, false);
    }
    expect(trails.activeCount()).toBe(0);
    trails.dispose();
  });
});
