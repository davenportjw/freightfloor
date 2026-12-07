/**
 * Shift Commander Mode — Deterministic 5-minute 3-truck AI squad engine.
 *
 * Manages squad lifecycle on `World` (`w.commanderRuns`, `v.commanderId`, `v.isCommanderSquad`)
 * without consuming human driver seats and bounded cleanly within `FLEET_CAP`.
 */
import {
  COMMANDER_STRATEGIES,
  CommanderTruckSpecSchema,
  type CommanderSquadState,
  type CommanderStrategy,
  type CommanderTruckSpec,
} from '@warehouse/protocol';
import {
  FLEET_CAP,
  type AgentDirective,
  type Vehicle,
  type World,
} from '../types.js';
import { CHASSIS_SPECS, isForkliftClass } from './chassis.js';
import { applyAgentDirective, type RawAgentDirectiveInput } from './commands.js';
import { nextLeg } from './navigation.js';
import { defaultTacticsFor, emit } from './rng.js';
import { addVehicle } from './vehicles.js';

/** 5 real minutes = 300 game-min at 10 Hz (`TICK_MIN = 0.1` game-min/tick). */
export const COMMANDER_DURATION_MIN = 300;
export const COMMANDER_SQUAD_SIZE = 3;
export const MAX_ACTIVE_COMMANDERS_PER_SITE = 2;
export const COMMANDER_ZERO_INCIDENT_BONUS = 150;
export const COMMANDER_INCIDENT_PENALTY = 40;

export interface StartCommanderRunOptions {
  commanderId: string;
  commanderPublicId: string;
  commanderName: string;
  trucks: CommanderTruckSpec[];
}

export type StartCommanderRunResult =
  | { ok: true; state: CommanderSquadState }
  | { ok: false; error: string };

export type IssueCommanderOrderResult =
  | { ok: true; vid: string; directive: AgentDirective }
  | { ok: false; error: string };

export interface CompletedCommanderRun {
  commanderId: string;
  state: CommanderSquadState;
}

const ZONE_TOKEN_ALIAS: Record<string, string> = {
  HAZ: 'Z',
  HAZMAT: 'Z',
  COLD: 'W',
  BULK: 'X',
  HIGH: 'U',
};

function normalizeFocusZone(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed || trimmed === 'ANY' || trimmed === 'ALL' || trimmed === 'AUTO') return null;
  if (ZONE_TOKEN_ALIAS[trimmed]) return ZONE_TOKEN_ALIAS[trimmed]!;
  if (/^[A-Z]$/.test(trimmed)) return trimmed;
  return trimmed.slice(0, 16);
}

function normalizeFocusBay(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed || trimmed === 'AUTO' || trimmed === 'ALL' || trimmed === 'ANY') return null;
  return trimmed.slice(0, 16);
}

function deriveShortTag(w: World, commanderPublicId: string, commanderId: string): string {
  const raw = (commanderPublicId || commanderId).replace(
    /^(p1_|pub_|usr_|user_|cli_|client_|cmd_)/i,
    '',
  );
  const source = raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  const stripped = source.replace(/^(P1|PUB|USR|USER|CLI|CLIENT|CMD)/, '');
  const base = (stripped.slice(0, 4) || source.slice(-4) || 'SQD').slice(0, 4);

  const inUse = (tag: string): boolean => {
    const prefix = `CMD-${tag}-`;
    if (w.vehicles.some((v) => v.id.startsWith(prefix))) return true;
    for (const run of Object.values(w.commanderRuns ?? {})) {
      if (run.active && !run.finished && run.squadVids.some((id) => id.startsWith(prefix))) {
        return true;
      }
    }
    return false;
  };

  if (!inUse(base)) return base;
  for (let suffix = 2; suffix <= 99; suffix++) {
    const candidate = `${base.slice(0, Math.max(1, 4 - String(suffix).length))}${suffix}`;
    if (!inUse(candidate)) return candidate;
  }
  return `${base.slice(0, 2)}${w.vehicleSeq % 100}`;
}

/**
 * Pure composite Shift Commander score formula:
 * `ordersPerHr * 10 + onTimePct * 2 + (incidents === 0 && deliveries > 0 ? 150 : -incidents * 40)`,
 * clamped to non-negative integers (`>= 0`).
 */
