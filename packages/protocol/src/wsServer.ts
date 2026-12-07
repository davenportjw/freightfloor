import { z } from 'zod';
import {
  A2uiScreenMessageSchema,
  DispatchersCallRevealMessageSchema,
} from './a2ui.js';
import {
  ActiveCrisisSchema,
  BayWindowSchema,
  CargoTraitSchema,
  DecisionKindSchema,
  ForkliftClassSchema,
  MAX_PATH_WAYPOINTS,
  PhaseSchema,
  RunModeSchema,
} from './constants.js';
import { CosmeticLoadoutSchema } from './cosmetics.js';
import {
  CommanderSquadStateSchema,
  CoopWaveStateSchema,
  HeatRoomStateSchema,
} from './modes.js';
import { SiteIdSchema } from './sites.js';
import { AgentDirectiveSchema } from './wsClient.js';

// ============================================================================
// Site -> Client WebSocket Schemas
// ============================================================================

export const PlayerSessionInfoSchema = z.object({
  /** The recipient's publicId on the wire (not its raw clientId); never persist it as the raw id. */
  clientId: z.string().min(1),
  playerId: z.string().optional(),
  name: z.string().min(1),
  vid: z.string().nullable(),
  role: z.enum(['driver', 'spectator']).optional(),
  siteId: SiteIdSchema,
  isBot: z.boolean().optional(),
});
export type PlayerSessionInfo = z.infer<typeof PlayerSessionInfoSchema>;

/** The sim's per-vehicle `Tactics` object, as stored on the vehicle. */
export const VehicleTacticsSchema = z
  .object({
    speed: z.number(),
    respect: z.number(),
    buffer: z.number(),
    chargeAt: z.number(),
    batch: z.number(),
    flatPath: z.boolean(),
    preemptForP0: z.boolean(),
    poach: z.boolean(),
    note: z.string().optional(),
  })
  .passthrough();
export type VehicleTactics = z.infer<typeof VehicleTacticsSchema>;

/**
 * Metadata recorded from the vehicle's last REAL, successfully applied brain call
 * (sim `Vehicle.lastDecision`): model id reported by the call, measured wall-clock
 * latency in ms, decision kind, the decision's reason, and game time `t` it was applied.
 */
export const VehicleDecisionSchema = z.object({
  kind: DecisionKindSchema,
  model: z.string().min(1),
  latencyMs: z.number().nonnegative(),
  reason: z.string(),
  t: z.number(),
  /** Compact structured output summary (e.g. `#42`, `reroute`, `keep C1`), when available. */
  output: z.string().optional(),
  /** Calibrated confidence (0..1) when returned by a decision model. */
  confidence: z.number().min(0).max(1).optional(),
});
export type VehicleDecision = z.infer<typeof VehicleDecisionSchema>;

/** Warehouse rack or dock slot (sim `Slot`). `level` is shelf height `0 | 1 | 2` (L1 Low, L2 Mid, L3 High). */
export const SlotSchema = z.object({
  key: z.string(),
  rackId: z.string(),
  zone: z.string(),
  rx: z.number().int(),
  ry: z.number().int(),
  ax: z.number().int(),
  ay: z.number().int(),
  level: z.number().int().min(0).max(2).optional(),
});
export type ProtocolSlot = z.infer<typeof SlotSchema>;

/** Order colour class: 🟢 short hop, 🟡 cross-floor, 🔴 long haul / P0, 🟣 own contract. */
export const FareClassSchema = z.enum(['short', 'cross', 'long', 'contract']);
export type FareClass = z.infer<typeof FareClassSchema>;

/** One order option (sim `FareOption`). Pars are game-minutes; tiles is Manhattan distance. */
export const FareOptionSchema = z.object({
  orderId: z.number().int().nonnegative(),
  farClass: FareClassSchema,
  carpool: z.boolean(),
  p0: z.boolean(),
  bay: z.string(),
  value: z.number(),
  tiles: z.number().nonnegative(),
  parEmpty: z.number().nullable(),
  parLoaded: z.number().nullable(),
  /** Inbound pallet bound for a rack (stow) rather than an outbound bay. */
  putaway: z.boolean().optional(),
  /** Rack id the inbound pallet stows into. */
  putawayRack: z.string().nullable().optional(),
  /** Outbound bay that accepts this inbound pallet as a cross-dock (human drivers only). */
  xdockBay: z.string().nullable().optional(),
  /** Game-minutes left in the cross-dock window; null once closed. */
  xdockLeft: z.number().nullable().optional(),
});
export type FareOption = z.infer<typeof FareOptionSchema>;

