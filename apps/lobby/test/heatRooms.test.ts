import { Timestamp, type Firestore } from '@google-cloud/firestore';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { HeatListResponseSchema, HeatRoomResponseSchema } from '@warehouse/protocol';
import {
  FirestoreHeatRoomRegistry,
  generateHeatRoomCode,
  HEAT_PUBLIC_SLOT_INTERVAL_MS,
  HEAT_ROOM_CODE_ALPHABET,
  HEAT_ROOM_CODE_LEN,
  HEAT_ROOMS_COLLECTION,
  HeatRoomRegistry,
  HeatRoomStoreError,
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

  it('honors the private flag in POST /api/heats and hides private rooms from GET /api/heats', async () => {
    const app = Fastify();
    const reg = new HeatRoomRegistry({ defaultSiteId: 'den-1' });
    const nowMs = Date.UTC(2026, 11, 7, 17, 5, 0);

    registerHeatRoomRoutes(app, {
      registry: reg,
      nowFn: () => nowMs,
      publicIdFor: (cid) => `p1_${cid}`,
      baseUrlFor: () => 'https://freightfloor.app/',
    });

    // `private: true` without `isPublic` must create a private lobby room excluded from GET /api/heats
    const privAutoRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { clientId: 'host-1', private: true, siteId: 'slc-2' },
    });
    expect(privAutoRes.statusCode).toBe(201);
    const privAuto = HeatRoomResponseSchema.parse(privAutoRes.json());
    expect(privAuto.room.isPublic).toBe(false);
    expect(privAuto.room.phase).toBe('lobby');
    expect(privAuto.room.siteId).toBe('slc-2');
    expect(privAuto.room.hostPublicId).toBe('p1_host-1');

    // `private: true` with an explicit roomCode must also stay private and excluded from GET /api/heats
    const privNamedRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { private: true, roomCode: 'PRIV99', maxPlayers: 4 },
    });
    expect(privNamedRes.statusCode).toBe(201);
    const privNamed = HeatRoomResponseSchema.parse(privNamedRes.json());
    expect(privNamed.room.roomCode).toBe('PRIV99');
    expect(privNamed.room.isPublic).toBe(false);
    expect(privNamed.room.phase).toBe('lobby');

    // Consistent `{ isPublic: false, private: true }` creates a private room
    const consistentPrivRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { isPublic: false, private: true, roomCode: 'CREW44' },
    });
    expect(consistentPrivRes.statusCode).toBe(201);
    expect(HeatRoomResponseSchema.parse(consistentPrivRes.json()).room.isPublic).toBe(false);

    // Public listing remains empty while only private rooms exist
    const emptyList = HeatListResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/heats' })).json(),
    );
    expect(emptyList.rooms).toHaveLength(0);

    // Direct lookup by roomCode still succeeds for invited friends
    const lookupRes = await app.inject({ method: 'GET', url: `/api/heats/${privAuto.room.roomCode}` });
    expect(lookupRes.statusCode).toBe(200);
    expect(HeatRoomResponseSchema.parse(lookupRes.json()).room.isPublic).toBe(false);

    // Contradictory or non-boolean flags fail cleanly with 400 and never create public rooms
    const conflictTrue = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { isPublic: true, private: true, roomCode: 'CONF11' },
    });
    expect(conflictTrue.statusCode).toBe(400);
    expect(conflictTrue.json().error).toBe('invalid_heat_request');

    const conflictFalse = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { isPublic: false, private: false, roomCode: 'CONF22' },
    });
    expect(conflictFalse.statusCode).toBe(400);
    expect(conflictFalse.json().error).toBe('invalid_heat_request');

    const badType = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { private: 'yes' },
    });
    expect(badType.statusCode).toBe(400);
    expect(badType.json().error).toBe('invalid_heat_request');

    // `private: false` creates/joins the public scheduled heat and appears in GET /api/heats
    const pubViaPrivateFalse = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { private: false, siteId: 'phx-3' },
    });
    expect(pubViaPrivateFalse.statusCode).toBe(201);
    const pubRoom = HeatRoomResponseSchema.parse(pubViaPrivateFalse.json());
    expect(pubRoom.room.isPublic).toBe(true);

    const listAfter = HeatListResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/heats' })).json(),
    );
    expect(listAfter.rooms).toHaveLength(1);
    expect(listAfter.rooms[0].roomCode).toBe(pubRoom.room.roomCode);

    await app.close();
  });
});

class FakeHeatFirestore {
  readonly collections = new Map<string, Map<string, Record<string, unknown>>>();
  readonly accessedCollections = new Set<string>();
  txCount = 0;
  failWith: Error | null = null;

  private colMap(name: string): Map<string, Record<string, unknown>> {
    this.accessedCollections.add(name);
    let map = this.collections.get(name);
    if (!map) {
      map = new Map();
      this.collections.set(name, map);
    }
    return map;
  }

