import { randomUUID } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import {
  CoopHallEntrySchema,
  CoopHallResponseSchema,
  type CoopHallEntry,
  type CoopHallResponse,
  type SiteId,
} from '@warehouse/protocol';

/** Default Firestore collection name for Co-Op Shift Quota Hall of Fame records. */
export const COOP_HALL_COLLECTION = 'coop_hall';

/** Maximum number of top entries retained in the Co-Op Hall of Fame. */
export const COOP_HALL_MAX_ENTRIES = 20;

/** Default number of entries returned by `listCoopHall`. */
export const COOP_HALL_DEFAULT_LIMIT = 10;

export interface ListCoopHallOptions {
  limit?: number;
  siteId?: SiteId;
}

/** Persistence contract for the Co-Op Shift Quota Hall of Fame. */
export interface CoopHallStore {
  /** Persist a validated Co-Op Hall entry and prune storage to at most `maxEntries` (default 20). */
  saveEntry(entry: CoopHallEntry, maxEntries?: number): Promise<CoopHallEntry>;
  /** Fetch top Co-Op Hall entries sorted by wave desc, score desc. */
  listEntries(opts?: ListCoopHallOptions): Promise<CoopHallEntry[]>;
}

/** Structural subset of `@google-cloud/firestore` used by `FirestoreCoopHallStore`. */
export interface FirestoreDocSnapshotLike {
  id: string;
  data(): Record<string, unknown> | undefined;
}

export interface FirestoreQuerySnapshotLike {
  docs: readonly FirestoreDocSnapshotLike[];
}

export interface FirestoreQueryLike {
  get(): Promise<FirestoreQuerySnapshotLike>;
}

export interface FirestoreDocRefLike {
  set(data: Record<string, unknown>): Promise<unknown>;
  delete(): Promise<unknown>;
}

export interface FirestoreCollectionLike extends FirestoreQueryLike {
  doc(id: string): FirestoreDocRefLike;
  where(fieldPath: string, opStr: '==', value: unknown): FirestoreQueryLike;
}

export interface FirestoreLike {
  collection(path: string): FirestoreCollectionLike;
}

export interface FirestoreCoopHallStoreOptions {
  firestore?: FirestoreLike;
  projectId?: string;
  suffix?: string;
  collectionName?: string;
}

/** Deterministic Hall of Fame ranking comparator: highest wave first, then highest score, then earliest endedAt. */
export function compareCoopHallEntries(a: CoopHallEntry, b: CoopHallEntry): number {
  if (b.wave !== a.wave) return b.wave - a.wave;
  if (b.score !== a.score) return b.score - a.score;
  if (a.endedAt !== b.endedAt) return a.endedAt - b.endedAt;
  return (a.id ?? '').localeCompare(b.id ?? '');
}

function cloneEntry(entry: CoopHallEntry): CoopHallEntry {
  return {
    ...entry,
    players: [...entry.players],
    ...(entry.playerIds ? { playerIds: [...entry.playerIds] } : {}),
    ...(entry.mutators ? { mutators: [...entry.mutators] } : {}),
  };
}

function clampLimit(limit: number | undefined, max = COOP_HALL_MAX_ENTRIES): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return COOP_HALL_DEFAULT_LIMIT;
  return Math.max(1, Math.min(max, Math.floor(limit)));
}

function clampMaxEntries(maxEntries: number | undefined): number {
  if (typeof maxEntries !== 'number' || !Number.isFinite(maxEntries)) return COOP_HALL_MAX_ENTRIES;
  return Math.max(1, Math.floor(maxEntries));
}

function stripRankForStorage(entry: CoopHallEntry, id: string): CoopHallEntry {
  const { rank: _ignoredRank, ...rest } = cloneEntry(entry);
  return { ...rest, id };
}

/**
 * In-memory Co-Op Hall of Fame store for local development and offline unit tests.
 */
export class MemoryCoopHallStore implements CoopHallStore {
  private entries: CoopHallEntry[] = [];
  private seq = 0;

  async saveEntry(
    entry: CoopHallEntry,
    maxEntries: number = COOP_HALL_MAX_ENTRIES,
  ): Promise<CoopHallEntry> {
    const cap = clampMaxEntries(maxEntries);
    const id = entry.id ?? `coop-${entry.siteId}-${entry.endedAt}-${++this.seq}`;
    const stored = stripRankForStorage(entry, id);

    const existingIdx = this.entries.findIndex((e) => e.id === id);
    if (existingIdx >= 0) {
      this.entries[existingIdx] = stored;
    } else {
      this.entries.push(stored);
    }

    this.entries.sort(compareCoopHallEntries);
    if (this.entries.length > cap) {
      this.entries.length = cap;
    }

    const idx = this.entries.findIndex((e) => e.id === id);
    return idx >= 0 ? { ...cloneEntry(this.entries[idx]!), rank: idx + 1 } : cloneEntry(stored);
  }

