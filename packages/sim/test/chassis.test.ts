import { describe, expect, it } from 'vitest';
import {
  capacity,
  CHASSIS_SPECS,
  chassisSpecOf,
  createWorld,
  evaluateRackLift,
  humanInteract,
  rackLiftWindows,
  setDriverChassis,
  SKILLS,
  spawnPlayerVehicle,
  startBlitzClock,
  stepHuman,
  type Card,
  type ForkliftClass,
} from '../src/index.js';
import { BASE_HWY_Y, isBlocked } from '../src/map.js';

function openHighwayX(w: ReturnType<typeof createWorld>, y: number, len = 14): number {
  for (let x = 2; x < w.map.w - len - 2; x++) {
    let ok = true;
    for (let k = 0; k < len; k++) {
      if (isBlocked(w, x + k, y)) {
        ok = false;
        break;
      }
    }
    if (ok) return x;
  }
  throw new Error('No open highway segment found');
}

describe('Forklift chassis classes (CHASSIS_SPECS & setDriverChassis)', () => {
  it('defines counterbalance, reach, and speedster specs and defaults to counterbalance', () => {
    expect(CHASSIS_SPECS.counterbalance).toMatchObject({
      speedMul: 1.0,
      turnMul: 1.0,
      stackCap: 2,
      upgradedStackCap: 3,
      liftWinMul: 1.0,
      chargeMul: 1.0,
      scrapeShield: true,
    });
    expect(CHASSIS_SPECS.reach).toMatchObject({
      speedMul: 0.96,
      boostMul: 0.9,
      turnMul: 1.22,
      stackCap: 2,
      liftWinMul: 1.35,
      narrowAisleAssist: true,
    });
    expect(CHASSIS_SPECS.speedster).toMatchObject({
      speedMul: 1.15,
      turnMul: 1.08,
      stackCap: 1,
      chargeMul: 1.3,
      liftWinMul: 0.95,
    });
    expect(chassisSpecOf(undefined).id).toBe('counterbalance');
    expect(chassisSpecOf({ chassis: undefined }).id).toBe('counterbalance');
  });

  it('setDriverChassis switches pre-run Blitz and Free Range, aligns v.type, and blocks mid-Blitz changes', () => {
    const w = createWorld({ seed: 8101, agents: 0 });
    const v = spawnPlayerVehicle(w, 'cls-1', 'ClassPilot', 'blitz')!;
    expect(v.chassis).toBe('counterbalance');
    expect(capacity(v, w)).toBe(2);

    expect(setDriverChassis(w, v, 'reach')).toBeNull();
    expect(v.chassis).toBe('reach');
    expect(v.type).toBe('reach');
    expect(capacity(v, w)).toBe(2);

    expect(setDriverChassis(w, v, 'speedster')).toBeNull();
    expect(v.chassis).toBe('speedster');
    expect(v.type).toBe('turret');
    expect(capacity(v, w)).toBe(1);

    // Starting the Blitz clock locks the chassis for the duration of the run.
    startBlitzClock(w, v);
    expect(setDriverChassis(w, v, 'counterbalance')).toMatch(/Cannot switch/);
    expect(v.chassis).toBe('speedster');

    // Free Range allows switching anytime (when cargo fits).
    const fr = spawnPlayerVehicle(w, 'cls-fr', 'FreePilot', 'freerange')!;
    expect(setDriverChassis(w, fr, 'reach')).toBeNull();
    expect(setDriverChassis(w, fr, 'counterbalance')).toBeNull();
    expect(fr.chassis).toBe('counterbalance');
  });

  it('Counterbalance unlocks 3-pallet stack capacity once a batch perk card is completed', () => {
    const w = createWorld({ seed: 8102, agents: 0 });
    const v = spawnPlayerVehicle(w, 'cb-stack', 'Stacker', 'freerange')!;
    w.cards['cb-stack']!.cards = [];
    expect(capacity(v, w)).toBe(2);

    const batchTmpl = SKILLS.find((s) => s.type === 'batch')!;
    const doneBatch: Card = {
      id: 'c-batch-done',
      type: 'batch',
      goal: 1,
      progress: 1,
      status: 'done',
      completedAt: w.t,
      pts: batchTmpl.pts,
      title: batchTmpl.title,
      desc: batchTmpl.desc,
      perk: { ...batchTmpl.perk },
    };
    w.cards['cb-stack']!.cards = [doneBatch];
    expect(capacity(v, w)).toBe(3);

    // Reach stays at 2 and Speedster stays at 1 even with batch perk.
    setDriverChassis(w, v, 'reach');
    expect(capacity(v, w)).toBe(2);
    setDriverChassis(w, v, 'speedster');
    expect(capacity(v, w)).toBe(1);
  });

  it('respects chassis speedMul, boostMul, turnMul, charging rate, and rack-lift windows', () => {
    const runStraight = (chassis: ForkliftClass, boost: boolean) => {
      const w = createWorld({ seed: 8103, agents: 0 });
      const v = spawnPlayerVehicle(w, `p-${chassis}`, 'Driver', 'freerange')!;
      w.cards[`p-${chassis}`]!.cards = [];
      setDriverChassis(w, v, chassis);
      const y = BASE_HWY_Y[1]!;
      const x0 = openHighwayX(w, y);
      v.px = x0 + 0.5;
      v.py = y + 0.5;
      v.tile = { x: x0, y };
      v.angle = 0;
      v.speedNow = 0;
      for (let i = 0; i < 20; i++) {
        stepHuman(w, v, { up: true, down: false, left: false, right: false, boost }, 0.1);
      }
      return { dist: v.px - (x0 + 0.5), speed: v.speedNow };
    };

    const cbCruise = runStraight('counterbalance', false);
    const reachCruise = runStraight('reach', false);
    const spdCruise = runStraight('speedster', false);
    expect(spdCruise.speed).toBeGreaterThan(cbCruise.speed * 1.1);
    expect(reachCruise.speed).toBeLessThan(cbCruise.speed);

    const cbBoost = runStraight('counterbalance', true);
    const reachBoost = runStraight('reach', true);
    expect(reachBoost.speed).toBeLessThan(cbBoost.speed * 0.92);

    // Turn rate: Reach turns significantly tighter than Counterbalance.
    const measureTurn = (chassis: ForkliftClass) => {
      const w = createWorld({ seed: 8104, agents: 0 });
      const v = spawnPlayerVehicle(w, `t-${chassis}`, 'Turner', 'freerange')!;
      setDriverChassis(w, v, chassis);
      v.angle = 0;
      v.speedNow = 2.0;
      stepHuman(w, v, { up: true, down: false, left: false, right: true }, 0.1);
      return v.angle;
    };
    expect(measureTurn('reach')).toBeGreaterThan(measureTurn('counterbalance') * 1.15);
    expect(measureTurn('speedster')).toBeGreaterThan(measureTurn('counterbalance'));

    // Charging rate: Speedster charges 1.3× faster than Counterbalance.
    const measureCharge = (chassis: ForkliftClass) => {
      const w = createWorld({ seed: 8105, agents: 0 });
      const v = spawnPlayerVehicle(w, `c-${chassis}`, 'Charger', 'freerange')!;
      w.cards[`c-${chassis}`]!.cards = [];
      setDriverChassis(w, v, chassis);
      const ch = w.map.chargers[0]!;
      v.px = ch.x + 0.5;
      v.py = ch.y + 0.5;
      v.tile = { ...ch };
      v.speedNow = 0;
      v.battery = 40;
      humanInteract(w, v.id);
      stepHuman(w, v, { up: false, down: false, left: false, right: false }, 0.5);
      return v.battery - 40;
    };
    expect(measureCharge('speedster')).toBeCloseTo(measureCharge('counterbalance') * 1.3, 4);

    // Rack lift evaluation respects chassis liftWinMul.
    const cbWin = rackLiftWindows(1, { chassis: 'counterbalance' });
    const reachWin = rackLiftWindows(1, { chassis: 'reach' });
    const spdWin = rackLiftWindows(1, { chassis: 'speedster' });
    expect(reachWin.perfectWindow).toBeCloseTo(cbWin.perfectWindow * 1.35, 6);
    expect(spdWin.perfectWindow).toBeCloseTo(cbWin.perfectWindow * 0.95, 6);
    // A slightly off-target fork height that is 'clean' on Counterbalance becomes 'perfect' on Reach.
    const edgeFork = cbWin.targetFork + cbWin.perfectWindow * 1.15;
    expect(evaluateRackLift(edgeFork, 1, { chassis: 'counterbalance' }).grade).toBe('clean');
    expect(evaluateRackLift(edgeFork, 1, { chassis: 'reach' }).grade).toBe('perfect');
  });
});
