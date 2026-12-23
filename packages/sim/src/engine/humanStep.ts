import {
  type DistrictKind,
  type DriverInput,
  type Hazard,
  MAX_HUMAN_STEP_DT,
  type Order,
  type Point,
  type Slot,
  TICK_MIN,
  type Vehicle,
  type World,
} from '../types.js';
import { chargerAt, dropTile, isBlocked, K_DRAIN, K_SPEED, kindAtTile, KINDS } from '../map.js';
import {
  diffOf,
  FARE_CHOICE_TIMEOUT_MIN,
  PRECISION_FROM_SPEED,
  PRECISION_TO_SPEED,
} from './constants.js';
import { emit } from './rng.js';
import {
  addPts,
  capacity,
  getCardModifiers,
  hasActiveGlassCannon,
  hasRuleCard,
  isManualHuman,
  manhattan,
  reservedAgainst,
  RULE_CARD_TITLES,
  vehicleReach,
} from './helpers.js';
import { chassisSpecOf } from './chassis.js';
import { bayWindowState, siteRulesOf } from './siteRules.js';
import { crisisChargerMul, crisisXdockBonus } from './crises.js';
import { activeCoopModifiers } from './coopWaves.js';
import { DAILY_EFFECTS, dailyModOf } from './daily.js';
import { drain, nextLeg } from './navigation.js';
import {
  carpoolable,
  evaluateRackLift,
  isRackSlot,
  RACK_LEVEL_FORK_TARGETS,
  requiresRackLift,
  stowable,
  xdockOpen,
} from './putaway.js';
import { cardsOnPrecisionStop } from './cards.js';
import { resetCombo, stampParLoaded, startBlitzClock } from './fare.js';
import { onCommanderIncident } from './commander.js';
import {
  BOOST_COLLISION_SPEED,
  BOOST_SPEED_MUL,
  COLLISION_SPEED,
  dropPalletOnCollision,
  incident,
  toppleTopPallet,
} from './incidents.js';
import { deliver, stow } from './aiStep.js';
import { chosenOrderOf, scoreOrdersFor } from './fareChoice.js';

/** Transient per-vehicle driving feel state (never serialized; keeps types.ts frozen). */
interface DrivingFeelState {
  slipVel: number;
  lastScrapeAt: number;
  driftCharge: number;
  driftSign: number;
  driftAccumYaw: number;
  driftCooldownUntil: number;
  hydroplaneUntil: number;
  hydroplaneHazardId: number | null;
  hydroplaneDropsAtStart: number;
  hydroplaneIncidentsAtStart: number;
  predictedHydroplaneIds: Set<number>;
  swayPeak: number;
  lastBumpAt: number;
}

const drivingFeelByVehicle = new WeakMap<Vehicle, DrivingFeelState>();

function feelStateOf(v: Vehicle): DrivingFeelState {
  let st = drivingFeelByVehicle.get(v);
  if (!st) {
    st = {
      slipVel: 0,
      lastScrapeAt: -Infinity,
      driftCharge: 0,
      driftSign: 0,
      driftAccumYaw: 0,
      driftCooldownUntil: -Infinity,
      hydroplaneUntil: -Infinity,
      hydroplaneHazardId: null,
      hydroplaneDropsAtStart: 0,
      hydroplaneIncidentsAtStart: 0,
      predictedHydroplaneIds: new Set<number>(),
      swayPeak: 0,
      lastBumpAt: -Infinity,
    };
    drivingFeelByVehicle.set(v, st);
  }
  return st;
}

/** Read transient rear-steer lateral slip velocity (used by client prediction reconciliation). */
export function getVehicleSlipVel(v: Vehicle): number {
  return drivingFeelByVehicle.get(v)?.slipVel ?? 0;
}

/** Restore transient rear-steer lateral slip velocity (used when rewinding to an ack pose). */
export function setVehicleSlipVel(v: Vehicle, slipVel: number): void {
  const clean = Number.isFinite(slipVel) ? slipVel : 0;
  const st = drivingFeelByVehicle.get(v);
  if (!st && clean === 0) return;
  feelStateOf(v).slipVel = clean;
}

/** Read transient corner-exit drift charge (`0..1`). */
export function getVehicleDriftCharge(v: Vehicle): number {
  return drivingFeelByVehicle.get(v)?.driftCharge ?? 0;
}

/** True while `v` is actively hydroplaning from a recent spill hit. */
export function isVehicleHydroplaning(w: Pick<World, 't'>, v: Vehicle): boolean;
export function isVehicleHydroplaning(v: Vehicle, nowT?: number): boolean;
export function isVehicleHydroplaning(
  wOrV: Pick<World, 't'> | Vehicle,
  maybeVOrT?: Vehicle | number,
): boolean {
  if ('t' in wOrV && typeof wOrV.t === 'number') {
    const v = maybeVOrT as Vehicle | undefined;
    if (!v) return false;
    const st = drivingFeelByVehicle.get(v);
    return Boolean(st && Number.isFinite(st.hydroplaneUntil) && wOrV.t < st.hydroplaneUntil);
  }
  const st = drivingFeelByVehicle.get(wOrV as Vehicle);
  if (!st || !Number.isFinite(st.hydroplaneUntil)) return false;
  return typeof maybeVOrT === 'number' ? maybeVOrT < st.hydroplaneUntil : true;
}

/** Clear client-predicted hydroplane state when an authoritative ack confirms the vehicle stopped cleanly. */
export function clearVehicleHydroplaneIfStopped(v: Vehicle): void {
  const st = drivingFeelByVehicle.get(v);
  if (!st) return;
  st.hydroplaneUntil = -Infinity;
  st.hydroplaneHazardId = null;
}

/**
 * Trigger recoverable spill hydroplaning for a manual human vehicle instead of an instant freeze:
 * retains 78% speed, injects lateral slip & mild yaw/sway kicks, increments skid counts, and emits `'hydroplane'`.
 * When `predictOnly` is true, mirrors only the physics impulse/window for client prediction parity.
 */
export function triggerHydroplane(w: World, v: Vehicle, h: Hazard, predictOnly = false): void {
  if (isTrialVehicle(v)) return;
  const feel = feelStateOf(v);
  const side =
    Math.abs(feel.slipVel) > 0.05
      ? Math.sign(feel.slipVel)
      : (h.id + v.tile.x + v.tile.y) % 2 === 0
        ? 1
        : -1;
  feel.hydroplaneUntil = w.t + 1.2;
  feel.hydroplaneHazardId = h.id;
  feel.hydroplaneDropsAtStart = v.palletDrops ?? 0;
  feel.hydroplaneIncidentsAtStart = v.incidents ?? 0;
  feel.driftCharge = 0;
  feel.driftSign = 0;
  feel.driftAccumYaw = 0;
  v.speedNow = v.speedNow * 0.78;
  feel.slipVel = side * 1.45;
  v.angle = wrapAngleRad(v.angle + side * 0.14);
  if (v.cargo.length > 0) {
    v.swayVel = (v.swayVel ?? 0) + side * 0.65;
  }
  if (predictOnly) {
    feel.predictedHydroplaneIds.add(h.id);
    if (feel.predictedHydroplaneIds.size > 32) {
      for (const id of feel.predictedHydroplaneIds) {
        if (!w.spills.some((sp) => sp.id === id)) feel.predictedHydroplaneIds.delete(id);
      }
    }
    return;
  }
  v.skids = (v.skids ?? 0) + 1;
  w.totals.skids = (w.totals.skids ?? 0) + 1;
  emit(
    w,
    'hydroplane',
    `${v.driver || v.id} hit a spill and is hydroplaning — steer smooth to recover!`,
    { kind: 'hydroplane', vid: v.id, hazardId: h.id, x: v.tile.x, y: v.tile.y },
  );
}

/** Floor Trials run their own sway & wall physics in `trials.ts`; preserve bit-for-bit replay. */
function isTrialVehicle(v: Vehicle): boolean {
  return v.ownerClientId === 'trial';
}

