import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  BASE_SITE_IDS,
  CoopHallResponseSchema,
  COSMETIC_CATALOG,
  dayKey,
  DayKeySchema,
  evaluateUnlockedCosmetics,
  isValidSiteId,
  JoinRequestSchema,
  JoinResponseSchema,
  LeaderboardEntrySchema,
  NetworkResponseSchema,
  ProfileCosmeticsResponseSchema,
  RunModeSchema,
  sanitizeCosmeticLoadout,
  SiteIdSchema,
  signTicket,
  type LeaderboardEntry,
  type Phase,
  type PlayerMasteryStats,
  type SiteId,
  type SiteStatus,
} from '@warehouse/protocol';
import {
  generateDriverCallsign,
  inspectPromptLocally,
  isReservedBotPrefix,
  validateDisplayName,
  type ModelArmorClient,
} from '@warehouse/armor';
import {
  HEARTBEAT_STALE_MS,
  isCrawlerUserAgent,
  MAX_DRIVERS_PER_SITE,
  normalizePpm,
  OVERFLOW_POOL_SITE_IDS,
  TICKET_TTL_MS,
  type LobbyStore,
  type StoredPlayerDoc,
  type StoredSiteDoc,
} from './constants.js';
import type { TokenBucketRateLimiter } from './security.js';
import {
  hashResumeToken,
  INVALID_RESUME_ERROR,
  INVALID_RESUME_MESSAGE,
  isResumeTokenFormat,
  PUBLIC_ID_PATTERN,
  publicIdFor,
  resumeTokenFor,
  verifyResumeToken,
} from './resumeCodes.js';
import {
  recordHumanVisitAsync,
  registerDailyGhostRoutes,
  saveDailyGhostTrack,
  validateDailyGhostTrack,
  type DailyGhostStore,
} from './dailyBoard.js';
import {
  HeatRoomRegistry,
  normalizeHeatRoomCode,
  registerHeatRoomRoutes,
} from './heatRooms.js';
import {
  registerCommanderBoardRoutes,
  type CommanderBoardStore,
} from './commanderBoard.js';
import { getWeeklyTrialBoard, WEEKLY_TRIAL_BOARD_LIMIT } from '../trials.js';
import { publicLobbyWsUrl } from './wsProxy.js';
import {
  applyReservedSeats,
  buildQueueStatusForEntry,
  LobbyQueueStatusSchema,
  type CoopHallReadStore,
  type QueueCoordinator,
} from './queueStore.js';
import {
  countActiveLiveSites,
  defaultWsUrlForSite,
  isBreakSite,
  normalizePhase,
  selectSiteForJoin,
  selectSpectateSite,
  type ShardScaler,
} from './placement.js';

const ExtendedJoinRequestSchema = JoinRequestSchema.extend({
  preferredSite: SiteIdSchema.optional(),
  runMode: RunModeSchema.optional(),
});

const ExtendedJoinResponseSchema = JoinResponseSchema.extend({
  role: z.enum(['driver', 'spectator']),
  isBot: z.boolean(),
  queue: LobbyQueueStatusSchema.optional(),
  /**
   * Secret resume code for this player (`wr1_` + 32 base64url chars). Humans only. Send it back as
   * `resume` on POST /api/join from another browser to restore this identity. Treat it like a
   * password: it is never shown on leaderboards or sent to other players.
   */
  resumeToken: z.string().regex(/^wr1_[A-Za-z0-9_-]{32}$/).optional(),
  /** The caller's own opaque public id (matches its `/api/network` leaderboard row). */
  publicId: z.string().regex(PUBLIC_ID_PATTERN).optional(),
});

/**
 * Public leaderboard row: `clientId` carries the opaque publicId (never the raw clientId) so the
 * existing protocol schema (`clientId` required) still validates; `publicId` is the explicit field.
 */
const PublicLeaderboardEntrySchema = LeaderboardEntrySchema.extend({
  publicId: z.string().regex(PUBLIC_ID_PATTERN),
});
const PublicNetworkResponseSchema = NetworkResponseSchema.extend({
  leaderboard: z.array(PublicLeaderboardEntrySchema),
});

const QueueClaimRequestSchema = z.object({
  clientId: JoinRequestSchema.shape.clientId,
  seatLeaseId: z.string().min(4).max(96),
  name: z.string().optional(),
});

const QueueLeaveRequestSchema = z.object({
  clientId: JoinRequestSchema.shape.clientId,
});

export interface CoreLobbyRoutesDeps {
  store: LobbyStore;
  secret: string;
  nowFn: () => number;
  limiter: TokenBucketRateLimiter;
  armorClient?: ModelArmorClient;
  maxWarehouses: number;
  queue: QueueCoordinator;
  scaler: ShardScaler;
  recordInternalSiteUrls: (sites: StoredSiteDoc[]) => void;
  getCachedTopPlayers: (nowMs: number) => Promise<StoredPlayerDoc[]>;
  heatRooms?: HeatRoomRegistry;
  dailyGhosts?: DailyGhostStore | null;
  commanderBoard?: CommanderBoardStore | null;
  coopHall?: CoopHallReadStore | null;
}

