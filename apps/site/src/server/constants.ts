import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { WebSocket, type WebSocketServer } from 'ws';
import {
  DISPATCH_MAX_COUNT,
  type EvictionReason,
  type ServerMessage,
  type SiteId,
  type SiteLimits,
} from '@warehouse/protocol';
import { ArmorGuard, PLAYER_RATE_LIMIT_PER_MIN } from '@warehouse/armor';
import {
  BASE_FLEET,
  FLEET_CAP,
  MAX_TIER,
  TIER_STEP,
  type RunMode,
  type SimEvent,
  type World,
} from '@warehouse/sim';
import type { PersistenceStore } from '../persistence.js';
import type { PublicIdMapper } from '../public-id.js';
import {
  CONE_EXPIRY_SEC,
  MAX_AUTONOMOUS_AGENTS,
  MAX_CONES_PER_PLAYER,
  MAX_OPEN_P0_ON_FLOOR,
  MIN_AUTONOMOUS_AGENTS,
  type FacilityGovernor,
} from '../governance.js';
import type {
  AgentBrainScheduler,
  BrainVariant,
  GeminiBrainClient,
} from '../brain.js';
import type {
  ModelArmorClient,
  NlOrderParserClient,
  NlOrderPipeline,
} from '../armor-pipeline.js';
import type {
  DispatchersCallCoordinator,
  DispatchersCallModelClient,
} from '../dispatchersCall.js';
import type { RunMasteryTracker } from '../cosmetics.js';

export const MAX_SOCKETS = 300;
/** Client-timed input stream: initial and maximum wall-clock budget (game-min) for slices. */
export const STREAM_BUDGET_START_MIN = 0.3;
export const STREAM_BUDGET_MAX_MIN = 0.6;
export const MAX_DRIVERS = 32;
/** Backoff before retrying a failed outbound transfer publish (queued transfers are kept). */
export const TRANSFER_PUBLISH_RETRY_MS = 5_000;
export const FREE_RANGE_SOFT_CAP = 26;
export const RELOCATION_BONUS_PTS = 75;
export const RELOCATION_COOLDOWN_MS = 90_000;
/** One driver seat per clientId: a second tab of the same player joins as a spectator. */
export const MAX_DRIVERS_PER_CLIENT = 1;
/** Received cross-site transfer ids kept for de-duplication (FIFO; bounds the snapshot doc). */
export const MAX_RECEIVED_TRANSFER_IDS = 2_000;
/** Protocol-level WebSocket frame ceiling (memory guard); the app limit is `MAX_WS_FRAME_BYTES`. */
export const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_INPUT_LEASE_MS = 5_000;
export const DEFAULT_IDLE_EVICTION_MS = 60_000;
/**
 * Real ms an untimed Co-Pilot (autopilot) run (e.g. Free Range with no `runEndsAt` clock)
 * may keep running without human activity before evicting to spectator (`idle_timeout`).
 * Timed runs (`blitz`/`daily`/`heat`) still finish their bounded clock naturally.
 * Override with `AUTOPILOT_IDLE_MS`.
 */
export const DEFAULT_AUTOPILOT_IDLE_EVICTION_MS = 5 * 60 * 1_000;
/**
 * Max grace window (ms) granted to a driver evicted for `idle_timeout` before the idle
 * spectator close (`4009`) fires. Prevents already-AFK sessions from getting another full
 * `SPECTATOR_IDLE_MS` on top of `idleEvictionMs` while still showing the eviction notice.
 */
export const IDLE_EVICTED_SPECTATOR_GRACE_MS = 60_000;
/**
 * Protocol-level WebSocket ping/pong liveness interval (ms). Terminates half-open TCP
 * sockets (sleeping laptops, silent Wi-Fi drops) within 1–2 intervals instead of holding
 * Cloud Run instances alive until the 3600 s request timeout. Set `0` to disable.
 * Override with `WS_HEARTBEAT_INTERVAL_MS`.
 */
