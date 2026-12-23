/**
 * Shared screen-space 2D overlay helpers parameterized by `ProjectFn` and strictly driven by
 * injected `nowMs` (ZERO direct `performance.now()` calls).
 *
 * Used across `WarehouseRenderer` (Canvas2D iso), `CabRenderer` (3D FPV), and Wave 3 WebGL
 * renderers so labels, P0 stars, callouts, rival speech bubbles, rack-lift gauges, PiP frames,
 * flash badges, and off-screen chevrons share one consistent, clock-safe implementation.
 */
import {
  evaluateRackLift,
  isRackSlot,
  RACK_LEVEL_FORK_TARGETS,
  rackLiftWindows,
  type DistrictKind,
  type Order,
  type Vehicle,
} from '@warehouse/sim';
import { rackLiftFlashAlpha, type RackLiftController } from '../ui/rackLiftMinigame.js';
import { BUBBLE_MS, CALLOUT_MS, calloutColor, wrapBubbleText } from './fx.js';
import { beamTopM, isoZ } from './liftGeometry.js';
import type { Pose } from './motion.js';
import type { Painter } from './painter.js';
import type { ActiveBubble, ActiveCallout, Particle, ProjectFn, SkidMark } from './types.js';
import { isVehicleCharging } from './vehicles.js';

const GRADE_COL = { perfect: '#34d399', clean: '#fbbf24', scrape: '#f87171' } as const;

export interface ViewportSize {
  w: number;
  h: number;
}

export interface OverlayLiftTarget {
  level: 0 | 1 | 2;
  district?: DistrictKind;
  forkLiftMul?: number;
  active?: boolean;
}

export interface PipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Rounded label pill centred at screen `(sx, sy)` with optional crisp rim stroke. */
export function drawPill(
  ctx: CanvasRenderingContext2D,
  text: string,
  sx: number,
  sy: number,
  bg: string,
  fg = '#fff',
  stroke?: string,
): void {
  ctx.font = '700 12px Inter, -apple-system, sans-serif';
  const w = ctx.measureText(text).width + 14;
  ctx.fillStyle = bg;
  ctx.beginPath();
  ctx.roundRect(sx - w / 2, sy - 10, w, 20, 7);
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, sx, sy + 0.5);
}

/** Five-point star centred at screen `(sx, sy)`. */
export function drawStar(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  r: number,
  fill: string,
): void {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const rr = i % 2 ? r * 0.45 : r;
    const t = -Math.PI / 2 + (i * Math.PI) / 5;
    ctx.lineTo(sx + Math.cos(t) * rr, sy + Math.sin(t) * rr);
  }
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = '#92400E';
  ctx.lineWidth = 1;
  ctx.stroke();
}

export interface RivalLabelsOptions {
  vehicles: readonly Vehicle[];
  poses: ReadonlyMap<string, Pose>;
  project: ProjectFn;
  viewport: ViewportSize;
  myVid?: string | null;
  /** Optional max distance from `myVid` in tiles (e.g. 14 in Cab View). */
  maxDistTiles?: number;
  /** Elevation above floor in metres (default 5.6 m). */
  zM?: number;
  /** Include `myVid` when true (default false = rivals only). */
  includeSelf?: boolean;
  /** Draw green charging outline around the battery bar when actively charging (default true). */
  showChargeOutline?: boolean;
}

