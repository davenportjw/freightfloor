/**
 * WebMCP (https://webmachinelearning.github.io/webmcp/): exposes both read-only
 * network/rules/session tools and interactive gameplay controls to in-browser AI
 * agents via `document.modelContext` (falling back to `navigator.modelContext`).
 *
 * Interactive tools delegate strictly to an attached `WebMcpActionBridge` wired
 * by the live client session; when no bridge is attached or the player is not
 * connected, interactive tools return explicit error results and never fabricate
 * success. No-op in browsers without `modelContext`.
 */
import {
  AgentDirectiveSchema,
  AgentPrioritySchema,
  COMMANDER_STRATEGIES,
  CommanderTruckSpecSchema,
  COOP_MUTATOR_IDS,
  CoopMutatorIdSchema,
  FORKLIFT_CLASSES,
  ForkliftClassSchema,
  ImmediateTaskKindSchema,
  RUN_MODES,
  RunModeSchema,
  VehicleIdSchema,
  type ActiveCrisis,
  type AgentDirective,
  type CommanderSquadState,
  type CommanderTruckSpec,
  type CoopMutatorId,
  type CoopWaveState,
  type ForkliftClass,
  type HeatRoomState,
  type RunMode,
  type SiteId,
} from '@warehouse/protocol';
import { z } from 'zod';
import { fetchDaily, fetchNetwork } from './net.js';

export interface WebMcpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface WebMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  execute: (input: Record<string, unknown>) => Promise<WebMcpToolResult>;
}

export interface ModelContext {
  registerTool(tool: WebMcpTool, options?: { signal?: AbortSignal }): Promise<void> | void;
}

export type WebMcpActionResult<T extends Record<string, unknown> = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

export interface WebMcpVehicleSummary {
  id: string;
  chassis?: ForkliftClass;
  x: number;
  y: number;
  battery: number;
  cargoCount: number;
  score: number;
  runScore: number;
  combo: number;
  streak: number;
  autopilot: boolean;
  runMode?: RunMode;
  runTimeLeftSec?: number | null;
}

export interface WebMcpFareOptionSummary {
  orderId: number;
  value: number;
  bay: string;
  par?: number;
  priority?: number;
  farClass?: string;
}

export interface WebMcpSessionState {
  connected: boolean;
  siteId?: SiteId | null;
  callsign?: string | null;
  role?: 'driver' | 'spectator' | string | null;
  hudMode?: 'driving' | 'floor';
  runMode?: RunMode;
  chassis?: ForkliftClass;
  driving?: boolean;
  vehicle?: WebMcpVehicleSummary | null;
  fareOffer?: WebMcpFareOptionSummary[];
  activeCrisis?: ActiveCrisis | null;
  coopWave?: CoopWaveState | null;
  heatRoom?: HeatRoomState | null;
  commanderSquad?: CommanderSquadState | null;
}

/**
 * Narrow runtime bridge connecting WebMCP tools to the active browser client
 * session (`ClientStore` + `Actions` in `apps/client/src/main.ts`).
 */
export interface WebMcpActionBridge {
  getSessionState(): WebMcpSessionState | Promise<WebMcpSessionState>;
  switchGameMode(mode: RunMode): WebMcpActionResult | Promise<WebMcpActionResult>;
  chooseOrder(orderId: number): WebMcpActionResult | Promise<WebMcpActionResult>;
  toggleCopilot(enabled?: boolean): WebMcpActionResult<{ enabled?: boolean }> | Promise<WebMcpActionResult<{ enabled?: boolean }>>;
  setChassis(chassis: ForkliftClass): WebMcpActionResult | Promise<WebMcpActionResult>;
  startCoopWave(): WebMcpActionResult | Promise<WebMcpActionResult>;
  voteCoopPerk(mutator: CoopMutatorId): WebMcpActionResult | Promise<WebMcpActionResult>;
  startCommanderRun(trucks: CommanderTruckSpec[]): WebMcpActionResult | Promise<WebMcpActionResult>;
  commandSquadTruck(vid: string, directive: AgentDirective): WebMcpActionResult | Promise<WebMcpActionResult>;
  honk(): WebMcpActionResult | Promise<WebMcpActionResult>;
}