/**
 * Open order choice (sim `FareOffer`): Co-Pilot pick first. After 5 game-min the
 * Co-Pilot reserves `copilotId` (a Carpool offer lapses instead).
 */
export const FareOfferSchema = z.object({
  since: z.number(),
  options: z.array(FareOptionSchema).max(3),
  copilotId: z.number().int().nonnegative(),
  reason: z.string(),
  carpool: z.boolean(),
});
export type FareOffer = z.infer<typeof FareOfferSchema>;

export const QuantisedVehicleDeltaSchema = z.object({
  id: z.string().min(1),
  qx: z.number().int().optional(),
  qy: z.number().int().optional(),
  px: z.number().optional(),
  py: z.number().optional(),
  angle: z.number().optional(),
  speedNow: z.number().optional(),
  state: z.string().optional(),
  battery: z.number().optional(),
  fork: z.number().optional(),
  cargoCount: z.number().int().optional(),
  cargo: z.array(z.any()).optional(),
  orders: z.array(z.any()).optional(),
  driver: z.string().nullable().optional(),
  human: z.boolean().optional(),
  humanCharging: z.boolean().optional(),
  strategy: z.string().optional(),
  type: z.string().optional(),
  braking: z.boolean().optional(),
  stunnedUntil: z.number().optional(),
  sPts: z.number().optional(),
  sShipped: z.number().optional(),
  runMode: RunModeSchema.optional(),
  runStartedAt: z.number().nullable().optional(),
  runEndsAt: z.number().nullable().optional(),
  runGraceUntil: z.number().nullable().optional(),
  runTimeLeft: z.number().optional(),
  runPts: z.number().optional(),
  runDeliveries: z.number().int().optional(),
  runOnTime: z.number().int().optional(),
  runIncidents: z.number().int().optional(),
  /** Daily Shift day key (`YYYY-MM-DD`, UTC) the run belongs to; daily runs only. */
  dailyKey: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  /** Run event tape (`O` on-time, `L` late, `X` incident), max 40 chars; human runs only. */
  runTape: z.string().max(40).optional(),
  streak: z.number().int().optional(),
  bestStreak: z.number().int().optional(),
  /** Current fare combo multiplier (1.0 / 1.2 / 1.5 / 2.0). */
  combo: z.number().optional(),
  /** Best combo reached this run. */
  comboBest: z.number().optional(),
  /** Fares (delivered pallets) rated this run. */
  fareTrips: z.number().int().nonnegative().optional(),
  /** Speedy-rated fares this run. */
  speedyTrips: z.number().int().nonnegative().optional(),
  ppm: z.number().optional(),
  /** Open order choice for this driver (own vehicle only). null = no choice open. */
  fareOffer: FareOfferSchema.nullable().optional(),
  /** AI rival assigned to this human driver (closest shift score). */
  rivalId: z.string().nullable().optional(),
  onTimePct: z.number().nullable().optional(),
  runFinished: z.boolean().optional(),
  msg: z.string().optional(),
  brainThinking: z.boolean().optional(),
  brainError: z.string().nullable().optional(),
  lastReason: z.string().nullable().optional(),
  inRange: z.boolean().optional(),
  guide: z.any().optional(),
  // ---- Inspector detail (FULL deltas only) ----
  /** Lifetime incident count for this vehicle (sim `Vehicle.incidents`). */
  incidents: z.number().int().nonnegative().optional(),
  /** Lifetime near-miss count for this vehicle (sim `Vehicle.nearMisses`). */
  nearMisses: z.number().int().nonnegative().optional(),
  /** Lifetime spill skid count for this vehicle (sim `Vehicle.skids`). */
  skids: z.number().int().nonnegative().optional(),
  /** Lifetime dropped pallet count on collision for this vehicle (sim `Vehicle.palletDrops`). */
  palletDrops: z.number().int().nonnegative().optional(),
  /** Lifetime delivered pallet count for this vehicle (sim `Vehicle.deliveries`). */
  deliveries: z.number().int().nonnegative().optional(),
  /** The sim's per-vehicle `Tactics` object as stored (numbers rounded to 2 dp). */
  tactics: VehicleTacticsSchema.optional(),
  /** Next <= 12 planned waypoints flattened `[x0, y0, x1, y1, ...]` in integer tile units. Empty for human-driven vehicles. */
  path: z.array(z.number().int()).max(MAX_PATH_WAYPOINTS * 2).optional(),
  /** True when the vehicle was added beyond the base fleet (removable via `fleetRemove`), or is a player vehicle. */
  extra: z.boolean().optional(),
  /** Metadata of the vehicle's last REAL applied brain decision. Omitted until one exists. */
  decision: VehicleDecisionSchema.optional(),
  /** True when a human-owned vehicle is actively executing under Co-Pilot autopilot. */
  autopilot: z.boolean().optional(),
  /** Active Co-Pilot / Agent Designer directive on this vehicle. */
  directive: AgentDirectiveSchema.nullable().optional(),
  /** Selected forklift chassis class (`counterbalance`, `reach`, `speedster`). */
  chassis: ForkliftClassSchema.optional(),
  /** Equipped player cosmetic loadout. */
  cosmetics: CosmeticLoadoutSchema.optional(),
  /** Current lateral load sway value. */
  sway: z.number().optional(),
  /** Normalized load sway tip warning (0..1). */
  swayWarn: z.number().min(0).max(1).optional(),
  /** Consecutive near-miss boost streak count. */
  nearMissStreak: z.number().int().nonnegative().optional(),
  /** Game time until the Blitz buzzer-beater grace window expires (null when inactive). */
  buzzerGraceUntil: z.number().nullable().optional(),
  /** Game time of this vehicle's most recent horn honk. */
  honkAt: z.number().optional(),
  /** Synced Blitz Heat room code this vehicle is currently racing in. */
  heatRoomCode: z.string().nullable().optional(),
  /** Public id of the Shift Commander managing this squad vehicle. */
  commanderId: z.string().nullable().optional(),
  /** True when this vehicle belongs to an active Shift Commander squad. */
  isCommanderSquad: z.boolean().optional(),
});
export const VehicleDeltaSchema = QuantisedVehicleDeltaSchema;
export const WireVehicleSchema = QuantisedVehicleDeltaSchema;
export type QuantisedVehicleDelta = z.infer<typeof QuantisedVehicleDeltaSchema>;
export type VehicleDelta = QuantisedVehicleDelta;
export type WireVehicle = QuantisedVehicleDelta;

