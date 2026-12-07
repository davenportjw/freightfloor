import {
  FreightFloorAgentClient,
  PilotLoop,
  type AgentDecision,
  type FloorActionParams,
  type OrderObservation,
  type WorldObservation,
} from '@warehouse/agent-sdk';
import type {
  AgentDirective,
  CommandEchoMessage,
  CommanderTruckSpec,
  CoopMutatorId,
  ForkliftClass,
  ManagerOp,
  RunMode,
  ServerMessage,
  SiteId,
} from '@warehouse/protocol';

export type PilotGoalAction = 'deliver_order' | 'charge' | 'patrol' | 'idle';

export interface PilotGoal {
  action: PilotGoalAction;
  orderId?: number;
  boost?: boolean;
  /** Snapshot of target order coordinates so PilotLoop remembers drop bay after pickup. */
  cachedOrder?: OrderObservation;
}

export interface JoinSessionOptions {
  serverUrl: string;
  apiKey?: string;
  siteId?: SiteId;
  mode?: RunMode;
  chassis?: ForkliftClass;
  roomCode?: string;
  callsign?: string;
  wsUrlOverride?: string;
  model?: string;
  steeringIntervalMs?: number;
  decisionIntervalMs?: number;
}

export interface SessionEventWaitResult {
  delta?: boolean;
  echo?: CommandEchoMessage;
  error?: { code: string; message: string };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function distToPoint(x1: number, y1: number, x2: number, y2: number): number {
  return Math.hypot(x2 - x1, y2 - y1);
}

function scoreOrderPriority(obs: WorldObservation, order: OrderObservation): number {
  const sx = obs.self?.x ?? 20;
  const sy = obs.self?.y ?? 20;
  const pickupDist = distToPoint(sx, sy, order.pickupX, order.pickupY);
  const dropDist = distToPoint(order.pickupX, order.pickupY, order.dropX, order.dropY);
  const totalDist = Math.max(2, pickupDist + dropDist);

  let mult = 1.0;
  if (order.p0) mult *= 3.0;
  if (order.xdockBay) mult *= 1.8;
  if (order.trait === 'perishable' && typeof order.freshness === 'number' && order.freshness < 0.6) {
    mult *= 1.5;
  }
  if (obs.activeCrisis?.targetBays && order.bay && obs.activeCrisis.targetBays.includes(order.bay)) {
    mult *= obs.activeCrisis.multiplier;
  }
  return (order.value * mult) / totalDist;
}

function pickBestOrder(obs: WorldObservation): OrderObservation | null {
  if (obs.orders.length === 0) return null;
  let best = obs.orders[0]!;
  let bestScore = -Infinity;
  for (const o of obs.orders) {
    const s = scoreOrderPriority(obs, o);
    if (s > bestScore) {
      bestScore = s;
      best = o;
    }
  }
  return best;
}

/**
 * Manages the active Freight Floor WebSocket connection, local 10 Hz `PilotLoop`,
 * high-level tactical goal translation, and compact LLM-ready observations.
 */
export class FreightFloorSessionManager {
  private client: FreightFloorAgentClient | null = null;
  private pilot: PilotLoop | null = null;
  private activeServerUrl: string | null = null;
  private goal: PilotGoal = { action: 'idle' };
  private recentErrors: Array<{ at: number; code: string; message: string }> = [];
  private recentEchoes: Array<{ at: number; text: string; executed?: boolean; summary?: string }> = [];
  private closedResolve: (() => void) | null = null;
  private messageListeners = new Set<(msg: ServerMessage) => void>();
  private lastChosenOrderId: number | null = null;
  private lastChosenOrderAtMs = 0;

  private markOrderChosen(orderId: number): void {
    this.lastChosenOrderId = orderId;
    this.lastChosenOrderAtMs = Date.now();
  }

  private pilotOrderId(orderId: number | undefined): number | undefined {
    if (orderId === undefined) return undefined;
    if (this.lastChosenOrderId === orderId && Date.now() - this.lastChosenOrderAtMs < 2_000) {
      return undefined;
    }
    return orderId;
  }

  get isConnected(): boolean {
    return Boolean(this.client?.isConnected);
  }

  get serverUrl(): string | null {
    return this.activeServerUrl;
  }

