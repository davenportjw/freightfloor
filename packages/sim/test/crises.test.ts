import { describe, expect, it } from 'vitest';
import {
  ACT3_CLIMAX_MIN,
  bayWindowState,
  BLITZ_DURATION_MIN,
  BUZZER_BEATER_GRACE_MIN,
  canonicalBaseSiteId,
  createWorld,
  CRISIS_FIRST_DELAY_MIN,
  CRISIS_MAX_DURATION_MIN,
  CRISIS_MIN_DURATION_MIN,
  CRISIS_RET_BONUS,
  CRISIS_XDOCK_BONUS,
  crisisInboundIntervalMul,
  deliver,
  endCrisis,
  humanInteract,
  isInKilnHeatZone,
  KILN_HEAT_DRAIN_MUL,
  KILN_HEAT_PAYOUT_MUL,
  pickCrisisKind,
  postInbound,
  postOrder,
  restore,
  serialize,
  SITE_RULES,
  SLC_MIST_INTERVAL_MIN,
  spawnPlayerVehicle,
  startBlitzClock,
  startCrisis,
  stepHuman,
  tick,
  TRAILER_CLOSER_PTS,
  type Order,
  type SimEvent,
  type Vehicle,
  type World,
} from '../src/index.js';
import { BASE_HWY_Y } from '../src/map.js';

function collect(w: World, type: string): SimEvent[] {
  const out: SimEvent[] = [];
  w.listeners.push((e) => {
    if (e.type === type) out.push(e);
  });
  return out;
}

function loadAtBay(
  w: World,
  v: Vehicle,
  bayId: string,
  opts: { p0?: boolean; value?: number; trait?: Order['trait'] } = {},
): Order {
  const o = postOrder(w, {
    bayId,
    p0: opts.p0 ?? false,
    value: opts.value ?? 20,
    trait: opts.trait ?? 'standard',
    force: true,
  })!;
  o.state = 'picked';
  o.claimant = v.id;
  o.pickedAt = w.t - 10;
  o.parLoaded = 10;
  o.due = w.t + 60;
  v.cargo.push(o);
  v.orders.push(o);
  return o;
}

