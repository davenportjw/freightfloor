import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { signTicket, type SiteId } from '@warehouse/protocol';
import { buildMap } from '@warehouse/sim';
import { buildLobbyServer, InMemoryLobbyStore } from '@warehouse/lobby';
import { createSiteServer, InMemoryPersistenceStore, type SiteServerInstance } from '@warehouse/site';
import {
  computeSteeringControls,
  extractOrdersFromWire,
  FreightFloorAgentClient,
  PilotLoop,
  registerAgent,
} from '../src/index.js';

const TEST_SECRET = 'test-hmac-secret-key-for-agent-sdk-e2e-2026';

describe('@warehouse/agent-sdk: E2E BYO external agent', () => {
  const lobbies: FastifyInstance[] = [];
  const sites: SiteServerInstance[] = [];

  afterEach(async () => {
    while (sites.length > 0) {
      await sites.pop()!.gracefulShutdown();
    }
    while (lobbies.length > 0) {
      await lobbies.pop()!.close();
    }
  });

  it('registers, joins, drives via PilotLoop, and is blocked from triggering server-side LLMs', async () => {
    let brainCalls = 0;
    const persistence = new InMemoryPersistenceStore();
    const site = await createSiteServer({
      siteId: 'den-1',
      ticketSecret: TEST_SECRET,
      persistence,
      brainClient: {
        async generateDecision() {
          brainCalls += 1;
          return { text: '{}', tokensIn: 1, tokensOut: 1 };
        },
      },
      enableIntervals: false,
      restoreFromPersistence: false,
      subscribeTransfers: false,
      requireProxyAuth: false,
    });
    sites.push(site);
    const siteAddr = await site.app.listen({ port: 0, host: '127.0.0.1' });
    const siteWsUrl = siteAddr.replace(/^http/, 'ws') + '/ws';

    const now = Date.now();
    const lobbyStore = new InMemoryLobbyStore([
      {
        id: 'den-1',
        state: 'live',
        phase: 'running',
        drivers: 0,
        spectators: 0,
        tier: 1,
        shipped: 0,
        maxDrivers: 32,
        wsUrl: siteWsUrl,
        updatedAt: now,
      },
    ]);
    const lobby = await buildLobbyServer({
      store: lobbyStore,
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
    });
    lobbies.push(lobby);
    const lobbyAddress = await lobby.listen({ port: 0, host: '127.0.0.1' });

    // 1. Register a BYO agent key
    const reg = await registerAgent(lobbyAddress, {
      name: 'SdkDriver',
      model: 'local-heuristic',
    });
    expect(reg.apiKey.startsWith('ffa_')).toBe(true);

    // 2. Connect directly to the site using the lobby-issued ticket
    const errorFrames: Array<{ code: string; message: string }> = [];
    const client = new FreightFloorAgentClient({
      lobbyUrl: lobbyAddress,
      apiKey: reg.apiKey,
      prefer: 'den-1',
      model: 'local-heuristic',
      wsUrlOverride: siteWsUrl,
      onErrorFrame: (e) => errorFrames.push(e),
    });

    const joined = await client.connect();
    expect(joined.externalAgent).toBe(true);
    expect(joined.siteId).toBe('den-1');

    // Step the site a few ticks so deltas arrive
    await site.stepTick(Date.now());
    const initialObs = client.getObservation();
    expect(initialObs).not.toBeNull();
    expect(initialObs?.self).not.toBeNull();

    // 3. Verify ALL server-side LLM / autopilot / relocation commands are hard-blocked for external agents
    client.sendRaw({ type: 'nlCommand', text: 'prioritize zone A' });
    client.sendRaw({ type: 'agentCommand', text: 'go faster and focus zone B' });
    client.sendRaw({ type: 'agentCommand', mode: 'autopilot' });
    client.sendRaw({ type: 'agentCommand', directive: { strategy: 'Strategist' } });
    client.sendRaw({ type: 'acceptRelocation', toSite: 'slc-2' });
    client.sendRaw({ type: 'transferSite', siteId: 'slc-2' });
    await new Promise((r) => setTimeout(r, 80));
    expect(errorFrames.filter((e) => e.code === 'external_agent_llm_disabled')).toHaveLength(4);
    expect(errorFrames.filter((e) => e.code === 'external_agent_forbidden')).toHaveLength(2);

    // Confirm the external agent's forklift did NOT enter autopilot
    const agentVehicle = site.world.vehicles.find((v) => v.ownerClientId === reg.agentId);
    expect(agentVehicle).toBeDefined();
    expect(agentVehicle?.autopilot).toBe(false);

    // 4. Drive with PilotLoop and verify vehicle moves + heartbeat tracks externalAgentClientIds
    const startX = initialObs!.self!.x;
    const startY = initialObs!.self!.y;
    const pilot = new PilotLoop(client, {
      decide: () => ({ action: 'driveTo', x: startX + 8, y: startY, boost: true }),
      decisionIntervalMs: 250,
      steeringIntervalMs: 50,
    });
    pilot.start();

    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 30));
      await site.stepTick(Date.now());
    }
    pilot.stop();

    const afterObs = client.getObservation();
    const movedDist = Math.hypot(
      (afterObs?.self?.x ?? startX) - startX,
      (afterObs?.self?.y ?? startY) - startY,
    );
    expect(movedDist).toBeGreaterThan(0.1);

    // Heartbeat should report this agent in externalAgentClientIds
    await site.flushHeartbeat(Date.now());
    const heartbeats = await persistence.getHeartbeats();
    expect(heartbeats[0]?.externalAgentClientIds).toContain(reg.agentId);

    // Server-side house-bot Gemini brain must stay paused when only external agents are connected
    expect(brainCalls).toBe(0);

    // Mixed human + external-agent shard: connect a real human spectator so the brain is NOT paused,
    // push a real-shape DecisionRequest targeting the external agent's vehicle (`agentVehicle.id`),
    // and prove defense-in-depth drops it before drainQueue ever calls brainClient.
    const humanTicket = signTicket(
      {
        clientId: 'human-observer-1',
        name: 'HumanWatcher',
        siteId: 'den-1',
        isBot: false,
        role: 'spectator',
        exp: Date.now() + 60_000,
      },
      TEST_SECRET,
    );
    const humanWs = new WebSocket(siteWsUrl);
    await new Promise<void>((resolve, reject) => {
      humanWs.on('open', () => humanWs.send(JSON.stringify({ type: 'hello', ticket: humanTicket })));
      humanWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type?: string };
        if (msg.type === 'welcome') resolve();
      });
      humanWs.on('error', reject);
    });

    site.world.pendingDecisions = [
      {
        id: 99999,
        agentId: agentVehicle!.id,
        kind: 'tactics',
        tIssued: site.world.t,
        deadline: site.world.t + 60,
        persona: 'Strategist',
        context: {
          agentId: agentVehicle!.id,
          persona: 'Strategist',
          x: agentVehicle!.x,
          y: agentVehicle!.y,
          battery: agentVehicle!.battery,
          cargo: agentVehicle!.cargo.length,
          shiftProgress: 0.2,
          backlog: 5,
          p0Count: 1,
          hazardsCount: 0,
          nearbyDrivers: 1,
          nearbyAgents: 1,
        },
        options: [],
      },
    ];
    await site.stepTick(Date.now());
    expect(site.world.pendingDecisions.some((r) => r.agentId === agentVehicle!.id)).toBe(false);
    expect(brainCalls).toBe(0);

    humanWs.close();
    client.close();
  });

  it('decodes dealt Blitz cards from hand.offer, keeps them, exposes stats/chargers/hazards, receives light-delta telemetry, and handles runEvicted', async () => {
    const persistence = new InMemoryPersistenceStore();
    const site = await createSiteServer({
      siteId: 'den-1',
      ticketSecret: TEST_SECRET,
      persistence,
      enableIntervals: false,
      restoreFromPersistence: false,
      subscribeTransfers: false,
      requireProxyAuth: false,
    });
    sites.push(site);
    const siteAddr = await site.app.listen({ port: 0, host: '127.0.0.1' });
    const siteWsUrl = siteAddr.replace(/^http/, 'ws') + '/ws';

    const now = Date.now();
    const lobbyStore = new InMemoryLobbyStore([
      {
        id: 'den-1',
        state: 'live',
        phase: 'running',
        drivers: 0,
        spectators: 0,
        tier: 0,
        shipped: 42,
        maxDrivers: 32,
        wsUrl: siteWsUrl,
        updatedAt: now,
      },
    ]);
    const lobby = await buildLobbyServer({
      store: lobbyStore,
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
    });
    lobbies.push(lobby);
    const lobbyAddress = await lobby.listen({ port: 0, host: '127.0.0.1' });

    const reg = await registerAgent(lobbyAddress, { name: 'CardPilot', model: 'test-model' });
    const evictedEvents: Array<{ reason: string; pts: number; shipped: number }> = [];
    let deltaWaiter: (() => void) | null = null;
    const waitForNextDelta = () =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          deltaWaiter = null;
          reject(new Error('Timed out waiting for delta'));
        }, 2_000);
        deltaWaiter = () => {
          clearTimeout(timer);
          deltaWaiter = null;
          resolve();
        };
      });

    const client = new FreightFloorAgentClient({
      lobbyUrl: lobbyAddress,
      apiKey: reg.apiKey,
      prefer: 'den-1',
      model: 'test-model',
      wsUrlOverride: siteWsUrl,
      onMessage: (msg) => {
        if (msg.type === 'delta') deltaWaiter?.();
      },
      onRunEvicted: (summary) => evictedEvents.push(summary),
    });

    await client.connect();
    const welcomeObs = client.getObservation()!;
    // Welcome snapshot immediately exposes dealt Blitz offer cards and chargers
    expect(welcomeObs.dealtCards.length).toBeGreaterThan(0);
    expect(welcomeObs.offerCards.length).toBe(welcomeObs.dealtCards.length);
    expect(welcomeObs.chargers.length).toBeGreaterThanOrEqual(20);
    expect(welcomeObs.self?.runMode).toBe('blitz');

    // Keep dealt cards via client: optimistically clears dealtCards immediately (preventing double keepCards)
    // and updates activeCards on the next full delta
    const offerIds = welcomeObs.dealtCards.slice(0, 3);
    client.keepCards(offerIds);
    expect(client.getObservation()!.dealtCards).toEqual([]);
    expect(client.getObservation()!.offerCards).toEqual([]);
    // Advance ticks until full delta reflects kept cards
    for (let i = 0; i < 12; i++) {
      const next = waitForNextDelta();
      await site.stepTick(Date.now());
      await next;
      if (client.getObservation()!.activeCards.length > 0) break;
    }
    const afterKeep = client.getObservation()!;
    expect(afterKeep.dealtCards).toEqual([]);
    expect(afterKeep.activeCards.length).toBeGreaterThan(0);

    // Light delta still preserves external agent battery, guide, and runMode
    const v = site.world.vehicles.find((x) => x.ownerClientId === reg.agentId)!;
    v.battery = 54.3;
    const nextLight = waitForNextDelta();
    await site.stepTick(Date.now());
    await nextLight;
    const afterLightDelta = client.getObservation()!;
    expect(afterLightDelta.self?.battery).toBeCloseTo(54.3, 0);
    expect(afterLightDelta.self?.runMode).toBe('blitz');

    // Verify runEvicted updates observation and invokes onRunEvicted
    const evictedDone = new Promise<void>((resolve) => {
      const check = setInterval(() => {
        if (evictedEvents.length > 0) {
          clearInterval(check);
          resolve();
        }
      }, 10);
    });
    site.broadcast({
      type: 'runEvicted',
      vid: v.id,
      reason: 'run_complete',
      pts: 75,
      shipped: 5,
      incidents: 0,
      bestStreak: 3,
      runMode: 'blitz',
    });
    await evictedDone;
    expect(evictedEvents[0]).toMatchObject({ reason: 'run_complete', pts: 75, shipped: 5 });
    expect(client.getObservation()?.evicted?.reason).toBe('run_complete');
    expect(client.getObservation()?.self?.runFinished).toBe(true);

    // Verify site records recentExternalDisconnects array entry on clean socket close
    client.close();
    await new Promise((r) => setTimeout(r, 80));
    await site.flushHeartbeat(Date.now());
    const hbs = await persistence.getHeartbeats();
    expect(hbs[0]?.externalAgentClientIds).not.toContain(reg.agentId);
    const disconnectEntry = hbs[0]?.recentExternalDisconnects?.find((d) => d.id === reg.agentId);
    expect(typeof disconnectEntry?.at).toBe('number');
  });

  it('extracts RET bay and putaway coords, matches buildMap() layout, gates boost safely, and reverses out when boxed in', () => {
    // Parity check: RET bay coords match sim buildMap() across all 4 regional sites
    for (const siteId of ['den-1', 'slc-2', 'phx-3', 'abq-4'] as SiteId[]) {
      const map = buildMap(0, siteId);
      const simRet = map.bays.find((b) => b.id === 'RET')!;
      const [parsed] = extractOrdersFromWire(
        [{ id: 101, state: 'open', slot: { ax: 2, ay: 34, zone: 'A' }, bay: 'RET', value: 15, p0: false }],
        undefined,
        siteId,
      );
      expect(parsed.dropX).toBe(simRet.dropX);
      expect(parsed.dropY).toBe(simRet.y);
    }

    const orders = extractOrdersFromWire(
      [
        {
          id: 102,
          state: 'open',
          slot: { ax: 2, ay: 10, zone: 'A' },
          putaway: { ax: 34, ay: 35 },
          xdockBay: 'E3',
          xdockDue: 5900,
          value: 12,
          p0: false,
        },
      ],
      undefined,
      'slc-2',
    );
    expect(orders[0]).toMatchObject({ id: 102, dropX: 34, dropY: 35, putawayX: 34, putawayY: 35, xdockBay: 'E3' });

    // Charger arrival uses tighter arrivalRadius so forklift actually drives onto the charger tile
    const nearChargerDefault = computeSteeringControls({
      vx: 12.5,
      vy: 39.5,
      angle: Math.PI / 2,
      speedNow: 2,
      targetX: 12,
      targetY: 40,
      stuckTicks: 0,
    });
    expect(nearChargerDefault.controls.up).toBe(false);

    const nearChargerTight = computeSteeringControls({
      vx: 12.5,
      vy: 39.5,
      angle: Math.PI / 2,
      speedNow: 2,
      targetX: 12,
      targetY: 40,
      stuckTicks: 0,
      arrivalRadius: 0.4,
    });
    expect(nearChargerTight.controls.up).toBe(true);

    // Boost safety: clear aligned straight highway leg allows boost, but adjacent/ahead obstacle or standstill forbids it
    const clearHighway = computeSteeringControls({
      vx: 15,
      vy: 12,
      angle: 0,
      speedNow: 4,
      targetX: 40,
      targetY: 12,
      stuckTicks: 0,
    });
    expect(clearHighway.clearAhead).toBe(true);

    const adjacentObstacle = computeSteeringControls({
      vx: 15,
      vy: 12,
      angle: 0,
      speedNow: 4,
      targetX: 40,
      targetY: 12,
      stuckTicks: 0,
      obstacles: [{ x: 15.8, y: 13.1 }],
    });
    expect(adjacentObstacle.clearAhead).toBe(false);

    const standstill = computeSteeringControls({
      vx: 15,
      vy: 12,
      angle: 0,
      speedNow: 0,
      targetX: 40,
      targetY: 12,
      stuckTicks: 0,
    });
    expect(standstill.clearAhead).toBe(false);

    // PilotLoop sends boost: false when an adjacent stationary obstacle is present even if decide() requests boost: true
    const sentInputs: Array<Record<string, unknown>> = [];
    const fakeClient = {
      isConnected: true,
      getObservation: () => ({
        siteId: 'den-1' as SiteId,
        tick: 10,
        phase: 'running' as const,
        tier: 0,
        self: {
          id: 'DRV-01',
          x: 50,
          y: 30,
          angle: 0,
          speedNow: 3.5,
          battery: 90,
          cargoCount: 1,
          inRange: false,
          shipped: 0,
          points: 0,
        },
        otherVehicles: [{ id: 'TU-18', x: 50.9, y: 30.8 }],
        orders: [],
        hazards: [],
        chargers: [],
        dealtCards: [],
        offerCards: [],
        activeCards: [],
        evicted: null,
        stats: { shipped: 0, backlog: 0 },
      }),
      sendInput: (cmd: Record<string, unknown>) => sentInputs.push(cmd),
      interact: () => {},
      keepCards: () => {},
      chooseOrder: () => {},
    };
    const pilot = new PilotLoop(fakeClient as unknown as FreightFloorAgentClient, {
      decide: () => ({ action: 'driveTo', x: 58, y: 30, boost: true }),
      decisionIntervalMs: 200,
      steeringIntervalMs: 50,
    });
    // Trigger one decision + steerStep directly via start/stop
    pilot.start();
    // Run synchronously via private steerStep after initial decision resolves
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        pilot.stop();
        expect(sentInputs.length).toBeGreaterThan(0);
        expect(sentInputs.every((inp) => inp.boost === false)).toBe(true);

        // Stuck-escape reverses without moveAngle when boxed in at a charger
        const reverseEscape = computeSteeringControls({
          vx: 31.5,
          vy: 40.5,
          angle: -Math.PI / 2,
          speedNow: 0,
          targetX: 20,
          targetY: 20,
          stuckTicks: 4,
          obstacles: [{ x: 31.5, y: 39.2 }],
        });
        expect(reverseEscape.inEscape).toBe(true);
        expect(reverseEscape.clearAhead).toBe(false);
        expect(reverseEscape.controls.down).toBe(true);
        expect(reverseEscape.controls.up).toBe(false);
        expect(reverseEscape.controls.moveAngle).toBeUndefined();

        // Close-contact speed cap (finding 2b): obstacle 0.9 tiles ahead at speedNow 1.4 releases `up` and omits `moveAngle`
        const closeSlowCap = computeSteeringControls({
          vx: 20,
          vy: 12,
          angle: 0,
          speedNow: 1.4,
          targetX: 35,
          targetY: 12,
          stuckTicks: 0,
          obstacles: [{ x: 20.9, y: 12 }],
        });
        expect(closeSlowCap.controls.up).toBe(false);
        expect(closeSlowCap.controls.moveAngle).toBeUndefined();
        expect(closeSlowCap.clearAhead).toBe(false);

        // Phase-2 escape also caps speed (omits moveAngle) when a close vehicle is within 1.85 tiles
        const phase2CloseCap = computeSteeringControls({
          vx: 20,
          vy: 12,
          angle: 0,
          speedNow: 1.4,
          targetX: 35,
          targetY: 12,
          stuckTicks: 10,
          obstacles: [{ x: 20.8, y: 12.1 }],
        });
        expect(phase2CloseCap.controls.up).toBe(false);
        expect(phase2CloseCap.controls.moveAngle).toBeUndefined();

        // Stunned state pauses stuckTicks and sends neutral input
        const whileStunned = computeSteeringControls({
          vx: 20,
          vy: 12,
          angle: 0,
          speedNow: 0,
          targetX: 35,
          targetY: 12,
          stuckTicks: 5,
          stunned: true,
        });
        expect(whileStunned.nextStuckTicks).toBe(0);
        expect(whileStunned.controls.up).toBe(false);

        // Hazard directly ahead deflects steering heading and blocks boost
        const withHazard = computeSteeringControls({
          vx: 20,
          vy: 12,
          angle: 0,
          speedNow: 4,
          targetX: 35,
          targetY: 12,
          stuckTicks: 0,
          hazards: [{ x: 21, y: 11.5 }],
        });
        expect(withHazard.clearAhead).toBe(false);
        expect(Math.abs((withHazard.controls.moveAngle ?? 0) - (clearHighway.controls.moveAngle ?? 0))).toBeGreaterThan(0.2);
        resolve();
      }, 120);
    });
  });

  it('supports guest join and Wave 2 methods (chassis, honk, coop, heat, commander, floorAction) with Wave 2 observe() parity', async () => {
    const persistence = new InMemoryPersistenceStore();
    const site = await createSiteServer({
      siteId: 'den-1',
      ticketSecret: TEST_SECRET,
      persistence,
      enableIntervals: false,
      restoreFromPersistence: false,
      subscribeTransfers: false,
      requireProxyAuth: false,
    });
    sites.push(site);
    const siteAddr = await site.app.listen({ port: 0, host: '127.0.0.1' });
    const siteWsUrl = siteAddr.replace(/^http/, 'ws') + '/ws';

    const now = Date.now();
    const lobbyStore = new InMemoryLobbyStore([
      {
        id: 'den-1',
        state: 'live',
        phase: 'running',
        drivers: 0,
        spectators: 0,
        tier: 0,
        shipped: 0,
        maxDrivers: 32,
        wsUrl: siteWsUrl,
        updatedAt: now,
      },
    ]);
    const lobby = await buildLobbyServer({
      store: lobbyStore,
      ticketSecret: TEST_SECRET,
      gaMeasurementId: null,
    });
    lobbies.push(lobby);
    const lobbyAddress = await lobby.listen({ port: 0, host: '127.0.0.1' });

    // 1. Verify extractOrdersFromWire exposes Wave 1/2 trait & freshness
    const [traitOrder] = extractOrdersFromWire(
      [
        {
          id: 501,
          state: 'open',
          slot: { ax: 10, ay: 12, zone: 'A' },
          bay: 'E2',
          value: 25,
          p0: true,
          trait: 'perishable',
          freshness: 0.72,
        },
      ],
      undefined,
      'den-1',
    );
    expect(traitOrder).toMatchObject({ id: 501, trait: 'perishable', freshness: 0.72, p0: true });

    // 2. Connect via standard lobby guest join (no apiKey)
    const echoes: string[] = [];
    const errors: Array<{ code: string; message: string }> = [];
    const waiters = new Set<() => void>();
    const notifyWaiters = () => {
      for (const fn of waiters) fn();
    };
    const waitUntil = (pred: () => boolean, label: string, timeoutMs = 2_000) =>
      new Promise<void>((resolve, reject) => {
        if (pred()) {
          resolve();
          return;
        }
        const check = () => {
          if (pred()) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for ${label}`));
        }, timeoutMs);
        waiters.add(check);
      });

    const client = new FreightFloorAgentClient({
      lobbyUrl: lobbyAddress,
      prefer: 'den-1',
      mode: 'freerange',
      wsUrlOverride: siteWsUrl,
      onMessage: () => notifyWaiters(),
      onCommandEcho: (m) => {
        echoes.push(m.text);
        notifyWaiters();
      },
      onErrorFrame: (e) => {
        errors.push(e);
        notifyWaiters();
      },
    });

    const joined = await client.connect();
    expect(joined.externalAgent).toBeFalsy();
    expect(joined.siteId).toBe('den-1');

    // Set chassis & honk
    client.setChassis('reach');
    client.honk();
    await waitUntil(() => client.observe()?.self?.chassis === 'reach', 'chassis=reach');
    expect(client.observe()?.self?.chassis).toBe('reach');

    // Start Co-Op wave and observe coopWave state
    client.startCoopWave();
    await waitUntil(() => client.observe()?.coopWave?.active === true, 'coopWave.active');
    const coopObs = client.observe();
    expect(coopObs?.coopWave?.active).toBe(true);
    expect(coopObs?.coopWave?.wave).toBe(1);

    // Join, start, and leave a Blitz Heat room
    client.joinHeatRoom('TEST42');
    await waitUntil(() => client.observe()?.heatRoom?.roomCode === 'TEST42', 'heatRoom=TEST42');
    expect(client.observe()?.heatRoom?.roomCode).toBe('TEST42');
    client.startHeatRoom('TEST42');
    await waitUntil(
      () => client.observe()?.heatRoom?.phase !== 'lobby',
      'heatRoom countdown/live',
    );
    client.leaveHeatRoom();
    await waitUntil(() => client.observe()?.heatRoom === null, 'heatRoom=null');
    expect(client.observe()?.heatRoom).toBeNull();

    // Launch Shift Commander 3-truck squad & issue a commanderOrder + floorAction
    client.startCommanderRun([
      { chassis: 'speedster', strategy: 'Sprinter', focusZone: 'A' },
      { chassis: 'reach', strategy: 'Batcher', focusZone: 'B' },
      { chassis: 'counterbalance', strategy: 'Steady', focusBay: 'E2' },
    ]);
    await waitUntil(
      () => client.observe()?.commanderSquad?.active === true,
      'commanderSquad.active',
    );
    const cmdObs = client.observe();
    expect(cmdObs?.commanderSquad?.active).toBe(true);
    expect(cmdObs?.commanderSquad?.squadVids).toHaveLength(3);

    const firstVid = cmdObs!.commanderSquad!.squadVids[0]!;
    client.commanderOrder(firstVid, { priority: 'p0_first', focusZones: ['A'] });
    client.floorAction('p0');
    await waitUntil(() => echoes.length > 0, 'commanderOrder echo');
    expect(echoes.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);

    // Active crisis propagates into observe()
    site.world.activeCrisis = {
      kind: 'express_convoy',
      label: 'Express Convoy',
      startedAt: site.world.t,
      endsAt: site.world.t + 120,
      targetBays: ['E1', 'E2'],
      multiplier: 2,
    };
    await site.stepTick(Date.now());
    await waitUntil(
      () => client.observe()?.activeCrisis?.kind === 'express_convoy',
      'activeCrisis=express_convoy',
    );
    expect(client.observe()?.activeCrisis?.kind).toBe('express_convoy');

    client.close();
  });
});
