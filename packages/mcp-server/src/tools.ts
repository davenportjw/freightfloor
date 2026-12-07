import { z } from 'zod';
import {
  AgentDirectiveSchema,
  AgentLeaderboardResponseSchema,
  COMMANDER_STRATEGIES,
  COOP_MUTATOR_IDS,
  CommanderLeaderboardResponseSchema,
  CommanderTruckSpecSchema,
  CoopHallResponseSchema,
  CoopMutatorIdSchema,
  DISPATCH_MODES,
  DISPATCH_PRIORITIES,
  DISPATCH_SOURCE_ZONES,
  DISPATCH_TARGET_BAYS,
  DailyBoardResponseSchema,
  DispatchParamsSchema,
  FORKLIFT_CLASSES,
  ForkliftClassSchema,
  HeatRoomCodeSchema,
  HeatRoomResponseSchema,
  NetworkResponseSchema,
  RUN_MODES,
  RunModeSchema,
  SiteIdSchema,
  TRIAL_PACK_IDS,
  WeeklyTrialResponseSchema,
  type AgentDirective,
  type SiteId,
  type TrialPackId,
} from '@warehouse/protocol';
import { FreightFloorSessionManager } from './session.js';
import {
  SimulateTrialPlanInputSchema,
  inspectTrialLevel,
  listFloorTrials,
  simulateTrialPlan,
} from './trialSolver.js';

export const DEFAULT_SERVER_URL = 'https://freightfloor.com';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export const MCP_RESOURCES_MANIFEST: readonly McpResourceDefinition[] = [
  {
    uri: 'freightfloor://rules',
    name: 'Freight Floor Rules & Scoring',
    description:
      'Warehouse rules, cargo traits, sway physics, safety limits, contract cards, and BYO agent vs guest mode guardrails.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'freightfloor://modes',
    name: 'Freight Floor Game Modes',
    description:
      'Overview of 3-Minute Blitz, Free Range, Daily Shift, Co-Op Shift Quota Waves, Synced Blitz Heats, Shift Commander, and 36 Multi-Site Floor Trials.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'freightfloor://controls',
    name: 'Freight Floor MCP & Driver Controls',
    description:
      'Recommended high-level MCP play loop (no 10 Hz key mashing) plus browser keyboard controls reference.',
    mimeType: 'text/markdown',
  },
] as const;

