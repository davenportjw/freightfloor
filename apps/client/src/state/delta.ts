/**
 * Pure client delta application & wire-rehydration helpers.
 *
 * Extracted from `state.ts` to keep `ClientStore` lean while preserving 100%
 * of wire quantization, event ring-buffer, value series, heat map, and side-state
 * semantics.
 */
import {
  dequantiseCoord,
  FORKLIFT_CLASSES,
  isTimedRun,
  RUN_MODES,
  type ActiveCrisis,
  type BayWindow,
  type CommanderSquadState,
  type CoopWaveState,
  type ForkliftClass,
  type HeatLayer,
  type HeatRoomState,
  type OrderDelta,
  type QuantisedVehicleDelta,
  type RunMode,
  type ValueSample,
  type VehicleDecision,
} from '@warehouse/protocol';
import {
  defaultTacticsFor,
  type Archetype,
  type CardHand,
  type Order,
  type Point,
  type SimEvent,
  type Vehicle,
  type VehicleType,
  type World,
} from '@warehouse/sim';
import type { RenderVehicleOverlay } from '../renderer.js';

export const EVENT_CAP = 120;
export const BRAIN_LOG_CAP = 120;
/** Client-side cap on the value series (the sim keeps 300 too). */
export const SERIES_CAP = 300;

export const VEHICLE_TYPES: VehicleType[] = ['reach', 'counterbalance', 'turret', 'pallet_jack', 'forklift', 'agv'];
export const ARCHETYPES: Archetype[] = ['Sprinter', 'Steady', 'Batcher', 'Opportunist', 'Strategist'];

export interface GuideInfo {
  kind: string;
  x?: number;
  y?: number;
  text?: string;
  inRange?: boolean;
  stow?: boolean;
  order?: {
    id: number;
    bay?: string;
    slot?: { rackId: string; level?: 0 | 1 | 2; key?: string; rx?: number; ry?: number; ax?: number; ay?: number };
    putaway?: { rackId: string; level?: 0 | 1 | 2; key?: string; rx?: number; ry?: number; ax?: number; ay?: number } | null;
  };
}

/** Per-vehicle data that the sim Vehicle type has no slot for. */
export interface VehicleSideState {
  /** Latest brain reason text (lastReason) — shown without model/latency unless a real decision matches. */
  reasons: Map<string, string>;
  /** Server-computed guidance for human-driven vehicles. */
  guides: Map<string, GuideInfo>;
  /** Real brain-call metadata (delta.decision or `decision` events). */
  decisions: Map<string, VehicleDecision>;
  /** Last real `cards` (contract draft) decision per vehicle; survives later contract/tactics calls. */
  cardDecisions: Map<string, VehicleDecision>;
}

export function createSideState(): VehicleSideState {
  return { reasons: new Map(), guides: new Map(), decisions: new Map(), cardDecisions: new Map() };
}

export interface ApplyDeltaOptions {
  /** Accept the server pose for our own vehicle (no input in flight, so nothing to predict). */
  acceptMyPose?: boolean;
}

export interface BrainLogEntry {
  t: number;
  vid: string | null;
  kind: string;
  text: string;
  model?: string;
  latencyMs?: number;
  error?: boolean;
}

/** `[x0,y0,x1,y1,...]` → `[{x,y},...]` (drops a trailing odd value). */
export function unflattenPath(flat: readonly number[]): Point[] {
  const out: Point[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ x: flat[i], y: flat[i + 1] });
  return out;
}

/**
 * Merge incoming server events (emit order = oldest-first) into a newest-first
 * list capped at `cap`.
 */
export function mergeEvents<T>(existingNewestFirst: readonly T[], incomingOldestFirst: readonly T[], cap = EVENT_CAP): T[] {
  const merged = [...incomingOldestFirst].reverse().concat(existingNewestFirst);
  if (merged.length > cap) merged.length = cap;
  return merged;
}

