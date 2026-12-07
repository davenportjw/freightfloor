import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAILY_MODIFIERS, type CommanderTruckSpec } from '@warehouse/protocol';
import {
  getWebMcpActionBridge,
  registerWebMcpTools,
  setWebMcpActionBridge,
  webMcpTools,
  type WebMcpActionBridge,
  type WebMcpSessionState,
  type WebMcpTool,
  type WebMcpToolResult,
} from '../src/webmcp.js';

const READ_ONLY_TOOL_NAMES = [
  'get_warehouse_network',
  'get_daily_shift_leaderboard',
  'get_how_to_play',
  'get_live_session_state',
] as const;

const INTERACTIVE_TOOL_NAMES = [
  'switch_game_mode',
  'choose_order',
  'toggle_copilot',
  'set_chassis',
  'start_coop_wave',
  'vote_coop_perk',
  'start_commander_run',
  'command_squad_truck',
  'honk',
] as const;

const ALL_TOOL_NAMES = [...READ_ONLY_TOOL_NAMES, ...INTERACTIVE_TOOL_NAMES] as const;

const SAMPLE_TRUCKS: CommanderTruckSpec[] = [
  { chassis: 'counterbalance', strategy: 'Steady', focusZone: 'A' },
  { chassis: 'reach', strategy: 'Batcher', focusBay: 'E2' },
  { chassis: 'speedster', strategy: 'Sprinter' },
];

const CONNECTED_STATE: WebMcpSessionState = {
  connected: true,
  siteId: 'den-1',
  callsign: 'Turbo-Badger-42',
  role: 'driver',
  hudMode: 'driving',
  runMode: 'blitz',
  chassis: 'counterbalance',
  driving: true,
  vehicle: {
    id: 'DRV-1',
    chassis: 'counterbalance',
    x: 12.5,
    y: 8.0,
    battery: 94,
    cargoCount: 1,
    score: 140,
    runScore: 140,
    combo: 1.5,
    streak: 3,
    autopilot: false,
    runMode: 'blitz',
    runTimeLeftSec: 124,
  },
  fareOffer: [{ orderId: 42, value: 18, bay: 'E2', par: 11.4, priority: 1, farClass: 'short' }],
  activeCrisis: null,
  coopWave: null,
  heatRoom: null,
  commanderSquad: null,
};

function createMockBridge(state: WebMcpSessionState = CONNECTED_STATE) {
  let currentState = state;
  const bridge = {
    getSessionState: vi.fn<WebMcpActionBridge['getSessionState']>(() => currentState),
    switchGameMode: vi.fn<WebMcpActionBridge['switchGameMode']>((mode) => ({ ok: true, mode })),
    chooseOrder: vi.fn<WebMcpActionBridge['chooseOrder']>((orderId) => ({ ok: true, orderId })),
    toggleCopilot: vi.fn<WebMcpActionBridge['toggleCopilot']>((enabled) => ({
      ok: true,
      enabled: enabled ?? true,
    })),
    setChassis: vi.fn<WebMcpActionBridge['setChassis']>((chassis) => ({ ok: true, chassis })),
    startCoopWave: vi.fn<WebMcpActionBridge['startCoopWave']>(() => ({ ok: true, wave: 1 })),
    voteCoopPerk: vi.fn<WebMcpActionBridge['voteCoopPerk']>((mutator) => ({ ok: true, mutator })),
    startCommanderRun: vi.fn<WebMcpActionBridge['startCommanderRun']>((trucks) => ({
      ok: true,
      squadSize: trucks.length,
    })),
    commandSquadTruck: vi.fn<WebMcpActionBridge['commandSquadTruck']>((vid, directive) => ({
      ok: true,
      vid,
      directive,
    })),
    honk: vi.fn<WebMcpActionBridge['honk']>(() => ({ ok: true })),
    setState(next: WebMcpSessionState) {
      currentState = next;
    },
  };
  return bridge;
}

function findTool(tools: WebMcpTool[], name: string): WebMcpTool {
  const found = tools.find((t) => t.name === name);
  expect(found, `tool ${name} exists`).toBeDefined();
  return found!;
}

