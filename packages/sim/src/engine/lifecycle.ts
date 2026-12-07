import { isTimedRun } from '@warehouse/protocol';
import {
  type Archetype,
  BASE_AI,
  type CardHand,
  type DayHistoryEntry,
  type DecisionJournalEntry,
  type DifficultyInput,
  getSiteTheme,
  type HallEntry,
  type Hazard,
  MAX_TIER,
  type Order,
  type Phase,
  type PlayerSession,
  SIM_VERSION,
  type SimEvent,
  type Slot,
  type ValueSample,
  type Vehicle,
  type World,
  type WorldSnapshotV5,
} from '../types.js';
import { buildMap, isBlocked } from '../map.js';
import { diffOf, normalizeDifficulty, STRAT_ORDER } from './constants.js';
import {
  clockText,
  dayIndex,
  defaultTacticsFor,
  emit,
  emptyStats,
  emptyStrat,
  rng,
  shiftName,
} from './rng.js';
import { isManualHuman, stratOf } from './helpers.js';
import { nextLeg } from './navigation.js';
import { cardsResolveShift } from './cards.js';
import {
  computeBlitzPacePts,
  computeBlitzPaceShipped,
  computeDriverPpm,
  setComboStep,
} from './fare.js';
import {
  addVehicle,
  checkFacilityExpansion,
  compactFacilityIfNeeded,
  makeVehicles,
  parseDriverRunInfo,
} from './vehicles.js';
import { emitTacticsRequest } from './brainSeams.js';
import { resolveDifficultyVotes } from './commands.js';
import { buildSiteBayWindows } from './siteRules.js';

// ---------- Shift / day rollover ----------
export function leaderboard(w: World) {
  const activeRows = w.vehicles
    .filter((v) => !v.isBot && !v.isCommanderSquad)
    .map((v) => {
      const info = v.human ? parseDriverRunInfo(v.driver || v.id) : null;
      const shipped = v.human ? Math.max(v.runDeliveries ?? 0, v.sShipped ?? 0) : v.sShipped;
      const onTime = v.human ? (v.runOnTime ?? shipped) : shipped;
      const onTimePct = shipped > 0 ? Math.min(100, Math.round((onTime / shipped) * 100)) : 100;
      return {
        id: v.id,
        vehicleId: v.id,
        strat: stratOf(v),
        pts: v.sPts,
        blitzPts: computeBlitzPacePts(w, v),
        blitzShipped: computeBlitzPaceShipped(w, v),
        shipped,
        human: v.human,
        driver: v.driver || v.id,
        baseName: info ? info.baseName : v.driver || v.id,
        runNumber: info ? info.runNumber : 1,
        completedRun: Boolean(v.human && v.runFinished),
        type: v.type,
        runMode: v.runMode,
        streak: v.streak ?? 0,
        bestStreak: Math.max(v.bestStreak ?? 0, v.streak ?? 0),
        onTimePct,
        comboBest: v.comboBest ?? 1,
        speedyTrips: v.speedyTrips ?? 0,
        fareTrips: v.fareTrips ?? 0,
        incidents: v.human ? (v.runIncidents ?? v.incidents ?? 0) : (v.incidents ?? 0),
        ppm: computeDriverPpm(w, v),
      };
    });

  const archivedRows = (w.completedRuns ?? [])
    .filter(
      (rec) =>
        !activeRows.some(
          (a) =>
            a.human &&
            a.baseName.toLowerCase() === rec.baseName.toLowerCase() &&
            a.runNumber === rec.runNumber,
        ),
    )
    .map((rec) => {
      const onTime = rec.onTime ?? rec.shipped;
      const onTimePct =
        rec.shipped > 0 ? Math.min(100, Math.round((onTime / rec.shipped) * 100)) : 100;
      return {
        id: rec.id,
        vehicleId: rec.vehicleId,
        strat: 'Human' as const,
        pts: rec.pts,
        blitzPts: rec.pts,
        blitzShipped: rec.shipped,
        shipped: rec.shipped,
        human: true,
        driver: rec.driver,
        baseName: rec.baseName,
        runNumber: rec.runNumber,
        completedRun: true,
        type: rec.type,
        runMode: rec.runMode,
        streak: rec.streak ?? 0,
        bestStreak: Math.max(rec.bestStreak ?? 0, rec.streak ?? 0),
        onTimePct,
        comboBest: rec.comboBest ?? 1,
        speedyTrips: rec.speedyTrips ?? 0,
        fareTrips: rec.fareTrips ?? 0,
        incidents: rec.incidents ?? 0,
        ppm: rec.ppm ?? 0,
      };
    });

  return [...activeRows, ...archivedRows].sort((a, b) => b.pts - a.pts || b.shipped - a.shipped);
}