/** Real server-side limits, so clients never hardcode caps. */
export const SiteLimitsSchema = z.object({
  /** Max concurrent human drivers per site (site `MAX_DRIVERS`). */
  maxDrivers: z.number().int().positive(),
  /** Max concurrent driving sockets per clientId (site `MAX_DRIVERS_PER_CLIENT`). */
  maxDriversPerClient: z.number().int().positive(),
  /** Absolute fleet cap (sim `FLEET_CAP` = BASE_FLEET + TIER_STEP * MAX_TIER). */
  fleetCap: z.number().int().positive(),
  /** Highest facility expansion tier (sim `MAX_TIER`). */
  maxTier: z.number().int().nonnegative(),
  /** Fleet size at tier 0 (sim `BASE_FLEET`). */
  baseFleet: z.number().int().positive(),
  /** Vehicles per tier step (sim `TIER_STEP`). */
  tierStep: z.number().int().positive(),
  /** Governor floor for `fleetRemove` (site `MIN_AUTONOMOUS_AGENTS`). */
  minAutonomousAgents: z.number().int().nonnegative().optional(),
  /** Governor ceiling for `fleetAdd` (site `MAX_AUTONOMOUS_AGENTS`). */
  maxAutonomousAgents: z.number().int().positive().optional(),
  /** Site-wide cap on open P0 orders for the `p0` Floor order (site `MAX_OPEN_P0_ON_FLOOR`). */
  maxOpenP0: z.number().int().positive().optional(),
  /** Live cones one player may own (site `MAX_CONES_PER_PLAYER`). */
  conesPerPlayer: z.number().int().positive().optional(),
  /** Cone lifetime in game-minutes before auto-expiry (site `CONE_EXPIRY_SEC`, 1 game-min = 1 real s). */
  coneTtlGameMin: z.number().int().positive().optional(),
  /** Max orders one `dispatch` may move (protocol `DISPATCH_MAX_COUNT`). */
  dispatchMaxCount: z.number().int().positive().optional(),
  /** `nlCommand` budget per player per real minute (armor `PLAYER_RATE_LIMIT_PER_MIN`). */
  nlPerMinute: z.number().int().positive().optional(),
  /** Feature flag for the Rack Height Fork-Lift Minigame (site `ENABLE_RACK_LIFT_MINIGAME`, default on). */
  rackLiftMinigame: z.boolean().optional(),
  /** Dispatcher's Call minigame enabled on this site (site `ENABLE_DISPATCHERS_CALL`, default on). */
  dispatchersCall: z.boolean().optional(),
});
export type SiteLimits = z.infer<typeof SiteLimitsSchema>;

