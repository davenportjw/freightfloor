import { isTimedRun } from '@warehouse/protocol';
import type {
  DispatchersCallSituation,
  DispatchersCallState,
  DispatchParams,
  DispatchResult,
  Vehicle,
  World,
} from '../types.js';
import { emit } from './rng.js';
import { addPts } from './helpers.js';
import { dispatchOrderRoute } from './commands.js';

// ---------- Dispatcher's Call minigame (deterministic hooks) ----------
/**
 * Dispatcher's Call: once per Blitz run, near the midpoint, the site asks Gemini for a
 * short dispatch question about a REAL live situation, the player picks one of 2–3
 * concrete dispatches, and the real outcome is scored. The sim owns eligibility, the
 * situation detector, executing the pick (`dispatchOrderRoute`), tracking the dispatched
 * orders and the payout; the site owns the model call and the A2UI screen.
 */
export const DISPATCHERS_CALL_OPEN_MIN = 90;

/** After this much run time with nothing qualifying, the call is skipped for the run. */
export const DISPATCHERS_CALL_CLOSE_MIN = 120;

/** Player pick deadline in game-min (8 s real at 10 Hz); enforced by the sim tick. */
export const DISPATCHERS_CALL_PICK_MIN = 8;

/** Outcome window after the pick (or run end if sooner). */
export const DISPATCHERS_CALL_EVAL_MIN = 30;

export const DISPATCHERS_CALL_PTS_PER_PALLET = 5;

export const DISPATCHERS_CALL_MAX_PTS = 25;

export const DISPATCHERS_CALL_MIN_OPTIONS = 2;

export const DISPATCHERS_CALL_MAX_OPTIONS = 3;

/** Situation thresholds (live counts). */
export const DISPATCHERS_CALL_P0_SURGE = 2;

export const DISPATCHERS_CALL_BAY_FILL = 0.75;

export const DISPATCHERS_CALL_HAZMAT_BACKLOG = 3;

export const DISPATCHERS_CALL_DOCK_BACKLOG = 3;

export type DispatchersCallWindow = 'ineligible' | 'early' | 'open' | 'closed';

/** Where this human's run is relative to the Dispatcher's Call window. */
export function dispatchersCallWindow(w: World, v: Vehicle): DispatchersCallWindow {
  if (
    w.phase !== 'running' ||
    !v.human ||
    !isTimedRun(v.runMode) ||
    v.runStartedAt == null ||
    v.runFinished ||
    v.dispatchersCall
  ) {
    return 'ineligible';
  }
  const elapsed = w.t - v.runStartedAt;
  if (elapsed < DISPATCHERS_CALL_OPEN_MIN) return 'early';
  if (elapsed > DISPATCHERS_CALL_CLOSE_MIN) return 'closed';
  return 'open';
}

/**
 * Detect a real qualifying floor situation from live world state (never fabricated).
 * Priority: open spill → P0 surge → outbound trailer near cap → hazmat backlog → dock
 * backlog. Returns null when nothing qualifies.
 */
export function detectDispatchersCallSituation(w: World): DispatchersCallSituation | null {
  const spills = w.spills.filter((h) => h.until > w.t).length;
  let openP0 = 0;
  let hazmatOpen = 0;
  let dockOpen = 0;
  for (const o of w.orders) {
    if (o.state === 'done') continue;
    if (o.putaway) {
      if (o.state === 'open') dockOpen++;
      continue;
    }
    if (o.p0) openP0++;
    if (o.slot.zone === 'Z' || o.bay === 'RET') hazmatOpen++;
  }
  let bay: World['bays'][number] | null = null;
  for (const b of w.bays) {
    if (b.isTransferBay || b.id === 'RET' || b.cap <= 0 || w.t < b.departUntil) continue;
    if (!bay || b.load / b.cap > bay.load / bay.cap) bay = b;
  }
  const bayFull = !!bay && bay.load / bay.cap >= DISPATCHERS_CALL_BAY_FILL;
  const kind: DispatchersCallSituation['kind'] | null =
    spills > 0
      ? 'spill'
      : openP0 >= DISPATCHERS_CALL_P0_SURGE
        ? 'p0_surge'
        : bayFull
          ? 'trailer_near_cap'
          : hazmatOpen >= DISPATCHERS_CALL_HAZMAT_BACKLOG
            ? 'hazmat_backlog'
            : dockOpen >= DISPATCHERS_CALL_DOCK_BACKLOG
              ? 'dock_backlog'
              : null;
  if (!kind) return null;
  return {
    kind,
    spills,
    openP0,
    hazmatOpen,
    dockOpen,
    bayId: bay ? bay.id : null,
    bayLoad: bay ? bay.load : 0,
    bayCap: bay ? bay.cap : 0,
    t: w.t,
  };
}