function parseJson(result: WebMcpToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe('WebMCP tools', () => {
  afterEach(() => {
    setWebMcpActionBridge(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('exposes all read-only and interactive tools with accurate readOnlyHint annotations and JSON Schemas', () => {
    const tools = webMcpTools();
    expect(tools.map((t) => t.name)).toEqual([...ALL_TOOL_NAMES]);

    for (const name of READ_ONLY_TOOL_NAMES) {
      const tool = findTool(tools, name);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }

    for (const name of INTERACTIVE_TOOL_NAMES) {
      const tool = findTool(tools, name);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.annotations?.readOnlyHint).toBe(false);
    }
  });

  it('returns updated get_how_to_play covering all 6 modes, 3 classes, Chase Cam, Rack Lift, and Wardrobe', async () => {
    const howTo = await findTool(webMcpTools(), 'get_how_to_play').execute({});
    expect(howTo.isError).toBeUndefined();
    const body = howTo.content[0]!.text;
    for (const phrase of [
      '3-Min Blitz',
      'Daily Shift + Ghosts',
      'Co-Op Waves',
      'Blitz Heats',
      '36 Multi-Site Floor Trials',
      'Shift Commander',
      'Counterbalance',
      'Reach Truck',
      'Speedster',
      'Chase Cam',
      'Rack Lift (default ON)',
      'Mastery Wardrobe',
      'WASD',
      'den-1',
      'slc-2',
      'phx-3',
      'abq-4',
    ]) {
      expect(body).toContain(phrase);
    }
  });

  it('registers on document.modelContext (falling back to navigator), no-ops when absent, and cleans up via AbortController', () => {
    const activeRegistered = new Map<string, WebMcpTool>();
    const registerTool = vi.fn((tool: WebMcpTool, options?: { signal?: AbortSignal }) => {
      activeRegistered.set(tool.name, tool);
      options?.signal?.addEventListener('abort', () => {
        activeRegistered.delete(tool.name);
      });
      return Promise.resolve();
    });

    vi.stubGlobal('document', { modelContext: { registerTool } });
    vi.stubGlobal('navigator', {});

    const controller = registerWebMcpTools();
    expect(controller).toBeInstanceOf(AbortController);
    expect(registerTool).toHaveBeenCalledTimes(ALL_TOOL_NAMES.length);
    expect(activeRegistered.size).toBe(ALL_TOOL_NAMES.length);
    for (const call of registerTool.mock.calls) {
      expect(call[1]).toEqual({ signal: controller!.signal });
    }

    // AbortController cleanup unregisters every tool cleanly
    controller!.abort();
    expect(controller!.signal.aborted).toBe(true);
    expect(activeRegistered.size).toBe(0);

    // Falls back to navigator.modelContext when document.modelContext is absent
    const navRegister = vi.fn();
    vi.stubGlobal('document', {});
    vi.stubGlobal('navigator', { modelContext: { registerTool: navRegister } });
    const navController = registerWebMcpTools();
    expect(navController).toBeInstanceOf(AbortController);
    expect(navRegister).toHaveBeenCalledTimes(ALL_TOOL_NAMES.length);

    // No-op when neither document.modelContext nor navigator.modelContext is available
    vi.stubGlobal('navigator', {});
    expect(registerWebMcpTools()).toBeNull();
  });

  it('supports backwards-compatible 0-arg registerWebMcpTools() followed by setWebMcpActionBridge()', async () => {
    const registered: WebMcpTool[] = [];
    vi.stubGlobal('document', {
      modelContext: {
        registerTool: vi.fn((tool: WebMcpTool) => {
          registered.push(tool);
        }),
      },
    });
    vi.stubGlobal('navigator', {});

    registerWebMcpTools();
    expect(getWebMcpActionBridge()).toBeNull();

    const honkTool = findTool(registered, 'honk');
    const beforeAttach = await honkTool.execute({});
    expect(beforeAttach.isError).toBe(true);
    expect(parseJson(beforeAttach).ok).toBe(false);

    const bridge = createMockBridge();
    setWebMcpActionBridge(bridge);
    expect(getWebMcpActionBridge()).toBe(bridge);

    const afterAttach = await honkTool.execute({});
    expect(afterAttach.isError).toBeUndefined();
    expect(parseJson(afterAttach)).toEqual({ ok: true });
    expect(bridge.honk).toHaveBeenCalledTimes(1);

    setWebMcpActionBridge(null);
    const afterDetach = await honkTool.execute({});
    expect(afterDetach.isError).toBe(true);
  });

  it('accepts a bridge directly in registerWebMcpTools(bridge)', async () => {
    const registered: WebMcpTool[] = [];
    vi.stubGlobal('document', {
      modelContext: {
        registerTool: vi.fn((tool: WebMcpTool) => {
          registered.push(tool);
        }),
      },
    });
    vi.stubGlobal('navigator', {});

    const bridge = createMockBridge();
    const controller = registerWebMcpTools(bridge);
    expect(controller).not.toBeNull();

    const res = await findTool(registered, 'set_chassis').execute({ chassis: 'speedster' });
    expect(res.isError).toBeUndefined();
    expect(bridge.setChassis).toHaveBeenCalledWith('speedster');
  });

  it('get_live_session_state returns { connected: false } honestly when unattached, and live snapshot when attached', async () => {
    const unattached = await findTool(webMcpTools(), 'get_live_session_state').execute({});
    expect(unattached.isError).toBeUndefined();
    expect(parseJson(unattached)).toEqual({ connected: false });

    const bridge = createMockBridge(CONNECTED_STATE);
    setWebMcpActionBridge(bridge);
    const live = await findTool(webMcpTools(), 'get_live_session_state').execute({});
    expect(live.isError).toBeUndefined();
    expect(parseJson(live)).toMatchObject({
      connected: true,
      siteId: 'den-1',
      callsign: 'Turbo-Badger-42',
      runMode: 'blitz',
      chassis: 'counterbalance',
    });

    bridge.setState({ connected: false });
    const disconnected = await findTool(webMcpTools(), 'get_live_session_state').execute({});
    expect(disconnected.isError).toBeUndefined();
    expect(parseJson(disconnected)).toEqual({ connected: false });
  });

  it('returns clear error results when bridge is not attached for every interactive tool', async () => {
    const tools = webMcpTools();
    const validCalls: Array<[string, Record<string, unknown>]> = [
      ['switch_game_mode', { mode: 'coop' }],
      ['choose_order', { orderId: 42 }],
      ['toggle_copilot', { enabled: true }],
      ['set_chassis', { chassis: 'reach' }],
      ['start_coop_wave', {}],
      ['vote_coop_perk', { mutator: 'turbo_chargers' }],
      ['start_commander_run', { trucks: SAMPLE_TRUCKS }],
      ['command_squad_truck', { vid: 'CMD-1', directive: { strategy: 'Sprinter' } }],
      ['honk', {}],
    ];

    for (const [name, args] of validCalls) {
      const res = await findTool(tools, name).execute(args);
      expect(res.isError, `${name} returns isError without bridge`).toBe(true);
      const parsed = parseJson(res);
      expect(parsed.ok).toBe(false);
      expect(String(parsed.error)).toMatch(/bridge is not attached/i);
    }
  });

  it('returns clear error results and never delegates when session is disconnected', async () => {
    const bridge = createMockBridge({ connected: false });
    const tools = webMcpTools(bridge);

    const validCalls: Array<[string, Record<string, unknown>]> = [
      ['switch_game_mode', { mode: 'daily' }],
      ['choose_order', { orderId: 7 }],
      ['toggle_copilot', {}],
      ['set_chassis', { chassis: 'speedster' }],
      ['start_coop_wave', {}],
      ['vote_coop_perk', { mutator: 'blackout_2x' }],
      ['start_commander_run', { trucks: SAMPLE_TRUCKS }],
      ['command_squad_truck', { vid: 'CMD-2', directive: { priority: 'p0_first' } }],
      ['honk', {}],
    ];

    for (const [name, args] of validCalls) {
      const res = await findTool(tools, name).execute(args);
      expect(res.isError, `${name} returns isError when disconnected`).toBe(true);
      const parsed = parseJson(res);
      expect(parsed.ok).toBe(false);
      expect(String(parsed.error)).toMatch(/not connected/i);
    }

    expect(bridge.switchGameMode).not.toHaveBeenCalled();
    expect(bridge.chooseOrder).not.toHaveBeenCalled();
    expect(bridge.toggleCopilot).not.toHaveBeenCalled();
    expect(bridge.setChassis).not.toHaveBeenCalled();
    expect(bridge.startCoopWave).not.toHaveBeenCalled();
    expect(bridge.voteCoopPerk).not.toHaveBeenCalled();
    expect(bridge.startCommanderRun).not.toHaveBeenCalled();
    expect(bridge.commandSquadTruck).not.toHaveBeenCalled();
    expect(bridge.honk).not.toHaveBeenCalled();
  });

  it('rejects invalid arguments across all interactive tools without invoking the bridge', async () => {
    const bridge = createMockBridge();
    const tools = webMcpTools(bridge);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['switch_game_mode', { mode: 'trials' }],
      ['switch_game_mode', {}],
      ['choose_order', { orderId: -1 }],
      ['choose_order', { orderId: 3.5 }],
      ['choose_order', { orderId: '42' }],
      ['toggle_copilot', { enabled: 'yes' }],
      ['toggle_copilot', { extra: true }],
      ['set_chassis', { chassis: 'monster_truck' }],
      ['set_chassis', {}],
      ['start_coop_wave', { wave: 99 }],
      ['vote_coop_perk', { mutator: 'infinite_money' }],
      ['start_commander_run', { trucks: SAMPLE_TRUCKS.slice(0, 2) }],
      ['start_commander_run', { trucks: [...SAMPLE_TRUCKS, SAMPLE_TRUCKS[0]] }],
      [
        'start_commander_run',
        {
          trucks: [
            { chassis: 'invalid', strategy: 'Sprinter' },
            SAMPLE_TRUCKS[1],
            SAMPLE_TRUCKS[2],
          ],
        },
      ],
      [
        'start_commander_run',
        {
          trucks: [
            { chassis: 'reach', strategy: 'UnknownPersona' },
            SAMPLE_TRUCKS[1],
            SAMPLE_TRUCKS[2],
          ],
        },
      ],
      ['command_squad_truck', { vid: '', directive: { strategy: 'Sprinter' } }],
      ['command_squad_truck', { vid: 'CMD-1', directive: {} }],
      ['command_squad_truck', { vid: 'CMD-1', directive: { unknownField: true } }],
      ['command_squad_truck', { vid: 'CMD-1', directive: { priority: 'not_real' } }],
      ['command_squad_truck', { vid: 'CMD-1', directive: { tactics: { speed: 5.0 } } }],
      ['honk', { loud: true }],
    ];

    for (const [name, badArgs] of invalidCases) {
      const res = await findTool(tools, name).execute(badArgs);
      expect(res.isError, `${name}(${JSON.stringify(badArgs)}) must fail validation`).toBe(true);
      const parsed = parseJson(res);
      expect(parsed.ok).toBe(false);
      expect(String(parsed.error)).toMatch(/invalid arguments/i);
    }

    expect(bridge.switchGameMode).not.toHaveBeenCalled();
    expect(bridge.chooseOrder).not.toHaveBeenCalled();
    expect(bridge.toggleCopilot).not.toHaveBeenCalled();
    expect(bridge.setChassis).not.toHaveBeenCalled();
    expect(bridge.startCoopWave).not.toHaveBeenCalled();
    expect(bridge.voteCoopPerk).not.toHaveBeenCalled();
    expect(bridge.startCommanderRun).not.toHaveBeenCalled();
    expect(bridge.commandSquadTruck).not.toHaveBeenCalled();
    expect(bridge.honk).not.toHaveBeenCalled();
  });

  it('delegates every interactive tool cleanly to the attached bridge when connected', async () => {
    const bridge = createMockBridge();
    const tools = webMcpTools(bridge);

    for (const mode of ['blitz', 'daily', 'freerange', 'coop', 'heat', 'commander'] as const) {
      const res = await findTool(tools, 'switch_game_mode').execute({ mode });
      expect(res.isError).toBeUndefined();
      expect(parseJson(res)).toEqual({ ok: true, mode });
    }
    expect(bridge.switchGameMode).toHaveBeenCalledTimes(6);

    const orderRes = await findTool(tools, 'choose_order').execute({ orderId: 42 });
    expect(orderRes.isError).toBeUndefined();
    expect(bridge.chooseOrder).toHaveBeenCalledWith(42);

    const copilotOn = await findTool(tools, 'toggle_copilot').execute({ enabled: true });
    expect(copilotOn.isError).toBeUndefined();
    expect(parseJson(copilotOn)).toEqual({ ok: true, enabled: true });
    const copilotOff = await findTool(tools, 'toggle_copilot').execute({ enabled: false });
    expect(copilotOff.isError).toBeUndefined();
    expect(parseJson(copilotOff)).toEqual({ ok: true, enabled: false });
    const copilotToggle = await findTool(tools, 'toggle_copilot').execute({});
    expect(copilotToggle.isError).toBeUndefined();
    expect(bridge.toggleCopilot).toHaveBeenNthCalledWith(1, true);
    expect(bridge.toggleCopilot).toHaveBeenNthCalledWith(2, false);
    expect(bridge.toggleCopilot).toHaveBeenNthCalledWith(3, undefined);

    for (const chassis of ['counterbalance', 'reach', 'speedster'] as const) {
      const res = await findTool(tools, 'set_chassis').execute({ chassis });
      expect(res.isError).toBeUndefined();
      expect(parseJson(res)).toEqual({ ok: true, chassis });
    }
    expect(bridge.setChassis).toHaveBeenCalledTimes(3);

    const coopStart = await findTool(tools, 'start_coop_wave').execute({});
    expect(coopStart.isError).toBeUndefined();
    expect(bridge.startCoopWave).toHaveBeenCalledTimes(1);

    const perkRes = await findTool(tools, 'vote_coop_perk').execute({ mutator: 'express_docks' });
    expect(perkRes.isError).toBeUndefined();
    expect(bridge.voteCoopPerk).toHaveBeenCalledWith('express_docks');

    const cmdStart = await findTool(tools, 'start_commander_run').execute({ trucks: SAMPLE_TRUCKS });
    expect(cmdStart.isError).toBeUndefined();
    expect(bridge.startCommanderRun).toHaveBeenCalledWith(SAMPLE_TRUCKS);

    const directive = {
      strategy: 'Batcher' as const,
      focusZones: ['A', 'B'],
      focusBays: ['E2', 'RET'],
      priority: 'p0_first' as const,
      immediateTask: 'pick_p0' as const,
      tactics: { speed: 1.2, batch: 2, chargeAt: 20 },
    };
    const squadRes = await findTool(tools, 'command_squad_truck').execute({
      vid: 'CMD-1',
      directive,
    });
    expect(squadRes.isError).toBeUndefined();
    expect(bridge.commandSquadTruck).toHaveBeenCalledWith('CMD-1', directive);

    const honkRes = await findTool(tools, 'honk').execute({});
    expect(honkRes.isError).toBeUndefined();
    expect(bridge.honk).toHaveBeenCalledTimes(1);
  });

  it('propagates bridge refusals and thrown exceptions as isError results without fabricating success', async () => {
    const bridge = createMockBridge();
    bridge.honk.mockResolvedValueOnce({ ok: false, error: 'You must be driving a forklift to honk.' });
    bridge.chooseOrder.mockRejectedValueOnce(new Error('WebSocket closed'));

    const tools = webMcpTools(bridge);

    const refusal = await findTool(tools, 'honk').execute({});
    expect(refusal.isError).toBe(true);
    expect(parseJson(refusal)).toEqual({
      ok: false,
      error: 'You must be driving a forklift to honk.',
    });

    const thrown = await findTool(tools, 'choose_order').execute({ orderId: 99 });
    expect(thrown.isError).toBe(true);
    expect(parseJson(thrown)).toEqual({
      ok: false,
      error: 'WebSocket closed',
    });
  });

  it('read-only network tools fetch public lobby endpoints and surface HTTP failures honestly', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ sites: [{ id: 'den-1', drivers: 4 }], leaderboard: [], queueSize: 0 }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          dayKey: '2026-12-07',
          number: 26,
          modifier: DAILY_MODIFIERS.cold_chain,
          resetsAt: 1796688000000,
          total: 1,
          top: [
            {
              rank: 1,
              name: 'Turbo-Badger-42',
              pts: 420,
              tape: 'OOOO',
              siteId: 'den-1',
              publicId: 'p1_abc123',
            },
          ],
          you: null,
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({}),
      });
    vi.stubGlobal('fetch', fetchMock);

    const tools = webMcpTools();
    const netRes = await findTool(tools, 'get_warehouse_network').execute({});
    expect(netRes.isError).toBeUndefined();
    expect(parseJson(netRes)).toMatchObject({ queueSize: 0 });

    const dailyRes = await findTool(tools, 'get_daily_shift_leaderboard').execute({});
    expect(dailyRes.isError).toBeUndefined();
    expect(parseJson(dailyRes)).toMatchObject({ dayKey: '2026-12-07', number: 26, total: 1 });

    await expect(findTool(tools, 'get_warehouse_network').execute({})).rejects.toThrow(/503/);
  });
});
