import {
  COSMETIC_SLOTS,
  DEFAULT_COSMETIC_LOADOUT,
  evaluateUnlockedCosmetics,
  sanitizeCosmeticLoadout,
  type BaseSiteId,
  type CosmeticLoadout,
  type CosmeticSlot,
  type ForkliftClass,
  type PlayerMasteryStats,
  type SiteId,
  type UnlockedCosmetics,
} from '@warehouse/protocol';
import type { SimEvent, Vehicle, VehicleType, World } from '@warehouse/sim';
import type { PersistenceStore, PlayerProfileDoc } from './persistence.js';

/** Minimum real-time interval between horn honks per driver (2.0 seconds). */
export const HONK_COOLDOWN_MS = 2_000;
/** Minimum real-time interval between `setCosmetics` updates per driver (1.0 second). */
export const COSMETICS_COOLDOWN_MS = 1_000;
/** Minimum real-time interval between `setChassis` updates per driver (1.0 second). */
export const CHASSIS_COOLDOWN_MS = 1_000;
/** Max wait (ms) for Firestore profile hydration before sending `welcome`. */
export const COSMETICS_HYDRATE_TIMEOUT_MS = 300;
/** Game-minute window during which `v.honkAt` is considered recent and sent in deltas. */
export const HONK_RECENT_WINDOW_MIN = 3.0;
/** Minimum deliveries in a run required to mark a canonical site as completed. */
export const SITE_COMPLETION_MIN_DELIVERIES = 3;

/** Structural equality check for two 4-slot cosmetic loadouts. */
export function cosmeticLoadoutsEqual(
  a: Partial<CosmeticLoadout> | null | undefined,
  b: Partial<CosmeticLoadout> | null | undefined,
): boolean {
  if (!a || !b) return false;
  for (const slot of COSMETIC_SLOTS) {
    if (a[slot] !== b[slot]) return false;
  }
  return true;
}

const REGION_TO_CANONICAL_SITE: Record<string, BaseSiteId> = {
  den: 'den-1',
  slc: 'slc-2',
  phx: 'phx-3',
  abq: 'abq-4',
};

const CHASSIS_TO_VEHICLE_TYPE: Record<ForkliftClass, VehicleType> = {
  counterbalance: 'counterbalance',
  reach: 'reach',
  speedster: 'turret',
};

/** Maps a playable forklift chassis class cleanly to its aligned sim `VehicleType`. */
export function chassisToVehicleType(chassis: ForkliftClass): VehicleType {
  return CHASSIS_TO_VEHICLE_TYPE[chassis];
}

/**
 * Normalizes any shard or annex site id (e.g. `den-2`, `site-phx-3`, `slc-4`) into its
 * canonical regional base site id (`den-1`, `slc-2`, `phx-3`, `abq-4`).
 */
