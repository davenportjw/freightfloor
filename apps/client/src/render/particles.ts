/**
 * Pure client-side capped ring-buffer particle & skid-mark system.
 *
 * Strictly stepped by `dtMs` (never reads or touches `world.t` or `performance.now()`),
 * capped at `MAX_PARTICLES = 320` and `MAX_SKIDS = 240`, and produces read-only snapshots
 * consumable by both 2D Canvas and 3D WebGL renderers. Emits nothing and clears existing
 * state whenever `reducedMotion` is true or `enabled` is false.
 */
import type { BurstKind, Particle, ParticleKind, SkidMark } from './types.js';

export const MAX_PARTICLES = 320;
export const MAX_SKIDS = 240;

/** Max single-frame integration step (ms) so tab backgrounding never explodes motion. */
const MAX_STEP_MS = 100;
/** Ignore skid segments shorter than this or larger than a teleport jump (tiles). */
const MIN_SKID_TILES = 1e-4;
const MAX_SKID_TILES = 1.5;

export interface SkidEmitOptions {
  width?: number;
  color?: string;
  alpha?: number;
  lifeMs?: number;
}

export interface BoostDustOptions {
  count?: number;
  color?: string;
  intensity?: number;
}

export interface BurstEmitOptions {
  color?: string;
  scale?: number;
}

export interface DriftSmokeOptions {
  count?: number;
  color?: string;
  intensity?: number;
  sideSign?: number;
}

export interface ScrapeSparksOptions {
  count?: number;
  color?: string;
  sideSign?: number;
  scale?: number;
}

export interface WetSplashOptions {
  count?: number;
  color?: string;
  sheenColor?: string;
  intensity?: number;
}

export interface NearMissArcOptions {
  count?: number;
  color?: string;
  accentColor?: string;
  scale?: number;
}

export interface DraftRibbonOptions {
  count?: number;
  color?: string;
  intensity?: number;
}

export interface ParticleSnapshot {
  readonly particles: readonly Particle[];
  readonly skids: readonly SkidMark[];
}

const BURST_PALETTE: Record<BurstKind, readonly string[]> = {
  delivery: ['#22C55E', '#4ADE80', '#FBBF24', '#38BDF8'],
  combo: ['#F59E0B', '#FDE047', '#34D399', '#38BDF8', '#FB923C'],
  'perfect-lift': ['#10B981', '#34D399', '#6EE7B7', '#ECFDF5'],
  spill: ['#FACC15', '#EAB308', '#CA8A04', '#CBD5E1'],
};

/**
 * Fixed-capacity ring-buffer FX pool for both 2D iso and 3D WebGL renderers.
 * Deterministic PRNG keeps unit tests reproducible while producing natural spread.
 */
export class ParticleSystem {
  private readonly maxParticles: number;
  private readonly maxSkids: number;
  private readonly particleRing: Array<Particle | null>;
  private readonly skidRing: Array<SkidMark | null>;
  private particleCursor = 0;
  private skidCursor = 0;
  private activeParticles: Particle[] = [];
  private activeSkids: SkidMark[] = [];
  private particlesDirty = false;
  private skidsDirty = false;
  private reducedMotion = false;
  private enabled = true;
  private rngState = 0x9e3779b9;

  constructor(maxParticles = MAX_PARTICLES, maxSkids = MAX_SKIDS) {
    this.maxParticles = Math.max(1, Math.min(MAX_PARTICLES, Math.floor(maxParticles)));
    this.maxSkids = Math.max(1, Math.min(MAX_SKIDS, Math.floor(maxSkids)));
    this.particleRing = new Array<Particle | null>(this.maxParticles).fill(null);
    this.skidRing = new Array<SkidMark | null>(this.maxSkids).fill(null);
  }

  /** Fast deterministic PRNG in [0, 1). */
  private rand(): number {
    let x = this.rngState | 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x || 0x6d2b79f5;
    return ((this.rngState >>> 0) & 0x0fffffff) / 0x10000000;
  }

  private randRange(min: number, max: number): number {
    return min + (max - min) * this.rand();
  }

  private canEmit(): boolean {
    return !this.reducedMotion && this.enabled;
  }

  /** Update gating policy without stepping time; clears existing FX if suppressed. */
  setPolicy(reducedMotion: boolean, enabled: boolean): void {
    this.reducedMotion = reducedMotion;
    this.enabled = enabled;
    if (!this.canEmit()) this.clear();
  }

  clear(): void {
    this.particleRing.fill(null);
    this.skidRing.fill(null);
    this.particleCursor = 0;
    this.skidCursor = 0;
    this.activeParticles = [];
    this.activeSkids = [];
    this.particlesDirty = false;
    this.skidsDirty = false;
  }

