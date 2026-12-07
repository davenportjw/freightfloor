import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildLobbyServer, InMemoryLobbyStore } from '@warehouse/lobby';
import { postOrder } from '@warehouse/sim';
import { createSiteServer, InMemoryPersistenceStore, type SiteServerInstance } from '@warehouse/site';
import {
  FreightFloorMcpServer,
  StdioTransport,
  type JsonRpcResponse,
} from '../src/index.js';

const TEST_SECRET = 'test-hmac-secret-key-for-mcp-e2e-2026';

class StdioMcpTestClient {
  private nextId = 1;
  private pending = new Map<number, (resp: JsonRpcResponse) => void>();
  private buf = '';
  public readonly input = new PassThrough();
  public readonly output = new PassThrough();
  public readonly transport: StdioTransport;

  constructor(public readonly server: FreightFloorMcpServer) {
    this.output.setEncoding('utf8');
    this.output.on('data', (chunk: string) => {
      this.buf += chunk;
      while (true) {
        const idx = this.buf.indexOf('\n');
        if (idx === -1) break;
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const resp = JSON.parse(line) as JsonRpcResponse;
        if (typeof resp.id === 'number') {
          const resolver = this.pending.get(resp.id);
          if (resolver) {
            this.pending.delete(resp.id);
            resolver(resp);
          }
        }
      }
    });
    this.transport = new StdioTransport(server, {
      input: this.input,
      output: this.output,
    });
    this.transport.start();
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} (#${id}) timed out`));
      }, 10_000);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      this.input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.input.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const resp = await this.request('tools/call', { name, arguments: args });
    if (resp.error) {
      throw new Error(`JSON-RPC error ${resp.error.code}: ${resp.error.message}`);
    }
    const result = resp.result as { content: Array<{ type: string; text: string }>; isError: boolean };
    const parsed = JSON.parse(result.content[0]!.text) as T & { error?: string };
    if (result.isError) {
      throw new Error(`MCP tool ${name} failed: ${parsed.error ?? result.content[0]!.text}`);
    }
    return parsed;
  }

  async close(): Promise<void> {
    this.transport.stop();
    this.input.end();
    await this.server.close();
  }
}

