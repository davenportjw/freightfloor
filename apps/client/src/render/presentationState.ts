/**
 * Single shared read-only presentation state for 2D Canvas (`WarehouseRenderer`),
 * first-person Cab View (`CabRenderer`), and 3D WebGL renderers.
 *
 * Owns all purely visual client state (`VehiclePoseResolver`, `SimClock`, `WheelOdometer`,
 * `ParticleSystem`, `LiveStackWhip`, floating `callouts`, `bubbles`, `reducedMotion`, and
 * `visualSettings`). Strictly clock-safe: NEVER mutates `world`, `world.t`, or any sim /
 * prediction clock, and NEVER calls `performance.now()` directly.
 */
import { BOOST_COLLISION_SPEED, type SimEvent, type World } from '@warehouse/sim';
import {
  BUBBLE_MS,
  CALLOUT_MS,
  calloutFor,
  rivalBubbleFor,
  type Callout,
  type RivalBubble,
} from './fx.js';
import { forkHeightM } from './liftGeometry.js';
import { LiveStackWhip } from './liveWhip.js';
import { INTERP_DELAY_MS, VehiclePoseResolver, wrapAngle, type Pose } from './motion.js';
import { ParticleSystem } from './particles.js';
import { dockTruckFrame, SimClock, TRAILER_LEN } from './trucks.js';
import {
  DEFAULT_VISUAL_SETTINGS,
  type ActiveBubble,
  type ActiveCallout,
  type PresentationFrame,
  type VisualSettings,
} from './types.js';
import type { CargoLean } from './vehicles.js';
import { WheelOdometer, type WheelMotion } from './wheels.js';

/** Minimum interval (ms) between boost-dust puffs per vehicle. */
const BOOST_DUST_INTERVAL_MS = 55;
/** Minimum interval (ms) between diesel exhaust puffs per active dock rig. */
const DOCK_EXHAUST_INTERVAL_MS = 165;
/** Ignore pose jumps larger than this when deriving skid / speed FX (tiles). */
const TELEPORT_TILES = 1.5;

export interface PresentationStateInit {
  /** Override `PoseTracker` playout delay (ms); defaults to `INTERP_DELAY_MS`. */
  interpDelayMs?: number;
  /** Initial visual settings (defaults to `{ shiftLighting: true, visualFx: true }`). */
  visualSettings?: Partial<VisualSettings>;
  /** Explicit reduced-motion override; when omitted, mirrors `prefers-reduced-motion: reduce`. */
  reducedMotion?: boolean;
}

export interface PresentationStepOptions {
  myVid?: string | null;
  myPose?: Pose | null;
  /** True while the local rack-lift minigame drives the fork directly (disables fork easing). */
  rackLiftActive?: boolean;
  /** Structural compatibility with `RenderOptions.rackLift`. */
  rackLift?: { active?: boolean; isActive?: () => boolean } | null;
  /** Optional explicit per-tier stack lean for `myVid` (Floor Trials overrides live whip). */
  cargoLean?: CargoLean;
  /** Optional per-frame visual settings override (applied on top of stored settings). */
  visualSettings?: Partial<VisualSettings>;
  /** Optional per-frame reduced-motion override (primarily for headless tests). */
  reducedMotion?: boolean;
}

interface PrevMotion {
  x: number;
  y: number;
  a: number;
  dustMs: number;
}

/**
 * Shared client presentation coordinator. One instance can be injected into both 2D and 3D
 * renderers (or created privately by each renderer when omitted).
 */
export class PresentationState {
  readonly poseResolver: VehiclePoseResolver;
  readonly simClock = new SimClock();
  readonly wheels = new WheelOdometer();
  readonly particles = new ParticleSystem();
  readonly whip = new LiveStackWhip();