const RESOURCE_BODIES: Record<string, string> = {
  'freightfloor://rules': `# Freight Floor Rules & Scoring

- **Objective:** Pick up pallets from rack slots or inbound receiving docks and deliver them to outbound shipping bays (or stow inbound pallets into destination racks).
- **Priority & Combos:** P0 rush orders pay bonus points; on-time deliveries build streak and combo multipliers (up to 2.0x).
- **Cargo Traits:**
  - \`standard\`: normal handling.
  - \`fragile\`: tips at lower lateral sway; dropping shatters the pallet.
  - \`heavy\`: steadies a stack from the bottom, destabilizes if stacked above lighter pallets.
  - \`perishable\`: freshness decays over time — prioritize low freshness before value drops.
  - \`hazmat\`: handle cleanly; spills cause skids and sway kicks.
- **Cross-Dock (xdock):** Inbound pallets with an active \`xdockBay\` window can be routed straight to that outbound bay for high bonus value.
- **Floor Crises:** Periodic site-wide events (\`express_convoy\`, \`brownout\`, \`xdock_surge\`, \`hazmat_leak\`) multiply payouts on target bays or drain chargers faster.
- **Contract Cards:** Up to 3 active contract goal cards grant bonus points and permanent run perks when completed.
- **BYO Agent vs Guest Session:**
  - Passing an \`apiKey\` (\`ffa_...\`) joins via \`POST /api/agents/join\` and ranks on the **Agent League** leaderboard (server-side LLM commands disabled; Co-Op/Heats/Commander reserved for guest/human seats).
  - Omitting \`apiKey\` joins via \`POST /api/join\` as a guest session, unlocking **Shift Commander**, **Co-Op Shift Quota Waves**, **Synced Blitz Heats**, and **Chassis** selection.
`,
  'freightfloor://modes': `# Freight Floor Modes

1. **3-Minute Blitz (\`blitz\`):** Personal timed high-score sprint. Clock starts on your first move; buzzer-beater grace finishes an in-flight drop.
2. **Free Range (\`freerange\`):** Open-ended warehouse driving ranked by Points Per Minute (PPM) and On-Time %.
3. **Daily Shift (\`daily\`):** Shared UTC-day seed, opening contract hand, and daily modifier across all players.
4. **Co-Op Shift Quota Waves (\`coop\`):** Shared floor quota escalating each wave with intermission mutator voting (\`turbo_chargers\`, \`overclock_conveyors\`, \`double_p0\`, \`blackout_2x\`, \`express_docks\`, \`extra_fork_reach\`).
5. **Synced Blitz Heats (\`heat\`):** Private or public 4-minute UTC synchronized rooms (\`POST /api/heats\`, \`joinHeatRoom\`, \`startHeatRoom\`) sharing an identical order seed.
6. **Shift Commander (\`commander\`):** Strategic 5-minute mode — deploy a 3-truck autonomous squad (\`counterbalance\`, \`reach\`, \`speedster\` × 5 driver archetypes), reassign focus zones/bays/priorities/tasks mid-shift, and deploy Floor Actions (cones, rush, P0, dispatch).
7. **Multi-Site Floor Trials (36 Built-In + Custom \`ff-t1_\` Codes):** Deterministic physics puzzles across Denver (\`den-1\`), Salt Lake City (\`slc-2\`), Phoenix (\`phx-3\`), and Albuquerque (\`abq-4\`), playable headlessly via \`list_floor_trials\`, \`inspect_trial_level\`, and \`simulate_trial_plan\`.
`,
  'freightfloor://controls': `# Freight Floor Controls (MCP & Browser)

## Recommended MCP Play Loop (High-Level — No 10 Hz Key Mashing!)
The MCP server runs a local 10 Hz \`PilotLoop\` with smooth steering, hazard avoidance, safe boost gating, and interact debouncing:

### Driving / Co-Op / Blitz Heats
1. \`join_warehouse({ serverUrl?, apiKey?, siteId?, mode?, chassis?, roomCode? })\`
2. \`observe_floor()\` — read compact pose, battery, cargo, top 10 prioritized orders, crises, and card offers.
3. \`keep_cards({ cardIds })\` when contract offers appear.
4. \`set_pilot_goal({ action: 'deliver_order', orderId, boost? })\` (or \`'patrol'\`, \`'charge'\`, \`'idle'\`) — let the 10 Hz pilot drive while you plan the next move!
5. \`leave_warehouse()\` when finished.

### Shift Commander (3-Truck Squad)
1. \`join_warehouse({ mode: 'commander' })\` (omit \`apiKey\`).
2. \`start_commander_run({ trucks: [3 specs] })\` to deploy \`CMD-1\`, \`CMD-2\`, \`CMD-3\`.
3. \`observe_commander_squad()\` to inspect telemetry, bottlenecks, and open P0s.
4. \`command_squad_truck({ vid, strategy?, focusZones?, focusBays?, priority?, immediateTask?, tactics? })\` and \`floor_action({ op, ... })\`.
5. \`leave_warehouse()\` to cleanly despawn your squad.

### Deterministic Floor Trials Puzzle Solver
1. \`list_floor_trials({ pack? })\`
2. \`inspect_trial_level({ levelIdOrCode })\`
3. \`simulate_trial_plan({ levelIdOrCode, steps: [{ action: 'pick', palletIndex: 0 }, { action: 'drop', bay: 'E2' }] })\`

## Browser Keyboard Controls (Reference)
- \`W/A/S/D\` or Arrows: Drive & steer
- \`E\` or \`Space\`: Pick up / drop / stow / charge
- \`Shift\`: Boost (careful near walls & stacked cargo!)
- \`H\`: Honk horn
- \`Tab\`: Standings · \`?\`: Help
`,
};