function wrapAngleRad(a: number): number {
  const twoPi = Math.PI * 2;
  return ((((a + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
}

/** Near-miss "Thread the Needle" tuning constants. */
export const NEAR_MISS_DIST = 1.15;
export const NEAR_MISS_MIN_SPEED = 3.2;
export const NEAR_MISS_COOLDOWN_MIN = 2.5;
export const NEAR_MISS_BATTERY_BONUS = 4;
export const NEAR_MISS_SURGE_MIN = 0.5;

/** Live multi-pallet stack sway constants (arcade-forgiving: cruise never topples). */
export const LIVE_SWAY_CAP = 1.0;
export const FRAGILE_LIVE_SWAY_CAP = 0.65;
export const SLIPSTREAM_DIST = 2.5;
export const SLIPSTREAM_BASE_SPEED_MUL = 1.06;
export const SLIPSTREAM_SPEED_MUL = 1.18;
export const DRIFT_BOOST_MIN_CHARGE = 0.45;
/** Minimum sustained single-direction corner yaw (rad, ~45°) required to earn an Apex Kick. */
export const DRIFT_BOOST_MIN_YAW_RAD = 0.78;
/** Minimum cooldown (game-min ≈ real seconds) between Apex Kick corner-exit surges. */
export const DRIFT_BOOST_COOLDOWN_MIN = 2.8;

/**
 * Stack sway weight factor (bottom → top):
 * - Heavy pallet on bottom steadies stack (`×0.8`)
 * - Heavy pallet stacked above a lighter pallet destabilizes stack (`×1.5`)
 */
export function cargoWeightSwayFactor(cargo: readonly Order[]): number {
  if (!cargo.length) return 1.0;
  let factor = cargo[0]?.trait === 'heavy' ? 0.8 : 1.0;
  let hasLightBelow = cargo[0]?.trait !== 'heavy';
  for (let i = 1; i < cargo.length; i++) {
    const isHeavy = cargo[i]?.trait === 'heavy';
    if (isHeavy && hasLightBelow) factor *= 1.5;
    if (!isHeavy) hasLightBelow = true;
  }
  return factor;
}

/** Acceleration multiplier for carrying heavy cargo (mild sluggishness). */
export function cargoHeavyAccelMul(cargo: readonly Order[]): number {
  let heavyCount = 0;
  for (const o of cargo) if (o.trait === 'heavy') heavyCount++;
  if (heavyCount >= 2) return 0.82;
  if (heavyCount === 1) return 0.9;
  return 1.0;
}

/** True when `v` is drafting within `SLIPSTREAM_DIST` (2.5 tiles) behind another moving truck. */
export function isDraftingBehindTruck(w: World, v: Vehicle): boolean {
  const fx = Math.cos(v.angle);
  const fy = Math.sin(v.angle);
  for (const u of w.vehicles) {
    if (u === v || u.id === v.id) continue;
    const moving = Math.abs(u.speedNow ?? 0) > 0.25 || Boolean(u.moveTo);
    if (!moving) continue;
    const dx = u.px - v.px;
    const dy = u.py - v.py;
    const d = Math.hypot(dx, dy);
    if (d <= 0.5 || d > SLIPSTREAM_DIST) continue;
    // Target truck must lie ahead in our forward cone and travel in roughly the same direction.
    const aheadDot = (dx * fx + dy * fy) / d;
    if (aheadDot < 0.55) continue;
    if (Math.cos(u.angle - v.angle) < 0.5) continue;
    return true;
  }
  return false;
}

function stepLiveStackSway(
  w: World,
  v: Vehicle,
  dt: number,
  yawRate: number,
  diffSpeed: number,
  scrapeJolt = 0,
  predictOnly = false,
): void {
  const feel = isTrialVehicle(v) ? null : feelStateOf(v);
  const glassCannon = hasActiveGlassCannon(w, v);
  const hasFragile = v.cargo.some((o) => o.trait === 'fragile') || glassCannon;
  const active = v.cargo.length >= 2 || (v.cargo.length >= 1 && hasFragile);
  if (!active) {
    v.sway = 0;
    v.swayVel = 0;
    v.swayWarn = 0;
    if (feel) feel.swayPeak = 0;
    return;
  }

  const limit = hasFragile ? FRAGILE_LIVE_SWAY_CAP : LIVE_SWAY_CAP;
  const rawBaseGain = v.cargo.length >= 3 ? 0.095 : v.cargo.length === 2 ? 0.07 : 0.055;
  const forkHeightMul = v.fork > 0.35 ? 1 + (v.fork - 0.35) * 0.45 : 1;
  const baseGain = rawBaseGain * forkHeightMul;
  const weightMul = cargoWeightSwayFactor(v.cargo);
  const absSpeed = Math.abs(v.speedNow);
  const cruiseSpeed = 3.15 * diffSpeed * 1.15;
  const effSpeed =
    absSpeed <= cruiseSpeed
      ? absSpeed * 0.45
      : cruiseSpeed * 0.45 + (absSpeed - cruiseSpeed) * 2.1;

  const targetLean = -baseGain * weightMul * effSpeed * yawRate;
  const K = 38.44; // omega^2 (omega = 6.2)
  const DAMP = 7.6;
  const alpha = DAMP * 0.5;
  const omegaD = Math.sqrt(K - alpha * alpha);
  const x0 = (v.sway ?? 0) - targetLean;
  const v0 = (v.swayVel ?? 0) + scrapeJolt;
  const decay = Math.exp(-alpha * dt);
  const cosD = Math.cos(omegaD * dt);
  const sinD = Math.sin(omegaD * dt);
  const B = (v0 + alpha * x0) / omegaD;
  let sway = targetLean + decay * (x0 * cosD + B * sinD);
  let swayVel = decay * ((B * omegaD - alpha * x0) * cosD - (x0 * omegaD + alpha * B) * sinD);

  let toppled = false;
  if (Math.abs(sway) >= limit) {
    toppled = true;
    const leanSign = Math.sign(sway) || 1;
    if (feel) feel.swayPeak = 0;
    if (predictOnly) {
      // Client prediction never mutates cargo/orders/incidents; server acks/deltas are authoritative.
      sway = leanSign * limit;
      swayVel = 0;
    } else {
      toppleTopPallet(w, v, leanSign);
      sway *= 0.25;
      swayVel = 0;
    }
  }

  if (Math.abs(sway) < 1e-4 && Math.abs(swayVel) < 1e-4 && Math.abs(targetLean) < 1e-4) {
    sway = 0;
    swayVel = 0;
  }
  const postHasFragile = v.cargo.some((o) => o.trait === 'fragile') || hasActiveGlassCannon(w, v);
  const postActive = v.cargo.length >= 2 || (v.cargo.length >= 1 && postHasFragile);
  const postLimit = postHasFragile ? FRAGILE_LIVE_SWAY_CAP : LIVE_SWAY_CAP;
  v.sway = postActive ? Math.round(sway * 10000) / 10000 : 0;
  v.swayVel = postActive ? Math.round(swayVel * 10000) / 10000 : 0;
  v.swayWarn = postActive ? Math.max(0, Math.min(1, Math.abs(sway) / postLimit)) : 0;

  if (feel) {
    if (!postActive || toppled) {
      feel.swayPeak = 0;
    } else {
      feel.swayPeak = Math.max(feel.swayPeak, v.swayWarn);
      if (feel.swayPeak >= 0.78 && v.swayWarn <= 0.25) {
        feel.swayPeak = 0;
        if (!predictOnly) {
          v.battery = Math.min(100, v.battery + 2);
          emit(
            w,
            'stack_save',
            `${v.driver || v.id} steadied a wobbling load — STACK SAVED! (+2% battery)`,
            { kind: 'stack_save', vid: v.id, x: v.tile.x, y: v.tile.y },
          );
        }
      }
    }
  }
}

function checkNearMissBoost(w: World, v: Vehicle): void {
  if (Math.abs(v.speedNow) <= NEAR_MISS_MIN_SPEED) return;
  const cooldowns = (v.nearMissCooldowns ??= {});
  let triggered = false;
  for (const u of w.vehicles) {
    if (u === v || u.id === v.id) continue;
    const otherMoving = Math.abs(u.speedNow ?? 0) > 0.25 || Boolean(u.moveTo);
    if (!otherMoving) continue;
    const d = Math.hypot(v.px - u.px, v.py - u.py);
    if (d > NEAR_MISS_DIST) continue;
    if ((cooldowns[u.id] ?? -Infinity) > w.t) continue;
    cooldowns[u.id] = Math.round((w.t + NEAR_MISS_COOLDOWN_MIN) * 100) / 100;
    v.battery = Math.min(100, v.battery + NEAR_MISS_BATTERY_BONUS);
    v.liftBoostUntil = Math.max(
      v.liftBoostUntil ?? 0,
      Math.round((w.t + NEAR_MISS_SURGE_MIN) * 100) / 100,
    );
    v.nearMissStreak = (v.nearMissStreak ?? 0) + 1;
    emit(
      w,
      'near_miss_boost',
      `${v.driver || v.id} threaded the needle past ${u.id}! +${NEAR_MISS_BATTERY_BONUS}% battery & speed surge (×${v.nearMissStreak}).`,
      {
        kind: 'near_miss_boost',
        vid: v.id,
        otherId: u.id,
        streak: v.nearMissStreak,
        x: v.tile.x,
        y: v.tile.y,
      },
    );
    triggered = true;
    break;
  }
  if (triggered && Object.keys(cooldowns).length > 16) {
    for (const [k, until] of Object.entries(cooldowns)) {
      if (until <= w.t) delete cooldowns[k];
    }
  }
}

export interface StepHumanOptions {
  /**
   * Client-side speculative prediction mode: integrates pose, rear-steer slip, and stack sway
   * identically to the server, while suppressing server-authoritative side effects (pallet topples,
   * near-miss boosts, collision pallet drops, incidents, and event emissions).
   */
  predictOnly?: boolean;
}

// ---------- Human driving (shared between server tick and client prediction) ----------
/**
 * Supports both:
 * - `stepHuman(w, v, input, dt, occ?, opts?)` (M1 shared prediction signature)
 * - `stepHuman(w, v, dt, occ?)` (Mock v4 signature using `v.input`)
 */
export function stepHuman(
  w: World,
  v: Vehicle,
  inputOrDt: DriverInput | number,
  dtOrOcc?: number | Map<string, Vehicle>,
  maybeOcc?: Map<string, Vehicle>,
  opts?: StepHumanOptions,
): void {
  let inp: DriverInput;
  let dt: number;
  let occ: Map<string, Vehicle> | undefined;
  const predictOnly = Boolean(opts?.predictOnly);

  if (typeof inputOrDt === 'number') {
    inp = v.input;
    dt = inputOrDt;
    occ = dtOrOcc as Map<string, Vehicle> | undefined;
  } else {
    inp = inputOrDt;
    v.input = {
      ...v.input,
      ...inp,
      moveAngle: inp.moveAngle ?? null,
    };
    inp = v.input;
    dt = typeof dtOrOcc === 'number' ? dtOrOcc : TICK_MIN;
    occ = maybeOcc;
  }

  if (dt <= 0) return;
  if (dt > MAX_HUMAN_STEP_DT + 1e-9) {
    let left = dt;
    while (left > 1e-9) {
      const step = Math.min(MAX_HUMAN_STEP_DT, left);
      stepHumanSingle(w, v, inp, step, occ, predictOnly);
      left -= step;
    }
    return;
  }
  stepHumanSingle(w, v, inp, dt, occ, predictOnly);
}

/**
 * Steps a human vehicle over a server tick `dt`, draining any sub-tick input slices
 * queued in `v.inputQueue` in exact chronological order before applying `v.input` for
 * the remainder of the tick.
 */
export function stepHumanTick(
  w: World,
  v: Vehicle,
  dt = TICK_MIN,
  occ?: Map<string, Vehicle>,
): void {
  const latestInput: DriverInput = { ...v.input };
  let rem = dt;
  if (v.inputQueue && v.inputQueue.length > 0) {
    while (v.inputQueue.length > 0 && rem > 1e-6) {
      const head = v.inputQueue[0]!;
      if (head.dt <= rem + 1e-6) {
        const stepDt = Math.min(rem, head.dt);
        v.inputQueue.shift();
        if (stepDt > 1e-6) {
          stepHuman(w, v, head.input, stepDt, occ);
          rem -= stepDt;
        }
      } else {
        head.dt -= rem;
        stepHuman(w, v, head.input, rem, occ);
        rem = 0;
      }
    }
  }
  if (rem > 1e-6) {
    stepHuman(w, v, latestInput, rem, occ);
    const hasActiveInput = Boolean(
      latestInput.up ||
        latestInput.down ||
        latestInput.left ||
        latestInput.right ||
        latestInput.boost ||
        (typeof latestInput.moveAngle === 'number' && Number.isFinite(latestInput.moveAngle)),
    );
    v.inputCarriedDt = hasActiveInput ? Math.min(TICK_MIN, rem) : 0;
  } else {
    v.inputCarriedDt = 0;
  }
  v.input = latestInput;
}

/** A client-timed stream with no slice for this long (game-min) is stepped by the server tick. */
export const STREAM_STALE_DT = 0.25;

/** Cap on server-advanced time owed back by a resuming client-timed stream. */
const STREAM_MAX_DEBT_DT = 0.5;

/**
 * Client-timed input stream: applies one client-measured slice (`input` held for `dt`
 * game-minutes) to a manually driven human vehicle immediately, then makes `next` the held
 * input. The client predicts with the exact same slices, so the authoritative pose acked
 * after this call is reproducible on the client (no re-timing against server ticks, which
 * was the source of per-tap heading disagreements and visible left-right correction wobble).
 * Time the server already advanced on its own while the stream was stale is deducted.
 * Returns the game-minutes actually simulated.
 */
export function applyClientInputSlice(
  w: World,
  v: Vehicle,
  input: DriverInput,
  dt: number,
  next: DriverInput,
): number {
  v.clientTimed = true;
  v.streamIdleDt = 0;
  v.inputQueue = [];
  v.inputCarriedDt = 0;
  let apply = Number.isFinite(dt) ? Math.max(0, dt) : 0;
  const debt = v.streamDebtDt ?? 0;
  if (debt > 0) {
    // A zero-dt idle→active boundary (fresh keypress after settling at rest) closes the idle gap;
    // never carry leftover coasting debt forward into the next turn/drive slice.
    if (!anyInputHeld(input) && apply <= 1e-6 && anyInputHeld(next)) {
      v.streamDebtDt = 0;
    } else {
      const paid = Math.min(debt, apply);
      v.streamDebtDt = debt - paid;
      apply -= paid;
    }
  }
  const frozen =
    w.phase === 'break' || w.phase === 'resuming' || v.runFinished || v.wheelPaused || !isManualHuman(v);
  if (frozen) {
    if (v.runFinished || v.wheelPaused) v.speedNow = 0;
    apply = 0;
  }
  if (apply > 1e-6) stepHuman(w, v, input, apply);
  v.input = { ...next, moveAngle: next.moveAngle ?? null };
  return apply;
}

/**
 * Tick-side handling for client-timed vehicles: idle while slices keep arriving; once the
 * stream goes stale (lag spike, backgrounded tab) keep the vehicle moving with its last input
 * and record the advanced time as debt so the resuming stream does not double-apply it.
 */
export function stepClientTimedTick(w: World, v: Vehicle, dt: number, occ?: Map<string, Vehicle>): void {
  const idle = (v.streamIdleDt ?? 0) + dt;
  v.streamIdleDt = idle;
  if (idle < STREAM_STALE_DT + 1e-9) return;
  const activeBefore = v.speedNow !== 0 || anyInputHeld(v.input);
  stepHumanTick(w, v, dt, occ);
  const activeAfter = v.speedNow !== 0 || anyInputHeld(v.input);
  if (activeBefore && activeAfter) {
    v.streamDebtDt = Math.min(STREAM_MAX_DEBT_DT, (v.streamDebtDt ?? 0) + dt);
  } else {
    // Once a coasting vehicle comes to rest with no keys held, clear stale debt so it cannot
    // steal turning/driving time from the player's next keypress.
    v.streamDebtDt = 0;
  }
}

function anyInputHeld(i: DriverInput): boolean {
  return Boolean(
    i.up || i.down || i.left || i.right || i.boost ||
      (typeof i.moveAngle === 'number' && Number.isFinite(i.moveAngle)),
  );
}

function stepHumanSingle(
  w: World,
  v: Vehicle,
  inp: DriverInput,
  dt: number,
  occ?: Map<string, Vehicle>,
  predictOnly = false,
): void {
  v.fork += (v.forkTarget - v.fork) * Math.min(1, dt * 7);
  const trialMode = isTrialVehicle(v);
  const feel = trialMode ? null : feelStateOf(v);
  if (v.runFinished) {
    v.speedNow = 0;
    if (feel) {
      feel.slipVel = 0;
      feel.driftCharge = 0;
      feel.driftSign = 0;
      feel.driftAccumYaw = 0;
      feel.hydroplaneUntil = -Infinity;
      feel.hydroplaneHazardId = null;
      feel.swayPeak = 0;
    }
    return;
  }
  if (w.t < v.stunnedUntil) {
    v.speedNow = 0;
    if (feel) {
      feel.slipVel = 0;
      feel.driftCharge = 0;
      feel.driftSign = 0;
      feel.driftAccumYaw = 0;
      feel.hydroplaneUntil = -Infinity;
      feel.hydroplaneHazardId = null;
      feel.swayPeak = 0;
    }
    return;
  }

  // Check hydroplane completion / clean recovery ("NICE SAVE!").
  if (feel && Number.isFinite(feel.hydroplaneUntil) && w.t >= feel.hydroplaneUntil) {
    const cleanSave =
      (v.palletDrops ?? 0) <= feel.hydroplaneDropsAtStart &&
      (v.incidents ?? 0) <= feel.hydroplaneIncidentsAtStart;
    feel.hydroplaneUntil = -Infinity;
    feel.hydroplaneHazardId = null;
    if (!predictOnly && cleanSave) {
      v.battery = Math.min(100, v.battery + 2);
      emit(
        w,
        'hydroplane_save',
        `${v.driver || v.id} recovered cleanly from a hydroplane — NICE SAVE! (+2% battery)`,
        { kind: 'hydroplane_save', vid: v.id, x: v.tile.x, y: v.tile.y },
      );
    }
  }
  const hydroplaning = Boolean(feel && Number.isFinite(feel.hydroplaneUntil) && w.t < feel.hydroplaneUntil);

  const hasMoveAngle = typeof inp.moveAngle === 'number' && Number.isFinite(inp.moveAngle);
  if (inp.up || inp.down || inp.left || inp.right || hasMoveAngle) {
    startBlitzClock(w, v);
  }

  const diffSpeed = diffOf(w).speed ?? 1;
  const mods = getCardModifiers(w, v);
  const chassis = trialMode ? chassisSpecOf('counterbalance') : chassisSpecOf(v);
  const siteRules = trialMode ? siteRulesOf('den-1') : siteRulesOf(w);
  const isBoosting = Boolean(inp.boost) && v.battery > 0;
  const drafting = !trialMode && v.speedNow > 0.5 && isDraftingBehindTruck(w, v);
  const slipstreamActive =
    drafting && hasRuleCard(w, v, RULE_CARD_TITLES.slipstream, 'activeOrDone');
  const draftSpeedMul = drafting
    ? SLIPSTREAM_BASE_SPEED_MUL * (slipstreamActive ? SLIPSTREAM_SPEED_MUL : 1)
    : 1;
  const liftSpeedMul =
    v.liftBoostUntil && w.t < v.liftBoostUntil
      ? 1.2
      : v.liftScrapeUntil && w.t < v.liftScrapeUntil
        ? 0.55
        : 1;
  const liftAccMul = v.liftBoostUntil && w.t < v.liftBoostUntil ? 1.35 : 1;
  const dailySpeedMul = dailyModOf(v) === 'heavy_load' ? DAILY_EFFECTS.heavy_load.speedMul : 1;
  const heavyAccMul = trialMode ? 1 : cargoHeavyAccelMul(v.cargo);
  const speedMul =
    mods.speedMul *
    chassis.speedMul *
    siteRules.speedMul *
    draftSpeedMul *
    diffSpeed *
    (isBoosting ? BOOST_SPEED_MUL * chassis.boostMul : 1) *
    liftSpeedMul *
    dailySpeedMul;
  const batFactor = v.battery <= 0 ? 0.55 : v.battery < 10 ? 0.72 : 1;
  const maxF =
    3.15 *
    speedMul *
    batFactor *
    K_SPEED[kindAtTile(w.map, v.tile.x, v.tile.y)];
  const maxR = 1.35 * speedMul * batFactor;
  const accF =
    (isBoosting ? 13 : 7.5) *
    diffSpeed *
    liftAccMul *
    heavyAccMul *
    draftSpeedMul;
  const hydroGripMul = hydroplaning ? 0.55 : 1;
  const brakeDecel = (isBoosting ? 14 : 9.5) * diffSpeed * siteRules.brakeDecelMul * hydroGripMul;
  const coastRate = 4 * siteRules.coastDragMul * hydroGripMul;

  const prevAngle = v.angle;
  const speedBefore = v.speedNow;
  const steer = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
  if (hasMoveAngle) {
    const targetAngle = inp.moveAngle as number;
    const twoPi = Math.PI * 2;
    const rawDiff = ((((targetAngle - v.angle + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
    const maxTurn = 9.0 * chassis.turnMul * dt;
    if (Math.abs(rawDiff) <= maxTurn) {
      v.angle = targetAngle;
    } else {
      // Deterministic tie-break near the ±π reversal seam so 3/4-decimal moveAngle/ack rounding
      // never flips turn direction between client prediction and server slices.
      const turnDir = Math.abs(Math.abs(rawDiff) - Math.PI) < 0.02 ? 1 : Math.sign(rawDiff);
      v.angle = ((((v.angle + turnDir * maxTurn + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
    }
    const remDiff = ((((targetAngle - v.angle + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
    if (v.speedNow < 0) v.speedNow = 0;
    if (Math.abs(remDiff) > Math.PI / 2 && v.speedNow > 0) {
      if (speedBefore > 0) v.brakeFrom = Math.max(v.brakeFrom ?? 0, speedBefore);
      v.speedNow = Math.max(0, v.speedNow - brakeDecel * dt);
      v.braking = v.speedNow > 0;
    } else {
      v.brakeFrom = null;
      v.braking = false;
      v.speedNow = Math.min(maxF, v.speedNow + accF * dt);
      if (v.speedNow > maxF) v.speedNow = Math.max(maxF, v.speedNow - 11 * diffSpeed * dt);
    }
  } else {
    if (inp.up) v.speedNow = Math.min(maxF, v.speedNow + accF * dt);
    else if (inp.down) v.speedNow = Math.max(-maxR, v.speedNow - brakeDecel * dt);
    else {
      v.speedNow *= Math.max(0, 1 - coastRate * dt);
      if (Math.abs(v.speedNow) < 0.03) v.speedNow = 0;
    }
    if (v.speedNow > maxF) v.speedNow = Math.max(maxF, v.speedNow - 11 * diffSpeed * dt);
    if (inp.up) v.brakeFrom = null;
    else if (inp.down && speedBefore > 0) v.brakeFrom = Math.max(v.brakeFrom ?? 0, speedBefore);
    v.braking = inp.down && v.speedNow > 0;
    if (steer) {
      const revSign = v.speedNow < -1e-4 || (inp.down && !inp.up && v.speedNow <= 0) ? -1 : 1;
      const driftTurnMul = feel && v.braking && Math.abs(feel.slipVel) > 0.2 ? 1.12 : 1;
      const turnRate = (Math.abs(v.speedNow) > 0.05 ? 3.2 : 2.0) * chassis.turnMul * driftTurnMul;
      v.angle += steer * dt * turnRate * revSign;
    } else if (Math.abs(v.speedNow) > 0.1) {
      // Gentle cardinal lane-assist only when inside a narrow 1-tile walled rack corridor,
      // and only toward the corridor's own open axis (never snapping into the side walls).
      const inVerticalAisle =
        isBlocked(w, v.tile.x - 1, v.tile.y) && isBlocked(w, v.tile.x + 1, v.tile.y);
      const inHorizontalAisle =
        isBlocked(w, v.tile.x, v.tile.y - 1) && isBlocked(w, v.tile.x, v.tile.y + 1);
      if (inVerticalAisle || inHorizontalAisle) {
        const halfPi = Math.PI / 2;
        const nearestCardinal = Math.round(v.angle / halfPi) * halfPi;
        const alignsWithCorridor =
          (inVerticalAisle && Math.abs(Math.sin(nearestCardinal)) > 0.5) ||
          (inHorizontalAisle && Math.abs(Math.cos(nearestCardinal)) > 0.5);
        const angDiff = nearestCardinal - v.angle;
        const assistTol = chassis.narrowAisleAssist ? 0.28 : 0.18;
        const assistRate = chassis.narrowAisleAssist ? 3.2 : 2.2;
        if (alignsWithCorridor && Math.abs(angDiff) > 1e-4 && Math.abs(angDiff) <= assistTol) {
          const pull = Math.min(Math.abs(angDiff), assistRate * dt);
          v.angle += Math.sign(angDiff) * pull;
        }
      }
    }
  }
  // Regenerative braking: hard braking from high speed trickles battery back cleanly.
  if (!trialMode && !predictOnly && v.braking && speedBefore > 2.2 && !hydroplaning) {
    v.battery = Math.min(100, v.battery + 0.7 * dt);
  }
  const yawRate = Math.max(-4.5, Math.min(4.5, wrapAngleRad(v.angle - prevAngle) / dt));
  // Rear-steer lateral slip (tail-swing on hard cornering or drift-braking into corners).
  // Exact exponential integration keeps 60 Hz client prediction and 20 Hz server slices in lockstep.
  if (feel) {
    const hydroSlipMul = hydroplaning ? 1.45 : 1;
    if (Math.abs(v.speedNow) > 1.8 && Math.abs(yawRate) > 0.5) {
      const slipDrive =
        -Math.sign(yawRate) *
        Math.min(1.6, (Math.abs(v.speedNow) - 1.5) * Math.abs(yawRate) * 0.14) *
        (v.braking ? 1.45 : 1.0) *
        siteRules.slipMul *
        hydroSlipMul;
      feel.slipVel += (slipDrive - feel.slipVel) * (1 - Math.exp(-8 * dt));
    } else {
      const decayRate = hydroplaning ? 3.2 : 10;
      feel.slipVel *= Math.exp(-decayRate * dt);
      if (Math.abs(feel.slipVel) < 0.015) feel.slipVel = 0;
    }
  }
  // Precision stop (Crazy Stop card): brake hard from top speed to a near-stop.
  if (v.brakeFrom != null && v.speedNow < PRECISION_TO_SPEED * diffSpeed) {
    if (v.brakeFrom > PRECISION_FROM_SPEED * diffSpeed) {
      v.precisionArmed = { x: v.px, y: v.py, t: w.t };
    }
    v.brakeFrom = null;
  }
  if (inp.up || inp.down || hasMoveAngle) v.humanCharging = false;
  const onCharger = chargerAt(w.map, v.tile.x, v.tile.y) >= 0;
  if (onCharger && v.speedNow === 0 && !inp.up && !inp.down && !hasMoveAngle && v.battery < 100) {
    v.humanCharging = true;
  }
  if (v.humanCharging) {
    if (onCharger && v.speedNow === 0) {
      const chargeRate =
        (15 + (mods.chargeBonus ?? 0)) *
        chassis.chargeMul *
        crisisChargerMul(w) *
        activeCoopModifiers(w).chargerMul;
      v.battery = Math.min(100, v.battery + chargeRate * dt);
      v.runCharged = true;
      if (v.battery >= 100) v.humanCharging = false;
    } else {
      v.humanCharging = false;
    }
  }
  if (v.speedNow === 0) {
    if (feel) {
      feel.slipVel = 0;
      feel.driftCharge = Math.max(0, feel.driftCharge - dt * 1.8);
      if (feel.driftCharge === 0) {
        feel.driftSign = 0;
        feel.driftAccumYaw = 0;
      }
    }
    if (!trialMode) stepLiveStackSway(w, v, dt, 0, diffSpeed, 0, predictOnly);
    return;
  }
  const cosA = Math.cos(v.angle);
  const sinA = Math.sin(v.angle);
  let nx = v.px + cosA * v.speedNow * dt;
  let ny = v.py + sinA * v.speedNow * dt;
  if (feel && Math.abs(feel.slipVel) > 0.015) {
    const slipNx = nx - sinA * feel.slipVel * dt;
    const slipNy = ny + cosA * feel.slipVel * dt;
    if (!isBlocked(w, Math.floor(slipNx), Math.floor(slipNy))) {
      nx = slipNx;
      ny = slipNy;
    } else {
      feel.slipVel *= 0.4;
    }
  }
  const dir = Math.sign(v.speedNow);
  let ftx = Math.floor(nx + cosA * 0.32 * dir);
  let fty = Math.floor(ny + sinA * 0.32 * dir);
  let scrapeJolt = 0;
  const atBoostRisk = Boolean(inp.boost) || Math.abs(v.speedNow) > BOOST_COLLISION_SPEED * diffSpeed;
  if (isBlocked(w, ftx, fty) || isBlocked(w, Math.floor(nx), Math.floor(ny))) {
    let slid = false;
    if (!atBoostRisk) {
      const curTx = Math.floor(v.px);
      const curTy = Math.floor(v.py);
      const fracX = v.px - curTx;
      const fracY = v.py - curTy;
      const slideStep = Math.abs(v.speedNow) * 0.9 * dt;

      // Corner funneling: only when aligned with the doorway axis (>= ~0.85, within ~31° of cardinal)
      // and the outer edge of the nose grazes a rack/wall corner (within 0.32 tiles of the open doorway edge).
      const CORNER_GRAZE_EDGE = 0.32;
      const MIN_SLIDE_TANGENT = 0.85;
      if (Math.abs(sinA) >= MIN_SLIDE_TANGENT) {
        const targetY = isBlocked(w, ftx, fty) ? fty : Math.floor(ny);
        const candTx =
          fracX >= 1 - CORNER_GRAZE_EDGE
            ? curTx + 1
            : fracX <= CORNER_GRAZE_EDGE
              ? curTx - 1
              : null;
        if (candTx !== null) {
          const distToCenter = Math.abs(candTx + 0.5 - v.px);
          const signX = Math.sign(candTx + 0.5 - v.px);
          if (
            distToCenter <= 0.5 + CORNER_GRAZE_EDGE + 1e-6 &&
            signX * cosA * dir >= -0.05 &&
            !isBlocked(w, candTx, targetY) &&
            !isBlocked(w, candTx, curTy)
          ) {
            const candidateNx = v.px + signX * Math.min(distToCenter, slideStep);
            const candidateFtx = Math.floor(candidateNx);
            if (!isBlocked(w, candidateFtx, curTy)) {
              nx = candidateNx;
              ny = v.py;
              ftx = candidateFtx;
              fty = curTy;
              slid = true;
            }
          }
        }
      } else if (Math.abs(cosA) >= MIN_SLIDE_TANGENT) {
        const targetX = isBlocked(w, ftx, fty) ? ftx : Math.floor(nx);
        const candTy =
          fracY >= 1 - CORNER_GRAZE_EDGE
            ? curTy + 1
            : fracY <= CORNER_GRAZE_EDGE
              ? curTy - 1
              : null;
        if (candTy !== null) {
          const distToCenter = Math.abs(candTy + 0.5 - v.py);
          const signY = Math.sign(candTy + 0.5 - v.py);
          if (
            distToCenter <= 0.5 + CORNER_GRAZE_EDGE + 1e-6 &&
            signY * sinA * dir >= -0.05 &&
            !isBlocked(w, targetX, candTy) &&
            !isBlocked(w, curTx, candTy)
          ) {
            const candidateNy = v.py + signY * Math.min(distToCenter, slideStep);
            const candidateFty = Math.floor(candidateNy);
            if (!isBlocked(w, curTx, candidateFty)) {
              nx = v.px;
              ny = candidateNy;
              ftx = curTx;
              fty = candidateFty;
              slid = true;
            }
          }
        }
      }

      if (!slid) {
        // Wall sliding: only slide tangentially on genuine shallow wall grazes (>= 0.85, within ~31°
        // of parallel to the wall) so diagonal (e.g. screen-up -3π/4) or head-on impacts stop cleanly.
        const nxX = v.px + cosA * v.speedNow * dt;
        const nyX = v.py;
        const ftxX = Math.floor(nxX + cosA * 0.32 * dir);
        const ftyX = Math.floor(nyX);
        const canX =
          Math.abs(cosA) >= MIN_SLIDE_TANGENT &&
          !isBlocked(w, ftxX, ftyX) &&
          !isBlocked(w, Math.floor(nxX), Math.floor(nyX));

        const nxY = v.px;
        const nyY = v.py + sinA * v.speedNow * dt;
        const ftxY = Math.floor(nxY);
        const ftyY = Math.floor(nyY + sinA * 0.32 * dir);
        const canY =
          Math.abs(sinA) >= MIN_SLIDE_TANGENT &&
          !isBlocked(w, ftxY, ftyY) &&
          !isBlocked(w, Math.floor(nxY), Math.floor(nyY));

        if (canX && (!canY || Math.abs(cosA) >= Math.abs(sinA))) {
          const centerDy = ftyX + 0.5 - nyX;
          let slideY = nyX;
          if (sinA * dir > 0) {
            const limitY = ftyX + 1 - sinA * 0.32 * dir - 1e-4;
            slideY = Math.max(nyX, Math.min(ny, limitY));
          } else if (sinA * dir < 0) {
            const limitY = ftyX - sinA * 0.32 * dir + 1e-4;
            slideY = Math.min(nyX, Math.max(ny, limitY));
          }
          if (centerDy * sinA * dir >= 0) {
            slideY += centerDy * Math.min(1, dt * 6);
          }
          nx = nxX;
          ny = slideY;
          ftx = ftxX;
          fty = ftyX;
          slid = true;
        } else if (canY) {
          const centerDx = ftxY + 0.5 - nxY;
          let slideX = nxY;
          if (cosA * dir > 0) {
            const limitX = ftxY + 1 - cosA * 0.32 * dir - 1e-4;
            slideX = Math.max(nxY, Math.min(nx, limitX));
          } else if (cosA * dir < 0) {
            const limitX = ftxY - cosA * 0.32 * dir + 1e-4;
            slideX = Math.min(nxY, Math.max(nx, limitX));
          }
          if (centerDx * cosA * dir >= 0) {
            slideX += centerDx * Math.min(1, dt * 6);
          }
          nx = slideX;
          ny = nyY;
          ftx = ftxY;
          fty = ftyY;
          slid = true;
        }
      }
    } else if (!trialMode) {
      // Glancing wall-scrape forgiveness while boosting: grazing a wall/rack nearly parallel
      // scrubs speed and sparks a `'scrape'` event WITHOUT dropping cargo or nuking combo.
      const maxNormal = chassis.scrapeShield ? 0.62 : 0.5;
      const minParallel = Math.sqrt(1 - maxNormal * maxNormal);
      const scrubMul = chassis.scrapeShield ? 0.72 : 0.58;
      const nxX = v.px + cosA * v.speedNow * scrubMul * dt;
      const nyX = v.py;
      const ftxX = Math.floor(nxX + cosA * 0.32 * dir);
      const ftyX = Math.floor(nyX);
      const canScrapeX =
        Math.abs(cosA) >= minParallel &&
        Math.abs(sinA) <= maxNormal &&
        !isBlocked(w, ftxX, ftyX) &&
        !isBlocked(w, Math.floor(nxX), Math.floor(nyX));

      const nxY = v.px;
      const nyY = v.py + sinA * v.speedNow * scrubMul * dt;
      const ftxY = Math.floor(nxY);
      const ftyY = Math.floor(nyY + sinA * 0.32 * dir);
      const canScrapeY =
        Math.abs(sinA) >= minParallel &&
        Math.abs(cosA) <= maxNormal &&
        !isBlocked(w, ftxY, ftyY) &&
        !isBlocked(w, Math.floor(nxY), Math.floor(nyY));

      if (canScrapeX && (!canScrapeY || Math.abs(cosA) >= Math.abs(sinA))) {
        nx = nxX;
        ny = nyX;
        ftx = ftxX;
        fty = ftyX;
        v.speedNow *= scrubMul;
        scrapeJolt = (sinA >= 0 ? -1 : 1) * (chassis.scrapeShield ? 0.1 : 0.16);
        slid = true;
      } else if (canScrapeY) {
        nx = nxY;
        ny = nyY;
        ftx = ftxY;
        fty = ftyY;
        v.speedNow *= scrubMul;
        scrapeJolt = (cosA >= 0 ? 1 : -1) * (chassis.scrapeShield ? 0.1 : 0.16);
        slid = true;
      }

      if (!predictOnly && slid && feel && w.t - feel.lastScrapeAt >= 0.8) {
        feel.lastScrapeAt = w.t;
        emit(
          w,
          'scrape',
          `${v.driver || v.id} glanced off the racking — load held${chassis.scrapeShield ? ' (scrape shield)' : ''}!`,
          { kind: 'scrape', vid: v.id, x: v.tile.x, y: v.tile.y, shield: chassis.scrapeShield },
        );
      }
    }
    if (!slid) {
      if (hydroplaning && feel) {
        feel.hydroplaneUntil = -Infinity;
        feel.hydroplaneHazardId = null;
        feel.driftCharge = 0;
        feel.driftSign = 0;
        feel.driftAccumYaw = 0;
        feel.swayPeak = 0;
        if (!predictOnly) {
          if (atBoostRisk && v.cargo.length > 0) {
            dropPalletOnCollision(w, v, 'an obstacle');
          }
          addPts(v, -5);
          resetCombo(w, v, 'skid');
          if (v.isCommanderSquad && v.commanderId) {
            onCommanderIncident(w, v);
          }
          v.stunnedUntil = Math.max(v.stunnedUntil, w.t + 2.0);
          emit(
            w,
            'hazard',
            `${v.driver || v.id} skidded into an obstacle while hydroplaning (-5 pts).`,
            { vid: v.id, x: v.tile.x, y: v.tile.y },
          );
        }
        feel.slipVel = 0;
        v.brakeFrom = null;
        v.speedNow = 0;
        return;
      }
      if (!predictOnly && atBoostRisk) {
        if (v.cargo.length > 0) {
          dropPalletOnCollision(w, v, 'an obstacle');
        }
        v.stunnedUntil = Math.max(v.stunnedUntil, w.t + 2.0);
      }
      if (feel) {
        feel.slipVel = 0;
        feel.driftCharge = 0;
        feel.driftSign = 0;
        feel.driftAccumYaw = 0;
        feel.swayPeak = 0;
      }
      v.brakeFrom = null; // stopping against a wall is not a Crazy Stop
      if (
        !trialMode &&
        !atBoostRisk &&
        feel &&
        Math.abs(v.speedNow) > 1.35 &&
        w.t - feel.lastBumpAt >= 0.65
      ) {
        const impactSpeed = v.speedNow;
        v.speedNow = -Math.sign(impactSpeed) * Math.min(0.85, Math.abs(impactSpeed) * 0.26);
        feel.lastBumpAt = w.t;
        if (!predictOnly) {
          const intensity = Math.round(Math.min(1, Math.abs(impactSpeed) / 3.5) * 100) / 100;
          emit(
            w,
            'bump',
            `${v.driver || v.id} bounced off the rubber bumper.`,
            { kind: 'bump', vid: v.id, intensity, x: v.tile.x, y: v.tile.y },
          );
        }
        return;
      }
      v.speedNow = 0;
      return;
    }
  } else if (!atBoostRisk && steer === 0 && !hasMoveAngle) {
    // Only inside a true 1-tile corridor walled on BOTH sides, when already closely aligned
    // with the corridor axis, gently keep the forklift centered without sliding in open lanes.
    const cTx = Math.floor(nx);
    const cTy = Math.floor(ny);
    const centerRate = chassis.narrowAisleAssist ? 4.5 : 3;
    if (
      Math.abs(sinA) > 0.98 &&
      isBlocked(w, cTx - 1, cTy) &&
      isBlocked(w, cTx + 1, cTy)
    ) {
      nx += (cTx + 0.5 - nx) * Math.min(1, dt * centerRate);
      ftx = Math.floor(nx + cosA * 0.32 * dir);
    } else if (
      Math.abs(cosA) > 0.98 &&
      isBlocked(w, cTx, cTy - 1) &&
      isBlocked(w, cTx, cTy + 1)
    ) {
      ny += (cTy + 0.5 - ny) * Math.min(1, dt * centerRate);
      fty = Math.floor(ny + sinA * 0.32 * dir);
    }
  }
  const ntx = Math.floor(nx);
  const nty = Math.floor(ny);
  const isCandidateBlocking = (u: Vehicle | undefined): u is Vehicle => {
    if (!u || u === v || u.id === v.id) return false;
    const curDist = Math.hypot(v.px - u.px, v.py - u.py);
    const nextDist = Math.hypot(nx - u.px, ny - u.py);
    if (nextDist > curDist + 1e-6 && (ftx !== u.tile.x || fty !== u.tile.y)) {
      return false;
    }
    return true;
  };
  let other: Vehicle | undefined;
  if (occ) {
    const oFront = occ.get(`${ftx},${fty}`);
    const oCenter = occ.get(`${ntx},${nty}`);
    if (isCandidateBlocking(oFront)) other = oFront;
    else if (isCandidateBlocking(oCenter)) other = oCenter;
  }
  if (!other) {
    for (const u of w.vehicles) {
      if (!isCandidateBlocking(u)) continue;
      const ufx = isManualHuman(u) ? Math.floor(u.px + Math.cos(u.angle) * 0.4) : -1;
      const ufy = isManualHuman(u) ? Math.floor(u.py + Math.sin(u.angle) * 0.4) : -1;
      if (
        (u.tile.x === ftx && u.tile.y === fty) ||
        (u.tile.x === ntx && u.tile.y === nty) ||
        (u.moveTo &&
          ((u.moveTo.x === ftx && u.moveTo.y === fty) ||
            (u.moveTo.x === ntx && u.moveTo.y === nty))) ||
        (isManualHuman(u) && ((ufx === ftx && ufy === fty) || (ufx === ntx && ufy === nty))) ||
        Math.hypot(u.px - nx, u.py - ny) < 0.65
      ) {
        other = u;
        break;
      }
    }
  }
  if (other) {
    if (feel && hydroplaning) {
      feel.hydroplaneUntil = -Infinity;
      feel.hydroplaneHazardId = null;
    }
    const isCrash = atBoostRisk || Math.abs(v.speedNow) > COLLISION_SPEED;
    if (!predictOnly && isCrash) {
      incident(w, v, other, ftx, fty, atBoostRisk);
    }
    if (feel) {
      feel.slipVel = 0;
      feel.driftCharge = 0;
      feel.driftSign = 0;
      feel.driftAccumYaw = 0;
      feel.swayPeak = 0;
    }
    if (
      !isCrash &&
      !trialMode &&
      feel &&
      Math.abs(v.speedNow) > 0.35 &&
      w.t - feel.lastBumpAt >= 0.65
    ) {
      const impactSpeed = v.speedNow;
      v.speedNow = -impactSpeed * 0.2;
      feel.lastBumpAt = w.t;
      if (!predictOnly) {
        const intensity = Math.round(Math.min(1, Math.abs(impactSpeed) / 3.5) * 100) / 100;
        emit(
          w,
          'bump',
          `${v.driver || v.id} bumped bumpers with ${other.id}.`,
          { kind: 'bump', vid: v.id, otherId: other.id, intensity, x: v.tile.x, y: v.tile.y },
        );
      }
      return;
    }
    v.speedNow = 0;
    return;
  }
  const s = Math.abs(v.speedNow);
  if (occ) {
    // Free every key this vehicle held before the move (old tile + front probe) so other
    // vehicles stepping later this tick don't collide with a ghost.
    for (const [k, u] of occ) if (u === v) occ.delete(k);
  }
  v.px = nx;
  v.py = ny;
  v.tile = { x: ntx, y: nty };
  if (occ) {
    occ.set(`${ntx},${nty}`, v);
    const fx = Math.floor(v.px + Math.cos(v.angle) * 0.4);
    const fy = Math.floor(v.py + Math.sin(v.angle) * 0.4);
    if (!occ.has(`${fx},${fy}`)) occ.set(`${fx},${fy}`, v);
  }
  if (!trialMode) {
    // Mirror spill hydroplane impulse on client prediction so client/server grip stays aligned
    // over the 1.2-min slippery window without mutating skids or emitting server events.
    if (predictOnly && feel && !hydroplaning && s > 1.2 && w.spills.length > 0) {
      const spillHere = w.spills.find(
        (h) => h.x === ntx && h.y === nty && h.until > w.t,
      );
      if (
        spillHere &&
        !v.hzSeen.has(spillHere.id) &&
        !feel.predictedHydroplaneIds.has(spillHere.id)
      ) {
        triggerHydroplane(w, v, spillHere, true);
      }
    }

    // Corner-Exit Drift Surge ("Apex Kick"): requires a genuine sustained turn (>= 45°),
    // clean straight exit (never snap counter-steer chains), and respects a 2.8s cooldown.
    if (feel) {
      const scraping = scrapeJolt !== 0 || Boolean(v.liftScrapeUntil && w.t < v.liftScrapeUntil);
      const onCooldown = w.t < feel.driftCooldownUntil;
      if (hydroplaning || scraping || onCooldown) {
        feel.driftCharge = 0;
        feel.driftSign = 0;
        feel.driftAccumYaw = 0;
      } else {
        const straightening = Math.abs(yawRate) < 0.65;
        const snappedOpposite =
          feel.driftSign !== 0 && Math.abs(yawRate) >= 0.65 && Math.sign(yawRate) === -feel.driftSign;
        if (snappedOpposite) {
          // Slalom direction-flip clears accumulated drift and prevents immediate reverse-chain charging.
          feel.driftCharge = 0;
          feel.driftSign = 0;
          feel.driftAccumYaw = 0;
          feel.driftCooldownUntil = Math.max(feel.driftCooldownUntil, w.t + 0.6);
        } else if (
          feel.driftCharge >= DRIFT_BOOST_MIN_CHARGE &&
          feel.driftAccumYaw >= DRIFT_BOOST_MIN_YAW_RAD &&
          feel.driftSign !== 0 &&
          straightening &&
          s > 1.0
        ) {
          const charge = Math.min(1, feel.driftCharge);
          feel.driftCharge = 0;
          feel.driftSign = 0;
          feel.driftAccumYaw = 0;
          feel.driftCooldownUntil = Math.round((w.t + DRIFT_BOOST_COOLDOWN_MIN) * 100) / 100;
          if (!predictOnly) {
            const surgeDur = 0.35 + 0.2 * charge;
            v.liftBoostUntil = Math.max(
              v.liftBoostUntil ?? 0,
              Math.round((w.t + surgeDur) * 100) / 100,
            );
            emit(
              w,
              'drift_boost',
              `${v.driver || v.id} nailed an Apex Kick! (corner-exit torque surge)`,
              {
                kind: 'drift_boost',
                vid: v.id,
                charge: Math.round(charge * 1000) / 1000,
                x: v.tile.x,
                y: v.tile.y,
              },
            );
          }
        } else if (s > 1.8 && Math.abs(feel.slipVel) > 0.35 && Math.abs(yawRate) >= 0.7) {
          const chassisDriftMul =
            chassis.id === 'reach' ? 1.15 : chassis.id === 'speedster' ? 1.1 : 1.0;
          const turnSign = Math.sign(yawRate);
          feel.driftSign = turnSign;
          feel.driftCharge = Math.min(1, feel.driftCharge + (dt / 0.75) * chassisDriftMul);
          feel.driftAccumYaw += Math.abs(yawRate) * dt;
        } else {
          feel.driftCharge = Math.max(0, feel.driftCharge - dt * 1.4);
          if (feel.driftCharge === 0) {
            feel.driftSign = 0;
            feel.driftAccumYaw = 0;
          }
        }
      }
    }
    if (!predictOnly) checkNearMissBoost(w, v);
    stepLiveStackSway(w, v, dt, yawRate, diffSpeed, scrapeJolt, predictOnly);
  }
  const kDrain = K_DRAIN[kindAtTile(w.map, v.tile.x, v.tile.y)];
  const baseDrain = s * dt * 0.032 * kDrain;
  const boostDrain =
    isBoosting && !slipstreamActive ? dt * 1.15 * kDrain * (mods.drainMul ?? 1) : 0;
  drain(w, v, baseDrain + boostDrain);
}

const dist2 = (v: Vehicle, tx: number, ty: number): number =>
  Math.hypot(v.px - (tx + 0.5), v.py - (ty + 0.5));

export function interactAt(w: World, v: Vehicle) {
  const reach = vehicleReach(w, v);
  let bay: World['map']['bays'][number] | null = null;
  let bd = 1e9;
  for (const b of w.map.bays) {
    for (const t of b.tiles) {
      if (Math.abs(v.px - (t.x + 0.5)) > reach || Math.abs(v.py - (t.y + 0.5)) > reach) continue;
      const d = dist2(v, t.x, t.y);
      if (d < bd) {
        bd = d;
        bay = b;
      }
    }
  }
  const bayHit = bd <= reach && !!bay;
  const stowHere = bayHit ? [] : stowable(v, reach);
  let ci = -1;
  let cd = 1e9;
  if (!bayHit && !stowHere.length) {
    for (let i = 0; i < w.map.chargers.length; i++) {
      const c = w.map.chargers[i];
      if (Math.abs(v.px - (c.x + 0.5)) > 1.0 || Math.abs(v.py - (c.y + 0.5)) > 1.0) continue;
      const d = dist2(v, c.x, c.y);
      if (d < cd) {
        cd = d;
        ci = i;
      }
    }
  }
  let order: Order | null = null;
  let od = 1e9;
  if (!bayHit && !stowHere.length && !(cd <= 1.0 && ci >= 0)) {
    for (const o of w.orders) {
      if (o.state === 'picked' || o.state === 'done') continue;
      if (Math.abs(v.px - (o.slot.ax + 0.5)) > reach || Math.abs(v.py - (o.slot.ay + 0.5)) > reach) continue;
      const d = dist2(v, o.slot.ax, o.slot.ay);
      if (d > reach || d >= od) continue;
      if (reservedAgainst(w, o, v)) continue;
      if (v.isBot && o.claimant && o.claimant !== v.id) {
        const owner = w.vehicles.find((x) => x.id === o.claimant);
        if (owner && isManualHuman(owner) && !owner.isBot) continue;
      }
      od = d;
      order = o;
    }
  }
  const hit =
    bayHit && bay
      ? ({ kind: 'drop' as const, bay })
      : stowHere.length
        ? ({ kind: 'stow' as const, orders: stowHere })
        : cd <= 1.0 && ci >= 0
          ? ({ kind: 'charge' as const, charger: ci })
          : od <= reach && order
            ? ({ kind: 'pick' as const, order })
            : null;
  return { hit, bay, bd, ci, cd, order, od };
}

/** Max game-min between the precision stop and the pick/drop that cashes it in. */
export const PRECISION_WINDOW_MIN = 2.0;

/**
 * Cash in an armed precision stop on a successful pick/drop: the stop point must be
 * inside the reach ring of one of `targets` and within PRECISION_WINDOW_MIN.
 */
function isPrecisionStopArmed(w: World, v: Vehicle, targets: Point[]): boolean {
  const a = v.precisionArmed;
  if (!a) return false;
  if (typeof a.until === 'number' && Array.isArray(a.tiles)) {
    return a.until >= w.t && targets.some((target) => a.tiles!.some((t) => t.x === target.x && t.y === target.y));
  }
  if (typeof a.t === 'number' && typeof a.x === 'number' && typeof a.y === 'number') {
    if (w.t - a.t > PRECISION_WINDOW_MIN) return false;
    const reach = vehicleReach(w, v);
    return targets.some((t) => Math.hypot(a.x! - (t.x + 0.5), a.y! - (t.y + 0.5)) <= reach);
  }
  return false;
}

function resolveRackDistrict(w: World, o: Order, slot: Slot | null | undefined): DistrictKind {
  const rawZone = (o as { zone?: string }).zone ?? slot?.zone;
  if (rawZone && rawZone in KINDS) return rawZone as DistrictKind;
  if (slot) {
    const rack = w.map.racks.find((r) => r.id === slot.rackId);
    if (rack) return rack.kind;
    if (w.map.zoneKind[slot.zone]) return w.map.zoneKind[slot.zone]!;
  }
  return 'ambient';
}

/**
 * Cash in an armed precision stop on a successful pick/drop: the stop point must be
 * inside the reach ring of one of `targets` and within PRECISION_WINDOW_MIN.
 */
function consumePrecisionStop(w: World, v: Vehicle, targets: Point[]): void {
  const inRing = isPrecisionStopArmed(w, v, targets);
  v.precisionArmed = null;
  if (!inRing) return;
  emit(w, 'precision_stop', `${v.driver || v.id} nailed a Crazy Stop!`, { vid: v.id });
  cardsOnPrecisionStop(w, v);
}

export function humanInteract(
  w: World,
  vid: string,
  opts?: { forkHeight?: number },
): boolean {
  const v = w.vehicles.find((x) => x.id === vid && x.human);
  if (!v || v.runFinished || v.wheelPaused || w.t < v.stunnedUntil) return false;
  const hint = (text: string) => emit(w, 'hint', text, { vid: v.id });
  const near = interactAt(w, v);
  // 0% battery (limp mode): you can still drop / cross-dock, stow and press E on a
  // charger; only new pickups (and the "too far" guide) are refused.
  if (v.battery <= 0) {
    const k = near.hit?.kind;
    if (k !== 'drop' && k !== 'stow' && k !== 'charge') {
      hint('Battery empty: limp to a charger and press E to charge. You can still drop or stow your load.');
      return false;
    }
  }
  startBlitzClock(w, v);
  const bay = near.hit && near.hit.kind === 'drop' ? near.hit.bay : null;
  if (bay) {
    if (!v.cargo.length) {
      hint('Nothing on the forks to drop.');
      return false;
    }
    const bayState = w.bays.find((b) => b.id === bay.id);
    if (bayState && w.t < bayState.departUntil) {
      hint('Trailer is away. Wait for the next one to dock.');
      return false;
    }
    const win = bayWindowState(w, bay.id);
    if (win && !win.open) {
      hint(`${win.label || 'Airlock'} at bay ${bay.id} is cycling — opens in ${Math.ceil(win.left)}s.`);
      return false;
    }
    if (!deliver(w, v, bay.id)) {
      const closed = v.cargo.find((o) => o.putaway && o.xdockBay === bay.id && !xdockOpen(w, o));
      if (closed) {
        hint(`Cross-dock window closed. Stow #${closed.id} at rack ${closed.putaway!.rackId}.`);
        return false;
      }
      const dests = [
        ...new Set(
          v.cargo.map((o) =>
            o.putaway
              ? xdockOpen(w, o)
                ? `rack ${o.putaway.rackId} (or cross-dock bay ${o.xdockBay})`
                : `rack ${o.putaway.rackId}`
              : o.bay,
          ),
        ),
      ];
      hint(`Wrong bay. Your load goes to ${dests.join(', ')}.`);
      return false;
    }
    v.fork = 0.55;
    v.forkTarget = 0.15;
    consumePrecisionStop(w, v, bay.tiles);
    return true;
  }
  if (near.hit && near.hit.kind === 'stow') {
    const done = near.hit.orders;
    const primary = done[0];
    const targetSlot = primary?.putaway;
    const targetLevel = (targetSlot?.level ?? 0) as 0 | 1 | 2;
    const targetFork = isRackSlot(targetSlot) ? RACK_LEVEL_FORK_TARGETS[targetLevel] : 0.15;
    const accessTiles = done.map((o) => ({ x: o.putaway!.ax, y: o.putaway!.ay }));
    const hadPrecisionStop = isPrecisionStopArmed(w, v, accessTiles);
    const n = stow(w, v, done);
    if (n) {
      if (
        primary &&
        opts?.forkHeight !== undefined &&
        Number.isFinite(opts.forkHeight) &&
        requiresRackLift(primary, 'stow') &&
        !w.rackLiftMinigameKillSwitch
      ) {
        const district = resolveRackDistrict(w, primary, targetSlot);
        const liftEval = evaluateRackLift(opts.forkHeight, targetLevel, {
          forkLiftMul: getCardModifiers(w, v).forkLiftMul ?? 1,
          district,
          chassis: v.chassis,
        });
        v.fork = Math.max(0.05, Math.min(0.98, opts.forkHeight));
        v.forkTarget = 0.3;
        if (liftEval.grade === 'perfect') {
          const bonus = hadPrecisionStop ? liftEval.bonusDelta + 5 : liftEval.bonusDelta;
          // Flat into points (sampleValue carries it into the value series once).
          addPts(v, bonus);
          v.liftBoostUntil = w.t + 0.6;
          v.liftScrapeUntil = undefined;
          const callout = hadPrecisionStop
            ? `Slide & Snatch L${targetLevel + 1}! +$${bonus} · `
            : `Perfect Lift L${targetLevel + 1}! +$${bonus} · `;
          hint(`${callout}Stowed inbound #${primary.id} at rack ${primary.putaway!.rackId}.`);
        } else if (liftEval.grade === 'scrape') {
          const penalty = Math.abs(liftEval.bonusDelta);
          addPts(v, -penalty);
          v.liftScrapeUntil = w.t + 0.45;
          v.liftBoostUntil = undefined;
          hint(
            `Rack Scrape L${targetLevel + 1} (-$${penalty}) · Stowed inbound #${primary.id} at rack ${primary.putaway!.rackId}.`,
          );
        } else {
          v.fork = targetFork;
          v.forkTarget = 0.3;
        }
      } else {
        v.fork = 0.95;
        v.forkTarget = 0.15;
      }
      consumePrecisionStop(w, v, accessTiles);
      return true;
    }
    return false;
  }
  if (near.hit && near.hit.kind === 'charge') {
    v.humanCharging = true;
    v.speedNow = 0;
    const c = w.map.chargers[near.hit.charger];
    v.px = c.x + 0.5;
    v.py = c.y + 0.5;
    v.tile = { x: c.x, y: c.y };
    hint('Charging. Any throttle input stops it.');
    return true;
  }
  const o = near.hit && near.hit.kind === 'pick' ? near.hit.order : null;
  if (o) {
    const cap = capacity(v, w);
    if (v.cargo.length >= cap) {
      hint(`Forks are full (${cap} pallet${cap === 1 ? '' : 's'} max).`);
      return false;
    }
    if (o.claimant && o.claimant !== v.id) {
      const owner = w.vehicles.find((q) => q.id === o.claimant);
      if (owner) {
        owner.orders = owner.orders.filter((q) => q !== o);
        nextLeg(w, owner);
      }
      emit(w, 'poach', `You took #${o.id} from ${o.claimant} (${owner ? owner.strategy : '?'})`, {
        vid: v.id,
      });
    }
    if (!v.orders.includes(o)) v.orders.push(o);
    // Picking something else releases chosen orders bound for other bays (same-bay ones stay as a Carpool).
    v.orders = v.orders.filter((q) => {
      if (q === o || v.cargo.includes(q) || q.claimant !== v.id || q.state !== 'claimed') return true;
      if (carpoolable(q, o) && v.cargo.length + 1 < cap) return true;
      q.claimant = null;
      q.state = 'open';
      return false;
    });
    v.fareOffer = null;
    o.claimant = v.id;
    o.state = 'picked';
    o.pickedAt = w.t;
    stampParLoaded(w, o);
    v.cargo.push(o);
    // Magnet Forks rule-bender: auto-claim nearest open same-bay Carpool pallet when a fork slot is free.
    let magnetCallout = '';
    if (
      !o.putaway &&
      v.cargo.length < cap &&
      hasRuleCard(w, v, RULE_CARD_TITLES.magnetForks, 'activeOrDone')
    ) {
      const hasClaimedCarpool = v.orders.some(
        (q) => !v.cargo.includes(q) && q.state === 'claimed' && q.claimant === v.id && carpoolable(q, o),
      );
      if (!hasClaimedCarpool) {
        let bestMate: Order | null = null;
        let bestDist = Infinity;
        for (const cand of w.orders) {
          if (cand === o || cand.state !== 'open' || cand.claimant) continue;
          if (v.cargo.includes(cand) || reservedAgainst(w, cand, v)) continue;
          if (!carpoolable(cand, o)) continue;
          const d = manhattan(v.tile.x, v.tile.y, cand.slot.ax, cand.slot.ay);
          if (d < bestDist) {
            bestDist = d;
            bestMate = cand;
          }
        }
        if (bestMate) {
          bestMate.state = 'claimed';
          bestMate.claimant = v.id;
          bestMate.chosenAt = w.t;
          if (!v.orders.includes(bestMate)) v.orders.push(bestMate);
          magnetCallout = ` Magnet Forks locked Carpool #${bestMate.id} (${bestDist} tiles).`;
        }
      }
    }
    const targetSlot = o.slot;
    const targetLevel = (targetSlot?.level ?? 0) as 0 | 1 | 2;
    const targetFork = isRackSlot(targetSlot) ? RACK_LEVEL_FORK_TARGETS[targetLevel] : 0.15;
    const hadPrecisionStop = isPrecisionStopArmed(w, v, [{ x: targetSlot.ax, y: targetSlot.ay }]);
    let liftCallout = '';
    if (
      opts?.forkHeight !== undefined &&
      Number.isFinite(opts.forkHeight) &&
      requiresRackLift(o, 'pick') &&
      !w.rackLiftMinigameKillSwitch
    ) {
      const district = resolveRackDistrict(w, o, targetSlot);
      const liftEval = evaluateRackLift(opts.forkHeight, targetLevel, {
        forkLiftMul: getCardModifiers(w, v).forkLiftMul ?? 1,
        district,
        chassis: v.chassis,
      });
      v.fork = Math.max(0.05, Math.min(0.98, opts.forkHeight));
      v.forkTarget = 0.3;
      if (liftEval.grade === 'perfect') {
        const bonus = hadPrecisionStop ? liftEval.bonusDelta + 5 : liftEval.bonusDelta;
        // Flat into points; the pallet's value is never touched (no ×rating×combo, no
        // carry-over to a rival who delivers it).
        addPts(v, bonus);
        v.liftBoostUntil = w.t + 0.6;
        v.liftScrapeUntil = undefined;
        liftCallout = hadPrecisionStop
          ? `Slide & Snatch L${targetLevel + 1}! +$${bonus} · `
          : `Perfect Lift L${targetLevel + 1}! +$${bonus} · `;
      } else if (liftEval.grade === 'scrape') {
        const penalty = Math.abs(liftEval.bonusDelta);
        addPts(v, -penalty);
        v.liftScrapeUntil = w.t + 0.45;
        v.liftBoostUntil = undefined;
        liftCallout = `Rack Scrape L${targetLevel + 1} (-$${penalty}) · `;
      } else {
        v.fork = targetFork;
        v.forkTarget = 0.3;
      }
    } else {
      v.fork = 0.95;
      v.forkTarget = 0.3;
    }
    consumePrecisionStop(w, v, [{ x: o.slot.ax, y: o.slot.ay }]);
    const xBonus = crisisXdockBonus(w) + activeCoopModifiers(w).xdockBonus;
    hint(
      `${liftCallout}${
        o.putaway
          ? `Picked inbound #${o.id} → stow at rack ${o.putaway.rackId} (${o.value} pts)${
              xdockOpen(w, o)
                ? `, or cross-dock to bay ${o.xdockBay} in ${Math.max(0, Math.round((o.xdockDue ?? w.t) - w.t))} min for +${xBonus}`
                : ''
            }.`
          : `Picked #${o.id} → bay ${o.bay}${o.p0 ? ' (P0)' : ''}. Due in ${Math.max(0, Math.round(o.due - w.t))} min.`
      }${magnetCallout}`,
    );
    return true;
  }
  if (v.isBot) return false;
  const g = guide(w, v);
  if (g && g.kind !== 'wait' && g.x != null && g.y != null) {
    const d = Math.hypot(v.px - (g.x + 0.5), v.py - (g.y + 0.5));
    hint(
      `Too far: ${g.kind === 'pick' ? 'the pickup' : g.kind === 'drop' ? (g.order?.putaway ? `rack ${g.order.putaway.rackId}` : `bay ${g.order?.bay}`) : 'the charger'} is ${d.toFixed(1)} tiles away. Get within ${vehicleReach(w, v).toFixed(1)} tiles of the glowing ring, then press E.`,
    );
    return false;
  }
  hint('Nothing in range. Open pickups appear as amber rings once you have free forks.');
  return false;
}

export function guide(w: World, v: Vehicle | null | undefined) {
  if (!v) return null;
  if (v.battery < 20 && !v.cargo.length) {
    const taken = new Set(
      w.vehicles.filter((x) => x !== v && x.chargerIdx >= 0).map((x) => x.chargerIdx),
    );
    let best: Point | null = null;
    let bd = 1e9;
    w.map.chargers.forEach((c, i) => {
      if (taken.has(i)) return;
      const d = manhattan(v.tile.x, v.tile.y, c.x, c.y);
      if (d < bd) {
        bd = d;
        best = c;
      }
    });
    if (best) {
      const nh = interactAt(w, v).hit;
      const ready = !!nh && nh.kind === 'charge';
      return {
        kind: 'charge' as const,
        x: (best as Point).x,
        y: (best as Point).y,
        text: ready
          ? 'On a charger: press E to charge'
          : 'Battery low: park on a charger, press E',
        inRange: ready,
      };
    }
  }
  const chooser = isManualHuman(v) && !v.isBot;
  const chosen = chooser ? chosenOrderOf(w, v) : null;
  // Carpool: a chosen same-bay order while carrying one pallet is picked before the drop.
  if (v.cargo.length && !(chosen && v.cargo.length < capacity(v, w))) {
    const o = v.cargo[0];
    if (o.putaway) {
      const nh = interactAt(w, v).hit;
      const open = xdockOpen(w, o);
      const xbay = open ? w.map.bays.find((b) => b.id === o.xdockBay) : undefined;
      const xt = xbay ? dropTile(w, xbay, v.tile.x, v.tile.y) : null;
      const left = open ? Math.max(0, Math.ceil((o.xdockDue ?? w.t) - w.t)) : 0;
      const atRack = !!nh && nh.kind === 'stow' && nh.orders.includes(o);
      const atXdock = !!nh && nh.kind === 'drop' && !!xbay && nh.bay.id === xbay.id;
      const xBonus = crisisXdockBonus(w) + activeCoopModifiers(w).xdockBonus;
      const xText = xbay ? ` Or cross-dock to bay ${xbay.id} for +${xBonus} (${left}s left).` : '';
      return {
        kind: 'drop' as const,
        stow: true,
        x: o.putaway.ax,
        y: o.putaway.ay,
        alt: xt ? { x: xt.x, y: xt.y, bay: xbay!.id, left } : null,
        text: atXdock
          ? `In range of bay ${xbay!.id}: press E to cross-dock (+${xBonus})`
          : atRack
            ? `In range of rack ${o.putaway.rackId}: press E to stow`
            : `Stow inbound #${o.id} at rack ${o.putaway.rackId}, then press E.${xText}`,
        order: o,
        inRange: atRack || atXdock,
      };
    }
    const bay = w.map.bays.find((b) => b.id === o.bay) || w.map.bays[0];
    const dt = dropTile(w, bay, v.tile.x, v.tile.y);
    const nh = interactAt(w, v).hit;
    const ready = !!nh && nh.kind === 'drop' && nh.bay.id === bay.id;
    return {
      kind: 'drop' as const,
      x: dt.x,
      y: dt.y,
      text: ready
        ? `In range of bay ${bay.id}: press E to deliver`
        : `Deliver to bay ${bay.id}, then press E`,
      order: o,
      inRange: ready,
    };
  }
  let best: Order | null = chosen;
  let choosing = false;
  if (!best && chooser) {
    // Manual drivers choose (fareOffer / chooseOrder); the arrow previews the Co-Pilot pick.
    const off = v.fareOffer;
    const pick = off ? w.orders.find((o) => o.id === off.copilotId) : undefined;
    if (pick) {
      best = pick;
      choosing = true;
    }
  } else if (!best) {
    best = scoreOrdersFor(w, v)[0]?.o ?? null;
    if (best && isManualHuman(v)) {
      // Bots (load test) keep the old auto-claim.
      v.orders = [best];
      best.claimant = v.id;
    }
  }
  if (best) {
    const nh = interactAt(w, v).hit;
    const ready = !!nh && nh.kind === 'pick';
    const pickedBest: Order = ready && nh.kind === 'pick' ? nh.order : best;
    const off = v.fareOffer;
    const left = off ? Math.max(0, Math.ceil(FARE_CHOICE_TIMEOUT_MIN - (w.t - off.since))) : 0;
    return {
      kind: 'pick' as const,
      x: pickedBest.slot.ax,
      y: pickedBest.slot.ay,
      text: choosing && !ready
        ? `Choose an order (Q cycles, ${off?.options.length ?? 0} options). Co-Pilot reserves #${best.id} in ${left}s.`
        : `${ready ? 'In range: press E to pick up' : 'Drive to the ring, then press E to pick up'} #${pickedBest.id}${pickedBest.p0 ? ' (P0, 40 pts)' : ''}${pickedBest.card ? ' (contract)' : ''}`,
      order: pickedBest,
      inRange: ready,
    };
  }
  return { kind: 'wait' as const, text: 'No open orders. Wait for the next one.' };
}
