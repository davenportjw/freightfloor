import { z } from 'zod';

// ============================================================================
// Forklift Cosmetics & Player Mastery Unlocks
// ============================================================================

export const COSMETIC_SLOTS = ['livery', 'hat', 'beacon', 'horn'] as const;
export const CosmeticSlotSchema = z.enum(COSMETIC_SLOTS);
export type CosmeticSlot = z.infer<typeof CosmeticSlotSchema>;

export const CosmeticLoadoutSchema = z.object({
  livery: z.string(),
  hat: z.string(),
  beacon: z.string(),
  horn: z.string(),
});
export type CosmeticLoadout = z.infer<typeof CosmeticLoadoutSchema>;

export const DEFAULT_COSMETIC_LOADOUT: CosmeticLoadout = {
  livery: 'standard',
  hat: 'standard',
  beacon: 'amber',
  horn: 'beep',
};

export const MASTERY_STAT_KEYS = [
  'totalDeliveries',
  'bestBlitzPts',
  'bestStreak',
  'shiftsPlayed',
  'perfectLifts',
  'nearMisses',
  'crossDocks',
  'crisesCompleted',
  'cleanShifts',
  'trialStars',
] as const;
export const MasteryStatKeySchema = z.enum(MASTERY_STAT_KEYS);
export type MasteryStatKey = z.infer<typeof MasteryStatKeySchema>;

export const PlayerMasteryStatsSchema = z.object({
  totalDeliveries: z.number().nonnegative().optional(),
  bestBlitzPts: z.number().nonnegative().optional(),
  bestStreak: z.number().nonnegative().optional(),
  shiftsPlayed: z.number().nonnegative().optional(),
  perfectLifts: z.number().nonnegative().optional(),
  nearMisses: z.number().nonnegative().optional(),
  crossDocks: z.number().nonnegative().optional(),
  crisesCompleted: z.number().nonnegative().optional(),
  cleanShifts: z.number().nonnegative().optional(),
  trialStars: z.number().nonnegative().optional(),
});
export type PlayerMasteryStats = z.infer<typeof PlayerMasteryStatsSchema>;

export const CosmeticMilestoneSchema = z.object({
  stat: MasteryStatKeySchema,
  target: z.number().int().nonnegative(),
  label: z.string().min(1),
});
export type CosmeticMilestone = z.infer<typeof CosmeticMilestoneSchema>;

export const CosmeticCatalogItemSchema = z.object({
  id: z.string().min(1),
  slot: CosmeticSlotSchema,
  name: z.string().min(1),
  hex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  blurb: z.string().min(1),
  milestone: CosmeticMilestoneSchema,
});
export type CosmeticCatalogItem = z.infer<typeof CosmeticCatalogItemSchema>;

export const UnlockedCosmeticsSchema = z.object({
  livery: z.array(z.string()),
  hat: z.array(z.string()),
  beacon: z.array(z.string()),
  horn: z.array(z.string()),
});
export type UnlockedCosmetics = z.infer<typeof UnlockedCosmeticsSchema>;

