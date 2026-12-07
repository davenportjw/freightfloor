import { z } from 'zod';
import {
  TRIAL_PACK_IDS,
  type BaseSiteId,
  type TrialMedal,
  type TrialPackId,
} from '@warehouse/protocol';
import {
  ALL_TRIAL_LEVELS,
  TRIAL_GHOST_MAX_TIME,
  TRIAL_LIFT_SPEED,
  TRIAL_PACK_CATALOG,
  TRIAL_SHARE_CODE_PREFIX,
  TRAFFIC_HIT,
  createGhostRecorder,
  createTrial,
  decodeTrialShareCode,
  encodeGhost,
  findPath,
  isBlocked,
  recordGhost,
  stackWeightFactor,
  stepTrial,
  trafficPose,
  trialInteract,
  trialLevel,
  trialLevelsForPack,
  trialPackId,
  trialRev,
  trialSection,
  trialSiteId,
  validateCustomTrialLevel,
  windowState,
  type DriverInput,
  type Point,
  type Trial,
  type TrialEvent,
  type TrialLevel,
  type World,
} from '@warehouse/sim';

const IDLE: DriverInput = { up: false, down: false, left: false, right: false };
const MAX_SIM_TICKS = Math.floor(TRIAL_GHOST_MAX_TIME * 10); // 600s at 0.1s/tick
const MAX_DRIVE_TICKS_PER_STEP = 1_600;
const MAX_CHARGE_TICKS = 600;
const MAX_WINDOW_WAIT_TICKS = 450;

export const TrialPlanStepSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('pick'),
    palletIndex: z.number().int().min(0),
    boost: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('drop'),
    bay: z.string().trim().min(1).max(16),
    boost: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('stow'),
    palletIndex: z.number().int().min(0),
    boost: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('charge'),
    chargerIndex: z.number().int().min(0).optional(),
    targetBattery: z.number().min(1).max(100).optional(),
  }),
  z.object({
    action: z.literal('wait'),
    seconds: z.number().positive().max(60),
  }),
]);
export type TrialPlanStep = z.infer<typeof TrialPlanStepSchema>;

export const SimulateTrialPlanInputSchema = z.object({
  levelIdOrCode: z.string().trim().min(1).max(4096),
  steps: z.array(TrialPlanStepSchema).min(1).max(64),
  boost: z.boolean().optional(),
});
export type SimulateTrialPlanInput = z.infer<typeof SimulateTrialPlanInputSchema>;

export interface FloorTrialSummary {
  id: string;
  num: number;
  name: string;
  packId: TrialPackId;
  siteId: BaseSiteId;
  section: 'start' | 'challenge';
  stackMax: 1 | 2 | 3;
  palletCount: number;
  par: number;
  rev: number;
  blurb: string;
  tags: string[];
}

export interface InspectedTrialPallet {
  index: number;
  orderId: number;
  kind: 'outbound' | 'putaway' | 'cross_dock';
  source: string;
  destination: string;
  pickup: Point;
  drop: Point;
  fragile: boolean;
  heavy: boolean;
}

export interface InspectedTrialLevel {
  id: string;
  num: number;
  name: string;
  packId: TrialPackId;
  siteId: BaseSiteId;
  rev: number;
  isCustom: boolean;
  blurb: string;
  tip: string;
  start: { x: number; y: number; angle: number };
  stackMax: 1 | 2 | 3;
  par: number;
  tags: string[];
  pallets: InspectedTrialPallet[];
  spills: Point[];
  cones: Point[];
  battery: TrialLevel['battery'] | null;
  windows: TrialLevel['windows'] | null;
  traffic: TrialLevel['traffic'] | null;
  visibility: number | null;
}

export interface TrialStepLogEntry {
  step: number;
  action: TrialPlanStep['action'];
  ok: boolean;
  tStart: number;
  tEnd: number;
  note: string;
}

