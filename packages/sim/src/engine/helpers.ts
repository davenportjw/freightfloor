import { isTimedRun } from '@warehouse/protocol';
import {
  type AgentContext,
  BLITZ_DURATION_MIN,
  type Card,
  type CardModifiers,
  type Hazard,
  INTERACT_REACH,
  type Order,
  type Point,
  SITES,
  type StrategyName,
  type Tactics,
  type Vehicle,
  type World,
} from '../types.js';
import {
  BASE_SPEED,
  CONTRACT_RESERVE_MIN,
  HIGH_ROLLER_BONUS,
  HUMAN,
  LAST_CALL_MIN,
  PERK_CAPS,
  STRATEGIES,
  XDOCK_AI_HOLD_MIN,
} from './constants.js';
import { defaultTacticsFor, shiftIndex } from './rng.js';
import { chassisSpecOf } from './chassis.js';

export const RULE_CARD_TITLES = {
  driftCapacitor: 'Drift Capacitor',
  slipstream: 'Slipstream',
  glassCannon: 'Glass Cannon',
  magnetForks: 'Magnet Forks',
} as const;

/** Resolve the vehicle's active card hand when it is eligible to benefit from its own cards. */
function eligibleHand(w: World | undefined, v: Vehicle) {
  if (!w || v.wheelPaused) return undefined;
  if (v.isPlayerVehicle && v.ownerClientId) {
    const sess = w.players.get(v.ownerClientId);
    if (sess?.controlledVehicleId && sess.controlledVehicleId !== v.id) return undefined;
  }
  const key = handKey(v);
  return w.cards[key] || (v.controlledByClientId ? w.cards[v.controlledByClientId] : undefined);
}

/**
 * True when vehicle `v` holds a card matching `title` in the requested state (`active`, `done`,
 * or `activeOrDone`), respecting the Free Range 180-min done-perk expiry window.
 */
export function hasRuleCard(
  w: World | undefined,
  v: Vehicle,
  title: string,
  mode: 'active' | 'done' | 'activeOrDone' = 'activeOrDone',
): boolean {
  const hand = eligibleHand(w, v);
  if (!hand || !w) return false;
  for (const c of hand.cards) {
    if (c.title !== title) continue;
    if (c.status === 'active' && (mode === 'active' || mode === 'activeOrDone')) return true;
    if (c.status === 'done' && (mode === 'done' || mode === 'activeOrDone')) {
      if (v.runMode === 'freerange' && c.completedAt != null && w.t - c.completedAt > 180) {
        continue;
      }
      return true;
    }
  }
  return false;
}

/** True when the player has completed a batch / Heavy Fork card unlocking Counterbalance 3-stack. */
export function hasBatchStackPerk(w: World | undefined, v: Vehicle): boolean {
  const hand = eligibleHand(w, v);
  if (!hand || !w) return false;
  for (const c of hand.cards) {
    if (c.status !== 'done') continue;
    if (v.runMode === 'freerange' && c.completedAt != null && w.t - c.completedAt > 180) continue;
    if (c.type === 'batch' || c.title === 'Heavy Fork') return true;
  }
  return false;
}

/** True when the wild Glass Cannon card is currently active for vehicle `v`. */
export function hasActiveGlassCannon(w: World | undefined, v: Vehicle): boolean {
  return hasRuleCard(w, v, RULE_CARD_TITLES.glassCannon, 'active');
}

/**
 * Perks from the vehicle's hand. Perks are rewards: only cards with
 * `status === 'done'` count (reading `perk`, falling back to legacy `modifiers`).
 * In Free Range (no run end) a perk lasts 180 game-min after completion.
 * Combined caps: speed ≤ 1.25×, reach ≤ +0.5, drain ≥ 0.7×, boost drain ≥ 0.65×,
 * charger +6%/s. The only payout multiplier is an ACTIVE `high_roller` gamble (+25%).
 */
