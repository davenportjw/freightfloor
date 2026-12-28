import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { buildLobbyServer, InMemoryLobbyStore, isCrawlerUserAgent, type StoredSiteDoc } from '../src/index.js';

const TEST_SECRET = 'test-hmac-secret-key-for-warehouse-lobby-2026';
const NOW = 1_700_000_000_000;

function makeSite(id: StoredSiteDoc['id']): StoredSiteDoc {
  return {
    id,
    state: 'live',
    phase: 'break',
    drivers: 0,
    spectators: 0,
    tier: 1,
    shipped: 0,
    wsUrl: `wss://${id}.warehouse.example/ws`,
    updatedAt: NOW - 2_000,
  };
}

// User agents observed on POST /api/join in production (Cloud Run request logs).
const CRAWLERS = [
  'AdsBot-Google (+http://www.google.com/adsbot.html)',
  'GoogleOther',
  'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.122 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
  'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse',
  'EconomyRadar-SourceAudit/1.0',
  'nvokebot/1.0 (+https://nvoke.run/bot)',
  'PulseWatchBot/0.1 (+public reputation monitoring; contact configured by operator)',
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ShapBot/0.1.0',
];

const HUMANS_AND_HARNESSES = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_3_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/144.0.7559.95 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:158.0) Gecko/20100101 Firefox/158.0',
  'Mozilla/5.0 (Linux; Android 9; Cubot X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Safari/537.36',
  'node',
  '',
  undefined,
];

describe('isCrawlerUserAgent', () => {
  it.each(CRAWLERS)('flags crawler: %s', (ua) => {
    expect(isCrawlerUserAgent(ua)).toBe(true);
  });

  it.each(HUMANS_AND_HARNESSES)('allows browser/harness: %s', (ua) => {
    expect(isCrawlerUserAgent(ua)).toBe(false);
  });
});

