import {
  type Hazard,
  INCIDENT_PENALTY,
  type Order,
  type Point,
  type StrategyName,
  type Vehicle,
  type World,
} from '../types.js';
import { bayAt, chargerAt, isBlocked } from '../map.js';
import { diffOf } from './constants.js';
import { emit, rng } from './rng.js';
import { addPts, hazardAt, isManualHuman, keyOf, manhattan, policy, stratOf } from './helpers.js';
import { noteRunIncident } from './daily.js';
import { nextLeg } from './navigation.js';
import { cardsOnCrash, cardsOnStackDrop } from './cards.js';
import { resetCombo } from './fare.js';
import { emitHazardRequestIfNeeded } from './brainSeams.js';
import { onCommanderIncident } from './commander.js';
import { triggerHydroplane } from './humanStep.js';

// ---------- Incidents ----------
function bump(
  w: World,
  field: 'shipped' | 'onTime' | 'incidents' | 'nearMisses',
  s: StrategyName,
  n = 1,
): void {
  [w.day, w.shift].forEach((st) => {
    st[field] += n;
    if (s && st.byStrat[s]) st.byStrat[s][field] += n;
  });
}

export const BOOST_SPEED_MUL = 2.2;

export const BOOST_COLLISION_SPEED = 4.35;

export function dropPalletOnCollision(
  w: World,
  v: Vehicle,
  obstacleLabel = 'an obstacle',
): Order[] {
  if (!v.cargo || v.cargo.length === 0) return [];
  const dropped: Order[] = [];
  const items = v.cargo.splice(0, v.cargo.length);
  for (const item of items) {
    const o =
      typeof item === 'object' && item !== null
        ? (item as Order)
        : w.orders.find((x) => x.id === (item as unknown as number));
    if (!o) continue;
    o.state = 'open';
    o.claimant = null;
    o.slot = {
      ...o.slot,
      key: `${v.tile.x},${v.tile.y}`,
      ax: v.tile.x,
      ay: v.tile.y,
      rx: v.tile.x,
      ry: v.tile.y,
      level: 0,
    };
    v.orders = v.orders.filter(
      (x) => x !== o && (x as unknown as number) !== o.id && x?.id !== o.id,
    );
    w.day.damaged++;
    dropped.push(o);
  }
  if (dropped.length > 0) {
    const sv = stratOf(v);
    v.forkTarget = 0.15;
    v.sway = 0;
    v.swayVel = 0;
    v.swayWarn = 0;
    v.nearMissStreak = 0;
    v.incidents++;
    noteRunIncident(v);
    if (v.isCommanderSquad && v.commanderId) {
      onCommanderIncident(w, v);
    }
    v.streak = 0;
    resetCombo(w, v, 'drop');
    v.palletDrops = (v.palletDrops ?? 0) + dropped.length;
    bump(w, 'incidents', sv);
    w.totals.incidents++;
    w.totals.palletDrops = (w.totals.palletDrops ?? 0) + dropped.length;
    addPts(v, -INCIDENT_PENALTY);
    cardsOnCrash(w, v);
    w.incidentLog.push({ t: w.t, strat: sv });
    w.markers.push({ x: v.tile.x, y: v.tile.y, until: w.t + 10, kind: 'incident' });
    if (dropped.some((o) => o.trait === 'hazmat')) {
      spawnHazmatSpillNear(w, v.tile);
    }
    const skuLabels = dropped
      .map((o) => {
        const rawSku = (o as unknown as { sku?: { code?: string } | string }).sku;
        const skuCode =
          typeof rawSku === 'object' && rawSku?.code ? rawSku.code : String(o.sku);
        return `${skuCode} (#${o.id})`;
      })
      .join(', ');
    const vLabel = (v as unknown as { name?: string }).name || v.driver || v.id;
    emit(
      w,
      'incident',
      `${vLabel} (${v.id}) collided with ${obstacleLabel} while boosting — dropped pallet ${skuLabels} at (${v.tile.x},${v.tile.y})!`,
      { vid: v.id, x: v.tile.x, y: v.tile.y },
    );
  }
  return dropped;
}

/** Spawn a hazmat spill at `origin` (or the nearest open adjacent tile if origin is a bay/charger). */
function spawnHazmatSpillNear(w: World, origin: Point): Hazard | null {
  const candidates: Point[] = [
    origin,
    { x: origin.x + 1, y: origin.y },
    { x: origin.x - 1, y: origin.y },
    { x: origin.x, y: origin.y + 1 },
    { x: origin.x, y: origin.y - 1 },
  ];
  for (const pt of candidates) {
    const h = spawnHazard(w, pt);
    if (h) return h;
  }
  return null;
}

