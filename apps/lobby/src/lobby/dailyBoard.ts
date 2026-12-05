import type { FastifyInstance } from 'fastify';
import {
  addDays,
  DAILY_BOARD_LIMIT,
  dailyModifierFor,
  dailyNumber,
  dayKey,
  dayKeyToMs,
  nextVisitLedger,
  type DailyBoardResponse,
  type VisitLedger,
  type VisitUpdate,
} from '@warehouse/protocol';
import {
  DAILY_BOARD_CACHE_TTL_MS,
  TOP_PLAYERS_CACHE_TTL_MS,
  type LobbyStore,
  type StoredDailyScore,
  type StoredPlayerDoc,
} from './constants.js';
import { PUBLIC_ID_PATTERN } from './resumeCodes.js';

export function toStoredDailyScore(data: Record<string, unknown>): StoredDailyScore {
  return {
    publicId: typeof data.publicId === 'string' ? data.publicId : '',
    name: typeof data.name === 'string' && data.name ? data.name : 'Driver',
    pts: typeof data.pts === 'number' ? Math.round(data.pts) : 0,
    tape: typeof data.tape === 'string' ? data.tape.slice(0, 40) : '',
    siteId: typeof data.siteId === 'string' ? data.siteId : '',
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
  };
}

/** Higher score first; ties go to the earlier run. */
export function compareDaily(a: StoredDailyScore, b: StoredDailyScore): number {
  return b.pts - a.pts || a.updatedAt - b.updatedAt;
}

export interface VisitLedgerInput {
  firstDay?: unknown;
  lastDay?: unknown;
  activeDays?: unknown;
}

/** Advances a player's return-visit ledger to the UTC day of `nowMs`. */
export function computeVisitUpdate(existing: VisitLedgerInput | null, nowMs: number): VisitUpdate {
  const prev: Partial<VisitLedger> | null = existing
    ? {
        firstDay: typeof existing.firstDay === 'string' ? existing.firstDay : undefined,
        lastDay: typeof existing.lastDay === 'string' ? existing.lastDay : undefined,
        activeDays: typeof existing.activeDays === 'number' ? existing.activeDays : undefined,
      }
    : null;
  return nextVisitLedger(prev, dayKey(nowMs));
}

/**
 * Return-visit ledger for humans with a persistent identity. Off the response path: a ledger
 * write failure is logged with the real error and never blocks the join.
 */
export function recordHumanVisitAsync(
  store: LobbyStore,
  clientId: string,
  nowMs: number,
  onError?: (err: unknown) => void,
): void {
  if (!store.resolvePlayerIdentity || !store.recordVisit) return;
  store.recordVisit(clientId, nowMs).catch((err: unknown) => {
    onError?.(err);
  });
}

/**
 * Leaderboard cache for `/api/network` (polled by every open lobby page): one ranked Firestore
 * query per TTL window per instance, shared by concurrent callers.
 */
export function createTopPlayersCache(
  store: LobbyStore,
): (nowMs: number) => Promise<StoredPlayerDoc[]> {
  let topPlayersCache: { atMs: number; value: Promise<StoredPlayerDoc[]> } | null = null;
  return (nowMs: number): Promise<StoredPlayerDoc[]> => {
    if (topPlayersCache && nowMs - topPlayersCache.atMs < TOP_PLAYERS_CACHE_TTL_MS) {
      return topPlayersCache.value;
    }
    const value = store.getTopPlayers(10);
    const entry = { atMs: nowMs, value };
    topPlayersCache = entry;
    value.catch(() => {
      if (topPlayersCache === entry) topPlayersCache = null; // never cache a failure
    });
    return value;
  };
}

/** Per-instance TTL cache for the Daily Shift top-N read; failures are never cached. */
export function createDailyTopCache(
  store: LobbyStore,
): (key: string, nowMs: number) => Promise<{ total: number; top: StoredDailyScore[] }> {
  let dailyTopCache: {
    dayKey: string;
    atMs: number;
    value: Promise<{ total: number; top: StoredDailyScore[] }>;
  } | null = null;

  return (key: string, nowMs: number): Promise<{ total: number; top: StoredDailyScore[] }> => {
    if (!store.getDailyTop) return Promise.resolve({ total: 0, top: [] });
    if (
      dailyTopCache &&
      dailyTopCache.dayKey === key &&
      nowMs - dailyTopCache.atMs < DAILY_BOARD_CACHE_TTL_MS
    ) {
      return dailyTopCache.value;
    }
    const value = store.getDailyTop(key, DAILY_BOARD_LIMIT);
    const entry = { dayKey: key, atMs: nowMs, value };
    dailyTopCache = entry;
    value.catch(() => {
      if (dailyTopCache === entry) dailyTopCache = null; // never cache a failure
    });
    return value;
  };
}

export function buildDailyBoardResponse(
  key: string,
  board: { total: number; top: StoredDailyScore[] },
  mine: { rank: number; entry: StoredDailyScore } | null,
): DailyBoardResponse {
  return {
    dayKey: key,
    number: dailyNumber(key),
    modifier: dailyModifierFor(key),
    resetsAt: dayKeyToMs(addDays(key, 1)),
    total: board.total,
    // Competition ranking (ties share a rank), matching `getDailyEntry`'s count-above rank.
    top: board.top.map((r) => ({
      rank: board.top.findIndex((x) => x.pts === r.pts) + 1,
      name: r.name,
      pts: r.pts,
      tape: r.tape,
      siteId: r.siteId,
      publicId: r.publicId,
    })),
    you: mine ? { rank: mine.rank, pts: mine.entry.pts, tape: mine.entry.tape } : null,
  };
}

export interface DailyBoardRouteDeps {
  store: LobbyStore;
  nowFn: () => number;
}

/** Registers `GET /api/daily` (Daily Shift leaderboard: best run per player per UTC day). */
export function registerDailyBoardRoute(app: FastifyInstance, deps: DailyBoardRouteDeps): void {
  const { store, nowFn } = deps;
  const getCachedDailyTop = createDailyTopCache(store);

  app.get('/api/daily', async (req, reply) => {
    const nowMs = nowFn();
    const key = dayKey(nowMs);
    const q = (req.query ?? {}) as Record<string, unknown>;
    const publicId =
      typeof q.publicId === 'string' && PUBLIC_ID_PATTERN.test(q.publicId) ? q.publicId : null;
    try {
      const [board, mine] = await Promise.all([
        getCachedDailyTop(key, nowMs),
        publicId && store.getDailyEntry
          ? store.getDailyEntry(key, publicId)
          : Promise.resolve(null),
      ]);
      const body = buildDailyBoardResponse(key, board, mine);
      reply.header('Cache-Control', 'no-store');
      return body;
    } catch (err) {
      req.log.error({ err }, 'daily board read failed');
      return reply
        .code(503)
        .send({ error: 'daily_unavailable', message: 'Daily leaderboard is unavailable right now.' });
    }
  });
}
