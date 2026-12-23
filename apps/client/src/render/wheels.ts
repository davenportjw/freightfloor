/**
 * Client-only wheel animation state: how far each vehicle has rolled (for spinning wheel hubs)
 * and an estimated steering angle (for the counterbalance / reach steer wheels), derived purely
 * from the smoothed render poses. Visual only — never fed back into the sim.
 */
import { wrapAngle, type Pose } from './motion.js';

export interface WheelMotion {
  /** Signed distance rolled along the heading (tiles); a wheel of radius r has turned travel / r rad. */
  travel: number;
  /** Steering angle (rad, + = turning toward +heading rotation); 0 when driving straight. */
  steer: number;
  /**
   * Body pitch (rad, + = nose down): the truck dips forward when braking and squats back when
   * accelerating, and the mast sways with it. Derived from the smoothed longitudinal acceleration.
   */
  pitch?: number;
  /**
   * Body lateral roll (rad, + = lean toward +y normal; outward lean during cornering),
   * amplified slightly by fork height and clamped to ±MAX_ROLL.
   */
  roll?: number;
  /** Damped vertical suspension bounce offset (iso-px), clamped to ±MAX_SUSPENSION_Z. */
  suspensionZ?: number;
  /** Smooth reverse look-back factor (`-1..1`) while reversing; 0 when moving forward or stopped. */
  reverseLook?: number;
}

/** Wheelbase used to turn yaw rate into an Ackermann steer angle (tiles). */
const WHEELBASE_TILES = 0.48;
/** Max visual steer lock (rad). */
export const MAX_STEER = 0.75;
/** Ignore pose jumps larger than this (teleport / respawn / site hop), in tiles. */
const TELEPORT_TILES = 1.5;
/** Steer smoothing time constant (ms). */
const STEER_TAU_MS = 140;
/** Drop vehicles not seen for this long (ms). */
const STALE_MS = 5000;
/** Pitch per tile/s² of deceleration (rad), clamped to ±MAX_PITCH. */
const PITCH_PER_ACCEL = 0.012;
export const MAX_PITCH = 0.06;
/** Lateral roll per tile/s² of centrifugal acceleration (rad), clamped to ±MAX_ROLL. */
const ROLL_PER_LAT_ACCEL = 0.0055;
export const MAX_ROLL = 0.085;
/** Maximum vertical suspension bounce displacement in iso-px. */
export const MAX_SUSPENSION_Z = 1.8;
/** Speed / pitch / roll / reverse-look smoothing time constants (ms). */
const SPEED_TAU_MS = 90;
const PITCH_TAU_MS = 160;
const ROLL_TAU_MS = 135;
const REVERSE_LOOK_TAU_MS = 160;
/** Analytical damped harmonic spring constants for vertical suspension bounce. */
const SUSP_OMEGA = 16;
const SUSP_DAMP = 13.44; // zeta = 0.42
const SUSP_ALPHA = SUSP_DAMP * 0.5;
const SUSP_OMEGA_D = Math.sqrt(SUSP_OMEGA * SUSP_OMEGA - SUSP_ALPHA * SUSP_ALPHA);
const SUSP_IMPULSE_VEL = 22;
const SUSP_MAX_VEL = 60;

interface Entry {
  x: number;
  y: number;
  a: number;
  travel: number;
  steer: number;
  speed: number;
  pitch: number;
  roll: number;
  suspZ: number;
  suspVel: number;
  reverseLook: number;
  lastLookSide: number;
  ms: number;
}

export class WheelOdometer {
  private readonly s = new Map<string, Entry>();
  private readonly pendingKicks = new Map<string, number>();
  private calls = 0;

  /** Inject a vertical suspension impulse (negative = heavy squat, positive = upward rebound). */
  kickSuspension(id: string, impulse: number): void {
    if (!Number.isFinite(impulse) || impulse === 0) return;
    const e = this.s.get(id);
    if (!e) {
      const prev = this.pendingKicks.get(id) ?? 0;
      this.pendingKicks.set(id, Math.max(-3, Math.min(3, prev + impulse)));
      return;
    }
    e.suspVel = Math.max(
      -SUSP_MAX_VEL,
      Math.min(SUSP_MAX_VEL, e.suspVel + impulse * SUSP_IMPULSE_VEL),
    );
  }