describe('@warehouse/mcp-server: E2E over JSON-RPC stdio with live site + lobby', () => {
  const lobbies: FastifyInstance[] = [];
  const sites: SiteServerInstance[] = [];
  const clients: StdioMcpTestClient[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()!.close();
    }
    while (sites.length > 0) {
      await sites.pop()!.gracefulShutdown();
    }
    while (lobbies.length > 0) {
      await lobbies.pop()!.close();
    }
  });

  it('plays Driver PilotLoop, Shift Commander squad + clean despawn, Co-Op/Heat, and Floor Trials over real JSON-RPC', async () => {
    // 1. Spin up real local in-memory site + lobby
    const persistence = new InMemoryPersistenceStore();
    const site = await createSiteServer({
      siteId: 'den-1',
      ticketSecret: TEST_SECRET,
      persistence,
      brainClient: {
        async generateDecision() {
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
    const lobbyUrl = await lobby.listen({ port: 0, host: '127.0.0.1' });

    // 2. Connect MCP client over real JSON-RPC stdio framing
    const mcpServer = new FreightFloorMcpServer({ defaultServerUrl: lobbyUrl });
    const rpc = new StdioMcpTestClient(mcpServer);
    clients.push(rpc);

    const init = await rpc.request('initialize', { protocolVersion: '2025-03-26' });
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('freightfloor-mcp');
    rpc.notify('notifications/initialized');

    const toolsList = await rpc.request('tools/list');
    expect((toolsList.result as { tools: unknown[] }).tools.length).toBeGreaterThanOrEqual(22);

    // 3. get_network_status against real lobby
    const net = await rpc.callTool<{ sites: Array<{ id: string; state: string }> }>('get_network_status');
    expect(net.sites.find((s) => s.id === 'den-1')?.state).toBe('live');

    // 4. join_warehouse + observe_floor + set_pilot_goal actually moves forklift on the live site!
    const joined = await rpc.callTool<{
      connected: boolean;
      siteId: string;
      vid: string;
      observation: { self: { x: number; y: number } };
    }>('join_warehouse', {
      siteId: 'den-1',
      mode: 'freerange',
      chassis: 'speedster',
      wsUrlOverride: siteWsUrl,
    });
    expect(joined.connected).toBe(true);
    expect(joined.siteId).toBe('den-1');
    expect(joined.vid).toBeTruthy();

    // Seed realistic warehouse backlog (12 orders so plenty remain open alongside base AI trucks)
    postOrder(site.world, { p0: true });
    for (let i = 0; i < 11; i++) {
      postOrder(site.world);
    }
    await site.stepTick(Date.now());
    for (let i = 0; i < 10; i++) {
      if ((mcpServer.toolbox.session.rawClient?.observe()?.orders.length ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const beforeObs = await rpc.callTool<{
      self: { x: number; y: number; chassis?: string };
      topOrders: Array<{ id: number; pickup: { x: number; y: number } }>;
    }>('observe_floor');
    expect(beforeObs.self).toBeTruthy();
    expect(beforeObs.topOrders.length).toBeGreaterThan(0);

    const startX = beforeObs.self.x;
    const startY = beforeObs.self.y;
    const targetOrder =
      beforeObs.topOrders.find(
        (o) => Math.hypot(o.pickup.x - startX, o.pickup.y - startY) > 4,
      ) ?? beforeObs.topOrders[0]!;
    const goalRes = await rpc.callTool<{ ok: boolean; goal: { action: string } }>('set_pilot_goal', {
      action: 'deliver_order',
      orderId: targetOrder.id,
      boost: true,
    });
    expect(goalRes.ok).toBe(true);
    expect(goalRes.goal.action).toBe('deliver_order');

    // Advance live site ticks while the MCP server's local 10 Hz PilotLoop turns & steers the forklift!
    let distMoved = 0;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      await site.stepTick(Date.now());
      const cur = mcpServer.toolbox.session.rawClient?.observe()?.self;
      if (cur) {
        distMoved = Math.hypot(cur.x - startX, cur.y - startY);
        if (distMoved > 0.5) break;
      }
    }
    const afterObs = await rpc.callTool<{ self: { x: number; y: number } }>('observe_floor');
    distMoved = Math.max(distMoved, Math.hypot(afterObs.self.x - startX, afterObs.self.y - startY));
    expect(distMoved).toBeGreaterThan(0.1);

    // Quick honk + Co-Op + Heat round-trip
    expect((await rpc.callTool<{ ok: boolean }>('honk')).ok).toBe(true);
    const coopRes = await rpc.callTool<{ ok: boolean; coopWave: { active: boolean } }>('start_coop_wave');
    expect(coopRes.ok).toBe(true);
    expect(coopRes.coopWave.active).toBe(true);

    const heatCreate = await rpc.callTool<{ ok: boolean; created: boolean; joined: boolean; roomCode: string }>(
      'create_or_join_heat',
      { create: true, siteId: 'den-1' },
    );
    expect(heatCreate.ok).toBe(true);
    expect(heatCreate.created).toBe(true);
    expect(heatCreate.joined).toBe(true);
    const heatStarted = await rpc.callTool<{ ok: boolean; roomCode: string }>('start_heat', {
      roomCode: heatCreate.roomCode,
    });
    expect(heatStarted.ok).toBe(true);

    // 5. Shift Commander: start_commander_run -> observe_commander_squad -> command_squad_truck -> floor_action -> clean leave_warehouse despawns CMD-* trucks!
    const cmdStart = await rpc.callTool<{
      ok: boolean;
      squad: { active: boolean; squadVids: string[] };
      trucks: Array<{ vid: string; strategy: string }>;
    }>('start_commander_run', {
      trucks: [
        { chassis: 'speedster', strategy: 'Sprinter', focusZone: 'A' },
        { chassis: 'reach', strategy: 'Batcher', focusZone: 'B' },
        { chassis: 'counterbalance', strategy: 'Steady', focusBay: 'E2' },
      ],
    });
    expect(cmdStart.ok).toBe(true);
    expect(cmdStart.squad.active).toBe(true);
    expect(cmdStart.squad.squadVids).toHaveLength(3);
    expect(cmdStart.squad.squadVids.every((v) => v.startsWith('CMD-'))).toBe(true);

    // Confirm CMD-* trucks actually exist in the authoritative site world
    expect(site.world.vehicles.filter((v) => v.isCommanderSquad)).toHaveLength(3);

    await site.stepTick(Date.now());
    const cmdObs = await rpc.callTool<{
      squad: { active: boolean; squadVids: string[]; ordersPerHr: number; onTimePct: number };
      trucks: Array<{ vid: string; battery: number | null; state: string }>;
      bottlenecks: string[];
    }>('observe_commander_squad');
    expect(cmdObs.squad.active).toBe(true);
    expect(cmdObs.trucks).toHaveLength(3);

    const targetVid = cmdObs.squad.squadVids[0]!;
    const orderRes = await rpc.callTool<{ ok: boolean; vid: string; echo: string | null }>(
      'command_squad_truck',
      {
        vid: targetVid,
        strategy: 'Strategist',
        priority: 'p0_first',
        focusZones: ['A', 'B'],
        immediateTask: 'pick_p0',
      },
    );
    expect(orderRes.ok).toBe(true);
    expect(orderRes.vid).toBe(targetVid);
    expect(orderRes.echo).toBeTruthy();

    const floorAct = await rpc.callTool<{ ok: boolean; op: string }>('floor_action', { op: 'p0' });
    expect(floorAct.ok).toBe(true);
    expect(floorAct.op).toBe('p0');

    // Clean leave_warehouse disconnects socket and despawns CMD-* squad trucks!
    const left = await rpc.callTool<{ ok: boolean; wasConnected: boolean }>('leave_warehouse');
    expect(left).toEqual({ ok: true, wasConnected: true });
    for (let i = 0; i < 25; i++) {
      if (site.world.vehicles.filter((v) => v.isCommanderSquad).length === 0) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(site.world.vehicles.filter((v) => v.isCommanderSquad)).toHaveLength(0);

    // 6. Deterministic Floor Trials: simulate_trial_plan clears Trial #1 ('first-lift') with real stars & medal!
    const inspected = await rpc.callTool<{
      id: string;
      pallets: Array<{ index: number; destination: string }>;
    }>('inspect_trial_level', { levelIdOrCode: 'first-lift' });
    expect(inspected.id).toBe('first-lift');

    const sim = await rpc.callTool<{
      cleared: boolean;
      failed: boolean;
      stars: number;
      medal: string;
      strikes: number;
      time: number;
      par: number;
      ghostTrack: string;
    }>('simulate_trial_plan', {
      levelIdOrCode: 'first-lift',
      steps: [
        { action: 'pick', palletIndex: 0 },
        { action: 'drop', bay: inspected.pallets[0]!.destination },
      ],
    });
    expect(sim.cleared).toBe(true);
    expect(sim.failed).toBe(false);
    expect(sim.strikes).toBe(0);
    expect(sim.stars).toBeGreaterThanOrEqual(2);
    expect(['silver', 'gold', 'platinum']).toContain(sim.medal);
    expect(sim.ghostTrack.length).toBeGreaterThan(10);
  });
});
