/**
 * Custom Floor Trial Share Codes (`ff-t1_<base64url>`).
 *
 * Encodes a self-contained `TrialLevel` (on any of the 4 regional maps: `den-1`, `slc-2`,
 * `phx-3`, `abq-4`) into a compact, URL-safe string and validates decoded levels strictly
 * against real map geometry, hazard/object limits, and full A* routability before accepting.
 *
 * Uses pure JS UTF-8 + base64url (no Node `Buffer`) so the exact same module runs in browser
 * builds and Node tests.
 */
import { z } from 'zod';
import { BASE_SITE_IDS, type BaseSiteId } from '@warehouse/protocol';
import { createWorld } from './engine.js';
import { findPath, isBlocked } from './map.js';
import { trafficTiles } from './trialMechanics.js';
import { createTrial } from './trials.js';
import type { TrialLevel, TrialPallet } from './trialTypes.js';
import type { Point } from './types.js';

export const TRIAL_SHARE_CODE_PREFIX = 'ff-t1_';
export const TRIAL_SHARE_CODE_VERSION = 1;
export const TRIAL_SHARE_CODE_MAX_CHARS = 4096;

export const CUSTOM_TRIAL_MAX_PALLETS = 12;
export const CUSTOM_TRIAL_MAX_CONES = 40;
export const CUSTOM_TRIAL_MAX_SPILLS = 24;
export const CUSTOM_TRIAL_MAX_TRAFFIC = 6;
export const CUSTOM_TRIAL_MAX_TRAFFIC_WAYPOINTS = 8;
export const CUSTOM_TRIAL_MAX_WINDOWS = 9;
export const CUSTOM_TRIAL_MAX_CHARGERS = 20;
export const CUSTOM_TRIAL_NAME_MAX = 40;
export const CUSTOM_TRIAL_BLURB_MAX = 120;
export const CUSTOM_TRIAL_TIP_MAX = 160;

const BaseSiteIdSchema = z.enum(BASE_SITE_IDS);
const TilePointSchema = z.object({
  x: z.number().int().min(0).max(200),
  y: z.number().int().min(0).max(200),
}).strict();

const PalletPayloadSchema = z.object({
  rack: z.string().min(1).max(16).optional(),
  from: z.string().min(1).max(16).optional(),
  bay: z.string().min(1).max(16).optional(),
  to: z.string().min(1).max(16).optional(),
  fragile: z.boolean().optional(),
  heavy: z.boolean().optional(),
}).strict();

const WindowPayloadSchema = z.object({
  period: z.number().finite().gt(0).max(120),
  open: z.number().finite().gt(0).max(120),
  offset: z.number().finite().min(-120).max(120).optional(),
}).strict();

const BatteryPayloadSchema = z.object({
  start: z.number().finite().gt(0).max(100),
  perTile: z.number().finite().gt(0).max(5),
  chargers: z.array(TilePointSchema).min(1).max(CUSTOM_TRIAL_MAX_CHARGERS),
}).strict();

const TrafficPayloadSchema = z.object({
  path: z.array(TilePointSchema).min(2).max(CUSTOM_TRIAL_MAX_TRAFFIC_WAYPOINTS),
  speed: z.number().finite().gt(0).max(8),
  phase: z.number().finite().min(0).max(500).optional(),
}).strict();

const ShareCodePayloadSchema = z.object({
  v: z.literal(TRIAL_SHARE_CODE_VERSION),
  siteId: BaseSiteIdSchema,
  name: z.string().trim().min(1).max(CUSTOM_TRIAL_NAME_MAX),
  blurb: z.string().trim().max(CUSTOM_TRIAL_BLURB_MAX).optional(),
  tip: z.string().trim().max(CUSTOM_TRIAL_TIP_MAX).optional(),
  start: z.object({
    x: z.number().int().min(0).max(200),
    y: z.number().int().min(0).max(200),
    angle: z.number().finite().min(-Math.PI * 2).max(Math.PI * 2),
  }).strict(),
  stackMax: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  pallets: z.array(PalletPayloadSchema).min(1).max(CUSTOM_TRIAL_MAX_PALLETS),
  rackHp: z.number().int().min(1).max(5).optional(),
  parScale: z.number().finite().min(0.5).max(2.0).optional(),
  spills: z.array(TilePointSchema).max(CUSTOM_TRIAL_MAX_SPILLS).optional(),
  cones: z.array(TilePointSchema).max(CUSTOM_TRIAL_MAX_CONES).optional(),
  battery: BatteryPayloadSchema.optional(),
  windows: z.record(z.string().min(1).max(16), WindowPayloadSchema).optional(),
  traffic: z.array(TrafficPayloadSchema).max(CUSTOM_TRIAL_MAX_TRAFFIC).optional(),
  visibility: z.number().finite().min(3).max(10).optional(),
}).strict();

