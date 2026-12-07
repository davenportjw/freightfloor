/**
 * Wave 2 Frontend Integration unit tests:
 * - State/delta merging for `coopWave`, `heatRoom`, `commanderSquad`, and vehicle Wave 2 fields
 * - `effectiveNightFactor` `blackout_2x` darkening (>= 0.68)
 * - `computeForkCamPipRect` Wave 1 Opus nit (bottom stays >= 8 px above docked Lift gauge top)
 * - `?room=XXXX` boot URL parsing (`parseBootRoomCode`) & `NetClient.join` `roomCode` forwarding
 * - All 8 Wave 2 WS senders + Unified Mode Picker routing in `createSessionActions`
 * - Wave 2 HTTP helpers surfacing real errors with zero fabricated data
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ClientMessage,
  CommanderSquadState,
  CoopWaveState,
  DeltaMessage,
  HeatRoomState,
} from '@warehouse/protocol';
import { createWorld, serialize } from '@warehouse/sim';
import { parseBootRoomCode } from '../../src/main.js';
import {
  createHeatRoom,
  fetchCommanderLeaderboard,
  fetchCoopHall,
  fetchDailyGhosts,
  fetchHeats,
  fetchWeeklyTrial,
  NetClient,
  postDailyGhost,
} from '../../src/net.js';
import { createSessionActions } from '../../src/sessionActions.js';
import { applyCoopWaveDelta, applyQuantisedDelta, ClientStore } from '../../src/state.js';
import { RackLiftController } from '../../src/ui/rackLiftMinigame.js';
import { computeForkCamPipRect, effectiveNightFactor } from '../../src/webgl/unifiedRenderer.js';

function dockedLiftGaugeTop(vw: number, vh: number): number {
  const compact = vw <= 680;
  const trackH = compact ? 150 : 180;
  const cardH = trackH + 30;
  return Math.max(
    compact ? 96 : 104,
    Math.min(vh - cardH - (compact ? 170 : 72), vh * 0.5 - cardH / 2 + 60),
  );
}

describe('Wave 2 state/delta & ClientStore merging', () => {
  it('merges coopWave, heatRoom, commanderSquad and vehicle Wave 2 fields in welcome and delta', () => {
    const store = new ClientStore();
    const w = createWorld({ seed: 7, siteId: 'den-1' });
    const coopWave: CoopWaveState = {
      active: true,
      wave: 2,
      quota: 22,
      delivered: 11,
      waveStartedAt: 100,
      waveEndsAt: 220,
      intermissionEndsAt: null,
      activeMutators: ['turbo_chargers', 'blackout_2x'],
      voteOptions: [],
      voteCounts: {},
      score: 480,
      bestWave: 2,
      failedAt: null,
    };
    const heatRoom: HeatRoomState = {
      roomCode: 'AB12',
      siteId: 'den-1',
      isPublic: false,
      phase: 'live',
      seed: 42,
      startsAt: 100,
      endsAt: 280,
      players: [{ publicId: 'p1_aaaaaaaaaaaaaaaaaaaaaa', name: 'Ace', pts: 120, deliveries: 4, rank: 1 }],
      hostPublicId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
      maxPlayers: 8,
    };
    const commanderSquad: CommanderSquadState = {
      active: true,
      commanderPublicId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
      commanderName: 'Ace',
      runStartedAt: 50,
      runEndsAt: 350,
      squadVids: ['CMD-1', 'CMD-2', 'CMD-3'],
      deliveries: 9,
      onTime: 9,
      incidents: 0,
      score: 340,
      ordersPerHr: 18,
      onTimePct: 100,
      finished: false,
    };

    const err = store.applyWelcome({
      type: 'welcome',
      you: {
        clientId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
        name: 'Ace',
        vid: 'DRV-1',
        role: 'driver',
        siteId: 'den-1',
      },
      snapshot: {
        ...serialize(w),
        coopWave,
        heatRoom,
        commanderSquad,
      },
    });
    expect(err).toBeNull();
    expect(store.coopWave?.wave).toBe(2);
    expect(store.world.coopWave?.activeMutators).toEqual(['turbo_chargers', 'blackout_2x']);
    expect(store.heatRoom?.roomCode).toBe('AB12');
    expect(store.commanderSquad?.squadVids).toEqual(['CMD-1', 'CMD-2', 'CMD-3']);

    // Apply delta updating vehicle Wave 2 fields and finishing commander run
    const delta: DeltaMessage = {
      type: 'delta',
      t: 355,
      vehicles: [
        {
          id: 'DRV-1',
          qx: 320,
          qy: 320,
          human: true,
          runMode: 'heat',
          heatRoomCode: 'AB12',
        },
        {
          id: 'CMD-1',
          qx: 352,
          qy: 352,
          human: false,
          runMode: 'commander',
          commanderId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
          isCommanderSquad: true,
        },
      ],
      events: [],
      coopWave: { ...coopWave, delivered: 22, intermissionEndsAt: 363, voteOptions: ['double_p0', 'express_docks', 'extra_fork_reach'] },
      heatRoom: { ...heatRoom, phase: 'podium' },
      commanderSquad: { ...commanderSquad, active: false, finished: true, score: 510 },
    };
    store.applyDelta(delta);

    const drv = store.vehicle('DRV-1')!;
    expect(drv.runMode).toBe('heat');
    expect(drv.heatRoomCode).toBe('AB12');
    const cmd1 = store.vehicle('CMD-1')!;
    expect(cmd1.runMode).toBe('commander');
    expect(cmd1.commanderId).toBe('p1_aaaaaaaaaaaaaaaaaaaaaa');
    expect(cmd1.isCommanderSquad).toBe(true);
    expect(store.coopWave?.intermissionEndsAt).toBe(363);
    expect(store.heatRoom?.phase).toBe('podium');
    expect(store.isCommanderModalOpen()).toBe(true);
    expect(store.topLayer()).toBe('commanderSetup');

    // Dismissing finished summary clears commanderSetup layer
    store.ui.commanderSummaryDismissedAt = 350;
    expect(store.isCommanderModalOpen()).toBe(false);

    // Clearing coopWave via null delta
    applyCoopWaveDelta(store.world, null);
    expect(store.world.coopWave).toBeNull();

    // Direct applyQuantisedDelta preserves coop runMode
    applyQuantisedDelta(store.world, [{ id: 'DRV-1', runMode: 'coop' }], 'DRV-1', store.overlays, store.side);
    expect(store.vehicle('DRV-1')?.runMode).toBe('coop');
  });
});

describe('Wave 2 renderer hooks (blackout_2x + Fork Cam PiP clamp)', () => {
  it('effectiveNightFactor raises darkness to >= 0.68 when blackout_2x Co-Op mutator is active', () => {
    expect(effectiveNightFactor(0.05, undefined, null, true)).toBeGreaterThanOrEqual(0.68);
    expect(effectiveNightFactor(0.05, undefined, null, false)).toBeCloseTo(0.05, 5);
    expect(effectiveNightFactor(0.85, undefined, null, true)).toBeCloseTo(0.85, 5);
    expect(effectiveNightFactor(0.1, 6, null, true)).toBeCloseTo(0.92, 5);
  });

  it('computeForkCamPipRect clamps PiP bottom at least 8 px above the docked Lift gauge top across viewports', () => {
    const cases: Array<[number, number, number | null]> = [
      [1440, 900, 120],
      [1440, 900, 320],
      [1280, 720, 260],
      [1024, 600, 220],
      [390, 844, 240],
    ];
    for (const [vw, vh, contractsBottom] of cases) {
      const rect = computeForkCamPipRect(vw, vh, contractsBottom);
      const gaugeTop = dockedLiftGaugeTop(vw, vh);
      expect(rect.y + rect.h, `${vw}x${vh} (contractsBottom=${contractsBottom})`).toBeLessThanOrEqual(gaugeTop - 8);
      expect(rect.y).toBeGreaterThanOrEqual(16);
      expect(rect.w).toBeGreaterThan(0);
      expect(rect.h).toBeGreaterThan(0);
    }
  });
});

describe('Wave 2 ?room= URL parsing & Session Actions WS wiring', () => {
  it('parseBootRoomCode extracts and normalizes valid ?room= codes and rejects invalid inputs', () => {
    expect(parseBootRoomCode('?room=ab12')).toBe('AB12');
    expect(parseBootRoomCode('?site=slc-2&room=heat-99')).toBe('HEAT-99');
    expect(parseBootRoomCode('?room=ab')).toBeNull();
    expect(parseBootRoomCode('?other=1')).toBeNull();
    expect(parseBootRoomCode('')).toBeNull();
  });

  it('wires all 8 Wave 2 WS senders and Unified Mode Picker actions cleanly', () => {
    const store = new ClientStore();
    store.welcomed = true;
    store.you = {
      clientId: 'p1_aaaaaaaaaaaaaaaaaaaaaa',
      name: 'Ace',
      vid: 'DRV-1',
      role: 'driver',
      siteId: 'den-1',
    };
    store.myVid = 'DRV-1';
    store.world.vehicles = [
      { id: 'DRV-1', human: true, runMode: 'blitz', runFinished: false } as never,
    ];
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
      getDisplayName: () => 'Ace',
      setDisplayName: vi.fn(),
      validateDisplayName: (n) => ({ ok: true, name: n }),
      setLastOrderAt: vi.fn(),
      setDepletedRunVid: vi.fn(),
      setRejoinFinishedVid: vi.fn(),
    });

    actions.startCoopWave?.();
    actions.voteCoopPerk?.('blackout_2x');
    actions.joinHeatRoom?.('ab12');
    actions.leaveHeatRoom?.();
    actions.startHeatRoom?.('ab12');
    actions.startCommanderRun?.([
      { chassis: 'counterbalance', strategy: 'Steady' },
      { chassis: 'reach', strategy: 'Batcher', focusZone: 'C' },
      { chassis: 'speedster', strategy: 'Sprinter', focusBay: 'E1' },
    ]);
    actions.commanderOrder?.('CMD-1', { strategy: 'Sprinter', priority: 'p0_first' });
    actions.submitDailyGhost?.('2026-12-07', 'abc123track');

    expect(sent.map((m) => m.type)).toEqual([
      'startCoopWave',
      'voteCoopPerk',
      'joinHeatRoom',
      'leaveHeatRoom',
      'startHeatRoom',
      'startCommanderRun',
      'commanderOrder',
      'submitDailyGhost',
    ]);
    expect(sent[2]).toEqual({ type: 'joinHeatRoom', roomCode: 'AB12' });
    expect(sent[4]).toEqual({ type: 'startHeatRoom', roomCode: 'AB12' });

    // Mode picker routing opens modals cleanly
    actions.selectGameMode?.('heat');
    expect(store.ui.heatLobbyOpen).toBe(true);
    actions.selectGameMode?.('commander');
    expect(store.ui.commanderSetupOpen).toBe(true);
    expect(store.ui.heatLobbyOpen).toBe(false);
  });
});

describe('Wave 2 HTTP helpers & NetClient roomCode forwarding', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it('surfaces real HTTP errors on all Wave 2 endpoints without fabricating fallback data', async () => {
    globalThis.fetch = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ error: 'store_down', message: 'Store unavailable' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const results = await Promise.all([
      fetchHeats(),
      createHeatRoom({ isPublic: false }),
      fetchDailyGhosts('2026-12-07', 'client-1'),
      postDailyGhost({
        dayKey: '2026-12-07',
        clientId: 'client-1',
        name: 'Ace',
        score: 200,
        deliveries: 8,
        track: 'track',
      }),
      fetchCommanderLeaderboard(),
      fetchWeeklyTrial(),
      fetchCoopHall(),
    ]);

    for (const r of results) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain('Store unavailable');
    }
  });

  it('forwards optional roomCode into POST /api/join for ?room=XXXX friend room links', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'unavailable', message: 'test stop' }), { status: 503 }),
    );
    globalThis.fetch = fetchSpy;

    const net = new NetClient(
      () => ({ clientId: 'cid-1', name: 'Ace', runMode: 'heat' }),
      { onMessage: vi.fn(), onStatus: vi.fn() },
    );

    await expect(net.join(undefined, { roomCode: 'HEAT42', runMode: 'heat' })).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.roomCode).toBe('HEAT42');
    expect(body.runMode).toBe('heat');
  });
});
