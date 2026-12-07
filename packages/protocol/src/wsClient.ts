import { z } from 'zod';
import { DayKeySchema } from './calendar.js';
import {
  DifficultyLevelSchema,
  DispatchParamsSchema,
  ForkliftClassSchema,
  ManagerOpSchema,
  RunModeSchema,
} from './constants.js';
import { CosmeticLoadoutSchema } from './cosmetics.js';
import {
  CommanderTruckSpecSchema,
  CoopMutatorIdSchema,
  HeatRoomCodeSchema,
} from './modes.js';
import { SiteIdSchema } from './sites.js';

// ============================================================================
// Client -> Site WebSocket Schemas
// ============================================================================

export const HelloMessageSchema = z.object({
  type: z.literal('hello'),
  ticket: z.string().min(1),
});
export type HelloMessage = z.infer<typeof HelloMessageSchema>;

export const InputMessageSchema = z.object({
  type: z.literal('input'),
  up: z.boolean(),
  down: z.boolean(),
  left: z.boolean(),
  right: z.boolean(),
  boost: z.boolean().optional(),
  moveAngle: z.number().finite().nullable().optional(),
  seq: z.number().int().nonnegative(),
  dt: z.number().min(0).max(2).optional(),
});
export type InputMessage = z.infer<typeof InputMessageSchema>;

export const InteractMessageSchema = z.object({
  type: z.literal('interact'),
  forkHeight: z.number().finite().min(0).max(1).optional(),
});
export type InteractMessage = z.infer<typeof InteractMessageSchema>;

export const TakeWheelMessageSchema = z.object({
  type: z.literal('takeWheel'),
  vid: z.string().min(1),
});
export type TakeWheelMessage = z.infer<typeof TakeWheelMessageSchema>;

export const ReleaseMessageSchema = z.object({
  type: z.literal('release'),
});
export type ReleaseMessage = z.infer<typeof ReleaseMessageSchema>;

export const ManagerMessageSchema = z.object({
  type: z.literal('manager'),
  op: ManagerOpSchema,
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  dispatch: DispatchParamsSchema.optional(),
});
export type ManagerMessage = z.infer<typeof ManagerMessageSchema>;

export const A2uiActionMessageSchema = z.object({
  type: z.literal('a2uiAction'),
  screenId: z.string().min(1),
  actionId: z.string().min(1),
  dispatch: DispatchParamsSchema.optional(),
  managerOp: ManagerOpSchema.optional(),
});
export type A2uiActionMessage = z.infer<typeof A2uiActionMessageSchema>;

export const KeepCardsMessageSchema = z.object({
  type: z.literal('keepCards'),
  ids: z.array(z.string()),
});
export type KeepCardsMessage = z.infer<typeof KeepCardsMessageSchema>;

/**
 * Reserve one of the driver's current order options (`QuantisedVehicleDelta.fareOffer`).
 * Rate-limited by site governance; a rejected pick returns an `error` (`governance_limit` / `choose_order_failed`).
 */
export const ChooseOrderMessageSchema = z.object({
  type: z.literal('chooseOrder'),
  orderId: z.number().int().nonnegative(),
});
export type ChooseOrderMessage = z.infer<typeof ChooseOrderMessageSchema>;

export const VoteDifficultyMessageSchema = z.object({
  type: z.literal('voteDifficulty'),
  level: DifficultyLevelSchema,
});
export type VoteDifficultyMessage = z.infer<typeof VoteDifficultyMessageSchema>;

export const NlCommandMessageSchema = z.object({
  type: z.literal('nlCommand'),
  text: z.string(),
});
export type NlCommandMessage = z.infer<typeof NlCommandMessageSchema>;

export const VehicleIdSchema = z.string().min(1).max(32);
export type VehicleId = z.infer<typeof VehicleIdSchema>;

export const AgentPrioritySchema = z.enum([
  'balanced',
  'normal',
  'p0_first',
  'high_value',
  'nearest',
  'transfers',
  'transfers_first',
  'zone_focus',
  'bay_focus',
]);
export type AgentPriority = z.infer<typeof AgentPrioritySchema>;

export const ImmediateTaskKindSchema = z.enum([
  'auto',
  'charge',
  'charge_now',
  'return_home',
  'deliver_cargo',
  'pick_p0',
  'pick_hazmat',
  'clear_spill',
  'zone',
  'bay',
  'order',
]);
export type ImmediateTaskKind = z.infer<typeof ImmediateTaskKindSchema>;

