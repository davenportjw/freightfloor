import { WebSocket, type RawData } from 'ws';
import {
  ClientMessageSchema,
  DEFAULT_COSMETIC_LOADOUT,
  HeatRoomCodeSchema,
  HonkMessageSchema,
  MAX_WS_FRAME_BYTES,
  SetChassisMessageSchema,
  SetCosmeticsMessageSchema,
  isTimedRun,
  isValidSiteId,
  signTicket,
  verifyTicket,
  type EvictionReason,
  type SiteId,
} from '@warehouse/protocol';
import { checkFrameSize, validateDisplayName } from '@warehouse/armor';
import {
  BLITZ_DURATION_MIN,
  CHASSIS_SPECS,
  MAX_ACTIVE_COMMANDERS_PER_SITE,
  SKILLS,
  TICK_MIN,
  applyAgentDirective,
  applyClientInputSlice,
  chooseOrder,
  cleanupCommanderRun,
  countActiveCommanderRuns,
  createOrJoinHeatRoom,
  decodeGhost,
  extractRunNumber,
  getCommanderRun,
  getVehicleSlipVel,
  humanInteract,
  issueCommanderOrder,
  keepCards,
  leaveHeatRoom,
  normalizeHeatRoomCode,
  release,
  releaseWheel,
  removePlayerVehicle,
  setDriverChassis,
  setDriverRunMode,
  setPhase,
  setVehicleAutopilot,
  spawnPlayerVehicle,
  startCommanderRun,
  startCoopWave,
  startHeatRoom,
  takeWheel,
  voteCoopPerk,
  type Card,
  type RunMode,
  type SimEvent,
  type Vehicle,
} from '@warehouse/sim';
import { SITE_TICK_MS } from '../governance.js';
import { buildA2uiScreen } from '../armor-pipeline.js';
import {
  CHASSIS_COOLDOWN_MS,
  COSMETICS_COOLDOWN_MS,
  COSMETICS_HYDRATE_TIMEOUT_MS,
  HONK_COOLDOWN_MS,
  cosmeticLoadoutsEqual,
  persistEquippedCosmetics,
  resolvePlayerCosmetics,
  validateAndSanitizeCosmetics,
} from '../cosmetics.js';
import { parseDispatchersCallActionId } from '../dispatchersCall.js';
import {
  IDLE_EVICTED_SPECTATOR_GRACE_MS,
  IDLE_SPECTATOR_CLOSE_CODE,
  MAX_DRIVERS,
  MAX_DRIVERS_PER_CLIENT,
  MAX_SOCKETS,
  RELOCATION_BONUS_PTS,
  STREAM_BUDGET_MAX_MIN,
  STREAM_BUDGET_START_MIN,
  countActiveDrivers,
  countClientDrivers,
  logAsyncError,
  sendTo,
  type ConnectedClient,
  type SiteServerContext,
} from './constants.js';
import {
  consumeTicketJti,
  extractSiteFromTicket,
  hasValidProxyHeader,
  resolveClientIp,
  verifyInitialJoinTicket,
} from './auth.js';
import { dailyBoardName, type DeltaEncoder } from './deltaEncoder.js';
import type { SiteLifecycle } from './lifecycle.js';

export interface WsHandler {
  attach: () => void;
  stop: () => void;
  evictDriverToSpectator: (
    clientId: string,
    v: Vehicle,
    reason: EvictionReason,
    nowMs?: number,
  ) => void;
  checkInputLeases: (nowMs: number) => void;
  sendPostTickAcks: (nowMs: number) => void;
  evictFinishedRuns: (nowMs: number) => void;
}