export interface TrialSimulationResult {
  levelId: string;
  rev: number;
  cleared: boolean;
  failed: boolean;
  status: Trial['state']['status'];
  failReason: string | null;
  time: number;
  par: number;
  stars: 0 | 1 | 2 | 3;
  medal: TrialMedal;
  strikes: number;
  delivered: number;
  total: number;
  maxSway: number;
  batteryRemaining: number | null;
  ghostTrack: string;
  stepLog: TrialStepLogEntry[];
  events: TrialEvent[];
}

function wrapAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function computeTrialTags(level: TrialLevel): string[] {
  const tags: string[] = [];
  if (level.stackMax > 1) tags.push(`stack-${level.stackMax}`);
  if (level.pallets.some((p) => p.fragile)) tags.push('fragile');
  if (level.pallets.some((p) => p.heavy)) tags.push('heavy');
  if (level.pallets.some((p) => p.to)) tags.push('putaway');
  if (level.pallets.some((p) => p.from && p.bay)) tags.push('cross-dock');
  if (level.spills && level.spills.length > 0) tags.push('spills');
  if (level.cones && level.cones.length > 0) tags.push('cones');
  if (level.battery) tags.push('battery');
  if (level.windows && Object.keys(level.windows).length > 0) tags.push('windows');
  if (level.traffic && level.traffic.length > 0) tags.push('traffic');
  if (typeof level.visibility === 'number') tags.push('lights-out');
  return tags;
}

function findBayApproach(w: World, bayId: string, fromX: number, fromY: number): Point | null {
  const bay = w.map.bays.find((b) => b.id === bayId);
  if (!bay) return null;
  const candidates: Array<{ pt: Point; prefer: number; dist: number }> = [];
  const seen = new Set<string>();
  bay.tiles.forEach((tile, idx) => {
    for (const [dx, dy] of [
      [-1, 0],
      [0, -1],
      [0, 1],
      [1, 0],
    ]) {
      const nx = tile.x + dx;
      const ny = tile.y + dy;
      const key = `${nx},${ny}`;
      if (seen.has(key) || isBlocked(w, nx, ny)) continue;
      seen.add(key);
      candidates.push({
        pt: { x: nx, y: ny },
        prefer: idx === 1 ? 0 : 1,
        dist: Math.hypot(nx - fromX, ny - fromY),
      });
    }
  });
  candidates.sort((a, b) => a.dist - b.dist || a.prefer - b.prefer);
  return candidates[0]?.pt ?? null;
}

let cachedCatalog: FloorTrialSummary[] | null = null;

function buildCatalog(): FloorTrialSummary[] {
  if (cachedCatalog) return cachedCatalog;
  cachedCatalog = ALL_TRIAL_LEVELS.map((level) => {
    const tr = createTrial(level);
    return {
      id: level.id,
      num: level.num,
      name: level.name,
      packId: trialPackId(level),
      siteId: trialSiteId(level),
      section: trialSection(level),
      stackMax: level.stackMax,
      palletCount: level.pallets.length,
      par: tr.state.par,
      rev: trialRev(level),
      blurb: level.blurb,
      tags: computeTrialTags(level),
    };
  });
  return cachedCatalog;
}

/** List built-in Floor Trials across all 4 regional site packs (36 total), optionally filtered by pack. */
export function listFloorTrials(pack?: TrialPackId | 'all'): {
  count: number;
  packs: typeof TRIAL_PACK_CATALOG;
  trials: FloorTrialSummary[];
} {
  const all = buildCatalog();
  if (!pack || pack === 'all') {
    return {
      count: all.length,
      packs: TRIAL_PACK_CATALOG,
      trials: all,
    };
  }
  if (!TRIAL_PACK_IDS.includes(pack)) {
    throw new Error(`Unknown trial pack "${pack}". Expected one of: ${TRIAL_PACK_IDS.join(', ')}, all.`);
  }
  const allowedIds = new Set(trialLevelsForPack(pack).map((l) => l.id));
  const filtered = all.filter((item) => allowedIds.has(item.id));
  return {
    count: filtered.length,
    packs: TRIAL_PACK_CATALOG,
    trials: filtered,
  };
}

