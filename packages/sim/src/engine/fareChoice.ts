import { isTimedRun } from '@warehouse/protocol';
import type {
  BoardRow,
  FareClass,
  FareOffer,
  FareOption,
  Order,
  Vehicle,
  World,
} from '../types.js';
import {
  FARE_CANDIDATES,
  FARE_CHOICE_TIMEOUT_MIN,
  FARE_OPTION_COUNT,
  PAR_DROP_TIME,
  STRAT_ORDER,
} from './constants.js';
import { emit } from './rng.js';
import {
  activeCardIds,
  assignRival,
  capacity,
  isManualHuman,
  manhattan,
  reservedAgainst,
} from './helpers.js';
import { carpoolable, XDOCK_BONUS, xdockOpen } from './putaway.js';
import {
  directivePreferredBays,
  directivePreferredZones,
  matchesDirectiveZoneToken,
} from './orders.js';
import { cardsOnReserveP0 } from './cards.js';
import { farClassFor, parFor, parLoadedFor } from './fare.js';

// ---------- Order choice: fareOptions / chooseOrder / rival ----------

interface ScoredOrder {
  o: Order;
  /** guide() score (lower is better). */
  sc: number;
  dist: number;
  crowd: number;
  card: boolean;
  dirZoneMatch?: boolean;
  dirBayMatch?: boolean;
}

/** guide()'s order scoring: distance − P0 bonus − own-contract bonus − directive fit + claimed/crowd penalties. */
export function scoreOrdersFor(w: World, v: Vehicle, filter?: (o: Order) => boolean): ScoredOrder[] {
  const mine = new Set([
    ...activeCardIds(w, v.controlledByClientId || null),
    ...activeCardIds(w, v.driver),
  ]);
  const dir = v.directive;
  const prefZones = directivePreferredZones(dir);
  const prefBays = directivePreferredBays(dir);
  const avoidZones = dir?.avoidZones ?? [];
  const otherHumans = w.vehicles.filter(
    (x) => x !== v && isManualHuman(x) && x.cargo.length === 0 && (v.isBot || !x.isBot),
  );
  const out: ScoredOrder[] = [];
  w.orders.forEach((o) => {
    if (o.state === 'picked' || o.state === 'done') return;
    if (reservedAgainst(w, o, v)) return;
    if (o.claimant && o.claimant !== v.id) {
      const owner = w.vehicles.find((x) => x.id === o.claimant);
      if (owner && isManualHuman(owner) && !owner.isBot) return;
    }
    if (filter && !filter(o)) return;
    let crowd = 0;
    const dist = manhattan(v.tile.x, v.tile.y, o.slot.ax, o.slot.ay);
    for (const oh of otherHumans) {
      const ohDist = manhattan(oh.tile.x, oh.tile.y, o.slot.ax, o.slot.ay);
      if (ohDist < dist || (ohDist === dist && oh.id < v.id)) crowd += 18;
    }
    const card = !!(o.card && mine.has(o.card));
    const xdock = v.human && xdockOpen(w, o);
    const dirZoneMatch =
      prefZones.length > 0 && prefZones.some((z) => matchesDirectiveZoneToken(o.slot.zone, z));
    const dirAvoidMatch =
      avoidZones.length > 0 && avoidZones.some((z) => matchesDirectiveZoneToken(o.slot.zone, z));
    const dirBayMatch =
      prefBays.length > 0 && prefBays.some((b) => b.toUpperCase() === o.bay.toUpperCase());
    let dirDelta = 0;
    if (dirZoneMatch) dirDelta -= 18;
    if (dirAvoidMatch) dirDelta += 25;
    if (dirBayMatch) dirDelta -= 16;
    if (dir?.priority === 'p0_first' && o.p0) dirDelta -= 15;
    else if (dir?.priority === 'high_value') dirDelta -= Math.min(18, Math.round(o.value * 0.45));
    else if (
      (dir?.priority === 'transfers' || dir?.priority === 'transfers_first') &&
      (o.isTransfer || o.fromSite || o.destSite)
    ) {
      dirDelta -= 18;
    } else if (dir?.priority === 'zone_focus' && dirZoneMatch) {
      dirDelta -= 10;
    } else if (dir?.priority === 'bay_focus' && dirBayMatch) {
      dirDelta -= 10;
    }
    const sc =
      dist -
      (o.p0 ? 20 : 0) -
      (card ? 25 : 0) -
      (xdock ? 10 : 0) +
      dirDelta +
      (o.claimant && o.claimant !== v.id ? 8 : 0) +
      crowd;
    out.push({ o, sc, dist, crowd, card, dirZoneMatch, dirBayMatch });
  });
  // Stable sort: ties keep w.orders order (same winner as the old first-minimum scan).
  out.sort((a, b) => a.sc - b.sc);
  return out;
}

