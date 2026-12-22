import { describe, expect, it } from 'vitest';
import {
  COSMETIC_CATALOG,
  DEFAULT_COSMETIC_LOADOUT,
  ProfileCosmeticsResponseSchema,
} from '@warehouse/protocol';
import { TRIAL_LEVELS, trialRev } from '@warehouse/sim';
import {
  FirestoreLobbyStore,
  FirestoreTrialGhostStore,
  InMemoryLobbyStore,
  buildLobbyServer,
  trialBoardKey,
  type LobbyStore,
  type StoredSiteDoc,
} from '../src/index.js';

const TEST_SECRET = 'test-hmac-secret-key-for-cosmetics-route-2026';
const NOW = 1_700_000_000_000;

const liveSite: StoredSiteDoc = {
  id: 'den-1',
  state: 'live',
  phase: 'running',
  drivers: 1,
  spectators: 0,
  tier: 1,
  shipped: 10,
  wsUrl: 'wss://den-1.warehouse.example/ws',
  updatedAt: NOW - 1_000,
};

describe('GET /api/profile/cosmetics', () => {
  it('returns 400 when clientId is missing or malformed', async () => {
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([liveSite]),
      ticketSecret: TEST_SECRET,
      now: () => NOW,
    });

    expect((await app.inject({ method: 'GET', url: '/api/profile/cosmetics' })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/api/profile/cosmetics?clientId=' })).statusCode,
    ).toBe(400);
    for (const malicious of [
      '../../../../etc/protocols',
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      'http://169.254.169.254/latest/meta-data/',
      '<?xml version="1.0"?><!DOCTYPE p><p/>',
    ]) {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/profile/cosmetics?clientId=${encodeURIComponent(malicious)}`,
          })
        ).statusCode,
      ).toBe(400);
    }
    await app.close();
  });

  it('returns starter defaults and full catalog for a brand-new player', async () => {
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([liveSite]),
      ticketSecret: TEST_SECRET,
      now: () => NOW,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/profile/cosmetics?clientId=brand-new-player-1',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = ProfileCosmeticsResponseSchema.parse(res.json());
    expect(body.equipped).toEqual(DEFAULT_COSMETIC_LOADOUT);
    expect(body.unlocked).toEqual({
      livery: ['standard'],
      hat: ['standard'],
      beacon: ['amber'],
      horn: ['beep'],
    });
    expect(body.catalog).toEqual(COSMETIC_CATALOG);
    expect(res.body).not.toContain('brand-new-player-1');
    await app.close();
  });

  it('merges player mastery stats with earned Floor Trial stars, sanitizes locked gear, and leaks zero private data', async () => {
    const store = new InMemoryLobbyStore(
      [liveSite],
      [
        {
          clientId: 'player-master-1',
          name: 'MasterDriver',
          deliveries: 30,
          totalDeliveries: 30,
          bestBlitzPts: 1300,
          bestStreak: 12,
          shiftsPlayed: 4,
          cleanShifts: 3,
          perfectLifts: 6,
          nearMisses: 11,
          crossDocks: 5,
          crisesCompleted: 3,
          resumeTokenHash: 'super-secret-resume-hash-do-not-leak',
          equippedCosmetics: {
            livery: 'hazard_gold',
            hat: 'gold_foreman',
            beacon: 'crimson_strobe',
            horn: 'synth_fanfare', // locked (<1500 bestBlitzPts) -> must sanitize to 'beep'
          },
        },
        {
          clientId: 'other-player-secret',
          name: 'OtherSecretPlayer',
          deliveries: 999,
          bestBlitzPts: 9999,
          resumeTokenHash: 'other-player-secret-hash',
        },
      ],
    );

    // Seed 5 trial levels × 3 stars = 15 earned Trial stars (unlocks crimson_strobe).
    for (const level of TRIAL_LEVELS.slice(0, 5)) {
      const board = trialBoardKey(level.id, trialRev(level));
      await store.trialGhosts.submitTrialRun(board, 'player-master-1', {
        publicId: 'p1_master',
        name: 'MasterDriver',
        time: 20,
        stars: 3,
        strikes: 0,
        track: 'AAAA',
        updatedAt: NOW,
      });
    }

    const app = await buildLobbyServer({
      store,
      ticketSecret: TEST_SECRET,
      now: () => NOW,
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/profile/cosmetics?clientId=player-master-1',
    });
    expect(res.statusCode).toBe(200);
    const body = ProfileCosmeticsResponseSchema.parse(res.json());

    expect(body.stats).toEqual({
      totalDeliveries: 30,
      bestBlitzPts: 1300,
      bestStreak: 12,
      shiftsPlayed: 4,
      perfectLifts: 6,
      nearMisses: 11,
      crossDocks: 5,
      crisesCompleted: 3,
      cleanShifts: 3,
      trialStars: 15,
    });
    expect(body.unlocked.livery).toEqual(
      expect.arrayContaining(['standard', 'alpine_chrome', 'cleanroom_white', 'carbon_stealth', 'hazard_gold']),
    );
    expect(body.unlocked.beacon).toContain('crimson_strobe');
    expect(body.unlocked.horn).not.toContain('synth_fanfare');
    expect(body.equipped).toEqual({
      livery: 'hazard_gold',
      hat: 'gold_foreman',
      beacon: 'crimson_strobe',
      horn: 'beep',
    });

    // Zero private tokens, raw clientIds, or other players' data leak onto the wire.
    expect(res.body).not.toContain('super-secret-resume-hash');
    expect(res.body).not.toContain('other-player-secret');
    expect(res.body).not.toContain('OtherSecretPlayer');
    expect(res.body).not.toContain('player-master-1');

    // Synced trialStars onto player doc for downstream site shard verification.
    expect(store.getPlayer('player-master-1')?.trialStars).toBe(15);
    await app.close();
  });

  it('returns an honest 503 when the player profile store or trial store fails (no fake unlocks)', async () => {
    const failingProfileStore = new InMemoryLobbyStore([liveSite]);
    failingProfileStore.getPlayerProfile = async () => {
      throw new Error('firestore read timeout');
    };
    const app1 = await buildLobbyServer({
      store: failingProfileStore,
      ticketSecret: TEST_SECRET,
      now: () => NOW,
    });
    const res1 = await app1.inject({
      method: 'GET',
      url: '/api/profile/cosmetics?clientId=player-outage-1',
    });
    expect(res1.statusCode).toBe(503);
    expect(res1.json()).toMatchObject({ error: 'profile_unavailable' });
    await app1.close();

    const failingTrialsStore = new InMemoryLobbyStore([liveSite]);
    failingTrialsStore.trialGhosts.getPlayerTrialStars = async () => {
      throw new Error('trials store unavailable');
    };
    const app2 = await buildLobbyServer({
      store: failingTrialsStore,
      ticketSecret: TEST_SECRET,
      now: () => NOW,
    });
    const res2 = await app2.inject({
      method: 'GET',
      url: '/api/profile/cosmetics?clientId=player-outage-2',
    });
    expect(res2.statusCode).toBe(503);
    expect(res2.json()).toMatchObject({ error: 'profile_unavailable' });
    await app2.close();

    // Store without getPlayerProfile implemented also reports 503 honestly.
    const minimalStore: LobbyStore = {
      getSites: async () => [liveSite],
      getTopPlayers: async () => [],
    };
    const app3 = await buildLobbyServer({
      store: minimalStore,
      ticketSecret: TEST_SECRET,
      now: () => NOW,
    });
    const res3 = await app3.inject({
      method: 'GET',
      url: '/api/profile/cosmetics?clientId=player-no-store',
    });
    expect(res3.statusCode).toBe(503);
    expect(res3.json()).toMatchObject({ error: 'profile_unavailable' });
    await app3.close();
  });

  it('FirestoreLobbyStore.getPlayerProfile and FirestoreTrialGhostStore.getPlayerTrialStars read clean fields via batched getAll', async () => {
    const docs = new Map<string, Record<string, unknown>>([
      [
        'players/fs-player-1',
        {
          name: 'FirestoreAce',
          totalDeliveries: 40,
          bestBlitzPts: 1550,
          cleanShifts: 4,
          sitesCompleted: ['den-1', 'phx-3'],
          equippedCosmetics: {
            livery: 'hazard_gold',
            hat: 'hi_vis',
            beacon: 'amber',
            horn: 'synth_fanfare',
          },
          resumeTokenHash: 'never-expose-this-hash',
        },
      ],
    ]);
    for (const level of TRIAL_LEVELS.slice(0, 6)) {
      const board = trialBoardKey(level.id, trialRev(level));
      docs.set(`trials/${board}/runs/fs-player-1`, { stars: 3, time: 18 });
    }

    const makeRef = (path: string) => ({
      path,
      async get() {
        const data = docs.get(path);
        return { exists: Boolean(data), data: () => data };
      },
      async set(payload: Record<string, unknown>) {
        docs.set(path, { ...(docs.get(path) ?? {}), ...payload });
      },
      collection(sub: string) {
        return {
          doc(id: string) {
            return makeRef(`${path}/${sub}/${id}`);
          },
        };
      },
    });

    let getAllCalls = 0;
    const fakeDb = {
      collection(col: string) {
        return {
          doc(id: string) {
            return makeRef(`${col}/${id}`);
          },
        };
      },
      async getAll(...refs: Array<{ get: () => Promise<unknown> }>) {
        getAllCalls++;
        return Promise.all(refs.map((r) => r.get()));
      },
    };

    const lobbyStore = new FirestoreLobbyStore(fakeDb as never);
    const profile = await lobbyStore.getPlayerProfile('fs-player-1');
    expect(profile).not.toBeNull();
    expect(profile?.totalDeliveries).toBe(40);
    expect(profile?.bestBlitzPts).toBe(1550);
    expect(profile?.cleanShifts).toBe(4);
    expect(profile?.sitesCompleted).toEqual(['den-1', 'phx-3']);
    expect(profile?.equippedCosmetics?.horn).toBe('synth_fanfare');
    expect('resumeTokenHash' in (profile ?? {})).toBe(false);

    const trialStore = new FirestoreTrialGhostStore(fakeDb as never, (b) => b);
    const stars = await trialStore.getPlayerTrialStars('fs-player-1');
    expect(stars).toBe(18);
    expect(getAllCalls).toBe(1);
  });
});
