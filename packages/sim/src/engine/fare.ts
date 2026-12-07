import { isTimedRun } from '@warehouse/protocol';
import {
  BLITZ_DURATION_MIN,
  type FareClass,
  type FareRating,
  type Order,
  type Point,
  RUN_CARD_GRACE_MIN,
  type RunMode,
  type Vehicle,
  type World,
} from '../types.js';
import { findPath, K_SPEED, kindAtTile } from '../map.js';
import {
  COMBO_STEPS,
  diffOf,
  LONG_PAR_MIN,
  PAR_BASE_SPEED,
  PAR_DROP_TIME,
  PAR_OVERHEAD,
  SHORT_PAR_MAX,
  SLOW_RATIO,
  SPEEDY_RATIO,
} from './constants.js';
import { emit } from './rng.js';
import { assignRival, getCardModifiers } from './helpers.js';
import { comboStepsOf, stampDaily, worldDayKey } from './daily.js';
import { xdockOpen } from './putaway.js';
import { cardsOnComboMax, redealRunHand } from './cards.js';

/** Carpool Mega-Stack payout multipliers for multi-pallet single-bay drops. */
export const CARPOOL_MULTIPLIER_2 = 1.35;
export const CARPOOL_MULTIPLIER_3 = 1.75;

/** Act 3 "Last Truck" Climax window (final 45 game-min of a timed Blitz/Daily run). */
export const ACT3_CLIMAX_MIN = 45;
export const ACT3_CLOSER_BONUS_MUL = 1.5;

/** Buzzer Beater grace window when a timed run expires close to the target bay with cargo. */
export const BUZZER_BEATER_DIST = 3.0;
export const BUZZER_BEATER_GRACE_MIN = 4.0;

/**
 * Carpool Mega-Stack multiplier: delivering 1 pallet pays 1.0× (unchanged),
 * 2 pallets in one batch pays 1.35×, and 3+ pallets in one batch pays 1.75×.
 */
export function carpoolStackMultiplier(batchSize: number): number {
  if (batchSize >= 3) return CARPOOL_MULTIPLIER_3;
  if (batchSize === 2) return CARPOOL_MULTIPLIER_2;
  return 1.0;
}

/** True during the final 45 game-min ("Last Truck" Act 3 Climax) of a timed Blitz/Daily run. */
export function inAct3Climax(w: Pick<World, 't'>, v: Vehicle): boolean {
  if (!isTimedRun(v.runMode) || v.runEndsAt == null || v.runFinished) return false;
  return w.t >= v.runEndsAt - ACT3_CLIMAX_MIN;
}

/** Minimum Euclidean distance (tiles) from `v` to any target bay tile of its carried cargo. */
export function distToCargoTargetBay(w: World, v: Vehicle): number {
  if (!v.cargo.length) return Infinity;
  let best = Infinity;
  for (const o of v.cargo) {
    if (o.putaway) {
      if (o.xdockBay && xdockOpen(w, o)) {
        const xbay = w.map.bays.find((b) => b.id === o.xdockBay);
        if (xbay) {
          for (const t of xbay.tiles) {
            const d = Math.hypot(v.px - (t.x + 0.5), v.py - (t.y + 0.5));
            if (d < best) best = d;
          }
        }
      }
      continue;
    }
    const bay = w.map.bays.find((b) => b.id === o.bay);
    if (!bay) continue;
    for (const t of bay.tiles) {
      const d = Math.hypot(v.px - (t.x + 0.5), v.py - (t.y + 0.5));
      if (d < best) best = d;
    }
  }
  return best;
}

/** True when a driver with cargo is close enough to their target bay to trigger Buzzer Beater grace. */
export function canTriggerBuzzerBeater(w: World, v: Vehicle): boolean {
  return v.cargo.length > 0 && distToCargoTargetBay(w, v) <= BUZZER_BEATER_DIST;
}

/** Bay tile nearest (Manhattan, ties by tile order) to a point; ignores live traffic so par is stable. */
function parDropTile(w: World, bayId: string, fx: number, fy: number): Point | null {
  const bay = w.map.bays.find((b) => b.id === bayId);
  if (!bay || !bay.tiles.length) return null;
  let best = bay.tiles[0];
  let bd = Infinity;
  for (const t of bay.tiles) {
    const d = Math.abs(t.x - fx) + Math.abs(t.y - fy);
    if (d < bd) {
      bd = d;
      best = t;
    }
  }
  return best;
}