function copilotReason(best: ScoredOrder, alt: ScoredOrder | undefined, carpool: boolean): string {
  const parts: string[] = [];
  if (alt && alt.dist > best.dist) parts.push(`${alt.dist - best.dist} tiles closer than #${alt.o.id}`);
  else parts.push(`${best.dist} tiles away`);
  if (best.o.p0) parts.push('P0 +20');
  if (best.card) parts.push('your contract +25');
  if (best.dirZoneMatch) parts.push(`matches zone ${best.o.slot.zone}`);
  if (best.dirBayMatch) parts.push(`matches bay ${best.o.bay}`);
  if (best.o.putaway) parts.push(`inbound: stow at rack ${best.o.putaway.rackId} or cross-dock bay ${best.o.xdockBay} +${XDOCK_BONUS}`);
  if (alt && best.crowd < alt.crowd) parts.push('fewer drivers nearby');
  if (carpool) parts.push(`same bay ${best.o.bay} as your load`);
  return `Recommended #${best.o.id}: ${parts.join(', ')}.`;
}

/**
 * Up to FARE_OPTION_COUNT candidate orders for a driver, Co-Pilot pick first, then
 * the best-scored orders of other colour classes, then the next best. While carrying
 * one pallet on a 2-slot vehicle, only same-bay orders are offered (Carpool).
 * Orders reserved or claimed by someone else are excluded. Deterministic (no rng).
 */
export function fareOptions(w: World, v: Vehicle): Omit<FareOffer, 'since'> | null {
  const cap = capacity(v, w);
  const carpool = v.cargo.length >= 1 && v.cargo.length < cap;
  if (v.cargo.length && !carpool) return null;
  const load = carpool ? v.cargo[0] : null;
  const scored = scoreOrdersFor(
    w,
    v,
    (o) =>
      (!o.claimant || o.claimant === v.id) &&
      (!load || (carpoolable(o, load) && !v.cargo.includes(o))),
  );
  if (!scored.length) return null;
  const top = scored.slice(0, FARE_CANDIDATES).map((s) => {
    const parLoaded = parLoadedFor(w, s.o);
    const open = xdockOpen(w, s.o);
    const opt: FareOption = {
      orderId: s.o.id,
      farClass: farClassFor(s.o.p0, parLoaded, s.card),
      carpool,
      p0: s.o.p0,
      bay: s.o.bay,
      value: s.o.value,
      tiles: s.dist,
      parEmpty: parFor(w, v.tile, { x: s.o.slot.ax, y: s.o.slot.ay }, PAR_DROP_TIME),
      parLoaded,
      putaway: !!s.o.putaway,
      putawayRack: s.o.putaway?.rackId ?? null,
      xdockBay: s.o.putaway ? (s.o.xdockBay ?? null) : null,
      xdockLeft: open ? Math.max(0, Math.ceil((s.o.xdockDue ?? w.t) - w.t)) : null,
    };
    return { s, opt };
  });
  const picked = [top[0]];
  const classes = new Set<FareClass>([top[0].opt.farClass]);
  for (const t of top.slice(1)) {
    if (picked.length >= FARE_OPTION_COUNT) break;
    if (!classes.has(t.opt.farClass)) {
      picked.push(t);
      classes.add(t.opt.farClass);
    }
  }
  for (const t of top.slice(1)) {
    if (picked.length >= FARE_OPTION_COUNT) break;
    if (!picked.includes(t)) picked.push(t);
  }
  return {
    options: picked.map((p) => p.opt),
    copilotId: top[0].s.o.id,
    reason: copilotReason(top[0].s, picked[1]?.s, carpool),
    carpool,
  };
}

/** The order a manual driver has chosen and not yet picked, if it is still valid. */
export function chosenOrderOf(w: World, v: Vehicle): Order | null {
  for (const o of v.orders) {
    if (v.cargo.includes(o)) continue;
    if (o.state === 'picked' || o.state === 'done') continue;
    if (o.claimant !== v.id || !w.orders.includes(o)) continue;
    return o;
  }
  return null;
}

/**
 * Reserve one of the driver's current options. Returns an error string, or null.
 * `auto` marks the Co-Pilot timeout pick (the event carries the Co-Pilot reason).
 */