export function canonicalSiteId(siteId: string | null | undefined): BaseSiteId | null {
  if (!siteId) return null;
  const trimmed = siteId.trim().toLowerCase();
  const match = /^(?:site-)?(den|slc|phx|abq)-\d+$/.exec(trimmed);
  if (!match) return null;
  return REGION_TO_CANONICAL_SITE[match[1]] ?? null;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * Extracts server-authoritative `PlayerMasteryStats` from a persisted player profile.
 * Never fabricates stats: missing or invalid fields evaluate to `0`.
 */
export function extractMasteryStats(
  profile: Partial<PlayerProfileDoc> | null | undefined,
  opts?: { trialStars?: number },
): PlayerMasteryStats {
  const storedStars = nonNegativeInt(profile?.trialStars);
  const externalStars = opts?.trialStars !== undefined ? nonNegativeInt(opts.trialStars) : 0;
  return {
    totalDeliveries: nonNegativeInt(profile?.totalDeliveries),
    bestBlitzPts: nonNegativeInt(profile?.bestBlitzPts),
    bestStreak: nonNegativeInt(profile?.bestStreak),
    shiftsPlayed: nonNegativeInt(profile?.shiftsPlayed),
    perfectLifts: nonNegativeInt(profile?.perfectLifts),
    nearMisses: nonNegativeInt(profile?.nearMisses),
    crossDocks: nonNegativeInt(profile?.crossDocks),
    crisesCompleted: nonNegativeInt(profile?.crisesCompleted),
    cleanShifts: nonNegativeInt(profile?.cleanShifts),
    trialStars: Math.max(storedStars, externalStars),
  };
}

export interface ResolvedPlayerCosmetics {
  stats: PlayerMasteryStats;
  unlocked: UnlockedCosmetics;
  equipped: CosmeticLoadout;
}

/**
 * Computes a player's legitimately unlocked cosmetics and sanitized equipped loadout
 * from their persisted profile, falling back to `DEFAULT_COSMETIC_LOADOUT`.
 */
export function resolvePlayerCosmetics(
  profile: Partial<PlayerProfileDoc> | null | undefined,
  opts?: { trialStars?: number },
): ResolvedPlayerCosmetics {
  const stats = extractMasteryStats(profile, opts);
  const unlocked = evaluateUnlockedCosmetics(stats);
  const equipped = sanitizeCosmeticLoadout(profile?.equippedCosmetics, unlocked);
  return { stats, unlocked, equipped };
}

export interface ValidatedCosmeticsResult {
  loadout: CosmeticLoadout;
  unlocked: UnlockedCosmetics;
  stats: PlayerMasteryStats;
  rejectedSlots: CosmeticSlot[];
}

/**
 * Validates and sanitizes a client-requested cosmetic loadout strictly against
 * server-evaluated unlocks. Locked or unknown ids are replaced with slot defaults.
 */
export function validateAndSanitizeCosmetics(
  requested: Partial<CosmeticLoadout> | null | undefined,
  profile: Partial<PlayerProfileDoc> | null | undefined,
  opts?: { trialStars?: number },
): ValidatedCosmeticsResult {
  const stats = extractMasteryStats(profile, opts);
  const unlocked = evaluateUnlockedCosmetics(stats);
  const loadout = sanitizeCosmeticLoadout(requested, unlocked);
  const rejectedSlots: CosmeticSlot[] = [];
  for (const slot of COSMETIC_SLOTS) {
    const candidate = requested?.[slot];
    if (typeof candidate === 'string' && candidate !== loadout[slot]) {
      rejectedSlots.push(slot);
    }
  }
  return { loadout, unlocked, stats, rejectedSlots };
}

/**
 * Persists a server-sanitized cosmetic loadout to `players/{clientId}` without clobbering
 * existing lifetime stats (uses `savePlayerCosmetics` when available, else merges via upsert).
 */
export async function persistEquippedCosmetics(
  persistence: PersistenceStore,
  clientId: string,
  cosmetics: CosmeticLoadout,
  opts: { name?: string; siteId?: SiteId; nowMs?: number } = {},
): Promise<void> {
  const nowMs = opts.nowMs ?? Date.now();
  if (persistence.savePlayerCosmetics) {
    await persistence.savePlayerCosmetics(clientId, cosmetics, nowMs);
    return;
  }
  const existing = await persistence.getPlayerStats(clientId);
  await persistence.upsertPlayerStats({
    clientId,
    name: existing?.name ?? opts.name ?? '',
    isBot: existing?.isBot ?? false,
    ...(existing?.externalAgent ? { externalAgent: true } : {}),
    ...(existing?.agentModel ? { agentModel: existing.agentModel } : {}),
    totalDeliveries: existing?.totalDeliveries ?? 0,
    totalScore: existing?.totalScore ?? 0,
    ...(existing?.bestBlitzPts !== undefined ? { bestBlitzPts: existing.bestBlitzPts } : {}),
    ...(existing?.ppm !== undefined ? { ppm: existing.ppm } : {}),
    shiftsPlayed: existing?.shiftsPlayed ?? 0,
    ...(existing?.cleanShifts !== undefined ? { cleanShifts: existing.cleanShifts } : {}),
    ...(existing?.bestStreak !== undefined ? { bestStreak: existing.bestStreak } : {}),
    ...(existing?.perfectLifts !== undefined ? { perfectLifts: existing.perfectLifts } : {}),
    ...(existing?.nearMisses !== undefined ? { nearMisses: existing.nearMisses } : {}),
    ...(existing?.crossDocks !== undefined ? { crossDocks: existing.crossDocks } : {}),
    ...(existing?.crisesCompleted !== undefined
      ? { crisesCompleted: existing.crisesCompleted }
      : {}),
    ...(existing?.trialStars !== undefined ? { trialStars: existing.trialStars } : {}),
    ...(existing?.sitesCompleted ? { sitesCompleted: [...existing.sitesCompleted] } : {}),
    equippedCosmetics: { ...cosmetics },
    lastSiteId: existing?.lastSiteId ?? opts.siteId ?? 'den-1',
    updatedAt: nowMs,
  });
}

/** Per-vehicle in-run mastery counters gathered from live sim events. */
export interface RunMasteryDeltas {
  perfectLifts: number;
  nearMisses: number;
  crossDocks: number;
  crisesCompleted: number;
}

const EMPTY_RUN_MASTERY: RunMasteryDeltas = {
  perfectLifts: 0,
  nearMisses: 0,
  crossDocks: 0,
  crisesCompleted: 0,
};

/**
 * Tracks real mastery-relevant sim events per live human vehicle so completed runs
 * accurately credit `perfectLifts`, `nearMisses`, `crossDocks`, and `crisesCompleted`.
 */
export class RunMasteryTracker {
  private readonly byVehicle = new Map<string, RunMasteryDeltas>();
  /** Drivers who completed >=1 delivery/stow/cross-dock during the current crisis window. */
  private readonly crisisParticipants = new Set<string>();

  private entry(vid: string): RunMasteryDeltas {
    let rec = this.byVehicle.get(vid);
    if (!rec) {
      rec = { ...EMPTY_RUN_MASTERY };
      this.byVehicle.set(vid, rec);
    }
    return rec;
  }

  onSimEvent(world: World, ev: SimEvent): void {
    const kind = ev.kind ?? ev.type;
    const vid = typeof ev.vid === 'string' ? ev.vid : null;
    if (kind === 'crisis_start') {
      this.crisisParticipants.clear();
      return;
    }
    if (
      vid &&
      (kind === 'fare' ||
        kind === 'xdock' ||
        kind === 'stow' ||
        kind === 'trailer_closer' ||
        kind === 'buzzer_beater')
    ) {
      this.crisisParticipants.add(vid);
    }
    if (kind === 'xdock' && vid) {
      this.entry(vid).crossDocks += 1;
      return;
    }
    if (kind === 'near_miss_boost' && vid) {
      this.entry(vid).nearMisses += 1;
      return;
    }
    if (kind === 'perfect_lift' && vid) {
      this.entry(vid).perfectLifts += 1;
      return;
    }
    if (
      kind === 'rack_lift' &&
      vid &&
      typeof ev.grade === 'string' &&
      ev.grade.toLowerCase() === 'perfect'
    ) {
      this.entry(vid).perfectLifts += 1;
      return;
    }
    if (
      kind === 'hint' &&
      vid &&
      typeof ev.text === 'string' &&
      (ev.text.startsWith('Perfect Lift ') || ev.text.startsWith('Slide & Snatch '))
    ) {
      this.entry(vid).perfectLifts += 1;
      return;
    }
    if (kind === 'crisis_end') {
      for (const v of world.vehicles) {
        if (v.human && !v.isBot && !v.runFinished && this.crisisParticipants.has(v.id)) {
          this.entry(v.id).crisesCompleted += 1;
        }
      }
      this.crisisParticipants.clear();
    }
  }

  /** Reads and resets the accumulated in-run deltas for `vid` (prevents double-counting). */
  consume(vid: string): RunMasteryDeltas {
    const rec = this.byVehicle.get(vid);
    this.crisisParticipants.delete(vid);
    if (!rec) return { ...EMPTY_RUN_MASTERY };
    this.byVehicle.delete(vid);
    return rec;
  }

  /** Drops any tracked counters when a vehicle is removed without persistence. */
  clear(vid: string): void {
    this.byVehicle.delete(vid);
    this.crisisParticipants.delete(vid);
  }
}

export interface MergeRunProfileParams {
  existing: PlayerProfileDoc | null;
  clientId: string;
  playerName: string;
  isBot: boolean;
  externalAgent: boolean;
  agentModel?: string;
  siteId: SiteId;
  vehicle: Pick<
    Vehicle,
    | 'deliveries'
    | 'sPts'
    | 'runPts'
    | 'runMode'
    | 'runDeliveries'
    | 'runIncidents'
    | 'incidents'
    | 'streak'
    | 'bestStreak'
    | 'nearMissStreak'
    | 'runFinished'
  >;
  extraPts?: number;
  nextPpm?: number;
  runMastery?: Partial<RunMasteryDeltas>;
  /** True when the run finished (or ended cleanly in Free Range) and is eligible for shift completion milestones. */
  isCompletedRun?: boolean;
  nowMs: number;
}

/**
 * Pure profile merger for persisting a player's run to `players/{clientId}`:
 * - Preserves all optional mastery fields (`equippedCosmetics`, `trialStars`, `sitesCompleted`, etc.).
 * - For completed human runs, increments `cleanShifts` when `runIncidents === 0 && runDeliveries > 0`,
 *   updates `bestBlitzPts`, updates `bestStreak`, accumulates event mastery counters, and adds the
 *   canonical base site ID to `sitesCompleted` when `runDeliveries >= 3`.
 */
export function buildUpdatedPlayerProfile(params: MergeRunProfileParams): PlayerProfileDoc {
  const {
    existing,
    clientId,
    playerName,
    isBot,
    externalAgent,
    agentModel,
    siteId,
    vehicle: v,
    extraPts = 0,
    nextPpm = 0,
    runMastery,
    nowMs,
  } = params;

  const isHumanPlayer = !isBot && !externalAgent;
  const runMode = v.runMode ?? 'blitz';
  const score = Math.round(v.sPts) + extraPts;
  const runPts = Math.round(v.runPts ?? v.sPts) + extraPts;
  const runDeliveries = Math.max(0, Math.round(v.runDeliveries ?? v.deliveries ?? 0));
  const runIncidents = Math.max(0, Math.round(v.runIncidents ?? v.incidents ?? 0));
  const completedHumanRun =
    isHumanPlayer &&
    (params.isCompletedRun ?? (Boolean(v.runFinished) || runMode === 'freerange'));

  const prevBestBlitz = existing?.bestBlitzPts ?? 0;
  const nextBestBlitz =
    runMode === 'blitz' ? Math.max(prevBestBlitz, runPts) : prevBestBlitz;

  const prevCleanShifts = nonNegativeInt(existing?.cleanShifts);
  const earnedCleanShift = completedHumanRun && runIncidents === 0 && runDeliveries > 0 ? 1 : 0;
  const nextCleanShifts = prevCleanShifts + earnedCleanShift;

  const prevBestStreak = nonNegativeInt(existing?.bestStreak);
  const runBestStreak = nonNegativeInt(Math.max(v.bestStreak ?? 0, v.streak ?? 0));
  const nextBestStreak = isHumanPlayer ? Math.max(prevBestStreak, runBestStreak) : prevBestStreak;

  const nextPerfectLifts =
    nonNegativeInt(existing?.perfectLifts) +
    (isHumanPlayer ? nonNegativeInt(runMastery?.perfectLifts) : 0);
  const nextNearMisses =
    nonNegativeInt(existing?.nearMisses) +
    (isHumanPlayer ? nonNegativeInt(runMastery?.nearMisses) : 0);
  const nextCrossDocks =
    nonNegativeInt(existing?.crossDocks) +
    (isHumanPlayer ? nonNegativeInt(runMastery?.crossDocks) : 0);
  const nextCrisesCompleted =
    nonNegativeInt(existing?.crisesCompleted) +
    (isHumanPlayer ? nonNegativeInt(runMastery?.crisesCompleted) : 0);

  const sitesSet = new Set<string>(existing?.sitesCompleted ?? []);
  if (completedHumanRun && runDeliveries >= SITE_COMPLETION_MIN_DELIVERIES) {
    const canon = canonicalSiteId(siteId);
    if (canon) sitesSet.add(canon);
  }
  const nextSitesCompleted = [...sitesSet];

  const resolvedExternalAgent = externalAgent || Boolean(existing?.externalAgent);
  const resolvedAgentModel = agentModel ?? existing?.agentModel;
  const preservedCosmetics = existing?.equippedCosmetics
    ? sanitizeCosmeticLoadout(
        existing.equippedCosmetics,
        evaluateUnlockedCosmetics({
          totalDeliveries: (existing?.totalDeliveries ?? 0) + v.deliveries,
          bestBlitzPts: nextBestBlitz,
          bestStreak: nextBestStreak,
          shiftsPlayed: (existing?.shiftsPlayed ?? 0) + 1,
          perfectLifts: nextPerfectLifts,
          nearMisses: nextNearMisses,
          crossDocks: nextCrossDocks,
          crisesCompleted: nextCrisesCompleted,
          cleanShifts: nextCleanShifts,
          trialStars: nonNegativeInt(existing?.trialStars),
        }),
      )
    : undefined;

  return {
    clientId,
    name: playerName,
    isBot,
    ...(resolvedExternalAgent ? { externalAgent: true } : {}),
    ...(resolvedAgentModel ? { agentModel: resolvedAgentModel } : {}),
    totalDeliveries: (existing?.totalDeliveries ?? 0) + v.deliveries,
    totalScore: (existing?.totalScore ?? 0) + score,
    ...(nextBestBlitz > 0 ? { bestBlitzPts: nextBestBlitz } : {}),
    ...(nextPpm > 0 ? { ppm: nextPpm } : {}),
    shiftsPlayed: (existing?.shiftsPlayed ?? 0) + 1,
    ...(nextCleanShifts > 0 || existing?.cleanShifts !== undefined
      ? { cleanShifts: nextCleanShifts }
      : {}),
    ...(nextBestStreak > 0 || existing?.bestStreak !== undefined
      ? { bestStreak: nextBestStreak }
      : {}),
    ...(nextPerfectLifts > 0 || existing?.perfectLifts !== undefined
      ? { perfectLifts: nextPerfectLifts }
      : {}),
    ...(nextNearMisses > 0 || existing?.nearMisses !== undefined
      ? { nearMisses: nextNearMisses }
      : {}),
    ...(nextCrossDocks > 0 || existing?.crossDocks !== undefined
      ? { crossDocks: nextCrossDocks }
      : {}),
    ...(nextCrisesCompleted > 0 || existing?.crisesCompleted !== undefined
      ? { crisesCompleted: nextCrisesCompleted }
      : {}),
    ...(existing?.trialStars !== undefined ? { trialStars: nonNegativeInt(existing.trialStars) } : {}),
    ...(nextSitesCompleted.length > 0 ? { sitesCompleted: nextSitesCompleted } : {}),
    ...(preservedCosmetics ? { equippedCosmetics: preservedCosmetics } : {}),
    lastSiteId: siteId,
    updatedAt: nowMs,
  };
}

export { DEFAULT_COSMETIC_LOADOUT };
