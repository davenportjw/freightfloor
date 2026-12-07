import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  DeltaMessageSchema,
  signTicket,
  type CommanderTruckSpec,
  type DeltaMessage,
  type ServerMessage,
} from '@warehouse/protocol';
import {
  COOP_FAILED_TTL_MIN,
  deliver,
  encodeGhost,
  getCommanderRun,
  getCommanderSquadVehicles,
  postOrder,
  worldDayKey,
} from '@warehouse/sim';
import {
  DEFAULT_TICKET_SECRET,
  InMemoryPersistenceStore,
  createSiteServer,
  type BrainModelClient,
  type SiteServerInstance,
} from '../src/index.js';
import { publicIdFor } from '../src/public-id.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pid = (cid: string) => publicIdFor(cid, DEFAULT_TICKET_SECRET);

const BRAIN_STUB: BrainModelClient = {
  async generateDecision() {
    return {
      text: JSON.stringify({
        speed: 1,
        buffer: 2,
        respect: 0.6,
        chargeAt: 20,
        batch: 1,
        note: 'ok',
        reason: 'ok',
      }),
      tokensIn: 1,
      tokensOut: 1,
    };
  },
};

const TRUCKS: CommanderTruckSpec[] = [
  { chassis: 'counterbalance', strategy: 'Steady', focusZone: 'A', focusBay: 'E1' },
  { chassis: 'reach', strategy: 'Batcher', focusZone: 'B' },
  { chassis: 'speedster', strategy: 'Sprinter', focusZone: 'C' },
];

function buildValidGhostTrack(samples = 40): string {
  const x: number[] = [];
  const y: number[] = [];
  const a: number[] = [];
  const fork: number[] = [];
  const sway: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < samples; i++) {
    // Small back-and-forth corridor sweep so x stays inside [0, 128] even at 1200+ samples
    const t = i % 80;
    const posX = t < 40 ? 8 + t * 0.45 : 8 + (80 - t) * 0.45;
    x.push(posX);
    y.push(12 + Math.sin(i * 0.15) * 0.8);
    a.push(Math.sin(i * 0.25) * 1.4);
    fork.push((i % 10) * 0.1);
    sway.push(Math.sin(i * 0.3) * 0.25);
    stack.push(i % 2);
  }
  return encodeGhost({ x, y, a, fork, sway, stack, events: [] });
}

async function waitFor<T>(fn: () => T | undefined | false, timeoutMs = 2500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = fn();
    if (res) return res;
    await sleep(15);
  }
  throw new Error('Timed out waiting for WS message condition');
}

