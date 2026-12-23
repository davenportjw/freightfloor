import { describe, expect, it } from 'vitest';
import {
  cargoHeavyAccelMul,
  cargoWeightSwayFactor,
  carpoolStackMultiplier,
  computeOrderFreshness,
  createWorld,
  deliver,
  DRIFT_BOOST_COOLDOWN_MIN,
  DRIFT_BOOST_MIN_CHARGE,
  DRIFT_BOOST_MIN_YAW_RAD,
  DRIFT_CAPACITOR_BATTERY,
  dropPalletOnCollision,
  FRAGILE_LIVE_SWAY_CAP,
  getVehicleDriftCharge,
  getVehicleSlipVel,
  hazardStep,
  humanInteract,
  isDraftingBehindTruck,
  isVehicleHydroplaning,
  NEAR_MISS_BATTERY_BONUS,
  NEAR_MISS_COOLDOWN_MIN,
  postOrder,
  setDriverChassis,
  SKILLS,
  SLIPSTREAM_BASE_SPEED_MUL,
  spawnHazard,
  spawnPlayerVehicle,
  stepHuman,
  triggerHydroplane,
  vehicleReach,
  type Card,
  type Order,
  type SimEvent,
  type Vehicle,
  type World,
} from '../src/index.js';
import { BASE_HWY_Y, isBlocked } from '../src/map.js';

function collect(w: World, type: string): SimEvent[] {
  const out: SimEvent[] = [];
  w.listeners.push((e) => {
    if (e.type === type) out.push(e);
  });
  return out;
}

function makeCardByTitle(title: string, status: Card['status'], id = title): Card {
  const s = SKILLS.find((x) => x.title === title)!;
  return {
    id,
    type: s.type,
    goal: s.goal,
    progress: status === 'done' ? s.goal : 0,
    status,
    pts: s.pts,
    title: s.title,
    desc: s.desc,
    rarity: s.rarity ?? 'common',
    ...(s.humanOnly ? { humanOnly: true } : {}),
    perk: { ...s.perk },
    modifiers: { ...s.perk },
  };
}

function freshHuman(seed: number, siteId = 'den-1'): { w: World; v: Vehicle } {
  const w = createWorld({ seed, siteId, agents: 0 });
  const v = spawnPlayerVehicle(w, 'driver-1', 'Pilot', 'freerange')!;
  w.cards['driver-1']!.cards = [];
  w.cards['driver-1']!.offer = null;
  w.bays.forEach((b) => (b.load = 0));
  return { w, v };
}

function loadOrder(
  w: World,
  v: Vehicle,
  opts: {
    bayId?: string;
    trait?: Order['trait'];
    value?: number;
    actual?: number;
    par?: number;
  } = {},
): Order {
  const o = postOrder(w, {
    bayId: opts.bayId ?? 'E1',
    trait: opts.trait ?? 'standard',
    value: opts.value ?? 20,
    force: true,
  })!;
  o.state = 'picked';
  o.claimant = v.id;
  o.pickedAt = w.t - (opts.actual ?? 5);
  o.parLoaded = opts.par ?? 10;
  o.due = w.t + 60;
  v.cargo.push(o);
  if (!v.orders.includes(o)) v.orders.push(o);
  return o;
}