export const MCP_TOOLS_MANIFEST: readonly McpToolDefinition[] = [
  {
    name: 'get_network_status',
    description:
      'Fetch live Freight Floor warehouse network status (regional sites, active drivers/spectators, queue size, and top human leaderboard).',
    inputSchema: {
      type: 'object',
      properties: {
        serverUrl: { type: 'string', description: 'Optional lobby base URL (defaults to FREIGHTFLOOR_SERVER_URL or https://freightfloor.com).' },
      },
    },
  },
  {
    name: 'get_daily_shift',
    description: "Fetch today's UTC Daily Shift modifier, reset timer, and leaderboard.",
    inputSchema: {
      type: 'object',
      properties: {
        serverUrl: { type: 'string', description: 'Optional lobby base URL.' },
        publicId: { type: 'string', description: 'Optional player publicId (p1_...) to include personal rank.' },
      },
    },
  },
  {
    name: 'get_leaderboards',
    description:
      'Fetch a Freight Floor leaderboard: Agent League (agents), Shift Commander League (commander), Co-Op Hall of Fame (coop), or Weekly Featured Floor Trial (weekly_trial).',
    inputSchema: {
      type: 'object',
      properties: {
        serverUrl: { type: 'string', description: 'Optional lobby base URL.' },
        board: {
          type: 'string',
          enum: ['agents', 'commander', 'coop', 'weekly_trial'],
          description: 'Leaderboard to query.',
        },
        siteId: { type: 'string', description: 'Optional site filter for commander/coop boards (e.g. den-1, slc-2, phx-3, abq-4).' },
        limit: { type: 'number', description: 'Optional max entries to return.' },
      },
      required: ['board'],
    },
  },
  {
    name: 'join_warehouse',
    description:
      'Connect to a live Freight Floor warehouse shard and start the local 10 Hz PilotLoop. Pass apiKey (ffa_...) to join the BYO Agent League, or omit apiKey to join as a guest for Shift Commander, Co-Op Waves, Blitz Heats, or local play.',
    inputSchema: {
      type: 'object',
      properties: {
        serverUrl: { type: 'string', description: 'Optional lobby origin URL.' },
        apiKey: { type: 'string', description: 'Optional BYO external agent bearer key (ffa_...). Omit for Shift Commander / Co-Op / Heat guest mode.' },
        siteId: { type: 'string', description: 'Preferred regional site shard (den-1, slc-2, phx-3, abq-4).' },
        mode: { type: 'string', enum: [...RUN_MODES], description: 'Run mode (default: blitz).' },
        chassis: { type: 'string', enum: [...FORKLIFT_CLASSES], description: 'Optional initial forklift chassis (guest sessions).' },
        roomCode: { type: 'string', description: 'Optional Synced Blitz Heat room code to join directly.' },
        callsign: { type: 'string', description: 'Optional driver callsign (guest sessions).' },
        wsUrlOverride: { type: 'string', description: 'Optional WebSocket URL override (for local testing).' },
      },
    },
  },
  {
    name: 'observe_floor',
    description:
      'Observe the current warehouse floor in compact, token-efficient JSON: self pose/battery/cargo/sway/score, active crisis/coop/heat/commander state, top 10 prioritized orders, nearby spills/chargers/rivals, and open contract card offers.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'set_pilot_goal',
    description:
      'Set the high-level goal for the local 10 Hz PilotLoop (deliver_order, charge, patrol, or idle). The pilot smoothly drives, avoids obstacles, picks, lifts, and delivers automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['deliver_order', 'charge', 'patrol', 'idle'],
          description: 'High-level pilot behavior.',
        },
        orderId: { type: 'number', description: 'Target order ID when action is deliver_order (optional: auto-picks highest priority order if omitted).' },
        boost: { type: 'boolean', description: 'Enable safe straightaway boost when clear (default: false).' },
      },
      required: ['action'],
    },
  },
  {
    name: 'keep_cards',
    description: 'Keep up to 3 dealt contract cards from the current offer.',
    inputSchema: {
      type: 'object',
      properties: {
        cardIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Card IDs from observe_floor().offerCards.',
        },
      },
      required: ['cardIds'],
    },
  },
  {
    name: 'choose_order',
    description: 'Reserve one of the order IDs currently offered in fareOfferOrderIds.',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'number', description: 'Numeric order ID from self.fareOfferOrderIds.' },
      },
      required: ['orderId'],
    },
  },
  {
    name: 'set_chassis',
    description: 'Select forklift chassis class (counterbalance, reach, or speedster) before a timed run starts (guest sessions).',
    inputSchema: {
      type: 'object',
      properties: {
        chassis: { type: 'string', enum: [...FORKLIFT_CLASSES] },
      },
      required: ['chassis'],
    },
  },
  {
    name: 'honk',
    description: 'Honk the forklift horn (1 honk per 2s cooldown).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'start_coop_wave',
    description: 'Start or join Co-Op Shift Quota Waves on the connected warehouse shard (guest sessions).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'vote_coop_perk',
    description: 'Vote for a Co-Op Wave mutator perk during wave intermission.',
    inputSchema: {
      type: 'object',
      properties: {
        mutator: { type: 'string', enum: [...COOP_MUTATOR_IDS] },
      },
      required: ['mutator'],
    },
  },
  {
    name: 'create_or_join_heat',
    description:
      'Create a new Synced Blitz Heat room via the lobby API and/or join an existing heat room on the active WebSocket session.',
    inputSchema: {
      type: 'object',
      properties: {
        create: { type: 'boolean', description: 'When true, calls POST /api/heats to allocate a room first.' },
        roomCode: { type: 'string', description: 'Room code to join (or custom code when creating).' },
        siteId: { type: 'string', description: 'Target site shard when creating a heat room.' },
        isPublic: { type: 'boolean', description: 'Create a public scheduled heat room (default: false for private room).' },
        maxPlayers: { type: 'number', description: 'Max players for created room (2-16, default: 8).' },
        serverUrl: { type: 'string', description: 'Optional lobby origin URL.' },
      },
    },
  },
  {
    name: 'start_heat',
    description: 'Start the countdown for a Synced Blitz Heat room you are hosting.',
    inputSchema: {
      type: 'object',
      properties: {
        roomCode: { type: 'string', description: 'Optional room code (defaults to your current heat room).' },
      },
    },
  },
  {
    name: 'leave_warehouse',
    description:
      'Cleanly disconnect from the current warehouse session, stop PilotLoop, leave any heat room, and despawn any Shift Commander CMD-* squad trucks.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'start_commander_run',
    description:
      'Launch a 5-minute Shift Commander run deploying a 3-truck autonomous squad (guest session). Validates 3 truck specs (chassis, strategy, optional focusZone/focusBay).',
    inputSchema: {
      type: 'object',
      properties: {
        trucks: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: {
            type: 'object',
            properties: {
              chassis: { type: 'string', enum: [...FORKLIFT_CLASSES] },
              strategy: { type: 'string', enum: [...COMMANDER_STRATEGIES] },
              focusZone: { type: 'string', description: 'Optional zone letter (A-Z).' },
              focusBay: { type: 'string', description: 'Optional bay ID (e.g. E1-E8, RET).' },
            },
            required: ['chassis', 'strategy'],
          },
          description: 'Exactly 3 truck configurations for the Shift Commander squad.',
        },
      },
      required: ['trucks'],
    },
  },
  {
    name: 'observe_commander_squad',
    description:
      'Observe Shift Commander squad score, ordersPerHr, onTimePct, 3-truck telemetry (pose, state, battery, cargo, deliveries, strategy), detected bottlenecks, and open P0 orders.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'command_squad_truck',
    description:
      'Issue a live strategic directive to one of your Shift Commander squad trucks (CMD-*): change strategy, focusZones, focusBays, priority, immediateTask, or fine-grained tactics.',
    inputSchema: {
      type: 'object',
      properties: {
        vid: { type: 'string', description: 'Squad vehicle ID (e.g. CMD-1).' },
        strategy: { type: 'string', enum: [...COMMANDER_STRATEGIES] },
        focusZones: { type: 'array', items: { type: 'string' }, description: 'Zone letters (A-Z).' },
        focusBays: { type: 'array', items: { type: 'string' }, description: 'Bay IDs (e.g. E1, E2, RET).' },
        priority: {
          type: 'string',
          enum: ['balanced', 'normal', 'p0_first', 'high_value', 'nearest', 'transfers', 'transfers_first', 'zone_focus', 'bay_focus'],
        },
        immediateTask: {
          description: 'Immediate task kind string (e.g. charge_now, pick_p0, deliver_cargo, clear_spill) or task object.',
        },
        tactics: {
          type: 'object',
          description: 'Partial vehicle tactics overrides (speed, respect, buffer, chargeAt, batch, flatPath, preemptForP0, poach, note).',
        },
      },
      required: ['vid'],
    },
  },
  {
    name: 'floor_action',
    description: 'Trigger a Floor Manager / Shift Commander floor action: place/toggle a cone, trigger rush, spawn a P0 order, or dispatch orders.',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['cone', 'rush', 'p0', 'dispatch'] },
        x: { type: 'number', description: 'Integer tile X (for cone).' },
        y: { type: 'number', description: 'Integer tile Y (for cone).' },
        dispatch: {
          type: 'object',
          properties: {
            sourceZone: { type: 'string', enum: [...DISPATCH_SOURCE_ZONES] },
            targetBay: { type: 'string', enum: [...DISPATCH_TARGET_BAYS] },
            priority: { type: 'string', enum: [...DISPATCH_PRIORITIES] },
            count: { type: 'number' },
            mode: { type: 'string', enum: [...DISPATCH_MODES] },
          },
          required: ['sourceZone', 'targetBay'],
        },
      },
      required: ['op'],
    },
  },
  {
    name: 'list_floor_trials',
    description:
      'List all 36 deterministic Floor Trials puzzles across DEN-1, SLC-2, PHX-3, and ABQ-4 with par times, pallet counts, stack limits, and mechanic tags.',
    inputSchema: {
      type: 'object',
      properties: {
        pack: {
          type: 'string',
          enum: ['all', ...TRIAL_PACK_IDS],
          description: 'Optional pack filter (den-1, slc-2, phx-3, abq-4, or all).',
        },
      },
    },
  },
  {
    name: 'inspect_trial_level',
    description:
      'Inspect a built-in Floor Trial ID or strictly decode a custom ff-t1_ share code, returning exact pallet pickup/drop coordinates, stackMax, par, spills, cones, battery chargers, dock windows, and traffic loops.',
    inputSchema: {
      type: 'object',
      properties: {
        levelIdOrCode: {
          type: 'string',
          description: 'Built-in trial ID (e.g. first-lift, slc-frozen-aisle) or custom ff-t1_... share code.',
        },
      },
      required: ['levelIdOrCode'],
    },
  },
  {
    name: 'simulate_trial_plan',
    description:
      'Execute a high-level ordered Floor Trials plan (pick, drop, stow, charge, wait) through the REAL deterministic @warehouse/sim physics & A* engine, returning cleared/failed status, time, par, stars, medal, strikes, maxSway, and verifiable ghostTrack.',
    inputSchema: {
      type: 'object',
      properties: {
        levelIdOrCode: {
          type: 'string',
          description: 'Built-in trial ID (e.g. first-lift) or custom ff-t1_... share code.',
        },
        boost: {
          type: 'boolean',
          description: 'Optional default straightaway boost flag for drive steps (default: false).',
        },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['pick', 'drop', 'stow', 'charge', 'wait'] },
              palletIndex: { type: 'number', description: '0-based pallet index from inspect_trial_level (for pick/stow).' },
              bay: { type: 'string', description: 'Target bay ID such as E2 or RET (for drop).' },
              chargerIndex: { type: 'number', description: 'Optional charger index (for charge; nearest if omitted).' },
              targetBattery: { type: 'number', description: 'Target battery % (1-100, default 99.5) for charge.' },
              seconds: { type: 'number', description: 'Seconds to wait (0.1-60) for wait.' },
              boost: { type: 'boolean', description: 'Optional per-step straightaway boost override.' },
            },
            required: ['action'],
          },
        },
      },
      required: ['levelIdOrCode', 'steps'],
    },
  },
] as const;

const ServerUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((u) => u.startsWith('http://') || u.startsWith('https://'), {
    message: 'serverUrl must use http:// or https://',
  });

const GetNetworkStatusArgsSchema = z.object({
  serverUrl: ServerUrlSchema.optional(),
});

const GetDailyShiftArgsSchema = z.object({
  serverUrl: ServerUrlSchema.optional(),
  publicId: z.string().trim().min(1).max(64).optional(),
});

const GetLeaderboardsArgsSchema = z.object({
  serverUrl: ServerUrlSchema.optional(),
  board: z.enum(['agents', 'commander', 'coop', 'weekly_trial']),
  siteId: SiteIdSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const JoinWarehouseArgsSchema = z.object({
  serverUrl: ServerUrlSchema.optional(),
  apiKey: z.string().trim().min(1).optional(),
  siteId: SiteIdSchema.optional(),
  mode: RunModeSchema.optional(),
  chassis: ForkliftClassSchema.optional(),
  roomCode: HeatRoomCodeSchema.optional(),
  callsign: z.string().trim().min(2).max(20).optional(),
  wsUrlOverride: z.string().trim().min(1).optional(),
});

const SetPilotGoalArgsSchema = z.object({
  action: z.enum(['deliver_order', 'charge', 'patrol', 'idle']),
  orderId: z.number().int().nonnegative().optional(),
  boost: z.boolean().optional(),
});

const KeepCardsArgsSchema = z.object({
  cardIds: z.array(z.string().min(1)).max(6),
});

const ChooseOrderArgsSchema = z.object({
  orderId: z.number().int().nonnegative(),
});

const SetChassisArgsSchema = z.object({
  chassis: ForkliftClassSchema,
});

const VoteCoopPerkArgsSchema = z.object({
  mutator: CoopMutatorIdSchema,
});

const CreateOrJoinHeatArgsSchema = z.object({
  create: z.boolean().optional(),
  roomCode: HeatRoomCodeSchema.optional(),
  siteId: SiteIdSchema.optional(),
  isPublic: z.boolean().optional(),
  maxPlayers: z.number().int().min(2).max(16).optional(),
  serverUrl: ServerUrlSchema.optional(),
});

const StartHeatArgsSchema = z.object({
  roomCode: HeatRoomCodeSchema.optional(),
});

const StartCommanderRunArgsSchema = z.object({
  trucks: z.array(CommanderTruckSpecSchema).length(3),
});

const CommandSquadTruckArgsSchema = z.object({
  vid: z.string().trim().min(1).max(32),
  strategy: AgentDirectiveSchema.shape.strategy,
  focusZones: AgentDirectiveSchema.shape.focusZones,
  focusBays: AgentDirectiveSchema.shape.focusBays,
  priority: AgentDirectiveSchema.shape.priority,
  immediateTask: AgentDirectiveSchema.shape.immediateTask,
  tactics: AgentDirectiveSchema.shape.tactics,
});

const FloorActionArgsSchema = z.object({
  op: z.enum(['cone', 'rush', 'p0', 'dispatch']),
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  dispatch: DispatchParamsSchema.optional(),
});

const ListFloorTrialsArgsSchema = z.object({
  pack: z.union([z.literal('all'), z.enum(TRIAL_PACK_IDS)]).optional(),
});

const InspectTrialLevelArgsSchema = z.object({
  levelIdOrCode: z.string().trim().min(1).max(4096),
});

export interface FreightFloorToolboxOptions {
  defaultServerUrl?: string;
  defaultApiKey?: string;
  session?: FreightFloorSessionManager;
  fetchImpl?: typeof fetch;
}

const GUEST_ONLY_MODES = new Set(['commander', 'coop', 'heat']);

export class FreightFloorToolbox {
  public readonly session: FreightFloorSessionManager;
  private readonly defaultServerUrl: string;
  private readonly defaultApiKey?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: FreightFloorToolboxOptions = {}) {
    this.defaultServerUrl = (opts.defaultServerUrl ?? process.env.FREIGHTFLOOR_SERVER_URL ?? DEFAULT_SERVER_URL).replace(
      /\/$/,
      '',
    );
    this.defaultApiKey = opts.defaultApiKey ?? process.env.FREIGHTFLOOR_API_KEY;
    this.session = opts.session ?? new FreightFloorSessionManager();
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private resolveServerUrl(explicit?: string): string {
    return (explicit ?? this.session.serverUrl ?? this.defaultServerUrl).replace(/\/$/, '');
  }

  private isSameOriginAsDefault(targetUrl: string): boolean {
    try {
      return new URL(targetUrl).origin === new URL(this.defaultServerUrl).origin;
    } catch {
      return false;
    }
  }

  private async fetchJson(url: string, init?: RequestInit): Promise<unknown> {
    const res = await this.fetchImpl(url, {
      ...init,
      headers: {
        'user-agent': 'FreightFloor-MCP/0.1.0',
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 400)}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON response from ${url}`);
    }
  }

  hasTool(name: string): boolean {
    return MCP_TOOLS_MANIFEST.some((t) => t.name === name);
  }

  readResource(uri: string): { uri: string; mimeType: string; text: string } | null {
    const def = MCP_RESOURCES_MANIFEST.find((r) => r.uri === uri);
    const body = RESOURCE_BODIES[uri];
    if (!def || !body) return null;
    return {
      uri: def.uri,
      mimeType: def.mimeType,
      text: body,
    };
  }

  async callTool(name: string, rawArgs: Record<string, unknown> = {}): Promise<unknown> {
    switch (name) {
      case 'get_network_status': {
        const args = GetNetworkStatusArgsSchema.parse(rawArgs);
        const base = this.resolveServerUrl(args.serverUrl);
        const raw = await this.fetchJson(`${base}/api/network`);
        return NetworkResponseSchema.parse(raw);
      }

      case 'get_daily_shift': {
        const args = GetDailyShiftArgsSchema.parse(rawArgs);
        const base = this.resolveServerUrl(args.serverUrl);
        const qs = args.publicId ? `?publicId=${encodeURIComponent(args.publicId)}` : '';
        const raw = await this.fetchJson(`${base}/api/daily${qs}`);
        return DailyBoardResponseSchema.parse(raw);
      }

      case 'get_leaderboards': {
        const args = GetLeaderboardsArgsSchema.parse(rawArgs);
        const base = this.resolveServerUrl(args.serverUrl);
        const params = new URLSearchParams();
        if (args.siteId) params.set('siteId', args.siteId);
        if (args.limit !== undefined) params.set('limit', String(args.limit));
        const qs = params.toString() ? `?${params.toString()}` : '';

        if (args.board === 'agents') {
          const raw = await this.fetchJson(`${base}/api/agents/leaderboard`);
          return { board: 'agents', ...AgentLeaderboardResponseSchema.parse(raw) };
        }
        if (args.board === 'commander') {
          const raw = await this.fetchJson(`${base}/api/commander/leaderboard${qs}`);
          return { board: 'commander', ...CommanderLeaderboardResponseSchema.parse(raw) };
        }
        if (args.board === 'coop') {
          const raw = await this.fetchJson(`${base}/api/coop/hall${qs}`);
          return { board: 'coop', ...CoopHallResponseSchema.parse(raw) };
        }
        const raw = await this.fetchJson(`${base}/api/trials/weekly${qs}`);
        return { board: 'weekly_trial', ...WeeklyTrialResponseSchema.parse(raw) };
      }

      case 'join_warehouse': {
        const args = JoinWarehouseArgsSchema.parse(rawArgs);
        const serverUrl = this.resolveServerUrl(args.serverUrl);
        const isGuestOnlyMode = Boolean(args.mode && GUEST_ONLY_MODES.has(args.mode)) || Boolean(args.roomCode);
        // Never leak the configured default FREIGHTFLOOR_API_KEY to a foreign serverUrl origin.
        const allowDefaultApiKey = !isGuestOnlyMode && this.isSameOriginAsDefault(serverUrl);
        const resolvedApiKey = args.apiKey ?? (allowDefaultApiKey ? this.defaultApiKey : undefined);
        return this.session.join({
          serverUrl,
          apiKey: resolvedApiKey,
          siteId: args.siteId as SiteId | undefined,
          mode: args.mode,
          chassis: args.chassis,
          roomCode: args.roomCode,
          callsign: args.callsign,
          wsUrlOverride: args.wsUrlOverride,
        });
      }

      case 'observe_floor':
        return this.session.observeFloor();

      case 'set_pilot_goal': {
        const args = SetPilotGoalArgsSchema.parse(rawArgs);
        return this.session.setPilotGoal(args);
      }

      case 'keep_cards': {
        const args = KeepCardsArgsSchema.parse(rawArgs);
        return this.session.keepCards(args.cardIds);
      }

      case 'choose_order': {
        const args = ChooseOrderArgsSchema.parse(rawArgs);
        return this.session.chooseOrder(args.orderId);
      }

      case 'set_chassis': {
        const args = SetChassisArgsSchema.parse(rawArgs);
        return this.session.setChassis(args.chassis);
      }

      case 'honk':
        return this.session.honk();

      case 'start_coop_wave':
        return this.session.startCoopWave();

      case 'vote_coop_perk': {
        const args = VoteCoopPerkArgsSchema.parse(rawArgs);
        return this.session.voteCoopPerk(args.mutator);
      }

      case 'create_or_join_heat': {
        const args = CreateOrJoinHeatArgsSchema.parse(rawArgs);
        const shouldCreate = args.create === true || !args.roomCode;
        let createdRoom: z.infer<typeof HeatRoomResponseSchema> | null = null;
        let code = args.roomCode ? args.roomCode.trim().toUpperCase() : '';

        if (shouldCreate) {
          const base = this.resolveServerUrl(args.serverUrl);
          const raw = await this.fetchJson(`${base}/api/heats`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...(args.siteId ? { siteId: args.siteId } : {}),
              isPublic: args.isPublic ?? false,
              ...(args.maxPlayers !== undefined ? { maxPlayers: args.maxPlayers } : {}),
              ...(code ? { roomCode: code } : {}),
            }),
          });
          createdRoom = HeatRoomResponseSchema.parse(raw);
          code = createdRoom.room.roomCode;
        }

        if (this.session.isConnected) {
          const joined = await this.session.joinHeatRoom(code);
          return {
            ok: true,
            created: shouldCreate,
            joined: true,
            roomCode: code,
            ...(createdRoom ? { room: createdRoom.room, joinUrl: createdRoom.joinUrl } : {}),
            liveHeatRoom: joined.heatRoom,
          };
        }

        return {
          ok: true,
          created: shouldCreate,
          joined: false,
          roomCode: code,
          ...(createdRoom ? { room: createdRoom.room, joinUrl: createdRoom.joinUrl } : {}),
          hint: 'Call join_warehouse with roomCode to enter the heat shard.',
        };
      }

      case 'start_heat': {
        const args = StartHeatArgsSchema.parse(rawArgs);
        return this.session.startHeat(args.roomCode);
      }

      case 'leave_warehouse':
        return this.session.leave();

      case 'start_commander_run': {
        const args = StartCommanderRunArgsSchema.parse(rawArgs);
        return this.session.startCommanderRun(args.trucks);
      }

      case 'observe_commander_squad':
        return this.session.observeCommanderSquad();

      case 'command_squad_truck': {
        const args = CommandSquadTruckArgsSchema.parse(rawArgs);
        const directive: AgentDirective = AgentDirectiveSchema.parse({
          ...(args.strategy !== undefined ? { strategy: args.strategy } : {}),
          ...(args.focusZones !== undefined ? { focusZones: args.focusZones } : {}),
          ...(args.focusBays !== undefined ? { focusBays: args.focusBays } : {}),
          ...(args.priority !== undefined ? { priority: args.priority } : {}),
          ...(args.immediateTask !== undefined ? { immediateTask: args.immediateTask } : {}),
          ...(args.tactics !== undefined ? { tactics: args.tactics } : {}),
        });
        return this.session.commandSquadTruck(args.vid, directive);
      }

      case 'floor_action': {
        const args = FloorActionArgsSchema.parse(rawArgs);
        return this.session.floorAction(args.op, {
          ...(args.x !== undefined ? { x: args.x } : {}),
          ...(args.y !== undefined ? { y: args.y } : {}),
          ...(args.dispatch !== undefined ? { dispatch: args.dispatch } : {}),
        });
      }

      case 'list_floor_trials': {
        const args = ListFloorTrialsArgsSchema.parse(rawArgs);
        return listFloorTrials(args.pack as TrialPackId | 'all' | undefined);
      }

      case 'inspect_trial_level': {
        const args = InspectTrialLevelArgsSchema.parse(rawArgs);
        return inspectTrialLevel(args.levelIdOrCode);
      }

      case 'simulate_trial_plan': {
        const args = SimulateTrialPlanInputSchema.parse(rawArgs);
        return simulateTrialPlan(args);
      }

      default:
        throw new UnknownToolError(name);
    }
  }

  async close(): Promise<void> {
    await this.session.leave();
  }
}

export class UnknownToolError extends Error {
  constructor(public readonly toolName: string) {
    super(`Unknown MCP tool: ${toolName}`);
    this.name = 'UnknownToolError';
  }
}
