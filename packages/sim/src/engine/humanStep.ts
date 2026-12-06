import {
  type DistrictKind,
  type DriverInput,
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
  isManualHuman,
  manhattan,
  reservedAgainst,
  vehicleReach,
} from './helpers.js';
import { DAILY_EFFECTS, dailyModOf } from './daily.js';
import { drain, nextLeg } from './navigation.js';
import {
  carpoolable,
  evaluateRackLift,
  isRackSlot,
  RACK_LEVEL_FORK_TARGETS,
  requiresRackLift,
  stowable,
  XDOCK_BONUS,
  xdockOpen,
} from './putaway.js';
import { cardsOnPrecisionStop } from './cards.js';
import { stampParLoaded, startBlitzClock } from './fare.js';
import {
  BOOST_COLLISION_SPEED,
  BOOST_SPEED_MUL,
  COLLISION_SPEED,
  dropPalletOnCollision,
  incident,
} from './incidents.js';
import { deliver, stow } from './aiStep.js';
import { chosenOrderOf, scoreOrdersFor } from './fareChoice.js';

// ---------- Human driving (shared between server tick and client prediction) ----------
/**
 * Supports both:
 * - `stepHuman(w, v, input, dt, occ?)` (M1 shared prediction signature)
 * - `stepHuman(w, v, dt, occ?)` (Mock v4 signature using `v.input`)
 */