export function computeCommanderScore(
  ordersPerHr: number,
  onTimePct: number,
  deliveries: number,
  incidents: number,
): number {
  const bonusOrPenalty =
    incidents === 0 && deliveries > 0
      ? COMMANDER_ZERO_INCIDENT_BONUS
      : -incidents * COMMANDER_INCIDENT_PENALTY;
  const raw = ordersPerHr * 10 + onTimePct * 2 + bonusOrPenalty;
  return Math.max(0, Math.round(raw));
}

/** Recomputes `ordersPerHr`, `onTimePct`, and `score` in place on `run` for sim time `nowT`. */
export function recomputeCommanderMetrics(run: CommanderSquadState, nowT: number): void {
  const effectiveNow = Math.min(nowT, run.runEndsAt);
  const elapsedMin = Math.max(1, effectiveNow - run.runStartedAt);
  const deliveries = Math.max(0, run.deliveries);
  const onTime = Math.max(0, Math.min(deliveries, run.onTime));
  const incidents = Math.max(0, run.incidents);

  const ordersPerHr =
    deliveries > 0 ? Math.round(((deliveries * 60) / elapsedMin) * 10) / 10 : 0;
  const onTimePct =
    deliveries > 0 ? Math.max(0, Math.min(100, Math.round(((onTime / deliveries) * 100) * 10) / 10)) : 0;

  run.deliveries = deliveries;
  run.onTime = onTime;
  run.incidents = incidents;
  run.ordersPerHr = ordersPerHr;
  run.onTimePct = onTimePct;
  run.score = computeCommanderScore(ordersPerHr, onTimePct, deliveries, incidents);
}

/** Lookup active or recently finished Commander squad state by `commanderId`. */
export function getCommanderRun(w: World, commanderId: string): CommanderSquadState | null {
  return w.commanderRuns?.[commanderId] ?? null;
}

/** Return all vehicles currently on the floor belonging to `commanderId`'s squad. */
export function getCommanderSquadVehicles(w: World, commanderId: string): Vehicle[] {
  return w.vehicles.filter((v) => v.isCommanderSquad === true && v.commanderId === commanderId);
}

/** Count active (in-progress) Shift Commander runs on this site. */
export function countActiveCommanderRuns(w: World): number {
  if (!w.commanderRuns) return 0;
  let count = 0;
  for (const run of Object.values(w.commanderRuns)) {
    if (run.active && !run.finished) count++;
  }
  return count;
}

function releaseSquadVehicleOrders(w: World, v: Vehicle): void {
  const held = [...v.cargo, ...v.orders];
  for (const o of held) {
    if (!o || typeof o !== 'object' || o.state === 'done') continue;
    o.state = 'open';
    o.claimant = null;
    delete o.chosenAt;
  }
  for (const o of w.orders) {
    if (o.claimant === v.id && o.state !== 'done') {
      o.state = 'open';
      o.claimant = null;
      delete o.chosenAt;
    }
  }
  v.cargo = [];
  v.orders = [];
  v.target = null;
  v.path = [];
  v.moveTo = null;
  v.fareOffer = null;
}

function despawnCommanderVehicles(w: World, commanderId: string): number {
  const removedIds = new Set<string>();
  for (let i = w.vehicles.length - 1; i >= 0; i--) {
    const v = w.vehicles[i]!;
    if (v.isCommanderSquad === true && v.commanderId === commanderId) {
      releaseSquadVehicleOrders(w, v);
      removedIds.add(v.id);
      w.vehicles.splice(i, 1);
    }
  }
  if (removedIds.size > 0) {
    w.pendingDecisions = w.pendingDecisions.filter((d) => !removedIds.has(d.agentId));
  }
  return removedIds.size;
}

function isValidCommanderStrategy(value: unknown): value is CommanderStrategy {
  return (
    typeof value === 'string' &&
    (COMMANDER_STRATEGIES as readonly string[]).includes(value)
  );
}

/**
 * Start a 5-minute Shift Commander run with 3 dedicated AI squad vehicles (`CMD-<short>-1..3`).
 * Never consumes human driver seats and enforces both `MAX_ACTIVE_COMMANDERS_PER_SITE` and `FLEET_CAP`.
 */
