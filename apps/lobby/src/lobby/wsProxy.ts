import type { FastifyInstance, FastifyReply } from 'fastify';
import { GoogleAuth } from 'google-auth-library';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import {
  getCanonicalBaseSiteId,
  isValidSiteId,
  MAX_WS_FRAME_BYTES,
  PROXY_HEADER_NAME,
  SiteIdSchema,
  signProxyHeader,
  verifyProxyHeader,
  verifyTicket,
  WS_PER_MESSAGE_DEFLATE,
  type SiteId,
} from '@warehouse/protocol';
import {
  ALL_POOL_SITE_IDS,
  isCrawlerUserAgent,
  type LobbyStore,
  type StoredSiteDoc,
} from './constants.js';
import {
  CLIENT_IP_HEADER_NAME,
  CLIENT_IP_SIG_HEADER_NAME,
  resolveClientIp,
  signClientIp,
} from './security.js';

export function parseSiteUrlsMap(): Partial<Record<SiteId, string>> {
  const raw = process.env.SITE_URLS_JSON;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Partial<Record<SiteId, string>> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (isValidSiteId(key) && typeof val === 'string' && val) {
        out[key] = val.replace(/\/$/, '');
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function resolveSiteHttpBaseUrl(
  siteId: SiteId,
  siteUrls: Partial<Record<SiteId, string>> = parseSiteUrlsMap(),
): string | undefined {
  const direct = siteUrls[siteId];
  if (direct) return direct.replace(/\/$/, '');
  const baseId = getCanonicalBaseSiteId(siteId);
  const fallback = siteUrls[baseId];
  if (fallback) return fallback.replace(/\/$/, '');
  return undefined;
}

export function httpUrlToWsUrl(httpUrl: string): string {
  const trimmed = httpUrl.trim().replace(/\/$/, '');
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) {
    return trimmed.endsWith('/ws') ? trimmed : `${trimmed}/ws`;
  }
  if (trimmed.startsWith('https://')) {
    return `wss://${trimmed.slice('https://'.length)}/ws`;
  }
  if (trimmed.startsWith('http://')) {
    return `ws://${trimmed.slice('http://'.length)}/ws`;
  }
  return `${trimmed}/ws`;
}

export function wsUrlToInternalHttpUrl(wsOrHttpUrl: string): string {
  const trimmed = wsOrHttpUrl.trim().replace(/\/ws(\?.*)?$/, '').replace(/\/$/, '');
  if (trimmed.startsWith('wss://')) {
    return `https://${trimmed.slice('wss://'.length)}`;
  }
  if (trimmed.startsWith('ws://')) {
    return `http://${trimmed.slice('ws://'.length)}`;
  }
  return trimmed;
}

export function publicLobbyWsUrl(
  req: { headers: Record<string, unknown>; protocol?: string },
  siteId: SiteId,
): string {
  const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const wsProto = rawProto === 'https' ? 'wss' : 'ws';
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:8080')
    .split(',')[0]
    .trim();
  return `${wsProto}://${rawHost}/ws?site=${siteId}`;
}

const googleAuth = new GoogleAuth();

export async function buildInternalBackendHeaders(
  siteId: SiteId,
  targetUrl: string,
  secret: string,
  nowMs: number = Date.now(),
  extraHeaders?: Record<string, string>,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    [PROXY_HEADER_NAME]: signProxyHeader(siteId, secret, nowMs),
    ...extraHeaders,
  };
  if (targetUrl.startsWith('https://') || targetUrl.startsWith('wss://')) {
    try {
      const parsed = new URL(targetUrl);
      const targetOrigin = `https://${parsed.host}`;
      const client = await googleAuth.getIdTokenClient(targetOrigin);
      const reqHeaders = await client.getRequestHeaders(targetOrigin);
      const authHeader =
        reqHeaders instanceof Headers
          ? reqHeaders.get('Authorization') || reqHeaders.get('authorization')
          : (reqHeaders as Record<string, string>).Authorization ||
            (reqHeaders as Record<string, string>).authorization;
      if (authHeader) {
        headers.authorization = authHeader;
      }
    } catch {
      // Continue with HMAC proxy header in local/non-GCP environments
    }
  }
  return headers;
}

export interface SiteUrlResolver {
  recordInternalSiteUrls(sites: StoredSiteDoc[]): void;
  resolveInternalSiteWsUrl(siteId: SiteId): Promise<string | undefined>;
}

