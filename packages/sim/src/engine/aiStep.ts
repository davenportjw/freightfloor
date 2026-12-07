import {
  type FareResult,
  KWH_PER_PCT,
  type Order,
  type Point,
  type TransferOut,
  type Vehicle,
  type World,
} from '../types.js';
import { isBlocked, K_DRAIN, K_PICK, K_SPEED, kindAtTile } from '../map.js';
import {
  BASE_SPEED,
  BATTERY_TIP,
  diffOf,
  GHOST_RATIO,
  RATING_MUL,
  SPEEDY_RATIO,
  TRAILER_CLOSER_PTS,
} from './constants.js';
import { emit, rng } from './rng.js';
import {
  addPts,
  cardOwnerOf,
  getCardModifiers,
  hasActiveGlassCannon,
  hazardAt,
  isManualHuman,
  keyOf,
  ownsHandKey,
  policy,
  recordDispatchersCallDelivery,
  siblingSites,
  stratOf,
  vehicleReach,
} from './helpers.js';
import { chassisSpecOf } from './chassis.js';
import {
  bayWindowState,
  computeOrderFreshness,
  isBayWindowOpen,
  siteDeliveryBonusMul,
} from './siteRules.js';
import {
  crisisBayMultiplier,
  crisisChargerMul,
  crisisRetBonus,
  crisisXdockBonus,
} from './crises.js';
import {
  appendRunTape,
  DAILY_EFFECTS,
  dailyModOf,
  dailyScoreMul,
  deliveredOnTime,
} from './daily.js';
import {
  drain,
  goCharge,
  nextLeg,
  nudge,
  park,
  parkForBreak,
  plan,
  turnToward,
} from './navigation.js';
import { stowable, xdockOpen } from './putaway.js';
import { autoRedrawIfNeeded, cardsOnDeliver, type DeliverRec } from './cards.js';
import {
  ACT3_CLOSER_BONUS_MUL,
  carpoolStackMultiplier,
  comboOf,
  inAct3Climax,
  isLongHaul,
  isShortHop,
  parBayFor,
  ratedParLoaded,
  rateFare,
  resetCombo,
  stampParLoaded,
  stepCombo,
} from './fare.js';
import { emitHazardRequestIfNeeded } from './brainSeams.js';
import { intrude } from './incidents.js';
import { activeCoopModifiers, onCoopDelivery } from './coopWaves.js';
import { onCommanderDelivery } from './commander.js';

// ---------- AI movement ----------
function backOff(
  w: World,
  v: Vehicle,
  occ: Map<string, Vehicle>,
  res: Map<string, Vehicle>,
): boolean {
  const D: Array<[number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];
  const off = Math.floor(rng(w) * 4);
  for (let i = 0; i < 4; i++) {
    const [dx, dy] = D[(i + off) % 4];
    const nx = v.tile.x + dx;
    const ny = v.tile.y + dy;
    const k = `${nx},${ny}`;
    if (isBlocked(w, nx, ny) || occ.has(k) || (res.get(k) && res.get(k) !== v)) continue;
    v.moveTo = { x: nx, y: ny };
    occ.set(k, v);
    v.path = [];
    v.wait = 2;
    v.stuck = 0;
    v.waitKey = null;
    return true;
  }
  return false;
}

function waitFor(
  w: World,
  v: Vehicle,
  dt: number,
  n: Point,
  other: Vehicle,
  hard: boolean,
  occ: Map<string, Vehicle>,
  res: Map<string, Vehicle>,
): void {
  v.braking = true;
  v.speedNow = 0;
  v.wait += dt;
  v.stuck = (v.stuck || 0) + dt;
  if (
    hard &&
    !isManualHuman(other) &&
    other.state === 'idle' &&
    !other.path.length &&
    !other.moveTo
  ) {
    nudge(w, other, keyOf(v.tile), occ);
  }
  if (v.stuck > 6 + rng(w) * 3 && backOff(w, v, occ, res)) return;
  if (v.wait > (hard ? 2.5 : 4)) {
    v.wait = 0;
    v.waitKey = null;
    const isTarget = v.target && n.x === v.target.x && n.y === v.target.y;
    if (!isTarget) plan(w, v, new Set([keyOf(n)]));
  }
}

