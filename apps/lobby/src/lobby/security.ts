import type { FastifyInstance, FastifyRequest } from 'fastify';
import { SecretManagerServiceClient } from '@google-cloud/secret-manager';
import { createHmac, randomBytes } from 'node:crypto';

/**
 * Cloudflare Web Analytics: the freightfloor.com zone auto-injects its RUM beacon at the edge,
 * which loads from static.cloudflareinsights.com and reports to cloudflareinsights.com.
 */
const CF_BEACON_SCRIPT = 'https://static.cloudflareinsights.com';
const CF_BEACON_CONNECT = 'https://cloudflareinsights.com';

export const CSP_HEADER =
  `default-src 'self'; script-src 'self' ${CF_BEACON_SCRIPT}; style-src 'self' 'unsafe-inline'; ` +
  `img-src 'self' data: blob:; connect-src 'self' ws: wss: ${CF_BEACON_CONNECT};`;

const GA_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]{4,16}$/;

/** `GA_MEASUREMENT_ID` (GA4 web stream) when well-formed; otherwise null (analytics off). */
export function resolveGaMeasurementId(
  raw: string | null | undefined = process.env.GA_MEASUREMENT_ID,
): string | null {
  const id = (raw ?? '').trim();
  return GA_MEASUREMENT_ID_PATTERN.test(id) ? id : null;
}

/** CSP for the lobby; adds only Google's documented GA4 hosts when a measurement ID is set. */
export function buildCspHeader(gaMeasurementId: string | null): string {
  if (!gaMeasurementId) return CSP_HEADER;
  const gaScript = 'https://*.googletagmanager.com';
  const gaBeacons =
    'https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com';
  return (
    `default-src 'self'; script-src 'self' ${CF_BEACON_SCRIPT} ${gaScript}; style-src 'self' 'unsafe-inline'; ` +
    `img-src 'self' data: blob: https://*.google-analytics.com https://*.googletagmanager.com; ` +
    `connect-src 'self' ws: wss: ${CF_BEACON_CONNECT} ${gaBeacons};`
  );
}

// ---------------------------------------------------------------------------
// Client IP resolution and lobby -> site signed client-IP header.
// ---------------------------------------------------------------------------

/** Header carrying the lobby-computed client IP to site shards. */
export const CLIENT_IP_HEADER_NAME = 'x-warehouse-client-ip';
/** HMAC binding `CLIENT_IP_HEADER_NAME` to the accompanying `x-warehouse-proxy` token. */
export const CLIENT_IP_SIG_HEADER_NAME = 'x-warehouse-client-ip-sig';

/**
 * Number of trusted reverse-proxy hops in front of the lobby. Direct `*.run.app` traffic passes
 * through exactly one Google Front End, which appends the real peer address as the right-most
 * `X-Forwarded-For` entry (anything to its left is client-supplied). Set `TRUSTED_PROXY_HOPS=2`
 * only if an external HTTPS load balancer is placed in front of Cloud Run.
 */
export function resolveTrustedProxyHops(raw: string | undefined = process.env.TRUSTED_PROXY_HOPS): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 4 ? n : 1;
}

/**
 * Resolves the client IP the same way Fastify `trustProxy: <hops>` does: walk from the socket peer
 * leftward through `X-Forwarded-For`, trusting exactly `trustedHops` entries, and return the first
 * untrusted address. Never returns the raw left-most (client-controlled) entry when more hops exist.
 */
export function resolveClientIp(
  forwardedFor: string | string[] | undefined,
  remoteAddress: string | undefined,
  trustedHops: number,
): string {
  const socketAddr = remoteAddress || '127.0.0.1';
  const raw = Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor ?? '';
  const xff = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  // Nearest hop first: socket peer, then XFF right-to-left.
  const chain = [socketAddr, ...xff.reverse()];
  const idx = Math.min(Math.max(0, trustedHops), chain.length - 1);
  return chain[idx];
}