/**
 * Par time (game-min) for a leg: the planner's `findPath` route timed tile by tile at
 * `PAR_BASE_SPEED × K_SPEED[floor kind]` (× difficulty speed), times `PAR_OVERHEAD`,
 * plus the fork time. Deterministic for a given map, cones and heat field.
 * Returns null when no route exists.
 */
export function parFor(
  w: World,
  from: Point,
  to: Point,
  forkTime: number = PAR_DROP_TIME,
): number | null {
  const path = findPath(w, from.x, from.y, to.x, to.y);
  if (path === null) return null;
  const diffSpeed = diffOf(w).speed ?? 1;
  let travel = 0;
  for (const p of path) {
    travel += 1 / (PAR_BASE_SPEED * diffSpeed * K_SPEED[kindAtTile(w.map, p.x, p.y)]);
  }
  return Math.round((travel * PAR_OVERHEAD + forkTime / diffSpeed) * 100) / 100;
}

/** Par for an order's loaded leg: pickup access tile → nearest tile of its bay (or the putaway rack). */
export function parLoadedFor(w: World, o: Order): number | null {
  if (o.putaway) {
    return parFor(
      w,
      { x: o.slot.ax, y: o.slot.ay },
      { x: o.putaway.ax, y: o.putaway.ay },
      PAR_DROP_TIME,
    );
  }
  return parBayFor(w, o);
}

/** Par for the pickup → bay leg (used for cross-dock deliveries of inbound pallets). */
export function parBayFor(w: World, o: Order): number | null {
  const to = parDropTile(w, o.bay, o.slot.ax, o.slot.ay);
  if (!to) return null;
  return parFor(w, { x: o.slot.ax, y: o.slot.ay }, to, PAR_DROP_TIME);
}

/** Speed rating for a delivered pallet. Late is always Slow; no par → Normal. */
export function rateFare(actual: number, par: number | null | undefined, onTime: boolean): FareRating {
  if (!onTime) return 'slow';
  if (par == null || !(par > 0)) return 'normal';
  if (actual <= par * SPEEDY_RATIO) return 'speedy';
  if (actual > par * SLOW_RATIO) return 'slow';
  return 'normal';
}

export function comboOf(v: Vehicle): number {
  const steps = comboStepsOf(v);
  return steps[Math.max(0, Math.min(steps.length - 1, v.comboStep ?? 0))];
}

export function setComboStep(v: Vehicle, step: number): void {
  const steps = comboStepsOf(v);
  v.comboStep = Math.max(0, Math.min(steps.length - 1, step));
  v.combo = steps[v.comboStep];
  v.comboBest = Math.max(v.comboBest ?? 1, v.combo);
}

/**
 * Loaded-leg par used for rating: `parLoaded` rescaled by the difficulty speed stamped at
 * pickup vs the current one (par ∝ 1 / speed), so a mid-leg difficulty change is fair.
 */
export function ratedParLoaded(w: World, o: Order): number | null {
  if (o.parLoaded == null) return null;
  const stamp = o.parDiffSpeed;
  const cur = diffOf(w).speed ?? 1;
  if (!stamp || !(cur > 0) || stamp === cur) return o.parLoaded;
  return Math.round(((o.parLoaded * stamp) / cur) * 100) / 100;
}

/** Stamp an order's loaded-leg par (and the difficulty speed it was computed at). */
export function stampParLoaded(w: World, o: Order): void {
  o.parLoaded = parLoadedFor(w, o) ?? undefined;
  o.parDiffSpeed = diffOf(w).speed ?? 1;
}

export function stepCombo(w: World, v: Vehicle): void {
  const prev = v.comboStep ?? 0;
  setComboStep(v, prev + 1);
  // Combo-max cards trigger on first reaching ×2 (Combo Day's extra ×2.5 step doesn't re-fire).
  if (prev < COMBO_STEPS.length - 1 && v.comboStep === COMBO_STEPS.length - 1) cardsOnComboMax(w, v);
}

/** Reset combo (Slow, crash, pallet drop, skid). Combo King perk floors the reset at 1.2×. */
export function resetCombo(w: World, v: Vehicle, reason: string): void {
  const floor = getCardModifiers(w, v).comboFloor ?? 0;
  const prev = v.comboStep ?? 0;
  if (prev <= floor) {
    setComboStep(v, prev);
    return;
  }
  setComboStep(v, floor);
  emit(w, 'combo_reset', `${v.id} combo reset (${reason}), back to ×${v.combo}`, {
    vid: v.id,
    reason,
    combo: v.combo,
  });
}

