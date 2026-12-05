import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PARTICLES, MAX_SKIDS, ParticleSystem } from '../src/render/particles.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ParticleSystem ring-buffer caps', () => {
  it('strictly enforces MAX_PARTICLES and MAX_SKIDS under heavy burst flooding', () => {
    const ps = new ParticleSystem();

    // Flood well past MAX_PARTICLES (320): 60 * 16 = 960 combo + 200 dust + 100 exhaust = 1260.
    for (let i = 0; i < 60; i++) {
      ps.emitBurst('combo', i * 0.1, 2, 0.8);
    }
    for (let i = 0; i < 50; i++) {
      ps.emitBoostDust(i * 0.1, 3, 0, { count: 4 });
      ps.emitDockExhaust(i * 0.1, 4, 1, 0, 2.8);
    }

    expect(ps.particleCount).toBe(MAX_PARTICLES);
    expect(ps.particles).toHaveLength(MAX_PARTICLES);
    expect(ps.snapshot().particles).toHaveLength(MAX_PARTICLES);

    // Flood well past MAX_SKIDS (240): 800 valid skid segments.
    for (let i = 0; i < 800; i++) {
      ps.emitSkid(i * 0.1, 1, i * 0.1 + 0.15, 1.05);
    }

    expect(ps.skidCount).toBe(MAX_SKIDS);
    expect(ps.skids).toHaveLength(MAX_SKIDS);
    expect(ps.snapshot().skids).toHaveLength(MAX_SKIDS);
  });

  it('evicts oldest entries in FIFO ring-buffer order and clamps oversized constructor caps', () => {
    // Oversized constructor arguments are clamped to MAX_PARTICLES / MAX_SKIDS.
    const clamped = new ParticleSystem(9999, 9999);
    for (let i = 0; i < MAX_PARTICLES + 100; i++) {
      clamped.emitBoostDust(1, 1, 0, { count: 1 });
    }
    for (let i = 0; i < MAX_SKIDS + 100; i++) {
      clamped.emitSkid(0, 0, 0.2, 0);
    }
    expect(clamped.particleCount).toBe(MAX_PARTICLES);
    expect(clamped.skidCount).toBe(MAX_SKIDS);

    // Small ring confirms oldest entries are overwritten and snapshot stays oldest-first.
    const small = new ParticleSystem(4, 3);
    for (let i = 1; i <= 6; i++) {
      small.emitBoostDust(1, 1, 0, { count: 1, color: `#00000${i}` });
    }
    expect(small.particles.map((p) => p.color)).toEqual([
      '#000003',
      '#000004',
      '#000005',
      '#000006',
    ]);

    for (let i = 1; i <= 5; i++) {
      small.emitSkid(i, 0, i + 0.2, 0, { color: `#11111${i}` });
    }
    expect(small.skids.map((s) => s.color)).toEqual(['#111113', '#111114', '#111115']);
  });

  it('ignores non-finite, zero-length, and teleport-length skid segments', () => {
    const ps = new ParticleSystem();
    ps.emitSkid(Number.NaN, 0, 1, 0);
    ps.emitSkid(0, 0, Number.POSITIVE_INFINITY, 0);
    ps.emitSkid(5, 5, 5, 5); // < MIN_SKID_TILES
    ps.emitSkid(0, 0, 5, 0); // > MAX_SKID_TILES (teleport)
    expect(ps.skidCount).toBe(0);

    ps.emitSkid(1, 1, 1.3, 1.1);
    expect(ps.skidCount).toBe(1);
  });
});

