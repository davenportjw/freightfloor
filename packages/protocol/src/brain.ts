import { z } from 'zod';
import {
  DISPATCH_MODES,
  DISPATCH_PRIORITIES,
  DISPATCH_SOURCE_ZONES,
  DISPATCH_TARGET_BAYS,
  DispatchParamsSchema,
  ManagerOpSchema,
  type DecisionKind,
} from './constants.js';

// ============================================================================
// Brain Decision Schemas & Gemini responseSchema Definitions
// ============================================================================

export const ContractDecisionSchema = z.object({
  orderIds: z.array(z.string()),
  reason: z.string().min(1).max(200),
});
export type ContractDecision = z.infer<typeof ContractDecisionSchema>;

export const HAZARD_CHOICES = ['reroute', 'wait', 'push'] as const;
export const HazardChoiceSchema = z.enum(HAZARD_CHOICES);
export type HazardChoice = z.infer<typeof HazardChoiceSchema>;

export const HazardDecisionSchema = z.object({
  choice: HazardChoiceSchema,
  reason: z.string().min(1).max(200),
});
export type HazardDecision = z.infer<typeof HazardDecisionSchema>;

export const TacticsDecisionSchema = z.object({
  speed: z.number().min(0.5).max(1.5),
  buffer: z.number().int().min(1).max(4),
  respect: z.number().min(0).max(1),
  chargeAt: z.number().min(5).max(50),
  batch: z.number().int().min(1).max(2),
  note: z.string().min(1).max(200),
});
export type TacticsDecision = z.infer<typeof TacticsDecisionSchema>;

export const CardsDecisionSchema = z.object({
  keep: z.array(z.string()).min(1).max(3),
  reason: z.string().max(200).optional(),
});
export type CardsDecision = z.infer<typeof CardsDecisionSchema>;

export const BrainDecisionSchema = z.union([
  ContractDecisionSchema,
  HazardDecisionSchema,
  TacticsDecisionSchema,
  CardsDecisionSchema,
]);
export type BrainDecision = z.infer<typeof BrainDecisionSchema>;

export const NlOrderActionSchema = z
  .object({
    action: ManagerOpSchema,
    x: z.number().int().min(0).max(59).optional(),
    y: z.number().int().min(0).max(120).optional(),
    dispatch: DispatchParamsSchema.optional(),
    echo: z.string().optional(),
  })
  .strict()
  .refine((val) => val.action !== 'cone' || (typeof val.x === 'number' && typeof val.y === 'number'), {
    message: 'cone action requires integer x and y coordinates',
  });
export type NlOrderAction = z.infer<typeof NlOrderActionSchema>;

export const NlOrderClarifySchema = z
  .object({
    action: z.literal('clarify'),
    clarifyQuestion: z.string().min(1).max(200),
    dispatch: DispatchParamsSchema.optional(),
    echo: z.string().optional(),
  })
  .strict();
export type NlOrderClarify = z.infer<typeof NlOrderClarifySchema>;

export const NlOrderRefusalSchema = z
  .object({
    action: z.literal('refuse'),
    refuse: z.string().min(1),
    echo: z.string().optional(),
  })
  .strict();
export type NlOrderRefusal = z.infer<typeof NlOrderRefusalSchema>;

export const NlOrderSimpleRefusalSchema = z
  .object({
    refuse: z.string().min(1),
    reason: z.string().optional(),
  })
  .strict()
  .transform((v) => ({
    action: 'refuse' as const,
    refuse: v.refuse,
  }));

export const NlOrderParseSchema = z.union([
  NlOrderActionSchema,
  NlOrderClarifySchema,
  NlOrderRefusalSchema,
  NlOrderSimpleRefusalSchema,
]);
export type NlOrderParse = z.infer<typeof NlOrderParseSchema>;

export interface JsonSchemaObject {
  type: string;
  properties?: Record<string, unknown>;
  required?: string[];
  items?: Record<string, unknown>;
  enum?: readonly string[];
  description?: string;
}

/**
 * Vertex AI list price for `gemini-3.5-flash-lite` (USD per 1M tokens), used by the site's
 * daily budget ledger and the loadtest pilot budget. Sites can override via
 * `GEMINI_PRICE_INPUT_PER_M` / `GEMINI_PRICE_OUTPUT_PER_M` when Google changes pricing.
 */
export const GEMINI_FLASH_LITE_PRICE_PER_M_TOKENS = { input: 0.3, output: 2.5 } as const;

/**
 * Gemini Developer API list price for `gemini-decision-2` (USD per 1M tokens; 0 output tokens billed).
 */
export const GEMINI_DECISION_PRICE_PER_M_TOKENS = { input: 0.1, output: 0 } as const;
export const GEMINI_DECISION_2_PRICE_PER_M_TOKENS = GEMINI_DECISION_PRICE_PER_M_TOKENS;
/** @deprecated Use `GEMINI_DECISION_PRICE_PER_M_TOKENS` or `GEMINI_DECISION_2_PRICE_PER_M_TOKENS`. */
export const GEMINI_DECISION_1_PRICE_PER_M_TOKENS = GEMINI_DECISION_PRICE_PER_M_TOKENS;