/** Vehicle callsign text + compact battery bar projected via `project`. */
export function drawRivalLabels(ctx: CanvasRenderingContext2D, opts: RivalLabelsOptions): void {
  const { vehicles, poses, project, viewport } = opts;
  const myP = opts.myVid ? poses.get(opts.myVid) : undefined;
  const maxDist = opts.maxDistTiles ?? Infinity;
  const zM = opts.zM ?? 5.6;
  const includeSelf = Boolean(opts.includeSelf);
  const showChargeOutline = opts.showChargeOutline ?? true;

  ctx.save();
  ctx.font = '700 11px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (const v of vehicles) {
    if (!includeSelf && opts.myVid && v.id === opts.myVid) continue;
    const p = poses.get(v.id);
    if (!p) continue;
    if (Number.isFinite(maxDist) && myP && Math.hypot(p.x - myP.x, p.y - myP.y) > maxDist) continue;
    const s = project(p.x, p.y, zM);
    if (!s || s[0] < 0 || s[0] > viewport.w || s[1] < 0 || s[1] > viewport.h) continue;

    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,0.9)';
    ctx.fillStyle = '#334155';
    ctx.strokeText(v.id, s[0], s[1]);
    ctx.fillText(v.id, s[0], s[1]);

    const bw = 26;
    const bx = s[0] - bw / 2;
    const by = s[1] + 7;
    const bat = Math.max(0, Math.min(100, v.battery));
    ctx.fillStyle = 'rgba(15,23,42,0.18)';
    ctx.fillRect(bx, by, bw, 4);
    ctx.fillStyle = bat < 20 ? '#DC2626' : bat < 40 ? '#D97706' : '#16A34A';
    ctx.fillRect(bx, by, (bw * bat) / 100, 4);
    if (showChargeOutline && isVehicleCharging(v)) {
      ctx.strokeStyle = '#22C55E';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(bx - 0.5, by - 0.5, bw + 1, 5);
    }
  }
  ctx.restore();
}

export interface P0StarsOptions {
  orders: readonly Order[];
  project: ProjectFn;
  viewport: ViewportSize;
  rackLiftEnabled?: boolean;
  hiddenOrders?: ReadonlySet<number>;
  /** Star radius in CSS px (default 8). */
  radius?: number;
  /** Extra height above the pallet base/beam in metres (default 2.1 m). */
  zOffsetM?: number;
}

/** Five-point gold rush stars floating over active P0 pallets in view. */
export function drawP0Stars(ctx: CanvasRenderingContext2D, opts: P0StarsOptions): void {
  const { orders, project, viewport } = opts;
  const r = opts.radius ?? 8;
  const zOff = opts.zOffsetM ?? 2.1;

  ctx.save();
  for (const o of orders) {
    if (!o.p0 || o.state === 'picked' || o.state === 'done') continue;
    if (opts.hiddenOrders?.has(o.id)) continue;
    const s = o.slot;
    const elevated = Boolean(opts.rackLiftEnabled && isRackSlot(s));
    const zM = (elevated ? beamTopM((s.level ?? 0) as 0 | 1 | 2) : 0) + zOff;
    const px = elevated ? s.rx * 0.65 + s.ax * 0.35 : s.ax;
    const py = elevated ? s.ry * 0.65 + s.ay * 0.35 : s.ay;
    const pt = project(px + 0.5, py + 0.5, zM);
    if (!pt || pt[0] < -r * 2 || pt[0] > viewport.w + r * 2 || pt[1] < -r * 2 || pt[1] > viewport.h + r * 2) continue;
    drawStar(ctx, pt[0], pt[1], r, '#FBBF24');
  }
  ctx.restore();
}

export interface CalloutStackOptions {
  callouts: readonly ActiveCallout[];
  nowMs: number;
  reducedMotion: boolean;
  /** Screen-space anchor `[sx, sy]` (or omit and supply `project` + `worldPos`). */
  anchor?: [number, number] | null;
  project?: ProjectFn;
  worldPos?: { gx: number; gy: number; zM: number };
  /** `'pill'` (Cab/3D HUD pills) or `'text'` (bold outlined floating text, classic iso). Default `'pill'`. */
  style?: 'pill' | 'text';
  /** Total upward rise over `CALLOUT_MS` in CSS px. */
  risePx?: number;
  /** Vertical spacing between stacked slots in CSS px. */
  rowGapPx?: number;
}