export function blitzLeaderboard(w: World) {
  return leaderboard(w)
    .map((r) => ({
      ...r,
      shipped: r.blitzShipped ?? r.shipped,
    }))
    .sort((a, b) => b.blitzPts - a.blitzPts || b.shipped - a.shipped || b.ppm - a.ppm);
}

export function onShiftEnd(w: World): void {
  cardsResolveShift(w);
  const lb = leaderboard(w);
  const lbl = shiftName(w.t - 1);
  emit(
    w,
    'shift',
    `Shift ${lbl} final: ${lb
      .slice(0, 3)
      .map((r) => `${r.id} ${Math.round(r.pts)}`)
      .join(', ')}.`,
  );
  lb.forEach((r, i) => {
    if (!r.human) return;
    w.totals.humanShifts++;
    if (i === 0) w.totals.wins++;
    emit(
      w,
      'shift',
      `${r.driver === 'you' ? 'You' : r.driver} finished #${i + 1} of ${lb.length} in ${r.id} with ${Math.round(r.pts)} pts${i === 0 ? '. Shift win!' : '.'}`,
      { vid: r.id },
    );
  });
  const D = diffOf(w);
  const shiftLabel = `Day ${dayIndex(w.t - 1) + 1} · Shift ${lbl}`;
  const hallRows = [lb[0], lb.find((r) => r.human)].filter(
    (r, i, a): r is NonNullable<typeof r> => !!r && r.pts > 0 && a.indexOf(r) === i,
  );
  hallRows.forEach((r) =>
    w.hallOfFame.push({
      shift: shiftLabel,
      id: r.id,
      strat: r.strat,
      human: r.human,
      driver: r.driver,
      pts: Math.round(r.pts),
      scored: Math.round(r.pts * D.score),
      diff: w.difficulty,
    }),
  );
  w.hallOfFame.sort((a, b) => b.scored - a.scored);
  if (w.hallOfFame.length > 10) w.hallOfFame.length = 10;

  w.vehicles.forEach((v) => {
    // Bank only what has not been banked yet. Active Blitz humans keep their sPts across
    // the rollover (their run is not over), so remember how much of it is already banked;
    // a finished-but-not-evicted vehicle is banked once and zeroed like everyone else.
    v.bank += (v.sPts ?? 0) - (v.bankedPts ?? 0);
    if (v.human && isTimedRun(v.runMode) && !v.runFinished) {
      v.bankedPts = v.sPts ?? 0;
      return;
    }
    v.sPts = 0;
    v.bankedPts = 0;
    v.sShipped = 0;
    setComboStep(v, 0);
    v.streak = 0;
  });

  // Apply difficulty votes at shift change
  resolveDifficultyVotes(w);

  // Emit tactics DecisionRequests for Strategist / tunable AI agents instead of rule-based retune
  w.vehicles.forEach((v) => {
    if (!isManualHuman(v) && v.strategy === 'Strategist') {
      emitTacticsRequest(w, v);
    }
  });

  w.shift = emptyStats();
  w.shiftTime = 0;
  w.completedRuns = [];
}

