import { Timestamp, type Firestore } from '@google-cloud/firestore';
import type { FastifyInstance } from 'fastify';
import {
  addDays,
  DAILY_BOARD_LIMIT,
  DAILY_SCORE_TTL_DAYS,
  DailyGhostEntrySchema,
  DailyGhostsResponseSchema,
  dailyModifierFor,
  dailyNumber,
  DayKeySchema,
  dayKey,
  dayKeyToMs,
  nextVisitLedger,
  type DailyBoardResponse,
  type DailyGhostEntry,
  type DailyGhostsResponse,
  type VisitLedger,
  type VisitUpdate,
} from '@warehouse/protocol';
import { decodeGhost, type GhostTrack } from '@warehouse/sim';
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

// ============================================================================
// Daily Shift Ghost Track Validation & Persistence (Wave 2 Lane 2B)
//   Storage path: `daily{suffix}/{dayKey}/daily_scores/{clientId}` (`track` field)
// ============================================================================

/** Hard cap on compressed Daily Shift ghost track size (24 KB, matching WS schema). */
export const DAILY_GHOST_MAX_BYTES = 24_000;

/** Upper bound on decoded sample count (covers full 180s shift + grace at 5–10 Hz). */
export const DAILY_GHOST_MAX_SAMPLES = 2_500;

/**
 * Plausible max truck step per recorded sample (tiles).
 * At 5 Hz (0.2s/sample), boosted top speed (~11 tiles/game-min) moves ~2.2 tiles/sample;
 * 3.5 gives generous margin for quantization & wall slides while blocking teleports.
 */
export const DAILY_GHOST_MAX_STEP = 3.5;

/** Generous coordinate envelope covering all warehouse facility tiers. */
const DAILY_GHOST_MAX_COORD = 128;

export type DailyGhostTrackValidation =
  | { ok: true; track: GhostTrack }
  | { ok: false; reason: string };

/**
 * Validate a compressed Daily Shift ghost track using `@warehouse/sim`'s `decodeGhost`
 * plus size and basic trajectory plausibility checks. Rejects oversized (> 24 KB),
 * corrupt, empty, or teleporting tracks.
 */
export function validateDailyGhostTrack(encoded: unknown): DailyGhostTrackValidation {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    return { ok: false, reason: 'empty_track' };
  }
  if (encoded.length > DAILY_GHOST_MAX_BYTES || Buffer.byteLength(encoded, 'utf8') > DAILY_GHOST_MAX_BYTES) {
    return { ok: false, reason: 'track_too_large' };
  }
  let track: GhostTrack;
  try {
    track = decodeGhost(encoded, DAILY_GHOST_MAX_SAMPLES);
  } catch {
    return { ok: false, reason: 'corrupt_track' };
  }
  const n = track.x.length;
  if (n < 2) {
    return { ok: false, reason: 'track_too_short' };
  }
  for (let i = 0; i < n; i++) {
    const x = track.x[i];
    const y = track.y[i];
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      x > DAILY_GHOST_MAX_COORD ||
      y < 0 ||
      y > DAILY_GHOST_MAX_COORD
    ) {
      return { ok: false, reason: 'coord_out_of_bounds' };
    }
    const stack = track.stack[i];
    if (!Number.isFinite(stack) || stack < 0 || stack > 7) {
      return { ok: false, reason: 'bad_stack' };
    }
    if (i > 0) {
      const step = Math.hypot(x - track.x[i - 1], y - track.y[i - 1]);
      if (!Number.isFinite(step) || step > DAILY_GHOST_MAX_STEP) {
        return { ok: false, reason: 'implausible_step' };
      }
    }
  }
  return { ok: true, track };
}

/** Stored `daily/{dayKey}/daily_scores/{clientId}` projection including optional ghost `track`. */
export interface StoredDailyGhostRecord {
  publicId: string;
  name: string;
  pts: number;
  deliveries: number;
  track?: string;
  updatedAt: number;
}

