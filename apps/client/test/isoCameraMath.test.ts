import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  anchorOn,
  centreOn,
  fitCamera,
  HEADING_UP_ANCHOR_Y,
  headingUpRotation,
  project,
  TW,
  unproject,
  type Camera,
} from '../src/render/iso.js';
import { forkHeightM, rackHeightM, TILE_M } from '../src/render/liftGeometry.js';
import { CAB_FOV, cabEye, cabYaw, REST_PITCH } from '../src/fpv/cabMath.js';
import {
  CameraMorph,
  ChaseCameraRig,
  computeIsoLookAhead,
  computeIsoShadowWindow,
  easeInOutCubic,
  evalCameraPairMorph,
  evalChasePose,
  evalMorphCamera,
  ISO_3D_PX_PER_M,
  ISO_ELEVATION_RAD,
  ISO_LOOK_AHEAD_MAX_TILES,
  ISO_MORPH_FOV_DEG,
  isoCameraYaw,
  MAX_CHASE_BANK_RAD,
  MORPH_DURATION_MS,
  projectWorld3D,
  SHADOW_MAX_HALF_M,
  SHADOW_MIN_HALF_M,
  syncOrthoIsoCamera,
  type CabEyePose,
} from '../src/webgl/isoCameraMath.js';

const VIEWPORTS: ReadonlyArray<[number, number]> = [
  [1600, 900],
  [1280, 760],
  [390, 844],
];

const ZOOMS = [0.3, 1.0, 2.4] as const;

const ROTATIONS = [0, 0.7, -Math.PI / 2, Math.PI, headingUpRotation(1.23)] as const;

const SAMPLE_GRID_POINTS: ReadonlyArray<[number, number]> = [
  [0, 0],
  [1, 0],
  [0, 1],
  [12.5, 8.25],
  [23, 16],
  [45.5, 31.5],
  [-4.2, 19.7],
  [30, -3.5],
];

describe('isoCameraMath: constants and exact 2:1 orthographic floor parity', () => {
  it('defines 30-degree elevation (exact 2:1 foreshortening) and exact vertical px/m scale', () => {
    expect(ISO_ELEVATION_RAD).toBeCloseTo(Math.PI / 6, 12);
    expect(Math.sin(ISO_ELEVATION_RAD)).toBeCloseTo(0.5, 12);
    expect(ISO_3D_PX_PER_M).toBeCloseTo(
      Math.cos(ISO_ELEVATION_RAD) * (((TW / 2) * Math.SQRT2) / TILE_M),
      12,
    );
  });

  it('headingUp camera yaw aligns identically with cabYaw(heading)', () => {
    for (const heading of [-2.5, -Math.PI / 2, 0, 0.42, 1.23, Math.PI]) {
      expect(isoCameraYaw(headingUpRotation(heading))).toBeCloseTo(cabYaw(heading), 12);
    }
  });

  it('syncOrthoIsoCamera matches iso.ts project(cam, gx, gy, 0) to < 0.05 px across viewports, zooms, and rotations', () => {
    const ortho = new THREE.OrthographicCamera();
    let maxErr = 0;

    for (const [viewW, viewH] of VIEWPORTS) {
      for (const zoom of ZOOMS) {
        for (const rot of ROTATIONS) {
          const base: Camera = { x: 0, y: 0, zoom, rot };
          const anchored = anchorOn(
            base,
            18.4,
            11.6,
            viewW * 0.5,
            viewH * HEADING_UP_ANCHOR_Y,
          );
          const cam: Camera = { x: anchored.x, y: anchored.y, zoom, rot };

          syncOrthoIsoCamera(ortho, cam, viewW, viewH);

          for (const [gx, gy] of SAMPLE_GRID_POINTS) {
            const [isoSx, isoSy] = project(cam, gx, gy, 0);
            const p3d = projectWorld3D(ortho, gx, gy, 0, viewW, viewH);
            expect(p3d).not.toBeNull();
            const [sx, sy] = p3d!;
            const err = Math.hypot(sx - isoSx, sy - isoSy);
            if (err > maxErr) maxErr = err;
            expect(err).toBeLessThan(0.05);
          }
        }
      }
    }

    // Should match well within sub-millipixel floating-point accuracy.
    expect(maxErr).toBeLessThan(1e-4);
  });

  it('resets stale ortho.zoom and works with fitCamera and centreOn pan states', () => {
    const ortho = new THREE.OrthographicCamera();
    ortho.zoom = 3.75; // stale zoom from caller must not corrupt parity

    const fit = fitCamera(46, 32, 1280, 760);
    syncOrthoIsoCamera(ortho, fit, 1280, 760);
    expect(ortho.zoom).toBe(1);

    for (const [gx, gy] of SAMPLE_GRID_POINTS) {
      const [isoSx, isoSy] = project(fit, gx, gy, 0);
      const p3d = projectWorld3D(ortho, gx, gy, 0, 1280, 760);
      expect(p3d).not.toBeNull();
      expect(Math.hypot(p3d![0] - isoSx, p3d![1] - isoSy)).toBeLessThan(0.05);
    }

    const centeredPos = centreOn({ x: 0, y: 0, zoom: 1.5, rot: 0.45 }, 23, 16, 1600, 900);
    const centeredCam: Camera = { x: centeredPos.x, y: centeredPos.y, zoom: 1.5, rot: 0.45 };
    syncOrthoIsoCamera(ortho, centeredCam, 1600, 900);
    const centerPx = projectWorld3D(ortho, 23, 16, 0, 1600, 900);
    expect(centerPx).not.toBeNull();
    expect(centerPx![0]).toBeCloseTo(800, 6);
    expect(centerPx![1]).toBeCloseTo(450, 6);
  });
});