export function createSiteUrlResolver(store: LobbyStore): SiteUrlResolver {
  const internalSiteWsUrls = new Map<SiteId, string>();
  const initialConfigured = parseSiteUrlsMap();
  for (const id of ALL_POOL_SITE_IDS) {
    const resolvedUrl = resolveSiteHttpBaseUrl(id, initialConfigured);
    if (resolvedUrl) {
      internalSiteWsUrls.set(id, httpUrlToWsUrl(resolvedUrl));
    }
  }

  function recordInternalSiteUrls(sites: StoredSiteDoc[]): void {
    const configured = parseSiteUrlsMap();
    for (const s of sites) {
      const resolvedUrl = resolveSiteHttpBaseUrl(s.id, configured);
      if (resolvedUrl) {
        internalSiteWsUrls.set(s.id, httpUrlToWsUrl(resolvedUrl));
      } else if (s.wsUrl && !s.wsUrl.includes('/ws?site=')) {
        internalSiteWsUrls.set(s.id, httpUrlToWsUrl(s.wsUrl));
      }
    }
  }

  async function resolveInternalSiteWsUrl(siteId: SiteId): Promise<string | undefined> {
    const configured = resolveSiteHttpBaseUrl(siteId, parseSiteUrlsMap());
    if (configured) {
      const wsUrl = httpUrlToWsUrl(configured);
      internalSiteWsUrls.set(siteId, wsUrl);
      return wsUrl;
    }
    const cached = internalSiteWsUrls.get(siteId);
    if (cached) return cached;
    const sites = await store.getSites();
    recordInternalSiteUrls(sites);
    const direct = internalSiteWsUrls.get(siteId);
    if (direct) return direct;
    const baseSiteId = getCanonicalBaseSiteId(siteId);
    return internalSiteWsUrls.get(baseSiteId);
  }

  return { recordInternalSiteUrls, resolveInternalSiteWsUrl };
}

export interface SiteProxyRoutesDeps {
  store: LobbyStore;
  secret: string;
  nowFn: () => number;
  resolveInternalSiteWsUrl: (siteId: SiteId) => Promise<string | undefined>;
}

/**
 * Internal/dev gateway proxy routes for site inspection & wake/transfer
 * (blocked externally in Cloud Run without proxy auth).
 */