/** Append value samples strictly newer than the last one we hold, then trim to `cap` (in place). */
export function appendSeries(
  series: ValueSample[],
  samples: readonly ValueSample[],
  cap = SERIES_CAP,
): ValueSample[] {
  let lastT = series.length ? series[series.length - 1].t : -Infinity;
  for (const s of samples) {
    if (s.t > lastT) {
      series.push(s);
      lastT = s.t;
    }
  }
  if (series.length > cap) series.splice(0, series.length - cap);
  return series;
}

/**
 * `delta.hands` carries ONLY the recipient's own hand (`{}` when it has none). Merge it into
 * the client's card map so the agent hands from the welcome snapshot survive (in place).
 */
export function mergeOwnHand(
  cards: Record<string, CardHand>,
  incoming: Record<string, CardHand>,
  myClientId: string | null | undefined,
): Record<string, CardHand> {
  for (const [k, hand] of Object.entries(incoming)) cards[k] = hand;
  if (myClientId && !(myClientId in incoming)) delete cards[myClientId];
  return cards;
}

/** Rebuild a dense `w*h` heat array from the sparse server layer. */
export function denseHeat(layer: HeatLayer): Float32Array {
  const dense = new Float32Array(layer.w * layer.h);
  for (const [idx, value] of layer.cells) {
    if (idx >= 0 && idx < dense.length) dense[idx] = value;
  }
  return dense;
}

function eventVid(ev: SimEvent): string | null {
  return typeof ev.vid === 'string' ? ev.vid : null;
}

export function brainEntryFromEvent(ev: SimEvent): BrainLogEntry | null {
  if (ev.type !== 'decision' && ev.type !== 'retune' && ev.type !== 'brain_error') return null;
  return {
    t: ev.t,
    vid: eventVid(ev),
    kind: typeof ev.kind === 'string' ? ev.kind : ev.type,
    text: ev.text,
    model: typeof ev.model === 'string' ? ev.model : undefined,
    latencyMs: typeof ev.latencyMs === 'number' ? ev.latencyMs : undefined,
    error: ev.type === 'brain_error',
  };
}

/**
 * Build a client-side Vehicle for an id that first appears in a delta (a vehicle that
 * joined after our welcome snapshot). Only structural defaults are used; every visible
 * field is overwritten from the delta immediately afterwards.
 */
