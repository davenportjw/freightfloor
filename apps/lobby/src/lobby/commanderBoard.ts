/**
 * Shift Commander League persistence & leaderboard (`commander_scores/{clientId}`).
 *
 * Completely isolated from human `players` and BYO `agent` leaderboards.
 * Surfaces real 503/storage errors on failure — never returns fake leaderboard entries.
 */
import type { Firestore } from '@google-cloud/firestore';
import type { FastifyInstance } from 'fastify';
import {
  CommanderLeaderboardEntrySchema,
  CommanderLeaderboardResponseSchema,
  isValidSiteId,
  type CommanderLeaderboardEntry,
  type CommanderLeaderboardResponse,
  type SiteId,
} from '@warehouse/protocol';

export const COMMANDER_SCORES_COLLECTION = 'commander_scores';
export const DEFAULT_COMMANDER_BOARD_LIMIT = 20;
export const MAX_COMMANDER_BOARD_LIMIT = 100;

/** Error surfaced with HTTP 503 semantics when the Commander League store fails. */
export class CommanderBoardError extends Error {
  readonly statusCode = 503;
  readonly code = 'commander_board_unavailable';
  override readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'CommanderBoardError';
    this.cause = cause;
  }
}

export interface RecordCommanderScoreResult {
  improved: boolean;
  best: CommanderLeaderboardEntry;
}

export interface CommanderBoardStore {
  /**
   * Atomically persists `entry` as `clientId`'s best Commander League score if it beats
   * any previously stored score (or creates the doc on first run).
   */
  recordBestScore(
    clientId: string,
    entry: CommanderLeaderboardEntry,
  ): Promise<RecordCommanderScoreResult>;

  /**
   * Returns up to `limit` top Commander League scores sorted best-first.
   * Optional `siteId` filters results to a specific regional shard.
   */
  getTopScores(limit: number, siteId?: SiteId): Promise<CommanderLeaderboardEntry[]>;

  /** Optional point lookup for a commander's stored best score. */
  getPlayerScore?(clientId: string): Promise<CommanderLeaderboardEntry | null>;
}

/**
 * Higher score first; ties break by higher ordersPerHr, higher onTimePct,
 * fewer incidents, then earlier endedAt.
 */
export function compareCommanderEntries(
  a: CommanderLeaderboardEntry,
  b: CommanderLeaderboardEntry,
): number {
  return (
    b.score - a.score ||
    b.ordersPerHr - a.ordersPerHr ||
    b.onTimePct - a.onTimePct ||
    (a.incidents ?? 0) - (b.incidents ?? 0) ||
    (a.endedAt ?? 0) - (b.endedAt ?? 0)
  );
}

function stripRank(entry: CommanderLeaderboardEntry): CommanderLeaderboardEntry {
  const { rank: _ignored, ...rest } = entry;
  return { ...rest };
}

function normalizeStoredEntry(data: Record<string, unknown>): CommanderLeaderboardEntry | null {
  const siteRaw = typeof data.siteId === 'string' ? data.siteId : undefined;
  const candidate: Record<string, unknown> = {
    publicId: typeof data.publicId === 'string' ? data.publicId : '',
    name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'Commander',
    score: typeof data.score === 'number' && Number.isFinite(data.score) ? data.score : 0,
    deliveries:
      typeof data.deliveries === 'number' && Number.isFinite(data.deliveries)
        ? Math.max(0, Math.round(data.deliveries))
        : 0,
    ordersPerHr:
      typeof data.ordersPerHr === 'number' && Number.isFinite(data.ordersPerHr)
        ? Math.max(0, data.ordersPerHr)
        : 0,
    onTimePct:
      typeof data.onTimePct === 'number' && Number.isFinite(data.onTimePct)
        ? Math.max(0, Math.min(100, data.onTimePct))
        : 0,
  };
  if (siteRaw && isValidSiteId(siteRaw)) candidate.siteId = siteRaw;
  if (typeof data.onTime === 'number' && Number.isFinite(data.onTime) && data.onTime >= 0) {
    candidate.onTime = Math.round(data.onTime);
  }
  if (
    typeof data.incidents === 'number' &&
    Number.isFinite(data.incidents) &&
    data.incidents >= 0
  ) {
    candidate.incidents = Math.round(data.incidents);
  }
  if (typeof data.endedAt === 'number' && Number.isFinite(data.endedAt) && data.endedAt >= 0) {
    candidate.endedAt = Math.round(data.endedAt);
  }
  const parsed = CommanderLeaderboardEntrySchema.safeParse(candidate);
  return parsed.success ? stripRank(parsed.data) : null;
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_COMMANDER_BOARD_LIMIT;
  return Math.max(1, Math.min(MAX_COMMANDER_BOARD_LIMIT, Math.floor(limit)));
}