export function registerSiteProxyRoutes(app: FastifyInstance, deps: SiteProxyRoutesDeps): void {
  const { store, secret, nowFn, resolveInternalSiteWsUrl } = deps;

  const siteHealthProxy = async (
    req: { params: { siteId: string }; headers: Record<string, string | string[] | undefined> },
    reply: FastifyReply,
  ) => {
    const parsedSite = SiteIdSchema.safeParse(req.params.siteId);
    if (!parsedSite.success) {
      return reply.code(404).send({ error: 'not_found' });
    }
    const siteId = parsedSite.data;
    if (process.env.K_SERVICE) {
      const proxyCheck = verifyProxyHeader(
        req.headers[PROXY_HEADER_NAME] as string | undefined,
        siteId,
        secret,
        nowFn(),
      );
      if (!proxyCheck) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'Direct site health probes are restricted in production',
        });
      }
    }
    const internalWsUrl = await resolveInternalSiteWsUrl(siteId);
    if (!internalWsUrl) {
      return reply.code(502).send({ error: 'bad_gateway', message: `Unknown site ${siteId}` });
    }
    const baseHttpUrl = wsUrlToInternalHttpUrl(internalWsUrl);
    const targetUrl = `${baseHttpUrl}/healthz`;
    const headers = await buildInternalBackendHeaders(siteId, targetUrl, secret, nowFn());
    const upstreamRes = await fetch(targetUrl, { method: 'GET', headers });
    const text = await upstreamRes.text();
    reply.code(upstreamRes.status);
    reply.header('content-type', upstreamRes.headers.get('content-type') || 'application/json');
    return reply.send(text);
  };

  app.get<{ Params: { siteId: string } }>('/sites/:siteId/healthz', siteHealthProxy);
  // Trailing-slash alias: GFE intercepts paths ending in `/healthz` on *.a.run.app.
  app.get<{ Params: { siteId: string } }>('/sites/:siteId/healthz/', siteHealthProxy);

  app.get<{ Params: { siteId: string; endpoint: string } }>(
    '/sites/:siteId/api/:endpoint',
    async (req, reply) => {
      const parsedSite = SiteIdSchema.safeParse(req.params.siteId);
      const endpoint = req.params.endpoint;
      if (!parsedSite.success || !['status', 'state', 'journal'].includes(endpoint)) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const siteId = parsedSite.data;
      if (process.env.K_SERVICE) {
        const proxyCheck = verifyProxyHeader(
          req.headers[PROXY_HEADER_NAME] as string | undefined,
          siteId,
          secret,
          nowFn(),
        );
        if (!proxyCheck) {
          return reply.code(403).send({
            error: 'forbidden',
            message: 'Direct site diagnostics are restricted in production',
          });
        }
      }
      const internalWsUrl = await resolveInternalSiteWsUrl(siteId);
      if (!internalWsUrl) {
        return reply.code(502).send({ error: 'bad_gateway', message: `Unknown site ${siteId}` });
      }
      const baseHttpUrl = wsUrlToInternalHttpUrl(internalWsUrl);
      const qsIndex = req.url.indexOf('?');
      const qs = qsIndex >= 0 ? req.url.slice(qsIndex) : '';
      const targetUrl = `${baseHttpUrl}/api/${endpoint}${qs}`;
      const headers = await buildInternalBackendHeaders(siteId, targetUrl, secret, nowFn());
      const upstreamRes = await fetch(targetUrl, { method: 'GET', headers });
      const text = await upstreamRes.text();
      reply.code(upstreamRes.status);
      reply.header('content-type', upstreamRes.headers.get('content-type') || 'application/json');
      return reply.send(text);
    },
  );

  app.post<{ Params: { siteId: string; endpoint: string } }>(
    '/sites/:siteId/internal/:endpoint',
    async (req, reply) => {
      const parsedSite = SiteIdSchema.safeParse(req.params.siteId);
      const endpoint = req.params.endpoint;
      if (!parsedSite.success || !['wake', 'transfer'].includes(endpoint)) {
        return reply.code(404).send({ error: 'not_found' });
      }
      const siteId = parsedSite.data;
      if (process.env.K_SERVICE) {
        const proxyCheck = verifyProxyHeader(
          req.headers[PROXY_HEADER_NAME] as string | undefined,
          siteId,
          secret,
          nowFn(),
        );
        if (!proxyCheck) {
          return reply.code(403).send({
            error: 'forbidden',
            message: 'Internal site control routes are restricted in production',
          });
        }
      }
      const internalWsUrl = await resolveInternalSiteWsUrl(siteId);
      if (!internalWsUrl) {
        return reply.code(502).send({ error: 'bad_gateway', message: `Unknown site ${siteId}` });
      }
      if (endpoint === 'wake' && store.wakeSite) {
        await store.wakeSite(siteId, nowFn());
      }
      const baseHttpUrl = wsUrlToInternalHttpUrl(internalWsUrl);
      const targetUrl = `${baseHttpUrl}/internal/${endpoint}`;
      const headers = await buildInternalBackendHeaders(siteId, targetUrl, secret, nowFn(), {
        'content-type': 'application/json',
      });
      const upstreamRes = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(req.body ?? {}),
      });
      const text = await upstreamRes.text();
      reply.code(upstreamRes.status);
      reply.header('content-type', upstreamRes.headers.get('content-type') || 'application/json');
      return reply.send(text);
    },
  );
}

export interface WsProxyDeps {
  secret: string;
  nowFn: () => number;
  trustedProxyHops: number;
  resolveInternalSiteWsUrl: (siteId: SiteId) => Promise<string | undefined>;
  /** Protocol-level WS ping/pong liveness interval (ms); 0 disables. Defaults to 30 s. */
  wsHeartbeatIntervalMs?: number;
}

/** Default protocol-level ping/pong interval on proxied client WebSockets (ms). */
export const DEFAULT_PROXY_WS_HEARTBEAT_MS = 30_000;

/** Hard WS frame cap allowing `submitDailyGhost` tracks (up to 24 KB + JSON envelope). */
const DAILY_GHOST_MAX_FRAME_BYTES = 26 * 1024;

