/**
 * Lobby Synced Blitz Heat room registry & HTTP route helpers (Wave 2 Lane 2B).
 *
 * Responsibilities:
 * - Mint clean 6-character uppercase room codes avoiding visually ambiguous `O/0/I/1`.
 * - Map `roomCode -> HeatRoomRecord` (`siteId`, `isPublic`, `createdAt`, `expiresAt`, `hostPublicId`)
 *   so `/api/join?room=XXXX` routes every friend to the exact same site shard.
 * - Compute deterministic public scheduled Blitz Heat slots every 4 min UTC (`:00/:04/:08…`).
 * - Enforce TTL pruning and validate all payloads against `CreateHeatRoomRequestSchema`,
 *   `HeatRoomResponseSchema`, and `HeatListResponseSchema`.
 */
import { randomBytes } from 'node:crypto';
import { Firestore, Timestamp } from '@google-cloud/firestore';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  CreateHeatRoomRequestSchema,
  fnv1a,
  HeatListResponseSchema,
  HeatRoomCodeSchema,
  HeatRoomResponseSchema,
  isValidSiteId,
  type CreateHeatRoomRequest,
  type HeatListResponse,
  type HeatRoomResponse,
  type HeatRoomState,
  type SiteId,
} from '@warehouse/protocol';
import { isCrawlerUserAgent } from './constants.js';

/** Firestore collection backing shared multi-instance Blitz Heat room mappings. */
export const HEAT_ROOMS_COLLECTION = 'heat_rooms';

/** Valid normalized room code characters (safe as Firestore doc IDs — no slashes or dots). */
const VALID_ROOM_CODE_RE = /^[A-Z0-9_-]{4,12}$/;

/** Bounded scan cap for `listRooms` and `prune` queries. */
const HEAT_ROOM_QUERY_LIMIT = 200;

/** Raised when the backing Blitz Heat room store fails (maps to HTTP 503). */
export class HeatRoomStoreError extends Error {
  readonly code = 'heat_rooms_unavailable';
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'HeatRoomStoreError';
    this.cause = cause;
  }
}

/** 32 unambiguous uppercase alphanumeric characters (omits `O`, `0`, `I`, `1`). */
export const HEAT_ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Standard generated room code length (6 unambiguous chars -> >1B combinations). */
export const HEAT_ROOM_CODE_LEN = 6;

/** Public scheduled heats start every 4 minutes on `:00/:04/:08…` UTC wall clock. */
export const HEAT_PUBLIC_SLOT_INTERVAL_MS = 4 * 60 * 1000;

/** Default lifetime for private lobby room mappings (30 minutes). */
export const DEFAULT_HEAT_ROOM_TTL_MS = 30 * 60 * 1000;

/** Extra retention after a scheduled public heat's start time (10 minutes). */
export const PUBLIC_HEAT_POST_START_TTL_MS = 10 * 60 * 1000;

/** Max collisions before code generation gives up. */
const CODE_GEN_ATTEMPTS = 32;

/** Normalize a raw room code (trim + uppercase). */
export function normalizeHeatRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Generate a 6-character uppercase alphanumeric room code avoiding `O/0/I/1`.
 * Uses `crypto.randomBytes` by default (unbiased: 32 evenly divides 256).
 */
export function generateHeatRoomCode(
  randomFn?: () => number,
  length: number = HEAT_ROOM_CODE_LEN,
): string {
  const alpha = HEAT_ROOM_CODE_ALPHABET;
  const n = alpha.length; // 32
  let out = '';
  if (randomFn) {
    for (let i = 0; i < length; i++) {
      const idx = Math.floor(Math.max(0, Math.min(0.999999999, randomFn())) * n);
      out += alpha[idx];
    }
    return out;
  }
  const bytes = randomBytes(length);
  for (let i = 0; i < length; i++) {
    out += alpha[bytes[i] & (n - 1)];
  }
  return out;
}

export interface PublicHeatSlot {
  /** UTC epoch ms when this scheduled public heat starts (`:00/:04/:08…`). */
  slotStartMs: number;
  /** Milliseconds remaining until `slotStartMs`. */
  startsInMs: number;
  /** Deterministic 6-char room code (free of `O/0/I/1`) shared by this slot. */
  roomCode: string;
  /** Deterministic 32-bit positive seed shared by all players in this slot. */
  seed: number;
}

/**
 * Compute the next `:00/:04/:08…` UTC public Blitz Heat slot strictly after `nowMs`.
 * Returns a deterministic room code (e.g. `PUB7K4`) and seed for that slot.
 */
