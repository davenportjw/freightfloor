import Fastify from 'fastify';
import { WebSocketServer } from 'ws';
import {
  WS_PER_MESSAGE_DEFLATE,
  type CommanderLeaderboardEntry,
  type CoopHallEntry,
  type ServerMessage,
  type SiteId,
} from '@warehouse/protocol';
import { ArmorGuard } from '@warehouse/armor';
import {
  compactFacilityIfNeeded,
  createWorld,
  postOrder,
  removePlayerVehicle,
  restore,
  setPhase,
  type SimEvent,
  type World,
} from '@warehouse/sim';
import { InMemoryPersistenceStore } from './persistence.js';
import { RunMasteryTracker } from './cosmetics.js';
import { createPublicIdMapper } from './public-id.js';
import { FacilityGovernor } from './governance.js';
import {
  AgentBrainScheduler,
  DEFAULT_DECISIONS_VERTEX_LOCATION,
  VertexGeminiBrainClient,
  resolveBrainVariant,
  resolveGeminiModel,
  startDailyDecisionsAdcMonitor,
} from './brain.js';
import {
  CloudModelArmorClient,
  NlOrderPipeline,
  VertexNlOrderParser,
} from './armor-pipeline.js';
import {
  DecisionsDispatchersCallClient,
  DispatchersCallCoordinator,
  VertexDispatchersCallClient,
  parseDispatchersCallFlag,
} from './dispatchersCall.js';
import {
  DEFAULT_AUTOPILOT_IDLE_EVICTION_MS,
  DEFAULT_IDLE_BREAK_MS,
  DEFAULT_IDLE_EVICTION_MS,
  DEFAULT_INPUT_LEASE_MS,
  DEFAULT_SPECTATOR_IDLE_MS,
  DEFAULT_TICKET_SECRET,
  DEFAULT_WIND_DOWN_MAX_MS,
  DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
  IDLE_EVICTED_SPECTATOR_GRACE_MS,
  IDLE_SPECTATOR_CLOSE_CODE,
  TRANSFER_PUBLISH_RETRY_MS,
  WS_MAX_PAYLOAD_BYTES,
  broadcastToClients,
  logAsyncError,
  parseRackLiftMinigameFlag,
  sendToVehicleDriver,
  type ConnectedClient,
  type SiteServerContext,
  type SiteServerInstance,
  type SiteServerOptions,
} from './server/constants.js';
import { createPubSubPushVerifier } from './server/auth.js';
import { createDeltaEncoder } from './server/deltaEncoder.js';
import { createLifecycle } from './server/lifecycle.js';
import { createWsHandler } from './server/wsHandler.js';
import { registerHttpRoutes } from './server/httpRoutes.js';

export {
  MAX_SOCKETS,
  MAX_DRIVERS,
  TRANSFER_PUBLISH_RETRY_MS,
  FREE_RANGE_SOFT_CAP,
  RELOCATION_BONUS_PTS,
  RELOCATION_COOLDOWN_MS,
  MAX_DRIVERS_PER_CLIENT,
  MAX_RECEIVED_TRANSFER_IDS,
  WS_MAX_PAYLOAD_BYTES,
  DEFAULT_INPUT_LEASE_MS,
  DEFAULT_IDLE_EVICTION_MS,
  DEFAULT_AUTOPILOT_IDLE_EVICTION_MS,
  IDLE_EVICTED_SPECTATOR_GRACE_MS,
  DEFAULT_SPECTATOR_IDLE_MS,
  DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
  IDLE_SPECTATOR_CLOSE_CODE,
  DEFAULT_IDLE_BREAK_MS,
  DEFAULT_WIND_DOWN_MAX_MS,
  FLOOR_ORDERS_INTERVAL_MS,
  DEFAULT_TICKET_SECRET,
  parseRackLiftMinigameFlag,
  pruneReceivedTransferIds,
  SITE_LIMITS,
  type TransferPushTokenVerifier,
  type IdTokenVerifierClient,
  type PubSubPushVerifierOptions,
  type ConnectedClient,
  type SiteServerOptions,
  type SiteServerInstance,
} from './server/constants.js';

