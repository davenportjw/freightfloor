import { isValidSiteId, signTicket, type SiteId } from '@warehouse/protocol';
import { validateDisplayName } from '@warehouse/armor';
import { normalizeHeatRoomCode, setPhase } from '@warehouse/sim';
import { publicizeSnapshot } from '../public-id.js';
import {
  countActiveDrivers,
  countConnectedSockets,
  logAsyncError,
  type SiteServerContext,
} from './constants.js';
import { hasValidProxyHeader, verifyTransferPushRequest } from './auth.js';
import { encodeHeatRoom, snapshotForRecipient, type DeltaEncoder } from './deltaEncoder.js';
import type { SiteLifecycle } from './lifecycle.js';

export function registerHttpRoutes(
  ctx: SiteServerContext,
  delta: DeltaEncoder,
  lifecycle: SiteLifecycle,
): void {
  const {
    app,
    siteId,
    ticketSecret,
    toPublicId,
    mayBeClientId,
    requireProxyAuth,
    verifyTransferPushToken,
    world,
    persistence,
    brainScheduler,
    nlPipeline,
    clients,
    annexServers,
    broadcast,
    getOrCreateAnnex,
  } = ctx;

  app.get('/healthz', async () => {
    const nowMs = Date.now();
    const drivers = countActiveDrivers(clients);
    const totalAuth = countConnectedSockets(clients);
    return {
      ok: true,
      siteId,
      t: world.t,
      phase: world.phase,
      tier: world.tier,
      drivers,
      spectators: Math.max(0, totalAuth - drivers),
      shipped: world.totals.shipped,
      brainHealth: brainScheduler.getBrainHealthMessage(
        nowMs,
        nlPipeline.getArmorBlocks1h(nowMs),
      ),
    };
  });

  app.get('/api/state', async (req, reply) => {
    const query = (req.query || {}) as { site?: string };
    const requestedSite =
      query.site && isValidSiteId(query.site) ? query.site : siteId;
    if (
      requireProxyAuth &&
      !hasValidProxyHeader(req.headers, siteId, ticketSecret, requestedSite)
    ) {
      return reply.code(403).send({
        ok: false,
        error: 'Direct backend access is forbidden; use warehouse-lobby gateway',
      });
    }
    if (requestedSite !== siteId && annexServers.has(requestedSite)) {
      const annex = annexServers.get(requestedSite)!;
      const nowMs = Date.now();
      const annexPlayers = Array.from(annex.clients)
        .filter((c) => c.authenticated)
        .map((c) => ({
          id: c.playerId,
          name: c.name,
          vid: c.vid,
          role: c.role,
          isBot: c.isBot,
          pts: 0,
          shipped: 0,
        }));
      return {
        ok: true,
        siteId: annex.siteId,
        snapshot: publicizeSnapshot(
          snapshotForRecipient(annex.world, null, { toPublicId }),
          toPublicId,
          (key) => !annex.world.vehicles.some((v) => v.id === key),
        ),
        presence: annexPlayers,
        brainHealth: annex.brainScheduler.getBrainHealthMessage(
          nowMs,
          annex.nlPipeline.getArmorBlocks1h(nowMs),
        ),
      };
    }
    const nowMs = Date.now();
    return {
      ok: true,
      siteId,
      snapshot: publicizeSnapshot(
        snapshotForRecipient(world, null, { toPublicId }),
        toPublicId,
        mayBeClientId,
      ),
      presence: delta.buildPresenceMessage().players,
      brainHealth: brainScheduler.getBrainHealthMessage(
        nowMs,
        nlPipeline.getArmorBlocks1h(nowMs),
      ),
    };
  });

  app.get('/api/status', async (req, reply) => {
    const query = (req.query || {}) as { site?: string };
    const requestedSite =
      query.site && isValidSiteId(query.site) ? query.site : siteId;
    if (
      requireProxyAuth &&
      !hasValidProxyHeader(req.headers, siteId, ticketSecret, requestedSite)
    ) {
      return reply.code(403).send({
        ok: false,
        error: 'Direct backend access is forbidden; use warehouse-lobby gateway',
      });
    }
    if (requestedSite !== siteId && annexServers.has(requestedSite)) {
      const annex = annexServers.get(requestedSite)!;
      const nowMs = Date.now();
      const annexDrivers = Array.from(annex.clients).filter(
        (c) => c.authenticated && c.role === 'driver' && Boolean(c.vid),
      ).length;
      const annexTotal = Array.from(annex.clients).filter(
        (c) => c.authenticated,
      ).length;
      return {
        ok: true,
        siteId: annex.siteId,
        phase: annex.world.phase,
        drivers: annexDrivers,
        spectators: Math.max(0, annexTotal - annexDrivers),
        snapshot: publicizeSnapshot(
          snapshotForRecipient(annex.world, null, { toPublicId }),
          toPublicId,
          (key) => !annex.world.vehicles.some((v) => v.id === key),
        ),
        brainHealth: annex.brainScheduler.getBrainHealthMessage(
          nowMs,
          annex.nlPipeline.getArmorBlocks1h(nowMs),
        ),
      };
    }
    const nowMs = Date.now();
    const drivers = countActiveDrivers(clients);
    const totalAuth = countConnectedSockets(clients);
    return {
      ok: true,
      siteId,
      phase: world.phase,
      drivers,
      spectators: Math.max(0, totalAuth - drivers),
      snapshot: publicizeSnapshot(
        snapshotForRecipient(world, null, { toPublicId }),
        toPublicId,
        mayBeClientId,
      ),
      brainHealth: brainScheduler.getBrainHealthMessage(
        nowMs,
        nlPipeline.getArmorBlocks1h(nowMs),
      ),
    };
  });

  app.get<{ Params: { roomCode: string } }>('/api/heats/:roomCode', async (req, reply) => {
    const query = (req.query || {}) as { site?: string };
    const requestedSite =
      query.site && isValidSiteId(query.site) ? query.site : siteId;
    if (
      requireProxyAuth &&
      !hasValidProxyHeader(req.headers, siteId, ticketSecret, requestedSite)
    ) {
      return reply.code(403).send({
        ok: false,
        error: 'Direct backend access is forbidden; use warehouse-lobby gateway',
      });
    }
    const targetWorld =
      requestedSite !== siteId && annexServers.has(requestedSite)
        ? annexServers.get(requestedSite)!.world
        : world;
    const normCode = normalizeHeatRoomCode(req.params.roomCode || '');
    const room = targetWorld.heatRooms?.[normCode];
    const encoded = encodeHeatRoom(room);
    if (!encoded) {
      return reply.code(404).send({
        ok: false,
        error: 'room_not_found',
      });
    }
    reply.header('Cache-Control', 'no-store');
    return { ok: true, room: encoded };
  });

  app.post('/api/ticket', async (req, reply) => {
    if (
      (requireProxyAuth ||
        process.env.NODE_ENV === 'production' ||
        Boolean(process.env.K_SERVICE)) &&
      !hasValidProxyHeader(req.headers, siteId, ticketSecret)
    ) {
      return reply.code(403).send({
        ok: false,
        error:
          'Direct ticket minting is disabled in production; use POST /api/join on warehouse-lobby',
      });
    }
    const body = (req.body || {}) as {
      clientId?: string;
      name?: string;
      isBot?: boolean;
    };
    const clientId = String(body.clientId || '').trim();
    const rawName = String(body.name || '').trim();
    const isBot = Boolean(body.isBot);
    if (!clientId) {
      return reply.code(400).send({ ok: false, error: 'Missing clientId' });
    }
    const nameCheck = validateDisplayName(rawName, { allowBotPrefix: isBot });
    if (!nameCheck.ok) {
      return reply.code(400).send({
        ok: false,
        code: nameCheck.code,
        error: nameCheck.message,
      });
    }
    const nowMs = Date.now();
    const ticket = signTicket(
      {
        clientId,
        name: nameCheck.name,
        siteId,
        exp: nowMs + 60_000,
        isBot,
      },
      ticketSecret,
    );
    return {
      ok: true,
      ticket,
      siteId,
      name: nameCheck.name,
    };
  });

  app.get('/api/journal', async (req, reply) => {
    if (requireProxyAuth && !hasValidProxyHeader(req.headers, siteId, ticketSecret)) {
      return reply.code(403).send({
        ok: false,
        error: 'Direct backend access is forbidden; use warehouse-lobby gateway',
      });
    }
    const query = (req.query || {}) as { limit?: string };
    const limit = Math.max(1, Math.min(200, Number(query.limit) || 50));
    const persisted = await persistence.getJournal(siteId, limit);
    return {
      ok: true,
      siteId,
      journal: world.decisionJournal.slice(-limit),
      persisted,
    };
  });

  app.post('/internal/transfer', async (req, reply) => {
    const authResult = await verifyTransferPushRequest(
      req.headers,
      siteId,
      ticketSecret,
      requireProxyAuth,
      verifyTransferPushToken,
      (err) => logAsyncError(siteId, 'transfer push token verification', err),
    );
    if (!authResult.ok) {
      return reply.code(403).send({
        ok: false,
        error: authResult.error,
      });
    }
    const body = req.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') {
      return reply.code(400).send({ ok: false, error: 'Invalid request body' });
    }

    let rawTransfer: unknown = body;
    // Unwrap Pub/Sub push envelope if present: { message: { data: "<base64>" } }
    if (
      'message' in body &&
      body.message &&
      typeof body.message === 'object' &&
      'data' in body.message &&
      typeof (body.message as { data?: unknown }).data === 'string'
    ) {
      try {
        const decoded = Buffer.from(
          (body.message as { data: string }).data,
          'base64',
        ).toString('utf8');
        rawTransfer = JSON.parse(decoded);
      } catch {
        return reply
          .code(400)
          .send({ ok: false, error: 'Malformed base64 Pub/Sub message.data' });
      }
    }

    const result = lifecycle.ingestTransferPayload(rawTransfer);
    return reply.code(result.code).send(result.body);
  });

  app.post('/internal/wake', async (req, reply) => {
    const query = (req.query || {}) as { site?: string };
    const body = (req.body || {}) as { immediate?: boolean; siteId?: string };
    const rawTarget = query.site ?? body.siteId ?? siteId;
    const targetSiteId: SiteId = isValidSiteId(rawTarget) ? rawTarget : siteId;

    if (
      requireProxyAuth &&
      !hasValidProxyHeader(req.headers, siteId, ticketSecret, targetSiteId)
    ) {
      return reply.code(403).send({
        ok: false,
        error: 'Unauthorized internal wake request',
      });
    }

    if (targetSiteId !== siteId) {
      const annex = await getOrCreateAnnex(targetSiteId);
      if (body.immediate) {
        setPhase(annex.world, 'running');
      } else if (
        annex.world.phase === 'break' ||
        annex.world.phase === 'winding_down'
      ) {
        setPhase(annex.world, 'resuming');
      }
      annex.broadcast({
        type: 'phase',
        phase: annex.world.phase,
        resumesAt:
          annex.world.phase === 'resuming'
            ? Date.now() + Math.round(annex.world.resumeCountdown * 1000)
            : undefined,
      });
      await annex.flushHeartbeat();
      return {
        ok: true,
        siteId: annex.siteId,
        phase: annex.world.phase,
        resumeCountdown: annex.world.resumeCountdown,
      };
    }

    ctx.lastHumanActiveAtMs = Date.now();
    ctx.windingDownStartedAtMs = null;

    if (body.immediate) {
      setPhase(world, 'running');
    } else if (world.phase === 'break' || world.phase === 'winding_down') {
      setPhase(world, 'resuming');
    }

    ctx.lastBroadcastPhase = world.phase;
    broadcast({
      type: 'phase',
      phase: world.phase,
      resumesAt:
        world.phase === 'resuming'
          ? Date.now() + Math.round(world.resumeCountdown * 1000)
          : undefined,
    });
    await lifecycle.flushHeartbeat();

    return {
      ok: true,
      siteId,
      phase: world.phase,
      resumeCountdown: world.resumeCountdown,
    };
  });
}