export function nextPublicHeatSlot(nowMs: number = Date.now()): PublicHeatSlot {
  const slotIndex = Math.floor(nowMs / HEAT_PUBLIC_SLOT_INTERVAL_MS) + 1;
  const slotStartMs = slotIndex * HEAT_PUBLIC_SLOT_INTERVAL_MS;
  const startsInMs = Math.max(0, slotStartMs - nowMs);
  const hash = fnv1a(`ff-pub-heat-slot:${slotStartMs}`);
  const alpha = HEAT_ROOM_CODE_ALPHABET;
  const c0 = alpha[hash & 31];
  const c1 = alpha[(hash >>> 5) & 31];
  const c2 = alpha[(hash >>> 10) & 31];
  const roomCode = `PUB${c0}${c1}${c2}`;
  const seed = fnv1a(`ff-heat-seed:${slotStartMs}`) & 0x7fffffff;
  return { slotStartMs, startsInMs, roomCode, seed };
}

export interface HeatRoomRecord {
  roomCode: string;
  siteId: SiteId;
  isPublic: boolean;
  createdAt: number;
  expiresAt: number;
  hostPublicId: string | null;
  maxPlayers: number;
  seed: number;
  /** Optional scheduled start wall-clock ms (set for public scheduled heats). */
  startsAtMs?: number;
}

export interface HeatRoomRegistryOptions {
  /** Default TTL for newly created private rooms (ms). */
  ttlMs?: number;
  /** Default shard site when a request omits `siteId`. */
  defaultSiteId?: SiteId;
  /** Optional injectable RNG for deterministic room code generation in tests. */
  randomFn?: () => number;
}

export interface FirestoreHeatRoomRegistryOptions extends HeatRoomRegistryOptions {
  /** Collection-name resolver supporting environment `SUFFIX` isolation. */
  colName?: (base: string) => string;
}

export interface HeatRoomStore {
  prune(nowMs?: number): Promise<number>;
  getRoom(roomCode: string, nowMs?: number): Promise<HeatRoomRecord | null>;
  getRoomResponse(
    roomCode: string,
    opts?: { baseUrl?: string; nowMs?: number; liveState?: Partial<HeatRoomState> },
  ): Promise<HeatRoomResponse | null>;
  getOrCreatePublicHeat(
    siteId?: SiteId,
    opts?: { baseUrl?: string; nowMs?: number; hostPublicId?: string | null; maxPlayers?: number },
  ): Promise<{ record: HeatRoomRecord; response: HeatRoomResponse }>;
  createRoom(rawReq: unknown, ctx?: CreateHeatRoomContext): Promise<CreateHeatRoomOutcome>;
  listRooms(opts?: {
    siteId?: SiteId;
    includePrivate?: boolean;
    nowMs?: number;
  }): Promise<HeatListResponse>;
  touchRoom(roomCode: string, extendMs?: number, nowMs?: number): Promise<boolean>;
  deleteRoom(roomCode: string): Promise<boolean>;
}

/** Sync in-memory `HeatRoomRegistry` or async `HeatRoomStore` (e.g. `FirestoreHeatRoomRegistry`). */
export type HeatRoomRegistryLike = HeatRoomRegistry | HeatRoomStore;

export interface CreateHeatRoomContext {
  hostPublicId?: string | null;
  defaultSiteId?: SiteId;
  baseUrl?: string;
  nowMs?: number;
}

export type CreateHeatRoomOutcome =
  | { ok: true; record: HeatRoomRecord; response: HeatRoomResponse }
  | { ok: false; status: 400 | 409; error: string; message: string };

const LobbyCreateHeatRoomRequestSchema = CreateHeatRoomRequestSchema.extend({
  isPublic: z.boolean().optional(),
  private: z.boolean().optional(),
});

type ParsedCreateHeatRoomInput =
  | { ok: true; data: CreateHeatRoomRequest }
  | { ok: false; status: 400; error: 'invalid_heat_request'; message: string };

/**
 * Validate heat-room creation payloads and normalize the `private` alias into `isPublic`,
 * rejecting contradictory combinations such as `{ isPublic: true, private: true }`.
 */
function parseCreateHeatRoomRequest(rawReq: unknown): ParsedCreateHeatRoomInput {
  const parsed = LobbyCreateHeatRoomRequestSchema.safeParse(rawReq ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_heat_request',
      message: parsed.error.issues[0]?.message ?? 'Invalid heat room request.',
    };
  }
  const { isPublic: rawIsPublic, private: rawPrivate, ...rest } = parsed.data;
  if (rawIsPublic !== undefined && rawPrivate !== undefined && rawIsPublic === rawPrivate) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_heat_request',
      message: 'Conflicting "isPublic" and "private" flags.',
    };
  }
  const isPublic = rawPrivate !== undefined ? !rawPrivate : (rawIsPublic ?? true);
  return {
    ok: true,
    data: { ...rest, isPublic },
  };
}

