import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CommanderLeaderboardResponseSchema,
  CoopHallResponseSchema,
  DailyGhostsResponseSchema,
  HeatListResponseSchema,
  HeatRoomResponseSchema,
  verifyTicket,
  WeeklyTrialResponseSchema,
  type HeatRoomState,
} from '@warehouse/protocol';
import { encodeGhost, trialRev, weeklyFeaturedTrialFor } from '@warehouse/sim';
import {
  buildLobbyServer,
  InMemoryLobbyStore,
  publicIdFor,
  trialBoardKey,
  type CommanderBoardStore,
  type CoopHallReadStore,
  type DailyGhostStore,
} from '../src/index.js';

const SECRET = 'test-wave2-lobby-secret-32-chars!!';

function makeValidTrack(samples = 20): string {
  const x: number[] = [];
  const y: number[] = [];
  const a: number[] = [];
  const fork: number[] = [];
  const sway: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < samples; i++) {
    x.push(5 + i * 0.2);
    y.push(8);
    a.push(0);
    fork.push(0.15);
    sway.push(0);
    stack.push(0);
  }
  return encodeGhost({ x, y, a, fork, sway, stack, events: [] });
}

describe('Lobby Wave 2 HTTP Routes & Room Affinity Integration', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.close().catch(() => undefined);
    }
  });

  it('registers Blitz Heat routes, merges live shard state + TTL expiry, and pins roomCode joins to the same shard', async () => {
    let nowMs = Date.UTC(2026, 11, 7, 15, 1, 0);
    const store = new InMemoryLobbyStore([
      { id: 'den-1', state: 'live', phase: 'running', drivers: 12, spectators: 0, tier: 0, shipped: 40, updatedAt: nowMs },
      { id: 'slc-2', state: 'break', phase: 'break', drivers: 0, spectators: 0, tier: 0, shipped: 10, updatedAt: nowMs },
    ]);
    let liveRoomOverride: Partial<HeatRoomState> | null = null;
    const app = await buildLobbyServer({
      store,
      ticketSecret: SECRET,
      now: () => nowMs,
      rateLimitPerMin: 120,
      fetchLiveHeatRoom: async () => liveRoomOverride,
    });
    apps.push(app);

    // Create a private Heat room hosted on slc-2 (currently on break while den-1 has 12 drivers)
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { clientId: 'host-client', siteId: 'slc-2', isPublic: false },
    });
    expect(createRes.statusCode).toBe(201);
    const created = HeatRoomResponseSchema.parse(createRes.json());
    expect(created.room.siteId).toBe('slc-2');
    expect(created.room.isPublic).toBe(false);
    expect(created.room.hostPublicId).toBe(publicIdFor('host-client', SECRET));
    expect(created.joinUrl).toContain(`?room=${created.room.roomCode}`);

    // Lookup room by code (lobby-time fallback when shard has not materialized room yet)
    const getRes = await app.inject({ method: 'GET', url: `/api/heats/${created.room.roomCode}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.headers['cache-control']).toBe('no-store');
    expect(HeatRoomResponseSchema.parse(getRes.json()).room.roomCode).toBe(created.room.roomCode);

    // When shard reports live state (mid-race + host reassignment), GET /api/heats/:code merges it
    const newHostPub = publicIdFor('friend-1', SECRET);
    liveRoomOverride = {
      phase: 'live',
      hostPublicId: newHostPub,
      players: [
        { publicId: newHostPub, name: 'Friend 1', pts: 140, deliveries: 3, rank: 1, finished: false },
      ],
    };
    const liveGetRes = await app.inject({ method: 'GET', url: `/api/heats/${created.room.roomCode}` });
    expect(liveGetRes.statusCode).toBe(200);
    const liveParsed = HeatRoomResponseSchema.parse(liveGetRes.json());
    expect(liveParsed.room.phase).toBe('live');
    expect(liveParsed.room.hostPublicId).toBe(newHostPub);
    expect(liveParsed.room.players).toHaveLength(1);
    liveRoomOverride = null;

    // Unknown room returns 404
    const missRes = await app.inject({ method: 'GET', url: '/api/heats/NOPE99' });
    expect(missRes.statusCode).toBe(404);

    // Create public scheduled heat and list public heats
    const pubRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { clientId: 'pub-client', siteId: 'den-1', isPublic: true },
    });
    expect(pubRes.statusCode).toBe(201);
    const listRes = await app.inject({ method: 'GET', url: '/api/heats' });
    expect(listRes.statusCode).toBe(200);
    const list = HeatListResponseSchema.parse(listRes.json());
    expect(list.rooms).toHaveLength(1);
    expect(list.rooms[0]!.isPublic).toBe(true);

    // Two friends join with roomCode (even preferring den-1!) -> BOTH must route to slc-2 with roomCode in ticket!
    const f1 = await app.inject({
      method: 'POST',
      url: '/api/join',
      payload: { clientId: 'friend-1', prefer: 'den-1', roomCode: created.room.roomCode },
    });
    const f2 = await app.inject({
      method: 'POST',
      url: '/api/join',
      payload: { clientId: 'friend-2', prefer: 'den-1', roomCode: created.room.roomCode.toLowerCase() },
    });
    expect(f1.statusCode).toBe(200);
    expect(f2.statusCode).toBe(200);
    const j1 = f1.json();
    const j2 = f2.json();
    expect(j1.siteId).toBe('slc-2');
    expect(j2.siteId).toBe('slc-2');
    expect(store.wokenSites).toContain('slc-2');

    const t1 = verifyTicket(j1.ticket, SECRET, nowMs);
    const t2 = verifyTicket(j2.ticket, SECRET, nowMs);
    expect(t1.ok && t1.payload.roomCode).toBe(created.room.roomCode);
    expect(t2.ok && t2.payload.roomCode).toBe(created.room.roomCode);
    expect(t1.ok && t1.payload.runMode).toBe('heat');

    // Expired room is pruned and returns 404
    nowMs += 31 * 60 * 1000;
    const expiredRes = await app.inject({ method: 'GET', url: `/api/heats/${created.room.roomCode}` });
    expect(expiredRes.statusCode).toBe(404);
  });

  it('serves GET /api/daily/ghosts by publicId (and clientId), rejects unauthenticated POST /api/daily/ghosts (B1), and surfaces 503 on store error', async () => {
    const nowMs = Date.UTC(2026, 11, 7, 16, 0, 0);
    const store = new InMemoryLobbyStore();
    const app = await buildLobbyServer({
      store,
      ticketSecret: SECRET,
      now: () => nowMs,
      rateLimitPerMin: 120,
    });
    apps.push(app);

    // Empty initially (never fabricates ghosts)
    const emptyRes = await app.inject({ method: 'GET', url: '/api/daily/ghosts?dayKey=2026-12-07' });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.headers['cache-control']).toBe('no-store');
    expect(DailyGhostsResponseSchema.parse(emptyRes.json())).toEqual({
      dayKey: '2026-12-07',
      leader: null,
      myBest: null,
    });

    // B1 regression: unauthenticated POST /api/daily/ghosts MUST be rejected (404) so attackers
    // cannot forge Daily leaderboard scores or #1 ghosts outside authoritative site WS `submitDailyGhost`.
    const trackA = makeValidTrack(25);
    const trackB = makeValidTrack(30);
    const forgedRes = await app.inject({
      method: 'POST',
      url: '/api/daily/ghosts',
      payload: {
        clientId: 'forged-attacker-0001',
        dayKey: '2026-12-07',
        name: 'FORGED',
        score: 999999,
        deliveries: 999,
        track: trackA,
      },
    });
    expect([404, 405]).toContain(forgedRes.statusCode);
    const afterForge = await app.inject({ method: 'GET', url: '/api/daily/ghosts?dayKey=2026-12-07' });
    expect(DailyGhostsResponseSchema.parse(afterForge.json()).leader).toBeNull();

    // Server-authoritative ghost docs (persisted by site WS `submitDailyGhost`) are served cleanly
    const pubA = publicIdFor('daily-a', SECRET);
    const pubB = publicIdFor('daily-b', SECRET);
    await store.dailyGhosts.upsertDailyGhostDoc('2026-12-07', 'daily-a', {
      publicId: pubA,
      name: 'Alpha',
      pts: 420,
      deliveries: 7,
      track: trackA,
      updatedAt: nowMs - 2000,
    });
    await store.dailyGhosts.upsertDailyGhostDoc('2026-12-07', 'daily-b', {
      publicId: pubB,
      name: 'Bravo',
      pts: 290,
      deliveries: 5,
      track: trackB,
      updatedAt: nowMs - 1000,
    });

    // NB #7: Lookup by opaque `publicId` resolves `myBest` without putting raw clientId in URL logs
    const readByPub = await app.inject({
      method: 'GET',
      url: `/api/daily/ghosts?dayKey=2026-12-07&publicId=${encodeURIComponent(pubB)}`,
    });
    expect(readByPub.statusCode).toBe(200);
    expect(readByPub.headers['cache-control']).toBe('no-store');
    const bodyPub = DailyGhostsResponseSchema.parse(readByPub.json());
    expect(bodyPub.leader?.name).toBe('Alpha');
    expect(bodyPub.leader?.score).toBe(420);
    expect(bodyPub.myBest?.name).toBe('Bravo');
    expect(bodyPub.myBest?.publicId).toBe(pubB);

    // Backwards-compatible lookup by `clientId` still works
    const readByCid = await app.inject({
      method: 'GET',
      url: '/api/daily/ghosts?dayKey=2026-12-07&clientId=daily-b',
    });
    expect(readByCid.statusCode).toBe(200);
    expect(DailyGhostsResponseSchema.parse(readByCid.json()).myBest?.publicId).toBe(pubB);

    // Real 503 when dailyGhosts store fails
    const brokenGhostStore: DailyGhostStore = {
      async getDailyGhostDoc() { throw new Error('UNAVAILABLE'); },
      async upsertDailyGhostDoc() { throw new Error('UNAVAILABLE'); },
      async getDailyGhostLeader() { throw new Error('UNAVAILABLE'); },
    };
    const brokenApp = await buildLobbyServer({
      store,
      ticketSecret: SECRET,
      now: () => nowMs,
      dailyGhosts: brokenGhostStore,
    });
    apps.push(brokenApp);
    const errGet = await brokenApp.inject({ method: 'GET', url: '/api/daily/ghosts?dayKey=2026-12-07' });
    expect(errGet.statusCode).toBe(503);
  });

  it('serves GET /api/commander/leaderboard, GET /api/trials/weekly, and GET /api/coop/hall with real 503 error handling', async () => {
    const nowMs = Date.UTC(2026, 11, 7, 17, 0, 0);
    const store = new InMemoryLobbyStore();

    // Seed Commander League
    await store.commanderBoard.recordBestScore('cmd-a', {
      publicId: publicIdFor('cmd-a', SECRET),
      name: 'Chief',
      siteId: 'den-1',
      score: 610,
      deliveries: 24,
      onTime: 24,
      incidents: 0,
      ordersPerHr: 26,
      onTimePct: 100,
      endedAt: nowMs - 5000,
    });
    await store.commanderBoard.recordBestScore('cmd-b', {
      publicId: publicIdFor('cmd-b', SECRET),
      name: 'Vanguard',
      siteId: 'phx-3',
      score: 480,
      deliveries: 18,
      onTime: 16,
      incidents: 1,
      ordersPerHr: 20,
      onTimePct: 88.9,
      endedAt: nowMs - 2000,
    });

    // Seed Weekly Featured Trial run
    const featured = weeklyFeaturedTrialFor(nowMs);
    const board = trialBoardKey(featured.level.id, trialRev(featured.level));
    await store.trialGhosts.submitTrialRun(board, 'trial-ace', {
      publicId: publicIdFor('trial-ace', SECRET),
      name: 'SpeedAce',
      time: 12.4,
      stars: 3,
      strikes: 0,
      track: makeValidTrack(15),
      updatedAt: nowMs - 1000,
    });

    // Seed Co-Op Hall of Fame
    await store.coopHall.saveEntry({
      siteId: 'den-1',
      wave: 4,
      score: 1250,
      delivered: 68,
      players: ['Alice', 'Bob'],
      playerIds: [publicIdFor('a', SECRET), publicIdFor('b', SECRET)],
      mutators: ['turbo_chargers', 'blackout_2x'],
      endedAt: nowMs - 4000,
    });
    await store.coopHall.saveEntry({
      siteId: 'abq-4',
      wave: 2,
      score: 450,
      delivered: 24,
      players: ['Cara'],
      endedAt: nowMs - 3000,
    });

    const app = await buildLobbyServer({
      store,
      ticketSecret: SECRET,
      now: () => nowMs,
    });
    apps.push(app);

    // 1. GET /api/commander/leaderboard
    const cmdRes = await app.inject({ method: 'GET', url: '/api/commander/leaderboard' });
    expect(cmdRes.statusCode).toBe(200);
    expect(cmdRes.headers['cache-control']).toBe('no-store');
    const cmdBody = CommanderLeaderboardResponseSchema.parse(cmdRes.json());
    expect(cmdBody.leaderboard).toHaveLength(2);
    expect(cmdBody.leaderboard[0]!.name).toBe('Chief');
    expect(cmdBody.leaderboard[0]!.rank).toBe(1);

    const cmdPhx = await app.inject({ method: 'GET', url: '/api/commander/leaderboard?siteId=phx-3' });
    expect(CommanderLeaderboardResponseSchema.parse(cmdPhx.json()).leaderboard).toHaveLength(1);

    // 2. GET /api/trials/weekly
    const weeklyRes = await app.inject({ method: 'GET', url: '/api/trials/weekly' });
    expect(weeklyRes.statusCode).toBe(200);
    expect(weeklyRes.headers['cache-control']).toBe('no-store');
    const weeklyBody = WeeklyTrialResponseSchema.parse(weeklyRes.json());
    expect(weeklyBody.weekKey).toBe(featured.weekKey);
    expect(weeklyBody.levelId).toBe(featured.level.id);
    expect(weeklyBody.leaderboard).toHaveLength(1);
    expect(weeklyBody.leaderboard[0]!.name).toBe('SpeedAce');

    // 3. GET /api/coop/hall
    const coopRes = await app.inject({ method: 'GET', url: '/api/coop/hall' });
    expect(coopRes.statusCode).toBe(200);
    expect(coopRes.headers['cache-control']).toBe('no-store');
    const coopBody = CoopHallResponseSchema.parse(coopRes.json());
    expect(coopBody.entries).toHaveLength(2);
    expect(coopBody.entries[0]!.wave).toBe(4);
    expect(coopBody.entries[0]!.rank).toBe(1);

    const coopAbq = await app.inject({ method: 'GET', url: '/api/coop/hall?siteId=abq-4' });
    expect(CoopHallResponseSchema.parse(coopAbq.json()).entries).toHaveLength(1);

    // 4. Real 503 error surfacing on failing stores (never fabricates empty/mock rows)
    const brokenCmd: CommanderBoardStore = {
      async recordBestScore() { throw new Error('DOWN'); },
      async getTopScores() { throw new Error('DOWN'); },
    };
    const brokenCoop: CoopHallReadStore = {
      async listEntries() { throw new Error('DOWN'); },
    };
    const brokenApp = await buildLobbyServer({
      store,
      ticketSecret: SECRET,
      now: () => nowMs,
      commanderBoard: brokenCmd,
      coopHall: brokenCoop,
    });
    apps.push(brokenApp);
    expect((await brokenApp.inject({ method: 'GET', url: '/api/commander/leaderboard' })).statusCode).toBe(503);
    expect((await brokenApp.inject({ method: 'GET', url: '/api/coop/hall' })).statusCode).toBe(503);
  });
});
