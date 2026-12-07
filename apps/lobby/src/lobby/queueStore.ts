import { Firestore } from '@google-cloud/firestore';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CoopHallEntrySchema,
  CosmeticLoadoutSchema,
  isValidSiteId,
  QueueStatusSchema,
  SITE_IDS,
  SiteIdSchema,
  type CoopHallEntry,
  type RunMode,
  type SiteId,
  type VisitUpdate,
} from '@warehouse/protocol';
import { generateDriverCallsign, isReservedBotPrefix } from '@warehouse/armor';
import {
  FirestoreTrialGhostStore,
  InMemoryTrialGhostStore,
  type TrialGhostStore,
} from '../trials.js';
import {
  FirestoreCommanderBoardStore,
  MemoryCommanderBoardStore,
  type CommanderBoardStore,
} from './commanderBoard.js';
import {
  FirestoreHeatRoomRegistry,
  HeatRoomRegistry,
  type HeatRoomStore,
} from './heatRooms.js';
import {
  CALLSIGN_LOOKUP_ATTEMPTS,
  HEARTBEAT_STALE_MS,
  MAX_DRIVERS_PER_SITE,
  normalizePpm,
  SEAT_HOLD_MS,
  TOP_PLAYERS_OVERFETCH,
  type AgentKeyRecord,
  type LobbyStore,
  type PlayerIdentityResult,
  type QueueEntry,
  type QueueTxn,
  type ResolvePlayerIdentityParams,
  type StoredDailyScore,
  type StoredPlayerDoc,
  type StoredSiteDoc,
} from './constants.js';
import { resolveTicketSecret } from './security.js';
import { INVALID_RESUME_CODE } from './resumeCodes.js';
import {
  compareDaily,
  computeVisitUpdate,
  FirestoreDailyGhostStore,
  InMemoryDailyGhostStore,
  toStoredDailyScore,
  type DailyGhostStore,
} from './dailyBoard.js';
import {
  buildInternalBackendHeaders,
  httpUrlToWsUrl,
  parseSiteUrlsMap,
  resolveSiteHttpBaseUrl,
} from './wsProxy.js';

/** Shared Co-Op Hall of Fame read/write contract used by Lobby routes (`GET /api/coop/hall`). */
export interface CoopHallReadStore {
  listEntries(opts?: { limit?: number; siteId?: SiteId }): Promise<CoopHallEntry[]>;
  saveEntry?(entry: CoopHallEntry): Promise<CoopHallEntry>;
}

function compareCoopHall(a: CoopHallEntry, b: CoopHallEntry): number {
  if (b.wave !== a.wave) return b.wave - a.wave;
  if (b.score !== a.score) return b.score - a.score;
  if (a.endedAt !== b.endedAt) return a.endedAt - b.endedAt;
  return (a.id ?? '').localeCompare(b.id ?? '');
}

export class MemoryCoopHallReadStore implements CoopHallReadStore {
  private entries: CoopHallEntry[] = [];
  private seq = 0;

  async saveEntry(entry: CoopHallEntry): Promise<CoopHallEntry> {
    const parsed = CoopHallEntrySchema.parse(entry);
    const id = parsed.id ?? `coop-${parsed.siteId}-${parsed.endedAt}-${++this.seq}`;
    const { rank: _ignored, ...clean } = parsed;
    const stored: CoopHallEntry = { ...clean, id };
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx >= 0) this.entries[idx] = stored;
    else this.entries.push(stored);
    this.entries.sort(compareCoopHall);
    if (this.entries.length > 20) this.entries.length = 20;
    const rank = this.entries.findIndex((e) => e.id === id);
    return rank >= 0 ? { ...this.entries[rank]!, rank: rank + 1 } : stored;
  }

  async listEntries(opts: { limit?: number; siteId?: SiteId } = {}): Promise<CoopHallEntry[]> {
    const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? 10)));
    const filtered = opts.siteId
      ? this.entries.filter((e) => e.siteId === opts.siteId)
      : this.entries;
    return filtered
      .slice()
      .sort(compareCoopHall)
      .slice(0, limit)
      .map((e, i) => ({
        ...e,
        players: [...e.players],
        ...(e.playerIds ? { playerIds: [...e.playerIds] } : {}),
        ...(e.mutators ? { mutators: [...e.mutators] } : {}),
        rank: i + 1,
      }));
  }
}

export class FirestoreCoopHallReadStore implements CoopHallReadStore {
  constructor(
    private readonly db: Firestore,
    private readonly colName: (base: string) => string,
  ) {}

  async listEntries(opts: { limit?: number; siteId?: SiteId } = {}): Promise<CoopHallEntry[]> {
    const limit = Math.max(1, Math.min(20, Math.floor(opts.limit ?? 10)));
    const col = this.db.collection(this.colName('coop_hall'));
    const snap = opts.siteId
      ? await col.where('siteId', '==', opts.siteId).get()
      : await col.get();
    const parsed: CoopHallEntry[] = [];
    for (const doc of snap.docs) {
      const raw = doc.data();
      if (!raw) continue;
      const check = CoopHallEntrySchema.safeParse({ ...raw, id: raw.id ?? doc.id });
      if (check.success) parsed.push(check.data);
    }
    return parsed
      .sort(compareCoopHall)
      .slice(0, limit)
      .map((e, i) => ({ ...e, rank: i + 1 }));
  }
}

/** Raised when the shared Firestore queue cannot be read/written; routes surface it as 503. */
export class QueueStoreUnavailableError extends Error {
  readonly code = 'queue_unavailable';
  constructor(
    readonly op: 'read' | 'write' | 'transaction',
    readonly detail: unknown,
  ) {
    super(
      `Firestore queue ${op} failed: ${detail instanceof Error ? detail.message : String(detail)}`,
    );
    this.name = 'QueueStoreUnavailableError';
  }
}

function sortQueueEntries(entries: QueueEntry[]): QueueEntry[] {
  return entries.sort(
    (a, b) => a.enqueuedAt - b.enqueuedAt || a.clientId.localeCompare(b.clientId),
  );
}