  /** Advance one vehicle to its current render pose and return its wheel motion. */
  update(id: string, p: Pose, nowMs: number, fork?: number): WheelMotion {
    const e = this.s.get(id);
    if (!e) {
      const pending = this.pendingKicks.get(id) ?? 0;
      if (pending !== 0) this.pendingKicks.delete(id);
      const initVel = Math.max(
        -SUSP_MAX_VEL,
        Math.min(SUSP_MAX_VEL, pending * SUSP_IMPULSE_VEL),
      );
      this.s.set(id, {
        x: p.x,
        y: p.y,
        a: p.a,
        travel: 0,
        steer: 0,
        speed: 0,
        pitch: 0,
        roll: 0,
        suspZ: 0,
        suspVel: initVel,
        reverseLook: 0,
        lastLookSide: 1,
        ms: nowMs,
      });
      this.maybePrune(nowMs);
      return { travel: 0, steer: 0, pitch: 0, roll: 0, suspensionZ: 0, reverseLook: 0 };
    }
    const dtMs = nowMs - e.ms;
    if (dtMs > 0) {
      const dx = p.x - e.x;
      const dy = p.y - e.y;
      const dist = Math.hypot(dx, dy);
      const sec = Math.min(0.1, dtMs / 1000);
      if (dist < TELEPORT_TILES) {
        // Signed by whether we moved along or against the heading (reversing spins backwards).
        const along = dx * Math.cos(p.a) + dy * Math.sin(p.a);
        const ds = along >= 0 ? dist : -dist;
        e.travel += ds;
        const dA = wrapAngle(p.a - e.a);
        let target = 0;
        if (Math.abs(ds) > 1e-4) target = Math.atan((WHEELBASE_TILES * dA) / ds);
        else if (Math.abs(dA) > 1e-4) target = Math.sign(dA) * MAX_STEER; // pivot on the spot
        target = Math.max(-MAX_STEER, Math.min(MAX_STEER, target));
        const k = 1 - Math.exp(-dtMs / STEER_TAU_MS);
        e.steer += (target - e.steer) * k;
        // Longitudinal speed (tiles/s, signed) → acceleration → pitch (braking dips the nose).
        const rawSec = dtMs / 1000;
        const prevSpeed = e.speed;
        e.speed += (ds / rawSec - e.speed) * (1 - Math.exp(-dtMs / SPEED_TAU_MS));
        const accel = (e.speed - prevSpeed) / rawSec;
        // Inertia pitches the body against the acceleration: braking forward (or speeding up in
        // reverse) dips the nose; accelerating forward (or braking in reverse) squats the rear.
        const pitchTarget = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, -accel * PITCH_PER_ACCEL));
        e.pitch += (pitchTarget - e.pitch) * (1 - Math.exp(-dtMs / PITCH_TAU_MS));

        // Centrifugal lateral body roll: turning at speed leans outward, amplified by fork height.
        const yawRate = dA / rawSec;
        const latAccel = e.speed * yawRate;
        const forkClamped =
          typeof fork === 'number' && Number.isFinite(fork) ? Math.max(0, Math.min(1, fork)) : 0;
        const forkAmp = 1 + forkClamped * 0.35;
        const rollTarget = Math.max(
          -MAX_ROLL,
          Math.min(MAX_ROLL, -latAccel * ROLL_PER_LAT_ACCEL * forkAmp),
        );
        e.roll += (rollTarget - e.roll) * (1 - Math.exp(-dtMs / ROLL_TAU_MS));

        // Smooth operator shoulder-check factor when reversing.
        if (Math.abs(e.steer) > 0.06) e.lastLookSide = Math.sign(e.steer);
        const reverseTarget =
          e.speed < -0.18 ? e.lastLookSide * Math.min(1, (-e.speed - 0.15) / 0.9) : 0;
        e.reverseLook += (reverseTarget - e.reverseLook) * (1 - Math.exp(-dtMs / REVERSE_LOOK_TAU_MS));
        if (Math.abs(e.reverseLook) < 1e-3 && reverseTarget === 0) e.reverseLook = 0;
        e.reverseLook = Math.max(-1, Math.min(1, e.reverseLook));
      }

      // Damped vertical suspension spring bounce (runs even when parked on pick/drop/bump).
      if (Math.abs(e.suspZ) > 1e-4 || Math.abs(e.suspVel) > 1e-3) {
        const x0 = e.suspZ;
        const v0 = e.suspVel;
        const decay = Math.exp(-SUSP_ALPHA * sec);
        const cosD = Math.cos(SUSP_OMEGA_D * sec);
        const sinD = Math.sin(SUSP_OMEGA_D * sec);
        const B = (v0 + SUSP_ALPHA * x0) / SUSP_OMEGA_D;
        e.suspZ = Math.max(
          -MAX_SUSPENSION_Z,
          Math.min(MAX_SUSPENSION_Z, decay * (x0 * cosD + B * sinD)),
        );
        e.suspVel =
          decay *
          ((B * SUSP_OMEGA_D - SUSP_ALPHA * x0) * cosD -
            (x0 * SUSP_OMEGA_D + SUSP_ALPHA * B) * sinD);
        if (Math.abs(e.suspZ) < 1e-3 && Math.abs(e.suspVel) < 1e-2) {
          e.suspZ = 0;
          e.suspVel = 0;
        }
      }

      e.x = p.x;
      e.y = p.y;
      e.a = p.a;
      e.ms = nowMs;
    }
    this.maybePrune(nowMs);
    return {
      travel: e.travel,
      steer: e.steer,
      pitch: e.pitch,
      roll: e.roll,
      suspensionZ: e.suspZ,
      reverseLook: e.reverseLook,
    };
  }

  private maybePrune(nowMs: number): void {
    if (++this.calls % 256) return;
    for (const [id, e] of this.s) if (nowMs - e.ms > STALE_MS) this.s.delete(id);
  }
}
