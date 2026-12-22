import { z } from 'zod';
import { DayKeySchema } from './calendar.js';
import { ClientIdSchema, ForkliftClassSchema } from './constants.js';
import { SiteIdSchema } from './sites.js';

// ============================================================================
// Wave 2 Flagship Mode Contracts
//   1. Co-Op Shift Quota Waves
//   2. Daily Ghost Racing & Synced Blitz Heats
//   3. Multi-Site Floor Trials
//   4. Shift Commander Mode
// ============================================================================

// ---- 1. Co-Op Shift Quota Waves ----

export const COOP_MUTATOR_IDS = [
  'turbo_chargers',
  'overclock_conveyors',
  'double_p0',
  'blackout_2x',
  'express_docks',
  'extra_fork_reach',
] as const;
export const CoopMutatorIdSchema = z.enum(COOP_MUTATOR_IDS);
export type CoopMutatorId = z.infer<typeof CoopMutatorIdSchema>;

export const CoopMutatorCatalogItemSchema = z.object({
  id: CoopMutatorIdSchema,
  name: z.string().min(1),
  blurb: z.string().min(1),
  risk: z.boolean(),
});
export type CoopMutatorCatalogItem = z.infer<typeof CoopMutatorCatalogItemSchema>;

export const COOP_MUTATOR_CATALOG: readonly CoopMutatorCatalogItem[] = [
  {
    id: 'turbo_chargers',
    name: 'Turbo Chargers',
    blurb: 'All charging pads restore battery at 2x speed across the floor.',
    risk: false,
  },
  {
    id: 'overclock_conveyors',
    name: 'Overclocked Conveyors',
    blurb: 'Inbound and pick-bay flow surges faster for higher wave payouts under tighter lanes.',
    risk: true,
  },
  {
    id: 'double_p0',
    name: 'Double P0 Surge',
    blurb: 'Priority P0 orders spawn twice as often with 2x delivery score.',
    risk: true,
  },
  {
    id: 'blackout_2x',
    name: 'Blackout 2x',
    blurb: 'Warehouse floodlights dim to headlight cones; every delivery scores 2x points.',
    risk: true,
  },
  {
    id: 'express_docks',
    name: 'Express Docks',
    blurb: 'Cross-dock windows stay open longer and bay turnarounds award bonus score.',
    risk: false,
  },
  {
    id: 'extra_fork_reach',
    name: 'Extended Reach',
    blurb: 'Forklift interact reach expands for faster rack grabs and dock drops.',
    risk: false,
  },
] as const;

/** Look up one Co-Op wave mutator catalog entry by id. */
export function getCoopMutator(id: CoopMutatorId): CoopMutatorCatalogItem | undefined {
  return COOP_MUTATOR_CATALOG.find((item) => item.id === id);
}

export const CoopWaveStateSchema = z.object({
  active: z.boolean(),
  wave: z.number().int().nonnegative(),
  quota: z.number().int().nonnegative(),
  delivered: z.number().int().nonnegative(),
  waveStartedAt: z.number(),
  waveEndsAt: z.number(),
  intermissionEndsAt: z.number().nullable(),
  activeMutators: z.array(CoopMutatorIdSchema),
  voteOptions: z.array(CoopMutatorIdSchema),
  voteCounts: z.record(z.string(), z.number().int().nonnegative()),
  myVote: CoopMutatorIdSchema.nullable().optional(),
  score: z.number().nonnegative(),
  bestWave: z.number().int().nonnegative(),
  failedAt: z.number().nullable().optional(),
});
export type CoopWaveState = z.infer<typeof CoopWaveStateSchema>;

export const CoopHallEntrySchema = z.object({
  id: z.string().min(1).optional(),
  rank: z.number().int().positive().optional(),
  siteId: SiteIdSchema,
  wave: z.number().int().nonnegative(),
  score: z.number().nonnegative(),
  delivered: z.number().int().nonnegative().optional(),
  players: z.array(z.string().min(1)),
  playerIds: z.array(z.string().min(1)).optional(),
  mutators: z.array(CoopMutatorIdSchema).optional(),
  endedAt: z.number().int().nonnegative(),
});
export type CoopHallEntry = z.infer<typeof CoopHallEntrySchema>;