export function toStoredDailyGhostRecord(data: Record<string, unknown>): StoredDailyGhostRecord {
  return {
    publicId: typeof data.publicId === 'string' ? data.publicId : '',
    name: typeof data.name === 'string' && data.name ? data.name : 'Driver',
    pts: typeof data.pts === 'number' && Number.isFinite(data.pts) ? Math.round(data.pts) : 0,
    deliveries:
      typeof data.deliveries === 'number' && Number.isFinite(data.deliveries)
        ? Math.max(0, Math.floor(data.deliveries))
        : 0,
    ...(typeof data.track === 'string' && data.track.length > 0 ? { track: data.track } : {}),
    updatedAt: typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
  };
}

export interface DailyGhostStore {
  /** Read one player's daily score/ghost doc by `clientId` (or `publicId`). */
  getDailyGhostDoc(dayKey: string, clientIdOrPublicId: string): Promise<StoredDailyGhostRecord | null>;
  /**
   * Atomically persist `record` to `daily/{dayKey}/daily_scores/{clientId}` ONLY when
   * `record.pts >= existing.pts` (beats existing or matches existing best).
   */
  upsertDailyGhostDoc(
    dayKey: string,
    clientId: string,
    record: StoredDailyGhostRecord,
  ): Promise<{ saved: boolean; record: StoredDailyGhostRecord }>;
  /** Return the highest-scoring doc for `dayKey` that carries a non-empty `track`, or `null`. */
  getDailyGhostLeader(dayKey: string): Promise<StoredDailyGhostRecord | null>;
}

const DAILY_GHOST_LEADER_SCAN_LIMIT = 25;

/**
 * Firestore-backed Daily Shift ghost store reading & merging the `track` field directly on
 * `daily{suffix}/{dayKey}/daily_scores/{clientId}`. Never fabricates ghosts on read errors.
 */
export class FirestoreDailyGhostStore implements DailyGhostStore {
  constructor(
    private readonly db: Firestore,
    private readonly colName: (base: string) => string = (base) => base,
  ) {}

  private dailyCol(key: string) {
    return this.db.collection(this.colName('daily')).doc(key).collection('daily_scores');
  }

  async getDailyGhostDoc(key: string, clientIdOrPublicId: string): Promise<StoredDailyGhostRecord | null> {
    const col = this.dailyCol(key);
    const direct = await col.doc(clientIdOrPublicId).get();
    if (direct.exists) {
      return toStoredDailyGhostRecord(direct.data() ?? {});
    }
    if (PUBLIC_ID_PATTERN.test(clientIdOrPublicId)) {
      const snap = await col.where('publicId', '==', clientIdOrPublicId).limit(1).get();
      const doc = snap.docs[0];
      return doc ? toStoredDailyGhostRecord(doc.data()) : null;
    }
    return null;
  }

  async upsertDailyGhostDoc(
    key: string,
    clientId: string,
    record: StoredDailyGhostRecord,
  ): Promise<{ saved: boolean; record: StoredDailyGhostRecord }> {
    const ref = this.dailyCol(key).doc(clientId);
    const expireAtMs = dayKeyToMs(addDays(key, DAILY_SCORE_TTL_DAYS));
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? toStoredDailyGhostRecord(snap.data() ?? {}) : null;
      if (prev && record.pts < prev.pts) {
        return { saved: false, record: prev };
      }
      const next: StoredDailyGhostRecord = {
        publicId: record.publicId,
        name: record.name,
        pts: record.pts,
        deliveries: Math.max(record.deliveries, prev && prev.pts === record.pts ? prev.deliveries : 0),
        track: record.track,
        updatedAt: record.updatedAt,
      };
      tx.set(
        ref,
        {
          dayKey: key,
          clientId,
          publicId: next.publicId,
          name: next.name,
          pts: next.pts,
          deliveries: next.deliveries,
          track: next.track,
          updatedAt: next.updatedAt,
          expireAt: Timestamp.fromMillis(expireAtMs),
        },
        { merge: true },
      );
      return { saved: true, record: next };
    });
  }

  async getDailyGhostLeader(key: string): Promise<StoredDailyGhostRecord | null> {
    const snap = await this.dailyCol(key)
      .orderBy('pts', 'desc')
      .limit(DAILY_GHOST_LEADER_SCAN_LIMIT)
      .get();
    const candidates = snap.docs
      .map((d) => toStoredDailyGhostRecord(d.data()))
      .filter((r) => typeof r.track === 'string' && r.track.length > 0)
      .sort((a, b) => b.pts - a.pts || a.updatedAt - b.updatedAt);
    for (const c of candidates) {
      if (c.track && validateDailyGhostTrack(c.track).ok) {
        return c;
      }
    }
    return null;
  }
}

