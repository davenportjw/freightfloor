import type {
  CardsDecision,
  ContractDecision,
  ContractOption,
  Decision,
  DecisionJournalEntry,
  DecisionMeta,
  DecisionRequest,
  DistrictKind,
  Hazard,
  HazardDecision,
  HazardOption,
  Order,
  TacticsDecision,
  TacticsOption,
  Vehicle,
  World,
} from '../types.js';
import { findPath, floorKind } from '../map.js';
import { clamp, emit } from './rng.js';
import {
  buildAgentContext,
  capacity,
  etaTo,
  isManualHuman,
  manhattan,
  reservedAgainst,
  stratOf,
} from './helpers.js';
import { nextLeg } from './navigation.js';
import { assign, scoreOrder } from './orders.js';

// ---------- Brain Seams: DecisionRequest Emission & applyDecision ----------
function opaqueClaimant(w: World, o: Order): string | null {
  if (!o.claimant) return null;
  const owner = w.vehicles.find((v) => v.id === o.claimant);
  if (!owner) return 'P0';
  if (owner.human || owner.isPlayerVehicle) {
    return owner.playerOpaqueId || 'P1';
  }
  return owner.id;
}

function hasPendingRequest(
  w: World,
  agentId: string,
  kind: DecisionRequest['kind'],
): boolean {
  return w.pendingDecisions.some((r) => r.agentId === agentId && r.kind === kind);
}