describe('isoCameraMath: unproject round-trip, vertical zM projection, and clip culling', () => {
  it('round-trips unproject(cam, sx, sy) with projectWorld3D(ortho, gx, gy, 0)', () => {
    const ortho = new THREE.OrthographicCamera();

    for (const [viewW, viewH] of VIEWPORTS) {
      for (const zoom of ZOOMS) {
        for (const rot of ROTATIONS) {
          const cam: Camera = {
            x: viewW * 0.42,
            y: viewH * 0.27,
            zoom,
            rot,
          };
          syncOrthoIsoCamera(ortho, cam, viewW, viewH);

          const screenSamples: ReadonlyArray<[number, number]> = [
            [0, 0],
            [viewW / 2, viewH / 2],
            [viewW * 0.85, viewH * 0.15],
            [viewW * 0.2, viewH * 0.9],
            [viewW, viewH],
          ];

          for (const [sx, sy] of screenSamples) {
            const grid = unproject(cam, sx, sy);
            const projected = projectWorld3D(ortho, grid.x, grid.y, 0, viewW, viewH);
            expect(projected).not.toBeNull();
            expect(projected![0]).toBeCloseTo(sx, 6);
            expect(projected![1]).toBeCloseTo(sy, 6);
          }
        }
      }
    }
  });

  it('raising zM > 0 moves strictly straight up with exact ISO_3D_PX_PER_M * zoom scaling', () => {
    const ortho = new THREE.OrthographicCamera();
    const heights = [0.5, 1.0, forkHeightM(0.5), rackHeightM(3), 6.25];

    for (const [viewW, viewH] of VIEWPORTS) {
      for (const zoom of ZOOMS) {
        for (const rot of ROTATIONS) {
          const pos = centreOn({ x: 0, y: 0, zoom, rot }, 15, 10, viewW, viewH);
          const cam: Camera = { x: pos.x, y: pos.y, zoom, rot };
          syncOrthoIsoCamera(ortho, cam, viewW, viewH);

          for (const [gx, gy] of [
            [15, 10],
            [20.5, 7.25],
            [6, 18],
          ] as const) {
            const base = projectWorld3D(ortho, gx, gy, 0, viewW, viewH);
            expect(base).not.toBeNull();

            for (const zM of heights) {
              const raised = projectWorld3D(ortho, gx, gy, zM, viewW, viewH);
              expect(raised).not.toBeNull();
              expect(raised![0]).toBeCloseTo(base![0], 6);
              expect(base![1] - raised![1]).toBeCloseTo(zM * ISO_3D_PX_PER_M * zoom, 6);
            }
          }
        }
      }
    }
  });

  it('projectWorld3D returns null for points behind the camera or outside depth clip', () => {
    // Perspective camera at origin looking along -Z (yaw = 0, pitch = 0).
    const persp = new THREE.PerspectiveCamera(CAB_FOV, 16 / 9, 0.05, 140);
    persp.position.set(0, 2, 0);
    persp.rotation.order = 'YXZ';
    persp.rotation.set(0, 0, 0);
    persp.updateProjectionMatrix();
    persp.updateMatrixWorld();

    // In front (z = -15 m → gy = -10) is visible.
    expect(projectWorld3D(persp, 0, -10, 2, 1280, 720)).not.toBeNull();
    // Behind camera (z = +15 m → gy = +10) is culled.
    expect(projectWorld3D(persp, 0, 10, 2, 1280, 720)).toBeNull();
    // Far behind camera (z = +600 m → gy = +400) is culled.
    expect(projectWorld3D(persp, 0, 400, 2, 1280, 720)).toBeNull();
    // Exactly on camera plane (z = 0) is culled (no NaN/Infinity leak).
    expect(projectWorld3D(persp, 0, 0, 2, 1280, 720)).toBeNull();
    // Closer than near plane (z = -0.015 m → gy = -0.01) is culled.
    expect(projectWorld3D(persp, 0, -0.01, 2, 1280, 720)).toBeNull();
    // Beyond far plane (z = -300 m → gy = -200) is culled.
    expect(projectWorld3D(persp, 0, -200, 2, 1280, 720)).toBeNull();

    // Orthographic camera with explicit short dist: point far behind camera returns null.
    const ortho = new THREE.OrthographicCamera();
    const cam: Camera = { x: 640, y: 380, zoom: 1, rot: 0 };
    syncOrthoIsoCamera(ortho, cam, 1280, 760, 20);
    // Point very high up (+500 m along +Y) lies behind the camera placed at y = 10 m.
    expect(projectWorld3D(ortho, 0, 0, 500, 1280, 760)).toBeNull();
  });
});