function rawDataByteLength(data: RawData): number {
  if (Buffer.isBuffer(data)) return data.byteLength;
  if (Array.isArray(data)) return data.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  return data.byteLength;
}

function isAllowedLargeGhostFrame(data: RawData, isBinary: boolean): boolean {
  if (isBinary) return false;
  const len = rawDataByteLength(data);
  if (len <= MAX_WS_FRAME_BYTES || len > DAILY_GHOST_MAX_FRAME_BYTES) return false;
  try {
    const buf = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data);
    const parsed = JSON.parse(buf.toString('utf8')) as { type?: unknown } | null;
    return Boolean(parsed && typeof parsed === 'object' && parsed.type === 'submitDailyGhost');
  } catch {
    return false;
  }
}

/**
 * Authenticated WebSocket reverse proxy to isolated backend site engines.
 * Client -> lobby frames are capped at `MAX_WS_FRAME_BYTES` (4 KB), except validated
 * `submitDailyGhost` JSON envelopes which may carry up to 24 KB of compressed ghost track.
 * Oversized frames are closed with 1009 here before being buffered or relayed.
 */
export function registerWsProxy(app: FastifyInstance, deps: WsProxyDeps): void {
  const { secret, nowFn, trustedProxyHops, resolveInternalSiteWsUrl } = deps;
  const rawHeartbeatMs = process.env.WS_HEARTBEAT_INTERVAL_MS?.trim();
  const envHeartbeatMs = rawHeartbeatMs ? Number(rawHeartbeatMs) : NaN;
  const wsHeartbeatIntervalMs =
    deps.wsHeartbeatIntervalMs ??
    (Number.isFinite(envHeartbeatMs) && envHeartbeatMs >= 0
      ? envHeartbeatMs
      : DEFAULT_PROXY_WS_HEARTBEAT_MS);

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: DAILY_GHOST_MAX_FRAME_BYTES,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  });
  const activeProxyPairs = new Set<{ client: WebSocket; upstream: WebSocket; clientAlive: boolean }>();

  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (wsHeartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      for (const pair of [...activeProxyPairs]) {
        if (pair.client.readyState !== WebSocket.OPEN) continue;
        if (!pair.clientAlive) {
          activeProxyPairs.delete(pair);
          try {
            pair.client.terminate();
          } catch {
            // ignore
          }
          try {
            pair.upstream.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        pair.clientAlive = false;
        try {
          pair.client.ping();
        } catch {
          activeProxyPairs.delete(pair);
          try {
            pair.client.terminate();
          } catch {
            // ignore
          }
          try {
            pair.upstream.terminate();
          } catch {
            // ignore
          }
        }
      }
    }, wsHeartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  app.server.on('upgrade', (req, socket, head) => {
    void (async () => {
      try {
        if (isCrawlerUserAgent(req.headers['user-agent'])) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const parsed = new URL(req.url ?? '/', 'http://localhost');
        let rawSiteId: string | null = null;
        const sitePathMatch = /^\/sites\/([^/]+)\/ws$/.exec(parsed.pathname);
        if (sitePathMatch) {
          rawSiteId = sitePathMatch[1];
        } else if (parsed.pathname === '/ws') {
          rawSiteId = parsed.searchParams.get('site');
          if (!rawSiteId) {
            const ticketParam = parsed.searchParams.get('ticket');
            if (ticketParam) {
              const verified = verifyTicket(ticketParam, secret, nowFn());
              if (verified.ok) {
                rawSiteId = verified.payload.siteId;
              }
            }
          }
          if (!rawSiteId) {
            rawSiteId = 'den-1';
          }
        } else {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        const parsedSiteId = SiteIdSchema.safeParse(rawSiteId);
        if (!parsedSiteId.success) {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        const siteId = parsedSiteId.data;

        const internalWsBase = await resolveInternalSiteWsUrl(siteId);
        if (!internalWsBase) {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        const upstreamParsed = new URL(internalWsBase);
        const ticketParam = parsed.searchParams.get('ticket');
        if (ticketParam) {
          upstreamParsed.searchParams.set('ticket', ticketParam);
        }
        const upstreamWsUrl = upstreamParsed.toString();

        // Never forward the raw (client-influenced) X-Forwarded-For upstream. Send the lobby's own
        // resolution of the client IP, HMAC-bound to this request's x-warehouse-proxy token.
        const clientIp = resolveClientIp(
          req.headers['x-forwarded-for'],
          req.socket.remoteAddress,
          trustedProxyHops,
        );
        const proxyNowMs = nowFn();
        const proxyToken = signProxyHeader(siteId, secret, proxyNowMs);
        const upstreamHeaders = await buildInternalBackendHeaders(
          siteId,
          upstreamWsUrl,
          secret,
          proxyNowMs,
          {
            [PROXY_HEADER_NAME]: proxyToken,
            [CLIENT_IP_HEADER_NAME]: clientIp,
            [CLIENT_IP_SIG_HEADER_NAME]: signClientIp(clientIp, proxyToken, secret),
          },
        );

        wss.handleUpgrade(req, socket, head, (clientWs) => {
          const pendingClientMessages: Array<{ data: RawData; isBinary: boolean }> = [];
          const upstreamWs = new WebSocket(upstreamWsUrl, { headers: upstreamHeaders });
          const pair = { client: clientWs, upstream: upstreamWs, clientAlive: true };
          activeProxyPairs.add(pair);

          clientWs.on('pong', () => {
            pair.clientAlive = true;
          });

          const safeCloseCode = (code: number): number =>
            code >= 1000 &&
            code <= 4999 &&
            code !== 1004 &&
            code !== 1005 &&
            code !== 1006 &&
            code !== 1015
              ? code
              : 1000;

          upstreamWs.on('open', () => {
            while (
              pendingClientMessages.length > 0 &&
              upstreamWs.readyState === WebSocket.OPEN
            ) {
              const msg = pendingClientMessages.shift()!;
              upstreamWs.send(msg.data, { binary: msg.isBinary });
            }
          });

          upstreamWs.on('message', (data, isBinary) => {
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.send(data, { binary: isBinary });
            }
          });

          upstreamWs.on('close', (code, reason) => {
            activeProxyPairs.delete(pair);
            if (
              clientWs.readyState === WebSocket.OPEN ||
              clientWs.readyState === WebSocket.CONNECTING
            ) {
              try {
                clientWs.close(safeCloseCode(code), reason.toString());
              } catch {
                clientWs.terminate();
              }
            }
          });

          upstreamWs.on('error', () => {
            activeProxyPairs.delete(pair);
            if (
              clientWs.readyState === WebSocket.OPEN ||
              clientWs.readyState === WebSocket.CONNECTING
            ) {
              try {
                clientWs.close(1011, 'Upstream site connection error');
              } catch {
                clientWs.terminate();
              }
            }
          });

          clientWs.on('message', (data, isBinary) => {
            pair.clientAlive = true;
            if (
              rawDataByteLength(data) > MAX_WS_FRAME_BYTES &&
              !isAllowedLargeGhostFrame(data, isBinary)
            ) {
              clientWs.close(1009, 'Frame exceeds max size');
              return;
            }
            if (upstreamWs.readyState === WebSocket.OPEN) {
              upstreamWs.send(data, { binary: isBinary });
            } else if (
              upstreamWs.readyState === WebSocket.CONNECTING &&
              pendingClientMessages.length < 32
            ) {
              pendingClientMessages.push({ data, isBinary });
            }
          });

          clientWs.on('close', (code, reason) => {
            activeProxyPairs.delete(pair);
            if (
              upstreamWs.readyState === WebSocket.OPEN ||
              upstreamWs.readyState === WebSocket.CONNECTING
            ) {
              try {
                upstreamWs.close(safeCloseCode(code), reason.toString());
              } catch {
                upstreamWs.terminate();
              }
            }
          });

          clientWs.on('error', () => {
            activeProxyPairs.delete(pair);
            try {
              upstreamWs.terminate();
            } catch {
              // ignore
            }
          });
        });
      } catch {
        try {
          socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } catch {
          // ignore
        }
        socket.destroy();
      }
    })();
  });

  const cleanupProxySockets = async () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const pair of activeProxyPairs) {
      try {
        pair.client.terminate();
      } catch {
        // ignore
      }
      try {
        pair.upstream.terminate();
      } catch {
        // ignore
      }
    }
    activeProxyPairs.clear();
  };

  app.addHook('preClose', async () => {
    await cleanupProxySockets();
  });

  app.addHook('onClose', async () => {
    await cleanupProxySockets();
    await new Promise<void>((res) => wss.close(() => res()));
  });
}
