import type { CargoTrait } from '@warehouse/protocol';
import {
  type AgentDirective,
  BACKLOG_CAP,
  BASE_AI,
  getSiteTheme,
  type Order,
  type Point,
  type Slot,
  type Vehicle,
  type World,
} from '../types.js';
import { BASE_SPEED, diffOf } from './constants.js';
import { emit, isRushHour, minuteOfDay, rng, sideRng } from './rng.js';
import { activeCardIds, isManualHuman, manhattan, policy, siblingSites } from './helpers.js';
import { nextLeg } from './navigation.js';
import { maxRackLevelsForKind, usedSlotKeys } from './putaway.js';
import { rollOrderTrait, siteRulesOf } from './siteRules.js';

// ---------- Orders, Transfers & Market ----------

export interface PostOrderOptions {
  p0?: boolean;
  card?: string | null;
  zone?: string;
  bayId?: string;
  isTransfer?: boolean;
  destSite?: string;
  value?: number;
  sku?: string;
  force?: boolean;
  trait?: CargoTrait;
}

/** Standard value of a normal outbound order. */
export const ORDER_VALUE = 10;

/** Standard value of a P0 order. */
export const P0_ORDER_VALUE = 40;

export function postOrder(w: World, opts: PostOrderOptions = {}): Order | null {
  if (w.phase !== 'running' && !opts.p0 && !opts.card && !opts.isTransfer && !opts.force) return null;
  const active = w.orders.filter(
    (o) => (o.state === 'open' || o.state === 'claimed') && !o.putaway,
  ).length;
  if (
    active >= BACKLOG_CAP * Math.max(1, w.vehicles.length / BASE_AI) &&
    !opts.p0 &&
    !opts.card &&
    !opts.isTransfer &&
    !opts.force
  ) {
    w.day.lost++;
    w.totals.lost++;
    return null;
  }
  const used = usedSlotKeys(w);
  const free = w.map.slots.filter(
    (s) => !used.has(s.key) && !w.cones.has(s.key) && (!opts.zone || s.zone === opts.zone),
  );
  if (!free.length) {
    w.day.lost++;
    w.totals.lost++;
    return null;
  }
  const rawSlot = free[Math.floor(rng(w) * free.length)];
  const rack = w.map.racks.find((r) => r.id === rawSlot.rackId);
  const maxLv = maxRackLevelsForKind(rack?.kind ?? w.map.zoneKind[rawSlot.zone]);
  const level = Math.floor((typeof w.rng === 'function' ? w.rng() : rng(w)) * maxLv) as 0 | 1 | 2;
  const slot: Slot = { ...rawSlot, level };

  // ~20% of normal outbound orders become cross-site transfers targeting an East transfer bay ('→ NET')
  const rollTransfer =
    opts.bayId === 'RET'
      ? false
      : opts.isTransfer !== undefined
        ? opts.isTransfer
        : !opts.bayId && !opts.card && rng(w) < 0.2;

  const transferBays = w.map.bays.filter((b) => b.isTransferBay);
  const regularBays = w.map.bays.filter((b) => !b.isTransferBay && b.id !== 'RET');

  let bay = opts.bayId ? w.map.bays.find((b) => b.id === opts.bayId) : undefined;
  let destSite: string | null = opts.destSite || null;
  let isTransfer = false;

  if (!bay) {
    if (rollTransfer && transferBays.length) {
      bay = transferBays[Math.floor(rng(w) * transferBays.length)];
      const siblings = siblingSites(w.siteId);
      destSite = destSite || siblings[Math.floor(rng(w) * siblings.length)];
      isTransfer = true;
    } else {
      const pool = regularBays.length ? regularBays : w.map.bays;
      // Draw from main RNG first so site carpool bias never perturbs `w.rngState`.
      const basePick = pool[Math.floor(rng(w) * pool.length)];
      const carpoolBias = opts.card ? 0 : siteRulesOf(w).carpoolBayBias;
      let carpoolBay: (typeof pool)[number] | undefined;
      if (carpoolBias > 0 && sideRng(w, w.nextOrderId + 1, 19) < carpoolBias) {
        const openBays = pool.filter((b) =>
          w.orders.some((ord) => !ord.putaway && ord.state === 'open' && ord.bay === b.id),
        );
        if (openBays.length) {
          carpoolBay = openBays[Math.floor(sideRng(w, w.nextOrderId + 1, 23) * openBays.length)];
        }
      }
      bay = carpoolBay ?? basePick;
    }
  } else if (bay.id === 'RET') {
    isTransfer = false;
    destSite = null;
  } else if (bay.isTransferBay || opts.destSite || opts.isTransfer) {
    isTransfer = true;
    const siblings = siblingSites(w.siteId);
    destSite = destSite || siblings[Math.floor(rng(w) * siblings.length)];
  }

  const rush = isRushHour(minuteOfDay(w.t)) || w.t < w.rushUntil;
  const id = ++w.nextOrderId;
  const prefix = getSiteTheme(w.siteId).skuPrefix;
  const sku = opts.sku || `${prefix}-${slot.zone}-${String(id).slice(-3)}`;
  const trait = rollOrderTrait(w, slot, id, opts.trait);
  const baseValue = opts.value ?? (opts.p0 ? P0_ORDER_VALUE : ORDER_VALUE);
  const value =
    opts.value !== undefined ? opts.value : trait === 'fragile' ? Math.round(baseValue * 1.6) : baseValue;
  const o: Order = {
    id,
    sku,
    slot,
    bay: bay.id,
    p0: !!opts.p0,
    value,
    created: w.t,
    due:
      w.t +
      (opts.p0 ? 30 : opts.card ? 100 : (rush ? 80 : 120) * diffOf(w).due),
    state: 'open',
    claimant: null,
    card: opts.card || null,
    isTransfer,
    destSite,
    fromSite: null,
    transferId: null,
    trait,
    ...(trait === 'perishable' ? { freshness: 1, freshnessAt: w.t } : {}),
  };
  w.orders.push(o);
  if (o.p0) {
    emit(w, 'p0', `P0 #${o.id} posted: rack ${slot.rackId} → bay ${o.bay}, due in 30 min`);
    w.vehicles.forEach((v) => {
      if (isManualHuman(v) || v.cargo.length || v.state !== 'toPick' || !policy(w, v).preemptForP0) return;
      v.orders.forEach((x) => {
        x.state = 'open';
        x.claimant = null;
      });
      v.orders = [];
      v.state = 'idle';
      v.path = [];
      v.idleSince = w.t;
      emit(w, 'preempt', `${v.id} (${v.strategy}) dropped its contract to chase P0 #${o.id}`, {
        vid: v.id,
      });
    });
  }
  return o;
}

