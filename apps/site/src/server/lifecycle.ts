import {
  SITE_IDS,
  TransferSchema,
  type SiteId,
  type Transfer,
} from '@warehouse/protocol';
import {
  computeDriverPpm,
  postOrder,
  receiveTransfer,
  recordCompletedRun,
  removePlayerVehicle,
  serialize,
  setPhase,
  tick,
  type Vehicle,
} from '@warehouse/sim';
import type { PersistenceStore } from '../persistence.js';
import { buildUpdatedPlayerProfile } from '../cosmetics.js';
import { SITE_TICK_MS } from '../governance.js';
import {
  FREE_RANGE_SOFT_CAP,
  MAX_DRIVERS,
  RELOCATION_BONUS_PTS,
  RELOCATION_COOLDOWN_MS,
  countActiveDrivers,
  countConnectedSockets,
  countUniqueAuthenticatedClients,
  difficultyNumber,
  logAsyncError,
  pruneReceivedTransferIds,
  resolveSiteRegion,
  sendTo,
  type SiteServerContext,
} from './constants.js';
import { dailyScoreDoc, type DeltaEncoder } from './deltaEncoder.js';

export interface StepTickHooks {
  checkInputLeases: (nowMs: number) => void;
  sendPostTickAcks: (nowMs: number) => void;
  evictFinishedRuns: (nowMs: number) => void;
}

export type TransferSubscriptionStop = ReturnType<
  NonNullable<PersistenceStore['subscribeTransfers']>
>;

export interface SiteLifecycle {
  persistVehicleStats: (
    cid: string,
    playerName: string,
    isBotFlag: boolean,
    v: Vehicle,
    extraPts?: number,
    nowMs?: number,
    externalMeta?: { externalAgent?: boolean; agentModel?: string },
  ) => Promise<void>;
  flushSnapshot: (nowMs?: number) => Promise<void>;
  flushHeartbeat: (nowMs?: number) => Promise<void>;
  scheduleHeartbeatFlush: () => void;
  checkFactoryBreakPhase: (nowMs?: number) => Promise<void>;
  checkSurgeRelocation: (nowMs?: number) => Promise<void>;
  publishOutboundTransfers: () => Promise<void>;
  ingestTransferPayload: (rawTransfer: unknown) => {
    code: number;
    body: Record<string, unknown>;
  };
  startTransferSubscription: () => TransferSubscriptionStop | null;
  createStepTick: (
    hooks: StepTickHooks,
  ) => (nowMs?: number, background?: boolean) => Promise<void>;
  startBackgroundIntervals: (
    stepTick: (nowMs?: number, background?: boolean) => Promise<void>,
  ) => void;
  clearTimers: () => void;
}

