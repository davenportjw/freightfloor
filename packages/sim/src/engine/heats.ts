/**
 * Synchronized 3-Min Blitz Heats engine (Wave 2 Lane 2B).
 *
 * Pure, deterministic room lifecycle operating directly on `World.heatRooms`:
 * - Private rooms open in `'lobby'` until the host triggers `startHeatRoom` (5 s countdown).
 * - Public heats schedule directly into `'countdown'` aligned to every 4 min UTC (`:00/:04/:08…`).
 * - At `w.t >= room.startsAt`, every room member starts their 180 game-min Blitz clock
 *   simultaneously with an identical `dailyFor`-style seeded 3-card opening hand from `room.seed`.
 * - Live standings update every tick (`pts desc, deliveries desc, publicId asc`) for P1–P8 ticker.
 * - Finished rooms transition to `'podium'` at `w.t >= room.endsAt` and GC after 120 game-min.
 */
import {
  fnv1a,
  HeatRoomCodeSchema,
  mulberry32,
  SiteIdSchema,
  type HeatPlayerStanding,
  type HeatRoomState,
  type SiteId,
} from '@warehouse/protocol';
import { BLITZ_DURATION_MIN, type Card, type Vehicle, type World } from '../types.js';
import { BLITZ_DEAL_SIZE, BLITZ_DECK } from './constants.js';
import { emit, shiftIndex } from './rng.js';
import { handKey } from './helpers.js';
import { discardHand, SKILLS } from './cards.js';
import { startDriverRun } from './fare.js';

/** Synchronized Blitz Heat run length in game-minutes (180 = 3 real minutes at 10 Hz). */
export const HEAT_DURATION_MIN = BLITZ_DURATION_MIN;

/** Synced pre-start 3-2-1 countdown duration in game-minutes (5 real seconds). */
export const HEAT_COUNTDOWN_MIN = 5;

/** Public scheduled Blitz Heats start every 4 minutes on `:00/:04/:08…` UTC wall clock. */
export const HEAT_PUBLIC_INTERVAL_MS = 4 * 60 * 1000;

/** Finished podium rooms are garbage-collected this many game-minutes after `endsAt`. */
export const HEAT_PODIUM_TTL_MIN = 120;

/** Default player cap per Blitz Heat room. */
export const HEAT_DEFAULT_MAX_PLAYERS = 8;

const HEAT_MIN_PLAYERS_CAP = 2;
const HEAT_MAX_PLAYERS_CAP = 16;

const round1 = (n: number): number => Math.round(n * 10) / 10;

export interface CreateOrJoinHeatRoomOptions {
  roomCode: string;
  publicId: string;
  name: string;
  isPublic?: boolean;
  seed?: number;
  maxPlayers?: number;
  /** Optional explicit vehicle reference to bind `v.heatRoomCode`. */
  vehicle?: Vehicle;
  /** Optional explicit countdown target (`world.t`), mostly for server/test overrides. */
  startsAt?: number;
}

export interface HeatRoomResult {
  ok: boolean;
  reason?: string;
  room?: HeatRoomState;
  created?: boolean;
}

export interface LeaveHeatRoomResult {
  ok: boolean;
  roomCode?: string;
  deleted?: boolean;
  room?: HeatRoomState;
}

/** Normalize a raw room code (trim + uppercase). */
export function normalizeHeatRoomCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/** Next `:00/:04/:08…` UTC wall-clock slot strictly after `nowMs`. */
export function nextPublicHeatSlotMs(nowMs: number): number {
  return (Math.floor(nowMs / HEAT_PUBLIC_INTERVAL_MS) + 1) * HEAT_PUBLIC_INTERVAL_MS;
}

/**
 * Pure: deterministic 3-card Blitz opening hand titles for `seed`.
 * Uses its own `mulberry32(seed)` stream (same algorithm as `dailyFor`) so it never touches
 * `w.rngState` and every player in the heat receives identical opening cards.
 */