function buildJoinUrl(roomCode: string, baseUrl?: string): string {
  const query = `?room=${encodeURIComponent(roomCode)}`;
  if (!baseUrl) return query;
  try {
    const u = new URL(baseUrl);
    u.searchParams.set('room', roomCode);
    return u.toString();
  } catch {
    return `${baseUrl.replace(/\?.*$/, '')}${query}`;
  }
}

function recordToState(
  rec: HeatRoomRecord,
  liveOverride?: Partial<HeatRoomState>,
): HeatRoomState {
  const base: HeatRoomState = {
    roomCode: rec.roomCode,
    siteId: rec.siteId,
    isPublic: rec.isPublic,
    phase: rec.isPublic ? 'countdown' : 'lobby',
    seed: rec.seed,
    startsAt: rec.startsAtMs ?? 0,
    endsAt: rec.startsAtMs ? rec.startsAtMs + 180_000 : 0,
    players: [],
    hostPublicId: rec.hostPublicId,
    maxPlayers: rec.maxPlayers,
  };
  return liveOverride ? { ...base, ...liveOverride, roomCode: rec.roomCode } : base;
}

/**
 * In-memory lobby registry mapping Blitz Heat room codes to regional site shards.
 * Enforces schema validation, collision prevention, deterministic public heat slots, and TTL pruning.
 */
export class HeatRoomRegistry {
  private readonly rooms = new Map<string, HeatRoomRecord>();
  private readonly ttlMs: number;
  private readonly defaultSiteId: SiteId;
  private readonly randomFn?: () => number;

  constructor(opts: HeatRoomRegistryOptions = {}) {
    this.ttlMs = Math.max(1_000, opts.ttlMs ?? DEFAULT_HEAT_ROOM_TTL_MS);
    this.defaultSiteId = opts.defaultSiteId ?? 'den-1';
    this.randomFn = opts.randomFn;
  }

  /** Number of currently tracked (unpruned) rooms. */
  get size(): number {
    return this.rooms.size;
  }

  /** Delete all records whose `expiresAt <= nowMs`. Returns number of entries removed. */
  prune(nowMs: number = Date.now()): number {
    let removed = 0;
    for (const [code, rec] of this.rooms.entries()) {
      if (rec.expiresAt <= nowMs) {
        this.rooms.delete(code);
        removed++;
      }
    }
    return removed;
  }

  /** Look up one active room by code (case-insensitive), or `null` if missing/expired. */
  getRoom(roomCode: string, nowMs: number = Date.now()): HeatRoomRecord | null {
    this.prune(nowMs);
    const code = normalizeHeatRoomCode(roomCode);
    const rec = this.rooms.get(code);
    return rec ? { ...rec } : null;
  }

  /** Return a validated `HeatRoomResponse` for `roomCode`, or `null` when absent/expired. */
  getRoomResponse(
    roomCode: string,
    opts: { baseUrl?: string; nowMs?: number; liveState?: Partial<HeatRoomState> } = {},
  ): HeatRoomResponse | null {
    const rec = this.getRoom(roomCode, opts.nowMs);
    if (!rec) return null;
    return HeatRoomResponseSchema.parse({
      room: recordToState(rec, opts.liveState),
      joinUrl: buildJoinUrl(rec.roomCode, opts.baseUrl),
    });
  }

  /**
   * Return (or create) the upcoming scheduled public Blitz Heat room for `siteId`
   * on the next `:00/:04/:08…` UTC slot so all public joiners land on the same shard.
   */
  getOrCreatePublicHeat(
    siteId: SiteId = this.defaultSiteId,
    opts: { baseUrl?: string; nowMs?: number; hostPublicId?: string | null; maxPlayers?: number } = {},
  ): { record: HeatRoomRecord; response: HeatRoomResponse } {
    const nowMs = opts.nowMs ?? Date.now();
    this.prune(nowMs);
    const slot = nextPublicHeatSlot(nowMs);
    const existing = this.rooms.get(slot.roomCode);
    if (existing && existing.isPublic && existing.expiresAt > nowMs) {
      const response = HeatRoomResponseSchema.parse({
        room: recordToState(existing),
        joinUrl: buildJoinUrl(existing.roomCode, opts.baseUrl),
      });
      return { record: { ...existing }, response };
    }

    const rec: HeatRoomRecord = {
      roomCode: slot.roomCode,
      siteId,
      isPublic: true,
      createdAt: nowMs,
      expiresAt: Math.max(nowMs + this.ttlMs, slot.slotStartMs + PUBLIC_HEAT_POST_START_TTL_MS),
      hostPublicId: opts.hostPublicId ?? null,
      maxPlayers: Math.max(2, Math.min(16, Math.floor(opts.maxPlayers ?? 8))),
      seed: slot.seed,
      startsAtMs: slot.slotStartMs,
    };
    this.rooms.set(rec.roomCode, rec);
    const response = HeatRoomResponseSchema.parse({
      room: recordToState(rec),
      joinUrl: buildJoinUrl(rec.roomCode, opts.baseUrl),
    });
    return { record: { ...rec }, response };
  }

