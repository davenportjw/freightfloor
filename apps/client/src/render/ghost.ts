/**
 * Ghost planner: the route the sim's own planner (`findPath`) would take from the driven
 * forklift to the highlighted order's pickup access tile (or the current guide target).
 * Computed client-side on the locally held World; pure helpers + a tiny memo so A* runs
 * only when the start tile / target / map changes.
 */
import type { DailyGhostEntry, DailyGhostsResponse } from '@warehouse/protocol';
import { findPath, type FareOffer, type GhostTrack, type Point, type World } from '@warehouse/sim';
import {
  DAILY_GHOST_DT,
  decodeDailyGhostTrack,
  sampleDailyGhost,
  type DailyGhostPose,
} from '../dailyGhostRecorder.js';
import { clampIndex } from '../ui/fareChoice.js';
import { forkHeightM, isoZ } from './liftGeometry.js';
import { drawPill, type ViewportSize } from './overlay2d.js';
import type { Painter } from './painter.js';
import type { ProjectFn } from './types.js';

export interface GridPt {
  x: number;
  y: number;
}

export interface GhostTarget {
  x: number;
  y: number;
  /** The order behind the target when known (offer option). */
  orderId: number | null;
}

/**
 * Path (tile cells) → polyline in grid coords: starts at the vehicle's pose and passes through
 * each cell centre. A null path yields an empty polyline.
 */
export function ghostPolyline(start: GridPt, path: readonly Point[] | null | undefined): GridPt[] {
  if (!path) return [];
  const out: GridPt[] = [{ x: start.x, y: start.y }];
  for (const c of path) out.push({ x: c.x + 0.5, y: c.y + 0.5 });
  return out.length > 1 ? out : [];
}

/**
 * Target tile for the ghost: the highlighted option's pickup access tile while an offer is open,
 * otherwise the server guide target (pick / drop) when it has coordinates.
 */
export function ghostTarget(
  offer: FareOffer | null | undefined,
  highlightedIdx: number,
  orders: ReadonlyArray<{ id: number; slot: { ax: number; ay: number } }>,
  guide: { kind: string; x?: number | null; y?: number | null } | null | undefined,
): GhostTarget | null {
  if (offer && offer.options.length) {
    const opt = offer.options[clampIndex(highlightedIdx, offer.options.length)];
    const o = orders.find((x) => x.id === opt.orderId);
    return o ? { x: o.slot.ax, y: o.slot.ay, orderId: o.id } : null;
  }
  if (guide && (guide.kind === 'pick' || guide.kind === 'drop') && guide.x != null && guide.y != null) {
    return { x: guide.x, y: guide.y, orderId: null };
  }
  return null;
}

/** Memoises the last planner run keyed by start tile, target and map/cones identity. */
export class GhostPlanner {
  private metaKey = '';
  private lastSx = -1;
  private lastSy = -1;
  private path: Point[] | null = null;

  /** Planner cells from (sx, sy) to the target; null when unreachable / no target. */
  plan(world: World, sx: number, sy: number, target: GhostTarget | null, mapVersion: number): Point[] | null {
    if (!target) {
      this.metaKey = '';
      this.lastSx = -1;
      this.lastSy = -1;
      this.path = null;
      return null;
    }
    const metaKey = `${mapVersion}|${world.tier}|${world.cones.size}|${target.x},${target.y}`;
    if (metaKey === this.metaKey && this.path !== null) {
      if (sx === this.lastSx && sy === this.lastSy) {
        return this.path;
      }
      const stepIdx = this.path.findIndex((p, i) => i < 3 && p.x === sx && p.y === sy);
      if (stepIdx >= 0) {
        this.path = this.path.slice(stepIdx + 1);
        this.lastSx = sx;
        this.lastSy = sy;
        return this.path;
      }
    }
    this.metaKey = metaKey;
    this.lastSx = sx;
    this.lastSy = sy;
    const inMap = sx >= 0 && sy >= 0 && sx < world.map.w && sy < world.map.h;
    this.path = inMap ? findPath(world, sx, sy, target.x, target.y) : null;
    return this.path;
  }
}