/**
 * Compact JSON response schemas for Gemini structured outputs.
 * Free-text `reason`/`note` fields are intentionally omitted from the model schema
 * (saving both schema input tokens and 8.3x costlier output tokens); `parseAndMapDecision`
 * synthesizes factual UI/journal summaries from the chosen option metadata.
 */
export const GEMINI_RESPONSE_SCHEMAS: Record<DecisionKind, JsonSchemaObject> = {
  contract: {
    type: 'OBJECT',
    properties: {
      orderIds: { type: 'ARRAY', items: { type: 'STRING' }, minItems: 1, maxItems: 2 },
    },
    required: ['orderIds'],
  },
  hazard: {
    type: 'OBJECT',
    properties: {
      choice: { type: 'STRING', enum: HAZARD_CHOICES },
    },
    required: ['choice'],
  },
  tactics: {
    type: 'OBJECT',
    properties: {
      speed: { type: 'NUMBER' },
      buffer: { type: 'INTEGER' },
      respect: { type: 'NUMBER' },
      chargeAt: { type: 'NUMBER' },
      batch: { type: 'INTEGER' },
    },
    required: ['speed', 'buffer', 'respect', 'chargeAt', 'batch'],
  },
  cards: {
    type: 'OBJECT',
    properties: {
      keep: { type: 'ARRAY', items: { type: 'STRING' }, minItems: 1, maxItems: 2 },
    },
    required: ['keep'],
  },
};

export const NL_ORDER_RESPONSE_SCHEMA: JsonSchemaObject = {
  type: 'OBJECT',
  properties: {
    action: {
      type: 'STRING',
      enum: ['rush', 'p0', 'cone', 'fleetAdd', 'fleetRemove', 'dispatch', 'clarify', 'refuse'],
      description: 'Translated manager command, clarify (interactive A2UI screen), or refuse.',
    },
    x: {
      type: 'INTEGER',
      description: 'Tile X coordinate (0..59), required only when action is cone.',
    },
    y: {
      type: 'INTEGER',
      description: 'Tile Y coordinate (0..120), required only when action is cone.',
    },
    dispatch: {
      type: 'OBJECT',
      description: 'Zone-to-bay routing parameters when action is dispatch or clarify.',
      properties: {
        sourceZone: {
          type: 'STRING',
          enum: DISPATCH_SOURCE_ZONES,
          description: 'Source district or rack zone (haz, cold, bulk, high, general, any, A..Z).',
        },
        targetBay: {
          type: 'STRING',
          enum: DISPATCH_TARGET_BAYS,
          description: 'Destination bay (RET for Returns & QA, E1..E8, or auto).',
        },
        priority: {
          type: 'STRING',
          enum: DISPATCH_PRIORITIES,
          description: 'Order priority tier (p0, urgent, standard).',
        },
        count: {
          type: 'INTEGER',
          description: 'Number of pallets to route/spawn (1..8).',
        },
        mode: {
          type: 'STRING',
          enum: DISPATCH_MODES,
          description: 'Whether to reroute existing orders and/or spawn new ones.',
        },
      },
      required: ['sourceZone', 'targetBay'],
    },
    clarifyQuestion: {
      type: 'STRING',
      description: 'Interactive clarification prompt when action is clarify (<= 160 chars).',
    },
    echo: {
      type: 'STRING',
      description: 'Short human-readable summary of the parsed command (<= 120 chars).',
    },
    refuse: {
      type: 'STRING',
      description: 'Short explanation when action is refuse (<= 120 chars).',
    },
  },
  required: ['action'],
};

export const AGENT_COMMAND_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    refuse: {
      type: 'STRING',
      description: 'Set only if the request is out-of-scope, unsafe, or unintelligible.',
    },
    autopilot: {
      type: 'BOOLEAN',
      description:
        'True to engage/keep autonomous driving; false if the user explicitly asks to stop/park/manual.',
    },
    strategy: {
      type: 'STRING',
      enum: ['Sprinter', 'Batcher', 'Steady', 'Opportunist', 'Strategist'],
    },
    tactics: {
      type: 'OBJECT',
      properties: {
        speed: { type: 'NUMBER' },
        respect: { type: 'NUMBER' },
        buffer: { type: 'INTEGER' },
        chargeAt: { type: 'NUMBER' },
        batch: { type: 'INTEGER' },
        flatPath: { type: 'NUMBER' },
        preemptForP0: { type: 'BOOLEAN' },
        poach: { type: 'BOOLEAN' },
        note: { type: 'STRING' },
      },
    },
    focusZones: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description: 'Up to 6 single-letter warehouse zones (e.g. ["A", "C"]).',
    },
    focusBays: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description: 'Up to 12 shipping bays (e.g. ["B1", "B4", "E1", "RET"]).',
    },
    priority: {
      type: 'STRING',
      enum: ['normal', 'p0_first', 'transfers_first', 'nearest'],
    },
    immediateTask: {
      type: 'OBJECT',
      properties: {
        kind: { type: 'STRING', enum: ['auto', 'charge', 'zone', 'bay', 'order'] },
        target: { type: 'STRING' },
      },
      required: ['kind'],
    },
    summary: {
      type: 'STRING',
      description: 'Concise confirmation of what the forklift will do (max 120 chars).',
    },
  },
  required: ['summary'],
} as const;

export function schemaForDecisionKind(kind: DecisionKind): JsonSchemaObject {
  return GEMINI_RESPONSE_SCHEMAS[kind];
}
