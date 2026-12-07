import {
  BASE_SITE_IDS,
  type CosmeticLoadout,
  type Phase,
  type RunMode,
  type SiteId,
  type VisitUpdate,
} from '@warehouse/protocol';
import type { TrialGhostStore } from '../trials.js';

export const LOBBY_VERSION = 1;
export const HEARTBEAT_STALE_MS = 15_000;
export const FREE_RANGE_SOFT_CAP = 26;
export const FREE_RANGE_HARD_CAP = 30;
export const MAX_DRIVERS_PER_SITE = 32;
export const TICKET_TTL_MS = 60_000;
/** `/api/network` leaderboard cache TTL; the board only changes when a run ends. */
export const TOP_PLAYERS_CACHE_TTL_MS = 30_000;
/** How long the lobby reuses the Daily top-N read (per instance). */
export const DAILY_BOARD_CACHE_TTL_MS = 15_000;
/** Extra ranked docs fetched so bot / reserved-prefix filtering still fills the board. */
export const TOP_PLAYERS_OVERFETCH = 10;
/** Candidate callsigns probed with point lookups before falling back to a bounded scan. */
export const CALLSIGN_LOOKUP_ATTEMPTS = 8;

export const DEFAULT_MAX_WAREHOUSES = 4;
export const DEFAULT_QUEUE_SCALE_THRESHOLD = 8;
export const DEFAULT_SEAT_CLAIM_LEASE_MS = 20_000;
export const DEFAULT_QUEUE_HEARTBEAT_TTL_MS = 20_000;
export const DEFAULT_OVERFLOW_IDLE_COOLDOWN_MS = 300_000;

/** Named crawlers, ad/landing-page auditors, link unfurlers, and SEO/AI scrapers. */
const KNOWN_CRAWLER_UA_RE =
  /googlebot|adsbot|googleother|google-inspectiontool|mediapartners-google|apis-google|feedfetcher|chrome-lighthouse|bingbot|bingpreview|yandexbot|baiduspider|duckduckbot|applebot|facebookexternalhit|meta-externalagent|twitterbot|slackbot|discordbot|linkedinbot|telegrambot|ahrefsbot|semrushbot|mj12bot|dotbot|petalbot|gptbot|oai-searchbot|chatgpt-user|claudebot|anthropic-ai|ccbot|bytespider|perplexitybot|amazonbot|sourceaudit/i;
