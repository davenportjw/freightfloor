import type { ForkliftClass } from '@warehouse/protocol';
import {
  BASE_AI,
  type DistrictKind,
  getSiteTheme,
  type Order,
  type RackLiftEvaluation,
  type RackLiftGrade,
  type Slot,
  type Transfer,
  type Vehicle,
  type World,
} from '../types.js';
import { diffOf } from './constants.js';
import { emit, rng, sideRng } from './rng.js';
import { CHASSIS_SPECS } from './chassis.js';

// ---------- Inbound receiving / putaway ----------
/** Base game-min between inbound trailer arrivals at the west docks (scaled by fleet size). */
export const INBOUND_INTERVAL_MIN = 18;

/** Base points for stowing an inbound pallet into its rack slot. */
export const PUTAWAY_VALUE = 8;

/** Due window (game-min, × difficulty due) for stowing an inbound pallet. */
export const PUTAWAY_DUE_MIN = 150;

/** Game-min after arrival during which a human may cross-dock the pallet to its bay. */
export const XDOCK_WINDOW_MIN = 45;

/** Flat bonus for a cross-dock delivered inside the window. */
export const XDOCK_BONUS = 10;

/** True while a human may still cross-dock this inbound pallet. */
export function xdockOpen(w: World, o: Order): boolean {
  return !!o.putaway && !!o.xdockBay && o.xdockDue != null && w.t <= o.xdockDue;
}

/** Two orders can share a trip only if both are outbound to the same bay (putaway never carpools). */
export function carpoolable(a: Order, b: Order): boolean {
  return !a.putaway && !b.putaway && a.bay === b.bay;
}

export const RACK_LEVEL_FORK_TARGETS: readonly [number, number, number] = [0.14, 0.54, 0.92] as const;

export const RACK_LEVEL_LABELS: readonly ['L1 Low', 'L2 Mid', 'L3 High'] = [
  'L1 Low',
  'L2 Mid',
  'L3 High',
] as const;

export function maxRackLevelsForKind(kind?: DistrictKind): 2 | 3 {
  return kind === 'fast' ? 2 : 3;
}

export function isRackSlot(slot: Slot | null | undefined): boolean {
  if (!slot) return false;
  if (slot.rackId.startsWith('WD') || /^W\d+$/.test(slot.rackId)) return false;
  if (slot.key.startsWith('drop:')) return false;
  if (slot.rx === slot.ax && slot.ry === slot.ay) return false;
  return true;
}

export function requiresRackLift(order: Order | null | undefined, action: 'pick' | 'stow'): boolean {
  if (action === 'pick') {
    return Boolean(order && isRackSlot(order.slot));
  }
  return Boolean(order?.putaway && isRackSlot(order.putaway));
}

/**
 * Grading windows (normalized fork units, ± around `targetFork`) used by `evaluateRackLift`.
 * Exported so clients draw exactly the tolerance the server grades against.
 */
export function rackLiftWindows(
  targetLevel: 0 | 1 | 2,
  opts?: { forkLiftMul?: number; district?: DistrictKind; chassis?: ForkliftClass; liftWinMul?: number },
): { targetFork: number; perfectWindow: number; cleanWindow: number } {
  const level = Math.max(0, Math.min(2, Math.floor(targetLevel))) as 0 | 1 | 2;
  const chassisMul =
    opts?.liftWinMul ??
    (opts?.chassis && opts.chassis in CHASSIS_SPECS ? CHASSIS_SPECS[opts.chassis].liftWinMul : 1);
  const mul =
    Math.max(0.5, Math.min(2, opts?.forkLiftMul ?? 1)) *
    (opts?.district === 'fast' ? 1.2 : opts?.district === 'haz' ? 0.9 : 1) *
    Math.max(0.5, Math.min(2, chassisMul));
  return { targetFork: RACK_LEVEL_FORK_TARGETS[level], perfectWindow: 0.085 * mul, cleanWindow: 0.185 * mul };
}

export function evaluateRackLift(
  forkHeight: number,
  targetLevel: 0 | 1 | 2,
  opts?: { forkLiftMul?: number; district?: DistrictKind; chassis?: ForkliftClass; liftWinMul?: number },
): RackLiftEvaluation {
  const clampedFork = Math.max(0, Math.min(1, Number.isFinite(forkHeight) ? forkHeight : 0));
  const level = Math.max(0, Math.min(2, Math.floor(targetLevel))) as 0 | 1 | 2;
  const { targetFork, perfectWindow, cleanWindow } = rackLiftWindows(level, opts);
  const error = Math.abs(clampedFork - targetFork);
  let grade: RackLiftGrade;
  let bonusDelta: number;
  if (error <= perfectWindow) {
    grade = 'perfect';
    bonusDelta = opts?.district === 'haz' ? 8 : 5;
  } else if (error <= cleanWindow) {
    grade = 'clean';
    bonusDelta = 0;
  } else {
    grade = 'scrape';
    bonusDelta = opts?.district === 'haz' ? -4 : -2;
  }
  return {
    grade,
    targetLevel: level,
    targetFork,
    forkHeight: clampedFork,
    error,
    perfectWindow,
    cleanWindow,
    bonusDelta,
  };
}

/** Slot keys in use: every active order's pickup slot plus pending putaway destinations. */
export function usedSlotKeys(w: World): Set<string> {
  const used = new Set<string>();
  for (const o of w.orders) {
    used.add(o.slot.key);
    if (o.putaway) used.add(o.putaway.key);
  }
  return used;
}