export const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 30_000;
/**
 * Real ms an inactive spectator socket (no active driver/commander activity) may stay connected
 * before the shard closes it with `IDLE_SPECTATOR_CLOSE_CODE` (4009). Prevents abandoned browser
 * tabs from keeping an `IDLE_POLICY=break` shard awake and running 20 AI bots indefinitely.
 * Override with `SPECTATOR_IDLE_MS`.
 */
export const DEFAULT_SPECTATOR_IDLE_MS = 5 * 60 * 1_000;
/** WebSocket close code sent when disconnecting an idle spectator so the client pauses auto-reconnect. */
export const IDLE_SPECTATOR_CLOSE_CODE = 4009;
/**
 * Real ms with 0 connected sockets before Gemini brain calls pause and an `IDLE_POLICY=break`
 * site starts winding down. Kept short (90 s) because most visitors bounce within seconds and
 * every running minute costs ~50 brain calls; override with `IDLE_BREAK_MS`.
 */
export const DEFAULT_IDLE_BREAK_MS = 90_000;
export const DEFAULT_WIND_DOWN_MAX_MS = 60_000;
/** Min real ms between countdown-only `delta.floorOrders` refreshes per connection. */
export const FLOOR_ORDERS_INTERVAL_MS = 1_000;
/** Matches `serialize(world).history` wire cap. */
export const HISTORY_WIRE_CAP = 60;

export function resolveTicketSecret(): string {
  const configured =
    process.env.TICKET_SECRET || process.env.TICKET_HMAC_KEY || process.env.TICKET_HMAC_SECRET;
  if (configured) return configured;
  if (process.env.K_SERVICE) {
    // Never fall back to a guessable or ephemeral secret in Cloud Run.
    throw new Error(
      'TICKET_SECRET (or TICKET_HMAC_KEY) must be injected via Secret Manager in Cloud Run',
    );
  }
  console.warn(
    '[site] No TICKET_SECRET set: using an ephemeral random per-process dev secret. ' +
      'Set TICKET_SECRET (shared with the lobby) for multi-process local runs.',
  );
  return randomBytes(32).toString('hex');
}

/**
 * Ticket / proxy HMAC secret. Cloud Run must inject it via Secret Manager (startup refuses to
 * run otherwise, see `index.ts`). Off Cloud Run with no secret configured, a random
 * per-process secret is generated: tickets from any other process (e.g. a separately started
 * lobby) will not verify unless both share `TICKET_SECRET`.
 */
export const DEFAULT_TICKET_SECRET = resolveTicketSecret();

/** Real server + sim limits advertised in `welcome.limits`. */
export const SITE_LIMITS: SiteLimits = {
  maxDrivers: MAX_DRIVERS,
  maxDriversPerClient: MAX_DRIVERS_PER_CLIENT,
  fleetCap: FLEET_CAP,
  maxTier: MAX_TIER,
  baseFleet: BASE_FLEET,
  tierStep: TIER_STEP,
  minAutonomousAgents: MIN_AUTONOMOUS_AGENTS,
  maxAutonomousAgents: MAX_AUTONOMOUS_AGENTS,
  maxOpenP0: MAX_OPEN_P0_ON_FLOOR,
  conesPerPlayer: MAX_CONES_PER_PLAYER,
  coneTtlGameMin: CONE_EXPIRY_SEC,
  dispatchMaxCount: DISPATCH_MAX_COUNT,
  nlPerMinute: PLAYER_RATE_LIMIT_PER_MIN,
  /** Default on; the welcome carries the live `ENABLE_RACK_LIFT_MINIGAME` value. */
  rackLiftMinigame: true,
  /** Default on; the welcome carries the live `ENABLE_DISPATCHERS_CALL` value. */
  dispatchersCall: true,
};

/**
 * `ENABLE_RACK_LIFT_MINIGAME` — default ON; `0|false|off|no` switches it off cleanly.
 */