  rawDoc(colName: string, id: string): Record<string, unknown> | undefined {
    return this.collections.get(colName)?.get(id);
  }

  collection(name: string) {
    const self = this;
    const makeDocRef = (id: string) => ({
      id,
      _col: name,
      async get() {
        if (self.failWith) throw self.failWith;
        const data = self.colMap(name).get(id);
        return { id, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
      },
      async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
        if (self.failWith) throw self.failWith;
        const map = self.colMap(name);
        map.set(id, opts?.merge ? { ...(map.get(id) ?? {}), ...data } : { ...data });
      },
      async delete() {
        if (self.failWith) throw self.failWith;
        self.colMap(name).delete(id);
      },
    });
    return {
      doc: (id: string) => makeDocRef(id),
      where(field: string, op: '>' | '<=', value: number) {
        let lim = Infinity;
        const q = {
          limit(n: number) {
            lim = n;
            return q;
          },
          async get() {
            if (self.failWith) throw self.failWith;
            const docs = [...self.colMap(name).entries()]
              .filter(([, data]) => {
                const v = Number(data[field] ?? 0);
                return op === '>' ? v > value : v <= value;
              })
              .slice(0, lim)
              .map(([id, data]) => ({
                id,
                ref: makeDocRef(id),
                data: () => ({ ...data }),
              }));
            return { empty: docs.length === 0, docs };
          },
        };
        return q;
      },
    };
  }