describe('isoCameraMath: CameraMorph state machine and evalMorphCamera', () => {
  it('starts cleanly at iso, eases cubically to cab over MORPH_DURATION_MS, and settles', () => {
    const morph = new CameraMorph();
    expect(morph.progress(0)).toBe(0);
    expect(morph.isMorphing(0)).toBe(false);
    expect(morph.activeMode(0)).toBe('iso');

    morph.setTarget('cab', 1000, false);
    expect(morph.progress(1000)).toBe(0);
    expect(morph.isMorphing(1000)).toBe(true);
    expect(morph.activeMode(1000)).toBe('morph');

    // Idempotent per-frame setTarget with same mode does not reset progress.
    morph.setTarget('cab', 1000 + MORPH_DURATION_MS * 0.25, false);
    const q1 = morph.progress(1000 + MORPH_DURATION_MS * 0.25);
    const mid = morph.progress(1000 + MORPH_DURATION_MS * 0.5);
    const q3 = morph.progress(1000 + MORPH_DURATION_MS * 0.75);

    expect(q1).toBeCloseTo(easeInOutCubic(0.25), 9);
    expect(mid).toBeCloseTo(0.5, 9);
    expect(q3).toBeCloseTo(easeInOutCubic(0.75), 9);
    expect(q1).toBeGreaterThan(0);
    expect(q1).toBeLessThan(0.25); // cubic ease-in starts gently
    expect(q3).toBeGreaterThan(0.75); // cubic ease-out finishes gently
    expect(q3).toBeLessThan(1);

    const endMs = 1000 + MORPH_DURATION_MS;
    expect(morph.progress(endMs)).toBe(1);
    expect(morph.isMorphing(endMs)).toBe(false);
    expect(morph.activeMode(endMs)).toBe('cab');
  });

  it('reverses smoothly both from resting cab and mid-flight without discontinuity', () => {
    const morph = new CameraMorph('cab');
    expect(morph.progress(0)).toBe(1);
    expect(morph.activeMode(0)).toBe('cab');

    // Full cab -> iso transition
    morph.setTarget('iso', 2000, false);
    expect(morph.isMorphing(2000)).toBe(true);
    expect(morph.progress(2000)).toBe(1);
    expect(morph.progress(2000 + MORPH_DURATION_MS * 0.5)).toBeCloseTo(0.5, 9);
    expect(morph.progress(2000 + MORPH_DURATION_MS)).toBe(0);
    expect(morph.isMorphing(2000 + MORPH_DURATION_MS)).toBe(false);
    expect(morph.activeMode(2000 + MORPH_DURATION_MS)).toBe('iso');

    // Mid-flight reversal: iso -> cab, then reverse back to iso at midpoint
    morph.setTarget('cab', 3000, false);
    const midMs = 3000 + MORPH_DURATION_MS * 0.5;
    const beforeReverse = morph.progress(midMs);
    expect(beforeReverse).toBeCloseTo(0.5, 9);

    morph.setTarget('iso', midMs, false);
    const afterReverse = morph.progress(midMs);
    expect(afterReverse).toBeCloseTo(beforeReverse, 9);
    expect(morph.isMorphing(midMs)).toBe(true);

    // Monotonically descends back to 0 over the proportional remaining duration (225 ms).
    let prev = afterReverse;
    for (let step = 1; step <= 10; step++) {
      const now = midMs + (MORPH_DURATION_MS * 0.5 * step) / 10;
      const cur = morph.progress(now);
      expect(cur).toBeLessThanOrEqual(prev + 1e-12);
      prev = cur;
    }
    expect(prev).toBe(0);
    expect(morph.isMorphing(midMs + MORPH_DURATION_MS * 0.5)).toBe(false);
    expect(morph.activeMode(midMs + MORPH_DURATION_MS * 0.5)).toBe('iso');
  });

  it('snaps instantaneously when reducedMotion is true (from rest and mid-flight)', () => {
    const morph = new CameraMorph();
    morph.setTarget('cab', 500, true);
    expect(morph.progress(500)).toBe(1);
    expect(morph.isMorphing(500)).toBe(false);
    expect(morph.activeMode(500)).toBe('cab');

    morph.setTarget('iso', 600, true);
    expect(morph.progress(600)).toBe(0);
    expect(morph.isMorphing(600)).toBe(false);
    expect(morph.activeMode(600)).toBe('iso');

    // Turning reducedMotion on mid-flight immediately completes the morph.
    morph.setTarget('cab', 700, false);
    expect(morph.isMorphing(800)).toBe(true);
    morph.setTarget('cab', 800, true);
    expect(morph.progress(800)).toBe(1);
    expect(morph.isMorphing(800)).toBe(false);
    expect(morph.activeMode(800)).toBe('cab');
  });

  it('evalMorphCamera aligns telephoto iso at t=0, smoothly blends without roll, and hits exact cabEyePose at t=1', () => {
    const viewW = 1280;
    const viewH = 760;
    const heading = 0.85;
    const vehicle = { x: 20, y: 14, a: heading };
    const eye = cabEye(vehicle);
    const cabPose: CabEyePose = {
      x: eye.x,
      y: eye.y,
      z: eye.z,
      yaw: eye.yaw,
      pitch: REST_PITCH,
    };

    const rot = headingUpRotation(heading);
    const anchored = anchorOn({ x: 0, y: 0, zoom: 1.2, rot }, vehicle.x, vehicle.y, viewW / 2, viewH / 2);
    const isoCam: Camera = { x: anchored.x, y: anchored.y, zoom: 1.2, rot };

    const out = new THREE.PerspectiveCamera();
    const ortho = new THREE.OrthographicCamera();
    syncOrthoIsoCamera(ortho, isoCam, viewW, viewH);

    // t = 0: narrow-FOV telephoto match of the isometric view
    evalMorphCamera(out, isoCam, cabPose, 0, viewW, viewH);
    expect(out.fov).toBeCloseTo(ISO_MORPH_FOV_DEG, 9);
    expect(out.aspect).toBeCloseTo(viewW / viewH, 9);
    expect(out.rotation.order).toBe('YXZ');
    expect(out.rotation.x).toBeCloseTo(-ISO_ELEVATION_RAD, 9);
    expect(out.rotation.y).toBeCloseTo(isoCameraYaw(rot), 9);
    expect(out.rotation.z).toBe(0);

    // Floor center aligns to < 0.05 px with orthographic iso view
    const isoCenter = projectWorld3D(ortho, vehicle.x, vehicle.y, 0, viewW, viewH)!;
    const morphCenter = projectWorld3D(out, vehicle.x, vehicle.y, 0, viewW, viewH)!;
    expect(morphCenter).not.toBeNull();
    expect(Math.hypot(morphCenter[0] - isoCenter[0], morphCenter[1] - isoCenter[1])).toBeLessThan(0.05);

    // Nearby floor points around the target align tightly with ortho iso at telephoto FOV
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const pOrtho = projectWorld3D(ortho, vehicle.x + dx, vehicle.y + dy, 0, viewW, viewH)!;
      const pTele = projectWorld3D(out, vehicle.x + dx, vehicle.y + dy, 0, viewW, viewH)!;
      expect(pTele).not.toBeNull();
      expect(Math.hypot(pTele[0] - pOrtho[0], pTele[1] - pOrtho[1])).toBeLessThan(2.0);
    }

    // Intermediate t in (0, 1): monotonic FOV, monotonic distance decrease to cab eye, zero roll
    let prevDist = out.position.distanceTo(new THREE.Vector3(cabPose.x, cabPose.y, cabPose.z));
    let prevFov = out.fov;
    for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      evalMorphCamera(out, isoCam, cabPose, t, viewW, viewH);
      const curDist = out.position.distanceTo(new THREE.Vector3(cabPose.x, cabPose.y, cabPose.z));
      expect(curDist).toBeLessThan(prevDist);
      expect(out.fov).toBeGreaterThan(prevFov);
      expect(out.rotation.z).toBe(0);
      expect(out.position.y).toBeGreaterThanOrEqual(Math.min(cabPose.y, 2));
      prevDist = curDist;
      prevFov = out.fov;
    }

    // t = 1: exact cab eye pose and CAB_FOV
    evalMorphCamera(out, isoCam, cabPose, 1, viewW, viewH);
    expect(out.fov).toBeCloseTo(CAB_FOV, 9);
    expect(out.aspect).toBeCloseTo(viewW / viewH, 9);
    expect(out.position.x).toBeCloseTo(cabPose.x, 9);
    expect(out.position.y).toBeCloseTo(cabPose.y, 9);
    expect(out.position.z).toBeCloseTo(cabPose.z, 9);
    expect(out.rotation.order).toBe('YXZ');
    expect(out.rotation.x).toBeCloseTo(cabPose.pitch, 9);
    expect(out.rotation.y).toBeCloseTo(cabPose.yaw, 9);
    expect(out.rotation.z).toBe(0);
  });

  it('evalMorphCamera takes the shortest yaw arc across the ±π seam', () => {
    const out = new THREE.PerspectiveCamera();
    // Fixed iso (rot = 0 → isoYaw = +π/4). Cab yaw = +π/4 + 2π - 0.2 (= 6.868 rad, only -0.2 rad away!).
    const isoCam: Camera = { x: 640, y: 380, zoom: 1, rot: 0 };
    const isoYaw = isoCameraYaw(0);
    const cabPose: CabEyePose = {
      x: 15,
      y: 2,
      z: 15,
      yaw: isoYaw + Math.PI * 2 - 0.2,
      pitch: REST_PITCH,
    };

    evalMorphCamera(out, isoCam, cabPose, 0.5, 1280, 760);
    // Midpoint yaw should move by -0.1 rad (not +π - 0.1 rad).
    expect(out.rotation.y).toBeCloseTo(isoYaw - 0.1, 6);
  });
});

