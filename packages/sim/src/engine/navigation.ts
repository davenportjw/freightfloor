import type { Vehicle, World } from '../types.js';
import { bayAt, chargerAt, dropTile, findPath, HWY_E, isBlocked, parkY } from '../map.js';
import { rng } from './rng.js';
import {
  capacity,
  etaTo,
  getCardModifiers,
  isManualHuman,
  keyOf,
  manhattan,
  policy,
} from './helpers.js';
import { DAILY_EFFECTS, dailyModOf } from './daily.js';
import { siteDrainMul } from './siteRules.js';

// ---------- Legs, planning, parking, charging ----------

export function plan(w: World, v: Vehicle, avoid?: Set<string>): boolean {
  if (!v.target) {
    v.path = [];
    return false;
  }
  const p = findPath(w, v.tile.x, v.tile.y, v.target.x, v.target.y, {
    flat: policy(w, v).flatPath,
    avoid,
  });
  if (p === null) {
    v.path = [];
    v.msg = 'No route — waiting';
    return false;
  }
  v.path = p;
  v.msg = '';
  return true;
}

/** Point a loaded vehicle at its next drop: the putaway rack for inbound cargo, else its bay. */
function setDropTarget(w: World, v: Vehicle): void {
  const o = v.cargo[0];
  if (o.putaway) {
    v.target = { kind: 'stow', order: o, x: o.putaway.ax, y: o.putaway.ay };
  } else {
    const bay = w.map.bays.find((b) => b.id === o.bay) || w.map.bays[0];
    const dt = dropTile(w, bay, v.tile.x, v.tile.y);
    v.target = { kind: 'drop', bay: bay.id, x: dt.x, y: dt.y };
  }
  v.state = 'toDrop';
}

export function nextLeg(w: World, v: Vehicle): void {
  v.path = [];
  v.wait = 0;
  v.waitKey = null;

  if (w.phase === 'winding_down') {
    // During winding_down, unpicked orders are released and only pallets already on forks are delivered
    v.orders.forEach((o) => {
      if (o.state === 'claimed' && o.claimant === v.id) {
        o.state = 'open';
        o.claimant = null;
      }
    });
    v.orders = v.orders.filter((o) => v.cargo.includes(o));
    if (v.cargo.length) {
      setDropTarget(w, v);
      plan(w, v);
      return;
    }
    parkForBreak(w, v);
    return;
  }

  const unpicked = v.orders.filter((o) => o.state === 'claimed' && o.claimant === v.id);
  if (unpicked.length && v.cargo.length < capacity(v, w)) {
    unpicked.sort(
      (a, b) => etaTo(w, v, a.slot.ax, a.slot.ay) - etaTo(w, v, b.slot.ax, b.slot.ay),
    );
    const o = unpicked[0];
    v.target = { kind: 'pick', order: o, x: o.slot.ax, y: o.slot.ay };
    v.state = 'toPick';
  } else if (v.cargo.length) {
    setDropTarget(w, v);
  } else {
    v.state = 'idle';
    v.target = null;
    v.idleSince = w.t;
    return;
  }
  plan(w, v);
}

export function park(w: World, v: Vehicle): void {
  const bay = bayAt(w.map, v.tile.x, v.tile.y);
  if (bay) {
    v.target =
      bay.id === 'RET'
        ? { kind: 'park', x: bay.dropX, y: 30 }
        : { kind: 'park', x: HWY_E, y: bay.y };
    plan(w, v);
    return;
  }
  if (chargerAt(w.map, v.tile.x, v.tile.y) >= 0) {
    v.target = { kind: 'park', x: v.tile.x, y: parkY(w.map, v.tile.y) };
    plan(w, v);
  }
}

