import { isTimedRun } from '@warehouse/protocol';
import {
  type Archetype,
  BASE_AI,
  BLITZ_DURATION_MIN,
  type CompletedRunRecord,
  FLEET_CAP,
  type Point,
  RUN_CARD_GRACE_MIN,
  type RunMode,
  type Vehicle,
  type VehicleType,
  type World,
} from '../types.js';
import { buildMap, isBlocked, tierFor } from '../map.js';
import { defaultTacticsFor, emit, rng } from './rng.js';
import { hazardAt, valueTotal } from './helpers.js';
import { nextLeg } from './navigation.js';
import { dealCards, discardHand } from './cards.js';
import { computeDriverPpm, setComboStep, setDriverRunMode, startDriverRun } from './fare.js';

// ---------- Vehicles ----------
function vehicleObj(
  w: World,
  id: string,
  type: VehicleType,
  strategy: Archetype,
  tx: number,
  ty: number,
): Vehicle {
  return {
    id,
    type,
    strategy,
    human: false,
    autopilot: false,
    directive: null,
    lastBrainDecision: null,
    extra: false,
    isPlayerVehicle: false,
    ownerClientId: null,
    controlledByClientId: null,
    playerOpaqueId: null,
    isBot: false,
    px: tx + 0.5,
    py: ty + 0.5,
    angle: 0,
    tile: { x: tx, y: ty },
    moveTo: null,
    path: [],
    state: 'idle',
    orders: [],
    cargo: [],
    battery: 55 + rng(w) * 40,
    fork: 0.15,
    forkTarget: 0.15,
    timer: 0,
    wait: 0,
    stuck: 0,
    waitKey: null,
    waitRespect: true,
    stunnedUntil: 0,
    idleSince: 0,
    energySince: 0,
    deliveries: 0,
    incidents: 0,
    nearMisses: 0,
    skids: 0,
    palletDrops: 0,
    chargerIdx: -1,
    speedNow: 0,
    braking: false,
    humanCharging: false,
    msg: '',
    driver: null,
    input: { up: false, down: false, left: false, right: false, boost: false },
    sPts: 0,
    sShipped: 0,
    runMode: 'blitz',
    runStartedAt: w.t,
    runEndsAt: Math.round((w.t + RUN_CARD_GRACE_MIN + BLITZ_DURATION_MIN) * 10) / 10,
    runGraceUntil: Math.round((w.t + RUN_CARD_GRACE_MIN) * 10) / 10,
    runPts: 0,
    runDeliveries: 0,
    runOnTime: 0,
    runIncidents: 0,
    streak: 0,
    bestStreak: 0,
    comboStep: 0,
    combo: 1,
    comboBest: 1,
    fareTrips: 0,
    speedyTrips: 0,
    fareLog: [],
    brakeFrom: null,
    precisionArmed: null,
    runFinished: false,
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
    chassis: type === 'reach' ? 'reach' : type === 'turret' ? 'speedster' : 'counterbalance',
    sway: 0,
    swayVel: 0,
    swayWarn: 0,
    nearMissStreak: 0,
    nearMissCooldowns: {},
    buzzerGraceUntil: undefined,
  };
}

export function makeVehicles(w: World, count = BASE_AI): Vehicle[] {
  const spec: Array<[string, VehicleType, Archetype]> = [
    ['FL-01', 'counterbalance', 'Sprinter'],
    ['FL-02', 'counterbalance', 'Sprinter'],
    ['FL-03', 'counterbalance', 'Steady'],
    ['FL-04', 'counterbalance', 'Steady'],
    ['RT-05', 'reach', 'Batcher'],
    ['RT-06', 'reach', 'Batcher'],
    ['TU-07', 'turret', 'Opportunist'],
    ['TU-08', 'turret', 'Opportunist'],
    ['FL-09', 'counterbalance', 'Strategist'],
    ['FL-10', 'counterbalance', 'Strategist'],
    ['FL-11', 'counterbalance', 'Sprinter'],
    ['FL-12', 'counterbalance', 'Sprinter'],
    ['FL-13', 'counterbalance', 'Steady'],
    ['FL-14', 'counterbalance', 'Steady'],
    ['RT-15', 'reach', 'Batcher'],
    ['RT-16', 'reach', 'Batcher'],
    ['TU-17', 'turret', 'Opportunist'],
    ['TU-18', 'turret', 'Opportunist'],
    ['FL-19', 'counterbalance', 'Strategist'],
    ['FL-20', 'counterbalance', 'Strategist'],
  ];
  const SPAWN_Y = [2, 3, 11, 12, 20, 21, 29, 30, 38, 39];
  const slice = spec.slice(0, Math.min(count, spec.length));
  return slice.map(([id, type, strategy], i) =>
    vehicleObj(w, id, type, strategy, 6 + Math.floor(i * 2.6), SPAWN_Y[i % 10]),
  );
}

