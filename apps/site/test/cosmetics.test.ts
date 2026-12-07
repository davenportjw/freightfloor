import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  DEFAULT_COSMETIC_LOADOUT,
  DeltaMessageSchema,
  OrderDeltaSchema,
  WelcomeMessageSchema,
  signTicket,
  type ActiveCrisis,
  type DeltaMessage,
  type ServerMessage,
  type WelcomeMessage,
} from '@warehouse/protocol';
import { createWorld, postOrder, spawnPlayerVehicle, type SimEvent } from '@warehouse/sim';
import {
  DEFAULT_TICKET_SECRET,
  InMemoryPersistenceStore,
  RunMasteryTracker,
  buildUpdatedPlayerProfile,
  canonicalSiteId,
  chassisToVehicleType,
  createSiteServer,
  drivingDepthVehicleFields,
  encodeActiveCrisis,
  encodeOrderDelta,
  extractMasteryStats,
  resolvePlayerCosmetics,
  validateAndSanitizeCosmetics,
  type SiteServerInstance,
} from '../src/index.js';

interface TestWsClient {
  ws: WebSocket;
  messages: ServerMessage[];
  send: (msg: unknown) => void;
  waitFor: <T extends ServerMessage>(
    pred: (m: ServerMessage) => m is T,
    timeoutMs?: number,
  ) => Promise<T>;
  close: () => Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function connectWs(
  wsUrl: string,
  clientId: string,
  name: string,
  opts: { siteId?: string; isBot?: boolean; runMode?: 'blitz' | 'freerange' | 'daily' } = {},
): Promise<{ client: TestWsClient; welcome: WelcomeMessage }> {
  const ticket = signTicket(
    {
      clientId,
      siteId: (opts.siteId ?? 'den-1') as 'den-1',
      name,
      exp: Date.now() + 60_000,
      isBot: opts.isBot ?? false,
      ...(opts.runMode ? { runMode: opts.runMode } : {}),
    },
    DEFAULT_TICKET_SECRET,
  );
  const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
  const messages: ServerMessage[] = [];
  ws.on('message', (data) => {
    messages.push(JSON.parse(data.toString('utf8')) as ServerMessage);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const waitFor = async <T extends ServerMessage>(
    pred: (m: ServerMessage) => m is T,
    timeoutMs = 3000,
  ): Promise<T> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = messages.find(pred);
      if (hit) return hit;
      await sleep(10);
    }
    throw new Error('Timed out waiting for WS message');
  };

  const client: TestWsClient = {
    ws,
    messages,
    send: (m) => ws.send(JSON.stringify(m)),
    waitFor,
    close: () =>
      new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once('close', () => resolve());
        ws.close();
      }),
  };

  const welcome = await waitFor((m): m is WelcomeMessage => m.type === 'welcome');
  return { client, welcome };
}