export function parkForBreak(w: World, v: Vehicle): void {
  if (v.state === 'charging' || v.state === 'parked') return;
  const takenChargers = new Set(
    w.vehicles.filter((x) => x !== v && x.chargerIdx >= 0).map((x) => x.chargerIdx),
  );
  let bestCharger = -1;
  let bestDist = 1e9;
  w.map.chargers.forEach((c, i) => {
    if (takenChargers.has(i)) return;
    const d = manhattan(v.tile.x, v.tile.y, c.x, c.y);
    if (d < bestDist) {
      bestDist = d;
      bestCharger = i;
    }
  });
  if (bestCharger >= 0) {
    v.chargerIdx = bestCharger;
    v.state = 'toCharge';
    v.target = {
      kind: 'charge',
      x: w.map.chargers[bestCharger].x,
      y: w.map.chargers[bestCharger].y,
    };
    plan(w, v);
    return;
  }
  // Otherwise head to the Break room apron (around x=41..44, y=19..20)
  const breakX = 41 + (w.vehicles.indexOf(v) % 4);
  const breakY = 20;
  v.state = 'idle';
  v.target = { kind: 'break', x: breakX, y: breakY };
  plan(w, v);
}

export function nudge(w: World, v: Vehicle, avoidKey: string, occ: Map<string, Vehicle>): boolean {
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
    if (isBlocked(w, nx, ny) || k === avoidKey || occ.has(k) || bayAt(w.map, nx, ny)) continue;
    v.target = { kind: 'park', x: nx, y: ny };
    v.path = [{ x: nx, y: ny }];
    return true;
  }
  return false;
}

export function goCharge(w: World, v: Vehicle): void {
  const taken = new Set(
    w.vehicles.filter((x) => x !== v && x.chargerIdx >= 0).map((x) => x.chargerIdx),
  );
  let best = -1;
  let bd = 1e9;
  w.map.chargers.forEach((c, i) => {
    if (taken.has(i)) return;
    const d = manhattan(v.tile.x, v.tile.y, c.x, c.y);
    if (d < bd) {
      bd = d;
      best = i;
    }
  });
  if (best < 0) {
    v.msg = 'Waiting for a free charger';
    return;
  }
  v.chargerIdx = best;
  v.state = 'toCharge';
  v.target = { kind: 'charge', x: w.map.chargers[best].x, y: w.map.chargers[best].y };
  plan(w, v);
}

export function drain(w: World, v: Vehicle, pct: number): void {
  const mul =
    getCardModifiers(w, v).batteryDrainMul *
    (dailyModOf(v) === 'eco_run' ? DAILY_EFFECTS.eco_run.drainMul : 1) *
    siteDrainMul(w, v);
  const actual = pct * mul;
  v.battery = Math.max(0, v.battery - actual);
  if (v.battery < 0.05) v.battery = 0;
  v.energySince += actual;
}

export function turnToward(v: Vehicle, target: number, dt: number): void {
  let d = target - v.angle;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  const max = 12 * dt;
  v.angle += Math.abs(d) <= max ? d : Math.sign(d) * max;
}

// ---------- Space reservations ----------
export function buildOccupancy(w: World): {
  occ: Map<string, Vehicle>;
  res: Map<string, Vehicle>;
} {
  const occ = new Map<string, Vehicle>();
  const res = new Map<string, Vehicle>();
  for (const v of w.vehicles) {
    occ.set(keyOf(v.tile), v);
  }
  for (const v of w.vehicles) {
    if (v.moveTo && !occ.has(keyOf(v.moveTo))) occ.set(keyOf(v.moveTo), v);
    if (isManualHuman(v)) {
      const fx = Math.floor(v.px + Math.cos(v.angle) * 0.4);
      const fy = Math.floor(v.py + Math.sin(v.angle) * 0.4);
      if (!occ.has(`${fx},${fy}`)) occ.set(`${fx},${fy}`, v);
    }
  }
  for (const v of w.vehicles) {
    if (isManualHuman(v)) {
      for (let k = 1; k <= 2; k++) {
        const kk = `${Math.floor(v.px + Math.cos(v.angle) * k * 0.9)},${Math.floor(v.py + Math.sin(v.angle) * k * 0.9)}`;
        if (!res.has(kk)) res.set(kk, v);
      }
      continue;
    }
    const b = policy(w, v).buffer;
    for (let i = 0; i < Math.min(b, v.path.length); i++) {
      const kk = keyOf(v.path[i]);
      if (!res.has(kk)) res.set(kk, v);
    }
  }
  return { occ, res };
}
