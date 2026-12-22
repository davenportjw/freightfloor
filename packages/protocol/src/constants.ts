import { z } from 'zod';

export const PROTOCOL_VERSION = 1;
export const MAX_WS_FRAME_BYTES = 4096;
export const TILE_QUANT_SCALE = 32;

/**
 * `permessage-deflate` settings (RFC 7692, `ws` server option shape) for both WebSocket hops
 * (site → lobby proxy, lobby → browser). Browsers negotiate it automatically. Level 1 keeps
 * CPU low on the 10 Hz delta stream while context takeover still exploits frame-to-frame
 * redundancy; frames under `threshold` bytes are sent uncompressed.
 */
export const WS_PER_MESSAGE_DEFLATE = {
  zlibDeflateOptions: { level: 1, memLevel: 8 },
  threshold: 256,
  concurrencyLimit: 10,
} as const;

/** Max planned waypoints carried in `QuantisedVehicleDelta.path`. */
export const MAX_PATH_WAYPOINTS = 12;
/** Heat tiles with a value below this are omitted from `stats.heat.cells`. */
export const HEAT_MIN_VALUE = 0.5;
/** Minimum interval between heat layers sent to one subscribed connection. */
export const HEAT_INTERVAL_MS = 2_000;
/** Minimum interval between Strategy Board recomputations. */
export const BOARD_INTERVAL_MS = 1_000;

// ============================================================================
// Site IDs, Phases, Difficulty & Run Constants
// ============================================================================

export const BASE_SITE_IDS = ['den-1', 'slc-2', 'phx-3', 'abq-4'] as const;
export const SITE_IDS: readonly string[] = BASE_SITE_IDS;
export type BaseSiteId = (typeof BASE_SITE_IDS)[number];

export const OVERFLOW_SITE_IDS = [
  'den-2', 'den-3', 'den-4', 'den-5',
  'slc-3', 'slc-4', 'slc-5',
  'phx-4', 'phx-5',
  'abq-5', 'abq-6',
] as const;

export const PHASES = ['running', 'winding_down', 'break', 'resuming'] as const;
export const PhaseSchema = z.enum(PHASES);
export type Phase = z.infer<typeof PhaseSchema>;

export const DIFFICULTY_NAMES = [
  'easy',
  'normal',
  'medium',
  'hard',
  'turbo',
  'calm',
  'surge',
  'crisis',
] as const;
export const DifficultyNameSchema = z.enum(DIFFICULTY_NAMES);
export type DifficultyName = z.infer<typeof DifficultyNameSchema>;

export const DifficultyLevelSchema = z.union([
  DifficultyNameSchema,
  z.number().int().min(1).max(5),
]);
export type DifficultyLevel = z.infer<typeof DifficultyLevelSchema>;

export const MANAGER_OPS = ['rush', 'p0', 'cone', 'fleetAdd', 'fleetRemove', 'dispatch'] as const;
export const ManagerOpSchema = z.enum(MANAGER_OPS);
export type ManagerOp = z.infer<typeof ManagerOpSchema>;

export const DISPATCH_SOURCE_ZONES = [
  'haz',
  'cold',
  'bulk',
  'high',
  'general',
  'any',
  'A',
  'B',
  'C',
  'D',
  'E',
  'U',
  'W',
  'X',
  'Z',
] as const;
export const DispatchSourceZoneSchema = z.enum(DISPATCH_SOURCE_ZONES);
export type DispatchSourceZone = z.infer<typeof DispatchSourceZoneSchema>;

export const DISPATCH_TARGET_BAYS = [
  'RET',
  'E1',
  'E2',
  'E3',
  'E4',
  'E5',
  'E6',
  'E7',
  'E8',
  'auto',
] as const;
export const DispatchTargetBaySchema = z.enum(DISPATCH_TARGET_BAYS);
export type DispatchTargetBay = z.infer<typeof DispatchTargetBaySchema>;

export const DISPATCH_PRIORITIES = ['p0', 'urgent', 'standard'] as const;
export const DispatchPrioritySchema = z.enum(DISPATCH_PRIORITIES);
export type DispatchPriority = z.infer<typeof DispatchPrioritySchema>;

export const DISPATCH_MODES = ['reroute_and_spawn', 'reroute_only', 'spawn_only'] as const;
export const DispatchModeSchema = z.enum(DISPATCH_MODES);
export type DispatchMode = z.infer<typeof DispatchModeSchema>;

/** Max orders one `dispatch` Floor order may reroute/spawn (schema cap + sim clamp). */
export const DISPATCH_MAX_COUNT = 8;