  /**
   * Validate a `CreateHeatRoomRequest`, allocate a unique room code (or bind the upcoming
   * public slot), persist the mapping with TTL, and return a validated `HeatRoomResponse`.
   */
  createRoom(rawReq: unknown, ctx: CreateHeatRoomContext = {}): CreateHeatRoomOutcome {
    const nowMs = ctx.nowMs ?? Date.now();
    this.prune(nowMs);

    const parsed = parseCreateHeatRoomRequest(rawReq);
    if (!parsed.ok) {
      return parsed;
    }

    const req: CreateHeatRoomRequest = parsed.data;
    const siteId: SiteId = req.siteId ?? ctx.defaultSiteId ?? this.defaultSiteId;
    const isPublic = req.isPublic;
    const maxPlayers = req.maxPlayers;

    // Public scheduled heat without an explicit custom room code reuses the active UTC 4-min slot.
    if (isPublic && !req.roomCode) {
      const { record, response } = this.getOrCreatePublicHeat(siteId, {
        baseUrl: ctx.baseUrl,
        nowMs,
        hostPublicId: ctx.hostPublicId ?? null,
        maxPlayers,
      });
      return { ok: true, record, response };
    }

    let code: string;
    if (req.roomCode) {
      code = normalizeHeatRoomCode(req.roomCode);
      if (!HeatRoomCodeSchema.safeParse(code).success || !/^[A-Z0-9_-]{4,12}$/.test(code)) {
        return {
          ok: false,
          status: 400,
          error: 'invalid_room_code',
          message: 'Room code must be 4–12 uppercase letters or digits.',
        };
      }
      if (this.rooms.has(code)) {
        return {
          ok: false,
          status: 409,
          error: 'room_code_taken',
          message: `Heat room ${code} already exists.`,
        };
      }
    } else {
      let candidate = '';
      for (let attempt = 0; attempt < CODE_GEN_ATTEMPTS; attempt++) {
        const next = generateHeatRoomCode(this.randomFn);
        if (!this.rooms.has(next)) {
          candidate = next;
          break;
        }
      }
      if (!candidate) {
        return {
          ok: false,
          status: 409,
          error: 'room_code_exhausted',
          message: 'Could not allocate a unique room code. Please retry.',
        };
      }
      code = candidate;
    }

    const slot = isPublic ? nextPublicHeatSlot(nowMs) : null;
    const seed = slot
      ? slot.seed
      : fnv1a(`ff-heat-priv:${code}:${nowMs}`) & 0x7fffffff;

    const record: HeatRoomRecord = {
      roomCode: code,
      siteId,
      isPublic,
      createdAt: nowMs,
      expiresAt: slot
        ? Math.max(nowMs + this.ttlMs, slot.slotStartMs + PUBLIC_HEAT_POST_START_TTL_MS)
        : nowMs + this.ttlMs,
      hostPublicId: ctx.hostPublicId ?? null,
      maxPlayers,
      seed,
      ...(slot ? { startsAtMs: slot.slotStartMs } : {}),
    };
    this.rooms.set(code, record);

    const response = HeatRoomResponseSchema.parse({
      room: recordToState(record),
      joinUrl: buildJoinUrl(code, ctx.baseUrl),
    });
    return { ok: true, record: { ...record }, response };
  }

  /** List active rooms (defaults to public rooms only unless `includePrivate: true`). */
  listRooms(opts: { siteId?: SiteId; includePrivate?: boolean; nowMs?: number } = {}): HeatListResponse {
    const nowMs = opts.nowMs ?? Date.now();
    this.prune(nowMs);
    const rooms: HeatRoomState[] = [];
    for (const rec of this.rooms.values()) {
      if (!opts.includePrivate && !rec.isPublic) continue;
      if (opts.siteId && rec.siteId !== opts.siteId) continue;
      rooms.push(recordToState(rec));
    }
    rooms.sort((a, b) => a.startsAt - b.startsAt || a.roomCode.localeCompare(b.roomCode));
    return HeatListResponseSchema.parse({ rooms, updatedAt: nowMs });
  }

