import { z } from 'zod';
import {
  DISPATCH_MAX_COUNT,
  DispatchModeSchema,
  DispatchParamsSchema,
  DispatchPrioritySchema,
  DispatchSourceZoneSchema,
  DispatchTargetBaySchema,
  ManagerOpSchema,
} from './constants.js';

// ============================================================================
// A2UI Screen & Dispatcher's Call Minigame Schemas
// ============================================================================

export const A2uiTelemetryPillSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  value: z.string().min(1),
  tone: z.enum(['neutral', 'amber', 'red', 'green', 'blue', 'purple']).optional(),
});
export type A2uiTelemetryPill = z.infer<typeof A2uiTelemetryPillSchema>;

export const A2uiOptionChipSchema = z.object({
  value: z.string().min(1),
  label: z.string().min(1),
  badge: z.string().optional(),
});
export type A2uiOptionChip = z.infer<typeof A2uiOptionChipSchema>;

export const A2uiSelectorGroupSchema = z.object({
  field: z.enum(['sourceZone', 'targetBay', 'priority', 'count']),
  label: z.string().min(1),
  selected: z.string().min(1),
  options: z.array(A2uiOptionChipSchema).min(1),
});
export type A2uiSelectorGroup = z.infer<typeof A2uiSelectorGroupSchema>;

export const A2uiPresetButtonSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  desc: z.string().min(1),
  dispatch: DispatchParamsSchema.optional(),
  managerOp: ManagerOpSchema.optional(),
});
export type A2uiPresetButton = z.infer<typeof A2uiPresetButtonSchema>;

export const DISPATCHERS_CALL_SITUATIONS = [
  'spill',
  'p0_surge',
  'trailer_near_cap',
  'hazmat_backlog',
  'dock_backlog',
] as const;
export const DispatchersCallSituationSchema = z.enum(DISPATCHERS_CALL_SITUATIONS);

/** Full dispatch action of one Dispatcher's Call option (all fields resolved). */
export const DispatchersCallActionSchema = z.object({
  sourceZone: DispatchSourceZoneSchema,
  targetBay: DispatchTargetBaySchema,
  priority: DispatchPrioritySchema,
  count: z.number().int().min(1).max(DISPATCH_MAX_COUNT),
  mode: DispatchModeSchema,
});

/**
 * Dispatcher's Call minigame attached to an `a2uiScreen` (sent only to the driver it is
 * for). Pick with `a2uiAction { screenId: id, actionId: 'dc-opt-<idx>' }`; the server
 * executes its stored action for that option (client `dispatch` is ignored).
 */
export const DispatchersCallMinigameSchema = z.object({
  id: z.string().min(1),
  kind: z.literal('dispatchers_call'),
  /** Real ms the player has to pick, from receipt. */
  deadlineMs: z.number().int().positive(),
  /** Game time the sim times the pick out. */
  deadlineT: z.number(),
  situation: DispatchersCallSituationSchema,
  question: z.string().min(1).max(90),
  options: z
    .array(
      z.object({
        idx: z.number().int().nonnegative(),
        label: z.string().min(1).max(48),
        desc: z.string().min(1),
        action: DispatchersCallActionSchema,
      }),
    )
    .min(2)
    .max(3),
});
export type DispatchersCallMinigame = z.infer<typeof DispatchersCallMinigameSchema>;

export const A2uiScreenMessageSchema = z.object({
  type: z.literal('a2uiScreen'),
  screenId: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().min(1),
  rawText: z.string().optional(),
  clarifyQuestion: z.string().optional(),
  telemetry: z.array(A2uiTelemetryPillSchema),
  selectors: z.array(A2uiSelectorGroupSchema),
  presets: z.array(A2uiPresetButtonSchema),
  recommendedDispatch: DispatchParamsSchema,
  /**
   * Who pre-filled `recommendedDispatch`: `model` = Gemini proposed it, `heuristic` = keyword
   * match on the player's words. Absent = no AI attribution (e.g. a plain default).
   */
  recommendedSource: z.enum(['model', 'heuristic']).optional(),
  cooldownLeftMs: z.number().int().nonnegative().optional(),
  /** Present only on a Dispatcher's Call screen (render the minigame card, not the builder). */
  minigame: DispatchersCallMinigameSchema.optional(),
});
export type A2uiScreenMessage = z.infer<typeof A2uiScreenMessageSchema>;

/**
 * Dispatcher's Call reveal (after the pick, or on timeout): Gemini's hidden pick and
 * reason. The scored outcome arrives later as the `dispatchers_call_result` sim event.
 */
export const DispatchersCallRevealMessageSchema = z.object({
  type: z.literal('dispatchersCallReveal'),
  id: z.string().min(1),
  playerIdx: z.number().int().nonnegative().nullable(),
  geminiIdx: z.number().int().nonnegative(),
  geminiLabel: z.string().min(1),
  geminiReason: z.string().min(1).max(90),
  agreed: z.boolean(),
  timedOut: z.boolean(),
  summary: z.string().nullable(),
  orderIds: z.array(z.number().int()),
  evalUntil: z.number().nullable(),
});
export type DispatchersCallRevealMessage = z.infer<typeof DispatchersCallRevealMessageSchema>;
