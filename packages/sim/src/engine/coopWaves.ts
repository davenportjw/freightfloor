import {
  COOP_MUTATOR_IDS,
  getCoopMutator,
  type CoopMutatorId,
  type CoopWaveState,
} from '@warehouse/protocol';
import type { Vehicle, World } from '../types.js';
import { emit, sideRng } from './rng.js';
import { postOrder } from './orders.js';
import { startCrisis } from './crises.js';

/** Base pallet quota for Wave 1 (scales +5 pallets per wave before human scaling). */
export const COOP_BASE_QUOTA_W1 = 10;

/** Base pallet quota increment per wave (Wave 1: 10, Wave 2: 15, Wave 3: 20, Wave 4+: +5). */
export const COOP_QUOTA_STEP = 5;

/** Intermission duration between cleared waves in game-minutes (8 game-min = 8 real sec). */
export const COOP_INTERMISSION_MIN = 8;

/** Maximum simultaneously active Co-Op mutators (FIFO rotated on overflow). */
export const COOP_MAX_ACTIVE_MUTATORS = 3;

/** Number of distinct mutator perk cards offered during each intermission vote. */
export const COOP_VOTE_OPTION_COUNT = 3;

/** Base score bonus per cleared wave (multiplied by wave number, plus remaining clock bonus). */
export const COOP_WAVE_CLEAR_BONUS_PER_WAVE = 100;

/** Wave clock floor and cap in game-minutes (Wave 1: 90 -> Wave 4+: 120). */
export const COOP_MIN_WAVE_DURATION_MIN = 90;
export const COOP_MAX_WAVE_DURATION_MIN = 120;
export const COOP_WAVE_DURATION_STEP_MIN = 10;

/**
 * Retention window (game-minutes) for a failed Co-Op wave summary before it auto-clears from
 * `world.coopWave` so stale failure cards never linger permanently on the shard.
 */
export const COOP_FAILED_TTL_MIN = 15;

const COOP_BAY_WINDOW_LABEL_PREFIX = 'Co-Op Wave ';

/** Concrete gameplay modifiers produced by active Co-Op wave mutators. */
export interface CoopModifiers {
  /** Charging pad rate multiplier (`2.0` on `turbo_chargers`, else `1.0`). */
  chargerMul: number;
  /** Bonus payout fraction for bay/conveyor flow (`0.25` on `overclock_conveyors`, else `0`). */
  conveyorBayBonus: number;
  /** P0 spawn / payout multiplier (`2.0` on `double_p0`, else `1.0`). */
  p0Mul: number;
  /** Wave delivery score multiplier (`2.0` on `blackout_2x`, else `1.0`). */
  scoreMul: number;
  /** True when warehouse floodlights dim to headlight cones (`blackout_2x`). */
  blackout: boolean;
  /** Extra flat cross-dock bonus points (`+12` on `express_docks`, else `0`). */
  xdockBonus: number;
  /** Extra forklift interact reach in tiles (`+0.35` on `extra_fork_reach`, else `0`). */
  reachBonus: number;
}

