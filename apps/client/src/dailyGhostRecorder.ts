/**
 * Daily Shift Ghost Recorder & Playback Sampler (Wave 2 Lane 2B).
 *
 * Records the local human driver's pose, fork height, carried cargo count, and lateral load
 * sway at 5 Hz (`DAILY_GHOST_DT = 0.2 s`) during a `'daily'` run, encodes via `@warehouse/sim`'s
 * compact `encodeGhost` on run completion (strictly capped under 24 KB), and provides smooth
 * interpolated playback (`sampleDailyGhost`) for live floor rendering.
 */
import { decodeGhost, encodeGhost, type GhostTrack } from '@warehouse/sim';

/** Sampling frequency for Daily Shift ghost trajectories (5 Hz -> 0.2s per sample). */
export const DAILY_GHOST_HZ = 5;

/** Interval in game-minutes / real-seconds between Daily Shift ghost samples. */
export const DAILY_GHOST_DT = 1 / DAILY_GHOST_HZ;

/** Hard cap on encoded Daily Shift ghost string length (24 KB, matching WS submitDailyGhost). */
export const DAILY_GHOST_MAX_CHARS = 24_000;

/** Upper bound on recorded samples (1,200 @ 5 Hz = 240 s: full 180 s shift + grace + headroom). */
export const DAILY_GHOST_MAX_SAMPLES = 1_200;

/** Minimal vehicle snapshot accepted by `DailyGhostRecorder.sample()`. */
export interface DailyGhostVehicleSample {
  px: number;
  py: number;
  angle: number;
  fork?: number;
  cargoCount?: number;
  cargo?: readonly unknown[];
  sway?: number;
  runMode?: string;
  runStartedAt?: number | null;
  runFinished?: boolean;
  dailyKey?: string | null;
}

/** Interpolated Daily Shift ghost pose at a given elapsed run time. */
export interface DailyGhostPose {
  x: number;
  y: number;
  angle: number;
  /** Alias of `angle` matching `@warehouse/sim`'s `GhostPose.a`. */
  a: number;
  fork: number;
  cargo: number;
  /** Alias of `cargo` matching `@warehouse/sim`'s `GhostPose.stack`. */
  stack: number;
  sway: number;
  /** True once `runElapsedSec` reaches or passes the final recorded sample. */
  done: boolean;
}

/** Result emitted by `DailyGhostRecorder.finish()` when a daily run completes cleanly. */
export interface DailyGhostRecordingResult {
  dayKey: string;
  track: string;
  sampleCount: number;
}

const wrapAngle = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

function emptyTrack(): GhostTrack {
  return { x: [], y: [], a: [], fork: [], sway: [], stack: [], events: [] };
}