  /** Extend TTL of an existing room (e.g. while players are actively racing). */
  touchRoom(roomCode: string, extendMs: number = this.ttlMs, nowMs: number = Date.now()): boolean {
    this.prune(nowMs);
    const rec = this.rooms.get(normalizeHeatRoomCode(roomCode));
    if (!rec) return false;
    rec.expiresAt = Math.max(rec.expiresAt, nowMs + Math.max(1_000, extendMs));
    return true;
  }

  /** Remove one room mapping explicitly. */
  deleteRoom(roomCode: string): boolean {
    return this.rooms.delete(normalizeHeatRoomCode(roomCode));
  }
}

function normalizeStoredHeatRoom(
  data: Record<string, unknown>,
  fallbackCode?: string,
): HeatRoomRecord | null {
  const rawCode = typeof data.roomCode === 'string' ? data.roomCode : (fallbackCode ?? '');
  const roomCode = normalizeHeatRoomCode(rawCode);
  if (!VALID_ROOM_CODE_RE.test(roomCode) || !HeatRoomCodeSchema.safeParse(roomCode).success) {
    return null;
  }
  const rawSiteId = typeof data.siteId === 'string' ? data.siteId : '';
  if (!isValidSiteId(rawSiteId)) return null;
  const createdAt =
    typeof data.createdAt === 'number' && Number.isFinite(data.createdAt) ? data.createdAt : 0;
  const expiresAt =
    typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt) ? data.expiresAt : 0;
  if (expiresAt <= 0) return null;
  const maxPlayers =
    typeof data.maxPlayers === 'number' && Number.isFinite(data.maxPlayers)
      ? Math.max(2, Math.min(16, Math.floor(data.maxPlayers)))
      : 8;
  const seed =
    typeof data.seed === 'number' && Number.isFinite(data.seed) && data.seed >= 0
      ? Math.floor(data.seed)
      : 0;
  const hostPublicId =
    typeof data.hostPublicId === 'string' && data.hostPublicId.trim().length > 0
      ? data.hostPublicId.trim()
      : null;
  const startsAtMs =
    typeof data.startsAtMs === 'number' && Number.isFinite(data.startsAtMs)
      ? data.startsAtMs
      : undefined;
  return {
    roomCode,
    siteId: rawSiteId,
    isPublic: Boolean(data.isPublic),
    createdAt,
    expiresAt,
    hostPublicId,
    maxPlayers,
    seed,
    ...(startsAtMs !== undefined ? { startsAtMs } : {}),
  };
}

function toFirestoreHeatRoomDoc(rec: HeatRoomRecord): Record<string, unknown> {
  return {
    roomCode: rec.roomCode,
    siteId: rec.siteId,
    isPublic: rec.isPublic,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    expireAt: Timestamp.fromMillis(rec.expiresAt),
    hostPublicId: rec.hostPublicId,
    maxPlayers: rec.maxPlayers,
    seed: rec.seed,
    ...(rec.startsAtMs !== undefined ? { startsAtMs: rec.startsAtMs } : {}),
  };
}

function isSafeRoomCode(code: string): boolean {
  return VALID_ROOM_CODE_RE.test(code) && HeatRoomCodeSchema.safeParse(code).success;
}

/**
 * Production Firestore-backed Blitz Heat room registry (`heat_rooms{SUFFIX}/{roomCode}`).
 * Shares private/public room codes, shard affinity, and TTLs safely across multiple
 * `warehouse-lobby` Cloud Run instances using per-room Firestore transactions and native
 * `expireAt` Timestamp TTL cleanup.
 */
export class FirestoreHeatRoomRegistry implements HeatRoomStore {
  private readonly colName: (base: string) => string;
  private readonly ttlMs: number;
  private readonly defaultSiteId: SiteId;
  private readonly randomFn?: () => number;

  constructor(
    private readonly db: Firestore,
    opts: FirestoreHeatRoomRegistryOptions = {},
  ) {
    const suffix = process.env.SUFFIX || '';
    this.colName = opts.colName ?? ((base: string) => `${base}${suffix}`);
    this.ttlMs = Math.max(1_000, opts.ttlMs ?? DEFAULT_HEAT_ROOM_TTL_MS);
    this.defaultSiteId = opts.defaultSiteId ?? 'den-1';
    this.randomFn = opts.randomFn;
  }

  private col() {
    return this.db.collection(this.colName(HEAT_ROOMS_COLLECTION));
  }

