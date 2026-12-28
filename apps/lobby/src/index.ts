import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateDriverCallsign, type ModelArmorClient } from '@warehouse/armor';
import { HeatRoomStateSchema, type HeatRoomState, type SiteId } from '@warehouse/protocol';
import {
  DEFAULT_MAX_WAREHOUSES,
  DEFAULT_OVERFLOW_IDLE_COOLDOWN_MS,
  DEFAULT_QUEUE_HEARTBEAT_TTL_MS,
  DEFAULT_QUEUE_SCALE_THRESHOLD,
  DEFAULT_SEAT_CLAIM_LEASE_MS,
  isCrawlerUserAgent,
  type LobbyStore,
} from './lobby/constants.js';
import {
  buildCspHeader,
  publicOrigin,
  registerSecurityHooks,
  resolveGaMeasurementId,
  resolveTicketSecret,
  resolveTrustedProxyHops,
  TokenBucketRateLimiter,
} from './lobby/security.js';
import { publicIdFor } from './lobby/resumeCodes.js';
import {
  createTopPlayersCache,
  registerDailyBoardRoute,
  type DailyGhostStore,
} from './lobby/dailyBoard.js';
import { HeatRoomRegistry, type HeatRoomRegistryLike } from './lobby/heatRooms.js';
import type { CommanderBoardStore } from './lobby/commanderBoard.js';
import {
  buildInternalBackendHeaders,
  createSiteUrlResolver,
  publicLobbyWsUrl,
  registerSiteProxyRoutes,
  registerWsProxy,
  wsUrlToInternalHttpUrl,
} from './lobby/wsProxy.js';
import {
  createQueueCoordinator,
  FirestoreLobbyStore,
  InMemoryLobbyStore,
  QueueStoreUnavailableError,
  type CoopHallReadStore,
} from './lobby/queueStore.js';
import { createShardScaler, isFreshLiveSite } from './lobby/placement.js';
import { registerCoreLobbyRoutes } from './lobby/routes.js';
import { CONTENT_SIGNAL, registerAgentDiscoveryRoutes } from './agentDiscovery.js';
import { registerTrialRoutes, TRIAL_RUN_RATE_PER_MIN } from './trials.js';
import { DEFAULT_MAX_EXTERNAL_AGENTS_PER_SITE, registerAgentRoutes } from './agents.js';

