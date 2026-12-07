import { FLOOR_CRISIS_KINDS, type ActiveCrisis, type FloorCrisisKind } from '@warehouse/protocol';
import type { Point, World } from '../types.js';
import { bayAt, chargerAt, isBlocked } from '../map.js';
import { emit, sideRng } from './rng.js';
import { siteRulesOf } from './siteRules.js';
import { spawnHazard } from './incidents.js';
import { postInbound, XDOCK_BONUS } from './putaway.js';

/** First crisis delay (game-min) so every 3-min Blitz hits Act 2 cleanly. */
export const CRISIS_FIRST_DELAY_MIN = 55;
/** Crisis active window range (~35–45 game-min). */
export const CRISIS_MIN_DURATION_MIN = 35;
export const CRISIS_MAX_DURATION_MIN = 45;
/** Calm interval between consecutive crises (game-min). */
export const CRISIS_COOLDOWN_MIN = 55;
export const CRISIS_COOLDOWN_MAX = 70;

/** Crisis gameplay effect constants. */
export const CRISIS_EXPRESS_MUL = 2.0;
export const CRISIS_BROWNOUT_P0_MUL = 2.0;
export const CRISIS_BROWNOUT_CHARGE_MUL = 1.5;
export const CRISIS_XDOCK_BONUS = 15;
export const CRISIS_XDOCK_INTERVAL_MUL = 0.45;
export const CRISIS_RET_BONUS = 12;

const lastCrisisByWorld = new WeakMap<World, FloorCrisisKind>();

/** Weighted selection of the next shard-wide crisis, driven by site bias. */
export function pickCrisisKind(w: World, avoidKind?: FloorCrisisKind | null): FloorCrisisKind {
  const weights = siteRulesOf(w).crisisWeights;
  const candidates = FLOOR_CRISIS_KINDS.filter((k) => k !== avoidKind || FLOOR_CRISIS_KINDS.length <= 1);
  const total = candidates.reduce((sum, k) => sum + Math.max(0.05, weights[k] ?? 1), 0);
  let roll = sideRng(w, Math.round(w.t * 10), 107) * total;
  for (const k of candidates) {
    roll -= Math.max(0.05, weights[k] ?? 1);
    if (roll <= 0) return k;
  }
  return candidates[0] ?? 'express_convoy';
}

function pickCrisisHazardTiles(w: World, count: number): Point[] {
  const out: Point[] = [];
  const occupied = new Set(w.vehicles.map((v) => `${v.tile.x},${v.tile.y}`));
  const used = new Set(w.spills.map((h) => `${h.x},${h.y}`));
  const hwyYs = w.map.hwyY.filter((y) => y > 1 && y < w.map.h - 2);
  const candXs = [12, 18, 24, 30, 36, 42, 48];
  const pairs: Point[] = [];
  for (const y of hwyYs) {
    for (const x of candXs) pairs.push({ x, y });
  }
  const seedKey = Math.round(w.t * 10) + w.nextHazardId * 7;
  const start = pairs.length ? Math.floor(sideRng(w, seedKey, 113) * pairs.length) : 0;
  for (let i = 0; i < pairs.length && out.length < count; i++) {
    const pt = pairs[(start + i * 3) % pairs.length]!;
    const key = `${pt.x},${pt.y}`;
    if (
      isBlocked(w, pt.x, pt.y) ||
      bayAt(w.map, pt.x, pt.y) ||
      chargerAt(w.map, pt.x, pt.y) >= 0 ||
      w.cones.has(key) ||
      occupied.has(key) ||
      used.has(key)
    ) {
      continue;
    }
    used.add(key);
    out.push(pt);
  }
  return out;
}

/**
 * Start a shard-wide Act 2 Mid-Shift Crisis immediately.
 * Updates `w.activeCrisis`, applies entry side-effects (`hazmat_leak` spills,
 * `xdock_surge` rapid inbound pallets), and emits `'crisis_start'`.
 */