export function heatDeckForSeed(seed: number): string[] {
  const next = mulberry32(seed | 0);
  const pool: string[] = [...BLITZ_DECK];
  const cards: string[] = [];
  while (cards.length < BLITZ_DEAL_SIZE && pool.length) {
    cards.push(pool.splice(Math.floor(next() * pool.length), 1)[0]);
  }
  return cards;
}

function defaultHeatSeed(roomCode: string, w: World, isPublic: boolean, nowMs: number): number {
  const key = isPublic
    ? `ff-heat-pub:${roomCode}:${nextPublicHeatSlotMs(nowMs)}`
    : `ff-heat:${roomCode}:${w.seed}:${Math.round(w.t * 10)}`;
  return fnv1a(key) & 0x7fffffff;
}

function siteIdOf(w: World): SiteId {
  const parsed = SiteIdSchema.safeParse(w.siteId);
  return parsed.success ? parsed.data : 'den-1';
}

function findVehicleForPublicId(w: World, publicId: string, roomCode?: string): Vehicle | undefined {
  if (!publicId) return undefined;
  const matchesId = (v: Vehicle): boolean =>
    v.playerOpaqueId === publicId ||
    v.controlledByClientId === publicId ||
    v.ownerClientId === publicId ||
    v.id === publicId;

  if (roomCode) {
    const inRoom = w.vehicles.find((v) => v.heatRoomCode === roomCode && matchesId(v));
    if (inRoom) return inRoom;
  }
  const direct = w.vehicles.find(matchesId);
  if (direct) return direct;

  for (const session of w.players.values()) {
    if (session.opaqueId === publicId || session.clientId === publicId) {
      const vid = session.controlledVehicleId ?? session.dedicatedVehicleId;
      if (vid) {
        const found = w.vehicles.find((v) => v.id === vid);
        if (found) return found;
      }
    }
  }
  return undefined;
}

function resolveHandKey(w: World, v: Vehicle): string {
  const primary = handKey(v);
  if (w.cards[primary]) return primary;
  if (v.driver && w.cards[v.driver]) return v.driver;
  return primary;
}

/** Deal the heat's shared seeded 3-card Blitz hand directly to `v` without mutating `w.rngState`. */
export function dealHeatHand(w: World, v: Vehicle, room: HeatRoomState): Card[] {
  const key = resolveHandKey(w, v);
  discardHand(w, key);
  const titles = heatDeckForSeed(room.seed);
  const offer: Card[] = titles
    .map((title) => SKILLS.find((s) => s.title === title))
    .filter((s): s is (typeof SKILLS)[number] => Boolean(s))
    .map((s) => ({
      id: `c${++w.cardSeq}`,
      type: s.type,
      goal: s.goal,
      progress: 0,
      status: 'offer' as const,
      pts: s.pts,
      title: s.title,
      desc: s.desc,
      rarity: s.rarity ?? 'common',
      ...(s.humanOnly ? { humanOnly: true } : {}),
      ...(s.perk
        ? { perk: { ...s.perk }, modifiers: { ...s.perk } }
        : { modifiers: { ...s.modifiers } }),
    }));
  w.cards[key] = { shift: shiftIndex(w.t), offer, cards: [] };
  w.totals.cardDeals++;
  emit(w, 'card', `Blitz Heat ${room.roomCode} cards dealt. Keep at least one.`, {
    player: key,
    roomCode: room.roomCode,
  });
  return offer;
}

/**
 * Deterministic 1..N Mario-Kart standings calculation for a Blitz Heat room.
 * Sorts by `pts desc`, `deliveries desc`, and `publicId asc` as a deterministic tie-breaker.
 * While `room.phase === 'live'`, refreshes `pts`, `deliveries`, and `finished` from each
 * member's active vehicle on the floor (retaining the last recorded stats if a driver leaves).
 */