/** In-memory Daily Shift ghost store for tests and local dev without Firestore. */
export class InMemoryDailyGhostStore implements DailyGhostStore {
  private readonly days = new Map<string, Map<string, StoredDailyGhostRecord>>();

  private dayMap(key: string): Map<string, StoredDailyGhostRecord> {
    let m = this.days.get(key);
    if (!m) {
      m = new Map();
      this.days.set(key, m);
    }
    return m;
  }

  /** Seed an existing score doc (e.g. written by a site shard prior to ghost upload). */
  seedScore(key: string, clientId: string, record: StoredDailyGhostRecord): void {
    this.dayMap(key).set(clientId, { ...record });
  }

  async getDailyGhostDoc(key: string, clientIdOrPublicId: string): Promise<StoredDailyGhostRecord | null> {
    const m = this.days.get(key);
    if (!m) return null;
    const direct = m.get(clientIdOrPublicId);
    if (direct) return { ...direct };
    for (const row of m.values()) {
      if (row.publicId === clientIdOrPublicId) return { ...row };
    }
    return null;
  }

  async upsertDailyGhostDoc(
    key: string,
    clientId: string,
    record: StoredDailyGhostRecord,
  ): Promise<{ saved: boolean; record: StoredDailyGhostRecord }> {
    const m = this.dayMap(key);
    const prev = m.get(clientId);
    if (prev && record.pts < prev.pts) {
      return { saved: false, record: { ...prev } };
    }
    const next: StoredDailyGhostRecord = {
      publicId: record.publicId,
      name: record.name,
      pts: record.pts,
      deliveries: Math.max(record.deliveries, prev && prev.pts === record.pts ? prev.deliveries : 0),
      track: record.track,
      updatedAt: record.updatedAt,
    };
    m.set(clientId, next);
    return { saved: true, record: { ...next } };
  }

  async getDailyGhostLeader(key: string): Promise<StoredDailyGhostRecord | null> {
    const m = this.days.get(key);
    if (!m) return null;
    const candidates = [...m.values()]
      .filter((r) => typeof r.track === 'string' && r.track.length > 0)
      .sort((a, b) => b.pts - a.pts || a.updatedAt - b.updatedAt);
    for (const c of candidates) {
      if (c.track && validateDailyGhostTrack(c.track).ok) {
        return { ...c };
      }
    }
    return null;
  }
}

export type SaveDailyGhostOutcome =
  | { ok: true; saved: boolean; entry: DailyGhostEntry }
  | { ok: false; reason: string };

function recordToGhostEntry(rec: StoredDailyGhostRecord | null): DailyGhostEntry | null {
  if (!rec || !rec.track) return null;
  if (!validateDailyGhostTrack(rec.track).ok) return null;
  const parsed = DailyGhostEntrySchema.safeParse({
    publicId: rec.publicId,
    name: rec.name,
    score: rec.pts,
    deliveries: rec.deliveries,
    track: rec.track,
    updatedAt: rec.updatedAt,
  });
  return parsed.success ? parsed.data : null;
}

/**
 * Validate and persist a Daily Shift ghost track for `(dayKey, clientId)`.
 * Rejects malformed day keys, invalid entries, corrupt tracks, or tracks > 24 KB.
 * Only writes/updates the stored track when `entry.score` beats or matches the player's
 * existing best score for `dayKey`.
 */
