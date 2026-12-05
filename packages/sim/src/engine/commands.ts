import { DISPATCH_MAX_COUNT } from '@warehouse/protocol';
import type {
  AgentDirective,
  AgentPriority,
  Archetype,
  DifficultyInput,
  DifficultyKey,
  DispatchParams,
  DispatchResult,
  DispatchSourceZone,
  ImmediateTaskKind,
  Order,
  PartialVehicleTactics,
  Vehicle,
  World,
} from '../types.js';
import { bayAt, chargerAt, isBlocked } from '../map.js';
import { DIFFICULTY, normalizeDifficulty, STRATEGIES } from './constants.js';
import { clamp, defaultTacticsFor, emit } from './rng.js';
import { capacity, flatPathFlag, isManualHuman } from './helpers.js';
import { goCharge, nextLeg, plan } from './navigation.js';
import { assign, ORDER_VALUE, P0_ORDER_VALUE, postOrder, scoreOrder } from './orders.js';
import { setVehicleAutopilot } from './vehicles.js';

export interface RawAgentDirectiveInput {
  autopilot?: boolean;
  strategy?: Archetype;
  persona?: Archetype;
  priority?: AgentPriority;
  focusZones?: string[];
  focusBays?: string[];
  preferredZone?: string;
  preferredBay?: string;
  preferredZones?: string[];
  preferredBays?: string[];
  avoidZones?: string[];
  tactics?: PartialVehicleTactics;
  immediateTask?:
    | ImmediateTaskKind
    | {
        kind: ImmediateTaskKind;
        target?: string;
        orderId?: number | null;
        zone?: string | null;
        bay?: string | null;
      }
    | null;
  summary?: string;
  updatedAt?: number;
}