export function startCommanderRun(
  w: World,
  opts: StartCommanderRunOptions,
): StartCommanderRunResult {
  const commanderId = typeof opts.commanderId === 'string' ? opts.commanderId.trim() : '';
  const commanderPublicId =
    typeof opts.commanderPublicId === 'string' ? opts.commanderPublicId.trim() : '';
  const commanderName =
    typeof opts.commanderName === 'string' && opts.commanderName.trim()
      ? opts.commanderName.trim()
      : 'Commander';

  if (!commanderId) {
    return { ok: false, error: 'Missing commanderId.' };
  }
  if (!commanderPublicId) {
    return { ok: false, error: 'Missing commanderPublicId.' };
  }
  if (!Array.isArray(opts.trucks) || opts.trucks.length !== COMMANDER_SQUAD_SIZE) {
    return {
      ok: false,
      error: `Shift Commander requires exactly ${COMMANDER_SQUAD_SIZE} trucks.`,
    };
  }

  const parsedTrucks: CommanderTruckSpec[] = [];
  for (let i = 0; i < opts.trucks.length; i++) {
    const raw = opts.trucks[i];
    const parsed = CommanderTruckSpecSchema.safeParse(raw);
    if (!parsed.success || !isForkliftClass(parsed.data.chassis) || !isValidCommanderStrategy(parsed.data.strategy)) {
      return { ok: false, error: `Invalid truck specification at slot ${i + 1}.` };
    }
    parsedTrucks.push(parsed.data);
  }

  w.commanderRuns ??= {};
  const existing = w.commanderRuns[commanderId];
  if (existing && existing.active && !existing.finished) {
    return { ok: false, error: 'You already have an active Shift Commander run.' };
  }

  if (countActiveCommanderRuns(w) >= MAX_ACTIVE_COMMANDERS_PER_SITE) {
    return {
      ok: false,
      error: `Maximum active Shift Commanders (${MAX_ACTIVE_COMMANDERS_PER_SITE}) reached on this site.`,
    };
  }

  // Clean any lingering finished squad vehicles for this commander before checking FLEET_CAP
  despawnCommanderVehicles(w, commanderId);

  if (w.vehicles.length + COMMANDER_SQUAD_SIZE > FLEET_CAP) {
    return {
      ok: false,
      error: `Fleet cap (${FLEET_CAP}) reached; cannot spawn ${COMMANDER_SQUAD_SIZE} squad trucks.`,
    };
  }

  const runStartedAt = Math.round(w.t * 10) / 10;
  const runEndsAt = Math.round((runStartedAt + COMMANDER_DURATION_MIN) * 10) / 10;
  const shortTag = deriveShortTag(w, commanderPublicId, commanderId);

  const spawned: Vehicle[] = [];
  for (let i = 0; i < COMMANDER_SQUAD_SIZE; i++) {
    const spec = parsedTrucks[i]!;
    const chassisSpec = CHASSIS_SPECS[spec.chassis];
    const v = addVehicle(w, {
      silent: true,
      type: chassisSpec.vehicleType,
      strategy: spec.strategy,
    });
    if (!v) {
      // Atomic rollback: never leave partial squad trucks on the floor
      for (const s of spawned) {
        const idx = w.vehicles.indexOf(s);
        if (idx >= 0) w.vehicles.splice(idx, 1);
      }
      return { ok: false, error: 'No free floor tile available to spawn Shift Commander squad.' };
    }

    const vid = `CMD-${shortTag}-${i + 1}`;
    v.id = vid;
    v.human = false;
    v.autopilot = false;
    v.isPlayerVehicle = false;
    v.isBot = false;
    v.extra = false; // Protect from manual floor-manager `removeVehicle`
    v.ownerClientId = null;
    v.controlledByClientId = null;
    v.playerOpaqueId = null;
    v.driver = null;
    v.isCommanderSquad = true;
    v.commanderId = commanderId;
    v.chassis = spec.chassis;
    v.type = chassisSpec.vehicleType;
    v.strategy = spec.strategy;
    v.tactics = defaultTacticsFor(spec.strategy);
    v.battery = 100;
    v.runMode = 'commander';
    v.runStartedAt = runStartedAt;
    v.runEndsAt = runEndsAt;
    v.runGraceUntil = null;
    v.runFinished = false;

    const focusZone = normalizeFocusZone(spec.focusZone);
    const focusBay = normalizeFocusBay(spec.focusBay);
    const preferredZones = focusZone ? [focusZone] : [];
    const preferredBays = focusBay ? [focusBay] : [];
    const priority = focusZone ? 'zone_focus' : focusBay ? 'bay_focus' : 'balanced';

    const focusParts: string[] = [];
    if (focusZone) focusParts.push(`Zone ${focusZone}`);
    if (focusBay) focusParts.push(`Bay ${focusBay}`);
    const summary =
      focusParts.length > 0
        ? `Squad ${spec.strategy} · ${focusParts.join(' · ')}`
        : `Squad ${spec.strategy}`;

    v.directive = {
      strategy: spec.strategy,
      persona: spec.strategy,
      priority,
      focusZones: preferredZones,
      focusBays: preferredBays,
      ...(focusZone ? { preferredZone: focusZone } : {}),
      ...(focusBay ? { preferredBay: focusBay } : {}),
      preferredZones,
      preferredBays,
      avoidZones: [],
      immediateTask: null,
      summary,
      updatedAt: w.t,
    };
    v.tactics.note = summary;

    spawned.push(v);
  }

  const squadVids = spawned.map((v) => v.id);
  const state: CommanderSquadState = {
    active: true,
    commanderPublicId,
    commanderName,
    runStartedAt,
    runEndsAt,
    squadVids,
    deliveries: 0,
    onTime: 0,
    incidents: 0,
    score: 0,
    ordersPerHr: 0,
    onTimePct: 0,
    finished: false,
  };

  w.commanderRuns[commanderId] = state;

  emit(
    w,
    'commander_start',
    `${commanderName} launched a 5-min Shift Commander squad (${squadVids.join(', ')}).`,
    {
      kind: 'commander_start',
      commanderId,
      commanderPublicId,
      commanderName,
      squadVids,
      runStartedAt,
      runEndsAt,
    },
  );

  return { ok: true, state };
}

