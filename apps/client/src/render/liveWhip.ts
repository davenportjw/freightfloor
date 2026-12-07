/**
 * Visual-only spring-damped cargo sway estimator for live multiplayer mode.
 *
 * Derives lateral cargo stack lean purely from smoothed render poses (centripetal yaw-rate × speed
 * plus braking deceleration excitation), outputting a `CargoLean` for `vehicleParts()`. Uses the
 * same chained-boundary spring concept as Floor Trials without importing anything from `trials/`.
 * Returns flat zero lean whenever `reducedMotion` is true or `enabled` is false.
 */
import { wrapAngle, type Pose } from './motion.js';
import { CARGO_SWAY_LEAN, type CargoLean } from './vehicles.js';

/** Higher tiers bend disproportionately more (a carried stack whips into an S-curve). */
const LEAN_CURVE = 1.15;
/** First-boundary spring stiffness (1/s²); upper boundaries soften as `WHIP_K / k`. */
const WHIP_K = 280;
/** Underdamped spring ratio (< 1 gives a gentle overshoot settle). */
const WHIP_ZETA = 0.46;
/** Fixed integration substep (ms) for frame-rate-independent stability. */
const WHIP_SUBSTEP_MS = 8;
/** Maximum normalized sway amplitude in live multiplayer (expressive without looking broken). */
export const LIVE_MAX_SWAY = 0.85;
/** Ignore pose jumps larger than this (teleport / site hop), in tiles. */
const TELEPORT_TILES = 1.5;
/** Velocity / yaw-rate smoothing time constants (ms). */
const SPEED_TAU_MS = 85;
const YAW_TAU_MS = 85;
/** Drop unseen vehicles after this duration (ms). */
const STALE_MS = 5000;
/** Scales centripetal acceleration (yawRate * speed, tiles/s²) into normalized sway. */
const CENTRIPETAL_GAIN = 0.14;
/** Scales braking deceleration excitation into a subtle settling impulse. */
const BRAKE_GAIN = 0.032;

/** Returns a flat (zero-offset) `CargoLean` for `cargoCount` stacked pallets. */
export function flatCargoLean(cargoCount: number): CargoLean {
  const n = Math.max(0, Math.floor(cargoCount));
  return { tiers: new Array<number>(n + 1).fill(0), warn: 0 };
}

function liveLeanTarget(sway: number, k: number): number {
  return sway * CARGO_SWAY_LEAN * Math.pow(k, LEAN_CURVE);
}

/** Deterministic ±1 sign tie-breaker per vehicle id for straight-line brake settle. */
function idSign(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return (h & 1) === 0 ? 1 : -1;
}

interface VehicleWhipEntry {
  x: number;
  y: number;
  a: number;
  speed: number;
  yawRate: number;
  lastMs: number;
  /** Per-boundary lateral offsets (tiles); `[0]` is the fork carriage and stays 0. */
  tiers: number[];
  /** Per-boundary lateral velocities (tiles/s). */
  vel: number[];
  /** Normalized tip warning (0..1) from authoritative server sway when present. */
  warn: number;
}

export interface LiveWhipUpdateOptions {
  reducedMotion?: boolean;
  enabled?: boolean;
  braking?: boolean;
  /** Optional authoritative server load sway (blends/defers to sim physics when finite). */
  serverSway?: number;
  /** Optional authoritative server load sway warning (`0..1`) driving the red tipping flash. */
  serverSwayWarn?: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function resolveServerWarn(serverSway: number, serverSwayWarn?: number): number {
  if (typeof serverSwayWarn === 'number' && Number.isFinite(serverSwayWarn)) {
    return clamp01(serverSwayWarn);
  }
  return clamp01((Math.abs(serverSway) - 0.55) / 0.4);
}

/**
 * Per-vehicle spring-damped cargo sway tracker driven exclusively by smoothed client poses.
 * Never mutates sim state or clocks.
 */
export class LiveStackWhip {
  private readonly entries = new Map<string, VehicleWhipEntry>();
  private calls = 0;