/** Per-recipient Floor-order state (real server enforcement). All *InMs are REAL milliseconds until this player may issue it again; 0 = ready. */
export const FloorOrdersStatusSchema = z.object({
  rush: z.object({ readyInMs: z.number().int().nonnegative() }),
  p0: z.object({ open: z.number().int().nonnegative(), readyInMs: z.number().int().nonnegative() }),
  cones: z.object({ mine: z.array(z.string()) }), // "x,y" keys of cones THIS player owns
  dispatch: z.object({ readyInMs: z.number().int().nonnegative() }),
  fleet: z.object({
    addReadyInMs: z.number().int().nonnegative(),
    removable: z.number().int().nonnegative(),
  }), // removable = vehicles the governor would currently let fleetRemove take
  nl: z.object({
    left: z.number().int().nonnegative(),
    resetInMs: z.number().int().nonnegative(),
  }), // nlCommand budget (6/min)
});
export type FloorOrdersStatus = z.infer<typeof FloorOrdersStatusSchema>;

/** Wire order entry in `delta.orders` (backwards-compatible passthrough with typed cargo trait / freshness). */
export const OrderDeltaSchema = z
  .object({
    id: z.number().int().nonnegative(),
    sku: z.string().optional(),
    slot: SlotSchema.optional(),
    bay: z.string().optional(),
    p0: z.boolean().optional(),
    value: z.number().optional(),
    created: z.number().optional(),
    due: z.number().optional(),
    state: z.enum(['open', 'claimed', 'picked', 'done']).optional(),
    claimant: z.string().nullable().optional(),
    card: z.string().nullable().optional(),
    trait: CargoTraitSchema.optional(),
    freshness: z.number().min(0).max(1).optional(),
  })
  .passthrough();
export type OrderDelta = z.infer<typeof OrderDeltaSchema>;

/** Backwards-compatible world snapshot envelope validating typed world extensions such as `activeCrisis`, `bayWindows`, and Wave 2 mode state. */
export const WorldSnapshotDeltaSchema = z
  .object({
    activeCrisis: ActiveCrisisSchema.nullable().optional(),
    bayWindows: z.record(BayWindowSchema).nullable().optional(),
    coopWave: CoopWaveStateSchema.nullable().optional(),
    heatRoom: HeatRoomStateSchema.nullable().optional(),
    commanderSquad: CommanderSquadStateSchema.nullable().optional(),
  })
  .passthrough();
export type WorldSnapshotDelta = z.infer<typeof WorldSnapshotDeltaSchema>;

