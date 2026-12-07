import { describe, expect, it } from 'vitest';
import {
  ClientMessageSchema,
  COMMANDER_STRATEGIES,
  CommanderLeaderboardEntrySchema,
  CommanderLeaderboardResponseSchema,
  CommanderOrderMessageSchema,
  CommanderSquadStateSchema,
  CommanderTruckSpecSchema,
  COOP_MUTATOR_CATALOG,
  COOP_MUTATOR_IDS,
  CoopHallEntrySchema,
  CoopHallResponseSchema,
  CoopMutatorCatalogItemSchema,
  CoopMutatorIdSchema,
  CoopWaveStateSchema,
  CreateHeatRoomRequestSchema,
  DailyGhostEntrySchema,
  DailyGhostsResponseSchema,
  DeltaMessageSchema,
  getCoopMutator,
  HEAT_PHASES,
  HeatListResponseSchema,
  HeatPhaseSchema,
  HeatPlayerStandingSchema,
  HeatRoomResponseSchema,
  HeatRoomStateSchema,
  isTimedRun,
  JoinHeatRoomMessageSchema,
  JoinRequestSchema,
  LeaveHeatRoomMessageSchema,
  QuantisedVehicleDeltaSchema,
  RUN_MODES,
  RunModeSchema,
  StartCommanderRunMessageSchema,
  StartCoopWaveMessageSchema,
  StartHeatRoomMessageSchema,
  SubmitDailyGhostMessageSchema,
  TicketPayloadSchema,
  TRIAL_MEDALS,
  TRIAL_PACK_IDS,
  TrialMedalSchema,
  TrialPackIdSchema,
  VoteCoopPerkMessageSchema,
  WeeklyTrialResponseSchema,
  WorldSnapshotDeltaSchema,
} from '../src/index.js';

