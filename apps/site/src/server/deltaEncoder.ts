import { WebSocket } from 'ws';
import {
  BOARD_INTERVAL_MS,
  DAILY_SCORE_TTL_DAYS,
  HEAT_INTERVAL_MS,
  HEAT_MIN_VALUE,
  MAX_PATH_WAYPOINTS,
  addDays,
  dailyModifierFor,
  dayKeyToMs,
  quantiseCoord,
  type ActiveCrisis,
  type BayWindow,
  type CommanderSquadState,
  type CoopWaveState,
  type DailyScoreDoc,
  type DeltaMessage,
  type DeltaStats,
  type FloorOrdersStatus,
  type HeatLayer,
  type HeatRoomState,
  type OrderDelta,
  type PresenceMessage,
  type QuantisedVehicleDelta,
  type VehicleDecision,
  type WelcomeMessage,
} from '@warehouse/protocol';
import {
  board,
  getCommanderRun,
  guide,
  heatRoomForPlayer,
  interactAt,
  serialize,
  type BoardRow,
  type CardHand,
  type Order,
  type SimEvent,
  type Vehicle,
  type World,
  type WorldSnapshotV5,
} from '@warehouse/sim';
import { HONK_RECENT_WINDOW_MIN } from '../cosmetics.js';
import {
  publicizeCompletedRuns,
  publicizeEvents,
  publicizeKeyedRecord,
  publicizeSnapshot,
} from '../public-id.js';
import {
  FLOOR_ORDERS_INTERVAL_MS,
  HISTORY_WIRE_CAP,
  SITE_LIMITS,
  broadcastToClients,
  type ConnectedClient,
  type SiteServerContext,
} from './constants.js';

/**
 * Snapshot safe to hand to a given connection: human players' card hands are
 * stripped except the recipient's own (agent hands, flagged `ai`, stay public).
 */
export function snapshotForRecipient(
  world: World,
  recipientClientId: string | null,
  opts?: { leanBot?: boolean; toPublicId?: (id: string) => string },
): WorldSnapshotV5 & {
  heatRoom?: HeatRoomState | null;
  commanderSquad?: CommanderSquadState | null;
} {
  const pub = opts?.toPublicId;
  const recipientPublicId = recipientClientId && pub ? pub(recipientClientId) : null;
  const ownCoopWave = encodeCoopWave(world, recipientPublicId);
  const ownHeatRoom = recipientPublicId ? encodeHeatRoom(heatRoomForPlayer(world, recipientPublicId)) : null;
  const ownCommanderSquad = recipientClientId
    ? encodeCommanderSquad(getCommanderRun(world, recipientClientId))
    : null;
  if (opts?.leanBot) {
    const botCards: Record<string, CardHand> = {};
    if (recipientClientId !== null && world.cards[recipientClientId]) {
      botCards[recipientClientId] = world.cards[recipientClientId];
    }
    return {
      version: 5,
      v: 5,
      siteId: world.siteId,
      seed: world.seed,
      rngState: world.rngState,
      t: world.t,
      shiftTime: world.shiftTime,
      tier: world.tier,
      phase: world.phase,
      resumeCountdown: world.resumeCountdown,
      vehicleSeq: world.vehicleSeq,
      nextOrderId: world.nextOrderId,
      nextHazardId: world.nextHazardId,
      nextDecisionSeq: world.nextDecisionSeq,
      nextTransferSeq: world.nextTransferSeq,
      nextPlayerSeq: world.nextPlayerSeq,
      cardSeq: world.cardSeq,
      difficulty: world.difficulty,
      difficultyVotes: { ...world.difficultyVotes },
      rushUntil: world.rushUntil,
      humanValue: world.humanValue,
      agentValue: world.agentValue,
      aiShift: world.aiShift,
      totals: { ...world.totals, decisions: { ...world.totals.decisions } },
      day: { ...world.day },
      shift: { ...world.shift },
      tuned: { ...world.tuned },
      cones: [...world.cones],
      bays: world.bays.map((b) => ({ ...b })),
      orders: world.orders.map((o) => ({ ...o, slot: { ...o.slot } })),
      spills: world.spills.map((s) => ({ ...s })),
      vehicles: world.vehicles.map((v) => ({
        ...v,
        commanderId: v.commanderId && pub ? pub(v.commanderId) : null,
        tile: { ...v.tile },
        moveTo: v.moveTo ? { ...v.moveTo } : null,
        path: [],
        orders: v.orders.map((o) => ({ ...o, slot: { ...o.slot } })),
        cargo: v.cargo.map((o) => ({ ...o, slot: { ...o.slot } })),
        input: { ...v.input },
        hzSeen: [],
        tactics: { ...v.tactics },
        fareLog: [],
        precisionArmed: null,
        autopilot: Boolean(v.autopilot),
        directive: null,
        lastDecision: null,
        lastBrainDecision: null,
        target: null,
      })),
      cards: botCards,
      valueSeries: [],
      hallOfFame: [],
      history: [],
      events: [],
      deliveries: [],
      incidentLog: [],
      receivedTransferIds: [],
      outboundTransfers: [],
      pendingDecisions: [],
      decisionJournal: [],
      players: [],
      heat: [],
      activeCrisis: encodeActiveCrisis(world.activeCrisis),
      ...(encodeBayWindows(world.bayWindows)
        ? { bayWindows: encodeBayWindows(world.bayWindows) }
        : {}),
      coopWave: ownCoopWave,
      heatRoom: ownHeatRoom,
      commanderSquad: ownCommanderSquad,
    };
  }

  const filteredCards: Record<string, CardHand> = {};
  for (const [key, hand] of Object.entries(world.cards)) {
    if (hand.ai || (recipientClientId !== null && key === recipientClientId)) {
      filteredCards[key] = structuredClone(hand);
    }
  }

  const origCards = world.cards;
  world.cards = {};
  let snap: WorldSnapshotV5 & {
    heatRoom?: HeatRoomState | null;
    commanderSquad?: CommanderSquadState | null;
  };
  try {
    snap = serialize(world);
  } finally {
    world.cards = origCards;
  }
  snap.cards = filteredCards;
  snap.activeCrisis = encodeActiveCrisis(world.activeCrisis);
  const bayWindows = encodeBayWindows(world.bayWindows);
  if (bayWindows) snap.bayWindows = bayWindows;
  // Strip raw-clientId-keyed Wave 2 maps from wire snapshots and replace with recipient-scoped projections.
  delete snap.coopVotes;
  delete snap.heatRooms;
  delete snap.commanderRuns;
  snap.coopWave = ownCoopWave;
  snap.heatRoom = ownHeatRoom;
  snap.commanderSquad = ownCommanderSquad;
  snap.vehicles = snap.vehicles.map((v) =>
    v.commanderId ? { ...v, commanderId: pub ? pub(v.commanderId) : null } : v,
  );
  snap.events = sanitizeWave2Events(snap.events, pub);
  return snap;
}