export interface VoteCoopPerkResult {
  ok: boolean;
  reason?: string;
  state?: CoopWaveState;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Base pallet quota for `wave` before human-count scaling (Wave 1: 10, Wave 2: 15, Wave 3: 20, ...). */
export function baseCoopQuota(wave: number): number {
  const w = Math.max(1, Math.floor(wave));
  return COOP_BASE_QUOTA_W1 + (w - 1) * COOP_QUOTA_STEP;
}

/** Count active non-bot human forklifts participating on the shard. */
export function activeCoopHumanCount(w: Pick<World, 'vehicles'>): number {
  return w.vehicles.filter((v) => v.human && !v.isBot && !v.runFinished && !v.wheelPaused).length;
}

/** Smooth co-op quota scaling factor for `humanCount` active humans (always >= 1.0). */
export function coopHumanScale(humanCount: number): number {
  const humans = Math.max(0, Math.floor(humanCount));
  return humans <= 1 ? 1.0 : round1(1 + (humans - 1) * 0.6);
}

/** Compute dynamic pallet quota for `wave` scaled to `humanCount` active humans. */
export function computeCoopQuota(wave: number, humanCount: number): number {
  const scale = Math.max(1, coopHumanScale(humanCount));
  return Math.max(1, Math.round(baseCoopQuota(wave) * scale));
}

/** Generous arcade wave duration in game-minutes (`90 -> 120`). */
export function waveDurationMin(wave: number): number {
  const w = Math.max(1, Math.floor(wave));
  return Math.min(
    COOP_MAX_WAVE_DURATION_MIN,
    COOP_MIN_WAVE_DURATION_MIN + (w - 1) * COOP_WAVE_DURATION_STEP_MIN,
  );
}

/** Wave-clear score bonus rewarding deeper waves and remaining wave clock. */
export function coopWaveClearBonus(wave: number, remainingMin = 0): number {
  const w = Math.max(1, Math.floor(wave));
  const speedBonus = Math.max(0, Math.round(remainingMin));
  return w * COOP_WAVE_CLEAR_BONUS_PER_WAVE + speedBonus;
}

/** Remove any bay windows previously created by Co-Op wave escalation without disturbing site airlocks. */
function clearCoopWaveBayWindows(w: World): void {
  if (!w.bayWindows) return;
  for (const [bayId, win] of Object.entries(w.bayWindows)) {
    if (win.label?.startsWith(COOP_BAY_WINDOW_LABEL_PREFIX)) {
      delete w.bayWindows[bayId];
    }
  }
}

/** Recompute per-option vote tallies cleanly from `w.coopVotes`. */
export function recomputeCoopVoteCounts(
  voteOptions: readonly CoopMutatorId[],
  votes: Record<string, CoopMutatorId> | undefined,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const opt of voteOptions) {
    counts[opt] = 0;
  }
  if (!votes) return counts;
  for (const picked of Object.values(votes)) {
    if (Object.prototype.hasOwnProperty.call(counts, picked)) {
      counts[picked] = (counts[picked] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * Deterministically pick 3 distinct vote options from `COOP_MUTATOR_IDS`,
 * excluding already-active mutators whenever enough inactive options remain.
 */
export function pickCoopVoteOptions(
  w: World,
  activeMutators: readonly CoopMutatorId[],
  wave: number,
): CoopMutatorId[] {
  const activeSet = new Set<CoopMutatorId>(activeMutators);
  const preferred = COOP_MUTATOR_IDS.filter((id) => !activeSet.has(id));
  const fallback = COOP_MUTATOR_IDS.filter((id) => activeSet.has(id));
  const chosen: CoopMutatorId[] = [];
  const seedKey = wave * 97 + Math.round(w.t * 10);

  const drawFrom = (pool: CoopMutatorId[], saltBase: number): void => {
    const remaining = pool.slice();
    let step = 0;
    while (chosen.length < COOP_VOTE_OPTION_COUNT && remaining.length > 0) {
      const idx = Math.floor(sideRng(w, seedKey, saltBase + step) * remaining.length);
      chosen.push(remaining.splice(idx, 1)[0]!);
      step++;
    }
  };

  drawFrom(preferred, 701);
  if (chosen.length < COOP_VOTE_OPTION_COUNT) {
    drawFrom(fallback, 719);
  }
  return chosen;
}

/** Deterministically resolve the winning mutator from `voteOptions` and `voteCounts`. */
export function resolveCoopVoteWinner(
  w: World,
  voteOptions: readonly CoopMutatorId[],
  voteCounts: Record<string, number>,
  wave: number,
): CoopMutatorId | null {
  if (!voteOptions.length) return null;
  let bestCount = -1;
  for (const opt of voteOptions) {
    const c = voteCounts[opt] ?? 0;
    if (c > bestCount) bestCount = c;
  }
  const tied = voteOptions.filter((opt) => (voteCounts[opt] ?? 0) === bestCount);
  if (tied.length === 1) return tied[0]!;
  const idx = Math.floor(sideRng(w, wave * 131 + Math.round(w.t * 10), 733) * tied.length);
  return tied[idx] ?? tied[0]!;
}

/** Append `winner` to active mutators, rotating FIFO when exceeding the 3-mutator cap. */
export function applyCoopMutatorFifo(
  activeMutators: readonly CoopMutatorId[],
  winner: CoopMutatorId,
): CoopMutatorId[] {
  const next = activeMutators.filter((m) => m !== winner);
  next.push(winner);
  while (next.length > COOP_MAX_ACTIVE_MUTATORS) {
    next.shift();
  }
  return next;
}

/**
 * Trigger wave-specific gameplay escalations when a wave starts:
 * - Wave 3+: P0 priority burst (and extra P0 surge when `double_p0` is active)
 * - Wave 4+: timed bay-window escalation on open east bays + shard-wide crisis if calm
 */
function applyCoopWaveEscalation(w: World, wave: number, durationMin: number): void {
  clearCoopWaveBayWindows(w);
  const mods = activeCoopModifiers(w);

  // Wave 3+: P0 burst; Wave 2 gets a bonus P0 if double_p0 mutator was selected.
  let p0Burst = 0;
  if (wave >= 3) {
    p0Burst = Math.min(4, 2 + Math.floor((wave - 3) / 2));
  }
  if (mods.p0Mul > 1) {
    p0Burst += 1;
  }
  for (let i = 0; i < p0Burst; i++) {
    postOrder(w, { p0: true, force: true });
  }

  // Wave 4+: timed bay-window escalation + floor crisis if none currently active.
  if (wave >= 4) {
    const existingWindows = w.bayWindows ?? {};
    const candidates = w.map.bays.filter(
      (b) => !b.isTransferBay && b.id !== 'RET' && !existingWindows[b.id],
    );
    const windowCount = Math.min(2, wave - 3, candidates.length);
    if (windowCount > 0) {
      if (!w.bayWindows) w.bayWindows = {};
      const pool = candidates.slice();
      for (let i = 0; i < windowCount && pool.length > 0; i++) {
        const idx = Math.floor(sideRng(w, wave * 53 + Math.round(w.t * 10), 751 + i) * pool.length);
        const bay = pool.splice(idx, 1)[0]!;
        w.bayWindows[bay.id] = {
          period: 36,
          open: 24,
          offset: i * 18,
          multiplier: round1(1.25 + mods.conveyorBayBonus),
          label: `${COOP_BAY_WINDOW_LABEL_PREFIX}${wave} Surge`,
        };
      }
    }

    if (!w.activeCrisis) {
      const crisisDur = Math.min(45, Math.max(30, Math.round(durationMin * 0.45)));
      startCrisis(w, undefined, { duration: crisisDur });
    }
  }
}

/**
 * Start a Co-Op Shift Quota wave on `w`.
 *
 * - Starting Wave 1 (default `waveNum = 1`) begins a fresh run (resets `score` and
 *   `activeMutators`, preserves `bestWave`).
 * - Starting Wave 2+ continues the active run's `score`, `activeMutators`, and `bestWave`.
 * - Computes dynamic quota scaled to active human count, sets the arcade wave clock
 *   (`90 -> 120` game-min), triggers wave escalation hooks (Wave 3+ P0 burst, Wave 4+
 *   bay-window & crisis escalation), and emits `'coop_wave_start'`.
 */
export function startCoopWave(w: World, waveNum = 1): CoopWaveState {
  const wave = Math.max(1, Math.floor(waveNum));
  const prev = w.coopWave ?? null;
  const continuingRun = wave > 1 && prev !== null && (prev.active || prev.intermissionEndsAt !== null);

  const humans = activeCoopHumanCount(w);
  const quota = computeCoopQuota(wave, humans);
  const duration = waveDurationMin(wave);
  const waveStartedAt = round1(w.t);
  const waveEndsAt = round1(w.t + duration);

  const state: CoopWaveState = {
    active: true,
    wave,
    quota,
    delivered: 0,
    waveStartedAt,
    waveEndsAt,
    intermissionEndsAt: null,
    activeMutators: continuingRun ? [...prev.activeMutators] : [],
    voteOptions: [],
    voteCounts: {},
    score: continuingRun ? prev.score : 0,
    bestWave: prev?.bestWave ?? 0,
    failedAt: null,
  };

  w.coopWave = state;
  w.coopVotes = {};

  applyCoopWaveEscalation(w, wave, duration);

  emit(
    w,
    'coop_wave_start',
    `Co-Op Wave ${wave} started — deliver ${quota} pallets in ${Math.round(duration)}s!`,
    {
      kind: 'coop_wave_start',
      wave,
      quota,
      humans,
      duration,
      waveStartedAt,
      waveEndsAt,
      activeMutators: [...state.activeMutators],
    },
  );

  return state;
}

/**
 * Record a human delivery toward the active Co-Op wave.
 *
 * Returns `true` when the delivery counted toward an active wave (non-intermission,
 * non-bot human vehicle); `false` otherwise. Applies `blackout_2x` 2× score multiplier.
 * When `delivered >= quota`, clears the wave immediately: awards wave-clear bonus,
 * updates `bestWave`, emits `'coop_wave_clear'`, enters the 8 game-min intermission
 * (`intermissionEndsAt = w.t + 8`), deterministically selects 3 distinct `voteOptions`,
 * and clears `w.coopVotes`.
 */
export function onCoopDelivery(
  w: World,
  v: Vehicle,
  count = 1,
  pts = 0,
): boolean {
  const cw = w.coopWave;
  if (!cw || !cw.active || cw.intermissionEndsAt !== null) return false;
  if (!v.human || v.isBot) return false;
  if (!Number.isFinite(count) || count <= 0) return false;

  const deltaCount = Math.max(1, Math.floor(count));
  const safePts = Number.isFinite(pts) && pts > 0 ? pts : 0;
  const mods = activeCoopModifiers(w);
  const gainedPts = round1(safePts * mods.scoreMul);

  cw.delivered += deltaCount;
  cw.score = round1(cw.score + gainedPts);

  if (cw.delivered >= cw.quota) {
    const remainingMin = Math.max(0, cw.waveEndsAt - w.t);
    const clearBonus = coopWaveClearBonus(cw.wave, remainingMin);
    cw.score = round1(cw.score + clearBonus);
    cw.bestWave = Math.max(cw.bestWave, cw.wave);
    cw.intermissionEndsAt = round1(w.t + COOP_INTERMISSION_MIN);
    cw.voteOptions = pickCoopVoteOptions(w, cw.activeMutators, cw.wave);
    w.coopVotes = {};
    cw.voteCounts = recomputeCoopVoteCounts(cw.voteOptions, w.coopVotes);

    emit(
      w,
      'coop_wave_clear',
      `Co-Op Wave ${cw.wave} cleared (${cw.delivered}/${cw.quota})! +${clearBonus} bonus — vote next perk!`,
      {
        kind: 'coop_wave_clear',
        wave: cw.wave,
        delivered: cw.delivered,
        quota: cw.quota,
        clearBonus,
        score: cw.score,
        bestWave: cw.bestWave,
        intermissionEndsAt: cw.intermissionEndsAt,
        voteOptions: [...cw.voteOptions],
        vid: v.id,
      },
    );
  }

  return true;
}

/**
 * Record or update a player's intermission mutator vote in `w.coopVotes`.
 * Validates that Co-Op is currently in intermission and `mutator` is one of `voteOptions`,
 * then recomputes `voteCounts` cleanly.
 */
export function voteCoopPerk(
  w: World,
  voterKey: string,
  mutator: CoopMutatorId,
): VoteCoopPerkResult {
  const key = typeof voterKey === 'string' ? voterKey.trim() : '';
  if (!key) {
    return { ok: false, reason: 'invalid_voter' };
  }
  const cw = w.coopWave;
  if (!cw || !cw.active) {
    return { ok: false, reason: 'coop_inactive' };
  }
  if (cw.intermissionEndsAt === null) {
    return { ok: false, reason: 'not_in_intermission' };
  }
  if (!cw.voteOptions.includes(mutator)) {
    return { ok: false, reason: 'invalid_mutator_option' };
  }

  if (!w.coopVotes) w.coopVotes = {};
  w.coopVotes[key] = mutator;
  cw.voteCounts = recomputeCoopVoteCounts(cw.voteOptions, w.coopVotes);
  return { ok: true, state: cw };
}

/**
 * Advance the Co-Op Shift Quota wave state machine on each sim tick.
 *
 * - During intermission (`w.t >= intermissionEndsAt`): tallies `w.coopVotes` with
 *   deterministic tie-break, activates the winning mutator (FIFO capped at 3), emits
 *   `'coop_perk_selected'`, clears `w.coopVotes`, and launches `wave + 1`.
 * - During an active wave: spawns periodic P0 surges if `double_p0` is active; when
 *   `w.t >= waveEndsAt && delivered < quota`, ends the Co-Op run (`active = false`,
 *   `failedAt = w.t`, emits `'coop_wave_fail'`).
 */
export function stepCoopWaves(w: World): void {
  if (w.phase !== 'running') return;
  const cw = w.coopWave;
  if (!cw) return;
  if (!cw.active) {
    if (cw.failedAt != null && w.t - cw.failedAt >= COOP_FAILED_TTL_MIN) {
      w.coopWave = undefined;
      w.coopVotes = undefined;
    }
    return;
  }

  if (cw.intermissionEndsAt !== null) {
    if (w.t < cw.intermissionEndsAt) return;

    const counts = recomputeCoopVoteCounts(cw.voteOptions, w.coopVotes);
    cw.voteCounts = counts;
    const winner = resolveCoopVoteWinner(w, cw.voteOptions, counts, cw.wave);
    if (winner) {
      cw.activeMutators = applyCoopMutatorFifo(cw.activeMutators, winner);
      const item = getCoopMutator(winner);
      emit(
        w,
        'coop_perk_selected',
        `Co-Op Perk Activated: ${item?.name ?? winner}!`,
        {
          kind: 'coop_perk_selected',
          wave: cw.wave + 1,
          mutator: winner,
          voteCounts: { ...counts },
          activeMutators: [...cw.activeMutators],
        },
      );
    }

    w.coopVotes = {};
    startCoopWave(w, cw.wave + 1);
    return;
  }

  // Active wave: periodic bonus P0 drop under `double_p0` (every 25 game-min inside the wave).
  const mods = activeCoopModifiers(w);
  if (mods.p0Mul > 1) {
    const elapsedTenths = Math.round((w.t - cw.waveStartedAt) * 10);
    if (elapsedTenths > 0 && elapsedTenths % 250 === 0) {
      postOrder(w, { p0: true, force: true });
    }
  }

  if (w.t >= cw.waveEndsAt && cw.delivered < cw.quota) {
    cw.active = false;
    cw.failedAt = round1(w.t);
    cw.intermissionEndsAt = null;
    cw.voteOptions = [];
    cw.voteCounts = {};
    w.coopVotes = {};
    clearCoopWaveBayWindows(w);

    emit(
      w,
      'coop_wave_fail',
      `Co-Op Wave ${cw.wave} expired (${cw.delivered}/${cw.quota} pallets). Best wave: ${cw.bestWave}, team score: ${Math.round(cw.score)}.`,
      {
        kind: 'coop_wave_fail',
        wave: cw.wave,
        delivered: cw.delivered,
        quota: cw.quota,
        score: cw.score,
        bestWave: cw.bestWave,
        failedAt: cw.failedAt,
      },
    );
  }
}

/**
 * Concrete gameplay multipliers derived from active Co-Op wave mutators.
 * Read by `tick`, `humanStep`, `orders`, and the client renderer.
 */
export function activeCoopModifiers(w: Pick<World, 'coopWave'>): CoopModifiers {
  const cw = w.coopWave;
  if (!cw || !cw.active || !cw.activeMutators.length) {
    return {
      chargerMul: 1.0,
      conveyorBayBonus: 0,
      p0Mul: 1.0,
      scoreMul: 1.0,
      blackout: false,
      xdockBonus: 0,
      reachBonus: 0,
    };
  }
  const active = new Set<CoopMutatorId>(cw.activeMutators);
  return {
    chargerMul: active.has('turbo_chargers') ? 2.0 : 1.0,
    conveyorBayBonus: active.has('overclock_conveyors') ? 0.25 : 0,
    p0Mul: active.has('double_p0') ? 2.0 : 1.0,
    scoreMul: active.has('blackout_2x') ? 2.0 : 1.0,
    blackout: active.has('blackout_2x'),
    xdockBonus: active.has('express_docks') ? 12 : 0,
    reachBonus: active.has('extra_fork_reach') ? 0.35 : 0,
  };
}