/** Signs the client IP bound to a specific `x-warehouse-proxy` token value. */
export function signClientIp(ip: string, proxyToken: string, secret: string): string {
  return createHmac('sha256', secret).update(`client-ip:${proxyToken}:${ip}`).digest('base64url');
}

export class TokenBucketRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; lastRefillMs: number }>();
  private lastSweepMs = 0;
  /** A bucket idle this long has fully refilled, so forgetting it is lossless. */
  private readonly idleTtlMs: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerMs: number,
    private readonly maxEntries: number = 50_000,
    private readonly sweepIntervalMs: number = 60_000,
  ) {
    this.idleTtlMs = Math.max(1_000, Math.ceil(capacity / Math.max(refillPerMs, 1e-9)));
  }

  get size(): number {
    return this.buckets.size;
  }

  /** Evicts buckets idle past the full-refill TTL; enforces a hard cap by evicting oldest first. */
  sweep(nowMs: number): void {
    this.lastSweepMs = nowMs;
    for (const [key, b] of this.buckets) {
      if (nowMs - b.lastRefillMs >= this.idleTtlMs) this.buckets.delete(key);
    }
    if (this.buckets.size > this.maxEntries) {
      // Map iteration is insertion order; re-inserted keys (below) move to the tail.
      const excess = this.buckets.size - this.maxEntries;
      let i = 0;
      for (const key of this.buckets.keys()) {
        if (i++ >= excess) break;
        this.buckets.delete(key);
      }
    }
  }

  allow(ip: string, nowMs: number): boolean {
    if (nowMs - this.lastSweepMs >= this.sweepIntervalMs || this.buckets.size > this.maxEntries) {
      this.sweep(nowMs);
    }
    const existing = this.buckets.get(ip);
    if (!existing) {
      this.buckets.set(ip, { tokens: this.capacity - 1, lastRefillMs: nowMs });
      return true;
    }
    this.buckets.delete(ip);
    this.buckets.set(ip, existing);
    const elapsed = Math.max(0, nowMs - existing.lastRefillMs);
    const refilled = Math.min(this.capacity, existing.tokens + elapsed * this.refillPerMs);
    if (refilled < 1) {
      existing.tokens = refilled;
      existing.lastRefillMs = nowMs;
      return false;
    }
    existing.tokens = refilled - 1;
    existing.lastRefillMs = nowMs;
    return true;
  }
}

let cachedSecret: string | null = null;
let devProcessSecret: string | null = null;

export async function resolveTicketSecret(explicitSecret?: string): Promise<string> {
  if (explicitSecret) return explicitSecret;
  if (process.env.TICKET_HMAC_SECRET) return process.env.TICKET_HMAC_SECRET;
  if (process.env.TICKET_HMAC_KEY) return process.env.TICKET_HMAC_KEY;
  if (process.env.TICKET_SECRET) return process.env.TICKET_SECRET;
  if (cachedSecret) return cachedSecret;

  const secretName = process.env.TICKET_HMAC_SECRET_NAME;
  if (secretName) {
    const client = new SecretManagerServiceClient();
    const [version] = await client.accessSecretVersion({ name: secretName });
    const payload = version.payload?.data
      ? Buffer.from(version.payload.data).toString('utf8').trim()
      : '';
    if (payload.length >= 16) {
      cachedSecret = payload;
      return payload;
    }
  }

  if (process.env.K_SERVICE) {
    throw new Error(
      'TICKET_HMAC_SECRET, TICKET_HMAC_SECRET_NAME, or TICKET_SECRET must be configured in Cloud Run',
    );
  }

  // Local dev only: random per-process secret (never a committed literal). Tickets and proxy
  // headers minted with it are only valid for this process; set TICKET_HMAC_SECRET to the same
  // value for the lobby and site shards to run them together (docs/operations.md).
  if (!devProcessSecret) {
    devProcessSecret = randomBytes(32).toString('base64url');
    console.warn(
      '[lobby] TICKET_HMAC_SECRET is unset; using a random per-process dev secret. ' +
        'Set TICKET_HMAC_SECRET for both lobby and site to connect them locally.',
    );
  }
  return devProcessSecret;
}

