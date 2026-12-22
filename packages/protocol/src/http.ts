import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DayKeySchema } from './calendar.js';
import { CLIENT_ID_PATTERN, ClientIdSchema, PhaseSchema, RunModeSchema } from './constants.js';
import {
  CosmeticCatalogItemSchema,
  CosmeticLoadoutSchema,
  PlayerMasteryStatsSchema,
  UnlockedCosmeticsSchema,
} from './cosmetics.js';
import { DailyModifierIdSchema, DailyModifierSchema } from './daily.js';
import { HeatRoomCodeSchema } from './modes.js';
import { SiteIdSchema, type SiteId } from './sites.js';

// ============================================================================
// Lobby HTTP Schemas & HMAC Ticket Helpers
// ============================================================================

export const QueueStateSchema = z.enum(['none', 'queued', 'ready', 'claimed', 'expired']);
export type QueueState = z.infer<typeof QueueStateSchema>;

export const QueueStatusSchema = z.object({
  state: QueueStateSchema,
  position: z.number().int().nonnegative(),
  totalQueued: z.number().int().nonnegative(),
  queueSize: z.number().int().nonnegative().optional(),
  estimatedWaitSec: z.number().int().nonnegative(),
  preferredSite: SiteIdSchema.optional(),
  seatLeaseId: z.string().min(4).max(96).optional(),
  claimExpiresAt: z.number().int().nonnegative().optional(),
  leaseExpiresAt: z.number().int().nonnegative().optional(),
  claimSiteId: SiteIdSchema.optional(),
  assignedSiteId: SiteIdSchema.optional(),
  claimTicket: z.string().optional(),
  claimWsUrl: z.string().optional(),
});
export type QueueStatus = z.infer<typeof QueueStatusSchema>;

export { CLIENT_ID_PATTERN, ClientIdSchema };

export const JoinRequestSchema = z.object({
  name: z.string().min(1).max(64).optional(),
  clientId: ClientIdSchema,
  prefer: SiteIdSchema.optional(),
  resume: z.string().min(2).max(64).optional(),
  mode: RunModeSchema.optional(),
  runMode: RunModeSchema.optional(),
  requeue: z.boolean().optional(),
  seatLeaseId: z.string().min(4).max(96).optional(),
  spectateOnly: z.boolean().optional(),
  /** Optional Synced Blitz Heat room code for direct `?room=XXXX` joins. */
  roomCode: HeatRoomCodeSchema.optional(),
});
export type JoinRequest = z.infer<typeof JoinRequestSchema>;

/** Lobby-issued resume code (`JoinResponse.resumeToken`; sent back in `JoinRequest.resume`). */
export const RESUME_TOKEN_PATTERN = /^wr1_[A-Za-z0-9_-]{32}$/;
export const ResumeTokenSchema = z.string().regex(RESUME_TOKEN_PATTERN);

/** Lobby-issued external agent bearer key (`POST /api/agents/register`, sent via `Authorization: Bearer`). */
export const AGENT_KEY_PREFIX = 'ffa_';
export const AGENT_KEY_PATTERN = /^ffa_[A-Za-z0-9_-]{32}$/;
export const AgentKeySchema = z.string().regex(AGENT_KEY_PATTERN);

/** Safe self-declared model/runtime label for external agents (e.g. `gemini-3.5-flash`, `rust-astar`). */
export const AGENT_MODEL_PATTERN = /^[A-Za-z0-9._:/ -]{1,48}$/;
export const AgentModelSchema = z.string().trim().regex(AGENT_MODEL_PATTERN);

/**
 * Opaque public player id (`p1_` + 22 base64url chars), derived by the lobby/site from the raw
 * clientId. Every player id the site or the leaderboard sends is a publicId; the raw clientId is a
 * bearer credential that stays with its owner (localStorage + lobby calls) and is never displayed.
 */
export const PUBLIC_ID_PATTERN = /^p1_[A-Za-z0-9_-]{22}$/;
export const PublicIdSchema = z.string().regex(PUBLIC_ID_PATTERN);

export const AgentRegisterRequestSchema = z.object({
  name: z.string().min(2).max(20),
  model: AgentModelSchema.optional(),
});
export type AgentRegisterRequest = z.infer<typeof AgentRegisterRequestSchema>;

export const AgentRegisterResponseSchema = z.object({
  apiKey: AgentKeySchema,
  agentId: z.string().min(4).max(64),
  publicId: PublicIdSchema,
  name: z.string().min(2).max(20),
  model: AgentModelSchema.optional(),
});
export type AgentRegisterResponse = z.infer<typeof AgentRegisterResponseSchema>;

export const AgentJoinRequestSchema = z.object({
  prefer: SiteIdSchema.optional(),
  preferredSite: SiteIdSchema.optional(),
  mode: RunModeSchema.optional(),
  runMode: RunModeSchema.optional(),
  model: AgentModelSchema.optional(),
});
export type AgentJoinRequest = z.infer<typeof AgentJoinRequestSchema>;

