import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { anchorOn, headingUpRotation, type Camera } from '../../src/render/iso.js';
import { TILE_M } from '../../src/render/liftGeometry.js';
import { CAB_FOV, cabEye, cabYaw, REST_PITCH } from '../../src/fpv/cabMath.js';
import {
  BOOST_FOV_KICK_DEG,
  CameraMorph,
  CHASE_BACK_M,
  CHASE_FOV,
  CHASE_HEIGHT_M,
  ChaseCameraRig,
  computeBoostFov,
  computeBoostIsoZoom,
  evalCameraPairMorph,
  evalChasePose,
  ISO_BOOST_ZOOM_DROP,
  ISO_MORPH_FOV_DEG,
  MORPH_DURATION_MS,
  type CabEyePose,
} from '../../src/webgl/isoCameraMath.js';
import {
  CAB_CANVAS_ARIA_LABEL,
  CHASE_CANVAS_ARIA_LABEL,
  describeGlCanvasDom,
  effectiveNightFactor,
  ISO_CANVAS_ARIA_LABEL,
  syncGlCanvasDom,
} from '../../src/webgl/unifiedRenderer.js';

describe('Wave 1 Chase Camera (evalChasePose & ChaseCameraRig)', () => {
  it('places the Chase camera ~5.5 m behind and ~3.3 m above the forklift with forward look-ahead', () => {
    const pose = { x: 16, y: 12, a: 0 };
    const chase = evalChasePose(pose);
    expect(chase.x).toBeCloseTo(pose.x * TILE_M - CHASE_BACK_M, 6);
    expect(chase.y).toBeCloseTo(CHASE_HEIGHT_M, 6);
    expect(chase.z).toBeCloseTo(pose.y * TILE_M, 6);
    expect(chase.yaw).toBeCloseTo(cabYaw(0), 6);
    expect(chase.pitch).toBeLessThan(0);
    expect(chase.pitch).toBeGreaterThan(-0.6);

    // Aligned along +Y heading (a = π/2) sits behind along -Z and looks forward along +Z.
    const south = evalChasePose({ x: 10, y: 10, a: Math.PI / 2 });
    expect(south.x).toBeCloseTo(10 * TILE_M, 6);
    expect(south.z).toBeCloseTo(10 * TILE_M - CHASE_BACK_M, 6);
    expect(Math.abs(Math.sin(south.yaw - cabYaw(Math.PI / 2)))).toBeLessThan(1e-6);
  });

  it('produces juicy yaw lag while turning, settles straight, and snaps under reducedMotion', () => {
    const rig = new ChaseCameraRig();
    const start = { x: 10, y: 10, a: 0 };
    const p0 = rig.step(start, 16, { reducedMotion: false });
    expect(p0.yaw).toBeCloseTo(cabYaw(0), 6);

    // Rapid left turn: lagged camera yaw trails behind vehicle heading momentarily.
    const turnedPose = { x: 10.6, y: 10.2, a: 0.9 };
    const mid = rig.step(turnedPose, 16, { reducedMotion: false, speed: 4 });
    const exactTurned = evalChasePose(turnedPose, { speed: 4 });
    expect(Math.abs(mid.yaw - exactTurned.yaw)).toBeGreaterThan(0.05);

    // Holding the new heading lets the spring settle cleanly to match exact pose.
    let settled = mid;
    for (let i = 0; i < 140; i++) {
      settled = rig.step(turnedPose, 16, { reducedMotion: false, speed: 4 });
    }
    expect(settled.yaw).toBeCloseTo(exactTurned.yaw, 2);
    expect(settled.x).toBeCloseTo(exactTurned.x, 2);
    expect(settled.z).toBeCloseTo(exactTurned.z, 2);

    // reducedMotion snaps immediately without lag.
    const snapPose = { x: 11, y: 11, a: -1.2 };
    const snapped = rig.step(snapPose, 16, { reducedMotion: true });
    const expectedSnap = evalChasePose(snapPose);
    expect(snapped.x).toBeCloseTo(expectedSnap.x, 6);
    expect(snapped.z).toBeCloseTo(expectedSnap.z, 6);
    expect(snapped.yaw).toBeCloseTo(expectedSnap.yaw, 6);
  });

  it('applies velocity-linked +5° FOV kick in Chase/Cab and -6% zoom pull-back in Iso (disabled under reducedMotion)', () => {
    expect(computeBoostFov(CHASE_FOV, 1, false)).toBeCloseTo(CHASE_FOV + BOOST_FOV_KICK_DEG, 9);
    expect(computeBoostFov(CAB_FOV, 0.5, false)).toBeCloseTo(CAB_FOV + BOOST_FOV_KICK_DEG * 0.5, 9);
    expect(computeBoostFov(CHASE_FOV, 1, true)).toBe(CHASE_FOV);

    expect(computeBoostIsoZoom(1.2, 1, false)).toBeCloseTo(1.2 * (1 - ISO_BOOST_ZOOM_DROP), 9);
    expect(computeBoostIsoZoom(1.2, 1, true)).toBe(1.2);
  });

  it('pulls the Chase boom inward & elevates cleanly when a rack blocks behind the forklift', () => {
    const pose = { x: 16.5, y: 12.5, a: 0 };
    const open = evalChasePose(pose);
    // Block tile directly behind the forklift (x <= 15).
    const cleared = evalChasePose(pose, { isBlockedTile: (gx) => gx <= 15 });
    const distOpen = Math.hypot(open.x - pose.x * TILE_M, open.z - pose.y * TILE_M);
    const distCleared = Math.hypot(cleared.x - pose.x * TILE_M, cleared.z - pose.y * TILE_M);
    expect(distCleared).toBeLessThan(distOpen);
    expect(cleared.y).toBeGreaterThan(open.y);
  });
});