export function parseRackLiftMinigameFlag(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.ENABLE_RACK_LIFT_MINIGAME;
  if (raw == null || raw.trim() === '') return true;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

/** Drop the oldest received-transfer ids (Set keeps insertion order) beyond `max`. */
export function pruneReceivedTransferIds(
  world: World,
  max: number = MAX_RECEIVED_TRANSFER_IDS,
): void {
  const ids = world.receivedTransferIds;
  if (ids.size <= max) return;
  let excess = ids.size - max;
  for (const id of ids) {
    if (excess-- <= 0) break;
    ids.delete(id);
  }
}

export function difficultyNumber(diff: World['difficulty']): number {
  if (diff === 'calm' || diff === 'easy') return 1;
  if (diff === 'normal' || diff === 'medium') return 2;
  if (diff === 'surge' || diff === 'hard') return 3;
  return 4;
}

export function resolveSiteRegion(siteId: SiteId): string {
  return siteId === 'den-1'
    ? 'us-central1'
    : siteId === 'slc-2'
      ? 'us-west3'
      : siteId === 'phx-3'
        ? 'us-west4'
        : 'us-south1';
}

export function sendTo(socket: WebSocket, msg: ServerMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
  }
}

export function broadcastToClients(
  clients: ReadonlySet<ConnectedClient>,
  msg: ServerMessage,
): void {
  const payload = JSON.stringify(msg);
  for (const c of clients) {
    if (c.authenticated && c.socket.readyState === WebSocket.OPEN) {
      c.socket.send(payload);
    }
  }
}

/** Send to every authenticated connection driving vehicle `vid`. */
export function sendToVehicleDriver(
  clients: ReadonlySet<ConnectedClient>,
  vid: string,
  msg: ServerMessage,
): void {
  for (const c of clients) {
    if (c.authenticated && c.vid === vid) sendTo(c.socket, msg);
  }
}

export function countActiveDrivers(clients: ReadonlySet<ConnectedClient>): number {
  const driverClientIds = new Set<string>();
  for (const c of clients) {
    if (c.authenticated && c.role === 'driver' && c.vid) {
      driverClientIds.add(c.clientId);
    }
  }
  return driverClientIds.size;
}

export function countClientDrivers(
  clients: ReadonlySet<ConnectedClient>,
  clientId: string,
): number {
  let count = 0;
  for (const c of clients) {
    if (
      c.authenticated &&
      c.clientId === clientId &&
      c.role === 'driver' &&
      c.vid
    ) {
      count++;
    }
  }
  return count;
}

export function countConnectedSockets(clients: ReadonlySet<ConnectedClient>): number {
  let count = 0;
  for (const c of clients) {
    if (c.authenticated) count++;
  }
  return count;
}

export function countUniqueAuthenticatedClients(
  clients: ReadonlySet<ConnectedClient>,
): number {
  const clientIds = new Set<string>();
  for (const c of clients) {
    if (c.authenticated) {
      clientIds.add(c.clientId);
    }
  }
  return clientIds.size;
}

export function logAsyncError(siteId: SiteId, what: string, err: unknown): void {
  console.error(
    `[${siteId}] ${what} failed: ${err instanceof Error ? err.stack || err.message : String(err)}`,
  );
}

export type TransferPushTokenVerifier = (
  token: string,
  audience: string | readonly string[],
) => Promise<boolean>;

export interface PushTokenClaims {
  email?: string;
  email_verified?: boolean | string;
  aud?: string | string[];
  exp?: number;
  iss?: string;
}

/** Minimal ID-token verifier surface (google-auth-library `OAuth2Client`). */
export interface IdTokenVerifierClient {
  verifyIdToken(opts: {
    idToken: string;
    audience: string | string[];
  }): Promise<{ getPayload(): PushTokenClaims | undefined }>;
}

export interface PubSubPushVerifierOptions {
  /** Clock for the Cloud Run pre-verified path (test seam). */
  now?: () => number;
  /** ID-token verifier for the full-signature path (test seam; default `new OAuth2Client()`). */
  client?: IdTokenVerifierClient;
}