/** Stacked rising floating driver callouts; uses `nowMs` exclusively. */
export function drawCalloutStack(ctx: CanvasRenderingContext2D, opts: CalloutStackOptions): void {
  const { callouts, nowMs, reducedMotion } = opts;
  const live = callouts.filter((c) => nowMs - c.born < CALLOUT_MS);
  if (!live.length) return;

  const anchor =
    opts.anchor !== undefined
      ? opts.anchor
      : opts.project && opts.worldPos
        ? opts.project(opts.worldPos.gx, opts.worldPos.gy, opts.worldPos.zM)
        : null;
  if (!anchor) return;

  const style = opts.style ?? 'pill';
  const riseMax = opts.risePx ?? (style === 'text' ? 28 : 40);
  const rowGap = opts.rowGapPx ?? (style === 'text' ? 22 : 26);
  const [ax, ay] = anchor;
  const n = live.length;

  ctx.save();
  if (style === 'text') {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 18px Inter, system-ui, sans-serif';
    ctx.lineJoin = 'round';
  }
  live.forEach((c, i) => {
    const k = Math.max(0, Math.min(1, (nowMs - c.born) / CALLOUT_MS));
    const slot = c.slot ?? n - 1 - i;
    const rise = reducedMotion ? 0 : riseMax * k;
    const y = ay - rise - slot * rowGap;
    if (style === 'text') {
      ctx.globalAlpha = k < 0.7 ? 1 : Math.max(0, 1 - (k - 0.7) / 0.3);
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(255,251,240,0.95)';
      ctx.strokeText(c.text, ax, y);
      ctx.fillStyle = calloutColor(c.tone);
      ctx.fillText(c.text, ax, y);
    } else {
      ctx.globalAlpha = k < 0.72 ? 1 : Math.max(0, 1 - (k - 0.72) / 0.28);
      ctx.save();
      ctx.font = '800 13px Inter, -apple-system, sans-serif';
      const pw = ctx.measureText(c.text).width + 18;
      const ph = 24;
      ctx.shadowColor = 'rgba(15,23,42,0.45)';
      ctx.shadowBlur = 6;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = calloutColor(c.tone);
      ctx.beginPath();
      ctx.roundRect(ax - pw / 2, y - ph / 2, pw, ph, 8);
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(c.text, ax, y + 0.5);
      ctx.restore();
    }
  });
  ctx.restore();
}

export interface SpeechBubblesOptions {
  bubbles: readonly ActiveBubble[];
  poses: ReadonlyMap<string, Pose>;
  project: ProjectFn;
  viewport: ViewportSize;
  nowMs: number;
  /** Elevation above the rival vehicle in metres (default 4.2 m). */
  zM?: number;
  /** `'sepia'` (with callsign header + pointer tail) or `'card'` (compact white card). Default `'sepia'`. */
  theme?: 'sepia' | 'card';
}

