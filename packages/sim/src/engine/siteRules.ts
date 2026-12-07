import type { CargoTrait, FloorCrisisKind } from '@warehouse/protocol';
import type { BayWindow, Order, Point, Slot, Vehicle, World } from '../types.js';
import { bayAt, chargerAt, isBlocked, normalizeSiteId } from '../map.js';
import { emit, sideRng } from './rng.js';

export type BaseSiteId = 'den-1' | 'slc-2' | 'phx-3' | 'abq-4';

/** ABQ-4 east staging & kiln heat zone start column (`x >= 46` on 60-wide map). */
export const KILN_HEAT_MIN_X = 46;
export const KILN_HEAT_DRAIN_MUL = 1.25;
export const KILN_HEAT_PAYOUT_MUL = 1.3;

/** PHX-3 slick cleanroom epoxy handling constants. */
export const PHX_EPOXY_SPEED_MUL = 1.08;
export const PHX_EPOXY_BRAKE_MUL = 0.72;
export const PHX_EPOXY_COAST_MUL = 0.65;
export const PHX_EPOXY_SLIP_MUL = 1.25;

/** PHX-3 generous airlock cycle (open 30 of every 40 game-min). */
export const PHX_AIRLOCK_PERIOD_MIN = 40;
export const PHX_AIRLOCK_OPEN_MIN = 30;
export const PHX_AIRLOCK_BONUS_MUL = 1.15;

/** SLC-2 botanical mist puddle cadence along highway drains. */
export const SLC_MIST_INTERVAL_MIN = 22;
export const SLC_MIST_TTL_MIN = 12;
export const SLC_MIST_MAX_ACTIVE = 2;

export interface SiteRuleSpec {
  id: BaseSiteId;
  label: string;
  /** Top-speed floor surface multiplier for manual drivers. */
  speedMul: number;
  /** Braking deceleration multiplier (< 1 = longer braking slide). */
  brakeDecelMul: number;
  /** Coasting drag multiplier (< 1 = longer glide off throttle). */
  coastDragMul: number;
  /** Lateral rear-steer slip multiplier. */
  slipMul: number;
  /** Chance a newly spawned outbound order biases toward a bay with an open Carpool mate. */
  carpoolBayBias: number;
  /** Weighted mid-shift crisis preferences. */
  crisisWeights: Record<FloorCrisisKind, number>;
  /** Default non-specialized cargo trait weights. */
  traitWeights: Record<CargoTrait, number>;
  /** Periodic gentle highway mist puddles (SLC-2). */
  mistPuddles: boolean;
  /** Timed cleanroom airlock bay windows (PHX-3). */
  airlockBays: boolean;
  /** East staging kiln heat zone drain/payout tradeoff (ABQ-4). */
  kilnHeatZone: boolean;
}

