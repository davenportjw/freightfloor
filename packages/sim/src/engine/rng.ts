import {
  type Archetype,
  DAY_START,
  type PeriodStats,
  type SimEvent,
  type StrategyName,
  type StratMetrics,
  type Tactics,
  type World,
} from '../types.js';
import { FLOW, HOURLY_RATE, STRAT_ORDER, STRATEGIES } from './constants.js';

// ---------- Seeded RNG (mulberry32) ----------
export function rng(w: World): number {
  w.rngState = (w.rngState + 0x6d2b79f5) | 0;
  let t = w.rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/**
 * Deterministic side-stream draw in [0, 1) keyed on (seed, a, b). Does not advance
 * `w.rngState`, so features using it don't perturb the main seeded sequence.
 */
export function sideRng(w: World, a: number, b: number): number {
  let t = (w.seed ^ Math.imul(a + 1, 0x9e3779b1) ^ Math.imul(b + 1, 0x85ebca77)) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// ---------- Time helpers ----------
export const dayIndex = (t: number): number => Math.floor(t / 1440);

export const minuteOfDay = (t: number): number => (DAY_START + Math.floor(t)) % 1440;

export const shiftIndex = (t: number): number => Math.floor(t / 480);

export const shiftName = (t: number): string => ['A', 'B', 'C'][shiftIndex(t) % 3];

export function clockText(t: number): string {
  const m = minuteOfDay(t);
  return `Day ${dayIndex(t) + 1} · ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

export const isRushHour = (mod: number): boolean =>
  HOURLY_RATE[Math.floor(mod / 60) % 24] >= Math.round(40 * FLOW);

export function phaseText(w: World): string {
  if (w.phase === 'break') return 'Factory break';
  if (w.phase === 'winding_down') return 'Winding down for break';
  if (w.phase === 'resuming') return `Resuming in ${Math.ceil(w.resumeCountdown)}s`;
  const mod = minuteOfDay(w.t);
  if (w.t < w.rushUntil) return 'Manual rush wave';
  if (isRushHour(mod)) return 'Rush wave';
  return HOURLY_RATE[Math.floor(mod / 60) % 24] <= Math.round(10 * FLOW)
    ? 'Night lull'
    : 'Steady flow';
}

// ---------- Stats containers ----------
export const emptyStrat = (): StratMetrics => ({
  shipped: 0,
  onTime: 0,
  incidents: 0,
  nearMisses: 0,
  kwh: 0,
});

export const emptyStats = (): PeriodStats => ({
  shipped: 0,
  onTime: 0,
  incidents: 0,
  nearMisses: 0,
  lost: 0,
  damaged: 0,
  poaches: 0,
  byStrat: Object.fromEntries(STRAT_ORDER.map((s) => [s, emptyStrat()])) as Record<
    StrategyName,
    StratMetrics
  >,
});

// ---------- Events ----------
export function emit(
  w: World,
  type: string,
  text: string,
  extra: Record<string, unknown> = {},
): SimEvent {
  const ev: SimEvent = { t: w.t, type, text, ...extra };
  w.events.push(ev);
  if (w.events.length > 300) w.events.shift();
  w.listeners.forEach((fn) => fn(ev));
  return ev;
}

export function defaultTacticsFor(strategy: Archetype): Tactics {
  const s = STRATEGIES[strategy];
  return {
    speed: s.speed,
    respect: s.respect,
    buffer: s.buffer,
    chargeAt: s.chargeAt,
    batch: s.batch,
    flatPath: s.flatPath,
    preemptForP0: s.preemptForP0,
    poach: s.poach,
  };
}

export const clamp = (x: number, a: number, b: number): number => Math.max(a, Math.min(b, x));
