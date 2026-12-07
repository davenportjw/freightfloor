import { isTimedRun } from '@warehouse/protocol';
import { BASE_AI, BLITZ_DURATION_MIN, TICK_MIN, type World } from '../types.js';
import { findPath } from '../map.js';
import { diffOf, FLOW, HOURLY_RATE } from './constants.js';
import { dayIndex, emit, minuteOfDay, rng, shiftIndex } from './rng.js';
import { capacity, handKey, isManualHuman, policy, reservedAgainst } from './helpers.js';
import { applyDailyRunEnd } from './daily.js';
import { buildOccupancy, drain, nextLeg } from './navigation.js';
import { carpoolable, inboundInterval, postInbound } from './putaway.js';
import { postOrder, scoreOrder } from './orders.js';
import { cardsTick, dealShiftCards, finishCard, resolveRunEndCard, sampleValue } from './cards.js';
import {
  BUZZER_BEATER_GRACE_MIN,
  canTriggerBuzzerBeater,
  startBlitzClock,
} from './fare.js';
import { recordCompletedRun, releaseDriverHold } from './vehicles.js';
import { emitContractRequestIfNeeded, emitTacticsRequest } from './brainSeams.js';
import { hazardStep } from './incidents.js';
import { stepSiteMechanics } from './siteRules.js';
import { crisisInboundIntervalMul, stepCrisis } from './crises.js';
import { stepAI, stepTask } from './aiStep.js';
import { fareChoiceTick } from './fareChoice.js';
import { stepClientTimedTick, stepHumanTick } from './humanStep.js';
import { dispatchersCallTick, settleDispatchersCall } from './dispatchersCall.js';
import { activeCoopModifiers, stepCoopWaves } from './coopWaves.js';
import { stepHeatRooms } from './heats.js';
import { stepCommanderRuns } from './commander.js';
import { onDayEnd, onShiftEnd, setPhase } from './lifecycle.js';

