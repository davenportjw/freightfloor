import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  PUDDLE_ROUGHNESS,
  PUDDLE_Y_M,
  PuddleBatch3D,
  puddleTintForSite,
} from '../../src/webgl/puddleShader.js';

describe('puddleTintForSite', () => {
  it('returns distinct regional spill palettes for DEN-1, SLC-2, PHX-3, and ABQ-4', () => {
    const den = puddleTintForSite('den-1');
    const slc = puddleTintForSite('slc-2');
    const phx = puddleTintForSite('phx-3');
    const abq = puddleTintForSite('abq-4');

    const bases = new Set([den.baseHex, slc.baseHex, phx.baseHex, abq.baseHex]);
    const sheens = new Set([den.sheenHex, slc.sheenHex, phx.sheenHex, abq.sheenHex]);
    expect(bases.size).toBe(4);
    expect(sheens.size).toBe(4);

    // Overflow shards resolve identically to their canonical regional site.
    expect(puddleTintForSite('den-4')).toEqual(den);
    expect(puddleTintForSite('slc-5')).toEqual(slc);
    expect(puddleTintForSite('phx-6')).toEqual(phx);
    expect(puddleTintForSite('abq-2')).toEqual(abq);
    expect(puddleTintForSite(undefined)).toEqual(den);
  });
});

describe('PuddleBatch3D', () => {
  it('configures low-roughness polygonOffset PBR material and places puddles at y = 0.011', () => {
    const scene = new THREE.Scene();
    const puddles = new PuddleBatch3D(scene, 16);

    expect(puddles.material.roughness).toBeCloseTo(PUDDLE_ROUGHNESS, 4);
    expect(puddles.material.polygonOffset).toBe(true);
    expect(puddles.material.transparent).toBe(true);
    expect(puddles.material.depthWrite).toBe(false);
    expect(puddles.material.metalness).toBeGreaterThan(0.15);
    expect(puddles.material.envMapIntensity).toBeGreaterThan(1.0);
    expect(puddles.mesh.visible).toBe(false);

    puddles.update(
      [
        { id: 1, x: 5, y: 8, until: 130 },
        { id: 2, x: 10, y: 12, until: 115 },
      ],
      100,
      'phx-3',
      2500,
      false,
    );

    expect(puddles.mesh.count).toBe(2);
    expect(puddles.mesh.visible).toBe(true);
    expect(puddles.uniforms.uTime.value).toBeCloseTo(2.5, 4);

    const mat4 = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    puddles.mesh.getMatrixAt(0, mat4);
    pos.setFromMatrixPosition(mat4);
    expect(pos.y).toBeCloseTo(PUDDLE_Y_M, 5);

    // Empty hazard list hides the instanced mesh.
    puddles.update([], 101, 'phx-3', 3000, false);
    expect(puddles.mesh.count).toBe(0);
    expect(puddles.mesh.visible).toBe(false);

    puddles.dispose();
    expect(puddles.mesh.parent).toBeNull();
  });

  it('freezes ripple uTime strictly under reducedMotion and contains zero wall-clock calls', () => {
    const scene = new THREE.Scene();
    const puddles = new PuddleBatch3D(scene, 8);

    puddles.setTime(4000, false);
    expect(puddles.uniforms.uTime.value).toBeCloseTo(4.0, 4);

    // Under reducedMotion, uTime must stay frozen regardless of nowMs.
    puddles.setTime(9500, true);
    expect(puddles.uniforms.uTime.value).toBeCloseTo(4.0, 4);
    puddles.update([{ id: 3, x: 2, y: 3, until: 50 }], 20, 'slc-2', 14000, true);
    expect(puddles.uniforms.uTime.value).toBeCloseTo(4.0, 4);
    expect(puddles.mesh.count).toBe(1);

    puddles.dispose();

    const srcPath = fileURLToPath(new URL('../../src/webgl/puddleShader.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');
    expect(src).not.toMatch(/performance\.now\s*\(/);
    expect(src).not.toMatch(/\bDate\.now\s*\(/);
  });
});
