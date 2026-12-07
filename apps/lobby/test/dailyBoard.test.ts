import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { DailyGhostsResponseSchema } from '@warehouse/protocol';
import { encodeGhost, type GhostTrack } from '@warehouse/sim';
import {
  buildDailyBoardResponse,
  DAILY_GHOST_MAX_BYTES,
  getDailyGhosts,
  InMemoryDailyGhostStore,
  registerDailyGhostRoutes,
  saveDailyGhostTrack,
  validateDailyGhostTrack,
  type DailyGhostStore,
} from '../src/lobby/dailyBoard.js';

function makeValidTrack(samples = 10, startX = 10, startY = 10, stepX = 0.5): string {
  const track: GhostTrack = {
    x: [],
    y: [],
    a: [],
    fork: [],
    sway: [],
    stack: [],
    events: [],
  };
  for (let i = 0; i < samples; i++) {
    track.x.push(startX + i * stepX);
    track.y.push(startY + (i % 2) * 0.1);
    track.a.push(0);
    track.fork.push(0.2);
    track.sway.push(0);
    track.stack.push(i >= 3 && i <= 7 ? 1 : 0);
  }
  return encodeGhost(track);
}

describe('Daily Shift board & ghost track persistence', () => {
  it('validates compressed ghost tracks and rejects corrupt, oversized (>24KB), and teleporting tracks', () => {
    const valid = makeValidTrack(20);
    const ok = validateDailyGhostTrack(valid);
    expect(ok.ok).toBe(true);

    expect(validateDailyGhostTrack('')).toEqual({ ok: false, reason: 'empty_track' });
    expect(validateDailyGhostTrack('not!valid!base64***')).toEqual({ ok: false, reason: 'corrupt_track' });
    expect(validateDailyGhostTrack('A'.repeat(DAILY_GHOST_MAX_BYTES + 1))).toEqual({
      ok: false,
      reason: 'track_too_large',
    });

    // Too short (1 sample)
    const oneSample = encodeGhost({ x: [5], y: [5], a: [0], fork: [0], sway: [0], stack: [0], events: [] });
    expect(validateDailyGhostTrack(oneSample)).toEqual({ ok: false, reason: 'track_too_short' });

    // Implausible teleport step (20 tiles in one 0.2s sample)
    const teleport = makeValidTrack(5, 5, 5, 20);
    expect(validateDailyGhostTrack(teleport)).toEqual({ ok: false, reason: 'implausible_step' });

    // Out-of-bounds coordinates
    const oob = encodeGhost({
      x: [200, 200.2],
      y: [5, 5],
      a: [0, 0],
      fork: [0, 0],
      sway: [0, 0],
      stack: [0, 0],
      events: [],
    });
    expect(validateDailyGhostTrack(oob)).toEqual({ ok: false, reason: 'coord_out_of_bounds' });
  });

  it('saves ghost tracks only when score beats or matches existing best, and never fabricates ghosts', async () => {
    const store = new InMemoryDailyGhostStore();
    const day = '2026-12-07';

    // Empty day returns null leader & null myBest (never fabricated)
    const empty = await getDailyGhosts(store, day, 'client-a');
    expect(empty).toEqual({ dayKey: day, leader: null, myBest: null });

    const trackA1 = makeValidTrack(12, 8, 8, 0.4);
    const trackA2 = makeValidTrack(15, 8, 8, 0.5);
    const trackA3 = makeValidTrack(18, 9, 9, 0.45);
    const trackB = makeValidTrack(16, 12, 6, 0.6);

    // Site wrote a score doc without a track yet -> same-best ghost attaches cleanly!
    store.seedScore(day, 'client-a', {
      publicId: 'p1_alice',
      name: 'Alice',
      pts: 300,
      deliveries: 6,
      updatedAt: 1_000,
    });
    const beforeAttach = await getDailyGhosts(store, day, 'client-a');
    expect(beforeAttach.leader).toBeNull();
    expect(beforeAttach.myBest).toBeNull();

    const sameBest = await saveDailyGhostTrack(store, day, 'client-a', {
      publicId: 'p1_alice',
      name: 'Alice',
      score: 300,
      deliveries: 6,
      track: trackA1,
      updatedAt: 1_500,
    });
    expect(sameBest.ok).toBe(true);
    if (sameBest.ok) {
      expect(sameBest.saved).toBe(true);
      expect(sameBest.entry.track).toBe(trackA1);
    }

    // Lower score does NOT overwrite the better run's score or track
    const lower = await saveDailyGhostTrack(store, day, 'client-a', {
      publicId: 'p1_alice',
      name: 'Alice',
      score: 250,
      deliveries: 5,
      track: trackA2,
      updatedAt: 2_000,
    });
    expect(lower.ok).toBe(true);
    if (lower.ok) {
      expect(lower.saved).toBe(false);
      expect(lower.entry.score).toBe(300);
      expect(lower.entry.track).toBe(trackA1);
    }

    // Strictly higher score replaces track
    const higher = await saveDailyGhostTrack(store, day, 'client-a', {
      publicId: 'p1_alice',
      name: 'Alice',
      score: 360,
      deliveries: 7,
      track: trackA3,
      updatedAt: 3_000,
    });
    expect(higher.ok).toBe(true);
    if (higher.ok) expect(higher.saved).toBe(true);

    // Higher-scoring Bob becomes Today's #1 leader ghost
    const bobRes = await saveDailyGhostTrack(store, day, 'client-b', {
      publicId: 'p1_bob',
      name: 'Bob',
      score: 480,
      deliveries: 9,
      track: trackB,
      updatedAt: 4_000,
    });
    expect(bobRes.ok).toBe(true);

    // Fetch for Alice by clientId and by publicId
    const resByClient = await getDailyGhosts(store, day, 'client-a');
    expect(resByClient.leader?.publicId).toBe('p1_bob');
    expect(resByClient.leader?.score).toBe(480);
    expect(resByClient.leader?.track).toBe(trackB);
    expect(resByClient.myBest?.publicId).toBe('p1_alice');
    expect(resByClient.myBest?.score).toBe(360);
    expect(resByClient.myBest?.track).toBe(trackA3);

    const resByPublic = await getDailyGhosts(store, day, 'p1_alice');
    expect(resByPublic.myBest?.track).toBe(trackA3);

    // Corrupt track rejected before touching store
    const corrupt = await saveDailyGhostTrack(store, day, 'client-c', {
      publicId: 'p1_charlie',
      name: 'Charlie',
      score: 999,
      deliveries: 20,
      track: 'corrupt!!!',
    });
    expect(corrupt).toEqual({ ok: false, reason: 'corrupt_track' });
  });

  it('registers GET /api/daily/ghosts and surfaces real store errors with 503', async () => {
    const store = new InMemoryDailyGhostStore();
    const day = '2026-12-07';
    const track = makeValidTrack(10);
    await saveDailyGhostTrack(store, day, 'client-1', {
      publicId: 'p1_aaaaaaaaaaaaaaaa',
      name: 'Leader',
      score: 520,
      deliveries: 10,
      track,
      updatedAt: 1000,
    });

    const app = Fastify();
    registerDailyGhostRoutes(app, {
      ghostStore: store,
      nowFn: () => Date.UTC(2026, 11, 7, 12, 0, 0),
    });

    const okRes = await app.inject({ method: 'GET', url: '/api/daily/ghosts?clientId=client-1' });
    expect(okRes.statusCode).toBe(200);
    const parsed = DailyGhostsResponseSchema.parse(okRes.json());
    expect(parsed.dayKey).toBe(day);
    expect(parsed.leader?.name).toBe('Leader');
    expect(parsed.myBest?.track).toBe(track);

    const badDay = await app.inject({ method: 'GET', url: '/api/daily/ghosts?dayKey=not-a-day' });
    expect(badDay.statusCode).toBe(400);
    await app.close();

    // Failing store surfaces 503 (never fabricates ghosts)
    const brokenStore: DailyGhostStore = {
      async getDailyGhostDoc() {
        throw new Error('firestore offline');
      },
      async upsertDailyGhostDoc() {
        throw new Error('firestore offline');
      },
      async getDailyGhostLeader() {
        throw new Error('firestore offline');
      },
    };
    const app2 = Fastify();
    registerDailyGhostRoutes(app2, {
      ghostStore: brokenStore,
      nowFn: () => Date.UTC(2026, 11, 7, 12, 0, 0),
    });
    const errRes = await app2.inject({ method: 'GET', url: '/api/daily/ghosts' });
    expect(errRes.statusCode).toBe(503);
    await app2.close();
  });

  it('keeps buildDailyBoardResponse competition ranking intact', () => {
    const res = buildDailyBoardResponse(
      '2026-12-07',
      {
        total: 2,
        top: [
          { publicId: 'p1_a', name: 'A', pts: 400, tape: 'OO', siteId: 'den-1', updatedAt: 1 },
          { publicId: 'p1_b', name: 'B', pts: 400, tape: 'OO', siteId: 'slc-2', updatedAt: 2 },
        ],
      },
      { rank: 1, entry: { publicId: 'p1_a', name: 'A', pts: 400, tape: 'OO', siteId: 'den-1', updatedAt: 1 } },
    );
    expect(res.top.map((r) => r.rank)).toEqual([1, 1]);
    expect(res.you?.rank).toBe(1);
  });
});