// ============================================================================
// Daily Shift Live Ghost Visuals (Today's #1 + My Best translucent ghosts)
// ============================================================================

/** Daily Shift ghost display mode cycled with `G`: `#1` → `My Best` → `Off`. */
export type DailyGhostMode = 'leader' | 'mine' | 'off';

export const DAILY_GHOST_MODES: readonly DailyGhostMode[] = ['leader', 'mine', 'off'];

export type DailyGhostSlot = 'leader' | 'mine';

export const DAILY_GHOST_COLORS: Readonly<Record<DailyGhostSlot, string>> = {
  leader: '#b45309',
  mine: '#0d9488',
};

const DAILY_GHOST_MODE_LABELS: Readonly<Record<DailyGhostMode, string>> = {
  leader: '#1',
  mine: 'My Best',
  off: 'Off',
};

/** Advance Daily Shift ghost mode (`leader` -> `mine` -> `off` -> `leader`). */
export function cycleDailyGhostMode(mode: DailyGhostMode): DailyGhostMode {
  const idx = DAILY_GHOST_MODES.indexOf(mode);
  return DAILY_GHOST_MODES[(idx + 1) % DAILY_GHOST_MODES.length];
}

/** Short plain-English label for a Daily Shift ghost mode. */
export function dailyGhostModeLabel(mode: DailyGhostMode): string {
  return DAILY_GHOST_MODE_LABELS[mode];
}

interface DecodedDailyGhost {
  slot: DailyGhostSlot;
  entry: DailyGhostEntry;
  track: GhostTrack;
  /** Precomputed full trail polyline in grid coordinates. */
  trail: GridPt[];
}

export interface DailyGhostRenderItem {
  slot: DailyGhostSlot;
  /** Pill text e.g. `#1 Ace · 420 pts` or `My Best · 310 pts`. */
  label: string;
  name: string;
  score: number;
  deliveries: number;
  color: string;
  pose: DailyGhostPose;
  /** Full run trail in grid coordinates. */
  trail: readonly GridPt[];
  /** Upcoming ~3 s bright trail segment ahead of the ghost's current pose. */
  aheadTrail: GridPt[];
  /** Pick / drop stop markers along the trail. */
  stops: Array<{ x: number; y: number; kind: 'pick' | 'drop' }>;
  /** Primary highlighted ghost (`true`) vs secondary translucent ghost (`false`). */
  primary: boolean;
}