/** Resolve a built-in Floor Trial ID or strictly decode & validate a custom `ff-t1_` share code. */
export function resolveTrialLevel(levelIdOrCode: string): { level: TrialLevel; isCustom: boolean } {
  const trimmed = levelIdOrCode.trim();
  if (!trimmed) {
    throw new Error('levelIdOrCode is required.');
  }
  if (trimmed.startsWith(TRIAL_SHARE_CODE_PREFIX)) {
    const decoded = decodeTrialShareCode(trimmed);
    if (!decoded.ok) {
      throw new Error(`Invalid custom trial share code: ${decoded.error}`);
    }
    const validated = validateCustomTrialLevel(decoded.level);
    if (!validated.ok) {
      throw new Error(`Custom trial failed validation: ${validated.error}`);
    }
    return { level: validated.level, isCustom: true };
  }
  const builtIn = trialLevel(trimmed);
  if (!builtIn) {
    throw new Error(
      `Unknown Floor Trial "${trimmed}". Call list_floor_trials to see all ${ALL_TRIAL_LEVELS.length} built-in IDs, or pass a valid ${TRIAL_SHARE_CODE_PREFIX}... share code.`,
    );
  }
  return { level: builtIn, isCustom: false };
}

/** Inspect a built-in or custom Floor Trial, resolving exact pallet pickup/drop coordinates and mechanics. */
export function inspectTrialLevel(levelIdOrCode: string): InspectedTrialLevel {
  const { level, isCustom } = resolveTrialLevel(levelIdOrCode);
  const tr = createTrial(level);
  const pallets: InspectedTrialPallet[] = tr.world.orders.map((order, index) => {
    const spec = level.pallets[index]!;
    const kind: InspectedTrialPallet['kind'] = spec.to
      ? 'putaway'
      : spec.from
        ? 'cross_dock'
        : 'outbound';
    const drop = order.putaway
      ? { x: order.putaway.ax, y: order.putaway.ay }
      : findBayApproach(tr.world, order.bay, order.slot.ax, order.slot.ay) ?? { x: order.slot.ax, y: order.slot.ay };
    return {
      index,
      orderId: order.id,
      kind,
      source: spec.rack ?? spec.from ?? order.slot.rackId,
      destination: spec.to ?? spec.bay ?? order.bay,
      pickup: { x: order.slot.ax, y: order.slot.ay },
      drop,
      fragile: Boolean(spec.fragile),
      heavy: Boolean(spec.heavy),
    };
  });

  return {
    id: level.id,
    num: level.num,
    name: level.name,
    packId: trialPackId(level),
    siteId: trialSiteId(level),
    rev: trialRev(level),
    isCustom,
    blurb: level.blurb,
    tip: level.tip,
    start: { ...level.start },
    stackMax: level.stackMax,
    par: tr.state.par,
    tags: computeTrialTags(level),
    pallets,
    spills: (level.spills ?? []).map((p) => ({ ...p })),
    cones: (level.cones ?? []).map((p) => ({ ...p })),
    battery: level.battery
      ? {
          start: level.battery.start,
          perTile: level.battery.perTile,
          chargers: level.battery.chargers.map((c) => ({ ...c })),
        }
      : null,
    windows: level.windows ? { ...level.windows } : null,
    traffic: level.traffic
      ? level.traffic.map((t) => ({
          path: t.path.map((p) => ({ ...p })),
          speed: t.speed,
          ...(t.phase !== undefined ? { phase: t.phase } : {}),
        }))
      : null,
    visibility: typeof level.visibility === 'number' ? level.visibility : null,
  };
}

/** Closest approach (tiles) to any scripted traffic forklift over the next ~1.6 s for a throttle plan. */
function trafficGap(tr: Trial, plan: 'go' | 'stop' | 'back'): number {
  const traffic = tr.level.traffic;
  if (!traffic?.length) return Infinity;
  const v = tr.vehicle;
  let x = v.px;
  let y = v.py;
  let sp = v.speedNow;
  let gap = Infinity;
  for (let k = 1; k <= 16; k++) {
    if (plan === 'go') sp = Math.min(Math.max(sp, 0) + 0.35, 4.25);
    else if (plan === 'stop') sp = sp > 0 ? Math.max(0, sp - 1.0) : Math.min(0, sp + 1.0);
    else sp = Math.max(-1.4, sp - 0.6);
    x += Math.cos(v.angle) * sp * 0.1;
    y += Math.sin(v.angle) * sp * 0.1;
    for (const tk of traffic) {
      const p = trafficPose(tk, tr.state.t + k * 0.1);
      gap = Math.min(gap, Math.hypot(x - p.x, y - p.y));
    }
  }
  return gap;
}