export const WelcomeMessageSchema = z.object({
  type: z.literal('welcome'),
  role: z.enum(['driver', 'spectator']).optional(),
  you: PlayerSessionInfoSchema,
  snapshot: WorldSnapshotDeltaSchema as unknown as z.ZodType<any, z.ZodTypeDef, any>,
  limits: SiteLimitsSchema.optional(),
  /** Recipient's own Floor-order state at join time. */
  floorOrders: FloorOrdersStatusSchema.optional(),
});
export type WelcomeMessage = z.infer<typeof WelcomeMessageSchema>;

// ---- Mirrors of @warehouse/sim stats types (kept structurally identical) ----

/** One Strategy Board row = sim `board(world)` output element (trailing 60 game-minutes). */
export const BoardRowSchema = z.object({
  strat: z.string(),
  vehicles: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  perHr: z.number(),
  onTimePct: z.number().nullable(),
  incidents: z.number().int().nonnegative(),
  kwhPerOrder: z.number().nullable(),
});
export type BoardRow = z.infer<typeof BoardRowSchema>;

/** sim `ValueSample` (sampled every 5 game-minutes). */
export const ValueSampleSchema = z.object({
  t: z.number(),
  you: z.number(),
  avg: z.number(),
  best: z.number(),
});
export type ValueSample = z.infer<typeof ValueSampleSchema>;

/** sim `DayHistoryEntry` (exported from the sim as `DayRecord`). */
export const DayRecordSchema = z
  .object({
    day: z.number(),
    shipped: z.number(),
    onTimePct: z.number().nullable(),
    incidents: z.number(),
    nearMisses: z.number(),
    lost: z.number(),
    damaged: z.number(),
    poaches: z.number(),
    per: z.record(
      z
        .object({
          shipped: z.number(),
          onTimePct: z.number().nullable(),
          incidents: z.number(),
          kwhPerOrder: z.number().nullable(),
        })
        .passthrough(),
    ),
    winner: z.string(),
    tuned: z.record(z.unknown()),
  })
  .passthrough();
export type DayRecord = z.infer<typeof DayRecordSchema>;

/** sim `HallEntry` (one per closed shift). */
export const HallEntrySchema = z.object({
  shift: z.string(),
  id: z.string(),
  strat: z.string(),
  human: z.boolean(),
  driver: z.string().nullable(),
  pts: z.number(),
  scored: z.number(),
  diff: z.string(),
});
export type HallEntry = z.infer<typeof HallEntrySchema>;

/**
 * Sparse traffic heat layer. `cells` are `[tileIndex, value]` with
 * `tileIndex = y * w + x` and `value` = raw sim heat (decayed vehicle-minutes
 * spent on the tile), rounded to 0.1; tiles below HEAT_MIN_VALUE are omitted.
 */
export const HeatLayerSchema = z.object({
  w: z.number().int().positive(),
  h: z.number().int().positive(),
  cells: z.array(z.tuple([z.number().int().nonnegative(), z.number().nonnegative()])),
});
export type HeatLayer = z.infer<typeof HeatLayerSchema>;

export const CompletedRunRecordSchema = z.object({
  id: z.string(),
  vehicleId: z.string(),
  /** The driver's publicId on the wire (never a raw clientId). */
  clientId: z.string().nullable(),
  driver: z.string(),
  baseName: z.string(),
  runNumber: z.number().int().positive(),
  type: z.enum([
    'reach',
    'counterbalance',
    'tug',
    'turret',
    'pallet_jack',
    'forklift',
    'agv',
  ]),
  runMode: RunModeSchema,
  pts: z.number(),
  shipped: z.number(),
  onTime: z.number(),
  incidents: z.number(),
  streak: z.number(),
  bestStreak: z.number(),
  comboBest: z.number(),
  speedyTrips: z.number(),
  fareTrips: z.number(),
  ppm: z.number(),
  startedAt: z.number(),
  endedAt: z.number(),
});