export function makeClientVehicle(d: QuantisedVehicleDelta): Vehicle {
  const x = typeof d.qx === 'number' ? dequantiseCoord(d.qx) : (d.px ?? 0);
  const y = typeof d.qy === 'number' ? dequantiseCoord(d.qy) : (d.py ?? 0);
  const strategy = (ARCHETYPES as string[]).includes(d.strategy ?? '') ? (d.strategy as Archetype) : 'Steady';
  const type = (VEHICLE_TYPES as string[]).includes(d.type ?? '') ? (d.type as VehicleType) : 'forklift';
  return {
    id: d.id,
    type,
    strategy,
    human: Boolean(d.human),
    extra: Boolean(d.extra),
    isPlayerVehicle: d.id.startsWith('DRV-'),
    ownerClientId: null,
    controlledByClientId: null,
    playerOpaqueId: null,
    isBot: false,
    px: x,
    py: y,
    angle: d.angle ?? 0,
    tile: { x: Math.floor(x), y: Math.floor(y) },
    moveTo: null,
    path: [],
    state: (d.state as Vehicle['state']) ?? 'idle',
    orders: [],
    cargo: [],
    battery: d.battery ?? 0,
    fork: d.fork ?? 0,
    forkTarget: d.fork ?? 0,
    timer: 0,
    wait: 0,
    stuck: 0,
    waitKey: null,
    waitRespect: true,
    stunnedUntil: d.stunnedUntil ?? 0,
    idleSince: 0,
    energySince: 0,
    deliveries: d.deliveries ?? 0,
    incidents: d.incidents ?? 0,
    nearMisses: d.nearMisses ?? 0,
    skids: d.skids ?? 0,
    palletDrops: d.palletDrops ?? 0,
    chargerIdx: -1,
    speedNow: d.speedNow ?? 0,
    braking: false,
    humanCharging: false,
    msg: '',
    driver: d.driver ?? null,
    input: { up: false, down: false, left: false, right: false },
    sPts: d.sPts ?? 0,
    sShipped: d.sShipped ?? 0,
    hzSeen: new Set<number>(),
    hold: null,
    pushing: null,
    skidRolled: false,
    bank: 0,
    aiValue: 0,
    lastTot: 0,
    tactics: defaultTacticsFor(strategy),
    brainError: null,
    lastDecision: null,
    lastTacticsReqAt: 0,
    target: null,
    autopilot: Boolean(d.autopilot),
    directive: d.directive ? ({ ...d.directive } as Vehicle['directive']) : null,
    runMode: d.runMode ?? 'blitz',
    runStartedAt: d.runStartedAt ?? null,
    runEndsAt: d.runEndsAt ?? null,
    runGraceUntil: null,
    runPts: d.runPts ?? d.sPts ?? 0,
    runDeliveries: d.runDeliveries ?? d.deliveries ?? 0,
    runOnTime: d.runOnTime ?? d.deliveries ?? 0,
    runIncidents: d.runIncidents ?? d.incidents ?? 0,
    streak: d.streak ?? 0,
    bestStreak: d.bestStreak ?? 0,
    runFinished: Boolean(d.runFinished),
    combo: d.combo,
    comboBest: d.comboBest,
    fareTrips: d.fareTrips,
    speedyTrips: d.speedyTrips,
    ...(d.dailyKey !== undefined ? { dailyKey: d.dailyKey } : {}),
    ...(d.runTape !== undefined ? { runTape: d.runTape } : {}),
    ...(d.chassis && (FORKLIFT_CLASSES as readonly string[]).includes(d.chassis) ? { chassis: d.chassis } : {}),
    ...(d.cosmetics && typeof d.cosmetics === 'object' ? { cosmetics: { ...d.cosmetics } } : {}),
    ...(typeof d.sway === 'number' ? { sway: d.sway } : {}),
    ...(typeof d.swayWarn === 'number' ? { swayWarn: d.swayWarn } : {}),
    ...(typeof d.nearMissStreak === 'number' ? { nearMissStreak: d.nearMissStreak } : {}),
    ...(d.buzzerGraceUntil !== undefined ? { buzzerGraceUntil: d.buzzerGraceUntil } : {}),
    ...(typeof d.honkAt === 'number' ? { honkAt: d.honkAt } : {}),
    ...(d.heatRoomCode !== undefined ? { heatRoomCode: d.heatRoomCode } : {}),
    ...(d.commanderId !== undefined ? { commanderId: d.commanderId } : {}),
    ...(typeof d.isCommanderSquad === 'boolean' ? { isCommanderSquad: d.isCommanderSquad } : {}),
  };
}

/** Merge incoming wire orders into `w.orders`, preserving Wave 1 `trait` and `freshness`. */
export function applyOrdersDelta(w: World, incoming: readonly OrderDelta[]): void {
  w.orders = incoming.map((o) => {
    const next = { ...o } as unknown as Order;
    if (o.trait !== undefined) next.trait = o.trait;
    if (typeof o.freshness === 'number') next.freshness = o.freshness;
    return next;
  });
}

/** Merge incoming `activeCrisis` (`null` clears; `undefined` leaves current value unchanged). */
export function applyActiveCrisisDelta(w: World, activeCrisis: ActiveCrisis | null | undefined): void {
  if (activeCrisis === undefined) return;
  w.activeCrisis = activeCrisis
    ? { ...activeCrisis, targetBays: [...activeCrisis.targetBays] }
    : null;
}

/** Merge incoming `bayWindows` (`null` clears; `undefined` leaves current value unchanged). */
export function applyBayWindowsDelta(
  w: World,
  bayWindows: Record<string, BayWindow> | null | undefined,
): void {
  if (bayWindows === undefined) return;
  if (bayWindows === null) {
    w.bayWindows = undefined;
    return;
  }
  const next: Record<string, BayWindow> = {};
  for (const [bayId, win] of Object.entries(bayWindows)) {
    next[bayId] = { ...win };
  }
  w.bayWindows = next;
}