type ShareCodePayload = z.infer<typeof ShareCodePayloadSchema>;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INV = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i++) table[B64.charCodeAt(i)] = i;
  return table;
})();

function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) out += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) out += B64[n & 63];
  }
  return out;
}

function fromBase64Url(s: string): Uint8Array {
  if (!s.length || s.length % 4 === 1) throw new Error('Invalid base64url length');
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < s.length; i += 4) {
    let n = 0;
    const chunk = Math.min(4, s.length - i);
    for (let k = 0; k < 4; k++) {
      let v = 0;
      if (k < chunk) {
        const c = s.charCodeAt(i + k);
        v = c < 128 ? B64_INV[c] : -1;
        if (v < 0) throw new Error('Invalid base64url character');
      }
      n = (n << 6) | v;
    }
    out[o++] = (n >> 16) & 255;
    if (chunk > 2) out[o++] = (n >> 8) & 255;
    if (chunk > 3) out[o++] = n & 255;
  }
  return out.subarray(0, o);
}

function fnv1aHex(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const ptKey = (p: Point): string => `${p.x},${p.y}`;

function roundAngle(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return Math.round(a * 10000) / 10000;
}

function cleanPallet(p: TrialPallet): TrialPallet {
  const out: TrialPallet = {};
  if (p.rack) out.rack = p.rack;
  if (p.from) out.from = p.from;
  if (p.bay) out.bay = p.bay;
  if (p.to) out.to = p.to;
  if (p.fragile) out.fragile = true;
  if (p.heavy) out.heavy = true;
  return out;
}

function buildPayload(level: TrialLevel): ShareCodePayload {
  const siteId: BaseSiteId = level.siteId ?? 'den-1';
  const payload: ShareCodePayload = {
    v: TRIAL_SHARE_CODE_VERSION,
    siteId,
    name: (level.name || 'Custom Trial').trim().slice(0, CUSTOM_TRIAL_NAME_MAX),
    start: {
      x: level.start.x,
      y: level.start.y,
      angle: roundAngle(level.start.angle),
    },
    stackMax: level.stackMax,
    pallets: level.pallets.map(cleanPallet),
  };
  if (level.blurb?.trim()) payload.blurb = level.blurb.trim().slice(0, CUSTOM_TRIAL_BLURB_MAX);
  if (level.tip?.trim()) payload.tip = level.tip.trim().slice(0, CUSTOM_TRIAL_TIP_MAX);
  if (level.rackHp !== undefined) payload.rackHp = level.rackHp;
  if (level.parScale !== undefined) payload.parScale = Math.round(level.parScale * 1000) / 1000;
  if (level.spills?.length) payload.spills = level.spills.map((p) => ({ x: p.x, y: p.y }));
  if (level.cones?.length) payload.cones = level.cones.map((p) => ({ x: p.x, y: p.y }));
  if (level.battery) {
    payload.battery = {
      start: level.battery.start,
      perTile: level.battery.perTile,
      chargers: level.battery.chargers.map((c) => ({ x: c.x, y: c.y })),
    };
  }
  if (level.windows && Object.keys(level.windows).length > 0) {
    payload.windows = Object.fromEntries(
      Object.entries(level.windows).map(([k, w]) => [
        k,
        w.offset !== undefined ? { period: w.period, open: w.open, offset: w.offset } : { period: w.period, open: w.open },
      ]),
    );
  }
  if (level.traffic?.length) {
    payload.traffic = level.traffic.map((t) => ({
      path: t.path.map((p) => ({ x: p.x, y: p.y })),
      speed: t.speed,
      ...(t.phase !== undefined ? { phase: t.phase } : {}),
    }));
  }
  if (level.visibility !== undefined) payload.visibility = level.visibility;
  return payload;
}

export type ValidateCustomTrialResult =
  | { ok: true; level: TrialLevel; par: number }
  | { ok: false; error: string };

/**
 * Validates a custom `TrialLevel` strictly against its regional `siteId` map bounds,
 * valid rack/bay/dock IDs, object count limits, non-blocked placements, and full A* routability.
 */
export function validateCustomTrialLevel(level: TrialLevel): ValidateCustomTrialResult {
  const payload = buildPayload(level);
  const parsed = ShareCodePayloadSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return { ok: false, error: `Invalid trial data (${where}${issue?.message ?? 'schema error'})` };
  }
  const data = parsed.data;
  const w = createWorld({ agents: 0, siteId: data.siteId });
  w.orders.length = 0;
  w.spills.length = 0;
  w.cones.clear();
  const m = w.map;

  const inBounds = (p: Point): boolean => p.x >= 1 && p.x <= m.w - 2 && p.y >= 1 && p.y <= m.h - 2;

  if (!inBounds(data.start)) {
    return { ok: false, error: `Start tile (${data.start.x},${data.start.y}) is out of bounds for ${data.siteId}` };
  }
  if (m.staticBlock[data.start.y * m.w + data.start.x]) {
    return { ok: false, error: `Start tile (${data.start.x},${data.start.y}) is blocked on ${data.siteId}` };
  }

  // Validate pallets (source/destination XOR and existence on chosen siteId).
  for (let i = 0; i < data.pallets.length; i++) {
    const p = data.pallets[i];
    if (Boolean(p.rack) === Boolean(p.from)) {
      return { ok: false, error: `Pallet #${i + 1} must specify exactly one of rack or from` };
    }
    if (Boolean(p.bay) === Boolean(p.to)) {
      return { ok: false, error: `Pallet #${i + 1} must specify exactly one of bay or to` };
    }
    if (p.rack && !m.racks.some((r) => r.id === p.rack)) {
      return { ok: false, error: `Unknown rack ${p.rack} on ${data.siteId}` };
    }
    if (p.to && !m.racks.some((r) => r.id === p.to)) {
      return { ok: false, error: `Unknown putaway rack ${p.to} on ${data.siteId}` };
    }
    if (p.bay && !m.bays.some((b) => b.id === p.bay)) {
      return { ok: false, error: `Unknown bay ${p.bay} on ${data.siteId}` };
    }
    if (p.from && !m.westDocks.some((d) => d.id === p.from) && !m.bays.some((b) => b.id === p.from)) {
      return { ok: false, error: `Unknown inbound dock ${p.from} on ${data.siteId}` };
    }
  }

  // Validate cones (bounds, non-wall, non-start, unique).
  const coneKeys = new Set<string>();
  const startKey = ptKey(data.start);
  for (const c of data.cones ?? []) {
    if (!inBounds(c)) return { ok: false, error: `Cone (${c.x},${c.y}) is out of bounds` };
    if (m.staticBlock[c.y * m.w + c.x]) return { ok: false, error: `Cone (${c.x},${c.y}) overlaps a wall or rack` };
    const k = ptKey(c);
    if (k === startKey) return { ok: false, error: `Cone (${c.x},${c.y}) blocks the start tile` };
    if (coneKeys.has(k)) return { ok: false, error: `Duplicate cone at (${c.x},${c.y})` };
    coneKeys.add(k);
    w.cones.add(k);
  }

  // Validate spills.
  for (const s of data.spills ?? []) {
    if (!inBounds(s) || isBlocked(w, s.x, s.y)) {
      return { ok: false, error: `Spill (${s.x},${s.y}) is blocked or out of bounds` };
    }
  }

  // Validate dock windows.
  if (data.windows) {
    const entries = Object.entries(data.windows);
    if (entries.length > CUSTOM_TRIAL_MAX_WINDOWS) {
      return { ok: false, error: `Too many dock windows (max ${CUSTOM_TRIAL_MAX_WINDOWS})` };
    }
    for (const [bayId, win] of entries) {
      if (!m.bays.some((b) => b.id === bayId)) {
        return { ok: false, error: `Dock window references unknown bay ${bayId}` };
      }
      if (win.open >= win.period) {
        return { ok: false, error: `Dock window for ${bayId} must have open < period` };
      }
    }
  }

  // Validate battery chargers.
  if (data.battery) {
    for (const c of data.battery.chargers) {
      if (!m.chargers.some((mc) => mc.x === c.x && mc.y === c.y)) {
        return { ok: false, error: `Charger (${c.x},${c.y}) is not a valid charger tile on ${data.siteId}` };
      }
      if (isBlocked(w, c.x, c.y)) {
        return { ok: false, error: `Charger (${c.x},${c.y}) is blocked` };
      }
      if (!findPath(w, data.start.x, data.start.y, c.x, c.y)) {
        return { ok: false, error: `Charger (${c.x},${c.y}) is unreachable from start` };
      }
    }
  }

  // Materialize normalized custom TrialLevel and verify via createTrial + full A* routability.
  const canonicalJson = JSON.stringify(data);
  const customLevel: TrialLevel = {
    id: `custom-${fnv1aHex(canonicalJson)}`,
    num: 1,
    siteId: data.siteId,
    packId: 'custom',
    name: data.name,
    blurb: data.blurb ?? `Custom ${data.siteId.toUpperCase()} floor trial.`,
    tip: data.tip ?? 'Custom shared trial. Deliver every pallet cleanly!',
    start: data.start,
    pallets: data.pallets,
    stackMax: data.stackMax,
    ...(data.rackHp !== undefined ? { rackHp: data.rackHp } : {}),
    ...(data.parScale !== undefined ? { parScale: data.parScale } : {}),
    ...(data.spills?.length ? { spills: data.spills } : {}),
    ...(data.cones?.length ? { cones: data.cones } : {}),
    ...(data.battery ? { battery: data.battery } : {}),
    ...(data.windows ? { windows: data.windows } : {}),
    ...(data.traffic?.length ? { traffic: data.traffic } : {}),
    ...(data.visibility !== undefined ? { visibility: data.visibility } : {}),
  };

  let tr;
  try {
    tr = createTrial(customLevel);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Trial is not routable' };
  }

  if (!Number.isFinite(tr.state.par) || tr.state.par <= 0) {
    return { ok: false, error: 'Computed par time is invalid' };
  }

  // Verify every pickup & drop tile is unblocked, unique, and reachable from start via A*.
  const pickupKeys = new Set<string>();
  const keepKeys = new Set<string>([startKey]);
  for (let i = 0; i < tr.world.orders.length; i++) {
    const o = tr.world.orders[i];
    const pk = { x: o.slot.ax, y: o.slot.ay };
    const pKey = ptKey(pk);
    if (isBlocked(tr.world, pk.x, pk.y)) {
      return { ok: false, error: `Pallet #${i + 1} pickup tile (${pk.x},${pk.y}) is blocked` };
    }
    if (pickupKeys.has(pKey)) {
      return { ok: false, error: `Multiple pallets share pickup tile (${pk.x},${pk.y})` };
    }
    pickupKeys.add(pKey);
    keepKeys.add(pKey);

    let dropPt: Point | null = null;
    if (o.putaway) {
      dropPt = { x: o.putaway.ax, y: o.putaway.ay };
    } else {
      const bay = tr.world.map.bays.find((b) => b.id === o.bay);
      if (bay) {
        outer: for (const t of bay.tiles) {
          for (const [dx, dy] of [
            [-1, 0],
            [0, -1],
            [0, 1],
            [1, 0],
          ]) {
            if (!isBlocked(tr.world, t.x + dx, t.y + dy)) {
              dropPt = { x: t.x + dx, y: t.y + dy };
              break outer;
            }
          }
        }
      }
    }
    if (!dropPt || isBlocked(tr.world, dropPt.x, dropPt.y)) {
      return { ok: false, error: `Pallet #${i + 1} destination ${o.bay} is blocked` };
    }
    keepKeys.add(ptKey(dropPt));
    if (!findPath(tr.world, data.start.x, data.start.y, pk.x, pk.y)) {
      return { ok: false, error: `Pallet #${i + 1} pickup (${pk.x},${pk.y}) is unreachable from start` };
    }
    if (!findPath(tr.world, pk.x, pk.y, dropPt.x, dropPt.y)) {
      return { ok: false, error: `Pallet #${i + 1} destination (${dropPt.x},${dropPt.y}) is unreachable from pickup` };
    }
  }

  for (const ck of coneKeys) {
    if (keepKeys.has(ck)) {
      return { ok: false, error: `Cone at (${ck}) blocks a required pickup or delivery tile` };
    }
  }

  // Validate scripted traffic paths (axis-aligned, non-zero legs, unblocked, not on key tiles).
  for (let ti = 0; ti < (data.traffic?.length ?? 0); ti++) {
    const tk = data.traffic![ti];
    for (let i = 0; i < tk.path.length; i++) {
      const a = tk.path[i];
      const b = tk.path[(i + 1) % tk.path.length];
      if ((a.x !== b.x && a.y !== b.y) || (a.x === b.x && a.y === b.y)) {
        return { ok: false, error: `Traffic #${ti + 1} path must use non-zero axis-aligned segments` };
      }
    }
    for (const tile of trafficTiles(tk)) {
      if (!inBounds(tile) || isBlocked(tr.world, tile.x, tile.y)) {
        return { ok: false, error: `Traffic #${ti + 1} drives through blocked tile (${tile.x},${tile.y})` };
      }
      if (keepKeys.has(ptKey(tile))) {
        return { ok: false, error: `Traffic #${ti + 1} overlaps a start/pickup/drop tile (${tile.x},${tile.y})` };
      }
    }
  }

  return { ok: true, level: customLevel, par: tr.state.par };
}