/** Sparse heat cells `[index, value]` (value rounded to 0.1, tiles < HEAT_MIN_VALUE omitted). */
export function sparseHeat(world: World): HeatLayer {
  const cells: [number, number][] = [];
  const heat = world.heat;
  for (let i = 0; i < heat.length; i++) {
    const v = heat[i];
    if (v >= HEAT_MIN_VALUE) {
      cells.push([i, Math.round(v * 10) / 10]);
    }
  }
  return { w: world.map.w, h: world.map.h, cells };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Compact wire encoder for `world.activeCrisis` (null when calm). */
export function encodeActiveCrisis(
  crisis: ActiveCrisis | null | undefined,
): ActiveCrisis | null {
  if (!crisis) return null;
  return {
    kind: crisis.kind,
    label: crisis.label,
    startedAt: round2(crisis.startedAt),
    endsAt: round2(crisis.endsAt),
    targetBays: crisis.targetBays.slice(),
    multiplier: round2(crisis.multiplier),
  };
}

/** Compact wire encoder for `world.bayWindows` (omitted when empty/unwindowed). */
export function encodeBayWindows(
  bayWindows: Record<string, BayWindow> | null | undefined,
): Record<string, BayWindow> | undefined {
  if (!bayWindows) return undefined;
  const entries = Object.entries(bayWindows);
  if (entries.length === 0) return undefined;
  const out: Record<string, BayWindow> = {};
  for (const [bayId, win] of entries) {
    out[bayId] = { ...win };
  }
  return out;
}

/** Compact wire encoder for `world.coopWave` with optional per-recipient `myVote`. */
export function encodeCoopWave(
  world: World,
  recipientPublicId: string | null = null,
): CoopWaveState | null {
  const cw = world.coopWave;
  if (!cw) return null;
  const myVote = recipientPublicId ? (world.coopVotes?.[recipientPublicId] ?? null) : null;
  return {
    active: cw.active,
    wave: cw.wave,
    quota: cw.quota,
    delivered: cw.delivered,
    waveStartedAt: round2(cw.waveStartedAt),
    waveEndsAt: round2(cw.waveEndsAt),
    intermissionEndsAt: cw.intermissionEndsAt === null ? null : round2(cw.intermissionEndsAt),
    activeMutators: [...cw.activeMutators],
    voteOptions: [...cw.voteOptions],
    voteCounts: { ...cw.voteCounts },
    myVote,
    score: round2(cw.score),
    bestWave: cw.bestWave,
    ...(cw.failedAt !== undefined
      ? { failedAt: cw.failedAt === null ? null : round2(cw.failedAt) }
      : {}),
  };
}

/** Compact wire encoder for a recipient's Blitz Heat room (`null` when not seated in a room). */
export function encodeHeatRoom(room: HeatRoomState | null | undefined): HeatRoomState | null {
  if (!room) return null;
  return {
    roomCode: room.roomCode,
    siteId: room.siteId,
    isPublic: room.isPublic,
    phase: room.phase,
    seed: room.seed,
    startsAt: round2(room.startsAt),
    endsAt: round2(room.endsAt),
    players: room.players.map((p) => ({
      publicId: p.publicId,
      name: p.name,
      pts: Math.round(p.pts),
      deliveries: p.deliveries,
      rank: p.rank,
      ...(p.finished !== undefined ? { finished: p.finished } : {}),
    })),
    hostPublicId: room.hostPublicId ?? null,
    maxPlayers: room.maxPlayers,
  };
}

/** Compact wire encoder for a recipient's Shift Commander squad state (`null` when inactive). */
export function encodeCommanderSquad(
  run: CommanderSquadState | null | undefined,
): CommanderSquadState | null {
  if (!run) return null;
  return {
    active: run.active,
    commanderPublicId: run.commanderPublicId,
    commanderName: run.commanderName,
    runStartedAt: round2(run.runStartedAt),
    runEndsAt: round2(run.runEndsAt),
    squadVids: [...run.squadVids],
    deliveries: run.deliveries,
    onTime: run.onTime,
    incidents: run.incidents,
    score: Math.max(0, Math.round(run.score)),
    ordersPerHr: round2(run.ordersPerHr),
    onTimePct: round2(run.onTimePct),
    finished: run.finished,
  };
}

/** Compact Wave 2 vehicle delta fields (omits inactive/unset values; hashes commanderId to publicId). */
export function wave2VehicleFields(
  v: Vehicle,
  toPublicId: (id: string) => string,
): Pick<QuantisedVehicleDelta, 'heatRoomCode' | 'commanderId' | 'isCommanderSquad'> {
  return {
    ...(v.heatRoomCode ? { heatRoomCode: v.heatRoomCode } : {}),
    ...(v.commanderId ? { commanderId: toPublicId(v.commanderId) } : {}),
    ...(v.isCommanderSquad ? { isCommanderSquad: true } : {}),
  };
}

/** Ensures `commanderId` fields on Wave 2 sim events never carry raw clientIds on the wire. */
function sanitizeWave2Events(
  events: SimEvent[],
  pub?: (id: string) => string,
): SimEvent[] {
  let changed = false;
  const out = events.map((ev) => {
    const rawCommander = (ev as Record<string, unknown>).commanderId;
    if (typeof rawCommander !== 'string' || rawCommander.length === 0) return ev;
    changed = true;
    return {
      ...ev,
      commanderId: pub ? pub(rawCommander) : undefined,
    };
  });
  return changed ? out : events;
}

/**
 * Compact vehicle driving-depth & cosmetics delta fields.
 * Omits zero/inactive/stale values so 10 Hz deltas stay minimal under `permessage-deflate`.
 */
export function drivingDepthVehicleFields(
  v: Vehicle,
  worldT: number,
  includeStatic: boolean = true,
): Pick<
  QuantisedVehicleDelta,
  'chassis' | 'cosmetics' | 'sway' | 'swayWarn' | 'nearMissStreak' | 'buzzerGraceUntil' | 'honkAt'
> {
  const qSway = typeof v.sway === 'number' && Number.isFinite(v.sway) ? round2(v.sway) : 0;
  const qSwayWarn =
    typeof v.swayWarn === 'number' && Number.isFinite(v.swayWarn)
      ? round2(Math.max(0, Math.min(1, v.swayWarn)))
      : 0;
  const nmStreak =
    typeof v.nearMissStreak === 'number' && Number.isFinite(v.nearMissStreak)
      ? Math.max(0, Math.floor(v.nearMissStreak))
      : 0;
  const buzzerActive =
    typeof v.buzzerGraceUntil === 'number' &&
    Number.isFinite(v.buzzerGraceUntil) &&
    v.buzzerGraceUntil > worldT;
  const honkRecent =
    typeof v.honkAt === 'number' &&
    Number.isFinite(v.honkAt) &&
    v.honkAt <= worldT + 0.01 &&
    worldT - v.honkAt <= HONK_RECENT_WINDOW_MIN;

  return {
    ...(includeStatic && v.chassis ? { chassis: v.chassis } : {}),
    ...(includeStatic && v.cosmetics ? { cosmetics: { ...v.cosmetics } } : {}),
    ...(qSway !== 0 ? { sway: qSway } : {}),
    ...(qSwayWarn > 0 ? { swayWarn: qSwayWarn } : {}),
    ...(nmStreak > 0 ? { nearMissStreak: nmStreak } : {}),
    ...(buzzerActive ? { buzzerGraceUntil: round2(v.buzzerGraceUntil!) } : {}),
    ...(honkRecent ? { honkAt: round2(v.honkAt!) } : {}),
  };
}

/** Compact order trait/freshness fields: omits default `'standard'` trait and non-perishable freshness. */
export function orderTraitFields(
  o: Pick<Order, 'trait' | 'freshness'>,
): Pick<OrderDelta, 'trait' | 'freshness'> {
  const nonStandardTrait = o.trait && o.trait !== 'standard' ? o.trait : undefined;
  const qFreshness =
    o.trait === 'perishable' && typeof o.freshness === 'number' && Number.isFinite(o.freshness)
      ? round2(Math.max(0, Math.min(1, o.freshness)))
      : undefined;
  return {
    ...(nonStandardTrait ? { trait: nonStandardTrait } : {}),
    ...(qFreshness !== undefined ? { freshness: qFreshness } : {}),
  };
}

/** Compact wire order delta: keeps full order metadata while omitting default trait and quantizing perishable freshness. */
export function encodeOrderDelta(o: Order): OrderDelta {
  const { trait: _rawTrait, freshness: _rawFreshness, freshnessAt: _rawFreshnessAt, ...base } = o;
  return {
    ...base,
    ...orderTraitFields(o),
  };
}

/** Fare combo stats (sim `Vehicle.combo` etc.); omitted when the sim hasn't set them. */
export function fareStats(
  v: Vehicle,
): Pick<QuantisedVehicleDelta, 'combo' | 'comboBest' | 'fareTrips' | 'speedyTrips'> {
  return {
    ...(v.combo !== undefined ? { combo: v.combo } : {}),
    ...(v.comboBest !== undefined ? { comboBest: v.comboBest } : {}),
    ...(v.fareTrips !== undefined ? { fareTrips: v.fareTrips } : {}),
    ...(v.speedyTrips !== undefined ? { speedyTrips: v.speedyTrips } : {}),
  };
}

/** "Alex Run 3" -> "Alex": leaderboard rows show the callsign, not the run counter. */
export function dailyBoardName(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  const m = /^(.*?)\s+Run\s+\d+$/i.exec(trimmed);
  return ((m ? m[1] : trimmed) || 'Driver').slice(0, 40);
}

/**
 * The Daily leaderboard entry for a finished human Daily run, or null when the run does not
 * count (not daily, not finished, a bot / AI, or no stamped day).
 */
export function dailyScoreDoc(
  v: Vehicle,
  clientId: string,
  publicId: string,
  name: string,
  isBot: boolean,
  siteId: string,
  nowMs: number,
): DailyScoreDoc | null {
  if (v.runMode !== 'daily' || !v.runFinished || !v.human || isBot || v.isBot || !v.dailyKey) {
    return null;
  }
  let modifier;
  try {
    modifier = v.dailyMod ?? dailyModifierFor(v.dailyKey).id;
  } catch {
    return null;
  }
  return {
    dayKey: v.dailyKey,
    clientId,
    publicId,
    name: dailyBoardName(name),
    pts: Math.round(v.runPts ?? 0),
    deliveries: Math.max(0, Math.round(v.runDeliveries ?? 0)),
    onTime: Math.max(0, Math.round(v.runOnTime ?? 0)),
    incidents: Math.max(0, Math.round(v.runIncidents ?? 0)),
    tape: (v.runTape ?? '').slice(0, 40),
    modifier,
    siteId,
    updatedAt: nowMs,
    expireAt: dayKeyToMs(addDays(v.dailyKey, DAILY_SCORE_TTL_DAYS)),
  };
}

/** Daily Shift day + run tape for human drivers (the client shows the modifier and tape). */
export function dailyStats(v: Vehicle): Pick<QuantisedVehicleDelta, 'dailyKey' | 'runTape'> {
  if (!v.human || v.isBot) return {};
  return {
    ...(v.runMode === 'daily' && v.dailyKey ? { dailyKey: v.dailyKey } : {}),
    ...(v.runTape !== undefined ? { runTape: v.runTape } : {}),
  };
}

/** Inbound putaway guide extras: `stow` flag and the open cross-dock bay target (`alt`). */
export function guideExtras(g: {
  stow?: boolean;
  alt?: { x: number; y: number; bay: string; left: number } | null;
}): { stow?: true; alt?: { x: number; y: number; bay: string; left: number } } {
  return {
    ...(g.stow ? { stow: true as const } : {}),
    ...(g.alt ? { alt: { ...g.alt } } : {}),
  };
}

/**
 * Order-choice state for human drivers (sim `Vehicle.fareOffer` / `rivalId`). Order
 * options are public floor data; only the driver's own client acts on them.
 */
export function choiceStats(v: Vehicle): Pick<QuantisedVehicleDelta, 'fareOffer' | 'rivalId'> {
  if (!v.human || v.isBot) return {};
  const f = v.fareOffer;
  return {
    fareOffer: f
      ? {
          since: round2(f.since),
          options: f.options.map((o) => ({
            ...o,
            parEmpty: o.parEmpty === null ? null : round2(o.parEmpty),
            parLoaded: o.parLoaded === null ? null : round2(o.parLoaded),
          })),
          copilotId: f.copilotId,
          reason: f.reason,
          carpool: f.carpool,
        }
      : null,
    rivalId: v.rivalId ?? null,
  };
}

/** Inspector-only vehicle detail carried on FULL deltas. */
export type VehicleDetail = Pick<
  QuantisedVehicleDelta,
  | 'incidents'
  | 'nearMisses'
  | 'skids'
  | 'palletDrops'
  | 'deliveries'
  | 'tactics'
  | 'path'
  | 'extra'
  | 'decision'
  | 'autopilot'
  | 'directive'
  | 'runMode'
  | 'runStartedAt'
  | 'runEndsAt'
  | 'runGraceUntil'
  | 'runPts'
  | 'runDeliveries'
  | 'runOnTime'
  | 'runIncidents'
  | 'dailyKey'
  | 'runTape'
  | 'streak'
  | 'bestStreak'
  | 'combo'
  | 'comboBest'
  | 'fareTrips'
  | 'speedyTrips'
  | 'fareOffer'
  | 'rivalId'
  | 'runFinished'
>;

export function vehicleDetail(v: Vehicle, includeExternalRunTelemetry = false): VehicleDetail {
  const path: number[] = [];
  const n = Math.min(MAX_PATH_WAYPOINTS, v.path.length);
  for (let i = 0; i < n; i++) {
    path.push(Math.round(v.path[i].x), Math.round(v.path[i].y));
  }
  const t = v.tactics;
  const includeRunTelemetry = v.human && (!v.isBot || includeExternalRunTelemetry);
  const out: VehicleDetail = {
    incidents: v.incidents,
    nearMisses: v.nearMisses,
    skids: v.skids ?? 0,
    palletDrops: v.palletDrops ?? 0,
    deliveries: v.deliveries ?? 0,
    tactics: {
      speed: round2(t.speed),
      respect: round2(t.respect),
      buffer: round2(t.buffer),
      chargeAt: round2(t.chargeAt),
      batch: round2(t.batch),
      flatPath: t.flatPath,
      preemptForP0: t.preemptForP0,
      poach: t.poach,
      ...(t.note ? { note: t.note } : {}),
    },
    path,
    extra: Boolean(v.extra),
    autopilot: Boolean(v.autopilot),
    directive: v.directive ?? null,
    ...(includeRunTelemetry
      ? {
          ...(v.runMode ? { runMode: v.runMode } : {}),
          ...(v.runStartedAt !== undefined
            ? { runStartedAt: v.runStartedAt === null ? null : round2(v.runStartedAt) }
            : {}),
          ...(v.runEndsAt !== undefined
            ? { runEndsAt: v.runEndsAt === null ? null : round2(v.runEndsAt) }
            : {}),
          ...(v.runGraceUntil !== undefined
            ? { runGraceUntil: v.runGraceUntil === null ? null : round2(v.runGraceUntil) }
            : {}),
          ...(v.runPts !== undefined ? { runPts: Math.round(v.runPts) } : {}),
          ...(v.runDeliveries !== undefined ? { runDeliveries: v.runDeliveries } : {}),
          ...(v.runOnTime !== undefined ? { runOnTime: v.runOnTime } : {}),
          ...(v.runIncidents !== undefined ? { runIncidents: v.runIncidents } : {}),
          ...(v.streak !== undefined ? { streak: v.streak } : {}),
          ...(v.bestStreak !== undefined ? { bestStreak: v.bestStreak } : {}),
          ...fareStats(v),
          ...choiceStats(v),
          ...dailyStats(v),
          ...(v.runFinished !== undefined ? { runFinished: Boolean(v.runFinished) } : {}),
        }
      : {}),
  };
  const d = v.lastDecision;
  // Only real, applied brain calls populate lastDecision; never synthesise one.
  if (d && d.model && Number.isFinite(d.latencyMs)) {
    const decision: VehicleDecision = {
      kind: d.kind,
      model: d.model,
      latencyMs: Math.round(d.latencyMs),
      reason: d.reason,
      t: d.t,
      ...(d.output ? { output: d.output } : {}),
      ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
    };
    out.decision = decision;
  }
  return out;
}

export interface DeltaEncoder {
  computeDriverScoreSig: () => string;
  hasPresenceScoreChanged: () => boolean;
  buildPresenceMessage: () => PresenceMessage;
  schedulePresenceBroadcast: () => void;
  buildDeltaMessage: (
    events: SimEvent[],
    includeFullState?: boolean,
    nowMs?: number,
  ) => DeltaMessage;
  buildWelcome: (conn: ConnectedClient, nowMs?: number) => WelcomeMessage;
  broadcastDelta: (
    events: SimEvent[],
    includeFullState: boolean,
    nowMs: number,
  ) => void;
  clearPendingTimers: () => void;
}

export function createDeltaEncoder(ctx: SiteServerContext): DeltaEncoder {
  const {
    world,
    clients,
    siteId,
    toPublicId,
    mayBeClientId,
    governor,
    nlPipeline,
    enableRackLiftMinigame,
    enableDispatchersCall,
  } = ctx;

  let lastPresenceScoreSig = '';
  let pendingPresenceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastBroadcastCrisisActive = Boolean(world.activeCrisis);
  const wave2Sent = new WeakMap<
    ConnectedClient,
    { coopJson: string; heatJson: string; cmdJson: string }
  >();

  function computeDriverScoreSig(): string {
    let sig = '';
    for (const v of world.vehicles) {
      if (v.human) {
        sig += `${v.id}:${Math.round(v.sPts)}|`;
      }
    }
    return sig;
  }

  function hasPresenceScoreChanged(): boolean {
    return computeDriverScoreSig() !== lastPresenceScoreSig;
  }

  function buildPresenceMessage(): PresenceMessage {
    const byClient = new Map<string, ConnectedClient>();
    for (const c of clients) {
      if (!c.authenticated) continue;
      const existing = byClient.get(c.clientId);
      if (!existing) {
        byClient.set(c.clientId, c);
      } else {
        const existingIsDriver = existing.role === 'driver' && Boolean(existing.vid);
        const currentIsDriver = c.role === 'driver' && Boolean(c.vid);
        if (currentIsDriver || !existingIsDriver) {
          byClient.set(c.clientId, c);
        }
      }
    }
    const players = Array.from(byClient.values()).map((c) => {
      const v = c.vid ? world.vehicles.find((x) => x.id === c.vid) : null;
      const pts = v ? Math.round(v.sPts) : 0;
      const role: 'driver' | 'spectator' =
        c.role === 'driver' && c.vid ? 'driver' : 'spectator';
      return {
        clientId: toPublicId(c.clientId),
        playerId: c.playerId,
        name: c.name,
        vid: role === 'driver' ? c.vid : null,
        points: pts,
        score: pts,
        role,
        isBot: c.isBot,
      };
    });
    lastPresenceScoreSig = computeDriverScoreSig();
    return {
      type: 'presence',
      players,
    };
  }

  function schedulePresenceBroadcast(): void {
    if (pendingPresenceTimer) return;
    pendingPresenceTimer = setTimeout(() => {
      pendingPresenceTimer = null;
      if (!ctx.shuttingDown) {
        broadcastToClients(clients, buildPresenceMessage());
      }
    }, 25);
    pendingPresenceTimer.unref?.();
  }

  // ---- Strategy Board cache (recomputed at most once per BOARD_INTERVAL_MS) ----
  let boardCache: BoardRow[] | null = null;
  let boardComputedAtMs = Number.NEGATIVE_INFINITY;
  function currentBoard(nowMs: number): BoardRow[] {
    if (!boardCache || nowMs - boardComputedAtMs >= BOARD_INTERVAL_MS || nowMs < boardComputedAtMs) {
      boardCache = board(world);
      boardComputedAtMs = nowMs;
    }
    return boardCache;
  }

  function historyKey(): string {
    const h = world.history;
    return `${h.length}:${h.length ? h[h.length - 1].day : ''}`;
  }

  function hallKey(): string {
    return JSON.stringify(world.hallOfFame);
  }

  function latestSampleT(): number | null {
    const s = world.valueSeries;
    return s.length ? s[s.length - 1].t : null;
  }

  /** Marks everything carried by a welcome snapshot as already delivered to `conn`. */
  function resetIncrementalTrackers(conn: ConnectedClient): void {
    conn.seriesSentT = latestSampleT();
    conn.historySentKey = historyKey();
    conn.hallSentKey = hallKey();
    conn.lastHeatSentAtMs = undefined;
  }

  function floorOrdersFor(conn: ConnectedClient, nowMs: number): FloorOrdersStatus {
    return governor.getFloorOrdersStatus(world, conn.clientId, nlPipeline.guard, conn.ip, nowMs);
  }

  /** Signature that ignores countdown values, so only ready/blocked flips and count changes bypass the 1/s throttle. */
  function floorOrdersShape(s: FloorOrdersStatus): string {
    return JSON.stringify([
      s.rush.readyInMs > 0,
      s.p0.open,
      s.p0.readyInMs > 0,
      s.cones.mine,
      s.dispatch.readyInMs > 0,
      s.fleet.addReadyInMs > 0,
      s.fleet.removable,
      s.nl.left,
    ]);
  }

  function markFloorOrdersSent(
    conn: ConnectedClient,
    status: FloorOrdersStatus,
    json: string,
    nowMs: number,
  ): void {
    conn.floorOrdersSentJson = json;
    conn.floorOrdersSentShape = floorOrdersShape(status);
    conn.floorOrdersSentAtMs = nowMs;
  }

  /** JSON of `conn`'s Floor-order state when it should ride this delta, else null. */
  function floorOrdersDeltaJson(conn: ConnectedClient, nowMs: number): string | null {
    const status = floorOrdersFor(conn, nowMs);
    const json = JSON.stringify(status);
    if (json === conn.floorOrdersSentJson) return null;
    const shapeChanged = floorOrdersShape(status) !== conn.floorOrdersSentShape;
    const due =
      conn.floorOrdersSentAtMs === undefined ||
      nowMs - conn.floorOrdersSentAtMs >= FLOOR_ORDERS_INTERVAL_MS;
    if (!shapeChanged && !due) return null;
    markFloorOrdersSent(conn, status, json, nowMs);
    return json;
  }

  /**
   * Builds the delta shared by every connection. Per-connection extras (own hand,
   * seriesAppend, history, hall, heat) are spliced in by `broadcastDelta`.
   */
  function buildDeltaMessage(
    events: SimEvent[],
    includeFullState: boolean = true,
    nowMs: number = Date.now(),
  ): DeltaMessage {
    events = sanitizeWave2Events(publicizeEvents(events, toPublicId, mayBeClientId), toPublicId);
    const pendingByAgent = new Set(
      world.pendingDecisions.map((r) => r.agentId),
    );
    const externalAgentOwners = new Set<string>();
    for (const c of clients) {
      if (c.authenticated && c.externalAgent && c.clientId) {
        externalAgentOwners.add(c.clientId);
      }
    }
    const vehicles: QuantisedVehicleDelta[] = world.vehicles.map((v) => {
      const isExternalAgentVehicle = Boolean(
        v.ownerClientId && externalAgentOwners.has(v.ownerClientId),
      );
      if (!includeFullState) {
        if (!v.human || (v.isBot && !isExternalAgentVehicle)) {
          return {
            id: v.id,
            qx: quantiseCoord(v.px),
            qy: quantiseCoord(v.py),
            angle: Math.round(v.angle * 100) / 100,
            speedNow: Math.round(v.speedNow * 10) / 10,
            cargoCount: v.cargo.length,
            sShipped: v.sShipped,
            sPts: Math.round(v.sPts),
            inRange: v.human ? Boolean(interactAt(world, v).hit) : false,
            ...drivingDepthVehicleFields(v, world.t, false),
            ...wave2VehicleFields(v, toPublicId),
          };
        }
        const g = guide(world, v);
        return {
          id: v.id,
          qx: quantiseCoord(v.px),
          qy: quantiseCoord(v.py),
          angle: Math.round(v.angle * 100) / 100,
          speedNow: Math.round(v.speedNow * 10) / 10,
          battery: Math.round(v.battery * 10) / 10,
          fork: Math.round(v.fork * 100) / 100,
          type: v.type,
          humanCharging: Boolean(v.humanCharging),
          autopilot: Boolean(v.autopilot),
          cargoCount: v.cargo.length,
          sShipped: Math.max(v.sShipped, v.deliveries),
          sPts: Math.round(v.sPts),
          ...(v.runMode ? { runMode: v.runMode } : {}),
          ...(v.runStartedAt !== undefined
            ? { runStartedAt: v.runStartedAt === null ? null : round2(v.runStartedAt) }
            : {}),
          ...(v.runEndsAt !== undefined
            ? { runEndsAt: v.runEndsAt === null ? null : round2(v.runEndsAt) }
            : {}),
          ...(v.runGraceUntil !== undefined
            ? { runGraceUntil: v.runGraceUntil === null ? null : round2(v.runGraceUntil) }
            : {}),
          ...(v.runPts !== undefined ? { runPts: Math.round(v.runPts) } : {}),
          ...(v.runDeliveries !== undefined ? { runDeliveries: v.runDeliveries } : {}),
          ...(v.runOnTime !== undefined ? { runOnTime: v.runOnTime } : {}),
          ...(v.runIncidents !== undefined ? { runIncidents: v.runIncidents } : {}),
          ...(v.streak !== undefined ? { streak: v.streak } : {}),
          ...(v.bestStreak !== undefined ? { bestStreak: v.bestStreak } : {}),
          ...fareStats(v),
          ...choiceStats(v),
          ...dailyStats(v),
          ...(v.runFinished !== undefined ? { runFinished: Boolean(v.runFinished) } : {}),
          ...drivingDepthVehicleFields(v, world.t, true),
          ...wave2VehicleFields(v, toPublicId),
          inRange: Boolean(g?.inRange),
          guide: g
            ? {
                kind: g.kind,
                x: g.x,
                y: g.y,
                inRange: g.inRange,
                ...guideExtras(g),
              }
            : null,
        };
      }

      const needGuide = v.human && (!v.isBot || isExternalAgentVehicle || clients.size <= 8);
      const g = needGuide ? guide(world, v) : null;
      const inRange = g
        ? Boolean(g.inRange)
        : v.human
          ? Boolean(interactAt(world, v).hit)
          : false;
      return {
        id: v.id,
        qx: quantiseCoord(v.px),
        qy: quantiseCoord(v.py),
        px: Math.round(v.px * 100) / 100,
        py: Math.round(v.py * 100) / 100,
        angle: Math.round(v.angle * 1000) / 1000,
        speedNow: Math.round(v.speedNow * 100) / 100,
        state: v.state,
        battery: Math.round(v.battery * 10) / 10,
        fork: Math.round(v.fork * 100) / 100,
        cargoCount: v.cargo.length,
        cargo: v.cargo.map((o) => ({
          id: o.id,
          bay: o.bay,
          p0: o.p0,
          value: o.value,
          due: o.due,
          sku: o.sku,
          ...(o.putaway
            ? { rack: o.putaway.rackId, xdockBay: o.xdockBay ?? null, xdockDue: o.xdockDue ?? null }
            : {}),
          ...orderTraitFields(o),
        })),
        orders: v.orders.map((o) => ({
          id: o.id,
          bay: o.bay,
          p0: o.p0,
          value: o.value,
          due: o.due,
          state: o.state,
          slot: o.slot,
          ...orderTraitFields(o),
        })),
        driver: v.driver,
        human: v.human,
        humanCharging: Boolean(v.humanCharging),
        strategy: v.strategy,
        type: v.type,
        braking: v.braking,
        stunnedUntil: v.stunnedUntil,
        sPts: Math.round(v.sPts),
        sShipped: v.human ? Math.max(v.sShipped, v.deliveries) : v.sShipped,
        msg: v.msg,
        brainThinking: pendingByAgent.has(v.id),
        brainError: v.brainError,
        lastReason: v.lastDecision?.reason ?? null,
        inRange,
        guide: g
          ? {
              kind: g.kind,
              x: g.x,
              y: g.y,
              text: g.text,
              inRange: g.inRange,
              ...guideExtras(g),
            }
          : null,
        ...vehicleDetail(v, isExternalAgentVehicle),
        ...drivingDepthVehicleFields(v, world.t, true),
        ...wave2VehicleFields(v, toPublicId),
      };
    });

    const crisisPayload = encodeActiveCrisis(world.activeCrisis);
    const hasCrisisEvent = events.some(
      (e) =>
        e.type === 'crisis_start' ||
        e.type === 'crisis_end' ||
        e.kind === 'crisis_start' ||
        e.kind === 'crisis_end',
    );
    const crisisChanged = Boolean(crisisPayload) !== lastBroadcastCrisisActive;
    lastBroadcastCrisisActive = Boolean(crisisPayload);

    const coopWavePayload = encodeCoopWave(world, null);

    if (!includeFullState) {
      return {
        type: 'delta',
        t: world.t,
        vehicles,
        events,
        ...(crisisPayload !== null || crisisChanged || hasCrisisEvent
          ? { activeCrisis: crisisPayload }
          : {}),
        ...(coopWavePayload ? { coopWave: coopWavePayload } : {}),
      };
    }

    const bayWindowsPayload = encodeBayWindows(world.bayWindows);

    return {
      type: 'delta',
      t: world.t,
      vehicles,
      orders: world.orders.map(encodeOrderDelta),
      hazards: world.spills,
      cones: [...world.cones],
      bays: world.bays,
      markers: world.markers,
      events,
      votes: publicizeKeyedRecord(world.difficultyVotes, toPublicId) ?? {},
      difficulty: world.difficulty,
      tier: world.tier,
      activeCrisis: crisisPayload,
      ...(bayWindowsPayload ? { bayWindows: bayWindowsPayload } : {}),
      ...(coopWavePayload ? { coopWave: coopWavePayload } : {}),
      stats: {
        totals: world.totals,
        day: world.day,
        shift: world.shift,
        shiftTime: world.shiftTime,
        rushUntil: world.rushUntil,
        board: currentBoard(nowMs),
        completedRuns: publicizeCompletedRuns(world.completedRuns, toPublicId),
      },
    };
  }

  function buildWelcome(conn: ConnectedClient, nowMs: number = Date.now()): WelcomeMessage {
    resetIncrementalTrackers(conn);
    const leanBot = conn.isBot && !conn.externalAgent;
    const floorOrders = floorOrdersFor(conn, nowMs);
    markFloorOrdersSent(conn, floorOrders, JSON.stringify(floorOrders), nowMs);
    const snap = snapshotForRecipient(world, conn.clientId, { leanBot, toPublicId });
    wave2Sent.set(conn, {
      coopJson: snap.coopWave ? JSON.stringify(snap.coopWave) : 'null',
      heatJson: snap.heatRoom ? JSON.stringify(snap.heatRoom) : 'null',
      cmdJson: snap.commanderSquad ? JSON.stringify(snap.commanderSquad) : 'null',
    });
    return {
      type: 'welcome',
      you: {
        clientId: toPublicId(conn.clientId),
        playerId: conn.playerId,
        name: conn.name,
        vid: conn.vid,
        role: conn.role,
        siteId,
        isBot: conn.isBot,
      },
      snapshot: publicizeSnapshot(
        snap,
        toPublicId,
        mayBeClientId,
      ),
      limits: {
        ...SITE_LIMITS,
        nlPerMinute: nlPipeline.guard.getPlayerLimitPerMin(),
        rackLiftMinigame: enableRackLiftMinigame,
        dispatchersCall: enableDispatchersCall,
      },
      floorOrders,
    };
  }

  function wave2PartFor(conn: ConnectedClient, includeFullState: boolean): string {
    const pubId = conn.clientId ? toPublicId(conn.clientId) : null;
    const prev = wave2Sent.get(conn) ?? { coopJson: 'null', heatJson: 'null', cmdJson: 'null' };
    const coopObj = encodeCoopWave(world, pubId);
    const heatObj = pubId ? encodeHeatRoom(heatRoomForPlayer(world, pubId)) : null;
    const cmdObj = conn.clientId ? encodeCommanderSquad(getCommanderRun(world, conn.clientId)) : null;

    const coopJson = coopObj ? JSON.stringify(coopObj) : 'null';
    const heatJson = heatObj ? JSON.stringify(heatObj) : 'null';
    const cmdJson = cmdObj ? JSON.stringify(cmdObj) : 'null';

    let part = '';
    if (coopJson !== prev.coopJson || (includeFullState && coopObj !== null)) {
      part += `,"coopWave":${coopJson}`;
    }
    if (heatJson !== prev.heatJson || (includeFullState && heatObj !== null)) {
      part += `,"heatRoom":${heatJson}`;
    }
    if (cmdJson !== prev.cmdJson || (includeFullState && cmdObj !== null)) {
      part += `,"commanderSquad":${cmdJson}`;
    }
    wave2Sent.set(conn, { coopJson, heatJson, cmdJson });
    return part;
  }

  /**
   * Light deltas: one shared payload (plus minimal changed per-recipient Wave 2 mode fields).
   * Full deltas: shared JSON head + shared stats, with per-connection fields appended inside
   * `stats`, a recipient-only `hands`, and recipient-scoped Wave 2 mode state.
   */
  function broadcastDelta(
    events: SimEvent[],
    includeFullState: boolean,
    nowMs: number,
  ): void {
    const msg = buildDeltaMessage(events, includeFullState, nowMs);
    if (!includeFullState) {
      const hasWorldWave2 =
        Boolean(world.coopWave) ||
        Boolean(world.heatRooms && Object.keys(world.heatRooms).length > 0) ||
        Boolean(world.commanderRuns && Object.keys(world.commanderRuns).length > 0);
      let anyClientHadWave2 = hasWorldWave2;
      if (!anyClientHadWave2) {
        for (const c of clients) {
          const prev = wave2Sent.get(c);
          if (
            prev &&
            (prev.coopJson !== 'null' || prev.heatJson !== 'null' || prev.cmdJson !== 'null')
          ) {
            anyClientHadWave2 = true;
            break;
          }
        }
      }
      if (!anyClientHadWave2) {
        broadcastToClients(clients, msg);
        return;
      }
      const { coopWave: _dropCoop, ...lightBase } = msg;
      const lightHead = JSON.stringify(lightBase).slice(0, -1);
      for (const c of clients) {
        if (!c.authenticated || c.socket.readyState !== WebSocket.OPEN) continue;
        const w2 = wave2PartFor(c, false);
        c.socket.send(`${lightHead}${w2}}`);
      }
      return;
    }

    let head: string | null = null;
    let statsCore: string | null = null;
    let botHead: string | null = null;
    const useLeanBotDelta = clients.size > 8;

    const hKey = historyKey();
    let historyJson: string | null = null;
    const hlKey = hallKey();
    let heatJson: string | null = null;
    const seriesJsonBySentT = new Map<number | null, string>();

    for (const c of clients) {
      if (!c.authenticated || c.socket.readyState !== WebSocket.OPEN) continue;

      // Recipient's own hand only (hands are keyed by clientId in the sim).
      const own = c.clientId ? world.cards[c.clientId] : undefined;
      const handsJson = own
        ? `{${JSON.stringify(toPublicId(c.clientId))}:${JSON.stringify(own)}}`
        : '{}';

      if (useLeanBotDelta && c.isBot && !c.externalAgent) {
        if (botHead === null) {
          const compactVehicles = msg.vehicles.map((v) => ({
            id: v.id,
            qx: v.qx,
            qy: v.qy,
            angle: v.angle,
            speedNow: v.speedNow,
            battery: v.battery,
            cargoCount: v.cargoCount,
            sShipped: v.sShipped,
            sPts: v.sPts,
            inRange: v.inRange,
          }));
          botHead = JSON.stringify({
            type: 'delta',
            t: msg.t,
            vehicles: compactVehicles,
            orders: msg.orders,
            events: msg.events,
            difficulty: world.difficulty,
            ...(msg.activeCrisis ? { activeCrisis: msg.activeCrisis } : {}),
          }).slice(0, -1);
        }
        c.socket.send(`${botHead},"hands":${handsJson}}`);
        continue;
      }

      if (head === null || statsCore === null) {
        const { stats, coopWave: _dropCoop, ...rest } = msg;
        head = JSON.stringify(rest).slice(0, -1); // drop trailing '}'
        statsCore = JSON.stringify(stats as DeltaStats).slice(1, -1); // inner of {...}
      }

      let extras = '';

      // seriesAppend: samples newer than the newest one this connection holds.
      const sentT = c.seriesSentT ?? null;
      const newestT = latestSampleT();
      if (newestT !== null && (sentT === null || newestT > sentT)) {
        let json = seriesJsonBySentT.get(sentT);
        if (json === undefined) {
          const fresh = world.valueSeries.filter((s) => sentT === null || s.t > sentT);
          json = JSON.stringify(fresh);
          seriesJsonBySentT.set(sentT, json);
        }
        extras += `,"seriesAppend":${json}`;
        c.seriesSentT = newestT;
      }

      if (c.historySentKey !== hKey) {
        historyJson ??= JSON.stringify(world.history.slice(-HISTORY_WIRE_CAP));
        extras += `,"history":${historyJson}`;
        c.historySentKey = hKey;
      }

      if (c.hallSentKey !== hlKey) {
        extras += `,"hall":${hlKey}`;
        c.hallSentKey = hlKey;
      }

      if (
        c.trafficLayer &&
        (c.lastHeatSentAtMs === undefined || nowMs - c.lastHeatSentAtMs >= HEAT_INTERVAL_MS)
      ) {
        heatJson ??= JSON.stringify(sparseHeat(world));
        extras += `,"heat":${heatJson}`;
        c.lastHeatSentAtMs = nowMs;
      }

      // Recipient-only Floor-order state, when it changed (countdowns refreshed <= 1/s).
      const floorJson = c.clientId ? floorOrdersDeltaJson(c, nowMs) : null;
      const floorPart = floorJson ? `,"floorOrders":${floorJson}` : '';
      const w2Part = wave2PartFor(c, true);

      c.socket.send(
        `${head},"stats":{${statsCore}${extras}},"hands":${handsJson}${floorPart}${w2Part}}`,
      );
    }
  }

  function clearPendingTimers(): void {
    if (pendingPresenceTimer) {
      clearTimeout(pendingPresenceTimer);
      pendingPresenceTimer = null;
    }
  }

  return {
    computeDriverScoreSig,
    hasPresenceScoreChanged,
    buildPresenceMessage,
    schedulePresenceBroadcast,
    buildDeltaMessage,
    buildWelcome,
    broadcastDelta,
    clearPendingTimers,
  };
}