/** Merge incoming `coopWave` (`null` clears; `undefined` leaves current value unchanged). */
export function applyCoopWaveDelta(w: World, coopWave: CoopWaveState | null | undefined): void {
  if (coopWave === undefined) return;
  w.coopWave = coopWave
    ? {
        ...coopWave,
        activeMutators: [...coopWave.activeMutators],
        voteOptions: [...coopWave.voteOptions],
        voteCounts: { ...coopWave.voteCounts },
      }
    : null;
}

/** Clone a per-player scoped Blitz Heat room state for immutable store updates. */
export function cloneHeatRoomState(heatRoom: HeatRoomState | null): HeatRoomState | null {
  if (!heatRoom) return null;
  return {
    ...heatRoom,
    players: heatRoom.players.map((p) => ({ ...p })),
  };
}

/** Clone a per-player scoped Shift Commander squad state for immutable store updates. */
export function cloneCommanderSquadState(squad: CommanderSquadState | null): CommanderSquadState | null {
  if (!squad) return null;
  return {
    ...squad,
    squadVids: [...squad.squadVids],
  };
}

/**
 * Applies quantised vehicle deltas (`qx, qy` in 1/32 tile units) to the client World.
 * Vehicles missing from the delta are removed; new ids are created.
 */
export function applyQuantisedDelta(
  w: World,
  deltas: QuantisedVehicleDelta[],
  myVid: string | null,
  overlays: Map<string, RenderVehicleOverlay>,
  side: VehicleSideState = createSideState(),
  opts: ApplyDeltaOptions = {},
): void {
  const byId = new Map<string, Vehicle>();
  for (const v of w.vehicles) byId.set(v.id, v);

  const seen = new Set<string>();
  const ordered: Vehicle[] = [];
  for (const d of deltas) {
    let v = byId.get(d.id);
    if (!v) {
      v = makeClientVehicle(d);
      byId.set(d.id, v);
    }
    seen.add(v.id);
    ordered.push(v);

    const targetX = typeof d.qx === 'number' ? dequantiseCoord(d.qx) : typeof d.px === 'number' ? d.px : v.px;
    const targetY = typeof d.qy === 'number' ? dequantiseCoord(d.qy) : typeof d.py === 'number' ? d.py : v.py;

    const isAutopilot = typeof d.autopilot === 'boolean' ? d.autopilot : Boolean(v.autopilot);

    // Our own driven vehicle is predicted locally and corrected by `ack`, unless no input is in flight or Co-Pilot autopilot is steering.
    if (v.id !== myVid || opts.acceptMyPose || isAutopilot) {
      v.px = targetX;
      v.py = targetY;
      v.tile = { x: Math.floor(targetX), y: Math.floor(targetY) };
      if (typeof d.angle === 'number') v.angle = d.angle;
      if (typeof d.speedNow === 'number') v.speedNow = d.speedNow;
      if (!v.human || isAutopilot) {
        if ((v.speedNow ?? 0) > 0.05) {
          v.moveTo = {
            x: Math.floor(targetX + Math.cos(v.angle) * 0.48),
            y: Math.floor(targetY + Math.sin(v.angle) * 0.48),
          };
        } else {
          v.moveTo = null;
        }
      }
    }

    if (typeof d.state === 'string') v.state = d.state as Vehicle['state'];
    if (typeof d.battery === 'number') v.battery = d.battery;
    if (typeof d.fork === 'number') {
      // Server-authoritative: sync the target too, so local stepHuman prediction
      // doesn't lerp toward a stale forkTarget and fight the next snapshot.
      v.fork = d.fork;
      v.forkTarget = d.fork;
    }
    if (Array.isArray(d.cargo)) v.cargo = d.cargo;
    if (Array.isArray(d.orders)) v.orders = d.orders;
    if (typeof d.human === 'boolean') {
      v.human = d.human;
      if (!d.human && d.driver === undefined) v.driver = null;
    }
    if (d.driver !== undefined) v.driver = d.driver;
    if (typeof d.humanCharging === 'boolean') v.humanCharging = d.humanCharging;
    if (typeof d.autopilot === 'boolean') v.autopilot = d.autopilot;
    if (d.directive !== undefined) {
      v.directive = d.directive ? ({ ...d.directive } as Vehicle['directive']) : null;
    }
    if (typeof d.strategy === 'string' && (ARCHETYPES as string[]).includes(d.strategy)) {
      v.strategy = d.strategy as Archetype;
    }
    if (typeof d.type === 'string' && (VEHICLE_TYPES as string[]).includes(d.type)) v.type = d.type as VehicleType;
    if (typeof d.braking === 'boolean') v.braking = d.braking;
    if (typeof d.stunnedUntil === 'number') v.stunnedUntil = d.stunnedUntil;
    if (typeof d.sPts === 'number') v.sPts = d.sPts;
    if (typeof d.sShipped === 'number') v.sShipped = d.sShipped;
    if (typeof d.msg === 'string') v.msg = d.msg;
    if (typeof d.incidents === 'number') v.incidents = d.incidents;
    if (typeof d.nearMisses === 'number') v.nearMisses = d.nearMisses;
    if (typeof d.skids === 'number') v.skids = d.skids;
    if (typeof d.palletDrops === 'number') v.palletDrops = d.palletDrops;
    if (typeof d.deliveries === 'number') v.deliveries = d.deliveries;
    if (d.runMode && (RUN_MODES as readonly string[]).includes(d.runMode)) v.runMode = d.runMode as RunMode;
    if (d.dailyKey !== undefined) v.dailyKey = d.dailyKey;
    if (d.runTape !== undefined) v.runTape = d.runTape;
    if (d.runStartedAt !== undefined) {
      if (!(v.id === myVid && isTimedRun(v.runMode) && v.runStartedAt !== null && d.runStartedAt === null)) {
        v.runStartedAt = d.runStartedAt;
      }
    }
    if (d.runEndsAt !== undefined) {
      if (!(v.id === myVid && isTimedRun(v.runMode) && v.runEndsAt !== null && d.runEndsAt === null)) {
        v.runEndsAt = d.runEndsAt;
      }
    }
    if (typeof d.runPts === 'number') v.runPts = d.runPts;
    if (typeof d.runDeliveries === 'number') v.runDeliveries = d.runDeliveries;
    if (typeof d.runOnTime === 'number') v.runOnTime = d.runOnTime;
    if (typeof d.runIncidents === 'number') v.runIncidents = d.runIncidents;
    if (typeof d.streak === 'number') v.streak = d.streak;
    if (typeof d.bestStreak === 'number') v.bestStreak = d.bestStreak;
    if (typeof d.runFinished === 'boolean') {
      const effectiveEnd =
        v.buzzerGraceUntil != null && v.runEndsAt != null
          ? Math.max(v.runEndsAt, v.buzzerGraceUntil)
          : v.runEndsAt;
      if (
        !(
          v.id === myVid &&
          isTimedRun(v.runMode) &&
          v.runFinished &&
          !d.runFinished &&
          effectiveEnd != null &&
          w.t >= effectiveEnd
        )
      ) {
        v.runFinished = d.runFinished;
      }
    }
    if (typeof d.combo === 'number') v.combo = d.combo;
    if (typeof d.comboBest === 'number') v.comboBest = d.comboBest;
    if (typeof d.fareTrips === 'number') v.fareTrips = d.fareTrips;
    if (typeof d.speedyTrips === 'number') v.speedyTrips = d.speedyTrips;
    if (d.chassis !== undefined && (FORKLIFT_CLASSES as readonly string[]).includes(d.chassis)) {
      v.chassis = d.chassis as ForkliftClass;
    }
    if (d.cosmetics !== undefined && d.cosmetics && typeof d.cosmetics === 'object') {
      v.cosmetics = { ...d.cosmetics };
    }
    // Server omits zero sway / swayWarn on human/full deltas to save bandwidth; reset when omitted there.
    const hasHumanOrFullTelemetry = typeof d.battery === 'number' || Array.isArray(d.cargo);
    if (typeof d.sway === 'number') v.sway = d.sway;
    else if (hasHumanOrFullTelemetry) v.sway = 0;
    if (typeof d.swayWarn === 'number') v.swayWarn = d.swayWarn;
    else if (hasHumanOrFullTelemetry) v.swayWarn = 0;
    if (typeof d.nearMissStreak === 'number') v.nearMissStreak = d.nearMissStreak;
    else if (Array.isArray(d.cargo)) v.nearMissStreak = 0;
    if (d.buzzerGraceUntil !== undefined) v.buzzerGraceUntil = d.buzzerGraceUntil;
    else if (v.buzzerGraceUntil != null && w.t >= v.buzzerGraceUntil) v.buzzerGraceUntil = null;
    if (typeof d.honkAt === 'number') v.honkAt = d.honkAt;
    if (d.heatRoomCode !== undefined) v.heatRoomCode = d.heatRoomCode;
    if (d.commanderId !== undefined) v.commanderId = d.commanderId;
    if (typeof d.isCommanderSquad === 'boolean') v.isCommanderSquad = d.isCommanderSquad;
    if (typeof d.extra === 'boolean') v.extra = d.extra;
    if (d.tactics && typeof d.tactics === 'object') v.tactics = { ...v.tactics, ...d.tactics };
    if (Array.isArray(d.path)) v.path = unflattenPath(d.path);
    if (d.brainError !== undefined) v.brainError = d.brainError;
    // Order choice for manual drivers: undefined = unchanged, null = cleared (choice made / lapsed).
    if (d.fareOffer !== undefined) {
      v.fareOffer = d.fareOffer ? { ...d.fareOffer, options: d.fareOffer.options.map((o) => ({ ...o })) } : null;
    }
    if (d.rivalId !== undefined) v.rivalId = d.rivalId;
    if (d.human === false) v.fareOffer = null;

    if (typeof d.lastReason === 'string' && d.lastReason) side.reasons.set(v.id, d.lastReason);
    if (d.decision) {
      side.decisions.set(v.id, d.decision);
      if (d.decision.kind === 'cards') side.cardDecisions.set(v.id, d.decision);
      v.lastDecision = {
        id: `${v.id}-${d.decision.kind}-${d.decision.t}`,
        kind: d.decision.kind,
        reason: d.decision.reason,
        model: d.decision.model,
        latencyMs: d.decision.latencyMs,
        ...(d.decision.output ? { output: d.decision.output } : {}),
        ...(d.decision.confidence !== undefined ? { confidence: d.decision.confidence } : {}),
        t: d.decision.t,
      };
    }

    if (d.guide && typeof d.guide === 'object') {
      const g = d.guide as GuideInfo;
      const prev = side.guides.get(v.id);
      // Light deltas omit the text; keep the last text while the target kind is unchanged.
      const text = typeof g.text === 'string' ? g.text : prev && prev.kind === g.kind ? prev.text : undefined;
      side.guides.set(v.id, {
        kind: g.kind,
        x: g.x,
        y: g.y,
        inRange: g.inRange,
        text,
        ...(g.stow !== undefined ? { stow: g.stow } : {}),
        ...(g.order !== undefined ? { order: g.order } : {}),
      });
    } else if (d.guide === null) {
      side.guides.delete(v.id);
    }

    const prevOv = overlays.get(v.id) ?? {};
    overlays.set(v.id, {
      ...prevOv,
      // Light deltas omit brainThinking: keep the last known value instead of flickering to false.
      brainThinking: typeof d.brainThinking === 'boolean' ? d.brainThinking : prevOv.brainThinking,
      brainError: d.brainError !== undefined ? d.brainError : prevOv.brainError,
    });
  }

  if (deltas.length > 0) {
    // Server deltas always list every vehicle on the floor: drop the ones that left.
    w.vehicles = ordered;
    for (const id of [...overlays.keys()]) if (!seen.has(id)) overlays.delete(id);
    for (const id of [...side.guides.keys()]) if (!seen.has(id)) side.guides.delete(id);
  }
}