/**
 * Execute a high-level ordered plan through the REAL deterministic `@warehouse/sim` Floor Trials
 * engine (`createTrial` + A* `findPath` steering + `stepTrial` + `trialInteract` + ghost recording).
 * Zero mocks or teleportation.
 */
export function simulateTrialPlan(rawInput: SimulateTrialPlanInput): TrialSimulationResult {
  const input = SimulateTrialPlanInputSchema.parse(rawInput);
  const { level } = resolveTrialLevel(input.levelIdOrCode);
  const tr = createTrial(level);
  const recorder = createGhostRecorder(tr);
  const v = tr.vehicle;
  const st = tr.state;
  const stepLog: TrialStepLogEntry[] = [];
  let maxSway = 0;
  let totalTicks = 0;
  let customFailReason: string | null = null;
  const safeTrafficDist = TRAFFIC_HIT + 0.65;

  const isLive = (): boolean =>
    st.status !== 'won' && st.status !== 'failed' && totalTicks < MAX_SIM_TICKS;

  const advanceRaw = (inp: DriverInput): void => {
    if (!isLive()) return;
    stepTrial(tr, inp);
    totalTicks += 1;
    maxSway = Math.max(maxSway, Math.abs(st.sway));
    recordGhost(recorder, tr);
  };

  const advance = (inp: DriverInput): void => {
    if (!isLive()) return;
    if (!tr.level.traffic?.length) {
      advanceRaw(inp);
      return;
    }
    const wantsGo = Boolean(inp.up || (!inp.down && Math.abs(v.speedNow) > 0.2));
    if (wantsGo && trafficGap(tr, 'go') < safeTrafficDist) {
      const stop = trafficGap(tr, 'stop');
      const back = trafficGap(tr, 'back');
      if (stop >= safeTrafficDist || stop >= back) {
        advanceRaw({ ...IDLE, down: v.speedNow > 0, up: v.speedNow < 0 });
      } else {
        advanceRaw({ ...IDLE, down: true });
      }
      return;
    }
    if (!wantsGo && trafficGap(tr, 'stop') < safeTrafficDist && trafficGap(tr, 'back') > trafficGap(tr, 'stop')) {
      advanceRaw({ ...IDLE, down: true });
      return;
    }
    advanceRaw(inp);
  };

  const pressInteract = (): TrialEvent | null => {
    const ev = trialInteract(tr);
    recordGhost(recorder, tr);
    return ev;
  };

  const cornerSpeed = (): number => {
    const n = v.cargo.length;
    let c = [3.0, 2.6, 1.9, 1.4][Math.min(3, n)]!;
    if (v.cargo.some((o) => tr.specs.get(o.id)?.fragile)) c *= 0.72;
    const f = stackWeightFactor(v.cargo.slice(0, 3).map((o) => Boolean(tr.specs.get(o.id)?.heavy)));
    if (f > 1) c /= Math.sqrt(f);
    return c;
  };

  const settle = (maxTicks = 12): void => {
    for (let k = 0; k < maxTicks && v.speedNow > 0.05 && isLive(); k++) {
      advance({ ...IDLE, down: true });
    }
    for (let k = 0; k < maxTicks && v.speedNow < -0.05 && isLive(); k++) {
      advance({ ...IDLE, up: true });
    }
  };

  const driveTo = (
    tx: number,
    ty: number,
    opts: { tight?: boolean; allowBoost?: boolean } = {},
  ): { ok: boolean; reason?: string } => {
    const tight = Boolean(opts.tight);
    const allowBoost = Boolean(opts.allowBoost);
    let path = findPath(tr.world, v.tile.x, v.tile.y, tx, ty);
    if (!path) {
      return { ok: false, reason: `No walkable path from (${v.tile.x},${v.tile.y}) to (${tx},${ty})` };
    }
    let i = 0;
    for (let n = 0; n < MAX_DRIVE_TICKS_PER_STEP; n++) {
      if (!isLive()) return { ok: false, reason: 'Trial ended during transit' };
      while (i < path.length && Math.hypot(v.px - (path[i]!.x + 0.5), v.py - (path[i]!.y + 0.5)) < 0.45) {
        i++;
      }
      const endD = Math.hypot(v.px - (tx + 0.5), v.py - (ty + 0.5));
      const onTile = v.tile.x === tx && v.tile.y === ty;
      if ((tight ? onTile && endD < 0.45 : endD < 0.9) && Math.abs(v.speedNow) < 0.6) {
        return { ok: true };
      }
      const wp = path[Math.min(i, path.length - 1)] ?? { x: tx, y: ty };
      const diff = wrapAngle(Math.atan2(wp.y + 0.5 - v.py, wp.x + 0.5 - v.px) - v.angle);
      const nxt = path[i + 1];
      const turnAhead = nxt
        ? Math.abs(wrapAngle(Math.atan2(nxt.y - wp.y, nxt.x - wp.x) - v.angle)) > 0.5
        : false;
      const corner = cornerSpeed();
      const slow = endD < 1.8 || (turnAhead && Math.abs(v.speedNow) > corner) || Math.abs(diff) > 0.6;
      const creep = endD < 1.8 && endD > (tight ? 0.3 : 0.8) && Math.abs(diff) < 0.6 && v.speedNow < 0.7;

      let straight = 0;
      if (allowBoost) {
        for (let k = i; k + 1 < path.length && k < i + 8; k++) {
          if (Math.abs(wrapAngle(Math.atan2(path[k + 1]!.y - path[k]!.y, path[k + 1]!.x - path[k]!.x) - v.angle)) < 0.2) {
            straight++;
          } else {
            break;
          }
        }
      }
      const hasFragile = v.cargo.some((o) => tr.specs.get(o.id)?.fragile);
      const safeBoost =
        allowBoost &&
        !slow &&
        !hasFragile &&
        (v.cargo.length === 0 || (v.cargo.length === 1 && Math.abs(st.sway) < 0.2)) &&
        straight >= 5 &&
        endD > 6 &&
        Math.abs(diff) < 0.15;

      advance({
        up: !slow || creep,
        down: slow && !creep && v.speedNow > (endD < 1.8 ? 0.2 : corner * 0.8),
        left: diff < -0.08,
        right: diff > 0.08,
        boost: safeBoost,
      });

      if (n % 60 === 59 && (i >= path.length || Math.abs(v.speedNow) < 0.05)) {
        const replanned = findPath(tr.world, v.tile.x, v.tile.y, tx, ty);
        if (replanned) {
          path = replanned;
          i = 0;
        }
      }
    }
    return { ok: false, reason: `Timed out navigating to (${tx},${ty})` };
  };

  for (let idx = 0; idx < input.steps.length; idx++) {
    if (!isLive()) break;
    const stepSpec = input.steps[idx]!;
    const tStart = st.t;

    if (stepSpec.action === 'pick') {
      const order = tr.world.orders[stepSpec.palletIndex];
      if (!order) {
        customFailReason = `Step ${idx}: invalid palletIndex ${stepSpec.palletIndex} (level has ${tr.world.orders.length} pallets).`;
        stepLog.push({ step: idx, action: 'pick', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      if (order.state !== 'open') {
        customFailReason = `Step ${idx}: pallet ${stepSpec.palletIndex} is already ${order.state}.`;
        stepLog.push({ step: idx, action: 'pick', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      if (v.cargo.length >= tr.level.stackMax) {
        customFailReason = `Step ${idx}: forks full (${v.cargo.length}/${tr.level.stackMax}); deliver before picking pallet ${stepSpec.palletIndex}.`;
        stepLog.push({ step: idx, action: 'pick', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      const nav = driveTo(order.slot.ax, order.slot.ay, {
        tight: true,
        allowBoost: stepSpec.boost ?? input.boost,
      });
      if (!nav.ok) {
        customFailReason = customFailReason ?? nav.reason ?? 'Navigation failed';
        stepLog.push({ step: idx, action: 'pick', ok: false, tStart, tEnd: st.t, note: nav.reason ?? 'Navigation failed' });
        break;
      }
      settle();
      if (Math.abs(v.speedNow) >= TRIAL_LIFT_SPEED) settle(16);
      const ev = pressInteract();
      const picked = v.cargo.includes(order) || (order.state as string) === 'picked';
      stepLog.push({
        step: idx,
        action: 'pick',
        ok: picked,
        tStart,
        tEnd: st.t,
        note: ev?.text ?? (picked ? `Picked pallet ${stepSpec.palletIndex}` : `Could not lift pallet ${stepSpec.palletIndex}`),
      });
      if (!picked && isLive()) {
        customFailReason = `Step ${idx}: failed to pick pallet ${stepSpec.palletIndex}.`;
        break;
      }
      continue;
    }

    if (stepSpec.action === 'drop') {
      const bayId = stepSpec.bay.toUpperCase();
      const approach = findBayApproach(tr.world, bayId, v.tile.x, v.tile.y);
      if (!approach) {
        customFailReason = `Step ${idx}: unknown or unreachable bay "${bayId}".`;
        stepLog.push({ step: idx, action: 'drop', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      const matchingCargo = v.cargo.filter((o) => o.bay === bayId && !o.putaway);
      if (matchingCargo.length === 0) {
        customFailReason = `Step ${idx}: no carried pallet is bound for bay ${bayId}.`;
        stepLog.push({ step: idx, action: 'drop', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      const nav = driveTo(approach.x, approach.y, {
        tight: false,
        allowBoost: stepSpec.boost ?? input.boost,
      });
      if (!nav.ok) {
        customFailReason = customFailReason ?? nav.reason ?? 'Navigation failed';
        stepLog.push({ step: idx, action: 'drop', ok: false, tStart, tEnd: st.t, note: nav.reason ?? 'Navigation failed' });
        break;
      }
      settle();
      let ev = pressInteract();
      if (ev?.kind === 'closed') {
        for (let k = 0; k < MAX_WINDOW_WAIT_TICKS && isLive(); k++) {
          const win = windowState(tr.level.windows, bayId, st.t);
          if (!win || win.open) break;
          advance(IDLE);
        }
        if (isLive()) {
          ev = pressInteract();
        }
      }
      const dropped = matchingCargo.every((o) => o.state === 'done');
      stepLog.push({
        step: idx,
        action: 'drop',
        ok: dropped,
        tStart,
        tEnd: st.t,
        note: ev?.text ?? (dropped ? `Delivered to bay ${bayId}` : `Drop at bay ${bayId} did not complete`),
      });
      if (!dropped && isLive()) {
        customFailReason = `Step ${idx}: drop at bay ${bayId} did not complete.`;
        break;
      }
      continue;
    }

    if (stepSpec.action === 'stow') {
      const order = tr.world.orders[stepSpec.palletIndex];
      if (!order || !order.putaway) {
        customFailReason = `Step ${idx}: pallet ${stepSpec.palletIndex} is not a putaway pallet.`;
        stepLog.push({ step: idx, action: 'stow', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      if (!v.cargo.includes(order)) {
        customFailReason = `Step ${idx}: pallet ${stepSpec.palletIndex} is not currently on the forks.`;
        stepLog.push({ step: idx, action: 'stow', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      const nav = driveTo(order.putaway.ax, order.putaway.ay, {
        tight: true,
        allowBoost: stepSpec.boost ?? input.boost,
      });
      if (!nav.ok) {
        customFailReason = customFailReason ?? nav.reason ?? 'Navigation failed';
        stepLog.push({ step: idx, action: 'stow', ok: false, tStart, tEnd: st.t, note: nav.reason ?? 'Navigation failed' });
        break;
      }
      settle();
      const ev = pressInteract();
      const stowed = !v.cargo.includes(order) && (order.state as string) === 'done';
      stepLog.push({
        step: idx,
        action: 'stow',
        ok: stowed,
        tStart,
        tEnd: st.t,
        note: ev?.text ?? (stowed ? `Stowed pallet ${stepSpec.palletIndex}` : `Stow failed`),
      });
      if (!stowed && isLive()) {
        customFailReason = `Step ${idx}: stow of pallet ${stepSpec.palletIndex} did not complete.`;
        break;
      }
      continue;
    }

    if (stepSpec.action === 'charge') {
      const bat = tr.level.battery;
      if (!bat || bat.chargers.length === 0) {
        customFailReason = `Step ${idx}: this level does not have battery chargers.`;
        stepLog.push({ step: idx, action: 'charge', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      let charger: Point | undefined;
      if (stepSpec.chargerIndex !== undefined) {
        charger = bat.chargers[stepSpec.chargerIndex];
      } else {
        let bestDist = Infinity;
        for (const c of bat.chargers) {
          const d = Math.hypot(c.x + 0.5 - v.px, c.y + 0.5 - v.py);
          if (d < bestDist) {
            bestDist = d;
            charger = c;
          }
        }
      }
      if (!charger) {
        customFailReason = `Step ${idx}: invalid chargerIndex ${stepSpec.chargerIndex}.`;
        stepLog.push({ step: idx, action: 'charge', ok: false, tStart, tEnd: st.t, note: customFailReason });
        break;
      }
      const nav = driveTo(charger.x, charger.y, { tight: true, allowBoost: false });
      if (!nav.ok) {
        customFailReason = customFailReason ?? nav.reason ?? 'Navigation to charger failed';
        stepLog.push({ step: idx, action: 'charge', ok: false, tStart, tEnd: st.t, note: nav.reason ?? 'Navigation failed' });
        break;
      }
      settle(16);
      const targetBattery = stepSpec.targetBattery ?? 99.5;
      for (let k = 0; k < MAX_CHARGE_TICKS && isLive(); k++) {
        if ((st.battery ?? 100) >= targetBattery) break;
        advanceRaw(IDLE);
      }
      const reached = (st.battery ?? 0) >= targetBattery - 0.5;
      stepLog.push({
        step: idx,
        action: 'charge',
        ok: reached,
        tStart,
        tEnd: st.t,
        note: `Battery at ${round1(st.battery ?? 0)}% on charger (${charger.x},${charger.y})`,
      });
      continue;
    }

    if (stepSpec.action === 'wait') {
      settle();
      if (st.status === 'ready') {
        st.status = 'running';
      }
      const ticks = Math.max(1, Math.round(stepSpec.seconds * 10));
      for (let k = 0; k < ticks && isLive(); k++) {
        advance(IDLE);
      }
      stepLog.push({
        step: idx,
        action: 'wait',
        ok: isLive() || st.status === 'won',
        tStart,
        tEnd: st.t,
        note: `Waited ${stepSpec.seconds}s (level clock ${st.t.toFixed(1)}s)`,
      });
    }
  }

  let failReason: string | null = null;
  if (st.status === 'failed') {
    const failedEv = [...st.events].reverse().find((e) => e.kind === 'failed' || e.kind === 'shatter');
    failReason = failedEv?.text ?? customFailReason ?? 'Level failed.';
  } else if (st.status !== 'won') {
    failReason =
      customFailReason ??
      (totalTicks >= MAX_SIM_TICKS
        ? `Simulation exceeded max duration (${TRIAL_GHOST_MAX_TIME}s).`
        : `Plan finished with ${st.delivered}/${st.total} pallets delivered.`);
  }

  return {
    levelId: level.id,
    rev: trialRev(level),
    cleared: st.status === 'won',
    failed: st.status === 'failed',
    status: st.status,
    failReason,
    time: round1(st.t),
    par: st.par,
    stars: st.stars,
    medal: st.medal,
    strikes: st.strikes,
    delivered: st.delivered,
    total: st.total,
    maxSway: round3(maxSway),
    batteryRemaining: st.battery !== null ? round1(st.battery) : null,
    ghostTrack: encodeGhost(recorder.track),
    stepLog,
    events: st.events.slice(-15),
  };
}
