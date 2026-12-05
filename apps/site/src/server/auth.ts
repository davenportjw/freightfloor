import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  PROXY_HEADER_NAME,
  isValidSiteId,
  verifyProxyHeader,
  verifyTicket,
  type SiteId,
} from '@warehouse/protocol';
import { validateDisplayName } from '@warehouse/armor';
import type {
  IdTokenVerifierClient,
  PubSubPushVerifierOptions,
  PushTokenClaims,
  TransferPushTokenVerifier,
} from './constants.js';

/**
 * Accepted audiences for `/internal/transfer` push tokens: `TRANSFER_PUSH_AUDIENCE`
 * (comma-separated override) plus `https://<Host>/internal/transfer`.
 */
export function transferPushAudiences(
  host: string | undefined,
  override: string | undefined = process.env.TRANSFER_PUSH_AUDIENCE,
): string[] {
  const out = (override ?? '')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  if (host) out.push(`https://${host}/internal/transfer`);
  return [...new Set(out)];
}

/** Marker Cloud Run IAM writes over the JWT signature after it has verified the token itself. */
export const CLOUD_RUN_SIGNATURE_REMOVED = 'SIGNATURE_REMOVED_BY_GOOGLE';

const GOOGLE_ID_TOKEN_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

function decodeJwtPayload(segment: string): PushTokenClaims | null {
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as PushTokenClaims) : null;
  } catch {
    return null;
  }
}

function claimsMatch(
  claims: PushTokenClaims,
  expectedEmail: string,
  audiences: readonly string[],
): boolean {
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  const auds = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  return (
    claims.email === expectedEmail && verified && auds.some((a) => audiences.includes(a))
  );
}

/**
 * Verifies the Pub/Sub push OIDC token on `/internal/transfer`.
 *
 * The site services are IAM-protected Cloud Run services: Cloud Run validates the
 * token at the platform layer and may replace its signature segment with
 * `SIGNATURE_REMOVED_BY_GOOGLE` before it reaches the container. In that case the
 * signature cannot be re-checked, so the claims are decoded and still required to
 * match (`email`, `email_verified`, `aud`, unexpired `exp`, Google issuer). Any
 * other token gets full `verifyIdToken` signature verification.
 */