export function createWsHandler(
  ctx: SiteServerContext,
  delta: DeltaEncoder,
  lifecycle: SiteLifecycle,
): WsHandler {
  const {
    siteId,
    ticketSecret,
    toPublicId,
    requireProxyAuth,
    enableRackLiftMinigame,
    inputLeaseMs,
    idleEvictionMs,
    autopilotIdleEvictionMs,
    spectatorIdleMs,
    wsHeartbeatIntervalMs,
    evictOnRunComplete,
    world,
    app,
    wss,
    persistence,
    governor,
    brainScheduler,
    nlPipeline,
    dispatchersCall,
    runMasteryTracker,
    clients,
    recentExternalDisconnects,
    pendingEvents,
    persistedFinishedRuns,
    consumedTicketIds,
    broadcast,
    getOrCreateAnnex,
  } = ctx;

  /** Per-clientId wall-clock timestamps (ms) for bounded rate-limited actions. */
  const lastHonkAtMs = new Map<string, number>();
  const lastCosmeticsAtMs = new Map<string, number>();
  const lastChassisAtMs = new Map<string, number>();
  const lastWave2ActionAtMs = new Map<string, number>();
  const recentDailyRuns = new Map<
    string,
    { dayKey: string; pts: number; deliveries: number; finishedAtMs: number }
  >();

  const WAVE2_ACTION_COOLDOWN_MS = 1_000;
  const DAILY_GHOST_MAX_FRAME_BYTES = 26 * 1024;
  const DAILY_GHOST_MAX_TRACK_BYTES = 24_000;
  const DAILY_GHOST_MAX_SAMPLES = 2_500;
  const DAILY_GHOST_MAX_STEP = 3.5;
  const DAILY_GHOST_MAX_COORD = 128;
  const RECENT_DAILY_RUN_TTL_MS = 10 * 60 * 1000;
  let wsHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

  function pruneCooldownMap(map: Map<string, number>, nowMs: number, windowMs: number): void {
    if (map.size <= 1000) return;
    for (const [cid, ts] of map.entries()) {
      if (nowMs - ts >= windowMs) map.delete(cid);
    }
  }

  function checkWave2RateLimit(conn: ConnectedClient, action: string, nowMs: number): boolean {
    const key = `${conn.clientId}:${action}`;
    const prev = lastWave2ActionAtMs.get(key);
    if (prev !== undefined && nowMs - prev < WAVE2_ACTION_COOLDOWN_MS) {
      sendTo(conn.socket, {
        type: 'error',
        code: 'rate_limited',
        message: `Rate limit active for ${action} (1 request per second).`,
      });
      return false;
    }
    pruneCooldownMap(lastWave2ActionAtMs, nowMs, WAVE2_ACTION_COOLDOWN_MS);
    lastWave2ActionAtMs.set(key, nowMs);
    return true;
  }

  function rememberDailyRun(clientId: string, v: Vehicle, nowMs: number): void {
    if (v.runMode !== 'daily' || !v.dailyKey || !v.human || v.isBot) return;
    if (recentDailyRuns.size > 1000) {
      for (const [cid, rec] of recentDailyRuns.entries()) {
        if (nowMs - rec.finishedAtMs > RECENT_DAILY_RUN_TTL_MS) recentDailyRuns.delete(cid);
      }
    }
    const pts = Math.max(0, Math.round(v.runPts ?? v.sPts ?? 0));
    const deliveries = Math.max(0, Math.floor(v.runDeliveries ?? 0));
    const prev = recentDailyRuns.get(clientId);
    if (!prev || prev.dayKey !== v.dailyKey || pts >= prev.pts) {
      recentDailyRuns.set(clientId, {
        dayKey: v.dailyKey,
        pts,
        deliveries,
        finishedAtMs: nowMs,
      });
    }
  }

  function validateGhostPayload(encoded: string): { ok: true } | { ok: false; reason: string } {
    if (!encoded || encoded.length > DAILY_GHOST_MAX_TRACK_BYTES || Buffer.byteLength(encoded, 'utf8') > DAILY_GHOST_MAX_TRACK_BYTES) {
      return { ok: false, reason: 'track_too_large' };
    }
    let track;
    try {
      track = decodeGhost(encoded, DAILY_GHOST_MAX_SAMPLES);
    } catch {
      return { ok: false, reason: 'corrupt_track' };
    }
    const n = track.x.length;
    if (n < 2) return { ok: false, reason: 'track_too_short' };
    for (let i = 0; i < n; i++) {
      const x = track.x[i];
      const y = track.y[i];
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > DAILY_GHOST_MAX_COORD || y < 0 || y > DAILY_GHOST_MAX_COORD) {
        return { ok: false, reason: 'coord_out_of_bounds' };
      }
      const stack = track.stack[i];
      if (!Number.isFinite(stack) || stack < 0 || stack > 7) {
        return { ok: false, reason: 'bad_stack' };
      }
      if (i > 0) {
        const step = Math.hypot(x - track.x[i - 1], y - track.y[i - 1]);
        if (!Number.isFinite(step) || step > DAILY_GHOST_MAX_STEP) {
          return { ok: false, reason: 'implausible_step' };
        }
      }
    }
    return { ok: true };
  }

  function isPublicHeatCode(code: string): boolean {
    return /^PUB[A-Z0-9]{3}$/.test(code);
  }

  function hasActiveCommanderRun(clientId: string): boolean {
    const run = getCommanderRun(world, clientId);
    return Boolean(run && run.active && !run.finished);
  }

  async function hydrateDriverCosmetics(conn: ConnectedClient, vid: string): Promise<void> {
    try {
      const profile = await persistence.getPlayerStats(conn.clientId);
      if (conn.cosmeticsSetByClient) return;
      const live = world.vehicles.find((x) => x.id === vid && x.human);
      if (!live) return;
      const { equipped } = resolvePlayerCosmetics(profile);
      live.cosmetics = equipped;
    } catch (err) {
      logAsyncError(siteId, 'cosmetics profile load', err);
    }
  }

  function finalizeAuthWelcome(conn: ConnectedClient, nowMs: number): void {
    if (!clients.has(conn) || conn.socket.readyState !== WebSocket.OPEN) return;

    conn.trafficLayer = false;
    sendTo(conn.socket, delta.buildWelcome(conn));

    sendTo(conn.socket, {
      type: 'phase',
      phase: world.phase,
      resumesAt:
        world.phase === 'resuming'
          ? nowMs + Math.round(world.resumeCountdown * 1000)
          : undefined,
    });

    const healthMsg = brainScheduler.getBrainHealthMessage(
      nowMs,
      nlPipeline.getArmorBlocks1h(nowMs),
    );
    sendTo(conn.socket, healthMsg);

    if (conn.isBot && clients.size > 4) {
      delta.schedulePresenceBroadcast();
    } else {
      broadcast(delta.buildPresenceMessage());
    }
    lifecycle.scheduleHeartbeatFlush();
  }

  function evictDriverToSpectator(
    clientId: string,
    v: Vehicle,
    reason: EvictionReason,
    nowMs: number = Date.now(),
  ): void {
    const evictedVid = v.id;
    const pts = Math.round(v.runPts ?? v.sPts ?? 0);
    const shipped = Math.round(v.runDeliveries ?? v.sShipped ?? v.deliveries ?? 0);
    const incidents = Math.round(v.runIncidents ?? v.incidents ?? 0);
    const bestStreak = Math.round(v.bestStreak ?? v.streak ?? 0);
    const runMode: RunMode = v.runMode ?? 'blitz';

    rememberDailyRun(clientId, v, nowMs);

    // Clean up phantom heat membership on non-podium evictions (preserve finished podium standings).
    if (v.heatRoomCode) {
      const room = world.heatRooms?.[v.heatRoomCode];
      if (!room || room.phase !== 'podium') {
        leaveHeatRoom(world, toPublicId(clientId), v);
      }
    }

    if (v.isPlayerVehicle) {
      removePlayerVehicle(world, clientId);
    } else if (v.human) {
      release(world, v.id);
    }
    runMasteryTracker.clear(evictedVid);

    for (const c of clients) {
      if (!c.authenticated || c.clientId !== clientId) continue;
      if (c.externalAgent) {
        recentExternalDisconnects.set(clientId, nowMs);
      }
      c.vid = null;
      c.role = 'spectator';
      c.evictedReason = reason;
      // Grant a fresh spectator window on normal run completion so players can review results;
      // for already-AFK `idle_timeout` evictions, cap the notice window at 60 s so abandoned
      // sessions do not stretch burn by another full `spectatorIdleMs`.
      if (reason === 'idle_timeout') {
        const graceMs = Math.min(spectatorIdleMs, IDLE_EVICTED_SPECTATOR_GRACE_MS);
        c.lastHumanActivityAt = nowMs - Math.max(0, spectatorIdleMs - graceMs);
      } else {
        c.lastHumanActivityAt = nowMs;
      }
      sendTo(c.socket, {
        type: 'runEvicted',
        vid: evictedVid,
        reason,
        pts,
        shipped,
        incidents,
        bestStreak,
        runMode,
      });
    }

    broadcast(delta.buildPresenceMessage());
    lifecycle.scheduleHeartbeatFlush();
    void nowMs;
  }

  function checkInputLeases(nowMs: number): void {
    let releasedAny = false;
    for (const c of [...clients]) {
      if (!c.authenticated) continue;
      if (!c.vid) {
        if (
          c.role === 'spectator' &&
          !hasActiveCommanderRun(c.clientId) &&
          nowMs - c.lastHumanActivityAt > spectatorIdleMs
        ) {
          let siblingActive = false;
          for (const other of clients) {
            if (
              other !== c &&
              other.authenticated &&
              other.clientId === c.clientId &&
              (Boolean(other.vid) || nowMs - other.lastHumanActivityAt <= spectatorIdleMs)
            ) {
              siblingActive = true;
              break;
            }
          }
          if (!siblingActive && c.socket.readyState === WebSocket.OPEN) {
            c.socket.close(
              IDLE_SPECTATOR_CLOSE_CODE,
              'Idle spectator disconnected; reconnect to resume',
            );
          }
        }
        continue;
      }
      if (c.role === 'driver') {
        const v = world.vehicles.find((x) => x.id === c.vid);
        // Untimed Co-Pilot (e.g. Free Range) may run hands-off up to `autopilotIdleEvictionMs`,
        // then evicts cleanly so forgotten autopilot tabs cannot hold a shard awake indefinitely.
        const driverIdleThreshold =
          v?.autopilot && !v.runFinished ? autopilotIdleEvictionMs : idleEvictionMs;
        if (nowMs - c.lastHumanActivityAt > driverIdleThreshold) {
          // Once a Blitz/Daily/Heat run clock has started, let the bounded timer finish naturally
          // as 'run_complete' rather than evicting mid-run for 'idle_timeout'.
          if (v && isTimedRun(v.runMode) && v.runEndsAt != null && !v.runFinished) continue;
          // If another tab for the same client/vehicle is still active, do not evict the shared vehicle.
          let siblingActive = false;
          for (const other of clients) {
            if (
              other !== c &&
              other.authenticated &&
              (other.vid === c.vid || other.clientId === c.clientId) &&
              nowMs - other.lastHumanActivityAt <= driverIdleThreshold
            ) {
              siblingActive = true;
              break;
            }
          }
          if (siblingActive) continue;
          if (v) {
            if (v.sPts > 0 || v.deliveries > 0 || (v.runDeliveries ?? 0) > 0) {
              void lifecycle.persistVehicleStats(
                c.clientId,
                c.name,
                c.isBot,
                v,
                0,
                nowMs,
                c.externalAgent ? { externalAgent: true, agentModel: c.agentModel } : undefined,
              );
            }
            evictDriverToSpectator(c.clientId, v, 'idle_timeout', nowMs);
          }
          continue;
        }
      }
      if (nowMs - c.lastInputAtMs > inputLeaseMs) {
        const v = world.vehicles.find((x) => x.id === c.vid);
        if (!v) continue;
        // Co-Pilot autopilot vehicles continue operating autonomously for the player
        // without requiring constant keyboard heartbeats.
        if (v.autopilot) continue;
        let siblingSendingInput = false;
        for (const other of clients) {
          if (
            other !== c &&
            other.authenticated &&
            other.vid === c.vid &&
            nowMs - other.lastInputAtMs <= inputLeaseMs
          ) {
            siblingSendingInput = true;
            break;
          }
        }
        if (siblingSendingInput) continue;
        if (v.isPlayerVehicle) {
          v.input = { up: false, down: false, left: false, right: false, boost: false };
        } else if (v.human) {
          release(world, v.id);
          const session = world.players.get(c.clientId);
          c.vid = session?.dedicatedVehicleId ?? null;
          c.role = c.vid ? 'driver' : 'spectator';
          releasedAny = true;
        }
      }
    }
    if (releasedAny) {
      broadcast(delta.buildPresenceMessage());
      lifecycle.scheduleHeartbeatFlush();
    }
  }

  function sendPostTickAcks(nowMs: number): void {
    const ackT = Math.round(world.t * 100) / 100;
    for (const c of clients) {
      if (!c.authenticated || !c.subTickClient || !c.vid || typeof c.lastInputSeq !== 'number') {
        continue;
      }
      if (nowMs - c.lastInputAtMs > inputLeaseMs) continue;
      const v = world.vehicles.find((x) => x.id === c.vid && x.human);
      // Client-timed streams are acked on every input (pose only changes on input arrival).
      if (!v || v.autopilot || v.clientTimed) continue;
      const slip = getVehicleSlipVel(v);
      const hasSlip = Math.abs(slip) > 1e-3;
      const sway = v.sway ?? 0;
      const swayVel = v.swayVel ?? 0;
      const hasSway = Math.abs(sway) > 1e-4 || Math.abs(swayVel) > 1e-4;
      sendTo(c.socket, {
        type: 'ack',
        seq: c.lastInputSeq,
        t: ackT,
        x: Math.round(v.px * 10000) / 10000,
        y: Math.round(v.py * 10000) / 10000,
        ...(hasSlip
          ? {
              vx: Math.round((Math.cos(v.angle) * v.speedNow - Math.sin(v.angle) * slip) * 10000) / 10000,
              vy: Math.round((Math.sin(v.angle) * v.speedNow + Math.cos(v.angle) * slip) * 10000) / 10000,
            }
          : {}),
        angle: Math.round(v.angle * 10000) / 10000,
        speedNow: Math.round(v.speedNow * 10000) / 10000,
        ...(hasSway
          ? {
              sway: Math.round(sway * 10000) / 10000,
              swayVel: Math.round(swayVel * 10000) / 10000,
            }
          : {}),
      });
    }
  }

  function evictFinishedRuns(nowMs: number): void {
    for (const v of [...world.vehicles]) {
      if (!v.human || !v.runFinished) continue;
      const cid = v.ownerClientId || v.controlledByClientId;
      if (!cid) continue;
      const runKey = `${cid}:${v.runStartedAt ?? 0}`;
      if (!persistedFinishedRuns.has(runKey)) {
        void lifecycle.persistVehicleStats(cid, v.driver || cid, Boolean(v.isBot), v, 0, nowMs);
      }
      if (evictOnRunComplete) {
        const reason: EvictionReason =
          v.runMode === 'freerange' ? 'session_lease_expired' : 'run_complete';
        evictDriverToSpectator(cid, v, reason, nowMs);
      }
    }
  }

  function applyCarryOverToVehicle(
    conn: ConnectedClient,
    vehicle: Vehicle,
    payload: {
      runMode?: RunMode;
      carryPts?: number;
      carryDeliveries?: number;
      carryStreak?: number;
      carryCards?: string[];
      relocationBonus?: number;
    },
  ): void {
    if (payload.runMode) {
      setDriverRunMode(world, conn.clientId, payload.runMode);
      vehicle.runMode = payload.runMode;
      conn.runMode = payload.runMode;
    }
    const bonus = payload.relocationBonus ?? 0;
    const totalCarryPts = (payload.carryPts ?? 0) + bonus;
    if (totalCarryPts > 0) {
      vehicle.sPts += totalCarryPts;
      vehicle.runPts = (vehicle.runPts ?? 0) + totalCarryPts;
    }
    if (payload.carryDeliveries && payload.carryDeliveries > 0) {
      vehicle.deliveries += payload.carryDeliveries;
      vehicle.sShipped += payload.carryDeliveries;
      vehicle.runDeliveries = (vehicle.runDeliveries ?? 0) + payload.carryDeliveries;
      vehicle.runOnTime = (vehicle.runOnTime ?? 0) + payload.carryDeliveries;
    }
    if (payload.carryStreak && payload.carryStreak > 0) {
      vehicle.streak = payload.carryStreak;
      vehicle.bestStreak = Math.max(vehicle.bestStreak ?? 0, payload.carryStreak);
    }
    if (payload.carryCards && payload.carryCards.length > 0) {
      const hand = world.cards[conn.clientId];
      if (hand) {
        const restoredCards: Card[] = [];
        for (const encodedEntry of payload.carryCards) {
          const isDone = encodedEntry.startsWith('done:');
          const rawTitle = isDone ? encodedEntry.slice(5) : encodedEntry;
          const skill = SKILLS.find((s) => s.title === rawTitle);
          if (!skill) continue;
          const perk = skill.perk ? { ...skill.perk } : {};
          restoredCards.push({
            id: `c${++world.cardSeq}`,
            title: skill.title,
            desc: skill.desc,
            rarity: skill.rarity ?? 'common',
            type: skill.type,
            goal: skill.goal,
            pts: skill.pts,
            perk,
            modifiers: { ...perk },
            progress: isDone ? skill.goal : 0,
            status: isDone ? 'done' : 'active',
            ...(isDone ? { completedAt: world.t } : {}),
          });
        }
        if (restoredCards.length > 0) {
          hand.cards = restoredCards;
          const activeCount = restoredCards.filter((c) => c.status === 'active').length;
          if (activeCount >= 2) {
            hand.offer = null;
          }
        }
      }
    }
    if (bonus > 0) {
      vehicle.msg = `Relocated to ${siteId.toUpperCase()} (+${bonus} surge bonus!)`;
    }
  }

  function authenticateConnection(
    conn: ConnectedClient,
    ticket: string,
    spectateOnly: boolean,
    nowMs: number = Date.now(),
  ): boolean {
    const checked = verifyInitialJoinTicket(
      ticket,
      ticketSecret,
      siteId,
      consumedTicketIds,
      nowMs,
    );
    if (!checked.ok) {
      sendTo(conn.socket, {
        type: 'error',
        code: checked.code,
        message: checked.message,
      });
      conn.socket.close(4003, checked.closeReason);
      return false;
    }

    const { payload, name } = checked;

    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = undefined;
    }

    const ticketRole: 'driver' | 'spectator' =
      spectateOnly || payload.role === 'spectator' ? 'spectator' : 'driver';

    conn.authenticated = true;
    conn.clientId = payload.clientId;
    conn.name = name;
    conn.isBot = payload.isBot;
    conn.externalAgent = Boolean(payload.externalAgent);
    if (conn.externalAgent) {
      recentExternalDisconnects.delete(conn.clientId);
    }
    conn.agentModel = payload.agentModel;
    conn.ticketRole = payload.role === 'spectator' ? 'spectator' : 'driver';
    conn.ticketJti = payload.jti ?? null;
    conn.evictedReason = null;
    conn.lastInputAtMs = nowMs;
    conn.lastHumanActivityAt = nowMs;
    if (!conn.externalAgent) {
      ctx.lastHumanActiveAtMs = nowMs;
    }

    if (world.phase === 'break' || world.phase === 'winding_down') {
      setPhase(world, 'running');
      ctx.lastBroadcastPhase = world.phase;
    }

    const existingSession = world.players.get(conn.clientId);
    if (existingSession?.dedicatedVehicleId) {
      const ev = world.vehicles.find((x) => x.id === existingSession.dedicatedVehicleId);
      if (ev) {
        const nextRun = extractRunNumber(conn.name);
        const prevRun = extractRunNumber(existingSession.name);
        const isNewRun = nextRun !== null && nextRun !== prevRun;
        // A 0% battery mid-Blitz is not a finished run (the sim lets the clock run out), so a
        // reconnect must resume the same vehicle rather than replace it.
        const blitzStillRunning =
          isTimedRun(ev.runMode) &&
          ev.runEndsAt != null &&
          !ev.runFinished &&
          world.t < ev.runEndsAt;
        if ((ev.battery <= 0 && !blitzStillRunning) || ev.runFinished || isNewRun) {
          for (const other of Array.from(clients)) {
            if (other !== conn && other.authenticated && other.clientId === conn.clientId) {
              clients.delete(other);
              try {
                other.socket.close(4000, 'Replaced by new run');
              } catch {
                // ignore close errors
              }
            }
          }
          if (ev.sPts > 0 || ev.deliveries > 0) {
            const prevName = existingSession.name;
            const prevIsBot = conn.isBot;
            const cid = conn.clientId;
            void lifecycle.persistVehicleStats(
              cid,
              prevName,
              prevIsBot,
              ev,
              0,
              nowMs,
              conn.externalAgent ? { externalAgent: true, agentModel: conn.agentModel } : undefined,
            );
          }
          if (ticketRole === 'spectator') {
            removePlayerVehicle(world, conn.clientId);
            runMasteryTracker.clear(ev.id);
          }
        }
      }
    }

    const commanderActive = hasActiveCommanderRun(conn.clientId);
    const canDrive =
      !commanderActive &&
      ticketRole === 'driver' &&
      conn.evictedReason === null &&
      countActiveDrivers(clients) < MAX_DRIVERS &&
      countClientDrivers(clients, conn.clientId) < MAX_DRIVERS_PER_CLIENT;

    let spawnedHumanVid: string | null = null;
    if (canDrive) {
      const vehicle = spawnPlayerVehicle(world, {
        clientId: conn.clientId,
        name: conn.name,
        isBot: conn.isBot,
        ...(payload.runMode ? { runMode: payload.runMode, mode: payload.runMode } : {}),
      });
      if (vehicle) {
        if (!vehicle.chassis) vehicle.chassis = 'counterbalance';
        if (!vehicle.cosmetics) vehicle.cosmetics = { ...DEFAULT_COSMETIC_LOADOUT };
        applyCarryOverToVehicle(conn, vehicle, payload);
        conn.vid = vehicle.id;
        conn.role = 'driver';
        conn.playerId = vehicle.playerOpaqueId || `P${world.nextPlayerSeq}`;
        // Bind vehicle.playerOpaqueId to opaque HMAC publicId so Heat room lookups match wire publicIds.
        vehicle.playerOpaqueId = toPublicId(conn.clientId);
        if (payload.roomCode && !conn.isBot && !conn.externalAgent) {
          const normCode = normalizeHeatRoomCode(payload.roomCode);
          if (HeatRoomCodeSchema.safeParse(normCode).success) {
            world.wallMs = nowMs;
            const joined = createOrJoinHeatRoom(world, {
              roomCode: normCode,
              publicId: toPublicId(conn.clientId),
              name: conn.name,
              isPublic: isPublicHeatCode(normCode),
              vehicle,
            });
            if (joined.ok) {
              vehicle.runMode = 'heat';
              conn.runMode = 'heat';
            }
          }
        }
        if (!conn.isBot && !conn.externalAgent) {
          spawnedHumanVid = vehicle.id;
        }
      } else {
        conn.vid = null;
        conn.role = 'spectator';
        conn.playerId = `P${++world.nextPlayerSeq}`;
      }
    } else {
      conn.vid = null;
      conn.role = 'spectator';
      conn.playerId = `P${++world.nextPlayerSeq}`;
      if (commanderActive) {
        conn.runMode = 'commander';
      }
    }

    if (spawnedHumanVid) {
      let welcomeSent = false;
      const sendWelcomeOnce = (): void => {
        if (welcomeSent) return;
        welcomeSent = true;
        finalizeAuthWelcome(conn, Date.now());
      };
      const timer = setTimeout(sendWelcomeOnce, COSMETICS_HYDRATE_TIMEOUT_MS);
      timer.unref?.();
      void hydrateDriverCosmetics(conn, spawnedHumanVid).finally(() => {
        clearTimeout(timer);
        sendWelcomeOnce();
      });
    } else {
      finalizeAuthWelcome(conn, nowMs);
    }
    return true;
  }

  async function handleClientMessage(
    conn: ConnectedClient,
    rawData: RawData,
  ): Promise<void> {
    const nowMs = Date.now();
    const buf = Buffer.isBuffer(rawData)
      ? rawData
      : Array.isArray(rawData)
        ? Buffer.concat(rawData)
        : Buffer.from(rawData);

    const allowLargeGhostFrame = (() => {
      if (buf.byteLength <= MAX_WS_FRAME_BYTES || buf.byteLength > DAILY_GHOST_MAX_FRAME_BYTES) {
        return false;
      }
      try {
        const preview = JSON.parse(buf.toString('utf8')) as { type?: unknown } | null;
        return Boolean(preview && typeof preview === 'object' && preview.type === 'submitDailyGhost');
      } catch {
        return false;
      }
    })();

    const sizeCheck = allowLargeGhostFrame
      ? checkFrameSize(buf, DAILY_GHOST_MAX_FRAME_BYTES)
      : checkFrameSize(buf, MAX_WS_FRAME_BYTES);
    if (!sizeCheck.ok) {
      // Keep `conn` tracked so the socket 'close' handler releases its vehicle
      // (deleting here made the close handler skip cleanup -> ghost vehicles).
      sendTo(conn.socket, {
        type: 'error',
        code: sizeCheck.code,
        message: sizeCheck.message,
      });
      conn.socket.close(1009, sizeCheck.message);
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(buf.toString('utf8'));
    } catch {
      sendTo(conn.socket, {
        type: 'error',
        code: 'bad_json',
        message: 'WebSocket frame must be valid JSON.',
      });
      return;
    }

    const candidate = parsedJson as Record<string, unknown> | null;
    let rawHasMovement = false;
    if (candidate !== null && typeof candidate === 'object' && candidate.type === 'input') {
      const hasDx =
        typeof candidate.dx === 'number' && Number.isFinite(candidate.dx) && candidate.dx !== 0;
      const hasDy =
        typeof candidate.dy === 'number' && Number.isFinite(candidate.dy) && candidate.dy !== 0;
      const hasBrake = Boolean(candidate.brake);
      const hasTarget = candidate.target !== undefined && candidate.target !== null;
      const hasMoveAngle =
        typeof candidate.moveAngle === 'number' && Number.isFinite(candidate.moveAngle);
      const hasBoolDir = Boolean(
        candidate.up || candidate.down || candidate.left || candidate.right || candidate.boost,
      );
      rawHasMovement = hasDx || hasDy || hasBrake || hasTarget || hasMoveAngle || hasBoolDir;
    }

    let msg: ReturnType<typeof ClientMessageSchema.parse>;
    if (
      candidate !== null &&
      typeof candidate === 'object' &&
      candidate.type === 'input' &&
      typeof candidate.seq === 'number' &&
      Number.isInteger(candidate.seq) &&
      candidate.seq >= 0 &&
      typeof candidate.up === 'boolean' &&
      typeof candidate.down === 'boolean' &&
      typeof candidate.left === 'boolean' &&
      typeof candidate.right === 'boolean' &&
      (candidate.boost === undefined || typeof candidate.boost === 'boolean') &&
      (candidate.moveAngle === undefined ||
        candidate.moveAngle === null ||
        (typeof candidate.moveAngle === 'number' && Number.isFinite(candidate.moveAngle))) &&
      (candidate.dt === undefined ||
        (typeof candidate.dt === 'number' &&
          Number.isFinite(candidate.dt) &&
          candidate.dt >= 0 &&
          candidate.dt <= 2))
    ) {
      msg = {
        type: 'input',
        seq: candidate.seq,
        up: candidate.up,
        down: candidate.down,
        left: candidate.left,
        right: candidate.right,
        ...(candidate.boost !== undefined ? { boost: candidate.boost } : {}),
        ...(candidate.moveAngle !== undefined ? { moveAngle: candidate.moveAngle } : {}),
        ...(candidate.dt !== undefined ? { dt: candidate.dt } : {}),
      };
    } else if (
      candidate !== null &&
      typeof candidate === 'object' &&
      candidate.type === 'input' &&
      (typeof candidate.dx === 'number' || typeof candidate.dy === 'number')
    ) {
      const dx =
        typeof candidate.dx === 'number' && Number.isFinite(candidate.dx) ? candidate.dx : 0;
      const dy =
        typeof candidate.dy === 'number' && Number.isFinite(candidate.dy) ? candidate.dy : 0;
      const seq =
        typeof candidate.seq === 'number' && Number.isInteger(candidate.seq) && candidate.seq >= 0
          ? candidate.seq
          : conn.lastInputSeq + 1;
      msg = {
        type: 'input',
        seq,
        up: dy < 0,
        down: dy > 0,
        left: dx < 0,
        right: dx > 0,
        ...(typeof candidate.boost === 'boolean' ? { boost: candidate.boost } : {}),
      };
    } else {
      const validated = ClientMessageSchema.safeParse(parsedJson);
      if (!validated.success) {
        sendTo(conn.socket, {
          type: 'error',
          code: 'invalid_message',
          message: validated.error.issues[0]?.message || 'Invalid message schema',
        });
        return;
      }
      msg = validated.data;
    }

    if (msg.type === 'hello') {
      if (!conn.authenticated) {
        authenticateConnection(conn, msg.ticket, false, nowMs);
      } else {
        const verified = verifyTicket(msg.ticket, ticketSecret, nowMs);
        if (
          verified.ok &&
          verified.payload.siteId === siteId &&
          verified.payload.clientId === conn.clientId
        ) {
          if (
            !consumeTicketJti(
              consumedTicketIds,
              verified.payload.jti,
              verified.payload.exp,
              nowMs,
            )
          ) {
            sendTo(conn.socket, {
              type: 'error',
              code: 'REQUEUE_REQUIRED',
              message: 'Ticket has already been used; request a fresh ticket via /api/join.',
            });
            return;
          }
          const nameCheck = validateDisplayName(verified.payload.name, {
            allowBotPrefix: verified.payload.isBot,
          });
          if (nameCheck.ok) {
            conn.name = nameCheck.name;
            for (const c of clients) {
              if (c.authenticated && c.clientId === conn.clientId) {
                c.name = nameCheck.name;
              }
            }
            const session = world.players.get(conn.clientId);
            if (session) session.name = nameCheck.name;
            for (const v of world.vehicles) {
              if (
                v.controlledByClientId === conn.clientId ||
                v.ownerClientId === conn.clientId ||
                (conn.vid && v.id === conn.vid)
              ) {
                v.driver = nameCheck.name;
              }
            }
          }
          if (verified.payload.role !== 'spectator') {
            conn.ticketRole = 'driver';
            conn.ticketJti = verified.payload.jti ?? null;
            conn.evictedReason = null;
            conn.lastHumanActivityAt = nowMs;
            if (
              !hasActiveCommanderRun(conn.clientId) &&
              conn.role !== 'driver' &&
              countActiveDrivers(clients) < MAX_DRIVERS &&
              countClientDrivers(clients, conn.clientId) < MAX_DRIVERS_PER_CLIENT
            ) {
              const vehicle = spawnPlayerVehicle(world, {
                clientId: conn.clientId,
                name: conn.name,
                isBot: conn.isBot,
                ...(verified.payload.runMode
                  ? { runMode: verified.payload.runMode, mode: verified.payload.runMode }
                  : {}),
              });
              if (vehicle) {
                if (!vehicle.chassis) vehicle.chassis = 'counterbalance';
                if (!vehicle.cosmetics) vehicle.cosmetics = { ...DEFAULT_COSMETIC_LOADOUT };
                applyCarryOverToVehicle(conn, vehicle, verified.payload);
                conn.vid = vehicle.id;
                conn.role = 'driver';
                vehicle.playerOpaqueId = toPublicId(conn.clientId);
                if (!conn.isBot && !conn.externalAgent) {
                  await hydrateDriverCosmetics(conn, vehicle.id);
                }
              }
            }
          }
          if (verified.payload.runMode && !hasActiveCommanderRun(conn.clientId)) {
            setDriverRunMode(world, conn.clientId, verified.payload.runMode);
          }
        }
        sendTo(conn.socket, delta.buildWelcome(conn));
        broadcast(delta.buildPresenceMessage());
      }
      return;
    }

    if (!conn.authenticated) {
      // Leave cleanup to the socket 'close' handler (see frame-size path).
      sendTo(conn.socket, {
        type: 'error',
        code: 'unauthorized',
        message: 'Authenticate with a valid ticket before sending commands.',
      });
      conn.socket.close(4003, 'Unauthenticated');
      return;
    }

    const isPassiveFrame =
      msg.type === 'layers' ||
      msg.type === 'dispatchersCallPref' ||
      (msg.type === 'input' &&
        !(
          Boolean(
            msg.up ||
              msg.down ||
              msg.left ||
              msg.right ||
              msg.boost ||
              (typeof msg.moveAngle === 'number' && Number.isFinite(msg.moveAngle)),
          ) || rawHasMovement
        ));
    if (!conn.externalAgent && !isPassiveFrame) {
      ctx.lastHumanActiveAtMs = nowMs;
    }

    switch (msg.type) {
      case 'input': {
        conn.lastInputAtMs = nowMs;
        conn.lastInputSeq = msg.seq;
        const hasMoveAngle =
          typeof msg.moveAngle === 'number' && Number.isFinite(msg.moveAngle);
        const anyKeyPressed = Boolean(
          msg.up || msg.down || msg.left || msg.right || msg.boost || hasMoveAngle,
        );
        if (anyKeyPressed || rawHasMovement) {
          conn.lastHumanActivityAt = nowMs;
        }
        const v = conn.vid
          ? world.vehicles.find((x) => x.id === conn.vid && x.human)
          : null;
        if (v) {
          if (v.autopilot && anyKeyPressed) {
            setVehicleAutopilot(
              world,
              v,
              false,
              'Manual WASD override — Co-Pilot paused',
            );
          }
          if (!v.autopilot) {
            const movementPressed = Boolean(
              msg.up || msg.down || msg.left || msg.right || hasMoveAngle,
            );
            if (
              movementPressed &&
              !v.runFinished &&
              isTimedRun(v.runMode) &&
              v.runMode !== 'heat' &&
              v.runStartedAt === null
            ) {
              if (v.runEndsAt == null) {
                v.runStartedAt = world.t;
                v.runEndsAt = Math.round((world.t + BLITZ_DURATION_MIN) * 10) / 10;
              } else {
                v.runStartedAt = Math.max(0, v.runEndsAt - BLITZ_DURATION_MIN);
              }
              v.runGraceUntil = null;
            }
            const nextInput: Vehicle['input'] = {
              up: msg.up,
              down: msg.down,
              left: msg.left,
              right: msg.right,
              boost: Boolean(msg.boost),
              moveAngle: hasMoveAngle ? msg.moveAngle : null,
            };
            if (typeof msg.dt === 'number' && Number.isFinite(msg.dt)) {
              // Client-timed stream: `msg.dt` is how long the PREVIOUS input was held, as
              // measured by the client's own prediction. Apply exactly that slice now, so the
              // ack below is the pose the client reproduces (no re-timing to server ticks).
              // A wall-clock budget caps applied time so a client cannot speed-hack via dt.
              conn.subTickClient = true;
              const accrued =
                conn.streamBudgetAtMs === undefined
                  ? STREAM_BUDGET_START_MIN
                  : (conn.streamBudget ?? 0) +
                    Math.max(0, nowMs - conn.streamBudgetAtMs) * (TICK_MIN / SITE_TICK_MS);
              const budget = Math.min(STREAM_BUDGET_MAX_MIN, accrued);
              const sliceDt = Math.min(Math.max(0, msg.dt), budget);
              conn.streamBudget = budget - sliceDt;
              conn.streamBudgetAtMs = nowMs;
              applyClientInputSlice(world, v, { ...v.input }, sliceDt, nextInput);
            } else {
              v.input = nextInput;
            }
          }
        }
        const slip = v ? getVehicleSlipVel(v) : 0;
        const hasSlip = Boolean(v && Math.abs(slip) > 1e-3);
        const sway = v?.sway ?? 0;
        const swayVel = v?.swayVel ?? 0;
        const hasSway = Boolean(v && (Math.abs(sway) > 1e-4 || Math.abs(swayVel) > 1e-4));
        sendTo(conn.socket, {
          type: 'ack',
          seq: msg.seq,
          t: Math.round(world.t * 100) / 100,
          x: v ? Math.round(v.px * 10000) / 10000 : undefined,
          y: v ? Math.round(v.py * 10000) / 10000 : undefined,
          ...(hasSlip && v
            ? {
                vx: Math.round((Math.cos(v.angle) * v.speedNow - Math.sin(v.angle) * slip) * 10000) / 10000,
                vy: Math.round((Math.sin(v.angle) * v.speedNow + Math.cos(v.angle) * slip) * 10000) / 10000,
              }
            : {}),
          angle: v ? Math.round(v.angle * 10000) / 10000 : undefined,
          speedNow: v ? Math.round(v.speedNow * 10000) / 10000 : undefined,
          ...(hasSway
            ? {
                sway: Math.round(sway * 10000) / 10000,
                swayVel: Math.round(swayVel * 10000) / 10000,
              }
            : {}),
        });
        break;
      }

      case 'layers': {
        conn.trafficLayer = msg.traffic;
        if (msg.traffic) conn.lastHeatSentAtMs = undefined;
        break;
      }

      case 'interact': {
        conn.lastInputAtMs = nowMs;
        conn.lastHumanActivityAt = nowMs;
        if (conn.vid) {
          const acted = humanInteract(
            world,
            conn.vid,
            enableRackLiftMinigame && msg.forkHeight !== undefined
              ? { forkHeight: msg.forkHeight }
              : undefined,
          );
          if (acted) {
            delta.broadcastDelta(pendingEvents.splice(0), true, nowMs);
          }
        }
        break;
      }

      case 'takeWheel': {
        if (hasActiveCommanderRun(conn.clientId)) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_active',
            message:
              'Cannot claim a driver seat while commanding an active Shift Commander squad.',
          });
          return;
        }
        const requestedTarget = world.vehicles.find((x) => x.id === msg.vid);
        if (requestedTarget?.isCommanderSquad) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_squad_protected',
            message: `${requestedTarget.id} belongs to an active Shift Commander squad and cannot be driven manually.`,
          });
          return;
        }
        if (conn.ticketRole === 'spectator' || conn.evictedReason !== null) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'REQUEUE_REQUIRED',
            message:
              'Spectator or completed-run connections must join the driver queue via /api/join to claim a driver seat.',
          });
          return;
        }
        if (
          conn.role !== 'driver' &&
          (countActiveDrivers(clients) >= MAX_DRIVERS ||
            countClientDrivers(clients, conn.clientId) >= MAX_DRIVERS_PER_CLIENT)
        ) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'driver_cap_reached',
            message: 'Driver cap reached (max 32 per site, 2 per client).',
          });
          return;
        }
        const err = takeWheel(world, conn.clientId, conn.name, msg.vid);
        if (err) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'take_wheel_failed',
            message: err,
          });
          return;
        }
        const takenV = world.vehicles.find((x) => x.id === msg.vid);
        if (takenV) takenV.playerOpaqueId = toPublicId(conn.clientId);
        conn.vid = msg.vid;
        conn.role = 'driver';
        conn.lastInputAtMs = nowMs;
        conn.lastHumanActivityAt = nowMs;
        broadcast(delta.buildPresenceMessage());
        lifecycle.scheduleHeartbeatFlush();
        break;
      }

      case 'release': {
        releaseWheel(world, conn.clientId);
        const session = world.players.get(conn.clientId);
        conn.vid = session?.dedicatedVehicleId ?? null;
        conn.role = conn.vid ? 'driver' : 'spectator';
        broadcast(delta.buildPresenceMessage());
        lifecycle.scheduleHeartbeatFlush();
        break;
      }

      case 'manager': {
        conn.lastHumanActivityAt = nowMs;
        const res = governor.executeManagerOp(
          world,
          conn.clientId,
          msg.op,
          { x: msg.x, y: msg.y, dispatch: msg.dispatch },
          nowMs,
        );
        if (!res.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: res.code,
            message: res.message,
          });
        } else if (msg.op === 'dispatch') {
          const disp = msg.dispatch ?? {
            sourceZone: 'haz',
            targetBay: 'RET',
            priority: 'rush',
            mode: 'nearest',
            count: 2,
          };
          sendTo(conn.socket, {
            type: 'commandEcho',
            text: `Dispatch ${disp.sourceZone.toUpperCase()} → ${disp.targetBay}`,
            parsed: {
              action: 'dispatch',
              dispatch: disp,
              echo: res.message,
            },
            executed: true,
          });
        }
        break;
      }

      case 'keepCards': {
        conn.lastHumanActivityAt = nowMs;
        const err = keepCards(world, conn.clientId, msg.ids);
        if (err) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'keep_cards_failed',
            message: err,
          });
        }
        break;
      }

      case 'chooseOrder': {
        const gov = governor.tryChooseOrder(world, conn.clientId, nowMs);
        if (!gov.ok) {
          sendTo(conn.socket, { type: 'error', code: gov.code, message: gov.message });
          break;
        }
        conn.lastInputAtMs = nowMs;
        conn.lastHumanActivityAt = nowMs;
        const err = conn.vid
          ? chooseOrder(world, conn.vid, msg.orderId)
          : 'Take a vehicle before choosing an order.';
        if (err) {
          sendTo(conn.socket, { type: 'error', code: 'choose_order_failed', message: err });
        }
        break;
      }

      case 'dispatchersCallPref': {
        conn.dispatchersCallOptOut = !msg.enabled;
        break;
      }

      case 'setRunMode': {
        if (hasActiveCommanderRun(conn.clientId) && msg.mode !== 'commander') {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_active',
            message:
              'Cannot switch to a driving mode while commanding an active Shift Commander squad.',
          });
          break;
        }
        conn.lastHumanActivityAt = nowMs;
        const curV = conn.vid ? world.vehicles.find((x) => x.id === conn.vid && x.human) : null;
        if (curV) {
          rememberDailyRun(conn.clientId, curV, nowMs);
          if (curV.heatRoomCode && msg.mode !== 'heat') {
            leaveHeatRoom(world, toPublicId(conn.clientId), curV);
          }
        }
        setDriverRunMode(world, conn.clientId, msg.mode);
        conn.runMode = msg.mode;
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'setChassis': {
        const parsed = SetChassisMessageSchema.safeParse(msg);
        if (!parsed.success) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'invalid_message',
            message: parsed.error.issues[0]?.message || 'Invalid forklift chassis.',
          });
          break;
        }
        const v =
          conn.role === 'driver' && conn.vid
            ? world.vehicles.find((x) => x.id === conn.vid && x.human)
            : null;
        if (!v || conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'no_active_vehicle',
            message: 'Only active human drivers can change forklift chassis.',
          });
          break;
        }
        const runMode = v.runMode ?? 'blitz';
        const lockedMidBlitz =
          isTimedRun(runMode) && (v.runStartedAt !== null || Boolean(v.runFinished));
        if (lockedMidBlitz) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'chassis_locked_mid_run',
            message:
              'Forklift chassis can only be changed before the Blitz clock starts or in Free Range.',
          });
          break;
        }
        const prevChassisAt = lastChassisAtMs.get(conn.clientId);
        if (prevChassisAt !== undefined && nowMs - prevChassisAt < CHASSIS_COOLDOWN_MS) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'rate_limited',
            message: 'Chassis change cooldown active (1 change per second).',
          });
          break;
        }
        pruneCooldownMap(lastChassisAtMs, nowMs, CHASSIS_COOLDOWN_MS);
        lastChassisAtMs.set(conn.clientId, nowMs);
        // No-op when chassis & aligned vehicleType already match: avoid event spam & broadcast.
        if (
          v.chassis === parsed.data.chassis &&
          v.type === CHASSIS_SPECS[parsed.data.chassis].vehicleType
        ) {
          conn.lastHumanActivityAt = nowMs;
          break;
        }
        const chassisErr = setDriverChassis(world, v, parsed.data.chassis);
        if (chassisErr) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'chassis_change_refused',
            message: chassisErr,
          });
          break;
        }
        conn.lastHumanActivityAt = nowMs;
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'setCosmetics': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'cosmetics_human_only',
            message: 'Cosmetics are only available to human drivers.',
          });
          break;
        }
        const parsed = SetCosmeticsMessageSchema.safeParse(msg);
        if (!parsed.success) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'invalid_message',
            message: parsed.error.issues[0]?.message || 'Invalid cosmetics loadout.',
          });
          break;
        }
        const prevCosmeticsAt = lastCosmeticsAtMs.get(conn.clientId);
        if (prevCosmeticsAt !== undefined && nowMs - prevCosmeticsAt < COSMETICS_COOLDOWN_MS) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'rate_limited',
            message: 'Cosmetics update cooldown active (1 change per second).',
          });
          break;
        }
        pruneCooldownMap(lastCosmeticsAtMs, nowMs, COSMETICS_COOLDOWN_MS);
        lastCosmeticsAtMs.set(conn.clientId, nowMs);
        conn.lastHumanActivityAt = nowMs;
        const v = conn.vid
          ? world.vehicles.find((x) => x.id === conn.vid && x.human)
          : world.vehicles.find(
              (x) =>
                x.human &&
                (x.ownerClientId === conn.clientId || x.controlledByClientId === conn.clientId),
            );
        if (v?.cosmetics && cosmeticLoadoutsEqual(v.cosmetics, parsed.data.cosmetics)) {
          conn.cosmeticsSetByClient = true;
          break;
        }
        let profile;
        try {
          profile = await persistence.getPlayerStats(conn.clientId);
        } catch (err) {
          logAsyncError(siteId, 'cosmetics unlock check', err);
          sendTo(conn.socket, {
            type: 'error',
            code: 'cosmetics_unavailable',
            message: 'Could not verify unlocked cosmetics right now.',
          });
          break;
        }
        const { loadout } = validateAndSanitizeCosmetics(parsed.data.cosmetics, profile);
        conn.cosmeticsSetByClient = true;
        if (v?.cosmetics && cosmeticLoadoutsEqual(v.cosmetics, loadout)) {
          break;
        }
        if (v) {
          v.cosmetics = loadout;
        }
        void persistEquippedCosmetics(persistence, conn.clientId, loadout, {
          name: conn.name,
          siteId,
          nowMs,
        }).catch((err) => logAsyncError(siteId, 'cosmetics persist', err));
        if (v) {
          delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        }
        break;
      }

      case 'honk': {
        const parsed = HonkMessageSchema.safeParse(msg);
        if (!parsed.success) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'invalid_message',
            message: 'Invalid honk message.',
          });
          break;
        }
        const v =
          conn.role === 'driver' && conn.vid
            ? world.vehicles.find((x) => x.id === conn.vid && x.human)
            : null;
        if (!v) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'no_active_vehicle',
            message: 'Take the wheel of a vehicle before honking.',
          });
          break;
        }
        const prevHonk = lastHonkAtMs.get(conn.clientId);
        if (prevHonk !== undefined && nowMs - prevHonk < HONK_COOLDOWN_MS) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'rate_limited',
            message: 'Horn cooldown active (1 honk per 2 seconds).',
          });
          break;
        }
        if (lastHonkAtMs.size > 1000) {
          for (const [cid, ts] of lastHonkAtMs.entries()) {
            if (nowMs - ts >= HONK_COOLDOWN_MS) lastHonkAtMs.delete(cid);
          }
        }
        lastHonkAtMs.set(conn.clientId, nowMs);
        conn.lastHumanActivityAt = nowMs;
        v.honkAt = world.t;
        const horn = v.cosmetics?.horn ?? DEFAULT_COSMETIC_LOADOUT.horn;
        const honkEvent: SimEvent = {
          t: world.t,
          type: 'honk',
          kind: 'honk',
          text: `${v.driver || v.id} honked (${horn})`,
          vid: v.id,
          horn,
        };
        world.events.push(honkEvent);
        if (world.events.length > 300) world.events.shift();
        for (const fn of world.listeners) fn(honkEvent);
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'acceptRelocation': {
        if (conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message:
              'External agents cannot relocate shards directly; request a new seat via POST /api/agents/join.',
          });
          return;
        }
        const toSite = msg.toSite ?? msg.targetSite;
        if (!toSite || toSite === siteId) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'same_site',
            message: `Already connected to ${siteId}.`,
          });
          break;
        }
        const v = conn.vid
          ? world.vehicles.find((x) => x.id === conn.vid)
          : world.vehicles.find(
              (x) =>
                x.ownerClientId === conn.clientId ||
                x.controlledByClientId === conn.clientId,
            );
        const carryPts = Math.round(v ? v.sPts : 0);
        const carryDeliveries = v ? v.deliveries : 0;
        const carryStreak = v ? (v.streak ?? 0) : 0;
        const hand = world.cards[conn.clientId];
        const carryCards: string[] = [];
        if (hand?.cards) {
          for (const c of hand.cards) {
            if (c.status !== 'active' && c.status !== 'done') continue;
            carryCards.push(c.status === 'done' ? `done:${c.title}` : c.title);
          }
        }

        if (v) {
          await lifecycle.persistVehicleStats(
            conn.clientId,
            conn.name,
            conn.isBot,
            v,
            RELOCATION_BONUS_PTS,
            nowMs,
            conn.externalAgent ? { externalAgent: true, agentModel: conn.agentModel } : undefined,
          );
        }

        const relocationExp = nowMs + 60_000;
        const ticket = signTicket(
          {
            clientId: conn.clientId,
            name: conn.name,
            siteId: toSite,
            exp: relocationExp,
            isBot: conn.isBot,
            ...(conn.externalAgent ? { externalAgent: true } : {}),
            ...(conn.agentModel ? { agentModel: conn.agentModel } : {}),
            runMode: 'freerange',
            carryPts,
            carryDeliveries,
            carryStreak,
            carryCards,
            relocationBonus: RELOCATION_BONUS_PTS,
          },
          ticketSecret,
        );

        removePlayerVehicle(world, conn.clientId);
        leaveHeatRoom(world, toPublicId(conn.clientId), v ?? undefined);
        cleanupCommanderRun(world, conn.clientId);
        for (const c of clients) {
          if (c.authenticated && c.clientId === conn.clientId) {
            c.vid = null;
            c.role = 'spectator';
          }
        }

        sendTo(conn.socket, {
          type: 'relocateShard',
          toSite,
          siteId: toSite,
          wsUrl: `/ws?site=${toSite}`,
          ticket,
          expiresAt: relocationExp,
          bonusPts: RELOCATION_BONUS_PTS,
        });
        broadcast(delta.buildPresenceMessage());
        lifecycle.scheduleHeartbeatFlush();
        break;
      }

      case 'voteDifficulty': {
        const res = governor.executeVoteDifficulty(
          world,
          conn.clientId,
          msg.level,
          nowMs,
        );
        if (!res.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: res.code,
            message: res.message,
          });
        }
        break;
      }

      case 'nlCommand': {
        if (conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_llm_disabled',
            message:
              'External agents must run their own model; server-side LLM commands are disabled.',
          });
          return;
        }
        if (conn.role !== 'driver') {
          // Dispatcher orders spend shared Gemini budget and mutate the floor;
          // spectators must not be able to issue them.
          sendTo(conn.socket, {
            type: 'error',
            code: 'spectator_forbidden',
            message: 'Spectators cannot issue dispatcher orders. Join the driver queue to play.',
          });
          return;
        }
        conn.lastHumanActivityAt = nowMs;
        const res = await nlPipeline.executeNlCommand({
          world,
          clientId: conn.clientId,
          ip: conn.ip,
          rawText: msg.text,
          nowMs,
        });
        sendTo(conn.socket, res.echo);
        if (res.a2ui) {
          sendTo(conn.socket, res.a2ui);
        }
        broadcast(
          brainScheduler.getBrainHealthMessage(
            nowMs,
            nlPipeline.getArmorBlocks1h(nowMs),
          ),
        );
        break;
      }

      case 'agentCommand': {
        if (conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_llm_disabled',
            message:
              'External agents must drive directly using the SDK; server-side Co-Pilot and autopilot commands are disabled.',
          });
          return;
        }
        conn.lastInputAtMs = nowMs;
        conn.lastHumanActivityAt = nowMs;
        let v: Vehicle | undefined;
        if (msg.vid) {
          const candidateVehicle = world.vehicles.find((x) => x.id === msg.vid);
          if (!candidateVehicle) {
            sendTo(conn.socket, {
              type: 'error',
              code: 'vehicle_not_found',
              message: `Vehicle ${msg.vid} not found.`,
            });
            return;
          }
          const isOwnedOrControlled =
            candidateVehicle.ownerClientId === conn.clientId ||
            candidateVehicle.controlledByClientId === conn.clientId ||
            conn.vid === candidateVehicle.id;
          if (!isOwnedOrControlled) {
            if (conn.ticketRole === 'spectator' || conn.evictedReason !== null) {
              sendTo(conn.socket, {
                type: 'error',
                code: 'REQUEUE_REQUIRED',
                message:
                  'Spectator or completed-run connections must join the driver queue via /api/join to claim a driver seat.',
              });
              return;
            }
            if (!candidateVehicle.human && !candidateVehicle.isPlayerVehicle) {
              const err = takeWheel(world, conn.clientId, conn.name, candidateVehicle.id);
              if (err) {
                sendTo(conn.socket, {
                  type: 'error',
                  code: 'take_wheel_failed',
                  message: err,
                });
                return;
              }
              conn.vid = candidateVehicle.id;
              conn.role = 'driver';
              broadcast(delta.buildPresenceMessage());
            } else {
              sendTo(conn.socket, {
                type: 'error',
                code: 'not_your_vehicle',
                message: `Vehicle ${candidateVehicle.id} is controlled by another driver.`,
              });
              return;
            }
          }
          v = candidateVehicle;
        } else {
          const session = world.players.get(conn.clientId);
          const targetId = conn.vid ?? session?.dedicatedVehicleId ?? null;
          v = targetId
            ? world.vehicles.find((x) => x.id === targetId)
            : world.vehicles.find(
                (x) =>
                  x.ownerClientId === conn.clientId ||
                  x.controlledByClientId === conn.clientId,
              );
        }

        if (!v) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'no_active_vehicle',
            message: 'Take the wheel of a vehicle before sending Co-Pilot commands.',
          });
          return;
        }

        // Natural-language Co-Pilot instruction routed through 7-layer Prompt Armor + Gemini 3.5 Flash-Lite
        if (msg.text && msg.text.trim().length > 0) {
          if (conn.externalAgent) {
            sendTo(conn.socket, {
              type: 'error',
              code: 'external_agent_llm_disabled',
              message:
                'External agents must run their own model; server-side LLM commands are disabled.',
            });
            return;
          }
          const res = await nlPipeline.executeAgentCommand({
            world,
            vehicle: v,
            clientId: conn.clientId,
            ip: conn.ip,
            rawText: msg.text,
            nowMs,
          });
          // The pipeline awaited Gemini/Model Armor; the vehicle may have been
          // removed, replaced, or handed to another driver meanwhile. Re-resolve
          // the live vehicle and re-check ownership before mutating anything.
          const targetVid = v.id;
          const live = world.vehicles.find((x) => x.id === targetVid);
          const stillOwned =
            live !== undefined &&
            (live.ownerClientId === conn.clientId ||
              live.controlledByClientId === conn.clientId ||
              conn.vid === live.id);
          if (res.ok && res.executed && (!live || !stillOwned)) {
            sendTo(conn.socket, {
              type: 'error',
              code: 'vehicle_changed',
              message: `Vehicle ${targetVid} changed while the Co-Pilot command was processing; the command was not applied.`,
            });
            res.echo.executed = false;
            sendTo(conn.socket, res.echo);
            break;
          }
          if (live) v = live;
          if (res.ok && res.executed) {
            if (res.directive) {
              applyAgentDirective(world, v, res.directive);
            }
            if (res.mode === 'manual') {
              setVehicleAutopilot(
                world,
                v,
                false,
                res.message || 'Manual WASD control engaged',
              );
            } else if (res.mode === 'autopilot' && !res.directive) {
              setVehicleAutopilot(
                world,
                v,
                true,
                res.message || 'Co-Pilot autopilot engaged',
              );
            }
            res.echo.directive = v.directive ?? res.directive;
          }
          sendTo(conn.socket, res.echo);
          delta.broadcastDelta(pendingEvents.splice(0), true, nowMs);
          broadcast(
            brainScheduler.getBrainHealthMessage(
              nowMs,
              nlPipeline.getArmorBlocks1h(nowMs),
            ),
          );
          break;
        }

        // Structured Agent Designer directive update and/or mode toggle
        if (msg.directive) {
          const applied = applyAgentDirective(world, v, msg.directive);
          if (msg.mode === 'manual') {
            setVehicleAutopilot(world, v, false, 'Manual WASD control engaged');
          }
          sendTo(conn.socket, {
            type: 'commandEcho',
            text:
              applied?.summary ||
              `Agent Designer [${v.id}]: ${v.strategy}${applied?.priority ? ` · ${applied.priority}` : ''}`,
            parsed: {
              action: msg.mode === 'manual' ? 'manual' : 'apply',
              vid: v.id,
              autopilot: Boolean(v.autopilot),
              echo: v.msg || `Applied Agent Designer config to ${v.id}`,
            },
            executed: true,
            directive: applied ?? undefined,
          });
          delta.broadcastDelta(pendingEvents.splice(0), true, nowMs);
          break;
        }

        if (msg.mode) {
          const enable = msg.mode === 'autopilot';
          setVehicleAutopilot(world, v, enable);
          sendTo(conn.socket, {
            type: 'commandEcho',
            text: enable
              ? `Co-Pilot Autopilot ON (${v.id})`
              : `Manual WASD Control (${v.id})`,
            parsed: {
              action: msg.mode,
              vid: v.id,
              autopilot: Boolean(v.autopilot),
              echo:
                v.msg ||
                (enable
                  ? `Co-Pilot engaged on ${v.id}`
                  : `Manual control engaged on ${v.id}`),
            },
            executed: true,
            directive: v.directive ?? undefined,
          });
          delta.broadcastDelta(pendingEvents.splice(0), true, nowMs);
          break;
        }

        break;
      }

      case 'a2uiAction': {
        const dcIdx = parseDispatchersCallActionId(msg.actionId);
        if (
          dcIdx !== null ||
          (msg.actionId === 'dismiss' && dispatchersCall.isActive(msg.screenId))
        ) {
          // Dispatcher's Call pick: execute the server-stored option (client dispatch ignored).
          // Dismissing the minigame card is a no-pick; the sim deadline resolves it.
          if (dcIdx === null) break;
          const v = conn.vid ? world.vehicles.find((x) => x.id === conn.vid) : undefined;
          const out = v
            ? dispatchersCall.handlePick(world, v, msg.screenId, dcIdx)
            : ({ ok: false, error: 'no_challenge' } as const);
          if (out.ok) {
            sendTo(conn.socket, out.reveal);
          } else {
            sendTo(conn.socket, {
              type: 'commandEcho',
              text: "Dispatcher's Call",
              parsed: { action: 'dispatch', echo: `Pick rejected: ${out.error}` },
              executed: false,
              reason: out.error,
            });
          }
          break;
        }
        if (msg.actionId === 'dismiss') {
          break;
        }
        if (msg.dispatch) {
          const res = governor.tryDispatch(
            world,
            conn.clientId,
            msg.dispatch,
            nowMs,
          );
          sendTo(conn.socket, {
            type: 'commandEcho',
            text: `A2UI Dispatch ${msg.dispatch.sourceZone.toUpperCase()} → ${msg.dispatch.targetBay}`,
            parsed: {
              action: 'dispatch',
              dispatch: msg.dispatch,
              echo: res.message,
            },
            executed: res.ok,
            reason: res.ok ? undefined : res.code,
          });
          break;
        }
        if (msg.managerOp) {
          const res = governor.executeManagerOp(
            world,
            conn.clientId,
            msg.managerOp,
            { dispatch: msg.dispatch },
            nowMs,
          );
          sendTo(conn.socket, {
            type: 'commandEcho',
            text: `A2UI ${msg.managerOp.toUpperCase()}`,
            parsed: {
              action: msg.managerOp as
                | 'rush'
                | 'reroute'
                | 'hold'
                | 'vip'
                | 'expand'
                | 'dispatch',
              echo: res.message,
            },
            executed: res.ok,
            reason: res.ok ? undefined : res.code,
          });
          break;
        }
        const screen = buildA2uiScreen(world, governor, conn.clientId, { nowMs });
        const matchedPreset = screen.presets.find((p) => p.id === msg.actionId);
        if (matchedPreset?.dispatch) {
          const res = governor.tryDispatch(
            world,
            conn.clientId,
            matchedPreset.dispatch,
            nowMs,
          );
          sendTo(conn.socket, {
            type: 'commandEcho',
            text: `A2UI ${matchedPreset.label}`,
            parsed: {
              action: 'dispatch',
              dispatch: matchedPreset.dispatch,
              echo: res.message,
            },
            executed: res.ok,
            reason: res.ok ? undefined : res.code,
          });
          break;
        }
        sendTo(conn.socket, screen);
        break;
      }

      case 'transferSite': {
        if (conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message:
              'External agents cannot transfer shards directly; request a new seat via POST /api/agents/join.',
          });
          return;
        }
        leaveHeatRoom(world, toPublicId(conn.clientId));
        cleanupCommanderRun(world, conn.clientId);
        removePlayerVehicle(world, conn.clientId);
        for (const c of clients) {
          if (c.authenticated && c.clientId === conn.clientId) {
            c.vid = null;
            c.role = 'spectator';
          }
        }
        broadcast(delta.buildPresenceMessage());
        lifecycle.scheduleHeartbeatFlush();
        break;
      }

      case 'startCoopWave': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message: 'Co-Op Shift Quota Waves are available to human drivers only.',
          });
          break;
        }
        if (!checkWave2RateLimit(conn, 'startCoopWave', nowMs)) break;
        if (hasActiveCommanderRun(conn.clientId)) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_active',
            message:
              'Cannot start Co-Op Waves while commanding an active Shift Commander squad.',
          });
          break;
        }
        conn.lastHumanActivityAt = nowMs;
        if (world.phase === 'break' || world.phase === 'winding_down') {
          setPhase(world, 'running');
          ctx.lastBroadcastPhase = world.phase;
        }
        const v = conn.vid
          ? world.vehicles.find((x) => x.id === conn.vid && x.human)
          : world.vehicles.find(
              (x) =>
                x.human &&
                (x.ownerClientId === conn.clientId || x.controlledByClientId === conn.clientId),
            );
        if (v) {
          if (v.heatRoomCode) leaveHeatRoom(world, toPublicId(conn.clientId), v);
          if (v.runMode !== 'coop' || v.runFinished) {
            setDriverRunMode(world, v, 'coop');
          }
          conn.runMode = 'coop';
        }
        if (!world.coopWave || !world.coopWave.active) {
          startCoopWave(world, 1);
        }
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'voteCoopPerk': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message: 'Only human players can vote on Co-Op perks.',
          });
          break;
        }
        if (!checkWave2RateLimit(conn, 'voteCoopPerk', nowMs)) break;
        conn.lastHumanActivityAt = nowMs;
        const voted = voteCoopPerk(world, toPublicId(conn.clientId), msg.mutator);
        if (!voted.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: voted.reason || 'vote_coop_perk_failed',
            message:
              voted.reason === 'not_in_intermission'
                ? 'Perk voting is only open during Co-Op intermission.'
                : voted.reason === 'coop_inactive'
                  ? 'No active Co-Op wave on this shard.'
                  : 'That perk is not in the current Co-Op vote options.',
          });
          break;
        }
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'joinHeatRoom': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message: 'Blitz Heats are available to human drivers only.',
          });
          break;
        }
        if (!checkWave2RateLimit(conn, 'joinHeatRoom', nowMs)) break;
        if (hasActiveCommanderRun(conn.clientId)) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_active',
            message:
              'Cannot join a Blitz Heat room while commanding an active Shift Commander squad.',
          });
          break;
        }
        const normCode = normalizeHeatRoomCode(msg.roomCode);
        if (!HeatRoomCodeSchema.safeParse(normCode).success || !/^[A-Z0-9_-]{4,12}$/.test(normCode)) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'invalid_room_code',
            message: 'Room code must be 4–12 uppercase letters or digits.',
          });
          break;
        }
        const v =
          conn.role === 'driver' && conn.vid
            ? world.vehicles.find((x) => x.id === conn.vid && x.human)
            : null;
        if (!v) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'no_active_vehicle',
            message: 'You need an active driver seat to join a Blitz Heat room.',
          });
          break;
        }
        conn.lastHumanActivityAt = nowMs;
        v.playerOpaqueId = toPublicId(conn.clientId);
        world.wallMs = nowMs;
        const res = createOrJoinHeatRoom(world, {
          roomCode: normCode,
          publicId: toPublicId(conn.clientId),
          name: conn.name,
          isPublic: isPublicHeatCode(normCode),
          vehicle: v,
        });
        if (!res.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: res.reason || 'join_heat_failed',
            message:
              res.reason === 'room_full'
                ? `Heat room ${normCode} is full.`
                : res.reason === 'heat_already_started'
                  ? `Heat room ${normCode} is already underway.`
                  : `Could not join Heat room ${normCode}.`,
          });
          break;
        }
        v.runMode = 'heat';
        conn.runMode = 'heat';
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'leaveHeatRoom': {
        if (!checkWave2RateLimit(conn, 'leaveHeatRoom', nowMs)) break;
        conn.lastHumanActivityAt = nowMs;
        const v = conn.vid
          ? world.vehicles.find((x) => x.id === conn.vid && x.human)
          : world.vehicles.find(
              (x) =>
                x.human &&
                (x.ownerClientId === conn.clientId || x.controlledByClientId === conn.clientId),
            );
        leaveHeatRoom(world, toPublicId(conn.clientId), v ?? undefined);
        if (v && v.runMode === 'heat' && !v.runFinished && v.runStartedAt === null) {
          v.runMode = 'blitz';
          conn.runMode = 'blitz';
        }
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'startHeatRoom': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message: 'Only human room hosts can start a Blitz Heat.',
          });
          break;
        }
        if (!checkWave2RateLimit(conn, 'startHeatRoom', nowMs)) break;
        conn.lastHumanActivityAt = nowMs;
        const normCode = normalizeHeatRoomCode(msg.roomCode);
        const res = startHeatRoom(world, normCode, toPublicId(conn.clientId));
        if (!res.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: res.reason || 'start_heat_failed',
            message:
              res.reason === 'not_host'
                ? 'Only the room host can start this Blitz Heat.'
                : res.reason === 'room_not_found'
                  ? `Heat room ${normCode} was not found.`
                  : res.reason === 'not_in_lobby'
                    ? `Heat room ${normCode} has already started.`
                    : `Could not start Heat room ${normCode}.`,
          });
          break;
        }
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'startCommanderRun': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message: 'Shift Commander Mode is available to human players only.',
          });
          break;
        }
        if (!checkWave2RateLimit(conn, 'startCommanderRun', nowMs)) break;
        conn.lastHumanActivityAt = nowMs;

        const existingRun = getCommanderRun(world, conn.clientId);
        if (existingRun && existingRun.active && !existingRun.finished) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_already_active',
            message: 'You already have an active Shift Commander squad on this site.',
          });
          break;
        }
        if (countActiveCommanderRuns(world) >= MAX_ACTIVE_COMMANDERS_PER_SITE) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_limit_reached',
            message: `Maximum active Shift Commanders (${MAX_ACTIVE_COMMANDERS_PER_SITE}) reached on this site.`,
          });
          break;
        }

        // Release personal driver seat so Shift Commander squads never double-dip human driver slots.
        const currentV = conn.vid
          ? world.vehicles.find((x) => x.id === conn.vid && x.human)
          : world.vehicles.find(
              (x) =>
                x.human &&
                (x.ownerClientId === conn.clientId || x.controlledByClientId === conn.clientId),
            );
        let releasedSeat = false;
        if (currentV) {
          if (currentV.heatRoomCode) {
            leaveHeatRoom(world, toPublicId(conn.clientId), currentV);
          }
          rememberDailyRun(conn.clientId, currentV, nowMs);
          if (currentV.sPts > 0 || currentV.deliveries > 0) {
            void lifecycle.persistVehicleStats(
              conn.clientId,
              conn.name,
              conn.isBot,
              currentV,
              0,
              nowMs,
            );
          }
          if (currentV.isPlayerVehicle) {
            removePlayerVehicle(world, conn.clientId);
          } else {
            release(world, currentV.id);
          }
          runMasteryTracker.clear(currentV.id);
          releasedSeat = true;
        }
        for (const c of clients) {
          if (c.authenticated && c.clientId === conn.clientId) {
            if (c.vid !== null || c.role !== 'spectator') releasedSeat = true;
            c.vid = null;
            c.role = 'spectator';
            c.runMode = 'commander';
          }
        }

        if (world.phase === 'break' || world.phase === 'winding_down') {
          setPhase(world, 'running');
          ctx.lastBroadcastPhase = world.phase;
        }

        const started = startCommanderRun(world, {
          commanderId: conn.clientId,
          commanderPublicId: toPublicId(conn.clientId),
          commanderName: conn.name,
          trucks: msg.trucks,
        });
        if (!started.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_start_failed',
            message: started.error,
          });
          if (releasedSeat) {
            broadcast(delta.buildPresenceMessage());
            lifecycle.scheduleHeartbeatFlush();
          }
          break;
        }

        if (releasedSeat) {
          broadcast(delta.buildPresenceMessage());
        }
        lifecycle.scheduleHeartbeatFlush();
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'commanderOrder': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message: 'Shift Commander orders are available to human commanders only.',
          });
          break;
        }
        if (!checkWave2RateLimit(conn, 'commanderOrder', nowMs)) break;
        conn.lastHumanActivityAt = nowMs;
        const ordered = issueCommanderOrder(world, conn.clientId, msg.vid, msg.directive);
        if (!ordered.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'commander_order_failed',
            message: ordered.error,
          });
          break;
        }
        sendTo(conn.socket, {
          type: 'commandEcho',
          text: ordered.directive.summary || `Commander order applied to ${ordered.vid}`,
          parsed: {
            action: 'commanderOrder',
            vid: ordered.vid,
            echo: ordered.directive.summary || `Updated ${ordered.vid}`,
          },
          executed: true,
          directive: ordered.directive,
        });
        delta.broadcastDelta(pendingEvents.splice(0), false, nowMs);
        break;
      }

      case 'submitDailyGhost': {
        if (conn.isBot || conn.externalAgent) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'external_agent_forbidden',
            message: 'Daily Shift ghost submissions are available to human drivers only.',
          });
          break;
        }
        if (!checkWave2RateLimit(conn, 'submitDailyGhost', nowMs)) break;
        conn.lastHumanActivityAt = nowMs;

        // Match against caller's live or recently finished Daily Shift run for `msg.dayKey`.
        const liveV = conn.vid
          ? world.vehicles.find((x) => x.id === conn.vid && x.human && !x.isBot)
          : world.vehicles.find(
              (x) =>
                x.human &&
                !x.isBot &&
                (x.ownerClientId === conn.clientId || x.controlledByClientId === conn.clientId),
            );
        let runPts: number | null = null;
        let runDeliveries = 0;
        if (liveV && liveV.runMode === 'daily' && liveV.dailyKey === msg.dayKey) {
          runPts = Math.max(0, Math.round(liveV.runPts ?? liveV.sPts ?? 0));
          runDeliveries = Math.max(0, Math.floor(liveV.runDeliveries ?? 0));
        } else {
          const recent = recentDailyRuns.get(conn.clientId);
          if (
            recent &&
            recent.dayKey === msg.dayKey &&
            nowMs - recent.finishedAtMs <= RECENT_DAILY_RUN_TTL_MS
          ) {
            runPts = recent.pts;
            runDeliveries = recent.deliveries;
          }
        }
        if (runPts === null) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'invalid_daily_run',
            message: `No active or recent Daily Shift run matches dayKey ${msg.dayKey}.`,
          });
          break;
        }

        const trackVerdict = validateGhostPayload(msg.track);
        if (!trackVerdict.ok) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'invalid_ghost_track',
            message: `Daily ghost track rejected (${trackVerdict.reason}).`,
          });
          break;
        }

        if (!persistence.saveDailyGhostTrack) {
          sendTo(conn.socket, {
            type: 'error',
            code: 'daily_ghost_unavailable',
            message: 'Daily ghost persistence is unavailable on this shard.',
          });
          break;
        }

        try {
          const result = await persistence.saveDailyGhostTrack(msg.dayKey, conn.clientId, {
            publicId: toPublicId(conn.clientId),
            name: dailyBoardName(conn.name),
            pts: runPts,
            deliveries: runDeliveries,
            track: msg.track,
            updatedAt: nowMs,
          });
          sendTo(conn.socket, {
            type: 'commandEcho',
            text: result.saved ? `Daily ghost saved (${msg.dayKey})` : `Daily ghost recorded (${msg.dayKey})`,
            parsed: {
              action: 'submitDailyGhost',
              dayKey: msg.dayKey,
              saved: result.saved,
              score: runPts,
            },
            executed: true,
          });
        } catch (err) {
          logAsyncError(siteId, 'daily ghost persist', err);
          sendTo(conn.socket, {
            type: 'error',
            code: 'daily_ghost_unavailable',
            message: 'Failed to persist Daily ghost track.',
          });
        }
        break;
      }
    }
  }

  function attach(): void {
    wss.on('connection', (socket: WebSocket, req) => {
      if (clients.size >= MAX_SOCKETS) {
        sendTo(socket, {
          type: 'error',
          code: 'site_full',
          message: `Site ${siteId} has reached the maximum of ${MAX_SOCKETS} connections.`,
        });
        socket.close(4008, 'Site full');
        return;
      }

      const url = new URL(req.url || '/ws', 'http://localhost');
      const ticketFromQuery = url.searchParams.get('ticket');
      const spectateOnly = url.searchParams.get('spectate') === '1';
      const clientIp = resolveClientIp(req, siteId, ticketSecret, url);

      const conn: ConnectedClient = {
        socket,
        authenticated: false,
        clientId: '',
        playerId: '',
        name: '',
        ip: clientIp,
        isBot: false,
        externalAgent: false,
        vid: null,
        role: 'spectator',
        ticketRole: 'spectator',
        ticketJti: null,
        evictedReason: null,
        lastHumanActivityAt: Date.now(),
        connectedAtMs: Date.now(),
        lastInputAtMs: Date.now(),
        lastInputSeq: 0,
        missedPongs: 0,
      };
      clients.add(conn);

      socket.on('pong', () => {
        conn.missedPongs = 0;
      });

      if (ticketFromQuery) {
        const ok = authenticateConnection(
          conn,
          ticketFromQuery,
          spectateOnly,
          Date.now(),
        );
        if (!ok) {
          clients.delete(conn);
          return;
        }
      } else {
        conn.authTimer = setTimeout(() => {
          if (!conn.authenticated) {
            sendTo(socket, {
              type: 'error',
              code: 'auth_timeout',
              message: 'Authentication timed out waiting for hello ticket.',
            });
            socket.close(4003, 'Auth timeout');
          }
        }, 5_000);
        conn.authTimer.unref?.();
      }

      socket.on('message', (data) => {
        conn.missedPongs = 0;
        handleClientMessage(conn, data).catch((err: unknown) => {
          logAsyncError(siteId, 'message handler', err);
          sendTo(conn.socket, {
            type: 'error',
            code: 'internal_error',
            message: 'Server failed to process that message.',
          });
        });
      });

      socket.on('error', (err) => {
        // ws only emits 'error' for protocol violations (e.g. a frame above maxPayload); it has
        // already started closing and stopped reading, so drop the TCP socket promptly instead
        // of waiting out the 30s closing-handshake timeout. 'close' then frees the vehicle.
        logAsyncError(siteId, 'socket', err);
        setTimeout(() => socket.terminate(), 1_000).unref?.();
      });

      socket.on('close', () => {
        if (conn.authTimer) {
          clearTimeout(conn.authTimer);
        }
        const wasTracked = clients.delete(conn);
        if (!wasTracked) return;
        if (conn.authenticated && conn.clientId) {
          // Only keep the vehicle if another *driver* socket for this client
          // still holds it; a remaining spectator-only tab must not pin a ghost.
          const stillDriving = Array.from(clients).some(
            (c) =>
              c.authenticated &&
              c.clientId === conn.clientId &&
              c.role === 'driver' &&
              c.vid,
          );
          const stillConnected = Array.from(clients).some(
            (c) => c.authenticated && c.clientId === conn.clientId,
          );
          let wave2Cleaned = false;
          if (!stillDriving) {
            const v = world.vehicles.find(
              (x) =>
                x.ownerClientId === conn.clientId ||
                x.controlledByClientId === conn.clientId,
            );
            if (v) {
              rememberDailyRun(conn.clientId, v, Date.now());
              if (leaveHeatRoom(world, toPublicId(conn.clientId), v).ok) {
                wave2Cleaned = true;
              }
            }
            if (v && (v.sPts > 0 || v.deliveries > 0)) {
              void lifecycle.persistVehicleStats(
                conn.clientId,
                conn.name,
                conn.isBot,
                v,
                0,
                Date.now(),
                conn.externalAgent
                  ? { externalAgent: true, agentModel: conn.agentModel }
                  : undefined,
              );
            }
            removePlayerVehicle(world, conn.clientId);
            if (v) {
              runMasteryTracker.clear(v.id);
            }
            if (conn.externalAgent) {
              recentExternalDisconnects.set(conn.clientId, Date.now());
            }
          }
          if (!stillConnected) {
            if (leaveHeatRoom(world, toPublicId(conn.clientId)).ok) {
              wave2Cleaned = true;
            }
            if (cleanupCommanderRun(world, conn.clientId)) {
              wave2Cleaned = true;
            }
          }
          if (wave2Cleaned) {
            delta.broadcastDelta(pendingEvents.splice(0), false, Date.now());
          }
          broadcast(delta.buildPresenceMessage());
          lifecycle.scheduleHeartbeatFlush();
        }
      });
    });

    // Attach HTTP Upgrade handler for /ws (routes dynamic annex shards like den-2 to their in-process WSS)
    app.server.on('upgrade', (request, socket, head) => {
      const reqUrl = new URL(request.url || '/', 'http://localhost');
      if (reqUrl.pathname === '/ws') {
        const siteParam = reqUrl.searchParams.get('site');
        let targetSiteId: SiteId | null =
          siteParam && isValidSiteId(siteParam) ? siteParam : null;
        if (!targetSiteId) {
          const ticketParam = reqUrl.searchParams.get('ticket');
          if (ticketParam) {
            targetSiteId = extractSiteFromTicket(ticketParam, ticketSecret);
          }
        }
        const effectiveSite = targetSiteId ?? siteId;
        if (
          requireProxyAuth &&
          !hasValidProxyHeader(request.headers, siteId, ticketSecret, effectiveSite)
        ) {
          socket.write(
            'HTTP/1.1 403 Forbidden\r\n' +
              'Content-Type: application/json\r\n' +
              'Connection: close\r\n\r\n' +
              '{"ok":false,"error":"Direct backend access is forbidden; connect via warehouse-lobby gateway"}\r\n',
          );
          socket.destroy();
          return;
        }
        if (effectiveSite !== siteId) {
          void getOrCreateAnnex(effectiveSite)
            .then((annex) => {
              annex.wss.handleUpgrade(request, socket, head, (ws) => {
                annex.wss.emit('connection', ws, request);
              });
            })
            .catch(() => {
              socket.destroy();
            });
          return;
        }
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      } else {
        socket.destroy();
      }
    });

    if (wsHeartbeatIntervalMs > 0 && !wsHeartbeatTimer) {
      wsHeartbeatTimer = setInterval(() => {
        for (const c of [...clients]) {
          if (c.socket.readyState !== WebSocket.OPEN) continue;
          if ((c.missedPongs ?? 0) >= 2) {
            try {
              c.socket.terminate();
            } catch {
              // ignore
            }
            continue;
          }
          c.missedPongs = (c.missedPongs ?? 0) + 1;
          try {
            c.socket.ping();
          } catch {
            try {
              c.socket.terminate();
            } catch {
              // ignore
            }
          }
        }
      }, wsHeartbeatIntervalMs);
      wsHeartbeatTimer.unref?.();
    }
  }

  function stop(): void {
    if (wsHeartbeatTimer) {
      clearInterval(wsHeartbeatTimer);
      wsHeartbeatTimer = null;
    }
  }

  return {
    attach,
    stop,
    evictDriverToSpectator,
    checkInputLeases,
    sendPostTickAcks,
    evictFinishedRuns,
  };
}
