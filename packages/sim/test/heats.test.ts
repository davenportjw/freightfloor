import { describe, expect, it } from 'vitest';
import { HeatRoomStateSchema } from '@warehouse/protocol';
import { createWorld, spawnPlayerVehicle } from '../src/engine.js';
import {
  computeHeatStandings,
  createOrJoinHeatRoom,
  HEAT_COUNTDOWN_MIN,
  HEAT_DURATION_MIN,
  HEAT_PODIUM_TTL_MIN,
  HEAT_PUBLIC_INTERVAL_MS,
  heatDeckForSeed,
  heatRoomForPlayer,
  heatRoomForVehicle,
  leaveHeatRoom,
  nextPublicHeatSlotMs,
  startHeatRoom,
  stepHeatRooms,
} from '../src/engine/heats.js';

describe('Synchronized 3-Min Blitz Heats engine', () => {
  it('creates a private room in lobby, caps at maxPlayers (8), and assigns v.heatRoomCode', () => {
    const w = createWorld({ siteId: 'den-1', seed: 101 });
    const v1 = spawnPlayerVehicle(w, { clientId: 'c1', name: 'Ace' })!;
    const v2 = spawnPlayerVehicle(w, { clientId: 'c2', name: 'Bo' })!;

    const r1 = createOrJoinHeatRoom(w, {
      roomCode: '  k7m4p2  ',
      publicId: v1.playerOpaqueId!,
      name: 'Ace',
      isPublic: false,
      seed: 4242,
    });
    expect(r1.ok).toBe(true);
    expect(r1.created).toBe(true);
    expect(r1.room?.roomCode).toBe('K7M4P2');
    expect(r1.room?.phase).toBe('lobby');
    expect(r1.room?.hostPublicId).toBe(v1.playerOpaqueId);
    expect(r1.room?.maxPlayers).toBe(8);
    expect(v1.heatRoomCode).toBe('K7M4P2');
    expect(HeatRoomStateSchema.parse(r1.room)).toBeTruthy();

    const r2 = createOrJoinHeatRoom(w, {
      roomCode: 'K7M4P2',
      publicId: v2.playerOpaqueId!,
      name: 'Bo',
    });
    expect(r2.ok).toBe(true);
    expect(r2.created).toBe(false);
    expect(r2.room?.players).toHaveLength(2);
    expect(v2.heatRoomCode).toBe('K7M4P2');

    // Idempotent rejoin does not duplicate player
    const r2Again = createOrJoinHeatRoom(w, {
      roomCode: 'K7M4P2',
      publicId: v2.playerOpaqueId!,
      name: 'Bo Updated',
    });
    expect(r2Again.ok).toBe(true);
    expect(r2Again.room?.players).toHaveLength(2);
    expect(r2Again.room?.players.find((p) => p.publicId === v2.playerOpaqueId)?.name).toBe('Bo Updated');

    // Fill up to default cap of 8
    for (let i = 3; i <= 8; i++) {
      const res = createOrJoinHeatRoom(w, {
        roomCode: 'K7M4P2',
        publicId: `p1_extra_${i}`,
        name: `Driver ${i}`,
      });
      expect(res.ok).toBe(true);
    }
    expect(w.heatRooms?.K7M4P2.players).toHaveLength(8);

    // 9th player is rejected
    const full = createOrJoinHeatRoom(w, {
      roomCode: 'K7M4P2',
      publicId: 'p1_extra_9',
      name: 'Driver 9',
    });
    expect(full.ok).toBe(false);
    expect(full.reason).toBe('room_full');

    // Invalid room code is rejected
    const bad = createOrJoinHeatRoom(w, {
      roomCode: 'AB',
      publicId: 'p1_bad',
      name: 'Bad',
    });
    expect(bad.ok).toBe(false);
    expect(bad.reason).toBe('invalid_room_code');
  });

  it('schedules public heats directly into countdown aligned to 4-min UTC slots', () => {
    const w = createWorld({ siteId: 'slc-2', seed: 202 });
    // 12:03:40 UTC -> next 4-min boundary is 12:04:00 UTC (20s away)
    const wallMs = Date.UTC(2026, 11, 7, 12, 3, 40);
    w.wallMs = wallMs;
    w.t = 50;

    expect(nextPublicHeatSlotMs(wallMs)).toBe(Date.UTC(2026, 11, 7, 12, 4, 0));
    expect(nextPublicHeatSlotMs(Date.UTC(2026, 11, 7, 12, 4, 0))).toBe(
      Date.UTC(2026, 11, 7, 12, 4, 0) + HEAT_PUBLIC_INTERVAL_MS,
    );

    const v1 = spawnPlayerVehicle(w, { clientId: 'c1', name: 'Ace' })!;
    const res = createOrJoinHeatRoom(w, {
      roomCode: 'PUB234',
      publicId: v1.playerOpaqueId!,
      name: 'Ace',
      isPublic: true,
    });

    expect(res.ok).toBe(true);
    expect(res.room?.phase).toBe('countdown');
    expect(res.room?.startsAt).toBe(70); // 50 + 20s
    expect(res.room?.endsAt).toBe(70 + HEAT_DURATION_MIN);
    expect(res.room?.isPublic).toBe(true);
  });

  it('handles leaveHeatRoom cleanly: reassigns host and deletes empty private rooms', () => {
    const w = createWorld({ siteId: 'den-1', seed: 303 });
    const v1 = spawnPlayerVehicle(w, { clientId: 'c1', name: 'Host' })!;
    const v2 = spawnPlayerVehicle(w, { clientId: 'c2', name: 'Guest' })!;

    createOrJoinHeatRoom(w, {
      roomCode: 'ROOM99',
      publicId: v1.playerOpaqueId!,
      name: 'Host',
      isPublic: false,
    });
    createOrJoinHeatRoom(w, {
      roomCode: 'ROOM99',
      publicId: v2.playerOpaqueId!,
      name: 'Guest',
    });

    // Host leaves -> Guest becomes host
    const l1 = leaveHeatRoom(w, v1.playerOpaqueId!, v1);
    expect(l1.ok).toBe(true);
    expect(l1.deleted).toBe(false);
    expect(v1.heatRoomCode).toBeNull();
    expect(w.heatRooms?.ROOM99.hostPublicId).toBe(v2.playerOpaqueId);
    expect(w.heatRooms?.ROOM99.players).toHaveLength(1);

    // Last player leaves private room -> room deleted
    const l2 = leaveHeatRoom(w, v2.playerOpaqueId!, v2);
    expect(l2.ok).toBe(true);
    expect(l2.deleted).toBe(true);
    expect(v2.heatRoomCode).toBeNull();
    expect(w.heatRooms?.ROOM99).toBeUndefined();

    // Public room persists even when empty (hostPublicId = null)
    createOrJoinHeatRoom(w, {
      roomCode: 'PUB999',
      publicId: v1.playerOpaqueId!,
      name: 'Host',
      isPublic: true,
    });
    const lPub = leaveHeatRoom(w, v1.playerOpaqueId!, v1);
    expect(lPub.ok).toBe(true);
    expect(lPub.deleted).toBe(false);
    expect(w.heatRooms?.PUB999).toBeDefined();
    expect(w.heatRooms?.PUB999.hostPublicId).toBeNull();
  });

  it('runs full lifecycle: lobby -> 5s countdown -> synced live Blitz + identical cards -> live standings -> podium -> GC', () => {
    const w = createWorld({ siteId: 'phx-3', seed: 404 });
    w.t = 10;
    const v1 = spawnPlayerVehicle(w, { clientId: 'c1', name: 'Ace' })!;
    const v2 = spawnPlayerVehicle(w, { clientId: 'c2', name: 'Bo' })!;
    const v3 = spawnPlayerVehicle(w, { clientId: 'c3', name: 'Cy' })!;

    // Give vehicles stale prior run stats to verify full reset on heat start
    v1.runPts = 999;
    v1.runDeliveries = 12;
    v1.battery = 35;
    v2.runPts = 450;
    v2.battery = 40;

    createOrJoinHeatRoom(w, {
      roomCode: 'BLITZ7',
      publicId: v1.playerOpaqueId!,
      name: 'Ace',
      isPublic: false,
      seed: 77777,
    });
    createOrJoinHeatRoom(w, {
      roomCode: 'BLITZ7',
      publicId: v2.playerOpaqueId!,
      name: 'Bo',
    });
    createOrJoinHeatRoom(w, {
      roomCode: 'BLITZ7',
      publicId: v3.playerOpaqueId!,
      name: 'Cy',
    });

    // Non-host cannot start private room
    const denied = startHeatRoom(w, 'BLITZ7', v2.playerOpaqueId!);
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('not_host');

    // Host starts -> 5-second countdown
    const started = startHeatRoom(w, 'BLITZ7', v1.playerOpaqueId!);
    expect(started.ok).toBe(true);
    expect(started.room?.phase).toBe('countdown');
    expect(started.room?.startsAt).toBe(10 + HEAT_COUNTDOWN_MIN);
    expect(started.room?.endsAt).toBe(10 + HEAT_COUNTDOWN_MIN + HEAT_DURATION_MIN);

    // Before startsAt, room stays in countdown
    w.t = 14.9;
    stepHeatRooms(w);
    expect(w.heatRooms?.BLITZ7.phase).toBe('countdown');

    // At startsAt, transition to live without perturbing w.rngState
    const rngBefore = w.rngState;
    w.t = 15;
    stepHeatRooms(w);
    expect(w.rngState).toBe(rngBefore);

    const room = w.heatRooms!.BLITZ7;
    expect(room.phase).toBe('live');
    expect(room.startsAt).toBe(15);
    expect(room.endsAt).toBe(15 + HEAT_DURATION_MIN);

    // All vehicles share exact synchronized clock, reset stats, full battery, and identical seeded 3-card hand
    const expectedTitles = heatDeckForSeed(77777);
    expect(expectedTitles).toHaveLength(3);
    for (const v of [v1, v2, v3]) {
      expect(v.runMode).toBe('heat');
      expect(v.runStartedAt).toBe(15);
      expect(v.runEndsAt).toBe(195);
      expect(v.runPts).toBe(0);
      expect(v.runDeliveries).toBe(0);
      expect(v.battery).toBe(100);
      expect(v.runFinished).toBe(false);
      const hand = w.cards[v.controlledByClientId!];
      expect(hand?.offer?.map((c) => c.title)).toEqual(expectedTitles);
    }

    // heat_start event emitted
    expect(w.events.some((e) => e.type === 'heat_start' && e.roomCode === 'BLITZ7')).toBe(true);

    // Late join rejected once live
    const lateJoin = createOrJoinHeatRoom(w, {
      roomCode: 'BLITZ7',
      publicId: 'p1_late',
      name: 'Late',
    });
    expect(lateJoin.ok).toBe(false);
    expect(lateJoin.reason).toBe('heat_already_started');

    // Simulate live scoring: Bo leads on pts, Ace & Cy tie on pts but Cy has more deliveries
    v1.runPts = 200;
    v1.runDeliveries = 3;
    v2.runPts = 310;
    v2.runDeliveries = 4;
    v3.runPts = 200;
    v3.runDeliveries = 5;

    w.t = 100;
    stepHeatRooms(w);
    expect(room.players.map((p) => ({ name: p.name, pts: p.pts, del: p.deliveries, rank: p.rank }))).toEqual([
      { name: 'Bo', pts: 310, del: 4, rank: 1 },
      { name: 'Cy', pts: 200, del: 5, rank: 2 },
      { name: 'Ace', pts: 200, del: 3, rank: 3 },
    ]);
    expect(heatRoomForVehicle(w, v2)?.roomCode).toBe('BLITZ7');
    expect(heatRoomForPlayer(w, v1.playerOpaqueId!)?.roomCode).toBe('BLITZ7');

    // At endsAt, transition to podium & emit heat_end
    w.t = 195;
    stepHeatRooms(w);
    expect(room.phase).toBe('podium');
    expect(room.players.every((p) => p.finished === true)).toBe(true);
    expect(v1.runFinished).toBe(true);
    expect(v2.runFinished).toBe(true);
    expect(w.events.some((e) => e.type === 'heat_end' && e.roomCode === 'BLITZ7' && e.winnerName === 'Bo')).toBe(true);

    // Still present before GC window expires
    w.t = 195 + HEAT_PODIUM_TTL_MIN - 1;
    stepHeatRooms(w);
    expect(w.heatRooms?.BLITZ7).toBeDefined();

    // Garbage-collected at endsAt + 120 game-min and vehicle heatRoomCode cleared
    w.t = 195 + HEAT_PODIUM_TTL_MIN;
    stepHeatRooms(w);
    expect(w.heatRooms?.BLITZ7).toBeUndefined();
    expect(v1.heatRoomCode).toBeNull();
    expect(v2.heatRoomCode).toBeNull();
    expect(v3.heatRoomCode).toBeNull();
  });

  it('computeHeatStandings breaks exact ties deterministically by publicId', () => {
    const w = createWorld({ siteId: 'abq-4', seed: 505 });
    const room = {
      roomCode: 'TIE123',
      siteId: 'abq-4' as const,
      isPublic: false,
      phase: 'podium' as const,
      seed: 1,
      startsAt: 0,
      endsAt: 180,
      maxPlayers: 8,
      hostPublicId: 'p1_b',
      players: [
        { publicId: 'p1_c', name: 'C', pts: 100, deliveries: 2, rank: 3, finished: true },
        { publicId: 'p1_a', name: 'A', pts: 100, deliveries: 2, rank: 1, finished: true },
        { publicId: 'p1_b', name: 'B', pts: 100, deliveries: 2, rank: 2, finished: true },
      ],
    };
    const standings = computeHeatStandings(w, room);
    expect(standings.map((p) => [p.rank, p.publicId])).toEqual([
      [1, 'p1_a'],
      [2, 'p1_b'],
      [3, 'p1_c'],
    ]);
  });
});