describe('Wave 1 3-mode CameraMorph & evalCameraPairMorph (iso <-> chase <-> cab)', () => {
  it('transitions smoothly across iso <-> chase <-> cab and snaps under reducedMotion', () => {
    const morph = new CameraMorph('iso');
    expect(morph.activeMode(0)).toBe('iso');
    expect(morph.progress(0)).toBe(0);

    // iso -> chase
    morph.setTarget('chase', 1000, false);
    expect(morph.activeMode(1000)).toBe('morph');
    expect(morph.fromMode()).toBe('iso');
    expect(morph.targetMode()).toBe('chase');
    expect(morph.progress(1000 + MORPH_DURATION_MS / 2)).toBeCloseTo(0.25, 6);
    expect(morph.progress(1000 + MORPH_DURATION_MS)).toBeCloseTo(0.5, 6);
    expect(morph.activeMode(1000 + MORPH_DURATION_MS)).toBe('chase');

    // chase -> cab
    morph.setTarget('cab', 2000, false);
    expect(morph.fromMode()).toBe('chase');
    expect(morph.targetMode()).toBe('cab');
    expect(morph.progress(2000 + MORPH_DURATION_MS / 2)).toBeCloseTo(0.75, 6);
    expect(morph.progress(2000 + MORPH_DURATION_MS)).toBeCloseTo(1.0, 6);
    expect(morph.activeMode(2000 + MORPH_DURATION_MS)).toBe('cab');

    // Mid-flight reversal: cab -> chase reversed back to cab
    morph.setTarget('chase', 3000, false);
    const midMs = 3000 + MORPH_DURATION_MS * 0.5;
    const atMid = morph.progress(midMs);
    expect(atMid).toBeCloseTo(0.75, 6);
    morph.setTarget('cab', midMs, false);
    expect(morph.progress(midMs)).toBeCloseTo(atMid, 6);
    expect(morph.activeMode(midMs + MORPH_DURATION_MS * 0.5)).toBe('cab');
    expect(morph.progress(midMs + MORPH_DURATION_MS * 0.5)).toBeCloseTo(1, 6);

    // reducedMotion instant snap
    morph.setTarget('chase', 4000, true);
    expect(morph.activeMode(4000)).toBe('chase');
    expect(morph.isMorphing(4000)).toBe(false);
    expect(morph.progress(4000)).toBeCloseTo(0.5, 6);
  });

  it('evalCameraPairMorph interpolates iso -> chase and chase -> cab smoothly with zero roll', () => {
    const viewW = 1280;
    const viewH = 720;
    const veh = { x: 18, y: 12, a: 0.4 };
    const eye = cabEye(veh);
    const cabPose: CabEyePose = { ...eye, pitch: REST_PITCH };
    const chasePose = evalChasePose(veh);
    const rot = headingUpRotation(veh.a);
    const anchored = anchorOn({ x: 0, y: 0, zoom: 1.1, rot }, veh.x, veh.y, viewW / 2, viewH / 2);
    const isoCam: Camera = { x: anchored.x, y: anchored.y, zoom: 1.1, rot };

    const out = new THREE.PerspectiveCamera();

    // iso -> chase
    evalCameraPairMorph(out, 'iso', 'chase', 0, { isoCam, chasePose, cabPose }, viewW, viewH);
    expect(out.fov).toBeCloseTo(ISO_MORPH_FOV_DEG, 6);
    expect(out.rotation.z).toBe(0);

    evalCameraPairMorph(out, 'iso', 'chase', 1, { isoCam, chasePose, cabPose }, viewW, viewH);
    expect(out.fov).toBeCloseTo(CHASE_FOV, 6);
    expect(out.position.x).toBeCloseTo(chasePose.x, 6);
    expect(out.position.y).toBeCloseTo(chasePose.y, 6);
    expect(out.position.z).toBeCloseTo(chasePose.z, 6);
    expect(out.rotation.z).toBe(0);

    // chase -> cab with +5° boost FOV kick
    evalCameraPairMorph(
      out,
      'chase',
      'cab',
      0.5,
      { isoCam, chasePose, cabPose, boostFovDeg: 5 },
      viewW,
      viewH,
    );
    expect(out.fov).toBeCloseTo((CHASE_FOV + CAB_FOV) * 0.5 + 5, 6);
    expect(out.rotation.z).toBe(0);
    expect(out.position.y).toBeGreaterThan(Math.min(chasePose.y, cabPose.y));
    expect(out.position.y).toBeLessThan(Math.max(chasePose.y, cabPose.y));
  });
});