/** West-dock pickup slot (access tile x=2, same convention as the map's dock lanes). */
function dockSlot(dock: { id: string; x: number; y: number }): Slot {
  return { key: `2,${dock.y}`, rackId: dock.id, zone: 'A', rx: dock.x, ry: dock.y, ax: 2, ay: dock.y, level: 0 };
}

/** West docks whose pickup tile has no pallet waiting on it. */
function freeWestDocks(w: World) {
  const busy = new Set(w.orders.filter((o) => o.state !== 'picked').map((o) => o.slot.key));
  return w.map.westDocks.filter((dk) => !busy.has(`2,${dk.y}`));
}

export interface InboundOptions {
  /** Force a specific west dock id (e.g. 'W2'). */
  dockId?: string;
  value?: number;
  sku?: string;
  fromSite?: string | null;
  transferId?: string | null;
}

function buildInbound(
  w: World,
  dock: { id: string; x: number; y: number },
  opts: InboundOptions,
): Order {
  const key = w.nextOrderId + 1;
  const used = usedSlotKeys(w);
  const free = w.map.slots.filter((s) => !used.has(s.key) && !w.cones.has(s.key));
  const rawDest = free.length ? free[Math.floor(sideRng(w, key, 1) * free.length)] : null;
  const putRack = rawDest ? w.map.racks.find((r) => r.id === rawDest.rackId) : undefined;
  const dest: Slot | null = rawDest
    ? {
        ...rawDest,
        level: Math.floor(
          (typeof w.rng === 'function' ? w.rng() : rng(w)) *
            maxRackLevelsForKind(putRack?.kind ?? w.map.zoneKind[rawDest.zone]),
        ) as 0 | 1 | 2,
      }
    : null;
  const regularBays = w.map.bays.filter((b) => !b.isTransferBay && b.id !== 'RET');
  const bayPool = regularBays.length ? regularBays : w.map.bays;
  const bay = bayPool[Math.floor(sideRng(w, key, 2) * bayPool.length)];
  const id = ++w.nextOrderId;
  const prefix = getSiteTheme(w.siteId).skuPrefix;
  const order: Order = {
    id,
    sku: opts.sku || `${prefix}-IN-${String(id).slice(-3)}`,
    slot: dockSlot(dock),
    bay: bay.id,
    p0: false,
    value: opts.value ?? PUTAWAY_VALUE,
    created: w.t,
    due: w.t + PUTAWAY_DUE_MIN * diffOf(w).due,
    state: 'open',
    claimant: null,
    card: null,
    isTransfer: false,
    destSite: null,
    fromSite: opts.fromSite ?? null,
    transferId: opts.transferId ?? null,
    // No free rack slot: fall back to a plain dock → bay order.
    putaway: dest,
    xdockBay: dest ? bay.id : null,
    xdockDue: dest ? w.t + XDOCK_WINDOW_MIN : null,
  };
  w.orders.push(order);
  return order;
}

/** Text fragment describing where an inbound pallet goes. */
function inboundRoute(o: Order): string {
  if (!o.putaway) return `deliver to bay ${o.bay}`;
  return `stow at rack ${o.putaway.rackId}, or cross-dock to bay ${o.xdockBay} within ${XDOCK_WINDOW_MIN} min for +${XDOCK_BONUS}`;
}

/** An inbound trailer drops a pallet at a free west dock. Returns null when every dock is busy. */
export function postInbound(w: World, opts: InboundOptions = {}): Order | null {
  const docks = freeWestDocks(w);
  const dock = opts.dockId
    ? docks.find((d) => d.id === opts.dockId)
    : docks[Math.floor(sideRng(w, w.nextOrderId + 1, 0) * docks.length)];
  if (!dock) return null;
  const order = buildInbound(w, dock, opts);
  emit(w, 'inbound', `Inbound trailer at ${dock.id}: pallet #${order.id}, ${inboundRoute(order)}.`, {
    orderId: order.id,
    dock: dock.id,
    rack: order.putaway?.rackId ?? null,
    xdockBay: order.xdockBay ?? null,
  });
  return order;
}

/** Game-min until the next inbound trailer, shortened for larger fleets. */
export function inboundInterval(w: World): number {
  return INBOUND_INTERVAL_MIN / Math.max(1, w.vehicles.length / BASE_AI);
}

export function receiveTransfer(w: World, t: Transfer): Order | null {
  if (!t || !t.id) return null;
  if (w.receivedTransferIds.has(t.id)) return null;
  w.receivedTransferIds.add(t.id);

  // Transfers are always accepted: use a free west dock, else share the first one.
  const dock = freeWestDocks(w)[0] || w.map.westDocks[0];
  const order = buildInbound(w, dock, {
    value: PUTAWAY_VALUE + 5, // +5 network transfer bonus
    sku: t.sku || `XFER-${t.fromSite.toUpperCase()}-${t.orderRef}`,
    fromSite: t.fromSite,
    transferId: t.id,
  });
  w.totals.transfersIn++;
  emit(
    w,
    'transfer_in',
    `Inbound transfer ${t.id} from ${t.fromSite.toUpperCase()} docked at ${dock.id} (#${order.id}, worth ${order.value} pts): ${inboundRoute(order)}.`,
    { transferId: t.id, fromSite: t.fromSite, orderId: order.id },
  );
  return order;
}

/** Carried inbound pallets whose putaway access tile is within `reach` of the vehicle. */
export function stowable(v: Vehicle, reach: number): Order[] {
  return v.cargo.filter(
    (o) => !!o.putaway && Math.hypot(v.px - (o.putaway.ax + 0.5), v.py - (o.putaway.ay + 0.5)) <= reach,
  );
}
