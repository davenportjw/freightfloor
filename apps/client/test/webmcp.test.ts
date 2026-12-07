import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DAILY_MODIFIERS,
  type ClientMessage,
  type CommanderTruckSpec,
} from '@warehouse/protocol';
import { createLiveWebMcpBridge } from '../src/main.js';
import { createSessionActions } from '../src/sessionActions.js';
import { ClientStore } from '../src/state.js';
import { RackLiftController } from '../src/ui/rackLiftMinigame.js';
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

function createLiveBridgeHarness(opts: { connected?: boolean; driving?: boolean } = {}) {
  const store = new ClientStore();
  store.siteId = 'den-1';
  store.world.siteId = 'den-1';
  store.world.t = 50;
  store.welcomed = opts.connected ?? true;
  store.setConn(opts.connected === false ? 'reconnecting' : 'open');

  if (opts.connected !== false) {
    store.you = {
      clientId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
      name: 'Ace-Fork-1',
      vid: opts.driving === false ? null : 'DRV-1',
      role: opts.driving === false ? 'spectator' : 'driver',
      siteId: 'den-1',
    };
    store.myVid = opts.driving === false ? null : 'DRV-1';
    if (opts.driving !== false) {
      store.world.vehicles = [
        {
          id: 'DRV-1',
          human: true,
          chassis: 'counterbalance',
          px: 10.25,
          py: 6.5,
          battery: 88.4,
          cargo: [{ id: 1 }],
          sPts: 245,
          runPts: 190,
          combo: 1.5,
          streak: 4,
          autopilot: false,
          runMode: 'blitz',
          runFinished: false,
          runStartedAt: null,
          runEndsAt: 170,
          tactics: {
            speed: 1,
            respect: 0.7,
            buffer: 2,
            chargeAt: 18,
            batch: 1,
            flatPath: false,
            preemptForP0: true,
            poach: false,
            note: '',
          },
          fareOffer: {
            since: 48,
            copilotId: 42,
            reason: 'Short hop',
            carpool: false,
            options: [
              {
                orderId: 42,
                farClass: 'short',
                carpool: false,
                p0: true,
                bay: 'E2',
                value: 25,
                tiles: 8,
                parEmpty: 4.2,
                parLoaded: 6.3,
              },
            ],
          },
        } as never,
      ];
    }
  }

  const sent: ClientMessage[] = [];
  const actions = createSessionActions({
    store,
    net: {
      join: vi.fn().mockResolvedValue({}),
      connect: vi.fn().mockResolvedValue(undefined),
      resumeIdentity: vi.fn(),
      claimQueueSeat: vi.fn(),
      leaveQueue: vi.fn(),
      autoClaimSeat: true,
    },
    input: {
      reset: vi.fn(),
      flush: vi.fn(),
      setBoost: vi.fn(),
      setTouchDirs: vi.fn(),
      releaseTouch: vi.fn(),
    },
    rackLift: new RackLiftController(),
    send: (msg) => {
      sent.push(msg);
      return true;
    },
    notify: vi.fn(),
    setSwitching: vi.fn(),
    zoomBy: vi.fn(),
    fit: vi.fn(),
    follow: vi.fn(),
    panTo: vi.fn(),
    pollNetwork: vi.fn().mockResolvedValue(undefined),
    refreshDaily: vi.fn(),
    switchHelpTab: vi.fn(),
    markIntroDismissedAutoKeep: vi.fn(),
    maybeAutoKeep: vi.fn(),
    checkRunEnd: vi.fn(),
    updateUi: vi.fn(),
    safeStorage: () => null,
    adoptClientId: vi.fn(),
    getDisplayName: () => 'Ace-Fork-1',
    setDisplayName: vi.fn(),
    validateDisplayName: (n) => ({ ok: true, name: n }),
    setLastOrderAt: vi.fn(),
    setDepletedRunVid: vi.fn(),
    setRejoinFinishedVid: vi.fn(),
  });

  const bridge = createLiveWebMcpBridge({ store, actions });
  setWebMcpActionBridge(bridge);
  return { store, actions, bridge, sent, tools: webMcpTools() };
}