  async prune(nowMs: number = Date.now()): Promise<number> {
    try {
      const snap = await this.col()
        .where('expiresAt', '<=', nowMs)
        .limit(HEAT_ROOM_QUERY_LIMIT)
        .get();
      if (snap.empty) return 0;
      let removed = 0;
      for (const doc of snap.docs) {
        await doc.ref.delete();
        removed++;
      }
      return removed;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HeatRoomStoreError(`Heat room prune failed: ${msg}`, err);
    }
  }

  async getRoom(roomCode: string, nowMs: number = Date.now()): Promise<HeatRoomRecord | null> {
    const code = normalizeHeatRoomCode(roomCode);
    if (!isSafeRoomCode(code)) return null;
    try {
      const ref = this.col().doc(code);
      const snap = await ref.get();
      if (!snap.exists) return null;
      const rec = normalizeStoredHeatRoom((snap.data() ?? {}) as Record<string, unknown>, code);
      if (!rec) return null;
      if (rec.expiresAt <= nowMs) {
        void ref.delete().catch(() => undefined);
        return null;
      }
      return rec;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HeatRoomStoreError(`Heat room lookup failed: ${msg}`, err);
    }
  }

  async getRoomResponse(
    roomCode: string,
    opts: { baseUrl?: string; nowMs?: number; liveState?: Partial<HeatRoomState> } = {},
  ): Promise<HeatRoomResponse | null> {
    const rec = await this.getRoom(roomCode, opts.nowMs);
    if (!rec) return null;
    return HeatRoomResponseSchema.parse({
      room: recordToState(rec, opts.liveState),
      joinUrl: buildJoinUrl(rec.roomCode, opts.baseUrl),
    });
  }