/**
 * Drop only the top pallet of a swaying live stack onto the floor without triggering a
 * full crash stun. Spawns a spill if the fallen pallet is `hazmat`.
 */
export function toppleTopPallet(w: World, v: Vehicle, leanSign: number): Order | null {
  if (!v.cargo || v.cargo.length === 0) return null;
  const o = v.cargo.pop();
  if (!o) return null;
  const side = leanSign >= 0 ? 1 : -1;
  const px = -Math.sin(v.angle) * side;
  const py = Math.cos(v.angle) * side;
  let tx = Math.floor(v.px + px);
  let ty = Math.floor(v.py + py);
  if (isBlocked(w, tx, ty)) {
    tx = v.tile.x;
    ty = v.tile.y;
  }
  o.state = 'open';
  o.claimant = null;
  o.slot = {
    ...o.slot,
    key: `${tx},${ty}`,
    ax: tx,
    ay: ty,
    rx: tx,
    ry: ty,
    level: 0,
  };
  v.orders = v.orders.filter(
    (x) => x !== o && (x as unknown as number) !== o.id && x?.id !== o.id,
  );
  w.day.damaged++;
  v.palletDrops = (v.palletDrops ?? 0) + 1;
  w.totals.palletDrops = (w.totals.palletDrops ?? 0) + 1;
  v.streak = 0;
  v.nearMissStreak = 0;
  resetCombo(w, v, 'drop');
  cardsOnStackDrop(w, v);
  if (o.trait === 'hazmat') {
    spawnHazmatSpillNear(w, { x: tx, y: ty });
  }
  w.markers.push({ x: tx, y: ty, until: w.t + 8, kind: 'incident' });
  const vLabel = v.driver || v.id;
  emit(
    w,
    'incident',
    `${vLabel} (${v.id}) tipped the stack — top pallet ${o.sku} (#${o.id}) fell at (${tx},${ty})!`,
    { vid: v.id, x: tx, y: ty, topple: true, orderId: o.id },
  );
  return o;
}

/** Speed (tiles/game-min) above which a vehicle-vehicle contact by a manual driver is a crash. */
export const COLLISION_SPEED = 1.65;

/** Stun (game-min) for the vehicle at fault in a crash. */
export const CRASH_STUN_MIN = 4;

/** Short stun (game-min) for a rammed victim that was not itself driving fast at the rammer. */
export const VICTIM_STUN_MIN = 1;

/** Was `b` moving faster than COLLISION_SPEED with a heading that points at `a`? */
function movingFastToward(b: Vehicle, a: Vehicle): boolean {
  const s = Math.abs(b.speedNow ?? 0);
  if (!(s > COLLISION_SPEED)) return false;
  let hx: number;
  let hy: number;
  if (isManualHuman(b)) {
    const dir = b.speedNow >= 0 ? 1 : -1;
    hx = Math.cos(b.angle) * dir;
    hy = Math.sin(b.angle) * dir;
  } else if (b.moveTo) {
    hx = b.moveTo.x - b.tile.x;
    hy = b.moveTo.y - b.tile.y;
  } else {
    return false;
  }
  return hx * (a.px - b.px) + hy * (a.py - b.py) > 0;
}

/**
 * Vehicle-vehicle crash caused by `a`. The rammer takes the full crash (4-min stun, incident,
 * combo/streak reset, possible pallet drop, penalty, Clean Shift lost). The victim `b` only
 * gets a short VICTIM_STUN_MIN stun, unless it was also driving fast toward `a`
 * (`movingFastToward`), in which case both share the full crash.
 */