export function stepAI(
  w: World,
  v: Vehicle,
  dt: number,
  occ: Map<string, Vehicle>,
  res: Map<string, Vehicle>,
): void {
  v.braking = false;
  if (w.t < v.stunnedUntil) {
    v.speedNow = 0;
    return;
  }
  // If agent is idle and has a brainError, it holds visibly and does not move
  if (v.brainError && v.state === 'idle' && !v.moveTo && !v.cargo.length) {
    v.speedNow = 0;
    v.braking = true;
    return;
  }

  const pol = policy(w, v);
  if (!v.moveTo) {
    if (!v.path.length) {
      v.speedNow = 0;
      if (v.target && (v.tile.x !== v.target.x || v.tile.y !== v.target.y)) {
        v.wait += dt;
        if (v.wait > 2) {
          v.wait = 0;
          plan(w, v);
        }
      }
      return;
    }
    const n = v.path[0];
    const nk = keyOf(n);

    // If next tile has an unresolved spill, hold until the brain decision arrives
    const nextHaz = hazardAt(w, n.x, n.y);
    if (nextHaz && !v.hzSeen.has(nextHaz.id)) {
      emitHazardRequestIfNeeded(w, v, nextHaz);
      v.braking = true;
      v.speedNow = 0;
      return;
    }

    if (isBlocked(w, n.x, n.y)) {
      plan(w, v);
      return;
    }
    const occupant = occ.get(nk);
    if (occupant && occupant !== v) {
      waitFor(w, v, dt, n, occupant, true, occ, res);
      return;
    }
    const claimer = res.get(nk);
    if (claimer && claimer !== v) {
      if (v.waitKey !== nk) {
        let respect = pol.respect;
        if (isManualHuman(claimer)) respect = Math.min(1, respect + 0.35);
        else if (claimer.strategy === 'Opportunist') respect -= 0.15;
        v.waitKey = nk;
        v.wait = 0;
        v.waitRespect = rng(w) < respect;
        if (!v.waitRespect) {
          intrude(w, v, claimer, n);
          if (w.t < v.stunnedUntil) return;
        }
      }
      if (v.waitRespect) {
        waitFor(w, v, dt, n, claimer, false, occ, res);
        return;
      }
    }
    v.moveTo = { x: n.x, y: n.y };
    v.path.shift();
    occ.set(nk, v);
    v.wait = 0;
    v.waitKey = null;
  } else {
    const destOcc = occ.get(keyOf(v.moveTo));
    if (
      destOcc &&
      destOcc !== v &&
      isManualHuman(destOcc) &&
      destOcc.tile.x === v.moveTo.x &&
      destOcc.tile.y === v.moveTo.y
    ) {
      v.path.unshift(v.moveTo);
      v.moveTo = null;
      waitFor(w, v, dt, v.path[0], destOcc, true, occ, res);
      return;
    }
  }

  const tx = v.moveTo.x + 0.5;
  const ty = v.moveTo.y + 0.5;
  const dx = tx - v.px;
  const dy = ty - v.py;
  const d = Math.hypot(dx, dy);
  const onSpill =
    hazardAt(w, v.tile.x, v.tile.y) || hazardAt(w, v.moveTo.x, v.moveTo.y);
  const spd =
    BASE_SPEED[v.type] *
    (v.human && v.autopilot ? 2.2 * getCardModifiers(w, v).speedMul : 1) *
    pol.speed *
    (diffOf(w).speed ?? 1) *
    (v.cargo.length ? 0.92 : 1) *
    (v.battery <= 0 ? 0.3 : 1) *
    K_SPEED[kindAtTile(w.map, v.tile.x, v.tile.y)] *
    (onSpill ? 0.45 : 1);
  v.speedNow = spd;
  if (d > 1e-4) turnToward(v, Math.atan2(dy, dx), dt);
  const step = spd * dt;
  if (step >= d) {
    v.px = tx;
    v.py = ty;
    v.tile = v.moveTo;
    v.moveTo = null;
    v.stuck = 0;
    drain(w, v, 0.11 * pol.speed * pol.speed * K_DRAIN[kindAtTile(w.map, v.tile.x, v.tile.y)]);
  } else {
    v.px += (dx / d) * step;
    v.py += (dy / d) * step;
  }
}

// ---------- AI task state machine ----------
/** Shared per-drop context for scoreTrip (one deliver/stow call). */
interface TripCtx {
  s: ReturnType<typeof stratOf>;
  kwhEach: number;
  mods: ReturnType<typeof getCardModifiers>;
  payoutMul: number;
  batchMul: number;
  bayId: string | null;
  recs: DeliverRec[];
  poachedOwners: string[];
  tip: number;
}