export function onDayEnd(w: World, idx: number): void {
  const d = w.day;
  const per = {} as DayHistoryEntry['per'];
  STRAT_ORDER.forEach((s) => {
    const b = d.byStrat[s];
    per[s] = {
      shipped: b.shipped,
      onTimePct: b.shipped ? Math.round((100 * b.onTime) / b.shipped) : null,
      incidents: b.incidents,
      kwhPerOrder: b.shipped ? +(b.kwh / b.shipped).toFixed(2) : null,
    };
  });
  const ai = (STRAT_ORDER.slice(0, 5) as Archetype[]).sort(
    (a, b) =>
      per[b].shipped - 2 * per[b].incidents - (per[a].shipped - 2 * per[a].incidents),
  );
  const onTimePct = d.shipped ? Math.round((100 * d.onTime) / d.shipped) : null;
  w.history.push({
    day: idx + 1,
    shipped: d.shipped,
    onTimePct,
    incidents: d.incidents,
    nearMisses: d.nearMisses,
    lost: d.lost,
    damaged: d.damaged,
    poaches: d.poaches,
    per,
    winner: ai[0],
    tuned: { ...w.tuned },
  });
  w.totals.days++;
  emit(
    w,
    'day',
    `Day ${idx + 1} closed: ${d.shipped} shipped, ${onTimePct ?? '—'}% on time, ${d.incidents} incidents. Best strategy: ${ai[0]}.`,
  );
  w.day = emptyStats();
}

// ---------- Factory Break Phases ----------
export function setPhase(w: World, p: Phase): void {
  if (w.phase === p) return;
  const prev = w.phase;
  w.phase = p;
  if (p === 'winding_down') {
    w.pendingDecisions = [];
    for (const v of w.vehicles) {
      if (isManualHuman(v)) continue;
      nextLeg(w, v);
    }
    emit(w, 'phase', `Factory winding down for break at ${clockText(w.t)}.`, {
      from: prev,
      phase: p,
    });
  } else if (p === 'break') {
    w.pendingDecisions = [];
    compactFacilityIfNeeded(w);
    emit(w, 'phase', `Factory break started at ${clockText(w.t)}.`, {
      from: prev,
      phase: p,
    });
  } else if (p === 'resuming') {
    w.resumeCountdown = 10;
    emit(w, 'phase', `Shift resumes in 10 s.`, { from: prev, phase: p, resumesIn: 10 });
  } else if (p === 'running') {
    w.resumeCountdown = 0;
    for (const v of w.vehicles) {
      if (!isManualHuman(v) && v.state === 'parked') {
        v.state = 'idle';
        v.idleSince = w.t;
      }
    }
    emit(w, 'phase', `Factory shift running at ${clockText(w.t)}.`, {
      from: prev,
      phase: p,
    });
  }
}

// ---------- Create World, v5 Serialize & Restore ----------
export interface CreateWorldOptions {
  siteId?: string;
  seed?: number;
  tier?: number;
  agents?: number;
  difficulty?: DifficultyInput;
  phase?: Phase;
}