export function chooseOrder(
  w: World,
  vid: string,
  orderId: number,
  opts: { auto?: boolean } = {},
): string | null {
  const v = w.vehicles.find((x) => x.id === vid && x.human);
  if (!v) return 'Unknown vehicle.';
  if (!isManualHuman(v)) return 'The Co-Pilot is driving. Take the wheel to choose orders.';
  const offer = v.fareOffer;
  if (!offer) return 'No order choice is open.';
  const opt = offer.options.find((x) => x.orderId === orderId);
  if (!opt) return `Order #${orderId} is not one of your options.`;
  const o = w.orders.find((x) => x.id === orderId);
  if (!o || o.state === 'picked' || o.state === 'done' || reservedAgainst(w, o, v)) {
    return `Order #${orderId} is no longer available.`;
  }
  if (o.claimant && o.claimant !== v.id) return `Order #${orderId} was reserved by ${o.claimant}.`;
  for (const prev of v.orders) {
    if (prev === o || v.cargo.includes(prev)) continue;
    if (prev.claimant === v.id && prev.state === 'claimed') {
      prev.claimant = null;
      prev.state = 'open';
    }
  }
  v.orders = [...v.orders.filter((x) => v.cargo.includes(x)), o];
  o.claimant = v.id;
  o.state = 'claimed';
  o.chosenAt = w.t;
  o.parEmpty = opt.parEmpty ?? undefined;
  o.farClass = opt.farClass;
  v.fareOffer = null;
  const auto = !!opts.auto;
  emit(
    w,
    'fare_choice',
    auto ? `Co-Pilot reserved #${o.id} for ${v.id}. ${offer.reason}` : `${v.id} chose #${o.id} (${opt.farClass}).`,
    {
      vid: v.id,
      orderId: o.id,
      farClass: opt.farClass,
      carpool: opt.carpool,
      auto,
      reason: auto ? offer.reason : null,
    },
  );
  if (o.p0) cardsOnReserveP0(w, v);
  return null;
}

/** Min game-min between two `rival_snipe` bubbles for the same human. */
export const RIVAL_SNIPE_COOLDOWN_MIN = 15;

/**
 * Orders a human is heading to, with their current claimant: the claimed order and the
 * Co-Pilot pick the guide arrow follows (`anyAi`: watched against every AI), plus the
 * other open fare options (watched against the assigned rival only, as before).
 */
function snipeTargets(
  w: World,
  v: Vehicle,
): Array<{ orderId: number; claimant: string | null; anyAi?: boolean }> {
  const ids = new Map<number, boolean>();
  const chosen = chosenOrderOf(w, v);
  if (chosen) ids.set(chosen.id, true);
  if (v.fareOffer) {
    ids.set(v.fareOffer.copilotId, true);
    for (const opt of v.fareOffer.options) if (!ids.has(opt.orderId)) ids.set(opt.orderId, false);
  }
  const out: Array<{ orderId: number; claimant: string | null; anyAi?: boolean }> = [];
  for (const [id, anyAi] of ids) {
    const o = w.orders.find((x) => x.id === id);
    if (!o || o.state === 'picked' || o.state === 'done') continue;
    out.push({ orderId: id, claimant: o.claimant ?? null, ...(anyAi ? { anyAi } : {}) });
  }
  return out;
}

/**
 * Emit `rival_snipe` when an AI vehicle claims or picks an order this human was heading to
 * on the previous tick (any AI for the claimed order / guide target, the assigned rival for
 * the other options). Carries the AI's real last brain reason (field omitted if it has none).
 * Throttled per human by RIVAL_SNIPE_COOLDOWN_MIN. Deterministic (no rng).
 */
function detectSnipes(w: World, v: Vehicle): void {
  const watch = v.snipeWatch;
  if (!watch || !watch.length) return;
  if (v.lastSnipeAt != null && w.t - v.lastSnipeAt < RIVAL_SNIPE_COOLDOWN_MIN) return;
  for (const { orderId, claimant: before, anyAi } of watch) {
    const o = w.orders.find((x) => x.id === orderId);
    if (!o) continue;
    let sniper: Vehicle | undefined;
    if (o.claimant && o.claimant !== v.id && o.claimant !== before) {
      sniper = w.vehicles.find((x) => x.id === o.claimant && !x.human);
    }
    if (!sniper && o.state === 'picked') {
      sniper = w.vehicles.find((x) => !x.human && x.id !== before && x.cargo.includes(o));
    }
    if (!sniper) continue;
    const isRival = sniper.id === v.rivalId;
    if (!anyAi && !isRival) continue;
    const reason = sniper.lastDecision?.reason || sniper.lastBrainDecision?.reason || null;
    emit(
      w,
      'rival_snipe',
      `${sniper.id} took ${v.id}'s order #${o.id}${reason ? `: "${reason}"` : '.'}`,
      {
        vid: v.id,
        rival: sniper.id,
        orderId: o.id,
        isRival,
        ...(reason ? { reason } : {}),
      },
    );
    v.lastSnipeAt = w.t;
    return;
  }
}

