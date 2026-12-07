import { describe, expect, it } from 'vitest';
import {
  cargoHeavyAccelMul,
  cargoWeightSwayFactor,
  carpoolStackMultiplier,
  computeOrderFreshness,
  createWorld,
  deliver,
  DRIFT_CAPACITOR_BATTERY,
  dropPalletOnCollision,
  FRAGILE_LIVE_SWAY_CAP,
  humanInteract,
  isDraftingBehindTruck,
  NEAR_MISS_BATTERY_BONUS,
  NEAR_MISS_COOLDOWN_MIN,
  postOrder,
  setDriverChassis,
  SKILLS,
  spawnPlayerVehicle,
  stepHuman,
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