const ADD_TYPES: VehicleType[] = [
  'counterbalance',
  'counterbalance',
  'reach',
  'turret',
  'counterbalance',
];

const ADD_STRATS: Archetype[] = ['Sprinter', 'Steady', 'Batcher', 'Opportunist', 'Strategist'];

const TYPE_PREFIX: Record<VehicleType, string> = {
  counterbalance: 'FL',
  forklift: 'FL',
  reach: 'RT',
  turret: 'TU',
  pallet_jack: 'PJ',
  agv: 'AGV',
};

function findFreeHighwaySpot(w: World, seedOffset = 0): Point | null {
  const taken = new Set(
    w.vehicles.flatMap((q) => {
      const keys = [`${q.tile.x},${q.tile.y}`];
      if (q.moveTo) keys.push(`${q.moveTo.x},${q.moveTo.y}`);
      return keys;
    }),
  );
  const candidateY: number[] = [];
  for (const h of w.map.hwyY) {
    candidateY.push(h, h + 1);
  }
  for (const y of candidateY) {
    if (y < 1 || y > w.map.h - 2) continue;
    for (let x = 6 + (seedOffset % 7); x < w.map.w - 6; x += 2) {
      if (!taken.has(`${x},${y}`) && !isBlocked(w, x, y) && !hazardAt(w, x, y)) {
        return { x, y };
      }
    }
    for (let x = 6; x < w.map.w - 6; x++) {
      if (!taken.has(`${x},${y}`) && !isBlocked(w, x, y) && !hazardAt(w, x, y)) {
        return { x, y };
      }
    }
  }
  for (let y = 2; y < w.map.h - 2; y++) {
    for (let x = 6; x < w.map.w - 6; x++) {
      if (!isBlocked(w, x, y)) {
        return { x, y };
      }
    }
  }
  return null;
}

export function checkFacilityExpansion(w: World): boolean {
  const t = tierFor(w.vehicles.length);
  if (t <= w.tier) return false;
  w.tier = t;
  w.map = buildMap(t, w.siteId);
  const heat = new Float32Array(w.map.w * w.map.h);
  heat.set(w.heat.subarray(0, Math.min(w.heat.length, heat.length)));
  w.heat = heat;
  w.map.bays.forEach((b) => {
    if (!w.bays.some((x) => x.id === b.id)) {
      w.bays.push({
        id: b.id,
        load: 0,
        cap: 8,
        departUntil: 0,
        isTransferBay: b.isTransferBay,
        label: b.label,
      });
    }
  });
  emit(
    w,
    'expand',
    `Facility expanded to tier ${t}: ${w.map.h} rows, ${w.map.bays.length} bays, ${w.map.chargers.length} chargers for ${w.vehicles.length} vehicles.`,
    { tier: t },
  );
  return true;
}

export const growCheck = checkFacilityExpansion;

export function compactFacilityIfNeeded(w: World): boolean {
  if (w.phase !== 'break') return false;
  const needed = tierFor(w.vehicles.length);
  if (needed >= w.tier) return false;
  const nextMap = buildMap(needed, w.siteId);
  const maxY = nextMap.h - 2;

  // Relocate any orders or vehicles that were in southern expanded wings
  w.orders = w.orders.filter(
    (o) =>
      o.slot.ay <= maxY &&
      (!o.putaway || o.putaway.ay <= maxY) &&
      nextMap.bays.some((b) => b.id === o.bay),
  );
  w.cones.forEach((k) => {
    const [, y] = k.split(',').map(Number);
    if (y > maxY) w.cones.delete(k);
  });
  w.spills.splice(0, w.spills.length, ...w.spills.filter((h) => h.y <= maxY));

  w.tier = needed;
  w.map = nextMap;
  w.bays = w.bays.filter((b) => nextMap.bays.some((nb) => nb.id === b.id));
  const heat = new Float32Array(nextMap.w * nextMap.h);
  heat.set(w.heat.subarray(0, heat.length));
  w.heat = heat;

  const validOrderSet = new Set(w.orders);
  for (const v of w.vehicles) {
    v.orders = v.orders.filter((o) => validOrderSet.has(o) || v.cargo.includes(o));
    if (v.target?.order && !validOrderSet.has(v.target.order)) {
      v.target = null;
      v.path = [];
    }
    if (v.tile.y > maxY) {
      const spot = findFreeHighwaySpot(w, 1) || { x: 6, y: 2 };
      v.tile = { ...spot };
      v.px = spot.x + 0.5;
      v.py = spot.y + 0.5;
      v.moveTo = null;
      v.path = [];
      v.target = null;
    }
  }

  emit(
    w,
    'compact',
    `Facility compacted to tier ${needed} during factory break (${w.vehicles.length} vehicles).`,
    { tier: needed },
  );
  return true;
}