describe('isoCameraMath: computeIsoShadowWindow', () => {
  it('snaps targetX and targetZ to exact shadow-map texels across zooms and rotations', () => {
    const mapW = 46;
    const mapH = 32;
    const shadowMapSize = 2048;

    for (const [viewW, viewH] of VIEWPORTS) {
      for (const zoom of ZOOMS) {
        for (const rot of ROTATIONS) {
          const pos = centreOn({ x: 0, y: 0, zoom, rot }, 21.37, 14.89, viewW, viewH);
          const cam: Camera = { x: pos.x, y: pos.y, zoom, rot };
          const win = computeIsoShadowWindow(cam, viewW, viewH, mapW, mapH, shadowMapSize);

          expect(win.halfM).toBeGreaterThanOrEqual(SHADOW_MIN_HALF_M);
          expect(win.halfM).toBeLessThanOrEqual(SHADOW_MAX_HALF_M);

          const texel = (win.halfM * 2) / shadowMapSize;
          expect(Math.abs(win.targetX / texel - Math.round(win.targetX / texel))).toBeLessThan(1e-9);
          expect(Math.abs(win.targetZ / texel - Math.round(win.targetZ / texel))).toBeLessThan(1e-9);
        }
      }
    }
  });

  it('clamps halfM to [SHADOW_MIN_HALF_M, SHADOW_MAX_HALF_M] and stays rotation-invariant', () => {
    // Zoomed-in driving hits lower bound (18 m)
    const zoomedIn: Camera = { x: 640, y: 380, zoom: 2.8, rot: 0 };
    const winIn = computeIsoShadowWindow(zoomedIn, 1280, 760, 46, 32, 2048);
    expect(winIn.halfM).toBe(SHADOW_MIN_HALF_M);

    // Zoomed-out overview on a huge map hits upper bound (55 m)
    const zoomedOut: Camera = { x: 800, y: 450, zoom: 0.15, rot: 0 };
    const winOut = computeIsoShadowWindow(zoomedOut, 1600, 900, 120, 90, 2048);
    expect(winOut.halfM).toBe(SHADOW_MAX_HALF_M);

    // Mid-zoom driving lies cleanly between bounds and does not swim as camera rotates
    const midFixed = computeIsoShadowWindow(
      { x: 640, y: 380, zoom: 1.0, rot: 0 },
      1280,
      760,
      46,
      32,
      2048,
    );
    expect(midFixed.halfM).toBeGreaterThan(SHADOW_MIN_HALF_M);
    expect(midFixed.halfM).toBeLessThan(SHADOW_MAX_HALF_M);

    for (const rot of ROTATIONS) {
      const rotated = computeIsoShadowWindow(
        { x: 640, y: 380, zoom: 1.0, rot },
        1280,
        760,
        46,
        32,
        2048,
      );
      expect(rotated.halfM).toBe(midFixed.halfM);
    }
  });

  it('clamps shadow window target to active warehouse floor bounds when panned far away', () => {
    const mapW = 46;
    const mapH = 32;
    const shadowMapSize = 2048;

    // Pan far into negative coordinates
    const farNeg: Camera = { x: 50000, y: 50000, zoom: 1.0, rot: 0 };
    const wNeg = computeIsoShadowWindow(farNeg, 1280, 760, mapW, mapH, shadowMapSize);
    expect(wNeg.targetX).toBe(0);
    expect(wNeg.targetZ).toBe(0);

    // Pan far past the opposite corner of the map
    const farPos: Camera = { x: -50000, y: -50000, zoom: 1.0, rot: 0 };
    const wPos = computeIsoShadowWindow(farPos, 1280, 760, mapW, mapH, shadowMapSize);
    const texel = (wPos.halfM * 2) / shadowMapSize;
    expect(wPos.targetX).toBeCloseTo(Math.round((mapW * TILE_M) / texel) * texel, 9);
    expect(wPos.targetZ).toBeCloseTo(Math.round((mapH * TILE_M) / texel) * texel, 9);
  });
});