export const SITE_RULES: Record<BaseSiteId, SiteRuleSpec> = {
  'den-1': {
    id: 'den-1',
    label: 'Denver Express Hub',
    speedMul: 1.0,
    brakeDecelMul: 1.0,
    coastDragMul: 1.0,
    slipMul: 1.0,
    carpoolBayBias: 0.35,
    crisisWeights: {
      express_convoy: 2.5,
      brownout: 1.0,
      xdock_surge: 1.2,
      hazmat_leak: 0.9,
    },
    traitWeights: {
      standard: 0.84,
      fragile: 0.06,
      heavy: 0.06,
      perishable: 0.0,
      hazmat: 0.04,
    },
    mistPuddles: false,
    airlockBays: false,
    kilnHeatZone: false,
  },
  'slc-2': {
    id: 'slc-2',
    label: 'Salt Lake Botanical Conservatory',
    speedMul: 1.0,
    brakeDecelMul: 1.0,
    coastDragMul: 1.0,
    slipMul: 1.0,
    carpoolBayBias: 0.15,
    crisisWeights: {
      express_convoy: 1.0,
      brownout: 1.0,
      xdock_surge: 1.6,
      hazmat_leak: 1.1,
    },
    traitWeights: {
      standard: 0.42,
      fragile: 0.06,
      heavy: 0.04,
      perishable: 0.45,
      hazmat: 0.03,
    },
    mistPuddles: true,
    airlockBays: false,
    kilnHeatZone: false,
  },
  'phx-3': {
    id: 'phx-3',
    label: 'Phoenix Silicon Cleanroom',
    speedMul: PHX_EPOXY_SPEED_MUL,
    brakeDecelMul: PHX_EPOXY_BRAKE_MUL,
    coastDragMul: PHX_EPOXY_COAST_MUL,
    slipMul: PHX_EPOXY_SLIP_MUL,
    carpoolBayBias: 0.15,
    crisisWeights: {
      express_convoy: 1.1,
      brownout: 1.8,
      xdock_surge: 1.0,
      hazmat_leak: 1.0,
    },
    traitWeights: {
      standard: 0.42,
      fragile: 0.44,
      heavy: 0.05,
      perishable: 0.04,
      hazmat: 0.05,
    },
    mistPuddles: false,
    airlockBays: true,
    kilnHeatZone: false,
  },
  'abq-4': {
    id: 'abq-4',
    label: 'Albuquerque Artisan Roastery',
    speedMul: 1.0,
    brakeDecelMul: 1.0,
    coastDragMul: 1.0,
    slipMul: 1.0,
    carpoolBayBias: 0.15,
    crisisWeights: {
      express_convoy: 1.2,
      brownout: 1.2,
      xdock_surge: 1.0,
      hazmat_leak: 1.5,
    },
    traitWeights: {
      standard: 0.42,
      fragile: 0.06,
      heavy: 0.44,
      perishable: 0.04,
      hazmat: 0.04,
    },
    mistPuddles: false,
    airlockBays: false,
    kilnHeatZone: true,
  },
};

/** Resolve any siteId (`site-phx-3`, `phx-5`, `den-1`, etc.) to its canonical base site ID. */
export function canonicalBaseSiteId(siteId?: string): BaseSiteId {
  if (!siteId) return 'den-1';
  const stripped = siteId.trim().toLowerCase().replace(/^site-/, '');
  return normalizeSiteId(stripped);
}

/** Return the signature SiteRuleSpec for a world or siteId. */
export function siteRulesOf(wOrSiteId: Pick<World, 'siteId'> | string | undefined): SiteRuleSpec {
  const id = typeof wOrSiteId === 'string' ? wOrSiteId : wOrSiteId?.siteId;
  return SITE_RULES[canonicalBaseSiteId(id)];
}

/** True when coordinate `x` lies inside ABQ-4's east staging & kiln heat zone. */
export function isInKilnHeatZone(w: Pick<World, 'siteId' | 'map'>, x: number): boolean {
  if (!siteRulesOf(w).kilnHeatZone) return false;
  return x >= Math.min(KILN_HEAT_MIN_X, w.map.w - 10);
}

/** Site battery drain multiplier for vehicle `v` at its current position. */
export function siteDrainMul(w: World, v: Pick<Vehicle, 'tile'>): number {
  return isInKilnHeatZone(w, v.tile.x) ? KILN_HEAT_DRAIN_MUL : 1.0;
}

/** Site delivery payout multiplier for bay `bayId` (ABQ-4 east kiln heat bonus). */
export function siteDeliveryBonusMul(w: World, bayId: string): number {
  if (!siteRulesOf(w).kilnHeatZone) return 1.0;
  const bay = w.map.bays.find((b) => b.id === bayId);
  if (!bay || bay.id === 'RET') return 1.0;
  return bay.dropX >= Math.min(KILN_HEAT_MIN_X, w.map.w - 10) ? KILN_HEAT_PAYOUT_MUL : 1.0;
}