export function getCardModifiers(w: World, v: Vehicle): CardModifiers {
  const mods: CardModifiers = {
    speedMul: 1.0,
    reachBonus: 0,
    batteryDrainMul: 1.0,
    payoutBonus: 0,
    ptsBonus: 0,
    p0Bonus: 0,
    chargeBonus: 0,
    drainMul: 1.0,
    forkLiftMul: 1.0,
    comboFloor: 0,
  };
  // One hand, one beneficiary: a dedicated player vehicle parked while its owner drives an
  // AI truck (both share the owner's hand key) never gets the perks; only the driven one does.
  if (v.wheelPaused) return mods;
  if (v.isPlayerVehicle && v.ownerClientId) {
    const sess = w.players.get(v.ownerClientId);
    if (sess?.controlledVehicleId && sess.controlledVehicleId !== v.id) return mods;
  }
  const key = handKey(v);
  const hand = w.cards[key] || (v.controlledByClientId ? w.cards[v.controlledByClientId] : undefined);
  if (!hand) return mods;
  let hasLegacyReach = false;
  let legacyCharge = 0;
  let perkCharge = 0;
  for (const c of hand.cards) {
    if (c.type === 'high_roller') {
      if (c.status === 'active') mods.payoutBonus += HIGH_ROLLER_BONUS;
      continue;
    }
    // Legacy compatibility: cards with `modifiers` but no `perk` come from restored
    // pre-fare Firestore snapshots (and older tests). They keep their old semantics:
    // the modifier applies while active, including retired payout/pts/charge bonuses,
    // and a 0.55 reach cap. Cards with `perk` count only once done, under PERK_CAPS.
    const isLegacyModifierCard = !c.perk && Boolean(c.modifiers);
    if (c.status !== 'done' && !(isLegacyModifierCard && c.status === 'active')) continue;
    if (
      c.status === 'done' &&
      v.runMode === 'freerange' &&
      c.completedAt != null &&
      w.t - c.completedAt > 180
    ) {
      continue;
    }
    const p = c.perk ?? c.modifiers;
    if (!p) continue;
    if (p.speedMul) mods.speedMul *= p.speedMul;
    if (p.reachBonus) {
      mods.reachBonus += p.reachBonus;
      if (isLegacyModifierCard && p.reachBonus > PERK_CAPS.reachBonus) hasLegacyReach = true;
    }
    if (p.batteryDrainMul) mods.batteryDrainMul *= p.batteryDrainMul;
    if (p.drainMul) {
      if (isLegacyModifierCard) {
        // Legacy: drainMul scaled all battery drain.
        if (!p.batteryDrainMul) mods.batteryDrainMul *= p.drainMul;
      } else {
        // Perk: boost drain only (applied in stepHuman).
        mods.drainMul = (mods.drainMul ?? 1.0) * p.drainMul;
      }
    }
    if (p.forkLiftMul) mods.forkLiftMul = (mods.forkLiftMul ?? 1) * p.forkLiftMul;
    if (p.comboFloor) mods.comboFloor = Math.max(mods.comboFloor ?? 0, p.comboFloor);
    if (p.chargeBonus) {
      if (isLegacyModifierCard) legacyCharge += p.chargeBonus;
      else perkCharge += p.chargeBonus;
    }
    if (isLegacyModifierCard) {
      if (p.payoutBonus) mods.payoutBonus += p.payoutBonus;
      if (p.ptsBonus) mods.ptsBonus = (mods.ptsBonus ?? 0) + p.ptsBonus;
      if (p.p0Bonus) mods.p0Bonus = (mods.p0Bonus ?? 0) + p.p0Bonus;
    }
  }
  mods.speedMul = Math.min(PERK_CAPS.speedMul, mods.speedMul);
  mods.reachBonus = Math.min(hasLegacyReach ? 0.55 : PERK_CAPS.reachBonus, mods.reachBonus);
  mods.batteryDrainMul = Math.max(PERK_CAPS.batteryDrainMul, mods.batteryDrainMul);
  mods.drainMul = Math.max(PERK_CAPS.boostDrainMul, mods.drainMul ?? 1);
  mods.chargeBonus = legacyCharge + Math.min(PERK_CAPS.chargeBonus, perkCharge);
  mods.forkLiftMul = Math.min(PERK_CAPS.forkLiftMul, mods.forkLiftMul ?? 1);
  mods.comboFloor = Math.min(PERK_CAPS.comboFloor, mods.comboFloor ?? 0);
  return mods;
}

export const getVehicleCardModifiers = getCardModifiers;

/**
 * Length (game-min) of the vehicle's run when it is finite (blitz), else null.
 * Uses the live run clock when started, otherwise `BLITZ_DURATION_MIN`.
 */
export function runLengthMin(v?: Vehicle | null): number | null {
  if (!v || !isTimedRun(v.runMode)) return null;
  if (v.runStartedAt != null && v.runEndsAt != null && v.runEndsAt > v.runStartedAt) {
    return v.runEndsAt - v.runStartedAt;
  }
  return BLITZ_DURATION_MIN;
}

/** A run-relative window: `min(base, runLength / 3)` for finite runs, else `base`. */
export function runWindowMin(base: number, v?: Vehicle | null): number {
  const len = runLengthMin(v);
  return len == null ? base : Math.min(base, len / 3);
}

/** Route-contract reservation window for this owner (clamped in blitz). */
export const contractReserveMin = (v?: Vehicle | null): number => runWindowMin(CONTRACT_RESERVE_MIN, v);

/** Last Call window for this driver (clamped in blitz). */
export const lastCallMin = (v?: Vehicle | null): number => runWindowMin(LAST_CALL_MIN, v);