export function addVehicle(
  w: World,
  opts: { silent?: boolean; type?: VehicleType; strategy?: Archetype } = {},
): Vehicle | null {
  if (w.vehicles.length >= FLEET_CAP) return null;
  // Pre-expand if adding this vehicle crosses a tier boundary and current floor is tight
  const nextTier = tierFor(w.vehicles.length + 1);
  if (nextTier > w.tier) {
    w.tier = nextTier;
    w.map = buildMap(nextTier, w.siteId);
    const heat = new Float32Array(w.map.w * w.map.h);
    heat.set(w.heat.subarray(0, Math.min(w.heat.length, heat.length)));
    w.heat = heat;
    w.map.bays.forEach((b) => {
      if (!w.bays.some((x) => x.id === b.id)) {
        w.bays.push({
          id: b.id,
          load: 0,
          cap: 8,
          departUntil: 0,
          isTransferBay: b.isTransferBay,
          label: b.label,
        });
      }
    });
    if (!opts.silent) {
      emit(
        w,
        'expand',
        `Facility expanded to tier ${nextTier}: ${w.map.h} rows, ${w.map.bays.length} bays, ${w.map.chargers.length} chargers for ${w.vehicles.length + 1} vehicles.`,
        { tier: nextTier },
      );
    }
  }

  const k = w.vehicleSeq;
  const type = opts.type || ADD_TYPES[k % ADD_TYPES.length];
  const strategy = opts.strategy || ADD_STRATS[k % ADD_STRATS.length];
  const spot = findFreeHighwaySpot(w, k);
  if (!spot) return null;
  w.vehicleSeq++;
  const prefix = TYPE_PREFIX[type] || 'FL';
  const v = vehicleObj(
    w,
    `${prefix}-${String(w.vehicleSeq).padStart(2, '0')}`,
    type,
    strategy,
    spot.x,
    spot.y,
  );
  v.extra = true;
  w.vehicles.push(v);
  if (!opts.silent) {
    emit(w, 'fleet', `${v.id} (${strategy}) joined the fleet: ${w.vehicles.length} vehicles.`, {
      vid: v.id,
    });
    checkFacilityExpansion(w);
  }
  return v;
}

export function removeVehicle(w: World): Vehicle | null {
  for (let i = w.vehicles.length - 1; i >= 0; i--) {
    const v = w.vehicles[i];
    if (
      !v.extra ||
      v.isPlayerVehicle ||
      v.human ||
      v.cargo.length ||
      v.orders.length ||
      v.moveTo ||
      v.state === 'charging'
    ) {
      continue;
    }
    w.vehicles.splice(i, 1);
    w.pendingDecisions = w.pendingDecisions.filter((r) => r.agentId !== v.id);
    emit(w, 'fleet', `${v.id} left the fleet: ${w.vehicles.length} vehicles.`);
    return v;
  }
  return null;
}

export function extractRunNumber(name: string): number | null {
  const m = /\bRun\s+(\d+)$/i.exec(name.trim());
  return m ? Number.parseInt(m[1], 10) : null;
}

export function parseDriverRunInfo(driver: string | null | undefined): {
  baseName: string;
  runNumber: number;
} {
  const trimmed = (driver ?? '').trim();
  const m = /^(.*?)(?:\s*·\s*|\s+)Run\s+(\d+)$/i.exec(trimmed);
  if (m) {
    const baseName = m[1]!.trim() || 'Driver';
    const runNumber = Math.max(1, Number.parseInt(m[2]!, 10) || 1);
    return { baseName, runNumber };
  }
  return { baseName: trimmed || 'Driver', runNumber: 1 };
}