function tripCtx(w: World, v: Vehicle, n: number, bayId: string | null = null, batchMul = 1.0): TripCtx {
  const kwhEach = (v.energySince * KWH_PER_PCT) / Math.max(1, n);
  v.energySince = 0;
  const mods = getCardModifiers(w, v);
  return {
    s: stratOf(v),
    kwhEach,
    mods,
    payoutMul: 1 + mods.payoutBonus,
    batchMul,
    bayId,
    recs: [],
    poachedOwners: [],
    tip: 0,
  };
}

/** Wrap up a deliver/stow: drop finished orders, battery tip, card triggers, poach redraws. */
function finishTrips(w: World, v: Vehicle, ctx: TripCtx): void {
  v.cargo = v.cargo.filter((o) => o.state !== 'done');
  v.orders = v.orders.filter((o) => o.state !== 'done');
  w.orders = w.orders.filter((o) => o.state !== 'done');
  let tip = ctx.tip;
  if (v.human && ctx.recs.length >= 2 && tip > 0) tip += BATTERY_TIP.batch;
  if (tip > 0) v.battery = Math.min(100, v.battery + tip);
  cardsOnDeliver(w, v, ctx.recs);
  for (const key of ctx.poachedOwners) {
    const ov = w.vehicles.find((x) => x.human && ownsHandKey(x, key));
    autoRedrawIfNeeded(w, ov);
  }
}

/**
 * Score one completed pallet (bay delivery, cross-dock or rack stow): fare rating vs par,
 * streak, combo, card payout, fare log, poach check and shipped stats.
 */
function scoreTrip(
  w: World,
  v: Vehicle,
  o: Order,
  ctx: TripCtx,
  bonus: number,
  par: number | null = ratedParLoaded(w, o),
): DeliverRec {
  const { s, kwhEach, mods, payoutMul, recs, poachedOwners } = ctx;
  o.state = 'done';
  const onTime = deliveredOnTime(w, v, o);
  if (o.dispatchCallId) recordDispatchersCallDelivery(w, o, onTime);
  {
    if (onTime) {
      v.streak = (v.streak ?? 0) + 1;
      v.bestStreak = Math.max(v.bestStreak ?? 0, v.streak);
      v.runOnTime = (v.runOnTime ?? 0) + 1;
    } else {
      v.streak = 0;
    }
    // Fare: rate the loaded leg against the par set at pickup (or the caller's leg par).
    const actual = Math.round((w.t - (o.pickedAt ?? w.t)) * 100) / 100;
    const rating = rateFare(actual, par, onTime);
    const combo = comboOf(v);
    const allBonus = bonus + (mods.ptsBonus ?? 0) + (o.p0 ? (mods.p0Bonus ?? 0) : 0);
    // Perishable freshness bonus: up to +40% when delivered crisp.
    const freshness = o.trait === 'perishable' ? computeOrderFreshness(w, o) : 0;
    const freshnessMul = o.trait === 'perishable' ? 1 + 0.4 * freshness : 1.0;
    const bayForBonus = ctx.bayId;
    const siteMul = bayForBonus ? siteDeliveryBonusMul(w, bayForBonus) : 1.0;
    const airlockMul = bayForBonus ? (bayWindowState(w, bayForBonus)?.multiplier ?? 1.0) : 1.0;
    const crisisMul = bayForBonus ? crisisBayMultiplier(w, bayForBonus, o.p0) : 1.0;
    const coopMods = activeCoopModifiers(w);
    const coopP0Mul = o.p0 ? coopMods.p0Mul : 1.0;
    const coopBayMul = bayForBonus ? 1 + coopMods.conveyorBayBonus : 1.0;
    const glassCannonMul = rating === 'speedy' && hasActiveGlassCannon(w, v) ? 2.0 : 1.0;
    // Scoring: (value + bonuses) × rating × combo × payoutMul × daily × wave1/wave2 multipliers.
    // Single standard calm den-1 pallets have all wave1/wave2 multipliers = 1.0 (zero regression).
    const base = o.value + allBonus;
    const ratingMul =
      rating === 'speedy' && dailyModOf(v) === 'express'
        ? DAILY_EFFECTS.express.speedyMul
        : RATING_MUL[rating];
    const extraMul =
      ctx.batchMul * freshnessMul * siteMul * airlockMul * crisisMul * coopP0Mul * coopBayMul * glassCannonMul;
    const pts = base * ratingMul * combo * payoutMul * dailyScoreMul(v, o) * extraMul;
    addPts(v, pts);
    if (v.isCommanderSquad && v.commanderId) {
      onCommanderDelivery(w, v, onTime, pts);
    }
    v.sShipped++;
    v.runDeliveries = (v.runDeliveries ?? 0) + 1;
    appendRunTape(v, onTime ? 'O' : 'L');
    if (rating === 'slow') resetCombo(w, v, 'slow');
    else stepCombo(w, v);
    v.fareTrips = (v.fareTrips ?? 0) + 1;
    if (rating === 'speedy') v.speedyTrips = (v.speedyTrips ?? 0) + 1;
    const fare: FareResult = {
      t: w.t,
      orderId: o.id,
      rating,
      actual,
      par,
      combo,
      pts: Math.round(pts * 10) / 10,
    };
    (v.fareLog ??= []).push(fare);
    if (v.fareLog.length > 10) v.fareLog.shift();
    emit(
      w,
      'fare',
      `${v.id} #${o.id} ${rating.toUpperCase()} ${actual.toFixed(1)}/${par ?? '—'} min ×${combo} → +${fare.pts}`,
      { vid: v.id, ...fare, base: Math.round(base * 10) / 10, ratingMul, payoutMul },
    );
    if (v.human && rating !== 'slow') ctx.tip += BATTERY_TIP[rating];
    recs.push({
      o,
      onTime,
      trip: w.t - (o.pickedAt ?? w.t),
      rating,
      beatPar: par != null && par > 0 && actual <= par * SPEEDY_RATIO,
      beatGhost: par != null && par > 0 && actual <= par * GHOST_RATIO,
      longHaul: isLongHaul(o),
      shortHop: isShortHop(o),
      closer: false,
    });
    // Contract pallet delivered by someone other than the card owner → poached.
    if (o.card) {
      const owner = cardOwnerOf(w, o.card);
      if (owner && owner.card.status === 'active' && !ownsHandKey(v, owner.key)) {
        owner.card.status = 'lost';
        poachedOwners.push(owner.key);
        emit(w, 'poach', `${v.id} poached contract pallet #${o.id}; "${owner.card.title}" is lost.`, {
          vid: v.id,
          owner: owner.key,
          cardId: owner.card.id,
          orderId: o.id,
        });
      }
    }
    w.deliveries.push({ t: w.t, strat: s, vid: v.id, onTime, kwh: kwhEach, p0: o.p0 });
    [w.day, w.shift].forEach((st) => {
      st.shipped++;
      if (onTime) st.onTime++;
      st.byStrat[s].shipped++;
      if (onTime) st.byStrat[s].onTime++;
      st.byStrat[s].kwh += kwhEach;
    });
    w.totals.shipped++;
    if (onTime) w.totals.onTime++;
    v.deliveries++;
  }
  return recs[recs.length - 1];
}