export const DeltaStatsSchema = z
  .object({
    totals: z.any().optional(),
    day: z.any().optional(),
    shift: z.any().optional(),
    shiftTime: z.number().optional(),
    rushUntil: z.number().optional(),
    /** sim `board(world)`, recomputed at most once per second. */
    board: z.array(BoardRowSchema).optional(),
    /** Value samples newer than the last one sent to THIS connection (append-only). */
    seriesAppend: z.array(ValueSampleSchema).optional(),
    /** Last 60 `world.history` entries, only when history changed since last sent to THIS connection. */
    history: z.array(DayRecordSchema).optional(),
    /** Full `world.hallOfFame`, only when changed since last sent to THIS connection. */
    hall: z.array(HallEntrySchema).optional(),
    /** Sparse heat, ~every 2 s, only to connections that sent `{type:'layers',traffic:true}`. */
    heat: HeatLayerSchema.optional(),
    /** Archived completed human runs in the current shift. */
    completedRuns: z.array(CompletedRunRecordSchema).optional(),
  })
  .passthrough();
export type DeltaStats = z.infer<typeof DeltaStatsSchema>;

/** Mirrors sim `Card['type']`. */
export const CARD_TYPES = [
  'route',
  'batch',
  'clean',
  'ontime',
  'quick',
  'charge',
  'overdrive',
  'long_reach',
  'eco_cell',
  'high_roller',
  'long_haul',
  'local_hero',
  'beat_planner',
  'poacher',
  'trailer_closer',
  'crazy_stop',
  'combo_king',
  'double_nothing',
  'rival_grudge',
  'ghost_hunter',
  'last_call',
] as const;

export const CardSchema = z
  .object({
    id: z.string(),
    type: z.enum(CARD_TYPES),
    zone: z.string().optional(),
    bay: z.string().optional(),
    goal: z.number(),
    progress: z.number(),
    status: z.enum(['offer', 'active', 'done', 'lost', 'expired']),
    starter: z.boolean().optional(),
    pts: z.number(),
    title: z.string(),
    desc: z.string(),
    modifiers: z.record(z.number()).optional(),
    /** 'wild' cards are rare gambles (at most one held); default 'common'. */
    rarity: z.enum(['common', 'wild']).optional(),
    /** Never dealt to AI agents. */
    humanOnly: z.boolean().optional(),
    /** Perk granted once the card is completed (status 'done'). */
    perk: z.record(z.number()).optional(),
    completedAt: z.number().optional(),
    /** Rival Grudge: game time the window closes. */
    until: z.number().optional(),
    /** Rival Grudge: rival id and both delivery counts when the window opened. */
    rivalBase: z.object({ rivalId: z.string(), self: z.number(), rival: z.number() }).optional(),
  })
  .passthrough();
export type Card = z.infer<typeof CardSchema>;

export const CardHandSchema = z
  .object({
    shift: z.number(),
    offer: z.array(CardSchema).nullable(),
    cards: z.array(CardSchema),
    ai: z.boolean().optional(),
    /** Max cards keepable from the current offer (1 on replacement draws). */
    pick: z.number().int().positive().optional(),
  })
  .passthrough();
export type CardHand = z.infer<typeof CardHandSchema>;

export const DeltaMessageSchema = z.object({
  type: z.literal('delta'),
  t: z.number(),
  vehicles: z.array(QuantisedVehicleDeltaSchema),
  orders: z.array(OrderDeltaSchema as unknown as z.ZodType<any, z.ZodTypeDef, OrderDelta>).optional(),
  hazards: z.array(z.any()).optional(),
  cones: z.array(z.string()).optional(),
  bays: z.array(z.any()).optional(),
  markers: z.array(z.any()).optional(),
  events: z.array(z.any()),
  stats: DeltaStatsSchema.optional(),
  votes: z.any().optional(),
  /** ONLY the recipient's own hand: `{ [recipientClientId]: CardHand }` (empty object when they hold none). */
  hands: z.record(CardHandSchema).optional(),
  /** ONLY the recipient's own Floor-order state; on full deltas, when changed (timers refreshed ≤ 1/s). */
  floorOrders: FloorOrdersStatusSchema.optional(),
  difficulty: z.any().optional(),
  tier: z.number().optional(),
  /** Active floor-wide crisis event (null when cleared). */
  activeCrisis: ActiveCrisisSchema.nullable().optional(),
  /** Timed dock bay windows (e.g. PHX-3 cleanroom airlock cycles) keyed by bay id. */
  bayWindows: z.record(BayWindowSchema).nullable().optional(),
  /** Active Co-Op Shift Quota Wave state (null when inactive). */
  coopWave: CoopWaveStateSchema.nullable().optional(),
  /** Active Synced Blitz Heat room state for this recipient (null when not in a heat). */
  heatRoom: HeatRoomStateSchema.nullable().optional(),
  /** Active Shift Commander squad state for this recipient (null when inactive). */
  commanderSquad: CommanderSquadStateSchema.nullable().optional(),
});
export type DeltaMessage = z.infer<typeof DeltaMessageSchema>;