  get currentGoal(): PilotGoal {
    return { ...this.goal };
  }

  get rawClient(): FreightFloorAgentClient | null {
    return this.client;
  }

  private requireClient(): FreightFloorAgentClient {
    if (!this.client || !this.client.isConnected) {
      throw new Error('Not connected to a Freight Floor warehouse. Call join_warehouse first.');
    }
    return this.client;
  }

  /** Wait briefly for an immediate server reply frame (delta, commandEcho, or error). */
  waitForServerFeedback(
    predicate: (msg: ServerMessage) => boolean,
    timeoutMs = 250,
  ): Promise<SessionEventWaitResult> {
    return new Promise((resolve) => {
      const result: SessionEventWaitResult = {};
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.messageListeners.delete(listener);
        resolve(result);
      };
      const listener = (msg: ServerMessage) => {
        if (msg.type === 'error') {
          result.error = { code: msg.code, message: msg.message };
          finish();
          return;
        }
        if (msg.type === 'commandEcho') {
          result.echo = msg;
        }
        if (msg.type === 'delta') {
          result.delta = true;
        }
        if (predicate(msg)) {
          finish();
        }
      };
      const timer = setTimeout(finish, timeoutMs);
      this.messageListeners.add(listener);
    });
  }

  async join(opts: JoinSessionOptions): Promise<{
    connected: boolean;
    serverUrl: string;
    siteId: SiteId;
    role: string;
    name: string | undefined;
    publicId: string | null;
    externalAgent: boolean;
    vid: string | null;
    mode: RunMode | undefined;
    roomCode: string | undefined;
    observation: ReturnType<FreightFloorSessionManager['observeFloor']>;
  }> {
    if (this.client) {
      await this.leave();
    }

    this.recentErrors = [];
    this.recentEchoes = [];
    this.goal = { action: 'idle' };

    const client = new FreightFloorAgentClient({
      lobbyUrl: opts.serverUrl,
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.siteId ? { prefer: opts.siteId } : {}),
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.roomCode ? { roomCode: opts.roomCode } : {}),
      ...(opts.callsign ? { name: opts.callsign } : {}),
      ...(opts.model ? { model: opts.model } : { model: 'freightfloor-mcp' }),
      ...(opts.wsUrlOverride ? { wsUrlOverride: opts.wsUrlOverride } : {}),
      onMessage: (msg) => {
        for (const fn of this.messageListeners) {
          fn(msg);
        }
      },
      onErrorFrame: (err) => {
        this.recentErrors.push({ at: Date.now(), code: err.code, message: err.message });
        if (this.recentErrors.length > 10) this.recentErrors.shift();
      },
      onCommandEcho: (echo) => {
        this.recentEchoes.push({
          at: Date.now(),
          text: echo.text,
          executed: echo.executed,
          summary: echo.summary,
        });
        if (this.recentEchoes.length > 10) this.recentEchoes.shift();
      },
      onClose: () => {
        this.pilot?.stop();
        if (this.closedResolve) {
          const resolve = this.closedResolve;
          this.closedResolve = null;
          resolve();
        }
      },
    });

    const joined = await client.connect();
    this.client = client;
    this.activeServerUrl = opts.serverUrl;

    if (opts.chassis && !joined.externalAgent) {
      client.setChassis(opts.chassis);
    }

    const pilot = new PilotLoop(client, {
      decisionIntervalMs: opts.decisionIntervalMs ?? 500,
      steeringIntervalMs: opts.steeringIntervalMs ?? 100,
      decide: (obs) => this.computeDecisionForGoal(obs),
    });
    this.pilot = pilot;
    pilot.start();

    return {
      connected: true,
      serverUrl: opts.serverUrl,
      siteId: joined.siteId,
      role: joined.role ?? 'driver',
      name: joined.name,
      publicId: client.currentPublicId ?? joined.publicId ?? null,
      externalAgent: Boolean(joined.externalAgent),
      vid: client.currentVehicleId,
      mode: opts.mode,
      roomCode: opts.roomCode,
      observation: this.observeFloor(),
    };
  }

  async leave(): Promise<{ ok: true; wasConnected: boolean }> {
    const hadClient = this.client !== null;
    const wasConnected = Boolean(this.client?.isConnected);
    if (this.pilot) {
      this.pilot.stop();
      this.pilot = null;
    }
    if (this.client) {
      const waitClosed = wasConnected
        ? new Promise<void>((resolve) => {
            this.closedResolve = resolve;
            setTimeout(() => {
              if (this.closedResolve === resolve) {
                this.closedResolve = null;
                resolve();
              }
            }, 150);
          })
        : Promise.resolve();
      this.client.close();
      await waitClosed;
      this.client = null;
    }
    this.activeServerUrl = null;
    this.goal = { action: 'idle' };
    this.lastChosenOrderId = null;
    this.lastChosenOrderAtMs = 0;
    this.messageListeners.clear();
    return { ok: true, wasConnected: hadClient || wasConnected };
  }

  private computeDecisionForGoal(obs: WorldObservation): AgentDecision {
    const self = obs.self;
    if (!self || obs.commanderSquad?.active) {
      return { action: 'idle', reason: 'No active personal forklift' };
    }

    if (this.goal.action === 'idle') {
      return { action: 'idle', reason: 'Agent goal is idle' };
    }

    if (this.goal.action === 'charge') {
      if (self.battery >= 98 && !self.humanCharging) {
        return { action: 'idle', reason: 'Battery charged' };
      }
      return { action: 'charge', reason: 'Agent requested charge' };
    }

    if (this.goal.action === 'deliver_order') {
      // If carrying cargo, deliver to cached drop bay (PilotLoop prefers self.guide when present).
      if (self.cargoCount > 0) {
        const cached = this.goal.cachedOrder;
        const dropX =
          self.guide?.kind === 'drop' && typeof self.guide.x === 'number'
            ? self.guide.x
            : cached?.dropX ?? 58;
        const dropY =
          self.guide?.kind === 'drop' && typeof self.guide.y === 'number'
            ? self.guide.y
            : cached?.dropY ?? 24;
        return {
          action: 'deliverOrder',
          orderId: typeof cached?.id === 'number' ? cached.id : this.goal.orderId,
          pickupX: cached?.pickupX ?? self.x,
          pickupY: cached?.pickupY ?? self.y,
          dropX,
          dropY,
          boost: Boolean(this.goal.boost),
          reason: `Delivering carried pallet to (${dropX},${dropY})`,
        };
      }

      // Empty forks: look up target order in current open list, or fall back to cached order / best open order.
      let target: OrderObservation | undefined;
      if (this.goal.orderId !== undefined) {
        target = obs.orders.find((o) => Number(o.id) === this.goal.orderId);
      }
      if (!target && this.goal.cachedOrder) {
        target = obs.orders.find((o) => o.id === this.goal.cachedOrder!.id);
      }
      if (!target) {
        target = pickBestOrder(obs) ?? undefined;
      }
      if (!target && this.goal.cachedOrder) {
        const dPickup = distToPoint(
          self.x,
          self.y,
          this.goal.cachedOrder.pickupX + 0.5,
          this.goal.cachedOrder.pickupY + 0.5,
        );
        if (dPickup > 1.8) {
          target = this.goal.cachedOrder;
        }
      }
      if (!target) {
        return { action: 'idle', reason: 'No open orders available' };
      }
      this.goal.cachedOrder = target;
      return {
        action: 'deliverOrder',
        orderId: this.pilotOrderId(typeof target.id === 'number' ? target.id : undefined),
        pickupX: target.pickupX,
        pickupY: target.pickupY,
        dropX: target.dropX,
        dropY: target.dropY,
        boost: Boolean(this.goal.boost),
        reason: `Picking up order #${target.id}`,
      };
    }

    // patrol: autonomous high-level loop (charge when low & empty, else pick & deliver highest priority order)
    if (self.cargoCount === 0 && self.battery < 22) {
      return { action: 'charge', reason: 'Patrol low-battery charge' };
    }
    if (self.cargoCount > 0) {
      const cached = this.goal.cachedOrder;
      const dropX =
        self.guide?.kind === 'drop' && typeof self.guide.x === 'number'
          ? self.guide.x
          : cached?.dropX ?? 58;
      const dropY =
        self.guide?.kind === 'drop' && typeof self.guide.y === 'number'
          ? self.guide.y
          : cached?.dropY ?? 24;
      return {
        action: 'deliverOrder',
        pickupX: cached?.pickupX ?? self.x,
        pickupY: cached?.pickupY ?? self.y,
        dropX,
        dropY,
        boost: Boolean(this.goal.boost),
        reason: 'Patrol delivering carried cargo',
      };
    }
    const best = pickBestOrder(obs);
    if (!best) return { action: 'idle', reason: 'Patrol waiting for orders' };
    this.goal.cachedOrder = best;
    return {
      action: 'deliverOrder',
      orderId: this.pilotOrderId(typeof best.id === 'number' ? best.id : undefined),
      pickupX: best.pickupX,
      pickupY: best.pickupY,
      dropX: best.dropX,
      dropY: best.dropY,
      boost: Boolean(this.goal.boost ?? best.p0),
      reason: `Patrol pursuing order #${best.id}`,
    };
  }

  setPilotGoal(params: { action: PilotGoalAction; orderId?: number; boost?: boolean }): {
    ok: true;
    goal: { action: PilotGoalAction; orderId?: number; boost: boolean };
    resolvedOrder: OrderObservation | null;
    self: { x: number; y: number; battery: number; cargoCount: number } | null;
  } {
    const client = this.requireClient();
    const obs = client.observe();
    if (!obs) {
      throw new Error('Warehouse observation is not ready yet.');
    }
    let resolvedOrder: OrderObservation | null = null;
    if (params.action === 'deliver_order') {
      if (params.orderId !== undefined) {
        resolvedOrder = obs.orders.find((o) => Number(o.id) === params.orderId) ?? null;
      }
      if (!resolvedOrder) {
        resolvedOrder = pickBestOrder(obs);
      }
      if (
        resolvedOrder &&
        typeof resolvedOrder.id === 'number' &&
        obs.self?.fareOfferOrderIds?.includes(resolvedOrder.id)
      ) {
        client.chooseOrder(resolvedOrder.id);
        this.markOrderChosen(resolvedOrder.id);
      }
    }

    this.goal = {
      action: params.action,
      ...(params.orderId !== undefined ? { orderId: params.orderId } : {}),
      boost: Boolean(params.boost),
      ...(resolvedOrder ? { cachedOrder: resolvedOrder } : {}),
    };

    const immediateDecision = this.computeDecisionForGoal(obs);
    this.pilot?.setDecision(immediateDecision);

    return {
      ok: true,
      goal: {
        action: this.goal.action,
        ...(this.goal.orderId !== undefined ? { orderId: this.goal.orderId } : {}),
        boost: Boolean(this.goal.boost),
      },
      resolvedOrder,
      self: obs.self
        ? {
            x: round2(obs.self.x),
            y: round2(obs.self.y),
            battery: round2(obs.self.battery),
            cargoCount: obs.self.cargoCount,
          }
        : null,
    };
  }

  observeFloor() {
    const client = this.requireClient();
    const obs = client.observe();
    if (!obs) {
      throw new Error('No observation available from warehouse session yet.');
    }

    const sx = obs.self?.x ?? 20;
    const sy = obs.self?.y ?? 20;

    const topOrders = [...obs.orders]
      .sort((a, b) => scoreOrderPriority(obs, b) - scoreOrderPriority(obs, a))
      .slice(0, 10)
      .map((o) => ({
        id: o.id,
        value: o.value,
        p0: o.p0,
        distance: round2(distToPoint(sx, sy, o.pickupX, o.pickupY)),
        haulDistance: round2(distToPoint(o.pickupX, o.pickupY, o.dropX, o.dropY)),
        ...(o.trait ? { trait: o.trait } : {}),
        ...(o.freshness !== undefined ? { freshness: round2(o.freshness) } : {}),
        ...(o.zone ? { zone: o.zone } : {}),
        ...(o.bay ? { bay: o.bay } : {}),
        ...(o.xdockBay ? { xdockBay: o.xdockBay, xdockDue: o.xdockDue } : {}),
        ...(o.putawayX !== undefined ? { putaway: true } : {}),
        pickup: { x: o.pickupX, y: o.pickupY },
        drop: { x: o.dropX, y: o.dropY },
      }));

    const nearbySpills = [...obs.hazards]
      .map((h) => ({
        x: h.x,
        y: h.y,
        distance: round2(distToPoint(sx, sy, h.x + 0.5, h.y + 0.5)),
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 10);

    const nearestChargers = [...obs.chargers]
      .map((c) => ({
        x: c.x,
        y: c.y,
        distance: round2(distToPoint(sx, sy, c.x + 0.5, c.y + 0.5)),
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 5);

    const nearbyRivals = [...obs.otherVehicles]
      .map((v) => ({
        id: v.id,
        x: round2(v.x),
        y: round2(v.y),
        distance: round2(distToPoint(sx, sy, v.x, v.y)),
        ...(v.state ? { state: v.state } : {}),
        ...(v.cargoCount !== undefined ? { cargoCount: v.cargoCount } : {}),
        ...(v.isCommanderSquad ? { isCommanderSquad: true } : {}),
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 8);

    const selfSummary = obs.self
      ? {
          id: obs.self.id,
          x: round2(obs.self.x),
          y: round2(obs.self.y),
          angle: round2(obs.self.angle),
          speedNow: round2(obs.self.speedNow),
          battery: round2(obs.self.battery),
          ...(obs.self.humanCharging !== undefined ? { charging: obs.self.humanCharging } : {}),
          cargoCount: obs.self.cargoCount,
          inRange: obs.self.inRange,
          ...(obs.self.chassis ? { chassis: obs.self.chassis } : {}),
          ...(obs.self.sway !== undefined ? { sway: round2(obs.self.sway) } : {}),
          ...(obs.self.swayWarn !== undefined ? { swayWarn: round2(obs.self.swayWarn) } : {}),
          score: obs.self.runPts ?? obs.self.points,
          lifetimePoints: obs.self.points,
          shipped: obs.self.runDeliveries ?? obs.self.shipped,
          ...(obs.self.combo !== undefined ? { combo: obs.self.combo } : {}),
          ...(obs.self.streak !== undefined ? { streak: obs.self.streak } : {}),
          ...(obs.self.runMode ? { runMode: obs.self.runMode } : {}),
          ...(obs.self.runTimeLeft !== undefined ? { runTimeLeft: round2(obs.self.runTimeLeft) } : {}),
          ...(obs.self.runFinished !== undefined ? { runFinished: obs.self.runFinished } : {}),
          ...(obs.self.fareOfferOrderIds ? { fareOfferOrderIds: obs.self.fareOfferOrderIds } : {}),
          ...(obs.self.guide ? { guide: obs.self.guide } : {}),
        }
      : null;

    return {
      siteId: obs.siteId,
      tick: round2(obs.tick),
      phase: obs.phase,
      tier: obs.tier,
      pilotGoal: {
        action: this.goal.action,
        ...(this.goal.orderId !== undefined ? { orderId: this.goal.orderId } : {}),
        boost: Boolean(this.goal.boost),
      },
      self: selfSummary,
      activeCrisis: obs.activeCrisis ?? null,
      coopWave: obs.coopWave ?? null,
      heatRoom: obs.heatRoom ?? null,
      commanderSquad: obs.commanderSquad ?? null,
      evicted: obs.evicted,
      topOrders,
      nearbySpills,
      nearestChargers,
      nearbyRivals,
      offerCards: obs.offerCards,
      activeCards: obs.activeCards,
      stats: {
        shipped: obs.stats.shipped,
        backlog: obs.stats.backlog,
        totalOpenOrders: obs.orders.length,
      },
      ...(this.recentErrors.length > 0 ? { recentErrors: this.recentErrors.slice(-3) } : {}),
    };
  }

  observeCommanderSquad() {
    const client = this.requireClient();
    const obs = client.observe();
    if (!obs) {
      throw new Error('No observation available from warehouse session yet.');
    }

    const squad = obs.commanderSquad ?? null;
    const myPubId = client.currentPublicId;
    const squadVidSet = new Set(squad?.squadVids ?? []);
    const squadTrucks = obs.otherVehicles.filter(
      (v) =>
        squadVidSet.has(v.id) ||
        (v.isCommanderSquad === true && (!myPubId || v.commanderId === myPubId)),
    );

    const trucks = squadTrucks.map((v) => ({
      vid: v.id,
      x: round2(v.x),
      y: round2(v.y),
      state: v.state ?? 'unknown',
      battery: v.battery !== undefined ? round2(v.battery) : null,
      cargoCount: v.cargoCount ?? 0,
      strategy: v.strategy ?? null,
      chassis: v.chassis ?? null,
      deliveries: v.deliveries ?? v.shipped ?? 0,
      incidents: v.incidents ?? 0,
      ...(v.msg ? { statusMessage: v.msg } : {}),
      ...(v.tactics ? { tactics: v.tactics } : {}),
      ...(v.directive ? { directive: v.directive } : {}),
    }));

    const bottlenecks: string[] = [];
    for (const t of trucks) {
      if (t.battery !== null && t.battery < 25) {
        bottlenecks.push(`${t.vid} low battery (${t.battery}%) — consider immediateTask: "charge_now"`);
      }
      if (t.state === 'idle') {
        bottlenecks.push(`${t.vid} is idle — check focusZones/focusBays or assign immediateTask`);
      }
    }

    const openP0Orders = obs.orders
      .filter((o) => o.p0)
      .slice(0, 10)
      .map((o) => ({
        id: o.id,
        zone: o.zone ?? null,
        bay: o.bay ?? null,
        value: o.value,
        ...(o.trait ? { trait: o.trait } : {}),
        ...(o.freshness !== undefined ? { freshness: round2(o.freshness) } : {}),
        pickup: { x: o.pickupX, y: o.pickupY },
        drop: { x: o.dropX, y: o.dropY },
      }));

    if (openP0Orders.length >= 3) {
      bottlenecks.push(`${openP0Orders.length} open P0 orders — consider setting priority: "p0_first"`);
    }

    const zoneCounts = new Map<string, number>();
    for (const o of obs.orders) {
      if (!o.zone) continue;
      zoneCounts.set(o.zone, (zoneCounts.get(o.zone) ?? 0) + 1);
    }
    const topZone = [...zoneCounts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (topZone && topZone[1] >= 8) {
      bottlenecks.push(`Zone ${topZone[0]} backlog spike (${topZone[1]} open orders)`);
    }
    if (obs.activeCrisis) {
      bottlenecks.push(
        `Active crisis: ${obs.activeCrisis.label} (${obs.activeCrisis.multiplier}x on bays ${obs.activeCrisis.targetBays.join(', ')})`,
      );
    }

    const timeLeftSec =
      squad && squad.active && !squad.finished
        ? Math.max(0, round2(squad.runEndsAt - obs.tick))
        : 0;

    return {
      siteId: obs.siteId,
      tick: round2(obs.tick),
      squad: squad
        ? {
            ...squad,
            timeLeftSec,
          }
        : null,
      trucks,
      bottlenecks,
      openP0Orders,
      totalOpenOrders: obs.orders.length,
      activeCrisis: obs.activeCrisis ?? null,
      floorOrders: obs.floorOrders ?? null,
      ...(this.recentEchoes.length > 0 ? { recentEchoes: this.recentEchoes.slice(-3) } : {}),
      ...(this.recentErrors.length > 0 ? { recentErrors: this.recentErrors.slice(-3) } : {}),
    };
  }

  keepCards(cardIds: string[]): { ok: true; keptCardIds: string[] } {
    const client = this.requireClient();
    client.keepCards(cardIds);
    return { ok: true, keptCardIds: cardIds };
  }

  chooseOrder(orderId: number): { ok: true; orderId: number } {
    const client = this.requireClient();
    client.chooseOrder(orderId);
    this.markOrderChosen(orderId);
    return { ok: true, orderId };
  }

  async setChassis(chassis: ForkliftClass) {
    const client = this.requireClient();
    const wait = this.waitForServerFeedback((m) => m.type === 'delta' || m.type === 'error', 150);
    client.setChassis(chassis);
    const fb = await wait;
    if (fb.error) {
      throw new Error(`set_chassis rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return { ok: true, chassis };
  }

  async honk() {
    const client = this.requireClient();
    const wait = this.waitForServerFeedback((m) => m.type === 'error', 100);
    client.honk();
    const fb = await wait;
    if (fb.error) {
      throw new Error(`honk rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return { ok: true };
  }

  async startCoopWave() {
    const client = this.requireClient();
    const wait = this.waitForServerFeedback(
      (m) => (m.type === 'delta' && Boolean(m.coopWave?.active)) || m.type === 'error',
      250,
    );
    client.startCoopWave();
    const fb = await wait;
    if (fb.error) {
      throw new Error(`start_coop_wave rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return { ok: true, coopWave: client.observe()?.coopWave ?? null };
  }

  async voteCoopPerk(mutator: CoopMutatorId) {
    const client = this.requireClient();
    const wait = this.waitForServerFeedback((m) => m.type === 'delta' || m.type === 'error', 200);
    client.voteCoopPerk(mutator);
    const fb = await wait;
    if (fb.error) {
      throw new Error(`vote_coop_perk rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return { ok: true, mutator, coopWave: client.observe()?.coopWave ?? null };
  }

  async joinHeatRoom(roomCode: string) {
    const client = this.requireClient();
    const norm = roomCode.trim().toUpperCase();
    const wait = this.waitForServerFeedback(
      (m) => (m.type === 'delta' && m.heatRoom?.roomCode === norm) || m.type === 'error',
      250,
    );
    client.joinHeatRoom(norm);
    const fb = await wait;
    if (fb.error) {
      throw new Error(`joinHeatRoom rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return { ok: true, roomCode: norm, heatRoom: client.observe()?.heatRoom ?? null };
  }

  async startHeat(roomCode?: string) {
    const client = this.requireClient();
    const obs = client.observe();
    const code = (roomCode ?? obs?.heatRoom?.roomCode ?? obs?.self?.heatRoomCode ?? '').trim().toUpperCase();
    if (!code) {
      throw new Error('No active Blitz Heat room code. Pass roomCode or join a heat room first.');
    }
    const wait = this.waitForServerFeedback((m) => m.type === 'delta' || m.type === 'error', 250);
    client.startHeatRoom(code);
    const fb = await wait;
    if (fb.error) {
      throw new Error(`start_heat rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return { ok: true, roomCode: code, heatRoom: client.observe()?.heatRoom ?? null };
  }

  async startCommanderRun(trucks: CommanderTruckSpec[]) {
    const client = this.requireClient();
    // Pause personal driving since Shift Commander releases the driver seat and spawns 3 CMD-* trucks.
    this.goal = { action: 'idle' };
    this.pilot?.setDecision({ action: 'idle', reason: 'Switched to Shift Commander' });
    const wait = this.waitForServerFeedback(
      (m) => (m.type === 'delta' && Boolean(m.commanderSquad?.active)) || m.type === 'error',
      300,
    );
    client.startCommanderRun(trucks);
    const fb = await wait;
    if (fb.error) {
      throw new Error(`start_commander_run rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return {
      ok: true,
      ...this.observeCommanderSquad(),
    };
  }

  async commandSquadTruck(vid: string, directive: AgentDirective) {
    const client = this.requireClient();
    const wait = this.waitForServerFeedback(
      (m) => m.type === 'commandEcho' || m.type === 'error',
      250,
    );
    client.commanderOrder(vid, directive);
    const fb = await wait;
    if (fb.error) {
      throw new Error(`command_squad_truck rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return {
      ok: true,
      vid,
      directive,
      echo: fb.echo?.text ?? null,
    };
  }

  async floorAction(op: ManagerOp, params?: FloorActionParams) {
    const client = this.requireClient();
    const wait = this.waitForServerFeedback(
      (m) => m.type === 'commandEcho' || m.type === 'error',
      150,
    );
    client.floorAction(op, params);
    const fb = await wait;
    if (fb.error) {
      throw new Error(`floor_action rejected (${fb.error.code}): ${fb.error.message}`);
    }
    return {
      ok: true,
      op,
      ...(params?.x !== undefined ? { x: params.x } : {}),
      ...(params?.y !== undefined ? { y: params.y } : {}),
      ...(params?.dispatch ? { dispatch: params.dispatch } : {}),
      ...(fb.echo ? { echo: fb.echo.text } : {}),
    };
  }
}