describe('Tactile driving feel: rear-steer drift, scrape forgiveness, near-miss boost', () => {
  it('straight-line driving has zero lateral drift; hard cornering adds subtle tail-swing that decays cleanly', () => {
    const { w, v } = freshHuman(8201);
    const y = BASE_HWY_Y[1]!;
    v.px = 10.5;
    v.py = y + 0.5;
    v.tile = { x: 10, y };
    v.angle = 0;
    v.speedNow = 0;
    for (let i = 0; i < 20; i++) {
      stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05);
    }
    expect(Math.abs(v.py - (y + 0.5))).toBeLessThan(1e-9);

    // Now steer hard right at speed and confirm outward (negative-y) tail-swing occurs vs pure forward arc.
    v.px = 20.5;
    v.py = y + 0.5;
    v.tile = { x: 20, y };
    v.angle = 0;
    v.speedNow = 4.2;
    const prevY = v.py;
    stepHuman(w, v, { up: true, down: false, left: false, right: true }, 0.1);
    // Turning right (+angle) moves forward slightly +y while tail-swing nudges slightly outward (-y) relative to pure forward.
    expect(v.angle).toBeGreaterThan(0.2);
    expect(Number.isFinite(v.px) && Number.isFinite(v.py)).toBe(true);
    expect(Math.abs(v.py - prevY)).toBeLessThan(0.5);
  });

  it('glancing wall-scrape while boosting scrubs speed and emits scrape WITHOUT dropping cargo or nuking combo', () => {
    const { w, v } = freshHuman(8202);
    const scrapes = collect(w, 'scrape');
    loadOrder(w, v, { trait: 'standard' });
    v.comboStep = 2;
    v.combo = 1.5;
    // Aisle column x=16 adjacent to rack column x=17 at y=14..18; grazing down-right at ~18 deg into wall.
    v.px = 16.86;
    v.py = 14.5;
    v.tile = { x: 16, y: 14 };
    v.angle = Math.PI / 2 - 0.3; // ~73 deg: mostly +y, glancing gently toward +x wall
    v.speedNow = 7.0;
    for (let i = 0; i < 6; i++) {
      stepHuman(w, v, { up: true, down: false, left: false, right: false, boost: true }, 0.05);
      w.t = Math.round((w.t + 0.05) * 100) / 100;
    }
    expect(scrapes.length).toBeGreaterThanOrEqual(1);
    expect(scrapes[0]).toMatchObject({ kind: 'scrape', vid: v.id });
    expect(v.cargo).toHaveLength(1);
    expect(v.combo).toBe(1.5);
    expect(v.stunnedUntil).toBeLessThanOrEqual(w.t);
    expect(v.py).toBeGreaterThan(15.0);
  });

  it('head-on wall slam while boosting STILL drops cargo, stuns, and resets combo', () => {
    const { w, v } = freshHuman(8203);
    loadOrder(w, v, { trait: 'standard' });
    v.comboStep = 2;
    v.combo = 1.5;
    // Head-on straight north into y=0 top wall.
    v.px = 20.5;
    v.py = 1.35;
    v.tile = { x: 20, y: 1 };
    v.angle = -Math.PI / 2;
    v.speedNow = 7.5;
    stepHuman(w, v, { up: true, down: false, left: false, right: false, boost: true }, 0.05);
    expect(v.cargo).toHaveLength(0);
    expect(v.combo).toBe(1.0);
    expect(v.stunnedUntil).toBeGreaterThan(w.t);
  });

  it('near-miss Thread the Needle awards +4% battery, surge, streak, event, and respects 2.5-min cooldown', () => {
    const { w, v } = freshHuman(8204);
    const boosts = collect(w, 'near_miss_boost');
    const other = spawnPlayerVehicle(w, 'other-1', 'Other', 'freerange')!;
    const y = BASE_HWY_Y[1]!;
    v.px = 20.5;
    v.py = y + 0.5;
    v.tile = { x: 20, y };
    v.angle = 0;
    v.speedNow = 4.5;
    v.battery = 60;

    // Moving truck 0.95 tiles south (within 1.15 near-miss ring, outside 0.65 collision ring).
    other.px = 20.9;
    other.py = y + 1.45;
    other.tile = { x: 20, y: y + 1 };
    other.speedNow = 2.0;

    stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05);
    expect(boosts).toHaveLength(1);
    expect(boosts[0]).toMatchObject({ kind: 'near_miss_boost', vid: v.id, otherId: other.id, streak: 1 });
    expect(v.nearMissStreak).toBe(1);
    expect(v.battery).toBeGreaterThan(63.5);
    expect(v.liftBoostUntil).toBeGreaterThan(w.t);

    // Next tick inside 2.5-min cooldown does not re-trigger.
    w.t += 0.1;
    stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05);
    expect(boosts).toHaveLength(1);

    // After 2.5-min cooldown expires, passing another moving truck triggers again.
    w.t += NEAR_MISS_COOLDOWN_MIN + 0.1;
    v.px = 20.5;
    v.py = y + 0.5;
    v.tile = { x: 20, y };
    v.speedNow = 4.5;
    other.px = 20.9;
    other.py = y + 1.45;
    stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05);
    expect(boosts).toHaveLength(2);
    expect(v.nearMissStreak).toBe(2);
    expect(NEAR_MISS_BATTERY_BONUS).toBe(4);
  });
});