/**
 * Per-tick order-choice upkeep for manual (non-bot) drivers: open / refresh the
 * offer, report rival snipes, and reserve the Co-Pilot pick after the timeout.
 */
export function fareChoiceTick(w: World): void {
  for (const v of w.vehicles) {
    if (!v.human) continue;
    if (v.rivalId && !w.vehicles.some((x) => x.id === v.rivalId)) assignRival(w, v);
    if (!isManualHuman(v) || v.isBot || v.runFinished || v.wheelPaused) {
      v.fareOffer = null;
      v.snipeWatch = [];
      continue;
    }
    expireStaleChoice(w, v);
    detectSnipes(w, v);
    fareChoiceUpkeep(w, v);
    v.snipeWatch = snipeTargets(w, v);
  }
}

/**
 * Game-min a `chooseOrder` reservation is held without a pickup before it lapses back to
 * open (1 game-min = 1 real second at 10 Hz).
 */
export const CHOSEN_ORDER_TTL_MIN = 60;

/** Lapse a manual driver's chosen-but-unpicked order after CHOSEN_ORDER_TTL_MIN. */
function expireStaleChoice(w: World, v: Vehicle): void {
  const o = chosenOrderOf(w, v);
  if (!o || o.chosenAt == null || w.t - o.chosenAt < CHOSEN_ORDER_TTL_MIN) return;
  o.claimant = null;
  o.state = 'open';
  delete o.chosenAt;
  v.orders = v.orders.filter((x) => x !== o);
  emit(
    w,
    'fare_choice',
    `${v.id}'s reservation on #${o.id} lapsed (not picked up within ${CHOSEN_ORDER_TTL_MIN} min).`,
    { vid: v.id, orderId: o.id, expired: true },
  );
}

function fareChoiceUpkeep(w: World, v: Vehicle): void {
  if (chosenOrderOf(w, v)) {
    v.fareOffer = null;
    return;
  }
  if (!v.cargo.length) v.carpoolDeclined = null;
  const carpool = v.cargo.length === 1 && capacity(v) >= 2;
  const lowBattery = v.battery < 20 && !v.cargo.length;
  if (lowBattery || (v.cargo.length && (!carpool || v.carpoolDeclined === v.cargo[0].id))) {
    v.fareOffer = null;
    return;
  }
  let off = v.fareOffer && v.fareOffer.carpool === carpool ? v.fareOffer : null;
  // Drive-first: before the Blitz clock starts the Co-Pilot timer is held at zero, so the
  // auto-pick can never fire while the driver hasn't started playing.
  const preClock = isTimedRun(v.runMode) && v.runStartedAt === null;
  const since = off && !preClock ? off.since : w.t;
  if (off) {
    const keep: FareOption[] = [];
    for (const opt of off.options) {
      const o = w.orders.find((x) => x.id === opt.orderId);
      const ok =
        !!o &&
        o.state !== 'picked' &&
        o.state !== 'done' &&
        (!o.claimant || o.claimant === v.id) &&
        !reservedAgainst(w, o, v);
      if (ok) keep.push(opt);
    }
    if (keep.some((k) => k.orderId === off!.copilotId)) off = { ...off, options: keep, since };
    else off = null;
  }
  if (!off) {
    const f = fareOptions(w, v);
    if (!f) {
      v.fareOffer = null;
      return;
    }
    off = { ...f, since };
  }
  v.fareOffer = off;
  if (!preClock && w.t - off.since >= FARE_CHOICE_TIMEOUT_MIN) {
    if (off.carpool) {
      // Never force a detour while loaded: the Carpool offer just lapses for this load.
      v.carpoolDeclined = v.cargo[0].id;
      v.fareOffer = null;
    } else {
      chooseOrder(w, v.id, off.copilotId, { auto: true });
    }
  }
}

export function board(w: World): BoardRow[] {
  const since = w.t - 60;
  const span = Math.max(1, Math.min(60, w.t));
  return STRAT_ORDER.map((s): BoardRow => {
    const ds = w.deliveries.filter((d) => d.t > since && d.strat === s);
    const vehicles =
      s === 'Human'
        ? w.vehicles.filter((v) => v.human).length
        : w.vehicles.filter((v) => v.strategy === s && !v.human).length;
    return {
      strat: s,
      vehicles,
      count: ds.length,
      perHr: (ds.length * 60) / span,
      onTimePct: ds.length ? (100 * ds.filter((d) => d.onTime).length) / ds.length : null,
      incidents: w.incidentLog.filter((d) => d.t > since && d.strat === s).length,
      kwhPerOrder: ds.length ? ds.reduce((a, d) => a + d.kwh, 0) / ds.length : null,
    };
  }).filter((r) => r.strat !== 'Human' || r.count > 0 || r.vehicles > 0);
}
