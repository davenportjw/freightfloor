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

/** Client-only visual quality preferences (never affect sim or network clocks). */
export interface VisualSettings {
  /** Subtle architectural shift lighting (directional + ambient shift mood). */
  shiftLighting: boolean;
  /** Client-only visual effects (particles, skid marks, live multiplayer cargo lean). */
  visualFx: boolean;
}

export const DEFAULT_VISUAL_SETTINGS: Readonly<VisualSettings> = {
  shiftLighting: true,
  visualFx: true,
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
}