  async getOrCreatePublicHeat(
    siteId: SiteId = this.defaultSiteId,
    opts: { baseUrl?: string; nowMs?: number; hostPublicId?: string | null; maxPlayers?: number } = {},
  ): Promise<{ record: HeatRoomRecord; response: HeatRoomResponse }> {
    const nowMs = opts.nowMs ?? Date.now();
    const slot = nextPublicHeatSlot(nowMs);
    const ref = this.col().doc(slot.roomCode);
    try {
      const record = await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const existing = normalizeStoredHeatRoom(
            (snap.data() ?? {}) as Record<string, unknown>,
            slot.roomCode,
          );
          if (existing && existing.isPublic && existing.expiresAt > nowMs) {
            return existing;
          }
        }
        const rec: HeatRoomRecord = {
          roomCode: slot.roomCode,
          siteId,
          isPublic: true,
          createdAt: nowMs,
          expiresAt: Math.max(nowMs + this.ttlMs, slot.slotStartMs + PUBLIC_HEAT_POST_START_TTL_MS),
          hostPublicId: opts.hostPublicId ?? null,
          maxPlayers: Math.max(2, Math.min(16, Math.floor(opts.maxPlayers ?? 8))),
          seed: slot.seed,
          startsAtMs: slot.slotStartMs,
        };
        tx.set(ref, toFirestoreHeatRoomDoc(rec));
        return rec;
      });
      const response = HeatRoomResponseSchema.parse({
        room: recordToState(record),
        joinUrl: buildJoinUrl(record.roomCode, opts.baseUrl),
      });
      return { record: { ...record }, response };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HeatRoomStoreError(`Public heat room allocation failed: ${msg}`, err);
    }
  }

  async createRoom(rawReq: unknown, ctx: CreateHeatRoomContext = {}): Promise<CreateHeatRoomOutcome> {
    const nowMs = ctx.nowMs ?? Date.now();
    const parsed = parseCreateHeatRoomRequest(rawReq);
    if (!parsed.ok) {
      return parsed;
    }

    const req: CreateHeatRoomRequest = parsed.data;
    const siteId: SiteId = req.siteId ?? ctx.defaultSiteId ?? this.defaultSiteId;
    const isPublic = req.isPublic;
    const maxPlayers = req.maxPlayers;

    if (isPublic && !req.roomCode) {
      const { record, response } = await this.getOrCreatePublicHeat(siteId, {
        baseUrl: ctx.baseUrl,
        nowMs,
        hostPublicId: ctx.hostPublicId ?? null,
        maxPlayers,
      });
      return { ok: true, record, response };
    }

    const buildRecord = (code: string): HeatRoomRecord => {
      const slot = isPublic ? nextPublicHeatSlot(nowMs) : null;
      const seed = slot
        ? slot.seed
        : fnv1a(`ff-heat-priv:${code}:${nowMs}`) & 0x7fffffff;
      return {
        roomCode: code,
        siteId,
        isPublic,
        createdAt: nowMs,
        expiresAt: slot
          ? Math.max(nowMs + this.ttlMs, slot.slotStartMs + PUBLIC_HEAT_POST_START_TTL_MS)
          : nowMs + this.ttlMs,
        hostPublicId: ctx.hostPublicId ?? null,
        maxPlayers,
        seed,
        ...(slot ? { startsAtMs: slot.slotStartMs } : {}),
      };
    };

    if (req.roomCode) {
      const code = normalizeHeatRoomCode(req.roomCode);
      if (!isSafeRoomCode(code)) {
        return {
          ok: false,
          status: 400,
          error: 'invalid_room_code',
          message: 'Room code must be 4–12 uppercase letters or digits.',
        };
      }
      const ref = this.col().doc(code);
      try {
        const record = await this.db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (snap.exists) {
            const existing = normalizeStoredHeatRoom(
              (snap.data() ?? {}) as Record<string, unknown>,
              code,
            );
            if (existing && existing.expiresAt > nowMs) {
              return null;
            }
          }
          const next = buildRecord(code);
          tx.set(ref, toFirestoreHeatRoomDoc(next));
          return next;
        });
        if (!record) {
          return {
            ok: false,
            status: 409,
            error: 'room_code_taken',
            message: `Heat room ${code} already exists.`,
          };
        }
        const response = HeatRoomResponseSchema.parse({
          room: recordToState(record),
          joinUrl: buildJoinUrl(record.roomCode, ctx.baseUrl),
        });
        return { ok: true, record: { ...record }, response };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new HeatRoomStoreError(`Heat room creation failed: ${msg}`, err);
      }
    }

    try {
      for (let attempt = 0; attempt < CODE_GEN_ATTEMPTS; attempt++) {
        const candidate = generateHeatRoomCode(this.randomFn);
        const ref = this.col().doc(candidate);
        const created = await this.db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (snap.exists) {
            const existing = normalizeStoredHeatRoom(
              (snap.data() ?? {}) as Record<string, unknown>,
              candidate,
            );
            if (existing && existing.expiresAt > nowMs) {
              return null;
            }
          }
          const next = buildRecord(candidate);
          tx.set(ref, toFirestoreHeatRoomDoc(next));
          return next;
        });
        if (created) {
          const response = HeatRoomResponseSchema.parse({
            room: recordToState(created),
            joinUrl: buildJoinUrl(created.roomCode, ctx.baseUrl),
          });
          return { ok: true, record: { ...created }, response };
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HeatRoomStoreError(`Heat room code allocation failed: ${msg}`, err);
    }

    return {
      ok: false,
      status: 409,
      error: 'room_code_exhausted',
      message: 'Could not allocate a unique room code. Please retry.',
    };
  }

  async listRooms(
    opts: { siteId?: SiteId; includePrivate?: boolean; nowMs?: number } = {},
  ): Promise<HeatListResponse> {
    const nowMs = opts.nowMs ?? Date.now();
    try {
      // Single-field inequality query on `expiresAt` avoids composite Firestore index requirements.
      const snap = await this.col()
        .where('expiresAt', '>', nowMs)
        .limit(HEAT_ROOM_QUERY_LIMIT)
        .get();
      const rooms: HeatRoomState[] = [];
      for (const doc of snap.docs) {
        const rec = normalizeStoredHeatRoom(
          (doc.data() ?? {}) as Record<string, unknown>,
          doc.id,
        );
        if (!rec || rec.expiresAt <= nowMs) continue;
        if (!opts.includePrivate && !rec.isPublic) continue;
        if (opts.siteId && rec.siteId !== opts.siteId) continue;
        rooms.push(recordToState(rec));
      }
      rooms.sort((a, b) => a.startsAt - b.startsAt || a.roomCode.localeCompare(b.roomCode));
      return HeatListResponseSchema.parse({ rooms, updatedAt: nowMs });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HeatRoomStoreError(`Heat room list failed: ${msg}`, err);
    }
  }

  async touchRoom(
    roomCode: string,
    extendMs: number = this.ttlMs,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    const code = normalizeHeatRoomCode(roomCode);
    if (!isSafeRoomCode(code)) return false;
    const ref = this.col().doc(code);
    try {
      return await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return false;
        const rec = normalizeStoredHeatRoom((snap.data() ?? {}) as Record<string, unknown>, code);
        if (!rec || rec.expiresAt <= nowMs) {
          tx.delete(ref);
          return false;
        }
        const nextExpiresAt = Math.max(rec.expiresAt, nowMs + Math.max(1_000, extendMs));
        tx.set(
          ref,
          {
            expiresAt: nextExpiresAt,
            expireAt: Timestamp.fromMillis(nextExpiresAt),
          },
          { merge: true },
        );
        return true;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HeatRoomStoreError(`Heat room TTL touch failed: ${msg}`, err);
    }
  }

  async deleteRoom(roomCode: string): Promise<boolean> {
    const code = normalizeHeatRoomCode(roomCode);
    if (!isSafeRoomCode(code)) return false;
    const ref = this.col().doc(code);
    try {
      return await this.db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return false;
        tx.delete(ref);
        return true;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new HeatRoomStoreError(`Heat room delete failed: ${msg}`, err);
    }
  }
}

