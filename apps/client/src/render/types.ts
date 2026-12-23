/**
 * Shared render-seam types for 2D Canvas (`WarehouseRenderer`), first-person Cab View
 * (`CabRenderer`), and 3D WebGL renderers.
 *
 * Leaf module inside `render/` (imports only types from existing leaf render helpers) so
 * every render and FPV module can share these contracts with zero circular imports.
 */
import type { Callout, RivalBubble } from './fx.js';
import type { Pose } from './motion.js';
import type { CargoLean } from './vehicles.js';
import type { WheelMotion } from './wheels.js';

/**
 * Projects grid coordinates `(gx, gy)` at height `zM` metres above the floor to viewport CSS px,
 * or returns `null` when behind the camera / outside projection bounds.
 */
export type ProjectFn = (gx: number, gy: number, zM: number) => [number, number] | null;

/** Surface finish hint for 3D PBR material bucketing. */
export type MaterialFinish = 'matte' | 'satin' | 'metal' | 'emissive';

/** 3D WebGL visual quality tier (`low` | `medium` | `high` default | `ultra`). */
export type GraphicsQuality = 'low' | 'medium' | 'high' | 'ultra';

/** Client-only visual quality preferences (never affect sim or network clocks). */
export interface VisualSettings {
  /** Subtle architectural shift lighting (directional + ambient shift mood). */
  shiftLighting: boolean;
  /** Client-only visual effects (particles, skid marks, live multiplayer cargo lean). */
  visualFx: boolean;
  /** WebGL post-processing pipeline (AgX bloom & boost radial speed-vignette; default `true`). */
  postFx?: boolean;
  /** 3D WebGL graphics quality preset (default `'high'`). */
  graphicsQuality?: GraphicsQuality;
}

export const DEFAULT_VISUAL_SETTINGS: Readonly<VisualSettings> = {
  shiftLighting: true,
  visualFx: true,
  postFx: true,
  graphicsQuality: 'high',
};

export type ParticleKind = 'dust' | 'spark' | 'confetti' | 'exhaust' | 'splash' | 'puff';

export type BurstKind = 'delivery' | 'combo' | 'perfect-lift' | 'spill';

export interface Particle {
  kind: ParticleKind;
  /** World grid position (tiles) and elevation (metres above floor). */
  x: number;
  y: number;
  z: number;
  /** Velocity in tiles/sec (`vx`, `vy`) and metres/sec (`vz`). */
  vx: number;
  vy: number;
  vz: number;
  /** Vertical acceleration (m/s²); negative pulls down, positive rises gently. */
  gravity: number;
  /** Visual radius in tiles. */
  size: number;
  /** Current elapsed age (ms) and total lifetime (ms). */
  ageMs: number;
  lifeMs: number;
  /** CSS colour string (`#rrggbb`). */
  color: string;
  /** Base opacity (0..1) before lifetime fade. */
  alpha: number;
}

export interface SkidMark {
  /** Start and end points on the floor plane (grid tiles). */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Track width in tiles. */
  width: number;
  /** Current elapsed age (ms) and total lifetime (ms). */
  ageMs: number;
  lifeMs: number;
  /** CSS colour string (`#rrggbb`). */
  color: string;
  /** Base opacity (0..1) before lifetime fade. */
  alpha: number;
}

export interface ActiveCallout extends Callout {
  born: number;
  slot?: number;
}

export interface ActiveBubble extends RivalBubble {
  born: number;
}

/** 2D CSS-pixel screen shake offset produced by live impact jolts. */
export interface ShakeOffset {
  x: number;
  y: number;
}

/** Minimal order appearance metadata preserved for sliding/tumbling cargo micro-animations. */
export interface CargoVisualMeta {
  id: number;
  p0: boolean;
  isTransfer?: boolean;
  trait?: 'standard' | 'fragile' | 'heavy' | 'perishable' | 'hazmat';
  freshness?: number;
}