export function recordCompletedRun(w: World, v: Vehicle): CompletedRunRecord | null {
  if (!v.human || v.isBot) return null;
  w.completedRuns ??= [];
  const rawDriver = (v.driver || v.id).trim();
  const { baseName, runNumber } = parseDriverRunInfo(rawDriver);
  const id = `${v.id}:run-${runNumber}`;
  const pts = Math.round(v.runPts ?? v.sPts ?? 0);
  const shipped = Math.max(v.runDeliveries ?? 0, v.sShipped ?? 0, v.deliveries ?? 0);
  const rec: CompletedRunRecord = {
    id,
    vehicleId: v.id,
    clientId: v.ownerClientId ?? v.controlledByClientId ?? null,
    driver: /\bRun\s+\d+$/i.test(rawDriver) ? rawDriver : `${baseName} · Run ${runNumber}`,
    baseName,
    runNumber,
    type: v.type,
    runMode: v.runMode ?? 'blitz',
    ...(v.runMode === 'daily' ? { dailyKey: v.dailyKey ?? null } : {}),
    tape: v.runTape ?? '',
    pts,
    shipped,
    onTime: v.runOnTime ?? 0,
    incidents: v.runIncidents ?? v.incidents ?? 0,
    streak: v.streak ?? 0,
    bestStreak: v.bestStreak ?? v.streak ?? 0,
    comboBest: v.comboBest ?? 1,
    speedyTrips: v.speedyTrips ?? 0,
    fareTrips: v.fareTrips ?? 0,
    ppm: computeDriverPpm(w, v),
    startedAt: v.runStartedAt ?? 0,
    endedAt: v.runEndsAt ?? w.t,
  };
  const existingIdx = w.completedRuns.findIndex(
    (r) =>
      r.id === id ||
      (r.baseName.toLowerCase() === baseName.toLowerCase() && r.runNumber === runNumber),
  );
  if (existingIdx >= 0) {
    w.completedRuns[existingIdx] = rec;
  } else {
    w.completedRuns.push(rec);
  }
  return rec;
}

// ---------- Multiplayer Player Vehicles & Take-the-Wheel ----------
export function spawnPlayerVehicle(
  w: World,
  playerOrClientId:
    | { clientId: string; name: string; isBot?: boolean; type?: VehicleType; mode?: RunMode }
    | string,
  maybeName?: string,
  maybeOpts?: { isBot?: boolean; type?: VehicleType; mode?: RunMode } | RunMode,
): Vehicle | null {
  const optsObj = typeof maybeOpts === 'string' ? { mode: maybeOpts } : maybeOpts;
  const player =
    typeof playerOrClientId === 'string'
      ? {
          clientId: playerOrClientId,
          name: maybeName || playerOrClientId,
          isBot: optsObj?.isBot,
          type: optsObj?.type,
          mode: optsObj?.mode,
        }
      : playerOrClientId;

  // Never allow an active Shift Commander to double-dip a personal human driver seat.
  const activeCommander = w.commanderRuns?.[player.clientId];
  if (activeCommander && activeCommander.active && !activeCommander.finished) {
    return null;
  }

  const existing = w.players.get(player.clientId);
  const previousOpaqueId = existing?.opaqueId;
  const previousDedicatedVid = existing?.dedicatedVehicleId;
  if (existing && existing.dedicatedVehicleId) {
    const ev = w.vehicles.find((x) => x.id === existing.dedicatedVehicleId);
    if (ev) {
      const nextRun = extractRunNumber(player.name);
      const prevRun = extractRunNumber(existing.name);
      const isNewRun = nextRun !== null && nextRun !== prevRun;
      // 0% battery never ends a live Blitz run (limp mode + chargers); only a finished run,
      // a new run number, or a dead battery outside a live Blitz replaces the vehicle.
      const liveBlitz = isTimedRun(ev.runMode) && !ev.runFinished;
      if ((ev.battery <= 0 && !liveBlitz) || ev.runFinished || isNewRun) {
        if (
          ev.runFinished ||
          isNewRun ||
          ev.sPts > 0 ||
          ev.deliveries > 0 ||
          (ev.runDeliveries ?? 0) > 0
        ) {
          recordCompletedRun(w, ev);
        }
        removePlayerVehicle(w, player.clientId);
      } else {
        ev.driver = player.name;
        existing.name = player.name;
        if (player.mode) {
          setDriverRunMode(w, ev, player.mode);
        }
        return ev;
      }
    }
  }
  if (w.vehicles.length >= FLEET_CAP) return null;

  const nextTier = tierFor(w.vehicles.length + 1);
  if (nextTier > w.tier) {
    w.tier = nextTier;
    w.map = buildMap(nextTier, w.siteId);
    const heat = new Float32Array(w.map.w * w.map.h);
    heat.set(w.heat.subarray(0, Math.min(w.heat.length, heat.length)));
    w.heat = heat;
    w.map.bays.forEach((b) => {
      if (!w.bays.some((x) => x.id === b.id)) {
        w.bays.push({
          id: b.id,
          load: 0,
          cap: 8,
          departUntil: 0,
          isTransferBay: b.isTransferBay,
          label: b.label,
        });
      }
    });
    emit(
      w,
      'expand',
      `Facility expanded to tier ${nextTier}: ${w.map.h} rows, ${w.map.bays.length} bays, ${w.map.chargers.length} chargers for ${w.vehicles.length + 1} vehicles.`,
      { tier: nextTier },
    );
  }

  const opaqueId = previousOpaqueId || `P${++w.nextPlayerSeq}`;
  const seqNum =
    previousOpaqueId ? Number.parseInt(previousOpaqueId.slice(1), 10) || w.nextPlayerSeq : w.nextPlayerSeq;
  const spot = findFreeHighwaySpot(w, seqNum);
  if (!spot) return null;

  w.vehicleSeq++;
  const type: VehicleType = player.type || 'counterbalance';
  const id = previousDedicatedVid || `DRV-${String(seqNum).padStart(2, '0')}`;
  const v = vehicleObj(w, id, type, 'Steady', spot.x, spot.y);
  v.battery = 100;
  v.human = true;
  v.extra = true;
  v.isPlayerVehicle = true;
  v.ownerClientId = player.clientId;
  v.controlledByClientId = player.clientId;
  v.playerOpaqueId = opaqueId;
  v.isBot = !!player.isBot;
  v.driver = player.name;
  v.state = 'driven';
  startDriverRun(w, v, player.mode ?? 'blitz');
  w.vehicles.push(v);

  w.players.set(player.clientId, {
    clientId: player.clientId,
    name: player.name,
    opaqueId,
    dedicatedVehicleId: v.id,
    controlledVehicleId: v.id,
    isBot: !!player.isBot,
  });

  checkFacilityExpansion(w);
  // A new vehicle is a new run: always deal a fresh hand for it (Blitz deck in Blitz),
  // discarding any hand (and route reservations) left over from the previous run.
  discardHand(w, player.clientId);
  dealCards(w, player.clientId);
  emit(w, 'drive', `${player.name} joined in ${v.id}.`, {
    vid: v.id,
    clientId: player.clientId,
  });
  return v;
}

