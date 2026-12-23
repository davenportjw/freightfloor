/**
 * Single shared read-only presentation state for 2D Canvas (`WarehouseRenderer`),
 * first-person Cab View (`CabRenderer`), and 3D WebGL renderers.
 *
 * Owns all purely visual client state (`VehiclePoseResolver`, `SimClock`, `WheelOdometer`,
 * `ParticleSystem`, `LiveStackWhip`, floating `callouts`, `bubbles`, `reducedMotion`, and
 * `visualSettings`). Strictly clock-safe: NEVER mutates `world`, `world.t`, or any sim /
 * prediction clock, and NEVER calls `performance.now()` directly.
 */
import {
  BOOST_COLLISION_SPEED,
  getVehicleDriftCharge,
  isDraftingBehindTruck,
  isVehicleHydroplaning,
  type Order,
  type SimEvent,
  type World,
} from '@warehouse/sim';
import {
  BUBBLE_MS,
  CALLOUT_MS,
  calloutFor,
  rivalBubbleFor,
  type Callout,
  type RivalBubble,
} from './fx.js';
import { forkHeightM, isoZ } from './liftGeometry.js';
import { LiveStackWhip } from './liveWhip.js';
import { INTERP_DELAY_MS, VehiclePoseResolver, wrapAngle, type Pose } from './motion.js';
import { ParticleSystem } from './particles.js';
import { dockTruckFrame, SimClock, TRAILER_LEN } from './trucks.js';
import {
  DEFAULT_VISUAL_SETTINGS,
  type ActiveBubble,
  type ActiveCallout,
  type CargoVisualMeta,
  type LiveTumblePose,
  type PalletTween,
  type Particle,
  type PresentationFrame,
  type ShakeOffset,
  type VisualSettings,
} from './types.js';
import { cargoOffset, CARGO_TIER_Z, type CargoLean } from './vehicles.js';
import { WheelOdometer, type WheelMotion } from './wheels.js';
import { emitSiteAmbientParticles } from '../webgl/fx3d.js';
import { puddleTintForSite } from '../webgl/puddleShader.js';

/** Minimum interval (ms) between boost-dust puffs per vehicle. */
const BOOST_DUST_INTERVAL_MS = 55;
/** Minimum interval (ms) between rear-tyre drift smoke puffs per vehicle. */
const DRIFT_SMOKE_INTERVAL_MS = 65;
/** Minimum interval (ms) between aerodynamic slipstream ribbon streaks per vehicle. */
const DRAFT_RIBBON_INTERVAL_MS = 70;
/** How long tyres stay wet and leave site-tinted tracks after exiting a spill puddle (ms). */
const WET_TIRES_DURATION_MS = 2500;
/** Minimum interval (ms) between diesel exhaust puffs per active dock rig. */
const DOCK_EXHAUST_INTERVAL_MS = 165;
/** Ignore pose jumps larger than this when deriving skid / speed FX (tiles). */
const TELEPORT_TILES = 1.5;

/** Duration (ms) of the eased pallet pickup/drop slide and floor pop-in micro-tween. */
export const PALLET_TWEEN_MS = 160;
/** Flight and single floor-bounce durations (ms) for 3D tumbling dropped pallets. */
export const LIVE_TUMBLE_MS = 560;
export const LIVE_BOUNCE_MS = 200;
/** Exponential decay constant (ms) for live impact camera shake. */
export const SHAKE_DECAY_MS = 135;
/** Visual-only micro-hitstop durations (ms) on heavy impacts and Trailer Closers. */
export const HITSTOP_CRASH_MS = 45;
export const HITSTOP_CLOSER_MS = 35;

/** Internal spec for an active 3D tumbling dropped pallet. */
export interface LiveTumbleSpec {
  orderId: number;
  order: CargoVisualMeta;
  from: { x: number; y: number; z: number };
  to: { x: number; y: number };
  angle: number;
  side: 1 | -1;
  startMs: number;
}