  private pushParticle(p: Particle): void {
    this.particleRing[this.particleCursor] = p;
    this.particleCursor = (this.particleCursor + 1) % this.maxParticles;
    this.particlesDirty = true;
  }

  private pushSkid(s: SkidMark): void {
    this.skidRing[this.skidCursor] = s;
    this.skidCursor = (this.skidCursor + 1) % this.maxSkids;
    this.skidsDirty = true;
  }

  /** Directly insert a pre-constructed particle (e.g. regional ambient motes) respecting policy & cap. */
  emitParticle(p: Particle): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z) || !(p.lifeMs > 0)) return;
    this.pushParticle({
      ...p,
      ageMs: Math.max(0, Number.isFinite(p.ageMs) ? p.ageMs : 0),
      alpha: Math.max(0.01, Math.min(1, Number.isFinite(p.alpha) ? p.alpha : 0.3)),
    });
  }

  /** Record a floor tyre skid segment from `(x0, y0)` to `(x1, y1)` in grid tiles. */
  emitSkid(x0: number, y0: number, x1: number, y1: number, opts: SkidEmitOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return;
    const dist = Math.hypot(x1 - x0, y1 - y0);
    if (dist < MIN_SKID_TILES || dist > MAX_SKID_TILES) return;
    this.pushSkid({
      x0,
      y0,
      x1,
      y1,
      width: opts.width ?? 0.075,
      ageMs: 0,
      lifeMs: Math.max(200, opts.lifeMs ?? 5500),
      color: opts.color ?? '#1E293B',
      alpha: Math.max(0.05, Math.min(1, opts.alpha ?? 0.32)),
    });
  }

  /** Emit kick-up dust puffs behind a boosting or fast-accelerating forklift. */
  emitBoostDust(x: number, y: number, headingRad: number, opts: BoostDustOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(headingRad)) return;
    const ca = Math.cos(headingRad);
    const sa = Math.sin(headingRad);
    const nx = -sa;
    const ny = ca;
    const intensity = Math.max(0.2, Math.min(1.5, opts.intensity ?? 1));
    const count = Math.max(1, Math.min(6, Math.round(opts.count ?? 2)));
    for (let i = 0; i < count; i++) {
      const side = (i % 2 === 0 ? 1 : -1) * this.randRange(0.14, 0.26);
      const back = this.randRange(0.28, 0.44);
      const driftBack = this.randRange(0.4, 1.1) * intensity;
      const driftSide = side * this.randRange(0.5, 1.4);
      const color = opts.color ?? (i === 0 && intensity > 0.85 ? '#FDE68A' : '#CBD5E1');
      this.pushParticle({
        kind: 'dust',
        x: x - ca * back + nx * side,
        y: y - sa * back + ny * side,
        z: this.randRange(0.05, 0.18),
        vx: -ca * driftBack + nx * driftSide,
        vy: -sa * driftBack + ny * driftSide,
        vz: this.randRange(0.35, 0.85) * intensity,
        gravity: -0.4,
        size: this.randRange(0.07, 0.13) * (0.8 + 0.3 * intensity),
        ageMs: 0,
        lifeMs: this.randRange(340, 560),
        color,
        alpha: 0.44,
      });
    }
  }

  /** Emit a discrete event burst (`delivery`, `combo`, `perfect-lift`, or `spill`). */
  emitBurst(kind: BurstKind, x: number, y: number, zM = 0.6, opts: BurstEmitOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zM)) return;
    const palette = BURST_PALETTE[kind];
    const scale = Math.max(0.4, Math.min(2, opts.scale ?? 1));
    const count = kind === 'combo' ? 16 : kind === 'perfect-lift' ? 12 : kind === 'spill' ? 11 : 12;
    const pKind: ParticleKind =
      kind === 'combo'
        ? 'confetti'
        : kind === 'perfect-lift'
          ? 'spark'
          : kind === 'spill'
            ? 'splash'
            : 'spark';

    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2 + this.randRange(-0.24, 0.24);
      const speed =
        kind === 'perfect-lift'
          ? this.randRange(0.7, 1.8) * scale
          : kind === 'spill'
            ? this.randRange(0.8, 2.2) * scale
            : this.randRange(1.0, 2.6) * scale;
      const vz =
        kind === 'combo'
          ? this.randRange(1.8, 3.4) * scale
          : kind === 'perfect-lift'
            ? this.randRange(0.6, 1.8) * scale
            : kind === 'spill'
              ? this.randRange(0.8, 1.9) * scale
              : this.randRange(1.3, 2.6) * scale;
      const gravity = kind === 'perfect-lift' ? -2.8 : kind === 'spill' ? -6.4 : -5.4;
      const lifeMs =
        kind === 'combo'
          ? this.randRange(620, 1020)
          : kind === 'perfect-lift'
            ? this.randRange(420, 740)
            : kind === 'spill'
              ? this.randRange(460, 780)
              : this.randRange(520, 860);
      this.pushParticle({
        kind: pKind,
        x: x + Math.cos(angle) * 0.08,
        y: y + Math.sin(angle) * 0.08,
        z: Math.max(0.04, zM + this.randRange(-0.08, 0.14)),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        vz,
        gravity,
        size: this.randRange(0.055, 0.115) * scale,
        ageMs: 0,
        lifeMs,
        color: opts.color ?? palette[i % palette.length]!,
        alpha: kind === 'spill' ? 0.78 : 0.92,
      });
    }
  }

  /** Emit soft rising diesel/air-brake exhaust puffs from an active dock tractor stack. */
  emitDockExhaust(x: number, y: number, dirX = 0, dirY = 0, zM = 2.8): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zM)) return;
    const count = 2;
    for (let i = 0; i < count; i++) {
      this.pushParticle({
        kind: 'exhaust',
        x: x + this.randRange(-0.08, 0.08),
        y: y + this.randRange(-0.08, 0.08),
        z: Math.max(0.2, zM + this.randRange(-0.05, 0.12)),
        vx: dirX * this.randRange(0.15, 0.45) + this.randRange(-0.18, 0.18),
        vy: dirY * this.randRange(0.15, 0.45) + this.randRange(-0.18, 0.18),
        vz: this.randRange(0.55, 0.95),
        gravity: 0.12,
        size: this.randRange(0.09, 0.16),
        ageMs: 0,
        lifeMs: this.randRange(900, 1380),
        color: i === 0 ? '#94A3B8' : '#CBD5E1',
        alpha: 0.3,
      });
    }
  }

  /** Emit billowing rear-tyre drift smoke puffs during hard cornering / drifting. */
  emitDriftSmoke(x: number, y: number, headingRad: number, opts: DriftSmokeOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(headingRad)) return;
    const ca = Math.cos(headingRad);
    const sa = Math.sin(headingRad);
    const nx = -sa;
    const ny = ca;
    const intensity = Math.max(0.2, Math.min(1.5, opts.intensity ?? 1));
    const count = Math.max(1, Math.min(6, Math.round(opts.count ?? 2)));
    const sideBias = typeof opts.sideSign === 'number' && opts.sideSign !== 0 ? Math.sign(opts.sideSign) : 0;
    for (let i = 0; i < count; i++) {
      const wheelSide = sideBias !== 0 && i === 0 ? sideBias : i % 2 === 0 ? 1 : -1;
      const lat = wheelSide * this.randRange(0.16, 0.25);
      const back = this.randRange(0.22, 0.34);
      const backSpeed = this.randRange(0.25, 0.75) * intensity;
      const sideSpeed = (sideBias || wheelSide) * this.randRange(0.35, 1.05) * intensity;
      const color = opts.color ?? (intensity > 1.05 && i === 0 ? '#FDE68A' : '#E2E8F0');
      this.pushParticle({
        kind: 'puff',
        x: x - ca * back + nx * lat,
        y: y - sa * back + ny * lat,
        z: this.randRange(0.05, 0.16),
        vx: -ca * backSpeed + nx * sideSpeed,
        vy: -sa * backSpeed + ny * sideSpeed,
        vz: this.randRange(0.3, 0.75) * intensity,
        gravity: 0.15,
        size: this.randRange(0.08, 0.14) * (0.85 + 0.25 * intensity),
        ageMs: 0,
        lifeMs: this.randRange(420, 720),
        color,
        alpha: 0.42,
      });
    }
  }

  /** Emit hot metallic grinding sparks streaming rearward on glancing rack/wall scrapes. */
  emitScrapeSparks(x: number, y: number, headingRad: number, opts: ScrapeSparksOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(headingRad)) return;
    const ca = Math.cos(headingRad);
    const sa = Math.sin(headingRad);
    const nx = -sa;
    const ny = ca;
    const scale = Math.max(0.4, Math.min(1.8, opts.scale ?? 1));
    const count = Math.max(2, Math.min(18, Math.round(opts.count ?? 10)));
    const sideSign = typeof opts.sideSign === 'number' && opts.sideSign !== 0 ? Math.sign(opts.sideSign) : 1;
    const palette = ['#FEF08A', '#FACC15', '#F97316', '#FFFFFF'];
    for (let i = 0; i < count; i++) {
      const spread = this.randRange(-0.45, 0.45);
      const backSpeed = this.randRange(2.2, 4.6) * scale;
      const sideSpeed = sideSign * this.randRange(0.6, 2.0) * scale + spread * 1.1;
      const flank = sideSign * this.randRange(0.22, 0.3);
      const along = this.randRange(-0.15, 0.28);
      this.pushParticle({
        kind: 'spark',
        x: x + ca * along + nx * flank,
        y: y + sa * along + ny * flank,
        z: this.randRange(0.25, 0.65),
        vx: -ca * backSpeed + nx * sideSpeed,
        vy: -sa * backSpeed + ny * sideSpeed,
        vz: this.randRange(1.1, 2.6) * scale,
        gravity: -7.5,
        size: this.randRange(0.04, 0.08) * scale,
        ageMs: 0,
        lifeMs: this.randRange(260, 520),
        color: opts.color ?? palette[i % palette.length]!,
        alpha: 0.95,
      });
    }
  }

  /** Emit site-tinted puddle spray droplets fanning outward from tyres entering a spill. */
  emitWetSplash(x: number, y: number, headingRad: number, opts: WetSplashOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(headingRad)) return;
    const ca = Math.cos(headingRad);
    const sa = Math.sin(headingRad);
    const nx = -sa;
    const ny = ca;
    const intensity = Math.max(0.4, Math.min(1.8, opts.intensity ?? 1));
    const count = Math.max(2, Math.min(16, Math.round(opts.count ?? 8)));
    const baseColor = opts.color ?? '#38BDF8';
    const sheenColor = opts.sheenColor ?? '#E0F2FE';
    for (let i = 0; i < count; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      const alongOff = this.randRange(-0.22, 0.22);
      const latOff = side * this.randRange(0.18, 0.28);
      const outSpeed = this.randRange(1.0, 2.6) * intensity;
      const backSpeed = this.randRange(-0.3, 1.1) * intensity;
      this.pushParticle({
        kind: 'splash',
        x: x + ca * alongOff + nx * latOff,
        y: y + sa * alongOff + ny * latOff,
        z: this.randRange(0.06, 0.18),
        vx: -ca * backSpeed + nx * (side * outSpeed),
        vy: -sa * backSpeed + ny * (side * outSpeed),
        vz: this.randRange(1.1, 2.4) * intensity,
        gravity: -7.2,
        size: this.randRange(0.055, 0.105) * Math.min(1.3, 0.75 + 0.3 * intensity),
        ageMs: 0,
        lifeMs: this.randRange(320, 620),
        color: i % 3 === 0 ? sheenColor : baseColor,
        alpha: 0.82,
      });
    }
  }

  /** Emit an electric chevron / shockwave arc on Near-Miss boosts & Corner-Exit Apex Kicks. */
  emitNearMissArc(x: number, y: number, headingRad: number, opts: NearMissArcOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(headingRad)) return;
    const scale = Math.max(0.4, Math.min(1.8, opts.scale ?? 1));
    const count = Math.max(4, Math.min(16, Math.round(opts.count ?? 10)));
    const color = opts.color ?? '#38BDF8';
    const accent = opts.accentColor ?? '#FDE047';
    for (let i = 0; i < count; i++) {
      const u = count > 1 ? i / (count - 1) - 0.5 : 0; // -0.5..+0.5 arc fan
      const arcAngle = headingRad + u * Math.PI * 1.15;
      const radialSpeed = this.randRange(1.5, 3.0) * scale;
      this.pushParticle({
        kind: 'spark',
        x: x + Math.cos(arcAngle) * 0.24,
        y: y + Math.sin(arcAngle) * 0.24,
        z: this.randRange(0.35, 0.85),
        vx: Math.cos(arcAngle) * radialSpeed,
        vy: Math.sin(arcAngle) * radialSpeed,
        vz: this.randRange(0.55, 1.45) * scale,
        gravity: -1.6,
        size: this.randRange(0.05, 0.095) * scale,
        ageMs: 0,
        lifeMs: this.randRange(280, 520),
        color: i % 2 === 0 ? color : accent,
        alpha: 0.95,
      });
    }
  }

  /** Emit aerodynamic slipstream wind-streak motes streaming rearward while drafting or surging. */
  emitDraftRibbon(x: number, y: number, headingRad: number, opts: DraftRibbonOptions = {}): void {
    if (!this.canEmit()) return;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(headingRad)) return;
    const ca = Math.cos(headingRad);
    const sa = Math.sin(headingRad);
    const nx = -sa;
    const ny = ca;
    const intensity = Math.max(0.3, Math.min(1.6, opts.intensity ?? 1));
    const count = Math.max(1, Math.min(6, Math.round(opts.count ?? 2)));
    const color = opts.color ?? '#BAE6FD';
    for (let i = 0; i < count; i++) {
      const side = (i % 2 === 0 ? 1 : -1) * this.randRange(0.24, 0.36);
      const along = this.randRange(-0.18, 0.22);
      const streamSpeed = this.randRange(1.6, 3.0) * intensity;
      this.pushParticle({
        kind: 'spark',
        x: x + ca * along + nx * side,
        y: y + sa * along + ny * side,
        z: this.randRange(0.45, 0.95),
        vx: -ca * streamSpeed + nx * (side * 0.15),
        vy: -sa * streamSpeed + ny * (side * 0.15),
        vz: this.randRange(-0.1, 0.2),
        gravity: 0,
        size: this.randRange(0.04, 0.07) * (0.85 + 0.2 * intensity),
        ageMs: 0,
        lifeMs: this.randRange(220, 380),
        color,
        alpha: 0.58,
      });
    }
  }

  /**
   * Advance every active particle and skid mark strictly by `dtMs` (never touches `world.t`).
   * Clears all pools when `reducedMotion` is true or `enabled` is false.
   */
  update(dtMs: number, reducedMotion: boolean, enabled: boolean): void {
    this.reducedMotion = reducedMotion;
    this.enabled = enabled;
    if (!this.canEmit()) {
      this.clear();
      return;
    }
    const stepMs = Number.isFinite(dtMs) ? Math.max(0, Math.min(MAX_STEP_MS, dtMs)) : 0;
    if (stepMs <= 0) return;

    const dtSec = stepMs / 1000;
    const drag = Math.exp(-dtSec * 2.4);

    for (let i = 0; i < this.maxParticles; i++) {
      const p = this.particleRing[i];
      if (!p) continue;
      p.ageMs += stepMs;
      if (p.ageMs >= p.lifeMs) {
        this.particleRing[i] = null;
        this.particlesDirty = true;
        continue;
      }
      p.vz += p.gravity * dtSec;
      p.x += p.vx * dtSec;
      p.y += p.vy * dtSec;
      p.z += p.vz * dtSec;
      if (p.z < 0) {
        p.z = 0;
        p.vz = Math.abs(p.vz) * 0.25;
        p.vx *= 0.65;
        p.vy *= 0.65;
      } else {
        p.vx *= drag;
        p.vy *= drag;
      }
      if (p.kind === 'dust' || p.kind === 'exhaust' || p.kind === 'puff') {
        p.size += dtSec * 0.08;
      }
    }

    for (let i = 0; i < this.maxSkids; i++) {
      const s = this.skidRing[i];
      if (!s) continue;
      s.ageMs += stepMs;
      if (s.ageMs >= s.lifeMs) {
        this.skidRing[i] = null;
        this.skidsDirty = true;
      }
    }
  }

  private syncParticles(): readonly Particle[] {
    if (!this.particlesDirty) return this.activeParticles;
    const out: Particle[] = [];
    // Emit in FIFO order (oldest first from write cursor).
    for (let k = 0; k < this.maxParticles; k++) {
      const idx = (this.particleCursor + k) % this.maxParticles;
      const p = this.particleRing[idx];
      if (p && p.ageMs < p.lifeMs) out.push(p);
    }
    this.activeParticles = out;
    this.particlesDirty = false;
    return out;
  }

  private syncSkids(): readonly SkidMark[] {
    if (!this.skidsDirty) return this.activeSkids;
    const out: SkidMark[] = [];
    for (let k = 0; k < this.maxSkids; k++) {
      const idx = (this.skidCursor + k) % this.maxSkids;
      const s = this.skidRing[idx];
      if (s && s.ageMs < s.lifeMs) out.push(s);
    }
    this.activeSkids = out;
    this.skidsDirty = false;
    return out;
  }

  /** Read-only view of currently live particles (oldest first). */
  get particles(): readonly Particle[] {
    return this.syncParticles();
  }

  /** Read-only view of currently live skid marks (oldest first). */
  get skids(): readonly SkidMark[] {
    return this.syncSkids();
  }

  get particleCount(): number {
    return this.syncParticles().length;
  }

  get skidCount(): number {
    return this.syncSkids().length;
  }

  /** Read-only snapshot for 2D and 3D renderers. */
  snapshot(): ParticleSnapshot {
    return {
      particles: this.syncParticles(),
      skids: this.syncSkids(),
    };
  }
}