export function removePlayerVehicle(w: World, clientId: string): void {
  const session = w.players.get(clientId);
  if (session && session.controlledVehicleId && session.controlledVehicleId !== session.dedicatedVehicleId) {
    releaseWheel(w, clientId);
  }
  const idx = w.vehicles.findIndex(
    (v) => v.ownerClientId === clientId || (session && v.id === session.dedicatedVehicleId),
  );
  const v = idx >= 0 ? w.vehicles[idx] : undefined;
  // Order claims, carried pallets, route-contract reservations and card tags all go back.
  releaseDriverHold(w, v, clientId);
  if (v) {
    w.vehicles.splice(idx, 1);
    emit(w, 'fleet', `${v.id} removed as driver disconnected (${w.vehicles.length} vehicles).`, {
      vid: v.id,
      clientId,
    });
  }
  delete w.difficultyVotes[clientId];
  delete w.cards[clientId];
  w.players.delete(clientId);
}

/**
 * Release everything a finished or departing driver still holds: order claims (including
 * `chooseOrder` reservations), carried pallets (back to open at their pickup slot) and,
 * for hand `key`, route-contract reservations (`reservedFor`) and card tags (`card`) on
 * orders. Cards still active in that hand become `expired` and any pending offer is
 * dropped. Deterministic (no rng).
 */