export {
  transferPushAudiences,
  CLOUD_RUN_SIGNATURE_REMOVED,
  createPubSubPushVerifier,
} from './server/auth.js';

export {
  snapshotForRecipient,
  sparseHeat,
  fareStats,
  dailyBoardName,
  dailyScoreDoc,
  dailyStats,
  guideExtras,
  choiceStats,
  vehicleDetail,
  drivingDepthVehicleFields,
  orderTraitFields,
  encodeOrderDelta,
  encodeActiveCrisis,
  type VehicleDetail,
} from './server/deltaEncoder.js';

export async function createSiteServer(
  options: SiteServerOptions = {},
): Promise<SiteServerInstance> {
  const siteId: SiteId =
    options.siteId ?? ((process.env.SITE_ID as SiteId) || 'den-1');
  const ticketSecret =
    options.ticketSecret ??
    process.env.TICKET_SECRET ??
    process.env.TICKET_HMAC_KEY ??
    process.env.TICKET_HMAC_SECRET ??
    DEFAULT_TICKET_SECRET;
  // Raw clientIds are bearer credentials at the lobby; every site -> client payload carries the
  // opaque publicId instead (see `public-id.ts`). Default-deny: any key/owner that is not a live
  // vehicle id is treated as a possible clientId and hashed.
  const toPublicId = createPublicIdMapper(ticketSecret);
  const requireProxyAuth =
    options.requireProxyAuth ??
    (Boolean(process.env.K_SERVICE) ||
      process.env.REQUIRE_PROXY_AUTH === '1' ||
      process.env.REQUIRE_PROXY_AUTH === 'true');
  const enableRackLiftMinigame =
    options.enableRackLiftMinigame ?? parseRackLiftMinigameFlag();
  const enableDispatchersCall = options.enableDispatchersCall ?? parseDispatchersCallFlag();
  // Fail loudly at startup if GEMINI_MODEL is not an allowed model.
  const geminiModel = resolveGeminiModel(process.env.GEMINI_MODEL);
  const verifyTransferPushToken = options.verifyTransferPushToken ?? createPubSubPushVerifier();
  const inputLeaseMs = options.inputLeaseMs ?? DEFAULT_INPUT_LEASE_MS;
  const idleEvictionMs = options.idleEvictionMs ?? DEFAULT_IDLE_EVICTION_MS;
  const envAutopilotIdleMs = Number(process.env.AUTOPILOT_IDLE_MS);
  const autopilotIdleEvictionMs =
    options.autopilotIdleEvictionMs ??
    (Number.isFinite(envAutopilotIdleMs) && envAutopilotIdleMs > 0
      ? envAutopilotIdleMs
      : DEFAULT_AUTOPILOT_IDLE_EVICTION_MS);
  const envSpectatorIdleMs = Number(process.env.SPECTATOR_IDLE_MS);
  const spectatorIdleMs =
    options.spectatorIdleMs ??
    (Number.isFinite(envSpectatorIdleMs) && envSpectatorIdleMs > 0
      ? envSpectatorIdleMs
      : DEFAULT_SPECTATOR_IDLE_MS);
  const rawWsHeartbeatMs = process.env.WS_HEARTBEAT_INTERVAL_MS?.trim();
  const envWsHeartbeatMs =
    rawWsHeartbeatMs !== undefined && rawWsHeartbeatMs !== ''
      ? Number(rawWsHeartbeatMs)
      : NaN;
  const wsHeartbeatIntervalMs =
    options.wsHeartbeatIntervalMs ??
    (Number.isFinite(envWsHeartbeatMs) && envWsHeartbeatMs >= 0
      ? envWsHeartbeatMs
      : DEFAULT_WS_HEARTBEAT_INTERVAL_MS);
  const evictOnRunComplete = options.evictOnRunComplete ?? true;
  const envIdleBreakMs = Number(process.env.IDLE_BREAK_MS);
  const idleBreakThresholdMs =
    options.idleBreakThresholdMs ??
    (Number.isFinite(envIdleBreakMs) && envIdleBreakMs > 0
      ? envIdleBreakMs
      : DEFAULT_IDLE_BREAK_MS);
  const windDownMaxMs = options.windDownMaxMs ?? DEFAULT_WIND_DOWN_MAX_MS;
  const transferPublishRetryMs = Math.max(
    0,
    options.transferPublishRetryMs ?? TRANSFER_PUBLISH_RETRY_MS,
  );

  const persistence = options.persistence ?? new InMemoryPersistenceStore();
  const governor = options.governor ?? new FacilityGovernor();
  const guard = options.guard ?? options.strikes ?? new ArmorGuard();

  let world: World;
  if (options.restoreFromPersistence) {
    const saved = await persistence.loadLatestSnapshot(siteId);
    if (saved) {
      world = restore(saved);
      for (const cid of [...world.players.keys()]) {
        removePlayerVehicle(world, cid);
      }
      for (const v of [...world.vehicles]) {
        if (v.isPlayerVehicle) {
          removePlayerVehicle(world, v.ownerClientId || '');
        }
      }
      world.vehicles = world.vehicles.filter((v) => !v.isPlayerVehicle && !v.isCommanderSquad);
      world.commanderRuns = {};
      world.heatRooms = {};
      const keepAlwaysWarm =
        process.env.IDLE_POLICY === 'warm' || process.env.IDLE_POLICY === 'run';
      if (keepAlwaysWarm && world.phase !== 'running') {
        setPhase(world, 'running');
      } else if (world.phase === 'break') {
        compactFacilityIfNeeded(world);
      }
    } else {
      world = createWorld({
        siteId,
        seed: options.seed ?? 20261015,
        agents: options.initialAgents,
      });
    }
  } else {
    world = createWorld({
      siteId,
      seed: options.seed ?? 20261015,
      agents: options.initialAgents,
    });
  }
  world.rackLiftMinigame = enableRackLiftMinigame;
  world.rackLiftMinigameKillSwitch = !enableRackLiftMinigame;

  if (options.enableIntervals && world.phase === 'running') {
    while (world.orders.filter((o) => o.state === 'open').length < 8) {
      if (!postOrder(world)) break;
    }
  }

  const mayBeClientId = (key: string): boolean => !world.vehicles.some((v) => v.id === key);

  const app = Fastify({ logger: false });
  // Frames larger than the protocol cap are rejected by ws itself (close 1009) instead of
  // being buffered up to the 100 MiB default.
  // `maxPayload` is a hard memory guard against huge frames (ws closes those at the protocol
  // level). The 4 KB application limit stays in `checkFrameSize`, which replies with a
  // readable error and a clean 1009 close.
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: WS_MAX_PAYLOAD_BYTES,
    // The lobby's upstream `ws` client offers permessage-deflate, so the site->lobby hop
    // (the largest egress line item) is compressed too.
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  });

  const clients = new Set<ConnectedClient>();
  const recentExternalDisconnects = new Map<string, number>();
  const pendingEvents: SimEvent[] = [];
  const relocationCooldownUntil = new Map<string, number>();
  const persistedFinishedRuns = new Set<string>();
  const consumedTicketIds = new Map<string, number>();
  const annexServers = new Map<SiteId, SiteServerInstance>();
  const annexCreationPromises = new Map<SiteId, Promise<SiteServerInstance>>();

  const broadcast = (msg: ServerMessage): void => broadcastToClients(clients, msg);

  const gcpProjectId =
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCP_PROJECT_ID ||
    'davenporter-freightfloor';
  const vertexLocation =
    process.env.VERTEX_LOCATION ||
    process.env.GEMINI_LOCATION ||
    'global';

  const armorClient =
    options.armorClient ??
    new CloudModelArmorClient({
      projectId: gcpProjectId,
      location: process.env.MODEL_ARMOR_LOCATION || 'us-central1',
      templatePath: process.env.MODEL_ARMOR_TEMPLATE || 'warehouse-orders',
    });

  const nlParser =
    options.nlParser ??
    new VertexNlOrderParser({
      projectId: gcpProjectId,
      location: vertexLocation,
      model: geminiModel,
    });

  const nlPipeline =
    options.nlPipeline ??
    new NlOrderPipeline({
      armorClient,
      parserClient: nlParser,
      governor,
      persistence,
      guard,
      // Armor journal stores HMAC-SHA256(ip) keyed by the ticket secret, never the raw IP.
      ipHashSalt: ticketSecret,
    });

  const brainVariant =
    options.brainVariant ??
    (options.brainClient ? 'vertex-flash' : resolveBrainVariant(process.env.BRAIN_VARIANT));

  const brainClient =
    options.brainClient ??
    (brainVariant === 'vertex-flash'
      ? new VertexGeminiBrainClient({
          projectId: gcpProjectId,
          location: vertexLocation,
          model: geminiModel,
        })
      : undefined);

  const brainScheduler =
    options.brainScheduler ??
    new AgentBrainScheduler({
      siteId,
      variant: brainVariant,
      ...(brainClient ? { client: brainClient } : {}),
      modelName: geminiModel,
      persistence,
      getArmorBlocks1h: (t) => nlPipeline.getArmorBlocks1h(t),
      onDecisionBroadcast: (msg) => broadcast(msg as unknown as ServerMessage),
      onHealthBroadcast: (h) => broadcast(h),
    });

  const runMasteryTracker = new RunMasteryTracker();
  const coopParticipants = new Map<string, { name: string; publicId: string }>();

  function recordCurrentCoopParticipants(): void {
    for (const v of world.vehicles) {
      if (!v.human || v.isBot || v.runFinished || v.wheelPaused) continue;
      const cid = v.ownerClientId || v.controlledByClientId;
      if (!cid) continue;
      const pubId = toPublicId(cid);
      const name = (v.driver || 'Driver').trim() || 'Driver';
      coopParticipants.set(pubId, { name, publicId: pubId });
    }
  }

  // Wired after `lifecycle` is created below so Shift Commander endings flush heartbeats immediately.
  let scheduleCommanderHeartbeatFlush: (() => void) | null = null;

  world.listeners.push((ev) => {
    pendingEvents.push(ev);
    runMasteryTracker.onSimEvent(world, ev);

    // Track Co-Op wave participants and persist completed Co-Op wave runs to coop_hall (non-blocking)
    if (ev.type === 'coop_wave_start') {
      if (Number(ev.wave) === 1) coopParticipants.clear();
      recordCurrentCoopParticipants();
    } else if (
      world.coopWave?.active &&
      (ev.type === 'fare' || ev.type === 'stow' || ev.type === 'xdock') &&
      typeof ev.vid === 'string'
    ) {
      const v = world.vehicles.find((x) => x.id === ev.vid && x.human && !x.isBot);
      const cid = v?.ownerClientId || v?.controlledByClientId;
      if (v && cid) {
        const pubId = toPublicId(cid);
        coopParticipants.set(pubId, { name: (v.driver || 'Driver').trim() || 'Driver', publicId: pubId });
      }
    } else if (ev.type === 'coop_wave_fail' && persistence.recordCoopHallEntry) {
      recordCurrentCoopParticipants();
      const score = Math.max(0, Math.round(Number(ev.score ?? world.coopWave?.score ?? 0)));
      const bestWave = Math.max(0, Math.floor(Number(ev.bestWave ?? world.coopWave?.bestWave ?? 0)));
      const delivered = Math.max(0, Math.floor(Number(ev.delivered ?? world.coopWave?.delivered ?? 0)));
      if (bestWave > 0 || score > 0 || delivered > 0) {
        const roster = Array.from(coopParticipants.values());
        const players = roster.length > 0 ? roster.map((p) => p.name) : ['Floor Crew'];
        const playerIds = roster.length > 0 ? roster.map((p) => p.publicId) : undefined;
        const entry: CoopHallEntry = {
          siteId,
          wave: bestWave,
          score,
          delivered,
          players,
          ...(playerIds ? { playerIds } : {}),
          ...(world.coopWave?.activeMutators.length
            ? { mutators: [...world.coopWave.activeMutators] }
            : {}),
          endedAt: Date.now(),
        };
        void persistence.recordCoopHallEntry(entry).catch((err: unknown) => {
          logAsyncError(siteId, 'coop hall record', err);
        });
      }
      coopParticipants.clear();
    }

    // Persist completed (non-aborted) Shift Commander runs to commander_scores/{clientId} (non-blocking)
    if (ev.type === 'commander_end') {
      scheduleCommanderHeartbeatFlush?.();
    }
    if (
      ev.type === 'commander_end' &&
      !ev.aborted &&
      typeof ev.commanderId === 'string' &&
      ev.commanderId.length > 0 &&
      persistence.recordCommanderScore
    ) {
      const commanderClientId = ev.commanderId;
      const entry: CommanderLeaderboardEntry = {
        publicId:
          typeof ev.commanderPublicId === 'string' && ev.commanderPublicId.length > 0
            ? ev.commanderPublicId
            : toPublicId(commanderClientId),
        name:
          typeof ev.commanderName === 'string' && ev.commanderName.trim().length > 0
            ? ev.commanderName.trim()
            : 'Commander',
        siteId,
        score: Math.max(0, Math.round(Number(ev.score ?? 0))),
        deliveries: Math.max(0, Math.floor(Number(ev.deliveries ?? 0))),
        onTime: Math.max(0, Math.floor(Number(ev.onTime ?? 0))),
        incidents: Math.max(0, Math.floor(Number(ev.incidents ?? 0))),
        ordersPerHr: Math.max(0, Number(ev.ordersPerHr ?? 0)),
        onTimePct: Math.max(0, Math.min(100, Number(ev.onTimePct ?? 0))),
        endedAt: Date.now(),
      };
      void persistence.recordCommanderScore(commanderClientId, entry).catch((err: unknown) => {
        logAsyncError(siteId, 'commander score record', err);
      });
    }
  });

  const vertexDispatchersCallClient = new VertexDispatchersCallClient({
    projectId: gcpProjectId,
    location: vertexLocation,
    model: geminiModel,
  });

  const dispatchersCall = new DispatchersCallCoordinator({
    enabled: enableDispatchersCall,
    client:
      options.dispatchersCallClient ??
      (brainVariant === 'decisions' || brainVariant === 'decisions-batch'
        ? new DecisionsDispatchersCallClient({ fallbackClient: vertexDispatchersCallClient })
        : vertexDispatchersCallClient),
    budget: persistence,
    // Only drivers with a live connection that has not opted out get a call.
    eligible: (v) => {
      let connected = false;
      for (const c of clients) {
        if (!c.authenticated || c.vid !== v.id || c.isBot || c.externalAgent) continue;
        if (c.dispatchersCallOptOut) return false;
        connected = true;
      }
      return connected;
    },
    onOffer: (offer) => sendToVehicleDriver(clients, offer.vid, offer.screen),
  });

  world.listeners.push((ev) => {
    const reveal = dispatchersCall.onSimEvent(ev);
    if (reveal && typeof ev.vid === 'string') {
      sendToVehicleDriver(clients, ev.vid, reveal);
    }
  });

  async function getOrCreateAnnex(annexId: SiteId): Promise<SiteServerInstance> {
    const existing = annexServers.get(annexId);
    if (existing) return existing;
    const inflight = annexCreationPromises.get(annexId);
    if (inflight) return inflight;

    const p = createSiteServer({
      ...options,
      siteId: annexId,
      persistence,
      ticketSecret,
      requireProxyAuth,
      enableIntervals: options.enableIntervals ?? true,
      restoreFromPersistence: true,
    }).then((srv) => {
      annexServers.set(annexId, srv);
      annexCreationPromises.delete(annexId);
      return srv;
    });
    annexCreationPromises.set(annexId, p);
    return p;
  }

  const ctx: SiteServerContext = {
    siteId,
    options,
    ticketSecret,
    toPublicId,
    mayBeClientId,
    requireProxyAuth,
    enableRackLiftMinigame,
    enableDispatchersCall,
    verifyTransferPushToken,
    inputLeaseMs,
    idleEvictionMs,
    autopilotIdleEvictionMs,
    spectatorIdleMs,
    wsHeartbeatIntervalMs,
    evictOnRunComplete,
    idleBreakThresholdMs,
    windDownMaxMs,
    transferPublishRetryMs,
    world,
    app,
    wss,
    persistence,
    governor,
    guard,
    brainScheduler,
    nlPipeline,
    dispatchersCall,
    runMasteryTracker,
    clients,
    recentExternalDisconnects,
    pendingEvents,
    relocationCooldownUntil,
    persistedFinishedRuns,
    consumedTicketIds,
    annexServers,
    annexCreationPromises,
    lastHumanActiveAtMs: Date.now(),
    windingDownStartedAtMs: null,
    lastBroadcastPhase: world.phase,
    shuttingDown: false,
    broadcast,
    getOrCreateAnnex,
  };

  const delta = createDeltaEncoder(ctx);
  const lifecycle = createLifecycle(ctx, delta);
  scheduleCommanderHeartbeatFlush = () => lifecycle.scheduleHeartbeatFlush();
  const wsHandler = createWsHandler(ctx, delta, lifecycle);

  wsHandler.attach();
  registerHttpRoutes(ctx, delta, lifecycle);

  const stopTransferSubscription = lifecycle.startTransferSubscription();
  const stepTick = lifecycle.createStepTick({
    checkInputLeases: wsHandler.checkInputLeases,
    sendPostTickAcks: wsHandler.sendPostTickAcks,
    evictFinishedRuns: wsHandler.evictFinishedRuns,
  });

  if (options.enableIntervals) {
    lifecycle.startBackgroundIntervals(stepTick);
  }

  const stopDecisionsAdcMonitor = options.enableDecisionsAdcMonitor
    ? startDailyDecisionsAdcMonitor({
        siteId,
        projectId: gcpProjectId,
        location: process.env.GEMINI_DECISIONS_LOCATION || DEFAULT_DECISIONS_VERTEX_LOCATION,
      })
    : null;

  async function gracefulShutdown(): Promise<void> {
    if (ctx.shuttingDown) return;
    ctx.shuttingDown = true;

    stopDecisionsAdcMonitor?.();

    for (const annex of annexServers.values()) {
      await annex.close();
    }
    annexServers.clear();

    // Stop pulling transfers before the final snapshot so every acked transfer is in it.
    if (stopTransferSubscription) {
      try {
        await stopTransferSubscription();
      } catch (err) {
        logAsyncError(siteId, 'transfer subscription close', err);
      }
    }

    lifecycle.clearTimers();
    wsHandler.stop();

    try {
      await lifecycle.flushSnapshot(Date.now());
    } catch (err) {
      logAsyncError(siteId, 'shutdown snapshot', err);
    }
    try {
      await lifecycle.flushHeartbeat(Date.now());
    } catch (err) {
      logAsyncError(siteId, 'shutdown heartbeat', err);
    }
    try {
      // Persist buffered Gemini budget increments before the instance exits.
      await persistence.flushUsage?.();
    } catch (err) {
      logAsyncError(siteId, 'shutdown budget flush', err);
    }

    for (const c of clients) {
      if (c.authTimer) clearTimeout(c.authTimer);
      try {
        c.socket.close(4001, 'Server shutting down; reconnect');
      } catch {
        // Ignore socket close errors on shutdown
      }
    }
    clients.clear();

    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    await app.close();
  }

  return {
    app,
    wss,
    world,
    siteId,
    persistence,
    governor,
    guard,
    strikes: guard,
    brainScheduler,
    nlPipeline,
    clients,
    annexServers,
    stepTick,
    checkFactoryBreakPhase: lifecycle.checkFactoryBreakPhase,
    checkSurgeRelocation: lifecycle.checkSurgeRelocation,
    flushSnapshot: lifecycle.flushSnapshot,
    flushHeartbeat: lifecycle.flushHeartbeat,
    broadcast,
    gracefulShutdown,
    close: gracefulShutdown,
  };
}