export const HOW_TO_PLAY = [
  'Freight Floor: drive a forklift on a shared multiplayer warehouse floor against Gemini-driven AI rivals.',
  'Game Modes (6 modes + Free Range & Floor):',
  '- 3-Min Blitz (default): 3-minute high-score shift (clock starts on first move) with 3-act pacing and mid-shift floor crises.',
  '- Daily Shift + Ghosts: shared UTC daily modifier and seeded card deal; race #1 and My Best 5 Hz ghosts (O cycles ghosts).',
  '- Co-Op Waves: team up with drivers on the shard to clear escalating pallet quotas and vote on intermission perks (1/2/3).',
  '- Blitz Heats: synchronized 3-minute PvP races (scheduled every 4 min UTC or private ?room=XXXX lobbies).',
  '- 36 Multi-Site Floor Trials (/trials.html): solo precision puzzles across DEN-1, SLC-2, PHX-3, and ABQ-4, with Platinum medals (<=0.85x par, 0 strikes), Weekly Featured Trial, and ff-t1_ share codes.',
  '- Shift Commander: 5-minute tactical mode commanding a 3-truck autonomous AI squad from Floor view.',
  '- Free Range (ranked by PPM and on-time %) & Floor mode (spectate and issue floor orders to the AI fleet).',
  'Forklift Classes (3): Counterbalance (balanced all-rounder), Reach Truck (tight drift & wide rack-lift windows), Speedster (fast sprint & rapid charging).',
  'Cameras & HUD: Isometric (Fixed Floor with Arcade Iso Steering option, or Forklift Up via R), Chase Cam (K), First-Person Cab View (P), and Arcade / Dispatch HUD styles (V).',
  'Rack Lift (default ON): hold E at L2/L3 rack shelves to match the green target band for Perfect Lift / Slide & Snatch bonuses; quick-tap E (<140 ms) for an instant grab.',
  'Mastery Wardrobe (U) & Horns (X): unlock 18 server-authoritative liveries, operator hats, beacons, and horns through real gameplay milestones.',
  'Contract cards: each run deals 3 goal cards; completed cards grant perks such as speed, reach, or battery efficiency.',
  'Controls: WASD / arrows drive, E pick up/drop/charge, Shift / Space boost, Q / F order choice, C Co-Pilot, K Chase Cam, P Cab View, R rotate floor, X honk, O Daily ghosts, U Wardrobe, Tab standings, ? help.',
  'Sites: Denver (den-1), Salt Lake City (slc-2), Phoenix (phx-3), Albuquerque (abq-4).',
].join('\n');

const EmptyInputSchema = z.object({}).strict();
const SwitchGameModeInputSchema = z.object({ mode: RunModeSchema }).strict();
const ChooseOrderInputSchema = z.object({ orderId: z.number().int().nonnegative() }).strict();
const ToggleCopilotInputSchema = z.object({ enabled: z.boolean().optional() }).strict();
const SetChassisInputSchema = z.object({ chassis: ForkliftClassSchema }).strict();
const VoteCoopPerkInputSchema = z.object({ mutator: CoopMutatorIdSchema }).strict();
const StartCommanderRunInputSchema = z
  .object({
    trucks: z.array(CommanderTruckSpecSchema.strict()).length(3),
  })
  .strict();
const CommandSquadTruckInputSchema = z
  .object({
    vid: VehicleIdSchema,
    directive: AgentDirectiveSchema.refine((d) => Object.keys(d).length > 0, {
      message:
        'directive must include at least one field (e.g. strategy, priority, focusZones, focusBays, immediateTask, or tactics)',
    }),
  })
  .strict();

let activeBridge: WebMcpActionBridge | null = null;

/** Attach or detach the live browser session bridge used by WebMCP tools. */
export function setWebMcpActionBridge(bridge: WebMcpActionBridge | null): void {
  activeBridge = bridge;
}

/** Return the currently attached WebMCP action bridge, if any. */
export function getWebMcpActionBridge(): WebMcpActionBridge | null {
  return activeBridge;
}

function modelContext(): ModelContext | null {
  const doc = typeof document !== 'undefined' ? (document as Document & { modelContext?: ModelContext }) : null;
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { modelContext?: ModelContext }) : null;
  return doc?.modelContext ?? nav?.modelContext ?? null;
}

const text = (value: unknown): WebMcpToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
});

const errorResult = (message: string): WebMcpToolResult => ({
  content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }],
  isError: true,
});

function formatZodError(err: z.ZodError): string {
  return err.issues
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

function validateInput<T>(schema: z.ZodType<T>, raw: unknown, allowUndefined = false): { ok: true; data: T } | { ok: false; error: string } {
  const candidate = raw === undefined && allowUndefined ? {} : raw;
  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, error: `Invalid arguments: ${formatZodError(parsed.error)}` };
  }
  return { ok: true, data: parsed.data };
}