describe('Mastery cosmetics engine & profile persistence', () => {
  it('normalizes shard/annex site ids into canonical base sites and maps chassis types cleanly', () => {
    expect(canonicalSiteId('den-1')).toBe('den-1');
    expect(canonicalSiteId('den-3')).toBe('den-1');
    expect(canonicalSiteId('site-slc-2')).toBe('slc-2');
    expect(canonicalSiteId('phx-4')).toBe('phx-3');
    expect(canonicalSiteId('abq-6')).toBe('abq-4');
    expect(canonicalSiteId('unknown-9')).toBeNull();

    expect(chassisToVehicleType('counterbalance')).toBe('counterbalance');
    expect(chassisToVehicleType('reach')).toBe('reach');
    expect(chassisToVehicleType('speedster')).toBe('turret');
  });

  it('accumulates cleanShifts, bestBlitzPts, sitesCompleted, and preserves mastery fields across runs', () => {
    const baseVehicle = {
      deliveries: 4,
      sPts: 1320,
      runPts: 1320,
      runMode: 'blitz' as const,
      runDeliveries: 4,
      runIncidents: 0,
      incidents: 0,
      streak: 4,
      bestStreak: 6,
      nearMissStreak: 2,
      runFinished: true,
    };

    const run1 = buildUpdatedPlayerProfile({
      existing: {
        clientId: 'p-1',
        name: 'Ace',
        isBot: false,
        totalDeliveries: 22,
        totalScore: 5000,
        shiftsPlayed: 2,
        trialStars: 15,
        equippedCosmetics: {
          ...DEFAULT_COSMETIC_LOADOUT,
          beacon: 'crimson_strobe',
        },
        lastSiteId: 'den-1',
        updatedAt: 100,
      },
      clientId: 'p-1',
      playerName: 'Ace',
      isBot: false,
      externalAgent: false,
      siteId: 'den-2',
      vehicle: baseVehicle,
      runMastery: { perfectLifts: 2, nearMisses: 3, crossDocks: 1, crisesCompleted: 1 },
      nowMs: 200,
    });

    expect(run1.cleanShifts).toBe(1);
    expect(run1.bestBlitzPts).toBe(1320);
    expect(run1.sitesCompleted).toEqual(['den-1']);
    expect(run1.totalDeliveries).toBe(26);
    expect(run1.bestStreak).toBe(6);
    expect(run1.perfectLifts).toBe(2);
    expect(run1.nearMisses).toBe(3);
    expect(run1.crossDocks).toBe(1);
    expect(run1.crisesCompleted).toBe(1);
    expect(run1.trialStars).toBe(15);
    expect(run1.equippedCosmetics?.beacon).toBe('crimson_strobe');

    // Run with an incident does NOT increment cleanShifts; <3 deliveries does NOT add new site.
    const run2 = buildUpdatedPlayerProfile({
      existing: run1,
      clientId: 'p-1',
      playerName: 'Ace',
      isBot: false,
      externalAgent: false,
      siteId: 'phx-3',
      vehicle: {
        ...baseVehicle,
        deliveries: 2,
        runDeliveries: 2,
        runIncidents: 1,
        incidents: 1,
        runPts: 600,
        sPts: 600,
      },
      nowMs: 300,
    });
    expect(run2.cleanShifts).toBe(1);
    expect(run2.bestBlitzPts).toBe(1320);
    expect(run2.sitesCompleted).toEqual(['den-1']);

    // Unfinished timed Blitz run never farms cleanShifts or sitesCompleted.
    const aborted = buildUpdatedPlayerProfile({
      existing: run2,
      clientId: 'p-1',
      playerName: 'Ace',
      isBot: false,
      externalAgent: false,
      siteId: 'slc-2',
      vehicle: {
        ...baseVehicle,
        runDeliveries: 3,
        deliveries: 3,
        runIncidents: 0,
        runFinished: false,
      },
      nowMs: 400,
    });
    expect(aborted.cleanShifts).toBe(1);
    expect(aborted.sitesCompleted).toEqual(['den-1']);
  });

  it('tracks live sim mastery events without double-counting on consume', () => {
    const w = createWorld({ siteId: 'den-1', seed: 101, agents: 0 });
    const v = spawnPlayerVehicle(w, 'client-tracker', 'Tracker', 'blitz')!;
    const idle = spawnPlayerVehicle(w, 'client-idle', 'IdleDriver', 'blitz')!;
    const tracker = new RunMasteryTracker();

    const events: SimEvent[] = [
      { t: 0.5, type: 'crisis_start', kind: 'crisis_start', text: 'Crisis started' },
      { t: 1, type: 'xdock', text: 'Cross-dock!', vid: v.id },
      { t: 2, type: 'near_miss_boost', kind: 'near_miss_boost', text: 'Thread the needle!', vid: v.id },
      { t: 3, type: 'hint', text: 'Perfect Lift L2! +$15 · Picked #1001', vid: v.id },
      { t: 4, type: 'hint', text: 'Slide & Snatch L3! +$20 · Stowed #1002', vid: v.id },
      { t: 5, type: 'crisis_end', kind: 'crisis_end', text: 'Crisis ended' },
    ];
    for (const ev of events) tracker.onSimEvent(w, ev);

    expect(tracker.consume(v.id)).toEqual({
      perfectLifts: 2,
      nearMisses: 1,
      crossDocks: 1,
      crisesCompleted: 1,
    });
    // Idle driver with zero deliveries during the crisis must NOT farm crisesCompleted.
    expect(tracker.consume(idle.id)).toEqual({
      perfectLifts: 0,
      nearMisses: 0,
      crossDocks: 0,
      crisesCompleted: 0,
    });
    expect(tracker.consume(v.id)).toEqual({
      perfectLifts: 0,
      nearMisses: 0,
      crossDocks: 0,
      crisesCompleted: 0,
    });
  });

  it('strictly enforces server-computed unlocks and strips locked cosmetics to defaults', () => {
    const fresh = validateAndSanitizeCosmetics(
      {
        livery: 'hazard_gold',
        hat: 'gold_foreman',
        beacon: 'crimson_strobe',
        horn: 'synth_fanfare',
      },
      null,
    );
    expect(fresh.loadout).toEqual(DEFAULT_COSMETIC_LOADOUT);
    expect(fresh.rejectedSlots).toEqual(['livery', 'hat', 'beacon', 'horn']);

    const unlocked = validateAndSanitizeCosmetics(
      {
        livery: 'alpine_chrome',
        hat: 'hi_vis',
        beacon: 'emerald',
        horn: 'cleanroom_chime',
      },
      {
        totalDeliveries: 30,
        shiftsPlayed: 4,
      },
    );
    expect(unlocked.rejectedSlots).toEqual([]);
    expect(unlocked.loadout).toEqual({
      livery: 'alpine_chrome',
      hat: 'hi_vis',
      beacon: 'emerald',
      horn: 'cleanroom_chime',
    });

    const resolved = resolvePlayerCosmetics({
      totalDeliveries: 5,
      equippedCosmetics: {
        livery: 'hazard_gold',
        hat: 'standard',
        beacon: 'amber',
        horn: 'beep',
      },
    });
    expect(resolved.equipped).toEqual(DEFAULT_COSMETIC_LOADOUT);
    expect(extractMasteryStats(null).totalDeliveries).toBe(0);
  });
});