/** 160 ms eased pickup/drop slide micro-tween keyed by vehicle id. */
export interface PalletTween {
  kind: 'pick' | 'drop';
  /** Normalized cubic ease-out progress in `[0, 1]` (`1` = settled). */
  t: number;
  /** Order appearance metadata for rendering departing drop slides. */
  order?: CargoVisualMeta;
  /** Slide origin in grid tiles (`fromX`, `fromY`) and iso-px (`fromZ`). */
  fromX?: number;
  fromY?: number;
  fromZ?: number;
  /** Slide destination in grid tiles (`toX`, `toY`) and iso-px (`toZ`). */
  toX?: number;
  toY?: number;
  toZ?: number;
}

/** Active 3D tumbling / bouncing dropped-pallet pose in regular play. */
export interface LiveTumblePose {
  orderId: number;
  order: CargoVisualMeta;
  /** Current grid coordinates (tiles). */
  x: number;
  y: number;
  /** Current base elevation above floor (iso-px). */
  z: number;
  /** Heading rotation (rad). */
  angle: number;
  /** Forward/side tumble pitch (rad). */
  pitch: number;
  /** Sideways sway tilt in `[-1, 1]` while airborne. */
  tilt: number;
  /** Ground shadow scale factor (`0..1`, shrinks with height). */
  shadowScale: number;
}

/**
 * Single read-only per-frame presentation snapshot shared across 2D and 3D renderers.
 * Strictly client-visual — never mutates sim state or prediction clocks.
 */
export interface PresentationFrame {
  nowMs: number;
  dtMs: number;
  /** Smoothed world time (game-min) for conveyor totes, dock rigs, and fading floor markers. */
  smoothT: number;
  /** Smoothed render poses for every active vehicle. */
  poses: ReadonlyMap<string, Pose>;
  /** Eased fork heights (0..1) keyed by vehicle id. */
  forks: ReadonlyMap<string, number>;
  /** Client-only wheel roll, steering angle, and braking pitch (empty under reduced motion). */
  wheelMotion: ReadonlyMap<string, WheelMotion>;
  /** Visual cargo lean per vehicle (explicit Trials lean overrides live whip for `myVid`). */
  cargoLean: ReadonlyMap<string, CargoLean>;
  /** Live cargo lean for `myVid`, or `undefined` when unavailable / disabled. */
  liveLean: CargoLean | undefined;
  /** Read-only snapshot of active client particles. */
  particles: readonly Particle[];
  /** Read-only snapshot of active floor skid mark segments. */
  skids: readonly SkidMark[];
  /** Active floating driver callouts. */
  callouts: readonly ActiveCallout[];
  /** Active rival speech bubbles. */
  bubbles: readonly ActiveBubble[];
  /** True when prefers-reduced-motion is active. */
  reducedMotion: boolean;
  /** Active visual settings applied for this frame. */
  visualSettings: Readonly<VisualSettings>;
  /** Current live impact camera shake offset in CSS px (`{ x: 0, y: 0 }` when idle or reducedMotion). */
  shakeOffset?: ShakeOffset;
  /** True during a brief visual-only impact hitstop freeze frame (false under reducedMotion). */
  hitstopActive?: boolean;
  /** Active 160 ms pallet pickup/drop micro-tweens keyed by vehicle id. */
  palletTweens?: ReadonlyMap<string, PalletTween>;
  /** Active 160 ms floor pallet pop-in progress (`0..1`) keyed by order id. */
  floorPalletPops?: ReadonlyMap<number, number>;
  /** Active 3D tumbling / bouncing dropped pallets in regular play (empty under reducedMotion). */
  tumbles?: readonly LiveTumblePose[];
  /** Order IDs currently airborne in `tumbles` so static floor pallets wait until landing. */
  hiddenTumbleOrderIds?: ReadonlySet<number>;
  /** Transient corner-exit drift charge (`0..1`) keyed by vehicle id (omitted when zero). */
  driftCharge?: ReadonlyMap<string, number>;
  /** Vehicle IDs currently hydroplaning across a spill (empty when none). */
  hydroplaningIds?: ReadonlySet<string>;
}