export function releaseDriverHold(w: World, v: Vehicle | undefined, key: string | null | undefined): void {
  if (v) {
    for (const o of [...v.cargo, ...v.orders]) {
      if (!o || typeof o !== 'object' || o.state === 'done') continue;
      o.state = 'open';
      o.claimant = null;
      delete o.chosenAt;
    }
    v.cargo = [];
    v.orders = [];
    v.fareOffer = null;
    v.target = null;
    v.sway = 0;
    v.swayVel = 0;
    v.swayWarn = 0;
  }
  if (!key) return;
  const h = w.cards[key];
  const ids = new Set<string>();
  if (h) {
    for (const c of h.cards) {
      ids.add(c.id);
      if (c.status !== 'active') continue;
      c.status = 'expired';
      if (v?.human) emit(w, 'card', `Contract expired: ${c.title}.`, { vid: v.id, cardId: c.id });
    }
    for (const c of h.offer ?? []) ids.add(c.id);
    h.offer = null;
    delete h.pick;
  }
  for (const o of w.orders) {
    if ((o.card && ids.has(o.card)) || (o.reservedFor != null && o.reservedFor === key)) {
      o.card = null;
      o.reservedFor = null;
      delete o.reservedUntil;
    }
  }
}

/**
 * Supports:
 * - `takeWheel(w, clientId, name, vid)`
 * - `takeWheel(w, vid, clientId, name)`
 * - `takeWheel(w, vid, player = 'you')`
 */
export function takeWheel(
  w: World,
  arg1: string,
  arg2 = 'you',
  arg3?: string,
): string | null {
  const isFourArg = typeof arg3 === 'string';
  const arg1IsVid = isFourArg && w.vehicles.some((x) => x.id === arg1);
  const clientId = isFourArg ? (arg1IsVid ? arg2 : arg1) : arg2;
  const name = isFourArg ? (arg1IsVid ? arg3 : arg2) : arg2;
  const vid = isFourArg ? (arg1IsVid ? arg1 : arg3) : arg1;

  const v = w.vehicles.find((x) => x.id === vid);
  if (!v) return 'Unknown vehicle.';
  if (v.isCommanderSquad) {
    return `${v.id} belongs to an active Shift Commander squad and cannot be driven manually.`;
  }
  const activeCommander = w.commanderRuns?.[clientId];
  if (activeCommander && activeCommander.active && !activeCommander.finished) {
    return 'Cannot take the wheel while commanding an active Shift Commander squad.';
  }
  if (v.human) {
    if (v.controlledByClientId === clientId || v.driver === name) return null;
    return `${v.id} is being driven by ${v.driver}.`;
  }

  let session = w.players.get(clientId);
  if (!session) {
    session = {
      clientId,
      name,
      opaqueId: `P${++w.nextPlayerSeq}`,
      dedicatedVehicleId: null,
      controlledVehicleId: null,
      isBot: false,
    };
    w.players.set(clientId, session);
  } else {
    session.name = name;
  }

  // Release any other AI vehicle currently driven by this player
  w.vehicles
    .filter(
      (x) =>
        x.human &&
        !x.isPlayerVehicle &&
        (x.controlledByClientId === clientId || x.driver === name),
    )
    .forEach((x) => release(w, x.id));

  // If the player has a dedicated vehicle, park it while they drive the AI vehicle: no
  // movement, and its Blitz clock is paused (remaining time restored on release) so the
  // parked run can never finish — and evict the player — while they drive someone else.
  let inheritedMode: RunMode = 'blitz';
  if (session.dedicatedVehicleId && session.dedicatedVehicleId !== v.id) {
    const dv = w.vehicles.find((x) => x.id === session!.dedicatedVehicleId);
    if (dv) {
      dv.input = { up: false, down: false, left: false, right: false, boost: false };
      dv.inputQueue = [];
      dv.clientTimed = false;
      dv.streamIdleDt = 0;
      dv.streamDebtDt = 0;
      dv.inputCarriedDt = 0;
      dv.speedNow = 0;
      dv.humanCharging = false;
      if (dv.runMode) inheritedMode = dv.runMode;
      pauseDedicatedVehicle(w, dv);
    }
  }

  // Snapshot the AI's own score and run stats; startDriverRun zeroes them for the human run.
  v.aiStash = {
    sPts: v.sPts ?? 0,
    sShipped: v.sShipped ?? 0,
    bankedPts: v.bankedPts ?? 0,
    runMode: v.runMode ?? 'blitz',
    runStartedAt: v.runStartedAt ?? null,
    runEndsAt: v.runEndsAt ?? null,
    runGraceUntil: v.runGraceUntil ?? null,
    runPts: v.runPts ?? 0,
    runDeliveries: v.runDeliveries ?? 0,
    runOnTime: v.runOnTime ?? 0,
    runIncidents: v.runIncidents ?? 0,
    streak: v.streak ?? 0,
    bestStreak: v.bestStreak ?? 0,
    comboStep: v.comboStep ?? 0,
    combo: v.combo ?? 1,
    comboBest: v.comboBest ?? 1,
    fareTrips: v.fareTrips ?? 0,
    speedyTrips: v.speedyTrips ?? 0,
    fareLog: (v.fareLog ?? []).map((f) => ({ ...f })),
    rivalId: v.rivalId ?? null,
  };

  if (v.chargerIdx >= 0) v.chargerIdx = -1;
  v.human = true;
  v.autopilot = false;
  v.directive = null;
  v.driver = name;
  v.controlledByClientId = clientId;
  v.playerOpaqueId = session.opaqueId;
  v.input = { up: false, down: false, left: false, right: false, boost: false };
  v.inputQueue = [];
  v.clientTimed = false;
  v.streamIdleDt = 0;
  v.streamDebtDt = 0;
  v.inputCarriedDt = 0;
  v.state = 'driven';
  v.path = [];
  v.target = null;
  v.speedNow = 0;
  v.msg = '';
  startDriverRun(w, v, inheritedMode);
  // The AI's stashed points are not the human's: re-base the value series (no jump).
  v.lastTot = valueTotal(v);
  if (v.moveTo) {
    v.tile = { x: Math.floor(v.px), y: Math.floor(v.py) };
    v.moveTo = null;
  }
  // Pause AI brain requests for this vehicle while manually driven
  w.pendingDecisions = w.pendingDecisions.filter((r) => r.agentId !== v.id);
  session.controlledVehicleId = v.id;

  emit(
    w,
    'drive',
    `${name === 'you' ? 'You' : name} took the wheel of ${v.id}. Its ${v.orders.length} order(s) are now yours.`,
    { vid: v.id, clientId },
  );
  // Hands are keyed by clientId only (never by display name, which is not unique).
  dealCards(w, clientId);
  return null;
}