function attachRanks(entries: readonly CommanderLeaderboardEntry[]): CommanderLeaderboardEntry[] {
  return entries.map((entry, idx) => ({
    ...stripRank(entry),
    rank: idx + 1,
  }));
}

/**
 * In-memory Commander League board for unit tests and local dev without Firestore.
 * Completely isolated from `MemoryLobbyStore`'s players and agents maps.
 */
export class MemoryCommanderBoardStore implements CommanderBoardStore {
  private readonly docs = new Map<string, CommanderLeaderboardEntry>();

  async recordBestScore(
    clientId: string,
    entry: CommanderLeaderboardEntry,
  ): Promise<RecordCommanderScoreResult> {
    const clean = stripRank(entry);
    const prev = this.docs.get(clientId);
    if (prev && compareCommanderEntries(prev, clean) <= 0) {
      if (prev.name !== clean.name) {
        const updated = { ...prev, name: clean.name };
        this.docs.set(clientId, updated);
        return { improved: false, best: { ...updated } };
      }
      return { improved: false, best: { ...prev } };
    }
    this.docs.set(clientId, clean);
    return { improved: true, best: { ...clean } };
  }

  async getTopScores(limit: number, siteId?: SiteId): Promise<CommanderLeaderboardEntry[]> {
    const safeLimit = clampLimit(limit);
    const all = [...this.docs.values()].filter((row) => !siteId || row.siteId === siteId);
    all.sort(compareCommanderEntries);
    return attachRanks(all.slice(0, safeLimit));
  }

  async getPlayerScore(clientId: string): Promise<CommanderLeaderboardEntry | null> {
    const rec = this.docs.get(clientId);
    return rec ? { ...rec } : null;
  }
}

/**
 * Production Firestore-backed Commander League board storing one best-score doc per player at
 * `commander_scores{SUFFIX}/{clientId}`. Never touches `players` or `agents`.
 */
export class FirestoreCommanderBoardStore implements CommanderBoardStore {
  private readonly colName: (base: string) => string;

  constructor(
    private readonly db: Firestore,
    colName?: (base: string) => string,
  ) {
    const suffix = process.env.SUFFIX || '';
    this.colName = colName ?? ((base: string) => `${base}${suffix}`);
  }

  private col() {
    return this.db.collection(this.colName(COMMANDER_SCORES_COLLECTION));
  }

  async recordBestScore(
    clientId: string,
    entry: CommanderLeaderboardEntry,
  ): Promise<RecordCommanderScoreResult> {
    const clean = stripRank(entry);
    const ref = this.col().doc(clientId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? normalizeStoredEntry((snap.data() ?? {}) as Record<string, unknown>) : null;
      if (prev && compareCommanderEntries(prev, clean) <= 0) {
        if (prev.name !== clean.name) {
          tx.set(ref, { name: clean.name }, { merge: true });
        }
        return { improved: false, best: { ...prev, name: clean.name } };
      }
      tx.set(ref, { ...clean });
      return { improved: true, best: { ...clean } };
    });
  }

  async getTopScores(limit: number, siteId?: SiteId): Promise<CommanderLeaderboardEntry[]> {
    const safeLimit = clampLimit(limit);
    // Single-field ordering avoids composite index requirements; overfetch when filtering by siteId.
    const fetchLimit = siteId ? Math.min(250, Math.max(safeLimit * 4, 40)) : safeLimit;
    const snap = await this.col().orderBy('score', 'desc').limit(fetchLimit).get();
    const rows: CommanderLeaderboardEntry[] = [];
    for (const doc of snap.docs) {
      const parsed = normalizeStoredEntry((doc.data() ?? {}) as Record<string, unknown>);
      if (!parsed) continue;
      if (siteId && parsed.siteId !== siteId) continue;
      rows.push(parsed);
    }
    rows.sort(compareCommanderEntries);
    return attachRanks(rows.slice(0, safeLimit));
  }

  async getPlayerScore(clientId: string): Promise<CommanderLeaderboardEntry | null> {
    const snap = await this.col().doc(clientId).get();
    if (!snap.exists) return null;
    return normalizeStoredEntry((snap.data() ?? {}) as Record<string, unknown>);
  }
}

