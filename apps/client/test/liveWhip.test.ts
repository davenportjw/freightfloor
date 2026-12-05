import { afterEach, describe, expect, it, vi } from 'vitest';
import { flatCargoLean, LIVE_MAX_SWAY, LiveStackWhip } from '../src/render/liveWhip.js';
import type { Pose } from '../src/render/motion.js';
import { CARGO_SWAY_LEAN } from '../src/render/vehicles.js';

/** Drive a vehicle along a circular arc at constant forward speed and yaw rate. */
function runArc(
  whip: LiveStackWhip,
  id: string,
  opts: {
    startMs: number;
    steps: number;
    dtMs: number;
    speed: number;
    yawRate: number;
    cargoCount: number;
    startPose?: Pose;
  },
) {
  let x = opts.startPose?.x ?? 10;
  let y = opts.startPose?.y ?? 10;
  let a = opts.startPose?.a ?? 0;
  let nowMs = opts.startMs;
  let lean = whip.update(id, { x, y, a }, opts.cargoCount, nowMs);

  const dtSec = opts.dtMs / 1000;
  for (let i = 0; i < opts.steps; i++) {
    nowMs += opts.dtMs;
    a += opts.yawRate * dtSec;
    x += Math.cos(a) * opts.speed * dtSec;
    y += Math.sin(a) * opts.speed * dtSec;
    lean = whip.update(id, { x, y, a }, opts.cargoCount, nowMs);
  }
  return { lean, pose: { x, y, a }, nowMs };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LiveStackWhip turn lean and settling', () => {
  it('generates lateral lean proportional to yaw-rate * speed on turns and bends upper tiers more', () => {
    const whip = new LiveStackWhip();
    const cargoCount = 3;

    // Gentle left turn: yawRate = 0.4 rad/s, speed = 2.0 tiles/s (yawRate * speed = 0.8).
    const gentle = runArc(whip, 'FL-GENTLE', {
      startMs: 1000,
      steps: 60,
      dtMs: 16,
      speed: 2.0,
      yawRate: 0.4,
      cargoCount,
    });

    // Sharper/faster left turn: yawRate = 1.0 rad/s, speed = 3.2 tiles/s (yawRate * speed = 3.2 -> 4x).
    // Centripetal sway = 3.2 * 0.14 = 0.448 < LIVE_MAX_SWAY (0.85), so still in the linear regime.
    const sharp = runArc(whip, 'FL-SHARP', {
      startMs: 1000,
      steps: 60,
      dtMs: 16,
      speed: 3.2,
      yawRate: 1.0,
      cargoCount,
    });

    // Opposite right turn: yawRate = -1.0 rad/s, speed = 3.2 tiles/s -> equal magnitude, opposite sign.
    const rightTurn = runArc(whip, 'FL-RIGHT', {
      startMs: 1000,
      steps: 60,
      dtMs: 16,
      speed: 3.2,
      yawRate: -1.0,
      cargoCount,
    });

    // Carriage base tier[0] always stays anchored at 0.
    expect(gentle.lean.tiers[0]).toBe(0);
    expect(sharp.lean.tiers[0]).toBe(0);
    expect(rightTurn.lean.tiers[0]).toBe(0);
    expect(gentle.lean.tiers).toHaveLength(cargoCount + 1);

    // Positive yawRate * positive speed throws cargo outward (-lateral).
    expect(gentle.lean.tiers[3]!).toBeLessThan(-0.01);
    expect(sharp.lean.tiers[3]!).toBeLessThan(gentle.lean.tiers[3]!);

    // Ratio of settled top-tier lean closely matches the 4x ratio of (yawRate * speed).
    const ratio = sharp.lean.tiers[3]! / gentle.lean.tiers[3]!;
    expect(ratio).toBeGreaterThan(3.6);
    expect(ratio).toBeLessThan(4.4);

    // Higher tiers bend progressively more than lower tiers.
    expect(Math.abs(sharp.lean.tiers[3]!)).toBeGreaterThan(Math.abs(sharp.lean.tiers[2]!));
    expect(Math.abs(sharp.lean.tiers[2]!)).toBeGreaterThan(Math.abs(sharp.lean.tiers[1]!));
    expect(Math.abs(sharp.lean.tiers[1]!)).toBeGreaterThan(0);

    // Turning the opposite direction mirrors the lean symmetrically.
    expect(rightTurn.lean.tiers[3]!).toBeCloseTo(-sharp.lean.tiers[3]!, 4);

    // Extreme turn saturates cleanly within LIVE_MAX_SWAY bounds (no NaN / blowup).
    const extreme = runArc(whip, 'FL-EXTREME', {
      startMs: 1000,
      steps: 60,
      dtMs: 16,
      speed: 8.0,
      yawRate: 5.0,
      cargoCount,
    });
    const maxTheoretical = LIVE_MAX_SWAY * CARGO_SWAY_LEAN * Math.pow(cargoCount, 1.15);
    expect(Math.abs(extreme.lean.tiers[3]!)).toBeLessThanOrEqual(maxTheoretical * 1.25);
    expect(Number.isFinite(extreme.lean.tiers[3]!)).toBe(true);
  });

  it('settles back to 0 when straightening out or stopping', () => {
    // Case 1: turning -> driving straight at constant speed.
    const whipStraight = new LiveStackWhip();
    const turned = runArc(whipStraight, 'FL-1', {
      startMs: 1000,
      steps: 45,
      dtMs: 16,
      speed: 3.5,
      yawRate: 1.2,
      cargoCount: 3,
    });
    expect(Math.abs(turned.lean.tiers[3]!)).toBeGreaterThan(0.05);

    const straight = runArc(whipStraight, 'FL-1', {
      startMs: turned.nowMs,
      steps: 140,
      dtMs: 16,
      speed: 3.5,
      yawRate: 0,
      cargoCount: 3,
      startPose: turned.pose,
    });
    for (const offset of straight.lean.tiers) {
      expect(Math.abs(offset)).toBeLessThan(1e-3);
    }

    // Case 2: turning -> stopped completely.
    const whipStop = new LiveStackWhip();
    const turned2 = runArc(whipStop, 'FL-2', {
      startMs: 1000,
      steps: 45,
      dtMs: 16,
      speed: 3.5,
      yawRate: -1.2,
      cargoCount: 3,
    });
    expect(Math.abs(turned2.lean.tiers[3]!)).toBeGreaterThan(0.05);

    let nowMs = turned2.nowMs;
    let settled = turned2.lean;
    for (let i = 0; i < 140; i++) {
      nowMs += 16;
      settled = whipStop.update('FL-2', turned2.pose, 3, nowMs);
    }
    for (const offset of settled.tiers) {
      expect(Math.abs(offset)).toBeLessThan(1e-3);
    }
  });
});