describe('Site Server Wave 2 WS Integration (all 8 messages, deltas, cleanup, persistence, privacy)', () => {
  const servers: SiteServerInstance[] = [];
  const sockets: WebSocket[] = [];

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    for (const s of servers.splice(0)) {
      await s.close().catch(() => undefined);
    }
  });

  async function bootServer(opts?: { persistence?: InMemoryPersistenceStore; evictOnRunComplete?: boolean }) {
    const persistence = opts?.persistence ?? new InMemoryPersistenceStore();
    const server = await createSiteServer({
      siteId: 'den-1',
      seed: 4201,
      initialAgents: 4,
      enableIntervals: false,
      evictOnRunComplete: opts?.evictOnRunComplete ?? true,
      persistence,
      brainClient: BRAIN_STUB,
    });
    servers.push(server);
    const addr = await server.app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = addr.replace(/^http/, 'ws') + '/ws';
    return { server, persistence, wsUrl };
  }

  async function connectClient(
    wsUrl: string,
    clientId: string,
    name: string,
    extra: Partial<Parameters<typeof signTicket>[0]> = {},
  ) {
    const ticket = signTicket(
      {
        clientId,
        name,
        siteId: 'den-1',
        isBot: false,
        exp: Date.now() + 60_000,
        ...extra,
      },
      DEFAULT_TICKET_SECRET,
    );
    const ws = new WebSocket(`${wsUrl}?ticket=${encodeURIComponent(ticket)}`);
    sockets.push(ws);
    const raw: string[] = [];
    const msgs: ServerMessage[] = [];
    ws.on('message', (data) => {
      const s = data.toString('utf8');
      raw.push(s);
      msgs.push(JSON.parse(s) as ServerMessage);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    await waitFor(() => msgs.find((m) => m.type === 'welcome'));
    const send = (payload: Record<string, unknown>) => ws.send(JSON.stringify(payload));
    return { ws, raw, msgs, send };
  }

  it('handles startCoopWave, voteCoopPerk, rate limiting, light deltas, and Co-Op Hall persistence', async () => {
    const { server, persistence, wsUrl } = await bootServer();
    const aliceId = 'raw-secret-coop-alice-001';
    const alice = await connectClient(wsUrl, aliceId, 'Alice');

    // Start Wave 1 -> light delta (NO full `orders` flood!) carries coopWave
    alice.send({ type: 'startCoopWave' });
    const coopDelta = await waitFor(() =>
      alice.msgs.find(
        (m): m is DeltaMessage => m.type === 'delta' && Boolean(m.coopWave?.active),
      ),
    );
    expect(DeltaMessageSchema.parse(coopDelta).coopWave?.wave).toBe(1);
    expect(coopDelta.orders).toBeUndefined(); // Light delta only, never full-state flood!

    // Immediate duplicate triggers rate_limited (>=1s cooldown)
    alice.send({ type: 'startCoopWave' });
    const rateErr = await waitFor(() =>
      alice.msgs.find((m) => m.type === 'error' && m.code === 'rate_limited'),
    );
    expect(rateErr).toBeDefined();

    // Voting outside intermission fails with not_in_intermission
    alice.send({ type: 'voteCoopPerk', mutator: 'turbo_chargers' });
    const notInterm = await waitFor(() =>
      alice.msgs.find((m) => m.type === 'error' && m.code === 'not_in_intermission'),
    );
    expect(notInterm).toBeDefined();

    // Deliver quota pallet to enter intermission
    const cw = server.world.coopWave!;
    cw.quota = 1;
    const v = server.world.vehicles.find((x) => x.ownerClientId === aliceId)!;
    const bay = server.world.map.bays.find((b) => !b.isTransferBay && b.id !== 'RET')!;
    const ord = postOrder(server.world, { bayId: bay.id, force: true })!;
    ord.state = 'picked';
    ord.claimant = v.id;
    ord.pickedAt = server.world.t;
    v.cargo = [ord];
    v.orders = [ord];
    deliver(server.world, v, bay.id);
    expect(server.world.coopWave?.intermissionEndsAt).not.toBeNull();

    // Wait >1s for voteCoopPerk cooldown, then vote for option 0
    await sleep(1050);
    const opt0 = server.world.coopWave!.voteOptions[0]!;
    const beforeLen = alice.msgs.length;
    alice.send({ type: 'voteCoopPerk', mutator: opt0 });
    const votedDelta = await waitFor(() =>
      alice.msgs
        .slice(beforeLen)
        .find((m): m is DeltaMessage => m.type === 'delta' && m.coopWave?.myVote === opt0),
    );
    expect(votedDelta.coopWave?.voteCounts[opt0]).toBe(1);

    // Advance to Wave 2 and let Wave 2 expire -> persists to coopHall
    server.world.t = server.world.coopWave!.intermissionEndsAt!;
    await server.stepTick(Date.now());
    expect(server.world.coopWave?.wave).toBe(2);

    server.world.t = server.world.coopWave!.waveEndsAt + 1;
    await server.stepTick(Date.now());
    expect(server.world.coopWave?.active).toBe(false);
    const failedAt = server.world.coopWave!.failedAt!;

    const hall = await persistence.listCoopHall(10, 'den-1');
    expect(hall.length).toBeGreaterThanOrEqual(1);
    expect(hall[0]!.wave).toBe(1);
    expect(hall[0]!.score).toBeGreaterThan(0);

    // B3: After COOP_FAILED_TTL_MIN, failed coopWave auto-clears and broadcasts `coopWave: null`
    const beforeClearIdx = alice.msgs.length;
    server.world.t = failedAt + COOP_FAILED_TTL_MIN + 0.2;
    await server.stepTick(Date.now());
    expect(server.world.coopWave).toBeUndefined();
    const clearedDelta = await waitFor(() =>
      alice.msgs
        .slice(beforeClearIdx)
        .find((m): m is DeltaMessage => m.type === 'delta' && m.coopWave === null),
    );
    expect(clearedDelta.coopWave).toBeNull();

    // Zero raw clientId leakage on any received WS frame
    for (const frame of alice.raw) {
      expect(frame).not.toContain(aliceId);
    }
  });

  it('handles joinHeatRoom, startHeatRoom, leaveHeatRoom, scoped heatRoom deltas, and disconnect cleanup', async () => {
    const { server, wsUrl } = await bootServer();
    const hostId = 'raw-secret-heat-host-01';
    const guestId = 'raw-secret-heat-guest-02';
    const outsiderId = 'raw-secret-heat-out-03';

    const host = await connectClient(wsUrl, hostId, 'Host');
    // Guest joins with `roomCode` embedded in ticket -> auto-joins after host creates, or joins explicitly
    const guest = await connectClient(wsUrl, guestId, 'Guest');
    const outsider = await connectClient(wsUrl, outsiderId, 'Outsider');

    host.send({ type: 'joinHeatRoom', roomCode: 'K7M4P2' });
    const hostHeat = await waitFor(() =>
      host.msgs.find((m): m is DeltaMessage => m.type === 'delta' && m.heatRoom?.roomCode === 'K7M4P2'),
    );
    expect(DeltaMessageSchema.parse(hostHeat).heatRoom?.hostPublicId).toBe(pid(hostId));
    expect(hostHeat.orders).toBeUndefined(); // Light delta

    guest.send({ type: 'joinHeatRoom', roomCode: 'K7M4P2' });
    const guestHeat = await waitFor(() =>
      guest.msgs.find(
        (m): m is DeltaMessage =>
          m.type === 'delta' &&
          m.heatRoom?.roomCode === 'K7M4P2' &&
          m.heatRoom.players.length === 2,
      ),
    );
    expect(guestHeat.heatRoom?.players.map((p) => p.publicId).sort()).toEqual(
      [pid(hostId), pid(guestId)].sort(),
    );

    // Outsider MUST NOT receive private heat room state
    await server.stepTick(Date.now());
    const outsiderGotRoom = outsider.msgs.some(
      (m) => m.type === 'delta' && m.heatRoom && m.heatRoom.roomCode === 'K7M4P2',
    );
    expect(outsiderGotRoom).toBe(false);

    // Non-host startHeatRoom rejected
    guest.send({ type: 'startHeatRoom', roomCode: 'K7M4P2' });
    const notHostErr = await waitFor(() =>
      guest.msgs.find((m) => m.type === 'error' && m.code === 'not_host'),
    );
    expect(notHostErr).toBeDefined();

    // Host starts heat -> countdown -> live
    host.send({ type: 'startHeatRoom', roomCode: 'K7M4P2' });
    await waitFor(() =>
      host.msgs.find((m) => m.type === 'delta' && m.heatRoom?.phase === 'countdown'),
    );

    // Site HTTP endpoint exposes live Heat room state for Lobby GET /api/heats/:roomCode
    const liveHttp = await server.app.inject({ method: 'GET', url: '/api/heats/K7M4P2' });
    expect(liveHttp.statusCode).toBe(200);
    const liveBody = liveHttp.json() as { ok: boolean; room: { phase: string; players: unknown[]; hostPublicId: string } };
    expect(liveBody.ok).toBe(true);
    expect(liveBody.room.phase).toBe('countdown');
    expect(liveBody.room.players).toHaveLength(2);
    expect(liveBody.room.hostPublicId).toBe(pid(hostId));

    // Guest leaves cleanly via leaveHeatRoom
    guest.send({ type: 'leaveHeatRoom' });
    await waitFor(() =>
      guest.msgs.find((m) => m.type === 'delta' && m.heatRoom === null),
    );
    expect(server.world.heatRooms?.K7M4P2.players).toHaveLength(1);

    // Host disconnects -> private room deleted with zero phantom heat players
    host.ws.close();
    await waitFor(() => !server.world.heatRooms?.K7M4P2);
    expect(server.world.heatRooms?.K7M4P2).toBeUndefined();

    // Zero raw clientId leakage
    for (const c of [host, guest, outsider]) {
      for (const frame of c.raw) {
        expect(frame).not.toContain(hostId);
        expect(frame).not.toContain(guestId);
        expect(frame).not.toContain(outsiderId);
      }
    }
  });

  it('handles startCommanderRun (no double-dipping driver seat), commanderOrder, cap=2, persistence, and disconnect cleanup', async () => {
    const { server, persistence, wsUrl } = await bootServer();
    const c1Id = 'raw-secret-cmd-alpha-01';
    const c2Id = 'raw-secret-cmd-beta-02';
    const c3Id = 'raw-secret-cmd-gamma-03';

    const c1 = await connectClient(wsUrl, c1Id, 'CmdAlpha');
    const c2 = await connectClient(wsUrl, c2Id, 'CmdBeta');
    const c3 = await connectClient(wsUrl, c3Id, 'CmdGamma');

    // c1 starts as an active human driver
    expect(server.world.vehicles.some((v) => v.ownerClientId === c1Id)).toBe(true);

    c1.send({ type: 'startCommanderRun', trucks: TRUCKS });
    const c1SquadDelta = await waitFor(() =>
      c1.msgs.find((m): m is DeltaMessage => m.type === 'delta' && Boolean(m.commanderSquad?.active)),
    );
    expect(DeltaMessageSchema.parse(c1SquadDelta).commanderSquad?.squadVids).toHaveLength(3);
    expect(c1SquadDelta.orders).toBeUndefined(); // Light delta
    // Personal driver vehicle was released (never double-dips human driver slot!)
    expect(server.world.vehicles.some((v) => v.ownerClientId === c1Id)).toBe(false);
    expect(getCommanderSquadVehicles(server.world, c1Id)).toHaveLength(3);

    // Site heartbeat reports active commanderClientIds (and excludes them from driverClientIds)
    // so multi-tab lobby /api/join skips driver-lease allocation for active commanders.
    await waitFor(() =>
      persistence.heartbeats.get('den-1')?.commanderClientIds?.includes(c1Id),
    );
    const hbWhileCommanding = persistence.heartbeats.get('den-1')!;
    expect(hbWhileCommanding.commanderClientIds).toContain(c1Id);
    expect(hbWhileCommanding.driverClientIds).not.toContain(c1Id);

    // Squad vehicles carry public commanderId and isCommanderSquad on deltas (NEVER raw clientId!)
    const squadVid = c1SquadDelta.commanderSquad!.squadVids[0]!;
    expect(squadVid.startsWith('CMD-P1')).toBe(false);
    const squadVDelta = c1SquadDelta.vehicles.find((v) => v.id === squadVid);
    expect(squadVDelta?.isCommanderSquad).toBe(true);
    expect(squadVDelta?.commanderId).toBe(pid(c1Id));

    // B2: Commander isolation regressions
    // 1. Player B (c2) CANNOT hijack Player A's (c1) CMD-* squad truck via takeWheel
    c2.send({ type: 'takeWheel', vid: squadVid });
    await waitFor(() =>
      c2.msgs.find((m) => m.type === 'error' && m.code === 'commander_squad_protected'),
    );
    expect(server.world.vehicles.find((v) => v.id === squadVid)?.human).toBe(false);

    // 2. Active Commander A (c1) CANNOT claim a regular floor truck (FL-01) via takeWheel
    const aiFloorTruck = server.world.vehicles.find((v) => !v.isCommanderSquad && !v.human)!;
    c1.send({ type: 'takeWheel', vid: aiFloorTruck.id });
    await waitFor(() =>
      c1.msgs.find((m) => m.type === 'error' && m.code === 'commander_active'),
    );
    expect(aiFloorTruck.human).toBe(false);
    expect(server.world.vehicles.some((v) => v.ownerClientId === c1Id || v.controlledByClientId === c1Id)).toBe(false);

    // 3. Active Commander A (c1) CANNOT switch into a driving mode via setRunMode
    const c1ErrBefore = c1.msgs.length;
    c1.send({ type: 'setRunMode', mode: 'blitz' });
    await waitFor(() =>
      c1.msgs.slice(c1ErrBefore).find((m) => m.type === 'error' && m.code === 'commander_active'),
    );

    // 4. Active Commander A opening a second driver tab stays spectator (never double-dips driver seat!)
    const c1SecondTab = await connectClient(wsUrl, c1Id, 'CmdAlpha');
    const secondWelcome = c1SecondTab.msgs.find((m) => m.type === 'welcome') as
      | { you?: { role?: string; vid?: string | null } }
      | undefined;
    expect(secondWelcome?.you?.role).toBe('spectator');
    expect(secondWelcome?.you?.vid).toBeNull();
    expect(server.world.vehicles.some((v) => v.ownerClientId === c1Id)).toBe(false);
    c1SecondTab.ws.close();
    await sleep(30);

    // c2 does NOT receive c1's commanderSquad
    await server.stepTick(Date.now());
    expect(c2.msgs.some((m) => m.type === 'delta' && m.commanderSquad?.commanderPublicId === pid(c1Id))).toBe(false);

    // c1 issues valid commanderOrder on own squad truck
    c1.send({
      type: 'commanderOrder',
      vid: squadVid,
      directive: { strategy: 'Opportunist', priority: 'p0_first', summary: 'P0 rush' },
    });
    const echo = await waitFor(() =>
      c1.msgs.find((m) => m.type === 'commandEcho' && m.executed === true),
    );
    expect(echo).toBeDefined();

    // c2 cannot command c1's squad truck
    c2.send({
      type: 'commanderOrder',
      vid: squadVid,
      directive: { strategy: 'Sprinter' },
    });
    await waitFor(() =>
      c2.msgs.find((m) => m.type === 'error' && m.code === 'commander_order_failed'),
    );

    // c2 starts 2nd Commander run -> allowed; c3 tries 3rd -> rejected by MAX_ACTIVE_COMMANDERS_PER_SITE (2)
    c2.send({ type: 'startCommanderRun', trucks: TRUCKS });
    await waitFor(() => getCommanderRun(server.world, c2Id)?.active);

    c3.send({ type: 'startCommanderRun', trucks: TRUCKS });
    const capErr = await waitFor(() =>
      c3.msgs.find((m) => m.type === 'error' && m.code === 'commander_limit_reached'),
    );
    expect(capErr).toBeDefined();
    // c3's driver seat was NOT revoked on rejected start!
    expect(server.world.vehicles.some((v) => v.ownerClientId === c3Id)).toBe(true);

    // c2 disconnects -> cleanupCommanderRun despawns all 3 CMD-* trucks immediately (aborted -> NOT recorded on board)
    c2.ws.close();
    await waitFor(() => getCommanderSquadVehicles(server.world, c2Id).length === 0);
    expect(getCommanderRun(server.world, c2Id)).toBeNull();

    // Record a delivery on c1's squad and finish naturally -> persists to commander_scores
    const c1Truck = getCommanderSquadVehicles(server.world, c1Id)[0]!;
    const bay = server.world.map.bays.find((b) => !b.isTransferBay && b.id !== 'RET')!;
    const o = postOrder(server.world, { bayId: bay.id, force: true })!;
    o.state = 'picked';
    o.claimant = c1Truck.id;
    o.pickedAt = server.world.t;
    c1Truck.cargo = [o];
    c1Truck.orders = [o];
    deliver(server.world, c1Truck, bay.id);

    server.world.t = getCommanderRun(server.world, c1Id)!.runEndsAt + 1;
    await server.stepTick(Date.now());
    expect(getCommanderSquadVehicles(server.world, c1Id)).toHaveLength(0);
    await waitFor(() => {
      const hb = persistence.heartbeats.get('den-1');
      return hb !== undefined && !(hb.commanderClientIds ?? []).includes(c1Id);
    });
    const board = await persistence.getCommanderLeaderboard(10, 'den-1');
    expect(board).toHaveLength(1);
    expect(board[0]!.publicId).toBe(pid(c1Id));
    expect(board[0]!.deliveries).toBe(1);
    expect(board[0]!.score).toBeGreaterThan(0);

    // Zero raw clientId leakage across all wire frames
    for (const c of [c1, c2, c3]) {
      for (const frame of c.raw) {
        expect(frame).not.toContain(c1Id);
        expect(frame).not.toContain(c2Id);
        expect(frame).not.toContain(c3Id);
      }
    }
  });

  it('validates and persists submitDailyGhost over WS (including >4KB track) and rejects invalid dayKey/tracks', async () => {
    const { server, persistence, wsUrl } = await bootServer();
    const driverId = 'raw-secret-daily-driver-01';
    const client = await connectClient(wsUrl, driverId, 'DailyAce', { runMode: 'daily' });

    const todayKey = worldDayKey(server.world);
    const v = server.world.vehicles.find((x) => x.ownerClientId === driverId)!;
    expect(v.runMode).toBe('daily');
    expect(v.dailyKey).toBe(todayKey);
    v.runPts = 320;
    v.runDeliveries = 5;

    // 1. Wrong dayKey rejected
    client.send({
      type: 'submitDailyGhost',
      dayKey: '2025-01-01',
      track: buildValidGhostTrack(10),
    });
    await waitFor(() =>
      client.msgs.find((m) => m.type === 'error' && m.code === 'invalid_daily_run'),
    );

    // 2. Wait >1s cooldown, corrupt track rejected
    await sleep(1050);
    client.send({
      type: 'submitDailyGhost',
      dayKey: todayKey,
      track: '!!!not-a-valid-ghost!!!',
    });
    await waitFor(() =>
      client.msgs.find((m) => m.type === 'error' && m.code === 'invalid_ghost_track'),
    );

    // 3. Wait >1s cooldown, valid >4KB ghost track accepted & persisted cleanly
    await sleep(1050);
    const largeTrack = buildValidGhostTrack(900); // > 4KB to prove submitDailyGhost frame cap works
    expect(largeTrack.length).toBeGreaterThan(4096);
    expect(largeTrack.length).toBeLessThan(24_000);
    client.send({
      type: 'submitDailyGhost',
      dayKey: todayKey,
      track: largeTrack,
    });
    const savedEcho = await waitFor(() =>
      client.msgs.find(
        (m) =>
          m.type === 'commandEcho' &&
          m.executed === true &&
          (m.parsed as { action?: string } | undefined)?.action === 'submitDailyGhost',
      ),
    );
    expect(savedEcho).toBeDefined();
    const stored = persistence.dailyGhosts.get(`${todayKey}/${driverId}`);
    expect(stored).toBeDefined();
    expect(stored?.pts).toBe(320);
    expect(stored?.track).toBe(largeTrack);
    expect(stored?.publicId).toBe(pid(driverId));

    for (const frame of client.raw) {
      expect(frame).not.toContain(driverId);
    }
  });
});