describe('Site WS handlers (setChassis, setCosmetics, honk) & compact delta encoding', () => {
  const servers: SiteServerInstance[] = [];
  const clients: TestWsClient[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) await c.close().catch(() => undefined);
    for (const s of servers.splice(0)) await s.close().catch(() => undefined);
  });

  async function boot(opts: Parameters<typeof createSiteServer>[0] = {}) {
    const persistence = opts.persistence ?? new InMemoryPersistenceStore();
    const server = await createSiteServer({
      siteId: 'den-1',
      seed: 77,
      initialAgents: 6,
      enableIntervals: false,
      persistence,
      ...opts,
    });
    servers.push(server);
    const addr = await server.app.listen({ port: 0, host: '127.0.0.1' });
    return { server, persistence, wsUrl: addr.replace(/^http/, 'ws') + '/ws' };
  }

  it('hydrates saved equippedCosmetics on driver attach and falls back to defaults for locked/missing entries', async () => {
    const persistence = new InMemoryPersistenceStore();
    await persistence.upsertPlayerStats({
      clientId: 'driver-cos-1',
      name: 'Chrome',
      isBot: false,
      totalDeliveries: 30,
      totalScore: 2000,
      shiftsPlayed: 4,
      cleanShifts: 3,
      equippedCosmetics: {
        livery: 'cleanroom_white',
        hat: 'hi_vis',
        beacon: 'emerald',
        horn: 'synth_fanfare', // locked (< 1500 bestBlitzPts) -> must sanitize to 'beep'
      },
      lastSiteId: 'den-1',
      updatedAt: Date.now(),
    });

    const { server, wsUrl } = await boot({ persistence });
    const { client, welcome } = await connectWs(wsUrl, 'driver-cos-1', 'Chrome');
    clients.push(client);

    expect(WelcomeMessageSchema.safeParse(welcome).success).toBe(true);
    const liveV = server.world.vehicles.find((x) => x.id === welcome.you.vid)!;
    expect(liveV.cosmetics).toEqual({
      livery: 'cleanroom_white',
      hat: 'hi_vis',
      beacon: 'emerald',
      horn: 'beep',
    });
    const snapV = welcome.snapshot.vehicles.find((x: { id: string }) => x.id === welcome.you.vid);
    expect(snapV.cosmetics).toEqual(liveV.cosmetics);

    // Brand-new player gets DEFAULT_COSMETIC_LOADOUT.
    const fresh = await connectWs(wsUrl, 'driver-cos-fresh', 'Fresh');
    clients.push(fresh.client);
    const freshV = server.world.vehicles.find((x) => x.id === fresh.welcome.you.vid)!;
    expect(freshV.cosmetics).toEqual(DEFAULT_COSMETIC_LOADOUT);
  });

  it('setChassis allows switching pre-Blitz and in Free Range, rate-limits bursts, broadcasts light deltas, and rejects mid-Blitz', async () => {
    const { server, wsUrl } = await boot();
    const { client, welcome } = await connectWs(wsUrl, 'driver-chassis-1', 'Shift', {
      runMode: 'blitz',
    });
    clients.push(client);
    const v = server.world.vehicles.find((x) => x.id === welcome.you.vid)!;

    // Before Blitz clock starts: allowed, broadcasts a light delta (no orders/stats) with type + chassis.
    const beforeDeltas = client.messages.filter((m) => m.type === 'delta').length;
    client.send({ type: 'setChassis', chassis: 'reach' });
    const lightDelta = await client.waitFor(
      (m): m is DeltaMessage =>
        m.type === 'delta' &&
        client.messages.filter((x) => x.type === 'delta').length > beforeDeltas,
    );
    expect(v.chassis).toBe('reach');
    expect(v.type).toBe('reach');
    expect(lightDelta.orders).toBeUndefined();
    expect(lightDelta.stats).toBeUndefined();
    const lightV = lightDelta.vehicles.find((x) => x.id === v.id)!;
    expect(lightV.chassis).toBe('reach');
    expect(lightV.type).toBe('reach');

    // Rapid second change within 1s cooldown must be rate-limited.
    client.send({ type: 'setChassis', chassis: 'speedster' });
    const rateErr = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'error' }> =>
        m.type === 'error' && m.code === 'rate_limited',
    );
    expect(rateErr.code).toBe('rate_limited');
    expect(v.chassis).toBe('reach');

    // Start Blitz clock via movement input.
    client.send({ type: 'input', seq: 1, up: true, down: false, left: false, right: false });
    await sleep(40);
    expect(v.runStartedAt).not.toBeNull();

    // Mid-Blitz attempt must return chassis_locked_mid_run and keep chassis unchanged.
    client.send({ type: 'setChassis', chassis: 'counterbalance' });
    const err = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'error' }> =>
        m.type === 'error' && m.code === 'chassis_locked_mid_run',
    );
    expect(err.code).toBe('chassis_locked_mid_run');
    expect(v.chassis).toBe('reach');
    expect(v.type).toBe('reach');

    // Free Range allows switching anytime even after moving.
    const fr = await connectWs(wsUrl, 'driver-chassis-fr', 'Freebie', { runMode: 'freerange' });
    clients.push(fr.client);
    const frV = server.world.vehicles.find((x) => x.id === fr.welcome.you.vid)!;
    fr.client.send({ type: 'input', seq: 1, up: true, down: false, left: false, right: false });
    await sleep(30);
    fr.client.send({ type: 'setChassis', chassis: 'speedster' });
    await sleep(40);
    expect(frV.chassis).toBe('speedster');
    expect(frV.type).toBe('turret');

    // Enforces sim setDriverChassis stack cap: carrying 2 pallets blocks switching to 1-stack speedster.
    const frCap = await connectWs(wsUrl, 'driver-chassis-cap', 'CapCheck', { runMode: 'freerange' });
    clients.push(frCap.client);
    const capV = server.world.vehicles.find((x) => x.id === frCap.welcome.you.vid)!;
    const o1 = postOrder(server.world, { force: true })!;
    const o2 = postOrder(server.world, { force: true })!;
    capV.cargo = [o1, o2];
    frCap.client.send({ type: 'setChassis', chassis: 'speedster' });
    const capErr = await frCap.client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'error' }> =>
        m.type === 'error' && m.code === 'chassis_change_refused',
    );
    expect(capErr.message).toContain('Drop cargo');
    expect(capV.chassis).toBe('counterbalance');
    expect(capV.type).toBe('counterbalance');
  });

  it('setCosmetics sanitizes unlocks, throttles bursts, broadcasts light deltas, and surfaces real store errors', async () => {
    const persistence = new InMemoryPersistenceStore();
    await persistence.upsertPlayerStats({
      clientId: 'driver-wardrobe-1',
      name: 'Wardrobe',
      isBot: false,
      totalDeliveries: 55,
      totalScore: 4500,
      bestBlitzPts: 1600,
      shiftsPlayed: 5,
      cleanShifts: 3,
      lastSiteId: 'den-1',
      updatedAt: Date.now(),
    });
    const { server, wsUrl } = await boot({ persistence });
    const { client, welcome } = await connectWs(wsUrl, 'driver-wardrobe-1', 'Wardrobe');
    clients.push(client);
    const v = server.world.vehicles.find((x) => x.id === welcome.you.vid)!;

    // Request mix of legitimately unlocked items + one locked item (`crimson_strobe` needs 15 trialStars).
    const beforeDeltas = client.messages.filter((m) => m.type === 'delta').length;
    client.send({
      type: 'setCosmetics',
      cosmetics: {
        livery: 'hazard_gold',
        hat: 'hi_vis',
        beacon: 'crimson_strobe',
        horn: 'synth_fanfare',
      },
    });
    const cosDelta = await client.waitFor(
      (m): m is DeltaMessage =>
        m.type === 'delta' &&
        client.messages.filter((x) => x.type === 'delta').length > beforeDeltas,
    );
    expect(cosDelta.orders).toBeUndefined();
    expect(cosDelta.stats).toBeUndefined();

    expect(v.cosmetics).toEqual({
      livery: 'hazard_gold',
      hat: 'hi_vis',
      beacon: 'amber',
      horn: 'synth_fanfare',
    });

    const saved = await persistence.getPlayerStats('driver-wardrobe-1');
    expect(saved?.equippedCosmetics).toEqual(v.cosmetics);
    expect(saved?.totalDeliveries).toBe(55); // lifetime stats preserved

    // Burst flood of 25 setCosmetics frames within 1s must be rate-limited without hitting Firestore or broadcasting.
    let getCallsDuringBurst = 0;
    const realGet = persistence.getPlayerStats.bind(persistence);
    persistence.getPlayerStats = async (cid) => {
      getCallsDuringBurst += 1;
      return realGet(cid);
    };
    const deltasBeforeBurst = client.messages.filter((m) => m.type === 'delta').length;
    for (let i = 0; i < 25; i++) {
      client.send({
        type: 'setCosmetics',
        cosmetics: { ...DEFAULT_COSMETIC_LOADOUT, livery: 'alpine_chrome' },
      });
    }
    await sleep(80);
    const rlCount = client.messages.filter(
      (m) => m.type === 'error' && m.code === 'rate_limited',
    ).length;
    expect(rlCount).toBe(25);
    expect(getCallsDuringBurst).toBe(0);
    expect(client.messages.filter((m) => m.type === 'delta').length).toBe(deltasBeforeBurst);
    persistence.getPlayerStats = realGet;

    // Simulate persistence outage on a fresh client -> returns honest error, never fabricates unlocks.
    const outageClient = await connectWs(wsUrl, 'driver-wardrobe-outage', 'Outage');
    clients.push(outageClient.client);
    const outageV = server.world.vehicles.find((x) => x.id === outageClient.welcome.you.vid)!;
    persistence.getPlayerStats = async () => {
      throw new Error('firestore unavailable');
    };
    outageClient.client.send({
      type: 'setCosmetics',
      cosmetics: { ...DEFAULT_COSMETIC_LOADOUT, livery: 'alpine_chrome' },
    });
    const err = await outageClient.client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'error' }> =>
        m.type === 'error' && m.code === 'cosmetics_unavailable',
    );
    expect(err.code).toBe('cosmetics_unavailable');
    expect(outageV.cosmetics?.livery).toBe(DEFAULT_COSMETIC_LOADOUT.livery);
    persistence.getPlayerStats = realGet;
  });

  it('welcome does not stall when Firestore cosmetics hydration hangs past timeout', async () => {
    const persistence = new InMemoryPersistenceStore();
    persistence.getPlayerStats = () => new Promise(() => {}); // intentionally hangs
    const { wsUrl } = await boot({ persistence });
    const t0 = Date.now();
    const { client, welcome } = await connectWs(wsUrl, 'driver-slow-fs', 'SlowFs');
    clients.push(client);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(welcome.type).toBe('welcome');
    expect(welcome.you.vid).toBeTruthy();
  });

  it('honk sets v.honkAt, pushes honk event with equipped horn, and enforces 2.0s rate limit', async () => {
    const persistence = new InMemoryPersistenceStore();
    await persistence.upsertPlayerStats({
      clientId: 'driver-honk-1',
      name: 'Honker',
      isBot: false,
      totalDeliveries: 20,
      totalScore: 1200,
      shiftsPlayed: 2,
      equippedCosmetics: {
        ...DEFAULT_COSMETIC_LOADOUT,
        horn: 'cleanroom_chime',
      },
      lastSiteId: 'den-1',
      updatedAt: Date.now(),
    });
    const { server, wsUrl } = await boot({ persistence });
    const { client, welcome } = await connectWs(wsUrl, 'driver-honk-1', 'Honker');
    clients.push(client);
    const v = server.world.vehicles.find((x) => x.id === welcome.you.vid)!;
    server.world.t = 12.5;

    client.send({ type: 'honk' });
    const honkDelta = await client.waitFor(
      (m): m is DeltaMessage =>
        m.type === 'delta' &&
        m.events.some((e: { type?: string; kind?: string }) => e.type === 'honk' || e.kind === 'honk'),
    );
    expect(v.honkAt).toBe(12.5);
    const worldHonks = server.world.events.filter((e) => e.type === 'honk');
    expect(worldHonks).toHaveLength(1);
    expect(worldHonks[0]).toMatchObject({ vid: v.id, horn: 'cleanroom_chime' });

    const deltaVeh = honkDelta.vehicles.find((x) => x.id === v.id)!;
    expect(deltaVeh.honkAt).toBe(12.5);
    expect(DeltaMessageSchema.safeParse(honkDelta).success).toBe(true);

    // Immediate second honk within 2.0s must be rate-limited.
    client.send({ type: 'honk' });
    const rateErr = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'error' }> =>
        m.type === 'error' && m.code === 'rate_limited',
    );
    expect(rateErr.code).toBe('rate_limited');
    expect(server.world.events.filter((e) => e.type === 'honk')).toHaveLength(1);
  });

  it('encodes compact vehicle driving-depth, order traits/freshness, and activeCrisis on deltas & snapshots', async () => {
    const { server, wsUrl } = await boot();
    const { client, welcome } = await connectWs(wsUrl, 'driver-delta-1', 'Encoder');
    clients.push(client);

    const v = server.world.vehicles.find((x) => x.id === welcome.you.vid)!;
    server.world.t = 40;
    v.chassis = 'reach';
    v.sway = 0.4267;
    v.swayWarn = 0.784;
    v.nearMissStreak = 3;
    v.buzzerGraceUntil = 44.123;
    v.honkAt = 39.256;

    const stdOrder = postOrder(server.world, { force: true })!;
    stdOrder.trait = 'standard';
    stdOrder.freshness = 0.5;

    const perishOrder = postOrder(server.world, { force: true })!;
    perishOrder.trait = 'perishable';
    perishOrder.freshness = 0.87654;
    perishOrder.freshnessAt = 40;

    const fragileOrder = postOrder(server.world, { force: true })!;
    fragileOrder.trait = 'fragile';

    // Load 2 pallets onto the forklift so live sim sway physics stays active across stepTick.
    const carriedA = postOrder(server.world, { force: true })!;
    const carriedB = postOrder(server.world, { force: true })!;
    carriedA.state = 'picked';
    carriedA.claimant = v.id;
    carriedB.state = 'picked';
    carriedB.claimant = v.id;
    v.cargo = [carriedA, carriedB];

    const crisis: ActiveCrisis = {
      kind: 'express_convoy',
      label: 'Express Convoy',
      startedAt: 35,
      endsAt: 75.555,
      targetBays: ['E3', 'E5'],
      multiplier: 2,
    };
    server.world.activeCrisis = crisis;

    // Direct unit checks on compact encoders
    expect(drivingDepthVehicleFields(v, 40, true)).toEqual({
      chassis: 'reach',
      cosmetics: DEFAULT_COSMETIC_LOADOUT,
      sway: 0.43,
      swayWarn: 0.78,
      nearMissStreak: 3,
      buzzerGraceUntil: 44.12,
      honkAt: 39.26,
    });
    // Zero/expired/stale fields are omitted cleanly
    expect(
      drivingDepthVehicleFields(
        {
          ...v,
          sway: 0,
          swayWarn: 0,
          nearMissStreak: 0,
          buzzerGraceUntil: 35,
          honkAt: 30,
        },
        40,
        false,
      ),
    ).toEqual({});

    const encodedStd = encodeOrderDelta(stdOrder);
    expect('trait' in encodedStd).toBe(false);
    expect('freshness' in encodedStd).toBe(false);
    expect(OrderDeltaSchema.safeParse(encodedStd).success).toBe(true);

    const encodedPerish = encodeOrderDelta(perishOrder);
    expect(encodedPerish.trait).toBe('perishable');
    expect(encodedPerish.freshness).toBe(0.88);
    expect(OrderDeltaSchema.safeParse(encodedPerish).success).toBe(true);

    const encodedFragile = encodeOrderDelta(fragileOrder);
    expect(encodedFragile.trait).toBe('fragile');
    expect('freshness' in encodedFragile).toBe(false);
    expect(OrderDeltaSchema.safeParse(encodedFragile).success).toBe(true);

    expect(encodeActiveCrisis(crisis)).toEqual({
      kind: 'express_convoy',
      label: 'Express Convoy',
      startedAt: 35,
      endsAt: 75.56,
      targetBays: ['E3', 'E5'],
      multiplier: 2,
    });

    // Full delta over wire validates against DeltaMessageSchema and carries all compact fields
    const beforeCount = client.messages.filter((m) => m.type === 'delta').length;
    await server.stepTick(Date.now(), false);
    const fullDelta = await client.waitFor(
      (m): m is DeltaMessage =>
        m.type === 'delta' &&
        client.messages.filter((x) => x.type === 'delta').length > beforeCount,
    );
    expect(DeltaMessageSchema.safeParse(fullDelta).success).toBe(true);
    expect(fullDelta.activeCrisis).toMatchObject({
      kind: 'express_convoy',
      targetBays: ['E3', 'E5'],
      multiplier: 2,
    });
    const wireV = fullDelta.vehicles.find((x) => x.id === v.id)!;
    expect(wireV.chassis).toBe('reach');
    expect(wireV.cosmetics).toEqual(DEFAULT_COSMETIC_LOADOUT);
    expect(wireV.sway).toBe(Math.round((v.sway ?? 0) * 100) / 100);
    expect(wireV.sway).toBeGreaterThan(0);
    expect(wireV.swayWarn).toBe(Math.round((v.swayWarn ?? 0) * 100) / 100);
    expect(wireV.swayWarn).toBeGreaterThan(0);
    expect(wireV.nearMissStreak).toBe(3);
    expect(wireV.buzzerGraceUntil).toBe(44.12);
    expect(wireV.honkAt).toBe(39.26);

    const wirePerish = fullDelta.orders!.find((o) => o.id === perishOrder.id)!;
    expect(wirePerish.trait).toBe('perishable');
    expect(wirePerish.freshness).toBe(0.88);

    const wireStd = fullDelta.orders!.find((o) => o.id === stdOrder.id)!;
    expect(wireStd.trait).toBeUndefined();
    expect(wireStd.freshness).toBeUndefined();

    // Clearing crisis sends `activeCrisis: null` on transition, then omits it on subsequent calm light deltas
    server.world.activeCrisis = null;
    const countBeforeClear = client.messages.filter((m) => m.type === 'delta').length;
    await server.stepTick(Date.now() + 100, true);
    await sleep(30);
    const deltasAfterClear = client.messages.filter((m): m is DeltaMessage => m.type === 'delta');
    const transitionDelta = deltasAfterClear[countBeforeClear]!;
    expect(transitionDelta.activeCrisis).toBeNull();

    await server.stepTick(Date.now() + 200, true);
    await sleep(30);
    const calmLightDelta = client.messages
      .filter((m): m is DeltaMessage => m.type === 'delta')
      .at(-1)!;
    expect('activeCrisis' in calmLightDelta).toBe(false);
  });

  it('persists cleanShifts, bestBlitzPts, sitesCompleted, and tracked mastery stats on completed human Blitz run', async () => {
    const persistence = new InMemoryPersistenceStore();
    const { server, wsUrl } = await boot({ siteId: 'den-2' as 'den-1', persistence });
    const { client, welcome } = await connectWs(wsUrl, 'driver-finish-1', 'Finisher', {
      siteId: 'den-2',
      runMode: 'blitz',
    });
    clients.push(client);

    const v = server.world.vehicles.find((x) => x.id === welcome.you.vid)!;
    // Emit real mastery events while driving
    for (const fn of server.world.listeners) {
      fn({ t: server.world.t, type: 'xdock', text: 'Cross-dock!', vid: v.id });
      fn({ t: server.world.t, type: 'near_miss_boost', kind: 'near_miss_boost', text: 'Near miss!', vid: v.id });
      fn({ t: server.world.t, type: 'rack_lift', grade: 'perfect', text: 'Perfect Lift L2!', vid: v.id });
      fn({ t: server.world.t, type: 'crisis_end', kind: 'crisis_end', text: 'Express Convoy ended' });
    }
    v.runStartedAt = server.world.t - 180;
    v.runEndsAt = server.world.t;
    v.runFinished = true;
    v.runDeliveries = 5;
    v.deliveries = 5;
    v.runIncidents = 0;
    v.incidents = 0;
    v.runPts = 1420;
    v.sPts = 1420;
    v.bestStreak = 5;

    await server.stepTick(Date.now());
    await sleep(50);

    const doc = await persistence.getPlayerStats('driver-finish-1');
    expect(doc).not.toBeNull();
    expect(doc?.cleanShifts).toBe(1);
    expect(doc?.bestBlitzPts).toBe(1420);
    expect(doc?.sitesCompleted).toEqual(['den-1']); // den-2 canonicalizes to den-1
    expect(doc?.crossDocks).toBe(1);
    expect(doc?.nearMisses).toBe(1);
    expect(doc?.perfectLifts).toBe(1);
    expect(doc?.crisesCompleted).toBe(1);
    expect(doc?.bestStreak).toBe(5);
  });

  it('transmits PHX-3 bayWindows on welcome snapshots and full deltas', async () => {
    const { server, wsUrl } = await boot({ siteId: 'phx-3' });
    const { client, welcome } = await connectWs(wsUrl, 'driver-phx-win', 'Cleanroom', {
      siteId: 'phx-3',
    });
    clients.push(client);

    expect(WelcomeMessageSchema.safeParse(welcome).success).toBe(true);
    expect(welcome.snapshot.bayWindows).toBeDefined();
    expect(Object.keys(welcome.snapshot.bayWindows).length).toBeGreaterThanOrEqual(1);

    const beforeCount = client.messages.filter((m) => m.type === 'delta').length;
    await server.stepTick(Date.now(), false);
    const fullDelta = await client.waitFor(
      (m): m is DeltaMessage =>
        m.type === 'delta' &&
        client.messages.filter((x) => x.type === 'delta').length > beforeCount,
    );
    expect(DeltaMessageSchema.safeParse(fullDelta).success).toBe(true);
    expect(fullDelta.bayWindows).toEqual(server.world.bayWindows);
  });
});