export function release(w: World, vid: string): void {
  const v = w.vehicles.find((x) => x.id === vid);
  if (!v || !v.human) return;
  if (v.isPlayerVehicle) {
    v.autopilot = false;
    v.directive = null;
    v.input = { up: false, down: false, left: false, right: false, boost: false };
    v.inputQueue = [];
    v.clientTimed = false;
    v.streamIdleDt = 0;
    v.streamDebtDt = 0;
    v.inputCarriedDt = 0;
    v.speedNow = 0;
    return;
  }
  const clientId = v.controlledByClientId;
  v.human = false;
  v.autopilot = false;
  v.directive = null;
  v.driver = null;
  v.controlledByClientId = null;
  v.playerOpaqueId = null;
  v.input = { up: false, down: false, left: false, right: false, boost: false };
  v.inputQueue = [];
  v.clientTimed = false;
  v.streamIdleDt = 0;
  v.streamDebtDt = 0;
  v.inputCarriedDt = 0;
  v.speedNow = 0;
  v.humanCharging = false;
  v.tile = { x: Math.floor(v.px), y: Math.floor(v.py) };
  v.moveTo = { ...v.tile };
  v.orders.forEach((o) => {
    if (o.state !== 'picked') o.state = 'claimed';
  });
  // Restore the AI's own score and run stats (snapshotted by takeWheel). The human's run
  // state never sticks: a finished human run must not leave the AI frozen (no drain).
  const st = v.aiStash;
  v.sPts = st?.sPts ?? 0;
  v.sShipped = st?.sShipped ?? 0;
  v.bankedPts = Math.min(st?.bankedPts ?? 0, v.sPts);
  v.runMode = st?.runMode ?? 'blitz';
  v.runStartedAt = st?.runStartedAt ?? null;
  v.runEndsAt = st?.runEndsAt ?? null;
  v.runGraceUntil = st?.runGraceUntil ?? null;
  v.runPts = st?.runPts ?? 0;
  v.runDeliveries = st?.runDeliveries ?? 0;
  v.runOnTime = st?.runOnTime ?? 0;
  v.runIncidents = st?.runIncidents ?? 0;
  v.runTape = '';
  v.runCharged = false;
  v.dailyKey = null;
  v.dailyMod = null;
  v.streak = st?.streak ?? 0;
  v.bestStreak = st?.bestStreak ?? 0;
  setComboStep(v, st?.comboStep ?? 0);
  v.comboBest = st?.comboBest ?? 1;
  v.fareTrips = st?.fareTrips ?? 0;
  v.speedyTrips = st?.speedyTrips ?? 0;
  v.fareLog = st?.fareLog ?? [];
  v.rivalId = st?.rivalId ?? null;
  v.runFinished = false;
  v.fareOffer = null;
  v.carpoolDeclined = null;
  v.dispatchersCall = null;
  v.snipeWatch = [];
  v.aiStash = null;
  v.lastTot = valueTotal(v);
  if (clientId) {
    const session = w.players.get(clientId);
    if (session) {
      session.controlledVehicleId = session.dedicatedVehicleId;
      const dv = session.dedicatedVehicleId
        ? w.vehicles.find((x) => x.id === session.dedicatedVehicleId)
        : undefined;
      if (dv) resumeDedicatedVehicle(w, dv);
    }
  }
  nextLeg(w, v);
  emit(w, 'drive', `${v.id} handed back to its ${v.strategy} AI.`, { vid: v.id });
}