export function deliver(w: World, v: Vehicle, bayId: string): number {
  // Inbound pallets are only accepted at a bay as a cross-dock: human driver, right bay, window open.
  const here = v.cargo.filter((o) =>
    o.putaway ? v.human && o.xdockBay === bayId && xdockOpen(w, o) : o.bay === bayId,
  );
  if (!here.length) return 0;
  const bay = w.bays.find((b) => b.id === bayId) || w.bays[0];
  const batchMul = carpoolStackMultiplier(here.length);
  const ctx = tripCtx(w, v, here.length, bay.id, batchMul);
  const { s, recs } = ctx;
  const coopMods = activeCoopModifiers(w);
  const xBonus = crisisXdockBonus(w) + coopMods.xdockBonus;
  const retBonus = crisisRetBonus(w);
  const baseCloserPts = inAct3Climax(w, v)
    ? Math.round(TRAILER_CLOSER_PTS * ACT3_CLOSER_BONUS_MUL * 10) / 10
    : TRAILER_CLOSER_PTS;
  const closerPts =
    coopMods.conveyorBayBonus > 0
      ? Math.round(baseCloserPts * (1 + coopMods.conveyorBayBonus) * 10) / 10
      : baseCloserPts;
  const ptsBefore = v.sPts ?? 0;

  here.forEach((o) => {
    const xdock = !!o.putaway;
    const { onTime } = scoreTrip(
      w,
      v,
      o,
      ctx,
      (bay.id === 'RET' ? retBonus : 0) + (xdock ? xBonus : 0),
      xdock ? parBayFor(w, o) : ratedParLoaded(w, o),
    );
    if (xdock) {
      w.totals.crossDocks = (w.totals.crossDocks ?? 0) + 1;
      emit(w, 'xdock', `Cross-dock! ${v.driver || v.id} ran inbound #${o.id} straight to bay ${bay.id}: +${xBonus} bonus`, {
        vid: v.id,
        orderId: o.id,
        bay: bay.id,
        bonus: xBonus,
      });
    }
    bay.load++;
    if (
      bay.load === bay.cap &&
      bay.id !== 'RET' &&
      !bay.isTransferBay &&
      !o.isTransfer &&
      !o.destSite
    ) {
      addPts(v, closerPts);
      stepCombo(w, v);
      recs[recs.length - 1].closer = true;
      emit(w, 'trailer_closer', `${v.id} closed the trailer at bay ${bay.id}: +${closerPts}`, {
        vid: v.id,
        bay: bay.id,
        pts: closerPts,
        combo: v.combo,
      });
    }
    if (o.p0) {
      emit(
        w,
        'p0done',
        `P0 #${o.id} delivered by ${v.id} (${s}), ${onTime ? 'on time' : 'late'}`,
        { vid: v.id },
      );
    }

    // Check if this order is a cross-site transfer delivered to a transfer bay
    if (o.destSite || bay.isTransferBay || o.isTransfer) {
      const siblings = siblingSites(w.siteId);
      const toSite = o.destSite || siblings[Math.floor(rng(w) * siblings.length)];
      const xfer: TransferOut = {
        id: `xfer-${w.siteId}-${++w.nextTransferSeq}`,
        fromSite: w.siteId,
        toSite,
        orderRef: o.id,
        sku: o.sku,
        value: o.value,
        shippedAt: w.t,
        carrier: v.id,
      };
      w.outboundTransfers.push(xfer);
      w.totals.transfersOut++;
      emit(
        w,
        'transfer_out',
        `Transfer ${xfer.id} (#${o.id}) shipped via ${bay.id} (→ NET) to ${toSite.toUpperCase()} by ${v.id}.`,
        { transfer: xfer, vid: v.id },
      );
    }
  });

  if (bay.load >= bay.cap) {
    // A multi-pallet drop that closes the trailer carries the overflow into the next load.
    bay.load = Math.max(0, bay.load - bay.cap);
    if (bay.id === 'RET') {
      emit(w, 'truck', 'Returns & QA batch cleared (8/8 inspected); bench ready');
    } else {
      bay.departUntil = w.t + 3;
      emit(w, 'truck', `Trailer at bay ${bay.id} left full; next one docks in 3 min`);
    }
  }
  finishTrips(w, v, ctx);
  if (w.coopWave?.active && v.human && !v.isBot) {
    const gainedPts = Math.max(0, (v.sPts ?? 0) - ptsBefore);
    onCoopDelivery(w, v, here.length, gainedPts);
  }
  if (
    v.human &&
    v.runEndsAt != null &&
    w.t >= v.runEndsAt &&
    typeof v.buzzerGraceUntil === 'number' &&
    w.t <= v.buzzerGraceUntil
  ) {
    emit(
      w,
      'buzzer_beater',
      `BUZZER BEATER! ${v.driver || v.id} slammed ${here.length} pallet${here.length === 1 ? '' : 's'} into bay ${bay.id} at the horn!`,
      { kind: 'buzzer_beater', vid: v.id, bay: bay.id, count: here.length },
    );
  }
  return here.length;
}