/** Generic self-identifying bots: `FooBot/1.0`, `(+https://…)` contact links, crawler/spider. */
const GENERIC_CRAWLER_UA_RE = /[a-z]bot\/\d|\(\+https?:|\bcrawler\b|\bspider\b/i;

/**
 * True when a `User-Agent` self-identifies as a crawler or automated auditor. Such clients never
 * play, but a join wakes a scaled-to-zero site and runs its Gemini brains, so `/api/join` refuses
 * them. Headless browsers and `node` (smoke/load harnesses) are intentionally not matched.
 */
export function isCrawlerUserAgent(userAgent: string | undefined | null): boolean {
  if (!userAgent) return false;
  return KNOWN_CRAWLER_UA_RE.test(userAgent) || GENERIC_CRAWLER_UA_RE.test(userAgent);
}

/** Shared seat-hold window after admission (matches the pending-driver expiry in getSites). */
export const SEAT_HOLD_MS = 45_000;

export const OVERFLOW_POOL_SITE_IDS: readonly SiteId[] = [
  'den-2',
  'slc-3',
  'phx-4',
  'abq-5',
  'den-3',
  'slc-4',
  'phx-5',
  'abq-6',
];

export const ALL_POOL_SITE_IDS: readonly SiteId[] = [
  ...BASE_SITE_IDS,
  ...OVERFLOW_POOL_SITE_IDS,
];

/** Returns a finite, nonnegative ppm value, or undefined when the site did not supply one. */
export function normalizePpm(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

export type SitePhaseInput = Phase | 'on_break' | 'day';

export interface StoredSiteDoc {
  id: SiteId;
  state?: 'live' | 'online' | 'break' | 'offline';
  phase?: SitePhaseInput;
  drivers: number;
  spectators: number;
  tier: number;
  shipped: number;
  wsUrl?: string;
  /** Driver cap reported by the site heartbeat (`MAX_DRIVERS`). */
  maxDrivers?: number;
  /**
   * clientIds already included in `drivers` (heartbeat roster ∪ this instance's pending
   * assignments). Used so shared seat holds are not double-counted once a driver is visible.
   */
  driverClientIds?: string[];
  /** Active Shift Commander clientIds reported by the site heartbeat (internal-only; never exposed on `/api/network`). */
  commanderClientIds?: string[];
  /** Connected BYO external agent clientIds reported by the site heartbeat. */
  externalAgentClientIds?: string[];
  /** Recent BYO external agent clean disconnects/evictions, pruned after 60s on the shard. */
  recentExternalDisconnects?: Array<{ id: string; at: number }>;
  /**
   * clientIds the site heartbeat itself reports as connected drivers (excludes this instance's
   * pending assignments). A `claimed` seat hold for a clientId listed here is released at once:
   * the driver has actually connected, so the 45 s hold is no longer needed (and must not linger
   * after they leave). When absent (e.g. in-memory/test stores whose site docs are the heartbeat),
   * `driverClientIds` is used instead.
   */
  connectedDriverClientIds?: string[];
  updatedAt: number;
}

export interface StoredPlayerDoc {
  clientId: string;
  name: string;
  siteId?: SiteId;
  points?: number;
  lifetimePoints?: number;
  bestBlitzPts?: number;
  /** Best pallets per minute from the site's player stats doc (nonnegative); omitted when absent. */
  ppm?: number;
  deliveries: number;
  totalDeliveries?: number;
  shiftsPlayed?: number;
  cleanShifts?: number;
  bestStreak?: number;
  perfectLifts?: number;
  nearMisses?: number;
  crossDocks?: number;
  crisesCompleted?: number;
  trialStars?: number;
  sitesCompleted?: string[];
  equippedCosmetics?: CosmeticLoadout;
  isBot?: boolean;
  /** True for BYO external agents joined via `/api/agents/join`. */
  externalAgent?: boolean;
  /** Optional self-declared model/runtime label for external agents. */
  agentModel?: string;
  updatedAt?: number;
  /** SHA-256 (hex) of the player's secret resume code; the raw code is never stored. */
  resumeTokenHash?: string;
  /** Return-visit ledger (UTC day keys), advanced once per day by `recordVisit` at join. */
  firstSeenDay?: string;
  lastSeenDay?: string;
  activeDays?: number;
}

export interface QueueEntry {
  clientId: string;
  name: string;
  preferredSite?: SiteId;
  mode?: RunMode;
  isBot: boolean;
  enqueuedAt: number;
  lastPolledAt: number;
  /**
   * `queued` waiting · `ready` seat leased until `leaseExpiresAt` · `claimed` seat hold: the driver
   * was admitted to `assignedSiteId` and the seat stays reserved (shared across lobby instances)
   * until the site heartbeat lists the driver or `leaseExpiresAt` lapses · `expired` terminal.
   */
  state: 'queued' | 'ready' | 'claimed' | 'expired';
  seatLeaseId: string;
  assignedSiteId?: SiteId;
  leaseExpiresAt?: number;
}

export type PlayerIdentityResult =
  | { ok: true; clientId: string; name: string }
  | { ok: false; error: string; message: string };

export interface ResolvePlayerIdentityParams {
  /** Browser-local clientId sent with the join request. */
  clientId: string;
  /**
   * SHA-256 hash of a well-formed resume code (`wr1_…`) supplied by the caller. The store looks
   * the player up by this hash only; it never matches on display names or raw clientIds.
   */
  resumeTokenHash?: string;
  /**
   * A non-code `resume` value (existing callsign lookup). Resolves an existing human driver
   * callsign in the store and never adds or creates a new custom name.
   */
  resumeCallsign?: string;
  /** Derives the resume-code hash for a clientId so the store can persist/backfill it. */
  resumeTokenHashFor?: (clientId: string) => string;
  siteId?: SiteId;
  nowMs: number;
}

/** Snapshot + buffered writes for one atomic queue mutation (Firestore transaction when available). */
export interface QueueTxn {
  /** Authoritative queue entries read inside the transaction, FIFO-sorted. */
  readonly entries: QueueEntry[];
  set(entry: QueueEntry): void;
  delete(clientId: string): void;
}

/** Public fields of a `daily{suffix}/{dayKey}/daily_scores/{clientId}` doc (written by the site). */
export interface StoredDailyScore {
  publicId: string;
  name: string;
  pts: number;
  tape: string;
  siteId: string;
  updatedAt: number;
}

/** Structural shape matching `StoredAgentKeyDoc` without creating a circular import with `agents.ts`. */
export interface AgentKeyRecord {
  keyHash: string;
  agentId: string;
  publicId: string;
  name: string;
  model?: string;
  createdAt: number;
  revokedAt?: number;
}

export interface LobbyStore {
  getSites(): Promise<StoredSiteDoc[]>;
  getTopPlayers(limit: number): Promise<StoredPlayerDoc[]>;
  listCallsigns?(query?: string, limit?: number): Promise<string[]>;
  wakeSite?(siteId: SiteId, nowMs?: number): Promise<void>;
  recordAssignment?(
    siteId: SiteId,
    clientId: string,
    role: 'driver' | 'spectator',
    nowMs: number,
  ): void;
  resolvePlayerIdentity?(params: ResolvePlayerIdentityParams): Promise<PlayerIdentityResult>;
  getQueueEntries?(): Promise<QueueEntry[]>;
  setQueueEntry?(entry: QueueEntry): Promise<void>;
  deleteQueueEntry?(clientId: string): Promise<void>;
  /**
   * Runs `fn` against an authoritative queue snapshot and commits its buffered writes atomically.
   * Implementations backed by shared storage must serialize concurrent callers across instances
   * (Firestore: `runTransaction`, retried on contention). `fn` may be re-invoked on retry.
   */
  runQueueTransaction?<T>(fn: (tx: QueueTxn) => Promise<T>): Promise<T>;
  /**
   * Advances the player's return-visit ledger (`firstSeenDay`, `lastSeenDay`, `activeDays` on
   * `players/{clientId}`) to the UTC day of `nowMs`. Writes at most once per player per day and
   * must be atomic across lobby instances (Firestore: `runTransaction`).
   */
  recordVisit?(clientId: string, nowMs: number): Promise<VisitUpdate>;
  /** Today's Daily Shift leaderboard: top `limit` best runs (pts desc) and the player count. */
  getDailyTop?(dayKey: string, limit: number): Promise<{ total: number; top: StoredDailyScore[] }>;
  /** One player's Daily entry (by opaque publicId) and its 1-based rank, or null. */
  getDailyEntry?(dayKey: string, publicId: string): Promise<{ rank: number; entry: StoredDailyScore } | null>;
  /** Floor Trials shared ghost runs (`trials/{levelId}_r{rev}/runs/{clientId}`). */
  trialGhosts?: TrialGhostStore;
  /** Stored human callsign for a raw clientId (`players/{clientId}.name`), or null. */
  getPlayerName?(clientId: string): Promise<string | null>;
  /** Read one player's mastery & cosmetics profile (`players/{clientId}`), or null if absent. */
  getPlayerProfile?(clientId: string): Promise<StoredPlayerDoc | null>;
  /** Persist a newly computed Floor Trial star total onto `players/{clientId}` so site shards stay in sync. */
  syncPlayerTrialStars?(clientId: string, trialStars: number, nowMs?: number): Promise<void>;
  /** Persist a newly minted external agent key record (keyed by SHA-256 `keyHash`). */
  createAgentKey?(doc: AgentKeyRecord): Promise<void>;
  /** Look up an external agent key record by SHA-256 `keyHash`, or null if unknown. */
  lookupAgentKey?(keyHash: string): Promise<AgentKeyRecord | null>;
  /** Top external BYO agents for the Agent League leaderboard. */
  getTopAgents?(limit: number): Promise<StoredPlayerDoc[]>;
}