/**
 * The single points mutator for awards and penalties. One clamp policy: both the shift
 * score (`sPts`) and the run score (`runPts`) never go below 0. Returns the applied
 * `sPts` change. Keeps `bankedPts` ≤ `sPts` so the value series never jumps.
 */
export function addPts(v: Vehicle, delta: number): number {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  const prev = v.sPts ?? 0;
  v.sPts = Math.max(0, prev + delta);
  v.runPts = Math.max(0, (v.runPts ?? 0) + delta);
  if ((v.bankedPts ?? 0) > v.sPts) v.bankedPts = v.sPts;
  return v.sPts - prev;
}

/**
 * Directive `flatPath` may arrive as a boolean or as a path-cost weight (0.4–1.5);
 * weights ≤ 0.9 mean "prefer flat paths".
 */
export function flatPathFlag(f: number | boolean): boolean {
  return typeof f === 'boolean' ? f : Number(f) <= 0.9;
}

export function isManualHuman(v: Vehicle): boolean {
  return Boolean(v.human && !v.autopilot);
}

export function isAutopilotDriven(v: Vehicle): boolean {
  return Boolean(!v.human || v.autopilot);
}

export function policy(w: World, v: Vehicle): Tactics & { color: string } {
  const mods = getCardModifiers(w, v);
  if (isManualHuman(v)) {
    return {
      color: HUMAN.color,
      speed: HUMAN.speed * mods.speedMul,
      respect: 1,
      buffer: 2,
      chargeAt: 0,
      batch: 2,
      flatPath: true,
      preemptForP0: false,
      poach: false,
    };
  }
  const base = v.tactics || defaultTacticsFor(v.strategy);
  return {
    ...base,
    color: v.human ? HUMAN.color : STRATEGIES[v.strategy].color,
    speed: base.speed * mods.speedMul,
  };
}

export const stratOf = (v: Vehicle): StrategyName => (v.human ? 'Human' : v.strategy);

export const capacity = (v: Vehicle, w?: World): number => {
  if (isManualHuman(v)) {
    const spec = chassisSpecOf(v);
    if (spec.id === 'counterbalance' && hasBatchStackPerk(w, v)) {
      return spec.upgradedStackCap;
    }
    return spec.stackCap;
  }
  return v.tactics?.batch || STRATEGIES[v.strategy].batch || 1;
};

export function vehicleReach(w: World, v: Vehicle): number {
  let bonus = getCardModifiers(w, v).reachBonus;
  if (hasRuleCard(w, v, RULE_CARD_TITLES.magnetForks, 'activeOrDone')) {
    bonus = Math.min(PERK_CAPS.reachBonus, Math.max(bonus, 0.5));
  }
  const coopReachBonus =
    w.coopWave?.active && w.coopWave.activeMutators.includes('extra_fork_reach') ? 0.35 : 0;
  return INTERACT_REACH + bonus + coopReachBonus;
}

/** Value-series total for a vehicle: banked history plus the not-yet-banked shift score. */
export function valueTotal(v: Vehicle): number {
  return (v.bank ?? 0) + (v.sPts ?? 0) - (v.bankedPts ?? 0);
}

export const manhattan = (ax: number, ay: number, bx: number, by: number): number =>
  Math.abs(ax - bx) + Math.abs(ay - by);

export const etaTo = (w: World, v: Vehicle, x: number, y: number): number =>
  manhattan(v.tile.x, v.tile.y, x, y) / (BASE_SPEED[v.type] * policy(w, v).speed);

export function siblingSites(siteId: string): string[] {
  const list = SITES.filter((s) => s !== siteId);
  return list.length ? list : ['slc-2', 'phx-3', 'abq-4'];
}

export function buildAgentContext(
  w: World,
  v: Vehicle,
  extra: Partial<AgentContext> = {},
): AgentContext {
  const sortedByPts = w.vehicles.slice().sort((a, b) => b.sPts - a.sPts);
  const rank = sortedByPts.findIndex((x) => x.id === v.id) + 1;
  const shippedSorted = w.vehicles
    .filter((x) => !isManualHuman(x))
    .map((x) => x.sShipped)
    .sort((a, b) => a - b);
  const medianShipped = shippedSorted.length
    ? shippedSorted[Math.floor(shippedSorted.length / 2)]
    : 0;

  const hand = w.cards[v.id];
  const activeGoals = hand?.cards
    ?.filter((c) => c.status === 'active')
    .map((c) =>
      c.type === 'route' && c.zone && c.bay
        ? `route(${c.zone}->${c.bay}):${c.progress}/${c.goal}`
        : `${c.type}:${c.progress}/${c.goal}`,
    );

  const pairedHuman = w.vehicles.find((x) => x.human && !x.isBot && x.rivalId === v.id);
  const rivalScoreGap = pairedHuman ? Math.round(v.sPts - pairedHuman.sPts) : null;

  return {
    agentId: v.id,
    persona: v.strategy,
    vehicleType: v.type,
    tile: { x: v.tile.x, y: v.tile.y },
    battery: Math.round(v.battery * 10) / 10,
    cargoCount: v.cargo.length,
    capacity: capacity(v, w),
    shiftPts: Math.round(v.sPts * 10) / 10,
    shiftShipped: v.sShipped,
    incidents: v.incidents,
    nearMisses: v.nearMisses,
    slack: slackOf(w, v),
    difficulty: w.difficulty,
    tactics: { ...v.tactics },
    combo: v.combo ?? 1,
    ...(activeGoals && activeGoals.length > 0 ? { activeGoals } : {}),
    rivalScoreGap,
    standings: {
      rank: rank || 1,
      totalVehicles: w.vehicles.length,
      leaderPts: sortedByPts[0] ? Math.round(sortedByPts[0].sPts) : 0,
      medianShipped,
    },
    ...extra,
  };
}

