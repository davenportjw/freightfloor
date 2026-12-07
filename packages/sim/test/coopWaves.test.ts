import { describe, expect, it } from 'vitest';
import {
  COOP_MUTATOR_IDS,
  CoopWaveStateSchema,
  type CoopMutatorId,
} from '@warehouse/protocol';
import { createWorld, spawnPlayerVehicle, type SimEvent, type World } from '../src/index.js';
import {
  COOP_INTERMISSION_MIN,
  COOP_MAX_ACTIVE_MUTATORS,
  activeCoopModifiers,
  baseCoopQuota,
  computeCoopQuota,
  onCoopDelivery,
  pickCoopVoteOptions,
  startCoopWave,
  stepCoopWaves,
  voteCoopPerk,
  waveDurationMin,
} from '../src/engine/coopWaves.js';

function collectEvents(w: World, type?: string): SimEvent[] {
  const out: SimEvent[] = [];
  w.listeners.push((ev) => {
    if (!type || ev.type === type) out.push(ev);
  });
  return out;
}

describe('Co-Op Shift Quota Waves Engine (coopWaves)', () => {
  it('scales quota dynamically with active human count and wave clock from 90 to 120 game-min', () => {
    expect(baseCoopQuota(1)).toBe(10);
    expect(baseCoopQuota(2)).toBe(15);
    expect(baseCoopQuota(3)).toBe(20);
    expect(baseCoopQuota(4)).toBe(25);
    expect(baseCoopQuota(5)).toBe(30);

    expect(waveDurationMin(1)).toBe(90);
    expect(waveDurationMin(2)).toBe(100);
    expect(waveDurationMin(3)).toBe(110);
    expect(waveDurationMin(4)).toBe(120);
    expect(waveDurationMin(7)).toBe(120);

    const w = createWorld({ seed: 9101, siteId: 'den-1', agents: 2 });
    const starts = collectEvents(w, 'coop_wave_start');

    // 0 humans -> scale floor 1.0 -> quota 10
    const s0 = startCoopWave(w, 1);
    expect(s0.quota).toBe(10);
    expect(s0.waveEndsAt - s0.waveStartedAt).toBe(90);
    expect(CoopWaveStateSchema.parse(s0).wave).toBe(1);
    expect(starts).toHaveLength(1);

    // 1 human -> still 10; bots do not inflate human quota
    spawnPlayerVehicle(w, 'p1', 'Alice');
    spawnPlayerVehicle(w, 'bot1', 'BotOne', { isBot: true });
    const s1 = startCoopWave(w, 1);
    expect(s1.quota).toBe(10);

    // 2 humans -> scaled above solo quota
    spawnPlayerVehicle(w, 'p2', 'Bob');
    const s2 = startCoopWave(w, 1);
    expect(s2.quota).toBe(computeCoopQuota(1, 2));
    expect(s2.quota).toBeGreaterThan(s1.quota);

    // 3 humans -> scaled further, paused human excluded
    const v3 = spawnPlayerVehicle(w, 'p3', 'Cara')!;
    const s3 = startCoopWave(w, 1);
    expect(s3.quota).toBe(computeCoopQuota(1, 3));
    expect(s3.quota).toBeGreaterThan(s2.quota);

    v3.wheelPaused = true;
    expect(startCoopWave(w, 1).quota).toBe(s2.quota);
  });

  it('tracks deliveries, applies blackout_2x multiplier, and enters 8-min intermission with 3 distinct options', () => {
    const w = createWorld({ seed: 9102, siteId: 'den-1', agents: 1 });
    const human = spawnPlayerVehicle(w, 'p1', 'Alice')!;
    const bot = spawnPlayerVehicle(w, 'b1', 'BotOne', { isBot: true })!;
    const ai = w.vehicles.find((v) => !v.human)!;
    const clears = collectEvents(w, 'coop_wave_clear');

    // Inactive -> ignored
    expect(onCoopDelivery(w, human, 1, 25)).toBe(false);

    const cw = startCoopWave(w, 1);
    expect(cw.quota).toBe(10);

    // AI & bot deliveries ignored
    expect(onCoopDelivery(w, ai, 5, 100)).toBe(false);
    expect(onCoopDelivery(w, bot, 5, 100)).toBe(false);
    expect(onCoopDelivery(w, human, 0, 50)).toBe(false);
    expect(cw.delivered).toBe(0);

    // Regular human delivery
    expect(onCoopDelivery(w, human, 4, 20)).toBe(true);
    expect(cw.delivered).toBe(4);
    expect(cw.score).toBe(20);

    // Enable blackout_2x to confirm 2x wave score multiplier
    cw.activeMutators = ['blackout_2x'];
    w.t = 12.5;
    expect(onCoopDelivery(w, human, 6, 30)).toBe(true);
    expect(cw.delivered).toBe(10);
    // 20 + (30 * 2) + clear bonus (100 + remaining 78) = 258
    expect(cw.score).toBeGreaterThanOrEqual(80 + 100);
    expect(cw.bestWave).toBe(1);
    expect(cw.intermissionEndsAt).toBe(12.5 + COOP_INTERMISSION_MIN);
    expect(cw.voteOptions).toHaveLength(3);
    expect(new Set(cw.voteOptions).size).toBe(3);
    // Already-active blackout_2x is excluded from vote options
    expect(cw.voteOptions).not.toContain('blackout_2x');
    expect(Object.keys(cw.voteCounts).sort()).toEqual([...cw.voteOptions].sort());
    expect(w.coopVotes).toEqual({});
    expect(clears).toHaveLength(1);
    expect(CoopWaveStateSchema.parse(cw).intermissionEndsAt).toBe(20.5);

    // Further deliveries during intermission do not double-clear
    expect(onCoopDelivery(w, human, 1, 10)).toBe(false);
    expect(clears).toHaveLength(1);
  });

  it('validates intermission perk votes, updates tallies cleanly, and deterministically resolves ties', () => {
    const wA = createWorld({ seed: 9103, siteId: 'slc-2', agents: 0 });
    const wB = createWorld({ seed: 9103, siteId: 'slc-2', agents: 0 });
    const hA = spawnPlayerVehicle(wA, 'p1', 'Alice')!;
    const hB = spawnPlayerVehicle(wB, 'p1', 'Alice')!;

    // Vote rejected when inactive
    expect(voteCoopPerk(wA, 'p1', 'turbo_chargers').ok).toBe(false);

    startCoopWave(wA, 1);
    startCoopWave(wB, 1);

    // Vote rejected during active wave (not intermission)
    expect(voteCoopPerk(wA, 'p1', 'turbo_chargers').ok).toBe(false);

    // Clear wave 1 on both worlds at identical t
    wA.t = 20;
    wB.t = 20;
    onCoopDelivery(wA, hA, 10, 100);
    onCoopDelivery(wB, hB, 10, 100);

    // Deterministic vote options
    expect(wA.coopWave!.voteOptions).toEqual(wB.coopWave!.voteOptions);
    const [opt0, opt1] = wA.coopWave!.voteOptions;
    const unoffered = COOP_MUTATOR_IDS.find((id) => !wA.coopWave!.voteOptions.includes(id))!;

    // Invalid voter & non-offered mutator rejected
    expect(voteCoopPerk(wA, '   ', opt0).ok).toBe(false);
    expect(voteCoopPerk(wA, 'p1', unoffered).ok).toBe(false);

    // Vote, switch vote, and add a second voter -> clean tally recomputation
    expect(voteCoopPerk(wA, 'p1', opt0).ok).toBe(true);
    expect(wA.coopWave!.voteCounts[opt0]).toBe(1);
    expect(voteCoopPerk(wA, 'p1', opt1).ok).toBe(true);
    expect(wA.coopWave!.voteCounts[opt0]).toBe(0);
    expect(wA.coopWave!.voteCounts[opt1]).toBe(1);
    expect(voteCoopPerk(wA, 'p2', opt0).ok).toBe(true);
    expect(wA.coopWave!.voteCounts[opt0]).toBe(1);
    expect(wA.coopWave!.voteCounts[opt1]).toBe(1);

    // Tie on both worlds -> deterministic identical tie-break winner
    voteCoopPerk(wB, 'p1', opt1);
    voteCoopPerk(wB, 'p2', opt0);
    const perkEventsA = collectEvents(wA, 'coop_perk_selected');

    wA.t = wA.coopWave!.intermissionEndsAt!;
    wB.t = wB.coopWave!.intermissionEndsAt!;
    stepCoopWaves(wA);
    stepCoopWaves(wB);

    expect(perkEventsA).toHaveLength(1);
    expect(wA.coopWave!.wave).toBe(2);
    expect(wA.coopWave!.intermissionEndsAt).toBeNull();
    expect(wA.coopWave!.activeMutators).toEqual(wB.coopWave!.activeMutators);
    expect(wA.coopWave!.activeMutators).toHaveLength(1);
    expect([opt0, opt1]).toContain(wA.coopWave!.activeMutators[0]);
  });

  it('rotates active mutators FIFO at cap 3 and triggers Wave 3 P0 burst and Wave 4 crisis/bay-window escalation', () => {
    const w = createWorld({ seed: 9104, siteId: 'den-1', agents: 0 });
    const h = spawnPlayerVehicle(w, 'p1', 'Alice')!;
    const pickedHistory: CoopMutatorId[] = [];

    startCoopWave(w, 1);

    for (let wave = 1; wave <= 4; wave++) {
      expect(w.coopWave!.wave).toBe(wave);
      w.t += 15;
      onCoopDelivery(w, h, w.coopWave!.quota, 50);
      expect(w.coopWave!.intermissionEndsAt).not.toBeNull();

      // Always vote deterministically for voteOptions[0]
      const chosen = w.coopWave!.voteOptions[0]!;
      pickedHistory.push(chosen);
      expect(voteCoopPerk(w, 'p1', chosen).ok).toBe(true);

      const prevP0Count = w.orders.filter((o) => o.p0).length;
      w.t = w.coopWave!.intermissionEndsAt!;
      stepCoopWaves(w);

      if (wave + 1 === 3) {
        // Wave 3 P0 burst
        const nextP0Count = w.orders.filter((o) => o.p0).length;
        expect(nextP0Count).toBeGreaterThanOrEqual(prevP0Count + 2);
      }
      if (wave + 1 === 4) {
        // Wave 4 crisis + timed bay-window escalation
        expect(w.activeCrisis).toBeTruthy();
        const waveWindows = Object.values(w.bayWindows ?? {}).filter((bw) =>
          bw.label?.startsWith('Co-Op Wave 4'),
        );
        expect(waveWindows.length).toBeGreaterThanOrEqual(1);
      }
    }

    // After 4 waves cleared, we are on Wave 5 with exactly 3 FIFO-rotated mutators (drops pickedHistory[0])
    expect(w.coopWave!.wave).toBe(5);
    expect(w.coopWave!.bestWave).toBe(4);
    expect(w.coopWave!.activeMutators).toHaveLength(COOP_MAX_ACTIVE_MUTATORS);
    expect(w.coopWave!.activeMutators).toEqual(pickedHistory.slice(-COOP_MAX_ACTIVE_MUTATORS));

    // pickCoopVoteOptions still finds 3 distinct inactive mutators
    const nextOpts = pickCoopVoteOptions(w, w.coopWave!.activeMutators, 5);
    expect(nextOpts).toHaveLength(3);
    for (const active of w.coopWave!.activeMutators) {
      expect(nextOpts).not.toContain(active);
    }
  });

  it('ends the run with coop_wave_fail when wave timer expires short of quota and preserves bestWave on restart', () => {
    const w = createWorld({ seed: 9105, siteId: 'abq-4', agents: 0 });
    const h = spawnPlayerVehicle(w, 'p1', 'Alice')!;
    const fails = collectEvents(w, 'coop_wave_fail');

    startCoopWave(w, 1);
    onCoopDelivery(w, h, 10, 40);
    w.t = w.coopWave!.intermissionEndsAt!;
    stepCoopWaves(w);
    expect(w.coopWave!.wave).toBe(2);
    expect(w.coopWave!.bestWave).toBe(1);

    // Partial progress on Wave 2, then pause on break -> should NOT fail while paused
    onCoopDelivery(w, h, 3, 15);
    w.phase = 'break';
    w.t = w.coopWave!.waveEndsAt + 5;
    stepCoopWaves(w);
    expect(w.coopWave!.active).toBe(true);
    expect(fails).toHaveLength(0);

    // Resume running -> fails immediately
    w.phase = 'running';
    stepCoopWaves(w);
    expect(w.coopWave!.active).toBe(false);
    expect(w.coopWave!.failedAt).toBe(w.t);
    expect(w.coopWave!.bestWave).toBe(1);
    expect(fails).toHaveLength(1);
    expect(CoopWaveStateSchema.parse(w.coopWave)).toBeTruthy();

    // Starting Wave 1 resets score & mutators while preserving bestWave
    const restarted = startCoopWave(w, 1);
    expect(restarted.active).toBe(true);
    expect(restarted.wave).toBe(1);
    expect(restarted.score).toBe(0);
    expect(restarted.activeMutators).toEqual([]);
    expect(restarted.bestWave).toBe(1);
    expect(restarted.failedAt).toBeNull();
  });

  it('computes exact activeCoopModifiers for every mutator and neutral defaults when inactive', () => {
    const w = createWorld({ seed: 9106, siteId: 'phx-3', agents: 0 });

    expect(activeCoopModifiers(w)).toEqual({
      chargerMul: 1.0,
      conveyorBayBonus: 0,
      p0Mul: 1.0,
      scoreMul: 1.0,
      blackout: false,
      xdockBonus: 0,
      reachBonus: 0,
    });

    const cw = startCoopWave(w, 1);

    cw.activeMutators = ['turbo_chargers', 'overclock_conveyors', 'double_p0'];
    expect(activeCoopModifiers(w)).toEqual({
      chargerMul: 2.0,
      conveyorBayBonus: 0.25,
      p0Mul: 2.0,
      scoreMul: 1.0,
      blackout: false,
      xdockBonus: 0,
      reachBonus: 0,
    });

    cw.activeMutators = ['blackout_2x', 'express_docks', 'extra_fork_reach'];
    expect(activeCoopModifiers(w)).toEqual({
      chargerMul: 1.0,
      conveyorBayBonus: 0,
      p0Mul: 1.0,
      scoreMul: 2.0,
      blackout: true,
      xdockBonus: 12,
      reachBonus: 0.35,
    });

    // Inactive wave returns neutral modifiers even if activeMutators array is retained for summary display
    cw.active = false;
    expect(activeCoopModifiers(w)).toEqual({
      chargerMul: 1.0,
      conveyorBayBonus: 0,
      p0Mul: 1.0,
      scoreMul: 1.0,
      blackout: false,
      xdockBonus: 0,
      reachBonus: 0,
    });
  });

  it('spawns periodic bonus P0 orders during an active wave when double_p0 mutator is active', () => {
    const w = createWorld({ seed: 9107, siteId: 'den-1', agents: 0 });
    const cw = startCoopWave(w, 1);
    cw.activeMutators = ['double_p0'];
    const before = w.orders.filter((o) => o.p0).length;

    w.t = cw.waveStartedAt + 25;
    stepCoopWaves(w);
    const after = w.orders.filter((o) => o.p0).length;
    expect(after).toBe(before + 1);
  });
});
