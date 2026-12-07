import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { HeatListResponseSchema, HeatRoomResponseSchema } from '@warehouse/protocol';
import {
  generateHeatRoomCode,
  HEAT_PUBLIC_SLOT_INTERVAL_MS,
  HEAT_ROOM_CODE_ALPHABET,
  HEAT_ROOM_CODE_LEN,
  HeatRoomRegistry,
  nextPublicHeatSlot,
  registerHeatRoomRoutes,
} from '../src/lobby/heatRooms.js';

describe('Lobby HeatRoomRegistry & code generator', () => {
  it('generates clean 6-char uppercase room codes avoiding confusing O/0/I/1 characters', () => {
    expect(HEAT_ROOM_CODE_ALPHABET).not.toMatch(/[O0I1]/);
    for (let i = 0; i < 200; i++) {
      const code = generateHeatRoomCode();
      expect(code).toHaveLength(HEAT_ROOM_CODE_LEN);
      expect(code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
      expect(code).not.toMatch(/[O0I1]/);
    }
  });

  it('computes deterministic UTC 4-min public heat slots and shares one room per slot', () => {
    const t1 = Date.UTC(2026, 11, 7, 15, 2, 10); // 15:02:10 -> 15:04:00 (110s)
    const t2 = Date.UTC(2026, 11, 7, 15, 3, 50); // 15:03:50 -> 15:04:00 (10s)
    const slot1 = nextPublicHeatSlot(t1);
    const slot2 = nextPublicHeatSlot(t2);

    expect(slot1.slotStartMs).toBe(Date.UTC(2026, 11, 7, 15, 4, 0));
    expect(slot1.startsInMs).toBe(110_000);
    expect(slot2.slotStartMs).toBe(slot1.slotStartMs);
    expect(slot2.startsInMs).toBe(10_000);
    expect(slot1.roomCode).toBe(slot2.roomCode);
    expect(slot1.seed).toBe(slot2.seed);
    expect(slot1.roomCode).toHaveLength(6);
    expect(slot1.roomCode).not.toMatch(/[O0I1]/);

    // Exact boundary advances to next 4-min slot
    const atBoundary = nextPublicHeatSlot(Date.UTC(2026, 11, 7, 15, 4, 0));
    expect(atBoundary.slotStartMs).toBe(Date.UTC(2026, 11, 7, 15, 4, 0) + HEAT_PUBLIC_SLOT_INTERVAL_MS);

    const reg = new HeatRoomRegistry({ defaultSiteId: 'den-1' });
    const pubA = reg.createRoom({ isPublic: true, siteId: 'slc-2' }, { nowMs: t1, baseUrl: 'https://ff.example/' });
    const pubB = reg.createRoom({ isPublic: true, siteId: 'phx-3' }, { nowMs: t2, baseUrl: 'https://ff.example/' });
    expect(pubA.ok).toBe(true);
    expect(pubB.ok).toBe(true);
    if (pubA.ok && pubB.ok) {
      expect(pubA.record.roomCode).toBe(pubB.record.roomCode);
      expect(pubA.record.siteId).toBe('slc-2');
      expect(pubB.record.siteId).toBe('slc-2'); // reuses already-placed shard for this slot
      expect(pubA.response.joinUrl).toBe(`https://ff.example/?room=${pubA.record.roomCode}`);
      expect(HeatRoomResponseSchema.parse(pubA.response)).toBeTruthy();
    }
  });

  it('validates requests, prevents code collisions, and prunes expired rooms by TTL', () => {
    const reg = new HeatRoomRegistry({ ttlMs: 60_000, defaultSiteId: 'den-1' });
    const t0 = Date.UTC(2026, 11, 7, 16, 0, 0);

    // Invalid maxPlayers fails schema validation
    const bad = reg.createRoom({ maxPlayers: 99, isPublic: false }, { nowMs: t0 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.status).toBe(400);

    // Private room with explicit code
    const priv = reg.createRoom(
      { isPublic: false, siteId: 'phx-3', roomCode: 'crew77', maxPlayers: 6 },
      { hostPublicId: 'p1_host', nowMs: t0 },
    );
    expect(priv.ok).toBe(true);
    if (priv.ok) {
      expect(priv.record.roomCode).toBe('CREW77');
      expect(priv.record.siteId).toBe('phx-3');
      expect(priv.record.isPublic).toBe(false);
      expect(priv.record.hostPublicId).toBe('p1_host');
      expect(priv.response.room.phase).toBe('lobby');
      expect(priv.response.joinUrl).toBe('?room=CREW77');
    }

    // Duplicate code returns 409 conflict
    const dup = reg.createRoom({ isPublic: false, roomCode: 'CREW77' }, { nowMs: t0 + 1_000 });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.status).toBe(409);
      expect(dup.error).toBe('room_code_taken');
    }

    // Private rooms are hidden from default public list, visible when includePrivate: true
    expect(reg.listRooms({ nowMs: t0 + 5_000 }).rooms).toHaveLength(0);
    expect(reg.listRooms({ includePrivate: true, nowMs: t0 + 5_000 }).rooms).toHaveLength(1);

    // Touch extends TTL
    expect(reg.touchRoom('CREW77', 120_000, t0 + 30_000)).toBe(true);
    expect(reg.getRoom('CREW77', t0 + 100_000)).not.toBeNull();

    // Past extended TTL, prune clears it
    expect(reg.prune(t0 + 200_000)).toBe(1);
    expect(reg.getRoom('CREW77', t0 + 200_000)).toBeNull();
  });

  it('serves GET/POST /api/heats and GET /api/heats/:roomCode via Fastify helper', async () => {
    const app = Fastify();
    const reg = new HeatRoomRegistry({ defaultSiteId: 'den-1' });
    const nowMs = Date.UTC(2026, 11, 7, 17, 1, 0);

    registerHeatRoomRoutes(app, {
      registry: reg,
      nowFn: () => nowMs,
      publicIdFor: (cid) => `p1_${cid}`,
      baseUrlFor: () => 'https://freightfloor.app/',
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { clientId: 'abc', isPublic: false, siteId: 'abq-4' },
    });
    expect(createRes.statusCode).toBe(201);
    const created = HeatRoomResponseSchema.parse(createRes.json());
    expect(created.room.siteId).toBe('abq-4');
    expect(created.room.hostPublicId).toBe('p1_abc');
    expect(created.joinUrl).toContain(`?room=${created.room.roomCode}`);

    const getRes = await app.inject({ method: 'GET', url: `/api/heats/${created.room.roomCode}` });
    expect(getRes.statusCode).toBe(200);
    expect(HeatRoomResponseSchema.parse(getRes.json()).room.roomCode).toBe(created.room.roomCode);

    const missingRes = await app.inject({ method: 'GET', url: '/api/heats/ZZZZZZ' });
    expect(missingRes.statusCode).toBe(404);

    // Create a public room and list
    const pubRes = await app.inject({ method: 'POST', url: '/api/heats', payload: { isPublic: true } });
    expect(pubRes.statusCode).toBe(201);
    const listRes = await app.inject({ method: 'GET', url: '/api/heats' });
    expect(listRes.statusCode).toBe(200);
    const list = HeatListResponseSchema.parse(listRes.json());
    expect(list.rooms).toHaveLength(1);
    expect(list.rooms[0].isPublic).toBe(true);

    await app.close();
  });
});