/**
 * Open a Dispatcher's Call for this human (window must be open). `geminiIdx` is the
 * model's hidden pick, revealed after the player answers.
 */
export function offerDispatchersCall(
  w: World,
  v: Vehicle,
  opts: { situation: DispatchersCallSituation; optionCount: number; geminiIdx: number },
): DispatchersCallState | null {
  if (dispatchersCallWindow(w, v) !== 'open') return null;
  const optionCount = Math.round(opts.optionCount);
  if (optionCount < DISPATCHERS_CALL_MIN_OPTIONS || optionCount > DISPATCHERS_CALL_MAX_OPTIONS) {
    return null;
  }
  const geminiIdx = Math.round(opts.geminiIdx);
  if (geminiIdx < 0 || geminiIdx >= optionCount) return null;
  const state: DispatchersCallState = {
    id: `dc-${v.id}-${Math.round(w.t * 10)}`,
    status: 'offered',
    situation: opts.situation,
    offeredAt: w.t,
    optionCount,
    geminiIdx,
    optionIdx: null,
    pickedAt: null,
    orderIds: [],
    evalUntil: null,
    delivered: 0,
    onTime: 0,
    pts: 0,
  };
  v.dispatchersCall = state;
  emit(w, 'dispatchers_call', `${v.driver || v.id}: Dispatcher's Call (${opts.situation.kind}).`, {
    vid: v.id,
    id: state.id,
    situation: opts.situation.kind,
    optionCount,
    deadline: Math.round((w.t + DISPATCHERS_CALL_PICK_MIN) * 10) / 10,
  });
  return state;
}

/**
 * Mark this run's Dispatcher's Call as skipped (nothing qualified by the close of the
 * window, or the model call failed). No minigame, no points; never re-offered this run.
 */
export function skipDispatchersCall(
  w: World,
  v: Vehicle,
  reason: string,
): DispatchersCallState | null {
  const dc = v.dispatchersCall;
  if (dc && dc.status !== 'offered') return null;
  if (!v.human || !isTimedRun(v.runMode) || v.runFinished) return null;
  const state: DispatchersCallState = dc
    ? { ...dc, status: 'skipped', skipReason: reason }
    : {
        id: `dc-${v.id}-${Math.round(w.t * 10)}`,
        status: 'skipped',
        situation: null,
        offeredAt: w.t,
        optionCount: 0,
        geminiIdx: null,
        optionIdx: null,
        pickedAt: null,
        orderIds: [],
        evalUntil: null,
        delivered: 0,
        onTime: 0,
        pts: 0,
        skipReason: reason,
      };
  v.dispatchersCall = state;
  return state;
}

export type DispatchersCallPickResult =
  | { ok: true; state: DispatchersCallState; dispatch: DispatchResult | null; agreed: boolean }
  | { ok: false; error: 'no_challenge' | 'stale' | 'bad_option' };

/**
 * Resolve the player's pick. `pick = null` is a timeout (nothing happens, no points).
 * A pick executes a real `dispatchOrderRoute`; every moved / created order is tagged
 * with the challenge id and scored after `DISPATCHERS_CALL_EVAL_MIN` (or at run end).
 */
