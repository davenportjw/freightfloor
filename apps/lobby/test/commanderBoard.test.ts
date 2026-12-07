import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import {
  CommanderLeaderboardResponseSchema,
  type CommanderLeaderboardEntry,
} from '@warehouse/protocol';
import {
  COMMANDER_SCORES_COLLECTION,
  CommanderBoardError,
  FirestoreCommanderBoardStore,
  getCommanderLeaderboard,
  MemoryCommanderBoardStore,
  recordCommanderScore,
  registerCommanderBoardRoutes,
  type CommanderBoardStore,
} from '../src/lobby/commanderBoard.js';

type DocData = Record<string, unknown>;

/** Minimal transactional fake Firestore supporting collection isolation, orderBy, limit, and fault injection. */
class FakeFirestore {
  private readonly cols = new Map<string, Map<string, { version: number; data: DocData }>>();
  private clock = 0;
  failReads = false;
  failWrites = false;
  txCount = 0;
  accessedCollections = new Set<string>();

  private col(name: string) {
    this.accessedCollections.add(name);
    let c = this.cols.get(name);
    if (!c) {
      c = new Map();
      this.cols.set(name, c);
    }
    return c;
  }

  collection(name: string) {
    const db = this;
    this.accessedCollections.add(name);
    const makeQuery = (orderField?: string, orderDir?: 'asc' | 'desc', lim?: number) => ({
      doc(id: string) {
        return {
          colName: name,
          id,
          async get() {
            if (db.failReads) throw new Error('14 UNAVAILABLE: firestore read failed');
            const rec = db.col(name).get(id);
            return {
              exists: Boolean(rec),
              id,
              data: () => (rec ? { ...rec.data } : undefined),
            };
          },
        };
      },
      orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
        return makeQuery(field, dir, lim);
      },
      limit(n: number) {
        return makeQuery(orderField, orderDir, n);
      },
      async get() {
        if (db.failReads) throw new Error('14 UNAVAILABLE: firestore query failed');
        let rows = [...db.col(name).entries()].map(([id, rec]) => ({
          id,
          data: () => ({ ...rec.data }),
        }));
        if (orderField) {
          rows.sort((a, b) => {
            const av = Number(a.data()[orderField] ?? 0);
            const bv = Number(b.data()[orderField] ?? 0);
            return orderDir === 'desc' ? bv - av : av - bv;
          });
        }
        if (lim !== undefined) rows = rows.slice(0, lim);
        return { docs: rows };
      },
    });
    return makeQuery();
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    if (this.failWrites) throw new Error('14 UNAVAILABLE: transaction aborted');
    this.txCount += 1;
    const writes: Array<() => void> = [];
    const tx = {
      get: async (ref: { colName: string; id: string }) => {
        if (this.failReads) throw new Error('14 UNAVAILABLE: tx read failed');
        const rec = this.col(ref.colName).get(ref.id);
        return {
          exists: Boolean(rec),
          id: ref.id,
          data: () => (rec ? { ...rec.data } : undefined),
        };
      },
      set: (ref: { colName: string; id: string }, data: DocData, opts?: { merge?: boolean }) => {
        writes.push(() => {
          const prev = this.col(ref.colName).get(ref.id);
          this.col(ref.colName).set(ref.id, {
            version: ++this.clock,
            data: opts?.merge && prev ? { ...prev.data, ...data } : { ...data },
          });
        });
      },
    };
    const res = await fn(tx);
    for (const w of writes) w();
    return res;
  }

  rawDoc(colName: string, id: string): DocData | undefined {
    return this.col(colName).get(id)?.data;
  }
}

const sampleEntry = (
  over: Partial<CommanderLeaderboardEntry> = {},
): CommanderLeaderboardEntry => ({
  publicId: 'pub_NOVA',
  name: 'Cmdr Nova',
  siteId: 'den-1',
  score: 410,
  deliveries: 18,
  onTime: 17,
  incidents: 0,
  ordersPerHr: 12.4,
  onTimePct: 94.4,
  endedAt: 1_750_000_000_000,
  ...over,
});