export function createLifecycle(
  ctx: SiteServerContext,
  delta: DeltaEncoder,
): SiteLifecycle {
  const {
    siteId,
    options,
    world,
    persistence,
    governor,
    brainScheduler,
    nlPipeline,
    dispatchersCall,
    runMasteryTracker,
    clients,
    recentExternalDisconnects,
    pendingEvents,
    relocationCooldownUntil,
    persistedFinishedRuns,
    toPublicId,
    spectatorIdleMs,
    idleBreakThresholdMs,
    windDownMaxMs,
    transferPublishRetryMs,
    broadcast,
  } = ctx;

  let pendingHeartbeatFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let relocationSweepTimer: ReturnType<typeof setInterval> | null = null;
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;

  let transferPublishInFlight = false;
  let bgTickCount = Math.max(0, SITE_IDS.indexOf(siteId)) * 3;
  let transferPublishRetryAtMs = 0;
  let transferPublishFailures = 0;
  let transferPublishLastLogMs = 0;

  async function persistVehicleStats(
    cid: string,
    playerName: string,
    isBotFlag: boolean,
    v: Vehicle,
    extraPts: number = 0,
    nowMs: number = Date.now(),
    externalMeta?: { externalAgent?: boolean; agentModel?: string },
  ): Promise<void> {
    const runKey = `${cid}:${v.runStartedAt ?? 0}`;
    if (persistedFinishedRuns.has(runKey) && extraPts === 0) {
      return;
    }
    if (v.runFinished) {
      persistedFinishedRuns.add(runKey);
    }
    const isExternalAgent = Boolean(externalMeta?.externalAgent);
    // Snapshot the Daily entry, run stats, PPM, and in-run mastery counters synchronously before
    // any await — eviction or disconnect immediately releases/clears the live vehicle.
    const daily =
      extraPts === 0
        ? dailyScoreDoc(v, cid, toPublicId(cid), playerName, isBotFlag, siteId, nowMs)
        : null;
    if (daily && persistence.recordDailyScore) {
      void persistence.recordDailyScore(daily).catch((err: unknown) => {
        console.error('daily score write failed', err);
      });
    }
    const runPpm =
      v.human && (!isBotFlag || isExternalAgent) && (v.runDeliveries ?? 0) > 0
        ? computeDriverPpm(world, v)
        : 0;
    const runMastery = runMasteryTracker.consume(v.id);
    const vehicleSnap = {
      deliveries: v.deliveries,
      sPts: v.sPts,
      runPts: v.runPts,
      runMode: v.runMode,
      runDeliveries: v.runDeliveries,
      runIncidents: v.runIncidents,
      incidents: v.incidents,
      streak: v.streak,
      bestStreak: v.bestStreak,
      nearMissStreak: v.nearMissStreak,
      runFinished: v.runFinished,
    };
    const existing = await persistence.getPlayerStats(cid);
    const nextPpm = Math.max(existing?.ppm ?? 0, Number.isFinite(runPpm) ? runPpm : 0);
    const updatedProfile = buildUpdatedPlayerProfile({
      existing,
      clientId: cid,
      playerName,
      isBot: isBotFlag,
      externalAgent: isExternalAgent,
      agentModel: externalMeta?.agentModel,
      siteId,
      vehicle: vehicleSnap,
      extraPts,
      nextPpm,
      runMastery,
      nowMs,
    });
    await persistence.upsertPlayerStats(updatedProfile);
  }

  async function flushSnapshot(nowMs: number = Date.now()): Promise<void> {
    const activeClientIds = new Set(
      Array.from(clients)
        .filter((c) => c.authenticated && c.clientId)
        .map((c) => c.clientId),
    );
    for (const cid of [...world.players.keys()]) {
      if (!activeClientIds.has(cid)) {
        removePlayerVehicle(world, cid);
      }
    }
    pruneReceivedTransferIds(world);
    const snap = serialize(world);
    snap.vehicles = snap.vehicles.filter((v) => !v.isPlayerVehicle && !v.isCommanderSquad);
    snap.players = [];
    snap.commanderRuns = {};
    snap.heatRooms = {};
    await persistence.saveSnapshot(siteId, snap, nowMs);
    for (const hof of world.hallOfFame) {
      const shiftNum =
        Number.parseInt(String(hof.shift).replace(/\D+/g, ''), 10) || 1;
      await persistence.recordHallOfFame({
        id: `${siteId}-shift-${hof.shift}-${hof.id}`,
        siteId,
        shift: shiftNum,
        revenue: Math.round(world.humanValue + world.agentValue),
        shipped: world.totals.shipped,
        L0: hof.scored,
        streak: world.totals.wins,
        difficulty: difficultyNumber(hof.diff ?? world.difficulty),
        topDriverName: hof.driver,
        topDriverScore: Math.round(hof.pts),
        createdAt: nowMs,
      });
    }
  }

  async function flushHeartbeat(nowMs: number = Date.now()): Promise<void> {
    const drivers = countActiveDrivers(clients);
    const totalAuth = countUniqueAuthenticatedClients(clients);
    const spectators = Math.max(0, totalAuth - drivers);
    const openOrders = world.orders.filter((o) => o.state !== 'done').length;
    const agentCount = world.vehicles.filter(
      (v) => !v.human && !v.isPlayerVehicle,
    ).length;
    const driverClientIds = Array.from(
      new Set(
        Array.from(clients)
          .filter((c) => c.authenticated && c.role === 'driver' && c.vid)
          .map((c) => c.clientId),
      ),
    );
    const commanderClientIds = Array.from(
      new Set(
        Object.entries(world.commanderRuns ?? {})
          .filter(([, r]) => r.active && !r.finished)
          .map(([cid]) => cid),
      ),
    );
    const externalAgentClientIds = Array.from(
      new Set(
        Array.from(clients)
          .filter((c) => c.authenticated && c.externalAgent && c.role === 'driver' && c.vid)
          .map((c) => c.clientId),
      ),
    );
    const activeExtSet = new Set(externalAgentClientIds);
    const recentDisconnectsList: Array<{ id: string; at: number }> = [];
    for (const [cid, ts] of recentExternalDisconnects.entries()) {
      if (nowMs - ts > 60_000 || activeExtSet.has(cid)) {
        recentExternalDisconnects.delete(cid);
      } else {
        recentDisconnectsList.push({ id: cid, at: ts });
      }
    }
    const region = resolveSiteRegion(siteId);

    await persistence.writeHeartbeat({
      siteId,
      url: options.wsPublicUrl || 'http://localhost:8080',
      region,
      phase: ctx.shuttingDown ? 'break' : world.phase,
      players: drivers,
      spectators,
      agents: agentCount,
      maxDrivers: MAX_DRIVERS,
      backlog: openOrders,
      revenue: Math.round(world.humanValue + world.agentValue),
      shipped: world.totals.shipped,
      streak: world.totals.wins,
      difficulty: difficultyNumber(world.difficulty),
      tier: world.tier,
      driverClientIds,
      commanderClientIds,
      externalAgentClientIds,
      recentExternalDisconnects: recentDisconnectsList,
      brainHealth: brainScheduler.getBrainHealth(nowMs),
      updatedAt: nowMs,
    });
  }

  function scheduleHeartbeatFlush(): void {
    if (ctx.shuttingDown || pendingHeartbeatFlushTimer) return;
    pendingHeartbeatFlushTimer = setTimeout(() => {
      pendingHeartbeatFlushTimer = null;
      if (!ctx.shuttingDown) {
        void flushHeartbeat(Date.now());
      }
    }, 150);
    pendingHeartbeatFlushTimer.unref?.();
  }

  async function checkFactoryBreakPhase(nowMs: number = Date.now()): Promise<void> {
    const keepAlwaysWarm =
      process.env.IDLE_POLICY === 'warm' || process.env.IDLE_POLICY === 'run';
    let hasActiveClient = false;
    let hasActiveHuman = false;
    for (const c of clients) {
      if (!c.authenticated) continue;
      const isActiveDriver = c.role === 'driver' && Boolean(c.vid);
      const commanderRun = world.commanderRuns?.[c.clientId];
      const isActiveCommander = Boolean(commanderRun?.active && !commanderRun.finished);
      const isActiveSpectator =
        !c.externalAgent && nowMs - c.lastHumanActivityAt <= spectatorIdleMs;
      if (isActiveDriver || isActiveCommander || isActiveSpectator) {
        hasActiveClient = true;
        if (!c.externalAgent) {
          hasActiveHuman = true;
        }
      }
    }
    if (hasActiveClient) {
      if (hasActiveHuman) {
        ctx.lastHumanActiveAtMs = nowMs;
      }
      ctx.windingDownStartedAtMs = null;
      if (world.phase === 'break' || world.phase === 'winding_down') {
        setPhase(world, 'running');
      }
    } else if (!keepAlwaysWarm) {
      const idleDuration = nowMs - ctx.lastHumanActiveAtMs;
      if (world.phase === 'running' && idleDuration >= idleBreakThresholdMs) {
        setPhase(world, 'winding_down');
        ctx.windingDownStartedAtMs = nowMs;
      } else if (world.phase === 'winding_down') {
        const allParkedOrCharging = world.vehicles
          .filter((v) => !v.human)
          .every((v) => v.state === 'parked' || v.state === 'charging');
        const windDownElapsed =
          ctx.windingDownStartedAtMs !== null
            ? nowMs - ctx.windingDownStartedAtMs
            : windDownMaxMs;
        if (allParkedOrCharging || windDownElapsed >= windDownMaxMs) {
          setPhase(world, 'break');
          ctx.windingDownStartedAtMs = null;
          await flushSnapshot(nowMs);
          await flushHeartbeat(nowMs);
        }
      }
    }

    if (world.phase !== ctx.lastBroadcastPhase) {
      ctx.lastBroadcastPhase = world.phase;
      broadcast({
        type: 'phase',
        phase: world.phase,
        resumesAt:
          world.phase === 'resuming'
            ? nowMs + Math.round(world.resumeCountdown * 1000)
            : undefined,
      });
    }
  }

  async function selectRelocationTargetSite(nowMs: number): Promise<SiteId> {
    const heartbeats = await persistence.getHeartbeats();
    const byId = new Map<SiteId, (typeof heartbeats)[number]>();
    for (const hb of heartbeats) {
      byId.set(hb.siteId, hb);
    }

    // 1. Warmest live site with 0 < players < FREE_RANGE_SOFT_CAP
    const warmLive: SiteId[] = [];
    for (const id of SITE_IDS) {
      if (id === siteId) continue;
      const hb = byId.get(id);
      if (
        hb &&
        hb.phase !== 'break' &&
        nowMs - hb.updatedAt <= 15_000 &&
        hb.players > 0 &&
        hb.players < FREE_RANGE_SOFT_CAP
      ) {
        warmLive.push(id);
      }
    }
    if (warmLive.length > 0) {
      warmLive.sort(
        (a, b) => (byId.get(b)?.players ?? 0) - (byId.get(a)?.players ?? 0),
      );
      return warmLive[0]!;
    }

    // 2. First empty live or break site
    for (const id of SITE_IDS) {
      if (id === siteId) continue;
      const hb = byId.get(id);
      if (!hb || hb.players < FREE_RANGE_SOFT_CAP) {
        return id;
      }
    }

    return SITE_IDS.find((id) => id !== siteId) ?? 'slc-2';
  }

  async function checkSurgeRelocation(nowMs: number = Date.now()): Promise<void> {
    const activeDrivers = countActiveDrivers(clients);
    if (activeDrivers < FREE_RANGE_SOFT_CAP) return;

    const targetSite = await selectRelocationTargetSite(nowMs);
    const needed = Math.max(1, activeDrivers - 24);
    let sent = 0;

    for (const c of clients) {
      if (sent >= needed) break;
      if (!c.authenticated || c.role !== 'driver' || c.isBot || !c.vid) continue;
      const cooldownExp = relocationCooldownUntil.get(c.clientId) ?? 0;
      if (cooldownExp > nowMs) continue;
      const v = world.vehicles.find((x) => x.id === c.vid);
      if (!v || (v.runMode ?? 'blitz') !== 'freerange') continue;

      relocationCooldownUntil.set(c.clientId, nowMs + RELOCATION_COOLDOWN_MS);
      sendTo(c.socket, {
        type: 'relocationOffer',
        fromSite: siteId,
        toSite: targetSite,
        targetSite,
        bonusPts: RELOCATION_BONUS_PTS,
        expiresAt: nowMs + 30_000,
        reason: `Surge capacity (${activeDrivers}/${MAX_DRIVERS} drivers) — volunteer to transfer to ${targetSite.toUpperCase()} with full score & streak carry-over!`,
      });
      sent++;
    }
  }

  /**
   * Publishes queued outbound transfers in order. Each one leaves `world.outboundTransfers`
   * only after Pub/Sub accepts it; on failure it (and everything behind it) stays queued, so
   * a failed publish never loses a pallet. After a failure, retries wait
   * `TRANSFER_PUBLISH_RETRY_MS` instead of hammering Pub/Sub on every 10 Hz tick, and the
   * error is logged once per failure streak plus a one-line summary at most once a minute
   * (a persistent NOT_FOUND once produced >1M multi-line stack-trace log entries per day).
   */
  async function publishOutboundTransfers(): Promise<void> {
    const now = Date.now();
    if (now < transferPublishRetryAtMs) return;
    while (world.outboundTransfers.length > 0) {
      const xfer = world.outboundTransfers[0];
      const wireTransfer: Transfer = {
        id: xfer.id,
        fromSite: xfer.fromSite as SiteId,
        toSite: xfer.toSite as SiteId,
        orderRef: String(xfer.orderRef),
        sku: xfer.sku,
        value: xfer.value,
        shippedAt: Math.max(0, Math.round(xfer.shippedAt * 1000)),
        carrier: xfer.carrier || 'F-01',
      };
      try {
        await persistence.publishTransfer(wireTransfer);
      } catch (err) {
        transferPublishFailures += 1;
        const failNow = Date.now();
        transferPublishRetryAtMs = failNow + transferPublishRetryMs;
        const msg = err instanceof Error ? err.message : String(err);
        if (transferPublishFailures === 1) {
          console.error(`[${siteId}] transfer ${xfer.id} publish failed (re-queued): ${msg}`);
          transferPublishLastLogMs = failNow;
        } else if (failNow - transferPublishLastLogMs >= 60_000) {
          console.error(
            `[${siteId}] transfer publish still failing (${transferPublishFailures} attempts, ${world.outboundTransfers.length} queued): ${msg}`,
          );
          transferPublishLastLogMs = failNow;
        }
        return;
      }
      if (transferPublishFailures > 0) {
        console.log(
          `[${siteId}] transfer publish recovered after ${transferPublishFailures} failed attempts`,
        );
        transferPublishFailures = 0;
      }
      const idx = world.outboundTransfers.indexOf(xfer);
      if (idx >= 0) world.outboundTransfers.splice(idx, 1);
    }
  }

  /**
   * Validates and applies one decoded transfer payload (shared by the legacy push route and
   * the streaming-pull subscriber). Duplicates are idempotent via `receivedTransferIds`.
   */
  function ingestTransferPayload(rawTransfer: unknown): {
    code: number;
    body: Record<string, unknown>;
  } {
    if (rawTransfer && typeof rawTransfer === 'object') {
      const candidate = rawTransfer as Record<string, unknown>;
      if (typeof candidate.orderRef === 'number') {
        candidate.orderRef = String(candidate.orderRef);
      }
    }

    const parsed = TransferSchema.safeParse(rawTransfer);
    if (!parsed.success) {
      return {
        code: 400,
        body: { ok: false, error: 'Invalid Transfer payload', issues: parsed.error.issues },
      };
    }

    const transfer = parsed.data;
    if (transfer.toSite !== siteId) {
      return {
        code: 202,
        body: {
          ok: true,
          ignored: true,
          reason: `Transfer is addressed to ${transfer.toSite}, not ${siteId}`,
        },
      };
    }

    const createdOrder = receiveTransfer(world, transfer);
    pruneReceivedTransferIds(world);
    return {
      code: 200,
      body: {
        ok: true,
        duplicate: createdOrder === null,
        orderId: createdOrder?.id ?? null,
        transfersIn: world.totals.transfersIn,
      },
    };
  }

  /**
   * Streaming pull of this shard's transfer subscription (main server only, never annexes).
   * Every outcome is acked except a handler exception: invalid payloads are poison, and
   * duplicates / mis-addressed messages are already handled.
   */
  function startTransferSubscription(): TransferSubscriptionStop | null {
    const transferStore: PersistenceStore = persistence;
    return options.subscribeTransfers && transferStore.subscribeTransfers
      ? transferStore.subscribeTransfers(siteId, (payload: unknown) => {
          const result = ingestTransferPayload(payload);
          if (result.code === 400) {
            console.error(`[${siteId}] dropped invalid transfer payload from subscription`);
          }
          return true;
        })
      : null;
  }

  function createStepTick(
    hooks: StepTickHooks,
  ): (nowMs?: number, background?: boolean) => Promise<void> {
    return async function stepTick(
      nowMs: number = Date.now(),
      background: boolean = false,
    ): Promise<void> {
      await checkFactoryBreakPhase(nowMs);

      if (world.phase === 'break') {
        if (clients.size > 0) {
          hooks.checkInputLeases(nowMs);
        }
        return;
      }

      hooks.checkInputLeases(nowMs);
      governor.expireCones(world, nowMs);

      // Free-Range contention lease: when active drivers >= FREE_RANGE_SOFT_CAP (26),
      // start a 5-minute (300s) lease countdown on uncapped Free-Range human vehicles.
      if (countActiveDrivers(clients) >= FREE_RANGE_SOFT_CAP) {
        for (const v of world.vehicles) {
          if (v.human && v.runMode === 'freerange' && v.runEndsAt === null) {
            v.runStartedAt = v.runStartedAt ?? world.t;
            v.runEndsAt = Math.round((world.t + 300) * 10) / 10;
          }
        }
      }

      // When active human drivers are on the floor, ensure open orders are available for pickup
      if (world.phase === 'running' && options.enableIntervals) {
        const activeDrivers = countActiveDrivers(clients);
        if (activeDrivers > 0) {
          const openCount = world.orders.filter((o) => o.state === 'open').length;
          const targetMinOpen = Math.min(28, Math.max(8, activeDrivers));
          if (openCount < targetMinOpen) {
            const toPost = Math.min(4, targetMinOpen - openCount);
            for (let i = 0; i < toPost; i++) {
              postOrder(world);
            }
          }
        }
      }

      const prevPhase = world.phase;
      world.wallMs = Date.now();
      tick(world);

      // Dispatcher's Call: detect real situations in each human's Blitz window and ask
      // Gemini (the coordinator de-duplicates in-flight calls per vehicle). Background
      // ticks never wait on the model; foreground (test) ticks do.
      if (dispatchersCall.enabled && world.phase === 'running') {
        const dcPoll = dispatchersCall.poll(world);
        if (background) void dcPoll;
        else await dcPoll;
      }

      // Check Free-Range contention lease expiry after tick advances world.t
      for (const v of world.vehicles) {
        if (
          v.human &&
          !v.runFinished &&
          v.runMode === 'freerange' &&
          v.runEndsAt !== null &&
          v.runEndsAt !== undefined &&
          world.t >= v.runEndsAt
        ) {
          v.runFinished = true;
          v.speedNow = 0;
          v.input = {
            up: false,
            down: false,
            left: false,
            right: false,
            boost: false,
            moveAngle: null,
          };
          recordCompletedRun(world, v);
        }
      }

      // Send authoritative post-tick ack to active manual human drivers using sub-tick dt so
      // client reconciliation stays synchronized on every 100 ms tick.
      hooks.sendPostTickAcks(nowMs);

      // Persist newly finished runs immediately and evict completed drivers to spectator
      hooks.evictFinishedRuns(nowMs);

      if (world.phase !== prevPhase) {
        ctx.lastBroadcastPhase = world.phase;
        broadcast({
          type: 'phase',
          phase: world.phase,
        });
      }

      const connectedCount = countConnectedSockets(clients);

      // Drain emitted events and broadcast quantised delta immediately on the 10 Hz tick
      const rawEvents = pendingEvents.splice(0);
      const eventsToBroadcast =
        connectedCount > 4
          ? rawEvents.filter((e) => e.kind !== 'hint' && e.kind !== 'nearmiss')
          : rawEvents;
      if (connectedCount > 0) {
        bgTickCount++;
        const includeFullState =
          (!background && connectedCount <= 8) ||
          bgTickCount % 10 === 0 ||
          (connectedCount <= 8 && eventsToBroadcast.some((e) => e.kind === 'incident'));
        delta.broadcastDelta(eventsToBroadcast, includeFullState, nowMs);

        if (delta.hasPresenceScoreChanged()) {
          if (connectedCount > 8) {
            delta.schedulePresenceBroadcast();
          } else {
            broadcast(delta.buildPresenceMessage());
          }
        }
      }

      // Cross-site transfers: publish in the background with their own in-flight guard, so a
      // slow Pub/Sub publish never delays brain dispatch (and vice versa).
      if (world.outboundTransfers.length > 0) {
        if (background) {
          if (!transferPublishInFlight) {
            transferPublishInFlight = true;
            void publishOutboundTransfers()
              .catch((err) => logAsyncError(siteId, 'transfer publish', err))
              .finally(() => {
                transferPublishInFlight = false;
              });
          }
        } else {
          await publishOutboundTransfers();
        }
      }

      // Schedule Gemini brain decisions if running. Pause server-side Gemini calls when:
      // (a) warm-idle with 0 sockets for >= idleBreakThresholdMs, OR
      // (b) only external BYO agents are connected (0 humans/spectators) so external agents never burn our LLM bill.
      const hasNonExternalClient = Array.from(clients).some(
        (c) => c.authenticated && !c.externalAgent,
      );
      const onlyExternalAgentsConnected = connectedCount > 0 && !hasNonExternalClient;
      const idlePauseGemini =
        onlyExternalAgentsConnected ||
        (connectedCount === 0 && nowMs - ctx.lastHumanActiveAtMs >= idleBreakThresholdMs);
      // Defense-in-depth: never dispatch server-side Gemini brain decisions for external BYO agents' vehicles.
      if (world.pendingDecisions.length > 0) {
        const externalAgentVids = new Set(
          Array.from(clients)
            .filter((c) => c.authenticated && c.externalAgent && c.vid)
            .map((c) => c.vid!),
        );
        if (externalAgentVids.size > 0) {
          world.pendingDecisions = world.pendingDecisions.filter(
            (req) => !externalAgentVids.has(String(req.agentId)),
          );
        }
      }

      if (
        world.phase === 'running' &&
        world.pendingDecisions.length > 0 &&
        !idlePauseGemini
      ) {
        const untrustedNames = Array.from(clients)
          .filter((c) => c.authenticated && c.name)
          .map((c) => c.name);
        // Each request runs in its own concurrency slot; background ticks dispatch into free
        // slots without waiting, so one hung call never stalls the other agents.
        const drain = brainScheduler.drainQueue(world, nowMs, untrustedNames, {
          wait: !background,
        });
        if (background) {
          void drain.catch((err) => logAsyncError(siteId, 'brain drain', err));
        } else {
          try {
            await drain;
          } catch (err) {
            logAsyncError(siteId, 'brain drain', err);
          }
        }
      }
    };
  }

  function startBackgroundIntervals(
    stepTick: (nowMs?: number, background?: boolean) => Promise<void>,
  ): void {
    flushHeartbeat(Date.now()).catch((err) => logAsyncError(siteId, 'initial heartbeat', err));
    flushSnapshot(Date.now()).catch((err) => logAsyncError(siteId, 'initial snapshot', err));

    let tickInFlight = false;
    let lastTickWallMs = Date.now();
    tickTimer = setInterval(() => {
      if (tickInFlight) return;
      const now = Date.now();
      const elapsedMs = now - lastTickWallMs;
      const dueTicks = Math.min(3, Math.max(1, Math.floor(elapsedMs / SITE_TICK_MS)));
      lastTickWallMs =
        elapsedMs >= SITE_TICK_MS ? lastTickWallMs + dueTicks * SITE_TICK_MS : now;
      if (now - lastTickWallMs > 3 * SITE_TICK_MS) {
        lastTickWallMs = now;
      }
      tickInFlight = true;
      (async () => {
        for (let i = 0; i < dueTicks; i++) {
          await stepTick(Date.now(), true);
        }
      })()
        .catch((err) => logAsyncError(siteId, 'tick', err))
        .finally(() => {
          tickInFlight = false;
        });
    }, SITE_TICK_MS);
    tickTimer.unref?.();

    heartbeatTimer = setInterval(() => {
      if (world.phase === 'break') return;
      flushHeartbeat(Date.now()).catch((err) => logAsyncError(siteId, 'heartbeat', err));
      broadcast(
        brainScheduler.getBrainHealthMessage(
          Date.now(),
          nlPipeline.getArmorBlocks1h(),
        ),
      );
    }, 5_000);
    heartbeatTimer.unref?.();

    relocationSweepTimer = setInterval(() => {
      if (world.phase === 'running') {
        checkSurgeRelocation(Date.now()).catch((err) =>
          logAsyncError(siteId, 'surge relocation sweep', err),
        );
      }
    }, 10_000);
    relocationSweepTimer.unref?.();

    snapshotTimer = setInterval(() => {
      if (world.phase === 'running') {
        flushSnapshot(Date.now()).catch((err) => logAsyncError(siteId, 'snapshot', err));
      }
    }, 30_000);
    snapshotTimer.unref?.();
  }

  function clearTimers(): void {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (relocationSweepTimer) {
      clearInterval(relocationSweepTimer);
      relocationSweepTimer = null;
    }
    if (snapshotTimer) {
      clearInterval(snapshotTimer);
      snapshotTimer = null;
    }
    if (pendingHeartbeatFlushTimer) {
      clearTimeout(pendingHeartbeatFlushTimer);
      pendingHeartbeatFlushTimer = null;
    }
    delta.clearPendingTimers();
  }

  return {
    persistVehicleStats,
    flushSnapshot,
    flushHeartbeat,
    scheduleHeartbeatFlush,
    checkFactoryBreakPhase,
    checkSurgeRelocation,
    publishOutboundTransfers,
    ingestTransferPayload,
    startTransferSubscription,
    createStepTick,
    startBackgroundIntervals,
    clearTimers,
  };
}