describe('Signature site mechanics (den-1, slc-2, phx-3, abq-4)', () => {
  it('resolves canonical base site IDs cleanly across annex & prefixed variants', () => {
    expect(canonicalBaseSiteId('den-1')).toBe('den-1');
    expect(canonicalBaseSiteId('site-slc-2')).toBe('slc-2');
    expect(canonicalBaseSiteId('phx-5')).toBe('phx-3');
    expect(canonicalBaseSiteId('ABQ-4')).toBe('abq-4');
  });

  it('den-1 biases Express Convoy crises and higher same-bay Carpool cadence', () => {
    expect(SITE_RULES['den-1'].crisisWeights.express_convoy).toBeGreaterThan(
      SITE_RULES['den-1'].crisisWeights.brownout,
    );
    expect(SITE_RULES['den-1'].carpoolBayBias).toBeGreaterThan(SITE_RULES['slc-2'].carpoolBayBias);
    let expressCount = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const w = createWorld({ seed: 8400 + seed, siteId: 'den-1', agents: 0 });
      if (pickCrisisKind(w) === 'express_convoy') expressCount++;
    }
    expect(expressCount).toBeGreaterThanOrEqual(12);
  });

  it('slc-2 biases botanical perishable traits and spawns gentle highway drain mist puddles', () => {
    const w = createWorld({ seed: 8301, siteId: 'slc-2', agents: 0 });
    let perishables = 0;
    for (let i = 0; i < 40; i++) {
      const o = postOrder(w, { force: true });
      if (o?.trait === 'perishable') perishables++;
    }
    expect(perishables).toBeGreaterThanOrEqual(12);

    // Tick across one SLC_MIST_INTERVAL_MIN cycle and verify a mist puddle spawns.
    const hazards = collect(w, 'hazard');
    const ticks = Math.round(SLC_MIST_INTERVAL_MIN * 10) + 5;
    for (let i = 0; i < ticks; i++) tick(w, 0.1);
    expect(hazards.some((e) => e.mist === true)).toBe(true);
  });

  it('phx-3 has slick +8% epoxy speed, longer braking slide, fragile bias, and generous airlock bay windows', () => {
    const wPhx = createWorld({ seed: 8302, siteId: 'phx-3', agents: 0 });
    const wDen = createWorld({ seed: 8302, siteId: 'den-1', agents: 0 });

    let fragiles = 0;
    for (let i = 0; i < 40; i++) {
      const o = postOrder(wPhx, { force: true });
      if (o?.trait === 'fragile') fragiles++;
    }
    expect(fragiles).toBeGreaterThanOrEqual(12);

    // Top speed and braking slide comparison vs den-1.
    const vPhx = spawnPlayerVehicle(wPhx, 'p1', 'Phx', 'freerange')!;
    const vDen = spawnPlayerVehicle(wDen, 'd1', 'Den', 'freerange')!;
    wPhx.cards['p1']!.cards = [];
    wDen.cards['d1']!.cards = [];
    const y = BASE_HWY_Y[1]!;
    for (const v of [vPhx, vDen]) {
      v.px = 10.5;
      v.py = y + 0.5;
      v.tile = { x: 10, y };
      v.angle = 0;
      v.speedNow = 0;
    }
    for (let i = 0; i < 20; i++) {
      stepHuman(wPhx, vPhx, { up: true, down: false, left: false, right: false }, 0.1);
      stepHuman(wDen, vDen, { up: true, down: false, left: false, right: false }, 0.1);
    }
    expect(vPhx.speedNow).toBeCloseTo(vDen.speedNow * 1.08, 2);

    // Braking from identical speed slides farther on phx-3 slick epoxy.
    vPhx.speedNow = 4.0;
    vDen.speedNow = 4.0;
    vPhx.px = 20.5;
    vDen.px = 20.5;
    for (let i = 0; i < 4; i++) {
      stepHuman(wPhx, vPhx, { up: false, down: true, left: false, right: false }, 0.05);
      stepHuman(wDen, vDen, { up: false, down: true, left: false, right: false }, 0.05);
    }
    expect(vPhx.speedNow).toBeGreaterThan(vDen.speedNow);

    // Airlock bay windows exist on phx-3 and gate drops only during brief closed purge.
    expect(wPhx.bayWindows).toBeDefined();
    const winBayId = Object.keys(wPhx.bayWindows!)[0]!;
    const winCfg = wPhx.bayWindows![winBayId]!;
    expect(winCfg.open! / winCfg.period!).toBeGreaterThanOrEqual(0.7);
    wPhx.t = (winCfg.open ?? 30) + 1;
    expect(bayWindowState(wPhx, winBayId)?.open).toBe(false);
    const bay = wPhx.map.bays.find((b) => b.id === winBayId)!;
    vPhx.px = bay.tiles[0]!.x + 0.5;
    vPhx.py = bay.tiles[0]!.y + 0.5;
    vPhx.tile = { ...bay.tiles[0]! };
    loadAtBay(wPhx, vPhx, winBayId);
    expect(humanInteract(wPhx, vPhx.id)).toBe(false);
    expect(vPhx.cargo).toHaveLength(1);
  });

  it('abq-4 biases heavy cargo and applies kiln heat +25% drain / +30% east-bay payout bonus', () => {
    const w = createWorld({ seed: 8303, siteId: 'abq-4', agents: 0 });
    let heavies = 0;
    for (let i = 0; i < 40; i++) {
      const o = postOrder(w, { force: true });
      if (o?.trait === 'heavy') heavies++;
    }
    expect(heavies).toBeGreaterThanOrEqual(12);

    const vWest = spawnPlayerVehicle(w, 'w1', 'West', 'freerange')!;
    const vEast = spawnPlayerVehicle(w, 'e1', 'East', 'freerange')!;
    w.cards['w1']!.cards = [];
    w.cards['e1']!.cards = [];
    const y = BASE_HWY_Y[1]!;
    vWest.px = 12.5;
    vWest.py = y + 0.5;
    vWest.tile = { x: 12, y };
    vEast.px = 50.5;
    vEast.py = y + 0.5;
    vEast.tile = { x: 50, y };
    expect(isInKilnHeatZone(w, vWest.tile.x)).toBe(false);
    expect(isInKilnHeatZone(w, vEast.tile.x)).toBe(true);
    vWest.battery = 100;
    vEast.battery = 100;
    for (let i = 0; i < 10; i++) {
      stepHuman(w, vWest, { up: true, down: false, left: false, right: false }, 0.05);
      stepHuman(w, vEast, { up: true, down: false, left: false, right: false }, 0.05);
    }
    expect((100 - vEast.battery) / (100 - vWest.battery)).toBeCloseTo(KILN_HEAT_DRAIN_MUL, 2);

    // East bay delivery earns +30% kiln heat payout bonus.
    loadAtBay(w, vEast, 'E1', { value: 20 });
    const ptsBefore = vEast.runPts ?? 0;
    deliver(w, vEast, 'E1');
    expect((vEast.runPts ?? 0) - ptsBefore).toBeCloseTo(20 * KILN_HEAT_PAYOUT_MUL, 4);
  });
});