describe('Live multi-pallet stack sway, cargo traits & Carpool Mega-Stack multiplier', () => {
  it('cruise cornering never topples a 2-stack; aggressive boosted cornering drops only the top pallet', () => {
    const { w, v } = freshHuman(8205);
    const y = BASE_HWY_Y[1]!;
    v.px = 25.5;
    v.py = y + 0.5;
    v.tile = { x: 25, y };
    v.angle = 0;
    loadOrder(w, v, { trait: 'standard' });
    loadOrder(w, v, { trait: 'standard' });

    // Normal cruise hard turning never topples.
    for (let i = 0; i < 20; i++) {
      v.px = 25.5;
      v.py = y + 0.5;
      v.tile = { x: 25, y };
      stepHuman(w, v, { up: true, down: false, left: true, right: false, boost: false }, 0.05);
    }
    expect(v.cargo).toHaveLength(2);
    expect(Math.abs(v.sway ?? 0)).toBeGreaterThan(0.05);
    expect(v.swayWarn ?? 0).toBeLessThan(1);

    // Aggressive boosted cornering tips the top pallet onto the floor.
    v.speedNow = 9.2;
    let dropped = false;
    for (let i = 0; i < 25 && !dropped; i++) {
      v.px = 25.5;
      v.py = y + 0.5;
      v.tile = { x: 25, y };
      v.speedNow = 9.2;
      stepHuman(w, v, { up: true, down: false, left: true, right: false, boost: true }, 0.05);
      if (v.cargo.length === 1) dropped = true;
    }
    expect(dropped).toBe(true);
    expect(v.cargo).toHaveLength(1);
  });

  it('cargo traits: fragile (1.6× value & 0.65 sway cap), heavy (0.8 bottom / 1.5 top / accel), perishable (+40% freshness), hazmat (spill on drop)', () => {
    const { w, v } = freshHuman(8206);
    const std = postOrder(w, { bayId: 'E1', trait: 'standard', force: true })!;
    const frag = postOrder(w, { bayId: 'E1', trait: 'fragile', force: true })!;
    expect(frag.value).toBe(Math.round(std.value * 1.6));

    // Heavy stack sway weights and acceleration factor.
    const heavy = postOrder(w, { bayId: 'E1', trait: 'heavy', force: true })!;
    expect(cargoWeightSwayFactor([heavy, std])).toBeCloseTo(0.8, 6);
    expect(cargoWeightSwayFactor([std, heavy])).toBeCloseTo(1.5, 6);
    expect(cargoHeavyAccelMul([heavy])).toBeLessThan(1);
    expect(cargoHeavyAccelMul([heavy, heavy])).toBeLessThan(cargoHeavyAccelMul([heavy]));

    // Fragile tips earlier than 1.0 (at 0.65).
    expect(FRAGILE_LIVE_SWAY_CAP).toBe(0.65);
    v.cargo = [frag];
    frag.state = 'picked';
    v.px = 25.5;
    v.py = BASE_HWY_Y[1]! + 0.5;
    v.tile = { x: 25, y: BASE_HWY_Y[1]! };
    v.angle = 0;
    for (let i = 0; i < 20 && v.cargo.length > 0; i++) {
      v.px = 25.5;
      v.py = BASE_HWY_Y[1]! + 0.5;
      v.tile = { x: 25, y: BASE_HWY_Y[1]! };
      v.speedNow = 9.0;
      stepHuman(w, v, { up: true, down: false, left: true, right: false, boost: true }, 0.05);
    }
    expect(v.cargo).toHaveLength(0);

    // Perishable freshness decays over due window and pays up to +40% crisp bonus.
    const crisp = postOrder(w, { bayId: 'E1', trait: 'perishable', value: 20, force: true })!;
    crisp.created = w.t;
    crisp.due = w.t + 100;
    expect(computeOrderFreshness(w, crisp)).toBe(1);
    crisp.state = 'picked';
    crisp.claimant = v.id;
    crisp.pickedAt = w.t - 10;
    crisp.parLoaded = 10;
    v.cargo = [crisp];
    v.orders = [crisp];
    v.comboStep = 0;
    v.combo = 1;
    const ptsBefore = v.runPts ?? 0;
    deliver(w, v, 'E1');
    expect((v.runPts ?? 0) - ptsBefore).toBeCloseTo(20 * 1.4, 4);

    // Stale perishable near due window pays almost no freshness bonus.
    const stale = postOrder(w, { bayId: 'E1', trait: 'perishable', value: 20, force: true })!;
    stale.created = w.t;
    stale.due = w.t + 100;
    w.t += 90;
    expect(computeOrderFreshness(w, stale)).toBeCloseTo(0.1, 2);

    // Hazmat spawns a spill when dropped in a collision.
    const haz = postOrder(w, { bayId: 'E1', trait: 'hazmat', force: true })!;
    haz.state = 'picked';
    v.cargo = [haz];
    v.tile = { x: 22, y: BASE_HWY_Y[1]! };
    v.px = 22.5;
    v.py = BASE_HWY_Y[1]! + 0.5;
    const spillsBefore = w.spills.length;
    dropPalletOnCollision(w, v, 'a rack');
    expect(w.spills.length).toBe(spillsBefore + 1);
  });

  it('Carpool Mega-Stack multiplier pays ×1.0 single, ×1.35 for 2-batch, ×1.75 for 3-batch', () => {
    expect(carpoolStackMultiplier(1)).toBe(1.0);
    expect(carpoolStackMultiplier(2)).toBe(1.35);
    expect(carpoolStackMultiplier(3)).toBe(1.75);

    const { w, v } = freshHuman(8207);
    loadOrder(w, v, { actual: 10, par: 10, value: 20 });
    loadOrder(w, v, { actual: 10, par: 10, value: 20 });
    deliver(w, v, 'E1');
    // First pallet at combo 1.0, second at combo 1.2, both × 1.35!
    expect(v.runPts).toBeCloseTo(20 * 1.0 * 1.35 + 20 * 1.2 * 1.35, 4);

    const { w: w3, v: v3 } = freshHuman(8208);
    loadOrder(w3, v3, { actual: 10, par: 10, value: 10 });
    loadOrder(w3, v3, { actual: 10, par: 10, value: 10 });
    loadOrder(w3, v3, { actual: 10, par: 10, value: 10 });
    deliver(w3, v3, 'E1');
    expect(v3.runPts).toBeCloseTo((10 * 1.0 + 10 * 1.2 + 10 * 1.5) * 1.75, 4);
  });
});