/** Park a dedicated player vehicle (owner took the wheel of an AI truck) and pause its Blitz clock. */
function pauseDedicatedVehicle(w: World, dv: Vehicle): void {
  if (dv.wheelPaused) return;
  dv.wheelPaused = true;
  dv.runPausedLeft =
    isTimedRun(dv.runMode) && !dv.runFinished && dv.runEndsAt != null && dv.runStartedAt != null
      ? Math.max(0, Math.round((dv.runEndsAt - w.t) * 10) / 10)
      : null;
}

/** Un-park a dedicated vehicle: its Blitz clock resumes with the time it had left. */
function resumeDedicatedVehicle(w: World, dv: Vehicle): void {
  if (!dv.wheelPaused) return;
  dv.wheelPaused = false;
  if (dv.runPausedLeft != null && dv.runEndsAt != null && !dv.runFinished) {
    const ends = Math.round((w.t + dv.runPausedLeft) * 10) / 10;
    const shift = ends - dv.runEndsAt;
    dv.runEndsAt = ends;
    if (dv.runStartedAt != null) dv.runStartedAt = Math.round((dv.runStartedAt + shift) * 10) / 10;
  }
  dv.runPausedLeft = null;
}

export function releaseWheel(w: World, clientIdOrVid: string): void {
  const session = w.players.get(clientIdOrVid);
  if (session && session.controlledVehicleId) {
    release(w, session.controlledVehicleId);
    return;
  }
  const byClient = w.vehicles.find(
    (v) => v.human && !v.isPlayerVehicle && (v.controlledByClientId === clientIdOrVid || v.driver === clientIdOrVid),
  );
  if (byClient) {
    release(w, byClient.id);
    return;
  }
  release(w, clientIdOrVid);
}

export function setVehicleAutopilot(
  w: World,
  vehicleOrId: Vehicle | string,
  enabled: boolean,
  reason?: string,
): boolean {
  const v =
    typeof vehicleOrId === 'string'
      ? w.vehicles.find((x) => x.id === vehicleOrId)
      : vehicleOrId;
  if (!v) return false;
  const next = Boolean(enabled);
  const changed = Boolean(v.autopilot) !== next;
  v.autopilot = next;
  v.input = { up: false, down: false, left: false, right: false, boost: false };
  v.inputQueue = [];
  v.clientTimed = false;
  v.streamIdleDt = 0;
  v.streamDebtDt = 0;
  v.inputCarriedDt = 0;
  v.speedNow = 0;
  v.humanCharging = false;

  if (next) {
    v.tile = { x: Math.floor(v.px), y: Math.floor(v.py) };
    v.moveTo = null;
    v.wait = 0;
    v.waitKey = null;
    v.hold = null;
    v.orders.forEach((o) => {
      if (o.state !== 'picked' && o.state !== 'done') {
        o.state = 'claimed';
        o.claimant = v.id;
      }
    });
    if (v.state === 'driven' || v.state === 'idle' || !v.path.length) {
      nextLeg(w, v);
    }
    if (changed) {
      emit(
        w,
        'copilot',
        reason || `${v.driver || v.id} engaged Co-Pilot (${v.strategy}) on ${v.id}.`,
        { vid: v.id, autopilot: true },
      );
    }
  } else {
    v.tile = { x: Math.floor(v.px), y: Math.floor(v.py) };
    v.moveTo = null;
    v.path = [];
    v.target = null;
    v.hold = null;
    if (v.human) {
      v.state = 'driven';
    }
    w.pendingDecisions = w.pendingDecisions.filter((r) => r.agentId !== v.id);
    if (changed) {
      emit(
        w,
        'drive',
        reason || `${v.driver || v.id} resumed manual control of ${v.id}.`,
        { vid: v.id, autopilot: false },
      );
    }
  }
  return true;
}