describe('ParticleSystem dtMs expiration and clock safety', () => {
  it('expires particles and skids cleanly by dtMs without reading Date.now() or performance.now()', () => {
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('ParticleSystem must not read Date.now()');
    });
    const perfSpy =
      typeof globalThis.performance?.now === 'function'
        ? vi.spyOn(globalThis.performance, 'now').mockImplementation(() => {
            throw new Error('ParticleSystem must not read performance.now()');
          })
        : null;

    const ps = new ParticleSystem();
    ps.emitBurst('delivery', 5, 5, 0.8);
    ps.emitBurst('combo', 6, 5, 0.8);
    ps.emitBurst('perfect-lift', 7, 5, 1.2);
    ps.emitBurst('spill', 8, 5, 0.35);
    ps.emitBoostDust(9, 5, 0, { count: 3 });
    ps.emitDockExhaust(10, 5, 0.5, 0, 2.8);
    ps.emitSkid(1, 1, 1.25, 1, { lifeMs: 400 });

    const initialParticles = ps.particleCount;
    expect(initialParticles).toBeGreaterThan(0);
    expect(ps.skidCount).toBe(1);

    // Zero / negative / NaN dtMs do not age or corrupt entries.
    ps.update(0, false, true);
    ps.update(-50, false, true);
    ps.update(Number.NaN, false, true);
    expect(ps.particleCount).toBe(initialParticles);
    expect(ps.skids[0]!.ageMs).toBe(0);

    // Single oversized frame is clamped to 100 ms so background tabs never explode motion.
    ps.update(10_000, false, true);
    expect(ps.skids[0]!.ageMs).toBe(100);
    expect(ps.particleCount).toBe(initialParticles);

    // Advance 3 more 100 ms steps -> total 400 ms expires the 400 ms skid cleanly.
    for (let i = 0; i < 3; i++) ps.update(100, false, true);
    expect(ps.skidCount).toBe(0);
    expect(ps.particleCount).toBeGreaterThan(0); // longer-lived bursts still active

    // Advance 20 more 100 ms steps (2000 ms total) -> all particles (max exhaust life 1380 ms) expire.
    for (let i = 0; i < 20; i++) ps.update(100, false, true);
    expect(ps.particleCount).toBe(0);
    expect(ps.particles).toHaveLength(0);
    expect(ps.skidCount).toBe(0);
    expect(ps.skids).toHaveLength(0);

    expect(dateSpy).not.toHaveBeenCalled();
    if (perfSpy) expect(perfSpy).not.toHaveBeenCalled();
  });

  it('integrates particle positions with gravity, floor bounce, and dust expansion', () => {
    const ps = new ParticleSystem();
    ps.emitBoostDust(4, 4, 0, { count: 1 });
    ps.emitBurst('spill', 6, 6, 0.1);

    const dustBefore = ps.particles[0]!;
    const sizeBefore = dustBefore.size;
    const xBefore = dustBefore.x;

    for (let i = 0; i < 5; i++) ps.update(50, false, true);

    expect(dustBefore.ageMs).toBe(250);
    expect(dustBefore.size).toBeGreaterThan(sizeBefore);
    expect(dustBefore.x).not.toBe(xBefore);
    for (const p of ps.particles) {
      expect(p.z).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)).toBe(true);
    }
  });
});

describe('ParticleSystem gating policies and clear()', () => {
  it('emits nothing when reducedMotion=true or enabled=false and clears existing FX on toggle', () => {
    const ps = new ParticleSystem();

    // Start enabled and populate both pools.
    ps.emitBurst('delivery', 3, 3, 0.8);
    ps.emitSkid(1, 1, 1.3, 1);
    expect(ps.particleCount).toBeGreaterThan(0);
    expect(ps.skidCount).toBe(1);

    // Enabling reducedMotion immediately clears existing state and blocks all new emissions.
    ps.setPolicy(true, true);
    expect(ps.particleCount).toBe(0);
    expect(ps.skidCount).toBe(0);

    ps.emitBurst('combo', 3, 3, 0.8);
    ps.emitBoostDust(3, 3, 0, { count: 4 });
    ps.emitDockExhaust(3, 3, 1, 0, 2.8);
    ps.emitSkid(1, 1, 1.3, 1);
    ps.update(16, true, true);
    expect(ps.particleCount).toBe(0);
    expect(ps.skidCount).toBe(0);

    // Re-enable, emit, then disable via visualFx enabled=false.
    ps.setPolicy(false, true);
    ps.emitBurst('perfect-lift', 4, 4, 1);
    ps.emitSkid(2, 2, 2.3, 2);
    expect(ps.particleCount).toBeGreaterThan(0);
    expect(ps.skidCount).toBe(1);

    ps.update(16, false, false);
    expect(ps.particleCount).toBe(0);
    expect(ps.skidCount).toBe(0);

    ps.emitBurst('spill', 4, 4, 0.4);
    ps.emitBoostDust(4, 4, 0);
    ps.emitDockExhaust(4, 4);
    ps.emitSkid(2, 2, 2.3, 2);
    expect(ps.particleCount).toBe(0);
    expect(ps.skidCount).toBe(0);
  });

  it('clear() resets both ring buffers and allows clean reuse', () => {
    const ps = new ParticleSystem();
    for (let i = 0; i < 30; i++) {
      ps.emitBurst('combo', i * 0.2, 1, 0.8);
      ps.emitSkid(i * 0.2, 1, i * 0.2 + 0.15, 1);
    }
    expect(ps.particleCount).toBe(MAX_PARTICLES);
    expect(ps.skidCount).toBe(30);

    ps.clear();
    expect(ps.particleCount).toBe(0);
    expect(ps.skidCount).toBe(0);
    expect(ps.snapshot()).toEqual({ particles: [], skids: [] });

    // Re-emitting after clear works normally.
    ps.emitBoostDust(5, 5, 0, { count: 2 });
    ps.emitSkid(5, 5, 5.2, 5);
    expect(ps.particleCount).toBe(2);
    expect(ps.skidCount).toBe(1);
  });
});