/**
 * Stow carried inbound pallets into their rack slots. With `orders` omitted, stows every carried
 * putaway pallet whose rack is within reach. Returns the number stowed.
 */
export function stow(w: World, v: Vehicle, orders?: Order[]): number {
  const here = (orders ?? stowable(v, vehicleReach(w, v))).filter(
    (o) => !!o.putaway && v.cargo.includes(o),
  );
  if (!here.length) return 0;
  const ctx = tripCtx(w, v, here.length);
  const ptsBefore = v.sPts ?? 0;
  here.forEach((o) => {
    scoreTrip(w, v, o, ctx, 0);
    w.totals.putaways = (w.totals.putaways ?? 0) + 1;
    emit(w, 'stow', `${v.driver || v.id} stowed inbound #${o.id} at rack ${o.putaway!.rackId}`, {
      vid: v.id,
      orderId: o.id,
      rack: o.putaway!.rackId,
    });
  });
  finishTrips(w, v, ctx);
  if (w.coopWave?.active && v.human && !v.isBot) {
    const gainedPts = Math.max(0, (v.sPts ?? 0) - ptsBefore);
    onCoopDelivery(w, v, here.length, gainedPts);
  }
  return here.length;
}

export function stepTask(w: World, v: Vehicle, dt: number): void {
  v.fork += (v.forkTarget - v.fork) * Math.min(1, dt * 7);
  if (w.t < v.stunnedUntil || v.moveTo || v.path.length) return;
  const at = (x: number, y: number) => v.tile.x === x && v.tile.y === y;
  const diffSpeed = diffOf(w).speed ?? 1;

  switch (v.state) {
    case 'idle':
      if (v.target && (v.target.kind === 'park' || v.target.kind === 'break') && at(v.target.x, v.target.y)) {
        v.target = null;
        if (w.phase === 'winding_down') {
          v.state = 'parked';
          break;
        }
      }
      if (w.phase === 'winding_down') {
        parkForBreak(w, v);
        break;
      }
      if (!v.cargo.length && !v.orders.length && v.battery < policy(w, v).chargeAt) {
        goCharge(w, v);
      }
      break;
    case 'parked':
      if (w.phase === 'running') {
        v.state = 'idle';
        v.idleSince = w.t;
      }
      break;
    case 'toPick': {
      const tgt = v.target;
      const o = tgt && tgt.order;
      if (!tgt || !o || o.claimant !== v.id || o.state !== 'claimed') {
        nextLeg(w, v);
        break;
      }
      if (at(tgt.x, tgt.y)) {
        v.state = 'picking';
        v.timer = K_PICK[kindAtTile(w.map, o.slot.rx, o.slot.ry)];
        v.forkTarget = 0.95;
        v.angle = Math.atan2(o.slot.ry - o.slot.ay, o.slot.rx - o.slot.ax);
      }
      break;
    }
    case 'picking':
      v.timer -= dt * diffSpeed * (getCardModifiers(w, v).forkLiftMul ?? 1);
      if (v.timer <= 0) {
        const o = v.target?.order;
        if (o && o.claimant === v.id && o.state === 'claimed') {
          o.state = 'picked';
          o.pickedAt = w.t;
          stampParLoaded(w, o);
          v.cargo.push(o);
        }
        v.forkTarget = 0.3;
        nextLeg(w, v);
      }
      break;
    case 'toDrop':
      if (v.target && at(v.target.x, v.target.y)) {
        if (v.target.kind === 'stow') {
          const o = v.target.order;
          if (!o || !o.putaway || !v.cargo.includes(o)) {
            nextLeg(w, v);
            break;
          }
          v.state = 'dropping';
          v.timer = K_PICK[kindAtTile(w.map, o.putaway.rx, o.putaway.ry)];
          v.forkTarget = 0.95;
          v.angle = Math.atan2(o.putaway.ry - o.putaway.ay, o.putaway.rx - o.putaway.ax);
          v.msg = '';
          break;
        }
        const bay = w.bays.find((b) => b.id === v.target!.bay) || w.bays[0];
        if (w.t < bay.departUntil) {
          v.braking = true;
          v.msg = 'Waiting for the next trailer';
          break;
        }
        if (!isBayWindowOpen(w, bay.id)) {
          v.braking = true;
          v.msg = 'Waiting for airlock window';
          break;
        }
        v.state = 'dropping';
        v.timer = 0.75;
        v.forkTarget = 0.55;
        v.angle = 0;
        v.msg = '';
      }
      break;
    case 'dropping':
      v.timer -= dt * diffSpeed * (getCardModifiers(w, v).forkLiftMul ?? 1);
      if (v.timer <= 0) {
        if (v.target?.kind === 'stow' && v.target.order) stow(w, v, [v.target.order]);
        else if (v.target?.bay) deliver(w, v, v.target.bay);
        v.forkTarget = 0.15;
        nextLeg(w, v);
        if ((v.state as Vehicle['state']) === 'idle' && w.phase === 'running') park(w, v);
      }
      break;
    case 'toCharge':
      if (v.target && at(v.target.x, v.target.y)) {
        v.state = 'charging';
        v.msg = '';
      }
      break;
    case 'charging':
      v.battery = Math.min(
        100,
        v.battery +
          5 * chassisSpecOf(v).chargeMul * crisisChargerMul(w) * activeCoopModifiers(w).chargerMul * dt,
      );
      if (v.battery >= 95 && w.phase === 'running') {
        v.chargerIdx = -1;
        v.state = 'idle';
        v.idleSince = w.t;
        v.target = null;
        park(w, v);
      }
      break;
  }
}