function rgba(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

function buildTrail(track: GhostTrack): GridPt[] {
  const pts: GridPt[] = [];
  for (let i = 0; i < track.x.length; i++) {
    pts.push({ x: track.x[i], y: track.y[i] });
  }
  return pts;
}

function buildAheadTrail(track: GhostTrack, runElapsedSec: number, windowSec = 3): GridPt[] {
  const n = track.x.length;
  if (n < 2) return [];
  const f0 = Math.max(0, Math.min(n - 1, runElapsedSec / DAILY_GHOST_DT));
  const f1 = Math.min(n - 1, f0 + windowSec / DAILY_GHOST_DT);
  if (f1 - f0 < 0.05) return [];

  const at = (f: number): GridPt => {
    const i = Math.max(0, Math.min(n - 1, Math.floor(f)));
    const j = Math.min(n - 1, i + 1);
    const u = Math.max(0, Math.min(1, f - i));
    return {
      x: track.x[i] + (track.x[j] - track.x[i]) * u,
      y: track.y[i] + (track.y[j] - track.y[i]) * u,
    };
  };

  const out: GridPt[] = [at(f0)];
  for (let i = Math.floor(f0) + 1; i < f1; i++) {
    out.push({ x: track.x[i], y: track.y[i] });
  }
  out.push(at(f1));
  return out;
}

function buildStops(track: GhostTrack): Array<{ x: number; y: number; kind: 'pick' | 'drop' }> {
  const out: Array<{ x: number; y: number; kind: 'pick' | 'drop' }> = [];
  for (const e of track.events) {
    if (e.kind !== 'pick' && e.kind !== 'drop') continue;
    if (e.i < 0 || e.i >= track.x.length) continue;
    out.push({ x: track.x[e.i], y: track.y[e.i], kind: e.kind });
  }
  return out;
}

/**
 * Reusable Daily Shift ghost manager & renderer helper for both `UnifiedWebGLRenderer`
 * (via `sample()` + `drawOnOverlay()`) and Canvas2D `Painter` (via `drawOnPainter()`).
 * Decodes and caches Today's #1 and My Best tracks; never fabricates ghosts when absent.
 */
export class DailyGhostVisual {
  private mode: DailyGhostMode = 'leader';
  private leader: DecodedDailyGhost | null = null;
  private mine: DecodedDailyGhost | null = null;
  private leaderKey = '';
  private mineKey = '';

  constructor(initialMode: DailyGhostMode = 'leader') {
    this.mode = initialMode;
  }

  getMode(): DailyGhostMode {
    return this.mode;
  }

  setMode(mode: DailyGhostMode): void {
    this.mode = mode;
  }

  /** Cycle ghost visibility mode (`G` hotkey): `#1` -> `My Best` -> `Off` -> `#1`. */
  cycleMode(): DailyGhostMode {
    this.mode = cycleDailyGhostMode(this.mode);
    return this.mode;
  }

  hasLeader(): boolean {
    return this.leader !== null;
  }

  hasMyBest(): boolean {
    return this.mine !== null;
  }

  /** Load real server/local Daily Shift ghost data (`null` clears all active ghosts). */
  setData(data: DailyGhostsResponse | null | undefined): void {
    if (!data) {
      this.leader = null;
      this.mine = null;
      this.leaderKey = '';
      this.mineKey = '';
      return;
    }

    const nextLeader = data.leader;
    const nextLeaderKey = nextLeader ? `${nextLeader.publicId}|${nextLeader.score}|${nextLeader.track}` : '';
    if (nextLeaderKey !== this.leaderKey) {
      this.leaderKey = nextLeaderKey;
      const track = nextLeader ? decodeDailyGhostTrack(nextLeader.track) : null;
      this.leader =
        nextLeader && track && track.x.length >= 2
          ? { slot: 'leader', entry: nextLeader, track, trail: buildTrail(track) }
          : null;
    }

    const nextMine = data.myBest;
    const nextMineKey = nextMine ? `${nextMine.publicId}|${nextMine.score}|${nextMine.track}` : '';
    if (nextMineKey !== this.mineKey) {
      this.mineKey = nextMineKey;
      const track = nextMine ? decodeDailyGhostTrack(nextMine.track) : null;
      this.mine =
        nextMine && track && track.x.length >= 2
          ? { slot: 'mine', entry: nextMine, track, trail: buildTrail(track) }
          : null;
    }
  }

  private toRenderItem(g: DecodedDailyGhost, runElapsedSec: number, primary: boolean): DailyGhostRenderItem | null {
    const pose = sampleDailyGhost(g.track, runElapsedSec);
    if (!pose) return null;
    const isSameAsLeader =
      g.slot === 'leader' && this.mine !== null && this.mine.entry.track === g.entry.track;
    const label =
      g.slot === 'leader'
        ? isSameAsLeader
          ? `#1 You · ${Math.round(g.entry.score)} pts`
          : `#1 ${g.entry.name} · ${Math.round(g.entry.score)} pts`
        : `My Best · ${Math.round(g.entry.score)} pts`;

    return {
      slot: g.slot,
      label,
      name: g.entry.name,
      score: g.entry.score,
      deliveries: g.entry.deliveries,
      color: DAILY_GHOST_COLORS[g.slot],
      pose,
      trail: g.trail,
      aheadTrail: buildAheadTrail(g.track, runElapsedSec),
      stops: buildStops(g.track),
      primary,
    };
  }

  /**
   * Sample currently visible Daily Shift ghosts at `runElapsedSec`.
   * - `'leader'` mode: Today's #1 (`primary: true`) + distinct My Best (`primary: false`) when both exist.
   * - `'mine'` mode: My Best (`primary: true`) only.
   * - `'off'` mode: empty array.
   */
  sample(runElapsedSec: number): DailyGhostRenderItem[] {
    if (this.mode === 'off') return [];
    const out: DailyGhostRenderItem[] = [];

    if (this.mode === 'leader') {
      if (this.leader) {
        const item = this.toRenderItem(this.leader, runElapsedSec, true);
        if (item) out.push(item);
      }
      if (this.mine && (!this.leader || this.mine.entry.track !== this.leader.entry.track)) {
        const item = this.toRenderItem(this.mine, runElapsedSec, !this.leader);
        if (item) out.push(item);
      }
      return out;
    }

    if (this.mode === 'mine' && this.mine) {
      const item = this.toRenderItem(this.mine, runElapsedSec, true);
      if (item) out.push(item);
    }
    return out;
  }

  /** Draw faint ghost trails and translucent ghost forklifts on a Canvas2D `Painter`. */
  drawOnPainter(
    pt: Painter,
    runElapsedSec: number,
    opts: { reducedMotion?: boolean; dim?: number } = {},
  ): void {
    const items = this.sample(runElapsedSec);
    if (!items.length) return;
    const ctx = pt.ctx;
    const z = pt.cam.zoom;
    const dim = opts.dim ?? 1;
    const reducedMotion = Boolean(opts.reducedMotion);

    for (const item of items) {
      // Faint trail for primary ghost
      if (item.primary && item.trail.length >= 2) {
        ctx.save();
        ctx.globalAlpha *= dim;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.setLineDash([6, 4]);
        ctx.beginPath();
        for (let i = 0; i < item.trail.length; i++) {
          const [sx, sy] = pt.P(item.trail[i].x, item.trail[i].y);
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        }
        ctx.strokeStyle = rgba(item.color, 0.24);
        ctx.lineWidth = Math.max(2, 2.8 * z);
        ctx.stroke();

        if (item.aheadTrail.length >= 2) {
          ctx.setLineDash([]);
          ctx.beginPath();
          for (let i = 0; i < item.aheadTrail.length; i++) {
            const [sx, sy] = pt.P(item.aheadTrail[i].x, item.aheadTrail[i].y);
            if (i === 0) ctx.moveTo(sx, sy);
            else ctx.lineTo(sx, sy);
          }
          ctx.strokeStyle = rgba(item.color, 0.55);
          ctx.lineWidth = Math.max(2.5, 3.8 * z);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Translucent ghost forklift body, mast, forks & carried stack
      const p = item.pose;
      const ca = Math.cos(p.a);
      const sa = Math.sin(p.a);
      ctx.save();
      ctx.globalAlpha = (item.primary ? 0.48 : 0.28) * (p.done ? 0.6 : 1) * dim;
      pt.footprintShadow(p.x, p.y, 0.95, 0.6, p.a, 0.12);
      pt.oBox(p.x - ca * 0.1, p.y - sa * 0.1, 0.62, 0.5, p.a, 0, 9, item.color, 'rgba(255,255,255,0.65)');
      pt.oBox(p.x + ca * 0.25, p.y + sa * 0.25, 0.07, 0.46, p.a, 0, 22, item.color);
      const forkZ = isoZ(forkHeightM(p.fork));
      pt.oBox(p.x + ca * 0.5, p.y + sa * 0.5, 0.36, 0.32, p.a, forkZ, 1.5, item.color);
      for (let k = 0; k < p.cargo; k++) {
        const lat = reducedMotion ? 0 : p.sway * 0.05 * (k + 1);
        pt.oBox(
          p.x + ca * 0.56 - sa * lat,
          p.y + sa * 0.56 + ca * lat,
          0.42,
          0.4,
          p.a,
          forkZ + 2 + k * 13,
          11,
          '#D9B98A',
        );
      }
      ctx.restore();

      const [sx, sy] = pt.P(p.x, p.y, 34 + Math.max(0, p.cargo - 1) * 13);
      ctx.save();
      ctx.globalAlpha = (item.primary ? 0.92 : 0.68) * dim;
      pt.pill(item.label, sx, sy - 12, rgba(item.color, 0.9));
      ctx.restore();
    }
  }

  /**
   * Draw faint ghost trails, translucent floor markers, and floating score pills onto the
   * 2D overlay canvas used by `UnifiedWebGLRenderer` (works across iso, chase, and cab cameras).
   */
  drawOnOverlay(
    ctx: CanvasRenderingContext2D,
    project: ProjectFn,
    runElapsedSec: number,
    opts: { viewport?: ViewportSize; dim?: number } = {},
  ): void {
    const items = this.sample(runElapsedSec);
    if (!items.length) return;
    const dim = opts.dim ?? 1;
    const vp = opts.viewport;

    const strokePolyline = (pts: readonly GridPt[], style: string, width: number, dashed: boolean) => {
      if (pts.length < 2) return;
      ctx.save();
      ctx.beginPath();
      let started = false;
      for (const pt of pts) {
        const s = project(pt.x, pt.y, 0.08);
        if (!s) {
          started = false;
          continue;
        }
        if (!started) {
          ctx.moveTo(s[0], s[1]);
          started = true;
        } else {
          ctx.lineTo(s[0], s[1]);
        }
      }
      if (started) {
        ctx.strokeStyle = style;
        ctx.lineWidth = width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.setLineDash(dashed ? [6, 4] : []);
        ctx.stroke();
      }
      ctx.restore();
    };

    for (const item of items) {
      if (item.primary) {
        strokePolyline(item.trail, rgba(item.color, 0.24 * dim), 2.5, true);
        strokePolyline(item.aheadTrail, rgba(item.color, 0.58 * dim), 3.5, false);
      }

      const p = item.pose;
      const ca = Math.cos(p.a);
      const sa = Math.sin(p.a);
      const corners: GridPt[] = [
        { x: p.x + ca * 0.45 - sa * 0.28, y: p.y + sa * 0.45 + ca * 0.28 },
        { x: p.x + ca * 0.45 + sa * 0.28, y: p.y + sa * 0.45 - ca * 0.28 },
        { x: p.x - ca * 0.45 + sa * 0.28, y: p.y - sa * 0.45 - ca * 0.28 },
        { x: p.x - ca * 0.45 - sa * 0.28, y: p.y - sa * 0.45 + ca * 0.28 },
      ];
      const projectedCorners = corners.map((c) => project(c.x, c.y, 0.12));
      if (projectedCorners.every((c): c is [number, number] => c !== null)) {
        ctx.save();
        ctx.globalAlpha = (item.primary ? 0.42 : 0.25) * (p.done ? 0.6 : 1) * dim;
        ctx.beginPath();
        ctx.moveTo(projectedCorners[0][0], projectedCorners[0][1]);
        for (let k = 1; k < projectedCorners.length; k++) {
          ctx.lineTo(projectedCorners[k][0], projectedCorners[k][1]);
        }
        ctx.closePath();
        ctx.fillStyle = rgba(item.color, 0.65);
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.restore();
      }

      const labelPos = project(p.x, p.y, 3.2 + Math.max(0, p.cargo - 1) * 0.9);
      if (labelPos) {
        const inView =
          !vp ||
          (labelPos[0] >= -80 &&
            labelPos[0] <= vp.w + 80 &&
            labelPos[1] >= -40 &&
            labelPos[1] <= vp.h + 40);
        if (inView) {
          ctx.save();
          ctx.globalAlpha = (item.primary ? 0.92 : 0.68) * dim;
          drawPill(ctx, item.label, labelPos[0], labelPos[1], rgba(item.color, 0.9));
          ctx.restore();
        }
      }
    }
  }
}