describe('3-Act Blitz Arc: Act 2 Crises & Act 3 Last-Truck Climax + Buzzer Beater', () => {
  it('triggers an Act 2 crisis during a 3-min Blitz, emits start/end, and round-trips via serialize/restore', () => {
    const w = createWorld({ seed: 8310, siteId: 'den-1', agents: 0 });
    const starts = collect(w, 'crisis_start');
    const ends = collect(w, 'crisis_end');
    for (let i = 0; i < (CRISIS_FIRST_DELAY_MIN + 5) * 10; i++) {
      tick(w, 0.1);
    }
    expect(starts.length).toBeGreaterThanOrEqual(1);
    expect(w.activeCrisis).not.toBeNull();
    const dur = w.activeCrisis!.endsAt - w.activeCrisis!.startedAt;
    expect(dur).toBeGreaterThanOrEqual(CRISIS_MIN_DURATION_MIN);
    expect(dur).toBeLessThanOrEqual(CRISIS_MAX_DURATION_MIN);

    // Snapshot round-trip preserves activeCrisis.
    const restored = restore(serialize(w));
    expect(restored.activeCrisis).toEqual(w.activeCrisis);

    // Advance past crisis end -> emits crisis_end and clears activeCrisis.
    const remainTicks = Math.ceil((w.activeCrisis!.endsAt - w.t) * 10) + 2;
    for (let i = 0; i < remainTicks; i++) tick(w, 0.1);
    expect(w.activeCrisis).toBeNull();
    expect(ends.length).toBeGreaterThanOrEqual(1);
  });

  it('applies exact effects for express_convoy, brownout, xdock_surge, and hazmat_leak', () => {
    // 1. express_convoy: 2 target east bays pay 2×.
    const w1 = createWorld({ seed: 8311, agents: 0 });
    const v1 = spawnPlayerVehicle(w1, 'c1', 'Convoy', 'freerange')!;
    w1.cards['c1']!.cards = [];
    const convoy = startCrisis(w1, 'express_convoy');
    expect(convoy.targetBays).toHaveLength(2);
    loadAtBay(w1, v1, convoy.targetBays[0]!, { value: 20 });
    deliver(w1, v1, convoy.targetBays[0]!);
    expect(v1.runPts).toBeCloseTo(40, 4);
    endCrisis(w1);

    // 2. brownout: chargers 1.5× and P0s pay 2×.
    const w2 = createWorld({ seed: 8312, agents: 0 });
    const v2 = spawnPlayerVehicle(w2, 'c2', 'Brownout', 'freerange')!;
    w2.cards['c2']!.cards = [];
    startCrisis(w2, 'brownout');
    const ch = w2.map.chargers[0]!;
    v2.px = ch.x + 0.5;
    v2.py = ch.y + 0.5;
    v2.tile = { ...ch };
    v2.battery = 40;
    v2.speedNow = 0;
    humanInteract(w2, v2.id);
    stepHuman(w2, v2, { up: false, down: false, left: false, right: false }, 0.5);
    expect(v2.battery).toBeCloseTo(40 + 15 * 1.5 * 0.5, 4);
    loadAtBay(w2, v2, 'E1', { p0: true, value: 40 });
    deliver(w2, v2, 'E1');
    expect(v2.runPts).toBeCloseTo(80, 4);

    // 3. xdock_surge: +15 cross-dock bonus & rapid inbound interval.
    const w3 = createWorld({ seed: 8313, agents: 0 });
    const v3 = spawnPlayerVehicle(w3, 'c3', 'Xdock', 'freerange')!;
    w3.cards['c3']!.cards = [];
    expect(crisisInboundIntervalMul(w3)).toBe(1.0);
    startCrisis(w3, 'xdock_surge');
    expect(crisisInboundIntervalMul(w3)).toBeLessThan(0.6);
    const inb = postInbound(w3) ?? w3.orders.find((o) => !!o.putaway)!;
    expect(inb).toBeDefined();
    inb.state = 'picked';
    inb.claimant = v3.id;
    inb.pickedAt = w3.t - 10;
    inb.parLoaded = 10;
    v3.cargo = [inb];
    v3.orders = [inb];
    const xEvents = collect(w3, 'xdock');
    deliver(w3, v3, inb.xdockBay!);
    expect(xEvents).toHaveLength(1);
    expect(xEvents[0]).toMatchObject({ bonus: CRISIS_XDOCK_BONUS });

    // 4. hazmat_leak: spawns 2–3 spills and RET containment bonus doubles (+12).
    const w4 = createWorld({ seed: 8314, agents: 0 });
    const v4 = spawnPlayerVehicle(w4, 'c4', 'Haz', 'freerange')!;
    w4.cards['c4']!.cards = [];
    startCrisis(w4, 'hazmat_leak');
    expect(w4.spills.length).toBeGreaterThanOrEqual(2);
    expect(w4.spills.length).toBeLessThanOrEqual(3);
    loadAtBay(w4, v4, 'RET', { value: 20 });
    deliver(w4, v4, 'RET');
    expect(v4.runPts).toBeCloseTo(20 + CRISIS_RET_BONUS, 4);
  });

  it('Act 3 Last Truck pays +50% on Trailer Closer and grants one-time 4-min Buzzer Beater grace near bay', () => {
    const w = createWorld({ seed: 8320, agents: 0 });
    const v = spawnPlayerVehicle(w, 'act3', 'Clutch', 'blitz')!;
    w.cards['act3']!.cards = [];
    startBlitzClock(w, v);
    const closers = collect(w, 'trailer_closer');
    const buzzers = collect(w, 'buzzer_beater');

    // Advance into final 45 game-min Act 3 window.
    w.t = v.runEndsAt! - ACT3_CLIMAX_MIN + 5;
    const bay = w.bays.find((b) => b.id === 'E1')!;
    bay.load = bay.cap - 1;
    loadAtBay(w, v, 'E1', { value: 20 });
    deliver(w, v, 'E1');
    expect(closers).toHaveLength(1);
    expect(closers[0]).toMatchObject({ pts: TRAILER_CLOSER_PTS * 1.5 });

    // Now test Buzzer Beater: position near bay E2 with cargo right as runEndsAt expires.
    const bayCfg = w.map.bays.find((b) => b.id === 'E2')!;
    v.px = bayCfg.tiles[0]!.x - 1.5; // ~2.0 tiles away (<= 3.0)
    v.py = bayCfg.tiles[0]!.y + 0.5;
    v.tile = { x: Math.floor(v.px), y: Math.floor(v.py) };
    loadAtBay(w, v, 'E2', { value: 20 });
    w.t = BLITZ_DURATION_MIN - 0.1;
    tick(w, 0.1);
    expect(v.runFinished).toBe(false);
    expect(v.buzzerGraceUntil).toBeCloseTo(w.t + BUZZER_BEATER_GRACE_MIN, 4);

    // Move within reach and slam the delivery during buzzer grace -> emits buzzer_beater!
    v.px = bayCfg.tiles[0]!.x + 0.5;
    v.py = bayCfg.tiles[0]!.y + 0.5;
    v.tile = { ...bayCfg.tiles[0]! };
    const ptsBefore = v.runPts ?? 0;
    expect(humanInteract(w, v.id)).toBe(true);
    expect(buzzers).toHaveLength(1);
    expect(buzzers[0]).toMatchObject({ kind: 'buzzer_beater', vid: v.id, bay: 'E2' });
    expect(v.runPts!).toBeGreaterThan(ptsBefore);

    // Next tick finishes the run cleanly (grace consumed, never repeats).
    tick(w, 0.1);
    expect(v.runFinished).toBe(true);
    expect(v.buzzerGraceUntil).toBeNull();

    // Driver without cargo (or > 3 tiles away) ends immediately at runEndsAt without grace.
    const wNo = createWorld({ seed: 8321, agents: 0 });
    const vNo = spawnPlayerVehicle(wNo, 'no-grace', 'Far', 'blitz')!;
    startBlitzClock(wNo, vNo);
    wNo.t = BLITZ_DURATION_MIN - 0.1;
    tick(wNo, 0.1);
    expect(vNo.runFinished).toBe(true);
    expect(vNo.buzzerGraceUntil).toBeUndefined();
  });
});