export function assign(w: World, v: Vehicle, orders: Order[]): void {
  orders.forEach((o) => {
    o.state = 'claimed';
    o.claimant = v.id;
    if (!v.orders.includes(o)) v.orders.push(o);
  });
  if (v.state === 'idle' || (!v.cargo.length && v.state !== 'picking')) {
    nextLeg(w, v);
  }
}

export function matchesDirectiveZoneToken(orderZone: string, token: string): boolean {
  const oZone = orderZone.toUpperCase();
  const z = token.toUpperCase();
  if (z === oZone) return true;
  if (z === 'HAZ' && oZone === 'Z') return true;
  if (z === 'COLD' && oZone === 'W') return true;
  if (z === 'BULK' && oZone === 'X') return true;
  if (z === 'HIGH' && oZone === 'U') return true;
  if (z === 'GENERAL' && ['A', 'B', 'C', 'D', 'E'].includes(oZone)) return true;
  return false;
}

export function directivePreferredZones(dir: AgentDirective | null | undefined): string[] {
  if (!dir) return [];
  if (dir.preferredZones?.length) return dir.preferredZones;
  if (dir.focusZones?.length) return dir.focusZones;
  return dir.preferredZone ? [dir.preferredZone] : [];
}

export function directivePreferredBays(dir: AgentDirective | null | undefined): string[] {
  if (!dir) return [];
  if (dir.preferredBays?.length) return dir.preferredBays;
  if (dir.focusBays?.length) return dir.focusBays;
  return dir.preferredBay ? [dir.preferredBay] : [];
}

export function scoreOrder(w: World, v: Vehicle, o: Order, refPoint: Point = v.tile): number {
  const dist = manhattan(refPoint.x, refPoint.y, o.slot.ax, o.slot.ay);
  const slack = Math.round((o.due - w.t) * 10) / 10;
  let urg = o.p0 ? 3 : slack < 30 ? 1.6 : 1;
  let bonus = 0;

  if (v.human) {
    const mine = new Set([
      ...activeCardIds(w, v.controlledByClientId || null),
      ...activeCardIds(w, v.driver),
    ]);
    if (o.card && mine.has(o.card)) bonus += 30;
  }

  const dir = v.directive;
  if (dir) {
    const oBay = o.bay.toUpperCase();
    const prefZones = directivePreferredZones(dir);
    const prefBays = directivePreferredBays(dir);
    const matchesZoneToken = (token: string): boolean =>
      matchesDirectiveZoneToken(o.slot.zone, token);

    if (prefZones.length && prefZones.some(matchesZoneToken)) {
      bonus += 45;
    }
    if (dir.avoidZones?.length && dir.avoidZones.some(matchesZoneToken)) {
      bonus -= 60;
    }
    if (prefBays.length && prefBays.some((b) => b.toUpperCase() === oBay)) {
      bonus += 40;
    }
    if (dir.priority === 'p0_first' && o.p0) {
      urg *= 2.2;
      bonus += 35;
    } else if (dir.priority === 'high_value') {
      bonus += o.value * 1.4;
    } else if (dir.priority === 'nearest') {
      bonus += Math.max(0, 40 - dist * 1.6);
    } else if (
      (dir.priority === 'transfers' || dir.priority === 'transfers_first') &&
      (o.isTransfer || o.fromSite || o.destSite)
    ) {
      bonus += 45;
    } else if (dir.priority === 'zone_focus' && prefZones.some(matchesZoneToken)) {
      bonus += 30;
    } else if (dir.priority === 'bay_focus' && prefBays.some((b) => b.toUpperCase() === oBay)) {
      bonus += 30;
    }
  }

  return (o.value * urg + bonus) / (dist / BASE_SPEED[v.type] + 2);
}