  /**
   * Advance one vehicle's visual cargo lean at `nowMs` and return a `CargoLean` ready for
   * `vehicleParts()`. Always returns flat zero lean under `reducedMotion` or `!enabled`.
   */
  update(
    id: string,
    pose: Pose,
    cargoCount: number,
    nowMs: number,
    opts: LiveWhipUpdateOptions = {},
  ): CargoLean {
    const n = Math.max(0, Math.floor(cargoCount));
    const suppressed = Boolean(opts.reducedMotion) || opts.enabled === false;
    const hasServerSway =
      typeof opts.serverSway === 'number' && Number.isFinite(opts.serverSway);
    const serverSway = hasServerSway
      ? Math.max(-1.15, Math.min(1.15, opts.serverSway!))
      : 0;
    const nextWarn =
      !suppressed && n > 0 && hasServerSway
        ? resolveServerWarn(serverSway, opts.serverSwayWarn)
        : 0;
    const prev = this.entries.get(id);

    if (!prev) {
      const tiers = new Array<number>(n + 1).fill(0);
      if (!suppressed && n > 0 && hasServerSway) {
        for (let k = 1; k <= n; k++) {
          tiers[k] = liveLeanTarget(serverSway, k);
        }
      }
      this.entries.set(id, {
        x: pose.x,
        y: pose.y,
        a: pose.a,
        speed: 0,
        yawRate: 0,
        lastMs: nowMs,
        tiers,
        vel: new Array<number>(n + 1).fill(0),
        warn: nextWarn,
      });
      this.maybePrune(nowMs);
      return { tiers: tiers.slice(), warn: nextWarn };
    }

    const dtMs = nowMs - prev.lastMs;
    if (dtMs > 0) {
      const dx = pose.x - prev.x;
      const dy = pose.y - prev.y;
      const dist = Math.hypot(dx, dy);

      if (dist > TELEPORT_TILES) {
        prev.speed = 0;
        prev.yawRate = 0;
        prev.tiers = new Array<number>(n + 1).fill(0);
        prev.vel = new Array<number>(n + 1).fill(0);
        prev.warn = nextWarn;
        if (!suppressed && n > 0 && hasServerSway) {
          for (let k = 1; k <= n; k++) {
            prev.tiers[k] = liveLeanTarget(serverSway, k);
          }
        }
      } else {
        const dtSec = Math.max(1e-3, Math.min(0.1, dtMs / 1000));
        const along = dx * Math.cos(pose.a) + dy * Math.sin(pose.a);
        const signedSpeed = along / dtSec;
        const prevSpeed = prev.speed;
        prev.speed += (signedSpeed - prev.speed) * (1 - Math.exp(-dtMs / SPEED_TAU_MS));
        const accel = (prev.speed - prevSpeed) / dtSec;

        const dA = wrapAngle(pose.a - prev.a);
        const rawYaw = dA / dtSec;
        prev.yawRate += (rawYaw - prev.yawRate) * (1 - Math.exp(-dtMs / YAW_TAU_MS));

        // Resize spring chain for current cargo stack depth.
        while (prev.tiers.length < n + 1) {
          prev.tiers.push(0);
          prev.vel.push(0);
        }
        prev.tiers.length = n + 1;
        prev.vel.length = n + 1;

        if (suppressed || n === 0) {
          for (let k = 0; k <= n; k++) {
            prev.tiers[k] = 0;
            prev.vel[k] = 0;
          }
          prev.warn = 0;
        } else {
          let sway: number;
          if (hasServerSway) {
            // Defer cleanly to authoritative sim load-sway physics on human vehicles.
            sway = serverSway;
            prev.warn = nextWarn;
          } else {
            // Centripetal lateral force throws the stack toward the outside of the turn (-yawRate * speed).
            const centripetal = -prev.yawRate * prev.speed * CENTRIPETAL_GAIN;
            // Hard braking transfers load forward, amplifying turn sway or giving a brief settle jolt.
            const isDecel =
              (Math.abs(prevSpeed) > 0.25 && Math.sign(accel) === -Math.sign(prevSpeed)) ||
              (Boolean(opts.braking) && Math.abs(prev.speed) > 0.25);
            const brakingDecel = isDecel ? Math.min(18, Math.abs(accel)) : 0;
            const brakeDir = Math.abs(prev.yawRate) > 0.08 ? -Math.sign(prev.yawRate * (prev.speed || 1)) : idSign(id) * 0.35;
            const brakeSway = brakingDecel * BRAKE_GAIN * brakeDir;
            sway = Math.max(-LIVE_MAX_SWAY, Math.min(LIVE_MAX_SWAY, centripetal + brakeSway));
            prev.warn = 0;
          }

          let left = Math.max(0, Math.min(100, dtMs));
          while (left > 0) {
            const h = Math.min(WHIP_SUBSTEP_MS, left) / 1000;
            left -= WHIP_SUBSTEP_MS;
            for (let k = 1; k <= n; k++) {
              const K = WHIP_K / k;
              const C = 2 * WHIP_ZETA * Math.sqrt(K);
              const target = prev.tiers[k - 1]! + (liveLeanTarget(sway, k) - liveLeanTarget(sway, k - 1));
              prev.vel[k] = prev.vel[k]! + (K * (target - prev.tiers[k]!) - C * prev.vel[k]!) * h;
              prev.tiers[k] = prev.tiers[k]! + prev.vel[k]! * h;
            }
          }
        }
      }

      prev.x = pose.x;
      prev.y = pose.y;
      prev.a = pose.a;
      prev.lastMs = nowMs;
    } else if (suppressed) {
      prev.tiers = new Array<number>(n + 1).fill(0);
      prev.vel = new Array<number>(n + 1).fill(0);
      prev.warn = 0;
    } else {
      if (prev.tiers.length !== n + 1) {
        while (prev.tiers.length < n + 1) {
          prev.tiers.push(0);
          prev.vel.push(0);
        }
        prev.tiers.length = n + 1;
        prev.vel.length = n + 1;
      }
      if (hasServerSway) prev.warn = nextWarn;
    }

    this.maybePrune(nowMs);
    if (suppressed) return flatCargoLean(n);
    return { tiers: prev.tiers.slice(), warn: prev.warn };
  }

  /** Latest computed lean for `id`, if tracked. */
  get(id: string): CargoLean | undefined {
    const e = this.entries.get(id);
    return e ? { tiers: e.tiers.slice(), warn: e.warn } : undefined;
  }

  /** Remove state for vehicles no longer present in the world. */
  prune(activeIds: ReadonlySet<string>): void {
    for (const id of this.entries.keys()) {
      if (!activeIds.has(id)) this.entries.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  private maybePrune(nowMs: number): void {
    if (++this.calls % 256) return;
    for (const [id, e] of this.entries) {
      if (nowMs - e.lastMs > STALE_MS) this.entries.delete(id);
    }
  }
}