/** Build the default timed airlock bay windows for a site (`phx-3` only). */
export function buildSiteBayWindows(w: Pick<World, 'siteId' | 'map'>): Record<string, BayWindow> | undefined {
  if (!siteRulesOf(w).airlockBays) return undefined;
  const regular = w.map.bays.filter((b) => !b.isTransferBay && b.id !== 'RET');
  const first = regular.find((b) => b.id === 'E2') ?? regular[1] ?? regular[0];
  const second = regular.find((b) => b.id === 'E4') ?? regular[3] ?? regular[2];
  const out: Record<string, BayWindow> = {};
  if (first) {
    out[first.id] = {
      period: PHX_AIRLOCK_PERIOD_MIN,
      open: PHX_AIRLOCK_OPEN_MIN,
      offset: 0,
      multiplier: PHX_AIRLOCK_BONUS_MUL,
      label: 'Cleanroom Airlock',
    };
  }
  if (second && second.id !== first?.id) {
    out[second.id] = {
      period: PHX_AIRLOCK_PERIOD_MIN,
      open: PHX_AIRLOCK_OPEN_MIN,
      offset: Math.round(PHX_AIRLOCK_PERIOD_MIN / 2),
      multiplier: PHX_AIRLOCK_BONUS_MUL,
      label: 'Cleanroom Airlock',
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/** Lazily populate `w.bayWindows` for sites with timed airlocks (`phx-3`). */
export function ensureSiteBayWindows(w: World): void {
  if (w.bayWindows !== undefined) return;
  const built = buildSiteBayWindows(w);
  if (built) w.bayWindows = built;
}

/** Evaluate whether bay `bayId` has a timed window at `w.t` (null when unwindowed). */
export function bayWindowState(
  w: Pick<World, 't' | 'bayWindows'>,
  bayId: string,
): { open: boolean; left: number; multiplier: number; label?: string } | null {
  const win = w.bayWindows?.[bayId];
  if (!win) return null;
  if (typeof win.period === 'number' && win.period > 0 && typeof win.open === 'number') {
    const phase = (((w.t + (win.offset ?? 0)) % win.period) + win.period) % win.period;
    const open = phase < win.open;
    return {
      open,
      left: Math.round((open ? win.open - phase : win.period - phase) * 10) / 10,
      multiplier: open ? (win.multiplier ?? 1) : 1,
      label: win.label,
    };
  }
  if (typeof win.openAt === 'number' || typeof win.closesAt === 'number') {
    const start = win.openAt ?? -Infinity;
    const end = win.closesAt ?? Infinity;
    const open = w.t >= start && w.t <= end;
    const left = open
      ? Number.isFinite(end)
        ? Math.max(0, end - w.t)
        : 0
      : w.t < start
        ? start - w.t
        : 0;
    return {
      open,
      left: Math.round(left * 10) / 10,
      multiplier: open ? (win.multiplier ?? 1) : 1,
      label: win.label,
    };
  }
  return null;
}

export function isBayWindowOpen(w: Pick<World, 't' | 'bayWindows'>, bayId: string): boolean {
  const st = bayWindowState(w, bayId);
  return !st || st.open;
}

/**
 * Deterministically assign a `CargoTrait` to a spawned order using `sideRng` (never
 * perturbing `w.rngState`), driven by site theme bias and storage district kind.
 */
export function rollOrderTrait(
  w: World,
  slot: Slot,
  orderId: number,
  explicit?: CargoTrait,
): CargoTrait {
  if (explicit) return explicit;
  const rules = siteRulesOf(w);
  const kind = w.map.zoneKind[slot.zone];
  const r = sideRng(w, orderId, 37);

  // Site-signature strong trait biases in their themed districts.
  if (rules.id === 'slc-2' && kind === 'cold' && r < 0.72) return 'perishable';
  if (rules.id === 'phx-3' && (kind === 'fast' || kind === 'cold') && r < 0.62) return 'fragile';
  if (rules.id === 'abq-4' && kind === 'bulk' && r < 0.68) return 'heavy';

  // Universal district flavor (kept mild on den-1 so standard remains dominant).
  if (kind === 'haz' && r < 0.55) return 'hazmat';
  if (kind === 'bulk' && rules.id !== 'phx-3' && r < 0.25) return 'heavy';

  const weights = rules.traitWeights;
  const entries: Array<[CargoTrait, number]> = [
    ['standard', weights.standard],
    ['fragile', weights.fragile],
    ['heavy', weights.heavy],
    ['perishable', weights.perishable],
    ['hazmat', weights.hazmat],
  ];
  const total = entries.reduce((sum, [, wt]) => sum + wt, 0);
  if (total <= 0) return 'standard';
  let cursor = sideRng(w, orderId, 41) * total;
  for (const [trait, wt] of entries) {
    cursor -= wt;
    if (cursor <= 0) return trait;
  }
  return 'standard';
}

/**
 * Compute and stamp normalized freshness (0..1) for a perishable order.
 * Non-perishable orders return 1 without modifying the order.
 */
export function computeOrderFreshness(w: Pick<World, 't'>, o: Order): number {
  if (o.trait !== 'perishable') return 1;
  const span = Math.max(1, o.due - o.created);
  const elapsed = Math.max(0, w.t - o.created);
  const freshness = Math.max(0, Math.min(1, Math.round((1 - elapsed / span) * 100) / 100));
  o.freshness = freshness;
  o.freshnessAt = w.t;
  return freshness;
}

/** Refresh `freshness` on all active perishable orders. */
export function refreshOrderFreshness(w: World): void {
  for (const o of w.orders) {
    if (o.trait === 'perishable' && o.state !== 'done') {
      computeOrderFreshness(w, o);
    }
  }
}

/** Pick an open highway drain tile for SLC-2 gentle mist puddles. */
function pickMistDrainTile(w: World, seq: number): Point | null {
  const drainXs = [10, 15, 20, 25, 30, 35, 40, 45];
  const hwyYs = w.map.hwyY.filter((y) => y > 1 && y < w.map.h - 2);
  if (!hwyYs.length) return null;
  const occupied = new Set(w.vehicles.map((v) => `${v.tile.x},${v.tile.y}`));
  const start = Math.floor(sideRng(w, seq, 53) * (drainXs.length * hwyYs.length));
  const total = drainXs.length * hwyYs.length;
  for (let i = 0; i < total; i++) {
    const idx = (start + i) % total;
    const x = drainXs[idx % drainXs.length]!;
    const y = hwyYs[Math.floor(idx / drainXs.length) % hwyYs.length]!;
    const key = `${x},${y}`;
    if (
      isBlocked(w, x, y) ||
      bayAt(w.map, x, y) ||
      chargerAt(w.map, x, y) >= 0 ||
      w.cones.has(key) ||
      occupied.has(key) ||
      w.spills.some((h) => h.x === x && h.y === y)
    ) {
      continue;
    }
    return { x, y };
  }
  return null;
}

/** Step signature per-site mechanics each sim tick (`bayWindows`, freshness decay, SLC-2 mist). */
export function stepSiteMechanics(w: World, _dt: number): void {
  ensureSiteBayWindows(w);
  const tickTenth = Math.round(w.t * 10);
  if (tickTenth % 10 === 0) {
    refreshOrderFreshness(w);
  }
  if (w.phase !== 'running') return;
  const rules = siteRulesOf(w);
  const mistPeriodTenths = Math.round(SLC_MIST_INTERVAL_MIN * 10);
  if (rules.mistPuddles && tickTenth > 0 && tickTenth % mistPeriodTenths === 0) {
    if (w.spills.length < SLC_MIST_MAX_ACTIVE + 2) {
      const tile = pickMistDrainTile(w, tickTenth);
      if (tile) {
        const h = {
          id: ++w.nextHazardId,
          x: tile.x,
          y: tile.y,
          born: w.t,
          until: Math.round((w.t + SLC_MIST_TTL_MIN) * 10) / 10,
        };
        w.spills.push(h);
        w.totals.hazards++;
        emit(
          w,
          'hazard',
          `Conservatory mist puddle formed along drain (${h.x}, ${h.y}); dries in ${SLC_MIST_TTL_MIN} min.`,
          { x: h.x, y: h.y, hazardId: h.id, mist: true },
        );
      }
    }
  }
}
