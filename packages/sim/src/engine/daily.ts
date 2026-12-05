import {
  addDays,
  DAILY_MODIFIERS,
  type DailyInfo,
  dailyModifierFor,
  type DailyModifierId,
  dailyNumber,
  dailySeed,
  dayKey,
  dayKeyToMs,
  mulberry32,
} from '@warehouse/protocol';
import type { Order, Vehicle, World } from '../types.js';
import { BLITZ_DEAL_SIZE, BLITZ_DECK, COMBO_STEPS, LONG_PAR_MIN } from './constants.js';
import { addPts } from './helpers.js';

// ---------- Daily Shift ----------
/** Max `runTape` length (share card shows up to 20; the tail beyond the cap is dropped). */
export const RUN_TAPE_MAX = 40;

/** The day's shared opening hand: `BLITZ_DEAL_SIZE` Blitz-deck titles in deal order. */
export interface DailyDeal {
  dayKey: string;
  modifier: DailyModifierId;
  cards: string[];
}

/**
 * Pure: the Daily Shift for a UTC day key. Seeds its own mulberry32 stream from
 * `dailySeed(dayKey)`, so it never reads or advances `w.rngState` and every shard deals the
 * same titles.
 */
export function dailyFor(key: string): DailyDeal {
  const next = mulberry32(dailySeed(key));
  const pool: string[] = [...BLITZ_DECK];
  const cards: string[] = [];
  while (cards.length < BLITZ_DEAL_SIZE && pool.length) {
    cards.push(pool.splice(Math.floor(next() * pool.length), 1)[0]);
  }
  return { dayKey: key, modifier: dailyModifierFor(key).id, cards };
}

/** Public `DailyInfo` for a day key (welcome message, lobby config, `/api/daily`). */
export function dailyInfo(key: string): DailyInfo {
  const deal = dailyFor(key);
  return {
    dayKey: key,
    number: dailyNumber(key),
    modifier: DAILY_MODIFIERS[deal.modifier],
    cards: deal.cards,
    resetsAt: dayKeyToMs(addDays(key, 1)),
  };
}

/** UTC day key from the host wall clock (`w.wallMs`, set by the server each tick). */
export function worldDayKey(w: Pick<World, 'wallMs'>): string {
  return dayKey(w.wallMs ?? Date.now());
}

/**
 * Numeric effects of each Daily modifier. They apply only to a human on a daily run
 * (`dailyModOf`), never to the shared floor or other drivers.
 */
export const DAILY_EFFECTS = {
  cold_chain: { coldZone: 'W', coldMul: 2 },
  long_haul: { longMul: 1.5 },
  express: { windowMul: 0.75, speedyMul: 2.0 },
  clean_shift: { cleanBonus: 150, incidentPenalty: 50 },
  heavy_load: { speedMul: 0.85, deliveryMul: 1.25 },
  combo_day: { extraStep: 2.5 },
  eco_run: { drainMul: 1.5, noChargeBonus: 100 },
} as const;

/** The active Daily modifier for this vehicle, or null when it is not on a daily run. */
export function dailyModOf(v: Vehicle): DailyModifierId | null {
  return v.human && v.runMode === 'daily' ? (v.dailyMod ?? null) : null;
}

/** Stamp the daily key + modifier from the wall clock (daily runs only; clears otherwise). */
export function stampDaily(w: World, v: Vehicle): void {
  if (v.runMode !== 'daily') {
    v.dailyKey = null;
    v.dailyMod = null;
    return;
  }
  const key = worldDayKey(w);
  v.dailyKey = key;
  v.dailyMod = dailyModifierFor(key).id;
}

/** Append one event to the run tape (`O` on-time, `L` late, `X` incident), capped. */
export function appendRunTape(v: Vehicle, ch: 'O' | 'L' | 'X'): void {
  if (!v.human) return;
  const tape = v.runTape ?? '';
  if (tape.length < RUN_TAPE_MAX) v.runTape = tape + ch;
}

/** Count one run incident: counter, tape, and the Clean Shift per-incident penalty. */
export function noteRunIncident(v: Vehicle): void {
  v.runIncidents = (v.runIncidents ?? 0) + 1;
  appendRunTape(v, 'X');
  if (dailyModOf(v) === 'clean_shift') addPts(v, -DAILY_EFFECTS.clean_shift.incidentPenalty);
}

/** Daily delivery multiplier from the modifier (1 when none applies). */
export function dailyScoreMul(v: Vehicle, o: Order): number {
  switch (dailyModOf(v)) {
    case 'cold_chain':
      return o.slot?.zone === DAILY_EFFECTS.cold_chain.coldZone ? DAILY_EFFECTS.cold_chain.coldMul : 1;
    case 'long_haul':
      return o.farClass === 'long' || (o.parLoaded ?? 0) >= LONG_PAR_MIN ? DAILY_EFFECTS.long_haul.longMul : 1;
    case 'heavy_load':
      return DAILY_EFFECTS.heavy_load.deliveryMul;
    default:
      return 1;
  }
}

/** On-time test, with the Express deadline window 25% shorter for the daily driver. */
export function deliveredOnTime(w: World, v: Vehicle, o: Order): boolean {
  if (dailyModOf(v) === 'express' && o.due > o.created) {
    return w.t <= o.created + (o.due - o.created) * DAILY_EFFECTS.express.windowMul;
  }
  return w.t <= o.due;
}

/** Combo ladder with the Combo Day extra step. */
const COMBO_DAY_STEPS: readonly number[] = [...COMBO_STEPS, DAILY_EFFECTS.combo_day.extraStep];

/** Combo ladder for this vehicle (Combo Day adds one step above ×2). */
export function comboStepsOf(v: Vehicle): readonly number[] {
  return dailyModOf(v) === 'combo_day' ? COMBO_DAY_STEPS : COMBO_STEPS;
}

/** Run-end Daily bonuses (Clean Shift, Eco Run); only for runs with ≥ 1 delivery. */
export function applyDailyRunEnd(v: Vehicle): void {
  const mod = dailyModOf(v);
  if (!mod || (v.runDeliveries ?? 0) < 1) return;
  if (mod === 'clean_shift' && (v.runIncidents ?? 0) === 0) addPts(v, DAILY_EFFECTS.clean_shift.cleanBonus);
  if (mod === 'eco_run' && !v.runCharged) addPts(v, DAILY_EFFECTS.eco_run.noChargeBonus);
}