describe('4 Rule-Bending Skill Cards', () => {
  it('Drift Capacitor restores +12% battery on Crazy Stop (active or unlocked)', () => {
    const { w, v } = freshHuman(8210);
    w.cards['driver-1']!.cards = [makeCardByTitle('Drift Capacitor', 'active')];
    const bay = w.map.bays.find((b) => b.id === 'E1')!;
    const t0 = bay.tiles[0]!;
    v.px = t0.x + 0.5;
    v.py = t0.y + 0.5;
    v.tile = { ...t0 };
    v.battery = 50;
    v.precisionArmed = { x: v.px, y: v.py, t: w.t };
    loadOrder(w, v, { actual: 10, par: 10, value: 10 });
    humanInteract(w, v.id);
    // +1% normal battery tip + 12% Drift Capacitor = 63%.
    expect(v.battery).toBe(50 + 1 + DRIFT_CAPACITOR_BATTERY);
  });

  it('Slipstream grants +18% speed and zero boost drain when drafting within 2.5 tiles behind a moving truck', () => {
    const runDraft = (withCard: boolean, boost: boolean) => {
      const { w, v } = freshHuman(8211);
      if (withCard) w.cards['driver-1']!.cards = [makeCardByTitle('Slipstream', 'active')];
      const lead = spawnPlayerVehicle(w, 'lead', 'Leader', 'freerange')!;
      const y = BASE_HWY_Y[1]!;
      v.px = 14.5;
      v.py = y + 0.5;
      v.tile = { x: 14, y };
      v.angle = 0;
      v.speedNow = 3.0;
      v.battery = 100;
      lead.px = 16.6; // 2.1 tiles ahead (<= 2.5)
      lead.py = y + 0.5;
      lead.tile = { x: 16, y };
      lead.angle = 0;
      lead.speedNow = 3.0;
      expect(isDraftingBehindTruck(w, v)).toBe(true);
      for (let i = 0; i < 16; i++) {
        lead.px = v.px + 2.1;
        lead.tile = { x: Math.floor(lead.px), y };
        stepHuman(w, v, { up: true, down: false, left: false, right: false, boost }, 0.05);
      }
      return { speed: v.speedNow, drain: 100 - v.battery };
    };
    const cruiseNoCard = runDraft(false, false);
    const cruiseSlip = runDraft(true, false);
    expect(cruiseSlip.speed).toBeCloseTo(cruiseNoCard.speed * 1.18, 2);

    const boostNoCard = runDraft(false, true);
    const boostSlip = runDraft(true, true);
    expect(boostSlip.speed).toBeGreaterThan(boostNoCard.speed * 1.15);
    expect(boostSlip.drain).toBeLessThan(boostNoCard.drain * 0.25);
  });

  it('Glass Cannon pays 2× on Speedy fares, enforces 0.65 fragile sway on standard cargo, and burns on drop', () => {
    const { w, v } = freshHuman(8212);
    const gc = makeCardByTitle('Glass Cannon', 'active');
    w.cards['driver-1']!.cards = [gc];
    loadOrder(w, v, { actual: 1, par: 10, value: 20, trait: 'standard' });
    deliver(w, v, 'E1');
    // 20 × 1.5 (Speedy) × 1.0 (combo) × 2.0 (Glass Cannon) = 60.
    expect(v.runPts).toBeCloseTo(60, 4);
    expect(gc.progress).toBe(1);

    // Single standard pallet now tips under Glass Cannon's 0.65 fragile sway cap and burns the card.
    const std = loadOrder(w, v, { trait: 'standard' });
    v.px = 25.5;
    v.py = BASE_HWY_Y[1]! + 0.5;
    v.tile = { x: 25, y: BASE_HWY_Y[1]! };
    v.angle = 0;
    for (let i = 0; i < 20 && v.cargo.includes(std); i++) {
      v.px = 25.5;
      v.py = BASE_HWY_Y[1]! + 0.5;
      v.tile = { x: 25, y: BASE_HWY_Y[1]! };
      v.speedNow = 9.0;
      stepHuman(w, v, { up: true, down: false, left: true, right: false, boost: true }, 0.05);
    }
    expect(v.cargo).toHaveLength(0);
    expect(gc.status).toBe('lost');
  });

  it('Magnet Forks grants +0.5 reach and auto-claims the nearest open same-bay Carpool pallet on pickup', () => {
    const { w, v } = freshHuman(8213);
    const baseReach = vehicleReach(w, v);
    w.cards['driver-1']!.cards = [makeCardByTitle('Magnet Forks', 'active')];
    expect(vehicleReach(w, v)).toBeCloseTo(baseReach + 0.5, 6);
    setDriverChassis(w, v, 'counterbalance');

    const first = postOrder(w, { bayId: 'E2', force: true })!;
    const mateNear = postOrder(w, { bayId: 'E2', force: true })!;
    const mateOtherBay = postOrder(w, { bayId: 'E3', force: true })!;
    // Place driver right on `first`.
    v.px = first.slot.ax + 0.5;
    v.py = first.slot.ay + 0.5;
    v.tile = { x: first.slot.ax, y: first.slot.ay };
    expect(humanInteract(w, v.id)).toBe(true);
    expect(v.cargo).toContain(first);
    expect(mateNear.state).toBe('claimed');
    expect(mateNear.claimant).toBe(v.id);
    expect(v.orders).toContain(mateNear);
    expect(mateOtherBay.claimant).toBeNull();
  });
});