export const CoopHallResponseSchema = z.object({
  entries: z.array(CoopHallEntrySchema),
  siteId: SiteIdSchema.optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type CoopHallResponse = z.infer<typeof CoopHallResponseSchema>;

// ---- 2. Daily Ghost Racing & Synced Blitz Heats ----

export const DailyGhostEntrySchema = z.object({
  publicId: z.string(),
  name: z.string(),
  score: z.number(),
  deliveries: z.number().int().nonnegative(),
  track: z.string().min(1),
  updatedAt: z.number().optional(),
});
export type DailyGhostEntry = z.infer<typeof DailyGhostEntrySchema>;

export const DailyGhostsResponseSchema = z.object({
  dayKey: DayKeySchema,
  leader: DailyGhostEntrySchema.nullable(),
  myBest: DailyGhostEntrySchema.nullable(),
});
export type DailyGhostsResponse = z.infer<typeof DailyGhostsResponseSchema>;

export const HEAT_PHASES = ['lobby', 'countdown', 'live', 'podium'] as const;
export const HeatPhaseSchema = z.enum(HEAT_PHASES);
export type HeatPhase = z.infer<typeof HeatPhaseSchema>;

export const HeatRoomCodeSchema = z.string().min(4).max(12);
export type HeatRoomCode = z.infer<typeof HeatRoomCodeSchema>;

export const HeatPlayerStandingSchema = z.object({
  publicId: z.string(),
  name: z.string(),
  pts: z.number(),
  deliveries: z.number().int().nonnegative(),
  rank: z.number().int().positive(),
  finished: z.boolean().optional(),
});
export type HeatPlayerStanding = z.infer<typeof HeatPlayerStandingSchema>;

export const HeatRoomStateSchema = z.object({
  roomCode: HeatRoomCodeSchema,
  siteId: SiteIdSchema,
  isPublic: z.boolean(),
  phase: HeatPhaseSchema,
  seed: z.number().int(),
  startsAt: z.number(),
  endsAt: z.number(),
  players: z.array(HeatPlayerStandingSchema),
  hostPublicId: z.string().nullable().optional(),
  maxPlayers: z.number().int().positive().default(8),
});
export type HeatRoomState = z.infer<typeof HeatRoomStateSchema>;

export const CreateHeatRoomRequestSchema = z.object({
  clientId: ClientIdSchema.optional(),
  siteId: SiteIdSchema.optional(),
  isPublic: z.boolean().optional().default(true),
  maxPlayers: z.number().int().min(2).max(16).optional().default(8),
  roomCode: HeatRoomCodeSchema.optional(),
});
export type CreateHeatRoomRequest = z.infer<typeof CreateHeatRoomRequestSchema>;

export const HeatRoomResponseSchema = z.object({
  room: HeatRoomStateSchema,
  joinUrl: z.string().min(1).optional(),
});
export type HeatRoomResponse = z.infer<typeof HeatRoomResponseSchema>;

export const HeatListResponseSchema = z.object({
  rooms: z.array(HeatRoomStateSchema),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type HeatListResponse = z.infer<typeof HeatListResponseSchema>;

// ---- 3. Multi-Site Floor Trials ----

export const TRIAL_PACK_IDS = ['den-1', 'slc-2', 'phx-3', 'abq-4', 'custom'] as const;
export const TrialPackIdSchema = z.enum(TRIAL_PACK_IDS);
export type TrialPackId = z.infer<typeof TrialPackIdSchema>;

export const TRIAL_MEDALS = ['none', 'bronze', 'silver', 'gold', 'platinum'] as const;
export const TrialMedalSchema = z.enum(TRIAL_MEDALS);
export type TrialMedal = z.infer<typeof TrialMedalSchema>;

export const WeeklyTrialLeaderboardEntrySchema = z.object({
  publicId: z.string(),
  name: z.string(),
  time: z.number(),
  stars: z.number().int(),
  medal: TrialMedalSchema,
  strikes: z.number().int(),
});
export type WeeklyTrialLeaderboardEntry = z.infer<typeof WeeklyTrialLeaderboardEntrySchema>;

export const WeeklyTrialResponseSchema = z.object({
  weekKey: z.string(),
  levelId: z.string(),
  siteId: SiteIdSchema,
  label: z.string(),
  leaderboard: z.array(WeeklyTrialLeaderboardEntrySchema),
});
export type WeeklyTrialResponse = z.infer<typeof WeeklyTrialResponseSchema>;

// ---- 4. Shift Commander Mode ----

export const COMMANDER_STRATEGIES = [
  'Sprinter',
  'Batcher',
  'Steady',
  'Opportunist',
  'Strategist',
] as const;
export const CommanderStrategySchema = z.enum(COMMANDER_STRATEGIES);
export type CommanderStrategy = z.infer<typeof CommanderStrategySchema>;

export const CommanderTruckSpecSchema = z.object({
  chassis: ForkliftClassSchema,
  strategy: CommanderStrategySchema,
  focusZone: z.string().max(16).optional(),
  focusBay: z.string().max(16).optional(),
});
export type CommanderTruckSpec = z.infer<typeof CommanderTruckSpecSchema>;

export const CommanderSquadStateSchema = z.object({
  active: z.boolean(),
  commanderPublicId: z.string(),
  commanderName: z.string(),
  runStartedAt: z.number(),
  runEndsAt: z.number(),
  squadVids: z.array(z.string()),
  deliveries: z.number().int().nonnegative(),
  onTime: z.number().int().nonnegative(),
  incidents: z.number().int().nonnegative(),
  score: z.number().nonnegative(),
  ordersPerHr: z.number().nonnegative(),
  onTimePct: z.number().min(0).max(100),
  finished: z.boolean(),
});
export type CommanderSquadState = z.infer<typeof CommanderSquadStateSchema>;

export const CommanderLeaderboardEntrySchema = z.object({
  rank: z.number().int().positive().optional(),
  publicId: z.string(),
  name: z.string(),
  siteId: SiteIdSchema.optional(),
  score: z.number().nonnegative(),
  deliveries: z.number().int().nonnegative(),
  onTime: z.number().int().nonnegative().optional(),
  incidents: z.number().int().nonnegative().optional(),
  ordersPerHr: z.number().nonnegative(),
  onTimePct: z.number().min(0).max(100),
  endedAt: z.number().int().nonnegative().optional(),
});
export type CommanderLeaderboardEntry = z.infer<typeof CommanderLeaderboardEntrySchema>;

export const CommanderLeaderboardResponseSchema = z.object({
  leaderboard: z.array(CommanderLeaderboardEntrySchema),
  siteId: SiteIdSchema.optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type CommanderLeaderboardResponse = z.infer<typeof CommanderLeaderboardResponseSchema>;