/** Speech bubbles anchored above rival forklifts via `project`, strictly timed by `nowMs`. */
export function drawSpeechBubbles(ctx: CanvasRenderingContext2D, opts: SpeechBubblesOptions): void {
  const { bubbles, poses, project, viewport, nowMs } = opts;
  const live = bubbles.filter((b) => nowMs - b.born < BUBBLE_MS);
  if (!live.length) return;
  const zM = opts.zM ?? 4.2;
  const theme = opts.theme ?? 'sepia';

  ctx.save();
  for (const b of live) {
    const p = poses.get(b.vid);
    if (!p) continue;
    const s = project(p.x, p.y, zM);
    if (!s) continue;
    const k = Math.max(0, Math.min(1, (nowMs - b.born) / BUBBLE_MS));
    ctx.globalAlpha = k < 0.85 ? 1 : Math.max(0, 1 - (k - 0.85) / 0.15);

    if (theme === 'card') {
      const lines = wrapBubbleText(b.text);
      ctx.font = '600 12px sans-serif';
      const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16;
      const h = lines.length * 15 + 10;
      const x = Math.max(8, Math.min(viewport.w - w - 8, s[0] - w / 2));
      const y = Math.max(8, s[1] - h);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 8);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#0F172A';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      lines.forEach((l, i) => ctx.fillText(l, x + 8, y + 6 + i * 15));
    } else {
      ctx.font = '600 13px Inter, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const lines = [`${b.vid}:`, ...wrapBubbleText(b.text)];
      const lh = 17;
      const padX = 10;
      const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + padX * 2;
      const h = lines.length * lh + 10;
      const bx = Math.max(6, Math.min(viewport.w - w - 6, s[0] - w / 2));
      const by = Math.max(6, s[1] - h - 14);
      ctx.fillStyle = '#FFF8E7';
      ctx.strokeStyle = '#8B6F47';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(bx, by, w, h, 8);
      ctx.fill();
      ctx.stroke();
      const tx = Math.max(bx + 10, Math.min(bx + w - 10, s[0]));
      ctx.beginPath();
      ctx.moveTo(tx - 7, by + h - 0.5);
      ctx.lineTo(s[0], s[1] - 2);
      ctx.lineTo(tx + 7, by + h - 0.5);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      lines.forEach((l, i) => {
        ctx.fillStyle = i === 0 ? '#B91C1C' : '#3F2E1C';
        ctx.font = i === 0 ? '800 13px Inter, system-ui, sans-serif' : '600 13px Inter, system-ui, sans-serif';
        ctx.fillText(l, bx + padX, by + 5 + lh / 2 + i * lh);
      });
    }
  }
  ctx.restore();
}

export interface DockedLiftGaugeOptions {
  target: OverlayLiftTarget;
  fork: number;
  active: boolean;
  viewport: ViewportSize;
}