export function computeHeatStandings(w: World, room: HeatRoomState): HeatPlayerStanding[] {
  const rows = room.players.map((p) => {
    let pts = Math.round(p.pts);
    let deliveries = Math.max(0, Math.floor(p.deliveries));
    let finished = Boolean(p.finished);
    let name = p.name;

    if (room.phase === 'live' && !finished) {
      const v = findVehicleForPublicId(w, p.publicId, room.roomCode);
      if (v) {
        pts = Math.round(v.runPts ?? 0);
        deliveries = Math.max(0, Math.floor(v.runDeliveries ?? 0));
        finished = Boolean(v.runFinished);
        if (v.driver) name = v.driver;
      }
    }

    return {
      publicId: p.publicId,
      name,
      pts,
      deliveries,
      rank: 1,
      finished,
    };
  });

  rows.sort(
    (a, b) =>
      b.pts - a.pts ||
      b.deliveries - a.deliveries ||
      a.publicId.localeCompare(b.publicId),
  );

  for (let i = 0; i < rows.length; i++) {
    rows[i].rank = i + 1;
  }
  return rows;
}

/**
 * Create a Blitz Heat room (if absent) or join an existing one.
 * - Private rooms (`!isPublic`) open in `'lobby'` waiting for host `startHeatRoom`.
 * - Public rooms (`isPublic: true`) open in `'countdown'` synced to the next 4-min UTC slot.
 * - Enforces `maxPlayers` (default 8) and stamps `v.heatRoomCode = roomCode`.
 */
export function createOrJoinHeatRoom(w: World, opts: CreateOrJoinHeatRoomOptions): HeatRoomResult {
  const code = normalizeHeatRoomCode(opts.roomCode);
  if (!HeatRoomCodeSchema.safeParse(code).success) {
    return { ok: false, reason: 'invalid_room_code' };
  }
  const publicId = opts.publicId.trim();
  if (!publicId) {
    return { ok: false, reason: 'invalid_public_id' };
  }
  const cleanName = opts.name.trim() || 'Driver';

  w.heatRooms ??= {};
  const v = opts.vehicle ?? findVehicleForPublicId(w, publicId);

  // If the player is already seated in a different room, leave it cleanly first.
  for (const existing of Object.values(w.heatRooms)) {
    if (existing.roomCode !== code && existing.players.some((p) => p.publicId === publicId)) {
      leaveHeatRoom(w, publicId, v);
      break;
    }
  }

  let room = w.heatRooms[code];
  if (!room) {
    const isPublic = Boolean(opts.isPublic);
    const maxPlayers = Math.max(
      HEAT_MIN_PLAYERS_CAP,
      Math.min(HEAT_MAX_PLAYERS_CAP, Math.floor(opts.maxPlayers ?? HEAT_DEFAULT_MAX_PLAYERS)),
    );
    const nowMs = w.wallMs ?? Date.now();
    const seed =
      opts.seed !== undefined && Number.isFinite(opts.seed)
        ? Math.trunc(opts.seed)
        : defaultHeatSeed(code, w, isPublic, nowMs);

    let phase: HeatRoomState['phase'] = 'lobby';
    let startsAt = 0;
    let endsAt = 0;
    if (isPublic) {
      phase = 'countdown';
      if (opts.startsAt !== undefined && Number.isFinite(opts.startsAt)) {
        startsAt = round1(opts.startsAt);
      } else {
        const waitSec = Math.max(0.1, round1((nextPublicHeatSlotMs(nowMs) - nowMs) / 1000));
        startsAt = round1(w.t + waitSec);
      }
      endsAt = round1(startsAt + HEAT_DURATION_MIN);
    }

    room = {
      roomCode: code,
      siteId: siteIdOf(w),
      isPublic,
      phase,
      seed,
      startsAt,
      endsAt,
      players: [
        {
          publicId,
          name: cleanName,
          pts: 0,
          deliveries: 0,
          rank: 1,
          finished: false,
        },
      ],
      hostPublicId: publicId,
      maxPlayers,
    };
    w.heatRooms[code] = room;
    if (v) v.heatRoomCode = code;
    return { ok: true, room, created: true };
  }

  // Idempotent rejoin if already listed in this room.
  const existingPlayer = room.players.find((p) => p.publicId === publicId);
  if (existingPlayer) {
    existingPlayer.name = cleanName;
    if (v) v.heatRoomCode = code;
    room.players = computeHeatStandings(w, room);
    return { ok: true, room, created: false };
  }

  if (room.phase === 'live' || room.phase === 'podium') {
    return { ok: false, reason: 'heat_already_started', room };
  }

  const cap = room.maxPlayers || HEAT_DEFAULT_MAX_PLAYERS;
  if (room.players.length >= cap) {
    return { ok: false, reason: 'room_full', room };
  }

  room.players.push({
    publicId,
    name: cleanName,
    pts: 0,
    deliveries: 0,
    rank: room.players.length + 1,
    finished: false,
  });
  if (!room.hostPublicId) room.hostPublicId = publicId;
  if (v) v.heatRoomCode = code;
  room.players = computeHeatStandings(w, room);
  return { ok: true, room, created: false };
}