interface ActivePalletTween {
  kind: 'pick' | 'drop';
  bornMs: number;
  order?: CargoVisualMeta;
  fromX?: number;
  fromY?: number;
  fromZ?: number;
  toX?: number;
  toY?: number;
  toZ?: number;
}

function easeOutCubic(u: number): number {
  const k = Math.max(0, Math.min(1, Number.isFinite(u) ? u : 0));
  const inv = 1 - k;
  return 1 - inv * inv * inv;
}

function cargoMetaOf(o: Pick<Order, 'id' | 'p0' | 'isTransfer' | 'trait' | 'freshness'>): CargoVisualMeta {
  return {
    id: o.id,
    p0: Boolean(o.p0),
    isTransfer: o.isTransfer,
    trait: o.trait,
    freshness: o.freshness,
  };
}

/**
 * Pure pose evaluator for a 3D tumbling / bouncing dropped pallet at `nowMs`.
 * Returns current world grid coordinates, iso-px height, spin/pitch angles, and `done` flag.
 */
export function evalLiveTumble(
  t: LiveTumbleSpec,
  nowMs: number,
): LiveTumblePose & { done: boolean } {
  const ms = Math.max(0, nowMs - t.startMs);
  const u = ms / LIVE_TUMBLE_MS;
  const quarter = Math.PI / 2;
  const endAngle = Math.round((t.angle + t.side * Math.PI * 0.75) / quarter) * quarter;
  if (u < 1) {
    const e = u * u * (3 - 2 * u);
    const z = Math.max(0, t.from.z * (1 - u * u) + 10.5 * u * (1 - u));
    const tilt = t.side * Math.sin(u * Math.PI);
    return {
      orderId: t.orderId,
      order: t.order,
      x: t.from.x + (t.to.x - t.from.x) * e,
      y: t.from.y + (t.to.y - t.from.y) * e,
      z,
      angle: t.angle + (endAngle - t.angle) * u,
      pitch: tilt * 0.65,
      tilt,
      shadowScale: Math.max(0.55, 1 - Math.min(0.45, z / 38)),
      done: false,
    };
  }
  const b = (ms - LIVE_TUMBLE_MS) / LIVE_BOUNCE_MS;
  const z = b < 1 ? 3.5 * Math.sin(b * Math.PI) : 0;
  return {
    orderId: t.orderId,
    order: t.order,
    x: t.to.x,
    y: t.to.y,
    z,
    angle: endAngle,
    pitch: 0,
    tilt: 0,
    shadowScale: Math.max(0.8, 1 - z / 38),
    done: b >= 1,
  };
}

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
  driftSmokeMs: number;
  draftRibbonMs: number;
  wetUntilMs: number;
  wetColor: string;
  wetSheen: string;
  inSpillId: number | null;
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
  private readonly prevCargo = new Map<string, CargoVisualMeta[]>();
  private readonly recentIncidentAt = new Map<string, number>();
  private readonly activeTweens = new Map<string, ActivePalletTween>();
  private readonly knownFloorOrders = new Set<number>();
  private readonly floorPopBornMs = new Map<number, number>();
  private readonly ambientScratch: Particle[] = [];
  private activeTumbles: LiveTumbleSpec[] = [];
  private seededFloorOrders = false;
  private shakeMag = 0;
  private shakeAtMs = 0;
  private shakeDirX = 0;
  private shakeDirY = 0;
  private hitstopUntilMs = 0;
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
      postFx: patch.postFx ?? this._visualSettings.postFx ?? true,
      graphicsQuality: patch.graphicsQuality ?? this._visualSettings.graphicsQuality ?? 'high',
    };
    this.particles.setPolicy(this._reducedMotion, this._visualSettings.visualFx);
    if (this._reducedMotion || !this._visualSettings.visualFx) {
      this.clearJuiceState();
    }
  }

  /** Trigger a subtle directional impact camera shake (skipped under reduced motion or visualFx=false). */
  kickShake(magnitudePx: number, nowMs: number, dirX = 0, dirY = 0): void {
    if (this._reducedMotion || !this._visualSettings.visualFx) return;
    if (!Number.isFinite(magnitudePx) || magnitudePx <= 0 || !Number.isFinite(nowMs)) return;
    const mag = Math.min(9, magnitudePx);
    const cur = this.currentShakeMagnitude(nowMs);
    if (mag >= cur) {
      const len = Math.hypot(dirX, dirY);
      this.shakeMag = mag;
      this.shakeAtMs = nowMs;
      this.shakeDirX = len > 1e-4 ? dirX / len : 0;
      this.shakeDirY = len > 1e-4 ? dirY / len : 0;
    }
  }

  /** Trigger a brief visual-only micro-hitstop freeze frame (never mutates sim clocks). */
  triggerHitstop(durationMs: number, nowMs: number): void {
    if (this._reducedMotion || !this._visualSettings.visualFx) return;
    if (!Number.isFinite(durationMs) || durationMs <= 0 || !Number.isFinite(nowMs)) return;
    const clamped = Math.min(60, durationMs);
    this.hitstopUntilMs = Math.max(this.hitstopUntilMs, nowMs + clamped);
  }

  /** Current live impact camera shake offset in CSS px (`{ x: 0, y: 0 }` under reduced motion). */
  shakeOffset(nowMs: number, reducedMotion = this._reducedMotion, visualFx = this._visualSettings.visualFx): ShakeOffset {
    if (reducedMotion || !visualFx) return { x: 0, y: 0 };
    const mag = this.currentShakeMagnitude(nowMs);
    if (mag < 0.18) return { x: 0, y: 0 };
    const dt = Math.max(0, nowMs - this.shakeAtMs);
    const jolt = mag * 0.6 * Math.exp(-dt / 45);
    return {
      x: this.shakeDirX * jolt + mag * Math.sin(dt * 0.085),
      y: this.shakeDirY * jolt + mag * 0.7 * Math.cos(dt * 0.118),
    };
  }

  private currentShakeMagnitude(nowMs: number): number {
    if (this.shakeMag <= 0 || !Number.isFinite(nowMs)) return 0;
    const dt = Math.max(0, nowMs - this.shakeAtMs);
    return this.shakeMag * Math.exp(-dt / SHAKE_DECAY_MS);
  }

  private clearJuiceState(): void {
    this.activeTweens.clear();
    this.floorPopBornMs.clear();
    this.activeTumbles = [];
    this.shakeMag = 0;
    this.shakeDirX = 0;
    this.shakeDirY = 0;
    this.hitstopUntilMs = 0;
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
    const victim = typeof ev.victim === 'string' ? ev.victim : null;
    const veh = vid ? world.vehicles.find((v) => v.id === vid) : undefined;
    const pose = vid ? this._poses.get(vid) : undefined;
    const heading = pose?.a ?? veh?.angle ?? 0;
    const dirX = Math.cos(heading);
    const dirY = Math.sin(heading);
    const isMyEvent = Boolean(myVid && vid === myVid);
    const isMyVictim = Boolean(myVid && victim === myVid);

    if (ev.type === 'bump' && vid) {
      this.wheels.kickSuspension(vid, -1.1);
    } else if (ev.type === 'scrape' && vid) {
      this.wheels.kickSuspension(vid, -0.7);
    }

    if (ev.type === 'crisis_start') {
      this.kickShake(2.6, nowMs, 0, 1);
    } else if (ev.type === 'incident') {
      if (vid) this.recentIncidentAt.set(vid, nowMs);
      if (victim) this.recentIncidentAt.set(victim, nowMs);
      if (isMyEvent || isMyVictim) {
        const heavy = isMyEvent || ev.victimAtFault === true;
        this.kickShake(heavy ? 7.5 : 4.8, nowMs, -dirX, -dirY);
        if (heavy) this.triggerHitstop(HITSTOP_CRASH_MS, nowMs);
      }
    } else if (isMyEvent) {
      switch (ev.type) {
        case 'trailer_closer':
        case 'buzzer_beater':
          this.kickShake(4.2, nowMs, dirX, dirY);
          this.triggerHitstop(HITSTOP_CLOSER_MS, nowMs);
          break;
        case 'precision_stop':
          this.kickShake(3.6, nowMs, dirX, dirY);
          break;
        case 'near_miss_boost':
          this.kickShake(2.8, nowMs, dirX, dirY);
          break;
        case 'drift_boost':
          this.kickShake(3.0, nowMs, dirX, dirY);
          break;
        case 'hydroplane':
          this.kickShake(3.8, nowMs, -dirY, dirX);
          break;
        case 'hydroplane_save':
          this.kickShake(2.2, nowMs, dirX, dirY);
          break;
        case 'stack_save':
          this.kickShake(2.0, nowMs, dirX, dirY);
          break;
        case 'bump': {
          const intensity =
            typeof ev.intensity === 'number' && Number.isFinite(ev.intensity) ? ev.intensity : 0.6;
          this.kickShake(1.8 + intensity * 2.2, nowMs, -dirX, -dirY);
          break;
        }
        case 'scrape':
          this.kickShake(3.2, nowMs, -dirY, dirX);
          break;
        case 'hazard':
        case 'spill':
          this.kickShake(3.0, nowMs, -dirY, dirX);
          break;
        case 'rack_lift':
        case 'lift': {
          const grade = typeof ev.grade === 'string' ? ev.grade.toLowerCase() : '';
          if (grade === 'scrape') this.kickShake(3.2, nowMs, -dirY, dirX);
          break;
        }
        default:
          break;
      }
    }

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
      case 'buzzer_beater':
        this.particles.emitBurst('combo', gx, gy, 1.0);
        break;
      case 'near_miss_boost':
        this.particles.emitNearMissArc(gx, gy, heading, {
          color: '#38BDF8',
          accentColor: '#FDE047',
          scale: 1.0,
        });
        break;
      case 'drift_boost': {
        const charge =
          typeof ev.charge === 'number' && Number.isFinite(ev.charge) ? ev.charge : 0.75;
        this.particles.emitNearMissArc(gx, gy, heading, {
          color: '#F59E0B',
          accentColor: '#FDE047',
          scale: 0.85 + charge * 0.35,
        });
        this.particles.emitDriftSmoke(gx, gy, heading, {
          count: 4,
          color: '#FDE68A',
          intensity: 1.25,
        });
        break;
      }
      case 'hydroplane': {
        const tint = puddleTintForSite(world.siteId);
        this.particles.emitWetSplash(gx, gy, heading, {
          count: 10,
          color: tint.baseHex,
          sheenColor: tint.sheenHex,
          intensity: 1.2,
        });
        break;
      }
      case 'hydroplane_save':
        this.particles.emitBurst('perfect-lift', gx, gy, 0.75, { color: '#38BDF8', scale: 0.9 });
        break;
      case 'stack_save':
        this.particles.emitBurst('perfect-lift', gx, gy, 1.05, { color: '#34D399', scale: 0.85 });
        break;
      case 'bump':
        this.particles.emitBoostDust(gx + dirX * 0.45, gy + dirY * 0.45, heading + Math.PI, {
          count: 3,
          color: '#CBD5E1',
          intensity: 0.75,
        });
        break;
      case 'honk':
        this.particles.emitBurst('delivery', gx, gy, 1.35, { color: '#FACC15', scale: 0.65 });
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
      case 'scrape':
        this.particles.emitScrapeSparks(gx, gy, heading, { count: 10 });
        break;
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
          postFx: opts.visualSettings.postFx ?? this._visualSettings.postFx ?? true,
        }
      : this._visualSettings;
    const fxEnabled = !reducedMotion && visualSettings.visualFx;
    if (!fxEnabled) this.clearJuiceState();
    const hitstopActive = fxEnabled && nowMs < this.hitstopUntilMs;
    const visualDtMs = hitstopActive ? 0 : dtMs;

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
    const driftCharge = new Map<string, number>();
    const hydroplaningIds = new Set<string>();
    const activeIds = new Set<string>();

    for (const v of world.vehicles) {
      activeIds.add(v.id);
      const p = poses.get(v.id);
      if (!p) continue;
      const easedFork = this.poseResolver.fork(v.id, v.fork);
      forks.set(v.id, easedFork);

      const wm = this.wheels.update(v.id, p, nowMs, easedFork);
      if (!reducedMotion) wheelMotion.set(v.id, wm);

      const dc = getVehicleDriftCharge(v);
      if (dc > 0) driftCharge.set(v.id, dc);
      if (isVehicleHydroplaning(world, v)) hydroplaningIds.add(v.id);

      const cargoCount = v.cargo?.length ?? 0;
      const hasActiveServerSway =
        v.human &&
        typeof v.sway === 'number' &&
        Number.isFinite(v.sway) &&
        (Math.abs(v.sway) > 1e-4 || (typeof v.swayWarn === 'number' && v.swayWarn > 1e-4));
      const serverSway = hasActiveServerSway ? v.sway : undefined;
      const serverSwayWarn =
        hasActiveServerSway && typeof v.swayWarn === 'number' && Number.isFinite(v.swayWarn)
          ? v.swayWarn
          : undefined;
      if (opts.cargoLean && opts.myVid && v.id === opts.myVid) {
        // Floor Trials supplies its own physics-backed CargoLean; preserve verbatim.
        cargoLean.set(v.id, opts.cargoLean);
        this.whip.update(v.id, p, 0, nowMs, { reducedMotion: true, enabled: false });
      } else if (cargoCount > 0) {
        const lean = this.whip.update(v.id, p, cargoCount, nowMs, {
          reducedMotion,
          enabled: visualSettings.visualFx,
          braking: Boolean(v.braking),
          serverSway,
          serverSwayWarn,
        });
        if (fxEnabled) cargoLean.set(v.id, lean);
      } else {
        this.whip.update(v.id, p, 0, nowMs, { reducedMotion, enabled: visualSettings.visualFx });
      }

      if (advancing) {
        this.trackCargoTransitions(world, v, p, forks.get(v.id) ?? v.fork ?? 0, nowMs, fxEnabled);
        this.emitVehicleMotionFx(world, v, p, visualDtMs, nowMs, fxEnabled);
      }
    }

    // Prune stale vehicle trackers.
    this.whip.prune(activeIds);
    for (const id of this.prevMotion.keys()) {
      if (!activeIds.has(id)) this.prevMotion.delete(id);
    }
    for (const id of this.prevCargo.keys()) {
      if (!activeIds.has(id)) this.prevCargo.delete(id);
    }
    for (const id of this.activeTweens.keys()) {
      if (!activeIds.has(id)) this.activeTweens.delete(id);
    }

    if (advancing) {
      if (fxEnabled) {
        this.emitDockRigExhaust(world, smoothT, nowMs);
        this.ambientScratch.length = 0;
        emitSiteAmbientParticles(
          this.ambientScratch,
          world.map,
          world.siteId,
          nowMs,
          visualDtMs,
          reducedMotion,
        );
        for (let i = 0; i < this.ambientScratch.length; i++) {
          this.particles.emitParticle(this.ambientScratch[i]!);
        }
      }
      this.particles.update(visualDtMs, reducedMotion, visualSettings.visualFx);
    } else {
      this.particles.setPolicy(reducedMotion, visualSettings.visualFx);
    }

    // Evaluate active 3D tumbling dropped pallets, 160 ms cargo micro-tweens, and floor pallet pop-ins.
    const tumbles: LiveTumblePose[] = [];
    const hiddenTumbleOrderIds = new Set<number>();
    if (fxEnabled && this.activeTumbles.length > 0) {
      const kept: LiveTumbleSpec[] = [];
      for (let i = 0; i < this.activeTumbles.length; i++) {
        const spec = this.activeTumbles[i]!;
        const evaluated = evalLiveTumble(spec, nowMs);
        if (evaluated.done) continue;
        kept.push(spec);
        hiddenTumbleOrderIds.add(spec.orderId);
        tumbles.push(evaluated);
      }
      this.activeTumbles = kept;
    }

    if (advancing) {
      this.trackFloorPalletPops(world, nowMs, fxEnabled, hiddenTumbleOrderIds);
    }

    const palletTweens = new Map<string, PalletTween>();
    if (fxEnabled) {
      for (const [id, tw] of this.activeTweens) {
        const elapsed = nowMs - tw.bornMs;
        if (elapsed >= PALLET_TWEEN_MS) {
          this.activeTweens.delete(id);
          continue;
        }
        const t = easeOutCubic(elapsed / PALLET_TWEEN_MS);
        palletTweens.set(id, {
          kind: tw.kind,
          t,
          order: tw.order,
          fromX: tw.fromX,
          fromY: tw.fromY,
          fromZ: tw.fromZ,
          toX: tw.toX,
          toY: tw.toY,
          toZ: tw.toZ,
        });
      }
    }

    const floorPalletPops = new Map<number, number>();
    if (fxEnabled) {
      for (const [orderId, bornMs] of this.floorPopBornMs) {
        const elapsed = nowMs - bornMs;
        if (elapsed >= PALLET_TWEEN_MS) {
          this.floorPopBornMs.delete(orderId);
          continue;
        }
        floorPalletPops.set(orderId, easeOutCubic(elapsed / PALLET_TWEEN_MS));
      }
    }

    const shakeOffset = this.shakeOffset(nowMs, reducedMotion, visualSettings.visualFx);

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
      shakeOffset,
      hitstopActive,
      palletTweens,
      floorPalletPops,
      tumbles,
      hiddenTumbleOrderIds,
      driftCharge,
      hydroplaningIds,
    };
    this._frame = frame;
    return frame;
  }

  private trackCargoTransitions(
    world: World,
    v: World['vehicles'][number],
    p: Pose,
    fork: number,
    nowMs: number,
    fxEnabled: boolean,
  ): void {
    const currCargo = (v.cargo ?? []).map((o) => cargoMetaOf(o));
    const prev = this.prevCargo.get(v.id);
    this.prevCargo.set(v.id, currCargo);
    if (!prev || !fxEnabled) return;

    if (currCargo.length > prev.length) {
      this.activeTweens.set(v.id, { kind: 'pick', bornMs: nowMs });
      this.wheels.kickSuspension(v.id, -1.4);
      return;
    }

    if (currCargo.length < prev.length) {
      const currIds = new Set(currCargo.map((o) => o.id));
      const dropped = prev.filter((o) => !currIds.has(o.id));
      if (dropped.length === 0) return;
      this.wheels.kickSuspension(v.id, 0.9);

      const ca = Math.cos(p.a);
      const sa = Math.sin(p.a);
      const ox = cargoOffset(v.type);
      const forkZ = isoZ(forkHeightM(fork));
      const recentIncident = nowMs - (this.recentIncidentAt.get(v.id) ?? -Infinity) < 700;
      const crashDrop = world.t < (v.stunnedUntil ?? 0) || recentIncident;
      const anyFloorDrop = dropped.some((item) =>
        world.orders.some((o) => o.id === item.id && o.state !== 'picked' && o.state !== 'done'),
      );

      if (crashDrop || anyFloorDrop) {
        const baseZ = forkZ + 2;
        for (let i = 0; i < dropped.length; i++) {
          const item = dropped[i]!;
          if (this.activeTumbles.some((t) => t.orderId === item.id)) continue;
          const floorOrder = world.orders.find(
            (o) => o.id === item.id && o.state !== 'picked' && o.state !== 'done',
          );
          const side: 1 | -1 = (item.id + i) % 2 === 0 ? 1 : -1;
          const fromX = p.x + ca * ox;
          const fromY = p.y + sa * ox;
          const toX = floorOrder ? floorOrder.slot.ax + 0.5 : p.x + ca * 0.45 - sa * side * 0.95;
          const toY = floorOrder ? floorOrder.slot.ay + 0.5 : p.y + sa * 0.45 + ca * side * 0.95;
          this.activeTumbles.push({
            orderId: item.id,
            order: item,
            from: { x: fromX, y: fromY, z: baseZ + i * CARGO_TIER_Z * 0.8 },
            to: { x: toX, y: toY },
            angle: p.a,
            side,
            startMs: nowMs,
          });
        }
      } else {
        const lastDropped = dropped[dropped.length - 1]!;
        const fromX = p.x + ca * ox;
        const fromY = p.y + sa * ox;
        const fromZ = forkZ + 2;
        this.activeTweens.set(v.id, {
          kind: 'drop',
          bornMs: nowMs,
          order: lastDropped,
          fromX,
          fromY,
          fromZ,
          toX: p.x + ca * (ox + 0.48),
          toY: p.y + sa * (ox + 0.48),
          toZ: Math.max(0, fromZ - 2.2),
        });
      }
    }
  }

  private trackFloorPalletPops(
    world: World,
    nowMs: number,
    fxEnabled: boolean,
    hiddenTumbles: ReadonlySet<number>,
  ): void {
    const activeFloorIds = new Set<number>();
    for (const o of world.orders) {
      if (o.state === 'picked' || o.state === 'done') continue;
      activeFloorIds.add(o.id);
      if (
        this.seededFloorOrders &&
        fxEnabled &&
        !this.knownFloorOrders.has(o.id) &&
        !hiddenTumbles.has(o.id)
      ) {
        this.floorPopBornMs.set(o.id, nowMs);
      }
      this.knownFloorOrders.add(o.id);
    }
    this.seededFloorOrders = true;
    for (const id of this.knownFloorOrders) {
      if (!activeFloorIds.has(id)) {
        this.knownFloorOrders.delete(id);
        this.floorPopBornMs.delete(id);
      }
    }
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
      this.prevMotion.set(v.id, {
        x: p.x,
        y: p.y,
        a: p.a,
        dustMs: -Infinity,
        driftSmokeMs: -Infinity,
        draftRibbonMs: -Infinity,
        wetUntilMs: -Infinity,
        wetColor: '#D97706',
        wetSheen: '#FDE68A',
        inSpillId: null,
      });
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
      const dYaw = wrapAngle(p.a - prev.a);
      const yawRate = Math.abs(dYaw) / dtSec;
      const stunned = world.t < (v.stunnedUntil ?? 0);
      const hydroplaning = isVehicleHydroplaning(world, v);
      const driftCharge = getVehicleDriftCharge(v);
      const boosting =
        (Boolean(v.input?.boost) || (v.human && Math.abs(v.speedNow ?? speed) > BOOST_COLLISION_SPEED)) &&
        !stunned;

      // Wet tyre tracking when crossing any active spill puddle tile.
      const tx = Math.floor(p.x);
      const ty = Math.floor(p.y);
      const spillHere = world.spills.find((h) => h.x === tx && h.y === ty);
      if (spillHere) {
        const tint = puddleTintForSite(world.siteId);
        prev.wetColor = tint.baseHex;
        prev.wetSheen = tint.sheenHex;
        prev.wetUntilMs = nowMs + WET_TIRES_DURATION_MS;
        if (prev.inSpillId !== spillHere.id) {
          this.particles.emitWetSplash(p.x, p.y, p.a, {
            count: 8,
            color: tint.baseHex,
            sheenColor: tint.sheenHex,
            intensity: Math.max(0.7, Math.min(1.4, absSpeed / 3.5)),
          });
        }
        prev.inSpillId = spillHere.id;
      } else {
        prev.inSpillId = null;
      }

      // Rubber skid segments (or site-tinted wet tyre tracks for ~2.5s after exiting a puddle).
      const wetActive = nowMs < prev.wetUntilMs && dist > 0.025;
      const skidding =
        dist > 0.025 &&
        ((Boolean(v.braking) && absSpeed > 1.1) ||
          yawRate * absSpeed > 5.5 ||
          hydroplaning ||
          (stunned && absSpeed > 0.8));
      if (skidding || wetActive) {
        const pca = Math.cos(prev.a);
        const psa = Math.sin(prev.a);
        const rear = -0.26;
        const halfTrack = 0.21;
        const wetFrac = wetActive
          ? Math.max(0.15, (prev.wetUntilMs - nowMs) / WET_TIRES_DURATION_MS)
          : 0;
        for (const side of [-1, 1] as const) {
          const x0 = prev.x + pca * rear - psa * (side * halfTrack);
          const y0 = prev.y + psa * rear + pca * (side * halfTrack);
          const x1 = p.x + ca * rear - sa * (side * halfTrack);
          const y1 = p.y + sa * rear + ca * (side * halfTrack);
          if (wetActive) {
            this.particles.emitSkid(x0, y0, x1, y1, {
              color: prev.wetColor,
              alpha: (skidding ? 0.42 : 0.34) * wetFrac,
              width: 0.08,
              lifeMs: 4200,
            });
          } else {
            this.particles.emitSkid(x0, y0, x1, y1, {
              alpha: Boolean(v.braking) ? 0.36 : 0.26,
            });
          }
        }
      }

      // Rear steer-wheel drift smoke on hard lateral cornering, active drift charge, or hydroplaning.
      const hardCorner =
        !stunned &&
        absSpeed > 1.6 &&
        (yawRate * absSpeed > 4.2 || driftCharge > 0.15 || hydroplaning);
      if (hardCorner && nowMs - prev.driftSmokeMs >= DRIFT_SMOKE_INTERVAL_MS) {
        this.particles.emitDriftSmoke(p.x, p.y, p.a, {
          count: driftCharge >= 0.45 ? 3 : 2,
          color: driftCharge >= 0.45 ? '#FDE68A' : '#E2E8F0',
          intensity: Math.min(1.4, 0.65 + driftCharge * 0.75),
          sideSign: -(Math.sign(dYaw) || 1),
        });
        prev.driftSmokeMs = nowMs;
      }

      // Boost dust trail behind fast / boosting forklifts.
      if (boosting && absSpeed > 0.9 && nowMs - prev.dustMs >= BOOST_DUST_INTERVAL_MS) {
        this.particles.emitBoostDust(p.x, p.y, p.a, {
          intensity: Math.min(1.2, absSpeed / 5.5),
          count: 2,
        });
        prev.dustMs = nowMs;
      }

      // Aerodynamic slipstream ribbons while boosting, surging, or drafting behind a truck.
      const surgeActive = Boolean(v.liftBoostUntil && world.t < v.liftBoostUntil);
      const drafting = !stunned && Boolean(v.human) && absSpeed > 1.2 && isDraftingBehindTruck(world, v);
      if (
        (boosting || surgeActive || drafting) &&
        absSpeed > 1.2 &&
        nowMs - prev.draftRibbonMs >= DRAFT_RIBBON_INTERVAL_MS
      ) {
        this.particles.emitDraftRibbon(p.x, p.y, p.a, {
          count: boosting || surgeActive ? 2 : 1,
          color: surgeActive ? '#FDE68A' : '#BAE6FD',
          intensity: boosting || surgeActive ? 1.2 : 0.85,
        });
        prev.draftRibbonMs = nowMs;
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
    this.prevCargo.clear();
    this.recentIncidentAt.clear();
    this.knownFloorOrders.clear();
    this.seededFloorOrders = false;
    this.clearJuiceState();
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