function clampFinite(v: number | undefined, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function readCargoCount(v: DailyGhostVehicleSample): number {
  if (typeof v.cargoCount === 'number' && Number.isFinite(v.cargoCount)) {
    return Math.max(0, Math.min(7, Math.floor(v.cargoCount)));
  }
  if (Array.isArray(v.cargo)) {
    return Math.max(0, Math.min(7, v.cargo.length));
  }
  return 0;
}

function sliceTrack(tk: GhostTrack, len: number): GhostTrack {
  return {
    x: tk.x.slice(0, len),
    y: tk.y.slice(0, len),
    a: tk.a.slice(0, len),
    fork: tk.fork.slice(0, len),
    sway: tk.sway.slice(0, len),
    stack: tk.stack.slice(0, len),
    events: tk.events.filter((e) => e.i < len),
  };
}

/**
 * Encode `track` with `@warehouse/sim`'s `encodeGhost` while guaranteeing the encoded string
 * stays strictly under `maxChars` (default 24 KB).
 */
export function encodeDailyGhostCapped(
  track: GhostTrack,
  maxChars: number = DAILY_GHOST_MAX_CHARS,
): string {
  const n = track.x.length;
  if (n < 1) throw new Error('empty daily ghost track');
  const full = encodeGhost(track);
  if (full.length <= maxChars) return full;

  // Binary search the longest prefix that fits cleanly under maxChars without altering sample rate.
  let lo = 1;
  let hi = n - 1;
  let best = '';
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const enc = encodeGhost(sliceTrack(track, mid));
    if (enc.length <= maxChars) {
      best = enc;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!best) throw new Error('daily ghost track cannot fit within size limit');
  return best;
}

/** Small decode cache so calling `sampleDailyGhost(encodedString, t)` at 60 fps stays allocation-light. */
const decodeCache = new Map<string, GhostTrack | null>();
const DECODE_CACHE_MAX = 16;

/** Safely decode a compressed Daily Shift ghost string (returns `null` if invalid or > 24 KB). */
export function decodeDailyGhostTrack(encoded: string): GhostTrack | null {
  if (typeof encoded !== 'string' || encoded.length === 0 || encoded.length > DAILY_GHOST_MAX_CHARS) {
    return null;
  }
  const hit = decodeCache.get(encoded);
  if (hit !== undefined) return hit;

  let decoded: GhostTrack | null = null;
  try {
    decoded = decodeGhost(encoded, DAILY_GHOST_MAX_SAMPLES * 2);
  } catch {
    decoded = null;
  }
  if (decodeCache.size >= DECODE_CACHE_MAX) {
    const oldest = decodeCache.keys().next().value;
    if (oldest !== undefined) decodeCache.delete(oldest);
  }
  decodeCache.set(encoded, decoded);
  return decoded;
}

/**
 * Smoothly sample a Daily Shift ghost trajectory at `runElapsedSec` (seconds / game-min since
 * the Daily clock started). Accepts either a decoded `GhostTrack` or an encoded base64url string.
 */
export function sampleDailyGhost(
  trackOrEncoded: GhostTrack | string | null | undefined,
  runElapsedSec: number,
): DailyGhostPose | null {
  if (!trackOrEncoded) return null;
  const track = typeof trackOrEncoded === 'string' ? decodeDailyGhostTrack(trackOrEncoded) : trackOrEncoded;
  if (!track || track.x.length === 0) return null;

  const n = track.x.length;
  const elapsed = Number.isFinite(runElapsedSec) ? Math.max(0, runElapsedSec) : 0;
  const f = elapsed / DAILY_GHOST_DT;
  const i = Math.min(n - 1, Math.floor(f));
  const j = Math.min(n - 1, i + 1);
  const u = i === j ? 0 : Math.max(0, Math.min(1, f - i));

  const x = track.x[i] + (track.x[j] - track.x[i]) * u;
  const y = track.y[i] + (track.y[j] - track.y[i]) * u;
  const angle = wrapAngle(track.a[i] + wrapAngle(track.a[j] - track.a[i]) * u);
  const fork = track.fork[i] + (track.fork[j] - track.fork[i]) * u;
  const sway = track.sway[i] + (track.sway[j] - track.sway[i]) * u;
  const cargo = track.stack[i] ?? 0;

  return {
    x,
    y,
    angle,
    a: angle,
    fork,
    cargo,
    stack: cargo,
    sway,
    done: f >= n - 1,
  };
}

/**
 * Stateful 5 Hz trajectory recorder for the local human vehicle during a Daily Shift run.
 * Feed every client frame or 10 Hz delta into `sample(v, worldT)`; call `finish(v, worldT)`
 * when `v.runFinished` flips to `true` to produce a `< 24 KB` compressed track ready for upload.
 */
export class DailyGhostRecorder {
  private track: GhostTrack = emptyTrack();
  private currentDayKey: string | null = null;
  private currentRunStart: number | null = null;
  private lastIndex = -1;
  private recording = false;

  get dayKey(): string | null {
    return this.currentDayKey;
  }

  get active(): boolean {
    return this.recording;
  }

  get sampleCount(): number {
    return this.track.x.length;
  }

  /** Clear any recorded samples and stop recording. */
  reset(): void {
    this.track = emptyTrack();
    this.currentDayKey = null;
    this.currentRunStart = null;
    this.lastIndex = -1;
    this.recording = false;
  }

  /** Explicitly start a fresh Daily recording session for `(dayKey, runStartedAt)`. */
  start(dayKey: string, runStartedAt: number): void {
    this.track = emptyTrack();
    this.currentDayKey = dayKey;
    this.currentRunStart = runStartedAt;
    this.lastIndex = -1;
    this.recording = true;
  }

  /**
   * Capture a sample at 5 Hz if `v` is currently driving an active `'daily'` run.
   * Returns `true` when a new 5 Hz bucket was appended.
   */
  sample(v: DailyGhostVehicleSample | null | undefined, worldT: number): boolean {
    if (!v || v.runMode !== 'daily' || v.runStartedAt == null || v.runFinished) {
      return false;
    }
    const dayKey = v.dailyKey;
    if (!dayKey) return false;

    // Auto-start or restart when a new Daily Shift run begins.
    if (
      !this.recording ||
      this.currentDayKey !== dayKey ||
      this.currentRunStart !== v.runStartedAt
    ) {
      this.start(dayKey, v.runStartedAt);
    }

    const elapsed = Math.max(0, worldT - v.runStartedAt);
    const idx = Math.floor(elapsed / DAILY_GHOST_DT + 1e-6);
    if (idx < 0 || idx <= this.lastIndex) return false;
    if (idx >= DAILY_GHOST_MAX_SAMPLES) return false;

    return this.appendAtIndex(idx, v);
  }

  private appendAtIndex(idx: number, v: DailyGhostVehicleSample): boolean {
    const tk = this.track;
    const nextX = clampFinite(v.px);
    const nextY = clampFinite(v.py);
    const nextA = wrapAngle(clampFinite(v.angle));
    const nextFork = Math.max(0, Math.min(1, clampFinite(v.fork)));
    const nextSway = Math.max(-1.5, Math.min(1.5, clampFinite(v.sway)));
    const nextStack = readCargoCount(v);

    if (this.lastIndex >= 0 && idx > this.lastIndex + 1) {
      // Fill any skipped 200ms buckets by linear interpolation so playback stays strictly time-locked.
      const prevIdx = this.lastIndex;
      const span = idx - prevIdx;
      const px = tk.x[prevIdx];
      const py = tk.y[prevIdx];
      const pa = tk.a[prevIdx];
      const da = wrapAngle(nextA - pa);
      const pf = tk.fork[prevIdx];
      const ps = tk.sway[prevIdx];
      const pk = tk.stack[prevIdx];

      for (let k = prevIdx + 1; k < idx; k++) {
        const u = (k - prevIdx) / span;
        tk.x[k] = px + (nextX - px) * u;
        tk.y[k] = py + (nextY - py) * u;
        tk.a[k] = wrapAngle(pa + da * u);
        tk.fork[k] = pf + (nextFork - pf) * u;
        tk.sway[k] = ps + (nextSway - ps) * u;
        tk.stack[k] = pk;
      }
    } else if (this.lastIndex < 0 && idx > 0) {
      // Backfill leading buckets if recording started slightly after runStartedAt.
      for (let k = 0; k < idx; k++) {
        tk.x[k] = nextX;
        tk.y[k] = nextY;
        tk.a[k] = nextA;
        tk.fork[k] = nextFork;
        tk.sway[k] = nextSway;
        tk.stack[k] = nextStack;
      }
    }

    const prevStack = this.lastIndex >= 0 ? tk.stack[this.lastIndex] : nextStack;
    tk.x[idx] = nextX;
    tk.y[idx] = nextY;
    tk.a[idx] = nextA;
    tk.fork[idx] = nextFork;
    tk.sway[idx] = nextSway;
    tk.stack[idx] = nextStack;

    if (this.lastIndex >= 0) {
      if (nextStack > prevStack) {
        tk.events.push({ i: idx, kind: 'pick' });
      } else if (nextStack < prevStack) {
        tk.events.push({ i: idx, kind: 'drop', n: prevStack - nextStack });
      }
    }

    this.lastIndex = idx;
    return true;
  }

  /**
   * Finalize the active Daily Shift recording and encode it via `encodeGhost` (capped < 24 KB).
   * Returns `null` if no active daily run has >= 2 samples. Resets active state to prevent
   * duplicate submissions for the same completed run.
   */
  finish(
    finalVehicle?: DailyGhostVehicleSample | null,
    worldT?: number,
  ): DailyGhostRecordingResult | null {
    if (!this.recording || !this.currentDayKey) return null;

    if (
      finalVehicle &&
      worldT !== undefined &&
      finalVehicle.runMode === 'daily' &&
      finalVehicle.runStartedAt === this.currentRunStart &&
      this.currentRunStart != null
    ) {
      const elapsed = Math.max(0, worldT - this.currentRunStart);
      const idx = Math.min(DAILY_GHOST_MAX_SAMPLES - 1, Math.floor(elapsed / DAILY_GHOST_DT + 1e-6));
      if (idx > this.lastIndex) {
        this.appendAtIndex(idx, finalVehicle);
      }
    }

    const dayKey = this.currentDayKey;
    const sampleCount = this.track.x.length;
    if (sampleCount < 2) {
      this.recording = false;
      return null;
    }

    const encoded = encodeDailyGhostCapped(this.track, DAILY_GHOST_MAX_CHARS);
    this.recording = false;
    return {
      dayKey,
      track: encoded,
      sampleCount,
    };
  }
}