const DailyGhostSubmitBodySchema = z.object({
  clientId: JoinRequestSchema.shape.clientId,
  dayKey: DayKeySchema.optional(),
  score: z.number().finite().nonnegative().optional(),
  pts: z.number().finite().nonnegative().optional(),
  deliveries: z.number().int().nonnegative().optional().default(0),
  name: z.string().min(1).max(40).optional(),
  track: z.string().min(1),
});

function requestBaseUrl(headers: Record<string, string | string[] | undefined>): string | undefined {
  const hostRaw = headers['x-forwarded-host'] ?? headers.host;
  const host = (Array.isArray(hostRaw) ? hostRaw[0] : hostRaw)?.split(',')[0]?.trim();
  if (!host) return undefined;
  const protoRaw = headers['x-forwarded-proto'];
  const proto = (Array.isArray(protoRaw) ? protoRaw[0] : protoRaw)?.split(',')[0]?.trim() || 'https';
  return `${proto}://${host}/`;
}

/**
 * Registers `/api/join`, `/api/queue/*`, `/api/callsigns`, and `/api/network` routes.
 */
export function registerCoreLobbyRoutes(app: FastifyInstance, deps: CoreLobbyRoutesDeps): void {
  const {
    store,
    secret,
    nowFn,
    limiter,
    armorClient,
    maxWarehouses,
    queue,
    scaler,
    recordInternalSiteUrls,
    getCachedTopPlayers,
    heatRooms,
    dailyGhosts,
    commanderBoard,
    coopHall,
  } = deps;

  app.post('/api/join', async (req, reply) => {
    const nowMs = nowFn();
    // Crawlers (AdsBot, Googlebot, Lighthouse, SEO/AI scrapers) render the page and fire a join,
    // which would wake a site shard and burn Gemini brain calls for nobody. Refuse before any
    // rate-limit bookkeeping, identity writes, or site wake.
    if (isCrawlerUserAgent(req.headers['user-agent'])) {
      return reply.code(403).send({
        error: 'crawler_not_allowed',
        message: 'Automated crawlers cannot join a warehouse shift.',
      });
    }
    const ip = req.ip || '127.0.0.1';
    if (!limiter.allow(ip, nowMs)) {
      return reply.code(429).send({
        error: 'rate_limited',
        message: 'Too many join requests from this IP. Please wait a moment.',
      });
    }

    const parsedBody = ExtendedJoinRequestSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: parsedBody.error.issues[0]?.message ?? 'Invalid join request payload.',
      });
    }

    const {
      name: rawName,
      prefer,
      preferredSite: prefAlias,
      clientId,
      resume,
      mode: modeField,
      runMode: runModeField,
      requeue,
      seatLeaseId: requestedLeaseId,
      spectateOnly,
      roomCode: rawRoomCode,
    } = parsedBody.data;
    const normalizedRoomCode = rawRoomCode ? normalizeHeatRoomCode(rawRoomCode) : undefined;
    const heatRoomRecord =
      normalizedRoomCode && heatRooms ? heatRooms.getRoom(normalizedRoomCode, nowMs) : null;
    if (heatRoomRecord && heatRooms) {
      heatRooms.touchRoom(heatRoomRecord.roomCode, undefined, nowMs);
    }
    const pinnedSiteId: SiteId | undefined = heatRoomRecord?.siteId;
    const mode = runModeField ?? modeField ?? (normalizedRoomCode ? 'heat' : undefined);
    const preferredSite = pinnedSiteId ?? prefAlias ?? prefer;

    // `resume` is either a secret resume code (`wr1_…`, minted by this lobby) or an existing callsign.
    // Callsign lookups are validated for display-name hygiene and prompt injection before querying the
    // store, and can only return an existing human player's callsign (never adding a new name).
    const resumeValue = typeof resume === 'string' ? resume.trim() : '';
    const resumeIsToken = resumeValue.length > 0 && isResumeTokenFormat(resumeValue);
    if (resumeValue.length > 0 && !resumeIsToken) {
      const resumeCheck = validateDisplayName(resumeValue);
      if (!resumeCheck.ok || inspectPromptLocally(resumeValue).flagged) {
        return reply.code(400).send({
          error: resumeCheck.ok ? 'invalid_name' : resumeCheck.code,
          message: resumeCheck.ok ? 'Invalid callsign lookup query.' : resumeCheck.message,
        });
      }
    }

    let isBot = false;
    let botName = '';
    let validatedHumanName = '';
    if (typeof rawName === 'string' && rawName.trim().length > 0) {
      const nameCheck = validateDisplayName(rawName, { allowBotPrefix: true });
      if (!nameCheck.ok) {
        return reply.code(400).send({
          error: nameCheck.code,
          message: nameCheck.message,
        });
      }

      // Screen display name with local RAI/XSS/injection filter + optional Model Armor client
      const localVerdict = inspectPromptLocally(nameCheck.name);
      if (localVerdict.flagged) {
        return reply.code(400).send({
          error: 'armor_blocked',
          message: 'Display name rejected by safety filter.',
        });
      }
      if (armorClient) {
        const remoteVerdict = await armorClient.sanitizeUserPrompt(nameCheck.name);
        if (remoteVerdict.flagged) {
          return reply.code(400).send({
            error: 'armor_blocked',
            message: 'Display name rejected by Model Armor safety filter.',
          });
        }
      }
      if (nameCheck.isBot) {
        isBot = true;
        botName = nameCheck.name;
      } else {
        validatedHumanName = nameCheck.name;
      }
    }

    const outcome = await queue.withJoinLock(async () => {
      await queue.pruneExpiredQueueEntries(nowMs);

      let resolvedClientId = clientId;
      let resolvedName = isBot ? botName : generateDriverCallsign(clientId);

      if (!isBot && store.resolvePlayerIdentity) {
        const identity = await store.resolvePlayerIdentity({
          clientId,
          ...(resumeIsToken ? { resumeTokenHash: hashResumeToken(resumeValue) } : {}),
          ...(resumeValue && !resumeIsToken ? { resumeCallsign: resumeValue } : {}),
          resumeTokenHashFor: (id) => hashResumeToken(resumeTokenFor(id, secret)),
          siteId: preferredSite,
          nowMs,
        });
        if (!identity.ok) {
          return {
            ok: false as const,
            status: 404 as const,
            error: identity.error,
            message: identity.message,
          };
        }
        // Defense in depth: the code must be the HMAC of the clientId it resolved to.
        if (resumeIsToken && !verifyResumeToken(resumeValue, identity.clientId, secret)) {
          return {
            ok: false as const,
            status: 404 as const,
            error: INVALID_RESUME_ERROR,
            message: INVALID_RESUME_MESSAGE,
          };
        }
        resolvedClientId = identity.clientId;
        const runSuffixMatch =
          !resumeValue &&
          validatedHumanName &&
          validatedHumanName.toLowerCase().startsWith(`${identity.name.toLowerCase()} run `)
            ? validatedHumanName.slice(identity.name.length)
            : '';
        resolvedName = runSuffixMatch ? `${identity.name}${runSuffixMatch}` : identity.name;
      }

      // Case 1: Explicit seatLeaseId claim via POST /api/join
      if (requestedLeaseId) {
        const claimed = await queue.claimReadyLease(
          [resolvedClientId, clientId],
          requestedLeaseId,
          nowMs,
        );
        if (!claimed) {
          return {
            ok: false as const,
            status: 410 as const,
            error: 'lease_expired',
            message: 'Seat reservation lease has expired or is invalid.',
          };
        }
        const { entry, totalQueued } = claimed;
        const assignedSiteId = claimed.siteId;
        if (store.recordAssignment) {
          store.recordAssignment(assignedSiteId, resolvedClientId, 'driver', nowMs);
        }
        return {
          ok: true as const,
          placement: {
            siteId: assignedSiteId,
            wsUrl: defaultWsUrlForSite(assignedSiteId),
            role: 'driver' as const,
            wokeBreakSite: false,
          },
          resolvedClientId,
          resolvedName,
          seatLeaseId: entry.seatLeaseId,
          effectiveMode: mode ?? entry.mode,
          queueStatus: LobbyQueueStatusSchema.parse({
            state: 'claimed',
            position: 0,
            totalQueued,
            estimatedWaitSec: 0,
            assignedSiteId,
            claimSiteId: assignedSiteId,
            seatLeaseId: entry.seatLeaseId,
          }),
        };
      }

      const sites = await store.getSites();
      recordInternalSiteUrls(sites);

      // Case 2: Explicit spectateOnly request (bypass driver placement & queue)
      if (spectateOnly) {
        const spectatePlacement = selectSpectateSite(sites, preferredSite, nowMs, maxWarehouses);
        if (!spectatePlacement) {
          return {
            ok: false as const,
            status: 503 as const,
            error: 'no_sites_available',
            message: 'No live warehouse sites are currently reachable.',
          };
        }
        if (store.recordAssignment) {
          store.recordAssignment(spectatePlacement.siteId, resolvedClientId, 'spectator', nowMs);
        }
        return {
          ok: true as const,
          placement: spectatePlacement,
          resolvedClientId,
          resolvedName,
          seatLeaseId: undefined,
          effectiveMode: mode,
          queueStatus: undefined,
        };
      }

      // Case 3: Normal join or requeue after eviction
      if (requeue) {
        await queue.removeFromQueue(
          resolvedClientId !== clientId ? [resolvedClientId, clientId] : [resolvedClientId],
        );
      }

      await scaler.maybeScaleWarehouses(nowMs);
      const currentEntries = await scaler.allocateAvailableSeats(nowMs);
      const refreshedSites = await store.getSites();
      recordInternalSiteUrls(refreshedSites);

      // If this client already holds a queue entry (and did not pass requeue: true), return their status
      let existingEntry = currentEntries.find(
        (e) => e.clientId === resolvedClientId && e.state !== 'claimed',
      );
      if (existingEntry && !requeue) {
        existingEntry = await queue.touchQueueEntry(
          resolvedClientId,
          nowMs,
          mode !== undefined ? { mode } : {},
        );
        if (existingEntry && existingEntry.state === 'ready' && existingEntry.assignedSiteId) {
          const qStatus = buildQueueStatusForEntry(
            existingEntry,
            currentEntries,
            countActiveLiveSites(refreshedSites, nowMs),
          );
          return {
            ok: true as const,
            placement: {
              siteId: existingEntry.assignedSiteId,
              wsUrl: defaultWsUrlForSite(existingEntry.assignedSiteId),
              role: 'spectator' as const,
              wokeBreakSite: false,
            },
            resolvedClientId,
            resolvedName,
            seatLeaseId: existingEntry.seatLeaseId,
            effectiveMode: existingEntry.mode,
            queueStatus: qStatus,
          };
        }
      }

      const effectiveMode = mode ?? existingEntry?.mode;
      const queuedAheadCount = currentEntries.filter(
        (e) => e.state === 'queued' && e.clientId !== resolvedClientId,
      ).length;
      const effectiveSites = applyReservedSeats(refreshedSites, currentEntries, nowMs);

      const placed = await selectSiteForJoin(
        effectiveSites,
        preferredSite,
        nowMs,
        store.wakeSite ? (siteId) => store.wakeSite!(siteId, nowMs) : undefined,
        effectiveMode,
        maxWarehouses,
        pinnedSiteId,
      );
      if (!placed) {
        return {
          ok: false as const,
          status: 503 as const,
          error: 'no_sites_available',
          message: 'No live warehouse sites are currently reachable.',
        };
      }

      // Direct driver admission if a driver seat is open and no FIFO queue is waiting ahead.
      // Re-validated and recorded as a shared seat hold inside a queue transaction so the other
      // lobby instance cannot hand out the same seat before the site heartbeat catches up.
      if (placed.role === 'driver' && queuedAheadCount === 0) {
        const siteDoc: StoredSiteDoc = refreshedSites.find((s) => s.id === placed.siteId) ?? {
          id: placed.siteId,
          drivers: 0,
          spectators: 0,
          tier: 0,
          shipped: 0,
          updatedAt: nowMs,
        };
        const admitted = await queue.admitDirectDriver(
          siteDoc,
          {
            clientId: resolvedClientId,
            name: resolvedName,
            isBot,
            preferredSite,
            mode: effectiveMode,
            enqueuedAt: nowMs,
            lastPolledAt: nowMs,
          },
          nowMs,
        );
        if (admitted) {
          if (store.recordAssignment) {
            store.recordAssignment(placed.siteId, resolvedClientId, 'driver', nowMs);
          }
          return {
            ok: true as const,
            placement: placed,
            resolvedClientId,
            resolvedName,
            seatLeaseId: undefined,
            effectiveMode,
            queueStatus: undefined,
          };
        }
      }

      // All active warehouses are at 32/32 capacity (or queue is ahead): enqueue player into FIFO queue
      const spectateSiteId = placed.siteId;
      // Enqueue atomically and derive position / totalQueued from the same authoritative snapshot.
      const { newEntry, initialQueueStatus } = await queue.enqueueDriver({
        clientId: resolvedClientId,
        name: resolvedName,
        isBot,
        preferredSite,
        mode: effectiveMode,
        requeue,
        nowMs,
        activeSiteCount: countActiveLiveSites(refreshedSites, nowMs),
      });

      // Trigger auto-scaler after enqueue in case this arrival reached queueScaleThreshold
      await scaler.maybeScaleWarehouses(nowMs);

      if (store.recordAssignment) {
        store.recordAssignment(spectateSiteId, resolvedClientId, 'spectator', nowMs);
      }

      return {
        ok: true as const,
        placement: {
          siteId: spectateSiteId,
          wsUrl: placed.wsUrl,
          role: 'spectator' as const,
          wokeBreakSite: false,
        },
        resolvedClientId,
        resolvedName,
        seatLeaseId: newEntry.seatLeaseId,
        effectiveMode,
        queueStatus: initialQueueStatus,
      };
    });

    if (!outcome.ok) {
      return reply.code(outcome.status).send({
        error: outcome.error,
        message: outcome.message,
      });
    }

    const { placement, resolvedClientId, resolvedName, seatLeaseId, effectiveMode, queueStatus } = outcome;
    if (!isBot) {
      recordHumanVisitAsync(store, resolvedClientId, nowMs, (err) => {
        req.log.warn({ err }, 'recordVisit failed');
      });
    }
    const expiresAt = nowMs + TICKET_TTL_MS;
    const ticket = signTicket(
      {
        clientId: resolvedClientId,
        name: resolvedName,
        siteId: placement.siteId,
        isBot,
        role: placement.role,
        jti: randomUUID(),
        ...(seatLeaseId ? { seatLeaseId } : {}),
        exp: expiresAt,
        ...(effectiveMode ? { runMode: effectiveMode } : {}),
        ...(normalizedRoomCode ? { roomCode: normalizedRoomCode } : {}),
      },
      secret,
    );

    const responsePayload = ExtendedJoinResponseSchema.parse({
      siteId: placement.siteId,
      wsUrl: publicLobbyWsUrl(req, placement.siteId),
      ticket,
      expiresAt,
      role: placement.role,
      isBot,
      name: resolvedName,
      clientId: resolvedClientId,
      publicId: publicIdFor(resolvedClientId, secret),
      ...(queueStatus ? { queue: queueStatus } : {}),
      ...(!isBot && store.resolvePlayerIdentity
        ? { resumeToken: resumeTokenFor(resolvedClientId, secret) }
        : {}),
    });

    return reply.code(200).send(responsePayload);
  });

  app.get<{ Querystring: { clientId?: string } }>('/api/queue/status', async (req, reply) => {
    const nowMs = nowFn();
    const parsedClient = JoinRequestSchema.shape.clientId.safeParse(req.query?.clientId);
    if (!parsedClient.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Valid clientId query parameter is required.',
      });
    }
    const clientId = parsedClient.data;

    const statusPayload = await queue.withJoinLock(async () => {
      // Heartbeat first (transactional) so a live poller is never pruned as stale.
      await queue.heartbeatQueuedEntry(clientId, nowMs);

      await queue.pruneExpiredQueueEntries(nowMs);
      await scaler.maybeScaleWarehouses(nowMs);
      const entries = await scaler.allocateAvailableSeats(nowMs);
      const sites = await store.getSites();
      recordInternalSiteUrls(sites);

      const entry = entries.find((e) => e.clientId === clientId && e.state !== 'claimed');
      if (!entry) {
        const totalQueued = entries.filter((e) => e.state === 'queued').length;
        return LobbyQueueStatusSchema.parse({
          state: 'expired',
          position: 0,
          totalQueued,
          estimatedWaitSec: 0,
        });
      }

      const touched = (await queue.touchQueueEntry(clientId, nowMs)) ?? entry;

      return buildQueueStatusForEntry(touched, entries, countActiveLiveSites(sites, nowMs));
    });

    return reply.code(200).send(statusPayload);
  });

  app.post('/api/queue/claim', async (req, reply) => {
    const nowMs = nowFn();
    const parsedBody = QueueClaimRequestSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: parsedBody.error.issues[0]?.message ?? 'Invalid queue claim payload.',
      });
    }
    const { clientId, seatLeaseId } = parsedBody.data;

    const outcome = await queue.withJoinLock(async () => {
      await queue.pruneExpiredQueueEntries(nowMs);
      const claimed = await queue.claimReadyLease([clientId], seatLeaseId, nowMs);
      if (!claimed) {
        return {
          ok: false as const,
          status: 410 as const,
          error: 'lease_expired',
          message: 'Seat reservation lease has expired or is invalid.',
        };
      }

      if (store.recordAssignment) {
        store.recordAssignment(claimed.siteId, claimed.entry.clientId, 'driver', nowMs);
      }

      return {
        ok: true as const,
        entry: claimed.entry,
        siteId: claimed.siteId,
        totalQueued: claimed.totalQueued,
      };
    });

    if (!outcome.ok) {
      return reply.code(outcome.status).send({
        error: outcome.error,
        message: outcome.message,
      });
    }

    const { entry, siteId, totalQueued } = outcome;
    const expiresAt = nowMs + TICKET_TTL_MS;
    const ticket = signTicket(
      {
        clientId: entry.clientId,
        name: entry.name,
        siteId,
        isBot: entry.isBot,
        role: 'driver',
        jti: randomUUID(),
        seatLeaseId: entry.seatLeaseId,
        exp: expiresAt,
        ...(entry.mode ? { runMode: entry.mode } : {}),
      },
      secret,
    );

    const responsePayload = ExtendedJoinResponseSchema.parse({
      siteId,
      wsUrl: publicLobbyWsUrl(req, siteId),
      ticket,
      expiresAt,
      role: 'driver',
      isBot: entry.isBot,
      name: entry.name,
      clientId: entry.clientId,
      queue: {
        state: 'claimed',
        position: 0,
        totalQueued,
        estimatedWaitSec: 0,
        assignedSiteId: siteId,
        claimSiteId: siteId,
        seatLeaseId: entry.seatLeaseId,
      },
    });

    return reply.code(200).send(responsePayload);
  });

  app.post('/api/queue/leave', async (req, reply) => {
    const nowMs = nowFn();
    const parsedBody = QueueLeaveRequestSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: parsedBody.error.issues[0]?.message ?? 'Invalid queue leave payload.',
      });
    }
    const { clientId } = parsedBody.data;

    await queue.withJoinLock(async () => {
      await queue.removeFromQueue([clientId]);
      await queue.pruneExpiredQueueEntries(nowMs);
      await scaler.allocateAvailableSeats(nowMs);
    });

    return reply.code(200).send({ ok: true });
  });

  app.get('/api/callsigns', async (req, reply) => {
    const queryObj = (req.query ?? {}) as Record<string, unknown>;
    const rawQ = typeof queryObj.q === 'string' ? queryObj.q.trim().slice(0, 24) : '';
    if (rawQ && inspectPromptLocally(rawQ).flagged) {
      return reply.code(200).send({ callsigns: [] });
    }
    const callsigns = store.listCallsigns ? await store.listCallsigns(rawQ, 20) : [];
    return reply.code(200).send({ callsigns });
  });

  app.get<{ Querystring: { clientId?: string } }>('/api/profile/cosmetics', async (req, reply) => {
    const parsedClient = JoinRequestSchema.shape.clientId.safeParse(req.query?.clientId);
    if (!parsedClient.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Valid clientId query parameter is required.',
      });
    }
    const clientId = parsedClient.data;
    if (!store.getPlayerProfile) {
      return reply.code(503).send({
        error: 'profile_unavailable',
        message: 'Player cosmetics profile store is temporarily unavailable.',
      });
    }

    try {
      const [profile, earnedTrialStars] = await Promise.all([
        store.getPlayerProfile(clientId),
        store.trialGhosts?.getPlayerTrialStars
          ? store.trialGhosts.getPlayerTrialStars(clientId)
          : Promise.resolve(0),
      ]);

      const nonNegInt = (v: unknown): number =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

      const storedTrialStars = nonNegInt(profile?.trialStars);
      const trialStars = Math.max(storedTrialStars, nonNegInt(earnedTrialStars));

      // Keep players/{clientId}.trialStars in sync when trials runs have earned more stars
      // so site shards verifying `setCosmetics` see the same earned trial stars.
      if (trialStars > storedTrialStars && store.syncPlayerTrialStars) {
        void store.syncPlayerTrialStars(clientId, trialStars, nowFn()).catch((err) => {
          req.log.warn({ err }, 'syncPlayerTrialStars failed');
        });
      }

      const stats: PlayerMasteryStats = {
        totalDeliveries: nonNegInt(profile?.totalDeliveries ?? profile?.deliveries),
        bestBlitzPts: nonNegInt(profile?.bestBlitzPts),
        bestStreak: nonNegInt(profile?.bestStreak),
        shiftsPlayed: nonNegInt(profile?.shiftsPlayed),
        perfectLifts: nonNegInt(profile?.perfectLifts),
        nearMisses: nonNegInt(profile?.nearMisses),
        crossDocks: nonNegInt(profile?.crossDocks),
        crisesCompleted: nonNegInt(profile?.crisesCompleted),
        cleanShifts: nonNegInt(profile?.cleanShifts),
        trialStars,
      };

      const unlocked = evaluateUnlockedCosmetics(stats);
      const equipped = sanitizeCosmeticLoadout(profile?.equippedCosmetics, unlocked);
      const payload = ProfileCosmeticsResponseSchema.parse({
        unlocked,
        equipped,
        stats,
        catalog: [...COSMETIC_CATALOG],
      });
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send(payload);
    } catch (err) {
      req.log.error({ err }, 'profile cosmetics read failed');
      return reply.code(503).send({
        error: 'profile_unavailable',
        message: 'Could not load player cosmetics profile right now.',
      });
    }
  });

  app.get('/api/network', async (req, reply) => {
    const nowMs = nowFn();
    await queue.withJoinLock(async () => {
      await queue.pruneExpiredQueueEntries(nowMs);
    });
    const [storedSites, topPlayers, queueEntries] = await Promise.all([
      store.getSites(),
      getCachedTopPlayers(nowMs),
      queue.getQueueEntries(),
    ]);
    recordInternalSiteUrls(storedSites);

    const byId = new Map<SiteId, StoredSiteDoc>();
    for (const s of storedSites) {
      byId.set(s.id, s);
    }

    const visibleSiteIds: SiteId[] = [...BASE_SITE_IDS];
    for (const overflowId of OVERFLOW_POOL_SITE_IDS.slice(
      0,
      Math.max(0, maxWarehouses - BASE_SITE_IDS.length),
    )) {
      const s = byId.get(overflowId);
      if (s && nowMs - s.updatedAt <= HEARTBEAT_STALE_MS && s.state !== 'offline') {
        visibleSiteIds.push(overflowId);
      }
    }

    const sites: SiteStatus[] = visibleSiteIds.map((id) => {
      const s = byId.get(id);
      const gatewayWsUrl = publicLobbyWsUrl(req, id);
      if (!s) {
        return {
          id,
          state: 'offline',
          drivers: 0,
          spectators: 0,
          tier: 0,
          shipped: 0,
          phase: 'running',
          wsUrl: gatewayWsUrl,
          maxDrivers: MAX_DRIVERS_PER_SITE,
          updatedAt: 0,
        };
      }

      const fresh = nowMs - s.updatedAt <= HEARTBEAT_STALE_MS;
      let state: SiteStatus['state'] = 'offline';
      let phase: Phase = normalizePhase(s.phase);

      if (isBreakSite(s) && (fresh || s.updatedAt > 0)) {
        state = 'break';
        phase = 'break';
      } else if (fresh && s.state !== 'offline') {
        state = s.state === 'live' ? 'live' : 'online';
      } else {
        state = 'offline';
      }

      return {
        id,
        state,
        drivers: state === 'offline' ? 0 : s.drivers,
        spectators: state === 'offline' ? 0 : s.spectators,
        tier: s.tier,
        shipped: s.shipped,
        phase,
        wsUrl: gatewayWsUrl,
        maxDrivers: s.maxDrivers ?? MAX_DRIVERS_PER_SITE,
        updatedAt: s.updatedAt,
      };
    });

    const leaderboard: Array<LeaderboardEntry & { publicId: string }> = topPlayers
      .filter((p) => !p.isBot && !isReservedBotPrefix(p.name))
      .slice(0, 10)
      .map((p) => {
        const publicId = publicIdFor(p.clientId, secret);
        return {
          // Never expose the raw clientId (a bearer secret for queue claims / own-identity joins).
          clientId: publicId,
          publicId,
          name: p.name,
          siteId: p.siteId,
          points: p.points ?? p.lifetimePoints ?? 0,
          lifetimePoints: p.lifetimePoints ?? p.points ?? 0,
          ...(p.bestBlitzPts !== undefined ? { bestBlitzPts: p.bestBlitzPts } : {}),
          ...(normalizePpm(p.ppm) !== undefined ? { ppm: normalizePpm(p.ppm) } : {}),
          deliveries: p.deliveries,
          isBot: false,
        };
      });

    const queueSize = queueEntries.filter((e) => e.state === 'queued').length;
    const activeOrBaseCount = Math.max(
      BASE_SITE_IDS.length,
      sites.filter((s) => s.state !== 'offline').length,
    );
    const maxTotalDrivers = activeOrBaseCount * MAX_DRIVERS_PER_SITE;

    const payload = PublicNetworkResponseSchema.parse({
      sites,
      leaderboard,
      queueSize,
      maxTotalDrivers,
      maxWarehouses,
    });
    return reply.code(200).send(payload);
  });

  // ---- Wave 2: Synced Blitz Heat Room registry (`POST/GET /api/heats`, `GET /api/heats/:roomCode`) ----
  if (heatRooms) {
    registerHeatRoomRoutes(app, {
      registry: heatRooms,
      nowFn,
      publicIdFor: (cid) => publicIdFor(cid, secret),
      baseUrlFor: requestBaseUrl,
    });
  }

  // ---- Wave 2: Daily Shift Ghosts (`GET /api/daily/ghosts`, `POST /api/daily/ghosts`) ----
  if (dailyGhosts) {
    registerDailyGhostRoutes(app, { ghostStore: dailyGhosts, nowFn });
  } else {
    app.get('/api/daily/ghosts', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return reply.code(503).send({
        error: 'daily_ghosts_unavailable',
        message: 'Daily ghosts store is unavailable right now.',
      });
    });
  }

  app.post('/api/daily/ghosts', { bodyLimit: 64 * 1024 }, async (req, reply) => {
    const nowMs = nowFn();
    if (isCrawlerUserAgent(req.headers['user-agent'])) {
      return reply.code(403).send({
        error: 'crawler_not_allowed',
        message: 'Automated crawlers cannot submit Daily ghosts.',
      });
    }
    const ip = req.ip || '127.0.0.1';
    if (!limiter.allow(ip, nowMs)) {
      return reply.code(429).send({
        error: 'rate_limited',
        message: 'Too many requests from this IP. Please wait a moment.',
      });
    }
    const parsed = DailyGhostSubmitBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? 'Invalid daily ghost payload.',
      });
    }
    const rawScore = parsed.data.score ?? parsed.data.pts;
    if (rawScore === undefined || !Number.isFinite(rawScore)) {
      return reply.code(400).send({
        error: 'invalid_request',
        message: 'Daily ghost submission requires a valid score.',
      });
    }
    const trackVerdict = validateDailyGhostTrack(parsed.data.track);
    if (!trackVerdict.ok) {
      return reply.code(422).send({
        error: 'invalid_ghost_track',
        reason: trackVerdict.reason,
        message: `Daily ghost track rejected (${trackVerdict.reason}).`,
      });
    }
    if (!dailyGhosts) {
      return reply.code(503).send({
        error: 'daily_ghosts_unavailable',
        message: 'Daily ghosts store is unavailable right now.',
      });
    }
    const targetDayKey = parsed.data.dayKey ?? dayKey(nowMs);
    const { clientId, deliveries, track } = parsed.data;
    let driverName = parsed.data.name?.trim() || '';
    if (!driverName) {
      try {
        driverName = (store.getPlayerName ? await store.getPlayerName(clientId) : null) ?? '';
      } catch {
        // Fall back to deterministic callsign below if profile lookup fails
      }
      if (!driverName) driverName = generateDriverCallsign(clientId);
    }
    try {
      const outcome = await saveDailyGhostTrack(dailyGhosts, targetDayKey, clientId, {
        publicId: publicIdFor(clientId, secret),
        name: driverName.slice(0, 40),
        score: Math.round(rawScore),
        deliveries,
        track,
        updatedAt: nowMs,
      });
      if (!outcome.ok) {
        return reply.code(422).send({
          error: 'invalid_ghost_track',
          reason: outcome.reason,
          message: `Daily ghost track rejected (${outcome.reason}).`,
        });
      }
      reply.header('Cache-Control', 'no-store');
      return reply.code(200).send({
        ok: true,
        dayKey: targetDayKey,
        saved: outcome.saved,
        entry: outcome.entry,
      });
    } catch (err) {
      req.log.error({ err }, 'daily ghost write failed');
      return reply.code(503).send({
        error: 'daily_ghosts_unavailable',
        message: 'Could not persist Daily ghost track right now.',
      });
    }
  });

  // ---- Wave 2: Shift Commander League (`GET /api/commander/leaderboard`) ----
  if (commanderBoard) {
    registerCommanderBoardRoutes(app, { store: commanderBoard, nowFn });
  } else {
    app.get('/api/commander/leaderboard', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return reply.code(503).send({
        error: 'commander_board_unavailable',
        message: 'Commander League leaderboard is unavailable right now.',
      });
    });
  }

  // ---- Wave 2: Weekly Featured Floor Trial (`GET /api/trials/weekly`) ----
  app.get('/api/trials/weekly', async (req, reply) => {
    const trialStore = store.trialGhosts ?? null;
    if (!trialStore) {
      reply.header('Cache-Control', 'no-store');
      return reply.code(503).send({
        error: 'trials_unavailable',
        message: 'Weekly Floor Trial leaderboard is unavailable right now.',
      });
    }
    const q = (req.query ?? {}) as Record<string, unknown>;
    const rawLimit =
      typeof q.limit === 'string' && q.limit.trim()
        ? Number.parseInt(q.limit, 10)
        : WEEKLY_TRIAL_BOARD_LIMIT;
    const limit = Number.isFinite(rawLimit) ? rawLimit : WEEKLY_TRIAL_BOARD_LIMIT;
    try {
      const body = await getWeeklyTrialBoard(trialStore, nowFn(), limit);
      reply.header('Cache-Control', 'no-store');
      return body;
    } catch (err) {
      req.log.error({ err }, 'weekly trial board read failed');
      return reply.code(503).send({
        error: 'trials_unavailable',
        message: 'Weekly Floor Trial leaderboard is unavailable right now.',
      });
    }
  });

  // ---- Wave 2: Co-Op Shift Quota Hall of Fame (`GET /api/coop/hall`) ----
  app.get('/api/coop/hall', async (req, reply) => {
    if (!coopHall) {
      reply.header('Cache-Control', 'no-store');
      return reply.code(503).send({
        error: 'coop_hall_unavailable',
        message: 'Co-Op Hall of Fame is unavailable right now.',
      });
    }
    const q = (req.query ?? {}) as Record<string, unknown>;
    const rawLimit =
      typeof q.limit === 'string' && q.limit.trim() ? Number.parseInt(q.limit, 10) : 10;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(20, rawLimit)) : 10;
    const rawSite = typeof q.siteId === 'string' ? q.siteId.trim() : undefined;
    const siteId = rawSite && isValidSiteId(rawSite) ? rawSite : undefined;
    try {
      const entries = await coopHall.listEntries({
        limit,
        ...(siteId ? { siteId } : {}),
      });
      const body = CoopHallResponseSchema.parse({
        entries,
        ...(siteId ? { siteId } : {}),
        updatedAt: nowFn(),
      });
      reply.header('Cache-Control', 'no-store');
      return body;
    } catch (err) {
      req.log.error({ err }, 'coop hall read failed');
      return reply.code(503).send({
        error: 'coop_hall_unavailable',
        message: 'Co-Op Hall of Fame is unavailable right now.',
      });
    }
  });
}