describe('LiveStackWhip gating, pruning, and clock safety', () => {
  it('returns flat zero lean when cargoCount=0, reducedMotion=true, or enabled=false', () => {
    const whip = new LiveStackWhip();
    expect(flatCargoLean(0)).toEqual({ tiers: [0], warn: 0 });
    expect(flatCargoLean(3)).toEqual({ tiers: [0, 0, 0, 0], warn: 0 });

    // cargoCount = 0 on an aggressive turn stays flat [0].
    const emptyTurn = runArc(whip, 'FL-EMPTY', {
      startMs: 1000,
      steps: 40,
      dtMs: 16,
      speed: 4.0,
      yawRate: 1.5,
      cargoCount: 0,
    });
    expect(emptyTurn.lean).toEqual({ tiers: [0], warn: 0 });

    // reducedMotion = true suppresses all lean during turns.
    let x = 10;
    let y = 10;
    let a = 0;
    let nowMs = 1000;
    for (let i = 0; i < 40; i++) {
      nowMs += 16;
      a += 1.5 * 0.016;
      x += Math.cos(a) * 4.0 * 0.016;
      y += Math.sin(a) * 4.0 * 0.016;
      const lean = whip.update('FL-RM', { x, y, a }, 3, nowMs, { reducedMotion: true });
      expect(lean).toEqual({ tiers: [0, 0, 0, 0], warn: 0 });
    }

    // enabled = false suppresses all lean during turns.
    x = 10;
    y = 10;
    a = 0;
    nowMs = 1000;
    for (let i = 0; i < 40; i++) {
      nowMs += 16;
      a += 1.5 * 0.016;
      x += Math.cos(a) * 4.0 * 0.016;
      y += Math.sin(a) * 4.0 * 0.016;
      const lean = whip.update('FL-OFF', { x, y, a }, 3, nowMs, { enabled: false });
      expect(lean).toEqual({ tiers: [0, 0, 0, 0], warn: 0 });
    }

    // Switching reducedMotion=true or enabled=false mid-turn immediately flattens existing lean.
    const active = runArc(whip, 'FL-MID', {
      startMs: 1000,
      steps: 40,
      dtMs: 16,
      speed: 3.5,
      yawRate: 1.2,
      cargoCount: 2,
    });
    expect(Math.abs(active.lean.tiers[2]!)).toBeGreaterThan(0.02);
    const flattened = whip.update('FL-MID', active.pose, 2, active.nowMs, { enabled: false });
    expect(flattened).toEqual({ tiers: [0, 0, 0], warn: 0 });
  });

  it('prunes removed vehicle ids and resets cleanly on teleport or clear()', () => {
    const whip = new LiveStackWhip();
    runArc(whip, 'FL-KEEP', { startMs: 1000, steps: 30, dtMs: 16, speed: 3, yawRate: 1, cargoCount: 2 });
    runArc(whip, 'FL-GONE-1', { startMs: 1000, steps: 30, dtMs: 16, speed: 3, yawRate: 1, cargoCount: 2 });
    runArc(whip, 'FL-GONE-2', { startMs: 1000, steps: 30, dtMs: 16, speed: 3, yawRate: 1, cargoCount: 2 });

    expect(whip.get('FL-KEEP')).toBeDefined();
    expect(whip.get('FL-GONE-1')).toBeDefined();
    expect(whip.get('FL-GONE-2')).toBeDefined();

    whip.prune(new Set(['FL-KEEP']));
    expect(whip.get('FL-KEEP')).toBeDefined();
    expect(Math.abs(whip.get('FL-KEEP')!.tiers[2]!)).toBeGreaterThan(0.01);
    expect(whip.get('FL-GONE-1')).toBeUndefined();
    expect(whip.get('FL-GONE-2')).toBeUndefined();

    // Teleport jump (> 1.5 tiles in one step) zeroes lean cleanly instead of spiking.
    const jumped = whip.update('FL-KEEP', { x: 40, y: 40, a: 0 }, 2, 2000);
    expect(jumped).toEqual({ tiers: [0, 0, 0], warn: 0 });

    whip.clear();
    expect(whip.get('FL-KEEP')).toBeUndefined();
  });

  it('never reads Date.now() or performance.now()', () => {
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('LiveStackWhip must not call Date.now()');
    });
    const perfSpy =
      typeof globalThis.performance?.now === 'function'
        ? vi.spyOn(globalThis.performance, 'now').mockImplementation(() => {
            throw new Error('LiveStackWhip must not call performance.now()');
          })
        : null;

    const whip = new LiveStackWhip();
    runArc(whip, 'FL-CLK', { startMs: 1000, steps: 20, dtMs: 16, speed: 3, yawRate: 1, cargoCount: 2 });

    expect(dateSpy).not.toHaveBeenCalled();
    if (perfSpy) expect(perfSpy).not.toHaveBeenCalled();
  });
});