export const COSMETIC_CATALOG: readonly CosmeticCatalogItem[] = [
  // ---- Liveries ----
  {
    id: 'standard',
    slot: 'livery',
    name: 'Safety Amber',
    hex: '#f59e0b',
    blurb: 'Factory-floor amber lacquer with high-visibility chevron striping.',
    milestone: { stat: 'totalDeliveries', target: 0, label: 'Starter issue' },
  },
  {
    id: 'alpine_chrome',
    slot: 'livery',
    name: 'Alpine Chrome',
    hex: '#cbd5e1',
    blurb: 'Brushed cold-rolled alloy inspired by the Denver high-bay hub.',
    milestone: { stat: 'totalDeliveries', target: 25, label: '25 lifetime deliveries' },
  },
  {
    id: 'cleanroom_white',
    slot: 'livery',
    name: 'Cleanroom White',
    hex: '#f8fafc',
    blurb: 'Anti-static alabaster coat reserved for spotless zero-incident shifts.',
    milestone: { stat: 'cleanShifts', target: 3, label: '3 zero-incident shifts' },
  },
  {
    id: 'carbon_stealth',
    slot: 'livery',
    name: 'Carbon Stealth',
    hex: '#1e293b',
    blurb: 'Matte anthracite composite forged for razor-thin aisle maneuvers.',
    milestone: { stat: 'nearMisses', target: 10, label: '10 close-call near misses' },
  },
  {
    id: 'hazard_gold',
    slot: 'livery',
    name: 'Hazard Gold',
    hex: '#eab308',
    blurb: 'Anodized bullion trim worn by top-tier Blitz floor captains.',
    milestone: { stat: 'bestBlitzPts', target: 1200, label: '1,200+ pts in a Blitz shift' },
  },

  // ---- Hats ----
  {
    id: 'standard',
    slot: 'hat',
    name: 'Floor Cap',
    hex: '#334155',
    blurb: 'Standard-issue Freight Floor dispatch hard hat.',
    milestone: { stat: 'totalDeliveries', target: 0, label: 'Starter issue' },
  },
  {
    id: 'hi_vis',
    slot: 'hat',
    name: 'Hi-Vis Lime',
    hex: '#a3e635',
    blurb: 'Reflective neon lime helmet built for busy dock aprons.',
    milestone: { stat: 'totalDeliveries', target: 10, label: '10 lifetime deliveries' },
  },
  {
    id: 'cobalt',
    slot: 'hat',
    name: 'Cobalt Tech',
    hex: '#2563eb',
    blurb: 'Precision anodized cobalt shell earned on the upper rack tiers.',
    milestone: { stat: 'perfectLifts', target: 5, label: '5 Perfect Rack Lifts' },
  },
  {
    id: 'ranger',
    slot: 'hat',
    name: 'Botanical Ranger',
    hex: '#15803d',
    blurb: 'Deep cedar field brim for cross-dock express specialists.',
    milestone: { stat: 'crossDocks', target: 5, label: '5 express cross-docks' },
  },
  {
    id: 'gold_foreman',
    slot: 'hat',
    name: 'Gold Foreman',
    hex: '#facc15',
    blurb: 'Metallic gold foreman crown awarded for unbroken delivery streaks.',
    milestone: { stat: 'bestStreak', target: 10, label: '10-delivery streak' },
  },

  // ---- Beacons ----
  {
    id: 'amber',
    slot: 'beacon',
    name: 'Amber Strobe',
    hex: '#f59e0b',
    blurb: 'Classic rotating industrial amber warning dome.',
    milestone: { stat: 'totalDeliveries', target: 0, label: 'Starter issue' },
  },
  {
    id: 'emerald',
    slot: 'beacon',
    name: 'Emerald Eco',
    hex: '#10b981',
    blurb: 'Steady green efficiency beacon for dependable multi-shift operators.',
    milestone: { stat: 'shiftsPlayed', target: 3, label: '3 completed shifts' },
  },
  {
    id: 'cyan_pulse',
    slot: 'beacon',
    name: 'Cyan Pulse',
    hex: '#06b6d4',
    blurb: 'High-frequency cryo-cyan pulse earned by steadying live floor crises.',
    milestone: { stat: 'crisesCompleted', target: 3, label: '3 floor crises handled' },
  },
  {
    id: 'crimson_strobe',
    slot: 'beacon',
    name: 'Crimson Express',
    hex: '#ef4444',
    blurb: 'Twin-flash crimson priority lamp for Floor Trials masters.',
    milestone: { stat: 'trialStars', target: 15, label: '15 Floor Trial stars' },
  },

  // ---- Horns ----
  {
    id: 'beep',
    slot: 'horn',
    name: 'Standard Beep',
    blurb: 'Crisp factory-standard electric proximity chirp.',
    milestone: { stat: 'totalDeliveries', target: 0, label: 'Starter issue' },
  },
  {
    id: 'cleanroom_chime',
    slot: 'horn',
    name: 'Cleanroom Chime',
    blurb: 'Dual-tone harmonic bell tuned for Phoenix wafer-bay corridors.',
    milestone: { stat: 'totalDeliveries', target: 15, label: '15 lifetime deliveries' },
  },
  {
    id: 'airhorn',
    slot: 'horn',
    name: 'Dock Airhorn',
    blurb: 'Brass pneumatic blast that clears congested loading aisles.',
    milestone: { stat: 'totalDeliveries', target: 50, label: '50 lifetime deliveries' },
  },
  {
    id: 'synth_fanfare',
    slot: 'horn',
    name: 'Synth Fanfare',
    blurb: 'Triumphant tri-chord synth flourish for peak Blitz closers.',
    milestone: { stat: 'bestBlitzPts', target: 1500, label: '1,500+ pts in a Blitz shift' },
  },
] as const;

const CATALOG_BY_SLOT: Record<CosmeticSlot, ReadonlySet<string>> = {
  livery: new Set(COSMETIC_CATALOG.filter((c) => c.slot === 'livery').map((c) => c.id)),
  hat: new Set(COSMETIC_CATALOG.filter((c) => c.slot === 'hat').map((c) => c.id)),
  beacon: new Set(COSMETIC_CATALOG.filter((c) => c.slot === 'beacon').map((c) => c.id)),
  horn: new Set(COSMETIC_CATALOG.filter((c) => c.slot === 'horn').map((c) => c.id)),
};

/** Look up one catalog item by slot and id. */
export function getCosmeticItem(slot: CosmeticSlot, id: string): CosmeticCatalogItem | undefined {
  return COSMETIC_CATALOG.find((item) => item.slot === slot && item.id === id);
}

/**
 * Pure milestone evaluator: returns every catalog item id unlocked for each cosmetic slot
 * given a player's lifetime mastery statistics. Default starter items are always included.
 */
export function evaluateUnlockedCosmetics(
  stats: PlayerMasteryStats = {},
): Record<CosmeticSlot, string[]> {
  const unlocked: Record<CosmeticSlot, string[]> = {
    livery: [],
    hat: [],
    beacon: [],
    horn: [],
  };

  for (const item of COSMETIC_CATALOG) {
    const raw = stats[item.milestone.stat];
    const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
    if (item.milestone.target <= 0 || value >= item.milestone.target) {
      unlocked[item.slot].push(item.id);
    }
  }

  for (const slot of COSMETIC_SLOTS) {
    const fallback = DEFAULT_COSMETIC_LOADOUT[slot];
    if (!unlocked[slot].includes(fallback)) {
      unlocked[slot].unshift(fallback);
    }
  }

  return unlocked;
}

/**
 * Pure loadout sanitizer: keeps only catalog-valid, unlocked cosmetic ids per slot and
 * falls back to `DEFAULT_COSMETIC_LOADOUT` for locked, unknown, or missing entries.
 */
export function sanitizeCosmeticLoadout(
  loadout: Partial<CosmeticLoadout> | null | undefined,
  unlocked: Record<CosmeticSlot, readonly string[]>,
): CosmeticLoadout {
  const result: CosmeticLoadout = { ...DEFAULT_COSMETIC_LOADOUT };
  for (const slot of COSMETIC_SLOTS) {
    const candidate = loadout?.[slot];
    if (
      typeof candidate === 'string' &&
      CATALOG_BY_SLOT[slot].has(candidate) &&
      Array.isArray(unlocked?.[slot]) &&
      unlocked[slot].includes(candidate)
    ) {
      result[slot] = candidate;
    }
  }
  return result;
}
