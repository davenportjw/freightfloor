import { describe, expect, it } from 'vitest';
import { CoopHallResponseSchema, type CoopHallEntry, type SiteId } from '@warehouse/protocol';
import {
  COOP_HALL_COLLECTION,
  COOP_HALL_MAX_ENTRIES,
  FirestoreCoopHallStore,
  MemoryCoopHallStore,
  listCoopHall,
  recordCoopWaveResult,
  type FirestoreCollectionLike,
  type FirestoreLike,
} from '../src/coopHall.js';

function makeEntry(overrides: Partial<CoopHallEntry> = {}): CoopHallEntry {
  return {
    siteId: 'den-1',
    wave: 3,
    score: 540,
    delivered: 45,
    players: ['Alice', 'Bob'],
    playerIds: ['p1', 'p2'],
    mutators: ['turbo_chargers', 'express_docks'],
    endedAt: 1_700_000_000_000,
    ...overrides,
  };
}

class FakeFirestore implements FirestoreLike {
  readonly collections = new Map<string, Map<string, Record<string, unknown>>>();
  failOnSet: Error | null = null;
  failOnGet: Error | null = null;
  failOnDelete: Error | null = null;

  private ensureCol(name: string): Map<string, Record<string, unknown>> {
    let col = this.collections.get(name);
    if (!col) {
      col = new Map();
      this.collections.set(name, col);
    }
    return col;
  }

  collection(path: string): FirestoreCollectionLike {
    const col = this.ensureCol(path);
    return {
      doc: (id: string) => ({
        set: async (data: Record<string, unknown>) => {
          if (this.failOnSet) throw this.failOnSet;
          col.set(id, structuredClone(data));
        },
        delete: async () => {
          if (this.failOnDelete) throw this.failOnDelete;
          col.delete(id);
        },
      }),
      get: async () => {
        if (this.failOnGet) throw this.failOnGet;
        return {
          docs: Array.from(col.entries()).map(([id, data]) => ({
            id,
            data: () => structuredClone(data),
          })),
        };
      },
      where: (fieldPath: string, _op: '==', value: unknown) => ({
        get: async () => {
          if (this.failOnGet) throw this.failOnGet;
          return {
            docs: Array.from(col.entries())
              .filter(([, data]) => data[fieldPath] === value)
              .map(([id, data]) => ({
                id,
                data: () => structuredClone(data),
              })),
          };
        },
      }),
    };
  }
}

describe('Site Co-Op Hall of Fame (coopHall)', () => {
  it('validates entries with CoopHallEntrySchema, sorts by wave desc then score desc, and keeps top 20', async () => {
    const store = new MemoryCoopHallStore();

    // Invalid payloads reject via Zod schema validation
    await expect(
      recordCoopWaveResult(store, makeEntry({ siteId: 'invalid-9' as SiteId })),
    ).rejects.toThrow();
    await expect(recordCoopWaveResult(store, makeEntry({ wave: -1 }))).rejects.toThrow();
    await expect(recordCoopWaveResult(store, makeEntry({ score: -10 }))).rejects.toThrow();
    await expect(recordCoopWaveResult(store, makeEntry({ players: [''] }))).rejects.toThrow();

    // Insert 25 runs with varied waves & scores
    for (let i = 1; i <= 25; i++) {
      const wave = (i % 5) + 1; // waves 1..5
      const score = i * 50;
      await recordCoopWaveResult(
        store,
        makeEntry({
          id: `run-${i}`,
          siteId: i % 2 === 0 ? 'slc-2' : 'den-1',
          wave,
          score,
          endedAt: 1_700_000_000_000 + i * 1000,
        }),
      );
    }

    const full = await listCoopHall(store, 20, { nowMs: 1_700_000_999_000 });
    expect(CoopHallResponseSchema.parse(full)).toBeTruthy();
    expect(full.entries).toHaveLength(COOP_HALL_MAX_ENTRIES);
    expect(full.updatedAt).toBe(1_700_000_999_000);

    // Strictly ordered: wave desc, then score desc, with 1-based ranks
    for (let i = 0; i < full.entries.length; i++) {
      expect(full.entries[i]!.rank).toBe(i + 1);
      if (i > 0) {
        const prev = full.entries[i - 1]!;
        const curr = full.entries[i]!;
        expect(
          prev.wave > curr.wave || (prev.wave === curr.wave && prev.score >= curr.score),
        ).toBe(true);
      }
    }

    // Default limit is 10
    const top10 = await listCoopHall(store);
    expect(top10.entries).toHaveLength(10);
    expect(top10.entries[0]!.wave).toBe(5);
    expect(top10.entries[0]!.score).toBe(24 * 50); // i=24 -> (24%5)+1 = 5, score 1200

    // Site filter works cleanly
    const slcOnly = await listCoopHall(store, 10, { siteId: 'slc-2' });
    expect(slcOnly.siteId).toBe('slc-2');
    expect(slcOnly.entries.length).toBeGreaterThan(0);
    expect(slcOnly.entries.every((e) => e.siteId === 'slc-2')).toBe(true);
  });

  it('persists to Firestore collection coop_hall, prunes overflow past 20, and surfaces real errors without mocking', async () => {
    const fakeDb = new FakeFirestore();
    const store = new FirestoreCoopHallStore({ firestore: fakeDb, suffix: '' });
    expect(store.collectionName).toBe(COOP_HALL_COLLECTION);

    // Insert 22 entries -> Firestore collection must prune down to top 20
    for (let i = 1; i <= 22; i++) {
      await recordCoopWaveResult(
        store,
        makeEntry({
          id: `fs-${i}`,
          siteId: i % 3 === 0 ? 'phx-3' : 'den-1',
          wave: i <= 2 ? 1 : Math.min(6, Math.ceil(i / 4)),
          score: i * 100,
          endedAt: 1_700_000_000_000 + i * 500,
        }),
      );
    }

    const col = fakeDb.collections.get(COOP_HALL_COLLECTION)!;
    expect(col.size).toBe(COOP_HALL_MAX_ENTRIES);
    // The 2 lowest-ranked entries (fs-1 wave 1 score 100, fs-2 wave 1 score 200) were pruned
    expect(col.has('fs-1')).toBe(false);
    expect(col.has('fs-2')).toBe(false);

    const listed = await listCoopHall(store, 5);
    expect(listed.entries).toHaveLength(5);
    expect(listed.entries[0]!.id).toBe('fs-22');
    expect(listed.entries[0]!.rank).toBe(1);

    const phx = await listCoopHall(store, 10, { siteId: 'phx-3' });
    expect(phx.entries.every((e) => e.siteId === 'phx-3')).toBe(true);

    // Real Firestore write/read errors propagate directly (never swallowed into mock/empty results)
    fakeDb.failOnSet = new Error('PERMISSION_DENIED: Firestore write blocked');
    await expect(recordCoopWaveResult(store, makeEntry({ id: 'fs-err' }))).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    fakeDb.failOnSet = null;

    fakeDb.failOnGet = new Error('UNAVAILABLE: Firestore backend unreachable');
    await expect(listCoopHall(store)).rejects.toThrow('UNAVAILABLE');
  });
});