export const CANONICAL_PATH_REDIRECTS = new Map<string, string>([
  ['/index.html', '/'],
  ['/agents', '/agents.html'],
  ['/agents/', '/agents.html'],
  ['/trials', '/trials.html'],
  ['/trials/', '/trials.html'],
]);

export function publicHost(req: FastifyRequest): string {
  const fwd = req.headers['x-forwarded-host'];
  const raw = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim() || req.hostname;
  return /^[a-z0-9.-]+(:\d{1,5})?$/i.test(raw) ? raw.toLowerCase() : 'freightfloor.com';
}

export function publicOrigin(req: FastifyRequest): string {
  return `https://${publicHost(req)}`;
}

export function isLocalHost(host: string): boolean {
  const bare = host.replace(/:\d+$/, '');
  return (
    bare === 'localhost' ||
    bare === '127.0.0.1' ||
    bare === '::1' ||
    bare === '[::1]' ||
    bare === '0.0.0.0' ||
    bare.endsWith('.local') ||
    bare.endsWith('.localhost')
  );
}

// Behind Cloudflare -> Cloud Run, GFE rewrites X-Forwarded-Proto to `https` on the edge->origin
// hop while Cloudflare preserves the viewer's real scheme in `CF-Visitor: {"scheme":"http"}`.
export function clientScheme(req: FastifyRequest): 'http' | 'https' | null {
  const cfVisitor = req.headers['cf-visitor'];
  const rawCf = Array.isArray(cfVisitor) ? cfVisitor[0] : cfVisitor;
  if (rawCf) {
    try {
      const parsed = JSON.parse(rawCf) as { scheme?: unknown };
      if (parsed.scheme === 'http' || parsed.scheme === 'https') return parsed.scheme;
    } catch {
      // Ignore malformed header and fall back to X-Forwarded-Proto.
    }
  }
  const xfp = req.headers['x-forwarded-proto'];
  const rawProto = (Array.isArray(xfp) ? xfp[0] : xfp)?.split(',')[0]?.trim().toLowerCase();
  if (rawProto === 'http' || rawProto === 'https') return rawProto;
  return null;
}

/**
 * Registers canonical HTTPS/path 301 redirect (`onRequest`) and security/crawler headers (`onSend`).
 */
export function registerSecurityHooks(app: FastifyInstance, cspHeader: string): void {
  // Canonicalize plain-HTTP requests on public hosts and non-canonical page aliases (`/index.html`,
  // `/agents`, `/trials`) with a single 301 redirect so crawlers never see duplicate 200 pages.
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return;
    const qIdx = req.url.indexOf('?');
    const rawPath = qIdx === -1 ? req.url : req.url.slice(0, qIdx);
    const search = qIdx === -1 ? '' : req.url.slice(qIdx);
    if (rawPath === '/healthz' || rawPath === '/healthz/') return;

    const host = publicHost(req);
    const needsHttps = !isLocalHost(host) && clientScheme(req) === 'http';
    const canonicalPath = CANONICAL_PATH_REDIRECTS.get(rawPath) ?? null;
    if (!needsHttps && !canonicalPath) return;

    const targetPath = canonicalPath ?? rawPath;
    const location = needsHttps ? `https://${host}${targetPath}${search}` : `${targetPath}${search}`;
    return reply
      .code(301)
      .header('Location', location)
      .header('Cache-Control', 'public, max-age=3600')
      .send();
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('Content-Security-Policy', cspHeader);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    const host = publicHost(req);
    if (!isLocalHost(host) && clientScheme(req) === 'https') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const rawPath = req.url.split('?')[0] ?? '';
    if (
      host.replace(/:\d+$/, '').endsWith('.run.app') ||
      rawPath === '/llms.txt' ||
      rawPath.startsWith('/api/') ||
      rawPath === '/healthz' ||
      rawPath === '/healthz/'
    ) {
      reply.header('X-Robots-Tag', 'noindex, nofollow');
    }
    return payload;
  });
}