describe('Live WebMCP action bridge (main.ts + ClientStore + sessionActions)', () => {
  afterEach(() => {
    setWebMcpActionBridge(null);
    vi.restoreAllMocks();
  });

  it('reports live ClientStore session state and rejects interactive tools when disconnected', async () => {
    const disconnected = createLiveBridgeHarness({ connected: false });
    const offState = await findTool(disconnected.tools, 'get_live_session_state').execute({});
    expect(offState.isError).toBeUndefined();
    expect(parseJson(offState)).toMatchObject({ connected: false, driving: false, vehicle: null });

    const blocked = await findTool(disconnected.tools, 'set_chassis').execute({ chassis: 'reach' });
    expect(blocked.isError).toBe(true);
    expect(parseJson(blocked).ok).toBe(false);
    expect(disconnected.sent).toHaveLength(0);

    const live = createLiveBridgeHarness({ connected: true, driving: true });
    live.store.world.activeCrisis = {
      kind: 'brownout',
      label: 'Brownout',
      startedAt: 40,
      endsAt: 80,
      targetBays: ['E1'],
      multiplier: 2,
    };
    const onState = await findTool(live.tools, 'get_live_session_state').execute({});
    expect(onState.isError).toBeUndefined();
    expect(parseJson(onState)).toMatchObject({
      connected: true,
      siteId: 'den-1',
      callsign: 'Ace-Fork-1',
      role: 'driver',
      hudMode: 'driving',
      runMode: 'blitz',
      chassis: 'counterbalance',
      driving: true,
      vehicle: {
        id: 'DRV-1',
        x: 10.25,
        y: 6.5,
        battery: 88.4,
        cargoCount: 1,
        score: 245,
        runScore: 190,
        combo: 1.5,
        streak: 4,
        autopilot: false,
        runMode: 'blitz',
        runTimeLeftSec: 120,
      },
      fareOffer: [{ orderId: 42, value: 25, bay: 'E2', par: 10.5, priority: 0, farClass: 'short' }],
      activeCrisis: { kind: 'brownout' },
    });
  });

  it('wires all interactive bridge actions to real sessionActions and refuses invalid session states honestly', async () => {
    let fakeNow = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const { store, sent, tools } = createLiveBridgeHarness({ connected: true, driving: true });

    // switch_game_mode across blitz, daily, freerange, coop, heat, commander
    for (const mode of ['daily', 'freerange', 'blitz', 'coop', 'heat', 'commander'] as const) {
      const res = await findTool(tools, 'switch_game_mode').execute({ mode });
      expect(res.isError, `switch_game_mode(${mode})`).toBeUndefined();
      expect(parseJson(res)).toEqual({ ok: true, mode });
    }
    expect(sent).toContainEqual({ type: 'setRunMode', mode: 'daily' });
    expect(sent).toContainEqual({ type: 'setRunMode', mode: 'freerange' });
    expect(sent).toContainEqual({ type: 'setRunMode', mode: 'blitz' });
    expect(sent).toContainEqual({ type: 'startCoopWave' });
    expect(store.ui.commanderSetupOpen).toBe(true);

    // choose_order: valid offered order succeeds; unoffered order refuses without sending
    const badOrder = await findTool(tools, 'choose_order').execute({ orderId: 999 });
    expect(badOrder.isError).toBe(true);
    expect(sent.some((m) => m.type === 'chooseOrder')).toBe(false);

    const goodOrder = await findTool(tools, 'choose_order').execute({ orderId: 42 });
    expect(goodOrder.isError).toBeUndefined();
    expect(sent).toContainEqual({ type: 'chooseOrder', orderId: 42 });

    // toggle_copilot: explicit on + implicit toggle off
    const cpOn = await findTool(tools, 'toggle_copilot').execute({ enabled: true });
    expect(cpOn.isError).toBeUndefined();
    expect(parseJson(cpOn)).toEqual({ ok: true, enabled: true });
    expect(sent).toContainEqual({ type: 'agentCommand', vid: 'DRV-1', directive: { autopilot: true } });

    const cpToggleOff = await findTool(tools, 'toggle_copilot').execute({});
    expect(cpToggleOff.isError).toBeUndefined();
    expect(parseJson(cpToggleOff)).toEqual({ ok: true, enabled: false });
    expect(sent).toContainEqual({ type: 'agentCommand', vid: 'DRV-1', directive: { autopilot: false } });

    // set_chassis: refuses honestly mid-run on a started timed run (never fakes ok)
    const lockedChassisRes = await findTool(tools, 'set_chassis').execute({ chassis: 'speedster' });
    expect(lockedChassisRes.isError).toBe(true);
    expect(String(parseJson(lockedChassisRes).error)).toMatch(/chassis_locked_mid_run/i);
    expect(sent.some((m) => m.type === 'setChassis')).toBe(false);

    // set_chassis: succeeds before timed clock starts (runStartedAt/runEndsAt null)
    const me = store.myVehicle()!;
    me.runStartedAt = null;
    me.runEndsAt = null;
    const chassisRes = await findTool(tools, 'set_chassis').execute({ chassis: 'speedster' });
    expect(chassisRes.isError).toBeUndefined();
    expect(sent).toContainEqual({ type: 'setChassis', chassis: 'speedster' });

    // set_chassis: refuses when switching to speedster while carrying > 1 pallet
    me.cargo = [{ id: 1 } as never, { id: 2 } as never];
    const heavyChassisRes = await findTool(tools, 'set_chassis').execute({ chassis: 'speedster' });
    expect(heavyChassisRes.isError).toBe(true);
    expect(String(parseJson(heavyChassisRes).error)).toMatch(/Drop cargo/i);
    me.cargo = [{ id: 1 } as never];

    // set_chassis: refuses when runFinished is true; succeeds in freerange when active
    me.runFinished = true;
    const finishedChassisRes = await findTool(tools, 'set_chassis').execute({ chassis: 'reach' });
    expect(finishedChassisRes.isError).toBe(true);
    expect(String(parseJson(finishedChassisRes).error)).toMatch(/chassis_locked_mid_run/i);
    me.runFinished = false;
    me.runMode = 'freerange';
    me.runStartedAt = 10;
    const freeRangeChassisRes = await findTool(tools, 'set_chassis').execute({ chassis: 'reach' });
    expect(freeRangeChassisRes.isError).toBeUndefined();
    expect(sent).toContainEqual({ type: 'setChassis', chassis: 'reach' });
    me.runMode = 'blitz';
    me.runStartedAt = null;

    // honk: succeeds, then rejects inside 2s cooldown, then succeeds after cooldown
    const honk1 = await findTool(tools, 'honk').execute({});
    expect(honk1.isError).toBeUndefined();
    const honkCooldown = await findTool(tools, 'honk').execute({});
    expect(honkCooldown.isError).toBe(true);
    expect(String(parseJson(honkCooldown).error)).toMatch(/cooldown/i);
    fakeNow += 2_500;
    const honk2 = await findTool(tools, 'honk').execute({});
    expect(honk2.isError).toBeUndefined();
    expect(sent.filter((m) => m.type === 'honk')).toHaveLength(2);

    // vote_coop_perk: refuses when no intermission is active, succeeds for offered option
    const voteBeforeWave = await findTool(tools, 'vote_coop_perk').execute({ mutator: 'turbo_chargers' });
    expect(voteBeforeWave.isError).toBe(true);

    store.coopWave = {
      active: true,
      wave: 2,
      quota: 20,
      delivered: 20,
      waveStartedAt: 10,
      waveEndsAt: 100,
      intermissionEndsAt: 108,
      activeMutators: [],
      voteOptions: ['turbo_chargers', 'express_docks', 'blackout_2x'],
      voteCounts: { turbo_chargers: 0, express_docks: 0, blackout_2x: 0 },
      failedAt: null,
      participants: 2,
    };
    const voteNotOffered = await findTool(tools, 'vote_coop_perk').execute({ mutator: 'double_p0' });
    expect(voteNotOffered.isError).toBe(true);
    const voteValid = await findTool(tools, 'vote_coop_perk').execute({ mutator: 'turbo_chargers' });
    expect(voteValid.isError).toBeUndefined();
    expect(sent).toContainEqual({ type: 'voteCoopPerk', mutator: 'turbo_chargers' });

    // start_commander_run + command_squad_truck + active-commander mode guards
    const cmdStart = await findTool(tools, 'start_commander_run').execute({ trucks: SAMPLE_TRUCKS });
    expect(cmdStart.isError).toBeUndefined();
    expect(sent).toContainEqual({ type: 'startCommanderRun', trucks: SAMPLE_TRUCKS });

    const cmdBeforeSquad = await findTool(tools, 'command_squad_truck').execute({
      vid: 'CMD-1',
      directive: { strategy: 'Sprinter' },
    });
    expect(cmdBeforeSquad.isError).toBe(true);

    store.commanderSquad = {
      active: true,
      commanderPublicId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
      commanderName: 'Ace-Fork-1',
      runStartedAt: 50,
      runEndsAt: 350,
      squadVids: ['CMD-1', 'CMD-2', 'CMD-3'],
      deliveries: 0,
      onTime: 0,
      incidents: 0,
      score: 0,
      ordersPerHr: 0,
      onTimePct: 100,
      finished: false,
    };
    const cmdWrongTruck = await findTool(tools, 'command_squad_truck').execute({
      vid: 'AI-99',
      directive: { strategy: 'Sprinter' },
    });
    expect(cmdWrongTruck.isError).toBe(true);

    const cmdValid = await findTool(tools, 'command_squad_truck').execute({
      vid: 'CMD-2',
      directive: { strategy: 'Batcher', focusZones: ['A'] },
    });
    expect(cmdValid.isError).toBeUndefined();
    expect(sent).toContainEqual({
      type: 'commanderOrder',
      vid: 'CMD-2',
      directive: { strategy: 'Batcher', focusZones: ['A'] },
    });

    // While Shift Commander is active, starting another run or Co-Op wave refuses honestly
    const dupCmd = await findTool(tools, 'start_commander_run').execute({ trucks: SAMPLE_TRUCKS });
    expect(dupCmd.isError).toBe(true);
    const coopBlocked = await findTool(tools, 'start_coop_wave').execute({});
    expect(coopBlocked.isError).toBe(true);
  });

  it('refuses driving-only tools when connected as a spectator without a forklift', async () => {
    const { sent, tools } = createLiveBridgeHarness({ connected: true, driving: false });

    for (const [name, args] of [
      ['choose_order', { orderId: 42 }],
      ['toggle_copilot', { enabled: true }],
      ['honk', {}],
    ] as const) {
      const res = await findTool(tools, name).execute(args);
      expect(res.isError, `${name} must refuse for spectators`).toBe(true);
      expect(parseJson(res).ok).toBe(false);
    }
    expect(sent).toHaveLength(0);
  });
});