/**
 * Issue a live directive order to one of the commander's own squad trucks.
 * Strictly enforces `v.isCommanderSquad && v.commanderId === commanderId`.
 */
export function issueCommanderOrder(
  w: World,
  commanderId: string,
  vid: string,
  directive: RawAgentDirectiveInput,
): IssueCommanderOrderResult {
  const run = w.commanderRuns?.[commanderId];
  if (!run || !run.active || run.finished) {
    return { ok: false, error: 'No active Shift Commander run.' };
  }

  const v = w.vehicles.find((x) => x.id === vid);
  if (!v) {
    return { ok: false, error: `Unknown vehicle: ${vid}.` };
  }
  if (v.isCommanderSquad !== true || v.commanderId !== commanderId) {
    return { ok: false, error: 'Vehicle does not belong to your Shift Commander squad.' };
  }

  const rawZones = directive.focusZones ?? directive.preferredZones ?? (directive.preferredZone ? [directive.preferredZone] : undefined);
  const normalizedZones = rawZones
    ? rawZones.map((z) => normalizeFocusZone(z)).filter((z): z is string => z !== null)
    : undefined;
  const rawBays = directive.focusBays ?? directive.preferredBays ?? (directive.preferredBay ? [directive.preferredBay] : undefined);
  const normalizedBays = rawBays
    ? rawBays.map((b) => normalizeFocusBay(b)).filter((b): b is string => b !== null)
    : undefined;

  const sanitized: RawAgentDirectiveInput = {
    ...directive,
    // Squad vehicles are always AI-controlled; never flip them to manual human mode.
    autopilot: undefined,
    ...(normalizedZones !== undefined
      ? {
          focusZones: normalizedZones,
          preferredZones: normalizedZones,
          preferredZone: normalizedZones[0],
        }
      : {}),
    ...(normalizedBays !== undefined
      ? {
          focusBays: normalizedBays,
          preferredBays: normalizedBays,
          preferredBay: normalizedBays[0],
        }
      : {}),
  };

  const applied = applyAgentDirective(w, v, sanitized);
  if (!applied) {
    return { ok: false, error: `Could not apply directive to ${vid}.` };
  }

  // Ensure `deliver_cargo` immediately drops unpicked claims and heads to the bay when carrying cargo.
  const taskKind =
    typeof sanitized.immediateTask === 'string'
      ? sanitized.immediateTask
      : sanitized.immediateTask?.kind;
  if (taskKind === 'deliver_cargo' && v.cargo.length > 0) {
    for (const o of v.orders) {
      if (!v.cargo.includes(o) && o.state === 'claimed' && o.claimant === v.id) {
        o.state = 'open';
        o.claimant = null;
      }
    }
    v.orders = v.orders.filter((o) => v.cargo.includes(o));
    nextLeg(w, v);
  }

  return { ok: true, vid: v.id, directive: applied };
}

