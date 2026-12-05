import type {
  Archetype,
  DifficultyConfig,
  DifficultyInput,
  DifficultyKey,
  StrategyConfig,
  StrategyName,
  VehicleType,
  World,
} from '../types.js';

export const STRATEGIES: Record<Archetype, StrategyConfig> = {
  Sprinter: {
    color: '#EA580C',
    speed: 1.3,
    respect: 0.35,
    buffer: 1,
    chargeAt: 12,
    flatPath: true,
    preemptForP0: true,
    poach: false,
    batch: 1,
    blurb: 'Fast, short buffer, cuts through picking aisles, ignores soft claims.',
  },
  Steady: {
    color: '#2563EB',
    speed: 0.9,
    respect: 1.0,
    buffer: 3,
    chargeAt: 30,
    flatPath: false,
    preemptForP0: false,
    poach: false,
    batch: 1,
    blurb: 'Respects every claim, wide buffer, finishes current work before P0.',
  },
  Batcher: {
    color: '#7C3AED',
    speed: 1.0,
    respect: 0.9,
    buffer: 2,
    chargeAt: 22,
    flatPath: false,
    preemptForP0: false,
    poach: false,
    batch: 2,
    blurb: 'Waits to carry two orders bound for the same bay.',
  },
  Opportunist: {
    color: '#CA8A04',
    speed: 1.1,
    respect: 0.7,
    buffer: 2,
    chargeAt: 20,
    flatPath: false,
    preemptForP0: true,
    poach: true,
    batch: 1,
    blurb: 'Grabs the best contract, even one another agent already claimed.',
  },
  Strategist: {
    color: '#059669',
    speed: 1.0,
    respect: 0.9,
    buffer: 2,
    chargeAt: 22,
    flatPath: false,
    preemptForP0: false,
    poach: false,
    batch: 1,
    tunable: true,
    blurb: 'Retunes its own parameters at each shift change from its metrics.',
  },
};

export const HUMAN = { color: '#0D9488', speed: 1.0 };

export const STRAT_ORDER: StrategyName[] = [
  'Sprinter',
  'Steady',
  'Batcher',
  'Opportunist',
  'Strategist',
  'Human',
];

export const BASE_SPEED: Record<VehicleType, number> = {
  counterbalance: 4.2,
  forklift: 4.2,
  reach: 3.7,
  turret: 4.6,
  pallet_jack: 4.6,
  agv: 4.6,
};

export const DIFFICULTY: Record<DifficultyKey, DifficultyConfig> = {
  calm: {
    key: 'calm',
    level: 1,
    label: 'Calm',
    demand: 1.0,
    due: 1.0,
    hazardPerHr: 3,
    hazardTtl: [2, 30],
    crash: 1.0,
    score: 1.0,
    speed: 1.15,
  },
  easy: {
    key: 'easy',
    level: 1,
    label: 'Easy',
    demand: 1.0,
    due: 1.0,
    hazardPerHr: 3,
    hazardTtl: [2, 30],
    crash: 1.0,
    score: 1.0,
    speed: 1.15,
  },
  normal: {
    key: 'normal',
    level: 2,
    label: 'Medium',
    demand: 1.3,
    due: 0.85,
    hazardPerHr: 7,
    hazardTtl: [2, 40],
    crash: 1.3,
    score: 1.35,
    speed: 1.35,
  },
  medium: {
    key: 'medium',
    level: 2,
    label: 'Medium',
    demand: 1.3,
    due: 0.85,
    hazardPerHr: 7,
    hazardTtl: [2, 40],
    crash: 1.3,
    score: 1.35,
    speed: 1.35,
  },
  surge: {
    key: 'surge',
    level: 3,
    label: 'Surge',
    demand: 1.65,
    due: 0.7,
    hazardPerHr: 12,
    hazardTtl: [3, 50],
    crash: 1.7,
    score: 1.75,
    speed: 1.6,
  },
  hard: {
    key: 'hard',
    level: 3,
    label: 'Hard',
    demand: 1.65,
    due: 0.7,
    hazardPerHr: 12,
    hazardTtl: [3, 50],
    crash: 1.7,
    score: 1.75,
    speed: 1.6,
  },
  crisis: {
    key: 'crisis',
    level: 4,
    label: 'Crisis',
    demand: 2.1,
    due: 0.6,
    hazardPerHr: 16,
    hazardTtl: [3, 55],
    crash: 2.0,
    score: 2.2,
    speed: 2.0,
  },
  turbo: {
    key: 'turbo',
    level: 4,
    label: 'Turbo',
    demand: 2.1,
    due: 0.6,
    hazardPerHr: 16,
    hazardTtl: [3, 55],
    crash: 2.0,
    score: 2.2,
    speed: 2.0,
  },
};

const LEVEL_TO_DIFF: Record<number, DifficultyKey> = {
  1: 'calm',
  2: 'normal',
  3: 'surge',
  4: 'turbo',
  5: 'turbo',
};

export function normalizeDifficulty(input: DifficultyInput | string): DifficultyKey | null {
  if (typeof input === 'number') {
    return LEVEL_TO_DIFF[input] ?? null;
  }
  if (input in DIFFICULTY) {
    return input as DifficultyKey;
  }
  return null;
}