/** Compact right-docked vertical rack-lift height gauge driven by exact server grading windows. */
export function drawDockedLiftGauge(ctx: CanvasRenderingContext2D, opts: DockedLiftGaugeOptions): void {
  const { target, active, viewport } = opts;
  const nwin = rackLiftWindows(target.level, {
    forkLiftMul: target.forkLiftMul,
    district: target.district,
  });
  const fork = Math.max(0, Math.min(1, Number.isFinite(opts.fork) ? opts.fork : 0));
  const grade = evaluateRackLift(fork, target.level, {
    forkLiftMul: target.forkLiftMul,
    district: target.district,
  }).grade;

  const compact = viewport.w <= 680;
  const trackH = compact ? 150 : 180;
  const trackW = 18;
  const cardW = trackW + 44;
  const cardH = trackH + 30;
  const x = viewport.w - cardW - 16;
  const y = Math.max(
    compact ? 96 : 104,
    Math.min(viewport.h - cardH - (compact ? 170 : 72), viewport.h * 0.5 - cardH / 2 + 60),
  );
  const tx = x + 8;
  const ty = y + 22;
  const yOf = (f: number) => ty + (1 - Math.max(0, Math.min(1, f))) * trackH;

  ctx.save();
  ctx.fillStyle = 'rgba(15,20,28,0.92)';
  ctx.strokeStyle = active ? GRADE_COL[grade] : '#64748b';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(x, y, cardW, cardH, 8);
  ctx.fill();
  ctx.stroke();

  ctx.font = '700 9.5px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = active ? '#6ee7b7' : '#e2e8f0';
  ctx.fillText(`LIFT L${target.level + 1}`, x + cardW / 2, y + 11);

  ctx.fillStyle = 'rgba(9,13,20,0.96)';
  ctx.fillRect(tx, ty, trackW, trackH);

  const band = (half: number, fill: string) => {
    const top = yOf(nwin.targetFork + half);
    const bot = yOf(nwin.targetFork - half);
    ctx.fillStyle = fill;
    ctx.fillRect(tx + 1.5, top, trackW - 3, Math.max(3, bot - top));
  };
  band(nwin.cleanWindow, 'rgba(245,158,11,0.42)');
  band(nwin.perfectWindow, 'rgba(16,185,129,0.88)');

  ctx.font = '700 11px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  const levels = target.district === 'fast' ? 2 : 3;
  for (let l = 0; l < levels; l++) {
    const ly = yOf(RACK_LEVEL_FORK_TARGETS[l]!);
    ctx.fillStyle = l === target.level ? '#6ee7b7' : '#94a3b8';
    ctx.fillText(`L${l + 1}`, tx + trackW + 6, ly);
  }

  const cy = yOf(fork);
  ctx.fillStyle = '#f8fafc';
  ctx.strokeStyle = GRADE_COL[grade];
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(tx - 4, cy - 3, trackW + 8, 6, 2.5);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

export interface PipFrameOptions {
  rect: PipRect;
  target: OverlayLiftTarget;
  fork: number;
  title?: string;
}

/** Picture-in-picture fork camera chrome: graded frame, carriage crosshair, and title header. */
export function drawPipFrame(ctx: CanvasRenderingContext2D, opts: PipFrameOptions): void {
  const { rect: r, target } = opts;
  const fork = Math.max(0, Math.min(1, Number.isFinite(opts.fork) ? opts.fork : 0));
  const grade = evaluateRackLift(fork, target.level, {
    forkLiftMul: target.forkLiftMul,
    district: target.district,
  }).grade;

  ctx.save();
  ctx.strokeStyle = GRADE_COL[grade];
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.roundRect(r.x - 1.5, r.y - 1.5, r.w + 3, r.h + 3, 6);
  ctx.stroke();

  // Crosshair centred on the fork-cam carriage axis.
  ctx.strokeStyle = 'rgba(248,250,252,0.85)';
  ctx.lineWidth = 1.25;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  ctx.beginPath();
  ctx.moveTo(cx - 18, cy);
  ctx.lineTo(cx - 5, cy);
  ctx.moveTo(cx + 5, cy);
  ctx.lineTo(cx + 18, cy);
  ctx.moveTo(cx, cy - 12);
  ctx.lineTo(cx, cy - 4);
  ctx.moveTo(cx, cy + 4);
  ctx.lineTo(cx, cy + 12);
  ctx.stroke();

  ctx.fillStyle = 'rgba(15,20,28,0.85)';
  ctx.fillRect(r.x, r.y, r.w, 18);
  ctx.font = '700 10px "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.fillStyle = '#e2e8f0';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(opts.title ?? `FORK CAM · TARGET L${target.level + 1}`, r.x + 6, r.y + 9);
  ctx.restore();
}

export interface RackLiftFlashOptions {
  rackLift: Pick<RackLiftController, 'lastFlash'> | null | undefined;
  nowMs: number;
  reducedMotion: boolean;
  /** Explicit screen anchor `[sx, sy]`, or omit and pass `project` + `worldPos`. */
  anchor?: [number, number] | null;
  project?: ProjectFn;
  worldPos?: { gx: number; gy: number; zM: number };
}

/**
 * Rising rack-lift grading result pill. Strictly uses injected `nowMs` (ZERO `performance.now()`).
 */
export function drawRackLiftFlash(ctx: CanvasRenderingContext2D, opts: RackLiftFlashOptions): void {
  const { rackLift, nowMs, reducedMotion } = opts;
  const flash = rackLift?.lastFlash(nowMs);
  if (!flash) return;

  const anchor =
    opts.anchor !== undefined
      ? opts.anchor
      : opts.project && opts.worldPos
        ? opts.project(opts.worldPos.gx, opts.worldPos.gy, opts.worldPos.zM)
        : null;
  if (!anchor) return;

  const age = Math.max(0, nowMs - flash.at);
  const rise = reducedMotion ? 0 : Math.min(28, (age / 1350) * 26);
  const col = flash.grade === 'perfect' ? '#16A34A' : flash.grade === 'clean' ? '#0284C7' : '#EA580C';

  ctx.save();
  ctx.globalAlpha = rackLiftFlashAlpha(age);
  drawPill(ctx, flash.label, anchor[0], anchor[1] - rise, col);
  ctx.restore();
}

export interface EdgeChevronOptions {
  myPose: Pose;
  targetX: number;
  targetY: number;
  color: string;
  label?: string;
  viewport: ViewportSize;
  /** Optional yaw offset (rad) for free-look cameras. */
  yawOffset?: number;
}

/** Off-screen directional chevron + clamped pill pointing toward `(targetX, targetY)`. */
export function drawEdgeChevron(ctx: CanvasRenderingContext2D, opts: EdgeChevronOptions): void {
  const { myPose, targetX, targetY, color, label, viewport } = opts;
  const bearing = Math.atan2(targetY - myPose.y, targetX - myPose.x);
  let rel = bearing - (myPose.a + (opts.yawOffset ?? 0));
  rel = Math.atan2(Math.sin(rel), Math.cos(rel));

  const cx = viewport.w / 2;
  const cy = viewport.h * 0.42;
  const r = Math.min(viewport.w, viewport.h) * 0.36;
  const x = cx + Math.sin(rel) * r;
  const y = cy - Math.cos(rel) * r * 0.6;

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rel);
  ctx.fillStyle = color;
  ctx.strokeStyle = 'rgba(15,23,42,0.6)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, -16);
  ctx.lineTo(13, 10);
  ctx.lineTo(0, 4);
  ctx.lineTo(-13, 10);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  if (label) {
    drawPill(
      ctx,
      label,
      Math.max(80, Math.min(viewport.w - 80, x)),
      Math.max(90, Math.min(viewport.h - 120, y + 30)),
      color,
    );
  }
}