export * from './trials.js';
export * from './agents.js';
export {
  ALL_POOL_SITE_IDS,
  DAILY_BOARD_CACHE_TTL_MS,
  DEFAULT_MAX_WAREHOUSES,
  DEFAULT_OVERFLOW_IDLE_COOLDOWN_MS,
  DEFAULT_QUEUE_HEARTBEAT_TTL_MS,
  DEFAULT_QUEUE_SCALE_THRESHOLD,
  DEFAULT_SEAT_CLAIM_LEASE_MS,
  FREE_RANGE_HARD_CAP,
  FREE_RANGE_SOFT_CAP,
  HEARTBEAT_STALE_MS,
  isCrawlerUserAgent,
  LOBBY_VERSION,
  MAX_DRIVERS_PER_SITE,
  normalizePpm,
  OVERFLOW_POOL_SITE_IDS,
  SEAT_HOLD_MS,
  TICKET_TTL_MS,
  TOP_PLAYERS_CACHE_TTL_MS,
  type LobbyStore,
  type PlayerIdentityResult,
  type QueueEntry,
  type QueueTxn,
  type ResolvePlayerIdentityParams,
  type SitePhaseInput,
  type StoredDailyScore,
  type StoredPlayerDoc,
  type StoredSiteDoc,
} from './lobby/constants.js';
export {
  buildCspHeader,
  CLIENT_IP_HEADER_NAME,
  CLIENT_IP_SIG_HEADER_NAME,
  CSP_HEADER,
  resolveClientIp,
  resolveGaMeasurementId,
  resolveTicketSecret,
  resolveTrustedProxyHops,
  signClientIp,
  TokenBucketRateLimiter,
} from './lobby/security.js';
export {
  hashResumeToken,
  isResumeTokenFormat,
  PUBLIC_ID_PATTERN,
  PUBLIC_ID_PREFIX,
  publicIdFor,
  RESUME_TOKEN_PREFIX,
  resumeTokenFor,
  verifyResumeToken,
} from './lobby/resumeCodes.js';
export {
  buildInternalBackendHeaders,
  httpUrlToWsUrl,
  parseSiteUrlsMap,
  publicLobbyWsUrl,
  resolveSiteHttpBaseUrl,
  wsUrlToInternalHttpUrl,
} from './lobby/wsProxy.js';
export {
  FirestoreCoopHallReadStore,
  FirestoreLobbyStore,
  InMemoryLobbyStore,
  MemoryCoopHallReadStore,
  QueueStoreUnavailableError,
  runBufferedQueueTxn,
  type CoopHallReadStore,
} from './lobby/queueStore.js';
export {
  DEFAULT_HEAT_ROOM_TTL_MS,
  FirestoreHeatRoomRegistry,
  generateHeatRoomCode,
  HEAT_PUBLIC_SLOT_INTERVAL_MS,
  HEAT_ROOM_CODE_ALPHABET,
  HEAT_ROOM_CODE_LEN,
  HEAT_ROOMS_COLLECTION,
  HeatRoomRegistry,
  HeatRoomStoreError,
  nextPublicHeatSlot,
  normalizeHeatRoomCode,
  registerHeatRoomRoutes,
  type FirestoreHeatRoomRegistryOptions,
  type HeatRoomRecord,
  type HeatRoomRegistryLike,
  type HeatRoomStore,
} from './lobby/heatRooms.js';
export {
  DAILY_GHOST_MAX_BYTES,
  DAILY_GHOST_MAX_SAMPLES,
  DAILY_GHOST_MAX_STEP,
  FirestoreDailyGhostStore,
  getDailyGhosts,
  InMemoryDailyGhostStore,
  registerDailyGhostRoutes,
  saveDailyGhostTrack,
  validateDailyGhostTrack,
  type DailyGhostStore,
  type StoredDailyGhostRecord,
} from './lobby/dailyBoard.js';
export {
  COMMANDER_SCORES_COLLECTION,
  CommanderBoardError,
  compareCommanderEntries,
  FirestoreCommanderBoardStore,
  getCommanderLeaderboard,
  MemoryCommanderBoardStore,
  recordCommanderScore,
  registerCommanderBoardRoutes,
  type CommanderBoardStore,
} from './lobby/commanderBoard.js';
export {
  defaultWsUrlForSite,
  selectSiteForJoin,
  type PlacementResult,
} from './lobby/placement.js';

export interface LobbyServerOptions {
  store?: LobbyStore;
  ticketSecret?: string;
  now?: () => number;
  armorClient?: ModelArmorClient;
  rateLimitPerMin?: number;
  staticDir?: string;
  maxWarehouses?: number;
  queueScaleThreshold?: number;
  seatClaimLeaseMs?: number;
  queueHeartbeatTtlMs?: number;
  overflowIdleCooldownMs?: number;
  /** Trusted reverse-proxy hops in front of the lobby (default `TRUSTED_PROXY_HOPS` or 1). */
  trustedProxyHops?: number;
  /** GA4 measurement ID served to the client via `/api/config` (default `GA_MEASUREMENT_ID`; null = off). */
  gaMeasurementId?: string | null;
  /** Max concurrent external BYO agent drivers per site (default `MAX_EXTERNAL_AGENTS_PER_SITE` or 4). */
  maxExternalAgentsPerSite?: number;
  /** Per-IP rate limit for `POST /api/agents/register` (req/min). */
  agentRegisterRatePerMin?: number;
  /** Per-IP rate limit for `POST /api/agents/join` (req/min). */
  agentJoinRatePerMin?: number;
  /** Optional Synced Blitz Heat room registry (defaults to `store.heatRooms`, Firestore-backed in prod). */
  heatRooms?: HeatRoomRegistryLike;
  /** Optional live-shard heat room state fetcher override for `GET /api/heats/:roomCode`. */
  fetchLiveHeatRoom?: (siteId: SiteId, roomCode: string) => Promise<Partial<HeatRoomState> | null>;
  /** Optional Daily Shift ghost store override (defaults to `store.dailyGhosts`). */
  dailyGhosts?: DailyGhostStore | null;
  /** Optional Shift Commander leaderboard store override (defaults to `store.commanderBoard`). */
  commanderBoard?: CommanderBoardStore | null;
  /** Optional Co-Op Hall of Fame store override (defaults to `store.coopHall`). */
  coopHall?: CoopHallReadStore | null;
  /** Protocol-level WS ping/pong interval on proxied client sockets (ms); 0 disables. */
  wsHeartbeatIntervalMs?: number;
}

