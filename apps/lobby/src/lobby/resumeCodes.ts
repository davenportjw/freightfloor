import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { PlayerIdentityResult } from './constants.js';

// ---------------------------------------------------------------------------
// Resume codes: secret, per-player bearer codes replacing callsign-based resume.
// ---------------------------------------------------------------------------

export const RESUME_TOKEN_PREFIX = 'wr1_';
const RESUME_TOKEN_PATTERN = /^wr1_[A-Za-z0-9_-]{32}$/;

/** Deterministic resume code for a clientId: `wr1_` + 32 base64url chars of HMAC-SHA256. */
export function resumeTokenFor(clientId: string, secret: string): string {
  const mac = createHmac('sha256', secret)
    .update(`warehouse-resume:v1:${clientId}`)
    .digest('base64url')
    .slice(0, 32);
  return `${RESUME_TOKEN_PREFIX}${mac}`;
}

/**
 * Opaque public player id (`p1_` + 22 base64url chars of
 * `HMAC-SHA256(secret, "warehouse-public:v1:" + clientId)`). Raw clientIds act as bearer secrets
 * (queue claims, own-identity joins), so public responses such as the `/api/network` leaderboard
 * expose only this id. `apps/site/src/public-id.ts` uses the identical derivation with the same
 * `TICKET_HMAC_SECRET`, so leaderboard rows and site presence/welcome ids match.
 */
export const PUBLIC_ID_PREFIX = 'p1_';
export const PUBLIC_ID_PATTERN = /^p1_[A-Za-z0-9_-]{22}$/;

export function publicIdFor(clientId: string, secret: string): string {
  const mac = createHmac('sha256', secret)
    .update(`warehouse-public:v1:${clientId}`)
    .digest('base64url')
    .slice(0, 22);
  return `${PUBLIC_ID_PREFIX}${mac}`;
}

export function isResumeTokenFormat(value: string): boolean {
  return RESUME_TOKEN_PATTERN.test(value);
}

export const INVALID_RESUME_ERROR = 'invalid_resume_code';
export const INVALID_RESUME_MESSAGE =
  'No existing driver callsign matches that name. Leave it blank to keep your assigned callsign, or enter an existing callsign / resume code.';
export const INVALID_RESUME_CODE: PlayerIdentityResult = {
  ok: false,
  error: INVALID_RESUME_ERROR,
  message: INVALID_RESUME_MESSAGE,
};

/** SHA-256 (hex) of a resume code; this is what is persisted on the player doc. */
export function hashResumeToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time check that `token` is the resume code minted for `clientId`. */
export function verifyResumeToken(token: string, clientId: string, secret: string): boolean {
  const expected = Buffer.from(resumeTokenFor(clientId, secret), 'utf8');
  const actual = Buffer.from(token, 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