describe('isoCameraMath: Pack B Chase camera banking and Iso velocity look-ahead', () => {
  it('ChaseCameraRig banks smoothly during fast turns (bounded by MAX_CHASE_BANK_RAD), damps back when straight, and zeroes under reducedMotion', () => {
    const rig = new ChaseCameraRig();
    const p0 = rig.step({ x: 10, y: 10, a: 0 }, 16, { speed: 4, reducedMotion: false });
    expect(p0.roll).toBe(0);

    // Turning right (+a) at speed produces smooth non-zero horizon bank bounded within MAX_CHASE_BANK_RAD.
    let heading = 0;
    let rightBank = 0;
    for (let i = 1; i <= 15; i++) {
      heading += 0.045;
      const pose = rig.step({ x: 10 + i * 0.08, y: 10 + i * 0.02, a: heading }, 16, {
        speed: 4.2,
        reducedMotion: false,
      });
      rightBank = pose.roll ?? 0;
      expect(Math.abs(rightBank)).toBeLessThanOrEqual(MAX_CHASE_BANK_RAD + 1e-9);
    }
    expect(Math.abs(rightBank)).toBeGreaterThan(0.012);

    // Straightening out damps bank cleanly back to 0.
    let settled = rightBank;
    for (let i = 0; i < 80; i++) {
      const pose = rig.step({ x: 12 + i * 0.05, y: 10.3, a: heading }, 16, {
        speed: 4.2,
        reducedMotion: false,
      });
      settled = pose.roll ?? 0;
    }
    expect(Math.abs(settled)).toBeLessThan(0.002);

    // Turning left (-a) banks with the opposite sign.
    let leftBank = 0;
    for (let i = 1; i <= 15; i++) {
      heading -= 0.045;
      const pose = rig.step({ x: 16 + i * 0.08, y: 10.3, a: heading }, 16, {
        speed: 4.2,
        reducedMotion: false,
      });
      leftBank = pose.roll ?? 0;
    }
    expect(Math.sign(leftBank)).toBe(-Math.sign(rightBank));
    expect(Math.abs(leftBank)).toBeGreaterThan(0.012);

    // Stationary turning (speed = 0) produces no bank.
    const idleRig = new ChaseCameraRig();
    idleRig.step({ x: 5, y: 5, a: 0 }, 16, { speed: 0, reducedMotion: false });
    const idleTurn = idleRig.step({ x: 5, y: 5, a: 0.3 }, 16, { speed: 0, reducedMotion: false });
    expect(idleTurn.roll).toBe(0);

    // reducedMotion keeps roll strictly 0 even mid-turn at high speed.
    const rmPose = rig.step({ x: 17.5, y: 10.3, a: heading - 0.1 }, 16, {
      speed: 5.5,
      reducedMotion: true,
    });
    expect(rmPose.roll).toBe(0);
  });

  it('evalCameraPairMorph smoothly blends chase roll toward zero when morphing to iso or cab', () => {
    const out = new THREE.PerspectiveCamera();
    const veh = { x: 15, y: 10, a: 0 };
    const isoCam: Camera = { x: 640, y: 380, zoom: 1.1, rot: 0 };
    const chasePose = evalChasePose(veh, { roll: 0.032 });
    const cabPose: CabEyePose = { ...cabEye(veh), pitch: REST_PITCH, roll: 0 };

    evalCameraPairMorph(out, 'chase', 'iso', 0, { isoCam, chasePose, cabPose }, 1280, 720);
    expect(out.rotation.z).toBeCloseTo(0.032, 6);

    evalCameraPairMorph(out, 'chase', 'iso', 0.5, { isoCam, chasePose, cabPose }, 1280, 720);
    expect(out.rotation.z).toBeCloseTo(0.016, 6);

    evalCameraPairMorph(out, 'chase', 'iso', 1, { isoCam, chasePose, cabPose }, 1280, 720);
    expect(out.rotation.z).toBe(0);
  });

  it('computeIsoLookAhead returns forward offset up to ~1.25 tiles while boosting and 0 when slow/stopped or reducedMotion', () => {
    // Stopped & slow crawl -> strictly {0, 0}
    expect(computeIsoLookAhead({ a: 0 }, 0, 0, false)).toEqual({ dx: 0, dy: 0 });
    expect(computeIsoLookAhead({ a: 0.8 }, 0.25, 1, false)).toEqual({ dx: 0, dy: 0 });

    // Moderate cruise along +X
    const cruise = computeIsoLookAhead({ a: 0 }, 2.8, 0, false);
    expect(cruise.dx).toBeGreaterThan(0.2);
    expect(cruise.dx).toBeLessThan(0.8);
    expect(Math.abs(cruise.dy)).toBeLessThan(1e-9);

    // High-speed boost along +X reaches ~1.25 tiles and never exceeds ISO_LOOK_AHEAD_MAX_TILES
    const boost = computeIsoLookAhead({ a: 0 }, 6.0, 1, false);
    expect(boost.dx).toBeCloseTo(ISO_LOOK_AHEAD_MAX_TILES, 6);
    expect(boost.dx).toBeGreaterThan(cruise.dx);
    expect(Math.abs(boost.dy)).toBeLessThan(1e-9);

    // Aligns with arbitrary heading (e.g. +Y at a = π/2)
    const south = computeIsoLookAhead({ a: Math.PI / 2 }, 5.5, 1, false);
    expect(Math.abs(south.dx)).toBeLessThan(1e-6);
    expect(south.dy).toBeCloseTo(ISO_LOOK_AHEAD_MAX_TILES, 4);

    // reducedMotion returns strictly {0, 0}
    expect(computeIsoLookAhead({ a: 0.5 }, 6.0, 1, true)).toEqual({ dx: 0, dy: 0 });
  });
});