export type LobbyOptions = LobbyServerOptions;

export async function buildLobbyServer(opts: LobbyServerOptions = {}): Promise<FastifyInstance> {
  // Trust exactly the Cloud Run front-end hop: `req.ip` is the right-most X-Forwarded-For entry
  // (appended by Google's front end), never a client-supplied left-most value.
  const trustedProxyHops = opts.trustedProxyHops ?? resolveTrustedProxyHops();
  const app = Fastify({
    logger: false,
    // proxy-addr hop index: 0 = socket peer, 1 = right-most XFF entry, ...
    trustProxy: (_address: string, hop: number) => hop < trustedProxyHops,
  });
  const useInMemory =
    !process.env.K_SERVICE &&
    (process.env.USE_IN_MEMORY_STORE === '1' || process.env.LOBBY_IN_MEMORY === '1');
  const store = opts.store ?? (useInMemory ? new InMemoryLobbyStore() : new FirestoreLobbyStore());
  const nowFn = opts.now ?? (() => Date.now());
  const gaMeasurementId =
    opts.gaMeasurementId !== undefined
      ? resolveGaMeasurementId(opts.gaMeasurementId)
      : resolveGaMeasurementId();
  const cspHeader = buildCspHeader(gaMeasurementId);
  const secret = await resolveTicketSecret(opts.ticketSecret);
  const envRateLimit = Number(process.env.RATE_LIMIT_PER_MIN);
  const rateLimitPerMin =
    opts.rateLimitPerMin ?? (Number.isFinite(envRateLimit) && envRateLimit > 0 ? envRateLimit : 30);
  const limiter = new TokenBucketRateLimiter(rateLimitPerMin, rateLimitPerMin / 60_000);

  const envMaxWarehouses = Number(process.env.MAX_WAREHOUSES);
  const rawMaxWarehouses =
    opts.maxWarehouses ??
    (Number.isFinite(envMaxWarehouses) && envMaxWarehouses >= 4
      ? envMaxWarehouses
      : DEFAULT_MAX_WAREHOUSES);
  const maxWarehouses = Math.min(16, Math.max(4, Math.floor(rawMaxWarehouses)));

  const envQueueScaleThreshold = Number(process.env.QUEUE_SCALE_THRESHOLD);
  const queueScaleThreshold = Math.max(
    1,
    Math.floor(
      opts.queueScaleThreshold ??
        (Number.isFinite(envQueueScaleThreshold) && envQueueScaleThreshold > 0
          ? envQueueScaleThreshold
          : DEFAULT_QUEUE_SCALE_THRESHOLD),
    ),
  );

  const envSeatClaimLeaseMs = Number(process.env.SEAT_CLAIM_LEASE_MS);
  const seatClaimLeaseMs = Math.max(
    1_000,
    Math.floor(
      opts.seatClaimLeaseMs ??
        (Number.isFinite(envSeatClaimLeaseMs) && envSeatClaimLeaseMs > 0
          ? envSeatClaimLeaseMs
          : DEFAULT_SEAT_CLAIM_LEASE_MS),
    ),
  );

  const envQueueHeartbeatTtlMs = Number(process.env.QUEUE_HEARTBEAT_TTL_MS);
  const queueHeartbeatTtlMs = Math.max(
    1_000,
    Math.floor(
      opts.queueHeartbeatTtlMs ??
        (Number.isFinite(envQueueHeartbeatTtlMs) && envQueueHeartbeatTtlMs > 0
          ? envQueueHeartbeatTtlMs
          : DEFAULT_QUEUE_HEARTBEAT_TTL_MS),
    ),
  );

  const envOverflowIdleCooldownMs = Number(process.env.OVERFLOW_IDLE_COOLDOWN_MS);
  const overflowIdleCooldownMs = Math.max(
    1_000,
    Math.floor(
      opts.overflowIdleCooldownMs ??
        (Number.isFinite(envOverflowIdleCooldownMs) && envOverflowIdleCooldownMs > 0
          ? envOverflowIdleCooldownMs
          : DEFAULT_OVERFLOW_IDLE_COOLDOWN_MS),
    ),
  );

  const siteUrls = createSiteUrlResolver(store);
  const queue = createQueueCoordinator(store, { queueHeartbeatTtlMs });
  const scaler = createShardScaler({
    store,
    queue,
    recordInternalSiteUrls: siteUrls.recordInternalSiteUrls,
    maxWarehouses,
    queueScaleThreshold,
    seatClaimLeaseMs,
    overflowIdleCooldownMs,
  });
  const getCachedTopPlayers = createTopPlayersCache(store);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof QueueStoreUnavailableError) {
      console.error(`[lobby] ${err.message}`);
      return reply.code(503).send({
        error: 'queue_unavailable',
        message: 'The shared seat queue is temporarily unavailable. Please retry.',
      });
    }
    return reply.send(err);
  });

  registerSecurityHooks(app, cspHeader);

  const lobbyHealth = async () => {
    return { ok: true, service: 'lobby' };
  };
  app.get('/healthz', lobbyHealth);
  // Google Front End intercepts the exact path `/healthz` on *.a.run.app; `/healthz/` reaches us.
  app.get('/healthz/', lobbyHealth);

  // Public, non-secret client config (GA4 web measurement IDs ship in every page that uses them).
  app.get('/api/config', async (_req, reply) => {
    reply.header('Cache-Control', 'public, max-age=300');
    return { gaMeasurementId };
  });

  // Crawlers: a real robots.txt and a multi-page sitemap listing all canonical HTML entrypoints
  // (`/`, `/trials.html`, `/agents.html`). The host comes from the edge proxy's
  // X-Forwarded-Host (freightfloor.com) or the request Host.
  app.get('/robots.txt', async (req, reply) => {
    reply.type('text/plain; charset=utf-8').header('Cache-Control', 'public, max-age=3600');
    return [
      'User-agent: *',
      // https://contentsignals.org/: search, answer engines, and model training all allowed.
      `Content-Signal: ${CONTENT_SIGNAL}`,
      'Allow: /',
      'Disallow: /api/',
      'Disallow: /ws',
      'Disallow: /sites/',
      '',
      '# Plain-text summary for LLM and answer-engine crawlers.',
      `# LLMs: ${publicOrigin(req)}/llms.txt`,
      '',
      `Agentmap: ${publicOrigin(req)}/.well-known/ai-catalog.json`,
      `Sitemap: ${publicOrigin(req)}/sitemap.xml`,
      '',
    ].join('\n');
  });
  app.get('/sitemap.xml', async (req, reply) => {
    const origin = publicOrigin(req);
    reply.type('application/xml; charset=utf-8').header('Cache-Control', 'public, max-age=3600');
    return (
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      `  <url><loc>${origin}/</loc></url>\n` +
      `  <url><loc>${origin}/trials.html</loc></url>\n` +
      `  <url><loc>${origin}/agents.html</loc></url>\n` +
      '</urlset>\n'
    );
  });

  const storeWave2 = store as LobbyStore & {
    heatRooms?: HeatRoomRegistryLike;
    dailyGhosts?: DailyGhostStore;
    commanderBoard?: CommanderBoardStore;
    coopHall?: CoopHallReadStore;
  };
  const heatRooms: HeatRoomRegistryLike =
    opts.heatRooms ??
    storeWave2.heatRooms ??
    (store instanceof InMemoryLobbyStore ? store.heatRooms : new HeatRoomRegistry());
  const dailyGhosts: DailyGhostStore | null =
    opts.dailyGhosts !== undefined
      ? opts.dailyGhosts
      : (storeWave2.dailyGhosts ??
        (store instanceof InMemoryLobbyStore ? store.dailyGhosts : null));
  const commanderBoard: CommanderBoardStore | null =
    opts.commanderBoard !== undefined
      ? opts.commanderBoard
      : (storeWave2.commanderBoard ??
        (store instanceof InMemoryLobbyStore ? store.commanderBoard : null));
  const coopHall: CoopHallReadStore | null =
    opts.coopHall !== undefined
      ? opts.coopHall
      : (storeWave2.coopHall ??
        (store instanceof InMemoryLobbyStore ? store.coopHall : null));

  const HEAT_SITE_CACHE_TTL_MS = 5_000;
  let cachedHeatSites: {
    sites: Awaited<ReturnType<typeof store.getSites>>;
    fetchedAt: number;
  } | null = null;
  const fetchLiveHeatRoom =
    opts.fetchLiveHeatRoom ??
    (async (
      targetSiteId: SiteId,
      roomCode: string,
    ): Promise<Partial<HeatRoomState> | null> => {
      const nowMs = nowFn();
      if (!cachedHeatSites || nowMs - cachedHeatSites.fetchedAt >= HEAT_SITE_CACHE_TTL_MS) {
        cachedHeatSites = { sites: await store.getSites(), fetchedAt: nowMs };
      }
      const sites = cachedHeatSites.sites;
      if (sites.length > 0) {
        const target = sites.find((s) => s.id === targetSiteId);
        if (!target || !isFreshLiveSite(target, nowMs)) return null;
      }
      const wsUrl = await siteUrls.resolveInternalSiteWsUrl(targetSiteId);
      if (!wsUrl) return null;
      const baseHttp = wsUrlToInternalHttpUrl(wsUrl);
      const url = `${baseHttp}/api/heats/${encodeURIComponent(roomCode)}?site=${encodeURIComponent(targetSiteId)}`;
      const headers = await buildInternalBackendHeaders(targetSiteId, url, secret, nowFn());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      timer.unref?.();
      try {
        const resp = await fetch(url, { headers, signal: controller.signal });
        if (!resp.ok) return null;
        const body = (await resp.json()) as { room?: unknown } | null;
        const parsed = HeatRoomStateSchema.safeParse(body?.room);
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    });

  // ---- Core lobby routes: join, FIFO seat queue, callsigns, network status, and Wave 2 APIs ----
  registerCoreLobbyRoutes(app, {
    store,
    secret,
    nowFn,
    limiter,
    armorClient: opts.armorClient,
    maxWarehouses,
    queue,
    scaler,
    recordInternalSiteUrls: siteUrls.recordInternalSiteUrls,
    getCachedTopPlayers,
    heatRooms,
    fetchLiveHeatRoom,
    dailyGhosts,
    commanderBoard,
    coopHall,
  });

  // ---- Daily Shift leaderboard (best run per player per UTC day, written by the site) ----
  registerDailyBoardRoute(app, { store, nowFn });

  // ---- Floor Trials shared ghost runs (best run per player per level revision) ----
  const trialLimiter = new TokenBucketRateLimiter(TRIAL_RUN_RATE_PER_MIN, TRIAL_RUN_RATE_PER_MIN / 60_000);
  registerTrialRoutes(app, {
    store: store.trialGhosts ?? null,
    now: nowFn,
    publicIdFor: (clientId) => publicIdFor(clientId, secret),
    nameFor: async (clientId) => {
      try {
        const stored = store.getPlayerName ? await store.getPlayerName(clientId) : null;
        if (stored) return stored;
      } catch {
        // Fall back to the deterministic generated callsign below.
      }
      return generateDriverCallsign(clientId);
    },
    isCrawler: isCrawlerUserAgent,
    allowSubmit: (ip, nowMs) => trialLimiter.allow(ip, nowMs),
  });

  // ---- External BYO forklift agent registration, join, and Agent League leaderboard ----
  const envMaxExtAgents = Number(process.env.MAX_EXTERNAL_AGENTS_PER_SITE);
  const maxExternalAgentsPerSite =
    opts.maxExternalAgentsPerSite ??
    (Number.isFinite(envMaxExtAgents) && envMaxExtAgents >= 0
      ? Math.floor(envMaxExtAgents)
      : DEFAULT_MAX_EXTERNAL_AGENTS_PER_SITE);
  registerAgentRoutes(app, {
    store,
    ticketSecret: secret,
    nowFn,
    toPublicId: (clientId) => publicIdFor(clientId, secret),
    publicLobbyWsUrl,
    withJoinLock: queue.withJoinLock,
    recordInternalSiteUrls: siteUrls.recordInternalSiteUrls,
    maxExternalAgentsPerSite,
    maxWarehouses,
    registerRatePerMin: opts.agentRegisterRatePerMin,
    joinRatePerMin: opts.agentJoinRatePerMin,
  });

  // ---- Site HTTP/WebSocket reverse proxy ----
  registerSiteProxyRoutes(app, {
    store,
    secret,
    nowFn,
    resolveInternalSiteWsUrl: siteUrls.resolveInternalSiteWsUrl,
  });

  registerWsProxy(app, {
    secret,
    nowFn,
    trustedProxyHops,
    resolveInternalSiteWsUrl: siteUrls.resolveInternalSiteWsUrl,
    wsHeartbeatIntervalMs: opts.wsHeartbeatIntervalMs,
  });

  const here = dirname(fileURLToPath(import.meta.url));
  const staticRoot = opts.staticDir ?? resolve(here, '../../client/dist');
  registerAgentDiscoveryRoutes(app, { publicOrigin, staticRoot });
  if (existsSync(staticRoot)) {
    await app.register(fastifyStatic, {
      root: staticRoot,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler(async (req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/sites/')) {
        return reply.code(404).send({ error: 'not_found', message: 'API route not found' });
      }
      // Unpublished well-known documents, dotfiles, and missing assets always get a plain 404.
      const path = req.url.split('?')[0] ?? '';
      if (
        path.startsWith('/.well-known/') ||
        path.includes('/.') ||
        /\.[a-z0-9]{1,16}$/i.test(path)
      ) {
        return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
      }
      // Freight Floor has no client-side pathname routing (only `/`, `/trials.html`, and
      // `/agents.html`), so unknown paths must return a real 404 instead of 200 index.html
      // (which caused crawlers to report soft-404s and alternate-canonical duplicates).
      const accept = typeof req.headers.accept === 'string' ? req.headers.accept : '';
      if (accept.includes('text/html')) {
        return reply
          .code(404)
          .type('text/html; charset=utf-8')
          .header('X-Robots-Tag', 'noindex')
          .send(
            '<!doctype html><html lang="en"><head><meta charset="UTF-8" />' +
              '<meta name="viewport" content="width=device-width, initial-scale=1.0" />' +
              '<meta name="robots" content="noindex" />' +
              '<title>Page Not Found — Freight Floor</title></head>' +
              '<body style="max-width:40rem;margin:4rem auto;padding:0 1.25rem;font:16px/1.55 system-ui,sans-serif;color:#0f172a">' +
              '<h1>Page not found</h1>' +
              '<p>That URL does not exist on Freight Floor.</p>' +
              '<p><a href="/">Play Freight Floor</a> · <a href="/trials.html">Floor Trials</a> · <a href="/agents.html">Build a Forklift Agent</a></p>' +
              '</body></html>',
          );
      }
      return reply.code(404).type('text/plain; charset=utf-8').send('Not found');
    });
  }

  return app;
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  buildLobbyServer()
    .then((app) => app.listen({ port, host }))
    .then((addr) => {
      console.log(`[@warehouse/lobby] listening on ${addr}`);
    })
    .catch((err) => {
      console.error('[@warehouse/lobby] fatal startup error:', err);
      process.exit(1);
    });
}