export function createWorld(
  optsOrSaved?: CreateWorldOptions | WorldSnapshotV5 | string | null,
): World {
  if (typeof optsOrSaved === 'string') {
    optsOrSaved = { siteId: optsOrSaved };
  }
  if (optsOrSaved && ('version' in optsOrSaved || 'v' in optsOrSaved)) {
    return restore(optsOrSaved as WorldSnapshotV5);
  }
  const opts = (optsOrSaved || {}) as CreateWorldOptions;
  const tier0 = Math.max(0, Math.min(MAX_TIER, opts.tier ?? 0));
  const seed = opts.seed ?? 20261015;
  const siteId = opts.siteId ?? 'den-1';
  const map = buildMap(tier0, siteId);
  const diff = opts.difficulty ? normalizeDifficulty(opts.difficulty) ?? 'normal' : 'normal';

  const events: SimEvent[] = [];
  const spills: Hazard[] = [];
  const cards: Record<string, CardHand> = {};
  const valueSeries: ValueSample[] = [];
  const hallOfFame: HallEntry[] = [];
  const decisionJournal: DecisionJournalEntry[] = [];

  const w: World = {
    version: SIM_VERSION,
    siteId,
    seed,
    rngState: seed,
    t: 0,
    shiftTime: 0,
    tier: tier0,
    phase: opts.phase ?? 'running',
    resumeCountdown: 0,
    map,
    vehicleSeq: BASE_AI,
    nextOrderId: 1000,
    nextHazardId: 0,
    nextDecisionSeq: 0,
    nextTransferSeq: 0,
    nextPlayerSeq: 0,
    cardSeq: 0,
    cones: new Set<string>(),
    orders: [],
    vehicles: [],
    bays: map.bays.map((b) => ({
      id: b.id,
      load: 0,
      cap: 8,
      departUntil: 0,
      isTransferBay: b.isTransferBay,
      label: b.label,
    })),
    spills,
    hazards: spills,
    markers: [],
    rushUntil: 0,
    deliveries: [],
    incidentLog: [],
    events,
    log: events,
    history: [],
    difficulty: diff,
    difficultyVotes: {},
    cards,
    hands: cards,
    valueSeries,
    series: valueSeries,
    hallOfFame,
    hall: hallOfFame,
    humanValue: 0,
    agentValue: 0,
    aiShift: -1,
    totals: {
      shipped: 0,
      onTime: 0,
      incidents: 0,
      lost: 0,
      days: 0,
      wins: 0,
      humanShifts: 0,
      cardDeals: 0,
      cardsDone: 0,
      aiCardsDone: 0,
      hazards: 0,
      skids: 0,
      palletDrops: 0,
      transfersOut: 0,
      transfersIn: 0,
      decisions: { reroute: 0, wait: 0, push: 0 },
    },
    day: emptyStats(),
    shift: emptyStats(),
    tuned: defaultTacticsFor('Strategist'),
    heat: new Float32Array(map.w * map.h),
    listeners: [],
    marketTimer: 0,
    resumed: false,
    receivedTransferIds: new Set<string>(),
    nextInboundAt: 6,
    outboundTransfers: [],
    pendingDecisions: [],
    decisionJournal,
    decisions: decisionJournal,
    players: new Map(),
    completedRuns: [],
    activeCrisis: null,
    nextCrisisAt: undefined,
    bayWindows: buildSiteBayWindows({ siteId, map }),
    coopWave: null,
    coopVotes: {},
    heatRooms: {},
    commanderRuns: {},
  };
  w.rng = () => rng(w);

  const agentCount = opts.agents ?? BASE_AI;
  w.vehicles = makeVehicles(w, Math.min(agentCount, BASE_AI));
  for (let i = BASE_AI; i < agentCount; i++) {
    addVehicle(w, { silent: true });
  }
  checkFacilityExpansion(w);
  return w;
}