export function resolveDispatchersCallPick(
  w: World,
  v: Vehicle,
  id: string,
  pick: { optionIdx: number; params: DispatchParams } | null,
): DispatchersCallPickResult {
  const dc = v.dispatchersCall;
  if (!dc || dc.id !== id) return { ok: false, error: 'no_challenge' };
  if (dc.status !== 'offered' || v.runFinished) return { ok: false, error: 'stale' };
  if (pick && (!Number.isInteger(pick.optionIdx) || pick.optionIdx < 0 || pick.optionIdx >= dc.optionCount)) {
    return { ok: false, error: 'bad_option' };
  }
  dc.pickedAt = w.t;
  if (!pick) {
    dc.status = 'done';
    emitDispatchersCallResult(w, v, dc, true);
    return { ok: true, state: dc, dispatch: null, agreed: false };
  }
  dc.optionIdx = pick.optionIdx;
  const dispatch = dispatchOrderRoute(w, pick.params);
  for (const o of w.orders) {
    if (dispatch.orderIds.includes(o.id)) o.dispatchCallId = dc.id;
  }
  dc.orderIds = dispatch.orderIds.slice();
  const evalUntil = w.t + DISPATCHERS_CALL_EVAL_MIN;
  dc.evalUntil = Math.round(Math.min(evalUntil, v.runEndsAt ?? evalUntil) * 10) / 10;
  dc.status = 'evaluating';
  const agreed = dc.geminiIdx === pick.optionIdx;
  emit(w, 'dispatchers_call_pick', `${v.driver || v.id} dispatched: ${dispatch.summary}`, {
    vid: v.id,
    id: dc.id,
    optionIdx: pick.optionIdx,
    geminiIdx: dc.geminiIdx,
    agreed,
    orderIds: dc.orderIds,
    evalUntil: dc.evalUntil,
  });
  return { ok: true, state: dc, dispatch, agreed };
}

/**
 * Score (or time out) this human's Dispatcher's Call now: an `evaluating` call pays
 * +5 runPts / sPts per dispatched pallet delivered on time by anyone (capped); an
 * unanswered `offered` call resolves as a timeout. Called at evalUntil and at run end.
 */
export function settleDispatchersCall(w: World, v: Vehicle): DispatchersCallState | null {
  const dc = v.dispatchersCall;
  if (!dc) return null;
  if (dc.status === 'offered') {
    dc.status = 'done';
    dc.pickedAt = null;
    emitDispatchersCallResult(w, v, dc, true);
    return dc;
  }
  if (dc.status !== 'evaluating') return null;
  dc.pts = Math.min(DISPATCHERS_CALL_MAX_PTS, dc.onTime * DISPATCHERS_CALL_PTS_PER_PALLET);
  addPts(v, dc.pts);
  dc.status = 'done';
  emitDispatchersCallResult(w, v, dc, false);
  return dc;
}

function emitDispatchersCallResult(
  w: World,
  v: Vehicle,
  dc: DispatchersCallState,
  timedOut: boolean,
): void {
  emit(
    w,
    'dispatchers_call_result',
    timedOut
      ? `${v.driver || v.id}: Dispatcher's Call timed out.`
      : `${v.driver || v.id}: Dispatcher's Call — ${dc.onTime}/${dc.orderIds.length} on time → +${dc.pts}`,
    {
      vid: v.id,
      id: dc.id,
      situation: dc.situation?.kind ?? null,
      optionIdx: dc.optionIdx,
      geminiIdx: dc.geminiIdx,
      agreed: !timedOut && dc.optionIdx != null && dc.optionIdx === dc.geminiIdx,
      timedOut,
      dispatched: dc.orderIds.length,
      delivered: dc.delivered,
      onTime: dc.onTime,
      pts: dc.pts,
    },
  );
}

/** Per-tick: enforce the pick deadline and score calls whose outcome window closed. */
export function dispatchersCallTick(w: World): void {
  for (const v of w.vehicles) {
    const dc = v.dispatchersCall;
    if (!dc || !v.human || v.runFinished) continue;
    if (dc.status === 'offered' && w.t >= dc.offeredAt + DISPATCHERS_CALL_PICK_MIN - 1e-6) {
      settleDispatchersCall(w, v);
    } else if (dc.status === 'evaluating' && dc.evalUntil != null && w.t >= dc.evalUntil - 1e-6) {
      settleDispatchersCall(w, v);
    }
  }
}