export function stepHuman(
  w: World,
  v: Vehicle,
  inputOrDt: DriverInput | number,
  dtOrOcc?: number | Map<string, Vehicle>,
  maybeOcc?: Map<string, Vehicle>,
): void {
  let inp: DriverInput;
  let dt: number;
  let occ: Map<string, Vehicle> | undefined;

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
      stepHumanSingle(w, v, inp, step, occ);
      left -= step;
    }
    return;
  }
  stepHumanSingle(w, v, inp, dt, occ);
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
    const paid = Math.min(debt, apply);
    v.streamDebtDt = debt - paid;
    apply -= paid;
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
  const active = v.speedNow !== 0 || anyInputHeld(v.input);
  stepHumanTick(w, v, dt, occ);
  if (active) v.streamDebtDt = Math.min(STREAM_MAX_DEBT_DT, (v.streamDebtDt ?? 0) + dt);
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
): void {
  v.fork += (v.forkTarget - v.fork) * Math.min(1, dt * 7);
  if (v.runFinished) {
    v.speedNow = 0;
    return;
  }
  if (w.t < v.stunnedUntil) {
    v.speedNow = 0;
    return;
  }
  const hasMoveAngle = typeof inp.moveAngle === 'number' && Number.isFinite(inp.moveAngle);
  if (inp.up || inp.down || inp.left || inp.right || hasMoveAngle) {
    startBlitzClock(w, v);
  }

  const diffSpeed = diffOf(w).speed ?? 1;
  const mods = getCardModifiers(w, v);
  const isBoosting = Boolean(inp.boost) && v.battery > 0;
  const liftSpeedMul =
    v.liftBoostUntil && w.t < v.liftBoostUntil
      ? 1.2
      : v.liftScrapeUntil && w.t < v.liftScrapeUntil
        ? 0.55
        : 1;
  const liftAccMul = v.liftBoostUntil && w.t < v.liftBoostUntil ? 1.35 : 1;
  const dailySpeedMul = dailyModOf(v) === 'heavy_load' ? DAILY_EFFECTS.heavy_load.speedMul : 1;
  const speedMul =
    mods.speedMul * diffSpeed * (isBoosting ? BOOST_SPEED_MUL : 1) * liftSpeedMul * dailySpeedMul;
  const batFactor = v.battery <= 0 ? 0.55 : v.battery < 10 ? 0.72 : 1;
  const maxF =
    3.15 *
    speedMul *
    batFactor *
    K_SPEED[kindAtTile(w.map, v.tile.x, v.tile.y)];
  const maxR = 1.35 * speedMul * batFactor;
  const accF = (isBoosting ? 13 : 7.5) * diffSpeed * liftAccMul;

  const speedBefore = v.speedNow;
  const steer = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
  if (hasMoveAngle) {
    const targetAngle = inp.moveAngle as number;
    const twoPi = Math.PI * 2;
    const rawDiff = ((((targetAngle - v.angle + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
    const maxTurn = 9.0 * dt;
    if (Math.abs(rawDiff) <= maxTurn) {
      v.angle = targetAngle;
    } else {
      v.angle = ((((v.angle + Math.sign(rawDiff) * maxTurn + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
    }
    const remDiff = ((((targetAngle - v.angle + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
    if (v.speedNow < 0) v.speedNow = 0;
    if (Math.abs(remDiff) > Math.PI / 2 && v.speedNow > 0) {
      if (speedBefore > 0) v.brakeFrom = Math.max(v.brakeFrom ?? 0, speedBefore);
      v.speedNow = Math.max(0, v.speedNow - (isBoosting ? 14 : 9.5) * diffSpeed * dt);
      v.braking = v.speedNow > 0;
    } else {
      v.brakeFrom = null;
      v.braking = false;
      v.speedNow = Math.min(maxF, v.speedNow + accF * dt);
      if (v.speedNow > maxF) v.speedNow = Math.max(maxF, v.speedNow - 11 * diffSpeed * dt);
    }
  } else {
    if (inp.up) v.speedNow = Math.min(maxF, v.speedNow + accF * dt);
    else if (inp.down)
      v.speedNow = Math.max(-maxR, v.speedNow - (isBoosting ? 14 : 9.5) * diffSpeed * dt);
    else {
      v.speedNow *= Math.max(0, 1 - 4 * dt);
      if (Math.abs(v.speedNow) < 0.03) v.speedNow = 0;
    }
    if (v.speedNow > maxF) v.speedNow = Math.max(maxF, v.speedNow - 11 * diffSpeed * dt);
    if (inp.up) v.brakeFrom = null;
    else if (inp.down && speedBefore > 0) v.brakeFrom = Math.max(v.brakeFrom ?? 0, speedBefore);
    v.braking = inp.down && v.speedNow > 0;
    if (steer) {
      const revSign = v.speedNow < -1e-4 || (inp.down && !inp.up && v.speedNow <= 0) ? -1 : 1;
      const turnRate = Math.abs(v.speedNow) > 0.05 ? 3.2 : 2.0;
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
        if (alignsWithCorridor && Math.abs(angDiff) > 1e-4 && Math.abs(angDiff) <= 0.18) {
          const pull = Math.min(Math.abs(angDiff), 2.2 * dt);
          v.angle += Math.sign(angDiff) * pull;
        }
      }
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
      const chargeRate = 15 + (mods.chargeBonus ?? 0);
      v.battery = Math.min(100, v.battery + chargeRate * dt);
      v.runCharged = true;
      if (v.battery >= 100) v.humanCharging = false;
    } else {
      v.humanCharging = false;
    }
  }
  if (v.speedNow === 0) return;
  const cosA = Math.cos(v.angle);
  const sinA = Math.sin(v.angle);
  let nx = v.px + cosA * v.speedNow * dt;
  let ny = v.py + sinA * v.speedNow * dt;
  const dir = Math.sign(v.speedNow);
  let ftx = Math.floor(nx + cosA * 0.32 * dir);
  let fty = Math.floor(ny + sinA * 0.32 * dir);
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
    }
    if (!slid) {
      if (atBoostRisk) {
        if (v.cargo.length > 0) {
          dropPalletOnCollision(w, v, 'an obstacle');
        }
        v.stunnedUntil = Math.max(v.stunnedUntil, w.t + 2.0);
      }
      v.brakeFrom = null; // stopping against a wall is not a Crazy Stop
      v.speedNow = 0;
      return;
    }
  } else if (!atBoostRisk && steer === 0 && !hasMoveAngle) {
    // Only inside a true 1-tile corridor walled on BOTH sides, when already closely aligned
    // with the corridor axis, gently keep the forklift centered without sliding in open lanes.
    const cTx = Math.floor(nx);
    const cTy = Math.floor(ny);
    if (
      Math.abs(sinA) > 0.98 &&
      isBlocked(w, cTx - 1, cTy) &&
      isBlocked(w, cTx + 1, cTy)
    ) {
      nx += (cTx + 0.5 - nx) * Math.min(1, dt * 3);
      ftx = Math.floor(nx + cosA * 0.32 * dir);
    } else if (
      Math.abs(cosA) > 0.98 &&
      isBlocked(w, cTx, cTy - 1) &&
      isBlocked(w, cTx, cTy + 1)
    ) {
      ny += (cTy + 0.5 - ny) * Math.min(1, dt * 3);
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
    if (atBoostRisk || Math.abs(v.speedNow) > COLLISION_SPEED) {
      incident(w, v, other, ftx, fty, atBoostRisk);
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
  const kDrain = K_DRAIN[kindAtTile(w.map, v.tile.x, v.tile.y)];
  const baseDrain = s * dt * 0.032 * kDrain;
  const boostDrain = isBoosting ? dt * 1.15 * kDrain * (mods.drainMul ?? 1) : 0;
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
    if (v.cargo.length >= capacity(v)) {
      hint('Forks are full (2 pallets max).');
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
      if (carpoolable(q, o) && v.cargo.length + 1 < capacity(v)) return true;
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
    hint(
      `${liftCallout}${
        o.putaway
          ? `Picked inbound #${o.id} → stow at rack ${o.putaway.rackId} (${o.value} pts)${
              xdockOpen(w, o)
                ? `, or cross-dock to bay ${o.xdockBay} in ${Math.max(0, Math.round((o.xdockDue ?? w.t) - w.t))} min for +${XDOCK_BONUS}`
                : ''
            }.`
          : `Picked #${o.id} → bay ${o.bay}${o.p0 ? ' (P0)' : ''}. Due in ${Math.max(0, Math.round(o.due - w.t))} min.`
      }`,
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
  if (v.cargo.length && !(chosen && v.cargo.length < capacity(v))) {
    const o = v.cargo[0];
    if (o.putaway) {
      const nh = interactAt(w, v).hit;
      const open = xdockOpen(w, o);
      const xbay = open ? w.map.bays.find((b) => b.id === o.xdockBay) : undefined;
      const xt = xbay ? dropTile(w, xbay, v.tile.x, v.tile.y) : null;
      const left = open ? Math.max(0, Math.ceil((o.xdockDue ?? w.t) - w.t)) : 0;
      const atRack = !!nh && nh.kind === 'stow' && nh.orders.includes(o);
      const atXdock = !!nh && nh.kind === 'drop' && !!xbay && nh.bay.id === xbay.id;
      const xText = xbay ? ` Or cross-dock to bay ${xbay.id} for +${XDOCK_BONUS} (${left}s left).` : '';
      return {
        kind: 'drop' as const,
        stow: true,
        x: o.putaway.ax,
        y: o.putaway.ay,
        alt: xt ? { x: xt.x, y: xt.y, bay: xbay!.id, left } : null,
        text: atXdock
          ? `In range of bay ${xbay!.id}: press E to cross-dock (+${XDOCK_BONUS})`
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