/**
 * Record a completed delivery by a Shift Commander squad truck and update live squad metrics.
 * Safe no-op for non-squad vehicles or inactive/finished runs.
 */
export function onCommanderDelivery(
  w: World,
  v: Vehicle,
  onTime: boolean,
  _pts = 0,
): CommanderSquadState | null {
  if (v.isCommanderSquad !== true || !v.commanderId) return null;
  const run = w.commanderRuns?.[v.commanderId];
  if (!run || !run.active || run.finished) return null;

  run.deliveries += 1;
  if (onTime) run.onTime += 1;
  recomputeCommanderMetrics(run, w.t);
  return run;
}

/**
 * Record a collision/incident involving an at-fault Shift Commander squad truck.
 * Safe no-op for non-squad vehicles or inactive/finished runs.
 */
export function onCommanderIncident(w: World, v: Vehicle): CommanderSquadState | null {
  if (v.isCommanderSquad !== true || !v.commanderId) return null;
  const run = w.commanderRuns?.[v.commanderId];
  if (!run || !run.active || run.finished) return null;

  run.incidents += 1;
  recomputeCommanderMetrics(run, w.t);
  return run;
}

/**
 * Step all active Shift Commander runs:
 * - Recomputes live `ordersPerHr`, `onTimePct`, and `score`.
 * - Finalizes runs when `w.t >= runEndsAt`: sets `finished = true`, `active = false`,
 *   releases carried/claimed orders back to `'open'`, despawns all `CMD-*` squad trucks,
 *   and emits `'commander_end'`.
 *
 * Returns newly completed runs for caller persistence/notifications.
 */
export function stepCommanderRuns(w: World): CompletedCommanderRun[] {
  const runs = w.commanderRuns;
  if (!runs) return [];

  const completed: CompletedCommanderRun[] = [];
  for (const [commanderId, run] of Object.entries(runs)) {
    if (!run.active || run.finished) continue;

    if (w.t >= run.runEndsAt) {
      recomputeCommanderMetrics(run, run.runEndsAt);
      run.active = false;
      run.finished = true;
      despawnCommanderVehicles(w, commanderId);

      emit(
        w,
        'commander_end',
        `${run.commanderName}'s Shift Commander shift ended: ${run.score} pts (${run.deliveries} deliveries, ${run.ordersPerHr.toFixed(1)}/hr, ${run.onTimePct}% on-time, ${run.incidents} incidents).`,
        {
          kind: 'commander_end',
          commanderId,
          commanderPublicId: run.commanderPublicId,
          commanderName: run.commanderName,
          score: run.score,
          deliveries: run.deliveries,
          onTime: run.onTime,
          incidents: run.incidents,
          ordersPerHr: run.ordersPerHr,
          onTimePct: run.onTimePct,
        },
      );

      completed.push({ commanderId, state: run });
    } else {
      // Recompute live metrics each second (and whenever w.t advances)
      recomputeCommanderMetrics(run, w.t);
    }
  }
  return completed;
}

/**
 * Cleanly tear down a commander's run (e.g. on socket disconnect or abort):
 * releases carried/claimed orders back to `'open'`, despawns all `CMD-*` vehicles,
 * emits `'commander_end'` if the run was still active, and deletes the run record.
 */
export function cleanupCommanderRun(w: World, commanderId: string): boolean {
  const run = w.commanderRuns?.[commanderId];
  const despawned = despawnCommanderVehicles(w, commanderId);
  if (!run && despawned === 0) return false;

  if (run && run.active && !run.finished) {
    recomputeCommanderMetrics(run, w.t);
    run.active = false;
    run.finished = true;
    emit(
      w,
      'commander_end',
      `${run.commanderName}'s Shift Commander squad stood down (${run.deliveries} deliveries, ${run.score} pts).`,
      {
        kind: 'commander_end',
        commanderId,
        commanderPublicId: run.commanderPublicId,
        commanderName: run.commanderName,
        score: run.score,
        deliveries: run.deliveries,
        onTime: run.onTime,
        incidents: run.incidents,
        ordersPerHr: run.ordersPerHr,
        onTimePct: run.onTimePct,
        aborted: true,
      },
    );
  }

  if (w.commanderRuns && commanderId in w.commanderRuns) {
    delete w.commanderRuns[commanderId];
  }
  return true;
}