export function incident(
  w: World,
  a: Vehicle,
  b: Vehicle,
  x: number,
  y: number,
  forceDrop = false,
): void {
  const sa = stratOf(a);
  const damaged: string[] = [];
  const diffSpeed = diffOf(w).speed ?? 1;
  const victimAtFault = movingFastToward(b, a);
  if (!victimAtFault) {
    b.stunnedUntil = Math.max(b.stunnedUntil ?? 0, w.t + VICTIM_STUN_MIN);
    b.speedNow = 0;
    if (!isManualHuman(b)) nextLeg(w, b);
  }
  const atFault = victimAtFault ? [a, b] : [a];
  atFault.forEach((v) => {
    const wasBoosting =
      Boolean(v.input?.boost) ||
      (v === a && forceDrop) ||
      (isManualHuman(v) && Math.abs(v.speedNow) > BOOST_COLLISION_SPEED * diffSpeed);
    v.stunnedUntil = w.t + CRASH_STUN_MIN;
    v.speedNow = 0;
    v.sway = 0;
    v.swayVel = 0;
    v.swayWarn = 0;
    v.nearMissStreak = 0;
    v.incidents++;
    noteRunIncident(v);
    if (v.isCommanderSquad && v.commanderId) {
      onCommanderIncident(w, v);
    }
    v.streak = 0;
    resetCombo(w, v, 'crash');
    // Boosting into a crash spills ALL cargo; otherwise a 50% chance to drop one pallet.
    const dropN = !v.cargo.length ? 0 : wasBoosting ? v.cargo.length : rng(w) < 0.5 ? 1 : 0;
    let droppedHazmat = false;
    for (const raw of v.cargo.splice(0, dropN)) {
      const o =
        typeof raw === 'object' && raw !== null
          ? (raw as Order)
          : w.orders.find((ord) => ord.id === (raw as unknown as number));
      if (o) {
        if (o.trait === 'hazmat') droppedHazmat = true;
        o.state = 'open';
        o.claimant = null;
        o.slot = {
          ...o.slot,
          key: `${v.tile.x},${v.tile.y}`,
          ax: v.tile.x,
          ay: v.tile.y,
          rx: v.tile.x,
          ry: v.tile.y,
          level: 0,
        };
        v.orders = v.orders.filter(
          (ord) => ord !== o && (ord as unknown as number) !== o.id && ord?.id !== o.id,
        );
        v.forkTarget = 0.15;
        const rawSku = (o as unknown as { sku?: { code?: string } | string }).sku;
        const skuCode =
          typeof rawSku === 'object' && rawSku?.code ? rawSku.code : String(o.sku);
        damaged.push(`${skuCode} (#${o.id})`);
        w.day.damaged++;
        v.palletDrops = (v.palletDrops ?? 0) + 1;
        w.totals.palletDrops = (w.totals.palletDrops ?? 0) + 1;
      }
    }
    if (droppedHazmat) spawnHazmatSpillNear(w, v.tile);
    if (!isManualHuman(v)) nextLeg(w, v);
  });
  bump(w, 'incidents', sa);
  w.totals.incidents++;
  atFault.forEach((v) => {
    addPts(v, -INCIDENT_PENALTY);
    cardsOnCrash(w, v);
  });
  w.incidentLog.push({ t: w.t, strat: sa });
  w.markers.push({ x, y, until: w.t + 10, kind: 'incident' });
  emit(
    w,
    'incident',
    (victimAtFault
      ? `${a.id} (${sa}) and ${b.id} (${stratOf(b)}) collided head-on. Both stopped ${CRASH_STUN_MIN} min`
      : `${a.id} (${sa}) hit ${b.id} (${stratOf(b)}). ${a.id} stopped ${CRASH_STUN_MIN} min, ${b.id} shaken ${VICTIM_STUN_MIN} min`) +
      (damaged.length ? `; pallet damaged, ${damaged.join(', ')} back in the queue` : ''),
    { vid: a.id, x, y, victim: b.id, victimAtFault },
  );
}

export function intrude(w: World, v: Vehicle, other: Vehicle, n: Point): void {
  const dist = manhattan(other.tile.x, other.tile.y, n.x, n.y);
  if (dist > 2) return;
  v.nearMisses++;
  w.totals.nearMisses = (w.totals.nearMisses ?? 0) + 1;
  bump(w, 'nearMisses', stratOf(v));
  const moving = other.moveTo || Math.abs(other.speedNow) > 0.2;
  const p =
    0.12 *
    diffOf(w).crash *
    policy(w, v).speed *
    (moving ? 1.4 : 0.6) *
    (dist <= 1 ? 1.5 : 1);
  w.markers.push({ x: n.x, y: n.y, until: w.t + 2, kind: 'near' });
  if (rng(w) < p) incident(w, v, other, n.x, n.y);
  else {
    emit(w, 'nearmiss', `${v.id} (${stratOf(v)}) cut into ${other.id}'s claimed lane`, {
      vid: v.id,
      x: n.x,
      y: n.y,
    });
  }
}

