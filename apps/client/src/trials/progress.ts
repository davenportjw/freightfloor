/**
 * Floor Trials client progress & custom share-code persistence helpers.
 *
 * Shared between the standalone Floor Trials page (`apps/client/src/trials/main.ts`)
 * and the main game's Unified Mode Picker (`apps/client/src/ui/modePicker.ts`).
 */
import { BASE_SITE_IDS, TRIAL_MEDALS, type BaseSiteId, type TrialMedal } from '@warehouse/protocol';
import {
  ALL_TRIAL_LEVELS,
  decodeTrialShareCode,
  trialLevelsForPack,
  type TrialLevel,
} from '@warehouse/sim';
import type { StorageLike } from '../ui/panel.js';

/** Backwards-compatible Floor Trials progress key (best stars, time, and medal per level id). */
export const TRIAL_PROGRESS_STORE_KEY = 'ff.trials.v1';
/** Saved imported custom trial share codes (newest first, capped at 24). */
export const CUSTOM_TRIALS_STORE_KEY = 'ff.trials.custom.v1';
const MAX_SAVED_CUSTOM_TRIALS = 24;

export interface TrialBest {
  stars: number;
  time: number;
  medal?: TrialMedal;
}

export type TrialProgress = Record<string, TrialBest>;

export interface PackProgressSummary {
  earnedStars: number;
  totalStars: number;
  platinumCount: number;
  totalLevels: number;
}

export interface TrialProgressSummary {
  earnedStars: number;
  totalStars: number;
  platinumCount: number;
  totalLevels: number;
  byPack: Record<BaseSiteId, PackProgressSummary>;
}

export interface SavedCustomTrial {
  code: string;
  level: TrialLevel;
}

const VALID_MEDALS = new Set<string>(TRIAL_MEDALS);

const MEDAL_RANK: Record<TrialMedal, number> = {
  none: 0,
  bronze: 1,
  silver: 2,
  gold: 3,
  platinum: 4,
};

export function medalRank(medal: TrialMedal | undefined): number {
  return medal && medal in MEDAL_RANK ? MEDAL_RANK[medal] : 0;
}

export function bestMedalFor(best: TrialBest | undefined): TrialMedal {
  if (!best) return 'none';
  if (typeof best.medal === 'string' && VALID_MEDALS.has(best.medal)) {
    return best.medal as TrialMedal;
  }
  const s = Number.isFinite(best.stars) ? Math.floor(best.stars) : 0;
  if (s >= 3) return 'gold';
  if (s === 2) return 'silver';
  if (s === 1) return 'bronze';
  return 'none';
}