export const AckMessageSchema = z.object({
  type: z.literal('ack'),
  seq: z.number().int().nonnegative(),
  t: z.number().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  vx: z.number().optional(),
  vy: z.number().optional(),
  angle: z.number().optional(),
  speedNow: z.number().optional(),
  sway: z.number().optional(),
  swayVel: z.number().optional(),
});
export type AckMessage = z.infer<typeof AckMessageSchema>;

export const PresenceEntrySchema = z.object({
  /** The player's publicId on the wire (never a raw clientId). */
  clientId: z.string().optional(),
  playerId: z.string().optional(),
  name: z.string().min(1),
  vid: z.string().nullable(),
  points: z.number().optional(),
  score: z.number().optional(),
  role: z.enum(['driver', 'spectator']).optional(),
  isBot: z.boolean().optional(),
});
export type PresenceEntry = z.infer<typeof PresenceEntrySchema>;

export const PresenceMessageSchema = z.object({
  type: z.literal('presence'),
  players: z.array(PresenceEntrySchema),
});
export type PresenceMessage = z.infer<typeof PresenceMessageSchema>;

export const BrainHealthMessageSchema = z.object({
  type: z.literal('brainHealth'),
  ok: z.boolean(),
  model: z.string().optional(),
  errors1m: z.number().nonnegative(),
  p50ms: z.number().nonnegative(),
  budgetLeftUsd: z.number(),
  armorBlocks1h: z.number().nonnegative().optional(),
});
export type BrainHealthMessage = z.infer<typeof BrainHealthMessageSchema>;

export const PhaseMessageSchema = z.object({
  type: z.literal('phase'),
  phase: PhaseSchema,
  resumesAt: z.number().optional(),
  reason: z.string().optional(),
});
export type PhaseMessage = z.infer<typeof PhaseMessageSchema>;

export const ErrorMessageSchema = z.object({
  type: z.literal('error'),
  code: z.string().min(1),
  message: z.string().min(1),
});
export type ErrorMessage = z.infer<typeof ErrorMessageSchema>;

/** Model Armor pipeline stages that can block a typed command (7-layer pipeline numbering). */
export const ARMOR_BLOCK_STAGES = ['sanitizeUserPrompt', 'sanitizeModelResponse'] as const;
export const ArmorBlockStageSchema = z.enum(ARMOR_BLOCK_STAGES);
export type ArmorBlockStage = z.infer<typeof ArmorBlockStageSchema>;

/**
 * Which armor layer blocked a typed command (`commandEcho.armor`), copied from the real
 * Model Armor verdict: `layer` is the pipeline layer number (2 = input screen, 6 = output screen),
 * `filter` the verdict filter (`pi_and_jailbreak`, `malicious_uri`, `rai`, `unknown`), and
 * `strikes` the server-side strike count for the sender after this block.
 */
export const CommandEchoArmorSchema = z.object({
  layer: z.number().int().min(1).max(7),
  stage: ArmorBlockStageSchema,
  filter: z.string().min(1).max(40),
  strikes: z.number().int().nonnegative().optional(),
  muted: z.boolean().optional(),
});
export type CommandEchoArmor = z.infer<typeof CommandEchoArmorSchema>;

export const CommandEchoMessageSchema = z.object({
  type: z.literal('commandEcho'),
  text: z.string(),
  parsed: z.any().optional(),
  executed: z.boolean().optional(),
  reason: z.string().optional(),
  status: z.enum(['executed', 'rejected']).optional(),
  summary: z.string().optional(),
  directive: AgentDirectiveSchema.optional(),
  /** Present only when Model Armor blocked the command (`reason: 'armor_blocked'`). */
  armor: CommandEchoArmorSchema.optional(),
});
export type CommandEchoMessage = z.infer<typeof CommandEchoMessageSchema>;