/**
 * Encodes a valid `TrialLevel` into a compact share code (`ff-t1_<base64url>`).
 * Throws if the level fails validation or exceeds `TRIAL_SHARE_CODE_MAX_CHARS`.
 */
export function encodeTrialShareCode(level: TrialLevel): string {
  const verdict = validateCustomTrialLevel(level);
  if (!verdict.ok) {
    throw new Error(`Cannot encode invalid trial: ${verdict.error}`);
  }
  const payload = buildPayload(verdict.level);
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const code = `${TRIAL_SHARE_CODE_PREFIX}${toBase64Url(bytes)}`;
  if (code.length > TRIAL_SHARE_CODE_MAX_CHARS) {
    throw new Error(`Encoded share code exceeds ${TRIAL_SHARE_CODE_MAX_CHARS} chars`);
  }
  return code;
}

export type DecodeTrialShareCodeResult =
  | { ok: true; level: TrialLevel }
  | { ok: false; error: string };

/**
 * Decodes and strictly validates a Floor Trials share code (`ff-t1_<base64url>`).
 * Never throws; returns `{ ok: false, error }` for malformed, oversized, or unroutable codes.
 */
export function decodeTrialShareCode(rawCode: string): DecodeTrialShareCodeResult {
  if (typeof rawCode !== 'string') {
    return { ok: false, error: 'Share code must be a string' };
  }
  const trimmed = rawCode.trim();
  if (!trimmed.startsWith(TRIAL_SHARE_CODE_PREFIX)) {
    return { ok: false, error: `Share code must start with "${TRIAL_SHARE_CODE_PREFIX}"` };
  }
  if (trimmed.length > TRIAL_SHARE_CODE_MAX_CHARS) {
    return { ok: false, error: `Share code exceeds max length (${TRIAL_SHARE_CODE_MAX_CHARS} chars)` };
  }
  const b64 = trimmed.slice(TRIAL_SHARE_CODE_PREFIX.length);
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(b64);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid base64url encoding' };
  }
  let rawJson: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    rawJson = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Corrupt share code payload (invalid UTF-8 or JSON)' };
  }
  const parsed = ShareCodePayloadSchema.safeParse(rawJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path?.length ? `${issue.path.join('.')}: ` : '';
    return { ok: false, error: `Invalid trial schema (${where}${issue?.message ?? 'invalid payload'})` };
  }
  const data = parsed.data;
  const candidate: TrialLevel = {
    id: 'custom-pending',
    num: 1,
    siteId: data.siteId,
    packId: 'custom',
    name: data.name,
    blurb: data.blurb ?? `Custom ${data.siteId.toUpperCase()} floor trial.`,
    tip: data.tip ?? 'Custom shared trial. Deliver every pallet cleanly!',
    start: data.start,
    pallets: data.pallets,
    stackMax: data.stackMax,
    rackHp: data.rackHp,
    parScale: data.parScale,
    spills: data.spills,
    cones: data.cones,
    battery: data.battery,
    windows: data.windows,
    traffic: data.traffic,
    visibility: data.visibility,
  };
  const checked = validateCustomTrialLevel(candidate);
  if (!checked.ok) return { ok: false, error: checked.error };
  return { ok: true, level: checked.level };
}