export function createPubSubPushVerifier(
  expectedEmail: string | undefined = process.env.PUBSUB_PUSH_SERVICE_ACCOUNT,
  opts: PubSubPushVerifierOptions = {},
): TransferPushTokenVerifier {
  const now = opts.now ?? Date.now;
  let clientPromise: Promise<IdTokenVerifierClient> | null = opts.client
    ? Promise.resolve(opts.client)
    : null;
  return async (token, audience) => {
    if (!expectedEmail) {
      console.error('[site] PUBSUB_PUSH_SERVICE_ACCOUNT is not set; rejecting push token');
      return false;
    }
    const audiences = (typeof audience === 'string' ? [audience] : [...audience]).filter(Boolean);
    if (audiences.length === 0) return false;
    const parts = token.split('.');
    try {
      if (parts.length === 3 && parts[2] === CLOUD_RUN_SIGNATURE_REMOVED) {
        const claims = decodeJwtPayload(parts[1]);
        if (!claims) return false;
        const expMs = typeof claims.exp === 'number' ? claims.exp * 1000 : 0;
        if (expMs <= now()) return false;
        if (claims.iss !== undefined && !GOOGLE_ID_TOKEN_ISSUERS.has(claims.iss)) return false;
        return claimsMatch(claims, expectedEmail, audiences);
      }
      clientPromise ??= import('google-auth-library').then(
        ({ OAuth2Client }) => new OAuth2Client() as unknown as IdTokenVerifierClient,
      );
      const client = await clientPromise;
      const ticket = await client.verifyIdToken({ idToken: token, audience: audiences });
      const payload = ticket.getPayload();
      return Boolean(payload && claimsMatch(payload, expectedEmail, audiences));
    } catch (err) {
      console.warn(
        `[site] Pub/Sub push token rejected: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  };
}

export function hasValidProxyHeader(
  headers: Record<string, string | string[] | undefined>,
  siteId: SiteId,
  ticketSecret: string,
  targetSite: SiteId = siteId,
): boolean {
  const raw = headers[PROXY_HEADER_NAME];
  const token = Array.isArray(raw) ? raw[0] : raw;
  if (verifyProxyHeader(token, targetSite, ticketSecret)) return true;
  if (targetSite !== siteId && verifyProxyHeader(token, siteId, ticketSecret)) {
    return true;
  }
  return false;
}

/**
 * Resolves the trusted client IP for a WebSocket upgrade.
 * Only trusts the lobby-computed `x-warehouse-client-ip` when this upgrade carries a
 * valid `x-warehouse-proxy` token AND the IP's HMAC (bound to that exact token) verifies.
 * Otherwise falls back to the socket peer address. Never uses raw XFF headers.
 */
export function resolveClientIp(
  req: IncomingMessage,
  siteId: SiteId,
  ticketSecret: string,
  url: URL,
): string {
  const socketIp = req.socket?.remoteAddress || '127.0.0.1';
  const first = (v: string | string[] | undefined): string | undefined =>
    Array.isArray(v) ? v[0] : v;
  const proxyToken = first(req.headers[PROXY_HEADER_NAME])?.trim();
  const claimedIp = first(req.headers['x-warehouse-client-ip'])?.trim();
  const claimedSig = first(req.headers['x-warehouse-client-ip-sig'])?.trim();
  if (!proxyToken || !claimedIp || !claimedSig || claimedIp.length > 64) return socketIp;
  const urlSite = url.searchParams.get('site');
  const proxyOk =
    hasValidProxyHeader(req.headers, siteId, ticketSecret) ||
    (urlSite !== null &&
      isValidSiteId(urlSite) &&
      hasValidProxyHeader(req.headers, siteId, ticketSecret, urlSite));
  if (!proxyOk) return socketIp;
  const expected = Buffer.from(
    createHmac('sha256', ticketSecret)
      .update(`client-ip:${proxyToken}:${claimedIp}`)
      .digest('base64url'),
    'utf8',
  );
  const actual = Buffer.from(claimedSig, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual)
    ? claimedIp
    : socketIp;
}

export function pruneConsumedTickets(
  consumedTicketIds: Map<string, number>,
  nowMs: number,
): void {
  for (const [jti, exp] of consumedTicketIds) {
    if (exp < nowMs) {
      consumedTicketIds.delete(jti);
    }
  }
}

/**
 * Checks whether a ticket's `jti` was already consumed and records it if fresh.
 * Returns `false` if already consumed (replay detected), `true` otherwise.
 */
export function consumeTicketJti(
  consumedTicketIds: Map<string, number>,
  jti: string | undefined,
  exp: number,
  nowMs: number,
): boolean {
  pruneConsumedTickets(consumedTicketIds, nowMs);
  if (!jti) return true;
  if (consumedTicketIds.has(jti)) {
    return false;
  }
  consumedTicketIds.set(jti, exp);
  return true;
}

export type VerifiedTicketPayload = Extract<
  ReturnType<typeof verifyTicket>,
  { ok: true }
>['payload'];

export type InitialJoinTicketResult =
  | { ok: true; payload: VerifiedTicketPayload; name: string }
  | { ok: false; code: string; message: string; closeReason: string };

/**
 * Verifies an initial join ticket: HMAC signature/expiry, siteId match, jti replay
 * protection, and display-name validation.
 */
export function verifyInitialJoinTicket(
  ticket: string,
  ticketSecret: string,
  siteId: SiteId,
  consumedTicketIds: Map<string, number>,
  nowMs: number,
): InitialJoinTicketResult {
  const verified = verifyTicket(ticket, ticketSecret, nowMs);
  if (!verified.ok) {
    return {
      ok: false,
      code: 'unauthorized',
      message: `Invalid ticket: ${verified.error}`,
      closeReason: `Invalid ticket: ${verified.error}`,
    };
  }

  const { payload } = verified;
  if (payload.siteId !== siteId) {
    return {
      ok: false,
      code: 'wrong_site',
      message: `Ticket issued for ${payload.siteId}, not ${siteId}`,
      closeReason: 'Wrong siteId in ticket',
    };
  }

  if (!consumeTicketJti(consumedTicketIds, payload.jti, payload.exp, nowMs)) {
    return {
      ok: false,
      code: 'REQUEUE_REQUIRED',
      message: 'Ticket has already been used; request a fresh ticket via /api/join.',
      closeReason: 'Ticket already consumed',
    };
  }

  const nameCheck = validateDisplayName(payload.name, {
    allowBotPrefix: payload.isBot,
  });
  if (!nameCheck.ok) {
    return {
      ok: false,
      code: nameCheck.code,
      message: nameCheck.message,
      closeReason: nameCheck.message,
    };
  }

  return { ok: true, payload, name: nameCheck.name };
}

/** Extracts a valid `SiteId` from a join ticket without consuming its `jti` (for WS upgrade routing). */
export function extractSiteFromTicket(ticket: string, ticketSecret: string): SiteId | null {
  const verified = verifyTicket(ticket, ticketSecret);
  if (verified.ok && isValidSiteId(verified.payload.siteId)) {
    return verified.payload.siteId;
  }
  return null;
}

/**
 * Verifies proxy HMAC or Pub/Sub OIDC bearer auth for `POST /internal/transfer`.
 */
export async function verifyTransferPushRequest(
  headers: Record<string, string | string[] | undefined>,
  siteId: SiteId,
  ticketSecret: string,
  requireProxyAuth: boolean,
  verifyTransferPushToken: TransferPushTokenVerifier,
  onVerifyError: (err: unknown) => void,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const authHeader = headers.authorization;
  const bearerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : null;
  if (hasValidProxyHeader(headers, siteId, ticketSecret)) {
    return { ok: true };
  }
  if (bearerToken) {
    // Pub/Sub push carries a Google-signed OIDC token; merely having a
    // bearer header is not proof of origin, so always verify it.
    // The push subscription sets no explicit audience, so Pub/Sub uses the push
    // endpoint URL (`${site uri}/internal/transfer`), whose host is the Host header.
    const host = Array.isArray(headers.host) ? headers.host[0] : headers.host;
    const audience = transferPushAudiences(host);
    let verified = false;
    try {
      verified = await verifyTransferPushToken(bearerToken, audience);
    } catch (err) {
      onVerifyError(err);
      verified = false;
    }
    if (!verified) {
      return { ok: false, error: 'Invalid Pub/Sub push token' };
    }
    return { ok: true };
  }
  if (requireProxyAuth) {
    return { ok: false, error: 'Unauthorized internal transfer request' };
  }
  return { ok: true };
}