export function serialize(w: World): WorldSnapshotV5 {
  const cloneOrder = (o: Order): Order => ({
    ...o,
    slot: { ...o.slot },
    ...(o.putaway !== undefined ? { putaway: o.putaway ? { ...o.putaway } : null } : {}),
  });

  return {
    version: 5,
    v: 5,
    siteId: w.siteId,
    seed: w.seed,
    rngState: w.rngState,
    t: w.t,
    shiftTime: w.shiftTime,
    tier: w.tier,
    phase: w.phase,
    resumeCountdown: w.resumeCountdown,
    vehicleSeq: w.vehicleSeq,
    nextOrderId: w.nextOrderId,
    nextHazardId: w.nextHazardId,
    nextDecisionSeq: w.nextDecisionSeq,
    nextTransferSeq: w.nextTransferSeq,
    nextPlayerSeq: w.nextPlayerSeq,
    cardSeq: w.cardSeq,
    difficulty: w.difficulty,
    difficultyVotes: { ...w.difficultyVotes },
    rushUntil: w.rushUntil,
    humanValue: w.humanValue,
    agentValue: w.agentValue,
    aiShift: w.aiShift,
    totals: structuredClone(w.totals),
    day: structuredClone(w.day),
    shift: structuredClone(w.shift),
    tuned: { ...w.tuned },
    cones: [...w.cones],
    bays: w.bays.map((b) => ({ ...b })),
    orders: w.orders.map(cloneOrder),
    spills: w.spills.map((s) => ({ ...s })),
    vehicles: w.vehicles.map((v) => ({
      ...v,
      tile: { ...v.tile },
      moveTo: v.moveTo ? { ...v.moveTo } : null,
      path: v.path.map((p) => ({ ...p })),
      orders: v.orders.map(cloneOrder),
      cargo: v.cargo.map(cloneOrder),
      input: { ...v.input },
      hzSeen: [...v.hzSeen],
      tactics: { ...v.tactics },
      fareLog: (v.fareLog || []).map((f) => ({ ...f })),
      precisionArmed: v.precisionArmed ? { ...v.precisionArmed } : null,
      autopilot: Boolean(v.autopilot),
      directive: v.directive ? structuredClone(v.directive) : null,
      lastDecision: v.lastDecision ? { ...v.lastDecision } : null,
      lastBrainDecision: v.lastBrainDecision ? { ...v.lastBrainDecision } : null,
      cosmetics: v.cosmetics ? { ...v.cosmetics } : undefined,
      nearMissCooldowns: v.nearMissCooldowns ? { ...v.nearMissCooldowns } : undefined,
      target: v.target
        ? {
            ...v.target,
            order: v.target.order ? cloneOrder(v.target.order) : undefined,
          }
        : null,
    })),
    cards: structuredClone(w.cards),
    valueSeries: w.valueSeries.slice(-300).map((s) => ({ ...s })),
    hallOfFame: w.hallOfFame.map((h) => ({ ...h })),
    history: structuredClone(w.history.slice(-60)),
    events: structuredClone(w.events.slice(-200)),
    deliveries: structuredClone(w.deliveries.filter((d) => d.t > w.t - 120)),
    incidentLog: structuredClone(w.incidentLog.filter((d) => d.t > w.t - 120)),
    receivedTransferIds: [...w.receivedTransferIds],
    nextInboundAt: w.nextInboundAt,
    outboundTransfers: structuredClone(w.outboundTransfers.slice(-100)),
    pendingDecisions: structuredClone(w.pendingDecisions),
    decisionJournal: structuredClone(w.decisionJournal.slice(-200)),
    players: [...w.players.entries()].map(([k, v]) => [k, { ...v }]),
    heat: Array.from(w.heat),
    completedRuns: structuredClone(w.completedRuns || []),
    activeCrisis: w.activeCrisis ? structuredClone(w.activeCrisis) : null,
    nextCrisisAt: w.nextCrisisAt,
    bayWindows: w.bayWindows ? structuredClone(w.bayWindows) : undefined,
    coopWave: w.coopWave ? structuredClone(w.coopWave) : null,
    coopVotes: w.coopVotes ? { ...w.coopVotes } : {},
    heatRooms: w.heatRooms ? structuredClone(w.heatRooms) : {},
    commanderRuns: w.commanderRuns ? structuredClone(w.commanderRuns) : {},
  };
}