function resetFareStats(v: Vehicle): void {
  v.comboStep = 0;
  v.combo = 1;
  v.comboBest = 1;
  v.fareTrips = 0;
  v.speedyTrips = 0;
  v.fareLog = [];
  v.brakeFrom = null;
  v.precisionArmed = null;
  v.sway = 0;
  v.swayVel = 0;
  v.swayWarn = 0;
  v.nearMissStreak = 0;
  v.nearMissCooldowns = {};
  v.buzzerGraceUntil = undefined;
}

export function startDriverRun(w: World, v: Vehicle, mode: RunMode = 'blitz'): void {
  v.runMode = mode;
  v.runStartedAt = isTimedRun(mode) ? null : w.t;
  v.runGraceUntil = isTimedRun(mode) ? Math.round((w.t + RUN_CARD_GRACE_MIN) * 10) / 10 : null;
  v.runEndsAt = null;
  v.runPts = 0;
  v.runDeliveries = 0;
  v.runOnTime = 0;
  v.runIncidents = 0;
  v.runTape = '';
  v.runCharged = false;
  stampDaily(w, v);
  v.streak = 0;
  v.bestStreak = 0;
  v.runFinished = false;
  v.sPts = 0;
  v.bankedPts = 0;
  v.sShipped = 0;
  resetFareStats(v);
  v.fareOffer = null;
  v.carpoolDeclined = null;
  v.dispatchersCall = null;
  assignRival(w, v);
}

/**
 * Start a human's personal Blitz clock (no-op unless the run is a blitz whose clock has
 * not started). Called on the first real driving input (stepHuman), the first interact
 * (humanInteract) and Co-Pilot engagement — never on keepCards, so reading / keeping the
 * opening cards never burns run time.
 */
export function startBlitzClock(w: World, v: Vehicle): void {
  if (!isTimedRun(v.runMode) || v.runMode === 'heat' || v.runStartedAt !== null || v.runFinished || v.wheelPaused) return;
  // A Daily belongs to the UTC day its clock starts on. If midnight passed between the deal
  // and the first input, switch to the new day and re-deal its hand before the clock runs.
  if (v.runMode === 'daily' && v.dailyKey !== worldDayKey(w)) {
    stampDaily(w, v);
    redealRunHand(w, v);
  }
  if (v.runEndsAt == null) {
    v.runStartedAt = w.t;
    v.runEndsAt = Math.round((w.t + BLITZ_DURATION_MIN) * 10) / 10;
  } else {
    v.runStartedAt = Math.max(0, v.runEndsAt - BLITZ_DURATION_MIN);
  }
  v.runGraceUntil = null;
}

/**
 * Switch a driver's run mode. A real change (or restarting a finished run) starts a
 * completely fresh run (`startDriverRun`): points, deliveries, streaks, combo and fare
 * stats are reset, so nothing earned in one mode can be carried into a new Blitz clock,
 * and Free Range PPM is measured from the switch (`runStartedAt = w.t`). The hand is
 * re-dealt for the new mode (Blitz deck vs the full Free Range deck).
 */
export function setDriverRunMode(w: World, vOrId: Vehicle | string, mode: RunMode): void {
  const v =
    typeof vOrId === 'string'
      ? w.vehicles.find(
          (x) =>
            x.id === vOrId ||
            x.controlledByClientId === vOrId ||
            x.ownerClientId === vOrId ||
            x.driver === vOrId,
        )
      : vOrId;
  if (!v) return;
  if (v.runMode === mode && !v.runFinished) return;
  startDriverRun(w, v, mode);
  if (v.human) redealRunHand(w, v);
}

export function computeDriverPpm(
  wOrV: Pick<World, 't' | 'shiftTime'> | Vehicle,
  vOrWT?: Vehicle | Pick<World, 't' | 'shiftTime'> | number,
): number {
  const isVFirst =
    typeof vOrWT === 'number' ||
    vOrWT === undefined ||
    ('human' in wOrV && !('vehicles' in wOrV));
  const v = (isVFirst ? wOrV : vOrWT) as Vehicle;
  const wObj = (
    isVFirst
      ? typeof vOrWT === 'object' && vOrWT !== null
        ? vOrWT
        : null
      : wOrV
  ) as Partial<Pick<World, 't' | 'shiftTime'>> | null;
  const nowT = typeof vOrWT === 'number' ? vOrWT : (wObj?.t ?? 0);
  if (!v.human) {
    const rawShiftTime = wObj?.shiftTime;
    const shiftSimMin = Math.max(
      15,
      (rawShiftTime && rawShiftTime > 0 ? rawShiftTime : nowT % 480) || 60,
    );
    const realMinutes = shiftSimMin / 60.0;
    const shipped = v.sShipped ?? 0;
    return Math.round((shipped / Math.max(0.25, realMinutes)) * 10) / 10;
  }
  const start = v.runStartedAt ?? 0;
  const end = v.runFinished && (v.runEndsAt ?? 0) > start ? (v.runEndsAt ?? nowT) : nowT;
  const elapsedSimMin = Math.max(1.0, end - start);
  const realMinutes = elapsedSimMin / 60.0;
  const shipped = v.runDeliveries ?? v.sShipped ?? 0;
  return Math.round((shipped / Math.max(0.25, realMinutes)) * 10) / 10;
}