  async listEntries(opts: ListCoopHallOptions = {}): Promise<CoopHallEntry[]> {
    const limit = clampLimit(opts.limit);
    const filtered = opts.siteId
      ? this.entries.filter((e) => e.siteId === opts.siteId)
      : this.entries;
    return filtered
      .slice()
      .sort(compareCoopHallEntries)
      .slice(0, limit)
      .map((entry, idx) => ({ ...cloneEntry(entry), rank: idx + 1 }));
  }
}

/**
 * Production Firestore-backed Co-Op Hall of Fame store (`coop_hall` collection).
 * Never mocks or swallows storage errors — every Firestore failure propagates directly.
 */
export class FirestoreCoopHallStore implements CoopHallStore {
  private readonly db: FirestoreLike;
  public readonly collectionName: string;

  constructor(opts: FirestoreCoopHallStoreOptions = {}) {
    const projectId = opts.projectId ?? process.env.GCP_PROJECT_ID ?? 'davenporter-freightfloor';
    const suffix = opts.suffix ?? process.env.SUFFIX ?? '';
    this.collectionName = `${opts.collectionName ?? COOP_HALL_COLLECTION}${suffix}`;
    this.db =
      opts.firestore ??
      (new Firestore({
        projectId,
        ignoreUndefinedProperties: true,
      }) as unknown as FirestoreLike);
  }

  private parseDoc(doc: FirestoreDocSnapshotLike): CoopHallEntry | null {
    const raw = doc.data();
    if (!raw) return null;
    const parsed = CoopHallEntrySchema.safeParse({ ...raw, id: raw.id ?? doc.id });
    if (!parsed.success) return null;
    return parsed.data;
  }

  async saveEntry(
    entry: CoopHallEntry,
    maxEntries: number = COOP_HALL_MAX_ENTRIES,
  ): Promise<CoopHallEntry> {
    const cap = clampMaxEntries(maxEntries);
    const id = entry.id ?? `coop-${entry.siteId}-${entry.endedAt}-${randomUUID().slice(0, 8)}`;
    const stored = stripRankForStorage(entry, id);
    const col = this.db.collection(this.collectionName);

    await col.doc(id).set(stored as unknown as Record<string, unknown>);

    const snap = await col.get();
    const parsed: CoopHallEntry[] = [];
    for (const doc of snap.docs) {
      const item = this.parseDoc(doc);
      if (item) parsed.push(item);
    }
    parsed.sort(compareCoopHallEntries);

    const kept = parsed.slice(0, cap);
    const overflow = parsed.slice(cap);
    if (overflow.length > 0) {
      await Promise.all(
        overflow
          .map((item) => item.id)
          .filter((docId): docId is string => typeof docId === 'string' && docId.length > 0)
          .map((docId) => col.doc(docId).delete()),
      );
    }

    const idx = kept.findIndex((item) => item.id === id);
    return idx >= 0 ? { ...cloneEntry(kept[idx]!), rank: idx + 1 } : cloneEntry(stored);
  }

  async listEntries(opts: ListCoopHallOptions = {}): Promise<CoopHallEntry[]> {
    const limit = clampLimit(opts.limit);
    const col = this.db.collection(this.collectionName);
    const snap = opts.siteId ? await col.where('siteId', '==', opts.siteId).get() : await col.get();
    const parsed: CoopHallEntry[] = [];
    for (const doc of snap.docs) {
      const item = this.parseDoc(doc);
      if (item) parsed.push(item);
    }
    return parsed
      .sort(compareCoopHallEntries)
      .slice(0, limit)
      .map((entry, idx) => ({ ...cloneEntry(entry), rank: idx + 1 }));
  }
}

/**
 * Validate a Co-Op wave run result with `CoopHallEntrySchema` and persist it into the
 * Hall of Fame (retaining the top 20 entries sorted by `wave desc, score desc`).
 */
export async function recordCoopWaveResult(
  store: CoopHallStore,
  entry: CoopHallEntry,
): Promise<CoopHallEntry> {
  const validated = CoopHallEntrySchema.parse(entry);
  return store.saveEntry(validated, COOP_HALL_MAX_ENTRIES);
}

/**
 * List the top Co-Op Hall of Fame entries (default limit 10) validated as `CoopHallResponse`.
 */
export async function listCoopHall(
  store: CoopHallStore,
  limit: number = COOP_HALL_DEFAULT_LIMIT,
  opts: { siteId?: SiteId; nowMs?: number } = {},
): Promise<CoopHallResponse> {
  const safeLimit = clampLimit(limit);
  const entries = await store.listEntries({
    limit: safeLimit,
    ...(opts.siteId ? { siteId: opts.siteId } : {}),
  });
  return CoopHallResponseSchema.parse({
    entries,
    ...(opts.siteId ? { siteId: opts.siteId } : {}),
    updatedAt: opts.nowMs ?? Date.now(),
  });
}