describe('Commander League Persistence & Leaderboard (Wave 2 Lane 2D)', () => {
  it('MemoryCommanderBoardStore validates schemas, retains best score per clientId, and ranks entries cleanly', async () => {
    const store = new MemoryCommanderBoardStore();

    // First record saves as best
    const r1 = await recordCommanderScore(store, 'cli-1', sampleEntry({ score: 380, endedAt: 1000 }));
    expect(r1.improved).toBe(true);
    expect(r1.best.score).toBe(380);

    // Worse run does NOT overwrite best, but updates callsign
    const r2 = await recordCommanderScore(
      store,
      'cli-1',
      sampleEntry({ name: 'Cmdr Nova Prime', score: 250, endedAt: 2000 }),
    );
    expect(r2.improved).toBe(false);
    expect(r2.best.score).toBe(380);
    expect(r2.best.name).toBe('Cmdr Nova Prime');

    // Better run replaces best
    const r3 = await recordCommanderScore(
      store,
      'cli-1',
      sampleEntry({ name: 'Cmdr Nova Prime', score: 495, ordersPerHr: 15.2, endedAt: 3000 }),
    );
    expect(r3.improved).toBe(true);
    expect(r3.best.score).toBe(495);

    // Additional commanders on different sites + tie-breaking
    await recordCommanderScore(
      store,
      'cli-2',
      sampleEntry({ publicId: 'pub_REX', name: 'Cmdr Rex', siteId: 'slc-2', score: 520, endedAt: 1500 }),
    );
    await recordCommanderScore(
      store,
      'cli-3',
      sampleEntry({ publicId: 'pub_VEGA', name: 'Cmdr Vega', siteId: 'den-1', score: 495, ordersPerHr: 16.0, endedAt: 2500 }),
    );

    const board = await getCommanderLeaderboard(store, 20, { nowMs: 9999 });
    expect(CommanderLeaderboardResponseSchema.parse(board)).toEqual(board);
    expect(board.updatedAt).toBe(9999);
    expect(board.leaderboard.map((e) => [e.rank, e.publicId, e.score])).toEqual([
      [1, 'pub_REX', 520],
      [2, 'pub_VEGA', 495], // tie broken by higher ordersPerHr (16.0 vs 15.2)
      [3, 'pub_NOVA', 495],
    ]);

    // Never leaks clientId in leaderboard output
    for (const row of board.leaderboard) {
      expect('clientId' in row).toBe(false);
    }

    // Site filter works cleanly
    const denOnly = await getCommanderLeaderboard(store, 10, { siteId: 'den-1' });
    expect(denOnly.siteId).toBe('den-1');
    expect(denOnly.leaderboard.map((e) => e.publicId)).toEqual(['pub_VEGA', 'pub_NOVA']);

    // Schema validation rejects invalid scores / percentages / empty clientId
    await expect(
      recordCommanderScore(store, '', sampleEntry()),
    ).rejects.toThrow(/Invalid clientId/);
    await expect(
      recordCommanderScore(store, 'cli-bad', sampleEntry({ score: -10 })),
    ).rejects.toThrow();
    await expect(
      recordCommanderScore(store, 'cli-bad', sampleEntry({ onTimePct: 125 })),
    ).rejects.toThrow();
  });

  it('FirestoreCommanderBoardStore uses isolated commander_scores/{clientId} transactionally without touching players or agents', async () => {
    const fakeDb = new FakeFirestore();
    const store = new FirestoreCommanderBoardStore(fakeDb as unknown as Firestore, (base) => base);

    const first = await recordCommanderScore(
      store,
      'secret-client-abc',
      sampleEntry({ publicId: 'pub_ABC', name: 'Alpha', score: 440, endedAt: 5000 }),
    );
    expect(first.improved).toBe(true);
    expect(fakeDb.txCount).toBe(1);

    // Strictly isolated to commander_scores collection (never players or agents)
    expect([...fakeDb.accessedCollections]).toEqual([COMMANDER_SCORES_COLLECTION]);
    expect(fakeDb.accessedCollections.has('players')).toBe(false);
    expect(fakeDb.accessedCollections.has('agents')).toBe(false);

    // Stored doc does not embed clientId field or rank
    const raw = fakeDb.rawDoc(COMMANDER_SCORES_COLLECTION, 'secret-client-abc');
    expect(raw).toBeDefined();
    expect(raw?.publicId).toBe('pub_ABC');
    expect(raw?.score).toBe(440);
    expect('clientId' in (raw ?? {})).toBe(false);
    expect('rank' in (raw ?? {})).toBe(false);

    // Lower score transaction preserves 440 while updating name
    const lower = await recordCommanderScore(
      store,
      'secret-client-abc',
      sampleEntry({ publicId: 'pub_ABC', name: 'Alpha Renamed', score: 310, endedAt: 6000 }),
    );
    expect(lower.improved).toBe(false);
    expect(lower.best.score).toBe(440);
    expect(lower.best.name).toBe('Alpha Renamed');
    expect(fakeDb.txCount).toBe(2);

    // Higher score transaction updates best
    const higher = await recordCommanderScore(
      store,
      'secret-client-abc',
      sampleEntry({ publicId: 'pub_ABC', name: 'Alpha Renamed', score: 515, endedAt: 7000 }),
    );
    expect(higher.improved).toBe(true);
    expect(higher.best.score).toBe(515);

    const board = await getCommanderLeaderboard(store, 20);
    expect(board.leaderboard).toHaveLength(1);
    expect(board.leaderboard[0]).toMatchObject({
      rank: 1,
      publicId: 'pub_ABC',
      name: 'Alpha Renamed',
      score: 515,
    });

    const single = await store.getPlayerScore('secret-client-abc');
    expect(single?.score).toBe(515);
  });

  it('surfaces real 503 CommanderBoardError on backend failures without fabricating fake entries', async () => {
    const fakeDb = new FakeFirestore();
    fakeDb.failReads = true;
    const store = new FirestoreCommanderBoardStore(fakeDb as unknown as Firestore, (base) => base);

    await expect(getCommanderLeaderboard(store, 20)).rejects.toMatchObject({
      name: 'CommanderBoardError',
      statusCode: 503,
      code: 'commander_board_unavailable',
    });

    fakeDb.failReads = false;
    fakeDb.failWrites = true;
    await expect(recordCommanderScore(store, 'cli-fail', sampleEntry())).rejects.toBeInstanceOf(
      CommanderBoardError,
    );

    // Fastify route returns real HTTP 503 on store failure
    const failingStore: CommanderBoardStore = {
      recordBestScore: async () => {
        throw new Error('backend down');
      },
      getTopScores: async () => {
        throw new Error('14 UNAVAILABLE: Firestore offline');
      },
    };
    const app = Fastify();
    registerCommanderBoardRoutes(app, { store: failingStore });
    const res = await app.inject({ method: 'GET', url: '/api/commander/leaderboard?limit=10' });
    expect(res.statusCode).toBe(503);
    const body = res.json();
    expect(body.error).toBe('commander_board_unavailable');
    expect(body.message).toContain('Firestore offline');
    expect(body.leaderboard).toBeUndefined();
    await app.close();
  });
});
