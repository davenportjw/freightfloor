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
import type { FastifyInstance } from 'fastify';
import {
  CreateHeatRoomRequestSchema,
  fnv1a,
  HeatListResponseSchema,
  HeatRoomCodeSchema,
  HeatRoomResponseSchema,
  type CreateHeatRoomRequest,
  type HeatListResponse,
  type HeatRoomResponse,
  type HeatRoomState,
  type SiteId,
} from '@warehouse/protocol';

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

export interface CreateHeatRoomContext {
  hostPublicId?: string | null;
  defaultSiteId?: SiteId;
  baseUrl?: string;
  nowMs?: number;
}

export type CreateHeatRoomOutcome =
  | { ok: true; record: HeatRoomRecord; response: HeatRoomResponse }
  | { ok: false; status: 400 | 409; error: string; message: string };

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

    const parsed = CreateHeatRoomRequestSchema.safeParse(rawReq ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_heat_request',
        message: parsed.error.issues[0]?.message ?? 'Invalid heat room request.',
      };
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

export interface HeatRoomRouteDeps {
  registry: HeatRoomRegistry;
  nowFn: () => number;
  defaultSiteId?: () => SiteId;
  publicIdFor?: (clientId: string) => string;
  baseUrlFor?: (reqHeaders: Record<string, string | string[] | undefined>) => string | undefined;
  /** Optional live-shard state lookup merged into `GET /api/heats/:roomCode` when available. */
  fetchLiveRoom?: (siteId: SiteId, roomCode: string) => Promise<Partial<HeatRoomState> | null>;
}

/**
 * Registers Lobby Blitz Heat room routes (`GET /api/heats`, `POST /api/heats`,
 * `GET /api/heats/:roomCode`) backed by `HeatRoomRegistry`.
 */
export function registerHeatRoomRoutes(app: FastifyInstance, deps: HeatRoomRouteDeps): void {
  app.get('/api/heats', async (_req, reply) => {
    const nowMs = deps.nowFn();
    reply.header('Cache-Control', 'no-store');
    return deps.registry.listRooms({ nowMs });
  });

  app.post('/api/heats', async (req, reply) => {
    const nowMs = deps.nowFn();
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const clientId = typeof rawBody.clientId === 'string' && rawBody.clientId.trim() ? rawBody.clientId.trim() : null;
    const hostPublicId = clientId && deps.publicIdFor ? deps.publicIdFor(clientId) : null;
    const outcome = deps.registry.createRoom(rawBody, {
      hostPublicId,
      defaultSiteId: deps.defaultSiteId?.(),
      baseUrl: deps.baseUrlFor?.(req.headers),
      nowMs,
    });
    if (!outcome.ok) {
      return reply.code(outcome.status).send({ error: outcome.error, message: outcome.message });
    }
    reply.header('Cache-Control', 'no-store');
    return reply.code(201).send(outcome.response);
  });

  app.get<{ Params: { roomCode: string } }>('/api/heats/:roomCode', async (req, reply) => {
    const nowMs = deps.nowFn();
    const rec = deps.registry.getRoom(req.params.roomCode, nowMs);
    if (!rec) {
      return reply.code(404).send({ error: 'room_not_found', message: 'Heat room not found or expired.' });
    }
    let liveState: Partial<HeatRoomState> | undefined;
    if (deps.fetchLiveRoom) {
      try {
        const fetched = await deps.fetchLiveRoom(rec.siteId, rec.roomCode);
        if (fetched) liveState = fetched;
      } catch {
        // Fall back to the lobby registry snapshot when the shard hasn't materialized the room yet.
      }
    }
    const res = deps.registry.getRoomResponse(rec.roomCode, {
      baseUrl: deps.baseUrlFor?.(req.headers),
      nowMs,
      liveState,
    });
    if (!res) {
      return reply.code(404).send({ error: 'room_not_found', message: 'Heat room not found or expired.' });
    }
    reply.header('Cache-Control', 'no-store');
    return res;
  });
}
