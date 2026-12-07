/**
 * Pure procedural Web Audio soundscape for Freight Floor (zero external audio files).
 *
 * Lifecycle guarantees:
 *  - Starts MUTED by default (`enabled = false`, `volume = 0.45`).
 *  - Lazily constructs/resumes `AudioContext` ONLY after an explicit user gesture (`unlock()`).
 *  - Auto-suspends when `document.hidden` becomes true and resumes cleanly when visible again.
 *  - Safe no-op in SSR / Node test environments lacking `AudioContext` or `document`.
 *  - Cleans up all oscillators, listeners, and the `AudioContext` on `destroy()`.
 */
import type { RackLiftGrade, SimEvent } from '@warehouse/sim';
import {
  eventCue,
  hornCue,
  hydraulicParams,
  motorParams,
  pickDropCue,
  rackLiftCue,
  type CueKind,
  type SynthCue,
} from './audioParams.js';

export const DEFAULT_SOUND_VOLUME = 0.45;
const MOTION_MIN_INTERVAL_MS = 15;
const CUE_DEBOUNCE_MS = 45;
const NOISE_BUFFER_SEC = 0.35;

export interface SoundscapeOptions {
  /** Initial mute state (default `false` — muted). */
  enabled?: boolean;
  /** Initial master volume in `[0, 1]` (default `0.45`). */
  volume?: number;
  /** Optional factory for dependency injection in tests; defaults to browser AudioContext. */
  createContext?: () => AudioContext | null;
}

interface ContinuousNodes {
  motorOsc: OscillatorNode;
  motorHarmOsc: OscillatorNode;
  motorHarmGain: GainNode;
  motorFilter: BiquadFilterNode;
  motorGain: GainNode;
  hydOsc: OscillatorNode;
  hydFilter: BiquadFilterNode;
  hydGain: GainNode;
}