export function loadTrialProgress(storage: StorageLike | null): TrialProgress {
  try {
    const raw = storage?.getItem(TRIAL_PROGRESS_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: TrialProgress = {};
    for (const [id, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue;
      const v = val as Record<string, unknown>;
      const stars = typeof v.stars === 'number' && Number.isFinite(v.stars) ? Math.max(0, Math.min(3, Math.floor(v.stars))) : 0;
      const time = typeof v.time === 'number' && Number.isFinite(v.time) && v.time > 0 ? v.time : 0;
      if (stars <= 0 && time <= 0) continue;
      const entry: TrialBest = { stars, time };
      if (typeof v.medal === 'string' && VALID_MEDALS.has(v.medal)) {
        entry.medal = v.medal as TrialMedal;
      }
      out[id] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveTrialProgress(storage: StorageLike | null, progress: TrialProgress): void {
  try {
    storage?.setItem(TRIAL_PROGRESS_STORE_KEY, JSON.stringify(progress));
  } catch {
    // Private mode / quota: progress just isn't persisted this session.
  }
}

/**
 * Merges a completed run into the progress map. Upgrades when the new run improves medal tier,
 * star count, or achieves a faster time at the same star count; never downgrades a stored medal.
 */
export function mergeTrialWin(
  progress: TrialProgress,
  levelId: string,
  stars: number,
  time: number,
  medal: TrialMedal,
): { next: TrialProgress; improved: boolean } {
  const prev = progress[levelId];
  const prevMedal = bestMedalFor(prev);
  const bestStars = Math.max(prev?.stars ?? 0, stars);
  const bestMedal = medalRank(medal) >= medalRank(prevMedal) ? medal : prevMedal;
  const isFaster = !prev || (stars >= prev.stars && time < prev.time);
  const upgraded =
    !prev ||
    medalRank(medal) > medalRank(prevMedal) ||
    stars > prev.stars ||
    (stars === prev.stars && time < prev.time);
  if (!upgraded) return { next: progress, improved: false };
  const nextEntry: TrialBest = {
    stars: bestStars,
    time: isFaster ? time : prev.time,
    medal: bestMedal,
  };
  return {
    next: { ...progress, [levelId]: nextEntry },
    improved: true,
  };
}

/** Reads real earned stars and platinum counts across all 4 built-in regional packs (36 levels). */
export function summarizeTrialProgress(storage: StorageLike | null): TrialProgressSummary {
  const progress = loadTrialProgress(storage);
  const byPack = {} as Record<BaseSiteId, PackProgressSummary>;
  let earnedStars = 0;
  let totalStars = 0;
  let platinumCount = 0;
  let totalLevels = 0;

  for (const siteId of BASE_SITE_IDS) {
    const levels = trialLevelsForPack(siteId);
    let packStars = 0;
    let packPlat = 0;
    for (const lvl of levels) {
      const best = progress[lvl.id];
      if (!best) continue;
      packStars += Math.max(0, Math.min(3, Math.floor(best.stars)));
      if (bestMedalFor(best) === 'platinum') packPlat++;
    }
    byPack[siteId] = {
      earnedStars: packStars,
      totalStars: levels.length * 3,
      platinumCount: packPlat,
      totalLevels: levels.length,
    };
    earnedStars += packStars;
    totalStars += levels.length * 3;
    platinumCount += packPlat;
    totalLevels += levels.length;
  }

  return { earnedStars, totalStars, platinumCount, totalLevels, byPack };
}

export function loadSavedCustomTrials(storage: StorageLike | null): SavedCustomTrial[] {
  try {
    const raw = storage?.getItem(CUSTOM_TRIALS_STORE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: SavedCustomTrial[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const code = typeof item === 'string' ? item : typeof (item as { code?: unknown })?.code === 'string' ? (item as { code: string }).code : null;
      if (!code) continue;
      const dec = decodeTrialShareCode(code);
      if (!dec.ok || seen.has(dec.level.id)) continue;
      seen.add(dec.level.id);
      out.push({ code, level: dec.level });
      if (out.length >= MAX_SAVED_CUSTOM_TRIALS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function saveCustomTrialCode(storage: StorageLike | null, code: string): SavedCustomTrial[] {
  const dec = decodeTrialShareCode(code);
  if (!dec.ok) return loadSavedCustomTrials(storage);
  const existing = loadSavedCustomTrials(storage).filter((entry) => entry.level.id !== dec.level.id);
  const next: SavedCustomTrial[] = [{ code: code.trim(), level: dec.level }, ...existing].slice(0, MAX_SAVED_CUSTOM_TRIALS);
  try {
    storage?.setItem(
      CUSTOM_TRIALS_STORE_KEY,
      JSON.stringify(next.map((entry) => entry.code)),
    );
  } catch {
    // Private mode / quota
  }
  return next;
}

export function removeCustomTrialCode(storage: StorageLike | null, levelId: string): SavedCustomTrial[] {
  const next = loadSavedCustomTrials(storage).filter((entry) => entry.level.id !== levelId);
  try {
    storage?.setItem(
      CUSTOM_TRIALS_STORE_KEY,
      JSON.stringify(next.map((entry) => entry.code)),
    );
  } catch {
    // Private mode / quota
  }
  return next;
}

export const BUILTIN_TRIAL_COUNT = ALL_TRIAL_LEVELS.length;