/**
 * A completed Gemini decision for an AI vehicle, broadcast to every socket by the site brain
 * scheduler. `agentId` is the numeric part of the vehicle id (`FL-03` → 3); `vid` is the full
 * vehicle id when the server includes it. `note` is the model's own ≤200-char reason.
 */
export const BrainDecisionMessageSchema = z.object({
  type: z.literal('brainDecision'),
  reqId: z.number().int().nonnegative(),
  agentId: z.number().int().nonnegative(),
  vid: z.string().min(1).optional(),
  kind: DecisionKindSchema,
  decision: z.record(z.unknown()),
  note: z.string(),
  latencyMs: z.number().nonnegative(),
  tokensIn: z.number().nonnegative(),
  tokensOut: z.number().nonnegative(),
  model: z.string(),
  /** Calibrated confidence (0..1) when evaluated via Decisions API (or hybrid chooser). */
  confidence: z.number().min(0).max(1).optional(),
  /** Calibrated per-option / per-level probabilities when returned by Decisions API. */
  probabilities: z.record(z.number().min(0).max(1)).optional(),
});
export type BrainDecisionMessage = z.infer<typeof BrainDecisionMessageSchema>;

export const RelocationOfferMessageSchema = z.object({
  type: z.literal('relocationOffer'),
  fromSite: SiteIdSchema,
  toSite: SiteIdSchema.optional(),
  targetSite: SiteIdSchema.optional(),
  targetDrivers: z.number().int().min(0).optional(),
  bonusPts: z.number().int().min(1),
  expiresAt: z.number(),
  reason: z.string(),
});
export type RelocationOfferMessage = z.infer<typeof RelocationOfferMessageSchema>;

export const RelocateShardMessageSchema = z.object({
  type: z.literal('relocateShard'),
  toSite: SiteIdSchema.optional(),
  siteId: SiteIdSchema.optional(),
  wsUrl: z.string(),
  ticket: z.string(),
  /** Ticket expiry (epoch ms), same as the signed ticket's `exp`. */
  expiresAt: z.number().int().nonnegative(),
  bonusPts: z.number().int().min(0),
});
export type RelocateShardMessage = z.infer<typeof RelocateShardMessageSchema>;

export const EvictionReasonSchema = z.enum([
  'run_complete',
  'idle_timeout',
  'session_lease_expired',
  'hard_cap_timeout',
  'zero_deliveries_timeout',
]);
export type EvictionReason = z.infer<typeof EvictionReasonSchema>;

export const RunEvictedMessageSchema = z.object({
  type: z.literal('runEvicted'),
  vid: z.union([z.string().min(1), z.number().int().nonnegative()]),
  reason: EvictionReasonSchema,
  pts: z.number().int(),
  shipped: z.number().int().nonnegative(),
  incidents: z.number().int().nonnegative(),
  bestStreak: z.number().int().nonnegative(),
  runMode: RunModeSchema,
});
export type RunEvictedMessage = z.infer<typeof RunEvictedMessageSchema>;

export const ServerMessageSchema = z.discriminatedUnion('type', [
  WelcomeMessageSchema,
  DeltaMessageSchema,
  AckMessageSchema,
  PresenceMessageSchema,
  BrainHealthMessageSchema,
  PhaseMessageSchema,
  ErrorMessageSchema,
  CommandEchoMessageSchema,
  A2uiScreenMessageSchema,
  RelocationOfferMessageSchema,
  RelocateShardMessageSchema,
  RunEvictedMessageSchema,
  BrainDecisionMessageSchema,
  DispatchersCallRevealMessageSchema,
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

export const SERVER_MESSAGE_TYPES = [
  'welcome',
  'delta',
  'ack',
  'presence',
  'brainHealth',
  'phase',
  'error',
  'commandEcho',
  'a2uiScreen',
  'relocationOffer',
  'relocateShard',
  'runEvicted',
  'brainDecision',
  'dispatchersCallReveal',
] as const;
