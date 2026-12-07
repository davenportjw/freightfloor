import type { FloorObservation, FreightFloorAgentClient } from './client.js';
import { computeSteeringControls } from './steering.js';

export type AgentDecision =
  | {
      action: 'driveTo';
      x: number;
      y: number;
      boost?: boolean;
      interactWhenClose?: boolean;
      reason?: string;
    }
  | {
      action: 'deliverOrder';
      orderId?: number;
      pickupX: number;
      pickupY: number;
      dropX: number;
      dropY: number;
      boost?: boolean;
      reason?: string;
    }
  | {
      action: 'charge';
      x?: number;
      y?: number;
      reason?: string;
    }
  | {
      action: 'keepCards';
      cardIds: string[];
      reason?: string;
    }
  | {
      action: 'idle';
      reason?: string;
    };

export interface PilotLoopOptions {
  /** Async strategy callback (call your own LLM, RL model, or heuristic here). */
  decide: (obs: FloorObservation) => Promise<AgentDecision> | AgentDecision;
  /** How often `decide()` is invoked in ms (default 1000ms = 1 Hz). */
  decisionIntervalMs?: number;
  /** Local steering tick interval in ms (default 100ms = 10 Hz). */
  steeringIntervalMs?: number;
  /** Optional error callback if `decide()` throws. */
  onDecisionError?: (err: unknown) => void;
}

/**
 * Local 10 Hz steering harness paired with a low-frequency (e.g. 1 Hz) async `decide()` callback.
 * Keeps real-time forklift steering smooth on the user's machine while their LLM thinks at its own pace.
 */
export class PilotLoop {
  private steerTimer: ReturnType<typeof setInterval> | null = null;
  private decideTimer: ReturnType<typeof setInterval> | null = null;
  private deciding = false;
  private currentDecision: AgentDecision | null = null;
  private stuckTicks = 0;
  private lastInteractAtMs = 0;
  private lastCargoCount = 0;
  private lastCargoChangeAtMs = 0;

  constructor(
    private readonly client: FreightFloorAgentClient,
    private readonly opts: PilotLoopOptions,
  ) {}

  get isRunning(): boolean {
    return this.steerTimer !== null || this.decideTimer !== null;
  }

  getCurrentDecision(): AgentDecision | null {
    return this.currentDecision;
  }

  /** Immediately update the active steering decision without waiting for the next decide tick. */
  setDecision(decision: AgentDecision | null): void {
    this.currentDecision = decision;
  }

  start(): void {
    if (this.steerTimer || this.decideTimer) return;
    const steerMs = Math.max(50, this.opts.steeringIntervalMs ?? 100);
    const decideMs = Math.max(200, this.opts.decisionIntervalMs ?? 1_000);

    const runDecision = async () => {
      if (this.deciding || !this.client.isConnected) return;
      const obs = this.client.getObservation();
      if (!obs || !obs.self || obs.evicted || obs.self.runFinished) return;
      this.deciding = true;
      try {
        const decision = await this.opts.decide(obs);
        this.currentDecision = decision;
        if (decision.action === 'keepCards' && decision.cardIds.length > 0) {
          this.client.keepCards(decision.cardIds);
        } else if (
          decision.action === 'deliverOrder' &&
          typeof decision.orderId === 'number' &&
          obs.self?.fareOfferOrderIds?.includes(decision.orderId)
        ) {
          this.client.chooseOrder(decision.orderId);
        }
      } catch (err) {
        this.opts.onDecisionError?.(err);
      } finally {
        this.deciding = false;
      }
    };

    void runDecision();
    this.decideTimer = setInterval(() => {
      void runDecision();
    }, decideMs);

    this.steerTimer = setInterval(() => {
      this.steerStep();
    }, steerMs);
  }

  stop(): void {
    if (this.steerTimer) {
      clearInterval(this.steerTimer);
      this.steerTimer = null;
    }
    if (this.decideTimer) {
      clearInterval(this.decideTimer);
      this.decideTimer = null;
    }
  }