/**
 * Remove a player from their current Blitz Heat room, clear `v.heatRoomCode`,
 * reassign host when the host leaves, and delete empty private rooms.
 */
export function leaveHeatRoom(w: World, publicId: string, v?: Vehicle): LeaveHeatRoomResult {
  const vehicle = v ?? findVehicleForPublicId(w, publicId);
  const rooms = w.heatRooms;
  let room: HeatRoomState | undefined;

  if (rooms) {
    if (vehicle?.heatRoomCode && rooms[vehicle.heatRoomCode]?.players.some((p) => p.publicId === publicId)) {
      room = rooms[vehicle.heatRoomCode];
    } else {
      room = Object.values(rooms).find((r) => r.players.some((p) => p.publicId === publicId));
    }
  }

  if (vehicle) {
    vehicle.heatRoomCode = null;
  }

  if (!room || !rooms) {
    return { ok: false };
  }

  room.players = room.players.filter((p) => p.publicId !== publicId);

  if (room.players.length === 0) {
    if (!room.isPublic) {
      delete rooms[room.roomCode];
      return { ok: true, roomCode: room.roomCode, deleted: true };
    }
    room.hostPublicId = null;
    return { ok: true, roomCode: room.roomCode, deleted: false, room };
  }

  if (room.hostPublicId === publicId) {
    room.hostPublicId = room.players[0].publicId;
  }
  room.players = computeHeatStandings(w, room);
  return { ok: true, roomCode: room.roomCode, deleted: false, room };
}

/**
 * Transition a Blitz Heat room from `'lobby'` to `'countdown'` (`startsAt = w.t + 5`).
 * Private rooms require `requesterPublicId === room.hostPublicId`; public rooms allow
 * either the host or the auto-scheduler (`requesterPublicId` omitted / `null` / `'auto'`).
 */
export function startHeatRoom(
  w: World,
  roomCode: string,
  requesterPublicId?: string | null,
): HeatRoomResult {
  const code = normalizeHeatRoomCode(roomCode);
  const room = w.heatRooms?.[code];
  if (!room) {
    return { ok: false, reason: 'room_not_found' };
  }
  if (room.phase !== 'lobby') {
    return { ok: false, reason: 'not_in_lobby', room };
  }
  if (room.players.length === 0) {
    return { ok: false, reason: 'room_empty', room };
  }
  if (!room.isPublic) {
    if (!requesterPublicId || requesterPublicId !== room.hostPublicId) {
      return { ok: false, reason: 'not_host', room };
    }
  } else if (
    requesterPublicId &&
    requesterPublicId !== 'auto' &&
    room.hostPublicId &&
    requesterPublicId !== room.hostPublicId
  ) {
    return { ok: false, reason: 'not_host', room };
  }

  room.phase = 'countdown';
  room.startsAt = round1(w.t + HEAT_COUNTDOWN_MIN);
  room.endsAt = round1(room.startsAt + HEAT_DURATION_MIN);
  return { ok: true, room };
}