describe('Wave 1 UnifiedWebGLRenderer DOM, Brownout, and Lookdev Wire-Up Contracts', () => {
  it('syncGlCanvasDom handles chase mode cleanly without redundant DOM writes', () => {
    expect(describeGlCanvasDom('chase', true)).toEqual({
      classes: ['world-gl', 'chase-canvas'],
      datasetView: 'chase',
      ariaLabel: CHASE_CANVAS_ARIA_LABEL,
      hasCabClass: false,
    });
    expect(describeGlCanvasDom('cab', true).ariaLabel).toBe(CAB_CANVAS_ARIA_LABEL);
    expect(describeGlCanvasDom('iso', false).ariaLabel).toBe(ISO_CANVAS_ARIA_LABEL);

    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    let writes = 0;
    let viewVal: string | undefined;
    const el = {
      classList: {
        add: (...names: string[]) => {
          writes++;
          names.forEach((n) => classes.add(n));
        },
        toggle: (name: string, force?: boolean) => {
          writes++;
          const next = force === undefined ? !classes.has(name) : Boolean(force);
          if (next) classes.add(name);
          else classes.delete(name);
          return next;
        },
        contains: (name: string) => classes.has(name),
      } as unknown as DOMTokenList,
      dataset: {
        get view() {
          return viewVal;
        },
        set view(v: string | undefined) {
          writes++;
          viewVal = v;
        },
      } as unknown as DOMStringMap,
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        writes++;
        attrs.set(k, v);
      },
    };

    syncGlCanvasDom(el, 'chase', true);
    expect(classes.has('world-gl')).toBe(true);
    expect(classes.has('chase-canvas')).toBe(true);
    expect(classes.has('cab-canvas')).toBe(false);
    expect(classes.has('cone-mode')).toBe(false);
    expect(viewVal).toBe('chase');
    expect(attrs.get('aria-label')).toBe(CHASE_CANVAS_ARIA_LABEL);

    writes = 0;
    syncGlCanvasDom(el, 'chase', true);
    expect(writes).toBe(0);
  });

  it('effectiveNightFactor bumps nightFactor to >= 0.68 during Act 2 brownout while preserving higher dark values', () => {
    expect(effectiveNightFactor(0.0, undefined, 'brownout')).toBeCloseTo(0.68, 6);
    expect(effectiveNightFactor(0.25, undefined, 'brownout')).toBeCloseTo(0.68, 6);
    expect(effectiveNightFactor(0.75, undefined, 'brownout')).toBeCloseTo(0.75, 6);
    expect(effectiveNightFactor(0.1, 4.0, 'brownout')).toBeCloseTo(0.92, 6);
    expect(effectiveNightFactor(0.1, undefined, 'express_convoy')).toBeCloseTo(0.1, 6);
    expect(effectiveNightFactor(0.1, undefined, null)).toBeCloseTo(0.1, 6);
  });

  it('wires beveled geometry, PostFxPipeline, PuddleBatch3D, floor bump map, spotlights, and CabBackdrop for Chase+Cab', () => {
    const srcPath = fileURLToPath(new URL('../../src/webgl/unifiedRenderer.ts', import.meta.url));
    const src = readFileSync(srcPath, 'utf8');

    expect(src).toContain('createBeveledBoxGeometry()');
    expect(src).toContain('new PostFxPipeline(');
    expect(src).toContain('this.postfx.render(');
    expect(src).toContain('this.postfx.resize(');
    expect(src).toContain('this.postfx.rebuild(');
    expect(src).toContain('this.postfx.dispose()');
    expect(src).toContain('new PuddleBatch3D(');
    expect(src).toContain('this.puddles.update(');
    expect(src).toContain('bumpCanvas');
    expect(src).toContain('this.floorBumpTex');
    expect(src).toContain('spotLightsEnabled');
    expect(src).toContain("case 'operator':");
    expect(src).toContain('this.gl.setRenderTarget(null)');
    expect(src).not.toMatch(/performance\.now\s*\(/);
    expect(src).not.toMatch(/\bDate\.now\s*\(/);
  });
});