export const PartialVehicleTacticsSchema = z.object({
  speed: z.number().min(0.6).max(1.4).optional(),
  respect: z.number().min(0.3).max(1.0).optional(),
  buffer: z.number().int().min(1).max(4).optional(),
  chargeAt: z.number().min(8).max(40).optional(),
  batch: z.number().int().min(1).max(3).optional(),
  flatPath: z.union([z.number().min(0.4).max(1.5), z.boolean()]).optional(),
  preemptForP0: z.boolean().optional(),
  poach: z.boolean().optional(),
  note: z.string().max(120).optional(),
});
export type PartialVehicleTactics = z.infer<typeof PartialVehicleTacticsSchema>;

export const AgentDirectiveSchema = z.object({
  autopilot: z.boolean().optional(),
  strategy: z.enum(['Sprinter', 'Batcher', 'Steady', 'Opportunist', 'Strategist']).optional(),
  persona: z.enum(['Sprinter', 'Batcher', 'Steady', 'Opportunist', 'Strategist']).optional(),
  tactics: PartialVehicleTacticsSchema.optional(),
  focusZones: z.array(z.string().regex(/^[A-Z]$/)).max(6).optional(),
  focusBays: z.array(z.string().regex(/^(?:B\d+|E\d+|RET)$/)).max(12).optional(),
  preferredZone: z.string().regex(/^[A-Z]$/).optional(),
  preferredBay: z.string().regex(/^(?:B\d+|E\d+|RET)$/).optional(),
  preferredZones: z.array(z.string()).max(6).optional(),
  preferredBays: z.array(z.string()).max(12).optional(),
  avoidZones: z.array(z.string()).max(6).optional(),
  priority: AgentPrioritySchema.optional(),
  immediateTask: z
    .union([
      ImmediateTaskKindSchema,
      z.object({
        kind: ImmediateTaskKindSchema,
        target: z.string().max(24).optional(),
        orderId: z.number().int().nullable().optional(),
        zone: z.string().nullable().optional(),
        bay: z.string().nullable().optional(),
      }),
    ])
    .nullable()
    .optional(),
  summary: z.string().max(120).optional(),
  updatedAt: z.number().optional(),
});
export type AgentDirective = z.infer<typeof AgentDirectiveSchema>;

const AgentCommandBaseSchema = z.object({
  type: z.literal('agentCommand'),
  vid: VehicleIdSchema.optional(),
  text: z.string().min(1).max(200).optional(),
  mode: z.enum(['autopilot', 'manual']).optional(),
  directive: AgentDirectiveSchema.optional(),
});

export const AgentCommandMessageSchema = AgentCommandBaseSchema.refine(
  (m) => Boolean(m.text && m.text.trim().length > 0) || Boolean(m.directive) || Boolean(m.mode),
  {
    message: 'agentCommand requires text, directive, or mode',
  },
);
export type AgentCommandMessage = z.infer<typeof AgentCommandMessageSchema>;

export const TransferSiteMessageSchema = z.object({
  type: z.literal('transferSite'),
  siteId: SiteIdSchema,
});
export type TransferSiteMessage = z.infer<typeof TransferSiteMessageSchema>;

/**
 * Subscribe (`traffic: true`) or unsubscribe (`traffic: false`) this connection
 * from the sparse `stats.heat` traffic layer carried on full deltas.
 */
export const LayersMessageSchema = z.object({
  type: z.literal('layers'),
  traffic: z.boolean(),
});
export type LayersMessage = z.infer<typeof LayersMessageSchema>;

export const SetRunModeMessageSchema = z.object({
  type: z.literal('setRunMode'),
  mode: RunModeSchema,
});
export type SetRunModeMessage = z.infer<typeof SetRunModeMessageSchema>;

export const AcceptRelocationMessageSchema = z.object({
  type: z.literal('acceptRelocation'),
  toSite: SiteIdSchema.optional(),
  targetSite: SiteIdSchema.optional(),
});
export type AcceptRelocationMessage = z.infer<typeof AcceptRelocationMessageSchema>;

/** Per-connection Dispatcher's Call opt-in/out (client `?dispatch=` / localStorage override). */
export const DispatchersCallPrefMessageSchema = z.object({
  type: z.literal('dispatchersCallPref'),
  enabled: z.boolean(),
});
export type DispatchersCallPrefMessage = z.infer<typeof DispatchersCallPrefMessageSchema>;

export const SetChassisMessageSchema = z.object({
  type: z.literal('setChassis'),
  chassis: ForkliftClassSchema,
});
export type SetChassisMessage = z.infer<typeof SetChassisMessageSchema>;