async function runBridgeAction(
  getBridge: () => WebMcpActionBridge | null,
  invoke: (bridge: WebMcpActionBridge) => WebMcpActionResult | Promise<WebMcpActionResult>,
): Promise<WebMcpToolResult> {
  const bridge = getBridge();
  if (!bridge) {
    return errorResult('Freight Floor browser session bridge is not attached; open a live game session first.');
  }
  try {
    const session = await bridge.getSessionState();
    if (!session || !session.connected) {
      return errorResult('Not connected to a Freight Floor warehouse shard; wait for the live session to connect.');
    }
    const result = await invoke(bridge);
    if (!result || typeof result !== 'object' || result.ok !== true) {
      const msg =
        result && typeof result === 'object' && 'error' in result && typeof result.error === 'string' && result.error.trim()
          ? result.error
          : 'Action could not be completed in the current session state.';
      return errorResult(msg);
    }
    return text(result);
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}

export function webMcpTools(bridge?: WebMcpActionBridge): WebMcpTool[] {
  const getBridge = (): WebMcpActionBridge | null => (bridge !== undefined ? bridge : activeBridge);

  return [
    // ---- Read-only tools ---------------------------------------------------
    {
      name: 'get_warehouse_network',
      description:
        'Live Freight Floor status: each regional warehouse site (state, drivers, spectators, capacity, pallets shipped), the top-10 human leaderboard, and the seat queue size.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const res = await fetchNetwork();
        if (!res.ok) throw new Error(res.error);
        return text(res.data);
      },
    },
    {
      name: 'get_daily_shift_leaderboard',
      description:
        "Today's Freight Floor Daily Shift (UTC day): number, modifier, reset time, entry count, and ranked top scores.",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const res = await fetchDaily();
        if (!res.ok) throw new Error(res.error);
        return text(res.data);
      },
    },
    {
      name: 'get_how_to_play',
      description:
        'How Freight Floor is played: all 6 game modes, 3 forklift classes, Chase/Cab cameras, Rack Lift, Mastery Wardrobe, contract cards, keyboard controls, and regional sites.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => text(HOW_TO_PLAY),
    },
    {
      name: 'get_live_session_state',
      description:
        'Compact snapshot of the current browser Freight Floor session (connection status, site, callsign, mode, chassis, own vehicle telemetry, fare offers, active crisis, Co-Op wave, Heat room, and Shift Commander squad). Returns { connected: false } when no live session bridge is attached.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute: async () => {
        const current = getBridge();
        if (!current) return text({ connected: false });
        try {
          const state = await current.getSessionState();
          return text(state ?? { connected: false });
        } catch (err) {
          return errorResult(err instanceof Error ? err.message : String(err));
        }
      },
    },

    // ---- Interactive gameplay tools ----------------------------------------
    {
      name: 'switch_game_mode',
      description:
        'Switch the active Freight Floor run mode (blitz, daily, freerange, coop, heat, or commander).',
      inputSchema: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: [...RUN_MODES],
            description: 'Target warehouse run mode.',
          },
        },
        required: ['mode'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(SwitchGameModeInputSchema, input);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.switchGameMode(parsed.data.mode));
      },
    },
    {
      name: 'choose_order',
      description: 'Reserve one of the order IDs from your current order-choice fare offer.',
      inputSchema: {
        type: 'object',
        properties: {
          orderId: {
            type: 'integer',
            minimum: 0,
            description: 'Numeric order ID to reserve.',
          },
        },
        required: ['orderId'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(ChooseOrderInputSchema, input);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.chooseOrder(parsed.data.orderId));
      },
    },
    {
      name: 'toggle_copilot',
      description:
        'Enable, disable, or toggle the forklift Co-Pilot autopilot on your active vehicle.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: {
            type: 'boolean',
            description: 'Explicit target state (true = Co-Pilot ON, false = manual). Omit to toggle.',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(ToggleCopilotInputSchema, input, true);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.toggleCopilot(parsed.data.enabled));
      },
    },
    {
      name: 'set_chassis',
      description:
        'Select your forklift class: counterbalance (balanced), reach (tight drift & wide lift windows), or speedster (fast sprint & rapid charging).',
      inputSchema: {
        type: 'object',
        properties: {
          chassis: {
            type: 'string',
            enum: [...FORKLIFT_CLASSES],
            description: 'Forklift chassis class.',
          },
        },
        required: ['chassis'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(SetChassisInputSchema, input);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.setChassis(parsed.data.chassis));
      },
    },
    {
      name: 'start_coop_wave',
      description: 'Start or join the active Co-Op Shift Quota Wave on the current warehouse shard.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(EmptyInputSchema, input, true);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.startCoopWave());
      },
    },
    {
      name: 'vote_coop_perk',
      description: 'Cast your vote for a Co-Op wave mutator perk during wave intermission.',
      inputSchema: {
        type: 'object',
        properties: {
          mutator: {
            type: 'string',
            enum: [...COOP_MUTATOR_IDS],
            description: 'Co-Op wave mutator ID to vote for.',
          },
        },
        required: ['mutator'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(VoteCoopPerkInputSchema, input);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.voteCoopPerk(parsed.data.mutator));
      },
    },
    {
      name: 'start_commander_run',
      description:
        'Launch a 5-minute Shift Commander run with a 3-truck autonomous AI squad specification.',
      inputSchema: {
        type: 'object',
        properties: {
          trucks: {
            type: 'array',
            minItems: 3,
            maxItems: 3,
            description: 'Exactly 3 truck specs (chassis, strategy, optional focusZone/focusBay).',
            items: {
              type: 'object',
              properties: {
                chassis: { type: 'string', enum: [...FORKLIFT_CLASSES] },
                strategy: { type: 'string', enum: [...COMMANDER_STRATEGIES] },
                focusZone: { type: 'string', maxLength: 16 },
                focusBay: { type: 'string', maxLength: 16 },
              },
              required: ['chassis', 'strategy'],
              additionalProperties: false,
            },
          },
        },
        required: ['trucks'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(StartCommanderRunInputSchema, input);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.startCommanderRun(parsed.data.trucks));
      },
    },
    {
      name: 'command_squad_truck',
      description:
        'Send a live tactical AgentDirective to one of your Shift Commander squad trucks.',
      inputSchema: {
        type: 'object',
        properties: {
          vid: {
            type: 'string',
            minLength: 1,
            maxLength: 32,
            description: 'Squad truck vehicle ID (e.g. CMD-1).',
          },
          directive: {
            type: 'object',
            description: 'Structured directive for the squad truck.',
            properties: {
              strategy: { type: 'string', enum: [...COMMANDER_STRATEGIES] },
              persona: { type: 'string', enum: [...COMMANDER_STRATEGIES] },
              priority: { type: 'string', enum: [...AgentPrioritySchema.options] },
              focusZones: { type: 'array', items: { type: 'string', pattern: '^[A-Z]$' }, maxItems: 6 },
              focusBays: {
                type: 'array',
                items: { type: 'string', pattern: '^(?:B\\d+|E\\d+|RET)$' },
                maxItems: 12,
              },
              preferredZone: { type: 'string', pattern: '^[A-Z]$' },
              preferredBay: { type: 'string', pattern: '^(?:B\\d+|E\\d+|RET)$' },
              immediateTask: {
                oneOf: [
                  { type: 'string', enum: [...ImmediateTaskKindSchema.options] },
                  {
                    type: 'object',
                    properties: {
                      kind: { type: 'string', enum: [...ImmediateTaskKindSchema.options] },
                      target: { type: 'string', maxLength: 24 },
                      orderId: { type: ['integer', 'null'] },
                      zone: { type: ['string', 'null'] },
                      bay: { type: ['string', 'null'] },
                    },
                    required: ['kind'],
                  },
                  { type: 'null' },
                ],
              },
              tactics: {
                type: 'object',
                properties: {
                  speed: { type: 'number', minimum: 0.6, maximum: 1.4 },
                  respect: { type: 'number', minimum: 0.3, maximum: 1.0 },
                  buffer: { type: 'integer', minimum: 1, maximum: 4 },
                  chargeAt: { type: 'number', minimum: 8, maximum: 40 },
                  batch: { type: 'integer', minimum: 1, maximum: 3 },
                  flatPath: { type: ['number', 'boolean'] },
                  preemptForP0: { type: 'boolean' },
                  poach: { type: 'boolean' },
                  note: { type: 'string', maxLength: 120 },
                },
              },
              summary: { type: 'string', maxLength: 120 },
            },
          },
        },
        required: ['vid', 'directive'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(CommandSquadTruckInputSchema, input);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.commandSquadTruck(parsed.data.vid, parsed.data.directive));
      },
    },
    {
      name: 'honk',
      description: 'Honk your equipped forklift horn while driving on the warehouse floor.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: false },
      execute: async (input) => {
        const parsed = validateInput(EmptyInputSchema, input, true);
        if (!parsed.ok) return errorResult(parsed.error);
        return runBridgeAction(getBridge, (b) => b.honk());
      },
    },
  ];
}

/**
 * Registers the WebMCP tools if the browser supports `modelContext`.
 * Backwards-compatible when called with 0 args; an optional `WebMcpActionBridge`
 * may be supplied immediately or attached later via `setWebMcpActionBridge()`.
 * Returns the AbortController that unregisters all registered tools.
 */
export function registerWebMcpTools(bridge?: WebMcpActionBridge): AbortController | null {
  if (bridge !== undefined) {
    activeBridge = bridge;
  }
  const ctx = modelContext();
  if (!ctx) return null;
  const controller = new AbortController();
  for (const tool of webMcpTools()) {
    try {
      void Promise.resolve(ctx.registerTool(tool, { signal: controller.signal })).catch((err: unknown) => {
        console.warn(`[webmcp] registerTool(${tool.name}) failed`, err);
      });
    } catch (err) {
      console.warn(`[webmcp] registerTool(${tool.name}) failed`, err);
    }
  }
  return controller;
}