export function computeBlitzPacePts(
  wOrV: Pick<World, 't' | 'shiftTime'> | Vehicle,
  vOrW: Vehicle | Pick<World, 't' | 'shiftTime'>,
): number {
  const isVFirst = 'human' in wOrV && !('vehicles' in wOrV);
  const v = (isVFirst ? wOrV : vOrW) as Vehicle;
  const w = (isVFirst ? vOrW : wOrV) as Pick<World, 't' | 'shiftTime'>;
  if (v.human) {
    const rawPts = v.runPts ?? v.sPts ?? 0;
    if (v.runMode === 'freerange' && v.runStartedAt != null) {
      const end =
        v.runFinished && (v.runEndsAt ?? 0) > v.runStartedAt ? (v.runEndsAt ?? w.t) : w.t;
      const elapsedSimMin = Math.max(BLITZ_DURATION_MIN, end - v.runStartedAt);
      return Math.round((rawPts * BLITZ_DURATION_MIN) / elapsedSimMin);
    }
    return Math.round(rawPts);
  }
  const shiftSimMin = Math.max(
    BLITZ_DURATION_MIN,
    (w.shiftTime && w.shiftTime > 0 ? w.shiftTime : w.t % 480) || 60,
  );
  return Math.round(((v.sPts ?? 0) * BLITZ_DURATION_MIN) / shiftSimMin);
}

export function computeBlitzPaceShipped(
  wOrV: Pick<World, 't' | 'shiftTime'> | Vehicle,
  vOrW: Vehicle | Pick<World, 't' | 'shiftTime'>,
): number {
  const isVFirst = 'human' in wOrV && !('vehicles' in wOrV);
  const v = (isVFirst ? wOrV : vOrW) as Vehicle;
  const w = (isVFirst ? vOrW : wOrV) as Pick<World, 't' | 'shiftTime'>;
  if (v.human) {
    const shipped = Math.max(v.runDeliveries ?? 0, v.sShipped ?? 0);
    if (v.runMode === 'freerange' && v.runStartedAt != null) {
      const end =
        v.runFinished && (v.runEndsAt ?? 0) > v.runStartedAt ? (v.runEndsAt ?? w.t) : w.t;
      const elapsedSimMin = Math.max(BLITZ_DURATION_MIN, end - v.runStartedAt);
      return Math.round((shipped * BLITZ_DURATION_MIN) / elapsedSimMin);
    }
    return shipped;
  }
  const shiftSimMin = Math.max(
    BLITZ_DURATION_MIN,
    (w.shiftTime && w.shiftTime > 0 ? w.shiftTime : w.t % 480) || 60,
  );
  return Math.round(((v.sShipped ?? 0) * BLITZ_DURATION_MIN) / shiftSimMin);
}

export function computeDriverOnTimePct(v: Vehicle): number {
  const total = v.runDeliveries ?? 0;
  if (total <= 0) return 100;
  return Math.round(((v.runOnTime ?? 0) / total) * 100);
}

/** 🔴 long haul: P0, or a loaded-leg par ≥ LONG_PAR_MIN. Vehicle-independent. */
export function isLongHaul(o: Pick<Order, 'p0' | 'parLoaded'>): boolean {
  return o.p0 || (o.parLoaded != null && o.parLoaded >= LONG_PAR_MIN);
}

/** 🟢 short hop: not P0 and a loaded-leg par ≤ SHORT_PAR_MAX. Vehicle-independent. */
export function isShortHop(o: Pick<Order, 'p0' | 'parLoaded'>): boolean {
  return !o.p0 && o.parLoaded != null && o.parLoaded <= SHORT_PAR_MAX;
}

/** Colour class for an option: contract pallets first, then long / short / cross. */
export function farClassFor(p0: boolean, parLoaded: number | null, contract: boolean): FareClass {
  if (contract) return 'contract';
  const o = { p0, parLoaded: parLoaded ?? undefined };
  if (isLongHaul(o)) return 'long';
  if (isShortHop(o)) return 'short';
  return 'cross';
}