export const SetCosmeticsMessageSchema = z.object({
  type: z.literal('setCosmetics'),
  cosmetics: CosmeticLoadoutSchema,
});
export type SetCosmeticsMessage = z.infer<typeof SetCosmeticsMessageSchema>;

export const HonkMessageSchema = z.object({
  type: z.literal('honk'),
});
export type HonkMessage = z.infer<typeof HonkMessageSchema>;

export const VoteCoopPerkMessageSchema = z.object({
  type: z.literal('voteCoopPerk'),
  mutator: CoopMutatorIdSchema,
});
export type VoteCoopPerkMessage = z.infer<typeof VoteCoopPerkMessageSchema>;

export const StartCoopWaveMessageSchema = z.object({
  type: z.literal('startCoopWave'),
});
export type StartCoopWaveMessage = z.infer<typeof StartCoopWaveMessageSchema>;

export const JoinHeatRoomMessageSchema = z.object({
  type: z.literal('joinHeatRoom'),
  roomCode: HeatRoomCodeSchema,
});
export type JoinHeatRoomMessage = z.infer<typeof JoinHeatRoomMessageSchema>;

export const LeaveHeatRoomMessageSchema = z.object({
  type: z.literal('leaveHeatRoom'),
});
export type LeaveHeatRoomMessage = z.infer<typeof LeaveHeatRoomMessageSchema>;

export const StartHeatRoomMessageSchema = z.object({
  type: z.literal('startHeatRoom'),
  roomCode: HeatRoomCodeSchema,
});
export type StartHeatRoomMessage = z.infer<typeof StartHeatRoomMessageSchema>;

export const StartCommanderRunMessageSchema = z.object({
  type: z.literal('startCommanderRun'),
  trucks: z.array(CommanderTruckSpecSchema).length(3),
});
export type StartCommanderRunMessage = z.infer<typeof StartCommanderRunMessageSchema>;

export const CommanderOrderMessageSchema = z.object({
  type: z.literal('commanderOrder'),
  vid: z.string().min(1),
  directive: AgentDirectiveSchema,
});
export type CommanderOrderMessage = z.infer<typeof CommanderOrderMessageSchema>;

export const SubmitDailyGhostMessageSchema = z.object({
  type: z.literal('submitDailyGhost'),
  dayKey: DayKeySchema,
  track: z.string().min(1).max(24000),
});
export type SubmitDailyGhostMessage = z.infer<typeof SubmitDailyGhostMessageSchema>;

export const ClientMessageSchema = z
  .discriminatedUnion('type', [
    HelloMessageSchema,
    InputMessageSchema,
    InteractMessageSchema,
    TakeWheelMessageSchema,
    ReleaseMessageSchema,
    ManagerMessageSchema,
    KeepCardsMessageSchema,
    ChooseOrderMessageSchema,
    VoteDifficultyMessageSchema,
    NlCommandMessageSchema,
    AgentCommandBaseSchema,
    TransferSiteMessageSchema,
    LayersMessageSchema,
    A2uiActionMessageSchema,
    SetRunModeMessageSchema,
    AcceptRelocationMessageSchema,
    DispatchersCallPrefMessageSchema,
    SetChassisMessageSchema,
    SetCosmeticsMessageSchema,
    HonkMessageSchema,
    VoteCoopPerkMessageSchema,
    StartCoopWaveMessageSchema,
    JoinHeatRoomMessageSchema,
    LeaveHeatRoomMessageSchema,
    StartHeatRoomMessageSchema,
    StartCommanderRunMessageSchema,
    CommanderOrderMessageSchema,
    SubmitDailyGhostMessageSchema,
  ])
  .superRefine((m, ctx) => {
    if (
      m.type === 'agentCommand' &&
      !(Boolean(m.text && m.text.trim().length > 0) || Boolean(m.directive) || Boolean(m.mode))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'agentCommand requires text, directive, or mode',
      });
    }
  });
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export const CLIENT_MESSAGE_TYPES = [
  'hello',
  'input',
  'interact',
  'takeWheel',
  'release',
  'manager',
  'keepCards',
  'chooseOrder',
  'voteDifficulty',
  'nlCommand',
  'agentCommand',
  'transferSite',
  'layers',
  'a2uiAction',
  'setRunMode',
  'acceptRelocation',
  'dispatchersCallPref',
  'setChassis',
  'setCosmetics',
  'honk',
  'voteCoopPerk',
  'startCoopWave',
  'joinHeatRoom',
  'leaveHeatRoom',
  'startHeatRoom',
  'startCommanderRun',
  'commanderOrder',
  'submitDailyGhost',
] as const;