export const JoinResponseSchema = z.object({
  siteId: SiteIdSchema,
  wsUrl: z.string().min(1),
  ticket: z.string().min(1),
  expiresAt: z.number().int().nonnegative(),
  name: z.string().min(2).max(20).optional(),
  clientId: ClientIdSchema.optional(),
  role: z.enum(['driver', 'spectator']).optional(),
  isBot: z.boolean().optional(),
  /** True when this seat belongs to a BYO external agent (`POST /api/agents/join`). */
  externalAgent: z.boolean().optional(),
  /** Optional self-declared model/runtime label for external agents. */
  agentModel: AgentModelSchema.optional(),
  queue: QueueStatusSchema.optional(),
  /** Human joins only: the player's resume code (store it; show it as the "resume code"). */
  resumeToken: ResumeTokenSchema.optional(),
  /** The caller's own publicId; matches its `/api/network` leaderboard row and every id the site sends. */
  publicId: PublicIdSchema.optional(),
});
export type JoinResponse = z.infer<typeof JoinResponseSchema>;
export const ExtendedJoinResponseSchema = JoinResponseSchema;
export type ExtendedJoinResponse = JoinResponse;

export const SiteStateSchema = z.enum(['live', 'online', 'break', 'offline']);
export type SiteState = z.infer<typeof SiteStateSchema>;

export const SiteStatusSchema = z.object({
  id: SiteIdSchema,
  state: SiteStateSchema,
  drivers: z.number().int().nonnegative(),
  spectators: z.number().int().nonnegative(),
  tier: z.number().int().nonnegative(),
  shipped: z.number().int().nonnegative(),
  phase: PhaseSchema,
  wsUrl: z.string().optional(),
  updatedAt: z.number().optional(),
  /** Per-site human driver cap, as reported by the site heartbeat (site `MAX_DRIVERS`). */
  maxDrivers: z.number().int().positive().optional(),
});
export const SiteSummarySchema = SiteStatusSchema;
export type SiteStatus = z.infer<typeof SiteStatusSchema>;
export type SiteSummary = SiteStatus;

export const LeaderboardEntrySchema = z.object({
  /** Always equal to `publicId` on the wire (never the raw clientId); kept for compatibility. */
  clientId: z.string().min(1),
  /** Opaque public id (optional during rollout); match your own row with `JoinResponse.publicId`. */
  publicId: PublicIdSchema.optional(),
  name: z.string().min(1),
  siteId: SiteIdSchema.optional(),
  points: z.number().optional(),
  lifetimePoints: z.number().optional(),
  bestBlitzPts: z.number().int().min(0).optional(),
  deliveries: z.number().int().nonnegative(),
  /** Optional pallets-per-minute; rendered only when a server supplies it (not populated yet). */
  ppm: z.number().nonnegative().optional(),
  isBot: z.boolean().optional(),
  /** True when this entry belongs to a BYO external agent (Agent League leaderboard). */
  externalAgent: z.boolean().optional(),
  /** Optional self-declared model/runtime label for external agents. */
  agentModel: AgentModelSchema.optional(),
});
export const PlayerLeaderboardEntrySchema = LeaderboardEntrySchema;
export type LeaderboardEntry = z.infer<typeof LeaderboardEntrySchema>;
export type PlayerLeaderboardEntry = LeaderboardEntry;

export const AgentLeaderboardResponseSchema = z.object({
  leaderboard: z.array(LeaderboardEntrySchema),
});
export type AgentLeaderboardResponse = z.infer<typeof AgentLeaderboardResponseSchema>;

export const NetworkResponseSchema = z.object({
  sites: z.array(SiteStatusSchema),
  leaderboard: z.array(LeaderboardEntrySchema),
  queueSize: z.number().int().min(0).optional(),
  totalQueued: z.number().int().min(0).optional(),
  maxTotalDrivers: z.number().int().positive().optional(),
  maxWarehouses: z.number().int().positive().optional(),
});
export type NetworkResponse = z.infer<typeof NetworkResponseSchema>;