describe('@warehouse/protocol: Wave 2 Flagship Mode Contracts', () => {
  describe('RunMode & isTimedRun', () => {
    it('supports all 6 canonical run modes and keeps timed-run semantics on blitz, daily, and heat', () => {
      expect(RUN_MODES).toEqual(['blitz', 'freerange', 'daily', 'coop', 'heat', 'commander']);
      for (const mode of RUN_MODES) {
        expect(RunModeSchema.parse(mode)).toBe(mode);
      }
      expect(RunModeSchema.safeParse('sandbox').success).toBe(false);

      expect(isTimedRun('blitz')).toBe(true);
      expect(isTimedRun('daily')).toBe(true);
      expect(isTimedRun('heat')).toBe(true);
      expect(isTimedRun('freerange')).toBe(false);
      expect(isTimedRun('coop')).toBe(false);
      expect(isTimedRun('commander')).toBe(false);
      expect(isTimedRun(null)).toBe(false);
      expect(isTimedRun(undefined)).toBe(false);
    });
  });

  describe('Co-Op Shift Quota Waves', () => {
    it('validates the full mutator catalog and lookup helper', () => {
      expect(COOP_MUTATOR_IDS).toEqual([
        'turbo_chargers',
        'overclock_conveyors',
        'double_p0',
        'blackout_2x',
        'express_docks',
        'extra_fork_reach',
      ]);
      expect(COOP_MUTATOR_CATALOG.length).toBe(COOP_MUTATOR_IDS.length);

      for (const id of COOP_MUTATOR_IDS) {
        expect(CoopMutatorIdSchema.parse(id)).toBe(id);
        const item = getCoopMutator(id);
        expect(item).toBeDefined();
        expect(CoopMutatorCatalogItemSchema.parse(item)).toEqual(item);
      }
      expect(CoopMutatorIdSchema.safeParse('god_mode').success).toBe(false);
    });

    it('round-trips CoopWaveState, CoopHallEntry, and CoopHallResponse', () => {
      const waveState = {
        active: true,
        wave: 3,
        quota: 28,
        delivered: 19,
        waveStartedAt: 120,
        waveEndsAt: 300,
        intermissionEndsAt: null,
        activeMutators: ['turbo_chargers' as const, 'double_p0' as const],
        voteOptions: ['blackout_2x' as const, 'express_docks' as const],
        voteCounts: { blackout_2x: 2, express_docks: 1 },
        myVote: 'blackout_2x' as const,
        score: 1450,
        bestWave: 5,
        failedAt: null,
      };
      expect(CoopWaveStateSchema.parse(waveState)).toEqual(waveState);

      const entry = {
        id: 'coop-1',
        rank: 1,
        siteId: 'den-1',
        wave: 7,
        score: 4820,
        delivered: 112,
        players: ['Turbo-Badger', 'Crisp-Falcon'],
        mutators: ['turbo_chargers' as const, 'blackout_2x' as const],
        endedAt: 1_765_000_000_000,
      };
      expect(CoopHallEntrySchema.parse(entry)).toEqual(entry);
      expect(CoopHallResponseSchema.parse({ entries: [entry], siteId: 'den-1' })).toEqual({
        entries: [entry],
        siteId: 'den-1',
      });
    });

    it('validates Co-Op client messages', () => {
      const voteMsg = { type: 'voteCoopPerk' as const, mutator: 'extra_fork_reach' as const };
      expect(VoteCoopPerkMessageSchema.parse(voteMsg)).toEqual(voteMsg);
      expect(ClientMessageSchema.parse(voteMsg)).toEqual(voteMsg);
      expect(VoteCoopPerkMessageSchema.safeParse({ type: 'voteCoopPerk', mutator: 'nope' }).success).toBe(false);

      const startMsg = { type: 'startCoopWave' as const };
      expect(StartCoopWaveMessageSchema.parse(startMsg)).toEqual(startMsg);
      expect(ClientMessageSchema.parse(startMsg)).toEqual(startMsg);
    });
  });

  describe('Daily Ghost Racing & Synced Blitz Heats', () => {
    it('round-trips DailyGhostEntry, DailyGhostsResponse, and SubmitDailyGhostMessage', () => {
      const entry = {
        publicId: 'p1_abcdefghijklmnopqrstuv',
        name: 'Turbo-Badger',
        score: 1620,
        deliveries: 24,
        track: 'AQIDBAUGBwg',
        updatedAt: 1_765_000_000_000,
      };
      expect(DailyGhostEntrySchema.parse(entry)).toEqual(entry);

      const response = {
        dayKey: '2026-12-07',
        leader: entry,
        myBest: null,
      };
      expect(DailyGhostsResponseSchema.parse(response)).toEqual(response);
      expect(DailyGhostsResponseSchema.safeParse({ ...response, dayKey: '2026/12/07' }).success).toBe(false);

      const submitMsg = {
        type: 'submitDailyGhost' as const,
        dayKey: '2026-12-07',
        track: 'AQIDBAUGBwg',
      };
      expect(SubmitDailyGhostMessageSchema.parse(submitMsg)).toEqual(submitMsg);
      expect(ClientMessageSchema.parse(submitMsg)).toEqual(submitMsg);
      expect(
        SubmitDailyGhostMessageSchema.safeParse({
          type: 'submitDailyGhost',
          dayKey: '2026-12-07',
          track: 'a'.repeat(24001),
        }).success,
      ).toBe(false);
    });

    it('validates HeatRoomState, defaults maxPlayers=8, and validates Heat HTTP/WS contracts', () => {
      expect(HEAT_PHASES).toEqual(['lobby', 'countdown', 'live', 'podium']);
      for (const phase of HEAT_PHASES) {
        expect(HeatPhaseSchema.parse(phase)).toBe(phase);
      }

      const standing = {
        publicId: 'p1_abcdefghijklmnopqrstuv',
        name: 'Turbo-Badger',
        pts: 890,
        deliveries: 14,
        rank: 1,
        finished: false,
      };
      expect(HeatPlayerStandingSchema.parse(standing)).toEqual(standing);

      const roomParsed = HeatRoomStateSchema.parse({
        roomCode: 'DEN77',
        siteId: 'den-1',
        isPublic: true,
        phase: 'live',
        seed: 90210,
        startsAt: 1_765_000_010_000,
        endsAt: 1_765_000_190_000,
        players: [standing],
        hostPublicId: standing.publicId,
      });
      expect(roomParsed.maxPlayers).toBe(8);

      const createReq = CreateHeatRoomRequestSchema.parse({ siteId: 'slc-2' });
      expect(createReq).toEqual({ siteId: 'slc-2', isPublic: true, maxPlayers: 8 });
      expect(HeatRoomResponseSchema.parse({ room: roomParsed, joinUrl: '/?room=DEN77' }).room.roomCode).toBe('DEN77');
      expect(HeatListResponseSchema.parse({ rooms: [roomParsed] }).rooms).toHaveLength(1);

      expect(JoinHeatRoomMessageSchema.parse({ type: 'joinHeatRoom', roomCode: 'DEN77' }).roomCode).toBe('DEN77');
      expect(JoinHeatRoomMessageSchema.safeParse({ type: 'joinHeatRoom', roomCode: 'AB' }).success).toBe(false);
      expect(LeaveHeatRoomMessageSchema.parse({ type: 'leaveHeatRoom' }).type).toBe('leaveHeatRoom');
      expect(StartHeatRoomMessageSchema.parse({ type: 'startHeatRoom', roomCode: 'DEN77' }).roomCode).toBe('DEN77');

      // JoinRequest & TicketPayload support optional roomCode for `?room=XXXX` direct joins
      expect(JoinRequestSchema.parse({ clientId: 'client-heat-1', mode: 'heat', roomCode: 'DEN77' }).roomCode).toBe(
        'DEN77',
      );
      expect(
        TicketPayloadSchema.parse({
          clientId: 'client-heat-1',
          name: 'Turbo-Badger',
          siteId: 'den-1',
          isBot: false,
          exp: 1_765_000_060_000,
          runMode: 'heat',
          roomCode: 'DEN77',
        }).roomCode,
      ).toBe('DEN77');
    });
  });

  describe('Multi-Site Floor Trials', () => {
    it('validates pack IDs, medal tiers, and WeeklyTrialResponse', () => {
      expect(TRIAL_PACK_IDS).toEqual(['den-1', 'slc-2', 'phx-3', 'abq-4', 'custom']);
      for (const packId of TRIAL_PACK_IDS) {
        expect(TrialPackIdSchema.parse(packId)).toBe(packId);
      }
      expect(TRIAL_MEDALS).toEqual(['none', 'bronze', 'silver', 'gold', 'platinum']);
      for (const medal of TRIAL_MEDALS) {
        expect(TrialMedalSchema.parse(medal)).toBe(medal);
      }

      const weekly = {
        weekKey: '2026-W49',
        levelId: 'phx-cleanroom-sprint',
        siteId: 'phx-3',
        label: 'Phoenix Airlock Dash',
        leaderboard: [
          {
            publicId: 'p1_abcdefghijklmnopqrstuv',
            name: 'Turbo-Badger',
            time: 42.3,
            stars: 3,
            medal: 'platinum' as const,
            strikes: 0,
          },
        ],
      };
      expect(WeeklyTrialResponseSchema.parse(weekly)).toEqual(weekly);
    });
  });

  describe('Shift Commander Mode', () => {
    it('validates 3-truck specs, squad state, leaderboard, and client WS commands', () => {
      expect(COMMANDER_STRATEGIES).toEqual(['Sprinter', 'Batcher', 'Steady', 'Opportunist', 'Strategist']);

      const trucks = [
        { chassis: 'speedster' as const, strategy: 'Sprinter' as const, focusZone: 'A' },
        { chassis: 'reach' as const, strategy: 'Batcher' as const, focusBay: 'E1' },
        { chassis: 'counterbalance' as const, strategy: 'Strategist' as const },
      ];
      for (const t of trucks) {
        expect(CommanderTruckSpecSchema.parse(t)).toEqual(t);
      }

      const startMsg = { type: 'startCommanderRun' as const, trucks };
      expect(StartCommanderRunMessageSchema.parse(startMsg)).toEqual(startMsg);
      expect(ClientMessageSchema.parse(startMsg)).toEqual(startMsg);
      // Must be exactly 3 trucks
      expect(StartCommanderRunMessageSchema.safeParse({ type: 'startCommanderRun', trucks: trucks.slice(0, 2) }).success).toBe(
        false,
      );

      const orderMsg = {
        type: 'commanderOrder' as const,
        vid: 'CMD-02',
        directive: { autopilot: true, strategy: 'Batcher' as const, priority: 'high_value' as const },
      };
      expect(CommanderOrderMessageSchema.parse(orderMsg)).toEqual(orderMsg);
      expect(ClientMessageSchema.parse(orderMsg)).toEqual(orderMsg);

      const squad = {
        active: true,
        commanderPublicId: 'p1_abcdefghijklmnopqrstuv',
        commanderName: 'Turbo-Badger',
        runStartedAt: 100,
        runEndsAt: 280,
        squadVids: ['CMD-01', 'CMD-02', 'CMD-03'],
        deliveries: 31,
        onTime: 29,
        incidents: 1,
        score: 2140,
        ordersPerHr: 62.0,
        onTimePct: 93.5,
        finished: false,
      };
      expect(CommanderSquadStateSchema.parse(squad)).toEqual(squad);
      expect(CommanderSquadStateSchema.safeParse({ ...squad, onTimePct: 105 }).success).toBe(false);

      const lbEntry = {
        rank: 1,
        publicId: squad.commanderPublicId,
        name: squad.commanderName,
        siteId: 'abq-4',
        score: 2140,
        deliveries: 31,
        ordersPerHr: 62.0,
        onTimePct: 93.5,
      };
      expect(CommanderLeaderboardEntrySchema.parse(lbEntry)).toEqual(lbEntry);
      expect(CommanderLeaderboardResponseSchema.parse({ leaderboard: [lbEntry] }).leaderboard).toHaveLength(1);
    });
  });

  describe('Server Delta, Snapshot & Vehicle Extensions', () => {
    it('validates Wave 2 extensions on DeltaMessage, WorldSnapshotDelta, and QuantisedVehicleDelta', () => {
      const vehicle = {
        id: 'CMD-01',
        qx: 320,
        qy: 640,
        heatRoomCode: 'DEN77',
        commanderId: 'p1_abcdefghijklmnopqrstuv',
        isCommanderSquad: true,
      };
      expect(QuantisedVehicleDeltaSchema.parse(vehicle)).toEqual(vehicle);

      const coopWave = {
        active: true,
        wave: 2,
        quota: 18,
        delivered: 10,
        waveStartedAt: 60,
        waveEndsAt: 180,
        intermissionEndsAt: null,
        activeMutators: ['turbo_chargers' as const],
        voteOptions: [],
        voteCounts: {},
        score: 640,
        bestWave: 2,
      };
      const heatRoom = {
        roomCode: 'DEN77',
        siteId: 'den-1',
        isPublic: true,
        phase: 'countdown' as const,
        seed: 42,
        startsAt: 1_765_000_010_000,
        endsAt: 1_765_000_190_000,
        players: [],
        maxPlayers: 8,
      };
      const commanderSquad = {
        active: true,
        commanderPublicId: 'p1_abcdefghijklmnopqrstuv',
        commanderName: 'Turbo-Badger',
        runStartedAt: 10,
        runEndsAt: 190,
        squadVids: ['CMD-01', 'CMD-02', 'CMD-03'],
        deliveries: 12,
        onTime: 12,
        incidents: 0,
        score: 880,
        ordersPerHr: 48,
        onTimePct: 100,
        finished: false,
      };

      const delta = DeltaMessageSchema.parse({
        type: 'delta',
        t: 120,
        vehicles: [vehicle],
        events: [],
        coopWave,
        heatRoom,
        commanderSquad,
      });
      expect(delta.coopWave?.wave).toBe(2);
      expect(delta.heatRoom?.roomCode).toBe('DEN77');
      expect(delta.commanderSquad?.squadVids).toHaveLength(3);

      const snap = WorldSnapshotDeltaSchema.parse({
        version: 5,
        coopWave: null,
        heatRoom,
        commanderSquad: null,
      });
      expect(snap.coopWave).toBeNull();
      expect(snap.heatRoom?.phase).toBe('countdown');
      expect(snap.commanderSquad).toBeNull();
    });
  });
});