export function emitContractRequestIfNeeded(w: World, v: Vehicle): DecisionRequest | null {
  if (w.phase !== 'running') return null;
  if (isManualHuman(v) || v.brainError) return null;
  if (w.t < v.stunnedUntil) return null;
  if (hasPendingRequest(w, v.id, 'contract')) return null;

  const unpicked = v.orders.filter((o) => o.state === 'claimed' && o.claimant === v.id);
  const nearDrop =
    v.state === 'toDrop' &&
    v.target !== null &&
    unpicked.length === 0 &&
    manhattan(v.tile.x, v.tile.y, v.target.x, v.target.y) <= 6;
  const isIdleReady =
    v.state === 'idle' &&
    v.cargo.length === 0 &&
    unpicked.length === 0 &&
    v.battery > v.tactics.chargeAt + 4;

  if (!isIdleReady && !nearDrop) return null;

  // Candidate orders: open orders + poachable claimed orders if Opportunist / poach=true
  const candidates = w.orders.filter((o) => {
    if (reservedAgainst(w, o, v)) return false;
    if (o.state === 'open') {
      if (o.claimant && o.claimant !== v.id) {
        const owner = w.vehicles.find((x) => x.id === o.claimant);
        if (owner && owner.human && !owner.isBot) return false;
      }
      return true;
    }
    if (v.tactics.poach && o.state === 'claimed' && o.claimant !== v.id) {
      const owner = w.vehicles.find((x) => x.id === o.claimant);
      if (!owner || owner.human || owner.cargo.length) return false;
      const mine = etaTo(w, v, o.slot.ax, o.slot.ay);
      const theirs = etaTo(w, owner, o.slot.ax, o.slot.ay);
      return mine < theirs * 0.6 && (o.p0 || theirs > 3);
    }
    return false;
  });

  if (!candidates.length) return null;

  const refPoint = nearDrop && v.target ? v.target : v.tile;
  const scored = candidates
    .map((o) => {
      const dist = manhattan(refPoint.x, refPoint.y, o.slot.ax, o.slot.ay);
      const slack = Math.round((o.due - w.t) * 10) / 10;
      const score = scoreOrder(w, v, o, refPoint);
      return { o, dist, slack, score };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);

  const bayById = new Map(w.bays.map((b) => [b.id, b] as const));
  const rivalOrderIds = new Set<number>();
  for (const h of w.vehicles) {
    if (!h.human || h.isBot || h.rivalId !== v.id) continue;
    for (const ho of h.orders) rivalOrderIds.add(ho.id);
    if (h.fareOffer?.options) {
      for (const fo of h.fareOffer.options) rivalOrderIds.add(fo.orderId);
    }
  }

  const options: ContractOption[] = scored.map(({ o, dist, slack }) => {
    const district: DistrictKind =
      w.map.zoneKind[o.slot.zone] || floorKind(w.map, o.slot.ax, o.slot.ay);
    const congestion = Number(
      (w.heat[o.slot.ay * w.map.w + o.slot.ax] || 0).toFixed(2),
    );
    const bayInfo = bayById.get(o.bay);
    return {
      id: String(o.id),
      orderId: o.id,
      distance: dist,
      slack,
      value: o.value,
      district,
      claimant: opaqueClaimant(w, o),
      congestion,
      isTransfer: !!o.isTransfer,
      destSite: o.destSite || null,
      p0: o.p0,
      bay: o.bay,
      zone: o.slot.zone,
      ...(bayInfo && bayInfo.cap > 0 ? { bayLoad: bayInfo.load, bayCap: bayInfo.cap } : {}),
      ...(rivalOrderIds.has(o.id) ? { isRivalTarget: true } : {}),
    };
  });

  const req: DecisionRequest = {
    id: `req-${++w.nextDecisionSeq}`,
    agentId: v.id,
    kind: 'contract',
    tIssued: w.t,
    deadline: Math.round((w.t + 15) * 10) / 10,
    persona: v.strategy,
    context: buildAgentContext(w, v),
    options,
  };
  w.pendingDecisions.push(req);
  return req;
}

export function emitHazardRequestIfNeeded(
  w: World,
  v: Vehicle,
  h: Hazard,
): DecisionRequest | null {
  if (w.phase !== 'running') return null;
  if (isManualHuman(v) || v.brainError) return null;
  if (v.hzSeen.has(h.id)) return null;
  const existing = w.pendingDecisions.find(
    (r) => r.agentId === v.id && r.kind === 'hazard' && r.context.hazardId === h.id,
  );
  if (existing) return existing;

  const hk = `${h.x},${h.y}`;
  let detourLen: number | null = null;
  const dest = v.target || (v.path.length ? v.path[v.path.length - 1] : null);
  if (dest) {
    const alt = findPath(w, v.tile.x, v.tile.y, dest.x, dest.y, {
      flat: v.tactics.flatPath,
      avoid: new Set([hk]),
    });
    if (alt) {
      detourLen = Math.max(0, alt.length - v.path.length);
    }
  }
  const timeLeft = Math.max(0, Math.round((h.until - w.t) * 10) / 10);
  const skidRisk = 0.3;

  const options: HazardOption[] = [
    { id: 'reroute', choice: 'reroute', detourLen, timeLeft, skidRisk: 0 },
    { id: 'wait', choice: 'wait', detourLen: 0, timeLeft, skidRisk: 0 },
    { id: 'push', choice: 'push', detourLen: 0, timeLeft, skidRisk },
  ];

  v.hold = h.id;
  const req: DecisionRequest = {
    id: `req-${++w.nextDecisionSeq}`,
    agentId: v.id,
    kind: 'hazard',
    tIssued: w.t,
    deadline: Math.round((w.t + 10) * 10) / 10,
    persona: v.strategy,
    context: buildAgentContext(w, v, {
      hazardId: h.id,
      hazardTile: { x: h.x, y: h.y },
    }),
    options,
  };
  w.pendingDecisions.push(req);
  return req;
}

export function emitTacticsRequest(w: World, v: Vehicle): DecisionRequest | null {
  if (w.phase !== 'running') return null;
  if (isManualHuman(v) || v.brainError) return null;
  if (hasPendingRequest(w, v.id, 'tactics')) return null;

  const options: TacticsOption[] = [
    { id: 'speed', param: 'speed', min: 0.6, max: 1.6, current: v.tactics.speed },
    { id: 'buffer', param: 'buffer', min: 1, max: 4, current: v.tactics.buffer },
    { id: 'respect', param: 'respect', min: 0.2, max: 1.0, current: v.tactics.respect },
    { id: 'chargeAt', param: 'chargeAt', min: 10, max: 45, current: v.tactics.chargeAt },
    { id: 'batch', param: 'batch', min: 1, max: 2, current: v.tactics.batch },
  ];

  v.lastTacticsReqAt = w.t;
  const req: DecisionRequest = {
    id: `req-${++w.nextDecisionSeq}`,
    agentId: v.id,
    kind: 'tactics',
    tIssued: w.t,
    deadline: Math.round((w.t + 30) * 10) / 10,
    persona: v.strategy,
    context: buildAgentContext(w, v),
    options,
  };
  w.pendingDecisions.push(req);
  return req;
}

export function applyDecision(
  w: World,
  reqId: string,
  d: Decision,
  meta: DecisionMeta,
): { ok: true } | { ok: false; error: 'stale' | 'illegal' | 'expired'; detail: string } {
  const idx = w.pendingDecisions.findIndex((r) => r.id === reqId);
  if (idx === -1) {
    return {
      ok: false,
      error: 'stale',
      detail: `Decision request ${reqId} not found or already resolved`,
    };
  }
  const req = w.pendingDecisions[idx];
  if (w.t > req.deadline) {
    w.pendingDecisions.splice(idx, 1);
    return {
      ok: false,
      error: 'expired',
      detail: `Decision request ${reqId} expired at t=${req.deadline} (now t=${w.t})`,
    };
  }

  const v = w.vehicles.find((x) => x.id === req.agentId);
  if (!v || isManualHuman(v)) {
    w.pendingDecisions.splice(idx, 1);
    return {
      ok: false,
      error: 'stale',
      detail: `Agent ${req.agentId} is no longer available for AI decisions`,
    };
  }

  let reasonText = '';
  let outputText = '';
  const confSuffix =
    typeof meta.confidence === 'number' && Number.isFinite(meta.confidence)
      ? ` (${Math.round(meta.confidence * 100)}% conf)`
      : '';

  if (req.kind === 'contract') {
    const cd = d as ContractDecision;
    if (!cd || !Array.isArray(cd.orderIds) || cd.orderIds.length === 0) {
      return { ok: false, error: 'illegal', detail: 'Contract decision must specify non-empty orderIds' };
    }
    const maxBatch = Math.max(2, capacity(v));
    if (cd.orderIds.length > maxBatch) {
      return {
        ok: false,
        error: 'illegal',
        detail: `Requested ${cd.orderIds.length} orders, exceeding capacity ${maxBatch}`,
      };
    }
    const offeredSet = new Set(
      (req.options as ContractOption[]).map((o) => o.orderId),
    );
    const chosenOrders: Order[] = [];
    for (const rawId of cd.orderIds) {
      const oid = typeof rawId === 'string' ? Number(rawId.replace(/^#/, '')) : rawId;
      if (!Number.isFinite(oid) || !offeredSet.has(oid)) {
        return {
          ok: false,
          error: 'illegal',
          detail: `Order ${String(rawId)} was not part of the offered contract options`,
        };
      }
      const order = w.orders.find((o) => o.id === oid);
      if (!order) {
        w.pendingDecisions.splice(idx, 1);
        return {
          ok: false,
          error: 'stale',
          detail: `Order #${oid} was already completed or removed`,
        };
      }
      if (reservedAgainst(w, order, v)) {
        w.pendingDecisions.splice(idx, 1);
        return {
          ok: false,
          error: 'stale',
          detail: `Order #${oid} is a contract pallet reserved for ${order.reservedFor}`,
        };
      }
      if (order.state === 'open') {
        if (order.claimant && order.claimant !== v.id) {
          const owner = w.vehicles.find((x) => x.id === order.claimant);
          if (owner && owner.human && !owner.isBot) {
            w.pendingDecisions.splice(idx, 1);
            return {
              ok: false,
              error: 'stale',
              detail: `Order #${oid} is reserved by a human pilot`,
            };
          }
        }
        chosenOrders.push(order);
      } else if (
        order.state === 'claimed' &&
        v.tactics.poach &&
        order.claimant !== v.id
      ) {
        const owner = w.vehicles.find((x) => x.id === order.claimant);
        if (!owner || owner.human || owner.cargo.length) {
          w.pendingDecisions.splice(idx, 1);
          return {
            ok: false,
            error: 'stale',
            detail: `Order #${oid} is no longer poachable`,
          };
        }
        chosenOrders.push(order);
      } else {
        w.pendingDecisions.splice(idx, 1);
        return {
          ok: false,
          error: 'stale',
          detail: `Order #${oid} was already claimed or picked`,
        };
      }
    }

    // Apply any poach and assign orders
    for (const order of chosenOrders) {
      if (order.state === 'claimed' && order.claimant && order.claimant !== v.id) {
        const loser = w.vehicles.find((x) => x.id === order.claimant);
        if (loser) {
          loser.orders = loser.orders.filter((x) => x !== order);
          if (!loser.orders.length && !loser.cargo.length) {
            loser.state = 'idle';
            loser.path = [];
            loser.idleSince = w.t;
          } else {
            nextLeg(w, loser);
          }
          w.day.poaches++;
          emit(
            w,
            'poach',
            `${v.id} (${v.strategy}) poached #${order.id} from ${loser.id} (${stratOf(loser)})`,
            { vid: v.id },
          );
        }
      }
    }
    assign(w, v, chosenOrders);
    outputText = chosenOrders.map((o) => `#${o.id}`).join(' + ');
    reasonText = cd.reason || `Claimed ${outputText}${confSuffix}`;
  } else if (req.kind === 'hazard') {
    const hd = d as HazardDecision;
    if (!hd || !['reroute', 'wait', 'push'].includes(hd.choice)) {
      return {
        ok: false,
        error: 'illegal',
        detail: `Invalid hazard choice "${String((hd as { choice?: unknown })?.choice)}"`,
      };
    }
    const hid = req.context.hazardId;
    const h = w.spills.find((s) => s.id === hid);
    if (!h || h.until <= w.t) {
      w.pendingDecisions.splice(idx, 1);
      return { ok: false, error: 'stale', detail: `Hazard ${hid} already cleared` };
    }
    if (hd.choice === 'reroute') {
      const opt = (req.options as HazardOption[]).find((o) => o.choice === 'reroute');
      if (opt && opt.detourLen === null) {
        return { ok: false, error: 'illegal', detail: 'Reroute option has no valid detour' };
      }
      const dest = v.target || (v.path.length ? v.path[v.path.length - 1] : null);
      if (dest) {
        const alt = findPath(w, v.tile.x, v.tile.y, dest.x, dest.y, {
          flat: v.tactics.flatPath,
          avoid: new Set([`${h.x},${h.y}`]),
        });
        if (!alt) {
          return { ok: false, error: 'illegal', detail: 'No detour path available around spill' };
        }
        v.path = alt;
      }
      v.hold = null;
      v.msg = '';
      v.waitKey = null;
    } else if (hd.choice === 'wait') {
      v.hold = h.id;
      v.msg = 'Waiting for the spill to clear';
    } else {
      v.pushing = h.id;
      v.hold = null;
      v.msg = '';
    }
    v.hzSeen.add(h.id);
    w.totals.decisions[hd.choice]++;
    outputText = hd.choice;
    reasonText = hd.reason || `Hazard: ${hd.choice}${confSuffix}`;
  } else if (req.kind === 'tactics') {
    const td = d as TacticsDecision;
    if (
      !td ||
      typeof td.speed !== 'number' ||
      typeof td.buffer !== 'number' ||
      typeof td.respect !== 'number' ||
      typeof td.chargeAt !== 'number' ||
      typeof td.batch !== 'number' ||
      !Number.isFinite(td.speed) ||
      !Number.isFinite(td.buffer) ||
      !Number.isFinite(td.respect) ||
      !Number.isFinite(td.chargeAt) ||
      !Number.isFinite(td.batch)
    ) {
      return { ok: false, error: 'illegal', detail: 'Tactics reply missing numeric fields' };
    }
    if (
      td.speed < 0.5 ||
      td.speed > 2.0 ||
      td.buffer < 0 ||
      td.buffer > 6 ||
      td.respect < 0 ||
      td.respect > 1 ||
      td.chargeAt < 5 ||
      td.chargeAt > 80 ||
      td.batch < 1 ||
      td.batch > 4
    ) {
      return { ok: false, error: 'illegal', detail: 'Tactics parameters outside allowed bounds' };
    }
    const before = { ...v.tactics };
    v.tactics = {
      ...v.tactics,
      speed: clamp(td.speed, 0.6, 1.6),
      buffer: Math.round(clamp(td.buffer, 1, 4)),
      respect: clamp(td.respect, 0.2, 1.0),
      chargeAt: Math.round(clamp(td.chargeAt, 10, 45)),
      batch: Math.round(clamp(td.batch, 1, 2)),
      note: td.note || td.reason || '',
    };
    if (v.strategy === 'Strategist') {
      w.tuned = { ...v.tactics };
    }
    outputText = `spd ${v.tactics.speed.toFixed(2)} · buf ${v.tactics.buffer} · bat ${v.tactics.chargeAt}%`;
    reasonText = td.note || td.reason || `Retuned ${outputText}${confSuffix}`;
    emit(
      w,
      'retune',
      `${v.id} (${v.strategy}): ${reasonText}. Speed ${before.speed.toFixed(2)}→${v.tactics.speed.toFixed(2)}, yield ${before.respect.toFixed(2)}→${v.tactics.respect.toFixed(2)}, charge at ${before.chargeAt}%→${v.tactics.chargeAt}%.`,
      { vid: v.id },
    );
  } else if (req.kind === 'cards') {
    const kd = d as CardsDecision;
    if (!kd || !Array.isArray(kd.keep) || kd.keep.length === 0) {
      return { ok: false, error: 'illegal', detail: 'Cards decision must keep at least one card' };
    }
    const hand = w.cards[v.id];
    if (!hand || !hand.offer) {
      w.pendingDecisions.splice(idx, 1);
      return { ok: false, error: 'stale', detail: `No active card offer for ${v.id}` };
    }
    const offerIds = new Set(hand.offer.map((c) => c.id));
    for (const cid of kd.keep) {
      if (!offerIds.has(cid)) {
        return { ok: false, error: 'illegal', detail: `Card ${cid} is not in ${v.id}'s offer` };
      }
    }
    const kept = hand.offer.filter((c) => kd.keep.includes(c.id));
    hand.offer = null;
    kept.forEach((c) => {
      c.status = 'active';
      hand.cards.push(c);
    });
    outputText = `keep ${kept.map((c) => c.id).join(', ')}`;
    reasonText = kd.reason || `Kept ${kept.map((c) => c.title).join(', ')}${confSuffix}`;
  }

  const resolvedOutput = meta.output ?? (outputText || undefined);
  const resolvedConfidence =
    typeof meta.confidence === 'number' && Number.isFinite(meta.confidence)
      ? Math.max(0, Math.min(1, Number(meta.confidence.toFixed(4))))
      : undefined;

  w.pendingDecisions.splice(idx, 1);
  v.brainError = null;
  v.lastDecision = {
    id: req.id,
    kind: req.kind,
    reason: reasonText,
    model: meta.model,
    latencyMs: meta.latencyMs,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    ...(resolvedOutput ? { output: resolvedOutput } : {}),
    ...(resolvedConfidence !== undefined ? { confidence: resolvedConfidence } : {}),
    t: w.t,
  };
  const journalEntry: DecisionJournalEntry = {
    reqId: req.id,
    agentId: v.id,
    persona: v.strategy,
    kind: req.kind,
    tIssued: req.tIssued,
    tApplied: w.t,
    decision: d,
    reason: reasonText,
    model: meta.model,
    latencyMs: meta.latencyMs,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    ...(resolvedOutput ? { output: resolvedOutput } : {}),
    ...(resolvedConfidence !== undefined ? { confidence: resolvedConfidence } : {}),
  };
  w.decisionJournal.push(journalEntry);
  if (w.decisionJournal.length > 200) w.decisionJournal.shift();
  const outLead =
    resolvedOutput && !reasonText.includes(resolvedOutput) ? `${resolvedOutput} — ` : '';
  const confTail =
    resolvedConfidence !== undefined && !reasonText.includes('% conf')
      ? ` · ${Math.round(resolvedConfidence * 100)}% conf`
      : '';
  emit(w, 'decision', `${v.id} (${v.strategy}) [${req.kind}]: ${outLead}${reasonText}${confTail}`, {
    vid: v.id,
    reqId: req.id,
    kind: req.kind,
    model: meta.model,
    latencyMs: meta.latencyMs,
  });

  return { ok: true };
}

export function markBrainError(
  w: World,
  agentId: string,
  reqIdOrErrorMsg: string,
  maybeErrorMsg?: string,
): void {
  const isFourArg = typeof maybeErrorMsg === 'string';
  const reqId = isFourArg ? reqIdOrErrorMsg : '';
  const errorMsg = isFourArg ? maybeErrorMsg : reqIdOrErrorMsg;

  w.pendingDecisions = w.pendingDecisions.filter(
    (r) => r.id !== reqId && !(r.agentId === agentId && !reqId),
  );
  const v = w.vehicles.find((x) => x.id === agentId);
  if (!v) return;
  v.brainError = errorMsg;
  v.msg = `Brain error: ${errorMsg}`;
  emit(w, 'brain_error', `${v.id} (${v.strategy}) brain error: ${errorMsg}`, {
    vid: v.id,
    reqId: reqId || undefined,
    error: errorMsg,
  });
}

export function clearBrainError(w: World, agentId: string): void {
  const v = w.vehicles.find((x) => x.id === agentId);
  if (!v) return;
  v.brainError = null;
  if (v.msg.startsWith('Brain error:')) v.msg = '';
}