// ---------- Fixed Tick ----------
export function tick(w: World, dt = TICK_MIN): void {
  // During factory break, clock, order due times, and shift timer freeze completely!
  if (w.phase === 'break') {
    return;
  }

  // During resuming, count down 10 seconds (at 10Hz dt=0.1, 1 real sec = 10 ticks = 1.0 dt) before running
  if (w.phase === 'resuming') {
    w.resumeCountdown = Math.max(0, Math.round((w.resumeCountdown - dt * 10) * 100) / 100);
    if (w.resumeCountdown <= 0) {
      setPhase(w, 'running');
    } else {
      return;
    }
  }

  const prevDay = dayIndex(w.t);
  const prevShift = shiftIndex(w.t);
  w.t = Math.round((w.t + dt) * 10) / 10;
  w.shiftTime = Math.round(((w.t % 480) + 480) % 480 * 10) / 10;

  if (w.phase === 'running') {
    const rate =
      (HOURLY_RATE[Math.floor(minuteOfDay(w.t) / 60) % 24] +
        (w.t < w.rushUntil ? Math.round(32 * FLOW) : 0)) *
      diffOf(w).demand *
      Math.max(1, w.vehicles.length / BASE_AI);
    if (rng(w) < (rate / 60) * dt) postOrder(w);
    if (w.t >= (w.nextInboundAt ?? 0)) {
      postInbound(w);
      const coopMods = activeCoopModifiers(w);
      const conveyorInboundMul = coopMods.conveyorBayBonus > 0 ? 1 / (1 + coopMods.conveyorBayBonus) : 1;
      w.nextInboundAt = w.t + inboundInterval(w) * crisisInboundIntervalMul(w) * conveyorInboundMul;
    }
  }

  stepSiteMechanics(w, dt);
  stepCrisis(w, dt);
  hazardStep(w, dt);

  // Expire stale pending decisions past their deadline
  for (let i = w.pendingDecisions.length - 1; i >= 0; i--) {
    if (w.t > w.pendingDecisions[i].deadline) {
      w.pendingDecisions.splice(i, 1);
    }
  }

  if (w.phase === 'running') {
    w.marketTimer -= dt;
    if (w.marketTimer <= 0) {
      w.marketTimer = 0.5;
      for (const v of w.vehicles) {
        if (!isManualHuman(v) && !v.brainError) {
          emitContractRequestIfNeeded(w, v);
          if (w.t - v.lastTacticsReqAt >= 60 && v.strategy === 'Strategist') {
            emitTacticsRequest(w, v);
          }
          // For Co-Pilot human vehicles and Shift Commander squad trucks, if still idle after 1.0 sim min
          // (e.g. headless mode or before brain reply), dispatch the highest-scored order using scoreOrder
          // so they drive autonomously honoring their directives without stalling.
          const autoDispatch = (v.human && v.autopilot) || v.isCommanderSquad === true;
          if (
            autoDispatch &&
            !v.runFinished &&
            v.state === 'idle' &&
            !v.cargo.length &&
            !v.orders.length &&
            v.battery >= policy(w, v).chargeAt &&
            w.t - v.idleSince >= 1.0
          ) {
            const pol = policy(w, v);
            const open = w.orders.filter(
              (o) =>
                !reservedAgainst(w, o, v) &&
                (o.state === 'open' || (pol.poach && o.state === 'claimed' && o.claimant !== v.id)),
            );
            if (open.length) {
              const scored = open
                .map((o) => ({ o, sc: scoreOrder(w, v, o) }))
                .sort((a, b) => b.sc - a.sc);
              const bestOrder = scored[0]?.o;
              if (bestOrder) {
                if (bestOrder.claimant && bestOrder.claimant !== v.id) {
                  const prev = w.vehicles.find((x) => x.id === bestOrder.claimant);
                  if (prev) {
                    prev.orders = prev.orders.filter((x) => x !== bestOrder);
                    nextLeg(w, prev);
                  }
                }
                bestOrder.state = 'claimed';
                bestOrder.claimant = v.id;
                v.orders.push(bestOrder);
                const cap = capacity(v, w);
                if (v.orders.length + v.cargo.length < cap && rng(w) < pol.batch) {
                  const mate = open
                    .filter((o) => o !== bestOrder && o.state === 'open' && carpoolable(o, bestOrder))
                    .map((o) => ({
                      o,
                      sc: scoreOrder(w, v, o, { x: bestOrder.slot.ax, y: bestOrder.slot.ay }),
                    }))
                    .sort((a, b) => b.sc - a.sc)[0];
                  if (mate && mate.sc > -10) {
                    mate.o.state = 'claimed';
                    mate.o.claimant = v.id;
                    v.orders.push(mate.o);
                  }
                }
                w.pendingDecisions = w.pendingDecisions.filter(
                  (r) => !(r.agentId === v.id && r.kind === 'contract'),
                );
                nextLeg(w, v);
              }
            }
          }
          if (autoDispatch && !v.runFinished && v.hold != null) {
            const hazReq = w.pendingDecisions.find(
              (r) => r.agentId === v.id && r.kind === 'hazard',
            );
            if (!hazReq || w.t - hazReq.tIssued >= 1.0) {
              const h = w.spills.find((s) => s.id === v.hold);
              if (h) {
                const dest = v.target || (v.path.length ? v.path[v.path.length - 1] : null);
                const alt = dest
                  ? findPath(w, v.tile.x, v.tile.y, dest.x, dest.y, {
                      flat: v.tactics.flatPath,
                      avoid: new Set([`${h.x},${h.y}`]),
                    })
                  : null;
                if (alt) {
                  v.path = alt;
                } else {
                  v.pushing = h.id;
                }
                v.hzSeen.add(h.id);
              }
              v.hold = null;
              v.msg = '';
              v.waitKey = null;
              w.pendingDecisions = w.pendingDecisions.filter(
                (r) => !(r.agentId === v.id && r.kind === 'hazard'),
              );
            }
          }
        }
      }
    }
  }

  // The personal Blitz clock starts when the player actually plays: first steering input
  // (stepHuman), first interact (humanInteract), or — here — when Co-Pilot autopilot drives
  // for them. Keeping cards does NOT start it. Idle players never burn run time.
  for (const v of w.vehicles) {
    if (!v.human || v.runFinished) continue;
    if (v.autopilot) startBlitzClock(w, v);
  }

  const { occ, res } = buildOccupancy(w);
  const n = w.vehicles.length;
  if (n > 0) {
    const start = Math.round(w.t * 10) % n;
    for (let i = 0; i < n; i++) {
      const v = w.vehicles[(start + i) % n];
      if ((v.human && v.runFinished) || v.wheelPaused) {
        v.speedNow = 0;
        continue;
      }
      if (isManualHuman(v)) {
        if (v.clientTimed) stepClientTimedTick(w, v, dt, occ);
        else stepHumanTick(w, v, dt, occ);
      } else if (v.hold && !v.moveTo) {
        v.braking = true;
        v.speedNow = 0;
        stepTask(w, v, dt);
      } else {
        stepAI(w, v, dt, occ, res);
        stepTask(w, v, dt);
      }
    }
  }

  for (const v of w.vehicles) {
    if (
      v.state !== 'charging' &&
      !v.humanCharging &&
      v.state !== 'parked' &&
      !v.runFinished &&
      !v.wheelPaused
    ) {
      drain(w, v, 0.01 * dt);
    }
    const idx = v.tile.y * w.map.w + v.tile.x;
    if (idx >= 0 && idx < w.heat.length) {
      w.heat[idx] += dt;
    }
    if (
      v.human &&
      !v.runFinished &&
      !v.wheelPaused &&
      isTimedRun(v.runMode) &&
      v.runEndsAt != null &&
      w.t >= v.runEndsAt
    ) {
      // Act 3 Buzzer Beater: one-time 4.0 game-min grace window when carrying cargo within 3.0 tiles of target bay.
      // Synced Blitz Heats finish together on the shared clock (`room.endsAt`), so they skip individual overtime.
      if (v.runMode !== 'heat' && v.buzzerGraceUntil === undefined && canTriggerBuzzerBeater(w, v)) {
        v.buzzerGraceUntil = Math.round((w.t + BUZZER_BEATER_GRACE_MIN) * 10) / 10;
        emit(
          w,
          'hint',
          `BUZZER GRACE! Slam your delivery within ${BUZZER_BEATER_GRACE_MIN}s!`,
          { vid: v.id, buzzerGraceUntil: v.buzzerGraceUntil },
        );
        continue;
      }
      if (typeof v.buzzerGraceUntil === 'number') {
        if (w.t < v.buzzerGraceUntil && v.cargo.length > 0) {
          continue;
        }
        v.buzzerGraceUntil = null;
      }
      if (v.runStartedAt == null) {
        v.runStartedAt = Math.max(0, v.runEndsAt - BLITZ_DURATION_MIN);
      }
      // Score an in-flight Dispatcher's Call before the run total is recorded.
      settleDispatchersCall(w, v);
      const h = w.cards[handKey(v)] || (v.driver ? w.cards[v.driver] : undefined);
      if (h) {
        h.cards.forEach((c) => {
          if (c.status !== 'active') return;
          if (resolveRunEndCard(w, c, v)) return;
          if (c.type === 'clean' && (v.runIncidents ?? 0) === 0) finishCard(w, c, v);
          else if (c.type === 'charge' && v.battery >= 40) finishCard(w, c, v);
        });
      }
      // Nothing stays held after the run: unresolved cards expire (✕ on the results), and
      // order claims, carried pallets, route reservations and card tags are released.
      const hk = w.cards[handKey(v)] ? handKey(v) : v.driver && w.cards[v.driver] ? v.driver : handKey(v);
      releaseDriverHold(w, v, hk);
      applyDailyRunEnd(v);
      v.runFinished = true;
      v.speedNow = 0;
      v.path = [];
      v.inputQueue = [];
      recordCompletedRun(w, v);
      emit(
        w,
        'shift',
        `${v.driver || v.id} completed ${v.runMode === 'daily' ? 'the Daily Shift' : v.runMode === 'heat' ? 'a Blitz Heat' : '3-Minute Blitz'} with ${Math.round(v.runPts ?? 0)} pts (${v.runDeliveries ?? 0} pallets, best streak ×${v.bestStreak ?? 0}).`,
        { vid: v.id },
      );
    }
  }
  for (let i = 0; i < w.heat.length; i++) w.heat[i] *= 0.997;
  w.markers = w.markers.filter((m) => m.until > w.t);

  if (w.phase === 'running') {
    stepCoopWaves(w);
    stepHeatRooms(w);
    stepCommanderRuns(w);
    fareChoiceTick(w);
    dispatchersCallTick(w);
    if (Math.round(w.t * 10) % 10 === 0) cardsTick(w);
    dealShiftCards(w);
  }
  if (Math.round(w.t * 10) % 50 === 0) sampleValue(w);
  if (Math.round(w.t * 10) % 600 === 0) {
    w.deliveries = w.deliveries.filter((d) => d.t > w.t - 120);
    w.incidentLog = w.incidentLog.filter((d) => d.t > w.t - 120);
  }
  if (shiftIndex(w.t) !== prevShift) onShiftEnd(w);
  if (dayIndex(w.t) !== prevDay) onDayEnd(w, prevDay);
}