function clampVolume(v: number, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function defaultCreateContext(): AudioContext | null {
  const g = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = g.AudioContext ?? g.webkitAudioContext;
  if (typeof Ctor !== 'function') return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && Boolean(document.hidden);
}

export class Soundscape {
  private _enabled: boolean;
  private _volume: number;
  private readonly createContext: () => AudioContext | null;
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private outputNode: AudioNode | null = null;
  private continuous: ContinuousNodes | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private unlocked = false;
  private destroyed = false;
  private lastMotionMs = -Infinity;
  private motionSilent = true;
  private lastCueMs = new Map<CueKind, number>();
  private readonly onVisibilityChange: (() => void) | null = null;

  constructor(opts: SoundscapeOptions = {}) {
    this._enabled = Boolean(opts.enabled ?? false);
    this._volume = clampVolume(opts.volume ?? DEFAULT_SOUND_VOLUME, DEFAULT_SOUND_VOLUME);
    this.createContext = opts.createContext ?? defaultCreateContext;

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.onVisibilityChange = () => this.handleVisibilityChange();
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  get enabled(): boolean {
    return this._enabled;
  }

  get volume(): number {
    return this._volume;
  }

  setEnabled(on: boolean): void {
    if (this.destroyed) return;
    const next = Boolean(on);
    this._enabled = next;
    if (!next) {
      this.silenceContinuous();
      this.rampMasterGain(0, 0.025);
      if (this.ctx && this.ctx.state === 'running') {
        void this.ctx.suspend().catch(() => {});
      }
      return;
    }
    if (this.unlocked && !isDocumentHidden()) {
      this.ensureActiveContext();
    }
  }

  setVolume(v: number): void {
    if (this.destroyed) return;
    this._volume = clampVolume(v, this._volume);
    if (this._enabled && !isDocumentHidden()) {
      this.rampMasterGain(this._volume, 0.02);
    }
  }

  /**
   * Call from a user gesture (pointerdown / keydown / click).
   * Lazily initializes and resumes AudioContext when audio is enabled and tab is visible.
   */
  unlock(): void {
    if (this.destroyed) return;
    this.unlocked = true;
    if (!this._enabled || isDocumentHidden()) return;
    this.ensureActiveContext();
  }

  /**
   * Updates continuous electric drive motor and hydraulic mast whine smoothly.
   * Safe to call from `requestAnimationFrame` on every tick.
   */
  updateMotion(speedAbs: number, boosting: boolean, forkDeltaRate: number, nowMs: number): void {
    if (this.destroyed || !this._enabled || !this.unlocked || isDocumentHidden()) return;
    if (!this.ctx || !this.continuous || this.ctx.state !== 'running') return;

    const now = Number.isFinite(nowMs) ? nowMs : 0;
    const m = motorParams(speedAbs, boosting);
    const h = hydraulicParams(forkDeltaRate);
    const silent = m.gain <= 0 && !h.active;
    if (silent && this.motionSilent) return;
    if (!silent && now - this.lastMotionMs < MOTION_MIN_INTERVAL_MS) return;
    this.lastMotionMs = now;
    this.motionSilent = silent;

    const t = this.ctx.currentTime;
    const c = this.continuous;

    c.motorOsc.frequency.setTargetAtTime(m.frequencyHz, t, 0.045);
    c.motorHarmOsc.frequency.setTargetAtTime(m.harmonicHz, t, 0.045);
    c.motorHarmGain.gain.setTargetAtTime(boosting ? 0.34 : 0.22, t, 0.05);
    c.motorFilter.frequency.setTargetAtTime(m.filterCutoffHz, t, 0.05);
    c.motorGain.gain.setTargetAtTime(m.gain, t, m.gain > 0 ? 0.06 : 0.08);

    c.hydOsc.frequency.setTargetAtTime(h.frequencyHz, t, 0.03);
    c.hydFilter.frequency.setTargetAtTime(h.filterCutoffHz, t, 0.04);
    c.hydGain.gain.setTargetAtTime(h.gain, t, h.active ? 0.03 : 0.05);
  }

  playEvent(ev: SimEvent, myVid: string | null): void {
    const cue = eventCue(ev, myVid);
    if (cue) this.playCue(cue);
  }

  playRackLift(grade: RackLiftGrade): void {
    this.playCue(rackLiftCue(grade));
  }

  playPickDrop(kind: 'pick' | 'drop'): void {
    this.playCue(pickDropCue(kind));
  }

  playHorn(hornId = 'beep'): void {
    this.playCue(hornCue(hornId));
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this._enabled = false;
    this.unlocked = false;

    if (
      this.onVisibilityChange &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }

    if (this.continuous) {
      const c = this.continuous;
      this.continuous = null;
      try { c.motorOsc.stop(); } catch { /* already stopped */ }
      try { c.motorHarmOsc.stop(); } catch { /* already stopped */ }
      try { c.hydOsc.stop(); } catch { /* already stopped */ }
      try { c.motorOsc.disconnect(); } catch { /* ignore */ }
      try { c.motorHarmOsc.disconnect(); } catch { /* ignore */ }
      try { c.motorHarmGain.disconnect(); } catch { /* ignore */ }
      try { c.motorFilter.disconnect(); } catch { /* ignore */ }
      try { c.motorGain.disconnect(); } catch { /* ignore */ }
      try { c.hydOsc.disconnect(); } catch { /* ignore */ }
      try { c.hydFilter.disconnect(); } catch { /* ignore */ }
      try { c.hydGain.disconnect(); } catch { /* ignore */ }
    }

    try { this.masterGain?.disconnect(); } catch { /* ignore */ }
    try { this.outputNode?.disconnect(); } catch { /* ignore */ }

    const ctx = this.ctx;
    this.ctx = null;
    this.masterGain = null;
    this.outputNode = null;
    this.noiseBuffer = null;
    this.lastCueMs.clear();

    if (ctx && typeof ctx.close === 'function') {
      void ctx.close().catch(() => {});
    }
  }

  private handleVisibilityChange(): void {
    if (this.destroyed || !this.ctx) return;
    if (isDocumentHidden()) {
      this.silenceContinuous();
      this.rampMasterGain(0, 0.02);
      if (this.ctx.state === 'running') {
        void this.ctx.suspend().catch(() => {});
      }
      return;
    }
    if (this._enabled && this.unlocked) {
      this.ensureActiveContext();
    }
  }

  private ensureActiveContext(): AudioContext | null {
    if (this.destroyed || !this._enabled || !this.unlocked || isDocumentHidden()) return null;
    if (!this.ctx) {
      const ctx = this.createContext();
      if (!ctx) return null;
      this.ctx = ctx;
      this.buildGraph(ctx);
    }
    if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
      void this.ctx.resume().catch(() => {});
    }
    this.rampMasterGain(this._volume, 0.03);
    return this.ctx;
  }

  private buildGraph(ctx: AudioContext): void {
    const master = ctx.createGain();
    master.gain.setValueAtTime(this._enabled ? this._volume : 0, ctx.currentTime);

    let out: AudioNode = ctx.destination;
    if (typeof ctx.createDynamicsCompressor === 'function') {
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.setValueAtTime(-14, ctx.currentTime);
      comp.knee.setValueAtTime(16, ctx.currentTime);
      comp.ratio.setValueAtTime(4, ctx.currentTime);
      comp.attack.setValueAtTime(0.005, ctx.currentTime);
      comp.release.setValueAtTime(0.12, ctx.currentTime);
      comp.connect(ctx.destination);
      out = comp;
    }
    master.connect(out);
    this.masterGain = master;
    this.outputNode = out;

    // Continuous electric traction motor (triangle fundamental + soft sine harmonic -> lowpass).
    const motorOsc = ctx.createOscillator();
    motorOsc.type = 'triangle';
    motorOsc.frequency.setValueAtTime(72, ctx.currentTime);

    const motorHarmOsc = ctx.createOscillator();
    motorHarmOsc.type = 'sine';
    motorHarmOsc.frequency.setValueAtTime(144, ctx.currentTime);

    const motorHarmGain = ctx.createGain();
    motorHarmGain.gain.setValueAtTime(0.22, ctx.currentTime);

    const motorFilter = ctx.createBiquadFilter();
    motorFilter.type = 'lowpass';
    motorFilter.frequency.setValueAtTime(240, ctx.currentTime);
    motorFilter.Q.setValueAtTime(0.9, ctx.currentTime);

    const motorGain = ctx.createGain();
    motorGain.gain.setValueAtTime(0, ctx.currentTime);

    motorOsc.connect(motorFilter);
    motorHarmOsc.connect(motorHarmGain);
    motorHarmGain.connect(motorFilter);
    motorFilter.connect(motorGain);
    motorGain.connect(master);

    // Continuous hydraulic mast whine (sine -> lowpass).
    const hydOsc = ctx.createOscillator();
    hydOsc.type = 'sine';
    hydOsc.frequency.setValueAtTime(320, ctx.currentTime);

    const hydFilter = ctx.createBiquadFilter();
    hydFilter.type = 'lowpass';
    hydFilter.frequency.setValueAtTime(700, ctx.currentTime);
    hydFilter.Q.setValueAtTime(1.4, ctx.currentTime);

    const hydGain = ctx.createGain();
    hydGain.gain.setValueAtTime(0, ctx.currentTime);

    hydOsc.connect(hydFilter);
    hydFilter.connect(hydGain);
    hydGain.connect(master);

    motorOsc.start();
    motorHarmOsc.start();
    hydOsc.start();

    this.continuous = {
      motorOsc,
      motorHarmOsc,
      motorHarmGain,
      motorFilter,
      motorGain,
      hydOsc,
      hydFilter,
      hydGain,
    };
  }

  private silenceContinuous(): void {
    this.motionSilent = true;
    if (!this.ctx || !this.continuous) return;
    const t = this.ctx.currentTime;
    this.continuous.motorGain.gain.setTargetAtTime(0, t, 0.02);
    this.continuous.hydGain.gain.setTargetAtTime(0, t, 0.02);
  }

  private rampMasterGain(target: number, timeConstant: number): void {
    if (!this.ctx || !this.masterGain) return;
    this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, timeConstant);
  }

  private getNoiseBuffer(ctx: AudioContext): AudioBuffer | null {
    if (this.noiseBuffer) return this.noiseBuffer;
    if (typeof ctx.createBuffer !== 'function') return null;
    const sampleRate = ctx.sampleRate || 44100;
    const length = Math.max(1, Math.floor(sampleRate * NOISE_BUFFER_SEC));
    const buf = ctx.createBuffer(1, length, sampleRate);
    const data = buf.getChannelData(0);
    // Deterministic LCG white noise (fast, zero external assets, reproducible).
    let seed = 0x51a7c3d9;
    for (let i = 0; i < length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      data[i] = (seed / 0xffffffff) * 2 - 1;
    }
    this.noiseBuffer = buf;
    return buf;
  }

  private playCue(cue: SynthCue): void {
    if (this.destroyed || !this._enabled || !this.unlocked || isDocumentHidden()) return;
    const ctx = this.ensureActiveContext();
    if (!ctx || !this.masterGain || ctx.state !== 'running') return;

    const nowMs = Date.now();
    const prevMs = this.lastCueMs.get(cue.kind) ?? -Infinity;
    if (nowMs - prevMs < CUE_DEBOUNCE_MS) return;
    this.lastCueMs.set(cue.kind, nowMs);

    const baseTime = ctx.currentTime;

    for (const step of cue.tones) {
      const start = baseTime + Math.max(0, step.delaySec);
      const dur = Math.max(0.02, step.durationSec);
      const attack = Math.min(step.attackSec ?? 0.008, dur * 0.45);
      const end = start + dur;

      const osc = ctx.createOscillator();
      osc.type = step.wave;
      osc.frequency.setValueAtTime(Math.max(20, step.freqHz), start);
      if (typeof step.endFreqHz === 'number' && Number.isFinite(step.endFreqHz)) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, step.endFreqHz), end);
      }

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, start);
      env.gain.linearRampToValueAtTime(Math.max(0.001, step.gain), start + attack);
      env.gain.exponentialRampToValueAtTime(0.0001, end);

      let filter: BiquadFilterNode | null = null;
      if (typeof step.filterHz === 'number' && typeof ctx.createBiquadFilter === 'function') {
        filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(step.filterHz, start);
        osc.connect(filter);
        filter.connect(env);
      } else {
        osc.connect(env);
      }
      env.connect(this.masterGain);

      osc.onended = () => {
        try { osc.disconnect(); } catch { /* ignore */ }
        try { filter?.disconnect(); } catch { /* ignore */ }
        try { env.disconnect(); } catch { /* ignore */ }
      };
      osc.start(start);
      osc.stop(end + 0.015);
    }

    if (cue.noise && typeof ctx.createBufferSource === 'function') {
      const buf = this.getNoiseBuffer(ctx);
      if (buf) {
        const n = cue.noise;
        const start = baseTime + Math.max(0, n.delaySec);
        const dur = Math.max(0.02, n.durationSec);
        const end = start + dur;

        const src = ctx.createBufferSource();
        src.buffer = buf;

        const filter = ctx.createBiquadFilter();
        filter.type = n.filterType;
        filter.frequency.setValueAtTime(n.filterHz, start);
        if (typeof n.q === 'number') filter.Q.setValueAtTime(n.q, start);

        const env = ctx.createGain();
        env.gain.setValueAtTime(0.0001, start);
        env.gain.linearRampToValueAtTime(Math.max(0.001, n.gain), start + 0.005);
        env.gain.exponentialRampToValueAtTime(0.0001, end);

        src.connect(filter);
        filter.connect(env);
        env.connect(this.masterGain);

        src.onended = () => {
          try { src.disconnect(); } catch { /* ignore */ }
          try { filter.disconnect(); } catch { /* ignore */ }
          try { env.disconnect(); } catch { /* ignore */ }
        };
        src.start(start);
        src.stop(end + 0.015);
      }
    }
  }
}