export const DispatchParamsSchema = z.object({
  sourceZone: DispatchSourceZoneSchema,
  targetBay: DispatchTargetBaySchema,
  priority: DispatchPrioritySchema.optional(),
  count: z.number().int().min(1).max(DISPATCH_MAX_COUNT).optional(),
  mode: DispatchModeSchema.optional(),
});
export type DispatchParams = z.infer<typeof DispatchParamsSchema>;

export const DECISION_KINDS = ['contract', 'hazard', 'tactics', 'cards'] as const;
export const DecisionKindSchema = z.enum(DECISION_KINDS);
export type DecisionKind = z.infer<typeof DecisionKindSchema>;

export const ALLOWED_GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-4-argon',
] as const;
export type AllowedGeminiModel = (typeof ALLOWED_GEMINI_MODELS)[number];

export const GEMINI_DECISION_MODEL = 'gemini-decision-2' as const;

export const BRAIN_VARIANTS = [
  'vertex-flash',
  'decisions',
  'decisions-batch',
  'hybrid',
] as const;
export const BrainVariantSchema = z.enum(BRAIN_VARIANTS);
export type BrainVariant = z.infer<typeof BrainVariantSchema>;

/**
 * Normalizes a numeric (1..5) or named difficulty vote into canonical sim difficulty keys.
 */
export function normaliseDifficultyKey(
  level: DifficultyLevel,
): 'easy' | 'normal' | 'hard' | 'turbo' {
  if (typeof level === 'number') {
    if (level <= 1) return 'easy';
    if (level === 2) return 'normal';
    if (level === 3 || level === 4) return 'hard';
    return 'turbo';
  }
  switch (level) {
    case 'easy':
    case 'calm':
      return 'easy';
    case 'normal':
    case 'medium':
      return 'normal';
    case 'hard':
    case 'surge':
    case 'crisis':
      return 'hard';
    case 'turbo':
      return 'turbo';
  }
}

export const RUN_MODES = ['blitz', 'freerange', 'daily', 'coop', 'heat', 'commander'] as const;
export const RunModeSchema = z.enum(RUN_MODES);
export type RunMode = z.infer<typeof RunModeSchema>;

/**
 * Runs on the personal 3-minute clock: Blitz, Daily Shift (a Blitz with a seeded hand and
 * personal modifier), and Synced Blitz Heats. Use this instead of `mode === 'blitz'` for timer semantics.
 */
export function isTimedRun(mode: RunMode | null | undefined): boolean {
  return mode === 'blitz' || mode === 'daily' || mode === 'heat';
}

export const FREE_RANGE_SOFT_CAP = 26;
export const FREE_RANGE_HARD_CAP = 30;
export const RELOCATION_BONUS_PTS = 75;

// ============================================================================
// Wave 1 Gameplay Contracts: Forklift Classes, Cargo Traits & Floor Crises
// ============================================================================

export const FORKLIFT_CLASSES = ['counterbalance', 'reach', 'speedster'] as const;
export const ForkliftClassSchema = z.enum(FORKLIFT_CLASSES);
export type ForkliftClass = z.infer<typeof ForkliftClassSchema>;

export const CARGO_TRAITS = ['standard', 'fragile', 'heavy', 'perishable', 'hazmat'] as const;
export const CargoTraitSchema = z.enum(CARGO_TRAITS);
export type CargoTrait = z.infer<typeof CargoTraitSchema>;

export const FLOOR_CRISIS_KINDS = [
  'express_convoy',
  'brownout',
  'xdock_surge',
  'hazmat_leak',
] as const;
export const FloorCrisisKindSchema = z.enum(FLOOR_CRISIS_KINDS);
export type FloorCrisisKind = z.infer<typeof FloorCrisisKindSchema>;

/** Safe character set for `clientId` (UUIDs, agent ids, public ids; rejects path/URL/XML payloads). */
export const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const ClientIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(CLIENT_ID_PATTERN, 'clientId contains invalid characters')
  .refine((v) => v !== '.' && !v.includes('..'), 'clientId must not contain path traversal segments');

export const ActiveCrisisSchema = z.object({
  kind: FloorCrisisKindSchema,
  label: z.string(),
  startedAt: z.number(),
  endsAt: z.number(),
  targetBays: z.array(z.string()),
  multiplier: z.number().positive(),
});
export type ActiveCrisis = z.infer<typeof ActiveCrisisSchema>;

export const BayWindowSchema = z.object({
  openAt: z.number().optional(),
  closesAt: z.number().optional(),
  period: z.number().positive().optional(),
  open: z.number().nonnegative().optional(),
  offset: z.number().optional(),
  multiplier: z.number().positive().optional(),
  label: z.string().optional(),
});
export type BayWindow = z.infer<typeof BayWindowSchema>;