  private _reducedMotion = false;
  private manualReducedMotion = false;
  private _visualSettings: VisualSettings;
  private _callouts: ActiveCallout[] = [];
  private _bubbles: ActiveBubble[] = [];
  private _poses: ReadonlyMap<string, Pose> = new Map();
  private _forks: ReadonlyMap<string, number> = new Map();
  private _wheelMotion: ReadonlyMap<string, WheelMotion> = new Map();
  private _cargoLean: ReadonlyMap<string, CargoLean> = new Map();
  private _liveLean: CargoLean | undefined = undefined;
  private _smoothT = 0;
  private _frame: PresentationFrame | null = null;
  private lastStepMs = Number.NaN;
  private readonly prevMotion = new Map<string, PrevMotion>();
  private readonly dockExhaustAt = new Map<string, number>();
  private readonly cleanup: Array<() => void> = [];

  constructor(init: PresentationStateInit = {}) {
    this.poseResolver = new VehiclePoseResolver(init.interpDelayMs ?? INTERP_DELAY_MS);
    this._visualSettings = {
      ...DEFAULT_VISUAL_SETTINGS,
      ...init.visualSettings,
    };

    if (typeof init.reducedMotion === 'boolean') {
      this._reducedMotion = init.reducedMotion;
      this.manualReducedMotion = true;
    } else if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      this._reducedMotion = mq.matches;
      const onMq = (e: MediaQueryListEvent) => {
        if (!this.manualReducedMotion) {
          this._reducedMotion = e.matches;
          this.particles.setPolicy(this._reducedMotion, this._visualSettings.visualFx);
        }
      };
      mq.addEventListener('change', onMq);
      this.cleanup.push(() => mq.removeEventListener('change', onMq));
    }
    this.particles.setPolicy(this._reducedMotion, this._visualSettings.visualFx);
  }

  get reducedMotion(): boolean {
    return this._reducedMotion;
  }

  setReducedMotion(on: boolean): void {
    this.manualReducedMotion = true;
    this._reducedMotion = on;
    this.particles.setPolicy(this._reducedMotion, this._visualSettings.visualFx);
  }

  get visualSettings(): Readonly<VisualSettings> {
    return this._visualSettings;
  }

  setVisualSettings(patch: Partial<VisualSettings>): void {
    this._visualSettings = {
      shiftLighting: patch.shiftLighting ?? this._visualSettings.shiftLighting,
      visualFx: patch.visualFx ?? this._visualSettings.visualFx,
    };
    this.particles.setPolicy(this._reducedMotion, this._visualSettings.visualFx);
  }

  get poses(): ReadonlyMap<string, Pose> {
    return this._poses;
  }

  get forks(): ReadonlyMap<string, number> {
    return this._forks;
  }

  get smoothT(): number {
    return this._smoothT;
  }

  get wheelMotion(): ReadonlyMap<string, WheelMotion> {
    return this._wheelMotion;
  }

  get cargoLean(): ReadonlyMap<string, CargoLean> {
    return this._cargoLean;
  }

  get liveLean(): CargoLean | undefined {
    return this._liveLean;
  }

  get callouts(): readonly ActiveCallout[] {
    return this._callouts;
  }

  get bubbles(): readonly ActiveBubble[] {
    return this._bubbles;
  }

  get frame(): PresentationFrame | null {
    return this._frame;
  }

  /** Eased fork height (0..1) for `id`, or `raw` if unknown. */
  fork(id: string, raw: number | undefined): number {
    return this.poseResolver.fork(id, raw);
  }

  /** `v`, or a shallow copy carrying the eased fork when it differs from the server value. */
  withFork<V extends { id: string; fork: number }>(v: V): V {
    return this.poseResolver.withFork(v);
  }

  /** Float a callout above the driven forklift for `CALLOUT_MS` (newest stacks on top). */
  pushCallout(c: Callout, nowMs: number): void {
    this._callouts = this._callouts.filter((x) => nowMs - x.born < CALLOUT_MS);
    // Deduplicate identical callout pushed twice on the exact same timestamp (shared presentation).
    if (this._callouts.some((x) => x.born === nowMs && x.text === c.text && x.tone === c.tone)) return;
    // Over the 3-callout cap: fast-forward the oldest into fade instead of deleting mid-rise.
    const excess = this._callouts.length - 2;
    for (let i = 0; i < excess; i++) {
      const old = this._callouts[i]!;
      old.born = Math.min(old.born, nowMs - CALLOUT_MS * 0.7);
    }
    this._callouts.push({ ...c, born: nowMs });
  }

  /** Speech bubble over another vehicle (the rival) for `BUBBLE_MS`; one bubble per vehicle. */
  pushBubble(b: RivalBubble, nowMs: number): void {
    this._bubbles = this._bubbles.filter((x) => nowMs - x.born < BUBBLE_MS && x.vid !== b.vid);
    this._bubbles.push({ ...b, born: nowMs });
  }

  /**
   * Handle one server `SimEvent`: queues driver callouts, rival speech bubbles, and world-space
   * particle bursts (delivery / combo / perfect-lift / spill). Strictly uses `nowMs`.
   */
  onSimEvent(
    ev: SimEvent,
    world: World,
    myVid: string | null,
    nowMs: number,
    myKey?: string | null,
  ): void {
    const c = calloutFor(ev, myVid, myKey);
    if (c) this.pushCallout(c, nowMs);
    const b = rivalBubbleFor(ev, myVid);
    if (b) this.pushBubble(b, nowMs);

    if (this._reducedMotion || !this._visualSettings.visualFx) return;

    const vid = typeof ev.vid === 'string' ? ev.vid : null;
    const veh = vid ? world.vehicles.find((v) => v.id === vid) : undefined;
    const pose = vid ? this._poses.get(vid) : undefined;
    const gx = typeof ev.x === 'number' && Number.isFinite(ev.x) ? ev.x : (pose?.x ?? veh?.px);
    const gy = typeof ev.y === 'number' && Number.isFinite(ev.y) ? ev.y : (pose?.y ?? veh?.py);
    if (gx === undefined || gy === undefined) return;

    switch (ev.type) {
      case 'fare': {
        const combo = typeof ev.combo === 'number' ? ev.combo : 1;
        const speedy = ev.rating === 'speedy';
        this.particles.emitBurst(combo >= 2 || speedy ? 'combo' : 'delivery', gx, gy, 0.9);
        break;
      }
      case 'trailer_closer':
      case 'precision_stop':
        this.particles.emitBurst('combo', gx, gy, 1.0);
        break;
      case 'rack_lift':
      case 'lift': {
        const grade = typeof ev.grade === 'string' ? ev.grade.toLowerCase() : '';
        if (grade === 'perfect' || ev.text.toLowerCase().includes('perfect')) {
          const zM = forkHeightM(veh?.fork ?? 0.5) + 0.15;
          this.particles.emitBurst('perfect-lift', gx, gy, zM);
        }
        break;
      }
      case 'hazard':
      case 'spill':
      case 'incident':
        this.particles.emitBurst('spill', gx, gy, 0.35);
        break;
      default:
        break;
    }
  }

  /**
   * Advance all purely visual subsystems by one frame at `nowMs` and return a read-only
   * `PresentationFrame` snapshot. Never mutates `world` or any simulation/prediction clock.
   */
  step(world: World, opts: PresentationStepOptions, nowMs: number): PresentationFrame {
    const dtMs = Number.isNaN(this.lastStepMs)
      ? 16.67
      : Math.max(0, Math.min(100, nowMs - this.lastStepMs));
    const advancing = Number.isNaN(this.lastStepMs) || nowMs > this.lastStepMs;
    this.lastStepMs = Number.isNaN(this.lastStepMs) ? nowMs : Math.max(this.lastStepMs, nowMs);

    const reducedMotion = opts.reducedMotion ?? this._reducedMotion;
    const visualSettings: VisualSettings = opts.visualSettings
      ? {
          shiftLighting: opts.visualSettings.shiftLighting ?? this._visualSettings.shiftLighting,
          visualFx: opts.visualSettings.visualFx ?? this._visualSettings.visualFx,
        }
      : this._visualSettings;
    const fxEnabled = !reducedMotion && visualSettings.visualFx;

    const snapFork =
      opts.rackLiftActive ??
      Boolean(opts.rackLift?.active || opts.rackLift?.isActive?.());
    const snapForkId = snapFork ? (opts.myVid ?? null) : null;

    const poses = this.poseResolver.resolve(
      world.t,
      world.vehicles,
      nowMs,
      opts.myVid,
      opts.myPose,
      snapForkId,
    );
    const smoothT = this.simClock.update(world.t, nowMs);

    const forks = new Map<string, number>();
    const wheelMotion = new Map<string, WheelMotion>();
    const cargoLean = new Map<string, CargoLean>();
    const activeIds = new Set<string>();

    for (const v of world.vehicles) {
      activeIds.add(v.id);
      const p = poses.get(v.id);
      if (!p) continue;
      forks.set(v.id, this.poseResolver.fork(v.id, v.fork));

      const wm = this.wheels.update(v.id, p, nowMs);
      if (!reducedMotion) wheelMotion.set(v.id, wm);

      const cargoCount = v.cargo?.length ?? 0;
      if (opts.cargoLean && opts.myVid && v.id === opts.myVid) {
        // Floor Trials supplies its own physics-backed CargoLean; preserve verbatim.
        cargoLean.set(v.id, opts.cargoLean);
        this.whip.update(v.id, p, 0, nowMs, { reducedMotion: true, enabled: false });
      } else if (cargoCount > 0) {
        const lean = this.whip.update(v.id, p, cargoCount, nowMs, {
          reducedMotion,
          enabled: visualSettings.visualFx,
          braking: Boolean(v.braking),
        });
        if (fxEnabled) cargoLean.set(v.id, lean);
      } else {
        this.whip.update(v.id, p, 0, nowMs, { reducedMotion, enabled: visualSettings.visualFx });
      }

      if (advancing) {
        this.emitVehicleMotionFx(world, v, p, dtMs, nowMs, fxEnabled);
      }
    }

    // Prune stale vehicle trackers.
    this.whip.prune(activeIds);
    for (const id of this.prevMotion.keys()) {
      if (!activeIds.has(id)) this.prevMotion.delete(id);
    }

    if (advancing) {
      if (fxEnabled) this.emitDockRigExhaust(world, smoothT, nowMs);
      this.particles.update(dtMs, reducedMotion, visualSettings.visualFx);
    } else {
      this.particles.setPolicy(reducedMotion, visualSettings.visualFx);
    }

    // Prune and ease floating callouts + rival speech bubbles using `nowMs`.
    this._callouts = this._callouts.filter((c) => nowMs - c.born < CALLOUT_MS);
    const ease = reducedMotion ? 1 : dtMs > 0 ? 1 - Math.exp(-dtMs / 90) : 0;
    const cn = this._callouts.length;
    for (let i = 0; i < cn; i++) {
      const c = this._callouts[i]!;
      const target = cn - 1 - i;
      c.slot = c.slot === undefined ? target : c.slot + (target - c.slot) * ease;
    }
    this._bubbles = this._bubbles.filter((b) => nowMs - b.born < BUBBLE_MS);

    const liveLean = opts.myVid ? cargoLean.get(opts.myVid) : undefined;
    const snap = this.particles.snapshot();

    this._poses = poses;
    this._forks = forks;
    this._smoothT = smoothT;
    this._wheelMotion = wheelMotion;
    this._cargoLean = cargoLean;
    this._liveLean = liveLean;

    const frame: PresentationFrame = {
      nowMs,
      dtMs,
      smoothT,
      poses,
      forks,
      wheelMotion,
      cargoLean,
      liveLean,
      particles: snap.particles,
      skids: snap.skids,
      callouts: this._callouts,
      bubbles: this._bubbles,
      reducedMotion,
      visualSettings: { ...visualSettings },
    };
    this._frame = frame;
    return frame;
  }

  private emitVehicleMotionFx(
    world: World,
    v: World['vehicles'][number],
    p: Pose,
    dtMs: number,
    nowMs: number,
    fxEnabled: boolean,
  ): void {
    const prev = this.prevMotion.get(v.id);
    if (!prev) {
      this.prevMotion.set(v.id, { x: p.x, y: p.y, a: p.a, dustMs: -Infinity });
      return;
    }
    const dx = p.x - prev.x;
    const dy = p.y - prev.y;
    const dist = Math.hypot(dx, dy);
    if (fxEnabled && dtMs > 0 && dist > 1e-4 && dist < TELEPORT_TILES) {
      const dtSec = dtMs / 1000;
      const ca = Math.cos(p.a);
      const sa = Math.sin(p.a);
      const along = dx * ca + dy * sa;
      const speed = along / dtSec;
      const absSpeed = Math.abs(speed);
      const yawRate = Math.abs(wrapAngle(p.a - prev.a)) / dtSec;
      const stunned = world.t < (v.stunnedUntil ?? 0);
      const boosting =
        (Boolean(v.input?.boost) || (v.human && Math.abs(v.speedNow ?? speed) > BOOST_COLLISION_SPEED)) &&
        !stunned;

      // Rubber skid segments on hard braking, sharp high-speed cornering, or stunned slides.
      const skidding =
        dist > 0.025 &&
        ((Boolean(v.braking) && absSpeed > 1.1) ||
          yawRate * absSpeed > 5.5 ||
          (stunned && absSpeed > 0.8));
      if (skidding) {
        const pca = Math.cos(prev.a);
        const psa = Math.sin(prev.a);
        const rear = -0.26;
        const halfTrack = 0.21;
        for (const side of [-1, 1] as const) {
          const x0 = prev.x + pca * rear - psa * (side * halfTrack);
          const y0 = prev.y + psa * rear + pca * (side * halfTrack);
          const x1 = p.x + ca * rear - sa * (side * halfTrack);
          const y1 = p.y + sa * rear + ca * (side * halfTrack);
          this.particles.emitSkid(x0, y0, x1, y1, {
            alpha: Boolean(v.braking) ? 0.36 : 0.26,
          });
        }
      }

      // Boost dust trail behind fast / boosting forklifts.
      if (boosting && absSpeed > 0.9 && nowMs - prev.dustMs >= BOOST_DUST_INTERVAL_MS) {
        this.particles.emitBoostDust(p.x, p.y, p.a, {
          intensity: Math.min(1.2, absSpeed / 5.5),
          count: 2,
        });
        prev.dustMs = nowMs;
      }
    }
    prev.x = p.x;
    prev.y = p.y;
    prev.a = p.a;
  }

  private emitDockRigExhaust(world: World, smoothT: number, nowMs: number): void {
    const map = world.map;
    const dockX = map.w - 0.95;
    for (const bay of map.bays) {
      if (bay.id === 'RET') continue;
      const st = world.bays.find((b) => b.id === bay.id);
      if (!st?.departUntil) continue;
      const frame = dockTruckFrame(smoothT, st.departUntil);
      if (frame.phase !== 'departing' && frame.phase !== 'arriving') continue;
      const last = this.dockExhaustAt.get(bay.id) ?? -Infinity;
      if (nowMs - last < DOCK_EXHAUST_INTERVAL_MS) continue;
      this.dockExhaustAt.set(bay.id, nowMs);
      // Exhaust stack sits behind the tractor cab (just past the trailer front).
      const stackX = dockX + frame.dx + TRAILER_LEN + 0.35;
      const stackY = bay.y + 0.22;
      this.particles.emitDockExhaust(stackX, stackY, frame.gear < 0 ? 0.2 : -0.35, 0, 2.85);
    }
  }

  clear(): void {
    this.poseResolver.clear();
    this.particles.clear();
    this.whip.clear();
    this.prevMotion.clear();
    this.dockExhaustAt.clear();
    this._callouts = [];
    this._bubbles = [];
    this._poses = new Map();
    this._forks = new Map();
    this._wheelMotion = new Map();
    this._cargoLean = new Map();
    this._liveLean = undefined;
    this._frame = null;
    this.lastStepMs = Number.NaN;
  }

  destroy(): void {
    for (const fn of this.cleanup.splice(0)) fn();
    this.clear();
  }
}