export function applyAgentDirective(
  w: World,
  vehicleOrId: Vehicle | string,
  rawDirective: RawAgentDirectiveInput,
): AgentDirective | null {
  const v =
    typeof vehicleOrId === 'string'
      ? w.vehicles.find((x) => x.id === vehicleOrId)
      : vehicleOrId;
  if (!v) return null;

  if (rawDirective.autopilot === false) {
    setVehicleAutopilot(w, v, false, `Manual control engaged on ${v.id}`);
  } else if (v.human && !v.autopilot) {
    setVehicleAutopilot(w, v, true, `Co-Pilot engaged on ${v.id}`);
  }

  const chosenStrategy = rawDirective.strategy ?? rawDirective.persona;
  if (chosenStrategy && STRATEGIES[chosenStrategy]) {
    v.strategy = chosenStrategy;
    v.tactics = {
      ...defaultTacticsFor(v.strategy),
      ...v.tactics,
      speed: STRATEGIES[v.strategy].speed,
      respect: STRATEGIES[v.strategy].respect,
      buffer: STRATEGIES[v.strategy].buffer,
      chargeAt: STRATEGIES[v.strategy].chargeAt,
      batch: STRATEGIES[v.strategy].batch,
      flatPath: STRATEGIES[v.strategy].flatPath,
      preemptForP0: STRATEGIES[v.strategy].preemptForP0,
      poach: STRATEGIES[v.strategy].poach,
    };
  }

  const prev = v.directive;
  const directiveTactics: PartialVehicleTactics = { ...(prev?.tactics ?? {}) };

  if (rawDirective.tactics) {
    const t = rawDirective.tactics;
    if (typeof t.speed === 'number' && Number.isFinite(t.speed)) {
      v.tactics.speed = clamp(t.speed, 0.6, 1.4);
      directiveTactics.speed = v.tactics.speed;
    }
    if (typeof t.respect === 'number' && Number.isFinite(t.respect)) {
      v.tactics.respect = clamp(t.respect, 0.3, 1.0);
      directiveTactics.respect = v.tactics.respect;
    }
    if (typeof t.buffer === 'number' && Number.isFinite(t.buffer)) {
      v.tactics.buffer = Math.round(clamp(t.buffer, 1, 4));
      directiveTactics.buffer = v.tactics.buffer;
    }
    if (typeof t.chargeAt === 'number' && Number.isFinite(t.chargeAt)) {
      v.tactics.chargeAt = Math.round(clamp(t.chargeAt, 8, 40));
      directiveTactics.chargeAt = v.tactics.chargeAt;
    }
    if (typeof t.batch === 'number' && Number.isFinite(t.batch)) {
      v.tactics.batch = Math.round(clamp(t.batch, 1, 3));
      directiveTactics.batch = v.tactics.batch;
    }
    if (t.flatPath !== undefined) {
      v.tactics.flatPath = flatPathFlag(t.flatPath);
      directiveTactics.flatPath = v.tactics.flatPath;
    }
    if (typeof t.preemptForP0 === 'boolean') {
      v.tactics.preemptForP0 = t.preemptForP0;
      directiveTactics.preemptForP0 = v.tactics.preemptForP0;
    }
    if (typeof t.poach === 'boolean') {
      v.tactics.poach = t.poach;
      directiveTactics.poach = v.tactics.poach;
    }
  }

  const summaryText = (
    rawDirective.summary ||
    prev?.summary ||
    `Co-Pilot (${v.strategy}) directive active`
  ).slice(0, 120);

  const rawZones =
    rawDirective.preferredZones ??
    rawDirective.focusZones ??
    (rawDirective.preferredZone ? [rawDirective.preferredZone] : undefined);
  const preferredZones = rawZones
    ? rawZones.map((z) => z.toUpperCase()).slice(0, 4)
    : prev?.preferredZones ?? prev?.focusZones ?? (prev?.preferredZone ? [prev.preferredZone] : []);

  const rawBays =
    rawDirective.preferredBays ??
    rawDirective.focusBays ??
    (rawDirective.preferredBay ? [rawDirective.preferredBay] : undefined);
  const preferredBays = rawBays
    ? rawBays.map((b) => b.toUpperCase()).slice(0, 4)
    : prev?.preferredBays ?? prev?.focusBays ?? (prev?.preferredBay ? [prev.preferredBay] : []);

  const avoidZones = rawDirective.avoidZones
    ? rawDirective.avoidZones.map((z) => z.toUpperCase()).slice(0, 4)
    : prev?.avoidZones ?? [];

  const normalizedTask =
    typeof rawDirective.immediateTask === 'string'
      ? { kind: rawDirective.immediateTask }
      : rawDirective.immediateTask ?? null;

  const directive: AgentDirective = {
    autopilot: Boolean(v.autopilot),
    strategy: v.strategy,
    persona: v.strategy,
    priority: rawDirective.priority ?? prev?.priority ?? 'balanced',
    focusZones: preferredZones,
    focusBays: preferredBays,
    preferredZone: preferredZones[0],
    preferredBay: preferredBays[0],
    preferredZones,
    preferredBays,
    avoidZones,
    tactics: Object.keys(directiveTactics).length > 0 ? directiveTactics : undefined,
    immediateTask: normalizedTask,
    summary: summaryText,
    updatedAt: w.t,
  };

  v.directive = directive;
  v.tactics.note = summaryText;
  v.lastDecision = {
    id: `dir-${++w.nextDecisionSeq}`,
    kind: 'tactics',
    reason: summaryText,
    model: 'gemini-3.5-flash-lite',
    latencyMs: 0,
    t: w.t,
  };
  v.lastBrainDecision = {
    kind: 'directive',
    reason: summaryText,
    model: 'gemini-3.5-flash-lite',
    latencyMs: 0,
    at: w.t,
  };

  // Clear stale pending decisions for this vehicle so new directive takes effect immediately
  w.pendingDecisions = w.pendingDecisions.filter((r) => r.agentId !== v.id);

  const releaseUnpicked = (): void => {
    v.orders.forEach((o) => {
      if (!v.cargo.includes(o) && o.state === 'claimed' && o.claimant === v.id) {
        o.state = 'open';
        o.claimant = null;
      }
    });
    v.orders = v.orders.filter((o) => v.cargo.includes(o));
  };

  const isAvailableForDirective = (o: Order): boolean => {
    if (o.state !== 'open') return false;
    if (o.claimant && o.claimant !== v.id) {
      const owner = w.vehicles.find((x) => x.id === o.claimant);
      if (owner && owner.human && !owner.isBot) return false;
    }
    return true;
  };

  const task = normalizedTask;
  if (task?.kind === 'charge' || task?.kind === 'charge_now') {
    releaseUnpicked();
    goCharge(w, v);
  } else if (!v.cargo.length && v.state !== 'picking') {
    if (
      task &&
      (task.kind === 'order' ||
        task.kind === 'zone' ||
        task.kind === 'bay' ||
        task.kind === 'pick_hazmat' ||
        task.kind === 'pick_p0')
    ) {
      releaseUnpicked();
      let matching: Order[] = [];
      const targetVal = task.target;
      if (task.kind === 'order') {
        const oid =
          task.orderId ??
          (targetVal ? Number(String(targetVal).replace(/^#/, '')) : null);
        if (oid != null && Number.isFinite(oid)) {
          matching = w.orders.filter((o) => o.id === oid && isAvailableForDirective(o));
        }
      } else if (task.kind === 'zone' || task.kind === 'pick_hazmat') {
        const rawZ = (task.kind === 'pick_hazmat' ? 'Z' : task.zone || targetVal || '').toUpperCase();
        const targetZone =
          rawZ === 'HAZ'
            ? 'Z'
            : rawZ === 'COLD'
              ? 'W'
              : rawZ === 'BULK'
                ? 'X'
                : rawZ === 'HIGH'
                  ? 'U'
                  : rawZ;
        matching = w.orders.filter(
          (o) => o.slot.zone.toUpperCase() === targetZone && isAvailableForDirective(o),
        );
      } else if (task.kind === 'bay') {
        const b = (task.bay || targetVal || '').toUpperCase();
        matching = w.orders.filter(
          (o) => o.bay.toUpperCase() === b && isAvailableForDirective(o),
        );
      } else if (task.kind === 'pick_p0') {
        matching = w.orders.filter((o) => o.p0 && isAvailableForDirective(o));
      }
      if (!matching.length) {
        matching = w.orders.filter(isAvailableForDirective);
      }
      matching.sort((a, b) => scoreOrder(w, v, b) - scoreOrder(w, v, a));
      const chosen = matching.slice(0, capacity(v));
      if (chosen.length) {
        assign(w, v, chosen);
      } else {
        nextLeg(w, v);
      }
    } else {
      // 'auto' or no explicit immediateTask: re-evaluate unpicked orders against new directive
      releaseUnpicked();
      const candidates = w.orders
        .filter(isAvailableForDirective)
        .sort((a, b) => scoreOrder(w, v, b) - scoreOrder(w, v, a));
      if (candidates.length && v.battery >= v.tactics.chargeAt) {
        assign(w, v, candidates.slice(0, capacity(v)));
      } else {
        nextLeg(w, v);
      }
    }
  } else if (v.target) {
    plan(w, v);
  }

  emit(w, 'copilot', `${v.id}: ${summaryText}`, { vid: v.id, directive });
  return directive;
}

// ---------- Difficulty & Voting ----------
export function setDifficulty(w: World, keyOrLevel: DifficultyInput | string): string | null {
  const norm = normalizeDifficulty(keyOrLevel);
  if (!norm) return `Unknown difficulty "${String(keyOrLevel)}"`;
  if (w.difficulty === norm) return null;
  w.difficulty = norm;
  const cfg = DIFFICULTY[norm];
  emit(
    w,
    'difficulty',
    `Difficulty set to ${cfg.label}: demand x${cfg.demand}, deadlines x${cfg.due}, ~${cfg.hazardPerHr} spills/hr.`,
    { difficulty: norm, level: cfg.level },
  );
  return null;
}

export function voteDifficulty(
  w: World,
  clientId: string,
  keyOrLevel: DifficultyInput | string,
): string | null {
  const norm = normalizeDifficulty(keyOrLevel);
  if (!norm) return `Unknown difficulty "${String(keyOrLevel)}"`;
  w.difficultyVotes[clientId] = norm;
  emit(w, 'vote_difficulty', `Vote cast for ${DIFFICULTY[norm].label}.`, {
    clientId,
    difficulty: norm,
  });
  return null;
}

export function resolveDifficultyVotes(w: World): DifficultyKey {
  const entries = Object.entries(w.difficultyVotes);
  if (!entries.length) return w.difficulty;
  const counts: Record<string, number> = {};
  for (const [cid, vote] of entries) {
    if (w.players.size > 0 && !w.players.has(cid)) continue;
    counts[vote] = (counts[vote] || 0) + 1;
  }
  w.difficultyVotes = {};
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (!sorted.length) return w.difficulty;
  if (sorted.length > 1 && sorted[0][1] === sorted[1][1]) {
    // Ties keep the current difficulty level
    return w.difficulty;
  }
  const winner = sorted[0][0] as DifficultyKey;
  setDifficulty(w, winner);
  return w.difficulty;
}

// ---------- Commands ----------
export function rushWave(w: World): number {
  let n = 0;
  for (let i = 0; i < 12; i++) if (postOrder(w)) n++;
  w.rushUntil = w.t + 30;
  emit(
    w,
    'rush',
    `Rush wave: ${n} orders posted now, +45/hr for 30 min${n < 12 ? ` (${12 - n} lost to a full backlog)` : ''}.`,
  );
  return n;
}

export function postP0(w: World): Order | null {
  const o = postOrder(w, { p0: true });
  if (!o) emit(w, 'hint', 'No free rack slot for a P0 right now.');
  return o;
}

export function toggleCone(w: World, x: number, y: number): string | null {
  const k = `${x},${y}`;
  if (w.cones.has(k)) {
    w.cones.delete(k);
    return null;
  }
  if (isBlocked(w, x, y)) return 'Cones go on open floor only.';
  if (bayAt(w.map, x, y) || chargerAt(w.map, x, y) >= 0) return 'Keep bays and chargers clear.';
  if (w.orders.some((o) => o.slot.key === k)) return 'That tile is an active pickup.';
  if (
    w.vehicles.some(
      (v) =>
        (v.tile.x === x && v.tile.y === y) ||
        (v.moveTo && v.moveTo.x === x && v.moveTo.y === y),
    )
  ) {
    return 'A vehicle is on that tile.';
  }
  w.cones.add(k);
  w.vehicles.forEach((v) => {
    if (!isManualHuman(v) && v.path.some((p) => p.x === x && p.y === y)) plan(w, v);
  });
  return null;
}

const SOURCE_ZONE_TO_RACKS: Record<DispatchSourceZone, string[]> = {
  haz: ['Z'],
  cold: ['W'],
  bulk: ['X'],
  high: ['U'],
  general: ['A', 'B', 'C', 'D', 'E'],
  any: ['Z', 'W', 'X', 'U', 'A', 'B', 'C', 'D', 'E'],
  A: ['A'],
  B: ['B'],
  C: ['C'],
  D: ['D'],
  E: ['E'],
  U: ['U'],
  W: ['W'],
  X: ['X'],
  Z: ['Z'],
};

const SOURCE_ZONE_LABELS: Record<DispatchSourceZone, string> = {
  haz: 'Hazmat (Z)',
  cold: 'Cold Storage (W)',
  bulk: 'Bulk (X)',
  high: 'High-Value (U)',
  general: 'General Racks (A–E)',
  any: 'All Zones',
  A: 'Zone A',
  B: 'Zone B',
  C: 'Zone C',
  D: 'Zone D',
  E: 'Zone E',
  U: 'High-Value (U)',
  W: 'Cold Storage (W)',
  X: 'Bulk (X)',
  Z: 'Hazmat (Z)',
};

export function dispatchOrderRoute(w: World, params: DispatchParams): DispatchResult {
  const sourceZone: DispatchSourceZone = params.sourceZone || 'haz';
  const count = Math.max(1, Math.min(DISPATCH_MAX_COUNT, Math.round(params.count ?? 3)));
  const mode = params.mode ?? 'reroute_and_spawn';

  let resolvedBay = params.targetBay && params.targetBay !== 'auto' ? params.targetBay : '';
  if (!resolvedBay) {
    if (sourceZone === 'haz' || sourceZone === 'Z') resolvedBay = 'RET';
    else if (sourceZone === 'cold' || sourceZone === 'W') resolvedBay = 'E2';
    else if (sourceZone === 'bulk' || sourceZone === 'X') resolvedBay = 'E6';
    else if (sourceZone === 'high' || sourceZone === 'U') resolvedBay = 'E4';
    else {
      const activeBays = w.bays.filter(
        (b) => !b.isTransferBay && b.id !== 'RET' && w.t >= b.departUntil,
      );
      const best =
        activeBays.sort((a, b) => a.load - b.load)[0] ||
        w.bays.find((b) => !b.isTransferBay && b.id !== 'RET') ||
        w.bays[0];
      resolvedBay = best ? best.id : 'E1';
    }
  }

  const bayExists = w.bays.some((b) => b.id === resolvedBay);
  if (!bayExists) {
    resolvedBay = w.bays[0]?.id || 'E1';
  }

  const priority =
    params.priority ??
    (resolvedBay === 'RET' || sourceZone === 'haz' || sourceZone === 'Z' ? 'p0' : 'urgent');
  const isP0 = priority === 'p0';

  const rackZones = SOURCE_ZONE_TO_RACKS[sourceZone] || ['Z'];
  const matchesOrder = (o: Order): boolean => {
    if (o.state === 'done') return false;
    if (sourceZone === 'any') return true;
    const z = o.slot.zone;
    if (sourceZone === 'haz') return z === 'Z';
    if (sourceZone === 'cold') return z === 'W';
    if (sourceZone === 'bulk') return z === 'X';
    if (sourceZone === 'high') return z === 'U';
    return rackZones.includes(z);
  };

  const orderIds: number[] = [];
  let rerouted = 0;
  let spawned = 0;

  if (mode === 'reroute_and_spawn' || mode === 'reroute_only') {
    const candidates = w.orders
      .filter(matchesOrder)
      .sort((a, b) => {
        // Prefer orders not yet at target bay, then open orders, then earliest due
        const aDiff = a.bay !== resolvedBay ? 0 : 1;
        const bDiff = b.bay !== resolvedBay ? 0 : 1;
        if (aDiff !== bDiff) return aDiff - bDiff;
        if (a.state !== b.state) return a.state === 'open' ? -1 : 1;
        return a.due - b.due;
      });

    for (const o of candidates) {
      if (rerouted >= count) break;
      o.bay = resolvedBay;
      // Dispatching never mints points: a rerouted order is never worth more than a
      // standard order of its class (P0 → P0_ORDER_VALUE, urgent → ORDER_VALUE).
      if (isP0) {
        o.p0 = true;
        o.value = Math.min(Math.max(o.value, 28), P0_ORDER_VALUE);
        o.due = Math.max(o.due, w.t + 16);
      } else if (priority === 'urgent') {
        o.value = Math.min(o.value, ORDER_VALUE);
        o.due = Math.max(o.due, w.t + 18);
      }
      rerouted++;
      orderIds.push(o.id);
    }
  }

  if (mode === 'reroute_and_spawn' || mode === 'spawn_only') {
    const remaining = mode === 'spawn_only' ? count : Math.max(0, count - rerouted);
    for (let i = 0; i < remaining; i++) {
      const z = rackZones[i % rackZones.length];
      const created = postOrder(w, {
        zone: z,
        bayId: resolvedBay,
        p0: isP0,
        force: true,
      });
      if (created) {
        // Spawned orders keep the standard value of their class (no score pump).
        created.value = Math.min(created.value, isP0 ? P0_ORDER_VALUE : ORDER_VALUE);
        if (priority === 'urgent' && !isP0) {
          created.due = Math.max(created.due, w.t + 18);
        }
        spawned++;
        orderIds.push(created.id);
      }
    }
  }

  // Re-plan AI vehicles carrying rerouted cargo or idle/claiming orders
  for (const v of w.vehicles) {
    if (isManualHuman(v)) continue;
    const touchesDispatched =
      v.cargo.some((o) => orderIds.includes(o.id)) ||
      v.orders.some((o) => orderIds.includes(o.id));
    if (touchesDispatched || v.state === 'idle' || v.state === 'parked') {
      plan(w, v);
    }
  }

  const zoneLabel = SOURCE_ZONE_LABELS[sourceZone] ?? sourceZone;
  const bayLabel = resolvedBay === 'RET' ? 'Returns & QA (RET)' : `Bay ${resolvedBay}`;
  const prioLabel = isP0 ? 'P0' : priority === 'urgent' ? 'Urgent' : 'Standard';
  const parts: string[] = [];
  if (rerouted > 0) parts.push(`${rerouted} rerouted`);
  if (spawned > 0) parts.push(`${spawned} spawned`);
  const countDetail = parts.length ? parts.join(', ') : '0 orders available';
  const summary = `Dispatched ${zoneLabel} → ${bayLabel} [${prioLabel}] (${countDetail})`;

  emit(w, isP0 ? 'p0' : 'mgr', summary);

  return {
    sourceZone,
    targetBay: resolvedBay,
    priority,
    rerouted,
    spawned,
    orderIds,
    summary,
  };
}