/**
 * Validates `entry` against `CommanderLeaderboardEntrySchema` and transactionally records
 * `clientId`'s best Shift Commander score in `store`.
 */
export async function recordCommanderScore(
  store: CommanderBoardStore,
  clientId: string,
  entry: CommanderLeaderboardEntry,
): Promise<RecordCommanderScoreResult> {
  const trimmedId = typeof clientId === 'string' ? clientId.trim() : '';
  if (!trimmedId) {
    throw new Error('Invalid clientId for Commander League score.');
  }

  const parsed = CommanderLeaderboardEntrySchema.parse(entry);
  const normalized: CommanderLeaderboardEntry = stripRank({
    ...parsed,
    name: parsed.name.trim() || 'Commander',
    endedAt: parsed.endedAt ?? Date.now(),
  });

  try {
    return await store.recordBestScore(trimmedId, normalized);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CommanderBoardError(`Commander leaderboard write failed: ${msg}`, err);
  }
}

export interface GetCommanderLeaderboardOptions {
  siteId?: SiteId;
  nowMs?: number;
}

/**
 * Fetches the top Shift Commander scores and validates the response against
 * `CommanderLeaderboardResponseSchema`. Surfaces a real 503 `CommanderBoardError` on failure.
 */
export async function getCommanderLeaderboard(
  store: CommanderBoardStore,
  limit = DEFAULT_COMMANDER_BOARD_LIMIT,
  opts: GetCommanderLeaderboardOptions = {},
): Promise<CommanderLeaderboardResponse> {
  const safeLimit = clampLimit(limit);
  let leaderboard: CommanderLeaderboardEntry[];
  try {
    leaderboard = await store.getTopScores(safeLimit, opts.siteId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CommanderBoardError(`Commander leaderboard unavailable: ${msg}`, err);
  }

  const response: CommanderLeaderboardResponse = {
    leaderboard: attachRanks(leaderboard),
    ...(opts.siteId ? { siteId: opts.siteId } : {}),
    updatedAt: Math.max(0, Math.floor(opts.nowMs ?? Date.now())),
  };
  return CommanderLeaderboardResponseSchema.parse(response);
}

export interface CommanderBoardRouteDeps {
  store: CommanderBoardStore;
  nowFn?: () => number;
}

/**
 * Registers `GET /api/commander/leaderboard` for lobby integrator wiring.
 * Returns real HTTP 503 with error details when the underlying store fails.
 */
export function registerCommanderBoardRoutes(
  app: FastifyInstance,
  deps: CommanderBoardRouteDeps,
): void {
  const { store, nowFn = Date.now } = deps;

  app.get('/api/commander/leaderboard', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const rawLimit =
      typeof q.limit === 'string' && q.limit.trim() ? Number.parseInt(q.limit, 10) : DEFAULT_COMMANDER_BOARD_LIMIT;
    const rawSite = typeof q.siteId === 'string' ? q.siteId.trim() : undefined;
    const siteId = rawSite && isValidSiteId(rawSite) ? rawSite : undefined;

    try {
      const body = await getCommanderLeaderboard(store, rawLimit, {
        siteId,
        nowMs: nowFn(),
      });
      reply.header('Cache-Control', 'no-store');
      return body;
    } catch (err) {
      req.log.error({ err }, 'commander leaderboard read failed');
      const status = err instanceof CommanderBoardError ? err.statusCode : 503;
      return reply.code(status).send({
        error: 'commander_board_unavailable',
        message:
          err instanceof Error
            ? err.message
            : 'Commander League leaderboard is unavailable right now.',
      });
    }
  });
}