export async function saveDailyGhostTrack(
  store: DailyGhostStore,
  key: string,
  clientId: string,
  entry: DailyGhostEntry,
): Promise<SaveDailyGhostOutcome> {
  if (!DayKeySchema.safeParse(key).success) {
    return { ok: false, reason: 'invalid_day_key' };
  }
  if (!clientId || !clientId.trim()) {
    return { ok: false, reason: 'invalid_client_id' };
  }
  const parsedEntry = DailyGhostEntrySchema.safeParse(entry);
  if (!parsedEntry.success) {
    return { ok: false, reason: 'invalid_entry' };
  }
  const validTrack = validateDailyGhostTrack(parsedEntry.data.track);
  if (!validTrack.ok) {
    return { ok: false, reason: validTrack.reason };
  }
  const cleanPts = Math.round(parsedEntry.data.score);
  const { saved, record } = await store.upsertDailyGhostDoc(key, clientId.trim(), {
    publicId: parsedEntry.data.publicId,
    name: parsedEntry.data.name,
    pts: cleanPts,
    deliveries: parsedEntry.data.deliveries,
    track: parsedEntry.data.track,
    updatedAt: parsedEntry.data.updatedAt ?? Date.now(),
  });
  const finalEntry: DailyGhostEntry = {
    publicId: record.publicId,
    name: record.name,
    score: record.pts,
    deliveries: record.deliveries,
    track: record.track ?? parsedEntry.data.track,
    updatedAt: record.updatedAt,
  };
  return { ok: true, saved, entry: finalEntry };
}

/**
 * Fetch Today's #1 ghost (`leader`) and the caller's best ghost (`myBest`) for `dayKey`.
 * Never fabricates ghosts: returns `null` for either slot when no valid track exists.
 */
export async function getDailyGhosts(
  store: DailyGhostStore,
  key: string,
  clientId?: string | null,
): Promise<DailyGhostsResponse> {
  const validDayKey = DayKeySchema.parse(key);
  const trimmedClient = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
  const [leaderDoc, myDoc] = await Promise.all([
    store.getDailyGhostLeader(validDayKey),
    trimmedClient ? store.getDailyGhostDoc(validDayKey, trimmedClient) : Promise.resolve(null),
  ]);
  return DailyGhostsResponseSchema.parse({
    dayKey: validDayKey,
    leader: recordToGhostEntry(leaderDoc),
    myBest: recordToGhostEntry(myDoc),
  });
}

export interface DailyGhostRouteDeps {
  ghostStore: DailyGhostStore;
  nowFn: () => number;
}

/** Registers `GET /api/daily/ghosts` returning `{ dayKey, leader, myBest }` without fabricating ghosts. */
export function registerDailyGhostRoutes(app: FastifyInstance, deps: DailyGhostRouteDeps): void {
  app.get('/api/daily/ghosts', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const rawKey = typeof q.dayKey === 'string' ? q.dayKey : dayKey(deps.nowFn());
    if (!DayKeySchema.safeParse(rawKey).success) {
      return reply.code(400).send({ error: 'invalid_day_key', message: 'Invalid dayKey format.' });
    }
    const rawPublicId = typeof q.publicId === 'string' ? q.publicId.trim() : '';
    const lookupKey =
      rawPublicId && PUBLIC_ID_PATTERN.test(rawPublicId)
        ? rawPublicId
        : typeof q.clientId === 'string' && q.clientId.trim()
          ? q.clientId.trim()
          : null;
    try {
      const body = await getDailyGhosts(deps.ghostStore, rawKey, lookupKey);
      reply.header('Cache-Control', 'no-store');
      return body;
    } catch (err) {
      req.log.error({ err }, 'daily ghosts read failed');
      return reply
        .code(503)
        .send({ error: 'daily_ghosts_unavailable', message: 'Daily ghosts are unavailable right now.' });
    }
  });
}