export const TicketPayloadSchema = z.object({
  clientId: z.string().min(1),
  name: z.string().min(1),
  siteId: SiteIdSchema,
  isBot: z.boolean(),
  /** True for external BYO agents joined via `POST /api/agents/join` (server-side LLMs disabled). */
  externalAgent: z.boolean().optional(),
  /** Optional self-declared model/runtime label for external agents. */
  agentModel: AgentModelSchema.optional(),
  exp: z.number().int().nonnegative(),
  runMode: RunModeSchema.optional(),
  carryPts: z.number().int().min(0).optional(),
  carryDeliveries: z.number().int().min(0).optional(),
  carryStreak: z.number().int().min(0).optional(),
  carryCards: z.array(z.string()).max(6).optional(),
  relocationBonus: z.number().int().min(0).optional(),
  role: z.enum(['driver', 'spectator']).optional(),
  jti: z.string().min(4).max(64).optional(),
  seatLeaseId: z.string().min(4).max(64).optional(),
  /** Optional Synced Blitz Heat room code embedded from `?room=XXXX` join. */
  roomCode: HeatRoomCodeSchema.optional(),
});
export const JoinTicketPayloadSchema = TicketPayloadSchema;
export type TicketPayload = z.infer<typeof TicketPayloadSchema>;
export type JoinTicketPayload = TicketPayload;

export function signTicket(payload: TicketPayload, secret: string): string {
  const validated = TicketPayloadSchema.parse(payload);
  const body = Buffer.from(JSON.stringify(validated), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyTicket(
  ticket: string,
  secret: string,
  nowMs: number = Date.now(),
): { ok: true; payload: TicketPayload } | { ok: false; error: 'malformed' | 'bad_signature' | 'expired' } {
  const parts = ticket.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, error: 'malformed' };
  }
  const [body, sig] = parts;
  const expectedSig = createHmac('sha256', secret).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return { ok: false, error: 'bad_signature' };
  }
  try {
    const raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const parsed = TicketPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, error: 'malformed' };
    }
    if (parsed.data.exp <= nowMs) {
      return { ok: false, error: 'expired' };
    }
    return { ok: true, payload: parsed.data };
  } catch {
    return { ok: false, error: 'malformed' };
  }
}

export const PROXY_HEADER_NAME = 'x-warehouse-proxy';

export const ProxyHeaderPayloadSchema = z.object({
  siteId: SiteIdSchema,
  exp: z.number().int().nonnegative(),
});
export type ProxyHeaderPayload = z.infer<typeof ProxyHeaderPayloadSchema>;

/**
 * Signs a short-lived, domain-separated HMAC token proving a WebSocket upgrade
 * or internal HTTP request was forwarded by the trusted frontend lobby gateway.
 */
export function signProxyHeader(
  siteId: SiteId,
  secret: string,
  nowMs: number = Date.now(),
  ttlMs: number = 60_000,
): string {
  const payload: ProxyHeaderPayload = ProxyHeaderPayloadSchema.parse({
    siteId,
    exp: nowMs + ttlMs,
  });
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(`proxy:${body}`).digest('base64url');
  return `${body}.${sig}`;
}

/**
 * Verifies the `x-warehouse-proxy` HMAC token attached by the lobby gateway.
 */