  async runTransaction<T>(fn: (tx: {
    get: (ref: { id: string; _col: string }) => Promise<{ id: string; exists: boolean; data: () => Record<string, unknown> | undefined }>;
    set: (ref: { id: string; _col: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
    delete: (ref: { id: string; _col: string }) => void;
  }) => Promise<T>): Promise<T> {
    if (this.failWith) throw this.failWith;
    this.txCount += 1;
    const ops: Array<() => void> = [];
    const tx = {
      get: async (ref: { id: string; _col: string }) => {
        const data = this.colMap(ref._col).get(ref.id);
        return {
          id: ref.id,
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined),
        };
      },
      set: (ref: { id: string; _col: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        ops.push(() => {
          const map = this.colMap(ref._col);
          map.set(ref.id, opts?.merge ? { ...(map.get(ref.id) ?? {}), ...data } : { ...data });
        });
      },
      delete: (ref: { id: string; _col: string }) => {
        ops.push(() => {
          this.colMap(ref._col).delete(ref.id);
        });
      },
    };
    const res = await fn(tx);
    for (const op of ops) op();
    return res;
  }
}

describe('FirestoreHeatRoomRegistry (multi-instance lobby persistence & TTL)', () => {
  it('shares private/public rooms, collision checks, TTL touch, and prune across two lobby instances', async () => {
    const fakeDb = new FakeHeatFirestore();
    const regA = new FirestoreHeatRoomRegistry(fakeDb as unknown as Firestore, {
      ttlMs: 60_000,
      defaultSiteId: 'den-1',
      colName: (base) => base,
    });
    const regB = new FirestoreHeatRoomRegistry(fakeDb as unknown as Firestore, {
      ttlMs: 60_000,
      defaultSiteId: 'den-1',
      colName: (base) => base,
    });
    const t0 = Date.UTC(2026, 11, 7, 16, 0, 0);

    // Instance A creates a private room -> Instance B resolves it immediately
    const created = await regA.createRoom(
      { isPublic: false, siteId: 'slc-2', roomCode: 'crew88', maxPlayers: 6 },
      { hostPublicId: 'p1_host', nowMs: t0, baseUrl: 'https://ff.example/' },
    );
    expect(created.ok).toBe(true);
    expect([...fakeDb.accessedCollections]).toEqual([HEAT_ROOMS_COLLECTION]);

    const seenByB = await regB.getRoom('crew88', t0 + 1_000);
    expect(seenByB?.siteId).toBe('slc-2');
    expect(seenByB?.hostPublicId).toBe('p1_host');

    // Stored Firestore doc carries native Timestamp `expireAt` for Firestore TTL policy
    const rawDoc = fakeDb.rawDoc(HEAT_ROOMS_COLLECTION, 'CREW88');
    expect(rawDoc?.expireAt).toBeInstanceOf(Timestamp);
    expect((rawDoc?.expireAt as Timestamp).toMillis()).toBe(t0 + 60_000);

    // Instance B rejects colliding room code with 409
    const dup = await regB.createRoom({ isPublic: false, roomCode: 'CREW88' }, { nowMs: t0 + 2_000 });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.status).toBe(409);
      expect(dup.error).toBe('room_code_taken');
    }

    // Two instances converge on the same scheduled UTC 4-min public heat shard
    const pubA = await regA.createRoom({ isPublic: true, siteId: 'phx-3' }, { nowMs: t0 + 5_000 });
    const pubB = await regB.createRoom({ isPublic: true, siteId: 'abq-4' }, { nowMs: t0 + 10_000 });
    expect(pubA.ok && pubB.ok).toBe(true);
    if (pubA.ok && pubB.ok) {
      expect(pubA.record.roomCode).toBe(pubB.record.roomCode);
      expect(pubB.record.siteId).toBe('phx-3');
    }

    // Public list excludes private room unless includePrivate: true
    expect((await regB.listRooms({ nowMs: t0 + 12_000 })).rooms).toHaveLength(1);
    expect((await regB.listRooms({ includePrivate: true, nowMs: t0 + 12_000 })).rooms).toHaveLength(2);

    // Instance B extends TTL -> updates both numeric `expiresAt` and Timestamp `expireAt`
    expect(await regB.touchRoom('CREW88', 120_000, t0 + 30_000)).toBe(true);
    const touchedDoc = fakeDb.rawDoc(HEAT_ROOMS_COLLECTION, 'CREW88');
    expect(touchedDoc?.expiresAt).toBe(t0 + 150_000);
    expect((touchedDoc?.expireAt as Timestamp).toMillis()).toBe(t0 + 150_000);

    // Unsafe / traversal room codes are rejected without touching Firestore
    expect(await regB.getRoom('../etc/passwd', t0 + 31_000)).toBeNull();
    expect(await regB.touchRoom('a/b', 10_000, t0 + 31_000)).toBe(false);
    expect(await regB.deleteRoom('..')).toBe(false);

    // After TTL expires, prune deletes it and the code can be reused
    expect(await regA.prune(t0 + 200_000)).toBeGreaterThanOrEqual(1);
    expect(await regB.getRoom('CREW88', t0 + 200_000)).toBeNull();
    const reused = await regB.createRoom({ isPublic: false, roomCode: 'CREW88', siteId: 'abq-4' }, { nowMs: t0 + 200_000 });
    expect(reused.ok).toBe(true);
    if (reused.ok) expect(reused.record.siteId).toBe('abq-4');
  });

  it('surfaces real 503 heat_rooms_unavailable errors when Firestore fails', async () => {
    const fakeDb = new FakeHeatFirestore();
    fakeDb.failWith = new Error('FIRESTORE_UNAVAILABLE');
    const reg = new FirestoreHeatRoomRegistry(fakeDb as unknown as Firestore, { colName: (b) => b });

    await expect(reg.getRoom('CREW88', 1000)).rejects.toBeInstanceOf(HeatRoomStoreError);

    const app = Fastify();
    registerHeatRoomRoutes(app, { registry: reg, nowFn: () => 1000 });
    expect((await app.inject({ method: 'GET', url: '/api/heats' })).statusCode).toBe(503);
    expect((await app.inject({ method: 'POST', url: '/api/heats', payload: { isPublic: false } })).statusCode).toBe(503);
    expect((await app.inject({ method: 'GET', url: '/api/heats/CREW88' })).statusCode).toBe(503);
    await app.close();
  });

  it('enforces the private flag in FirestoreHeatRoomRegistry and route handlers', async () => {
    const fakeDb = new FakeHeatFirestore();
    const reg = new FirestoreHeatRoomRegistry(fakeDb as unknown as Firestore, { colName: (b) => b });
    const app = Fastify();
    registerHeatRoomRoutes(app, { registry: reg, nowFn: () => Date.UTC(2026, 11, 7, 18, 1, 0) });

    const privRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { private: true, roomCode: 'FSPR1V', siteId: 'abq-4' },
    });
    expect(privRes.statusCode).toBe(201);
    const priv = HeatRoomResponseSchema.parse(privRes.json());
    expect(priv.room.isPublic).toBe(false);
    expect(priv.room.phase).toBe('lobby');

    const privAutoRes = await app.inject({
      method: 'POST',
      url: '/api/heats',
      payload: { private: true, siteId: 'den-1' },
    });
    expect(privAutoRes.statusCode).toBe(201);
    const privAuto = HeatRoomResponseSchema.parse(privAutoRes.json());
    expect(privAuto.room.isPublic).toBe(false);
    expect(privAuto.room.phase).toBe('lobby');
    expect(privAuto.room.roomCode).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);

    const conflictDirect = await reg.createRoom({ isPublic: true, private: true });
    expect(conflictDirect.ok).toBe(false);
    if (!conflictDirect.ok) expect(conflictDirect.status).toBe(400);

    const list = HeatListResponseSchema.parse(
      (await app.inject({ method: 'GET', url: '/api/heats' })).json(),
    );
    expect(list.rooms).toHaveLength(0);

    await app.close();
  });
});