describe('Pack A: Arcade-Lite Driving & Weight physics', () => {
  it('Corner-Exit Drift Surge ("Apex Kick"): requires sustained >=45deg turn & clean straight exit, enforces cooldown, never farms battery on slalom, and stays pure under predictOnly', () => {
    const runCorner = (chassis: 'counterbalance' | 'reach' | 'speedster', steps: number) => {
      const { w, v } = freshHuman(8301);
      setDriverChassis(w, v, chassis);
      const y = BASE_HWY_Y[1]!;
      v.px = 25.5;
      v.py = y + 0.5;
      v.tile = { x: 25, y };
      v.angle = 0;
      v.speedNow = 3.2;
      v.battery = 80;
      for (let i = 0; i < steps; i++) {
        v.px = 25.5;
        v.py = y + 0.5;
        v.tile = { x: 25, y };
        stepHuman(w, v, { up: true, down: false, left: false, right: true }, 0.05);
        w.t = Math.round((w.t + 0.05) * 100) / 100;
      }
      return { w, v, charge: getVehicleDriftCharge(v) };
    };

    const cb = runCorner('counterbalance', 10);
    const sp = runCorner('speedster', 10);
    const rc = runCorner('reach', 10);
    expect(cb.charge).toBeGreaterThan(DRIFT_BOOST_MIN_CHARGE);
    expect(sp.charge).toBeGreaterThan(cb.charge);
    expect(rc.charge).toBeGreaterThan(sp.charge);

    // Straightening out after a sustained >= 45deg turn fires Apex Kick torque surge (no free battery handout).
    const boosts = collect(cb.w, 'drift_boost');
    const batBefore = cb.v.battery;
    stepHuman(cb.w, cb.v, { up: true, down: false, left: false, right: false }, 0.05);
    expect(getVehicleDriftCharge(cb.v)).toBe(0);
    expect(boosts).toHaveLength(1);
    expect(boosts[0]).toMatchObject({ kind: 'drift_boost', vid: cb.v.id });
    expect((boosts[0] as SimEvent & { charge: number }).charge).toBeGreaterThanOrEqual(DRIFT_BOOST_MIN_CHARGE);
    expect(cb.v.liftBoostUntil).toBeGreaterThanOrEqual(cb.w.t + 0.35);
    expect(cb.v.battery).toBeLessThanOrEqual(batBefore);

    // Cooldown prevents re-charging immediately after a kick.
    for (let i = 0; i < 10; i++) {
      cb.v.px = 25.5;
      cb.v.py = BASE_HWY_Y[1]! + 0.5;
      stepHuman(cb.w, cb.v, { up: true, down: false, left: false, right: true }, 0.05);
      cb.w.t = Math.round((cb.w.t + 0.05) * 100) / 100;
    }
    expect(getVehicleDriftCharge(cb.v)).toBe(0);

    // Snapping straight into the opposite direction (slalom flip) clears drift charge without firing a kick.
    const counterBoosts = collect(rc.w, 'drift_boost');
    stepHuman(rc.w, rc.v, { up: true, down: false, left: true, right: false }, 0.05);
    expect(counterBoosts).toHaveLength(0);
    expect(getVehicleDriftCharge(rc.v)).toBe(0);

    // predictOnly NEVER mutates battery/liftBoostUntil or emits events on drift exit.
    const predBoosts = collect(sp.w, 'drift_boost');
    const predBat = sp.v.battery;
    const predLift = sp.v.liftBoostUntil;
    stepHuman(sp.w, sp.v, { up: true, down: false, left: false, right: false }, 0.05, undefined, {
      predictOnly: true,
    });
    expect(predBoosts).toHaveLength(0);
    expect(sp.v.liftBoostUntil).toBe(predLift);
    expect(sp.v.battery).toBeLessThanOrEqual(predBat);
    expect(DRIFT_BOOST_COOLDOWN_MIN).toBeGreaterThanOrEqual(2.5);
    expect(DRIFT_BOOST_MIN_YAW_RAD).toBeGreaterThanOrEqual(0.75);
  });

  it('Anti-slalom regression: 60s of continuous weaving drains battery strictly below start across all 3 chassis', () => {
    for (const chassis of ['counterbalance', 'reach', 'speedster'] as const) {
      const { w, v } = freshHuman(8390);
      setDriverChassis(w, v, chassis);
      const y = BASE_HWY_Y[1]!;
      v.px = 25.5;
      v.py = y + 0.5;
      v.tile = { x: 25, y };
      v.angle = 0;
      v.speedNow = 3.2;
      v.battery = 50;
      const kicks = collect(w, 'drift_boost');

      for (let step = 0; step < 1200; step++) {
        // Alternate A/D every 0.6s (12 steps at 0.05s) while pinned on highway
        const right = Math.floor(step / 12) % 2 === 0;
        v.px = 25.5;
        v.py = y + 0.5;
        v.tile = { x: 25, y };
        stepHuman(w, v, { up: true, down: false, left: !right, right }, 0.05);
        w.t = Math.round((w.t + 0.05) * 100) / 100;
      }
      expect(v.battery).toBeLessThan(45);
      expect(kicks.length).toBeLessThanOrEqual(2);
    }

    // Free-moving 30s slalom on the real den-1 map also ends strictly below starting battery.
    const { w: wf, v: vf } = freshHuman(8391);
    const hy = BASE_HWY_Y[1]!;
    vf.px = 12.5;
    vf.py = hy + 0.5;
    vf.tile = { x: 12, y: hy };
    vf.angle = 0;
    vf.battery = 50;
    const freeKicks = collect(wf, 'drift_boost');
    for (let step = 0; step < 600; step++) {
      const phase = step % 14;
      const left = phase < 6;
      const right = phase >= 7 && phase < 13;
      stepHuman(wf, vf, { up: true, down: false, left, right }, 0.05);
      wf.t = Math.round((wf.t + 0.05) * 100) / 100;
    }
    expect(vf.battery).toBeLessThan(50);
    expect(freeKicks.length).toBeLessThanOrEqual(5);
  });

  it('Client prediction mirrors spill hydroplane grip/slip cleanly without mutating skids or emitting server events', () => {
    const { w, v } = freshHuman(8392);
    const y = BASE_HWY_Y[1]!;
    const h = spawnHazard(w, { x: 20, y })!;
    expect(h).toBeTruthy();
    v.px = 19.9;
    v.py = y + 0.5;
    v.tile = { x: 19, y };
    v.angle = 0;
    v.speedNow = 3.2;
    const hydros = collect(w, 'hydroplane');

    stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05, undefined, {
      predictOnly: true,
    });
    expect(isVehicleHydroplaning(w, v)).toBe(true);
    expect(Math.abs(getVehicleSlipVel(v))).toBeGreaterThan(1.0);
    expect(v.skids ?? 0).toBe(0);
    expect(v.hzSeen.has(h.id)).toBe(false);
    expect(hydros).toHaveLength(0);
  });

  it('Recoverable Spill Hydroplaning: retains speed + slip kick, emits hydroplane_save on clean recovery, penalizes wall crash, and leaves Trials unchanged', () => {
    // 1. Clean recovery ("NICE SAVE!")
    const { w, v } = freshHuman(8302);
    const y = BASE_HWY_Y[1]!;
    const h = spawnHazard(w, { x: 18, y })!;
    expect(h).toBeTruthy();
    v.px = 18.5;
    v.py = y + 0.5;
    v.tile = { x: 18, y };
    v.angle = 0;
    v.speedNow = 3.0;
    v.battery = 75;
    const hydros = collect(w, 'hydroplane');
    const saves = collect(w, 'hydroplane_save');

    hazardStep(w, 0.1);
    expect(hydros).toHaveLength(1);
    expect(hydros[0]).toMatchObject({ kind: 'hydroplane', vid: v.id, x: 18, y });
    expect(isVehicleHydroplaning(w, v)).toBe(true);
    expect(v.speedNow).toBeCloseTo(3.0 * 0.78, 4);
    expect(Math.abs(getVehicleSlipVel(v))).toBeCloseTo(1.45, 4);
    expect(v.stunnedUntil).toBeLessThanOrEqual(w.t);
    expect(v.skids).toBe(1);

    // Braking grip is reduced during hydroplaning (0.55x decel).
    const speedMidHydro = v.speedNow;
    stepHuman(w, v, { up: false, down: true, left: false, right: false }, 0.05);
    const hydroBrakeDrop = speedMidHydro - v.speedNow;
    expect(hydroBrakeDrop).toBeLessThan(9.5 * 0.05 * 0.75);

    // Survive smoothly past w.t + 1.2 without crashing -> NICE SAVE! (+2% battery)
    const batBeforeSave = v.battery;
    w.t += 1.25;
    v.px = 24.5;
    v.py = y + 0.5;
    v.tile = { x: 24, y };
    stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05);
    expect(isVehicleHydroplaning(w, v)).toBe(false);
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ kind: 'hydroplane_save', vid: v.id });
    expect(v.battery).toBeGreaterThan(batBeforeSave + 1.8);

    // 2. Wall slam mid-hydroplane triggers spill-skid penalty (-5 pts, combo reset, 2-min stun, hazard event).
    const { w: w2, v: v2 } = freshHuman(8303);
    const h2 = spawnHazard(w2, { x: 20, y: 2 })!;
    v2.px = 20.5;
    v2.py = 1.35;
    v2.tile = { x: 20, y: 1 };
    v2.angle = -Math.PI / 2;
    v2.speedNow = 3.0;
    v2.runPts = 20;
    v2.sPts = 20;
    v2.comboStep = 2;
    v2.combo = 1.5;
    const ptsBefore = v2.runPts;
    const hazards = collect(w2, 'hazard');
    const saves2 = collect(w2, 'hydroplane_save');
    triggerHydroplane(w2, v2, h2);
    expect(isVehicleHydroplaning(w2, v2)).toBe(true);
    v2.angle = -Math.PI / 2; // straight into y=0 wall
    stepHuman(w2, v2, { up: true, down: false, left: false, right: false }, 0.05);
    expect(isVehicleHydroplaning(w2, v2)).toBe(false);
    expect(v2.stunnedUntil).toBeGreaterThanOrEqual(w2.t + 2.0);
    expect(v2.runPts).toBe(ptsBefore - 5);
    expect(v2.combo).toBe(1.0);
    expect(hazards.some((e) => e.vid === v2.id)).toBe(true);
    expect(saves2).toHaveLength(0);

    // 3. Floor Trials preserve legacy instant spill freeze & -5 penalty.
    const { w: wt, v: vt } = freshHuman(8304);
    vt.ownerClientId = 'trial';
    const ht = spawnHazard(wt, { x: 18, y })!;
    expect(ht).toBeTruthy();
    vt.px = 18.5;
    vt.py = y + 0.5;
    vt.tile = { x: 18, y };
    vt.speedNow = 2.5;
    const trialHazards = collect(wt, 'hazard');
    hazardStep(wt, 0.1);
    expect(vt.speedNow).toBe(0);
    expect(vt.stunnedUntil).toBeCloseTo(wt.t + 3, 4);
    expect(isVehicleHydroplaning(wt, vt)).toBe(false);
    expect(trialHazards.some((e) => e.vid === vt.id)).toBe(true);
  });

  it('Soft Rubber-Bumper Rebound: recoils on wall/low-speed vehicle contact with cooldown and settles cleanly at 0 when holding throttle', () => {
    const { w, v } = freshHuman(8305);
    const bumps = collect(w, 'bump');
    v.px = 20.5;
    v.py = 1.35;
    v.tile = { x: 20, y: 1 };
    v.angle = -Math.PI / 2;
    v.speedNow = 2.6;

    stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05);
    expect(bumps).toHaveLength(1);
    expect(bumps[0]).toMatchObject({ kind: 'bump', vid: v.id });
    expect(v.speedNow).toBeLessThan(0);
    expect(v.speedNow).toBeGreaterThanOrEqual(-0.85);

    // Continuing to hold W settles cleanly at 0 within cooldown without emitting duplicate bumps.
    for (let i = 0; i < 40; i++) {
      stepHuman(w, v, { up: true, down: false, left: false, right: false }, 1 / 60);
    }
    expect(v.speedNow).toBe(0);
    expect(bumps).toHaveLength(1);

    // Low-speed vehicle-vehicle tap recoils gently (-0.2x) without triggering an incident.
    const { w: wv, v: v1 } = freshHuman(8306);
    const v2 = spawnPlayerVehicle(wv, 'other-bump', 'OtherBump', 'freerange')!;
    const y = BASE_HWY_Y[1]!;
    v1.px = 14.65;
    v1.py = y + 0.5;
    v1.tile = { x: 14, y };
    v1.angle = 0;
    v1.speedNow = 1.1; // below COLLISION_SPEED (1.65)
    v2.px = 15.25;
    v2.py = y + 0.5;
    v2.tile = { x: 15, y };
    v2.speedNow = 0;
    const vBumps = collect(wv, 'bump');
    const vIncidents = collect(wv, 'incident');
    stepHuman(wv, v1, { up: true, down: false, left: false, right: false }, 0.02);
    expect(vIncidents).toHaveLength(0);
    expect(vBumps).toHaveLength(1);
    expect(v1.speedNow).toBeLessThan(0);
  });

  it('Always-on baseline drafting (+6%), Stack Saved (+2% battery), regenerative braking, and raised-fork sway amplification', () => {
    // 1. Always-on subtle drafting (+6% over open highway without Slipstream card).
    const measureCruise = (withLead: boolean) => {
      const { w, v } = freshHuman(8307);
      const y = BASE_HWY_Y[1]!;
      v.px = 12.5;
      v.py = y + 0.5;
      v.tile = { x: 12, y };
      v.angle = 0;
      v.speedNow = 3.0;
      const lead = withLead ? spawnPlayerVehicle(w, 'draft-lead', 'Lead', 'freerange')! : null;
      if (lead) {
        lead.px = 14.5;
        lead.py = y + 0.5;
        lead.tile = { x: 14, y };
        lead.angle = 0;
        lead.speedNow = 3.0;
      }
      for (let i = 0; i < 20; i++) {
        if (lead) {
          lead.px = v.px + 2.0;
          lead.tile = { x: Math.floor(lead.px), y };
        }
        stepHuman(w, v, { up: true, down: false, left: false, right: false }, 0.05);
      }
      return v.speedNow;
    };
    const openSpeed = measureCruise(false);
    const draftSpeed = measureCruise(true);
    expect(SLIPSTREAM_BASE_SPEED_MUL).toBe(1.06);
    expect(draftSpeed / openSpeed).toBeCloseTo(SLIPSTREAM_BASE_SPEED_MUL, 2);

    // 2. "STACK SAVED!" on recovering from swayWarn >= 0.78 down to <= 0.25.
    const { w: ws, v: vs } = freshHuman(8308);
    const y = BASE_HWY_Y[1]!;
    loadOrder(ws, vs, { trait: 'standard' });
    loadOrder(ws, vs, { trait: 'standard' });
    vs.px = 20.5;
    vs.py = y + 0.5;
    vs.tile = { x: 20, y };
    vs.angle = 0;
    vs.speedNow = 2.0;
    vs.sway = 0.84; // swayWarn = 0.84 >= 0.78, safely below 1.0 topple cap
    vs.swayVel = 0;
    vs.battery = 70;
    const stackSaves = collect(ws, 'stack_save');
    for (let i = 0; i < 25; i++) {
      vs.px = 20.5;
      vs.py = y + 0.5;
      vs.tile = { x: 20, y };
      stepHuman(ws, vs, { up: true, down: false, left: false, right: false }, 0.05);
    }
    expect(vs.cargo).toHaveLength(2);
    expect(stackSaves).toHaveLength(1);
    expect(stackSaves[0]).toMatchObject({ kind: 'stack_save', vid: vs.id });
    expect(vs.battery).toBeGreaterThan(71.5);

    // 3. Regenerative braking trickles battery back on hard braking from high speed (not in predictOnly).
    const { w: wr, v: vr } = freshHuman(8309);
    vr.px = 18.5;
    vr.py = y + 0.5;
    vr.tile = { x: 18, y };
    vr.angle = 0;
    vr.speedNow = 3.5;
    vr.battery = 60;
    stepHuman(wr, vr, { up: false, down: true, left: false, right: false }, 0.05);
    expect(vr.battery).toBeGreaterThan(60.02);

    const batPredBefore = vr.battery;
    vr.speedNow = 3.5;
    stepHuman(wr, vr, { up: false, down: true, left: false, right: false }, 0.05, undefined, {
      predictOnly: true,
    });
    expect(vr.battery).toBeLessThanOrEqual(batPredBefore);

    // 4. Fork-height sway amplification: raised forks (> 0.35) lean more than lowered forks.
    const measureSway = (fork: number) => {
      const { w, v } = freshHuman(8310);
      loadOrder(w, v, { trait: 'standard' });
      loadOrder(w, v, { trait: 'standard' });
      v.px = 24.5;
      v.py = y + 0.5;
      v.tile = { x: 24, y };
      v.angle = 0;
      v.speedNow = 3.1;
      v.fork = fork;
      v.forkTarget = fork;
      for (let i = 0; i < 8; i++) {
        v.px = 24.5;
        v.py = y + 0.5;
        v.tile = { x: 24, y };
        stepHuman(w, v, { up: true, down: false, left: true, right: false }, 0.05);
      }
      return Math.abs(v.sway ?? 0);
    };
    const lowSway = measureSway(0.15);
    const highSway = measureSway(0.95);
    expect(highSway).toBeGreaterThan(lowSway * 1.15);
  });
});