export const keyOf = (p: Point): string => `${p.x},${p.y}`;

export const hazardAt = (w: World, x: number, y: number): Hazard | null =>
  w.spills.find((h) => h.x === x && h.y === y) || null;

export function slackOf(w: World, v: Vehicle): number | null {
  const all = [...v.cargo, ...v.orders.filter((o) => !v.cargo.includes(o))];
  if (!all.length) return null;
  return Math.round(Math.min(...all.map((o) => o.due - w.t)) * 10) / 10;
}

export const activeCardIds = (w: World, player: string | null): string[] => {
  if (!player) return [];
  return ((w.cards[player] && w.cards[player].cards) || [])
    .filter((c) => c.status === 'active')
    .map((c) => c.id);
};

export const handKey = (v: Vehicle): string =>
  v.human ? v.controlledByClientId || v.driver || v.id : v.id;

/** Does this vehicle drive for the given hand key (player / agent id)? */
export function ownsHandKey(v: Vehicle, key: string | null | undefined): boolean {
  if (!key) return false;
  return (
    handKey(v) === key ||
    v.controlledByClientId === key ||
    v.driver === key ||
    v.id === key
  );
}

/**
 * True while a route-card pallet is still reserved for someone other than `v`
 * (CONTRACT_RESERVE_MIN after the card was kept). Reserved pallets can't be
 * claimed or picked by rivals; after the window a rival delivery is a poach.
 */
export function reservedAgainst(w: World, o: Order, v: Vehicle): boolean {
  // Fresh inbound pallets are held for human drivers (cross-dock first shot).
  if (o.putaway && !v.human && w.t < o.created + XDOCK_AI_HOLD_MIN) return true;
  if (!o.reservedFor || o.reservedUntil == null) return false;
  if (w.t >= o.reservedUntil) return false;
  return !ownsHandKey(v, o.reservedFor);
}

/** The active-or-not card (and its hand key) that a route pallet belongs to. */
export function cardOwnerOf(w: World, cardId: string): { key: string; card: Card } | null {
  for (const [key, h] of Object.entries(w.cards)) {
    const card = h.cards.find((c) => c.id === cardId);
    if (card) return { key, card };
  }
  return null;
}

/**
 * Inside the Last Call window: the final `lastCallMin(v)` of a blitz run (clamped to
 * a third of the run), else the final LAST_CALL_MIN of the 480-min shift.
 */
export function inLastCall(w: World, v: Vehicle): boolean {
  if (isTimedRun(v.runMode)) {
    return v.runEndsAt != null && w.t >= v.runEndsAt - lastCallMin(v) && w.t <= v.runEndsAt;
  }
  return w.t - shiftIndex(w.t) * 480 >= 480 - LAST_CALL_MIN;
}

/** Rival: the AI agent whose shift score is closest to the driver's (ties → lower id). */
export function assignRival(w: World, v: Vehicle): string | null {
  let best: Vehicle | null = null;
  let bd = Infinity;
  for (const x of w.vehicles) {
    if (x === v || x.human || x.isCommanderSquad) continue;
    const d = Math.abs((x.sPts ?? 0) - (v.sPts ?? 0));
    if (d < bd || (d === bd && best && x.id < best.id)) {
      bd = d;
      best = x;
    }
  }
  v.rivalId = best ? best.id : null;
  return v.rivalId;
}

/** Count a tracked dispatched order delivered by anyone (called from scoreTrip). */
export function recordDispatchersCallDelivery(w: World, o: Order, onTime: boolean): void {
  const owner = w.vehicles.find(
    (x) => x.dispatchersCall?.id === o.dispatchCallId && x.dispatchersCall?.status === 'evaluating',
  );
  const dc = owner?.dispatchersCall;
  if (!dc || !dc.orderIds.includes(o.id)) return;
  dc.delivered++;
  if (onTime) dc.onTime++;
}