/**
 * Advance all Blitz Heat rooms on `w` (called from `tick(w)`):
 * 1. `'countdown' -> 'live'` at `w.t >= startsAt` (starts synced 180 game-min clocks,
 *    resets run stats, deals identical seeded 3-card hands from `room.seed`, emits `'heat_start'`).
 * 2. Updates live P1..PN standings while `'live'`.
 * 3. `'live' -> 'podium'` at `w.t >= endsAt` (finalizes standings, emits `'heat_end'`).
 * 4. Garbage-collects stale `'podium'` rooms once `w.t >= endsAt + HEAT_PODIUM_TTL_MIN`.
 */
export function stepHeatRooms(w: World): void {
  const rooms = w.heatRooms;
  if (!rooms) return;

  for (const code of Object.keys(rooms).sort()) {
    const room = rooms[code];
    if (!room) continue;

    if (room.phase === 'countdown' && w.t >= room.startsAt) {
      room.phase = 'live';
      room.startsAt = round1(w.t);
      room.endsAt = round1(w.t + HEAT_DURATION_MIN);

      for (const p of room.players) {
        p.pts = 0;
        p.deliveries = 0;
        p.finished = false;

        const v = findVehicleForPublicId(w, p.publicId, room.roomCode);
        if (v) {
          v.heatRoomCode = room.roomCode;
          startDriverRun(w, v, 'heat');
          v.runStartedAt = room.startsAt;
          v.runEndsAt = room.endsAt;
          v.runGraceUntil = null;
          v.battery = 100;
          v.wheelPaused = false;
          v.runPausedLeft = null;
          dealHeatHand(w, v, room);
        }
      }

      room.players = computeHeatStandings(w, room);
      emit(w, 'heat_start', `Blitz Heat ${room.roomCode} is LIVE (${room.players.length} drivers)!`, {
        roomCode: room.roomCode,
        seed: room.seed,
        startsAt: room.startsAt,
        endsAt: room.endsAt,
        players: room.players.map((p) => p.publicId),
      });
      continue;
    }

    if (room.phase === 'live') {
      room.players = computeHeatStandings(w, room);
      if (w.t >= room.endsAt) {
        for (const p of room.players) {
          const v = findVehicleForPublicId(w, p.publicId, room.roomCode);
          if (v) {
            v.runFinished = true;
          }
          p.finished = true;
        }
        room.phase = 'podium';
        const winner = room.players[0] ?? null;
        emit(
          w,
          'heat_end',
          winner
            ? `Blitz Heat ${room.roomCode} finished — ${winner.name} wins with ${winner.pts} pts!`
            : `Blitz Heat ${room.roomCode} finished.`,
          {
            roomCode: room.roomCode,
            winnerPublicId: winner?.publicId ?? null,
            winnerName: winner?.name ?? null,
            winnerPts: winner?.pts ?? 0,
            standings: room.players.map((p) => ({ ...p })),
          },
        );
      }
      continue;
    }

    if (room.phase === 'podium' && w.t >= room.endsAt + HEAT_PODIUM_TTL_MIN) {
      for (const v of w.vehicles) {
        if (v.heatRoomCode === room.roomCode) {
          v.heatRoomCode = null;
        }
      }
      delete rooms[code];
    }
  }
}

/** Look up the active Blitz Heat room a vehicle belongs to, or `null`. */
export function heatRoomForVehicle(
  w: World,
  v: Pick<Vehicle, 'heatRoomCode'> | null | undefined,
): HeatRoomState | null {
  const code = v?.heatRoomCode;
  if (!code || !w.heatRooms) return null;
  return w.heatRooms[code] ?? null;
}

/** Look up the active Blitz Heat room a player belongs to by `publicId`, or `null`. */
export function heatRoomForPlayer(w: World, publicId: string): HeatRoomState | null {
  if (!publicId || !w.heatRooms) return null;
  for (const room of Object.values(w.heatRooms)) {
    if (room.players.some((p) => p.publicId === publicId)) return room;
  }
  return null;
}