/** Firestore rejects `undefined` field values; drop them. */
function toFirestoreQueueEntry(entry: QueueEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Snapshot + buffered-commit queue transaction for single-process stores. Callers must already be
 * serialized in-process (the lobby's `withJoinLock`).
 */
export async function runBufferedQueueTxn<T>(
  read: () => Promise<QueueEntry[]>,
  write: (entry: QueueEntry) => Promise<void>,
  remove: (clientId: string) => Promise<void>,
  fn: (tx: QueueTxn) => Promise<T>,
): Promise<T> {
  const entries = sortQueueEntries((await read()).map((e) => ({ ...e })));
  const ops: Array<{ kind: 'set'; entry: QueueEntry } | { kind: 'delete'; clientId: string }> = [];
  const result = await fn({
    entries,
    set: (entry) => ops.push({ kind: 'set', entry: { ...entry } }),
    delete: (clientId) => ops.push({ kind: 'delete', clientId }),
  });
  for (const op of ops) {
    if (op.kind === 'set') await write(op.entry);
    else await remove(op.clientId);
  }
  return result;
}

/**
 * Production Firestore-backed store for `sites/{id}` and `players/{clientId}`.
 */
export class FirestoreLobbyStore implements LobbyStore {
  private readonly db: Firestore;
  private readonly suffix: string;
  private readonly siteUrls: Partial<Record<SiteId, string>>;
  private readonly pendingDrivers = new Map<SiteId, Map<string, number>>();
  private readonly wokenUntil = new Map<SiteId, number>();
  private readonly localQueue = new Map<string, QueueEntry>();
  readonly trialGhosts: TrialGhostStore;
  readonly dailyGhosts: DailyGhostStore;
  readonly commanderBoard: CommanderBoardStore;
  readonly coopHall: CoopHallReadStore;
  readonly heatRooms: HeatRoomStore;

  constructor(db?: Firestore, siteUrls?: Partial<Record<SiteId, string>>) {
    this.suffix = process.env.SUFFIX || '';
    this.siteUrls = siteUrls ?? parseSiteUrlsMap();
    this.db =
      db ??
      new Firestore({
        projectId:
          process.env.GOOGLE_CLOUD_PROJECT ||
          process.env.GCP_PROJECT_ID ||
          process.env.GCP_PROJECT ||
          'davenporter-freightfloor',
        databaseId: process.env.FIRESTORE_DATABASE_ID || '(default)',
      });
    this.trialGhosts = new FirestoreTrialGhostStore(this.db, (base) => this.colName(base));
    this.dailyGhosts = new FirestoreDailyGhostStore(this.db, (base) => this.colName(base));
    this.commanderBoard = new FirestoreCommanderBoardStore(this.db, (base) => this.colName(base));
    this.coopHall = new FirestoreCoopHallReadStore(this.db, (base) => this.colName(base));
    this.heatRooms = new FirestoreHeatRoomRegistry(this.db, {
      colName: (base) => this.colName(base),
    });
  }

  async getPlayerName(clientId: string): Promise<string | null> {
    const snap = await this.db.collection(this.colName('players')).doc(clientId).get();
    const data = snap.exists ? (snap.data() ?? {}) : {};
    return typeof data.name === 'string' && data.name && !data.isBot ? data.name : null;
  }

  async getPlayerProfile(clientId: string): Promise<StoredPlayerDoc | null> {
    const snap = await this.db.collection(this.colName('players')).doc(clientId).get();
    if (!snap.exists) return null;
    const data = snap.data() ?? {};
    const nonNeg = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
    const deliveries = nonNeg(data.totalDeliveries) ?? nonNeg(data.deliveries) ?? 0;
    const points =
      nonNeg(data.points) ?? nonNeg(data.lifetimePoints) ?? nonNeg(data.totalScore) ?? 0;
    const lifetimePoints = nonNeg(data.lifetimePoints) ?? nonNeg(data.totalScore) ?? points;
    const siteRaw = String(data.siteId || data.lastSiteId || '');
    const parsedCosmetics = CosmeticLoadoutSchema.safeParse(data.equippedCosmetics);
    const sitesCompleted = Array.isArray(data.sitesCompleted)
      ? (data.sitesCompleted as unknown[]).filter((s): s is string => typeof s === 'string')
      : undefined;
    return {
      clientId,
      name: typeof data.name === 'string' && data.name ? data.name : 'Driver',
      siteId: isValidSiteId(siteRaw) ? siteRaw : undefined,
      points,
      lifetimePoints,
      ...(nonNeg(data.bestBlitzPts) !== undefined ? { bestBlitzPts: nonNeg(data.bestBlitzPts) } : {}),
      ...(normalizePpm(data.ppm) !== undefined ? { ppm: normalizePpm(data.ppm) } : {}),
      deliveries,
      totalDeliveries: deliveries,
      ...(nonNeg(data.shiftsPlayed) !== undefined ? { shiftsPlayed: nonNeg(data.shiftsPlayed) } : {}),
      ...(nonNeg(data.cleanShifts) !== undefined ? { cleanShifts: nonNeg(data.cleanShifts) } : {}),
      ...(nonNeg(data.bestStreak) !== undefined ? { bestStreak: nonNeg(data.bestStreak) } : {}),
      ...(nonNeg(data.perfectLifts) !== undefined ? { perfectLifts: nonNeg(data.perfectLifts) } : {}),
      ...(nonNeg(data.nearMisses) !== undefined ? { nearMisses: nonNeg(data.nearMisses) } : {}),
      ...(nonNeg(data.crossDocks) !== undefined ? { crossDocks: nonNeg(data.crossDocks) } : {}),
      ...(nonNeg(data.crisesCompleted) !== undefined
        ? { crisesCompleted: nonNeg(data.crisesCompleted) }
        : {}),
      ...(nonNeg(data.trialStars) !== undefined ? { trialStars: nonNeg(data.trialStars) } : {}),
      ...(sitesCompleted ? { sitesCompleted } : {}),
      ...(parsedCosmetics.success ? { equippedCosmetics: parsedCosmetics.data } : {}),
      isBot: Boolean(data.isBot),
    };
  }

  async syncPlayerTrialStars(
    clientId: string,
    trialStars: number,
    nowMs: number = Date.now(),
  ): Promise<void> {
    if (!Number.isFinite(trialStars) || trialStars < 0) return;
    await this.db
      .collection(this.colName('players'))
      .doc(clientId)
      .set({ clientId, trialStars: Math.floor(trialStars), updatedAt: nowMs }, { merge: true });
  }

  private colName(base: string): string {
    return `${base}${this.suffix}`;
  }

  recordAssignment(
    siteId: SiteId,
    clientId: string,
    role: 'driver' | 'spectator',
    nowMs: number,
  ): void {
    for (const map of this.pendingDrivers.values()) {
      map.delete(clientId);
    }
    if (role !== 'driver') return;
    let map = this.pendingDrivers.get(siteId);
    if (!map) {
      map = new Map<string, number>();
      this.pendingDrivers.set(siteId, map);
    }
    map.set(clientId, nowMs);
  }

  async getSites(nowMs: number = Date.now()): Promise<StoredSiteDoc[]> {
    const snap = await this.db.collection(this.colName('sites')).get();
    const byId = new Map<SiteId, StoredSiteDoc>();

    snap.forEach((doc) => {
      const data = doc.data();
      const id = String(data.id || data.siteId || doc.id);
      if (!isValidSiteId(id)) return;
      const updatedAt =
        typeof data.updatedAt === 'number'
          ? data.updatedAt
          : data.updatedAt && typeof data.updatedAt.toMillis === 'function'
            ? data.updatedAt.toMillis()
            : 0;

      const rawDrivers =
        typeof data.drivers === 'number'
          ? data.drivers
          : typeof data.players === 'number'
            ? data.players
            : 0;
      const hasDriverClientIds = Array.isArray(data.driverClientIds);
      const driverClientIds = hasDriverClientIds
        ? (data.driverClientIds as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [];

      const recentExternalDisconnects: Array<{ id: string; at: number }> = [];
      const recentDisconnectById = new Map<string, number>();
      if (Array.isArray(data.recentExternalDisconnects)) {
        for (const item of data.recentExternalDisconnects as unknown[]) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec.id === 'string' && rec.id.length > 0 && typeof rec.at === 'number' && Number.isFinite(rec.at)) {
            recentExternalDisconnects.push({ id: rec.id, at: rec.at });
            recentDisconnectById.set(rec.id, Math.max(recentDisconnectById.get(rec.id) ?? 0, rec.at));
          }
        }
      } else if (data.recentExternalDisconnects && typeof data.recentExternalDisconnects === 'object') {
        for (const [cid, ts] of Object.entries(data.recentExternalDisconnects as Record<string, unknown>)) {
          if (typeof ts === 'number' && Number.isFinite(ts)) {
            recentExternalDisconnects.push({ id: cid, at: ts });
            recentDisconnectById.set(cid, ts);
          }
        }
      }

      const pendingMap = this.pendingDrivers.get(id);
      if (pendingMap) {
        for (const cid of driverClientIds) {
          pendingMap.delete(cid);
        }
        for (const [cid, assignedAt] of pendingMap.entries()) {
          const disconnectedAt = recentDisconnectById.get(cid);
          if (
            nowMs - assignedAt > SEAT_HOLD_MS ||
            (disconnectedAt !== undefined && disconnectedAt >= assignedAt) ||
            (hasDriverClientIds && updatedAt > assignedAt + 2_000)
          ) {
            pendingMap.delete(cid);
          }
        }
      }
      const pendingCount = pendingMap ? pendingMap.size : 0;
      const drivers = hasDriverClientIds
        ? new Set([
            ...driverClientIds,
            ...(pendingMap ? pendingMap.keys() : []),
          ]).size
        : rawDrivers + pendingCount;
      const countedDriverIds = [
        ...new Set([...driverClientIds, ...(pendingMap ? pendingMap.keys() : [])]),
      ];

      const rawWsUrl =
        typeof data.wsUrl === 'string'
          ? data.wsUrl
          : typeof data.url === 'string' && !data.url.includes('localhost')
            ? httpUrlToWsUrl(data.url)
            : undefined;

      const wokenExp = this.wokenUntil.get(id) ?? 0;
      const isRecentlyWoken = wokenExp > nowMs;

      const externalAgentClientIds = Array.isArray(data.externalAgentClientIds)
        ? data.externalAgentClientIds.filter(
            (cid: unknown): cid is string => typeof cid === 'string' && cid.length > 0,
          )
        : [];

      const commanderClientIds = Array.isArray(data.commanderClientIds)
        ? data.commanderClientIds.filter(
            (cid: unknown): cid is string => typeof cid === 'string' && cid.length > 0,
          )
        : [];

      byId.set(id, {
        id,
        state: isRecentlyWoken
          ? 'live'
          : data.state ?? (data.phase === 'break' ? 'break' : 'live'),
        phase: isRecentlyWoken ? 'running' : data.phase,
        drivers,
        driverClientIds: countedDriverIds,
        ...(commanderClientIds.length > 0 ? { commanderClientIds } : {}),
        externalAgentClientIds,
        ...(recentExternalDisconnects.length > 0
          ? { recentExternalDisconnects }
          : {}),
        connectedDriverClientIds: driverClientIds,
        spectators: typeof data.spectators === 'number' ? data.spectators : 0,
        tier: typeof data.tier === 'number' ? data.tier : 0,
        shipped: typeof data.shipped === 'number' ? data.shipped : 0,
        wsUrl: rawWsUrl,
        ...(typeof data.maxDrivers === 'number' && data.maxDrivers > 0
          ? { maxDrivers: data.maxDrivers }
          : {}),
        updatedAt: isRecentlyWoken ? Math.max(updatedAt, nowMs) : updatedAt,
      });
    });

    const configuredUrls = parseSiteUrlsMap();
    for (const id of SITE_IDS) {
      const configuredHttpUrl = configuredUrls[id] ?? this.siteUrls[id];
      if (!configuredHttpUrl) continue;
      const existing = byId.get(id);
      const pendingMap = this.pendingDrivers.get(id);
      if (pendingMap) {
        for (const [cid, assignedAt] of pendingMap.entries()) {
          if (nowMs - assignedAt > SEAT_HOLD_MS) {
            pendingMap.delete(cid);
          }
        }
      }
      const pendingCount = pendingMap ? pendingMap.size : 0;
      const wokenExp = this.wokenUntil.get(id) ?? 0;
      const isRecentlyWoken = wokenExp > nowMs;

      if (!existing || nowMs - existing.updatedAt > HEARTBEAT_STALE_MS) {
        byId.set(id, {
          id,
          state: isRecentlyWoken ? 'live' : 'break',
          phase: isRecentlyWoken ? 'running' : 'break',
          drivers: pendingCount,
          driverClientIds: pendingMap ? [...pendingMap.keys()] : [],
          connectedDriverClientIds: [],
          spectators: 0,
          tier: existing?.tier ?? 0,
          shipped: existing?.shipped ?? 0,
          wsUrl: httpUrlToWsUrl(configuredHttpUrl),
          ...(existing?.maxDrivers !== undefined ? { maxDrivers: existing.maxDrivers } : {}),
          updatedAt: nowMs,
        });
      }
    }

    for (const [id, wokenExp] of this.wokenUntil.entries()) {
      if (wokenExp > nowMs && !byId.has(id)) {
        const pendingMap = this.pendingDrivers.get(id);
        const pendingCount = pendingMap ? pendingMap.size : 0;
        const baseHttpUrl = resolveSiteHttpBaseUrl(id, { ...configuredUrls, ...this.siteUrls });
        byId.set(id, {
          id,
          state: 'live',
          phase: 'running',
          drivers: pendingCount,
          driverClientIds: pendingMap ? [...pendingMap.keys()] : [],
          connectedDriverClientIds: [],
          spectators: 0,
          tier: 0,
          shipped: 0,
          ...(baseHttpUrl ? { wsUrl: httpUrlToWsUrl(baseHttpUrl) } : {}),
          updatedAt: nowMs,
        });
      }
    }

    return Array.from(byId.values());
  }

  async getTopPlayers(limit: number): Promise<StoredPlayerDoc[]> {
    // Ranked server-side on `totalScore` (written by the site's `upsertPlayerStats`); reading
    // an arbitrary 100 docs and sorting client-side both cost 100 reads per call and dropped
    // real leaders once the collection outgrew 100 players. Over-fetch a little so filtering
    // out bots / reserved prefixes still fills `limit`.
    const snap = await this.db
      .collection(this.colName('players'))
      .orderBy('totalScore', 'desc')
      .limit(Math.max(1, limit) + TOP_PLAYERS_OVERFETCH)
      .get();
    const players: StoredPlayerDoc[] = [];
    snap.forEach((doc) => {
      const data = doc.data();
      const clientId = String(data.clientId || doc.id);
      const name = String(data.name || 'Driver');
      const points =
        typeof data.points === 'number'
          ? data.points
          : typeof data.lifetimePoints === 'number'
            ? data.lifetimePoints
            : typeof data.totalScore === 'number'
              ? data.totalScore
              : 0;
      const lifetimePoints =
        typeof data.lifetimePoints === 'number' ? data.lifetimePoints : points;
      const bestBlitzPts =
        typeof data.bestBlitzPts === 'number' ? data.bestBlitzPts : undefined;
      const ppm = normalizePpm(data.ppm);
      const deliveries =
        typeof data.deliveries === 'number'
          ? data.deliveries
          : typeof data.totalDeliveries === 'number'
            ? data.totalDeliveries
            : 0;
      const siteRaw = String(data.siteId || data.lastSiteId || '');
      players.push({
        clientId,
        name,
        siteId: isValidSiteId(siteRaw) ? siteRaw : undefined,
        points,
        lifetimePoints,
        ...(bestBlitzPts !== undefined ? { bestBlitzPts } : {}),
        ...(ppm !== undefined ? { ppm } : {}),
        deliveries,
        isBot: Boolean(data.isBot),
      });
    });
    return players
      .filter((p) => !p.isBot && !isReservedBotPrefix(p.name))
      .sort((a, b) => (b.points ?? 0) - (a.points ?? 0))
      .slice(0, limit);
  }

  async createAgentKey(doc: AgentKeyRecord): Promise<void> {
    await this.db.collection(this.colName('agent_keys')).doc(doc.keyHash).set(doc);
  }

  async lookupAgentKey(keyHash: string): Promise<AgentKeyRecord | null> {
    const snap = await this.db.collection(this.colName('agent_keys')).doc(keyHash).get();
    if (!snap.exists) return null;
    const data = snap.data() as Partial<AgentKeyRecord> | undefined;
    if (!data || typeof data.agentId !== 'string' || typeof data.name !== 'string') return null;
    return {
      keyHash: typeof data.keyHash === 'string' ? data.keyHash : keyHash,
      agentId: data.agentId,
      publicId: typeof data.publicId === 'string' ? data.publicId : '',
      name: data.name,
      ...(typeof data.model === 'string' ? { model: data.model } : {}),
      createdAt: typeof data.createdAt === 'number' ? data.createdAt : 0,
      ...(typeof data.revokedAt === 'number' ? { revokedAt: data.revokedAt } : {}),
    };
  }

  async getTopAgents(limit: number): Promise<StoredPlayerDoc[]> {
    // Dedicated `agent_players{suffix}` collection ranked server-side on `totalScore`
    // (single-field index, never starved by human rows, identical sort key to MemoryLobbyStore).
    const snap = await this.db
      .collection(this.colName('agent_players'))
      .orderBy('totalScore', 'desc')
      .limit(Math.max(1, limit))
      .get();
    const agents: StoredPlayerDoc[] = [];
    snap.forEach((doc) => {
      const data = doc.data();
      const clientId = String(data.clientId || doc.id);
      const name = String(data.name || 'Agent');
      const points =
        typeof data.points === 'number'
          ? data.points
          : typeof data.lifetimePoints === 'number'
            ? data.lifetimePoints
            : typeof data.totalScore === 'number'
              ? data.totalScore
              : 0;
      const lifetimePoints =
        typeof data.lifetimePoints === 'number' ? data.lifetimePoints : points;
      const bestBlitzPts =
        typeof data.bestBlitzPts === 'number' ? data.bestBlitzPts : undefined;
      const ppm = normalizePpm(data.ppm);
      const deliveries =
        typeof data.deliveries === 'number'
          ? data.deliveries
          : typeof data.totalDeliveries === 'number'
            ? data.totalDeliveries
            : 0;
      const siteRaw = String(data.siteId || data.lastSiteId || '');
      agents.push({
        clientId,
        name,
        siteId: isValidSiteId(siteRaw) ? siteRaw : undefined,
        points,
        lifetimePoints,
        ...(bestBlitzPts !== undefined ? { bestBlitzPts } : {}),
        ...(ppm !== undefined ? { ppm } : {}),
        deliveries,
        isBot: true,
        externalAgent: true,
        ...(typeof data.agentModel === 'string' ? { agentModel: data.agentModel } : {}),
      });
    });
    return agents
      .sort((a, b) => (b.points ?? b.lifetimePoints ?? 0) - (a.points ?? a.lifetimePoints ?? 0))
      .slice(0, limit);
  }

  async listCallsigns(_query: string = '', _limit: number = 20): Promise<string[]> {
    // Public callsign enumeration/autocomplete is disabled so players cannot browse or assume another player's identity.
    return [];
  }

  private dailyCol(dayKey: string) {
    return this.db.collection(this.colName('daily')).doc(dayKey).collection('daily_scores');
  }

  async getDailyTop(dayKey: string, limit: number): Promise<{ total: number; top: StoredDailyScore[] }> {
    const col = this.dailyCol(dayKey);
    const [snap, count] = await Promise.all([
      col.orderBy('pts', 'desc').limit(Math.max(1, limit)).get(),
      col.count().get(),
    ]);
    const top = snap.docs.map((d) => toStoredDailyScore(d.data())).sort(compareDaily);
    return { total: count.data().count, top };
  }

  async getDailyEntry(dayKey: string, publicId: string): Promise<{ rank: number; entry: StoredDailyScore } | null> {
    const col = this.dailyCol(dayKey);
    const snap = await col.where('publicId', '==', publicId).limit(1).get();
    const doc = snap.docs[0];
    if (!doc) return null;
    const entry = toStoredDailyScore(doc.data());
    const above = await col.where('pts', '>', entry.pts).count().get();
    return { rank: above.data().count + 1, entry };
  }

  async recordVisit(clientId: string, nowMs: number): Promise<VisitUpdate> {
    const ref = this.db.collection(this.colName('players')).doc(clientId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? (snap.data() ?? {}) : {};
      const update = computeVisitUpdate(
        { firstDay: data.firstSeenDay, lastDay: data.lastSeenDay, activeDays: data.activeDays },
        nowMs,
      );
      if (update.isNewDay) {
        tx.set(
          ref,
          {
            firstSeenDay: update.ledger.firstDay,
            lastSeenDay: update.ledger.lastDay,
            activeDays: update.ledger.activeDays,
          },
          { merge: true },
        );
      }
      return update;
    });
  }

  async resolvePlayerIdentity(params: ResolvePlayerIdentityParams): Promise<PlayerIdentityResult> {
    const col = this.db.collection(this.colName('players'));
    const normalizeBaseName = (name: string) => name.replace(/\s+Run\s+\d+$/i, '').trim().toLowerCase();
    const touch = async (clientId: string, name: string, extra: Record<string, unknown> = {}) => {
      const resumeTokenHash = params.resumeTokenHashFor?.(clientId);
      await col.doc(clientId).set(
        {
          clientId,
          name,
          updatedAt: params.nowMs,
          ...(params.siteId ? { siteId: params.siteId } : {}),
          ...(resumeTokenHash ? { resumeTokenHash } : {}),
          ...extra,
        },
        { merge: true },
      );
    };
    const toIdentity = (id: string, data: Record<string, unknown>) => {
      const name = String(data.name || '');
      return {
        clientId: String(data.clientId || id),
        name,
        isBot: Boolean(data.isBot) || isReservedBotPrefix(name),
      };
    };

    // Resume by secret code: exact hash lookup, never by raw clientId.
    if (params.resumeTokenHash) {
      const snap = await col.where('resumeTokenHash', '==', params.resumeTokenHash).limit(1).get();
      let matched: { clientId: string; name: string; isBot: boolean } | undefined;
      snap.forEach((doc) => {
        if (!matched) matched = toIdentity(doc.id, doc.data());
      });
      if (!matched || matched.isBot || !matched.name) {
        return INVALID_RESUME_CODE;
      }
      await touch(matched.clientId, matched.name);
      return { ok: true, clientId: matched.clientId, name: matched.name };
    }

    const ownSnap = await col.doc(params.clientId).get();
    const own = ownSnap.exists ? toIdentity(params.clientId, ownSnap.data() ?? {}) : undefined;

    // A bare callsign only resumes on the same browser that already owns it; never allow assuming another player.
    if (params.resumeCallsign) {
      const targetCallsign = normalizeBaseName(params.resumeCallsign);
      if (own && !own.isBot && own.name && normalizeBaseName(own.name) === targetCallsign) {
        await touch(own.clientId, own.name);
        return { ok: true, clientId: own.clientId, name: own.name };
      }
      return INVALID_RESUME_CODE;
    }

    if (own && !own.isBot && own.name && own.name !== 'Driver') {
      await touch(own.clientId, own.name);
      return { ok: true, clientId: own.clientId, name: own.name };
    }

    // Point lookups for the deterministic candidate (1 read each) instead of scanning up to
    // 500 player docs per new join. Generated callsigns are lowercase, matching stored names.
    const taken = new Set<string>();
    let assignedName: string | null = null;
    for (let attempt = 0; attempt < CALLSIGN_LOOKUP_ATTEMPTS; attempt++) {
      const candidate = generateDriverCallsign(params.clientId, taken);
      const clash = await col.where('name', '==', candidate).limit(2).get();
      let ownedByOther = false;
      clash.forEach((doc) => {
        if (toIdentity(doc.id, doc.data()).clientId !== params.clientId) ownedByOther = true;
      });
      if (!ownedByOther) {
        assignedName = candidate;
        break;
      }
      taken.add(candidate);
    }
    if (!assignedName) {
      const snap = await col.limit(500).get();
      snap.forEach((doc) => {
        const d = toIdentity(doc.id, doc.data());
        if (d.clientId !== params.clientId && d.name) taken.add(d.name);
      });
      assignedName = generateDriverCallsign(params.clientId, taken);
    }
    await touch(params.clientId, assignedName, { isBot: false });
    return { ok: true, clientId: params.clientId, name: assignedName };
  }

  async wakeSite(siteId: SiteId, nowMs: number = Date.now()): Promise<void> {
    this.wokenUntil.set(siteId, nowMs + 25_000);
    try {
      const col = this.db.collection(this.colName('sites'));
      if (typeof col.doc === 'function') {
        await col.doc(siteId).set(
          {
            id: siteId,
            siteId,
            phase: 'day',
            state: 'live',
            updatedAt: nowMs,
          },
          { merge: true },
        );
      }
    } catch {
      // Ignore Firestore write error if mocked db does not implement doc().set
    }

    const configuredUrls = { ...parseSiteUrlsMap(), ...this.siteUrls };
    const siteHttpUrl = resolveSiteHttpBaseUrl(siteId, configuredUrls);
    if (siteHttpUrl) {
      try {
        const secret = await resolveTicketSecret();
        const headers = await buildInternalBackendHeaders(
          siteId,
          siteHttpUrl,
          secret,
          nowMs,
          { 'content-type': 'application/json' },
        );
        const wakeReq = fetch(`${siteHttpUrl}/internal/wake?site=${encodeURIComponent(siteId)}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ immediate: true, siteId }),
        }).catch(() => {
          // Ignore network errors during wake ping; client WS connection will also wake Cloud Run
        });
        await Promise.race([
          wakeReq,
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 250);
            t.unref?.();
          }),
        ]);
      } catch {
        // Ignore network errors during wake ping; client WS connection will also wake Cloud Run
      }
    }
  }

  async getQueueEntries(): Promise<QueueEntry[]> {
    const col = this.db.collection(this.colName('queue'));
    if (typeof col.get !== 'function') {
      // Minimal DB stubs (unit tests) without a queue collection: instance-local queue.
      return sortQueueEntries(Array.from(this.localQueue.values()).map((e) => ({ ...e })));
    }
    let snap: Awaited<ReturnType<typeof col.get>>;
    try {
      snap = await col.get();
    } catch (err) {
      // Never silently substitute instance-local state for the shared queue (max 2 instances).
      throw new QueueStoreUnavailableError('read', err);
    }
    const out: QueueEntry[] = [];
    snap.forEach((doc) => {
      const d = doc.data() as unknown as QueueEntry;
      if (d && typeof d.clientId === 'string') {
        out.push({ ...d });
      }
    });
    // An empty authoritative queue is returned as-is.
    return sortQueueEntries(out);
  }

  async setQueueEntry(entry: QueueEntry): Promise<void> {
    const col = this.db.collection(this.colName('queue'));
    if (typeof col.doc !== 'function') {
      this.localQueue.set(entry.clientId, { ...entry });
      return;
    }
    try {
      await col.doc(entry.clientId).set(toFirestoreQueueEntry(entry));
    } catch (err) {
      throw new QueueStoreUnavailableError('write', err);
    }
  }

  async deleteQueueEntry(clientId: string): Promise<void> {
    const col = this.db.collection(this.colName('queue'));
    if (typeof col.doc !== 'function') {
      this.localQueue.delete(clientId);
      return;
    }
    try {
      await col.doc(clientId).delete();
    } catch (err) {
      throw new QueueStoreUnavailableError('write', err);
    }
  }

  /**
   * Atomic queue mutation across lobby instances. Reads the allocator ledger doc and the whole
   * queue collection inside a Firestore transaction, runs `fn`, then commits its buffered writes
   * plus a ledger version bump. Because every mutating transaction reads and writes the same
   * ledger doc, concurrent allocations/claims on two instances serialize (the loser retries
   * against fresh data), so one seat can never be leased twice.
   */
  async runQueueTransaction<T>(fn: (tx: QueueTxn) => Promise<T>): Promise<T> {
    const col = this.db.collection(this.colName('queue'));
    if (typeof this.db.runTransaction !== 'function' || typeof col.doc !== 'function') {
      return runBufferedQueueTxn(
        () => this.getQueueEntries(),
        (e) => this.setQueueEntry(e),
        (id) => this.deleteQueueEntry(id),
        fn,
      );
    }
    const ledgerRef = this.db.collection(this.colName('queue_meta')).doc('allocator');
    try {
      return await this.db.runTransaction(async (t) => {
        const ledgerSnap = await t.get(ledgerRef);
        const snap = await t.get(col);
        const entries: QueueEntry[] = [];
        snap.forEach((doc) => {
          const d = doc.data() as unknown as QueueEntry;
          if (d && typeof d.clientId === 'string') entries.push({ ...d });
        });
        const sets = new Map<string, QueueEntry>();
        const deletes = new Set<string>();
        const result = await fn({
          entries: sortQueueEntries(entries),
          set: (e) => {
            deletes.delete(e.clientId);
            sets.set(e.clientId, { ...e });
          },
          delete: (id) => {
            sets.delete(id);
            deletes.add(id);
          },
        });
        if (sets.size > 0 || deletes.size > 0) {
          for (const e of sets.values()) t.set(col.doc(e.clientId), toFirestoreQueueEntry(e));
          for (const id of deletes) t.delete(col.doc(id));
          const prev = Number(ledgerSnap.exists ? ledgerSnap.data()?.version : 0) || 0;
          t.set(ledgerRef, { version: prev + 1, updatedAt: Date.now() });
        }
        return result;
      });
    } catch (err) {
      if (err instanceof QueueStoreUnavailableError) throw err;
      throw new QueueStoreUnavailableError('transaction', err);
    }
  }
}

/**
 * In-memory store implementation for deterministic unit tests and local single-node dev.
 */
export class InMemoryLobbyStore implements LobbyStore {
  private sites = new Map<SiteId, StoredSiteDoc>();
  private players = new Map<string, StoredPlayerDoc>();
  private queue = new Map<string, QueueEntry>();
  public wokenSites: SiteId[] = [];
  /** Daily scores per day key (tests seed them with `setDailyScore`). */
  private daily = new Map<string, StoredDailyScore[]>();
  readonly trialGhosts: TrialGhostStore = new InMemoryTrialGhostStore();
  readonly dailyGhosts: InMemoryDailyGhostStore = new InMemoryDailyGhostStore();
  readonly commanderBoard: MemoryCommanderBoardStore = new MemoryCommanderBoardStore();
  readonly coopHall: MemoryCoopHallReadStore = new MemoryCoopHallReadStore();
  readonly heatRooms: HeatRoomRegistry = new HeatRoomRegistry();

  async getPlayerName(clientId: string): Promise<string | null> {
    const p = this.players.get(clientId);
    return p && p.name && !p.isBot ? p.name : null;
  }

  async getPlayerProfile(clientId: string): Promise<StoredPlayerDoc | null> {
    const p = this.players.get(clientId);
    if (!p) return null;
    const { resumeTokenHash: _omit, ...safeDoc } = p;
    return {
      ...safeDoc,
      ...(safeDoc.sitesCompleted ? { sitesCompleted: [...safeDoc.sitesCompleted] } : {}),
      ...(safeDoc.equippedCosmetics ? { equippedCosmetics: { ...safeDoc.equippedCosmetics } } : {}),
    };
  }

  async syncPlayerTrialStars(
    clientId: string,
    trialStars: number,
    nowMs: number = Date.now(),
  ): Promise<void> {
    if (!Number.isFinite(trialStars) || trialStars < 0) return;
    const existing = this.players.get(clientId);
    const stars = Math.floor(trialStars);
    if (existing) {
      this.players.set(clientId, {
        ...existing,
        trialStars: Math.max(existing.trialStars ?? 0, stars),
        updatedAt: nowMs,
      });
    } else {
      this.players.set(clientId, {
        clientId,
        name: '',
        deliveries: 0,
        trialStars: stars,
        updatedAt: nowMs,
      });
    }
  }

  setDailyScore(dayKey: string, row: StoredDailyScore): void {
    const rows = (this.daily.get(dayKey) ?? []).filter((r) => r.publicId !== row.publicId);
    rows.push({ ...row });
    this.daily.set(dayKey, rows);
  }

  async getDailyTop(dayKey: string, limit: number): Promise<{ total: number; top: StoredDailyScore[] }> {
    const rows = [...(this.daily.get(dayKey) ?? [])].sort(compareDaily);
    return { total: rows.length, top: rows.slice(0, Math.max(1, limit)) };
  }

  async getDailyEntry(dayKey: string, publicId: string): Promise<{ rank: number; entry: StoredDailyScore } | null> {
    const rows = this.daily.get(dayKey) ?? [];
    const entry = rows.find((r) => r.publicId === publicId);
    if (!entry) return null;
    return { rank: rows.filter((r) => r.pts > entry.pts).length + 1, entry: { ...entry } };
  }

  constructor(initialSites?: StoredSiteDoc[], initialPlayers?: StoredPlayerDoc[]) {
    if (initialSites) {
      for (const s of initialSites) {
        this.sites.set(s.id, { ...s });
      }
    }
    if (initialPlayers) {
      for (const p of initialPlayers) {
        this.players.set(p.clientId, { ...p });
      }
    }
  }

  setSite(site: StoredSiteDoc): void {
    this.sites.set(site.id, { ...site });
  }

  setPlayer(player: StoredPlayerDoc): void {
    this.players.set(player.clientId, { ...player });
  }

  async getSites(): Promise<StoredSiteDoc[]> {
    return Array.from(this.sites.values()).map((s) => ({
      ...s,
      ...(s.driverClientIds ? { driverClientIds: [...s.driverClientIds] } : {}),
      ...(s.commanderClientIds ? { commanderClientIds: [...s.commanderClientIds] } : {}),
      ...(s.externalAgentClientIds ? { externalAgentClientIds: [...s.externalAgentClientIds] } : {}),
    }));
  }

  async getTopPlayers(limit: number): Promise<StoredPlayerDoc[]> {
    return Array.from(this.players.values())
      .filter((p) => !p.isBot && !isReservedBotPrefix(p.name))
      .sort((a, b) => (b.points ?? b.lifetimePoints ?? 0) - (a.points ?? a.lifetimePoints ?? 0))
      .slice(0, limit)
      .map((p) => ({
        ...p,
        points: p.points ?? p.lifetimePoints ?? 0,
        lifetimePoints: p.lifetimePoints ?? p.points ?? 0,
      }));
  }

  private readonly agentKeys = new Map<string, AgentKeyRecord>();

  async createAgentKey(doc: AgentKeyRecord): Promise<void> {
    this.agentKeys.set(doc.keyHash, { ...doc });
  }

  async lookupAgentKey(keyHash: string): Promise<AgentKeyRecord | null> {
    const found = this.agentKeys.get(keyHash);
    return found ? { ...found } : null;
  }

  revokeAgentKey(keyHash: string, nowMs: number = Date.now()): void {
    const found = this.agentKeys.get(keyHash);
    if (found) {
      this.agentKeys.set(keyHash, { ...found, revokedAt: nowMs });
    }
  }

  async getTopAgents(limit: number): Promise<StoredPlayerDoc[]> {
    return Array.from(this.players.values())
      .filter((p) => Boolean(p.externalAgent))
      .sort((a, b) => (b.points ?? b.lifetimePoints ?? 0) - (a.points ?? a.lifetimePoints ?? 0))
      .slice(0, limit)
      .map((p) => ({
        ...p,
        points: p.points ?? p.lifetimePoints ?? 0,
        lifetimePoints: p.lifetimePoints ?? p.points ?? 0,
        isBot: true,
        externalAgent: true,
      }));
  }

  async listCallsigns(_query: string = '', _limit: number = 20): Promise<string[]> {
    // Public callsign enumeration/autocomplete is disabled so players cannot browse or assume another player's identity.
    return [];
  }

  async recordVisit(clientId: string, nowMs: number): Promise<VisitUpdate> {
    const p = this.players.get(clientId);
    const update = computeVisitUpdate(
      p ? { firstDay: p.firstSeenDay, lastDay: p.lastSeenDay, activeDays: p.activeDays } : null,
      nowMs,
    );
    if (update.isNewDay) {
      const doc = p ?? { clientId, name: '', deliveries: 0 };
      doc.firstSeenDay = update.ledger.firstDay;
      doc.lastSeenDay = update.ledger.lastDay;
      doc.activeDays = update.ledger.activeDays;
      this.players.set(clientId, doc);
    }
    return update;
  }

  getPlayer(clientId: string): StoredPlayerDoc | undefined {
    const p = this.players.get(clientId);
    return p ? { ...p } : undefined;
  }

  async resolvePlayerIdentity(params: ResolvePlayerIdentityParams): Promise<PlayerIdentityResult> {
    const isHuman = (p: StoredPlayerDoc) => !p.isBot && !isReservedBotPrefix(p.name);
    const normalizeBaseName = (name: string) => name.replace(/\s+Run\s+\d+$/i, '').trim().toLowerCase();
    const touch = (p: StoredPlayerDoc) => {
      p.updatedAt = params.nowMs;
      if (params.siteId) p.siteId = params.siteId;
      const hash = params.resumeTokenHashFor?.(p.clientId);
      if (hash) p.resumeTokenHash = hash;
    };

    // Resume by secret code: exact hash lookup, never by raw clientId.
    if (params.resumeTokenHash) {
      for (const p of this.players.values()) {
        if (p.resumeTokenHash === params.resumeTokenHash && isHuman(p) && p.name) {
          touch(p);
          return { ok: true, clientId: p.clientId, name: p.name };
        }
      }
      return INVALID_RESUME_CODE;
    }

    const own = this.players.get(params.clientId);

    // A bare callsign only resumes on the same browser that already owns it; never allow assuming another player.
    if (params.resumeCallsign) {
      const targetCallsign = normalizeBaseName(params.resumeCallsign);
      if (own && isHuman(own) && own.name && normalizeBaseName(own.name) === targetCallsign) {
        touch(own);
        return { ok: true, clientId: own.clientId, name: own.name };
      }
      return INVALID_RESUME_CODE;
    }

    const existing = own;
    if (existing && !existing.isBot && existing.name && existing.name !== 'Driver') {
      touch(existing);
      return { ok: true, clientId: existing.clientId, name: existing.name };
    }

    const existingNames: string[] = [];
    for (const [cid, p] of this.players.entries()) {
      if (cid !== params.clientId && p.name) {
        existingNames.push(p.name);
      }
    }
    const assignedName = generateDriverCallsign(params.clientId, existingNames);
    const created: StoredPlayerDoc = {
      clientId: params.clientId,
      name: assignedName,
      siteId: params.siteId ?? existing?.siteId,
      points: existing?.points ?? 0,
      lifetimePoints: existing?.lifetimePoints ?? 0,
      deliveries: existing?.deliveries ?? 0,
      isBot: false,
      updatedAt: params.nowMs,
    };
    touch(created);
    this.players.set(params.clientId, created);
    return { ok: true, clientId: params.clientId, name: assignedName };
  }

  async wakeSite(siteId: SiteId, nowMs: number = Date.now()): Promise<void> {
    this.wokenSites.push(siteId);
    const existing = this.sites.get(siteId);
    if (existing) {
      existing.phase = 'running';
      existing.state = 'live';
      existing.updatedAt = nowMs;
    } else {
      this.sites.set(siteId, {
        id: siteId,
        state: 'live',
        phase: 'day',
        drivers: 0,
        spectators: 0,
        tier: 0,
        shipped: 0,
        updatedAt: nowMs,
      });
    }
  }

  async getQueueEntries(): Promise<QueueEntry[]> {
    return Array.from(this.queue.values()).map((e) => ({ ...e }));
  }

  async setQueueEntry(entry: QueueEntry): Promise<void> {
    this.queue.set(entry.clientId, { ...entry });
  }

  async deleteQueueEntry(clientId: string): Promise<void> {
    this.queue.delete(clientId);
  }
}

// ---------------------------------------------------------------------------
// Transactional seat/queue allocator helpers
// ---------------------------------------------------------------------------

export const LobbyQueueStatusSchema = QueueStatusSchema.extend({
  state: z.enum(['none', 'queued', 'ready', 'claimed', 'expired']),
  assignedSiteId: SiteIdSchema.optional(),
  leaseExpiresAt: z.number().int().nonnegative().optional(),
});
export type LobbyQueueStatus = z.infer<typeof LobbyQueueStatusSchema>;

export function reservedSeatsForSite(
  siteId: SiteId,
  entries: QueueEntry[],
  nowMs: number,
  countedDriverIds?: readonly string[],
): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.assignedSiteId !== siteId) continue;
    const live = entry.leaseExpiresAt === undefined || entry.leaseExpiresAt > nowMs;
    if (!live) continue;
    if (entry.state === 'ready') {
      count += 1;
    } else if (
      entry.state === 'claimed' &&
      entry.leaseExpiresAt !== undefined &&
      !countedDriverIds?.includes(entry.clientId)
    ) {
      // Shared seat hold: admitted but not yet reflected in the site heartbeat.
      count += 1;
    }
  }
  return count;
}

export function effectiveDriversForSite(
  site: StoredSiteDoc,
  entries: QueueEntry[],
  nowMs: number,
): number {
  return site.drivers + reservedSeatsForSite(site.id, entries, nowMs, site.driverClientIds);
}

export function applyReservedSeats(
  sites: StoredSiteDoc[],
  entries: QueueEntry[],
  nowMs: number,
): StoredSiteDoc[] {
  return sites.map((s) => {
    const cap = s.maxDrivers ?? MAX_DRIVERS_PER_SITE;
    const eff = Math.min(cap, effectiveDriversForSite(s, entries, nowMs));
    return {
      ...s,
      drivers: eff,
    };
  });
}

export function isExpiredQueueEntry(
  entry: QueueEntry,
  nowMs: number,
  queueHeartbeatTtlMs: number,
): boolean {
  const leaseExpired =
    entry.state === 'ready' &&
    entry.leaseExpiresAt !== undefined &&
    nowMs > entry.leaseExpiresAt;
  const pollExpired =
    entry.state === 'queued' && nowMs - entry.lastPolledAt > queueHeartbeatTtlMs;
  // `claimed` entries are shared seat holds; they live until the site heartbeat lists the
  // driver as connected (released in pruneExpiredQueueEntries) or their hold window lapses.
  const holdExpired =
    entry.state === 'claimed' &&
    (entry.leaseExpiresAt === undefined || nowMs > entry.leaseExpiresAt);
  const terminalState = entry.state === 'expired';
  return leaseExpired || pollExpired || holdExpired || terminalState;
}

export function buildQueueStatusForEntry(
  entry: QueueEntry,
  entries: QueueEntry[],
  activeSiteCount: number,
): LobbyQueueStatus {
  const queuedList = entries
    .filter((e) => e.state === 'queued')
    .sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.clientId.localeCompare(b.clientId));
  const totalQueued = queuedList.length;

  if (entry.state === 'ready' && entry.assignedSiteId) {
    return LobbyQueueStatusSchema.parse({
      state: 'ready',
      position: 0,
      totalQueued,
      estimatedWaitSec: 0,
      assignedSiteId: entry.assignedSiteId,
      claimSiteId: entry.assignedSiteId,
      seatLeaseId: entry.seatLeaseId,
      ...(entry.leaseExpiresAt !== undefined
        ? { leaseExpiresAt: entry.leaseExpiresAt, claimExpiresAt: entry.leaseExpiresAt }
        : {}),
    });
  }

  const idx = queuedList.findIndex((e) => e.clientId === entry.clientId);
  const position = idx >= 0 ? idx + 1 : totalQueued + 1;
  const estimatedWaitSec = Math.max(5, Math.ceil((position * 45) / Math.max(1, activeSiteCount)));
  return LobbyQueueStatusSchema.parse({
    state: 'queued',
    position,
    totalQueued: Math.max(totalQueued, position),
    estimatedWaitSec,
    seatLeaseId: entry.seatLeaseId,
  });
}

export interface EnqueueDriverParams {
  clientId: string;
  name: string;
  isBot: boolean;
  preferredSite?: SiteId;
  mode?: RunMode;
  requeue?: boolean;
  nowMs: number;
  activeSiteCount: number;
}

export interface QueueCoordinator {
  getQueueEntries(): Promise<QueueEntry[]>;
  setQueueEntry(entry: QueueEntry): Promise<void>;
  deleteQueueEntry(clientId: string): Promise<void>;
  queueTxn<T>(fn: (tx: QueueTxn) => Promise<T>): Promise<T>;
  withJoinLock<T>(fn: () => Promise<T>): Promise<T>;
  pruneExpiredQueueEntries(nowMs: number): Promise<QueueEntry[]>;
  claimReadyLease(
    clientIds: string[],
    seatLeaseId: string,
    nowMs: number,
  ): Promise<{ entry: QueueEntry; siteId: SiteId; totalQueued: number } | null>;
  admitDirectDriver(
    site: StoredSiteDoc,
    hold: Omit<QueueEntry, 'state' | 'assignedSiteId' | 'leaseExpiresAt' | 'seatLeaseId'>,
    nowMs: number,
  ): Promise<boolean>;
  touchQueueEntry(
    clientId: string,
    nowMs: number,
    patch?: Partial<Pick<QueueEntry, 'mode'>>,
  ): Promise<QueueEntry | undefined>;
  heartbeatQueuedEntry(clientId: string, nowMs: number): Promise<void>;
  removeFromQueue(clientIds: readonly string[]): Promise<void>;
  enqueueDriver(params: EnqueueDriverParams): Promise<{
    newEntry: QueueEntry;
    initialQueueStatus: LobbyQueueStatus;
  }>;
}

export interface QueueCoordinatorOptions {
  queueHeartbeatTtlMs: number;
}

export function createQueueCoordinator(
  store: LobbyStore,
  opts: QueueCoordinatorOptions,
): QueueCoordinator {
  const { queueHeartbeatTtlMs } = opts;
  // Fallback in-memory queue map if a custom LobbyStore implementation does not provide queue methods
  const fallbackQueue = new Map<string, QueueEntry>();

  async function getQueueEntries(): Promise<QueueEntry[]> {
    if (store.getQueueEntries) {
      return store.getQueueEntries();
    }
    return Array.from(fallbackQueue.values())
      .map((entry) => ({ ...entry }))
      .sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.clientId.localeCompare(b.clientId));
  }

  async function setQueueEntry(entry: QueueEntry): Promise<void> {
    if (store.setQueueEntry) {
      await store.setQueueEntry(entry);
      return;
    }
    fallbackQueue.set(entry.clientId, { ...entry });
  }

  async function deleteQueueEntry(clientId: string): Promise<void> {
    if (store.deleteQueueEntry) {
      await store.deleteQueueEntry(clientId);
      return;
    }
    fallbackQueue.delete(clientId);
  }

  /**
   * Atomic queue mutation: a Firestore transaction when the store supports it (serializes the
   * two lobby instances), otherwise a buffered snapshot serialized in-process by `withJoinLock`.
   */
  function queueTxn<T>(fn: (tx: QueueTxn) => Promise<T>): Promise<T> {
    if (store.runQueueTransaction) {
      return store.runQueueTransaction(fn);
    }
    return runBufferedQueueTxn(getQueueEntries, setQueueEntry, deleteQueueEntry, fn);
  }

  let joinLockChain = Promise.resolve();
  function withJoinLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = joinLockChain.then(fn, fn);
    joinLockChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function pruneExpiredQueueEntries(nowMs: number): Promise<QueueEntry[]> {
    return queueTxn(async (tx) => {
      // Holds whose driver the site heartbeat already lists as connected are released at once;
      // only clients that never show up keep their hold for the full SEAT_HOLD_MS window.
      const hasHolds = tx.entries.some((e) => e.state === 'claimed' && e.assignedSiteId);
      const connectedBySite = new Map<SiteId, { ids: Set<string>; updatedAt: number }>();
      if (hasHolds) {
        for (const s of await store.getSites()) {
          connectedBySite.set(s.id, {
            ids: new Set(s.connectedDriverClientIds ?? s.driverClientIds ?? []),
            updatedAt: s.updatedAt,
          });
        }
      }
      const kept: QueueEntry[] = [];
      for (const entry of tx.entries) {
        const roster = entry.assignedSiteId ? connectedBySite.get(entry.assignedSiteId) : undefined;
        // Only a heartbeat written after the hold was granted proves this admission connected
        // (a lagging roster may still list the player's previous run on the same site).
        const heldSince =
          entry.leaseExpiresAt !== undefined ? entry.leaseExpiresAt - SEAT_HOLD_MS : Infinity;
        const holdConfirmed =
          entry.state === 'claimed' &&
          roster !== undefined &&
          roster.updatedAt >= heldSince &&
          roster.ids.has(entry.clientId);
        if (holdConfirmed || isExpiredQueueEntry(entry, nowMs, queueHeartbeatTtlMs)) {
          tx.delete(entry.clientId);
        } else {
          kept.push(entry);
        }
      }
      return kept;
    });
  }

  /**
   * Atomically consumes a `ready` seat lease. Exactly one caller (across lobby instances) can claim
   * a given lease; `totalQueued` comes from the same authoritative snapshot.
   */
  async function claimReadyLease(
    clientIds: string[],
    seatLeaseId: string,
    nowMs: number,
  ): Promise<{ entry: QueueEntry; siteId: SiteId; totalQueued: number } | null> {
    return queueTxn(async (tx) => {
      const entry = tx.entries.find(
        (e) => clientIds.includes(e.clientId) && e.seatLeaseId === seatLeaseId,
      );
      if (
        !entry ||
        entry.state !== 'ready' ||
        !entry.assignedSiteId ||
        (entry.leaseExpiresAt !== undefined && nowMs > entry.leaseExpiresAt)
      ) {
        return null;
      }
      // Convert the lease into a shared seat hold so the other lobby instance keeps counting this
      // seat until the site heartbeat lists the driver (or the hold window lapses).
      tx.set({ ...entry, state: 'claimed', leaseExpiresAt: nowMs + SEAT_HOLD_MS, lastPolledAt: nowMs });
      const totalQueued = tx.entries.filter(
        (e) => e.state === 'queued' && e.clientId !== entry.clientId,
      ).length;
      return { entry: { ...entry }, siteId: entry.assignedSiteId, totalQueued };
    });
  }

  /**
   * Direct driver admission, decided inside a queue transaction: re-checks against the
   * authoritative queue that nobody is waiting ahead and the site still has a free seat (heartbeat
   * drivers + shared leases/holds), then records a shared seat hold. Returns false if the seat was
   * taken concurrently, in which case the caller enqueues instead.
   */
  async function admitDirectDriver(
    site: StoredSiteDoc,
    hold: Omit<QueueEntry, 'state' | 'assignedSiteId' | 'leaseExpiresAt' | 'seatLeaseId'>,
    nowMs: number,
  ): Promise<boolean> {
    return queueTxn(async (tx) => {
      const others = tx.entries.filter((e) => e.clientId !== hold.clientId);
      if (others.some((e) => e.state === 'queued')) return false;
      const cap = site.maxDrivers ?? MAX_DRIVERS_PER_SITE;
      if (effectiveDriversForSite(site, others, nowMs) >= cap) return false;
      tx.set({
        ...hold,
        state: 'claimed',
        assignedSiteId: site.id,
        leaseExpiresAt: nowMs + SEAT_HOLD_MS,
        seatLeaseId: randomUUID(),
      });
      return true;
    });
  }

  /**
   * Heartbeat/mode update applied to the authoritative entry inside a transaction, so a stale
   * in-memory copy can never overwrite a concurrent `queued -> ready` promotion.
   */
  async function touchQueueEntry(
    clientId: string,
    nowMs: number,
    patch: Partial<Pick<QueueEntry, 'mode'>> = {},
  ): Promise<QueueEntry | undefined> {
    return queueTxn(async (tx) => {
      const entry = tx.entries.find((e) => e.clientId === clientId);
      if (!entry || entry.state === 'claimed') return undefined;
      entry.lastPolledAt = nowMs;
      if (patch.mode !== undefined) entry.mode = patch.mode;
      tx.set(entry);
      return { ...entry };
    });
  }

  async function heartbeatQueuedEntry(clientId: string, nowMs: number): Promise<void> {
    await queueTxn(async (tx) => {
      const existing = tx.entries.find((e) => e.clientId === clientId);
      if (existing && existing.state === 'queued') {
        existing.lastPolledAt = nowMs;
        tx.set(existing);
      }
    });
  }

  async function removeFromQueue(clientIds: readonly string[]): Promise<void> {
    await queueTxn(async (tx) => {
      for (const id of clientIds) {
        tx.delete(id);
      }
    });
  }

  async function enqueueDriver(params: EnqueueDriverParams): Promise<{
    newEntry: QueueEntry;
    initialQueueStatus: LobbyQueueStatus;
  }> {
    return queueTxn(async (tx) => {
      const fresh = tx.entries.find(
        (e) => e.clientId === params.clientId && e.state !== 'claimed',
      );
      const entry: QueueEntry =
        fresh && !params.requeue
          ? {
              ...fresh,
              name: params.name,
              isBot: params.isBot,
              preferredSite: params.preferredSite,
              mode: params.mode,
              lastPolledAt: params.nowMs,
            }
          : {
              clientId: params.clientId,
              name: params.name,
              isBot: params.isBot,
              preferredSite: params.preferredSite,
              mode: params.mode,
              enqueuedAt: params.nowMs,
              lastPolledAt: params.nowMs,
              state: 'queued',
              seatLeaseId: randomUUID(),
            };
      tx.set(entry);
      const after = [...tx.entries.filter((e) => e.clientId !== entry.clientId), entry];
      return {
        newEntry: entry,
        initialQueueStatus: buildQueueStatusForEntry(entry, after, params.activeSiteCount),
      };
    });
  }

  return {
    getQueueEntries,
    setQueueEntry,
    deleteQueueEntry,
    queueTxn,
    withJoinLock,
    pruneExpiredQueueEntries,
    claimReadyLease,
    admitDirectDriver,
    touchQueueEntry,
    heartbeatQueuedEntry,
    removeFromQueue,
    enqueueDriver,
  };
}