/** Draw client-only floor tyre skid marks in Canvas2D iso mode. */
export function drawSkids2D(pt: Painter, skids: readonly SkidMark[]): void {
  if (!skids.length) return;
  const ctx = pt.ctx;
  const z = pt.cam?.zoom ?? 1;
  ctx.save();
  ctx.lineCap = 'round';
  for (const s of skids) {
    const fade = Math.max(0, 1 - s.ageMs / s.lifeMs);
    if (fade <= 0.01) continue;
    const [x0, y0] = pt.P(s.x0, s.y0);
    const [x1, y1] = pt.P(s.x1, s.y1);
    ctx.globalAlpha = s.alpha * fade;
    ctx.strokeStyle = s.color;
    ctx.lineWidth = Math.max(1.2, s.width * 24 * z);
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }
  ctx.restore();
}

/** Draw client-only world particles in Canvas2D iso mode. */
export function drawParticles2D(pt: Painter, particles: readonly Particle[]): void {
  if (!particles.length) return;
  const ctx = pt.ctx;
  const z = pt.cam?.zoom ?? 1;
  ctx.save();
  for (const p of particles) {
    const u = Math.max(0, Math.min(1, p.ageMs / p.lifeMs));
    const fade = u < 0.7 ? 1 : Math.max(0, (1 - u) / 0.3);
    if (fade <= 0.01) continue;
    const [sx, sy] = pt.P(p.x, p.y, isoZ(p.z));
    const rad = Math.max(1.4, p.size * 24 * z);
    ctx.globalAlpha = p.alpha * fade;
    ctx.fillStyle = p.color;
    ctx.beginPath();
    if (p.kind === 'confetti' || p.kind === 'spark') {
      ctx.rect(sx - rad * 0.7, sy - rad * 0.7, rad * 1.4, rad * 1.4);
    } else {
      ctx.arc(sx, sy, rad, 0, Math.PI * 2);
    }
    ctx.fill();
  }
  ctx.restore();
}