export function restore(snap: WorldSnapshotV5): World {
  const tier = Math.max(0, Math.min(MAX_TIER, snap.tier | 0));
  const siteId = snap.siteId || 'den-1';
  const map = buildMap(tier, siteId);
  const theme = getSiteTheme(siteId);
  const slotByRxRy = new Map<string, Slot>();
  for (const s of map.slots) slotByRxRy.set(`${s.rx},${s.ry}`, s);

  const dockKeys = new Set(map.westDocks.map((d) => `2,${d.y}`));
  const normalizeOrder = (o: Order): Order => {
    const matchedSlot = o.slot ? slotByRxRy.get(`${o.slot.rx},${o.slot.ry}`) : undefined;
    const slot: Slot = matchedSlot
      ? { ...matchedSlot, ...(o.slot?.level !== undefined ? { level: o.slot.level } : {}) }
      : o.slot && dockKeys.has(o.slot.key)
        ? { ...o.slot }
        : map.slots.length > 0
          ? {
              ...map.slots[Math.abs((o.id || 0) * 7) % map.slots.length]!,
              ...(o.slot?.level !== undefined ? { level: o.slot.level } : {}),
            }
          : { ...o.slot };
    let sku = o.sku;
    if (siteId !== 'den-1' && typeof sku === 'string' && sku.startsWith('SKU-') && !o.fromSite) {
      const item = theme.skuItems[Math.abs(o.id || 0) % theme.skuItems.length] ?? 'ITEM';
      const num = String(Math.abs(o.id || 0) % 1000).padStart(3, '0');
      sku = `${theme.skuPrefix}-${item}-${num}`;
    }
    const putawaySlot = o.putaway ? slotByRxRy.get(`${o.putaway.rx},${o.putaway.ry}`) : undefined;
    return {
      ...o,
      sku,
      slot,
      ...(o.putaway !== undefined
        ? {
            putaway: putawaySlot
              ? {
                  ...putawaySlot,
                  ...(o.putaway?.level !== undefined ? { level: o.putaway.level } : {}),
                }
              : null,
          }
        : {}),
    };
  };

  const orders: Order[] = (snap.orders || []).map(normalizeOrder);
  const orderById = new Map<number, Order>();
  orders.forEach((o) => orderById.set(o.id, o));

  const resolveOrderRef = (o: Order): Order => {
    const existing = orderById.get(o.id);
    if (existing) return existing;
    const copy = normalizeOrder(o);
    orderById.set(copy.id, copy);
    orders.push(copy);
    return copy;
  };

  const vehicles: Vehicle[] = (snap.vehicles || []).map((sv) => {
    const vOrders = (sv.orders || []).map(resolveOrderRef);
    const vCargo = (sv.cargo || []).map(resolveOrderRef);
    const rawTarget = sv.target;
    return {
      ...sv,
      tile: { ...sv.tile },
      moveTo: sv.moveTo ? { ...sv.moveTo } : null,
      path: (sv.path || []).map((p) => ({ ...p })),
      orders: vOrders,
      cargo: vCargo,
      input: { ...(sv.input || { up: false, down: false, left: false, right: false }) },
      hzSeen: new Set<number>(sv.hzSeen || []),
      tactics: sv.tactics ? { ...sv.tactics } : defaultTacticsFor(sv.strategy),
      autopilot: Boolean(sv.autopilot),
      directive: sv.directive ? structuredClone(sv.directive) : null,
      brainError: sv.brainError ?? null,
      lastDecision: sv.lastDecision ? { ...sv.lastDecision } : null,
      lastBrainDecision: sv.lastBrainDecision ? { ...sv.lastBrainDecision } : null,
      lastTacticsReqAt: sv.lastTacticsReqAt ?? 0,
      runMode: sv.runMode ?? 'blitz',
      runStartedAt: sv.runStartedAt ?? null,
      runEndsAt: sv.runEndsAt ?? null,
      runGraceUntil: sv.runGraceUntil ?? null,
      runPts: sv.runPts ?? 0,
      runDeliveries: sv.runDeliveries ?? 0,
      runOnTime: sv.runOnTime ?? 0,
      runIncidents: sv.runIncidents ?? 0,
      streak: sv.streak ?? 0,
      bestStreak: sv.bestStreak ?? 0,
      comboStep: sv.comboStep ?? 0,
      combo: sv.combo ?? 1,
      comboBest: sv.comboBest ?? 1,
      fareTrips: sv.fareTrips ?? 0,
      speedyTrips: sv.speedyTrips ?? 0,
      fareLog: (sv.fareLog || []).map((f) => ({ ...f })),
      brakeFrom: sv.brakeFrom ?? null,
      precisionArmed: sv.precisionArmed ? { ...sv.precisionArmed } : null,
      runFinished: Boolean(sv.runFinished),
      chassis: sv.chassis ?? (sv.type === 'reach' ? 'reach' : sv.type === 'turret' ? 'speedster' : 'counterbalance'),
      cosmetics: sv.cosmetics ? { ...sv.cosmetics } : undefined,
      sway: sv.sway ?? 0,
      swayVel: sv.swayVel ?? 0,
      swayWarn: sv.swayWarn ?? 0,
      nearMissStreak: sv.nearMissStreak ?? 0,
      nearMissCooldowns: sv.nearMissCooldowns ? { ...sv.nearMissCooldowns } : {},
      buzzerGraceUntil: sv.buzzerGraceUntil,
      honkAt: sv.honkAt,
      heatRoomCode: sv.heatRoomCode ?? null,
      commanderId: sv.commanderId ?? null,
      isCommanderSquad: Boolean(sv.isCommanderSquad),
      target: rawTarget
        ? {
            ...rawTarget,
            order: rawTarget.order ? resolveOrderRef(rawTarget.order) : undefined,
          }
        : null,
    } as Vehicle;
  });

  const events: SimEvent[] = structuredClone(snap.events || []);
  const spills: Hazard[] = (snap.spills || []).map((s) => ({ ...s }));
  const cards: Record<string, CardHand> = structuredClone(snap.cards || {});
  const valueSeries: ValueSample[] = (snap.valueSeries || []).map((s) => ({ ...s }));
  const hallOfFame: HallEntry[] = (snap.hallOfFame || []).map((h) => ({ ...h }));
  const decisionJournal: DecisionJournalEntry[] = structuredClone(snap.decisionJournal || []);
  const heat = new Float32Array(map.w * map.h);
  if (Array.isArray(snap.heat)) {
    heat.set(snap.heat.slice(0, heat.length));
  }

  const rawTotals = snap.totals || ({} as Partial<World['totals']>);
  const rawDecisions = rawTotals.decisions || ({} as Partial<World['totals']['decisions']>);

  const w: World = {
    version: 5,
    siteId: snap.siteId || 'den-1',
    seed: snap.seed ?? 20261015,
    rngState: snap.rngState ?? 20261015,
    t: snap.t ?? 0,
    shiftTime: snap.shiftTime ?? ((snap.t ?? 0) % 480),
    tier,
    phase: snap.phase || 'running',
    resumeCountdown: snap.resumeCountdown ?? 0,
    map,
    vehicleSeq: snap.vehicleSeq ?? BASE_AI,
    nextOrderId: snap.nextOrderId ?? 1000,
    nextHazardId: snap.nextHazardId ?? 0,
    nextDecisionSeq: snap.nextDecisionSeq ?? 0,
    nextTransferSeq: snap.nextTransferSeq ?? 0,
    nextPlayerSeq: snap.nextPlayerSeq ?? 0,
    cardSeq: snap.cardSeq ?? 0,
    cones: new Set<string>(snap.cones || []),
    orders,
    vehicles,
    bays: (() => {
      const restored =
        snap.bays && snap.bays.length
          ? snap.bays.map((b) => ({ ...b }))
          : map.bays.map((b) => ({
              id: b.id,
              load: 0,
              cap: 8,
              departUntil: 0,
              isTransferBay: b.isTransferBay,
              label: b.label,
            }));
      for (const mb of map.bays) {
        if (!restored.some((rb) => rb.id === mb.id)) {
          restored.push({
            id: mb.id,
            load: 0,
            cap: 8,
            departUntil: 0,
            isTransferBay: mb.isTransferBay,
            label: mb.label,
          });
        }
      }
      return restored;
    })(),
    spills,
    hazards: spills,
    markers: [],
    rushUntil: snap.rushUntil ?? 0,
    deliveries: structuredClone(snap.deliveries || []),
    incidentLog: structuredClone(snap.incidentLog || []),
    events,
    log: events,
    history: structuredClone(snap.history || []),
    difficulty: normalizeDifficulty(snap.difficulty) ?? 'normal',
    difficultyVotes: { ...(snap.difficultyVotes || {}) },
    cards,
    hands: cards,
    valueSeries,
    series: valueSeries,
    hallOfFame,
    hall: hallOfFame,
    humanValue: snap.humanValue ?? 0,
    agentValue: snap.agentValue ?? 0,
    aiShift: snap.aiShift ?? -1,
    totals: {
      shipped: rawTotals.shipped ?? 0,
      onTime: rawTotals.onTime ?? 0,
      incidents: rawTotals.incidents ?? 0,
      lost: rawTotals.lost ?? 0,
      days: rawTotals.days ?? 0,
      wins: rawTotals.wins ?? 0,
      humanShifts: rawTotals.humanShifts ?? 0,
      cardDeals: rawTotals.cardDeals ?? 0,
      cardsDone: rawTotals.cardsDone ?? 0,
      aiCardsDone: rawTotals.aiCardsDone ?? 0,
      hazards: rawTotals.hazards ?? 0,
      skids: rawTotals.skids ?? 0,
      palletDrops: rawTotals.palletDrops ?? 0,
      transfersOut: rawTotals.transfersOut ?? 0,
      transfersIn: rawTotals.transfersIn ?? 0,
      putaways: rawTotals.putaways ?? 0,
      crossDocks: rawTotals.crossDocks ?? 0,
      decisions: {
        reroute: rawDecisions.reroute ?? 0,
        wait: rawDecisions.wait ?? 0,
        push: rawDecisions.push ?? 0,
      },
    },
    day: snap.day ? structuredClone(snap.day) : emptyStats(),
    shift: snap.shift ? structuredClone(snap.shift) : emptyStats(),
    tuned: snap.tuned ? { ...snap.tuned } : defaultTacticsFor('Strategist'),
    heat,
    listeners: [],
    marketTimer: 0,
    resumed: true,
    receivedTransferIds: new Set<string>(snap.receivedTransferIds || []),
    nextInboundAt: snap.nextInboundAt ?? (snap.t ?? 0) + 6,
    outboundTransfers: structuredClone(snap.outboundTransfers || []),
    pendingDecisions: structuredClone(snap.pendingDecisions || []),
    decisionJournal,
    decisions: decisionJournal,
    players: new Map<string, PlayerSession>(snap.players || []),
    completedRuns: structuredClone(snap.completedRuns || []),
    activeCrisis: snap.activeCrisis ? structuredClone(snap.activeCrisis) : null,
    nextCrisisAt: snap.nextCrisisAt,
    bayWindows: snap.bayWindows
      ? structuredClone(snap.bayWindows)
      : buildSiteBayWindows({ siteId, map }),
    coopWave: snap.coopWave ? structuredClone(snap.coopWave) : null,
    coopVotes: snap.coopVotes ? { ...snap.coopVotes } : {},
    heatRooms: snap.heatRooms ? structuredClone(snap.heatRooms) : {},
    commanderRuns: snap.commanderRuns ? structuredClone(snap.commanderRuns) : {},
  };
  w.rng = () => rng(w);

  STRAT_ORDER.forEach((s) => {
    w.day.byStrat[s] ??= emptyStrat();
    w.shift.byStrat[s] ??= emptyStrat();
  });

  w.vehicles.forEach((v, idx) => {
    if (isBlocked(w, v.tile.x, v.tile.y)) {
      const safeX = 6 + ((idx * 2) % 44);
      const safeY = 33;
      v.tile = { x: safeX, y: safeY };
      v.px = safeX;
      v.py = safeY;
      v.moveTo = null;
      v.path = [];
    }
  });

  return w;
}

export function on(w: World, fn: (ev: SimEvent) => void): void {
  w.listeners.push(fn);
}