describe('POST /api/join crawler gate', () => {
  async function build() {
    const store = new InMemoryLobbyStore([makeSite('den-1'), makeSite('slc-2'), makeSite('phx-3'), makeSite('abq-4')]);
    return buildLobbyServer({ store, ticketSecret: TEST_SECRET, now: () => NOW });
  }

  it('refuses crawler joins with 403 and issues no ticket', async () => {
    const app = await build();
    const res = await app.inject({
      method: 'POST',
      url: '/api/join',
      headers: { 'user-agent': CRAWLERS[0] },
      payload: { clientId: 'crawler-client-1' },
    });
    expect(res.statusCode).toBe(403);
    const body = res.json();
    expect(body.error).toBe('crawler_not_allowed');
    expect(body.ticket).toBeUndefined();
    await app.close();
  });

  it('still admits regular browsers', async () => {
    const app = await build();
    const res = await app.inject({
      method: 'POST',
      url: '/api/join',
      headers: { 'user-agent': HUMANS_AND_HARNESSES[0] as string },
      payload: { name: 'Alice', clientId: 'client-alice-ua' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ticket).toBeTruthy();
    await app.close();
  });

  it('rejects crawler WebSocket upgrades on /ws with 403 before touching upstream', async () => {
    const app = await build();
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    const wsUrl = addr.replace(/^http/, 'ws') + '/ws?site=den-1';

    const status = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { 'user-agent': CRAWLERS[0] } });
      ws.once('unexpected-response', (_req, res) => {
        ws.terminate();
        resolve(res.statusCode ?? 0);
      });
      ws.once('open', () => {
        ws.terminate();
        reject(new Error('Expected crawler WS upgrade to be rejected'));
      });
      ws.once('error', () => {
        // unexpected-response fires before error
      });
    });

    expect(status).toBe(403);
    await app.close();
  });

  it('rejects unauthenticated /sites/:siteId/healthz/ probes in prod (K_SERVICE)', async () => {
    const prevK = process.env.K_SERVICE;
    process.env.K_SERVICE = 'warehouse-lobby';
    try {
      const app = await build();
      const res = await app.inject({
        method: 'GET',
        url: '/sites/den-1/healthz/',
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('forbidden');
      await app.close();
    } finally {
      if (prevK === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevK;
    }
  });

  it('terminates unresponsive proxied client WebSockets via ping/pong heartbeat sweep', async () => {
    const upstreamServer = createServer();
    const upstreamWss = new WebSocketServer({ server: upstreamServer, path: '/ws' });
    let upstreamClosedResolve!: () => void;
    const upstreamClosed = new Promise<void>((r) => {
      upstreamClosedResolve = r;
    });
    upstreamWss.on('connection', (ws) => {
      ws.once('close', () => upstreamClosedResolve());
    });
    await new Promise<void>((r) => upstreamServer.listen(0, '127.0.0.1', () => r()));
    const upAddr = upstreamServer.address();
    const upPort = typeof upAddr === 'object' && upAddr ? upAddr.port : 0;

    const site: StoredSiteDoc = {
      ...makeSite('den-1'),
      wsUrl: `ws://127.0.0.1:${upPort}/ws`,
    };
    const app = await buildLobbyServer({
      store: new InMemoryLobbyStore([site]),
      ticketSecret: TEST_SECRET,
      now: () => NOW,
      wsHeartbeatIntervalMs: 40,
    });
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    const proxyWsUrl = addr.replace(/^http/, 'ws') + '/ws?site=den-1';

    const clientWs = new WebSocket(proxyWsUrl, { autoPong: false });
    await new Promise<void>((resolve, reject) => {
      clientWs.once('open', () => resolve());
      clientWs.once('error', reject);
    });

    await Promise.race([
      upstreamClosed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Expected proxy to terminate dead peer and upstream')), 1_000),
      ),
    ]);

    clientWs.terminate();
    await app.close();
    await new Promise<void>((r) => upstreamWss.close(() => r()));
    await new Promise<void>((r) => upstreamServer.close(() => r()));
  });

  it('rejects crawler POST /api/heats with 403 crawler_not_allowed while allowing normal browsers', async () => {
    const app = await build();
    try {
      const crawlerRes = await app.inject({
        method: 'POST',
        url: '/api/heats',
        headers: { 'user-agent': CRAWLERS[0] },
        payload: { clientId: 'crawler-heat-1', siteId: 'den-1', isPublic: true },
      });
      expect(crawlerRes.statusCode).toBe(403);
      expect(crawlerRes.json().error).toBe('crawler_not_allowed');

      const listAfterCrawler = await app.inject({ method: 'GET', url: '/api/heats' });
      expect(listAfterCrawler.statusCode).toBe(200);
      expect(listAfterCrawler.json().rooms).toHaveLength(0);

      const browserRes = await app.inject({
        method: 'POST',
        url: '/api/heats',
        headers: { 'user-agent': HUMANS_AND_HARNESSES[0] as string },
        payload: { clientId: 'browser-heat-1', siteId: 'den-1', isPublic: true },
      });
      expect(browserRes.statusCode).toBe(201);
      expect(browserRes.json().room?.roomCode).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it('skips upstream live heat fetches on sleeping break sites and for crawlers, while fetching live state on running sites for browsers', async () => {
    let upstreamRequests = 0;
    const spyServer = createServer((req, res) => {
      upstreamRequests += 1;
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const code = decodeURIComponent(reqUrl.pathname.replace(/^\/api\/heats\//, ''));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          room: {
            roomCode: code,
            siteId: 'den-1',
            isPublic: false,
            phase: 'live',
            seed: 4242,
            startsAt: NOW,
            endsAt: NOW + 180_000,
            players: [
              { publicId: 'pub-live-1', name: 'Live Driver', pts: 150, deliveries: 3, rank: 1, finished: false },
            ],
            maxPlayers: 8,
          },
        }),
      );
    });
    await new Promise<void>((r) => spyServer.listen(0, '127.0.0.1', () => r()));
    const spyAddr = spyServer.address();
    const spyPort = typeof spyAddr === 'object' && spyAddr ? spyAddr.port : 0;
    const spyWsUrl = `ws://127.0.0.1:${spyPort}/ws`;

    const breakSite: StoredSiteDoc = {
      ...makeSite('den-1'),
      phase: 'break',
      wsUrl: spyWsUrl,
    };
    const breakStore = new InMemoryLobbyStore([breakSite]);
    const breakApp = await buildLobbyServer({ store: breakStore, ticketSecret: TEST_SECRET, now: () => NOW });

    const runningSite: StoredSiteDoc = {
      ...makeSite('den-1'),
      state: 'live',
      phase: 'running',
      drivers: 2,
      wsUrl: spyWsUrl,
    };
    const runningStore = new InMemoryLobbyStore([runningSite]);
    const runningApp = await buildLobbyServer({ store: runningStore, ticketSecret: TEST_SECRET, now: () => NOW });

    try {
      const breakCreate = await breakApp.inject({
        method: 'POST',
        url: '/api/heats',
        headers: { 'user-agent': HUMANS_AND_HARNESSES[0] as string },
        payload: { clientId: 'host-break', siteId: 'den-1', isPublic: false },
      });
      expect(breakCreate.statusCode).toBe(201);
      const breakCode = breakCreate.json().room.roomCode as string;

      const breakBrowserGet = await breakApp.inject({
        method: 'GET',
        url: `/api/heats/${breakCode}`,
        headers: { 'user-agent': HUMANS_AND_HARNESSES[0] as string },
      });
      expect(breakBrowserGet.statusCode).toBe(200);
      expect(breakBrowserGet.json().room.phase).toBe('lobby');
      expect(upstreamRequests).toBe(0);

      const breakCrawlerGet = await breakApp.inject({
        method: 'GET',
        url: `/api/heats/${breakCode}`,
        headers: { 'user-agent': CRAWLERS[0] },
      });
      expect(breakCrawlerGet.statusCode).toBe(200);
      expect(breakCrawlerGet.json().room.phase).toBe('lobby');
      expect(upstreamRequests).toBe(0);

      const runCreate = await runningApp.inject({
        method: 'POST',
        url: '/api/heats',
        headers: { 'user-agent': HUMANS_AND_HARNESSES[0] as string },
        payload: { clientId: 'host-running', siteId: 'den-1', isPublic: false },
      });
      expect(runCreate.statusCode).toBe(201);
      const runCode = runCreate.json().room.roomCode as string;

      const runCrawlerGet = await runningApp.inject({
        method: 'GET',
        url: `/api/heats/${runCode}`,
        headers: { 'user-agent': CRAWLERS[0] },
      });
      expect(runCrawlerGet.statusCode).toBe(200);
      expect(runCrawlerGet.json().room.phase).toBe('lobby');
      expect(upstreamRequests).toBe(0);

      const runBrowserGet = await runningApp.inject({
        method: 'GET',
        url: `/api/heats/${runCode}`,
        headers: { 'user-agent': HUMANS_AND_HARNESSES[0] as string },
      });
      expect(runBrowserGet.statusCode).toBe(200);
      expect(runBrowserGet.json().room.phase).toBe('live');
      expect(runBrowserGet.json().room.players).toHaveLength(1);
      expect(upstreamRequests).toBe(1);
    } finally {
      await breakApp.close();
      await runningApp.close();
      await new Promise<void>((r) => spyServer.close(() => r()));
    }
  });
});

afterEach(() => {
  delete process.env.K_SERVICE;
});