  private steerStep(): void {
    if (!this.client.isConnected) return;
    const obs = this.client.getObservation();
    if (!obs?.self) return;
    if (obs.evicted || obs.self.runFinished) {
      this.client.sendInput({ up: false, down: false, left: false, right: false });
      return;
    }
    const self = obs.self;
    const nowMs = Date.now();
    if (self.cargoCount !== this.lastCargoCount) {
      this.lastCargoCount = self.cargoCount;
      this.lastCargoChangeAtMs = nowMs;
    }
    const decision = this.currentDecision;

    if (!decision || decision.action === 'idle' || decision.action === 'keepCards') {
      this.client.sendInput({ up: false, down: false, left: false, right: false });
      return;
    }

    if (decision.action === 'charge') {
      if (self.humanCharging) {
        // Stay parked with no directional input so charging is not interrupted.
        this.client.sendInput({ up: false, down: false, left: false, right: false });
        return;
      }
      let cx = decision.x;
      let cy = decision.y;
      if (cx === undefined || cy === undefined) {
        if (self.guide?.kind === 'charge' && typeof self.guide.x === 'number' && typeof self.guide.y === 'number') {
          cx = self.guide.x;
          cy = self.guide.y;
        } else if (obs.chargers.length > 0) {
          const freeChargers = obs.chargers.filter(
            (c) =>
              !obs.otherVehicles.some(
                (v) => Math.hypot(v.x - (c.x + 0.5), v.y - (c.y + 0.5)) < 1.15,
              ),
          );
          const pool = freeChargers.length > 0 ? freeChargers : obs.chargers;
          let best = pool[0];
          let bestDist = Infinity;
          for (const c of pool) {
            const d = Math.hypot(c.x + 0.5 - self.x, c.y + 0.5 - self.y);
            if (d < bestDist) {
              bestDist = d;
              best = c;
            }
          }
          cx = best.x;
          cy = best.y;
        } else {
          cx = 12;
          cy = 40;
        }
      }
      const { controls, distance, nextStuckTicks } = computeSteeringControls({
        vx: self.x,
        vy: self.y,
        angle: self.angle,
        speedNow: self.speedNow,
        targetX: cx,
        targetY: cy,
        stuckTicks: this.stuckTicks,
        arrivalRadius: 0.4,
        obstacles: obs.otherVehicles,
        hazards: obs.hazards,
        stunned: typeof self.stunnedUntil === 'number' && self.stunnedUntil > obs.tick,
      });
      this.stuckTicks = nextStuckTicks;
      this.client.sendInput({ ...controls, boost: false });
      if (distance <= 0.95 && nowMs - this.lastInteractAtMs >= 600) {
        this.lastInteractAtMs = nowMs;
        this.client.interact();
      }
      return;
    }

    let targetX: number;
    let targetY: number;
    let shouldInteract = true;
    const boost = Boolean(decision.boost);

    if (decision.action === 'driveTo') {
      targetX = decision.x;
      targetY = decision.y;
      shouldInteract = decision.interactWhenClose !== false;
    } else {
      // deliverOrder: head to drop/stow bay when carrying cargo, otherwise pickup coordinates
      if (self.cargoCount > 0) {
        targetX = self.guide?.kind === 'drop' && typeof self.guide.x === 'number'
          ? self.guide.x
          : decision.dropX;
        targetY = self.guide?.kind === 'drop' && typeof self.guide.y === 'number'
          ? self.guide.y
          : decision.dropY;
      } else {
        targetX = decision.pickupX;
        targetY = decision.pickupY;
      }
    }

    const { controls, distance, nextStuckTicks, clearAhead, inEscape } = computeSteeringControls({
      vx: self.x,
      vy: self.y,
      angle: self.angle,
      speedNow: self.speedNow,
      targetX,
      targetY,
      stuckTicks: this.stuckTicks,
      obstacles: obs.otherVehicles,
      hazards: obs.hazards,
      stunned: typeof self.stunnedUntil === 'number' && self.stunnedUntil > obs.tick,
    });
    this.stuckTicks = nextStuckTicks;

    // Sim treats any contact while boost is held as a crash regardless of speed.
    // Only engage boost on clear, aligned straight legs well after pickup/drop.
    const safeBoost =
      boost &&
      clearAhead &&
      !inEscape &&
      self.battery > 25 &&
      nowMs - this.lastInteractAtMs >= 1_200 &&
      nowMs - this.lastCargoChangeAtMs >= 1_200;

    this.client.sendInput({
      ...controls,
      boost: safeBoost,
    });

    // Only interact when actually at the intended target (never on a stale inRange right after pickup)
    // and debounce so one arrival cannot double-toggle pickup + drop.
    const inTargetReach =
      distance <= 1.85 || (self.guide?.inRange === true && distance <= 2.35);
    if (shouldInteract && inTargetReach && nowMs - this.lastInteractAtMs >= 600) {
      this.lastInteractAtMs = nowMs;
      this.client.interact();
    }
  }
}