export interface HeatRoomRouteDeps {
  registry: HeatRoomRegistryLike;
  nowFn: () => number;
  defaultSiteId?: () => SiteId;
  publicIdFor?: (clientId: string) => string;
  baseUrlFor?: (reqHeaders: Record<string, string | string[] | undefined>) => string | undefined;
  /** Optional live-shard state lookup merged into `GET /api/heats/:roomCode` when available. */
  fetchLiveRoom?: (siteId: SiteId, roomCode: string) => Promise<Partial<HeatRoomState> | null>;
}

/**
 * Registers Lobby Blitz Heat room routes (`GET /api/heats`, `POST /api/heats`,
 * `GET /api/heats/:roomCode`) backed by `HeatRoomRegistry` or `FirestoreHeatRoomRegistry`.
 */
export function registerHeatRoomRoutes(app: FastifyInstance, deps: HeatRoomRouteDeps): void {
  app.get('/api/heats', async (req, reply) => {
    const nowMs = deps.nowFn();
    reply.header('Cache-Control', 'no-store');
    try {
      return await deps.registry.listRooms({ nowMs });
    } catch (err) {
      req.log.error({ err }, 'heat room list failed');
      return reply.code(503).send({
        error: 'heat_rooms_unavailable',
        message: 'Blitz Heat rooms are temporarily unavailable. Please retry.',
      });
    }
  });

  app.post('/api/heats', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (isCrawlerUserAgent(req.headers['user-agent'])) {
      return reply.code(403).send({
        error: 'crawler_not_allowed',
        message: 'Automated crawlers cannot create Blitz Heat rooms.',
      });
    }
    const nowMs = deps.nowFn();
    const parsed = parseCreateHeatRoomRequest(req.body ?? {});
    if (!parsed.ok) {
      return reply.code(parsed.status).send({ error: parsed.error, message: parsed.message });
    }
    const clientId = parsed.data.clientId?.trim() || null;
    const hostPublicId = clientId && deps.publicIdFor ? deps.publicIdFor(clientId) : null;
    try {
      const outcome = await deps.registry.createRoom(parsed.data, {
        hostPublicId,
        defaultSiteId: deps.defaultSiteId?.(),
        baseUrl: deps.baseUrlFor?.(req.headers),
        nowMs,
      });
      if (!outcome.ok) {
        return reply.code(outcome.status).send({ error: outcome.error, message: outcome.message });
      }
      return reply.code(201).send(outcome.response);
    } catch (err) {
      req.log.error({ err }, 'heat room create failed');
      return reply.code(503).send({
        error: 'heat_rooms_unavailable',
        message: 'Blitz Heat rooms are temporarily unavailable. Please retry.',
      });
    }
  });

  app.get<{ Params: { roomCode: string } }>('/api/heats/:roomCode', async (req, reply) => {
    const nowMs = deps.nowFn();
    reply.header('Cache-Control', 'no-store');
    let rec: HeatRoomRecord | null;
    try {
      rec = await deps.registry.getRoom(req.params.roomCode, nowMs);
    } catch (err) {
      req.log.error({ err }, 'heat room lookup failed');
      return reply.code(503).send({
        error: 'heat_rooms_unavailable',
        message: 'Blitz Heat rooms are temporarily unavailable. Please retry.',
      });
    }
    if (!rec) {
      return reply.code(404).send({ error: 'room_not_found', message: 'Heat room not found or expired.' });
    }
    let liveState: Partial<HeatRoomState> | undefined;
    if (deps.fetchLiveRoom && !isCrawlerUserAgent(req.headers['user-agent'])) {
      try {
        const fetched = await deps.fetchLiveRoom(rec.siteId, rec.roomCode);
        if (fetched) liveState = fetched;
      } catch {
        // Fall back to the lobby registry snapshot when the shard hasn't materialized the room yet.
      }
    }
    const res = HeatRoomResponseSchema.parse({
      room: recordToState(rec, liveState),
      joinUrl: buildJoinUrl(rec.roomCode, deps.baseUrlFor?.(req.headers)),
    });
    return res;
  });
}