export function diffOf(w: World): DifficultyConfig {
  return DIFFICULTY[w.difficulty] || DIFFICULTY.normal;
}

export const FLOW = 1.0;

export const HOURLY_RATE = [
  6, 6, 6, 6, 6, 6, 14, 18, 40, 42, 40, 22, 20, 22, 40, 42, 40, 20, 18, 14, 10, 8, 8, 6,
].map((r) => Math.round(r * FLOW));

/** Combined perk caps across all completed cards. */
export const PERK_CAPS = {
  speedMul: 1.25,
  reachBonus: 0.5,
  batteryDrainMul: 0.7,
  /** Boost-only drain multiplier floor (Regen Capacitor perk). */
  boostDrainMul: 0.65,
  /** Extra charger %/s (Regen Capacitor / Tele-Fork perks). */
  chargeBonus: 6,
  forkLiftMul: 1.5,
  comboFloor: 1,
} as const;

/** Trip-point bonus while a `high_roller` wild card is active (the only payout multiplier). */
export const HIGH_ROLLER_BONUS = 0.25;

// ---------- Fare core: par, rating, combo ----------
/** Combo multipliers: +1 step per Speedy/Normal trip, reset on Slow/crash/drop/skid. */
export const COMBO_STEPS = [1.0, 1.2, 1.5, 2.0] as const;

export const RATING_MUL = { speedy: 1.5, normal: 1.0, slow: 0.5 } as const;

/** actual ≤ SPEEDY_RATIO × par → Speedy; actual > SLOW_RATIO × par (or late) → Slow. */
export const SPEEDY_RATIO = 0.8;

export const SLOW_RATIO = 1.3;

/** Reference straight-line speed used for par (human forklift top speed, tiles/game-min). */
export const PAR_BASE_SPEED = 4.2;

/**
 * Overhead factor on the planner's pure travel time (acceleration, turns, yielding,
 * waits). Calibrated by `packages/sim/test/fare.test.ts` so AI agents land mostly
 * Normal with some Speedy.
 */
export const PAR_OVERHEAD = 1.35;

/** Fork lower/drop time added to the loaded-leg par (AI `dropping` timer). */
export const PAR_DROP_TIME = 0.75;

/** Battery tip for HUMAN vehicles: Speedy +3%, Normal +1%, +1% extra on a batch delivery. */
export const BATTERY_TIP = { speedy: 3, normal: 1, batch: 1 } as const;

export const TRAILER_CLOSER_PTS = 5;

/** Precision stop: brake from above this speed … */
export const PRECISION_FROM_SPEED = 4.0;

/** … to below this speed inside the reach ring, then interact. */
export const PRECISION_TO_SPEED = 0.8;

/**
 * Contract (route card) pallets are reserved for the card owner for this long
 * (game-min; 1 game-min = 1 real second at 10 Hz, so 90 = 90 real seconds).
 */
export const CONTRACT_RESERVE_MIN = 90;

/** Last Call window at the end of a run / shift (game-min; 90 real seconds). */
export const LAST_CALL_MIN = 90;

/** Active card hand limit. */
export const HAND_LIMIT = 3;

/** Chance that one offered card is a wild card. */
export const WILD_CHANCE = 0.2;

/** Max candidate orders offered to a manual driver. */
export const FARE_OPTION_COUNT = 3;

/** Game-min (= real seconds at 10 Hz) before the Co-Pilot's pick is reserved automatically. */
export const FARE_CHOICE_TIMEOUT_MIN = 5;

/**
 * Loaded-leg par (game-min) at or below which a non-P0 order is a 🟢 short hop.
 * SHORT_PAR_MAX / LONG_PAR_MIN split posted non-P0 orders into rough thirds
 * (measured p33 ≈ 10.6, p67 ≈ 13.9 over seeds 424242/424243, tiers 0–1).
 */
export const SHORT_PAR_MAX = 10.5;

/** Loaded-leg par (game-min) at or above which an order is a 🔴 long haul (P0 is always long). */
export const LONG_PAR_MIN = 14;

/** Ghost Hunter: loaded leg in ≤ GHOST_RATIO × par (beat the ghost by ≥ 30%). */
export const GHOST_RATIO = 0.7;

/** Rival Grudge window (game-min), clamped to a third of a blitz run. */
export const RIVAL_GRUDGE_MIN = 90;

/** Top-scored orders that get a planner par before the options are picked. */
export const FARE_CANDIDATES = 8;

/** AI agents leave a fresh inbound pallet alone this long so players get first shot at the cross-dock. */
export const XDOCK_AI_HOLD_MIN = 15;

/**
 * Simplified 3-Minute Blitz deck: simple single-goal skill cards only (no wild cards,
 * route contracts or poaching), dealt once at run start with no replacement offers.
 * Free Range keeps the full deck (route contracts, all SKILLS, wild slot, auto-redraw).
 */
export const BLITZ_DECK = [
  'Speed Demon',
  'Overdrive',
  'Long Reach',
  'Eco Cell',
  'Trailer Closer',
  'Clean Shift',
] as const;

/** Cards offered in the single Blitz opening deal. */
export const BLITZ_DEAL_SIZE = 3;