export interface ConnectedClient {
  socket: WebSocket;
  authenticated: boolean;
  clientId: string;
  playerId: string;
  name: string;
  ip: string;
  isBot: boolean;
  /** True for BYO external agents joined via `/api/agents/join` (server-side LLMs disabled). */
  externalAgent: boolean;
  /** Optional self-declared model/runtime label for external agents. */
  agentModel?: string;
  vid: string | null;
  role: 'driver' | 'spectator';
  ticketRole: 'driver' | 'spectator';
  ticketJti: string | null;
  evictedReason: EvictionReason | null;
  lastHumanActivityAt: number;
  runMode?: RunMode;
  connectedAtMs: number;
  lastInputAtMs: number;
  lastInputSeq: number;
  /** Consecutive unanswered protocol-level WS pings (reset to 0 on pong/message; >= 2 terminates). */
  missedPongs?: number;
  authTimer?: ReturnType<typeof setTimeout>;
  /** Subscribed to the sparse heat (traffic) layer via `{type:'layers'}`. */
  trafficLayer?: boolean;
  /** Wall-clock ms the last heat layer was sent to this connection. */
  lastHeatSentAtMs?: number;
  /** `t` of the newest value sample this connection already has. */
  seriesSentT?: number | null;
  /** Signature of `world.history` last sent to this connection. */
  historySentKey?: string;
  /** Signature of `world.hallOfFame` last sent to this connection. */
  hallSentKey?: string;
  /** JSON of the last `floorOrders` sent to this connection. */
  floorOrdersSentJson?: string;
  /** Player opted out of Dispatcher's Call via `dispatchersCallPref` (client override). */
  dispatchersCallOptOut?: boolean;
  /** Timer-insensitive signature (ready flags, counts, cone keys) of the last `floorOrders` sent. */
  floorOrdersSentShape?: string;
  /** Wall-clock ms the last `floorOrders` was sent to this connection. */
  floorOrdersSentAtMs?: number;
  /** True when the client sends sub-tick `dt` on `input` messages. */
  subTickClient?: boolean;
  /** Client-timed stream budget (game-min) that caps applied slice time to wall-clock time. */
  streamBudget?: number;
  /** Wall-clock ms the stream budget was last accrued. */
  streamBudgetAtMs?: number;
  /** True once this connection explicitly updated cosmetics via `setCosmetics` (guards async initial hydration). */
  cosmeticsSetByClient?: boolean;
}

export interface SiteServerOptions {
  siteId?: SiteId;
  seed?: number;
  initialAgents?: number;
  ticketSecret?: string;
  wsPublicUrl?: string;
  persistence?: PersistenceStore;
  governor?: FacilityGovernor;
  guard?: ArmorGuard;
  strikes?: ArmorGuard;
  brainClient?: GeminiBrainClient;
  brainVariant?: BrainVariant;
  brainScheduler?: AgentBrainScheduler;
  armorClient?: ModelArmorClient;
  nlParser?: NlOrderParserClient;
  nlPipeline?: NlOrderPipeline;
  enableIntervals?: boolean;
  /** Runs the 24-hour background ADC parity check for `gemini-decision-2`. */
  enableDecisionsAdcMonitor?: boolean;
  inputLeaseMs?: number;
  idleEvictionMs?: number;
  autopilotIdleEvictionMs?: number;
  spectatorIdleMs?: number;
  wsHeartbeatIntervalMs?: number;
  evictOnRunComplete?: boolean;
  idleBreakThresholdMs?: number;
  windDownMaxMs?: number;
  restoreFromPersistence?: boolean;
  /**
   * When true (default in Cloud Run / production), rejects direct WebSocket upgrades
   * and internal HTTP requests that do not carry a valid `x-warehouse-proxy` HMAC header
   * from the frontend `warehouse-lobby` gateway.
   */
  requireProxyAuth?: boolean;
  /**
   * Feature flag for the Rack Height Fork-Lift Minigame (ENABLE_RACK_LIFT_MINIGAME, default on; `0|false|off|no` disables).
   */
  enableRackLiftMinigame?: boolean;
  /**
   * Dispatcher's Call minigame (ENABLE_DISPATCHERS_CALL, default on; `0|false|off|no` disables).
   */
  enableDispatchersCall?: boolean;
  /** Gemini client for Dispatcher's Call (default: Vertex AI via ADC). */
  dispatchersCallClient?: DispatchersCallModelClient;
  /**
   * Verifies the Pub/Sub push OIDC bearer token on `/internal/transfer` (test seam).
   * Default: `createPubSubPushVerifier()` (google-auth-library `verifyIdToken`).
   */
  verifyTransferPushToken?: TransferPushTokenVerifier;
  /**
   * Pull inbound transfers from this shard's Pub/Sub subscription via
   * `persistence.subscribeTransfers` (production main server only; default false).
   */
  subscribeTransfers?: boolean;
  /**
   * Delay before retrying a failed outbound transfer publish
   * (default `TRANSFER_PUBLISH_RETRY_MS`; `0` retries on the next tick).
   */
  transferPublishRetryMs?: number;
}