// ---------- Spills / Hazards ----------
export function spawnHazard(w: World, pos?: Point): Hazard | null {
  let tile: Point | null = pos || null;
  if (!tile) {
    const cands = w.vehicles.filter((v) => !isManualHuman(v) && v.path.length >= 4);
    if (cands.length) {
      const v = cands[Math.floor(rng(w) * cands.length)];
      tile = v.path[2] || v.path[0];
    }
  }
  if (!tile) return null;
  const k = keyOf(tile);
  if (
    isBlocked(w, tile.x, tile.y) ||
    bayAt(w.map, tile.x, tile.y) ||
    chargerAt(w.map, tile.x, tile.y) >= 0 ||
    w.cones.has(k) ||
    hazardAt(w, tile.x, tile.y)
  ) {
    return null;
  }
  const [lo, hi] = diffOf(w).hazardTtl;
  const h: Hazard = {
    id: ++w.nextHazardId,
    x: tile.x,
    y: tile.y,
    born: w.t,
    until: w.t + lo + rng(w) * (hi - lo),
  };
  w.spills.push(h);
  w.totals.hazards++;
  emit(
    w,
    'hazard',
    `Spill on aisle tile (${h.x}, ${h.y}); clears in about ${Math.round(h.until - w.t)} min.`,
    { x: h.x, y: h.y, hazardId: h.id },
  );
  return h;
}

export const spawnSpill = spawnHazard;

export function hazardStep(w: World, dt: number): void {
  const D = diffOf(w);
  if (w.phase === 'running' && rng(w) < (D.hazardPerHr / 60) * dt) {
    spawnHazard(w);
  }
  const expiredIds = new Set(w.spills.filter((h) => h.until <= w.t).map((h) => h.id));
  if (expiredIds.size) {
    for (let i = w.spills.length - 1; i >= 0; i--) {
      if (w.spills[i].until <= w.t) w.spills.splice(i, 1);
    }
    w.pendingDecisions = w.pendingDecisions.filter(
      (r) => !(r.kind === 'hazard' && r.context.hazardId && expiredIds.has(r.context.hazardId)),
    );
  }

  if (!w.spills.length) {
    w.vehicles.forEach((v) => {
      v.hold = null;
    });
    return;
  }

  for (const v of w.vehicles) {
    const here = hazardAt(w, v.tile.x, v.tile.y);
    if (v.hold && !w.spills.some((h) => h.id === v.hold)) {
      v.hold = null;
      v.msg = '';
    }
    if (here && !v.hzSeen.has(here.id) && isManualHuman(v)) {
      v.hzSeen.add(here.id);
      if (Math.abs(v.speedNow) > 1.2) {
        if (v.ownerClientId === 'trial') {
          v.stunnedUntil = w.t + 3;
          v.speedNow = 0;
          addPts(v, -5);
          v.skids = (v.skids ?? 0) + 1;
          w.totals.skids = (w.totals.skids ?? 0) + 1;
          resetCombo(w, v, 'skid');
          if (v.isCommanderSquad && v.commanderId) {
            onCommanderIncident(w, v);
          }
          emit(
            w,
            'hazard',
            `${v.id} skidded on a spill and lost 5 pts. Slow down near yellow patches.`,
            { vid: v.id },
          );
        } else {
          triggerHydroplane(w, v, here);
        }
      }
    }
    if (isManualHuman(v)) continue;
    if (here && v.pushing === here.id && !v.skidRolled) {
      v.skidRolled = true;
      if (rng(w) < 0.3) {
        v.stunnedUntil = w.t + 3;
        v.speedNow = 0;
        addPts(v, -5);
        v.skids = (v.skids ?? 0) + 1;
        w.totals.skids = (w.totals.skids ?? 0) + 1;
        resetCombo(w, v, 'skid');
        if (v.isCommanderSquad && v.commanderId) {
          onCommanderIncident(w, v);
        }
        if (v.cargo.length && rng(w) < 0.5) {
          const o = v.cargo.shift()!;
          o.state = 'open';
          o.claimant = null;
          v.orders = v.orders.filter((x) => x !== o);
          w.day.damaged++;
          v.palletDrops = (v.palletDrops ?? 0) + 1;
          w.totals.palletDrops = (w.totals.palletDrops ?? 0) + 1;
          nextLeg(w, v);
        }
        emit(w, 'hazard', `${v.id} (${stratOf(v)}) skidded pushing through the spill.`, {
          vid: v.id,
        });
      }
    }
    if (!here && v.pushing) {
      v.pushing = null;
      v.skidRolled = false;
    }
    if (w.t < v.stunnedUntil || !v.path.length) continue;

    // Look up to 3 tiles ahead along the agent's path for spills and emit a hazard DecisionRequest
    for (let i = 0; i < Math.min(3, v.path.length); i++) {
      const step = v.path[i];
      const h = hazardAt(w, step.x, step.y);
      if (h && !v.hzSeen.has(h.id)) {
        emitHazardRequestIfNeeded(w, v, h);
        break;
      }
    }
  }

  if (Math.round(w.t * 10) % 300 === 0) {
    w.vehicles.forEach((v) =>
      v.hzSeen.forEach((id) => {
        if (!w.spills.some((h) => h.id === id)) v.hzSeen.delete(id);
      }),
    );
  }
}