export function verifyProxyHeader(
  headerValue: string | undefined,
  expectedSiteId: SiteId,
  secret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!headerValue || typeof headerValue !== 'string') return false;
  const parts = headerValue.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return false;
  const [body, sig] = parts;
  const expectedSig = createHmac('sha256', secret).update(`proxy:${body}`).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return false;
  }
  try {
    const raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const parsed = ProxyHeaderPayloadSchema.safeParse(raw);
    if (!parsed.success) return false;
    if (parsed.data.siteId !== expectedSiteId) return false;
    if (parsed.data.exp <= nowMs) return false;
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// Daily Shift HTTP & Firestore Contracts (`/api/daily`)
// ============================================================================

/** Public description of a day's Daily Shift (welcome message, lobby config, `/api/daily`). */
export const DailyInfoSchema = z.object({
  dayKey: DayKeySchema,
  number: z.number().int(),
  modifier: DailyModifierSchema,
  /** Opening-hand card titles, in deal order. */
  cards: z.array(z.string()),
  /** Epoch ms of the next UTC midnight, when the next Daily starts. */
  resetsAt: z.number().int(),
});
export type DailyInfo = z.infer<typeof DailyInfoSchema>;

/**
 * One player's best Daily Shift run for a day, written by the site when a daily run finishes
 * (Firestore `daily{suffix}/{dayKey}/daily_scores/{clientId}`, kept only when it beats the
 * stored score). `clientId` never leaves the server; boards expose `publicId` only.
 */
export const DailyScoreDocSchema = z.object({
  dayKey: DayKeySchema,
  clientId: z.string().min(1),
  /** Opaque `p1_…` id (same derivation as the site / lobby), used for own-row matching. */
  publicId: z.string().regex(PUBLIC_ID_PATTERN),
  name: z.string().min(1).max(40),
  pts: z.number().int(),
  deliveries: z.number().int().nonnegative(),
  onTime: z.number().int().nonnegative(),
  incidents: z.number().int().nonnegative(),
  tape: z.string().max(40),
  modifier: DailyModifierIdSchema,
  siteId: z.string(),
  updatedAt: z.number().int(),
  expireAt: z.number().int(),
});
export type DailyScoreDoc = z.infer<typeof DailyScoreDocSchema>;

export const DailyBoardRowSchema = z.object({
  rank: z.number().int().positive(),
  name: z.string(),
  pts: z.number().int(),
  tape: z.string(),
  siteId: z.string(),
  /** Opaque player id; compare with `welcome.you.clientId` to find your own row. */
  publicId: z.string(),
});
export type DailyBoardRow = z.infer<typeof DailyBoardRowSchema>;

/** `GET /api/daily[?publicId=p1_…]`: today's Daily Shift leaderboard (best run per player). */
export const DailyBoardResponseSchema = z.object({
  dayKey: DayKeySchema,
  number: z.number().int(),
  modifier: DailyModifierSchema,
  resetsAt: z.number().int(),
  /** Players with a recorded score today. */
  total: z.number().int().nonnegative(),
  top: z.array(DailyBoardRowSchema),
  /** The `publicId` player's best today and rank (null without a score or publicId). */
  you: z.object({ rank: z.number().int().positive(), pts: z.number().int(), tape: z.string() }).nullable(),
});
export type DailyBoardResponse = z.infer<typeof DailyBoardResponseSchema>;

// ============================================================================
// Floor Trials Shared Ghost Runs (`/api/trials/:levelId/*`)
// ============================================================================
// The track codec and plausibility rules live in `@warehouse/sim` (trialGhost.ts);
// these are the HTTP contracts.

/** Max length of an encoded ghost track (base64url chars; a 90 s run is ~5–6 K). */
export const TRIAL_GHOST_TRACK_MAX_CHARS = 48_000;
export const TRIAL_LEVEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const TrialLevelIdSchema = z.string().regex(TRIAL_LEVEL_ID_PATTERN);
export const TrialGhostTrackSchema = z
  .string()
  .min(4)
  .max(TRIAL_GHOST_TRACK_MAX_CHARS)
  .regex(/^[A-Za-z0-9_-]+$/);

/** `POST /api/trials/:levelId/runs`: a finished winning run with its recorded trajectory. */
export const TrialRunSubmitSchema = z
  .object({
    /** Browser-local raw clientId (bearer credential; never echoed back). */
    clientId: ClientIdSchema,
    /** Level rules revision the run was driven on (`trialRev(level)`). */
    rev: z.number().int().min(1).max(1000),
    /** Level time in seconds (multiple of 0.1). */
    time: z.number().positive().max(600),
    stars: z.number().int().min(1).max(3),
    strikes: z.number().int().min(0).max(2),
    track: TrialGhostTrackSchema,
  })
  .strict();
export type TrialRunSubmit = z.infer<typeof TrialRunSubmitSchema>;

export const TrialRunSubmitResponseSchema = z.object({
  ok: z.literal(true),
  /** True when this run replaced (or created) the player's stored best for the level. */
  improved: z.boolean(),
  /** The player's stored best after this submit. */
  best: z.object({ time: z.number(), stars: z.number().int() }),
  /** 1-based world rank of the stored best (competition ranking by time). */
  rank: z.number().int().positive(),
  total: z.number().int().nonnegative(),
});
export type TrialRunSubmitResponse = z.infer<typeof TrialRunSubmitResponseSchema>;

/** One shared ghost: a player's best run on a level revision. */
export const TrialGhostSchema = z.object({
  rank: z.number().int().positive(),
  /** Opaque player id (`p1_…`), never the raw clientId. */
  publicId: z.string(),
  name: z.string(),
  time: z.number(),
  stars: z.number().int(),
  strikes: z.number().int(),
  track: z.string(),
});
export type TrialGhost = z.infer<typeof TrialGhostSchema>;

/** `GET /api/trials/:levelId/ghosts[?time=<my best>]`. */
export const TrialGhostsResponseSchema = z.object({
  levelId: TrialLevelIdSchema,
  rev: z.number().int().positive(),
  /** Players with a stored run on this level revision. */
  total: z.number().int().nonnegative(),
  /** Fastest runs (time asc), up to 3. */
  top: z.array(TrialGhostSchema),
  /** The run just faster than `time` (null without `time`, or when `time` already leads). */
  next: TrialGhostSchema.nullable(),
});
export type TrialGhostsResponse = z.infer<typeof TrialGhostsResponseSchema>;

// ============================================================================
// Player Mastery & Cosmetics Profile (`/api/profile/cosmetics`)
// ============================================================================

export const ProfileCosmeticsResponseSchema = z.object({
  unlocked: UnlockedCosmeticsSchema,
  equipped: CosmeticLoadoutSchema,
  stats: PlayerMasteryStatsSchema,
  catalog: z.array(CosmeticCatalogItemSchema),
});
export type ProfileCosmeticsResponse = z.infer<typeof ProfileCosmeticsResponseSchema>;
