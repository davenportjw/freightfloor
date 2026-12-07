import { describe, expect, it } from 'vitest';
import {
  ALL_TRIAL_LEVELS,
  encodeTrialShareCode,
  trialLevel,
  validateGhostRun,
} from '@warehouse/sim';
import {
  inspectTrialLevel,
  listFloorTrials,
  simulateTrialPlan,
} from '../src/index.js';

describe('@warehouse/mcp-server: deterministic Floor Trials solver', () => {
  it('lists all 36 built-in Floor Trials across DEN-1, SLC-2, PHX-3, and ABQ-4', () => {
    const all = listFloorTrials();
    expect(all.count).toBe(36);
    expect(all.trials).toHaveLength(ALL_TRIAL_LEVELS.length);
    expect(listFloorTrials('den-1').count).toBe(18);
    expect(listFloorTrials('slc-2').count).toBe(6);
    expect(listFloorTrials('phx-3').count).toBe(6);
    expect(listFloorTrials('abq-4').count).toBe(6);

    const first = all.trials.find((t) => t.id === 'first-lift');
    expect(first).toBeDefined();
    expect(first!.par).toBeGreaterThan(0);
    expect(first!.palletCount).toBe(1);
    expect(first!.siteId).toBe('den-1');
  });

  it('inspects built-in trials and strictly validates custom ff-t1_ share codes', () => {
    const inspected = inspectTrialLevel('first-lift');
    expect(inspected.id).toBe('first-lift');
    expect(inspected.isCustom).toBe(false);
    expect(inspected.pallets).toHaveLength(1);
    expect(inspected.pallets[0]).toMatchObject({
      index: 0,
      kind: 'outbound',
      destination: expect.any(String),
    });

    // Encode a valid custom share code and inspect it
    const baseLevel = trialLevel('first-lift')!;
    const shareCode = encodeTrialShareCode({
      ...baseLevel,
      id: 'custom-mcp-test',
      name: 'MCP Custom Lift',
      packId: 'custom',
    });
    expect(shareCode.startsWith('ff-t1_')).toBe(true);
    const customInspected = inspectTrialLevel(shareCode);
    expect(customInspected.isCustom).toBe(true);
    expect(customInspected.name).toBe('MCP Custom Lift');
    expect(customInspected.pallets).toHaveLength(1);

    // Reject malformed custom share codes & unknown built-in IDs
    expect(() => inspectTrialLevel('ff-t1_not_valid_base64!!!')).toThrow(/Invalid custom trial share code/);
    expect(() => inspectTrialLevel('nonexistent-trial-xyz')).toThrow(/Unknown Floor Trial/);
  });

  it('clears Trial #1 (first-lift) through real @warehouse/sim physics with a valid ghostTrack', () => {
    const info = inspectTrialLevel('first-lift');
    const targetBay = info.pallets[0]!.destination;

    const result = simulateTrialPlan({
      levelIdOrCode: 'first-lift',
      steps: [
        { action: 'pick', palletIndex: 0 },
        { action: 'drop', bay: targetBay },
      ],
    });

    expect(result.cleared).toBe(true);
    expect(result.failed).toBe(false);
    expect(result.failReason).toBeNull();
    expect(result.strikes).toBe(0);
    expect(result.stars).toBeGreaterThanOrEqual(2);
    expect(['silver', 'gold', 'platinum']).toContain(result.medal);
    expect(result.time).toBeGreaterThan(0);
    expect(result.par).toBeGreaterThan(0);
    expect(result.delivered).toBe(1);
    expect(result.total).toBe(1);
    expect(result.ghostTrack.length).toBeGreaterThan(10);

    // Ghost track produced by real physics must pass sim replay plausibility validation!
    const validGhost = validateGhostRun({
      levelId: result.levelId,
      rev: result.rev,
      time: result.time,
      stars: result.stars,
      strikes: result.strikes,
      track: result.ghostTrack,
    });
    expect(validGhost.ok).toBe(true);
  });

  it('handles multi-pallet plans, putaway stow plans, custom share codes, and informative failures', () => {
    // 1. Custom share code simulation
    const baseLevel = trialLevel('first-lift')!;
    const shareCode = encodeTrialShareCode({
      ...baseLevel,
      id: 'custom-run',
      name: 'Custom Run',
      packId: 'custom',
    });
    const customRes = simulateTrialPlan({
      levelIdOrCode: shareCode,
      steps: [
        { action: 'pick', palletIndex: 0, boost: true },
        { action: 'drop', bay: baseLevel.pallets[0]!.bay! },
      ],
    });
    expect(customRes.cleared).toBe(true);
    expect(customRes.strikes).toBe(0);

    // 2. Find a putaway trial and clear it with pick + stow steps
    const putawayLevel = ALL_TRIAL_LEVELS.find(
      (l) => l.pallets.every((p) => Boolean(p.to)) && !l.battery && !l.windows && !l.traffic,
    );
    expect(putawayLevel).toBeDefined();
    const putawaySteps = putawayLevel!.pallets.flatMap((_, idx) => [
      { action: 'pick' as const, palletIndex: idx },
      { action: 'stow' as const, palletIndex: idx },
    ]);
    const putawayRes = simulateTrialPlan({
      levelIdOrCode: putawayLevel!.id,
      steps: putawaySteps,
    });
    expect(putawayRes.cleared).toBe(true);
    expect(putawayRes.delivered).toBe(putawayLevel!.pallets.length);

    // 3. Invalid plan (dropping at wrong bay) returns cleared: false with actionable failReason
    const badRes = simulateTrialPlan({
      levelIdOrCode: 'first-lift',
      steps: [
        { action: 'pick', palletIndex: 0 },
        { action: 'drop', bay: 'E8' },
      ],
    });
    expect(badRes.cleared).toBe(false);
    expect(badRes.failReason).toContain('no carried pallet is bound for bay E8');

    // 4. Wait-only plan advances elapsed simulation time instead of staying at 0s
    const waitRes = simulateTrialPlan({
      levelIdOrCode: 'first-lift',
      steps: [{ action: 'wait', seconds: 5 }],
    });
    expect(waitRes.cleared).toBe(false);
    expect(waitRes.time).toBe(5);
    expect(waitRes.stepLog[0]?.tEnd).toBe(5);
  });
});