export function startCrisis(
  w: World,
  explicitKind?: FloorCrisisKind,
  opts?: { duration?: number },
): ActiveCrisis {
  const prev = lastCrisisByWorld.get(w) ?? w.activeCrisis?.kind ?? null;
  const kind = explicitKind ?? pickCrisisKind(w, prev);
  const seedKey = Math.round(w.t * 10) + w.events.length;
  const duration =
    opts?.duration != null && opts.duration > 0
      ? opts.duration
      : CRISIS_MIN_DURATION_MIN +
        Math.floor(sideRng(w, seedKey, 101) * (CRISIS_MAX_DURATION_MIN - CRISIS_MIN_DURATION_MIN + 1));

  let label: string;
  let targetBays: string[] = [];
  let multiplier = 1.0;
  let bannerText: string;

  if (kind === 'express_convoy') {
    const eastBays = w.map.bays.filter((b) => !b.isTransferBay && b.id !== 'RET');
    const pool = eastBays.length ? eastBays.slice() : w.map.bays.slice();
    const chosen: string[] = [];
    for (let i = 0; i < 2 && pool.length > 0; i++) {
      const idx = Math.floor(sideRng(w, seedKey, 121 + i) * pool.length);
      chosen.push(pool.splice(idx, 1)[0]!.id);
    }
    label = 'Express Convoy';
    targetBays = chosen;
    multiplier = CRISIS_EXPRESS_MUL;
    bannerText = `Express Convoy! Bays ${chosen.join(' & ')} pay 2× for ${Math.round(duration)} min.`;
  } else if (kind === 'brownout') {
    label = 'Grid Brownout';
    targetBays = [];
    multiplier = CRISIS_BROWNOUT_P0_MUL;
    bannerText = `Grid Brownout! Dim floor lighting — chargers run 1.5× and P0 orders pay 2× for ${Math.round(duration)} min.`;
  } else if (kind === 'xdock_surge') {
    label = 'Cross-Dock Surge';
    targetBays = w.map.westDocks.map((d) => d.id);
    multiplier = 1.5;
    // Immediately drop up to 2 inbound pallets on open west docks.
    postInbound(w);
    postInbound(w);
    bannerText = `Cross-Dock Surge! Rapid west-dock drops with +${CRISIS_XDOCK_BONUS} cross-dock bonus for ${Math.round(duration)} min.`;
  } else {
    label = 'Hazmat Leak';
    targetBays = ['RET'];
    multiplier = 2.0;
    const spillCount = 2 + (sideRng(w, seedKey, 131) < 0.5 ? 0 : 1); // 2–3 spills
    const tiles = pickCrisisHazardTiles(w, spillCount);
    for (const tile of tiles) {
      spawnHazard(w, tile);
    }
    bannerText = `Hazmat Leak! ${tiles.length} spills on the floor — RET containment bonus doubled (+${CRISIS_RET_BONUS}) for ${Math.round(duration)} min.`;
  }

  const crisis: ActiveCrisis = {
    kind,
    label,
    startedAt: w.t,
    endsAt: Math.round((w.t + duration) * 10) / 10,
    targetBays,
    multiplier,
  };
  w.activeCrisis = crisis;
  lastCrisisByWorld.set(w, kind);
  emit(w, 'crisis_start', bannerText, {
    kind: 'crisis_start',
    crisis,
  });
  return crisis;
}

/** End the currently active crisis (if any), schedule the next window, and emit `'crisis_end'`. */
export function endCrisis(w: World): void {
  const ended = w.activeCrisis;
  if (!ended) return;
  w.activeCrisis = null;
  const cooldown =
    CRISIS_COOLDOWN_MIN +
    Math.floor(
      sideRng(w, Math.round(w.t * 10), 102) * (CRISIS_COOLDOWN_MAX - CRISIS_COOLDOWN_MIN + 1),
    );
  w.nextCrisisAt = Math.round((w.t + cooldown) * 10) / 10;
  emit(w, 'crisis_end', `${ended.label} ended — floor operations back to normal.`, {
    kind: 'crisis_end',
    crisis: ended,
  });
}

/** Advance the shard-wide Act 2 Mid-Shift Crisis director each sim tick. */
export function stepCrisis(w: World, _dt: number): void {
  if (w.phase !== 'running') return;
  if (w.activeCrisis) {
    if (w.t >= w.activeCrisis.endsAt) {
      endCrisis(w);
    }
    return;
  }
  if (w.nextCrisisAt == null) {
    w.nextCrisisAt = Math.round((w.t + CRISIS_FIRST_DELAY_MIN) * 10) / 10;
    return;
  }
  if (w.t >= w.nextCrisisAt) {
    startCrisis(w);
  }
}

/** Active payout multiplier from a live crisis for a delivery to `bayId` (and P0 flag). */
export function crisisBayMultiplier(w: Pick<World, 'activeCrisis'>, bayId: string, isP0: boolean): number {
  const c = w.activeCrisis;
  if (!c) return 1.0;
  if (c.kind === 'express_convoy' && c.targetBays.includes(bayId)) {
    return c.multiplier > 0 ? c.multiplier : CRISIS_EXPRESS_MUL;
  }
  if (c.kind === 'brownout' && isP0) {
    return c.multiplier > 0 ? c.multiplier : CRISIS_BROWNOUT_P0_MUL;
  }
  return 1.0;
}

/** Charger refill multiplier during a live crisis (`brownout` -> 1.5×). */
export function crisisChargerMul(w: Pick<World, 'activeCrisis'>): number {
  return w.activeCrisis?.kind === 'brownout' ? CRISIS_BROWNOUT_CHARGE_MUL : 1.0;
}

/** Active cross-dock flat bonus (`+15` during `xdock_surge`, else `XDOCK_BONUS = 10`). */
export function crisisXdockBonus(w: Pick<World, 'activeCrisis'>): number {
  return w.activeCrisis?.kind === 'xdock_surge' ? CRISIS_XDOCK_BONUS : XDOCK_BONUS;
}

/** Active RET containment flat bonus (`+12` during `hazmat_leak`, else `6`). */
export function crisisRetBonus(w: Pick<World, 'activeCrisis'>): number {
  return w.activeCrisis?.kind === 'hazmat_leak' ? CRISIS_RET_BONUS : 6;
}

/** Inbound arrival interval multiplier (`0.45` during `xdock_surge`, else `1.0`). */
export function crisisInboundIntervalMul(w: Pick<World, 'activeCrisis'>): number {
  return w.activeCrisis?.kind === 'xdock_surge' ? CRISIS_XDOCK_INTERVAL_MUL : 1.0;
}