export interface SiteServerInstance {
  app: FastifyInstance;
  wss: WebSocketServer;
  world: World;
  siteId: SiteId;
  persistence: PersistenceStore;
  governor: FacilityGovernor;
  guard: ArmorGuard;
  strikes: ArmorGuard;
  brainScheduler: AgentBrainScheduler;
  nlPipeline: NlOrderPipeline;
  clients: Set<ConnectedClient>;
  annexServers: Map<SiteId, SiteServerInstance>;
  stepTick: (nowMs?: number, background?: boolean) => Promise<void>;
  checkFactoryBreakPhase: (nowMs?: number) => Promise<void>;
  checkSurgeRelocation: (nowMs?: number) => Promise<void>;
  flushSnapshot: (nowMs?: number) => Promise<void>;
  flushHeartbeat: (nowMs?: number) => Promise<void>;
  broadcast: (msg: ServerMessage) => void;
  gracefulShutdown: () => Promise<void>;
  close: () => Promise<void>;
}

/** Shared internal runtime context passed across server submodules. */
export interface SiteServerContext {
  readonly siteId: SiteId;
  readonly options: SiteServerOptions;
  readonly ticketSecret: string;
  readonly toPublicId: PublicIdMapper;
  readonly mayBeClientId: (key: string) => boolean;
  readonly requireProxyAuth: boolean;
  readonly enableRackLiftMinigame: boolean;
  readonly enableDispatchersCall: boolean;
  readonly verifyTransferPushToken: TransferPushTokenVerifier;
  readonly inputLeaseMs: number;
  readonly idleEvictionMs: number;
  readonly autopilotIdleEvictionMs: number;
  readonly spectatorIdleMs: number;
  readonly wsHeartbeatIntervalMs: number;
  readonly evictOnRunComplete: boolean;
  readonly idleBreakThresholdMs: number;
  readonly windDownMaxMs: number;
  readonly transferPublishRetryMs: number;

  readonly world: World;
  readonly app: FastifyInstance;
  readonly wss: WebSocketServer;
  readonly persistence: PersistenceStore;
  readonly governor: FacilityGovernor;
  readonly guard: ArmorGuard;
  readonly brainScheduler: AgentBrainScheduler;
  readonly nlPipeline: NlOrderPipeline;
  readonly dispatchersCall: DispatchersCallCoordinator;
  readonly runMasteryTracker: RunMasteryTracker;

  readonly clients: Set<ConnectedClient>;
  readonly recentExternalDisconnects: Map<string, number>;
  readonly pendingEvents: SimEvent[];
  readonly relocationCooldownUntil: Map<string, number>;
  readonly persistedFinishedRuns: Set<string>;
  readonly consumedTicketIds: Map<string, number>;
  readonly annexServers: Map<SiteId, SiteServerInstance>;
  readonly annexCreationPromises: Map<SiteId, Promise<SiteServerInstance>>;

  lastHumanActiveAtMs: number;
  windingDownStartedAtMs: number | null;
  lastBroadcastPhase: World['phase'];
  shuttingDown: boolean;

  readonly broadcast: (msg: ServerMessage) => void;
  readonly getOrCreateAnnex: (annexId: SiteId) => Promise<SiteServerInstance>;
}
